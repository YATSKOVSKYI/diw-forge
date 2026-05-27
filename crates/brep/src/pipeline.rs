//! B-Rep pipeline: toolpath → cadcore analytic solid → STEP file.
//!
//! ## Geometry construction
//!
//! Each toolpath is swept via `cadcore::sweep_circle_along_polyline`:
//!   - (N−1) cylinder faces per straight segment
//!   - (N−2) toroidal fillets at each interior bend (when `fillet_radius > 0`)
//!   - 2 planar end caps
//!
//! Construction is **O(N)** per path.  No Boolean union.  No mesh.
//! All surfaces are exact analytic entities (STEP AP203: CYLINDRICAL_SURFACE,
//! TOROIDAL_SURFACE, PLANE).
//!
//! ## Parallelism
//!
//! Path building is sequential — cadcore's `BRep` is a single arena.  The
//! STEP serialisation is also pure Rust and single-threaded.  For large models
//! the export runs in a dedicated background thread (non-blocking UI), so
//! sequential building is sufficient.
//!
//! ## Fuse modes
//!
//! `BrepFuseMode` is kept for API compatibility with the Tauri frontend.
//! In cadcore every toolpath is an independent `Solid` inside the shared
//! `BRep`; all solids go into the same STEP file.  A Boolean fuse step is on
//! the cadcore roadmap but not yet implemented.

use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering};

use cadcore::{
    math::{Point3, UnitVec3},
    topo::BRep,
    ops::{sweep_circle_along_path, SweepOptions, SweepPathSegment},
    step::brep_to_step,
};

use crate::toolpath::Toolpath;

// ── Public params ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrepFuseMode {
    PerPath,
    PerLayer,
    WholeModel,
}

impl Default for BrepFuseMode {
    fn default() -> Self { Self::PerPath }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BrepParams {
    /// Filament cross-section radius (mm).
    pub radius: f64,
    /// Collinearity filter (radians); 0.0 = keep all points.
    pub simplify_eps: f64,
    /// Global segment cap (0 = no limit).
    pub max_segments: usize,
    /// Fuse grouping.  Kept for API compatibility — cadcore builds each path
    /// as an independent solid; all appear in one STEP file.
    pub fuse_mode: BrepFuseMode,
    /// [legacy] OCCT BOPAlgo fuzzy value — ignored.
    pub fuzzy_tolerance: f64,
    /// [legacy] OCCT MakePipeShell mode — ignored.
    pub use_pipe_shell: bool,
    /// When > 0.0, insert toroidal fillets at every interior bend.
    pub fillet_radius: f64,
    /// [legacy] Post-fuse solid fillet — ignored (no fuse step in cadcore).
    pub solid_fillet_radius: f64,
}

impl Default for BrepParams {
    fn default() -> Self {
        let radius = 0.2_f64;
        Self {
            radius,
            simplify_eps:        0.0,
            max_segments:        0,
            fuse_mode:           BrepFuseMode::PerPath,
            fuzzy_tolerance:     0.002,
            use_pipe_shell:      false,
            fillet_radius:       0.0,
            solid_fillet_radius: 0.0,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ExportStats {
    pub toolpaths: usize,
    pub solids:    usize,
    pub segments:  usize,
}

// ── Public entry point ────────────────────────────────────────────────────────

/// Build a cadcore B-Rep solid from `toolpaths` and write it as a STEP file.
///
/// Path building is O(N) per toolpath via `sweep_circle_along_polyline`.
/// STEP serialisation is pure Rust — no temp file, no C++ dependency.
pub fn write_brep_step(
    out_writer: &mut impl Write,
    toolpaths:  &[Toolpath],
    params:     &BrepParams,
    progress:   &AtomicUsize,
) -> io::Result<ExportStats> {
    progress.store(0, Ordering::Relaxed);

    if toolpaths.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "no toolpaths — check layer range and G-code",
        ));
    }

    let capped_tps = cap_toolpaths(toolpaths, params.max_segments);
    let total_segs: usize = capped_tps
        .iter()
        .map(|tp| tp.points.len().saturating_sub(1))
        .sum();

    let fillet = params.fillet_radius > 0.0;
    let mut brep     = BRep::new();
    let mut ok_count = 0usize;
    let n_tp         = capped_tps.len().max(1);

    progress.store(5, Ordering::Relaxed);

    for (idx, tp) in capped_tps.iter().enumerate() {
        let path_segments = analytic_path_segments(&tp.points);

        let opts = SweepOptions {
            fillet_corners: fillet,
            name: Some(format!("path_{idx}")),
        };

        match sweep_circle_along_path(&mut brep, &path_segments, params.radius, &opts) {
            Ok(_)    => ok_count += 1,
            Err(err) => eprintln!("[brep] path {idx}: {err}"),
        }

        let pct = 5 + (idx + 1) * 80 / n_tp;
        progress.store(pct.min(85), Ordering::Relaxed);
    }

    if ok_count == 0 {
        return Err(io::Error::new(
            io::ErrorKind::Other,
            "all path solid builds failed — nothing to export",
        ));
    }

    progress.store(90, Ordering::Relaxed);

    // Serialise to STEP — pure Rust, returns a String directly (no temp file)
    let step_text = brep_to_step(&brep)
        .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;

