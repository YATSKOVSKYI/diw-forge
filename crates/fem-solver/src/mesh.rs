//! Structured voxel/hex mesh of the conductive scaffold domain.
//!
//! The conductive domain is the union of capsules of radius `r =
//! filament_diameter/2` swept along every extrusion centreline segment.  We
//! lay a regular grid of cubic voxels over the geometry's bounding box and keep
//! the voxels whose centre lies inside that union.  Each kept voxel becomes one
//! trilinear hexahedral element; nodes are shared on the grid lattice.
//!
//! This is the simplest *robust* mesher for the architectured filament
//! structures DIW Forge produces: it never fails on self-intersections or
//! coincident waypoints (unlike the B-Rep sweep), it conforms to the same
//! capsule geometry as the preview, and it produces an SPD conduction system.

use gcode_parser::{Segment, SectionType};

use crate::types::{CurrentAxis, MeshInfo, MeshType};

/// The 8 local-node offsets of a trilinear hex, ordered to match the standard
/// FEM node numbering used in [`crate::assemble`] (corner of unit cube).
pub const HEX_NODE_OFFSETS: [[u32; 3]; 8] = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
];

/// A finite-element mesh of cubic hexahedra on a regular lattice.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct FemMesh {
    /// Voxel edge length, mm.
    pub h: f32,
    /// Grid origin (lower corner), mm.
    pub origin: [f32; 3],
    /// Number of elements per axis.
    pub dims: [usize; 3],

    /// Which family this mesh is (voxel hex vs conformal tet).
    pub kind: MeshType,

    /// Node coordinates, mm (`node_count` entries).
    pub nodes: Vec<[f32; 3]>,
    /// 8 global node indices per **hex** element (voxel mesh).  Empty for tets.
    pub elements: Vec<[u32; 8]>,
    /// Per-hex conductivity, S/mm.
    pub element_sigma: Vec<f64>,

    /// 4 global node indices per **tet** element (conformal mesh).  Empty for
    /// voxel meshes.
    pub tets: Vec<[u32; 4]>,
    /// Per-tet conductivity, S/mm.
    pub tet_sigma: Vec<f64>,

    /// Exterior (boundary) quad faces (voxel hexes) — wireframe + flux.
    pub boundary_faces: Vec<[u32; 4]>,
    /// Exterior surface triangles (both families) — for rendering the surface
    /// and the smooth potential field.  Voxel quads are split into two tris.
    pub surface_tris: Vec<[u32; 3]>,

    /// Structured grid lookup (voxel only): `cell_element[(k*ny+j)*nx+i]` =
    /// element index of the voxel at `(i,j,k)`, or `-1` if void.  Empty for tets
    /// (which use a spatial-hash locator instead).
    pub cell_element: Vec<i32>,

    /// Dirichlet node set for the input (V = V_in) electrode.
    pub input_nodes: Vec<u32>,
    /// Dirichlet node set for the output (V = 0, grounded) electrode.
    pub output_nodes: Vec<u32>,
}

/// One element's global node indices — 8 for a hex, 4 for a tet.
pub enum CellNodes<'a> {
    Hex(&'a [u32; 8]),
    Tet(&'a [u32; 4]),
}

impl CellNodes<'_> {
    #[inline]
    pub fn ids(&self) -> &[u32] {
        match self {
            CellNodes::Hex(h) => &h[..],
            CellNodes::Tet(t) => &t[..],
        }
    }
}

impl FemMesh {
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }
    /// Total element count across both families.
    pub fn element_count(&self) -> usize {
        self.elements.len() + self.tets.len()
    }

    /// Unified element iterator: hexes first, then tets.  Indices from this match
    /// `cell_sigma(i)` and the per-element field arrays.
    pub fn cells(&self) -> impl Iterator<Item = CellNodes<'_>> {
        self.elements
            .iter()
            .map(CellNodes::Hex)
            .chain(self.tets.iter().map(CellNodes::Tet))
    }

    #[inline]
    pub fn cell_sigma(&self, i: usize) -> f64 {
        let nh = self.elements.len();
        if i < nh {
            self.element_sigma[i]
        } else {
            self.tet_sigma[i - nh]
        }
    }

    pub fn compute_tet_qualities(&self) -> (f32, f32) {
        if self.tets.is_empty() {
            return (1.0, 1.0);
        }
        let mut min_q = 1.0f32;
        let mut sum_q = 0.0f64;
        for tet in &self.tets {
            let a = self.nodes[tet[0] as usize];
            let b = self.nodes[tet[1] as usize];
            let c = self.nodes[tet[2] as usize];
            let d = self.nodes[tet[3] as usize];
            let q = tet_shape_factor(a, b, c, d);
            if q < min_q {
                min_q = q;
            }
            sum_q += q as f64;
        }
        (min_q, (sum_q / self.tets.len() as f64) as f32)
    }

    pub fn info(&self) -> MeshInfo {
        let (q_min, q_avg) = if self.kind == MeshType::Tetrahedral {
            let (mn, av) = self.compute_tet_qualities();
            (Some(mn), Some(av))
        } else {
            (Some(1.0), Some(1.0))
        };

        MeshInfo {
            node_count: self.node_count() as u32,
            element_count: self.element_count() as u32,
            boundary_face_count: (self.boundary_faces.len() + self.surface_tris.len()) as u32,
            element_size: self.h,
            grid_dims: [self.dims[0] as u32, self.dims[1] as u32, self.dims[2] as u32],
            origin: self.origin,
            quality_min: q_min,
            quality_avg: q_avg,
        }
    }
}

