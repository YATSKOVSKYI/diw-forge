//! Tube mesh generation with proper miter joints.
//!
//! ## Why miter joints?
//!
//! Naive instanced cylinders leave visible seams at every corner: each segment
//! ends with a flat perpendicular cap, so adjacent segments don't touch smoothly.
//! A **miter joint** instead cuts both ends of the tube at the *bisector plane*
//! of the angle between the two adjoining segments, so the surface is continuous
//! and corner-free — exactly like a mitered picture-frame or wood joint.
//!
//! ## Algorithm
//!
//! 1. Filter segments by layer/section visibility.
//! 2. Group consecutive, spatially-connected segments of the same section type
//!    into *polylines*  (Vec<[f32;3]> of vertex positions).
//! 3. For each polyline, generate a capped tube mesh:
//!    - **End caps**: flat ring, normal pointing away from the tube axis.
//!    - **Interior rings**: miter ring — each ring vertex is displaced along the
//!      tube axis by  `t = −r · dot(n̂, bisector) / dot(d_out, bisector)` so
//!      that it lies on the bisector plane.  The displacement is clamped to
//!      `±r · miter_limit` to prevent extreme elongation at tight bends.
//! 4. Smooth normals at interior joints are computed as the average of the
//!    cylinder normals from both adjacent segments, giving Phong-smooth shading
//!    across the corner.
//! 5. All polyline meshes are concatenated into one vertex/index buffer pair
//!    that the GPU draws in a single call.

use bytemuck::{Pod, Zeroable};
use glam::Vec3;
use gcode_parser::{SectionType, Segment};
use std::f32::consts::TAU;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// Per-vertex data sent to the GPU.
/// Layout must match `VertIn` in `shader.wgsl`.
#[repr(C)]
#[derive(Copy, Clone, Pod, Zeroable, Debug)]
pub struct Vertex {
    pub position: [f32; 3],
    pub normal:   [f32; 3],
    pub color:    [f32; 4],
}

/// Parameters controlling tube appearance.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct TubeParams {
    /// Filament diameter in **millimetres** (e.g. 0.4 for a 0.4 mm nozzle).
    pub diameter:    f32,
    /// Number of sides of the cross-section polygon (3 = triangle … 16 = near-circle).
    pub sides:       u32,
    /// Miter extension limit, expressed as a multiple of the radius.
    ///
    /// * `1.0` → always flat caps (bevel-like, no extension at all)
    /// * `2.0` → handles bends down to ~60° cleanly  *(default)*
    /// * `5.0` → very sharp miters; tight corners get long spikes
    pub miter_limit: f32,
}

impl TubeParams {
    #[inline] pub fn radius(&self) -> f32 { self.diameter * 0.5 }
}

impl Default for TubeParams {
    fn default() -> Self {
        Self { diameter: 0.4, sides: 6, miter_limit: 2.0 }
    }
}

// ---------------------------------------------------------------------------
// Section colours
// ---------------------------------------------------------------------------

