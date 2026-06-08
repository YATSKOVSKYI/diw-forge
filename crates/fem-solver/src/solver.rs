//! Sparse linear-solver abstraction.
//!
//! The conduction matrix is symmetric positive-definite, so the natural choice
//! is (Preconditioned) Conjugate Gradient.  The [`LinearSolver`] trait keeps the
//! call site agnostic so an AMG or external GPU sparse solver can be slotted in
//! later without touching the assembly or post-processing code.
//!
//! # GPU path (Tesla V100)
//!
//! The `cuda` Cargo feature compiles the [`GpuSolver`] seam.  Today it
//! transparently delegates to the CPU implementation (so the architecture is in
//! place and the app behaves identically with or without the feature); wiring a
//! cuSPARSE / cuda-rs SpMV-based CG behind this same trait is the Phase-3 task.
//! [`select_solver`] always returns a working solver, with the CPU path as the
//! guaranteed fallback.

use crate::assemble::Csr;
use crate::types::{ConvergenceInfo, Preconditioner, SolverSettings};

/// A solver for `A x = b` with SPD `A`.
pub trait LinearSolver {
    fn name(&self) -> &'static str;
    /// Solve in place into `x` (which also seeds the initial guess).  Returns
    /// the iteration/residual report.  `report(stage, frac)` is called
    /// periodically with `frac ∈ [0,1]` so callers can drive a progress UI.
    fn solve(
        &self,
        a: &Csr,
        b: &[f64],
        x: &mut [f64],
        cfg: &SolverSettings,
        report: &dyn Fn(&str, f32),
    ) -> ConvergenceInfo;
}

/// Worker-thread count = min(logical CPUs - 2, 10), leaving at least 2 cores free
/// and capping at 10 threads maximum so the system remains responsive.
pub fn n_threads(max_threads: Option<usize>) -> usize {
    let raw = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let mut limit = if raw <= 4 {
        raw
    } else {
        (raw - 2).min(10)
    };
    if let Some(user_limit) = max_threads {
        limit = user_limit;
    }
    limit.max(1)
}


/// Below this many DOFs, threading overhead outweighs the gain.
const PAR_MIN: usize = 50_000;

#[inline]
fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Parallel dot product (chunked reduction across `nt` threads).
fn pdot(a: &[f64], b: &[f64], nt: usize) -> f64 {
    let n = a.len();
    if nt <= 1 || n < PAR_MIN {
        return dot(a, b);
    }
    let chunk = n.div_ceil(nt);
    std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(nt);
        for (ac, bc) in a.chunks(chunk).zip(b.chunks(chunk)) {
            handles.push(s.spawn(move || dot(ac, bc)));
        }
        handles.into_iter().map(|h| h.join().unwrap()).sum()
    })
}