/// Calculate the normalized shape factor (volume-to-edge ratio) of a tetrahedron.
/// Scales from 0.0 (degenerate, flat) to 1.0 (equilateral).
pub(crate) fn tet_shape_factor(a: [f32; 3], b: [f32; 3], c: [f32; 3], d: [f32; 3]) -> f32 {
    let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let ad = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];

    // Cross product ab x ac
    let cross = [
        ab[1] * ac[2] - ab[2] * ac[1],
        ab[2] * ac[0] - ab[0] * ac[2],
        ab[0] * ac[1] - ab[1] * ac[0],
    ];

    // Dot product with ad (which is 6 * Volume)
    let six_vol = (cross[0] * ad[0] + cross[1] * ad[1] + cross[2] * ad[2]).abs();

    // Calculate squared edge lengths
    let l1_sq = ab[0]*ab[0] + ab[1]*ab[1] + ab[2]*ab[2];
    let l2_sq = ac[0]*ac[0] + ac[1]*ac[1] + ac[2]*ac[2];
    let l3_sq = ad[0]*ad[0] + ad[1]*ad[1] + ad[2]*ad[2];

    let bc = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
    let l4_sq = bc[0]*bc[0] + bc[1]*bc[1] + bc[2]*bc[2];

    let bd = [d[0] - b[0], d[1] - b[1], d[2] - b[2]];
    let l5_sq = bd[0]*bd[0] + bd[1]*bd[1] + bd[2]*bd[2];

    let cd = [d[0] - c[0], d[1] - c[1], d[2] - c[2]];
    let l6_sq = cd[0]*cd[0] + cd[1]*cd[1] + cd[2]*cd[2];

    let sum_sq = l1_sq + l2_sq + l3_sq + l4_sq + l5_sq + l6_sq;
    if sum_sq < 1e-12 {
        return 0.0;
    }

    // (sum_sq / 6.0)^1.5
    let mean_sq = sum_sq / 6.0;
    let denom = mean_sq.powf(1.5);

    // 6 * sqrt(2) * V = sqrt(2) * (6 * V)
    let numer = 1.41421356 * six_vol;

    (numer / denom).min(1.0).max(0.0)
}

/// Centreline bounding box of the extrusion segments, expanded by `r`, so the
/// whole capsule envelope is inside the grid.  Skirt/brim/raft are excluded.
fn conductive_bbox(segments: &[Segment], r: f32) -> ([f32; 3], [f32; 3]) {
    let mut lo = [f32::MAX; 3];
    let mut hi = [f32::MIN; 3];
    for s in segments {
        if !s.is_extrusion {
            continue;
        }
        if matches!(
            s.section,
            SectionType::Skirt | SectionType::Brim | SectionType::Raft
        ) {
            continue;
        }
        for p in [s.start, s.end] {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
    }
    if lo[0] == f32::MAX {
        // No usable geometry — return a tiny unit box so callers degrade
        // gracefully instead of producing NaNs.
        return ([0.0; 3], [1.0; 3]);
    }
    let pad = r * 1.05;
    for a in 0..3 {
        lo[a] -= pad;
        hi[a] += pad;
    }
    (lo, hi)
}

/// Squared distance from point `p` to segment `[a,b]`.
#[inline]
fn dist2_point_segment(p: [f32; 3], a: [f32; 3], b: [f32; 3]) -> f32 {
    let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    let len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    let t = if len2 > 1e-12 {
        ((ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let c = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
    let d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
    d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
}

/// Error returned by the mesher when the request is degenerate or too heavy.
#[derive(Debug)]
pub enum MeshError {
    NoGeometry,
    TooManyVoxels { requested: u64, cap: u64 },
    MemoryLimitExceeded { estimated_mb: f64, limit_mb: f64 },
}

impl std::fmt::Display for MeshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoGeometry => write!(f, "no conductive geometry to mesh"),
            Self::TooManyVoxels { requested, cap } => write!(
                f,
                "voxel grid too large ({requested} cells > cap {cap}); increase element size"
            ),
            Self::MemoryLimitExceeded { estimated_mb, limit_mb } => write!(
                f,
                "Estimated memory ({:.1} MB) exceeds the configured limit ({:.1} MB); increase the limit or increase the element size",
                estimated_mb, limit_mb
            ),
        }
    }
}
impl std::error::Error for MeshError {}

/// Upper bound on grid cells.  Parallel voxelization + a multi-threaded solver
/// make large grids practical on a strong workstation, so this is set high; the
/// effective size is still driven by the user's element-size setting.
const VOXEL_CAP: u64 = 64_000_000;

/// A solid described by point membership — what the voxel mesher rasterises.
///
/// `make(extra)` returns the membership test for the solid with every tube
/// grown by `extra` millimetres (the mesher asks for half a voxel when contact
/// welding is on); `lo`/`hi` bound the un-grown solid.  The exact kernel model
/// (`cadcore::union::LatticeModel`) is supplied this way, so the FEM domain is
/// the same solid the B-Rep export describes.
pub struct SolidOracle<'a> {
    /// Lower corner of the bounding box, mm.
    pub lo: [f32; 3],
    /// Upper corner of the bounding box, mm.
    pub hi: [f32; 3],
    /// Membership test factory.
    #[allow(clippy::type_complexity)]
    pub make: &'a (dyn Fn(f32) -> Box<dyn Fn([f32; 3]) -> bool + Send + Sync> + Sync),
}

/// Voxelize the capsule-union of `segments` into a hex mesh.
///
/// `target_h` is the requested voxel edge; it is enforced to be small enough
/// that the filament is resolved by ≥ ~2 voxels across its diameter, and large
/// enough that the total cell count stays under [`VOXEL_CAP`].
#[allow(clippy::too_many_arguments)]
pub fn build_voxel_mesh(
    segments: &[Segment],
    filament_diameter: f32,
    target_h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma_scaffold: f64,
    source_at_max: bool,
    weld_contacts: bool,
    max_ram_mb: Option<usize>,
    max_threads: Option<usize>,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    let r = filament_diameter * 0.5;
    let extr: Vec<Segment> = segments
        .iter()
        .filter(|s| {
            s.is_extrusion
                && !matches!(
                    s.section,
                    SectionType::Skirt | SectionType::Brim | SectionType::Raft
                )
        })
        .cloned()
        .collect();
    if extr.is_empty() {
        return Err(MeshError::NoGeometry);
    }
    let (lo, hi) = conductive_bbox(segments, r);
    let make = move |extra: f32| -> Box<dyn Fn([f32; 3]) -> bool + Send + Sync> {
        let r2 = (r + extra) * (r + extra);
        let extr = extr.clone();
        Box::new(move |p: [f32; 3]| extr.iter().any(|sg| dist2_point_segment(p, sg.start, sg.end) <= r2))
    };
    build_voxel_mesh_from_solid(
        &SolidOracle { lo, hi, make: &make },
        filament_diameter,
        target_h,
        current_axis,
        contact_depth,
        sigma_scaffold,
        source_at_max,
        weld_contacts,
        max_ram_mb,
        max_threads,
        report,
    )
}

