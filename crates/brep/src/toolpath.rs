//! Toolpath extraction: G-code segments → cleaned polyline paths.
//!
//! ## Grouping policy
//!
//! A new toolpath begins only on a **real physical discontinuity**:
//!   - Travel move (is_extrusion == false)
//!   - Layer change (different `layer` index)
//!   - Large coordinate gap (> GAP_THRESHOLD mm between end of previous segment
//!     and start of current segment — retraction/restart without travel tag)
//!
//! **SectionType is NOT used as a split criterion.**  Slicer tags like
//! "WALL-OUTER" / "INFILL" change mid-stroke on a physically connected path;
//! splitting there creates disconnected B-Rep bodies that cannot be fused.
//! SectionType is stored only as metadata (the dominant feature type of the
//! first segment in the group).
//!
//! ## Simplification policy
//!
//! Douglas-Peucker is replaced by a **collinearity filter**: an intermediate
//! point is removed only when the angle between the incoming and outgoing
//! segment directions is below `simplify_eps` radians.
//!
//!   - `simplify_eps = 0.0` → keep every point (exact path, production STEP).
//!   - `simplify_eps = 0.009` (≈ 0.5°) → remove only nearly-straight mid-points.
//!
//! Real corners, U-turns, short connectors and arc inflection points are
//! always preserved because the angle test detects any non-trivial direction
//! change.

use gcode_parser::{Segment, SectionType};

// ── Constants ─────────────────────────────────────────────────────────────────

/// Maximum allowed gap (mm) between the end of one extrusion segment and the
/// start of the next before we consider the path broken.
///
/// Gaps larger than this indicate a retraction / restart without an explicit
/// travel tag.  0.5 mm is chosen to tolerate slicer rounding (positions are
/// stored as f32) while catching genuine breaks.
const GAP_THRESHOLD: f64 = 0.5;

// ── Public types ──────────────────────────────────────────────────────────────

pub struct Toolpath {
    pub layer:   u32,
    /// Dominant SectionType of the first segment in this path group.
    /// Informational only — not used for geometry splitting.
    pub feature: SectionType,
    pub points:  Vec<[f64; 3]>,
}

// ── Extraction ────────────────────────────────────────────────────────────────

/// `section_visible`: Optional per-feature visibility mask (length =
/// `SectionType::COUNT`).  Pass `Some(&[true; SectionType::COUNT])` or `None`
/// to include all features.  `Some(mask)` with `mask[i] == false` skips that
/// feature type entirely.
pub fn extract_toolpaths(
    segments:        &[Segment],
    layer_min:       u32,
    layer_max:       u32,
    simplify_eps:    f64,
    max_segments:    usize,
    section_visible: Option<&[bool]>,
) -> Vec<Toolpath> {
    let mut toolpaths: Vec<Toolpath> = Vec::new();
    let mut pts:   Vec<[f64; 3]>    = Vec::new();
    let mut cur_layer   = u32::MAX;
    let mut cur_feature = SectionType::Unknown;

    for seg in segments {
        // Skip travel moves — they break the extrusion path.
        if !seg.is_extrusion { continue; }
        // Skip out-of-range layers.
        if seg.layer < layer_min || seg.layer > layer_max { continue; }
        // Skip hidden feature types (optional visibility mask).
        // IMPORTANT: treat a hidden segment like a travel move — flush the
        // current path and reset position so the next visible segment cannot
        // be falsely "connected" across the invisible gap.
        if let Some(vis) = section_visible {
            let idx = seg.section as usize;
            if vis.get(idx).copied() == Some(false) {
                flush(&mut pts, cur_layer, cur_feature, &mut toolpaths, simplify_eps);
                cur_layer   = u32::MAX;
                cur_feature = SectionType::Unknown;
                continue;
            }
        }

        let s = to_f64(seg.start);
        let e = to_f64(seg.end);
        // Skip degenerate zero-length moves.
        if dist3(&s, &e) < 1e-6 { continue; }

        // Determine whether this segment continues the current path.
        let connects = !pts.is_empty()
            && seg.layer == cur_layer                       // same layer
            && dist3(pts.last().unwrap(), &s) < GAP_THRESHOLD; // physically adjacent

        // NOTE: seg.section (SectionType) is intentionally NOT checked here.
        // Slicer feature tags change mid-stroke on physically connected paths;
        // splitting on them would create disconnected B-Rep bodies.

        if connects {
            pts.push(e);
        } else {
            flush(&mut pts, cur_layer, cur_feature, &mut toolpaths, simplify_eps);
            pts.push(s);
            pts.push(e);
            cur_layer   = seg.layer;
            cur_feature = seg.section; // record dominant feature of path start
        }
    }
    flush(&mut pts, cur_layer, cur_feature, &mut toolpaths, simplify_eps);

    cap_toolpaths(toolpaths, max_segments)
}

fn flush(
    pts:   &mut Vec<[f64; 3]>,
    layer: u32,
    feat:  SectionType,
    out:   &mut Vec<Toolpath>,
    eps:   f64,
) {
    if pts.len() >= 2 {
        let mut simplified = collinearity_filter(pts, eps);
        if simplified.len() >= 2 {
            // Closed-loop welding: if the path has ≥ 4 points and the last
            // point is within 0.15 mm of the first, snap it to the first.
            //
            // The old condition `d > 1e-5` was wrong: it skipped welding for
            // perfectly closed perimeters (d ≈ 0) where the slicer already
            // closed the loop exactly.  Keeping d = 0 as-is means two
            // identical points reach C++, creating coincident OCCT spheres.
            // The C++ clean_path() now removes such duplicate endpoints; this
            // Rust weld is a belt-and-suspenders step for d > 0 cases.
            if simplified.len() >= 4 {
                let d = dist3(&simplified[0], simplified.last().unwrap());
                if d < 0.15 {
                    let last_idx = simplified.len() - 1;
                    simplified[last_idx] = simplified[0];
                }
            }
            out.push(Toolpath { layer, feature: feat, points: simplified });
        }
    }
    pts.clear();
}

