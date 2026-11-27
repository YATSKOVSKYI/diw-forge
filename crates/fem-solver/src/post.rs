//! Post-processing: recover E, J, the total current, R, σ_eff and build the
//! visualization payloads from a solved nodal potential field.

use crate::assemble::{cell_unit_stiffness, hex_unit_stiffness, tet_gradients, System};
use crate::mesh::{FemMesh, HEX_NODE_OFFSETS};
use crate::types::{
    CrossSectionMode, CurrentAxis, CutPlaneOptions, CutPlanePayload, EffectiveLengthMode,
    SeedMode, StreamlineDirection, StreamlineOptions, StreamlinePayload, VisualizationPayload,
};
use std::collections::HashSet;

/// Per-element field sample evaluated at the element centroid.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ElementField {
    /// Centroid, mm.
    pub center: [f32; 3],
    /// Electric field E = -∇V, V/mm.
    pub e: [f64; 3],
    /// Current density J = σ·E, A/mm².
    pub j: [f64; 3],
    pub j_mag: f64,
    pub e_mag: f64,
}

/// Physical gradient of shape function `a` at the element centroid (ξ=η=ζ=0).
///
/// At the centre `∂N_a/∂ξ_d = ¼·sign_a,d`, and with `invJ = 2/h` the physical
/// gradient component is `sign_a,d / (2h)`.
#[inline]
fn grad_at_center(h: f64) -> [[f64; 3]; 8] {
    let mut g = [[0.0; 3]; 8];
    for (a, off) in HEX_NODE_OFFSETS.iter().enumerate() {
        for d in 0..3 {
            let sign = off[d] as f64 * 2.0 - 1.0;
            g[a][d] = sign / (2.0 * h);
        }
    }
    g
}

/// Evaluate E and J at every element centroid (hexes then tets).
pub fn element_fields(mesh: &FemMesh, v: &[f64]) -> Vec<ElementField> {
    let h = mesh.h as f64;
    let hex_grad = grad_at_center(h);
    let nh = mesh.elements.len();
    let mut out = Vec::with_capacity(mesh.element_count());

    let finish = |sigma: f64, gradv: [f64; 3], center: [f32; 3]| -> ElementField {
        let e_vec = [-gradv[0], -gradv[1], -gradv[2]];
        let j_vec = [sigma * e_vec[0], sigma * e_vec[1], sigma * e_vec[2]];
        ElementField {
            center,
            e: e_vec,
            j: j_vec,
            e_mag: (e_vec[0].powi(2) + e_vec[1].powi(2) + e_vec[2].powi(2)).sqrt(),
            j_mag: (j_vec[0].powi(2) + j_vec[1].powi(2) + j_vec[2].powi(2)).sqrt(),
        }
    };

    // Hex elements (centre gradient).
    for (e, elem) in mesh.elements.iter().enumerate() {
        let sigma = mesh.element_sigma[e];
        let mut gradv = [0.0f64; 3];
        let mut center = [0.0f32; 3];
        for a in 0..8 {
            let va = v[elem[a] as usize];
            for d in 0..3 {
                gradv[d] += hex_grad[a][d] * va;
            }
            let p = mesh.nodes[elem[a] as usize];
            for d in 0..3 {
                center[d] += p[d] / 8.0;
            }
        }
        out.push(finish(sigma, gradv, center));
    }
    // Tet elements (constant gradient).
    for (t, tet) in mesh.tets.iter().enumerate() {
        let sigma = mesh.tet_sigma[t];
        let p = [
            f3(mesh.nodes[tet[0] as usize]),
            f3(mesh.nodes[tet[1] as usize]),
            f3(mesh.nodes[tet[2] as usize]),
            f3(mesh.nodes[tet[3] as usize]),
        ];
        let (_, g) = tet_gradients(p);
        let mut gradv = [0.0f64; 3];
        for a in 0..4 {
            let va = v[tet[a] as usize];
            for d in 0..3 {
                gradv[d] += g[a][d] * va;
            }
        }
        let center = [
            (p[0][0] + p[1][0] + p[2][0] + p[3][0]) as f32 / 4.0,
            (p[0][1] + p[1][1] + p[2][1] + p[3][1]) as f32 / 4.0,
            (p[0][2] + p[1][2] + p[2][2] + p[3][2]) as f32 / 4.0,
        ];
        out.push(finish(sigma, gradv, center));
    }
    let _ = nh;
    out
}

#[inline]
fn f3(p: [f32; 3]) -> [f64; 3] {
    [p[0] as f64, p[1] as f64, p[2] as f64]
}