/// Voxelize a solid given by point membership ([`SolidOracle`]) into a hex mesh.
///
/// Same sizing rules, electrode detection and connectivity clean-up as
/// [`build_voxel_mesh`]; only the question "is this voxel material?" is put to
/// the oracle instead of to a list of capsules.
#[allow(clippy::too_many_arguments)]
pub fn build_voxel_mesh_from_solid(
    solid: &SolidOracle<'_>,
    filament_diameter: f32,
    target_h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma_scaffold: f64,
    source_at_max: bool,
    weld_contacts: bool,
    max_ram_mb: Option<usize>,
    max_threads: Option<usize>,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    let (lo, hi) = (solid.lo, solid.hi);
    let extent = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    if extent.iter().any(|&e| e <= 0.0) {
        return Err(MeshError::NoGeometry);
    }

    // Resolve voxel size: resolve the filament by at least ~2 voxels, then grow
    // h if the cell budget is exceeded.
    let mut h = target_h.max(1e-4).min(filament_diameter.max(1e-4));
    loop {
        let dims = [
            ((extent[0] / h).ceil() as usize).max(1),
            ((extent[1] / h).ceil() as usize).max(1),
            ((extent[2] / h).ceil() as usize).max(1),
        ];
        let cells = dims[0] as u64 * dims[1] as u64 * dims[2] as u64;
        if cells <= VOXEL_CAP {
            if let Some(limit_mb) = max_ram_mb {
                let est_mem_bytes = cells * 5 + (cells as f64 * 0.20 * 8.0 * 4.0) as u64;
                let est_mem_mb = est_mem_bytes as f64 / (1024.0 * 1024.0);
                if est_mem_mb > limit_mb as f64 {
                    return Err(MeshError::MemoryLimitExceeded {
                        estimated_mb: est_mem_mb,
                        limit_mb: limit_mb as f64,
                    });
                }
            }
            // Electrode contact depth must be a *physical* depth, independent of
            // the voxel size.  Defaulting it to `h` made the electrode grab only
            // the extreme tips on a fine mesh → V_in pinned to one corner.  Use
            // the filament diameter (≥ one voxel layer) so the plate contacts the
            // whole scaffold end at any resolution.
            let cd = Some(contact_depth.unwrap_or(filament_diameter).max(h));
            // Occupancy radius.  "Welding" makes a voxel conductive when its
            // *cube* (not just its centre) reaches the filament, i.e. the tubes
            // are grown by ½·h.  This robustly connects overlapping layers and
            // filament crossings regardless of grid alignment — and reflects
            // that DIW filaments flatten/bond over a finite contact area at
            // junctions.
            let inside = (solid.make)(if weld_contacts { 0.5 * h } else { 0.0 });
            return finish_voxel_mesh(
                inside.as_ref(), lo, dims, h, current_axis, cd, sigma_scaffold,
                source_at_max, max_threads, report,
            );
        }
        // Grow voxel size by the cube-root overshoot so we converge in 1-2 steps.
        let factor = (cells as f64 / VOXEL_CAP as f64).cbrt() as f32;
        let new_h = h * factor.max(1.01);
        if new_h >= extent[0].max(extent[1]).max(extent[2]) {
            return Err(MeshError::TooManyVoxels {
                requested: cells,
                cap: VOXEL_CAP,
            });
        }
        h = new_h;
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_voxel_mesh(
    inside: &(dyn Fn([f32; 3]) -> bool + Sync),
    origin: [f32; 3],
    dims: [usize; 3],
    h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma_scaffold: f64,
    source_at_max: bool,
    max_threads: Option<usize>,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    let (nx, ny, nz) = (dims[0], dims[1], dims[2]);
    // Occupancy bitmap of conductive voxels.
    let mut occ = vec![false; nx * ny * nz];
    let cell = |i: usize, j: usize, k: usize| (k * ny + j) * nx + i;

    // Voxelization dominates meshing time and every voxel is independent, so we
    // split the Z-slabs across all CPU cores.
    report("Meshing scaffold", 0.1);
    {
        let nt = crate::solver::n_threads(max_threads);

        let slab = ny * nx; // cells per Z-slab
        let kpt = nz.div_ceil(nt.max(1)); // slabs per thread
        let chunk_cells = kpt * slab;
        std::thread::scope(|s| {
            for (t, occ_chunk) in occ.chunks_mut(chunk_cells.max(1)).enumerate() {
                let k0 = t * kpt;
                s.spawn(move || {
                    for (kk, slab_occ) in occ_chunk.chunks_mut(slab).enumerate() {
                        let k = k0 + kk;
                        let cz = origin[2] + (k as f32 + 0.5) * h;
                        for j in 0..ny {
                            let cy = origin[1] + (j as f32 + 0.5) * h;
                            for i in 0..nx {
                                let cx = origin[0] + (i as f32 + 0.5) * h;
                                if inside([cx, cy, cz]) {
                                    slab_occ[j * nx + i] = true;
                                }
                            }
                        }
                    }
                });
            }
        });
    }

    // ── Keep only the conductive region connected to the electrodes ──────────
    //
    // The voxel domain can contain several disconnected components (stray
    // segments, trimmed stubs, isolated junction clusters).  A component that
    // touches *no* electrode has no Dirichlet condition → its block of the
    // stiffness matrix is singular and the CG solve produces a garbage,
    // "only a corner is hot" field.  Standard practice is to solve on the
    // conductive region wired to the contacts, so we flood-fill the occupancy
    // (6-connected) and drop every component that reaches neither electrode.
    {
        let a = current_axis.index();
        let band = contact_depth.unwrap_or(h).max(1e-4);
        // Conductive extent along the current axis (voxel-centre coords).
        let mut lo_a = f32::MAX;
        let mut hi_a = f32::MIN;
        for k in 0..nz {
            for j in 0..ny {
                for i in 0..nx {
                    if !occ[cell(i, j, k)] {
                        continue;
                    }
                    let c = origin[a] + ([i, j, k][a] as f32 + 0.5) * h;
                    lo_a = lo_a.min(c);
                    hi_a = hi_a.max(c);
                }
            }
        }
        // A voxel is "at an electrode" if its centre is within `band` of either
        // extreme plane along the current axis.
        let is_electrode = |i: usize, j: usize, k: usize| -> bool {
            let c = origin[a] + ([i, j, k][a] as f32 + 0.5) * h;
            c <= lo_a + band || c >= hi_a - band
        };

        // Flood-fill components; record which ones touch an electrode.
        let mut comp = vec![u32::MAX; nx * ny * nz];
        let mut comp_has_electrode: Vec<bool> = Vec::new();
        let mut stack: Vec<(usize, usize, usize)> = Vec::new();
        // 26-connectivity (face + edge + corner): two voxels that share *any*
        // node are coupled in the FE stiffness matrix, so they must count as one
        // electrical component.  Using only 6 (face) connectivity wrongly splits
        // edge/corner-touching filaments into separate components and can drop
        // most of the structure, leaving the field pinned in a single corner.
        let neigh: [[i64; 3]; 26] = {
            let mut n = [[0i64; 3]; 26];
            let mut idx = 0;
            let mut di = -1i64;
            while di <= 1 {
                let mut dj = -1i64;
                while dj <= 1 {
                    let mut dk = -1i64;
                    while dk <= 1 {
                        if !(di == 0 && dj == 0 && dk == 0) {
                            n[idx] = [di, dj, dk];
                            idx += 1;
                        }
                        dk += 1;
                    }
                    dj += 1;
                }
                di += 1;
            }
            n
        };
        for k0 in 0..nz {
            for j0 in 0..ny {
                for i0 in 0..nx {
                    if !occ[cell(i0, j0, k0)] || comp[cell(i0, j0, k0)] != u32::MAX {
                        continue;
                    }
                    let id = comp_has_electrode.len() as u32;
                    comp_has_electrode.push(false);
                    stack.push((i0, j0, k0));
                    comp[cell(i0, j0, k0)] = id;
                    while let Some((i, j, k)) = stack.pop() {
                        if is_electrode(i, j, k) {
                            comp_has_electrode[id as usize] = true;
                        }
                        for off in &neigh {
                            let (ni, nj, nk) = (i as i64 + off[0], j as i64 + off[1], k as i64 + off[2]);
                            if ni < 0 || nj < 0 || nk < 0
                                || ni as usize >= nx || nj as usize >= ny || nk as usize >= nz
                            {
                                continue;
                            }
                            let (ni, nj, nk) = (ni as usize, nj as usize, nk as usize);
                            let cid = cell(ni, nj, nk);
                            if occ[cid] && comp[cid] == u32::MAX {
                                comp[cid] = id;
                                stack.push((ni, nj, nk));
                            }
                        }
                    }
                }
            }
        }
        // Drop voxels in components that reach no electrode.
        for idx in 0..occ.len() {
            if occ[idx] {
                let id = comp[idx];
                if id == u32::MAX || !comp_has_electrode[id as usize] {
                    occ[idx] = false;
                }
            }
        }
    }

    report("Building elements", 0.9);

    // Build the shared node lattice.  Node grid is (nx+1)×(ny+1)×(nz+1); we only
    // materialise nodes that belong to at least one conductive voxel.
    let gnx = nx + 1;
    let gny = ny + 1;
    let gnz = nz + 1;
    let nidx = |i: usize, j: usize, k: usize| (k * gny + j) * gnx + i;
    let mut node_map = vec![u32::MAX; gnx * gny * gnz];
    let mut nodes: Vec<[f32; 3]> = Vec::new();

    let mut elements: Vec<[u32; 8]> = Vec::new();
    let mut element_sigma: Vec<f64> = Vec::new();

    let intern = |i: usize, j: usize, k: usize, nodes: &mut Vec<[f32; 3]>, map: &mut [u32]| -> u32 {
        let id = nidx(i, j, k);
        if map[id] == u32::MAX {
            map[id] = nodes.len() as u32;
            nodes.push([
                origin[0] + i as f32 * h,
                origin[1] + j as f32 * h,
                origin[2] + k as f32 * h,
            ]);
        }
        map[id]
    };

    let mut cell_element = vec![-1i32; nx * ny * nz];
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                if !occ[cell(i, j, k)] {
                    continue;
                }
                let mut nn = [0u32; 8];
                for (l, off) in HEX_NODE_OFFSETS.iter().enumerate() {
                    nn[l] = intern(
                        i + off[0] as usize,
                        j + off[1] as usize,
                        k + off[2] as usize,
                        &mut nodes,
                        &mut node_map,
                    );
                }
                cell_element[cell(i, j, k)] = elements.len() as i32;
                elements.push(nn);
                element_sigma.push(sigma_scaffold);
            }
        }
    }

    if elements.is_empty() {
        return Err(MeshError::NoGeometry);
    }

    // Boundary faces: a voxel face is on the boundary when the neighbour across
    // it is not conductive (or off-grid).  Faces follow the standard hex face
    // node ordering (outward winding).
    let boundary_faces = extract_boundary_faces(&occ, dims, &node_map, nidx);
    let surface_tris = quads_to_tris(&boundary_faces);

    // Electrodes: nodes on the extreme planes of the *conductive* region along
    // the current axis get tied to the Dirichlet contacts.
    let (input_nodes, output_nodes) =
        electrode_nodes(&nodes, current_axis, contact_depth.unwrap_or(h), source_at_max);

    Ok(FemMesh {
        kind: MeshType::Voxel,
        h,
        origin,
        dims,
        nodes,
        elements,
        element_sigma,
        tets: Vec::new(),
        tet_sigma: Vec::new(),
        boundary_faces,
        surface_tris,
        cell_element,
        input_nodes,
        output_nodes,
    })
}

