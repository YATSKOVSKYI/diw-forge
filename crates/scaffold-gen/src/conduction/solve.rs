//! Sparse symmetric positive-definite solve for the reduced network Laplacian.
//!
//! The network is a graph Laplacian with the electrode nodes eliminated, so the
//! system is an irreducibly diagonally dominant M-matrix on every component
//! that touches an electrode — Jacobi-preconditioned CG converges on it
//! without further care.  The start vector is the uniform-field potential,
//! which is already the exact answer for a straight bundle and a good one for
//! everything else.

/// Compressed sparse rows, symmetric storage (both triangles).
pub(crate) struct Csr {
    pub row_ptr: Vec<usize>,
    pub col: Vec<u32>,
    pub val: Vec<f64>,
}

impl Csr {
    /// Assemble from `(row, col, value)` triplets; duplicates are summed.
    pub fn from_triplets(n: usize, mut trip: Vec<(u32, u32, f64)>) -> Self {
        trip.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        let mut row_ptr = vec![0usize; n + 1];
        let mut col = Vec::with_capacity(trip.len());
        let mut val: Vec<f64> = Vec::with_capacity(trip.len());
        let mut last: Option<(u32, u32)> = None;
        for (r, c, v) in trip {
            if last == Some((r, c)) {
                *val.last_mut().unwrap() += v;
                continue;
            }
            last = Some((r, c));
            col.push(c);
            val.push(v);
            row_ptr[r as usize + 1] += 1;
        }
        for i in 0..n {
            row_ptr[i + 1] += row_ptr[i];
        }
        Csr { row_ptr, col, val }
    }

    fn n(&self) -> usize {
        self.row_ptr.len() - 1
    }

    fn mul_range(&self, x: &[f64], out: &mut [f64], start: usize) {
        for (k, o) in out.iter_mut().enumerate() {
            let i = start + k;
            let mut acc = 0.0;
            for p in self.row_ptr[i]..self.row_ptr[i + 1] {
                acc += self.val[p] * x[self.col[p] as usize];
            }
            *o = acc;
        }
    }

    /// `out = A·x`, split across threads for large systems.
    pub fn mul(&self, x: &[f64], out: &mut [f64], threads: usize) {
        let n = self.n();
        if threads <= 1 || n < PAR_MIN {
            self.mul_range(x, out, 0);
            return;
        }
        let chunk = n.div_ceil(threads);
        std::thread::scope(|scope| {
            for (t, piece) in out.chunks_mut(chunk).enumerate() {
                scope.spawn(move || self.mul_range(x, piece, t * chunk));
            }
        });
    }

    pub fn diagonal(&self) -> Vec<f64> {
        (0..self.n())
            .map(|i| {
                (self.row_ptr[i]..self.row_ptr[i + 1])
                    .find(|&p| self.col[p] as usize == i)
                    .map(|p| self.val[p])
                    .unwrap_or(0.0)
            })
            .collect()
    }
}

/// Below this many unknowns a single thread is faster than spawning.
const PAR_MIN: usize = 60_000;

pub(crate) struct SolveInfo {
    pub iterations: usize,
    pub residual: f64,
    pub converged: bool,
}

/// Jacobi-preconditioned conjugate gradients.  `x` holds the start vector on
/// entry and the solution on exit.
pub(crate) fn pcg(a: &Csr, b: &[f64], x: &mut [f64], tol: f64, max_iter: usize) -> SolveInfo {
    let n = b.len();
    if n == 0 {
        return SolveInfo { iterations: 0, residual: 0.0, converged: true };
    }
    let threads = std::thread::available_parallelism().map(|v| v.get()).unwrap_or(1).min(16);
    let inv_diag: Vec<f64> = a
        .diagonal()
        .into_iter()
        .map(|v| if v.abs() > 1e-300 { 1.0 / v } else { 0.0 })
        .collect();

    let mut r = vec![0.0; n];
    a.mul(x, &mut r, threads);
    for i in 0..n {
        r[i] = b[i] - r[i];
    }
    let b_norm = b.iter().map(|v| v * v).sum::<f64>().sqrt().max(1e-300);
    let mut z: Vec<f64> = r.iter().zip(&inv_diag).map(|(ri, di)| ri * di).collect();
    let mut p = z.clone();
    let mut ap = vec![0.0; n];
    let mut rz: f64 = r.iter().zip(&z).map(|(a, b)| a * b).sum();

    let mut res = r.iter().map(|v| v * v).sum::<f64>().sqrt() / b_norm;
    if res <= tol {
        return SolveInfo { iterations: 0, residual: res, converged: true };
    }

    for it in 1..=max_iter {
        a.mul(&p, &mut ap, threads);
        let pap: f64 = p.iter().zip(&ap).map(|(a, b)| a * b).sum();
        if pap <= 0.0 || !pap.is_finite() {
            return SolveInfo { iterations: it, residual: res, converged: false };
        }
        let alpha = rz / pap;
        let mut rr = 0.0;
        for i in 0..n {
            x[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
            rr += r[i] * r[i];
        }
        res = rr.sqrt() / b_norm;
        if res <= tol {
            return SolveInfo { iterations: it, residual: res, converged: true };
        }
        let mut rz_new = 0.0;
        for i in 0..n {
            z[i] = r[i] * inv_diag[i];
            rz_new += r[i] * z[i];
        }
        let beta = rz_new / rz;
        rz = rz_new;
        for i in 0..n {
            p[i] = z[i] + beta * p[i];
        }
    }
    SolveInfo { iterations: max_iter, residual: res, converged: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chain_of_resistors_is_linear() {
        // 5 free nodes between V=1 and V=0, unit conductances: V_i = 1 − (i+1)/6.
        let n = 5;
        let mut trip = Vec::new();
        let mut b = vec![0.0; n];
        for i in 0..n {
            trip.push((i as u32, i as u32, 2.0));
            if i + 1 < n {
                trip.push((i as u32, i as u32 + 1, -1.0));
                trip.push((i as u32 + 1, i as u32, -1.0));
            }
        }
        b[0] = 1.0;
        let a = Csr::from_triplets(n, trip);
        let mut x = vec![0.0; n];
        let info = pcg(&a, &b, &mut x, 1e-12, 100);
        assert!(info.converged);
        for (i, v) in x.iter().enumerate() {
            assert!((v - (1.0 - (i as f64 + 1.0) / 6.0)).abs() < 1e-9);
        }
    }
}