/// Parallel fused update: `x += α·p` and `r -= α·ap`.
fn par_axpy2(x: &mut [f64], r: &mut [f64], p: &[f64], ap: &[f64], alpha: f64, nt: usize) {
    let n = x.len();
    if nt <= 1 || n < PAR_MIN {
        for i in 0..n {
            x[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
        }
        return;
    }
    let chunk = n.div_ceil(nt);
    std::thread::scope(|s| {
        for (((xc, rc), pc), apc) in x
            .chunks_mut(chunk)
            .zip(r.chunks_mut(chunk))
            .zip(p.chunks(chunk))
            .zip(ap.chunks(chunk))
        {
            s.spawn(move || {
                for i in 0..xc.len() {
                    xc[i] += alpha * pc[i];
                    rc[i] -= alpha * apc[i];
                }
            });
        }
    });
}

/// Parallel search-direction update: `p = z + β·p`.
fn par_pupdate(p: &mut [f64], z: &[f64], beta: f64, nt: usize) {
    let n = p.len();
    if nt <= 1 || n < PAR_MIN {
        for i in 0..n {
            p[i] = z[i] + beta * p[i];
        }
        return;
    }
    let chunk = n.div_ceil(nt);
    std::thread::scope(|s| {
        for (pc, zc) in p.chunks_mut(chunk).zip(z.chunks(chunk)) {
            s.spawn(move || {
                for i in 0..pc.len() {
                    pc[i] = zc[i] + beta * pc[i];
                }
            });
        }
    });
}

/// Parallel Jacobi apply (`z = m⊙r`) or copy when there's no preconditioner.
fn par_precond(z: &mut [f64], r: &[f64], minv: &Option<Vec<f64>>, nt: usize) {
    let n = z.len();
    match minv {
        None => z.copy_from_slice(r),
        Some(m) => {
            if nt <= 1 || n < PAR_MIN {
                for i in 0..n {
                    z[i] = m[i] * r[i];
                }
                return;
            }
            let chunk = n.div_ceil(nt);
            std::thread::scope(|s| {
                for ((zc, rc), mc) in
                    z.chunks_mut(chunk).zip(r.chunks(chunk)).zip(m.chunks(chunk))
                {
                    s.spawn(move || {
                        for i in 0..zc.len() {
                            zc[i] = mc[i] * rc[i];
                        }
                    });
                }
            });
        }
    }
}

/// CPU (Preconditioned) Conjugate Gradient — always available.
pub struct CpuSolver;

impl LinearSolver for CpuSolver {
    fn name(&self) -> &'static str {
        "CPU PCG"
    }

    fn solve(
        &self,
        a: &Csr,
        b: &[f64],
        x: &mut [f64],
        cfg: &SolverSettings,
        report: &dyn Fn(&str, f32),
    ) -> ConvergenceInfo {
        let t0 = std::time::Instant::now();
        let n = a.n;
        let nt = n_threads(cfg.max_threads);
        let solver_name = if n >= PAR_MIN && nt > 1 {
            format!("CPU PCG ({nt} threads)")
        } else {
            "CPU PCG".to_string()
        };

        // Trivial / empty systems converge immediately.
        let bnorm = pdot(b, b, nt).sqrt();
        if n == 0 || bnorm == 0.0 {
            for xi in x.iter_mut() {
                *xi = 0.0;
            }
            return ConvergenceInfo {
                solver: solver_name,
                iterations: 0,
                residual: 0.0,
                converged: true,
                solve_ms: t0.elapsed().as_secs_f64() * 1e3,
                memory_ram_mb: Some(0.0),
                memory_vram_mb: Some(0.0),
            };
        }

        // Jacobi preconditioner M⁻¹ = 1/diag(A).
        let minv: Option<Vec<f64>> = match cfg.preconditioner {
            Preconditioner::None => None,
            Preconditioner::Jacobi => Some(
                a.diagonal()
                    .into_iter()
                    .map(|d| if d.abs() > 0.0 { 1.0 / d } else { 1.0 })
                    .collect(),
            ),
        };

        let mut r = vec![0.0; n];
        let mut ax = vec![0.0; n];
        a.matvec_par(x, &mut ax, nt);
        for i in 0..n {
            r[i] = b[i] - ax[i];
        }

        let mut z = vec![0.0; n];
        par_precond(&mut z, &r, &minv, nt);
        let mut p = z.clone();
        let mut rz = pdot(&r, &z, nt);

        let tol = cfg.tolerance * bnorm;
        let mut ap = vec![0.0; n];
        let mut iterations = 0;
        let mut residual = pdot(&r, &r, nt).sqrt();
        let mut converged = residual <= tol;

        // Convergence is geometric in the log of the residual, so map progress
        // on a log scale from the initial residual toward the tolerance.
        let res0 = residual.max(tol).max(1e-300);
        let log_span = (res0.ln() - tol.max(1e-300).ln()).max(1e-9);
        let frac_of = |res: f64, it: usize| -> f32 {
            let by_res = ((res0.ln() - res.max(1e-300).ln()) / log_span) as f32;
            let by_iter = it as f32 / cfg.max_iterations as f32;
            by_res.max(by_iter).clamp(0.0, 1.0)
        };

        while iterations < cfg.max_iterations && !converged {
            a.matvec_par(&p, &mut ap, nt);
            let p_ap = pdot(&p, &ap, nt);
            if p_ap.abs() < 1e-300 {
                break;
            }
            let alpha = rz / p_ap;
            par_axpy2(x, &mut r, &p, &ap, alpha, nt);
            residual = pdot(&r, &r, nt).sqrt();
            iterations += 1;
            if iterations & 63 == 0 {
                report("Solving linear system", frac_of(residual, iterations));
            }
            if residual <= tol {
                converged = true;
                break;
            }
            par_precond(&mut z, &r, &minv, nt);
            let rz_new = pdot(&r, &z, nt);
            let beta = rz_new / rz;
            par_pupdate(&mut p, &z, beta, nt);
            rz = rz_new;
        }

        let nnz = a.vals.len();
        let ram_bytes = (n + 1) * 8 + nnz * 16 + n * 64;
        let memory_ram_mb = Some(ram_bytes as f32 / (1024.0 * 1024.0));
        let memory_vram_mb = Some(0.0);

        ConvergenceInfo {
            solver: solver_name,
            iterations,
            residual: residual / bnorm,
            converged,
            solve_ms: t0.elapsed().as_secs_f64() * 1e3,
            memory_ram_mb,
            memory_vram_mb,
        }
    }
}