/// Split boundary quads into triangles (for surface rendering).
fn quads_to_tris(quads: &[[u32; 4]]) -> Vec<[u32; 3]> {
    let mut tris = Vec::with_capacity(quads.len() * 2);
    for q in quads {
        tris.push([q[0], q[1], q[2]]);
        tris.push([q[0], q[2], q[3]]);
    }
    tris
}

/// The 6 hex faces as local-node quads with outward winding (CCW seen from
/// outside).  Order: -X, +X, -Y, +Y, -Z, +Z.
const HEX_FACES: [[usize; 4]; 6] = [
    [0, 4, 7, 3], // -X
    [1, 2, 6, 5], // +X
    [0, 1, 5, 4], // -Y
    [3, 7, 6, 2], // +Y
    [0, 3, 2, 1], // -Z
    [4, 5, 6, 7], // +Z
];

fn extract_boundary_faces(
    occ: &[bool],
    dims: [usize; 3],
    node_map: &[u32],
    nidx: impl Fn(usize, usize, usize) -> usize,
) -> Vec<[u32; 4]> {
    let (nx, ny, nz) = (dims[0], dims[1], dims[2]);
    let cell = |i: usize, j: usize, k: usize| (k * ny + j) * nx + i;
    // Neighbour offset per face (matches HEX_FACES order).
    let neigh: [[i64; 3]; 6] = [
        [-1, 0, 0],
        [1, 0, 0],
        [0, -1, 0],
        [0, 1, 0],
        [0, 0, -1],
        [0, 0, 1],
    ];
    let mut faces = Vec::new();
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                if !occ[cell(i, j, k)] {
                    continue;
                }
                for (f, off) in neigh.iter().enumerate() {
                    let ni = i as i64 + off[0];
                    let nj = j as i64 + off[1];
                    let nk = k as i64 + off[2];
                    let neighbour_solid = ni >= 0
                        && nj >= 0
                        && nk >= 0
                        && (ni as usize) < nx
                        && (nj as usize) < ny
                        && (nk as usize) < nz
                        && occ[cell(ni as usize, nj as usize, nk as usize)];
                    if neighbour_solid {
                        continue;
                    }
                    // Emit this exterior face using global node ids.
                    let lf = HEX_FACES[f];
                    let mut q = [0u32; 4];
                    for (c, &ln) in lf.iter().enumerate() {
                        let off = HEX_NODE_OFFSETS[ln];
                        let gid =
                            node_map[nidx(i + off[0] as usize, j + off[1] as usize, k + off[2] as usize)];
                        q[c] = gid;
                    }
                    faces.push(q);
                }
            }
        }
    }
    faces
}

