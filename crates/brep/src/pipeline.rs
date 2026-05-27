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
    math::Point3,
    topo::BRep,
    ops::{sweep_circle_along_polyline, SweepOptions},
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
        // Convert raw [f64; 3] points to cadcore Point3
        let waypoints: Vec<Point3> = tp.points
            .iter()
            .map(|&[x, y, z]| Point3::new(x, y, z))
            .collect();

        let opts = SweepOptions {
            fillet_corners: fillet,
            name: Some(format!("path_{idx}")),
        };

        match sweep_circle_along_polyline(&mut brep, &waypoints, params.radius, &opts) {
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