/// Nodal forces `f = K·V` accumulated over all cells (hex + tet).
fn nodal_forces(mesh: &FemMesh, v: &[f64]) -> Vec<f64> {
    let n = mesh.node_count();
    let mut f = vec![0.0f64; n];
    let ke_unit = hex_unit_stiffness(mesh.h as f64);
    for e in 0..mesh.element_count() {
        let sigma = mesh.cell_sigma(e);
        let (nn, ke, ids) = cell_unit_stiffness(mesh, e, &ke_unit);
        let ve: [f64; 8] = std::array::from_fn(|a| if a < nn { v[ids[a] as usize] } else { 0.0 });
        for a in 0..nn {
            let mut fa = 0.0;
            for b in 0..nn {
                fa += sigma * ke[a][b] * ve[b];
            }
            f[ids[a] as usize] += fa;
        }
    }
    f
}

/// Total current through the electrodes via the **discrete reaction current**.
///
/// We form the nodal force `f = K·V` element-by-element (reusing the σ=1 element
/// matrix scaled per element).  For free interior nodes `f≈0` (current
/// conservation); at Dirichlet nodes `f` is the reaction = the current the
/// contact injects/collects.  The net current injected at the input electrode
/// equals the current collected at the output (Kirchhoff), so either sum gives
/// the through-current.
///
/// **Sign convention:** we return the net current injected at the **input**
/// (V = V_in) electrode.  For ΔV > 0 current flows input→output and this value
/// is positive.  It equals `−Σ f` over the output nodes, which is what
/// "current through the output electrode" means physically.
pub fn total_current(mesh: &FemMesh, _system: &System, v: &[f64]) -> f64 {
    let f = nodal_forces(mesh, v);
    mesh.input_nodes.iter().map(|&id| f[id as usize]).sum()
}

/// Reaction current summed over each electrode band: `(input, output)`.
///
/// By Kirchhoff/current-conservation with insulating side walls these must be
/// equal and opposite: `input + output ≈ 0`.  Exposed for the conservation
/// test.
pub fn electrode_currents(mesh: &FemMesh, _system: &System, v: &[f64]) -> (f64, f64) {
    let f = nodal_forces(mesh, v);
    let inp = mesh.input_nodes.iter().map(|&id| f[id as usize]).sum();
    let out = mesh.output_nodes.iter().map(|&id| f[id as usize]).sum();
    (inp, out)
}

/// Effective length between contacts (mm), per the chosen mode.
pub fn effective_length(mesh: &FemMesh, axis: CurrentAxis, mode: EffectiveLengthMode) -> f64 {
    let a = axis.index();
    match mode {
        EffectiveLengthMode::UserDefined { value } => value as f64,
        EffectiveLengthMode::Full => {
            let mut lo = f32::MAX;
            let mut hi = f32::MIN;
            for n in &mesh.nodes {
                lo = lo.min(n[a]);
                hi = hi.max(n[a]);
            }
            (hi - lo) as f64
        }
        EffectiveLengthMode::AutoTrimmed => {
            // Distance between the centroids of the two electrode node bands —
            // the length over which the potential actually drops.
            let mean = |ids: &[u32]| -> f64 {
                if ids.is_empty() {
                    return 0.0;
                }
                ids.iter().map(|&i| mesh.nodes[i as usize][a] as f64).sum::<f64>() / ids.len() as f64
            };
            (mean(&mesh.output_nodes) - mean(&mesh.input_nodes)).abs()
        }
    }
}