pub fn section_color(section: SectionType) -> [f32; 4] {
    match section {
        SectionType::Perimeter      => [0.15, 0.85, 0.30, 1.0],
        SectionType::InnerPerimeter => [0.20, 0.55, 0.95, 1.0],
        SectionType::Bridge         => [0.95, 0.85, 0.10, 1.0],
        SectionType::Infill         => [0.90, 0.45, 0.10, 1.0],
        // Solid top/bottom caps — warm amber, clearly distinct from sparse infill
        SectionType::SolidInfill    => [0.95, 0.70, 0.05, 1.0],
        SectionType::Support        => [0.65, 0.20, 0.80, 1.0],
        SectionType::Skirt          => [0.40, 0.90, 0.90, 1.0],
        SectionType::Brim           => [0.40, 0.90, 0.90, 1.0],
        SectionType::Raft           => [0.40, 0.40, 0.85, 1.0],
        SectionType::Travel         => [0.55, 0.55, 0.55, 0.35],
        SectionType::Unknown        => [0.80, 0.80, 0.80, 1.0],
        // Retrace / double-pass over already-printed geometry — alert red.
        // Matches the UI chip colour `#e6334d` (SECTION_COLOR.overlap).
        SectionType::Overlap        => [0.902, 0.200, 0.302, 1.0],
    }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/// Build a single combined mesh from all visible G-code segments.
///
/// Returns `(vertices, indices)` ready for `queue.write_buffer`.
pub fn build_tube_mesh(
    segments:        &[Segment],
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: &[bool; SectionType::COUNT],
    layer_min:       u32,
    layer_max:       u32,
) -> (Vec<Vertex>, Vec<u32>) {
    let (verts, idxs, _) = build_tube_mesh_impl(
        segments,
        params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
        false,
    );
    (verts, idxs)
}

/// Build a single combined mesh with progress tracking for progressive rendering.
///
/// Returns `(vertices, indices, progress)` where `progress` contains cumulative path length per vertex in mm.
pub fn build_tube_mesh_with_progress(
    segments:        &[Segment],
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: &[bool; SectionType::COUNT],
    layer_min:       u32,
    layer_max:       u32,
) -> (Vec<Vertex>, Vec<u32>, Vec<f32>) {
    build_tube_mesh_impl(
        segments,
        params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
        true,
    )
}

/// Helper function to build tube mesh with optional progress tracking.
fn build_tube_mesh_impl(
    segments:        &[Segment],
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: &[bool; SectionType::COUNT],
    layer_min:       u32,
    layer_max:       u32,
    with_progress:   bool,
) -> (Vec<Vertex>, Vec<u32>, Vec<f32>) {
    // 1. Precompute cumulative path lengths for ALL segments in order
    let mut current_dist = 0.0_f64;
    let mut seg_info = Vec::with_capacity(segments.len());
    for seg in segments {
        let dx = (seg.end[0] - seg.start[0]) as f64;
        let dy = (seg.end[1] - seg.start[1]) as f64;
        let dz = (seg.end[2] - seg.start[2]) as f64;
        let len = (dx*dx + dy*dy + dz*dz).sqrt();
        let dist_start = current_dist;
        current_dist += len;
        let dist_end = current_dist;
        seg_info.push((dist_start as f32, dist_end as f32));
    }

    // 2. Filter segment refs in order and keep their cumulative progress
    let filtered_with_info: Vec<(&Segment, f32, f32)> = segments.iter()
        .enumerate()
        .filter(|&(_idx, s)| {
            s.layer >= layer_min
                && s.layer <= layer_max
                && (show_travel || s.is_extrusion)
                && section_visible[s.section as usize]
        })
        .map(|(idx, s)| {
            let (dist_start, dist_end) = seg_info[idx];
            (s, dist_start, dist_end)
        })
        .collect();

    if filtered_with_info.is_empty() { return (vec![], vec![], vec![]); }

    let mut verts: Vec<Vertex> = Vec::new();
    let mut idxs:  Vec<u32>   = Vec::new();
    let mut progress: Vec<f32> = Vec::new();

    let mut polylines = group_polylines_with_info(&filtered_with_info);
    // Preview-only: keep the mesh (and the JSON it becomes) inside what the app
    // can actually carry.  Returns the tube to build with — see the doc comment.
    let params = &fit_preview_budget(&mut polylines, params);

    for (pts_with_info, section) in polylines {
        let color = section_color(section);
        let (pv, pi, pp) = build_polyline_tube_impl(&pts_with_info, color, params, with_progress);
        let base = verts.len() as u32;
        verts.extend_from_slice(&pv);
        idxs.extend(pi.iter().map(|&i| i + base));
        if with_progress {
            progress.extend(pp);
        }
    }

    (verts, idxs, progress)
}

// ---------------------------------------------------------------------------
// Polyline grouping
// ---------------------------------------------------------------------------


/// Split filtered segments (with cumulative distance info) into connected polylines.
fn group_polylines_with_info(
    segs_with_info: &[(&Segment, f32, f32)]
) -> Vec<(Vec<([f32; 3], f32)>, SectionType)> {
    let mut result = Vec::new();
    if segs_with_info.is_empty() { return result; }

    let (seg0, d_start0, d_end0) = segs_with_info[0];
    let mut pts = vec![(seg0.start, d_start0), (seg0.end, d_end0)];
    let mut cur_sec = seg0.section;

    for &(seg, d_start, d_end) in segs_with_info.iter().skip(1) {
        let prev_end = pts.last().unwrap().0;
        let connected = pt_eq(seg.start, prev_end);
        let same_sec = seg.section == cur_sec;

        if connected && same_sec {
            pts.push((seg.end, d_end));
        } else {
            if pts.len() >= 2 {
                result.push((pts, cur_sec));
            }
            pts = vec![(seg.start, d_start), (seg.end, d_end)];
            cur_sec = seg.section;
        }
    }
    if pts.len() >= 2 {
        result.push((pts, cur_sec));
    }
    result
}

#[inline]
fn pt_eq(a: [f32; 3], b: [f32; 3]) -> bool {
    (a[0]-b[0]).abs() < 1e-3
        && (a[1]-b[1]).abs() < 1e-3
        && (a[2]-b[2]).abs() < 1e-3
}

// ---------------------------------------------------------------------------
// Preview budget
// ---------------------------------------------------------------------------

/// Vertex budget for one preview mesh.
///
/// The tube costs one ring — `sides` vertices — per centre-line point, and the
/// whole buffer set crosses the Tauri IPC as **JSON arrays of numbers**.  So an
/// unbounded centre line does not merely render slowly: serialising it in Rust
/// and parsing it in the webview stalls the app.
///
/// The number is the largest payload the app is known to carry: a 12-layer
/// orthogonal grid at the shipped 64-sided tube, ~0.59 M vertices ≈ 68 MB of
/// JSON.  A 12-layer honeycomb turns at every wall, so `round_corners` leaves it
/// ~25 centre-line points per millimetre — 3.3 M vertices ≈ 411 MB, which hangs
/// the app outright.  Staying at or under the grid keeps every model in the
/// regime that already works, and leaves ordinary ones untouched.
const PREVIEW_VERTEX_BUDGET: usize = 600_000;

/// Largest direction change allowed across one kept joint (~12°).
///
/// This is what makes the thinning shape-preserving rather than a plain stride:
/// no matter how tight the budget, a corner is kept, and the rendered bend at
/// any joint stays small enough that the mitered silhouette reads as round.
const MAX_JOINT_TURN_RAD: f32 = 0.21;

/// Sides below which a tube stops looking round at scaffold scale.
const MIN_PREVIEW_SIDES: u32 = 12;

/// Largest allowed departure of a thinned span from the path it replaces, as a
/// fraction of the tube radius.  The turn bound alone is not enough: 12° of turn
/// spans a long chord on a gently curving path, and the sagitta grows with it.
const MAX_SAG_FRACTION: f32 = 0.125;

/// Fit the preview into [`PREVIEW_VERTEX_BUDGET`], and return the tube parameters
/// the mesh should actually be built with.
///
/// Two levers, in order: thin the centre lines where the path is straight enough
/// to lose points without changing shape, then — only if that is still not enough
/// — carry fewer sides per ring.  A model already inside the budget is left
/// exactly as it was, so nothing that renders today changes.
///
/// **Preview only.** These polylines are a copy grouped for meshing; the toolpath
/// the sweep, the G-code and the simulation read is untouched.  Thinning the
/// *geometry* instead was tried and broke the B-Rep sweep: it reads a chord long
/// enough to look like a straight run as its own leg, so a coarsely sampled elbow
/// arrived at the union as several legs instead of one arc — filaments went from
/// 5 legs to 47 and a two-layer fuse from 0.2 s to over five minutes.
fn fit_preview_budget(
    polylines: &mut [(Vec<([f32; 3], f32)>, SectionType)],
    params: &TubeParams,
) -> TubeParams {
    let sides = params.sides.max(1) as usize;
    let total: usize = polylines.iter().map(|(pts, _)| pts.len()).sum();
    if total == 0 || total * sides <= PREVIEW_VERTEX_BUDGET {
        return params.clone();
    }

    let budget_pts = (PREVIEW_VERTEX_BUDGET / sides).max(2);
    let stride = ((total + budget_pts - 1) / budget_pts).max(1);

    let dir = |a: [f32; 3], b: [f32; 3]| -> Option<Vec3> {
        let d = Vec3::from(b) - Vec3::from(a);
        (d.length_squared() > 1e-12).then(|| d.normalize())
    };
    let max_sag = params.radius() * MAX_SAG_FRACTION;

    let mut kept_total = 0usize;
    for (pts, _) in polylines.iter_mut() {
        if pts.len() <= 2 {
            kept_total += pts.len();
            continue;
        }

        // Per-step directions, so the turn accumulated since the last kept point
        // is exact: a run of small steps that adds up to a corner still keeps one.
        let dirs: Vec<Option<Vec3>> = pts.windows(2).map(|w| dir(w[0].0, w[1].0)).collect();

        let mut out = Vec::with_capacity(pts.len() / stride + 4);
        out.push(pts[0]);
        let mut turn = 0.0f32;
        let mut span = 0.0f32;
        let mut since = 0usize;

        for i in 1..pts.len() - 1 {
            since += 1;
            span += (Vec3::from(pts[i].0) - Vec3::from(pts[i - 1].0)).length();
            if let (Some(prev), Some(next)) = (dirs[i - 1], dirs[i]) {
                turn += prev.dot(next).clamp(-1.0, 1.0).acos();
            }
            // Sagitta of a circular span ≈ span·turn/8 — how far the chord this
            // point would be dropped into departs from the path it replaces.
            let sag = span * turn / 8.0;
            if turn >= MAX_JOINT_TURN_RAD || sag >= max_sag || since >= stride {
                out.push(pts[i]);
                turn = 0.0;
                span = 0.0;
                since = 0;
            }
        }
        out.push(*pts.last().unwrap());

        kept_total += out.len();
        *pts = out;
    }

    // Shape came first; if the kept corners still overflow the budget, the rings
    // give up sides rather than the path giving up corners.
    let mut out_params = params.clone();
    if kept_total * sides > PREVIEW_VERTEX_BUDGET {
        out_params.sides = ((PREVIEW_VERTEX_BUDGET / kept_total.max(1)) as u32)
            .clamp(MIN_PREVIEW_SIDES, params.sides);
    }

    eprintln!(
        "[mesh] preview fitted to {PREVIEW_VERTEX_BUDGET} vertices:          {total} → {kept_total} centre-line points, {} → {} sides",
        params.sides, out_params.sides,
    );
    out_params
}


/// Generic tube builder for a polyline that optionally records cumulative distance per vertex.
fn build_polyline_tube_impl(
    pts_with_info: &[( [f32; 3], f32 )],
    color:         [f32; 4],
    params:        &TubeParams,
    with_progress: bool,
) -> (Vec<Vertex>, Vec<u32>, Vec<f32>) {
    let n = pts_with_info.len();
    debug_assert!(n >= 2);

    let radius      = params.radius();
    let sides       = params.sides;
    let s           = sides as usize;
    let miter_limit = params.miter_limit;

    let pts: Vec<[f32; 3]> = pts_with_info.iter().map(|p| p.0).collect();

    // Per-segment unit direction vectors
    let dirs: Vec<Vec3> = pts.windows(2).map(|w| {
        let d = Vec3::from(w[1]) - Vec3::from(w[0]);
        if d.length_squared() > 1e-12 { d.normalize() } else { Vec3::Z }
    }).collect();

    // ---- Generate one ring per vertex ------
    let rings: Vec<Vec<Vertex>> = (0..n).map(|i| {
        let center = Vec3::from(pts[i]);
        let d_in   = if i == 0   { dirs[0] }     else { dirs[i - 1] };
        let d_out  = if i == n-1 { dirs[n - 2] } else { dirs[i] };
        let is_end = i == 0 || i == n - 1;
        make_miter_ring(center, d_in, d_out, is_end, radius, sides, miter_limit, color)
    }).collect();

    // ---- Vertex + index + progress buffers ----
    let mut verts: Vec<Vertex> = Vec::new();
    let mut idxs:  Vec<u32>   = Vec::new();
    let mut progress: Vec<f32> = Vec::new();

    // Deposit all ring vertices and record their base indices
    let ring_base: Vec<u32> = (0..n).map(|i| {
        let base = verts.len() as u32;
        let ring = &rings[i];
        verts.extend_from_slice(ring);
        if with_progress {
            let prog_val = pts_with_info[i].1;
            progress.extend(std::iter::repeat(prog_val).take(ring.len()));
        }
        base
    }).collect();

    // Quads between consecutive rings (2 triangles each, CCW winding = front face)
    for i in 0..n - 1 {
        let b0 = ring_base[i];
        let b1 = ring_base[i + 1];
        for j in 0..s as u32 {
            let j1 = (j + 1) % s as u32;
            idxs.extend([b0+j, b0+j1, b1+j,   b0+j1, b1+j1, b1+j]);
        }
    }

    // ---- End caps ----

    // Bottom cap: flat ring with outward normal = −dirs[0]
    {
        let cap_n  = -dirs[0];
        let center = verts.len() as u32;
        verts.push(Vertex { position: pts[0], normal: cap_n.to_array(), color });
        if with_progress {
            progress.push(pts_with_info[0].1);
        }
        let rim = verts.len() as u32;
        for v in &rings[0] {
            verts.push(Vertex { position: v.position, normal: cap_n.to_array(), color });
            if with_progress {
                progress.push(pts_with_info[0].1);
            }
        }
        for j in 0..s as u32 {
            let j1 = (j + 1) % s as u32;
            idxs.extend([center, rim + j1, rim + j]);
        }
    }

    // Top cap: flat ring with outward normal = +dirs[n-2]
    {
        let cap_n  = dirs[n - 2];
        let center = verts.len() as u32;
        verts.push(Vertex { position: pts[n - 1], normal: cap_n.to_array(), color });
        if with_progress {
            progress.push(pts_with_info[n - 1].1);
        }
        let rim = verts.len() as u32;
        for v in &rings[n - 1] {
            verts.push(Vertex { position: v.position, normal: cap_n.to_array(), color });
            if with_progress {
                progress.push(pts_with_info[n - 1].1);
            }
        }
        for j in 0..s as u32 {
            let j1 = (j + 1) % s as u32;
            idxs.extend([center, rim + j, rim + j1]);
        }
    }

    (verts, idxs, progress)
}

// ---------------------------------------------------------------------------
// Core: miter ring at one vertex
// ---------------------------------------------------------------------------

/// Build the cross-section ring at point `center`.
///
/// For interior vertices the ring lies on the **bisector plane** of the angle
/// between `d_in` (incoming direction) and `d_out` (outgoing direction).
/// Each ring vertex is displaced along `d_out` by
///
/// ```text
///   t = −r · dot(n̂, bisector) / dot(d_out, bisector)
/// ```
///
/// clamped to `[−r·limit, +r·limit]` to prevent spikes at very tight bends.
///
/// Normals are the average of the d_in-frame and d_out-frame cylinder normals,
/// giving smooth Phong shading across the corner.
fn make_miter_ring(
    center:      Vec3,
    d_in:        Vec3,
    d_out:       Vec3,
    is_end:      bool,
    radius:      f32,
    sides:       u32,
    miter_limit: f32,
    color:       [f32; 4],
) -> Vec<Vertex> {
    let s = sides as usize;

    // Perpendicular frames for both directions
    let (r_out, u_out) = perp_frame(d_out);
    let (r_in,  u_in)  = perp_frame(d_in);

    // Miter bisector and projection denominator
    let (bisector, denom) = if !is_end {
        let sum = d_in + d_out;
        let len = sum.length();
        if len > 0.05 {
            let b = sum / len;
            (b, d_out.dot(b))
        } else {
            // ~180° reversal: treat as flat cap
            (d_out, 1.0_f32)
        }
    } else {
        (d_out, 1.0_f32)
    };

    (0..s).map(|j| {
        let theta = TAU * j as f32 / sides as f32;
        let (st, ct) = theta.sin_cos();

        // Outward normal in the d_out frame (used for position)
        let n_out = ct * r_out + st * u_out;
        // Outward normal in the d_in frame (for blending at joints)
        let n_in  = ct * r_in  + st * u_in;

        // Smooth normal: average of both adjacent segment cylinder normals
        let normal = if is_end {
            n_out
        } else {
            (n_out + n_in).normalize_or_zero()
        };

        // Base position (ring on plane ⊥ to d_out)
        let base = center + radius * n_out;

        // Miter displacement: move along d_out so the vertex lands on the bisector plane
        let pos = if !is_end && denom.abs() > 0.05 {
            let t = -(radius * n_out.dot(bisector)) / denom;
            let t_clamped = t.clamp(-radius * miter_limit, radius * miter_limit);
            base + t_clamped * d_out
        } else {
            base
        };

        Vertex { position: pos.to_array(), normal: normal.to_array(), color }
    }).collect()
}

// ---------------------------------------------------------------------------
// B-Rep preview mesh
// ---------------------------------------------------------------------------

/// Build a B-Rep preview mesh without the old spherical joint blobs.
///
/// This is still only a viewport mesh.  The STEP export path uses `cadcore`
/// analytic surfaces and recovers sampled scaffold arcs as exact torus faces.
pub fn build_brep_preview_mesh(
    segments:        &[Segment],
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: &[bool; SectionType::COUNT],
    layer_min:       u32,
    layer_max:       u32,
) -> (Vec<Vertex>, Vec<u32>) {
    build_tube_mesh(
        segments,
        params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
    )
}

/// Build a B-Rep preview mesh with progress tracking.
pub fn build_brep_preview_mesh_with_progress(
    segments:        &[Segment],
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: &[bool; SectionType::COUNT],
    layer_min:       u32,
    layer_max:       u32,
) -> (Vec<Vertex>, Vec<u32>, Vec<f32>) {
    build_tube_mesh_with_progress(
        segments,
        params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
    )
}

/// Capsule chain that approximates the post-boolean-union B-Rep geometry:
///
///  • **Hemisphere** at path start (faces away from first segment).
///  • **Open cylinder** (no caps) per segment.
///  • **Clipped sphere** (radius `r`) at every internal joint — only the
///    triangles that lie outside *both* adjacent **finite** cylinder volumes
///    are emitted.  This is exactly the portion of the sphere that remains
///    visible after OCCT boolean fuse.
///  • **Hemisphere** at path end (faces away from last segment).
#[allow(dead_code)]
fn build_capsule_chain_mesh(
    pts:   &[[f32; 3]],
    color: [f32; 4],
    r:     f32,
    sides: u32,
) -> (Vec<Vertex>, Vec<u32>) {
    let n = pts.len();
    debug_assert!(n >= 2);

    let mut verts: Vec<Vertex> = Vec::new();
    let mut idxs:  Vec<u32>   = Vec::new();

    let dirs: Vec<Vec3> = pts.windows(2).map(|w| {
        let d = Vec3::from(w[1]) - Vec3::from(w[0]);
        if d.length_squared() > 1e-12 { d.normalize() } else { Vec3::Z }
    }).collect();

    // ── Start hemisphere (faces −dirs[0]) ────────────────────────────────
    {
        let (pv, pi) = hemisphere_mesh(Vec3::from(pts[0]), -dirs[0], r, sides, color);
        let base = verts.len() as u32;
        verts.extend_from_slice(&pv);
        idxs.extend(pi.iter().map(|&i| i + base));
    }

    // ── Open cylinder per segment ─────────────────────────────────────────
    for i in 0..n - 1 {
        let a = Vec3::from(pts[i]);
        let b = Vec3::from(pts[i + 1]);
        if (b - a).length_squared() < 1e-8 { continue; }
        let (pv, pi) = open_cylinder_mesh(a, b, r, sides, dirs[i], color);
        let base = verts.len() as u32;
        verts.extend_from_slice(&pv);
        idxs.extend(pi.iter().map(|&i| i + base));
    }

    // ── Clipped sphere at every internal joint ────────────────────────────
    for i in 1..n - 1 {
        let (pv, pi) = clipped_sphere_mesh(
            Vec3::from(pts[i]), r, sides, color,
            dirs[i - 1], dirs[i],
        );
        let base = verts.len() as u32;
        verts.extend_from_slice(&pv);
        idxs.extend(pi.iter().map(|&i| i + base));
    }

    // ── End hemisphere (faces +dirs[n−2]) ─────────────────────────────────
    {
        let (pv, pi) = hemisphere_mesh(Vec3::from(pts[n - 1]), dirs[n - 2], r, sides, color);
        let base = verts.len() as u32;
        verts.extend_from_slice(&pv);
        idxs.extend(pi.iter().map(|&i| i + base));
    }

    (verts, idxs)
}

/// Hemisphere cap at `center` with the pole pointing in `dir`.
/// Covers φ ∈ [0°, 90°] in the `dir` half-space.
#[allow(dead_code)]
fn hemisphere_mesh(
    center: Vec3,
    dir:    Vec3,   // outward pole direction (unit)
    r:      f32,
    sides:  u32,
    color:  [f32; 4],
) -> (Vec<Vertex>, Vec<u32>) {
    let slices = sides.max(4);
    let rings  = (sides / 2).max(2); // half the sphere = half the rings
    let w      = slices + 1;
    let (right, up) = perp_frame(dir);

    let mut verts: Vec<Vertex> = Vec::new();
    let mut idxs:  Vec<u32>   = Vec::new();

    // φ goes from 0 (equator) to π/2 (pole)
    for j in 0..=rings {
        let phi     = std::f32::consts::FRAC_PI_2 * j as f32 / rings as f32;
        let cos_phi = phi.cos();
        let sin_phi = phi.sin();
        for i in 0..=slices {
            let theta = TAU * i as f32 / slices as f32;
            let (st, ct) = theta.sin_cos();
            let n = cos_phi * (ct * right + st * up) + sin_phi * dir;
            verts.push(Vertex {
                position: (center + r * n).to_array(),
                normal:   n.to_array(),
                color,
            });
        }
    }
    for j in 0..rings {
        for i in 0..slices {
            let a = j * w + i;
            let b = a + w;
            idxs.extend([a, a + 1, b,   a + 1, b + 1, b]);
        }
    }
    (verts, idxs)
}

/// Sphere of radius `r` at `center`, clipped to only the triangles
/// visible after boolean union with two **finite** adjacent cylinders.
///
/// ## Correct visibility test (finite cylinders)
///
/// For an internal vertex P with incoming direction `d_in` (prev→P) and
/// outgoing direction `d_out` (P→next), define:
///
///   d_prev = −d_in   (from P toward the previous vertex)
///   d_next =  d_out  (from P toward the next vertex)
///
/// A sphere point X = P + r·n is covered by the **prev** finite cylinder
/// (axis −d_prev = d_in, radius r, extending from P back along d_in) when
/// the signed projection along that axis falls within the cylinder body:
///
///   t_prev = dot(q, −d_prev) = dot(q, d_in) = r · dot(n, d_in)
///   covered_prev  ↔  t_prev ≥ −tol   (inside or at the cylinder end)
///
/// For long segments dot(q, d_in) ≥ −tol is equivalent to n·d_in ≥ 0.
/// Similarly for the next cylinder:
///
///   t_next = dot(q, d_next) = dot(q, d_out) = r · dot(n, d_out)
///   covered_next  ↔  t_next ≥ −tol  ↔  n·d_out ≥ 0
///
/// Visible (not covered by either finite cylinder):
///
///   n·d_in  < −tol/r    (point projects "behind" the incoming cylinder end)
///   n·d_out < −tol/r    (point projects "behind" the outgoing cylinder start)
///
/// Equivalently and symmetrically (noting d_prev = −d_in, d_next = d_out):
///
///   dot(q, d_prev) < −tol   →   n·d_in  > tol/r
///   dot(q, d_next) < −tol   →   n·d_out < −tol/r
///
/// For a 90° corner (d_in=+X, d_out=+Y) this selects the +X/−Y quadrant —
/// the convex outer elbow that neither cylinder body covers.  At a 180°
/// hairpin it selects the forward hemisphere — both cylinders leave that
/// half exposed.
#[allow(dead_code)]
fn clipped_sphere_mesh(
    center: Vec3,
    r:      f32,
    sides:  u32,
    color:  [f32; 4],
    d_in:   Vec3,   // unit direction of incoming segment  (prev vertex → P)
    d_out:  Vec3,   // unit direction of outgoing segment  (P → next vertex)
) -> (Vec<Vertex>, Vec<u32>) {
    let slices = sides.max(4);
    let rings  = sides.max(4);
    let w      = slices + 1;

    // Small tolerance normalised to radius so it scales with filament size.
    // ≈ 5 % of r keeps the boundary crisp without leaving gaps.
    let tol = 0.05_f32;   // fraction of r

    let mut verts:   Vec<Vertex> = Vec::new();
    let mut visible: Vec<bool>   = Vec::new();

    for j in 0..=rings {
        let phi     = std::f32::consts::PI * j as f32 / rings as f32
                      - std::f32::consts::FRAC_PI_2;
        let cos_phi = phi.cos();
        let sin_phi = phi.sin();
        for i in 0..=slices {
            let theta = TAU * i as f32 / slices as f32;
            let n = Vec3::new(cos_phi * theta.cos(), cos_phi * theta.sin(), sin_phi);

            // Finite-cylinder coverage test (see doc-comment above).
            //
            // For the PREV cylinder (axis d_in, body from −L_prev to ~0 at P):
            //   t_prev = q·d_in = r·(n·d_in)
            //   covered_prev ↔ t_prev ≤ ov ≈ 0  ↔  n·d_in ≤ tol
            //   outside_prev ↔ n·d_in > tol  (sphere point is "past" the cylinder end)
            //
            // For the NEXT cylinder (axis d_out, body from ~0 at P to +L_next):
            //   t_next = q·d_out = r·(n·d_out)
            //   covered_next ↔ t_next ≥ −ov ≈ 0  ↔  n·d_out ≥ −tol
            //   outside_next ↔ n·d_out < −tol (sphere point is "before" the cylinder start)
            //
            // Visible = outside both finite cylinders:
            let vis = n.dot(d_in) > tol && n.dot(d_out) < -tol;

            verts.push(Vertex {
                position: (center + r * n).to_array(),
                normal:   n.to_array(),
                color,
            });
            visible.push(vis);
        }
    }

    let mut idxs: Vec<u32> = Vec::new();
    for j in 0..rings {
        for i in 0..slices {
            let a = j * w + i;
            let b = a + w;
            if visible[a as usize] && visible[(a+1) as usize] && visible[b as usize] {
                idxs.extend([a, a + 1, b]);
            }
            if visible[(a+1) as usize] && visible[(b+1) as usize] && visible[b as usize] {
                idxs.extend([a + 1, b + 1, b]);
            }
        }
    }

    (verts, idxs)
}

/// Open cylinder (no caps) from `a` to `b` with radius `r` and `sides` sides.
#[allow(dead_code)]
fn open_cylinder_mesh(
    a:     Vec3,
    b:     Vec3,
    r:     f32,
    sides: u32,
    dir:   Vec3,
    color: [f32; 4],
) -> (Vec<Vertex>, Vec<u32>) {
    let s = sides as usize;
    let (right, up) = perp_frame(dir);

    let mut verts: Vec<Vertex> = Vec::with_capacity(s * 2);
    let mut idxs:  Vec<u32>   = Vec::new();

    for &pt in &[a, b] {
        for j in 0..s {
            let theta = TAU * j as f32 / sides as f32;
            let (st, ct) = theta.sin_cos();
            let n = ct * right + st * up;
            verts.push(Vertex {
                position: (pt + r * n).to_array(),
                normal:   n.to_array(),
                color,
            });
        }
    }

    let b0 = 0u32;
    let b1 = s as u32;
    for j in 0..s as u32 {
        let j1 = (j + 1) % s as u32;
        // CCW outward winding
        idxs.extend([b0 + j, b1 + j, b0 + j1,   b0 + j1, b1 + j, b1 + j1]);
    }

    (verts, idxs)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Build a right-handed frame (right, up) perpendicular to `d`.
///
/// For near-horizontal segments (typical FDM extrusion in XY plane):
/// - hint = world Z  →  right lies in XY plane, up ≈ world Z.
///
/// For near-vertical segments (Z hops):
/// - hint = world Y  →  avoids degenerate cross-product.
fn perp_frame(d: Vec3) -> (Vec3, Vec3) {
    let hint  = if d.z.abs() < 0.9 { Vec3::Z } else { Vec3::Y };
    let right = hint.cross(d);
    // Guard against rare exact-parallel case
    let right = if right.length_squared() > 1e-6 {
        right.normalize()
    } else {
        Vec3::X
    };
    let up = d.cross(right).normalize_or_zero();
    (right, up)
}




// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// One extruded polyline through `pts`, all in one section.
    fn segments_through(pts: &[[f32; 3]]) -> Vec<Segment> {
        pts.windows(2)
            .map(|w| Segment {
                start: w[0],
                end: w[1],
                section: SectionType::Infill,
                layer: 0,
                is_extrusion: true,
            })
            .collect()
    }

    /// A circle of radius `r` sampled `n` times — a path that is all curvature,
    /// which is what the honeycomb's rounded corners amount to.
    fn circle(r: f32, n: usize) -> Vec<[f32; 3]> {
        (0..=n)
            .map(|i| {
                let a = TAU * i as f32 / n as f32;
                [r * a.cos(), r * a.sin(), 0.0]
            })
            .collect()
    }

    fn tube() -> TubeParams {
        // The shipped preview tube: 64 sides is what makes the budget bite.
        TubeParams { diameter: 0.5, sides: 64, miter_limit: 3.0 }
    }

    fn mesh(pts: &[[f32; 3]], params: &TubeParams) -> (Vec<Vertex>, Vec<u32>) {
        build_tube_mesh(
            &segments_through(pts),
            params,
            false,
            &[true; SectionType::COUNT],
            0,
            u32::MAX,
        )
    }

    /// A model that already fits must come out untouched — every centre-line
    /// point, every side.  Anything that renders today has to keep rendering
    /// identically, byte for byte.
    #[test]
    fn under_budget_is_not_thinned() {
        let params = tube();
        let pts = circle(5.0, 2_000);
        assert!(pts.len() * params.sides as usize <= PREVIEW_VERTEX_BUDGET);

        let mut polylines = vec![(
            pts.iter().map(|&p| (p, 0.0f32)).collect::<Vec<_>>(),
            SectionType::Infill,
        )];
        let fitted = fit_preview_budget(&mut polylines, &params);
        assert_eq!(polylines[0].0.len(), pts.len(), "an in-budget path lost points");
        assert_eq!(fitted.sides, params.sides, "an in-budget path lost sides");

        // And the mesh it produces is the tube it always was: a ring per point
        // plus the two end caps.
        let (verts, idxs) = mesh(&pts, &params);
        assert!(verts.len() >= pts.len() * params.sides as usize);
        assert!(!idxs.is_empty());
    }

    /// Over budget the preview thins itself — and stays inside the budget.
    #[test]
    fn over_budget_fits_the_budget() {
        let params = tube();
        let pts = circle(5.0, 40_000);
        assert!(pts.len() * params.sides as usize > PREVIEW_VERTEX_BUDGET);

        let (verts, idxs) = mesh(&pts, &params);
        assert!(verts.len() <= PREVIEW_VERTEX_BUDGET,
            "thinned mesh still carries {} vertices", verts.len());
        assert!(!idxs.is_empty(), "thinning must not empty the mesh");
    }

    /// Thinning may only drop points where the path can afford it: every original
    /// point must still lie within the sagitta budget of the kept centre line, or
    /// the tube would visibly cut a corner it is supposed to follow.
    #[test]
    fn thinning_keeps_the_shape() {
        let params = tube();
        let tol = params.radius() * MAX_SAG_FRACTION;

        for radius in [1.0f32, 5.0, 50.0] {
            let pts = circle(radius, 40_000);
            let mut polylines = vec![(
                pts.iter().map(|&p| (p, 0.0f32)).collect::<Vec<_>>(),
                SectionType::Infill,
            )];
            fit_preview_budget(&mut polylines, &params);
            let kept: Vec<[f32; 3]> = polylines[0].0.iter().map(|q| q.0).collect();
            assert!(kept.len() >= 3, "r={radius}: thinned to {} points", kept.len());

            // Worst distance from an original point to the kept polyline.
            let mut worst = 0.0f32;
            let mut seg = 0usize;
            for &p in &pts {
                // The kept points are a subsequence, so a forward scan suffices.
                while seg + 2 < kept.len()
                    && (Vec3::from(p) - Vec3::from(kept[seg + 1])).length()
                        < (Vec3::from(p) - Vec3::from(kept[seg])).length()
                {
                    seg += 1;
                }
                let (a, b) = (Vec3::from(kept[seg]), Vec3::from(kept[seg + 1]));
                let ab = b - a;
                let t = if ab.length_squared() > 1e-12 {
                    ((Vec3::from(p) - a).dot(ab) / ab.length_squared()).clamp(0.0, 1.0)
                } else { 0.0 };
                worst = worst.max((Vec3::from(p) - (a + ab * t)).length());
            }
            // The sagitta estimate is first-order, so allow a small margin on it.
            assert!(worst <= tol * 1.5,
                "r={radius}: thinning moved the centre line by {worst} mm (budget {tol} mm)");
        }
    }

    /// Sides are the last thing to go: a path whose corners alone fill the budget
    /// gives up ring resolution rather than shape.
    #[test]
    fn sides_drop_only_after_thinning() {
        let params = tube();
        // A tight circle is all curvature: the turn bound keeps ~30 points per
        // revolution, so no amount of thinning can overflow the budget here.
        let mut polylines = vec![(
            circle(1.0, 40_000).iter().map(|&p| (p, 0.0f32)).collect::<Vec<_>>(),
            SectionType::Infill,
        )];
        let fitted = fit_preview_budget(&mut polylines, &params);
        assert_eq!(fitted.sides, params.sides,
            "thinning was enough; sides should not have been touched");
    }
}
