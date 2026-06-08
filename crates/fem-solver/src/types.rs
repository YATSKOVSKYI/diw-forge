//! Public data structures crossing the Tauri IPC boundary.
//!
//! Field names use `snake_case` (serde default) to match the rest of the DIW
//! Forge IPC surface (the React side already consumes `snake_case` keys such as
//! `paths_clipped`, `structure_length`, …).
//!
//! # Physical model
//!
//! We solve the steady-state current-conservation (DC conduction) equation
//!
//! ```text
//!     div(σ · grad V) = 0
//! ```
//!
//! with two ideal (zero contact-resistance) electrode contacts as Dirichlet
//! boundaries and all other outer surfaces electrically insulating
//! (`n · J = 0`, the natural boundary condition of the weak form).  From the
//! nodal potential `V` we recover, per element,
//!
//! ```text
//!     E = -grad V          (electric field,        V/mm)
//!     J = σ · E            (current density,        A/mm²)
//! ```
//!
//! The total current is obtained as the discrete reaction current summed over
//! the grounded (output) electrode nodes — see [`crate::post`].

use serde::{Deserialize, Serialize};

/// Axis along which the macroscopic current flows (input electrode → output).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CurrentAxis {
    X,
    Y,
    Z,
}

impl Default for CurrentAxis {
    fn default() -> Self {
        Self::X
    }
}

impl CurrentAxis {
    /// Index into a `[x, y, z]` coordinate triple.
    #[inline]
    pub fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }
}

/// How the effective scaffold length `L_eff` (used in `σ_eff`) is determined.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum EffectiveLengthMode {
    /// Full CAD bounding-box extent along the current axis.
    Full,
    /// Distance between the two electrode contact planes, i.e. the conductive
    /// extent that actually carries current after any end trimming/cut.
    AutoTrimmed,
    /// Explicit user-supplied length in mm.
    UserDefined { value: f32 },
}

impl Default for EffectiveLengthMode {
    fn default() -> Self {
        Self::AutoTrimmed
    }
}

/// How the effective cross-section `A_eff` (used in `σ_eff`) is determined.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum CrossSectionMode {
    /// Full bounding-box cross-section perpendicular to the current axis
    /// (`extent_b × extent_c`).  Yields a `σ_eff` that already folds in the
    /// scaffold porosity — the usual figure of merit for a printed lattice.
    BoundingBox,
    /// Average *solid* cross-section: conductive volume divided by `L_eff`.
    Conductive,
    /// Explicit user-supplied area in mm².
    UserDefined { value: f32 },
}

impl Default for CrossSectionMode {
    fn default() -> Self {
        Self::BoundingBox
    }
}

/// What the user prescribes at the input electrode: a fixed voltage or a fixed
/// total current.  The conduction problem is linear, so a current drive is
/// solved by applying a unit voltage and rescaling the whole solution so the
/// through-current equals the requested value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputMode {
    /// Prescribe ΔV (Dirichlet voltage); current is computed.
    Voltage,
    /// Prescribe total current I; the resulting ΔV is computed.
    Current,
}

impl Default for InputMode {
    fn default() -> Self {
        Self::Voltage
    }
}

/// How the silver electrodes are represented in the model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElectrodeMode {
    /// MVP: the contact faces are Dirichlet boundaries (V = V_in / V = 0).
    /// Ideal contact, no contact resistance.
    DirichletContact,
    /// Future: explicit high-conductivity silver voxel regions.  Currently
    /// modelled by tagging the contact band of voxels with `σ_silver`; the
    /// Dirichlet condition is applied on their outer face.
    SolidSilver,
}

impl Default for ElectrodeMode {
    fn default() -> Self {
        Self::DirichletContact
    }
}

/// Element/mesh family.  Voxel/hex is the first (robust) implementation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeshType {
    /// Structured trilinear hexahedral (voxel) mesh.
    Voxel,
    /// Reserved for a future unstructured tetrahedral mesher.
    Tetrahedral,
}

