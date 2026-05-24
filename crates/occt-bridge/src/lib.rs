//! Rust bindings for the C++ OCCT B-Rep geometry pipeline.
//!
//! ## Two-phase API (used by brep::pipeline with rayon)
//!
//! 1. [`build_path_solid`] — build one path's capsule-union solid.
//!    Thread-safe; call from rayon for O(N_cpu) parallelism.
//! 2. [`export_shapes_step`] — assemble + optional cross-body fuse + STEP.
//!    Single-threaded (STEPControl_Writer global state).
//!
//! ## Convenience API
//!
//! [`export_step`] — single call, single thread.  Use when parallelism is
//! not needed (e.g. small models or debugging).

use std::ffi::CString;
use std::path::Path;

// ── Raw C FFI ─────────────────────────────────────────────────────────────────

pub mod sys {
    #[repr(C)]
    pub struct OcctPoint3 { pub x: f64, pub y: f64, pub z: f64 }

    #[repr(C)]
    pub struct OcctPath {
        pub points:      *const OcctPoint3,
        pub point_count: i32,
        pub layer:       u32,
        pub feature:     u32,
    }

    #[repr(C)]
    pub struct OcctParams {
        pub radius:               f64,
        pub junction_delta:       f64,
        pub fuzzy_tolerance:      f64,
        pub fuse_mode:            i32,
        pub use_pipe_shell:       i32,
        pub max_segments:         i32,
        pub fillet_radius:        f64,   // per-path edge fillet (0 = none)
        pub solid_fillet_radius:  f64,   // post-fuse solid edge fillet (0 = none)
    }

    #[repr(C)]
    #[derive(Debug, Default, Clone, Copy)]
    pub struct OcctDiagnostics {
        pub input_paths:       i32,
        pub input_segments:    i32,
        pub cylinders_created: i32,
        pub spheres_created:   i32,
        pub fuse_failures:     i32,
        pub connected_bodies:  i32,
        pub brep_valid:        i32,
        pub step_ok:           i32,
    }

    #[link(name = "occt_bridge_cpp", kind = "static")]
    extern "C" {
        pub fn occt_build_path_solid(
            path:        *const OcctPath,
            params:      *const OcctParams,
            err_buf:     *mut std::os::raw::c_char,
            err_buf_len: i32,
        ) -> *mut std::os::raw::c_void;

        pub fn occt_free_shape(handle: *mut std::os::raw::c_void);

        pub fn occt_export_shapes_step(
            handles:     *const *mut std::os::raw::c_void,
            layer_ids:   *const u32,
            shape_count: i32,
            params:      *const OcctParams,
            output_path: *const std::os::raw::c_char,
            diag:        *mut OcctDiagnostics,
            err_buf:     *mut std::os::raw::c_char,
            err_buf_len: i32,
        ) -> i32;

        pub fn occt_export_step(
            paths:       *const OcctPath,
            path_count:  i32,
            params:      *const OcctParams,
            output_path: *const std::os::raw::c_char,
            diag:        *mut OcctDiagnostics,
            err_buf:     *mut std::os::raw::c_char,
            err_buf_len: i32,
        ) -> i32;
    }
}

// ── Public safe types ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FuseMode {
    #[default]
    PerPath    = 0,
    PerLayer   = 1,
    WholeModel = 2,
}

#[derive(Debug, Clone)]
pub struct OcctParams {
    pub radius:               f64,
    pub junction_delta:       f64,
    pub fuzzy_tolerance:      f64,
    pub fuse_mode:            FuseMode,
    pub use_pipe_shell:       bool,
    pub max_segments:         usize,
    /// Per-path edge fillet radius (mm). 0.0 = no fillet.
    /// Applied to each individual path solid after sweeping (Phase 1).
    pub fillet_radius:        f64,
    /// Post-fuse solid edge fillet radius (mm). 0.0 = no fillet.
    /// Applied to each assembled group solid after fuse + heal (Phase 2).
    pub solid_fillet_radius:  f64,
}