/// Select the Dirichlet node bands at the two extremes along `axis`.
///
/// Returns `(input, output)` where `input` is the **source** electrode (V_in)
/// and `output` is the **ground** electrode (0 V).  When `source_at_max` is
/// true the source is the max-coordinate face (and ground the min face); this is
/// how the user designates which silver plate drives the current.
fn electrode_nodes(
    nodes: &[[f32; 3]],
    axis: CurrentAxis,
    depth: f32,
    source_at_max: bool,
) -> (Vec<u32>, Vec<u32>) {
    let a = axis.index();
    let mut lo = f32::MAX;
    let mut hi = f32::MIN;
    for n in nodes {
        lo = lo.min(n[a]);
        hi = hi.max(n[a]);
    }
    let band = depth.max(1e-4);
    let mut min_band = Vec::new();
    let mut max_band = Vec::new();
    for (id, n) in nodes.iter().enumerate() {
        if n[a] <= lo + band {
            min_band.push(id as u32);
        }
        if n[a] >= hi - band {
            max_band.push(id as u32);
        }
    }
    if source_at_max {
        (max_band, min_band)
    } else {
        (min_band, max_band)
    }
}

/// Build a fully-solid box mesh (every voxel conductive).  Used by the
/// analytical unit tests where the geometry is a known rectangular conductor.
pub fn build_solid_box(
    size: [f32; 3],
    h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma: f64,
) -> FemMesh {
    let seg = Segment {
        // A single segment isn't enough to fill a box, so we mark every voxel
        // conductive directly here instead of going through the capsule test.
        start: [0.0; 3],
        end: [0.0; 3],
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    };
    let _ = seg; // (documentation of intent; not used below)

    let dims = [
        ((size[0] / h).round() as usize).max(1),
        ((size[1] / h).round() as usize).max(1),
        ((size[2] / h).round() as usize).max(1),
    ];
    let origin = [0.0, 0.0, 0.0];
    let (nx, ny, nz) = (dims[0], dims[1], dims[2]);
    let occ = vec![true; nx * ny * nz];

    let gnx = nx + 1;
    let gny = ny + 1;
    let gnz = nz + 1;
    let nidx = |i: usize, j: usize, k: usize| (k * gny + j) * gnx + i;
    let mut node_map = vec![u32::MAX; gnx * gny * gnz];
    let mut nodes: Vec<[f32; 3]> = Vec::new();
    let mut elements: Vec<[u32; 8]> = Vec::new();
    let mut element_sigma: Vec<f64> = Vec::new();
    let mut cell_element = vec![-1i32; nx * ny * nz];

    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let mut nn = [0u32; 8];
                for (l, off) in HEX_NODE_OFFSETS.iter().enumerate() {
                    let (gi, gj, gk) =
                        (i + off[0] as usize, j + off[1] as usize, k + off[2] as usize);
                    let id = nidx(gi, gj, gk);
                    if node_map[id] == u32::MAX {
                        node_map[id] = nodes.len() as u32;
                        nodes.push([gi as f32 * h, gj as f32 * h, gk as f32 * h]);
                    }
                    nn[l] = node_map[id];
                }
                cell_element[(k * ny + j) * nx + i] = elements.len() as i32;
                elements.push(nn);
                element_sigma.push(sigma);
            }
        }
    }

    let boundary_faces = extract_boundary_faces(&occ, dims, &node_map, nidx);
    let surface_tris = quads_to_tris(&boundary_faces);
    let (input_nodes, output_nodes) =
        electrode_nodes(&nodes, current_axis, contact_depth.unwrap_or(h), false);

    FemMesh {
        kind: MeshType::Voxel,
        h,
        origin,
        dims,
        nodes,
        elements,
        element_sigma,
        tets: Vec::new(),
        tet_sigma: Vec::new(),
        boundary_faces,
        surface_tris,
        cell_element,
        input_nodes,
        output_nodes,
    }
}

pub fn supports(mesh_type: MeshType) -> bool {
    matches!(mesh_type, MeshType::Voxel | MeshType::Tetrahedral)
}

// ── Conformal tetrahedral mesh (marching tetrahedra over the capsule SDF) ──────
//
// Professional DC-conduction FEM uses a conformal unstructured mesh that follows
// the geometry surface rather than a blocky voxel grid.  We build one by:
//   1. sampling a signed field  f = r − dist(corner, nearest filament)  at every
//      grid corner (f ≥ 0 inside the capsule union),
//   2. splitting each grid cube into 6 tetrahedra (Kuhn/Freudenthal — tiles space
//      consistently), and
//   3. clipping each tet at the f = 0 isosurface (marching tetrahedra), emitting
//      solid sub-tets.  Edge-crossing nodes are de-duplicated by the global edge
//      they lie on, so neighbouring elements share them → the surface conforms
//      smoothly to the filaments.
//
// The result is a genuine linear-tetra mesh (4-node elements) the solver and the
// renderer both understand, switchable with the voxel mesh.

/// The 6 Kuhn tetrahedra of a cube, by corner id `x + 2y + 4z`.
pub const KUHN_TETS: [[usize; 4]; 6] = [
    [0, 1, 3, 7],
    [0, 1, 5, 7],
    [0, 2, 3, 7],
    [0, 2, 6, 7],
    [0, 4, 5, 7],
    [0, 4, 6, 7],
];