impl Default for MeshType {
    fn default() -> Self {
        Self::Voxel
    }
}

/// Diagonal preconditioner choice for the conjugate-gradient solver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Preconditioner {
    None,
    /// Jacobi (diagonal) preconditioner — cheap and effective for SPD
    /// conduction matrices.
    Jacobi,
}

impl Default for Preconditioner {
    fn default() -> Self {
        Self::Jacobi
    }
}

/// Mesh-generation settings.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MeshSettings {
    /// Target edge length of a voxel, mm.  Smaller = finer/heavier.
    pub target_element_size: f32,
    /// Reserved: refine the band of elements touching the electrodes.
    #[serde(default)]
    pub refine_electrodes: bool,
    #[serde(default)]
    pub mesh_type: MeshType,
    /// Weld filament contacts: enlarge the occupancy radius to r + ½·h so faint
    /// contacts bridge.  **Off by default** — it also thickens every filament
    /// (inflating the conductive cross-section, hence σ_eff) and can merge
    /// closely-spaced filaments into a solid sheet.  With the true radius,
    /// overlapping layers still connect at crossings (adjacent voxels share a
    /// face) via the 26-connectivity component check, so welding is only a
    /// fallback for geometry that would otherwise disconnect.
    #[serde(default)]
    pub weld_contacts: bool,
}

impl Default for MeshSettings {
    fn default() -> Self {
        Self {
            target_element_size: 0.2,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: false,
        }
    }
}

/// Linear-solver settings.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct SolverSettings {
    /// Try the GPU (Tesla V100) path first.  Falls back to CPU when CUDA is not
    /// compiled in or not available at runtime.
    #[serde(default)]
    pub prefer_gpu: bool,
    /// Relative residual tolerance ‖r‖/‖b‖ for CG convergence.
    pub tolerance: f64,
    /// Hard iteration cap.
    pub max_iterations: usize,
    #[serde(default)]
    pub preconditioner: Preconditioner,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub max_ram_mb: Option<usize>,
}

impl Default for SolverSettings {
    fn default() -> Self {
        Self {
            prefer_gpu: false,
            tolerance: 1e-8,
            max_iterations: 5000,
            preconditioner: Preconditioner::Jacobi,
            max_threads: None,
            max_ram_mb: Some(16384), // 16 GB default
        }
    }
}

/// Everything the solver needs to run one simulation.
///
/// The scaffold geometry is supplied as centreline `segments` plus a
/// `filament_diameter`; the conductive domain is the union of the capsules
/// (swept spheres) of radius `filament_diameter/2` around every extrusion
/// segment.  This re-uses the exact same geometry definition as the mesh
/// preview and B-Rep export, so the FEM domain matches what the user sees.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimulationInput {
    /// Whether the FEM stage is enabled (the UI master switch).
    #[serde(default = "default_true")]
    pub enabled: bool,

    /// Whether the input electrode is voltage- or current-driven.
    #[serde(default)]
    pub input_mode: InputMode,
    /// Applied voltage on the input electrode, V (used in `Voltage` mode).
    /// Output electrode is 0 V, so `ΔV = voltage`.
    pub voltage: f64,
    /// Prescribed total current through the scaffold, A (used in `Current` mode).
    #[serde(default)]
    pub input_current: f64,
    /// Scaffold material conductivity, S/mm.
    pub sigma_scaffold: f64,
    /// Silver electrode conductivity, S/mm (only used for `SolidSilver`).
    #[serde(default = "default_sigma_silver")]
    pub sigma_silver: f64,

    #[serde(default)]
    pub electrode_mode: ElectrodeMode,
    #[serde(default)]
    pub current_axis: CurrentAxis,
    /// Which face along `current_axis` is the **source** (where V_in / I is
    /// applied).  `false` → the min-coordinate face is the source and the
    /// max-coordinate face is ground; `true` → swapped.  This lets the user
    /// designate which silver electrode drives the current and which is the
    /// ground return, and sets the physical flow direction.
    #[serde(default)]
    pub source_at_max: bool,
    #[serde(default)]
    pub effective_length: EffectiveLengthMode,
    #[serde(default)]
    pub cross_section: CrossSectionMode,

    /// Filament diameter, mm — defines the conductive capsule radius.
    pub filament_diameter: f32,

    /// Depth (mm) of the node band that is tied to each electrode contact.
    /// `None` → one voxel layer.
    #[serde(default)]
    pub contact_depth: Option<f32>,

    #[serde(default)]
    pub mesh: MeshSettings,
    #[serde(default)]
    pub solver: SolverSettings,

    /// Visualization sampling: keep at most this many current-density glyphs
    /// (0 = no cap).  Avoids shipping millions of vectors to the frontend.
    #[serde(default = "default_max_glyphs")]
    pub max_glyphs: usize,
}