/// Effective cross-section (mm²), per the chosen mode.
pub fn effective_area(
    mesh: &FemMesh,
    axis: CurrentAxis,
    mode: CrossSectionMode,
    l_eff: f64,
) -> f64 {
    let a = axis.index();
    let (b, c) = match a {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    match mode {
        CrossSectionMode::UserDefined { value } => value as f64,
        CrossSectionMode::BoundingBox => {
            let mut lo = [f32::MAX; 3];
            let mut hi = [f32::MIN; 3];
            for n in &mesh.nodes {
                for d in 0..3 {
                    lo[d] = lo[d].min(n[d]);
                    hi[d] = hi[d].max(n[d]);
                }
            }
            (hi[b] - lo[b]) as f64 * (hi[c] - lo[c]) as f64
        }
        CrossSectionMode::Conductive => {
            // Average solid cross-section = conductive volume / length.
            let vol = conductive_volume(mesh);
            if l_eff > 0.0 {
                vol / l_eff
            } else {
                0.0
            }
        }
    }
}

/// Total conductive volume (mm³): hex voxels (h³) + tet volumes.
fn conductive_volume(mesh: &FemMesh) -> f64 {
    let hex_vol = mesh.elements.len() as f64 * (mesh.h as f64).powi(3);
    let mut tet_vol = 0.0;
    for t in &mesh.tets {
        let p = [
            f3(mesh.nodes[t[0] as usize]),
            f3(mesh.nodes[t[1] as usize]),
            f3(mesh.nodes[t[2] as usize]),
            f3(mesh.nodes[t[3] as usize]),
        ];
        tet_vol += crate::assemble::tet_gradients(p).0;
    }
    hex_vol + tet_vol
}

/// Range helper.
fn range<I: Iterator<Item = f64>>(it: I) -> [f64; 2] {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for v in it {
        lo = lo.min(v);
        hi = hi.max(v);
    }
    if !lo.is_finite() {
        [0.0, 0.0]
    } else {
        [lo, hi]
    }
}

pub fn potential_range(v: &[f64]) -> [f64; 2] {
    range(v.iter().copied())
}

pub fn j_magnitude_range(fields: &[ElementField]) -> [f64; 2] {
    range(fields.iter().map(|f| f.j_mag))
}

/// Build the full visualization payload (surface + glyphs + ranges).
pub fn build_visualization(
    result_id: u64,
    mesh: &FemMesh,
    v: &[f64],
    fields: &[ElementField],
    max_glyphs: usize,
) -> VisualizationPayload {
    // Node positions + potential.
    let mut node_positions = Vec::with_capacity(mesh.node_count() * 3);
    for n in &mesh.nodes {
        node_positions.extend_from_slice(n);
    }
    let potential: Vec<f32> = v.iter().map(|&x| x as f32).collect();

    // Boundary surface triangles (unified for hex + tet).
    let mut surface_indices = Vec::with_capacity(mesh.surface_tris.len() * 3);
    for t in &mesh.surface_tris {
        surface_indices.extend_from_slice(&[t[0], t[1], t[2]]);
    }

    // Glyphs (strided to the cap).
    let stride = if max_glyphs > 0 && fields.len() > max_glyphs {
        (fields.len() + max_glyphs - 1) / max_glyphs
    } else {
        1
    };
    let mut glyph_positions = Vec::new();
    let mut glyph_vectors = Vec::new();
    let mut glyph_magnitude = Vec::new();
    for f in fields.iter().step_by(stride) {
        glyph_positions.extend_from_slice(&f.center);
        glyph_vectors.extend_from_slice(&[f.j[0] as f32, f.j[1] as f32, f.j[2] as f32]);
        glyph_magnitude.push(f.j_mag as f32);
    }

    let pr = potential_range(v);
    let er = range(fields.iter().map(|f| f.e_mag));
    let jr = j_magnitude_range(fields);

    VisualizationPayload {
        result_id,
        node_positions,
        potential,
        surface_indices,
        glyph_positions,
        glyph_vectors,
        glyph_magnitude,
        potential_range: [pr[0] as f32, pr[1] as f32],
        e_magnitude_range: [er[0] as f32, er[1] as f32],
        j_magnitude_range: [jr[0] as f32, jr[1] as f32],
    }
}

// ── Streamlines ─────────────────────────────────────────────────────────────────

/// Pre-calculate the node-averaged current density J and flat tet spatial hash.
/// This is done once per simulation to avoid O(N) spatial index builds during UI interaction.
pub fn build_nodal_field_data(
    mesh: &FemMesh,
    fields: &[ElementField],
) -> (Vec<[f64; 3]>, Vec<u32>, Vec<u32>) {
    let n = mesh.node_count();
    let mut jn = vec![[0.0f64; 3]; n];
    let mut cnt = vec![0u32; n];
    // Average each element's J onto its nodes (hexes then tets — matches the
    // `fields` ordering produced by `element_fields`).
    for (e, cell) in mesh.cells().enumerate() {
        let j = fields[e].j;
        for &node in cell.ids() {
            let id = node as usize;
            jn[id][0] += j[0];
            jn[id][1] += j[1];
            jn[id][2] += j[2];
            cnt[id] += 1;
        }
    }
    for id in 0..n {
        if cnt[id] > 0 {
            let c = cnt[id] as f64;
            jn[id][0] /= c;
            jn[id][1] /= c;
            jn[id][2] /= c;
        }
    }

    // Spatial grid for tet point-location (flat CSR structure).
    let mut tet_bin_offsets = Vec::new();
    let mut tet_bin_indices = Vec::new();
    
    if !mesh.tets.is_empty() {
        let h = mesh.h;
        let (nx, ny, nz) = (mesh.dims[0] as i64, mesh.dims[1] as i64, mesh.dims[2] as i64);
        let n_cells = (nx * ny * nz) as usize;
        let mut cell_counts = vec![0u32; n_cells];
        
        let vox = |c: [f32; 3]| -> [i64; 3] {
            [
                ((c[0] - mesh.origin[0]) / h).floor() as i64,
                ((c[1] - mesh.origin[1]) / h).floor() as i64,
                ((c[2] - mesh.origin[2]) / h).floor() as i64,
            ]
        };

        // Pass 1: Count overlaps per grid cell
        for t in &mesh.tets {
            let mut lo = [i64::MAX; 3];
            let mut hi = [i64::MIN; 3];
            for &nd in t {
                let b = vox(mesh.nodes[nd as usize]);
                for d in 0..3 {
                    lo[d] = lo[d].min(b[d]);
                    hi[d] = hi[d].max(b[d]);
                }
            }
            for k in lo[2].max(0)..=hi[2].min(nz - 1) {
                for j in lo[1].max(0)..=hi[1].min(ny - 1) {
                    for i in lo[0].max(0)..=hi[0].min(nx - 1) {
                        let cell_idx = (k * ny + j) * nx + i;
                        cell_counts[cell_idx as usize] += 1;
                    }
                }
            }
        }

        // Pass 2: Prefix sum to compute offsets
        tet_bin_offsets = vec![0u32; n_cells + 1];
        let mut sum = 0u32;
        for c in 0..n_cells {
            tet_bin_offsets[c] = sum;
            sum += cell_counts[c];
        }
        tet_bin_offsets[n_cells] = sum;

        // Pass 3: Populate indices into flat array
        tet_bin_indices = vec![0u32; sum as usize];
        let mut write_heads = tet_bin_offsets.clone();
        
        for (ti, t) in mesh.tets.iter().enumerate() {
            let mut lo = [i64::MAX; 3];
            let mut hi = [i64::MIN; 3];
            for &nd in t {
                let b = vox(mesh.nodes[nd as usize]);
                for d in 0..3 {
                    lo[d] = lo[d].min(b[d]);
                    hi[d] = hi[d].max(b[d]);
                }
            }
            for k in lo[2].max(0)..=hi[2].min(nz - 1) {
                for j in lo[1].max(0)..=hi[1].min(ny - 1) {
                    for i in lo[0].max(0)..=hi[0].min(nx - 1) {
                        let cell_idx = ((k * ny + j) * nx + i) as usize;
                        let write_idx = write_heads[cell_idx] as usize;
                        tet_bin_indices[write_idx] = ti as u32;
                        write_heads[cell_idx] += 1;
                    }
                }
            }
        }
    }

    (jn, tet_bin_offsets, tet_bin_indices)
}

struct NodalField<'a> {
    mesh: &'a FemMesh,
    /// Node-averaged current density J, A/mm².
    jn: &'a [[f64; 3]],
    /// Node potential (for colour-by-V), V.
    vn: &'a [f64],
    /// Flat grid offsets and indices (CSR representation of the spatial hash).
    tet_bin_offsets: &'a [u32],
    tet_bin_indices: &'a [u32],
}