#[allow(clippy::too_many_arguments)]
pub fn build_tet_mesh(
    segments: &[Segment],
    filament_diameter: f32,
    target_h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma_scaffold: f64,
    source_at_max: bool,
    max_ram_mb: Option<usize>,
    max_threads: Option<usize>,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    let r = filament_diameter * 0.5;
    let (lo, hi) = conductive_bbox(segments, r);
    let extent = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    if extent.iter().any(|&e| e <= 0.0) {
        return Err(MeshError::NoGeometry);
    }

    // Resolve voxel size under the cell cap (corner grid is one larger).
    let mut h = target_h.max(1e-4).min(filament_diameter.max(1e-4));
    let (nx, ny, nz);
    loop {
        let d = [
            ((extent[0] / h).ceil() as usize).max(1),
            ((extent[1] / h).ceil() as usize).max(1),
            ((extent[2] / h).ceil() as usize).max(1),
        ];
        let cells = d[0] as u64 * d[1] as u64 * d[2] as u64;
        if cells <= VOXEL_CAP {
            nx = d[0];
            ny = d[1];
            nz = d[2];
            break;
        }
        let factor = (cells as f64 / VOXEL_CAP as f64).cbrt() as f32;
        let new_h = h * factor.max(1.01);
        if new_h >= extent[0].max(extent[1]).max(extent[2]) {
            return Err(MeshError::TooManyVoxels { requested: cells, cap: VOXEL_CAP });
        }
        h = new_h;
    }

    let cells = nx as u64 * ny as u64 * nz as u64;
    if let Some(limit_mb) = max_ram_mb {
        let est_mem_bytes = cells * 4 + (cells as f64 * 0.20 * 6.0 * 4.0 * 4.0) as u64;
        let est_mem_mb = est_mem_bytes as f64 / (1024.0 * 1024.0);
        if est_mem_mb > limit_mb as f64 {
            return Err(MeshError::MemoryLimitExceeded {
                estimated_mb: est_mem_mb,
                limit_mb: limit_mb as f64,
            });
        }
    }

    let extr: Vec<&Segment> = segments
        .iter()
        .filter(|s| {
            s.is_extrusion
                && !matches!(
                    s.section,
                    SectionType::Skirt | SectionType::Brim | SectionType::Raft
                )
        })
        .collect();
    if extr.is_empty() {
        return Err(MeshError::NoGeometry);
    }

    // ── Signed field at every grid corner (parallel) ─────────────────────────
    let gnx = nx + 1;
    let gny = ny + 1;
    let gnz = nz + 1;
    report("Sampling field", 0.1);
    let mut sdf = vec![0.0f32; gnx * gny * gnz];
    {
        let nt = crate::solver::n_threads(max_threads);

        let slab = gny * gnx;
        let kpt = gnz.div_ceil(nt.max(1));
        let extr_ref = &extr;
        std::thread::scope(|s| {
            for (t, chunk) in sdf.chunks_mut((kpt * slab).max(1)).enumerate() {
                let k0 = t * kpt;
                s.spawn(move || {
                    for (kk, row) in chunk.chunks_mut(slab).enumerate() {
                        let k = k0 + kk;
                        let cz = lo[2] + k as f32 * h;
                        for j in 0..gny {
                            let cy = lo[1] + j as f32 * h;
                            for i in 0..gnx {
                                let cx = lo[0] + i as f32 * h;
                                let p = [cx, cy, cz];
                                let mut best = f32::MAX;
                                for sg in extr_ref.iter() {
                                    let d2 = dist2_point_segment(p, sg.start, sg.end);
                                    if d2 < best {
                                        best = d2;
                                    }
                                }
                                row[j * gnx + i] = r - best.sqrt();
                            }
                        }
                    }
                });
            }
        });
    }

    let cidx = |i: usize, j: usize, k: usize| (k * gny + j) * gnx + i;
    let pos_of = corner_pos_for(gnx, gny, lo, h);

    // ── Marching tetrahedra ──────────────────────────────────────────────────
    use std::collections::HashMap;
    let mut nodes: Vec<[f32; 3]> = Vec::new();
    let mut corner_node: HashMap<usize, u32> = HashMap::new();
    let mut edge_node: HashMap<(usize, usize), u32> = HashMap::new();
    let mut tets: Vec<[u32; 4]> = Vec::new();

    report("Building tetrahedra", 0.55);
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                // 8 cube corners indexed by id = x + 2y + 4z.
                let mut cl = [0usize; 8]; // grid-corner linear index
                let mut cf = [0.0f32; 8]; // field value
                for id in 0..8 {
                    let (dx, dy, dz) = (id & 1, (id >> 1) & 1, (id >> 2) & 1);
                    let l = cidx(i + dx, j + dy, k + dz);
                    cl[id] = l;
                    cf[id] = sdf[l];
                }
                // Quick reject: cube fully outside.
                if cf.iter().all(|&f| f < 0.0) {
                    continue;
                }
                for tet in &KUHN_TETS {
                    emit_marching_tet(
                        [cl[tet[0]], cl[tet[1]], cl[tet[2]], cl[tet[3]]],
                        [cf[tet[0]], cf[tet[1]], cf[tet[2]], cf[tet[3]]],
                        &pos_of,
                        &mut nodes,
                        &mut corner_node,
                        &mut edge_node,
                        &mut tets,
                    );
                }
            }
        }
    }

    if tets.is_empty() {
        return Err(MeshError::NoGeometry);
    }

    // ── Drop components not connected to an electrode (well-posedness) ────────
    let band = contact_depth.unwrap_or(filament_diameter).max(h);
    keep_tet_components_touching_electrodes(&nodes, &mut tets, current_axis, band);
    if tets.is_empty() {
        return Err(MeshError::NoGeometry);
    }

    // Compact nodes (drop any now-unreferenced ones) so the system is dense.
    let (mut nodes, tets) = compact_tet_nodes(nodes, tets);

    report("Extracting surface", 0.92);
    let surface_tris = tet_boundary_tris(&tets);

    let tet_sigma = vec![sigma_scaffold; tets.len()];
    let (input_nodes, output_nodes) = electrode_nodes(&nodes, current_axis, band, source_at_max);

    // Perform Laplacian smoothing to optimize internal element shapes
    smooth_tet_mesh(&mut nodes, &tets, &surface_tris, &input_nodes, &output_nodes, 4);

    Ok(FemMesh {
        kind: MeshType::Tetrahedral,
        h,
        origin: lo,
        dims: [nx, ny, nz],
        nodes,
        elements: Vec::new(),
        element_sigma: Vec::new(),
        tets,
        tet_sigma,
        boundary_faces: Vec::new(),
        surface_tris,
        cell_element: Vec::new(),
        input_nodes,
        output_nodes,
    })
}