impl Default for OcctParams {
    fn default() -> Self {
        let r = 0.2_f64;
        Self {
            radius:               r,
            junction_delta:       (0.005 * r).min(0.003),
            fuzzy_tolerance:      0.001,
            fuse_mode:            FuseMode::PerLayer,
            use_pipe_shell:       false,
            max_segments:         0,
            fillet_radius:        0.0,
            solid_fillet_radius:  0.0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Diagnostics {
    pub input_paths:      i32,
    pub input_segments:   i32,
    /// Paths successfully built with BRepOffsetAPI_MakePipeShell sweep.
    pub sweep_ok:         i32,
    /// Paths that fell back to capsule-union geometry.
    pub fallback_capsule: i32,
    pub fuse_failures:    i32,
    pub connected_bodies: i32,
    pub brep_valid:       bool,
    pub step_ok:          bool,
}

pub struct OcctPath<'a> {
    pub points:  &'a [[f64; 3]],
    pub layer:   u32,
    pub feature: u32,
}

// ── Opaque shape handle ───────────────────────────────────────────────────────

/// Owns a heap-allocated `TopoDS_Shape` returned by the C++ side.
/// Automatically freed via `occt_free_shape` on drop.
/// NOT Sync — must not be shared across threads; Send is safe because
/// OCCT shapes use atomic ref-counting (independent ownership).
pub struct ShapeHandle(*mut std::os::raw::c_void);

unsafe impl Send for ShapeHandle {}

impl Drop for ShapeHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { sys::occt_free_shape(self.0) };
        }
    }
}

// ── Helper: build C structs ───────────────────────────────────────────────────

fn make_c_params(p: &OcctParams) -> sys::OcctParams {
    sys::OcctParams {
        radius:               p.radius,
        junction_delta:       p.junction_delta,
        fuzzy_tolerance:      p.fuzzy_tolerance,
        fuse_mode:            p.fuse_mode as i32,
        use_pipe_shell:       if p.use_pipe_shell { 1 } else { 0 },
        max_segments:         p.max_segments as i32,
        fillet_radius:        p.fillet_radius,
        solid_fillet_radius:  p.solid_fillet_radius,
    }
}

fn make_c_path<'a>(
    path: &'a OcctPath<'_>,
    buf:  &'a Vec<sys::OcctPoint3>,
) -> sys::OcctPath {
    sys::OcctPath {
        points:      buf.as_ptr(),
        point_count: buf.len() as i32,
        layer:       path.layer,
        feature:     path.feature,
    }
}

fn diag_from(c: sys::OcctDiagnostics) -> Diagnostics {
    Diagnostics {
        input_paths:      c.input_paths,
        input_segments:   c.input_segments,
        sweep_ok:         c.cylinders_created, // repurposed field (same ABI)
        fallback_capsule: c.spheres_created,   // repurposed field (same ABI)
        fuse_failures:    c.fuse_failures,
        connected_bodies: c.connected_bodies,
        brep_valid:       c.brep_valid != 0,
        step_ok:          c.step_ok != 0,
    }
}

// ── Phase 1: build one path's solid ──────────────────────────────────────────

/// Build a capsule-union solid for a single extrusion path.
///
/// Thread-safe.  Returns `Ok(ShapeHandle)` on success or `Err(String)`.
pub fn build_path_solid(
    path:   &OcctPath<'_>,
    params: &OcctParams,
) -> Result<ShapeHandle, String> {
    let buf: Vec<sys::OcctPoint3> = path.points.iter()
        .map(|&[x, y, z]| sys::OcctPoint3 { x, y, z })
        .collect();
    let c_path   = make_c_path(path, &buf);
    let c_params = make_c_params(params);
    let mut err_buf = vec![0i8; 1024];

    let ptr = unsafe {
        sys::occt_build_path_solid(
            &c_path,
            &c_params,
            err_buf.as_mut_ptr(),
            err_buf.len() as i32,
        )
    };

    if ptr.is_null() {
        let msg = unsafe {
            std::ffi::CStr::from_ptr(err_buf.as_ptr())
                .to_string_lossy()
                .into_owned()
        };
        Err(format!("build_path_solid: {msg}"))
    } else {
        Ok(ShapeHandle(ptr))
    }
}