impl<'a> NodalField<'a> {
    fn new(
        mesh: &'a FemMesh,
        jn: &'a [[f64; 3]],
        v: &'a [f64],
        tet_bin_offsets: &'a [u32],
        tet_bin_indices: &'a [u32],
    ) -> Self {
        Self {
            mesh,
            jn,
            vn: v,
            tet_bin_offsets,
            tet_bin_indices,
        }
    }

    /// Sample (J, V) at world point `p`, or `None` outside the conductive domain.
    fn sample(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        if self.mesh.tets.is_empty() {
            self.sample_hex(p)
        } else {
            self.sample_tet(p)
        }
    }

    fn sample_hex(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        let m = self.mesh;
        let h = m.h;
        let (nx, ny, nz) = (m.dims[0], m.dims[1], m.dims[2]);
        let fi = (p[0] - m.origin[0]) / h;
        let fj = (p[1] - m.origin[1]) / h;
        let fk = (p[2] - m.origin[2]) / h;
        if fi < 0.0 || fj < 0.0 || fk < 0.0 {
            return None;
        }
        let (i, j, k) = (fi as usize, fj as usize, fk as usize);
        if i >= nx || j >= ny || k >= nz {
            return None;
        }
        if m.cell_element[(k * ny + j) * nx + i] < 0 {
            return None;
        }
        let (lx, ly, lz) = (fi - i as f32, fj - j as f32, fk - k as f32);
        let elem = &m.elements[m.cell_element[(k * ny + j) * nx + i] as usize];
        let mut jv = [0.0f64; 3];
        let mut vv = 0.0f64;
        for (l, off) in HEX_NODE_OFFSETS.iter().enumerate() {
            let wx = if off[0] == 1 { lx } else { 1.0 - lx } as f64;
            let wy = if off[1] == 1 { ly } else { 1.0 - ly } as f64;
            let wz = if off[2] == 1 { lz } else { 1.0 - lz } as f64;
            let w = wx * wy * wz;
            let nid = elem[l] as usize;
            jv[0] += self.jn[nid][0] * w;
            jv[1] += self.jn[nid][1] * w;
            jv[2] += self.jn[nid][2] * w;
            vv += self.vn[nid] * w;
        }
        Some((jv, vv))
    }