/// Closure-free corner position resolver (used inside the marching helper).
fn corner_pos_for(
    gnx: usize,
    gny: usize,
    lo: [f32; 3],
    h: f32,
) -> impl Fn(usize) -> [f32; 3] {
    move |lin: usize| {
        let i = lin % gnx;
        let j = (lin / gnx) % gny;
        let k = lin / (gnx * gny);
        [lo[0] + i as f32 * h, lo[1] + j as f32 * h, lo[2] + k as f32 * h]
    }
}

/// Clip one tetrahedron at f = 0 and append the solid sub-tets.
#[allow(clippy::too_many_arguments)]
pub fn emit_marching_tet(
    cl: [usize; 4],          // grid-corner linear ids
    cf: [f32; 4],            // field values
    pos_of: &dyn Fn(usize) -> [f32; 3],
    nodes: &mut Vec<[f32; 3]>,
    corner_node: &mut std::collections::HashMap<usize, u32>,
    edge_node: &mut std::collections::HashMap<(usize, usize), u32>,
    tets: &mut Vec<[u32; 4]>,
) {
    // Intern a grid-corner node.
    let corner = |a: usize, nodes: &mut Vec<[f32; 3]>, map: &mut std::collections::HashMap<usize, u32>| -> u32 {
        *map.entry(cl[a]).or_insert_with(|| {
            nodes.push(pos_of(cl[a]));
            (nodes.len() - 1) as u32
        })
    };
    // Intern an edge-crossing node between inside `a` and outside `b`.
    let edge = |a: usize, b: usize,
                nodes: &mut Vec<[f32; 3]>,
                emap: &mut std::collections::HashMap<(usize, usize), u32>,
                corner_node: &mut std::collections::HashMap<usize, u32>|
     -> u32 {
        let (fa, fb) = (cf[a] as f64, cf[b] as f64);
        let t = (fa / (fa - fb)).clamp(0.0, 1.0) as f32;

        // Snapping threshold: if the crossing point is very close to a grid node,
        // snap to that node's index directly to merge the elements and collapse the sliver.
        const SNAP_THRESHOLD: f32 = 0.12;
        if t < SNAP_THRESHOLD {
            // Snap to inside corner node a
            *corner_node.entry(cl[a]).or_insert_with(|| {
                nodes.push(pos_of(cl[a]));
                (nodes.len() - 1) as u32
            })
        } else if t > 1.0 - SNAP_THRESHOLD {
            // Snap to outside corner node b
            *corner_node.entry(cl[b]).or_insert_with(|| {
                nodes.push(pos_of(cl[b]));
                (nodes.len() - 1) as u32
            })
        } else {
            let key = (cl[a].min(cl[b]), cl[a].max(cl[b]));
            *emap.entry(key).or_insert_with(|| {
                let pa = pos_of(cl[a]);
                let pb = pos_of(cl[b]);
                nodes.push([
                    pa[0] + (pb[0] - pa[0]) * t,
                    pa[1] + (pb[1] - pa[1]) * t,
                    pa[2] + (pb[2] - pa[2]) * t,
                ]);
                (nodes.len() - 1) as u32
            })
        }
    };

    let mut inside = [0usize; 4];
    let mut nin = 0;
    let mut out = [0usize; 4];
    let mut nout = 0;
    for v in 0..4 {
        if cf[v] >= 0.0 {
            inside[nin] = v;
            nin += 1;
        } else {
            out[nout] = v;
            nout += 1;
        }
    }

    match nin {
        4 => {
            let n0 = corner(0, nodes, corner_node);
            let n1 = corner(1, nodes, corner_node);
            let n2 = corner(2, nodes, corner_node);
            let n3 = corner(3, nodes, corner_node);
            push_tet(tets, [n0, n1, n2, n3]);
        }
        1 => {
            let a = inside[0];
            let na = corner(a, nodes, corner_node);
            let e0 = edge(a, out[0], nodes, edge_node, corner_node);
            let e1 = edge(a, out[1], nodes, edge_node, corner_node);
            let e2 = edge(a, out[2], nodes, edge_node, corner_node);
            push_tet(tets, [na, e0, e1, e2]);
        }
        3 => {
            // Inside triangle (a,b,c), outside vertex d → prism (a,b,c)/(qa,qb,qc).
            let d = out[0];
            // Pivot on the lowest global id for cross-element consistency.
            let mut tri = [inside[0], inside[1], inside[2]];
            tri.sort_by_key(|&v| cl[v]);
            let (a, b, c) = (tri[0], tri[1], tri[2]);
            let pa = corner(a, nodes, corner_node);
            let pb = corner(b, nodes, corner_node);
            let pc = corner(c, nodes, corner_node);
            let qa = edge(a, d, nodes, edge_node, corner_node);
            let qb = edge(b, d, nodes, edge_node, corner_node);
            let qc = edge(c, d, nodes, edge_node, corner_node);
            // Prism (pa,pb,pc)/(qa,qb,qc) → 3 tets.
            push_tet(tets, [pa, pb, pc, qc]);
            push_tet(tets, [pa, pb, qc, qb]);
            push_tet(tets, [pa, qb, qc, qa]);
        }
        2 => {
            // Inside edge (a,b); outside (c,d).  Triangular prism
            // (a,ac,ad)/(b,bc,bd).
            let (mut a, mut b) = (inside[0], inside[1]);
            if cl[b] < cl[a] {
                std::mem::swap(&mut a, &mut b);
            }
            let (c, d) = (out[0], out[1]);
            let pa = corner(a, nodes, corner_node);
            let pb = corner(b, nodes, corner_node);
            let ac = edge(a, c, nodes, edge_node, corner_node);
            let ad = edge(a, d, nodes, edge_node, corner_node);
            let bc = edge(b, c, nodes, edge_node, corner_node);
            let bd = edge(b, d, nodes, edge_node, corner_node);
            // Prism (pa,ac,ad)/(pb,bc,bd) → 3 tets.
            push_tet(tets, [pa, ac, ad, bd]);
            push_tet(tets, [pa, ac, bd, bc]);
            push_tet(tets, [pa, bc, bd, pb]);
        }
        _ => {}
    }
}

