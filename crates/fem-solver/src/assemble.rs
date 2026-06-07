//! Finite-element assembly for the conduction operator and the sparse linear
//! algebra it needs.
//!
//! # Element stiffness
//!
//! For the steady-state conduction weak form, each trilinear hex element
//! contributes
//!
//! ```text
//!     Ke = ∫_Ω B^T σ B dΩ          (8×8)
//! ```
//!
//! where `B` is the 3×8 matrix of physical shape-function gradients.  We
//! integrate with 2×2×2 Gauss quadrature.  Because every voxel is an identical
//! cube of edge `h`, the σ = 1 element matrix is computed **once** per mesh and
//! then scaled by each element's conductivity — keeping assembly cheap and the
//! math fully explicit.
//!
//! # Boundary conditions
//!
//! Dirichlet contacts (`V = V_in` on the input electrode, `V = 0` on the
//! output) are imposed by *static condensation*: the fixed degrees of freedom
//! are removed from the system and their known values are moved to the right
//! hand side of the remaining free equations.  This keeps the reduced matrix
//! symmetric positive-definite, which is exactly what Conjugate Gradient needs.

use crate::mesh::FemMesh;

/// Compressed-sparse-row matrix (f64, square).
pub struct Csr {
    pub n: usize,
    pub row_ptr: Vec<usize>,
    pub col_idx: Vec<usize>,
    pub vals: Vec<f64>,
}

impl Csr {
    /// y = A·x (sequential).
    pub fn matvec(&self, x: &[f64], y: &mut [f64]) {
        for r in 0..self.n {
            let mut acc = 0.0;
            for idx in self.row_ptr[r]..self.row_ptr[r + 1] {
                acc += self.vals[idx] * x[self.col_idx[idx]];
            }
            y[r] = acc;
        }
    }

    /// y = A·x, split across `nt` worker threads (rows are independent, so each
    /// thread owns a disjoint slice of `y`).  Falls back to sequential for small
    /// systems where threading overhead would dominate.
    pub fn matvec_par(&self, x: &[f64], y: &mut [f64], nt: usize) {
        if nt <= 1 || self.n < 20_000 {
            self.matvec(x, y);
            return;
        }
        let chunk = self.n.div_ceil(nt);
        let row_ptr = &self.row_ptr;
        let col_idx = &self.col_idx;
        let vals = &self.vals;
        std::thread::scope(|s| {
            for (t, ychunk) in y.chunks_mut(chunk).enumerate() {
                let base = t * chunk;
                s.spawn(move || {
                    for (local, yr) in ychunk.iter_mut().enumerate() {
                        let r = base + local;
                        let mut acc = 0.0;
                        for idx in row_ptr[r]..row_ptr[r + 1] {
                            acc += vals[idx] * x[col_idx[idx]];
                        }
                        *yr = acc;
                    }
                });
            }
        });
    }

    /// Extract the main diagonal (for the Jacobi preconditioner).
    pub fn diagonal(&self) -> Vec<f64> {
        let mut d = vec![0.0; self.n];
        for r in 0..self.n {
            for idx in self.row_ptr[r]..self.row_ptr[r + 1] {
                if self.col_idx[idx] == r {
                    d[r] = self.vals[idx];
                }
            }
        }
        d
    }

    pub fn nnz(&self) -> usize {
        self.vals.len()
    }
}

/// σ = 1 element stiffness for a cube of edge `h`, via 2×2×2 Gauss quadrature.
pub fn hex_unit_stiffness(h: f64) -> [[f64; 8]; 8] {
    // Local node signs in (ξ, η, ζ) — must match `HEX_NODE_OFFSETS`.
    let mut sign = [[0.0f64; 3]; 8];
    for (a, off) in crate::mesh::HEX_NODE_OFFSETS.iter().enumerate() {
        for d in 0..3 {
            sign[a][d] = off[d] as f64 * 2.0 - 1.0; // 0→-1, 1→+1
        }
    }

    let g = 1.0 / 3.0_f64.sqrt();
    let gp = [-g, g];
    // Jacobian for the cube map [-1,1]→[0,h] is (h/2)·I, so invJ = (2/h)·I and
    // detJ = (h/2)³.  The physical gradient of N_a is (2/h)·(∂N_a/∂ξ…).
    let inv_j = 2.0 / h;
    let det_j = (h / 2.0).powi(3);

    let mut ke = [[0.0f64; 8]; 8];
    for &xi in &gp {
        for &eta in &gp {
            for &zeta in &gp {
                // Physical gradients of all 8 shape functions at this point.
                let mut grad = [[0.0f64; 3]; 8];
                for a in 0..8 {
                    let (sx, sy, sz) = (sign[a][0], sign[a][1], sign[a][2]);
                    let dn_dxi = 0.125 * sx * (1.0 + sy * eta) * (1.0 + sz * zeta);
                    let dn_deta = 0.125 * sy * (1.0 + sx * xi) * (1.0 + sz * zeta);
                    let dn_dzeta = 0.125 * sz * (1.0 + sx * xi) * (1.0 + sy * eta);
                    grad[a] = [dn_dxi * inv_j, dn_deta * inv_j, dn_dzeta * inv_j];
                }
                // Ke += w · (gradᵀ grad) · detJ, with w = 1 for the 2-pt rule.
                for a in 0..8 {
                    for b in 0..8 {
                        let dot =
                            grad[a][0] * grad[b][0] + grad[a][1] * grad[b][1] + grad[a][2] * grad[b][2];
                        ke[a][b] += dot * det_j;
                    }
                }
            }
        }
    }
    ke
}