    fn sample_tet(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        let m = self.mesh;
        let h = m.h;
        let (nx, ny, nz) = (m.dims[0] as i64, m.dims[1] as i64, m.dims[2] as i64);
        let i = ((p[0] - m.origin[0]) / h).floor() as i64;
        let j = ((p[1] - m.origin[1]) / h).floor() as i64;
        let k = ((p[2] - m.origin[2]) / h).floor() as i64;
        if i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz {
            return None;
        }
        let cell_idx = (k * ny + j) * nx + i;
        let start = self.tet_bin_offsets[cell_idx as usize] as usize;
        let end = self.tet_bin_offsets[cell_idx as usize + 1] as usize;
        for idx in start..end {
            let ti = self.tet_bin_indices[idx] as usize;
            let t = &m.tets[ti];
            let pts = [
                f3(m.nodes[t[0] as usize]),
                f3(m.nodes[t[1] as usize]),
                f3(m.nodes[t[2] as usize]),
                f3(m.nodes[t[3] as usize]),
            ];
            if let Some(w) = tet_bary([p[0] as f64, p[1] as f64, p[2] as f64], pts) {
                let mut jv = [0.0f64; 3];
                let mut vv = 0.0f64;
                for a in 0..4 {
                    let nid = t[a] as usize;
                    jv[0] += self.jn[nid][0] * w[a];
                    jv[1] += self.jn[nid][1] * w[a];
                    jv[2] += self.jn[nid][2] * w[a];
                    vv += self.vn[nid] * w[a];
                }
                return Some((jv, vv));
            }
        }
        None
    }

    /// Like [`Self::sample`], but a point outside the meshed body takes the
    /// value at the nearest point of the body (up to [`NEAREST_CELLS`] cells
    /// away), so the smooth surface of the real filaments is coloured
    /// everywhere.
    ///
    /// The voxel or tet body only approximates the filaments: on curved faces
    /// and at the necks between layers many surface vertices lie outside it,
    /// often by more than half a cell. Probing a few offsets of h/2 left them
    /// without a value, and they were drawn as the bottom of the scale — blue
    /// streaks in the middle of a 0.5 V region.
    fn sample_or_nearest(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        if let Some(s) = self.sample(p) {
            return Some(s);
        }
        if self.mesh.tets.is_empty() {
            self.nearest_hex(p)
        } else {
            self.nearest_tet(p)
        }
    }

    /// Cells of the grid around `p` (Chebyshev radius ≤ NEAREST_CELLS), as
    /// in-range `(i, j, k)`.
    fn cells_around(&self, p: [f32; 3]) -> impl Iterator<Item = (usize, usize, usize)> + '_ {
        let m = self.mesh;
        let c = [
            ((p[0] - m.origin[0]) / m.h).floor() as i64,
            ((p[1] - m.origin[1]) / m.h).floor() as i64,
            ((p[2] - m.origin[2]) / m.h).floor() as i64,
        ];
        let r = NEAREST_CELLS;
        let dims = [m.dims[0] as i64, m.dims[1] as i64, m.dims[2] as i64];
        (-r..=r).flat_map(move |dk| {
            (-r..=r).flat_map(move |dj| {
                (-r..=r).filter_map(move |di| {
                    let (i, j, k) = (c[0] + di, c[1] + dj, c[2] + dk);
                    if i < 0 || j < 0 || k < 0 || i >= dims[0] || j >= dims[1] || k >= dims[2] {
                        None
                    } else {
                        Some((i as usize, j as usize, k as usize))
                    }
                })
            })
        })
    }

    fn nearest_hex(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        let m = self.mesh;
        let h = m.h;
        let (nx, ny) = (m.dims[0], m.dims[1]);
        let mut best: Option<[f32; 3]> = None;
        let mut best_d = f32::MAX;
        for (i, j, k) in self.cells_around(p) {
            if m.cell_element[(k * ny + j) * nx + i] < 0 {
                continue;
            }
            // Closest point of the cell box, kept a hair inside the cell so
            // `sample_hex` resolves to this cell.
            let lo = [
                m.origin[0] + i as f32 * h,
                m.origin[1] + j as f32 * h,
                m.origin[2] + k as f32 * h,
            ];
            let eps = 1e-3 * h;
            let q = [
                p[0].clamp(lo[0] + eps, lo[0] + h - eps),
                p[1].clamp(lo[1] + eps, lo[1] + h - eps),
                p[2].clamp(lo[2] + eps, lo[2] + h - eps),
            ];
            let d = (q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2) + (q[2] - p[2]).powi(2);
            if d < best_d {
                best_d = d;
                best = Some(q);
            }
        }
        best.and_then(|q| self.sample_hex(q))
    }

    fn nearest_tet(&self, p: [f32; 3]) -> Option<([f64; 3], f64)> {
        let m = self.mesh;
        let (nx, ny) = (m.dims[0], m.dims[1]);
        let pd = [p[0] as f64, p[1] as f64, p[2] as f64];
        let mut best: Option<(usize, [f64; 4])> = None;
        let mut best_d = f64::MAX;
        for (i, j, k) in self.cells_around(p) {
            let cell = (k * ny + j) * nx + i;
            let (start, end) = (
                self.tet_bin_offsets[cell] as usize,
                self.tet_bin_offsets[cell + 1] as usize,
            );
            for idx in start..end {
                let ti = self.tet_bin_indices[idx] as usize;
                let t = &m.tets[ti];
                let pts = [
                    f3(m.nodes[t[0] as usize]),
                    f3(m.nodes[t[1] as usize]),
                    f3(m.nodes[t[2] as usize]),
                    f3(m.nodes[t[3] as usize]),
                ];
                let Some(w) = tet_bary_clamped(pd, pts) else { continue };
                let mut q = [0.0f64; 3];
                for a in 0..4 {
                    for c in 0..3 {
                        q[c] += w[a] * pts[a][c];
                    }
                }
                let d = (q[0] - pd[0]).powi(2) + (q[1] - pd[1]).powi(2) + (q[2] - pd[2]).powi(2);
                if d < best_d {
                    best_d = d;
                    best = Some((ti, w));
                }
            }
        }
        let (ti, w) = best?;
        let t = &m.tets[ti];
        let mut jv = [0.0f64; 3];
        let mut vv = 0.0f64;
        for a in 0..4 {
            let nid = t[a] as usize;
            jv[0] += self.jn[nid][0] * w[a];
            jv[1] += self.jn[nid][1] * w[a];
            jv[2] += self.jn[nid][2] * w[a];
            vv += self.vn[nid] * w[a];
        }
        Some((jv, vv))
    }
}