// ── Phase 2: assemble + STEP export ──────────────────────────────────────────

/// Assemble N shape handles (may be from different threads), optionally fuse
/// by layer or whole-model, validate, and write a STEP file.
///
/// Single-threaded (STEP writer is not thread-safe).
pub fn export_shapes_step(
    shapes:      &[ShapeHandle],
    layer_ids:   &[u32],
    params:      &OcctParams,
    output_path: &Path,
) -> Result<Diagnostics, String> {
    if shapes.is_empty() {
        return Err("export_shapes_step: no shapes".into());
    }

    let c_handles: Vec<*mut std::os::raw::c_void> =
        shapes.iter().map(|h| h.0).collect();

    let c_params  = make_c_params(params);
    let path_str  = output_path.to_str()
        .ok_or("output_path is not valid UTF-8")?;
    let c_path    = CString::new(path_str)
        .map_err(|e| format!("output_path has null byte: {e}"))?;

    let mut c_diag   = sys::OcctDiagnostics::default();
    let mut err_buf  = vec![0i8; 2048];

    let layer_ptr = if layer_ids.len() >= shapes.len() {
        layer_ids.as_ptr()
    } else {
        std::ptr::null()
    };

    let rc = unsafe {
        sys::occt_export_shapes_step(
            c_handles.as_ptr(),
            layer_ptr,
            c_handles.len() as i32,
            &c_params,
            c_path.as_ptr(),
            &mut c_diag,
            err_buf.as_mut_ptr(),
            err_buf.len() as i32,
        )
    };

    if rc != 0 {
        let msg = unsafe {
            std::ffi::CStr::from_ptr(err_buf.as_ptr())
                .to_string_lossy()
                .into_owned()
        };
        return Err(format!("export_shapes_step returned {rc}: {msg}"));
    }

    Ok(diag_from(c_diag))
}

// ── Convenience all-in-one ────────────────────────────────────────────────────

/// Build + export in one single-threaded call.
pub fn export_step(
    paths:       &[OcctPath<'_>],
    params:      &OcctParams,
    output_path: &Path,
) -> Result<Diagnostics, String> {
    if paths.is_empty() {
        return Err("export_step: no paths".into());
    }

    let point_bufs: Vec<Vec<sys::OcctPoint3>> = paths.iter()
        .map(|p| p.points.iter()
            .map(|&[x, y, z]| sys::OcctPoint3 { x, y, z })
            .collect())
        .collect();

    let c_paths: Vec<sys::OcctPath> = paths.iter()
        .zip(point_bufs.iter())
        .map(|(p, buf)| make_c_path(p, buf))
        .collect();

    let c_params = make_c_params(params);
    let path_str = output_path.to_str()
        .ok_or("output_path is not valid UTF-8")?;
    let c_path   = CString::new(path_str)
        .map_err(|e| format!("null byte in output path: {e}"))?;

    let mut c_diag  = sys::OcctDiagnostics::default();
    let mut err_buf = vec![0i8; 2048];

    let rc = unsafe {
        sys::occt_export_step(
            c_paths.as_ptr(),
            c_paths.len() as i32,
            &c_params,
            c_path.as_ptr(),
            &mut c_diag,
            err_buf.as_mut_ptr(),
            err_buf.len() as i32,
        )
    };

    if rc != 0 {
        let msg = unsafe {
            std::ffi::CStr::from_ptr(err_buf.as_ptr())
                .to_string_lossy()
                .into_owned()
        };
        return Err(format!("export_step returned {rc}: {msg}"));
    }

    Ok(diag_from(c_diag))
}