/// σ = 1 stiffness of a linear 4-node tetrahedron from its node coordinates.
///
/// `Ke[i][j] = V · (∇N_i · ∇N_j)`; the shape-function gradients are constant
/// over the element.  `∇N_{1,2,3}` are the rows of `J⁻¹` (J = [p1−p0, p2−p0,
/// p3−p0]) and `∇N_0 = −(∇N_1+∇N_2+∇N_3)`.
pub fn tet_stiffness(p: [[f64; 3]; 4]) -> [[f64; 4]; 4] {
    let (vol, g) = tet_gradients(p);
    let mut ke = [[0.0f64; 4]; 4];
    for a in 0..4 {
        for b in 0..4 {
            ke[a][b] = vol * (g[a][0] * g[b][0] + g[a][1] * g[b][1] + g[a][2] * g[b][2]);
        }
    }
    ke
}

/// Volume and constant shape-function gradients (`∇N_0..∇N_3`) of a linear tet.
pub fn tet_gradients(p: [[f64; 3]; 4]) -> (f64, [[f64; 3]; 4]) {
    let e1 = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
    let e2 = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
    let e3 = [p[3][0] - p[0][0], p[3][1] - p[0][1], p[3][2] - p[0][2]];
    let det = e1[0] * (e2[1] * e3[2] - e2[2] * e3[1])
        - e2[0] * (e1[1] * e3[2] - e1[2] * e3[1])
        + e3[0] * (e1[1] * e2[2] - e1[2] * e2[1]);
    let vol = det.abs() / 6.0;
    if vol < 1e-18 {
        return (0.0, [[0.0; 3]; 4]);
    }
    let inv_det = 1.0 / det;
    let g1 = [
        (e2[1] * e3[2] - e2[2] * e3[1]) * inv_det,
        (e3[0] * e2[2] - e2[0] * e3[2]) * inv_det,
        (e2[0] * e3[1] - e3[0] * e2[1]) * inv_det,
    ];
    let g2 = [
        (e3[1] * e1[2] - e1[1] * e3[2]) * inv_det,
        (e1[0] * e3[2] - e3[0] * e1[2]) * inv_det,
        (e3[0] * e1[1] - e1[0] * e3[1]) * inv_det,
    ];
    let g3 = [
        (e1[1] * e2[2] - e2[1] * e1[2]) * inv_det,
        (e2[0] * e1[2] - e1[0] * e2[2]) * inv_det,
        (e1[0] * e2[1] - e2[0] * e1[1]) * inv_det,
    ];
    let g0 = [-(g1[0] + g2[0] + g3[0]), -(g1[1] + g2[1] + g3[1]), -(g1[2] + g2[2] + g3[2])];
    (vol, [g0, g1, g2, g3])
}

/// Local σ = 1 stiffness for cell `e`, padded into an 8×8 with its node ids.
/// `n` is the real node count (8 hex / 4 tet); only the top-left `n×n` of `ke`
/// and the first `n` of `ids` are valid.  Hexes reuse the uniform `ke_unit`.
pub fn cell_unit_stiffness(
    mesh: &FemMesh,
    e: usize,
    ke_unit: &[[f64; 8]; 8],
) -> (usize, [[f64; 8]; 8], [u32; 8]) {
    let nh = mesh.elements.len();
    if e < nh {
        (8, *ke_unit, mesh.elements[e])
    } else {
        let t = mesh.tets[e - nh];
        let p = [
            cf64(mesh.nodes[t[0] as usize]),
            cf64(mesh.nodes[t[1] as usize]),
            cf64(mesh.nodes[t[2] as usize]),
            cf64(mesh.nodes[t[3] as usize]),
        ];
        let k4 = tet_stiffness(p);
        let mut full = [[0.0f64; 8]; 8];
        for a in 0..4 {
            for b in 0..4 {
                full[a][b] = k4[a][b];
            }
        }
        (4, full, [t[0], t[1], t[2], t[3], 0, 0, 0, 0])
    }
}