fn default_true() -> bool {
    true
}
fn default_sigma_silver() -> f64 {
    // Bulk silver ≈ 6.3e7 S/m = 6.3e4 S/mm.
    6.3e4
}
fn default_max_glyphs() -> usize {
    20_000
}

// ── Result types ──────────────────────────────────────────────────────────────

/// Solver convergence report.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvergenceInfo {
    pub solver: String,
    pub iterations: usize,
    pub residual: f64,
    pub converged: bool,
    pub solve_ms: f64,
    #[serde(default)]
    pub memory_ram_mb: Option<f32>,
    #[serde(default)]
    pub memory_vram_mb: Option<f32>,
}

/// Mesh size summary (also returned standalone by `fem_generate_mesh`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MeshInfo {
    pub node_count: u32,
    pub element_count: u32,
    pub boundary_face_count: u32,
    pub element_size: f32,
    /// Grid dimensions in elements `[nx, ny, nz]`.
    pub grid_dims: [u32; 3],
    /// Lower corner of the voxel grid, mm.
    pub origin: [f32; 3],
    /// Minimum element quality (0.0 to 1.0).
    #[serde(default)]
    pub quality_min: Option<f32>,
    /// Average element quality (0.0 to 1.0).
    #[serde(default)]
    pub quality_avg: Option<f32>,
}

/// The scalar engineering outputs shown in the results panel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FemResultSummary {
    pub result_id: u64,
    /// ΔV between electrodes, V.
    pub delta_v: f64,
    /// Total current through the output electrode, A (sign convention documented
    /// in [`crate::post::total_current`]).
    pub total_current: f64,
    /// Resistance R = ΔV / I, Ω.
    pub resistance: f64,
    /// Effective conductivity σ_eff = I · L_eff / (A_eff · ΔV), S/mm.
    pub effective_conductivity: f64,
    pub effective_length: f64,
    pub effective_area: f64,
    pub sigma_scaffold: f64,
    /// Range of |J| across elements, A/mm² (`[min, max]`).
    pub current_density_range: [f64; 2],
    /// Range of nodal potential, V.
    pub potential_range: [f64; 2],
    pub convergence: ConvergenceInfo,
    pub mesh: MeshInfo,
}

// ── Visualization payloads (compact SoA arrays) ─────────────────────────────────
//
// All large arrays are flat `f32`/`u32` (structure-of-arrays) so the React side
// can wrap them directly in `Float32Array`/`Uint32Array` and hand them to
// Three.js `BufferAttribute`s without per-vertex object churn — matching how the
// existing `MeshData` IPC payload works.