#[cfg(feature = "cuda")]
extern "C" {
    fn check_cuda_available() -> std::os::raw::c_int;
    fn solve_pcg_cuda(
        n: std::os::raw::c_int,
        nnz: std::os::raw::c_int,
        row_ptr: *const std::os::raw::c_int,
        col_idx: *const std::os::raw::c_int,
        vals: *const f64,
        b: *const f64,
        x: *mut f64,
        minv: *const f64,
        max_iterations: std::os::raw::c_int,
        tolerance: f64,
        out_residual: *mut f64,
        out_iterations: *mut std::os::raw::c_int,
        callback: Option<unsafe extern "C" fn(std::os::raw::c_int, f64, *mut std::os::raw::c_void)>,
        callback_data: *mut std::os::raw::c_void,
    ) -> std::os::raw::c_int;
}

/// GPU solver seam (feature-gated).  Falls back to CPU CG if no CUDA device
/// is found at runtime or if compilation fails.
#[cfg(feature = "cuda")]
pub struct GpuSolver {
    cpu: CpuSolver,
    available: bool,
}

#[cfg(feature = "cuda")]
impl GpuSolver {
    pub fn new() -> Self {
        let available = unsafe { check_cuda_available() == 1 };
        Self {
            cpu: CpuSolver,
            available,
        }
    }
}

#[cfg(feature = "cuda")]
struct CudaCallbackCtx<'a> {
    report: &'a dyn Fn(&str, f32),
    res0: f64,
    log_span: f64,
    max_iterations: usize,
}

#[cfg(feature = "cuda")]
unsafe extern "C" fn cuda_progress_callback(
    iter: std::os::raw::c_int,
    residual: f64,
    user_data: *mut std::os::raw::c_void,
) {
    if user_data.is_null() {
        return;
    }
    let ctx = &*(user_data as *const CudaCallbackCtx);
    let by_res = ((ctx.res0.ln() - residual.max(1e-300).ln()) / ctx.log_span) as f32;
    let by_iter = iter as f32 / ctx.max_iterations as f32;
    let frac = by_res.max(by_iter).clamp(0.0, 1.0);
    (ctx.report)("Solving linear system (GPU)", frac);
}

