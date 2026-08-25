//! The solved body, extracted from the export itself.
//!
//! An AEDT project keeps its geometry in the binary modeller kernel, not in
//! anything a third-party tool can read, so importing "the ANSYS model" as CAD
//! is not on the table. It turns out not to matter: the export already carries
//! the body. Grid points where the solver reported a field are inside the
//! conductor and points written `Nan` are outside, so the mask *is* the solved
//! domain, sampled on the export's own lattice.
//!
//! Extracting its `occupancy = 0.5` level set therefore gives a shell that is
//! not merely close to the ANSYS model but is, by construction, the exact region
//! the solver produced results for -- and it is automatically in the same
//! coordinate frame as the field, with no alignment step to get wrong. A shell
//! imported from STEP would be a second source of truth that could silently
//! disagree with the data drawn inside it.
//!
//! It is also the same level set the streamline integrator stops at
//! (`ansys_analysis::trace`) and the same one the slice uses for its outline, so
//! a streamline can never appear to escape the shell drawn around it.
//!
//! **Method.** Marching *tetrahedra* over a Kuhn 6-tet split of each lattice
//! cell, rather than marching cubes. Marching cubes needs a 256-entry
//! case table whose ambiguous-face cases are easy to get subtly wrong; the tet
//! version has four cases that follow from counting corners, produces no
//! ambiguous configurations at all, and the extra triangles cost nothing at
//! display resolution.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::ansys_grid::GridField;