/// How far (in cells) a surface point may lie outside the meshed body and still
/// take its value from the nearest point of the body. Three cells cover the
/// voxel staircase on a filament of a few cells across without reaching into a
/// neighbouring filament of another layer.
const NEAREST_CELLS: i64 = 3;

/// Barycentric weights of the point of tet `pts` nearest to `p`, approximated
/// by clamping negative weights to zero and renormalising.
fn tet_bary_clamped(p: [f64; 3], pts: [[f64; 3]; 4]) -> Option<[f64; 4]> {
    let v0 = sub(pts[1], pts[0]);
    let v1 = sub(pts[2], pts[0]);
    let v2 = sub(pts[3], pts[0]);
    let vp = sub(p, pts[0]);
    let det = dot(v0, cross(v1, v2));
    if det.abs() < 1e-18 {
        return None;
    }
    let b1 = dot(vp, cross(v1, v2)) / det;
    let b2 = dot(v0, cross(vp, v2)) / det;
    let b3 = dot(v0, cross(v1, vp)) / det;
    let mut w = [1.0 - b1 - b2 - b3, b1, b2, b3];
    for x in w.iter_mut() {
        *x = x.max(0.0);
    }
    let s: f64 = w.iter().sum();
    if s <= 0.0 {
        return None;
    }
    Some([w[0] / s, w[1] / s, w[2] / s, w[3] / s])
}