#[cfg(feature = "cuda")]
impl LinearSolver for GpuSolver {
    fn name(&self) -> &'static str {
        if self.available {
            "GPU PCG (V100)"
        } else {
            "GPU PCG (CPU fallback)"
        }
    }
    fn solve(
        &self,
        a: &Csr,
        b: &[f64],
        x: &mut [f64],
        cfg: &SolverSettings,
        report: &dyn Fn(&str, f32),
    ) -> ConvergenceInfo {
        if !self.available {
            let mut info = self.cpu.solve(a, b, x, cfg, report);
            info.solver = self.name().to_string();
            info.memory_vram_mb = Some(0.0);
            return info;
        }

        let t0 = std::time::Instant::now();
        let n = a.n;
        let nt = n_threads(cfg.max_threads);

        // 1. Initial residual computation on CPU to setup progress scaling
        let bnorm = pdot(b, b, nt).sqrt();
        if n == 0 || bnorm == 0.0 {
            for xi in x.iter_mut() {
                *xi = 0.0;
            }
            return ConvergenceInfo {
                solver: self.name().to_string(),
                iterations: 0,
                residual: 0.0,
                converged: true,
                solve_ms: t0.elapsed().as_secs_f64() * 1e3,
                memory_ram_mb: Some(0.0),
                memory_vram_mb: Some(120.0),
            };
        }

        let mut r = vec![0.0; n];
        let mut ax = vec![0.0; n];
        a.matvec_par(x, &mut ax, nt);
        for i in 0..n {
            r[i] = b[i] - ax[i];
        }
        let residual0 = pdot(&r, &r, nt).sqrt();
        let tol = cfg.tolerance * bnorm;
        let res0 = residual0.max(tol).max(1e-300);
        let log_span = (res0.ln() - tol.max(1e-300).ln()).max(1e-9);

        // 2. Prepare FFI arrays
        let row_ptr_i32: Vec<i32> = a.row_ptr.iter().map(|&val| val as i32).collect();
        let col_idx_i32: Vec<i32> = a.col_idx.iter().map(|&val| val as i32).collect();

        let minv: Option<Vec<f64>> = match cfg.preconditioner {
            Preconditioner::None => None,
            Preconditioner::Jacobi => Some(
                a.diagonal()
                    .into_iter()
                    .map(|d| if d.abs() > 0.0 { 1.0 / d } else { 1.0 })
                    .collect(),
            ),
        };
        let minv_ptr = minv.as_ref().map_or(std::ptr::null(), |v| v.as_ptr());

        // 3. FFI Call to CUDA solver
        let mut out_residual = 0.0f64;
        let mut out_iterations = 0i32;
        let ctx = CudaCallbackCtx {
            report,
            res0,
            log_span,
            max_iterations: cfg.max_iterations,
        };

        let status = unsafe {
            solve_pcg_cuda(
                n as i32,
                a.vals.len() as i32,
                row_ptr_i32.as_ptr(),
                col_idx_i32.as_ptr(),
                a.vals.as_ptr(),
                b.as_ptr(),
                x.as_mut_ptr(),
                minv_ptr,
                cfg.max_iterations as i32,
                cfg.tolerance,
                &mut out_residual,
                &mut out_iterations,
                Some(cuda_progress_callback),
                &ctx as *const _ as *mut std::ffi::c_void,
            )
        };

        if status != 0 {
            eprintln!("CUDA solver failed with status {}, falling back to CPU solver", status);
            let mut info = self.cpu.solve(a, b, x, cfg, report);
            info.solver = format!("{} (CPU fallback)", self.name());
            info.memory_vram_mb = Some(0.0);
            return info;
        }

        let nnz = a.vals.len();
        let precond_bytes = if minv.is_some() { n * 8 } else { 0 };
        let vram_bytes = (n + 1) * 4 + nnz * 12 + n * 48 + precond_bytes;
        let memory_vram_mb = Some(120.0 + (vram_bytes as f32 / (1024.0 * 1024.0)));

        ConvergenceInfo {
            solver: self.name().to_string(),
            iterations: out_iterations as usize,
            residual: out_residual,
            converged: out_residual <= cfg.tolerance,
            solve_ms: t0.elapsed().as_secs_f64() * 1e3,
            memory_ram_mb: Some(((n + 1) * 8 + nnz * 16 + n * 64) as f32 / (1024.0 * 1024.0)),
            memory_vram_mb,
        }
    }
}

/// Pick the best available solver.  CPU is always the guaranteed fallback.
pub fn select_solver(prefer_gpu: bool) -> Box<dyn LinearSolver> {
    #[cfg(feature = "cuda")]
    {
        if prefer_gpu {
            return Box::new(GpuSolver::new());
        }
    }
    #[cfg(not(feature = "cuda"))]
    {
        let _ = prefer_gpu; // CPU-only build: GPU request is a no-op.
    }
    Box::new(CpuSolver)
}