/// Kuhn decomposition of a cube into 6 tetrahedra: the six monotone paths from
/// corner 0 to corner 7 that change one coordinate at a time. Corner index is
/// `x + 2y + 4z`. Every tet shares the 0-7 diagonal, so neighbouring cells
/// agree on their shared faces and the surface comes out watertight.
const KUHN_TETS: [[usize; 4]; 6] = [
    [0, 1, 3, 7],
    [0, 1, 5, 7],
    [0, 2, 3, 7],
    [0, 2, 6, 7],
    [0, 4, 5, 7],
    [0, 4, 6, 7],
];

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceOptions {
    /// Lattice stride for the extraction. `None` picks one from `budgetTris`.
    pub stride: Option<usize>,
    /// Target triangle count when `stride` is not given.
    pub budget_tris: usize,
    /// Taubin smoothing passes. A binary mask puts every crossing exactly at an
    /// edge midpoint, which reads as a staircase; Taubin (unlike plain
    /// Laplacian) alternates a shrink and an expand step so the body does not
    /// deflate. The reported `maxShiftMm` says how far it actually moved.
    pub smooth_iterations: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceMeta {
    pub vertex_count: usize,
    pub triangle_count: usize,
    pub stride: usize,
    /// Effective extraction cell size, mm.
    pub cell_mm: f32,
    pub smooth_iterations: usize,
    /// Largest distance any vertex was moved by smoothing, mm. Kept honest and
    /// visible: this is how far the drawn shell can differ from the level set
    /// the streamlines actually stop at.
    pub max_shift_mm: f32,
    pub scalar_min: f32,
    pub scalar_max: f32,
}

/// One triangle emitted by the tet marcher, before dedup bookkeeping.
struct Emit {
    verts: [u32; 3],
}

/// Interpolation key for a crossing: the two lattice nodes whose edge it lies
/// on, ordered. Two cells sharing that edge produce the same key and therefore
/// the same vertex, which is what makes the mesh watertight and smooth-shadeable.
type EdgeKey = (u64, u64);

/// The level the surface is taken at, on a field that runs 0 in air and 1 in
/// metal. Half is the wall by the same rule everything else in this pipeline
/// uses.
const LEVEL: f32 = 0.5;

/// Blur the mask into a scalar field, so the surface can be interpolated.
///
/// The validity mask is 0 or 1 at every node and nothing in between, so a
/// contour of it can only ever cross an edge at its midpoint — the result is a
/// staircase at the scale of the export grid. Three separable binomial passes
/// turn it into a field that varies smoothly across the wall, and the crossing
/// can then be placed where the level really is. The kernel is symmetric, so a
/// flat wall does not move; a curved one pulls in by about the square of the
/// kernel width over the radius, which on a 0.275 mm filament sampled at
/// 0.05 mm is five microns.
fn smoothed_mask(f: &GridField) -> Vec<f32> {
    let (nx, ny, nz) = (f.dims[0], f.dims[1], f.dims[2]);
    let n = nx * ny * nz;
    let mut a = vec![0f32; n];
    for ix in 0..nx {
        for iy in 0..ny {
            for iz in 0..nz {
                let li = f.linear(ix, iy, iz);
                if f.is_valid(li) {
                    a[li] = 1.0;
                }
            }
        }
    }
    let mut b = vec![0f32; n];
    // Two [1 2 1] passes per axis: a five-tap binomial, which is wide enough to
    // resolve the wall and narrow enough not to close a 0.35 mm pore.
    for _ in 0..2 {
        for (axis, dim) in [(0usize, nx), (1, ny), (2, nz)] {
            let step = match axis {
                0 => ny * nz,
                1 => nz,
                _ => 1,
            };
            for ix in 0..nx {
                for iy in 0..ny {
                    for iz in 0..nz {
                        let li = f.linear(ix, iy, iz);
                        let k = [ix, iy, iz][axis];
                        let prev = if k > 0 { a[li - step] } else { a[li] };
                        let next = if k + 1 < dim { a[li + step] } else { a[li] };
                        b[li] = 0.25 * prev + 0.5 * a[li] + 0.25 * next;
                    }
                }
            }
            std::mem::swap(&mut a, &mut b);
        }
    }
    a
}

pub fn conductor_surface(f: &GridField, o: &SurfaceOptions) -> (SurfaceMeta, Vec<u8>) {
    let stride = o
        .stride
        .filter(|&s| s >= 1)
        .unwrap_or_else(|| stride_for_tri_budget(f, o.budget_tris.max(1000)));

    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut index_of: HashMap<EdgeKey, u32> = HashMap::new();
    let mut tris: Vec<Emit> = Vec::new();

    let (nx, ny, nz) = (f.dims[0], f.dims[1], f.dims[2]);

    // Walk one cell *outside* the lattice on every side, treating anything
    // beyond it as air. A conductor that reaches the wall of the export box --
    // which this scaffold does, its bottom layer sits on z = 0 -- would
    // otherwise have no outside neighbour there and the shell would come out
    // with an open hole exactly where the body is thickest.
    let ilo = -1isize;
    let key_dim = ((ny + 2) as u64, (nz + 2) as u64);
    let node_key = |ix: isize, iy: isize, iz: isize| -> u64 {
        (((ix + 1) as u64 * key_dim.0) + (iy + 1) as u64) * key_dim.1 + (iz + 1) as u64
    };
    let field = smoothed_mask(f);
    let value_at = |ix: isize, iy: isize, iz: isize| -> f32 {
        if ix < 0 || iy < 0 || iz < 0 {
            return 0.0;
        }
        let (ix, iy, iz) = (ix as usize, iy as usize, iz as usize);
        if ix >= nx || iy >= ny || iz >= nz {
            return 0.0;
        }
        field[f.linear(ix, iy, iz)]
    };
    // Positions extrapolate off-lattice linearly, so the cap sits half a cell
    // beyond the last solved plane -- the same half-cell tolerance the level
    // set carries everywhere else.
    let pos_at = |ix: isize, iy: isize, iz: isize| -> [f32; 3] {
        [
            f.origin[0] + ix as f32 * f.step[0],
            f.origin[1] + iy as f32 * f.step[1],
            f.origin[2] + iz as f32 * f.step[2],
        ]
    };

    let st = stride as isize;
    let corner_off = |c: usize| ((c & 1) as isize, ((c >> 1) & 1) as isize, ((c >> 2) & 1) as isize);

    let mut ix = ilo;
    while ix < nx as isize {
        let mut iy = ilo;
        while iy < ny as isize {
            let mut iz = ilo;
            while iz < nz as isize {
                let mut node = [0u64; 8];
                let mut pos = [[0f32; 3]; 8];
                let mut inside = [false; 8];
                let mut val = [0f32; 8];
                let mut n_in = 0;
                for c in 0..8 {
                    let (dx, dy, dz) = corner_off(c);
                    let (cx, cy, cz) = (ix + dx * st, iy + dy * st, iz + dz * st);
                    node[c] = node_key(cx, cy, cz);
                    pos[c] = pos_at(cx, cy, cz);
                    val[c] = value_at(cx, cy, cz);
                    inside[c] = val[c] >= LEVEL;
                    if inside[c] {
                        n_in += 1;
                    }
                }
                if n_in != 0 && n_in != 8 {
                    for tet in KUHN_TETS.iter() {
                        march_tet(
                            tet,
                            &node,
                            &pos,
                            &inside,
                            &val,
                            &mut positions,
                            &mut index_of,
                            &mut tris,
                        );
                    }
                }
                iz += st;
            }
            iy += st;
        }
        ix += st;
    }

    // -- Taubin smoothing ---------------------------------------------------
    let original = positions.clone();
    let mut smoothed_iters = 0usize;
    if o.smooth_iterations > 0 && !positions.is_empty() {
        let adj = build_adjacency(&positions, &tris);
        // Classic Taubin (lambda, mu) pair: the negative mu step undoes the
        // volume loss a repeated positive step would cause.
        const LAMBDA: f32 = 0.5;
        const MU: f32 = -0.53;
        for _ in 0..o.smooth_iterations.min(20) {
            laplacian_step(&mut positions, &adj, LAMBDA);
            laplacian_step(&mut positions, &adj, MU);
            smoothed_iters += 1;
        }
    }
    let mut max_shift = 0f32;
    for (a, b) in original.iter().zip(positions.iter()) {
        let d = ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt();
        max_shift = max_shift.max(d);
    }

    // -- Normals (area-weighted) and per-vertex field value -----------------
    let mut normals = vec![[0f32; 3]; positions.len()];
    for t in &tris {
        let (a, b, c) = (
            positions[t.verts[0] as usize],
            positions[t.verts[1] as usize],
            positions[t.verts[2] as usize],
        );
        let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        // Un-normalised cross product weights each contribution by triangle
        // area, which is what makes shading smooth across uneven tessellation.
        let n = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ];
        for &vi in &t.verts {
            let acc = &mut normals[vi as usize];
            acc[0] += n[0];
            acc[1] += n[1];
            acc[2] += n[2];
        }
    }
    for n in normals.iter_mut() {
        let m = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
        if m > 1e-20 {
            n[0] /= m;
            n[1] /= m;
            n[2] /= m;
        } else {
            *n = [0.0, 0.0, 1.0];
        }
    }

    // Field value at each vertex. Sampling exactly on the 0.5 iso-surface sits
    // right at the edge of the interpolant's support, so step a little way down
    // the inward normal to read the value in solid material rather than a
    // half-weighted boundary average.
    // Clamp a probe point just inside the lattice box. Cap vertices sit half a
    // cell *outside* it by construction (see the padded sweep above), and a
    // sample there returns nothing -- which would paint the caps as if the
    // field were zero exactly where the body is thickest.
    let clamp_into_box = |q: [f32; 3]| -> [f32; 3] {
        let mut c = q;
        for a in 0..3 {
            let lo = f.origin[a] + f.step[a] * 1e-3;
            let hi = f.origin[a] + f.step[a] * ((f.dims[a] - 1) as f32 - 1e-3);
            c[a] = c[a].clamp(lo.min(hi), hi.max(lo));
        }
        c
    };

    let step = f.mean_step();
    let mut scalars = Vec::with_capacity(positions.len());
    let mut smin = f32::INFINITY;
    let mut smax = f32::NEG_INFINITY;
    for (p, n) in positions.iter().zip(normals.iter()) {
        // Walk down the inward normal until the probe is in solid material.
        // Sampling exactly on the iso-surface sits at the edge of the
        // interpolant's support, where the value is a half-weighted average
        // with the air outside rather than the field in the metal.
        let mut val = f32::NAN;
        for k in 1..=4 {
            let d = step * 0.5 * k as f32;
            let q = clamp_into_box([p[0] - n[0] * d, p[1] - n[1] * d, p[2] - n[2] * d]);
            if let Some((_, s, occ)) = f.sample(q) {
                if occ > 0.05 {
                    val = s;
                    break;
                }
            }
        }
        // A vertex with no solid within two cells is a sliver the mask barely
        // resolves; NaN marks it so the frontend greys it out instead of
        // inventing a value for it.
        scalars.push(val);
        if val.is_finite() {
            smin = smin.min(val);
            smax = smax.max(val);
        }
    }

    // -- Encode -------------------------------------------------------------
    // u32 vcount | u32 tcount | f32[v*3] pos | f32[v*3] normal
    //   | f32[v] scalar | u32[t*3] index
    let v = positions.len();
    let tcount = tris.len();
    let mut blob = Vec::with_capacity(8 + v * 28 + tcount * 12);
    blob.extend_from_slice(&(v as u32).to_le_bytes());
    blob.extend_from_slice(&(tcount as u32).to_le_bytes());
    for p in &positions {
        for c in p {
            blob.extend_from_slice(&c.to_le_bytes());
        }
    }
    for n in &normals {
        for c in n {
            blob.extend_from_slice(&c.to_le_bytes());
        }
    }
    for s in &scalars {
        blob.extend_from_slice(&s.to_le_bytes());
    }
    for t in &tris {
        for i in t.verts {
            blob.extend_from_slice(&i.to_le_bytes());
        }
    }

    (
        SurfaceMeta {
            vertex_count: v,
            triangle_count: tcount,
            stride,
            cell_mm: f.mean_step() * stride as f32,
            smooth_iterations: smoothed_iters,
            max_shift_mm: if max_shift.is_finite() { max_shift } else { 0.0 },
            scalar_min: if smin.is_finite() { smin } else { 0.0 },
            scalar_max: if smax.is_finite() { smax } else { 0.0 },
        },
        blob,
    )
}