/// Append a tet, skipping degenerate (repeated-index) ones.
#[inline]
fn push_tet(tets: &mut Vec<[u32; 4]>, t: [u32; 4]) {
    if t[0] != t[1] && t[0] != t[2] && t[0] != t[3] && t[1] != t[2] && t[1] != t[3] && t[2] != t[3] {
        tets.push(t);
    }
}

/// Keep only tets in connected components (via shared nodes) that reach an
/// electrode band, mirroring the voxel-path well-posedness fix.
fn keep_tet_components_touching_electrodes(
    nodes: &[[f32; 3]],
    tets: &mut Vec<[u32; 4]>,
    axis: CurrentAxis,
    band: f32,
) {
    let a = axis.index();
    let mut lo = f32::MAX;
    let mut hi = f32::MIN;
    for n in nodes {
        lo = lo.min(n[a]);
        hi = hi.max(n[a]);
    }
    let is_electrode_node = |id: u32| {
        let c = nodes[id as usize][a];
        c <= lo + band || c >= hi - band
    };

    // Union-find over tets sharing a node.
    let mut node_to_tets: std::collections::HashMap<u32, Vec<usize>> = std::collections::HashMap::new();
    for (ti, t) in tets.iter().enumerate() {
        for &n in t {
            node_to_tets.entry(n).or_default().push(ti);
        }
    }
    let mut comp = vec![u32::MAX; tets.len()];
    let mut comp_elec: Vec<bool> = Vec::new();
    let mut stack = Vec::new();
    for start in 0..tets.len() {
        if comp[start] != u32::MAX {
            continue;
        }
        let id = comp_elec.len() as u32;
        comp_elec.push(false);
        comp[start] = id;
        stack.push(start);
        while let Some(ti) = stack.pop() {
            for &n in &tets[ti] {
                if is_electrode_node(n) {
                    comp_elec[id as usize] = true;
                }
                if let Some(neigh) = node_to_tets.get(&n) {
                    for &nt in neigh {
                        if comp[nt] == u32::MAX {
                            comp[nt] = id;
                            stack.push(nt);
                        }
                    }
                }
            }
        }
    }
    let mut idx = 0;
    tets.retain(|_| {
        let keep = comp_elec[comp[idx] as usize];
        idx += 1;
        keep
    });
}

/// Re-index nodes so only those referenced by `tets` remain.
pub fn compact_tet_nodes(nodes: Vec<[f32; 3]>, tets: Vec<[u32; 4]>) -> (Vec<[f32; 3]>, Vec<[u32; 4]>) {
    let mut remap = vec![u32::MAX; nodes.len()];
    let mut out_nodes = Vec::new();
    let mut out_tets = Vec::with_capacity(tets.len());
    for t in &tets {
        let mut nt = [0u32; 4];
        for (c, &n) in t.iter().enumerate() {
            let id = &mut remap[n as usize];
            if *id == u32::MAX {
                *id = out_nodes.len() as u32;
                out_nodes.push(nodes[n as usize]);
            }
            nt[c] = *id;
        }
        out_tets.push(nt);
    }
    (out_nodes, out_tets)
}

/// Boundary triangles = tet faces that belong to exactly one tet.
pub fn tet_boundary_tris(tets: &[[u32; 4]]) -> Vec<[u32; 3]> {
    use std::collections::HashMap;
    // Map sorted-face → (count, one representative oriented face).
    let mut faces: HashMap<[u32; 3], (u32, [u32; 3])> = HashMap::new();
    // The 4 faces of a tet (outward-ish ordering for [0,1,2,3]).
    const TF: [[usize; 3]; 4] = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]];
    for t in tets {
        for f in &TF {
            let tri = [t[f[0]], t[f[1]], t[f[2]]];
            let mut key = tri;
            key.sort_unstable();
            let e = faces.entry(key).or_insert((0, tri));
            e.0 += 1;
            e.1 = tri;
        }
    }
    faces
        .into_values()
        .filter(|(c, _)| *c == 1)
        .map(|(_, tri)| tri)
        .collect()
}

/// Perform Laplacian smoothing on internal nodes to optimize elements' shapes.
/// Boundary nodes (on the surface or electrodes) are kept fixed to preserve the geometry.
pub fn smooth_tet_mesh(
    nodes: &mut [[f32; 3]],
    tets: &[[u32; 4]],
    surface_tris: &[[u32; 3]],
    input_nodes: &[u32],
    output_nodes: &[u32],
    iterations: usize,
) {
    let n_nodes = nodes.len();
    if n_nodes == 0 {
        return;
    }

    // Mark boundary nodes (they must remain fixed)
    let mut is_boundary = vec![false; n_nodes];
    for tri in surface_tris {
        for &v in tri {
            is_boundary[v as usize] = true;
        }
    }
    for &v in input_nodes {
        is_boundary[v as usize] = true;
    }
    for &v in output_nodes {
        is_boundary[v as usize] = true;
    }

    // Build adjacency lists mapping each node to its neighbors via tet edges.
    let mut neighbors = vec![std::collections::HashSet::new(); n_nodes];
    const EDGES: [(usize, usize); 6] = [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)];
    for tet in tets {
        for &(u, v) in &EDGES {
            let n_u = tet[u];
            let n_v = tet[v];
            neighbors[n_u as usize].insert(n_v);
            neighbors[n_v as usize].insert(n_u);
        }
    }

    // Laplacian relaxation iterations
    let mut next_nodes = vec![[0.0f32; 3]; n_nodes];
    for _ in 0..iterations {
        for i in 0..n_nodes {
            if is_boundary[i] {
                next_nodes[i] = nodes[i];
                continue;
            }
            let n_neigh = neighbors[i].len();
            if n_neigh == 0 {
                next_nodes[i] = nodes[i];
                continue;
            }
            let mut sum = [0.0f32; 3];
            for &nb in &neighbors[i] {
                let p = nodes[nb as usize];
                sum[0] += p[0];
                sum[1] += p[1];
                sum[2] += p[2];
            }
            let avg = [
                sum[0] / n_neigh as f32,
                sum[1] / n_neigh as f32,
                sum[2] / n_neigh as f32,
            ];
            // Relaxation factor of 0.5 (blend original position and neighborhood average)
            next_nodes[i][0] = 0.5 * nodes[i][0] + 0.5 * avg[0];
            next_nodes[i][1] = 0.5 * nodes[i][1] + 0.5 * avg[1];
            next_nodes[i][2] = 0.5 * nodes[i][2] + 0.5 * avg[2];
        }
        for i in 0..n_nodes {
            nodes[i] = next_nodes[i];
        }
    }
}

