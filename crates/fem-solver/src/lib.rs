//! `fem-solver` — steady-state DC electrical conduction FEM for DIW Forge
//! scaffolds.
//!
//! Pipeline:
//!
//! ```text
//!   segments + filament_d ──► voxel hex mesh ──► assemble K·V = b (Dirichlet
//!   electrodes) ──► (P)CG solve ──► post-process E, J, I, R, σ_eff ──► payloads
//! ```
//!
//! See module docs for the governing equations and engineering assumptions.
//! The solver is split into small modules so each concern (mesh / assembly /
//! linear solve / post-processing) stays independently testable and the GPU
//! backend can be slotted in behind the [`solver::LinearSolver`] trait.

pub mod assemble;
pub mod mesh;
pub mod post;
pub mod solver;
pub mod types;

use gcode_parser::Segment;

pub use mesh::{FemMesh, MeshError};
pub use types::*;

/// A fully solved simulation, kept in the backend result registry so the
/// frontend can lazily request visualization / cut-plane payloads by id.
pub struct SolvedSimulation {
    pub mesh: FemMesh,
    pub system: assemble::System,
    /// Full nodal potential, V.
    pub potential: Vec<f64>,
    /// Per-element E/J fields.
    pub fields: Vec<post::ElementField>,
    pub summary: FemResultSummary,
    pub input: SimulationInput,
}

/// A **serializable** solved simulation — everything needed to redraw every FEM
/// visualization (rainbow, glyphs, streamlines, cut plane, field sampling)
/// *without re-solving*.  The solver `System` is intentionally dropped (it is
/// only needed during the solve and for the already-computed integral
/// quantities), which makes this fully `serde` and small enough to cache inside
/// the DIW Forge project file.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CachedSimulation {
    pub mesh: FemMesh,
    pub potential: Vec<f64>,
    pub fields: Vec<post::ElementField>,
    pub summary: FemResultSummary,
    pub input: SimulationInput,
}

impl CachedSimulation {
    pub fn visualization(&self) -> VisualizationPayload {
        post::build_visualization(
            self.summary.result_id,
            &self.mesh,
            &self.potential,
            &self.fields,
            self.input.max_glyphs,
        )
    }
    pub fn cut_plane(&self, opts: CutPlaneOptions) -> CutPlanePayload {
        post::cut_plane(self.summary.result_id, &self.mesh, &self.potential, &self.fields, opts)
    }
    pub fn streamlines(&self, opts: StreamlineOptions) -> StreamlinePayload {
        post::streamlines(
            self.summary.result_id,
            &self.mesh,
            &self.potential,
            &self.fields,
            self.input.current_axis,
            opts,
        )
    }
    /// Sample (potential, |J|) at arbitrary points for colouring the real mesh.
    pub fn sample_field(&self, points: &[[f32; 3]]) -> (Vec<f32>, Vec<f32>) {
        post::sample_points(&self.mesh, &self.potential, &self.fields, points)
    }
    pub fn with_id(mut self, id: u64) -> Self {
        self.summary.result_id = id;
        self
    }
}

impl SolvedSimulation {
    /// Drop the solver system and keep only what's needed for visualization.
    pub fn into_cached(self) -> CachedSimulation {
        CachedSimulation {
            mesh: self.mesh,
            potential: self.potential,
            fields: self.fields,
            summary: self.summary,
            input: self.input,
        }
    }
}

/// Top-level error type for a simulation run.
#[derive(Debug)]
pub enum FemError {
    Disabled,
    Mesh(MeshError),
}

impl std::fmt::Display for FemError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Disabled => write!(f, "FEM simulation is disabled"),
            Self::Mesh(e) => write!(f, "mesh generation failed: {e}"),
        }
    }
}
impl std::error::Error for FemError {}

impl From<MeshError> for FemError {
    fn from(e: MeshError) -> Self {
        Self::Mesh(e)
    }
}

/// No-op progress sink for callers that don't drive a progress UI (tests, etc.).
fn noop_progress(_stage: &str, _frac: f32) {}

/// Generate just the mesh (for the "Generate mesh" button / progressive UI).
pub fn generate_mesh(segments: &[Segment], input: &SimulationInput) -> Result<FemMesh, FemError> {
    generate_mesh_with_progress(segments, input, &noop_progress)
}