#[inline]
fn cf64(p: [f32; 3]) -> [f64; 3] {
    [p[0] as f64, p[1] as f64, p[2] as f64]
}

/// The reduced SPD system on the free degrees of freedom, plus the bookkeeping
/// needed to reconstruct the full nodal solution.
pub struct System {
    pub csr: Csr,
    pub rhs: Vec<f64>,
    /// `free_of_node[n]` = reduced index of node `n`, or `usize::MAX` if fixed.
    pub free_of_node: Vec<usize>,
    /// Fixed value per node (only meaningful where the node is a Dirichlet dof).
    pub fixed_value: Vec<f64>,
    pub is_fixed: Vec<bool>,
    /// σ = 1 element matrix for this mesh's voxel size (reused in post-proc).
    pub ke_unit: [[f64; 8]; 8],
}

/// Assemble the reduced conduction system with Dirichlet electrode contacts.
///
/// `v_in` is applied to every input-electrode node, `0` to every output node.
pub fn assemble(mesh: &FemMesh, v_in: f64) -> System {
    let n = mesh.node_count();
    let ke_unit = hex_unit_stiffness(mesh.h as f64);

    // ── Dirichlet bookkeeping ────────────────────────────────────────────────
    let mut is_fixed = vec![false; n];
    let mut fixed_value = vec![0.0f64; n];
    for &node in &mesh.input_nodes {
        is_fixed[node as usize] = true;
        fixed_value[node as usize] = v_in;
    }
    for &node in &mesh.output_nodes {
        // Output wins if a node is somehow in both bands (degenerate thin mesh):
        // grounding is the safer default.
        is_fixed[node as usize] = true;
        fixed_value[node as usize] = 0.0;
    }

    // Compact map free node → reduced index.
    let mut free_of_node = vec![usize::MAX; n];
    let mut n_free = 0usize;
    for node in 0..n {
        if !is_fixed[node] {
            free_of_node[node] = n_free;
            n_free += 1;
        }
    }

    // ── Sparse assembly via per-row maps ─────────────────────────────────────
    // Row maps over reduced indices; RHS folds in the Dirichlet contributions.
    use std::collections::BTreeMap;
    let mut rows: Vec<BTreeMap<usize, f64>> = vec![BTreeMap::new(); n_free];
    let mut rhs = vec![0.0f64; n_free];

    for e in 0..mesh.element_count() {
        let sigma = mesh.cell_sigma(e);
        let (nn, ke, ids) = cell_unit_stiffness(mesh, e, &ke_unit);
        for a in 0..nn {
            let ga = ids[a] as usize;
            if is_fixed[ga] {
                continue;
            }
            let ra = free_of_node[ga];
            for b in 0..nn {
                let gb = ids[b] as usize;
                let kab = sigma * ke[a][b];
                if is_fixed[gb] {
                    // Move known value to RHS: b_a -= K_ab · g_b.
                    rhs[ra] -= kab * fixed_value[gb];
                } else {
                    let rb = free_of_node[gb];
                    *rows[ra].entry(rb).or_insert(0.0) += kab;
                }
            }
        }
    }

    // Compress to CSR.
    let mut row_ptr = Vec::with_capacity(n_free + 1);
    let mut col_idx = Vec::new();
    let mut vals = Vec::new();
    row_ptr.push(0);
    for r in 0..n_free {
        for (&c, &v) in &rows[r] {
            col_idx.push(c);
            vals.push(v);
        }
        row_ptr.push(col_idx.len());
    }

    System {
        csr: Csr {
            n: n_free,
            row_ptr,
            col_idx,
            vals,
        },
        rhs,
        free_of_node,
        fixed_value,
        is_fixed,
        ke_unit,
    }
}

impl System {
    /// Reconstruct the full nodal potential from a reduced solution.
    pub fn expand(&self, x_free: &[f64]) -> Vec<f64> {
        let n = self.free_of_node.len();
        let mut v = vec![0.0f64; n];
        for node in 0..n {
            if self.is_fixed[node] {
                v[node] = self.fixed_value[node];
            } else {
                v[node] = x_free[self.free_of_node[node]];
            }
        }
        v
    }
}
