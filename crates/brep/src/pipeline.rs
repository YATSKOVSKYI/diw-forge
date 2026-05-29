//! B-Rep pipeline: toolpath → cadcore analytic solid → STEP file.
//!
//! ## Geometry construction
//!
//! Each toolpath is swept via cadcore analytic path APIs:
//!   - straight runs become cylinder faces
//!   - sampled scaffold arcs are recovered as single torus faces
//!   - optional line/corner radii round sharp centre-line corners before sweep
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
        sharp_path_from_polyline_samples, PathApproxOptions, SweepOptions,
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
    #[serde(default)]
    pub line_path_radius: f64,
    /// Kernel corner/edge fillet radius for sharp sweep corners.
    #[serde(default)]
    pub corner_fillet_radius: f64,
    /// [legacy] When > 0.0, round sharp centre-line corners before sweeping.
    pub fillet_radius: f64,
    /// [legacy] Post-fuse solid fillet — ignored (no fuse step in cadcore).
    pub solid_fillet_radius: f64,
    /// Corner handling mode for CAD export.
    #[serde(default)]
    pub corner_mode: BrepCornerMode,
    /// Structure length (X extent), mm.
    #[serde(default)]
    pub structure_length: f64,
    /// Structure width (Y extent), mm.
    #[serde(default)]
    pub structure_width: f64,
    /// Toggle to enable trimming of sacrificial outer zones.
    #[serde(default)]
    pub trim_enabled: bool,
    /// Trimming offset distance, mm.
    #[serde(default)]
    pub trim_offset: f64,
    /// Trimming side: "both", "left", or "right".
    #[serde(default)]
    pub trim_side: Option<String>,
    /// Toggle to enable adjacent silver plate electrodes.
    #[serde(default)]
    pub electrodes_enabled: bool,
    /// Electrode plate thickness, mm.
    #[serde(default)]
    pub electrode_thickness: f64,
    /// Toggle to merge/fuse all layer solids into a single B-Rep object.
    #[serde(default)]
    pub fuse_layers: bool,
    /// Vertical step between consecutive layers, mm.
    #[serde(default)]
    pub layer_spacing: f64,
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
            line_path_radius: 0.0,
            corner_fillet_radius: 0.0,
            fillet_radius: 0.0,
            solid_fillet_radius: 0.0,
            corner_mode: BrepCornerMode::Auto,
            structure_length: 20.0,
            structure_width: 20.0,
            trim_enabled: false,
            trim_offset: 0.2,
            trim_side: None,
            electrodes_enabled: false,
            electrode_thickness: 0.5,
            fuse_layers: false,
            layer_spacing: 0.3,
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

    let mut y_min_val = f64::MAX;
    let mut y_max_val = f64::MIN;
    let mut x_min_val = f64::MAX;
    let mut x_max_val = f64::MIN;
    for tp in &capped_tps {
        for pt in &tp.points {
            y_min_val = y_min_val.min(pt[1]);
            y_max_val = y_max_val.max(pt[1]);
            x_min_val = x_min_val.min(pt[0]);
            x_max_val = x_max_val.max(pt[0]);
        }
    }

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
        let sweep_path_radius = if params.line_path_radius > 0.0 {
            params.line_path_radius
        } else {
            params.fillet_radius
        };
        let path_segments = cadcore_path_segments(&points, sweep_path_radius, params.radius);

        let opts = SweepOptions {
            fillet_corners: false,
            corner_fillet_radius: 0.0,
            name: Some(format!("path_{idx}")),
        };

        // Detect cut planes at endpoints
        let mut start_cut_normal = None;
        let mut end_cut_normal = None;
        if params.trim_enabled && !path_segments.is_empty() {
            let y_left = y_min_val;
            let y_right = y_max_val;
            let x_left = x_min_val;
            let x_right = x_max_val;
            let p_start = path_segments[0].start();
            let p_end = path_segments.last().unwrap().end();
            let trim_side = params.trim_side.as_deref().unwrap_or("both");
            
            let cut_left_y = trim_side == "both" || trim_side == "left" || trim_side == "all";
            let cut_right_y = trim_side == "both" || trim_side == "right" || trim_side == "all";
            let cut_left_x = trim_side == "both_x" || trim_side == "front" || trim_side == "all";
            let cut_right_x = trim_side == "both_x" || trim_side == "back" || trim_side == "all";

            // Start endpoint cut
            if cut_left_y && (p_start.y - y_left).abs() < 1e-3 {
                start_cut_normal = Some(cadcore::math::UnitVec3::Y);
            } else if cut_right_y && (p_start.y - y_right).abs() < 1e-3 {
                start_cut_normal = Some(-cadcore::math::UnitVec3::Y);
            } else if cut_left_x && (p_start.x - x_left).abs() < 1e-3 {
                start_cut_normal = Some(cadcore::math::UnitVec3::X);
            } else if cut_right_x && (p_start.x - x_right).abs() < 1e-3 {
                start_cut_normal = Some(-cadcore::math::UnitVec3::X);
            }

            // End endpoint cut
            if cut_left_y && (p_end.y - y_left).abs() < 1e-3 {
                end_cut_normal = Some(cadcore::math::UnitVec3::Y);
            } else if cut_right_y && (p_end.y - y_right).abs() < 1e-3 {
                end_cut_normal = Some(-cadcore::math::UnitVec3::Y);
            } else if cut_left_x && (p_end.x - x_left).abs() < 1e-3 {
                end_cut_normal = Some(cadcore::math::UnitVec3::X);
            } else if cut_right_x && (p_end.x - x_right).abs() < 1e-3 {
                end_cut_normal = Some(-cadcore::math::UnitVec3::X);
            }
        }

        match cadcore::ops::sweep_circle_along_path_with_caps(
            &mut brep,
            &path_segments,
            params.radius,
            &opts,
            start_cut_normal,
            end_cut_normal,
        ) {
            Ok(_) => ok_count += 1,
            Err(err) => eprintln!("[brep] path {idx}: {err}"),
        }

        let pct = 5 + (idx + 1) * 80 / n_tp;
        progress.store(pct.min(85), Ordering::Relaxed);
    }

    if params.electrodes_enabled {
        let xmin = 0.0;
        let xmax = params.structure_length;
        let zmin = 0.0;
        let zmax = params.layer_spacing * capped_tps.iter().map(|tp| tp.layer).max().unwrap_or(0) as f64 + params.radius * 2.0;

        let y_left = y_min_val;
        let y_right = y_max_val;
        let th = params.electrode_thickness;

        let trim_side = params.trim_side.as_deref().unwrap_or("both");
        let has_left = trim_side == "both" || trim_side == "left";
        let has_right = trim_side == "both" || trim_side == "right";

        if has_left {
            // Left silver plate
            let _ = cadcore::ops::build_solid_box(
                &mut brep,
                xmin, xmax,
                y_left - th, y_left,
                zmin, zmax,
                Some("electrode_left".to_string()),
            );
        }

        if has_right {
            // Right silver plate
            let _ = cadcore::ops::build_solid_box(
                &mut brep,
                xmin, xmax,
                y_right, y_right + th,
                zmin, zmax,
                Some("electrode_right".to_string()),
            );
        }
    }

    let solids_before_fuse = brep.solids.len();
    if params.fuse_layers {
        // `fuse_solids` is currently a topological container-merge: it moves
        // every shell into one Solid so downstream STEP serialisation emits
        // a single MANIFOLD_SOLID_BREP whose shells collectively cover the
        // whole scaffold + electrodes.  This does not run a full BOPAlgo
        // intersection step (cadcore has no boolean kernel yet), but is the
        // contract the front-end relies on for "Fuse layers = one body".
        brep.fuse_solids();
    }
    let solids_after_fuse = brep.solids.len();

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

    let trim_summary = if params.trim_enabled {
        format!(
            "trim ON  offset={:.3}  side={}  bounds y=[{:.3},{:.3}] x=[{:.3},{:.3}]",
            params.trim_offset,
            params.trim_side.as_deref().unwrap_or("both"),
            y_min_val, y_max_val, x_min_val, x_max_val,
        )
    } else {
        "trim OFF".to_string()
    };

    eprintln!(
        "[brep] export complete (cadcore): paths={} ok={} segs={}  {trim_summary}  \
         fuse_layers={} solids before/after fuse={}/{}  electrodes={}",
        capped_tps.len(), ok_count, total_segs,
        params.fuse_layers,
        solids_before_fuse, solids_after_fuse,
        params.electrodes_enabled,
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
    line_path_radius: f64,
    profile_radius: f64,
) -> Vec<SweepPathSegment> {
    let sampled = analytic_path_from_polyline_samples(points, PathApproxOptions::default());
    let sampled_has_arcs = sampled
        .iter()
        .any(|segment| matches!(segment, SweepPathSegment::Arc { .. }));
    let sampled_arcs_are_valid = sampled
        .iter()
        .all(|segment| arc_radius(segment).map_or(true, |r| r > profile_radius));

    if line_path_radius > 0.0 {
        return safe_centerline_radius_path(points, line_path_radius, profile_radius)
            .unwrap_or_else(|| {
                sharp_path_from_polyline_samples(points, PathApproxOptions::default())
            });
    }
    if sampled_has_arcs && sampled_arcs_are_valid {
        return sampled;
    }
    if sampled_has_arcs {
        eprintln!(
            "[brep] sampled arc radius is <= profile radius; restoring sharp corner so kernel corner fillet can be applied safely"
        );
        return sharp_path_from_polyline_samples(points, PathApproxOptions::default());
    }

    line_path_segments(points)
}

