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

    /// Node coordinates, mm (`node_count` entries).
    pub nodes: Vec<[f32; 3]>,
    /// 8 global node indices per element (`element_count` entries).
    pub elements: Vec<[u32; 8]>,
    /// Per-element material conductivity, S/mm.
    pub element_sigma: Vec<f64>,

    /// Exterior (boundary) quad faces as global node indices `[a,b,c,d]` —
    /// used for the surface render and for current-flux post-processing.
    pub boundary_faces: Vec<[u32; 4]>,

    /// Structured grid lookup: `cell_element[(k*ny+j)*nx+i]` = element index of
    /// the voxel at `(i,j,k)`, or `-1` if that voxel is void (non-conductive).
    /// Enables O(1) point→element location for streamline integration and
    /// guarantees streamlines stay inside the solid (they stop when this returns
    /// `-1`).
    pub cell_element: Vec<i32>,

    /// Dirichlet node set for the input (V = V_in) electrode.
    pub input_nodes: Vec<u32>,
    /// Dirichlet node set for the output (V = 0, grounded) electrode.
    pub output_nodes: Vec<u32>,
}

impl FemMesh {
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }
    pub fn element_count(&self) -> usize {
        self.elements.len()
    }

    pub fn info(&self) -> MeshInfo {
        MeshInfo {
            node_count: self.node_count() as u32,
            element_count: self.element_count() as u32,
            boundary_face_count: self.boundary_faces.len() as u32,
            element_size: self.h,
            grid_dims: [self.dims[0] as u32, self.dims[1] as u32, self.dims[2] as u32],
            origin: self.origin,
        }
    }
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
}

impl std::fmt::Display for MeshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoGeometry => write!(f, "no conductive geometry to mesh"),
            Self::TooManyVoxels { requested, cap } => write!(
                f,
                "voxel grid too large ({requested} cells > cap {cap}); increase element size"
            ),
        }
    }
}
impl std::error::Error for MeshError {}

/// Upper bound on grid cells.  Parallel voxelization + a multi-threaded solver
/// make large grids practical on a strong workstation, so this is set high; the
/// effective size is still driven by the user's element-size setting.
const VOXEL_CAP: u64 = 64_000_000;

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
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    let r = filament_diameter * 0.5;

    let (lo, hi) = conductive_bbox(segments, r);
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
            // Electrode contact depth must be a *physical* depth, independent of
            // the voxel size.  Defaulting it to `h` made the electrode grab only
            // the extreme tips on a fine mesh → V_in pinned to one corner.  Use
            // the filament diameter (≥ one voxel layer) so the plate contacts the
            // whole scaffold end at any resolution.
            let cd = Some(contact_depth.unwrap_or(filament_diameter).max(h));
            return finish_voxel_mesh(
                segments, r, lo, dims, h, current_axis, cd, sigma_scaffold,
                source_at_max, weld_contacts, report,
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
    segments: &[Segment],
    r: f32,
    origin: [f32; 3],
    dims: [usize; 3],
    h: f32,
    current_axis: CurrentAxis,
    contact_depth: Option<f32>,
    sigma_scaffold: f64,
    source_at_max: bool,
    weld_contacts: bool,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, MeshError> {
    // Occupancy radius.  "Welding" makes a voxel conductive when its *cube*
    // (not just its centre) reaches the filament, i.e. r_eff = r + ½·h.  This
    // robustly connects overlapping layers and filament crossings regardless of
    // grid alignment — and reflects that DIW filaments flatten/bond over a
    // finite contact area at junctions.  Without it the thin inter-layer overlap
    // is missed and current can only flow along continuous filaments.
    let r_eff = if weld_contacts { r + 0.5 * h } else { r };
    let r2 = r_eff * r_eff;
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

    let (nx, ny, nz) = (dims[0], dims[1], dims[2]);
    // Occupancy bitmap of conductive voxels.
    let mut occ = vec![false; nx * ny * nz];
    let cell = |i: usize, j: usize, k: usize| (k * ny + j) * nx + i;

    // Voxelization dominates meshing time and every voxel is independent, so we
    // split the Z-slabs across all CPU cores.
    report("Meshing scaffold", 0.1);
    {
        let nt = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        let slab = ny * nx; // cells per Z-slab
        let kpt = nz.div_ceil(nt.max(1)); // slabs per thread
        let chunk_cells = kpt * slab;
        let extr_ref = &extr;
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
                                let p = [cx, cy, cz];
                                let mut inside = false;
                                for sg in extr_ref.iter() {
                                    if dist2_point_segment(p, sg.start, sg.end) <= r2 {
                                        inside = true;
                                        break;
                                    }
                                }
                                if inside {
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

    // Electrodes: nodes on the extreme planes of the *conductive* region along
    // the current axis get tied to the Dirichlet contacts.
    let (input_nodes, output_nodes) =
        electrode_nodes(&nodes, current_axis, contact_depth.unwrap_or(h), source_at_max);

    Ok(FemMesh {
        h,
        origin,
        dims,
        nodes,
        elements,
        element_sigma,
        boundary_faces,
        cell_element,
        input_nodes,
        output_nodes,
    })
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
    let (input_nodes, output_nodes) =
        electrode_nodes(&nodes, current_axis, contact_depth.unwrap_or(h), false);

    FemMesh {
        h,
        origin,
        dims,
        nodes,
        elements,
        element_sigma,
        boundary_faces,
        cell_element,
        input_nodes,
        output_nodes,
    }
}

/// Reserved discriminator so callers can branch on the requested family without
/// the mesher silently ignoring `MeshType::Tetrahedral`.
pub fn supports(mesh_type: MeshType) -> bool {
    matches!(mesh_type, MeshType::Voxel)
}