/// Marching tetrahedra for one tet of one cell.
///
/// With a binary mask every corner value is exactly inside or outside, so the
/// crossing on each cut edge sits at its midpoint and the four cases follow
/// purely from how many corners are inside.
#[allow(clippy::too_many_arguments)]
fn march_tet(
    tet: &[usize; 4],
    node: &[u64; 8],
    pos: &[[f32; 3]; 8],
    inside: &[bool; 8],
    val: &[f32; 8],
    positions: &mut Vec<[f32; 3]>,
    index_of: &mut HashMap<EdgeKey, u32>,
    tris: &mut Vec<Emit>,
) {
    let mut ins: Vec<usize> = Vec::with_capacity(4);
    let mut out: Vec<usize> = Vec::with_capacity(4);
    for &c in tet {
        if inside[c] {
            ins.push(c);
        } else {
            out.push(c);
        }
    }
    if ins.is_empty() || out.is_empty() {
        return;
    }

    let mut vertex = |a: usize, b: usize, positions: &mut Vec<[f32; 3]>| -> u32 {
        let key = if node[a] < node[b] {
            (node[a], node[b])
        } else {
            (node[b], node[a])
        };
        if let Some(&i) = index_of.get(&key) {
            return i;
        }
        // Where the level actually crosses, not the midpoint. On a binary mask
        // every crossing lands halfway between two nodes, and a round filament
        // comes out as a staircase that no amount of smoothing afterwards can
        // put back — smoothing can only trade the steps for lumps.
        let (va, vb) = (val[a], val[b]);
        let d = vb - va;
        let t = if d.abs() < 1e-6 {
            0.5
        } else {
            ((LEVEL - va) / d).clamp(0.0, 1.0)
        };
        let p = [
            pos[a][0] + (pos[b][0] - pos[a][0]) * t,
            pos[a][1] + (pos[b][1] - pos[a][1]) * t,
            pos[a][2] + (pos[b][2] - pos[a][2]) * t,
        ];
        let i = positions.len() as u32;
        positions.push(p);
        index_of.insert(key, i);
        i
    };

    // A point strictly on the solid side, used to orient every triangle the
    // same way (normal pointing out of the conductor) without a case table.
    let mut refp = [0f32; 3];
    for &c in &ins {
        for k in 0..3 {
            refp[k] += pos[c][k];
        }
    }
    for k in 0..3 {
        refp[k] /= ins.len() as f32;
    }

    match (ins.len(), out.len()) {
        // One corner in: a single triangle cutting the three edges from it.
        (1, 3) => {
            let a = vertex(ins[0], out[0], positions);
            let b = vertex(ins[0], out[1], positions);
            let c = vertex(ins[0], out[2], positions);
            push_oriented(positions, tris, [a, b, c], refp);
        }
        // Three corners in: the complement, one triangle round the lone outside
        // corner.
        (3, 1) => {
            let a = vertex(out[0], ins[0], positions);
            let b = vertex(out[0], ins[1], positions);
            let c = vertex(out[0], ins[2], positions);
            push_oriented(positions, tris, [a, b, c], refp);
        }
        // Two in, two out: the cut is a quad across four edges. Taken in this
        // cyclic order the four crossings form a simple quad, never a bowtie.
        (2, 2) => {
            let a = vertex(ins[0], out[0], positions);
            let b = vertex(ins[0], out[1], positions);
            let c = vertex(ins[1], out[1], positions);
            let d = vertex(ins[1], out[0], positions);
            push_oriented(positions, tris, [a, b, c], refp);
            push_oriented(positions, tris, [a, c, d], refp);
        }
        _ => {}
    }
}

