/// occt_brep.h — C API for the OCCT B-Rep geometry pipeline.
///
/// ## Two-phase API (recommended for parallel builds)
///
///   Phase 1 (parallel-safe): occt_build_path_solid()
///     Build ONE path's pipe-sweep solid on any thread.
///     Returns an opaque handle (TopoDS_Shape* on the heap).
///     Independent paths can be built concurrently — OCCT 7.4+
///     uses atomic reference counting for its handles.
///
///   Phase 2 (single-threaded): occt_export_shapes_step()
///     Receive N opaque handles, perform optional cross-body fuse,
///     run ShapeUpgrade, validate, write STEP.
///
///   Cleanup: occt_free_shape() frees one handle after Phase 2.
///
/// ## Convenience all-in-one API
///
///   occt_export_step() — Phase 1 + Phase 2 in one call (single-threaded).
///   Suitable when Rust-side parallelism is not needed.

#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ── Shared input types ────────────────────────────────────────────────────────

typedef struct OcctPoint3 {
    double x, y, z;
} OcctPoint3;

typedef struct OcctPath {
    const OcctPoint3* points;
    int32_t           point_count;
    uint32_t          layer;
    uint32_t          feature;
} OcctPath;

typedef struct OcctParams {
    double  radius;
    double  junction_delta;   ///< reserved (was capsule sphere overlap — unused)
    double  fuzzy_tolerance;
    int32_t fuse_mode;        ///< 0=per_path  1=per_layer  2=whole_model
    /// Corner transition mode for BRepOffsetAPI_MakePipeShell:
    ///   0 → RightCorner first (sharp miter, no spheres), RoundCorner as last resort
    ///   1 → RoundCorner first (spherical fillet),        RightCorner as alternate
    ///  <0 → RightCorner only, no fallback (strictest — skip path if miter fails)
    int32_t use_pipe_shell;
    int32_t max_segments;     ///< 0 = no limit (applied on Rust side before this call)
    /// Per-path corner fillet radius (mm).  0 = sharp miter (no fillet).
    /// Applied to each individual path solid immediately after sweeping
    /// (Phase 1), before any cross-body fuse.
    double  fillet_radius;
    /// Post-fuse solid edge fillet radius (mm).  0 = no fillet.
    /// Applied to each assembled group solid after fuse + heal (Phase 2).
    /// Rounds all edges of the final structure — the correct CAD operation
    /// for rounding scaffold corners after the full geometry is built.
    double  solid_fillet_radius;
} OcctParams;

typedef struct OcctDiagnostics {
    int32_t input_paths;
    int32_t input_segments;
    /// Number of paths successfully swept with BRepOffsetAPI_MakePipeShell.
    int32_t cylinders_created;  // semantic: sweep_ok
    /// Number of paths where both sweep modes failed (skipped).
    int32_t spheres_created;    // semantic: sweep_fail
    int32_t fuse_failures;
    int32_t connected_bodies;
    int32_t brep_valid;
    int32_t step_ok;
} OcctDiagnostics;

// ── Phase 1: build one path's solid ──────────────────────────────────────────

/// Build a pipe-sweep solid for a single extrusion path.
/// Long paths are automatically split into overlapping chunks and returned
/// as a TopoDS_Compound.  No capsule-union fallback — all geometry is proper
/// BRepOffsetAPI_MakePipeShell.
///
/// Thread-safe: may be called concurrently for independent paths.
/// Returns an opaque `TopoDS_Shape*` on success, or NULL on failure
/// (message written to `err_buf`).
/// The caller MUST eventually pass the returned pointer to `occt_free_shape`.
void* occt_build_path_solid(
    const OcctPath*   path,
    const OcctParams* params,
    char*             err_buf,
    int32_t           err_buf_len
);

/// Free a shape handle returned by `occt_build_path_solid`.
void occt_free_shape(void* shape_handle);

// ── Phase 2: assemble + export ────────────────────────────────────────────────

/// Receive N shape handles, optionally fuse by layer/whole-model,
/// heal, validate, and write a STEP file.
///
/// `layer_ids` must be an array of `shape_count` layer indices, one per
/// handle — used for per-layer grouping when fuse_mode == 1.
///
/// NOT thread-safe (STEPControl_Writer has global OCCT state).
int32_t occt_export_shapes_step(
    void* const*      shape_handles,
    const uint32_t*   layer_ids,
    int32_t           shape_count,
    const OcctParams* params,
    const char*       output_path,
    OcctDiagnostics*  diag,
    char*             err_buf,
    int32_t           err_buf_len
);

// ── Convenience: all-in-one ───────────────────────────────────────────────────

/// Build + export in one call (single-threaded).
/// Equivalent to calling build_path_solid for each path then export_shapes_step.
int32_t occt_export_step(
    const OcctPath*   paths,
    int32_t           path_count,
    const OcctParams* params,
    const char*       output_path,
    OcctDiagnostics*  diag,
    char*             err_buf,
    int32_t           err_buf_len
);

#ifdef __cplusplus
} // extern "C"
#endif