/// Surface + field data for rendering the solved scaffold.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualizationPayload {
    pub result_id: u64,

    /// Node coordinates, mm — `[x,y,z, x,y,z, …]` (`node_count·3`).
    pub node_positions: Vec<f32>,
    /// Nodal potential V, one per node.
    pub potential: Vec<f32>,
    /// Boundary triangle indices into the node arrays (`face_count·3`).
    /// Quads are split into two triangles for direct GL rendering.
    pub surface_indices: Vec<u32>,

    /// Current-density glyphs (sampled/strided to `max_glyphs`).
    /// Glyph anchor points (element centres), `[x,y,z,…]`.
    pub glyph_positions: Vec<f32>,
    /// Glyph vectors J (A/mm²), `[jx,jy,jz,…]`.
    pub glyph_vectors: Vec<f32>,
    /// |J| per glyph (for magnitude colour mapping).
    pub glyph_magnitude: Vec<f32>,

    /// Field ranges for colour-bar setup.
    pub potential_range: [f32; 2],
    pub e_magnitude_range: [f32; 2],
    pub j_magnitude_range: [f32; 2],
}

/// Options for generating current-flow streamlines.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct StreamlineOptions {
    /// Keep 1 of every `seed_stride` candidate seeds (≥1).
    pub seed_stride: usize,
    /// Maximum integration steps per direction.
    pub max_steps: usize,
    /// Step length as a multiple of the element size.
    pub step_scale: f32,
    /// Integrate forward, backward, or both from each seed (used for the
    /// `Volume` seed mode; `SourceFace` always integrates downstream).
    pub direction: StreamlineDirection,
    /// Colour scalar: `true` → potential V, `false` → |J|.
    #[serde(default)]
    pub color_by_potential: bool,
    /// Where to place seeds.
    #[serde(default)]
    pub seed_mode: SeedMode,
    /// Sub-cell seeding: emit `seed_subdiv²` seeds across each source element's
    /// cross-section (perpendicular to the current axis).  Lets the user pack
    /// many streamlines into each filament without refining the FE mesh.
    #[serde(default = "default_subdiv")]
    pub seed_subdiv: usize,
}

fn default_subdiv() -> usize {
    2
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamlineDirection {
    Forward,
    Backward,
    Both,
}

/// Streamline seeding strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeedMode {
    /// Best-practice for through-current: seed on the source electrode face and
    /// follow the current downstream to ground.  Produces clean lines that run
    /// the whole length of the scaffold inside the filaments.
    SourceFace,
    /// Seed throughout the conductive volume (integrate both ways).
    Volume,
}

impl Default for SeedMode {
    fn default() -> Self {
        Self::SourceFace
    }
}

impl Default for StreamlineOptions {
    fn default() -> Self {
        Self {
            seed_stride: 2,
            max_steps: 2000,
            step_scale: 0.5,
            direction: StreamlineDirection::Both,
            color_by_potential: false,
            seed_mode: SeedMode::SourceFace,
            seed_subdiv: 2,
        }
    }
}

/// Streamline polylines, packed flat.  Each polyline `i` has `counts[i]`
/// vertices; `positions`/`scalar` are concatenated in order.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamlinePayload {
    pub result_id: u64,
    /// Concatenated vertices `[x,y,z,…]`.
    pub positions: Vec<f32>,
    /// Per-vertex colour scalar (|J| or V).
    pub scalar: Vec<f32>,
    /// Vertex count of each polyline.
    pub counts: Vec<u32>,
    /// `[min, max]` of `scalar` for colour mapping.
    pub scalar_range: [f32; 2],
}

/// Options for sampling an interactive cut plane.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct CutPlaneOptions {
    pub axis: CurrentAxis,
    /// Plane position along `axis`, mm (world coords).
    pub position: f32,
    /// Half-thickness of the sampled slab, mm.  `None` → one voxel.
    #[serde(default)]
    pub thickness: Option<f32>,
}

/// Field values sampled on a cut plane.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CutPlanePayload {
    pub result_id: u64,
    /// Sample points (element centres in the slab), `[x,y,z,…]`.
    pub positions: Vec<f32>,
    /// Potential at each sample.
    pub potential: Vec<f32>,
    /// Current-density vector at each sample, `[jx,jy,jz,…]`.
    pub current_density: Vec<f32>,
    /// |J| per sample.
    pub magnitude: Vec<f32>,
    pub potential_range: [f32; 2],
    pub j_magnitude_range: [f32; 2],
}