/// Barycentric weights of `p` in tet `pts`, or `None` if outside (small tol).
fn tet_bary(p: [f64; 3], pts: [[f64; 3]; 4]) -> Option<[f64; 4]> {
    let v0 = sub(pts[1], pts[0]);
    let v1 = sub(pts[2], pts[0]);
    let v2 = sub(pts[3], pts[0]);
    let vp = sub(p, pts[0]);
    let det = dot(v0, cross(v1, v2));
    if det.abs() < 1e-18 {
        return None;
    }
    let b1 = dot(vp, cross(v1, v2)) / det;
    let b2 = dot(v0, cross(vp, v2)) / det;
    let b3 = dot(v0, cross(v1, vp)) / det;
    let b0 = 1.0 - b1 - b2 - b3;
    let eps = -1e-5;
    if b0 >= eps && b1 >= eps && b2 >= eps && b3 >= eps {
        Some([b0, b1, b2, b3])
    } else {
        None
    }
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// Sample (potential, |J|) at arbitrary query points — used to colour the real
/// smooth scaffold mesh with the FEM field (contour-accurate rainbow).  A point
/// outside the meshed body takes the value of the nearest point of the body
/// within `NEAREST_CELLS` cells; farther points return `NaN`.
pub fn sample_points(
    mesh: &FemMesh,
    v: &[f64],
    fields: &[ElementField],
    points: &[[f32; 3]],
) -> (Vec<f32>, Vec<f32>) {
    let (jn, offsets, indices) = build_nodal_field_data(mesh, fields);
    sample_points_cached(mesh, v, &jn, &offsets, &indices, points, None).unwrap()
}

pub fn sample_points_cached(
    mesh: &FemMesh,
    v: &[f64],
    jn: &[[f64; 3]],
    tet_bin_offsets: &[u32],
    tet_bin_indices: &[u32],
    points: &[[f32; 3]],
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    let field = NodalField::new(mesh, jn, v, tet_bin_offsets, tet_bin_indices);
    let mut pot = Vec::with_capacity(points.len());
    let mut jmag = Vec::with_capacity(points.len());
    for (idx, &p) in points.iter().enumerate() {
        if idx % 1024 == 0 {
            if let Some(ref c) = cancel {
                if c.load(std::sync::atomic::Ordering::Relaxed) {
                    return Err("cancelled".to_string());
                }
            }
        }
        match field.sample_or_nearest(p) {
            Some((j, vv)) => {
                pot.push(vv as f32);
                jmag.push((j[0] * j[0] + j[1] * j[1] + j[2] * j[2]).sqrt() as f32);
            }
            None => {
                pot.push(f32::NAN);
                jmag.push(f32::NAN);
            }
        }
    }
    Ok((pot, jmag))
}

/// Integrate current-flow streamlines that stay strictly inside the conductive
/// scaffold body (they terminate the instant they would leave a filament).
///
/// Best-practice scheme:
/// * **RK4** integration of the *unit* J direction → smooth, accurate curves
///   whose step length is geometric (independent of |J|).
/// * **Source-face seeding** (default): seeds sit on the source electrode and
///   the line follows the current *downstream* to ground, so the streamlines
///   visibly run the length of the scaffold along its filaments and read in the
///   true current direction.  `Volume` mode keeps the old volume seeding.
pub fn streamlines(
    result_id: u64,
    mesh: &FemMesh,
    v: &[f64],
    fields: &[ElementField],
    axis: CurrentAxis,
    opts: StreamlineOptions,
) -> StreamlinePayload {
    let (jn, offsets, indices) = build_nodal_field_data(mesh, fields);
    streamlines_cached(
        result_id,
        mesh,
        v,
        fields,
        &jn,
        &offsets,
        &indices,
        axis,
        opts,
        None,
    )
    .unwrap()
}

pub fn streamlines_cached(
    result_id: u64,
    mesh: &FemMesh,
    v: &[f64],
    fields: &[ElementField],
    jn: &[[f64; 3]],
    tet_bin_offsets: &[u32],
    tet_bin_indices: &[u32],
    axis: CurrentAxis,
    opts: StreamlineOptions,
    cancel: Option<&std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<StreamlinePayload, String> {
    let field = NodalField::new(mesh, jn, v, tet_bin_offsets, tet_bin_indices);
    let h = mesh.h;
    let step = (opts.step_scale.max(0.05) * h) as f64;
    let max_steps = opts.max_steps.max(2);
    let seed_stride = opts.seed_stride.max(1);
    // Minimum advance to keep before recording a vertex (decimate dense points).
    let min_seg = (0.35 * h) as f64;

    let mut positions: Vec<f32> = Vec::new();
    let mut scalar: Vec<f32> = Vec::new();
    let mut counts: Vec<u32> = Vec::new();

    // Unit J direction at a point (or None outside the body).
    let dir = |p: [f32; 3]| -> Option<([f64; 3], f64, f64)> {
        let (j, vv) = field.sample(p)?;
        let mag = (j[0] * j[0] + j[1] * j[1] + j[2] * j[2]).sqrt();
        if mag <= 0.0 {
            return None;
        }
        Some(([j[0] / mag, j[1] / mag, j[2] / mag], mag, vv))
    };

    // One RK4 streamline from `seed` in `sign` (+1 downstream / -1 upstream).
    let integrate = |seed: [f32; 3], sign: f64,
                     positions: &mut Vec<f32>,
                     scalar: &mut Vec<f32>,
                     counts: &mut Vec<u32>| -> Result<(), String> {
        let start_len = positions.len();
        let start_scalar = scalar.len();
        let mut p = seed;
        let mut verts = 0u32;
        let mut last_rec = [f32::INFINITY; 3];

        for _ in 0..max_steps {
            if let Some(ref c) = cancel {
                if c.load(std::sync::atomic::Ordering::Relaxed) {
                    return Err("cancelled".to_string());
                }
            }
            let Some((_d0, mag, vv)) = dir(p) else { break };

            // Record (decimated) vertex.
            let moved = {
                let dx = p[0] - last_rec[0];
                let dy = p[1] - last_rec[1];
                let dz = p[2] - last_rec[2];
                ((dx * dx + dy * dy + dz * dz) as f64).sqrt()
            };
            if verts == 0 || moved >= min_seg {
                positions.extend_from_slice(&p);
                scalar.push(if opts.color_by_potential { vv as f32 } else { mag as f32 });
                verts += 1;
                last_rec = p;
            }

            // RK4 on the unit direction field f(p) = sign * Ĵ(p).
            let eval = |q: [f32; 3]| dir(q).map(|(d, _, _)| [d[0] * sign, d[1] * sign, d[2] * sign]);
            let Some(k1) = eval(p) else { break };
            let s = step as f32;
            let p2 = [p[0] + k1[0] as f32 * s * 0.5, p[1] + k1[1] as f32 * s * 0.5, p[2] + k1[2] as f32 * s * 0.5];
            let k2 = eval(p2).unwrap_or(k1);
            let p3 = [p[0] + k2[0] as f32 * s * 0.5, p[1] + k2[1] as f32 * s * 0.5, p[2] + k2[2] as f32 * s * 0.5];
            let k3 = eval(p3).unwrap_or(k2);
            let p4 = [p[0] + k3[0] as f32 * s, p[1] + k3[1] as f32 * s, p[2] + k3[2] as f32 * s];
            let k4 = eval(p4).unwrap_or(k3);
            let dpx = (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0]) / 6.0;
            let dpy = (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1]) / 6.0;
            let dpz = (k1[2] + 2.0 * k2[2] + 2.0 * k3[2] + k4[2]) / 6.0;
            p = [p[0] + dpx as f32 * s, p[1] + dpy as f32 * s, p[2] + dpz as f32 * s];
        }

        if verts < 2 {
            positions.truncate(start_len);
            scalar.truncate(start_scalar);
        } else {
            counts.push(verts);
        }
        Ok(())
    };

    match opts.seed_mode {
        SeedMode::SourceFace => {
            // Seed at elements touching the source electrode and follow the
            // current downstream (+Ĵ points source→ground).  Each element is
            // sub-sampled across its cross-section (perpendicular to the current
            // axis) so many streamlines can be packed into each filament.
            let src: HashSet<u32> = mesh.input_nodes.iter().copied().collect();
            let a = axis.index();
            let (b, c) = match a {
                0 => (1, 2),
                1 => (0, 2),
                _ => (0, 1),
            };
            let n = opts.seed_subdiv.max(1);
            // Offsets in [-0.5h(1-1/n) .. +0.5h(1-1/n)] across the cross-section.
            let offs: Vec<f32> = (0..n)
                .map(|i| {
                    if n == 1 {
                        0.0
                    } else {
                        (i as f32 / (n as f32 - 1.0) - 0.5) * h * (1.0 - 1.0 / n as f32) * 2.0
                    }
                })
                .collect();
            let mut seed_idx = 0usize;
            for (e, cell) in mesh.cells().enumerate() {
                if let Some(ref c) = cancel {
                    if c.load(std::sync::atomic::Ordering::Relaxed) {
                        return Err("cancelled".to_string());
                    }
                }
                if !cell.ids().iter().any(|n| src.contains(n)) {
                    continue;
                }
                if seed_idx % seed_stride == 0 {
                    for &ob in &offs {
                        for &oc in &offs {
                            let mut s = fields[e].center;
                            s[b] += ob;
                            s[c] += oc;
                            integrate(s, 1.0, &mut positions, &mut scalar, &mut counts)?;
                        }
                    }
                }
                seed_idx += 1;
            }
        }
        SeedMode::Volume => {
            for (e, f) in fields.iter().enumerate() {
                if let Some(ref c) = cancel {
                    if c.load(std::sync::atomic::Ordering::Relaxed) {
                        return Err("cancelled".to_string());
                    }
                }
                if e % seed_stride != 0 {
                    continue;
                }
                match opts.direction {
                    StreamlineDirection::Forward => {
                        integrate(f.center, 1.0, &mut positions, &mut scalar, &mut counts)?;
                    }
                    StreamlineDirection::Backward => {
                        integrate(f.center, -1.0, &mut positions, &mut scalar, &mut counts)?;
                    }
                    StreamlineDirection::Both => {
                        integrate(f.center, 1.0, &mut positions, &mut scalar, &mut counts)?;
                        integrate(f.center, -1.0, &mut positions, &mut scalar, &mut counts)?;
                    }
                }
            }
        }
    }

    let sr = range(scalar.iter().map(|&x| x as f64));
    Ok(StreamlinePayload {
        result_id,
        positions,
        scalar,
        counts,
        scalar_range: [sr[0] as f32, sr[1] as f32],
    })
}