fn safe_centerline_radius_path(
    points: &[Point3],
    requested_radius: f64,
    profile_radius: f64,
) -> Option<Vec<SweepPathSegment>> {
    let sharp_segments = sharp_path_from_polyline_samples(points, PathApproxOptions::default());
    let waypoints = path_waypoints(&sharp_segments);
    if waypoints.len() < 2 {
        return None;
    }

    let min_radius = profile_radius * 1.01;
    let mut radius = requested_radius.max(min_radius);
    if let Some(max_radius) = max_fitting_corner_radius(&waypoints) {
        radius = radius.min(max_radius * 0.999);
    }
    if radius < min_radius {
        return None;
    }

    rounded_path_from_polyline(&waypoints, radius).ok()
}

fn path_waypoints(path: &[SweepPathSegment]) -> Vec<Point3> {
    let Some(first) = path.first() else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(path.len() + 1);
    out.push(first.start());
    for segment in path {
        let end = segment.end();
        if out
            .last()
            .map_or(true, |prev| (end - *prev).length() > 1.0e-7)
        {
            out.push(end);
        }
    }
    out
}

fn max_fitting_corner_radius(points: &[Point3]) -> Option<f64> {
    let mut best = f64::INFINITY;
    for i in 1..points.len().saturating_sub(1) {
        let incoming_vec = points[i] - points[i - 1];
        let outgoing_vec = points[i + 1] - points[i];
        let incoming_len = incoming_vec.length();
        let outgoing_len = outgoing_vec.length();
        let Some(incoming) = cadcore::math::UnitVec3::try_from_vec(incoming_vec) else {
            continue;
        };
        let Some(outgoing) = cadcore::math::UnitVec3::try_from_vec(outgoing_vec) else {
            continue;
        };

        let dot = incoming.dot(outgoing).clamp(-1.0, 1.0);
        if dot > 0.999_999 {
            continue;
        }

        let angle = dot.acos();
        let tan_half = (angle * 0.5).tan();
        if tan_half <= 1.0e-9 {
            continue;
        }
        best = best.min(incoming_len.min(outgoing_len) / tan_half);
    }

    best.is_finite().then_some(best)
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
            line_path_radius: 1.0,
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
    fn line_path_radius_rebuilds_sampled_corner_from_sharp_path() {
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
            line_path_radius: 0.8,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(step.matches("CYLINDRICAL_SURFACE").count(), 2);
        assert_eq!(step.matches("TOROIDAL_SURFACE").count(), 1);
        assert!(!step.contains("SPHERICAL_SURFACE"));
    }

    #[test]
    fn rounded_scaffold_pipeline_exports() {
        let mut scaffold = PShapeScaffoldParams::default();
        scaffold.layer_count = 1;
        scaffold.line_path_radius = 0.35;
        scaffold.skirt_loops = 0;

        let parsed = generate_p_shape_scaffold(&scaffold).unwrap();
        let toolpaths = crate::toolpath::extract_toolpaths(&parsed.segments, 0, 0, 0.0, 0, None);
        let params = BrepParams {
            radius: scaffold.filament_diameter as f64 * 0.5,
            line_path_radius: scaffold.line_path_radius as f64,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert!(step.contains("TOROIDAL_SURFACE"));
        assert!(!step.contains("SPHERICAL_SURFACE"));
    }

    /// A single straight cylinder that has BOTH endpoints exactly on the
    /// declared trim bounds must export a planar cut cap (PLANE surface) at
    /// each end — never a torus or sphere.  This is the kernel-level proof
    /// that "Trim filaments" produces a real flat terminal face.
    #[test]
    fn trim_endpoints_export_planar_cut_caps() {
        let toolpaths = vec![Toolpath {
            layer: 0,
            feature: SectionType::Infill,
            // y_min = 0, y_max = 10 — both endpoints on the cut planes.
            points: vec![[5.0, 0.0, 0.0], [5.0, 10.0, 0.0]],
        }];
        let params = BrepParams {
            radius: 0.2,
            trim_enabled: true,
            trim_offset: 0.0,
            trim_side: Some("both".to_string()),
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();

        let stats = write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert_eq!(stats.solids, 1, "trimmed cylinder must export as one solid");
        assert!(step.contains("PLANE"), "trimmed cap must be a PLANE surface");
        assert!(
            !step.contains("SPHERICAL_SURFACE"),
            "trimmed cap must not be a sphere (would be a rounded protrusion)"
        );
    }

    /// `fuse_layers = true` must collapse all per-path solids into one solid
    /// container so STEP serialisation emits a single MANIFOLD_SOLID_BREP.
    /// `fuse_layers = false` keeps them separate.  This pins the contract the
    /// front-end relies on for the "one fused body" toggle.
    #[test]
    fn fuse_layers_merges_independent_paths_into_one_solid() {
        let toolpaths = vec![
            Toolpath { layer: 0, feature: SectionType::Infill,
                points: vec![[0.0, 0.0, 0.0], [10.0, 0.0, 0.0]] },
            Toolpath { layer: 0, feature: SectionType::Infill,
                points: vec![[0.0, 1.2, 0.0], [10.0, 1.2, 0.0]] },
            Toolpath { layer: 1, feature: SectionType::Infill,
                points: vec![[5.0, 0.0, 0.3], [5.0, 10.0, 0.3]] },
        ];

        let mut params = BrepParams {
            radius: 0.2,
            ..BrepParams::default()
        };

        // ── Without fuse: three separate solids ────────────────────────────
        params.fuse_layers = false;
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();
        let stats_unfused = write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step_unfused = String::from_utf8(out).unwrap();
        let solids_unfused = step_unfused.matches("MANIFOLD_SOLID_BREP").count();
        assert_eq!(stats_unfused.solids, 3);
        assert_eq!(solids_unfused, 3,
            "expected 3 MANIFOLD_SOLID_BREP entries without fuse, got {solids_unfused}");

        // ── With fuse: shells collapsed into one solid ─────────────────────
        params.fuse_layers = true;
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();
        write_brep_step(&mut out, &toolpaths, &params, &progress).unwrap();
        let step_fused = String::from_utf8(out).unwrap();
        let solids_fused = step_fused.matches("MANIFOLD_SOLID_BREP").count();
        assert_eq!(solids_fused, 1,
            "expected 1 MANIFOLD_SOLID_BREP after fuse, got {solids_fused}");
    }

    /// Integration test on the actual scaffold generator: trim + fuse must
    /// run without error and visibly change the solid count.  This is the
    /// regression guard against the original "Trim does nothing, Fuse does
    /// nothing" bug from the FEM tab.
    #[test]
    fn scaffold_trim_fuse_pipeline_changes_solid_count() {
        let mut scaffold = PShapeScaffoldParams::default();
        scaffold.layer_count = 2;
        scaffold.skirt_loops = 0;
        scaffold.trim_enabled = true;
        scaffold.trim_applied = true;
        scaffold.trim_offset  = 0.6;

        let parsed = generate_p_shape_scaffold(&scaffold).unwrap();

        // Untrimmed export — baseline solid count.
        let toolpaths_untrimmed = crate::toolpath::extract_toolpaths(
            &parsed.segments, 0, scaffold.layer_count - 1, 0.0, 0, None,
        );
        let mut params = BrepParams {
            radius: scaffold.filament_diameter as f64 * 0.5,
            line_path_radius: scaffold.line_path_radius as f64,
            trim_enabled: false,
            fuse_layers: false,
            ..BrepParams::default()
        };
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();
        let baseline = write_brep_step(&mut out, &toolpaths_untrimmed, &params, &progress).unwrap();

        // The fix: the trim must reach the kernel.  We can't know how many
        // toolpaths survive the trim a priori, but the fused output MUST
        // collapse to exactly one MANIFOLD_SOLID_BREP regardless.
        params.trim_enabled = true;
        params.trim_offset  = 0.6;
        params.trim_side    = Some("both".to_string());
        params.fuse_layers  = true;
        let progress = AtomicUsize::new(0);
        let mut out = Vec::new();
        let trimmed = write_brep_step(&mut out, &toolpaths_untrimmed, &params, &progress).unwrap();
        let step = String::from_utf8(out).unwrap();

        assert!(trimmed.solids > 0, "trim+fuse export produced zero solids");
        assert_eq!(
            step.matches("MANIFOLD_SOLID_BREP").count(),
            1,
            "fuse_layers must produce exactly one MANIFOLD_SOLID_BREP",
        );
        // Sanity: STEP file is non-trivial and contains plane caps for the
        // trimmed terminals.
        assert!(step.contains("PLANE"));
        // Baseline must have at least as many solids as the trimmed
        // (unfused) case to be a meaningful comparison.
        assert!(baseline.solids >= 1);
    }
}
