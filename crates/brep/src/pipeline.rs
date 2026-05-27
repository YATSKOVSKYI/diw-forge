//! B-Rep pipeline: toolpath → cadcore analytic solid → STEP file.
//!
//! ## Geometry construction
//!
//! Each toolpath is swept via cadcore analytic path APIs:
//!   - straight runs become cylinder faces
//!   - sampled scaffold arcs are recovered as single torus faces
//!   - optional `fillet_radius` rounds sharp centre-line corners before sweep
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
    math::Point3,
    ops::{
        analytic_path_from_polyline_samples, rounded_path_from_polyline,
        sharp_path_from_polyline_samples, sweep_circle_along_path, PathApproxOptions, SweepOptions,
        SweepPathSegment,
    },
    step::brep_to_step,
    topo::BRep,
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
    fn default() -> Self {
        Self::PerPath
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrepCornerMode {
    Auto,
    CenterlineRadius,
    EdgeChamfer,
}

impl Default for BrepCornerMode {
    fn default() -> Self {
        Self::Auto
    }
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
    /// When > 0.0, round sharp centre-line corners before sweeping.
    pub fillet_radius: f64,
    /// [legacy] Post-fuse solid fillet — ignored (no fuse step in cadcore).
    pub solid_fillet_radius: f64,
    /// Corner handling mode for CAD export.
    #[serde(default)]
    pub corner_mode: BrepCornerMode,
}

impl Default for BrepParams {
    fn default() -> Self {
        let radius = 0.2_f64;
        Self {
            radius,
            simplify_eps: 0.0,
            max_segments: 0,
            fuse_mode: BrepFuseMode::PerPath,
            fuzzy_tolerance: 0.002,
            use_pipe_shell: false,
            fillet_radius: 0.0,
            solid_fillet_radius: 0.0,
            corner_mode: BrepCornerMode::Auto,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ExportStats {
    pub toolpaths: usize,
    pub solids: usize,
    pub segments: usize,
}

// ── Public entry point ────────────────────────────────────────────────────────

/// Build a cadcore B-Rep solid from `toolpaths` and write it as a STEP file.
///
/// Path building is O(N) per toolpath via `sweep_circle_along_polyline`.
/// STEP serialisation is pure Rust — no temp file, no C++ dependency.
pub fn write_brep_step(
    out_writer: &mut impl Write,
    toolpaths: &[Toolpath],
    params: &BrepParams,
    progress: &AtomicUsize,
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

    let mut brep = BRep::new();
    let mut ok_count = 0usize;
    let n_tp = capped_tps.len().max(1);

    progress.store(5, Ordering::Relaxed);

    for (idx, tp) in capped_tps.iter().enumerate() {
        let points: Vec<Point3> = tp.points.iter().copied().map(point3).collect();
        let path_segments = cadcore_path_segments(
            &points,
            params.fillet_radius,
            params.radius,
            params.corner_mode,
        );

        let opts = SweepOptions {
            fillet_corners: false,
            name: Some(format!("path_{idx}")),
        };

        match sweep_circle_along_path(&mut brep, &path_segments, params.radius, &opts) {
            Ok(_) => ok_count += 1,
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
    let step_text =
        brep_to_step(&brep).map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;

    out_writer.write_all(step_text.as_bytes())?;

    progress.store(100, Ordering::Relaxed);

    eprintln!(
        "[brep] export complete (cadcore): paths={} ok={} segs={}",
        capped_tps.len(),
        ok_count,
        total_segs
    );

    Ok(ExportStats {
        toolpaths: capped_tps.len(),
        solids: ok_count,
        segments: total_segs,
    })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

fn cap_toolpaths<'a>(tps: &'a [Toolpath], max: usize) -> Vec<&'a Toolpath> {
    if max == 0 {
        return tps.iter().collect();
    }
    let mut count = 0usize;
    let mut out = Vec::new();
    for tp in tps {
        let segs = tp.points.len().saturating_sub(1);
        if count + segs > max {
            break;
        }
        count += segs;
        out.push(tp);
    }
    out
}

fn cadcore_path_segments(
    points: &[Point3],
    corner_radius: f64,
    profile_radius: f64,
    corner_mode: BrepCornerMode,
) -> Vec<SweepPathSegment> {
    let sampled = analytic_path_from_polyline_samples(points, PathApproxOptions::default());
    let sampled_has_arcs = sampled
        .iter()
        .any(|segment| matches!(segment, SweepPathSegment::Arc { .. }));
    let sampled_arcs_are_valid = sampled
        .iter()
        .all(|segment| arc_radius(segment).map_or(true, |r| r > profile_radius));

    match corner_mode {
        BrepCornerMode::CenterlineRadius => {
            if corner_radius > 0.0 {
                let safe_corner_radius = corner_radius.max(profile_radius * 1.01);
                return rounded_path_from_polyline(points, safe_corner_radius).unwrap_or_else(
                    |_| sharp_path_from_polyline_samples(points, PathApproxOptions::default()),
                );
            }
        }
        BrepCornerMode::EdgeChamfer => {
            return sharp_path_from_polyline_samples(points, PathApproxOptions::default());
        }
        BrepCornerMode::Auto => {
            if sampled_has_arcs && sampled_arcs_are_valid {
                return sampled;
            }
            if corner_radius > 0.0 {
                let safe_corner_radius = corner_radius.max(profile_radius * 1.01);
                return rounded_path_from_polyline(points, safe_corner_radius).unwrap_or_else(
                    |_| sharp_path_from_polyline_samples(points, PathApproxOptions::default()),
                );
            }
            if sampled_has_arcs {
                eprintln!(
                    "[brep] sampled arc radius is <= profile radius; restoring sharp corner to avoid invalid self-intersecting torus"
                );
                return sharp_path_from_polyline_samples(points, PathApproxOptions::default());
            }
        }
    }

    line_path_segments(points)
}

fn arc_radius(segment: &SweepPathSegment) -> Option<f64> {
    match segment {
        SweepPathSegment::Arc { start, center, .. } => Some((*start - *center).length()),
        SweepPathSegment::Line { .. } => None,
    }
}

fn line_path_segments(points: &[Point3]) -> Vec<SweepPathSegment> {
    let mut out = Vec::new();
    for pair in points.windows(2) {
        if (pair[1] - pair[0]).length() < 1.0e-7 {
            continue;
        }
        out.push(SweepPathSegment::Line {
            start: pair[0],
            end: pair[1],
        });
    }
    out
}

#[inline]
fn point3(p: [f64; 3]) -> Point3 {
    Point3::new(p[0], p[1], p[2])
}

#[cfg(test)]
mod tests {
    use super::*;
    use gcode_parser::SectionType;
    use scaffold_gen::{generate_p_shape_scaffold, PShapeScaffoldParams};
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn sharp_corner_exports_miter_ellipse() {
        let toolpaths = vec![Toolpath {
            layer: 0,
            feature: SectionType::Infill,
            points: vec![[0.0, 0.0, 0.0], [5.0, 0.0, 0.0], [5.0, 5.0, 0.0]],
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
        assert!(
            !step.contains("TOROIDAL_SURFACE"),
            "sharp corner exported as fillet"
        );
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
            layer: 0,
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

    #[test]
    fn edge_chamfer_mode_keeps_sampled_corner_sharp() {
        let mut points = vec![[1.0, -2.0, 0.0], [1.0, 0.0, 0.0]];
        for k in 1..=24 {
            let a = std::f64::consts::FRAC_PI_2 * k as f64 / 24.0;
            points.push([a.cos(), a.sin(), 0.0]);
        }
        points.push([-2.0, 1.0, 0.0]);

        let toolpaths = vec![Toolpath {
            layer: 0,
            feature: SectionType::Infill,
            points,
        }];
        let params = BrepParams {
            radius: 0.2,
            fillet_radius: 0.0,
            corner_mode: BrepCornerMode::EdgeChamfer,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(step.matches("CYLINDRICAL_SURFACE").count(), 2);
        assert!(
            step.contains("ELLIPSE"),
            "edge mode should use a miter boundary"
        );
        assert!(!step.contains("TOROIDAL_SURFACE"));
        assert!(!step.contains("SPHERICAL_SURFACE"));
    }

    #[test]
    fn tight_sampled_radius_does_not_export_invalid_spindle_torus() {
        let mut points = vec![[0.15, -1.0, 0.0], [0.15, 0.0, 0.0]];
        for k in 1..=24 {
            let a = std::f64::consts::FRAC_PI_2 * k as f64 / 24.0;
            points.push([0.15 * a.cos(), 0.15 * a.sin(), 0.0]);
        }
        points.push([-1.0, 0.15, 0.0]);

        let toolpaths = vec![Toolpath {
            layer: 0,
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

        assert!(!step.contains("TOROIDAL_SURFACE"));
        assert!(!step.contains("SPHERICAL_SURFACE"));
    }

    #[test]
    fn sampled_clockwise_radius_exports_single_analytic_torus() {
        let mut points = vec![[-2.0, 1.0, 0.0], [0.0, 1.0, 0.0]];
        for k in 1..=24 {
            let a = std::f64::consts::FRAC_PI_2 * (1.0 - k as f64 / 24.0);
            points.push([a.cos(), a.sin(), 0.0]);
        }
        points.push([1.0, -2.0, 0.0]);

        let toolpaths = vec![Toolpath {
            layer: 0,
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

    #[test]
    fn sharp_corner_with_path_radius_exports_single_analytic_torus() {
        let toolpaths = vec![Toolpath {
            layer: 0,
            feature: SectionType::Infill,
            points: vec![[-5.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 5.0, 0.0]],
        }];
        let params = BrepParams {
            radius: 0.2,
            fillet_radius: 1.0,
            corner_mode: BrepCornerMode::CenterlineRadius,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(step.matches("CYLINDRICAL_SURFACE").count(), 2);
        assert_eq!(step.matches("TOROIDAL_SURFACE").count(), 1);
        assert!(
            !step.contains("ELLIPSE"),
            "path radius should not use miter cuts"
        );
    }

    #[test]
    fn rounded_scaffold_pipeline_exports() {
        let mut scaffold = PShapeScaffoldParams::default();
        scaffold.layer_count = 1;
        scaffold.corner_radius = 0.15;
        scaffold.skirt_loops = 0;

        let parsed = generate_p_shape_scaffold(&scaffold).unwrap();
        let toolpaths = crate::toolpath::extract_toolpaths(&parsed.segments, 0, 0, 0.0, 0, None);
        let params = BrepParams {
            radius: scaffold.filament_diameter as f64 * 0.5,
            fillet_radius: 0.0,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert!(!step.contains("TOROIDAL_SURFACE"));
        assert!(!step.contains("SPHERICAL_SURFACE"));
    }
}