/// Sample the field on a cut plane (scalar potential + J vectors per element
/// whose centroid falls inside the slab).
pub fn cut_plane(
    result_id: u64,
    mesh: &FemMesh,
    v: &[f64],
    fields: &[ElementField],
    opts: CutPlaneOptions,
) -> CutPlanePayload {
    let a = opts.axis.index();
    let half = opts.thickness.unwrap_or(mesh.h * 0.5).max(mesh.h * 0.5);

    let mut positions = Vec::new();
    let mut potential = Vec::new();
    let mut current_density = Vec::new();
    let mut magnitude = Vec::new();

    for (f, cell) in fields.iter().zip(mesh.cells()) {
        if (f.center[a] - opts.position).abs() > half {
            continue;
        }
        // Element-centroid potential = mean of its nodal potentials.
        let ids = cell.ids();
        let vc = ids.iter().map(|&n| v[n as usize]).sum::<f64>() / ids.len() as f64;
        positions.extend_from_slice(&f.center);
        potential.push(vc as f32);
        current_density.extend_from_slice(&[f.j[0] as f32, f.j[1] as f32, f.j[2] as f32]);
        magnitude.push(f.j_mag as f32);
    }

    let pr = range(potential.iter().map(|&x| x as f64));
    let jr = range(magnitude.iter().map(|&x| x as f64));
    CutPlanePayload {
        result_id,
        positions,
        potential,
        current_density,
        magnitude,
        potential_range: [pr[0] as f32, pr[1] as f32],
        j_magnitude_range: [jr[0] as f32, jr[1] as f32],
    }
}