    out_writer.write_all(step_text.as_bytes())?;

    progress.store(100, Ordering::Relaxed);

    eprintln!(
        "[brep] export complete (cadcore): paths={} ok={} segs={}",
        capped_tps.len(), ok_count, total_segs
    );

    Ok(ExportStats {
        toolpaths: capped_tps.len(),
        solids:    ok_count,
        segments:  total_segs,
    })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

fn cap_toolpaths<'a>(tps: &'a [Toolpath], max: usize) -> Vec<&'a Toolpath> {
    if max == 0 {
        return tps.iter().collect();
    }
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

fn analytic_path_segments(points: &[[f64; 3]]) -> Vec<SweepPathSegment> {
    if points.len() < 2 {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < points.len() {
        if let Some((end_idx, arc)) = detect_circular_arc(points, i) {
            out.push(arc);
            i = end_idx;
        } else {
            out.push(SweepPathSegment::Line {
                start: point3(points[i]),
                end:   point3(points[i + 1]),
            });
            i += 1;
        }
    }
    out
}

fn detect_circular_arc(
    points: &[[f64; 3]],
    start:  usize,
) -> Option<(usize, SweepPathSegment)> {
    const MIN_ARC_POINTS: usize = 6;
    const MIN_ARC_ANGLE: f64 = 0.20;

    if start + MIN_ARC_POINTS - 1 >= points.len() {
        return None;
    }

    let a = point3(points[start]);
    let b = point3(points[start + 1]);
    let c = point3(points[start + 2]);
    let circle = circle_from_three_points(a, b, c)?;
    let radius_tol = (circle.radius * 0.03).max(0.01);

    let mut end = start + 2;
    let mut prev_radial = point3(points[end]) - circle.center;
    for k in start + 3..points.len() {
        let p = point3(points[k]);
        let radial = p - circle.center;
        let radial_len = radial.length();
        if (radial_len - circle.radius).abs() > radius_tol {
            break;
        }
        let turn = circle.normal.dot_vec(prev_radial.cross(radial));
        if turn <= 1.0e-9 {
            break;
        }
        end = k;
        prev_radial = radial;
    }

    if end < start + MIN_ARC_POINTS - 1 {
        return None;
    }

    let start_radial = point3(points[start]) - circle.center;
    let end_radial = point3(points[end]) - circle.center;
    let angle = circle
        .normal
        .dot_vec(start_radial.cross(end_radial))
        .atan2(start_radial.dot(end_radial))
        .abs();
    if angle < MIN_ARC_ANGLE {
        return None;
    }

    Some((
        end,
        SweepPathSegment::Arc {
            start:  point3(points[start]),
            end:    point3(points[end]),
            center: circle.center,
            normal: circle.normal,
        },
    ))
}

struct CircleFit {
    center: Point3,
    normal: UnitVec3,
    radius: f64,
}

fn circle_from_three_points(a: Point3, b: Point3, c: Point3) -> Option<CircleFit> {
    let u = b - a;
    let v = c - a;
    let w = u.cross(v);
    let w_len_sq = w.length_sq();
    if w_len_sq < 1.0e-18 {
        return None;
    }

    let center_offset = (u.length_sq() * v.cross(w) + v.length_sq() * w.cross(u))
        / (2.0 * w_len_sq);
    let center = a + center_offset;
    let radius = (a - center).length();
    if radius < 1.0e-6 {
        return None;
    }

    Some(CircleFit {
        center,
        normal: UnitVec3::try_from_vec(w)?,
        radius,
    })
}

#[inline]
fn point3(p: [f64; 3]) -> Point3 {
    Point3::new(p[0], p[1], p[2])
}

#[cfg(test)]
mod tests {
    use super::*;
    use gcode_parser::SectionType;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn sharp_corner_exports_miter_ellipse() {
        let toolpaths = vec![Toolpath {
            layer:   0,
            feature: SectionType::Infill,
            points: vec![
                [0.0, 0.0, 0.0],
                [5.0, 0.0, 0.0],
                [5.0, 5.0, 0.0],
            ],
        }];
        let params = BrepParams {
            radius: 0.5,
            fillet_radius: 0.0,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        let stats = write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(stats.solids, 1);
        assert!(step.contains("ELLIPSE"), "missing miter ellipse boundary");
        assert!(!step.contains("TOROIDAL_SURFACE"), "sharp corner exported as fillet");
    }

    #[test]
    fn sampled_radius_exports_single_analytic_torus() {
        let mut points = vec![[1.0, -2.0, 0.0], [1.0, 0.0, 0.0]];
        for k in 1..=24 {
            let a = std::f64::consts::FRAC_PI_2 * k as f64 / 24.0;
            points.push([a.cos(), a.sin(), 0.0]);
        }
        points.push([-2.0, 1.0, 0.0]);

        let toolpaths = vec![Toolpath {
            layer:   0,
            feature: SectionType::Infill,
            points,
        }];
        let params = BrepParams {
            radius: 0.2,
            fillet_radius: 0.0,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(step.matches("CYLINDRICAL_SURFACE").count(), 2);
        assert_eq!(step.matches("TOROIDAL_SURFACE").count(), 1);
    }
}