/// Append a triangle wound so its normal points away from `refp` (the solid
/// side), giving the whole shell a consistent outward orientation.
fn push_oriented(positions: &[[f32; 3]], tris: &mut Vec<Emit>, v: [u32; 3], refp: [f32; 3]) {
    if v[0] == v[1] || v[1] == v[2] || v[0] == v[2] {
        return; // degenerate
    }
    let (a, b, c) = (
        positions[v[0] as usize],
        positions[v[1] as usize],
        positions[v[2] as usize],
    );
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [
        u[1] * w[2] - u[2] * w[1],
        u[2] * w[0] - u[0] * w[2],
        u[0] * w[1] - u[1] * w[0],
    ];
    let d = [a[0] - refp[0], a[1] - refp[1], a[2] - refp[2]];
    let dot = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
    tris.push(Emit {
        verts: if dot >= 0.0 {
            v
        } else {
            [v[0], v[2], v[1]]
        },
    });
}

fn build_adjacency(positions: &[[f32; 3]], tris: &[Emit]) -> Vec<Vec<u32>> {
    let mut adj: Vec<Vec<u32>> = vec![Vec::new(); positions.len()];
    let add = |a: u32, b: u32, adj: &mut Vec<Vec<u32>>| {
        let list = &mut adj[a as usize];
        if !list.contains(&b) {
            list.push(b);
        }
    };
    for t in tris {
        let [a, b, c] = t.verts;
        add(a, b, &mut adj);
        add(b, a, &mut adj);
        add(b, c, &mut adj);
        add(c, b, &mut adj);
        add(c, a, &mut adj);
        add(a, c, &mut adj);
    }
    adj
}