/// Keep only as many toolpaths as needed to stay under `max_segments` total.
fn cap_toolpaths(tps: Vec<Toolpath>, max: usize) -> Vec<Toolpath> {
    if max == 0 { return tps; }
    let mut count = 0usize;
    let mut out   = Vec::new();
    for tp in tps {
        let segs = tp.points.len().saturating_sub(1);
        if count + segs > max { break; }
        count += segs;
        out.push(tp);
    }
    out
}

// ── Collinearity filter ───────────────────────────────────────────────────────

/// Remove intermediate points that lie on a nearly-straight run.
///
/// A point `pts[i]` (for 0 < i < n-1) is removed when the angle between the
/// incoming direction `pts[i-1]→pts[i]` and the outgoing direction
/// `pts[i]→pts[i+1]` is less than `eps` radians.
///
/// - `eps = 0.0` → keep every point (exact B-Rep, no simplification).
/// - `eps = 0.009` (≈ 0.5°) → remove only nearly-collinear mid-points.
///
/// The first and last points are always kept.
/// All real corners, U-turns, and arc inflections are preserved because any
/// non-trivial direction change produces an angle well above typical eps.
pub fn collinearity_filter(pts: &[[f64; 3]], eps: f64) -> Vec<[f64; 3]> {
    let n = pts.len();
    if n <= 2 || eps < 0.0 {
        return pts.to_vec();
    }

    let mut out = Vec::with_capacity(n);
    out.push(pts[0]);

    for i in 1..n - 1 {
        let prev = &pts[i - 1];
        let cur  = &pts[i];
        let next = &pts[i + 1];

        let d_in  = unit3(sub3(cur,  prev));
        let d_out = unit3(sub3(next, cur));

        // dot product of unit vectors = cos(angle).
        // angle < eps  ↔  cos(angle) > cos(eps)  ↔  dot > cos(eps).
        // For small eps: cos(eps) ≈ 1 − eps²/2.
        // If either segment is degenerate (zero length), keep the point.
        let cos_eps = eps.cos();
        let dot = dot3(&d_in, &d_out);

        if dot <= cos_eps {
            // Meaningful direction change → keep.
            out.push(*cur);
        }
        // else: nearly collinear → skip (remove redundant point).
    }

    out.push(pts[n - 1]);
    out
}

// ── Geometry helpers ──────────────────────────────────────────────────────────

#[inline]
fn to_f64(v: [f32; 3]) -> [f64; 3] { [v[0] as f64, v[1] as f64, v[2] as f64] }

#[inline]
pub fn dist3(a: &[f64; 3], b: &[f64; 3]) -> f64 {
    let d = [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
    (d[0]*d[0] + d[1]*d[1] + d[2]*d[2]).sqrt()
}

#[inline]
fn sub3(a: &[f64; 3], b: &[f64; 3]) -> [f64; 3] {
    [a[0]-b[0], a[1]-b[1], a[2]-b[2]]
}

#[inline]
fn dot3(a: &[f64; 3], b: &[f64; 3]) -> f64 {
    a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
}

/// Return unit vector, or zero vector if length is negligible.
#[inline]
fn unit3(v: [f64; 3]) -> [f64; 3] {
    let l = (v[0]*v[0] + v[1]*v[1] + v[2]*v[2]).sqrt();
    if l < 1e-12 { [0.0, 0.0, 0.0] } else { [v[0]/l, v[1]/l, v[2]/l] }
}

// ── Legacy: kept for use by mesh-gen preview (unchanged API) ──────────────────

/// Douglas–Peucker — kept for the visual mesh-gen preview only.
/// B-Rep pipeline uses `collinearity_filter` instead.
pub fn douglas_peucker(pts: &[[f64; 3]], eps: f64) -> Vec<[f64; 3]> {
    if pts.len() <= 2 { return pts.to_vec(); }
    let (mut max_d, mut max_i) = (0.0f64, 0usize);
    let first = &pts[0];
    let last  = &pts[pts.len() - 1];
    for i in 1..pts.len() - 1 {
        let d = seg_dist(&pts[i], first, last);
        if d > max_d { max_d = d; max_i = i; }
    }
    if max_d > eps {
        let mut l = douglas_peucker(&pts[..=max_i], eps);
        let r     = douglas_peucker(&pts[max_i..],  eps);
        l.extend_from_slice(&r[1..]);
        l
    } else {
        vec![*first, *last]
    }
}

fn seg_dist(p: &[f64; 3], a: &[f64; 3], b: &[f64; 3]) -> f64 {
    let ab = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
    let l2 = ab[0]*ab[0] + ab[1]*ab[1] + ab[2]*ab[2];
    if l2 < 1e-30 { return dist3(p, a); }
    let t = ((p[0]-a[0])*ab[0] + (p[1]-a[1])*ab[1] + (p[2]-a[2])*ab[2]) / l2;
    let t = t.clamp(0.0, 1.0);
    let proj = [a[0]+t*ab[0], a[1]+t*ab[1], a[2]+t*ab[2]];
    dist3(p, &proj)
}
