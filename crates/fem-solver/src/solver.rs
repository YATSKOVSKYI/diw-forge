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

/// Worker-thread count = logical CPUs (so the solve uses the whole processor).
fn n_threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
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
        let nt = n_threads();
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

        ConvergenceInfo {
            solver: solver_name,
            iterations,
            residual: residual / bnorm,
            converged,
            solve_ms: t0.elapsed().as_secs_f64() * 1e3,
        }
    }
}

/// GPU solver seam (feature-gated).  Falls back to CPU CG until the cuSPARSE
/// kernels are wired; reports its name so the UI can show "GPU (fallback)".
#[cfg(feature = "cuda")]
pub struct GpuSolver {
    cpu: CpuSolver,
    available: bool,
}

#[cfg(feature = "cuda")]
impl GpuSolver {
    pub fn new() -> Self {
        // Probe for a usable CUDA device here in the future.  For now the
        // device is reported as unavailable so we honestly fall back.
        Self {
            cpu: CpuSolver,
            available: false,
        }
    }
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
        // Real device dispatch goes here; until then defer to the CPU path.
        let mut info = self.cpu.solve(a, b, x, cfg, report);
        info.solver = self.name().to_string();
        info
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