/// Mesh generation with a progress callback (`stage`, `frac ∈ [0,1]`).
pub fn generate_mesh_with_progress(
    segments: &[Segment],
    input: &SimulationInput,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, FemError> {
    let m = match input.mesh.mesh_type {
        MeshType::Tetrahedral => mesh::build_tet_mesh(
            segments,
            input.filament_diameter,
            input.mesh.target_element_size,
            input.current_axis,
            input.contact_depth,
            input.sigma_scaffold,
            input.source_at_max,
            report,
        )?,
        MeshType::Voxel => mesh::build_voxel_mesh(
            segments,
            input.filament_diameter,
            input.mesh.target_element_size,
            input.current_axis,
            input.contact_depth,
            input.sigma_scaffold,
            input.source_at_max,
            input.mesh.weld_contacts,
            report,
        )?,
    };
    Ok(m)
}

/// Run a full simulation and return the solved state (caller assigns/stores the
/// `result_id`).
pub fn run_simulation(
    result_id: u64,
    segments: &[Segment],
    input: &SimulationInput,
) -> Result<SolvedSimulation, FemError> {
    run_simulation_with_progress(result_id, segments, input, &noop_progress)
}

/// Full simulation with a progress callback.  Meshing occupies the first ~40 %
/// of the bar, the assemble+solve+post stages the rest.
pub fn run_simulation_with_progress(
    result_id: u64,
    segments: &[Segment],
    input: &SimulationInput,
    report: &dyn Fn(&str, f32),
) -> Result<SolvedSimulation, FemError> {
    if !input.enabled {
        return Err(FemError::Disabled);
    }

    let mesh = generate_mesh_with_progress(segments, input, &|stage, f| {
        report(stage, f * 0.4)
    })?;
    Ok(solve_on_mesh_with_progress(result_id, mesh, input, &|stage, f| {
        report(stage, 0.4 + f * 0.6)
    }))
}

/// Assemble + solve + post-process on an already-built mesh.  Split out so the
/// analytical tests can drive the solver on a known geometry.
pub fn solve_on_mesh(
    result_id: u64,
    mesh: FemMesh,
    input: &SimulationInput,
) -> SolvedSimulation {
    solve_on_mesh_with_progress(result_id, mesh, input, &noop_progress)
}

/// As [`solve_on_mesh`] but with a progress callback.
pub fn solve_on_mesh_with_progress(
    result_id: u64,
    mesh: FemMesh,
    input: &SimulationInput,
    report: &dyn Fn(&str, f32),
) -> SolvedSimulation {
    // Reference excitation: in current-drive mode we apply a unit voltage and
    // then rescale the (linear) solution so the through-current matches the
    // requested value.  A 1 V reference keeps the conditioning identical to the
    // voltage-drive case.
    let v_ref = match input.input_mode {
        InputMode::Voltage => input.voltage,
        InputMode::Current => 1.0,
    };

    // Assemble the reduced SPD system with the two Dirichlet electrodes.
    report("Assembling system", 0.02);
    let system = assemble::assemble(&mesh, v_ref);

    // Solve K·V = b.  The linear solve dominates run time → it gets the bulk of
    // the progress band (0.1 … 0.9 here).
    let solver = solver::select_solver(input.solver.prefer_gpu);
    let mut x_free = vec![0.0f64; system.csr.n];
    let convergence = solver.solve(&system.csr, &system.rhs, &mut x_free, &input.solver, &|stage, f| {
        report(stage, 0.1 + f * 0.8)
    });
    let mut potential = system.expand(&x_free);
    report("Post-processing fields", 0.92);

    // Current at the reference excitation.
    let i_ref = post::total_current(&mesh, &system, &potential);

    // Resolve the actual drive: scale the linear solution if current-driven.
    let (delta_v, i_total, scale) = match input.input_mode {
        InputMode::Voltage => (v_ref, i_ref, 1.0),
        InputMode::Current => {
            // scale so that scale·i_ref == input_current.
            let scale = if i_ref.abs() > 0.0 {
                input.input_current / i_ref
            } else {
                0.0
            };
            (v_ref * scale, input.input_current, scale)
        }
    };

    if scale != 1.0 {
        for v in potential.iter_mut() {
            *v *= scale;
        }
    }

    // Recover fields (from the scaled potential) and integral quantities.
    let fields = post::element_fields(&mesh, &potential);
    let l_eff = post::effective_length(&mesh, input.current_axis, input.effective_length);
    let a_eff = post::effective_area(&mesh, input.current_axis, input.cross_section, l_eff);

    // R = ΔV / I ; σ_eff = I·L_eff / (A_eff·ΔV).
    let resistance = if i_total.abs() > 0.0 {
        delta_v / i_total
    } else {
        f64::INFINITY
    };
    let sigma_eff = if a_eff > 0.0 && delta_v.abs() > 0.0 {
        i_total * l_eff / (a_eff * delta_v)
    } else {
        0.0
    };

    let pr = post::potential_range(&potential);
    let jr = post::j_magnitude_range(&fields);

    let summary = FemResultSummary {
        result_id,
        delta_v,
        total_current: i_total,
        resistance,
        effective_conductivity: sigma_eff,
        effective_length: l_eff,
        effective_area: a_eff,
        sigma_scaffold: input.sigma_scaffold,
        current_density_range: jr,
        potential_range: pr,
        convergence,
        mesh: mesh.info(),
    };

    SolvedSimulation {
        mesh,
        system,
        potential,
        fields,
        summary,
        input: input.clone(),
    }
}

impl SolvedSimulation {
    pub fn visualization(&self) -> VisualizationPayload {
        post::build_visualization(
            self.summary.result_id,
            &self.mesh,
            &self.potential,
            &self.fields,
            self.input.max_glyphs,
        )
    }

    pub fn cut_plane(&self, opts: CutPlaneOptions) -> CutPlanePayload {
        post::cut_plane(
            self.summary.result_id,
            &self.mesh,
            &self.potential,
            &self.fields,
            opts,
        )
    }

    pub fn streamlines(&self, opts: StreamlineOptions) -> StreamlinePayload {
        post::streamlines(
            self.summary.result_id,
            &self.mesh,
            &self.potential,
            &self.fields,
            self.input.current_axis,
            opts,
        )
    }
}

#[cfg(test)]
mod tests;
