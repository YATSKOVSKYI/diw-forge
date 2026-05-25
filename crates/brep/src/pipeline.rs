//! B-Rep pipeline: toolpath → OCCT C++ geometry → STEP file.
//!
//! ## Geometry construction
//!
//! **Primary**: `BRepOffsetAPI_MakePipeShell` — circular cross-section swept
//! along a `TopoDS_Wire` spine built from the cleaned G-code polyline.
//! Corner transitions at C0 kinks are handled by OCCT's `SetTransitionMode`:
//!   - `RightCorner` (default): sharp CAD-like miter joints.
//!   - `RoundCorner`: smooth spherical-fillet transitions.
//! The C++ side tries the preferred mode first, then the alternate, then
//! falls back to capsule-union (cylinders + spheres + BOPAlgo) if both fail.
//!
//! **Fallback**: capsule-union — used only when pipe sweep fails.
//!
//! ## Parallelism
//!
//! Phase 1 (build per-path solids) runs with rayon: every toolpath gets its
//! own `occt_build_path_solid` call on a rayon thread.  Each call is
//! independent — no shared OCCT state.  For a model with N paths and K CPUs
//! this is ~K× faster than single-threaded building.
//!
//! Phase 2 (optional cross-body fuse + STEP write) runs single-threaded
//! because STEPControl_Writer touches OCCT global model tables.
//!
//! ## Fuse modes
//!
//! - `PerPath`    — each path is its own B-Rep solid; fastest export.
//! - `PerLayer`   — all paths on the same layer fused into one solid per layer.
//! - `WholeModel` — single solid for the entire model; slowest but simplest.

use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering};