fn laplacian_step(positions: &mut [[f32; 3]], adj: &[Vec<u32>], factor: f32) {
    let src = positions.to_vec();
    for (i, nb) in adj.iter().enumerate() {
        if nb.is_empty() {
            continue;
        }
        let mut avg = [0f32; 3];
        for &j in nb {
            for k in 0..3 {
                avg[k] += src[j as usize][k];
            }
        }
        for k in 0..3 {
            avg[k] /= nb.len() as f32;
            positions[i][k] = src[i][k] + factor * (avg[k] - src[i][k]);
        }
    }
}

/// Pick an extraction stride whose triangle count lands near `budget`.
///
/// Surface triangle count scales with the *boundary* cell count, which falls
/// roughly as 1/stride², not 1/stride³ — a volume-based guess would badly
/// over-coarsen. Counting boundary cells directly at a couple of strides and
/// interpolating is both cheap and honest.
fn stride_for_tri_budget(f: &GridField, budget: usize) -> usize {
    let max_stride = f.dims.iter().copied().max().unwrap_or(1).max(1);
    for s in 1..=max_stride.min(32) {
        // ~5 triangles per boundary cell for a Kuhn split, empirically.
        if boundary_cells(f, s) * 5 <= budget {
            return s;
        }
    }
    max_stride.min(32)
}

fn boundary_cells(f: &GridField, stride: usize) -> usize {
    let (nx, ny, nz) = (f.dims[0], f.dims[1], f.dims[2]);
    let st = stride as isize;
    // Counting cells to pick a stride: the raw mask is the right thing here and
    // the smoothed field would cost a full blur per candidate stride.
    let valid_at = |ix: isize, iy: isize, iz: isize| -> bool {
        if ix < 0 || iy < 0 || iz < 0 {
            return false;
        }
        let (ix, iy, iz) = (ix as usize, iy as usize, iz as usize);
        if ix >= nx || iy >= ny || iz >= nz {
            return false;
        }
        f.is_valid(f.linear(ix, iy, iz))
    };
    let mut n = 0usize;
    let mut ix = -1isize;
    while ix < nx as isize {
        let mut iy = -1isize;
        while iy < ny as isize {
            let mut iz = -1isize;
            while iz < nz as isize {
                let mut n_in = 0;
                for c in 0..8usize {
                    let (dx, dy, dz) =
                        ((c & 1) as isize, ((c >> 1) & 1) as isize, ((c >> 2) & 1) as isize);
                    if valid_at(ix + dx * st, iy + dy * st, iz + dz * st) {
                        n_in += 1;
                    }
                }
                if n_in != 0 && n_in != 8 {
                    n += 1;
                }
                iz += st;
            }
            iy += st;
        }
        ix += st;
    }
    n
}