use occt_bridge::{
    build_path_solid, export_shapes_step, FuseMode,
    OcctParams, OcctPath, ShapeHandle,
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
    fn default() -> Self { Self::PerPath } // fastest default
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BrepParams {
    /// Filament cross-section radius (mm).
    pub radius: f64,
    /// Collinearity filter (radians); 0.0 = keep all points.
    pub simplify_eps: f64,
    /// Global segment cap (0 = no limit).
    pub max_segments: usize,
    /// Cross-body fuse grouping.
    pub fuse_mode: BrepFuseMode,
    /// BOPAlgo fuzzy value (mm).
    pub fuzzy_tolerance: f64,
    /// Experimental: try MakePipeShell before capsule-union fallback.
    pub use_pipe_shell: bool,
    /// Per-path edge fillet radius (mm). 0.0 = no fillet.
    /// Applied to each individual path solid after sweeping (before fuse).
    pub fillet_radius: f64,
    /// Post-fuse solid edge fillet radius (mm). 0.0 = no fillet.
    /// Applied to each assembled group solid after fuse + heal.
    /// Rounds all edges of the final structure — the correct operation for
    /// rounding scaffold corners after the full geometry is assembled.
    pub solid_fillet_radius: f64,
}

impl Default for BrepParams {
    fn default() -> Self {
        let radius = 0.2_f64;
        Self {
            radius,
            simplify_eps:       0.0,
            max_segments:       0,      // 0 = no limit — export full model
            fuse_mode:          BrepFuseMode::PerPath,
            fuzzy_tolerance:    0.002,
            use_pipe_shell:     false,
            fillet_radius:      0.0,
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

/// Build a true OCCT B-Rep solid from `toolpaths` and write it as a STEP file.
///
/// Phase 1 (per-path solid building) runs in parallel via rayon.
/// Phase 2 (fuse + STEP write) is single-threaded.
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

    // Apply segment cap — keep only as many toolpaths as needed.
    let capped_tps = cap_toolpaths(toolpaths, params.max_segments);

    let total_segs: usize = capped_tps
        .iter()
        .map(|tp| tp.points.len().saturating_sub(1))
        .sum();

    let r = params.radius;
    let c_params = OcctParams {
        radius:               r,
        junction_delta:       (0.05 * r).min(0.02),
        fuzzy_tolerance:      params.fuzzy_tolerance,
        fuse_mode:            match params.fuse_mode {
            BrepFuseMode::PerPath    => FuseMode::PerPath,
            BrepFuseMode::PerLayer   => FuseMode::PerLayer,
            BrepFuseMode::WholeModel => FuseMode::WholeModel,
        },
        use_pipe_shell:       params.use_pipe_shell,
        max_segments:         0,
        fillet_radius:        params.fillet_radius,
        solid_fillet_radius:  params.solid_fillet_radius,
    };

    progress.store(5, Ordering::Relaxed);

    let n_tp = capped_tps.len().max(1);

    // ── Phase 1: per-path solid building (sequential) ────────────────────────
    //
    // OCCT high-level builder APIs (BRepOffsetAPI_MakePipeShell, ShapeFix_Shape,
    // BOPAlgo_Builder, ShapeUpgrade_UnifySameDomain) access global internal state
    // and are NOT thread-safe when called concurrently from multiple threads.
    // Rayon parallelism here caused STATUS_ACCESS_VIOLATION in the OCCT C++ layer.
    //
    // The export already runs in a dedicated background thread (non-blocking UI),
    // so sequential OCCT calls are sufficient and correct.
    //
    // Progress ticks up from 5 → 85 proportional to completed paths.
    let progress_ref = &progress; // borrow for closure

    let results: Vec<(Option<ShapeHandle>, u32)> = capped_tps
        .iter()
        .enumerate()
        .map(|(idx, tp)| {
            let path = OcctPath {
                points:  &tp.points,
                layer:   tp.layer,
                feature: tp.feature as u32,
            };

            let handle = match build_path_solid(&path, &c_params) {
                Ok(h)    => Some(h),
                Err(msg) => {
                    eprintln!("[brep] path {idx}: {msg}");
                    None
                }
            };

            // Tick progress (rough — based on path index, not segments).
            let done = idx + 1;
            let pct  = 5 + done * 80 / n_tp;
            progress_ref.store(pct.min(85), Ordering::Relaxed);

            (handle, tp.layer)
        })
        .collect();

    // Collect successful handles and their layers.
    let mut handles:   Vec<ShapeHandle> = Vec::new();
    let mut layer_ids: Vec<u32>         = Vec::new();
    for (maybe_h, layer) in results {
        if let Some(h) = maybe_h {
            handles.push(h);
            layer_ids.push(layer);
        }
    }

    if handles.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::Other,
            "all path solid builds failed — nothing to export",
        ));
    }

    progress.store(87, Ordering::Relaxed);

    // ── Phase 2: assemble + STEP (single-threaded) ────────────────────────────
    let tmp = tempfile::Builder::new()
        .suffix(".step")
        .tempfile()
        .map_err(|e| io::Error::new(io::ErrorKind::Other, e))?;
    let tmp_path = tmp.path().to_path_buf();

    let diag = export_shapes_step(&handles, &layer_ids, &c_params, &tmp_path)
        .map_err(|msg| io::Error::new(io::ErrorKind::Other, msg))?;

    progress.store(95, Ordering::Relaxed);

    // ── Stream STEP bytes to caller ───────────────────────────────────────────
    let step_bytes = std::fs::read(&tmp_path)?;
    out_writer.write_all(&step_bytes)?;

    progress.store(100, Ordering::Relaxed);

    eprintln!(
        "[brep] export complete: paths={} segs={} \
         sweep_ok={} sweep_fail={} fuse_fail={} bodies={} valid={} step={}",
        diag.input_paths, total_segs,
        diag.sweep_ok, diag.fallback_capsule,
        diag.fuse_failures, diag.connected_bodies,
        if diag.brep_valid { "yes" } else { "NO" },
        if diag.step_ok    { "ok"  } else { "FAIL" },
    );

    Ok(ExportStats {
        toolpaths: capped_tps.len(),
        solids:    diag.connected_bodies as usize,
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
