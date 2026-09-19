//! Serializable inputs and results of the conduction analysis.

use serde::{Deserialize, Serialize};

/// Direction the current is driven in, in the part's own frame
/// (`x` = length, `y` = width, `z` = the build stack) — the same letters as
/// the electrode axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CurrentAxis {
    X,
    #[default]
    Y,
    Z,
}

impl CurrentAxis {
    pub fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }

    pub const ALL: [CurrentAxis; 3] = [Self::X, Self::Y, Self::Z];
}

/// The two calibrated constants of the network model.
///
/// Both were fitted to the Maxwell solutions of the dissertation — see the
/// module documentation for the numbers — and are exposed so a user with a
/// different ink or printer can re-fit them.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ModelConstants {
    /// `c_f` in the fusion gain `k_f = 1 + c_f·√(1 − (s/d)²)`: how much
    /// conducting section a bead gains from the beads that cross it (`s` the
    /// axis distance to the closest one).  A bead laid along another one gains
    /// nothing; the two share their lens.
    #[serde(default = "default_fusion_gain")]
    pub fusion_gain: f64,
    /// Multiplier on the inter-layer junction resistance.
    #[serde(default = "default_neck_gain")]
    pub neck_gain: f64,
}

pub const DEFAULT_FUSION_GAIN: f64 = 0.21;
pub const DEFAULT_NECK_GAIN: f64 = 1.0;

fn default_fusion_gain() -> f64 {
    DEFAULT_FUSION_GAIN
}
fn default_neck_gain() -> f64 {
    DEFAULT_NECK_GAIN
}

impl Default for ModelConstants {
    fn default() -> Self {
        Self { fusion_gain: DEFAULT_FUSION_GAIN, neck_gain: DEFAULT_NECK_GAIN }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalysisOptions {
    #[serde(default)]
    pub axis: CurrentAxis,
    /// Drive from the max-coordinate face instead of the min one.  Only the
    /// sign of the flow changes; every scalar result is the same.
    #[serde(default)]
    pub source_at_max: bool,
    /// Ship the per-edge field for drawing.
    #[serde(default)]
    pub want_field: bool,
    /// Solve a second time with every junction ten times as resistive (a
    /// poorly fused print) and report how much the structure loses — its
    /// dependence on junction quality.
    #[serde(default)]
    pub junction_sensitivity: bool,
    /// Node budget; larger lattices are analysed on a representative crop.
    #[serde(default = "default_max_nodes")]
    pub max_nodes: usize,
    #[serde(default)]
    pub model: ModelConstants,
}

fn default_max_nodes() -> usize {
    250_000
}

impl Default for AnalysisOptions {
    fn default() -> Self {
        Self {
            axis: CurrentAxis::Y,
            source_at_max: false,
            want_field: false,
            junction_sensitivity: false,
            max_nodes: default_max_nodes(),
            model: ModelConstants::default(),
        }
    }
}

/// The decomposition `σ_eff / σ_s = φ · S · Ψ`, with `S = U / τ²` and
/// `Ψ = K_f · β`.  Every factor is a functional of the solved current field,
/// and the product is exact — not a fit.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct Factors {
    /// σ_eff / σ_solid.
    pub sigma_ratio: f64,
    /// φ — solid (CAD union) volume over the box between the electrodes.
    pub density: f64,
    /// U — how evenly the material carries current: 1 when every bit of it
    /// carries the same current density, the share of working material when
    /// the rest is dead.
    pub utilization: f64,
    /// τ — flux-weighted path length over straight length (≥ 1).
    pub tortuosity: f64,
    /// S = U / τ² — straightness of the working paths (≤ 1).
    pub straightness: f64,
    /// K_f — conducting section gained by bead fusion, over the union volume.
    pub fusion: f64,
    /// β — share of the dissipation that is *not* spent crossing between
    /// layers (1 = no bottleneck losses).
    pub junction: f64,
    /// Ψ = K_f · β — net effect of inter-layer coupling.
    pub interlayer: f64,
    /// η = S · Ψ = σ_eff / (φ σ_s) — how much of the material's conductivity
    /// the topology passes on.
    pub efficiency: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeometryStats {
    /// Filament diameter used, mm.
    pub diameter: f64,
    /// Flux-weighted electrode separation, mm.
    pub length: f64,
    /// Cross-section of the solid envelope normal to the current, mm².
    pub face_area: f64,
    /// Solid (union) volume, mm³.
    pub solid_volume: f64,
    /// Solid between the two electrode planes — what φ is taken over, mm³.
    pub active_volume: f64,
    /// Swept volume — beads summed without removing their overlaps, mm³.
    pub swept_volume: f64,
    /// Centre-line bounding box, mm.
    pub bbox_min: [f64; 3],
    pub bbox_max: [f64; 3],
    /// Distinct print levels.
    pub levels: u32,
    /// Median vertical gap between neighbouring levels, mm (0 = one level).
    pub level_spacing: f64,
    /// δ / d = 1 − hℓ / d: how deep neighbouring layers are fused.
    pub overlap_ratio: f64,
    /// Total centre-line length, mm.
    pub path_length: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JunctionStats {
    pub count: u32,
    pub crossings: u32,
    pub parallel: u32,
    /// Same-level contacts fused into one node.
    pub merged: u32,
    /// Junctions per mm³ of envelope.
    pub density: f64,
    /// Median footprint of a crossing, mm² (paper 2's `A_int,local`).
    pub crossing_footprint: f64,
    /// Median neck of a crossing over the bead section, `A_neck / (π d²/4)`.
    pub neck_ratio: f64,
    /// Median junction resistance expressed as bead length, mm.
    pub equivalent_length: f64,
    /// Layer transfers per unit of driven current, Σ|I_j| / I.
    pub hops: f64,
    /// 1 − β: share of the power lost crossing between layers.
    pub loss_share: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Robustness {
    /// Effective number of independent current entries at the source face.
    pub parallel_paths: f64,
    /// The same, per mm² of face.
    pub path_density: f64,
    /// Relative loss of σ when every junction is ten times as resistive
    /// (`None` unless requested).
    pub junction_sensitivity: Option<f64>,
    /// Material carrying under 5 % of the typical current density.
    pub dead_fraction: f64,
    /// Material carrying over 1.5 × the typical current density.
    pub hot_fraction: f64,
    /// Largest share of the total current through any single junction.
    pub peak_junction_share: f64,
    /// χ — share of σ_eff that remains when no current may cross between
    /// layers: the conductance of the continuous in-layer paths that join the
    /// electrodes, over the whole (`None` unless requested with
    /// `junction_sensitivity`).  A lattice with a low χ has to pass its
    /// current through its interlayer contacts and keeps only what their
    /// quality allows.
    #[serde(default)]
    pub junction_free: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SolveStatus {
    /// A path joins the two electrodes.
    pub connected: bool,
    /// Why not, when not: `no_source`, `no_sink`, `no_path`, `layers_apart`,
    /// `empty`.
    pub reason: Option<String>,
    /// Share of the material in pieces that touch neither electrode.
    pub floating_fraction: f64,
    /// The lattice was larger than the budget and a crop was analysed.
    pub cropped: bool,
    pub crop_min: [f64; 3],
    pub crop_max: [f64; 3],
    pub nodes: u32,
    pub edges: u32,
    pub iterations: u32,
    pub residual: f64,
    pub converged: bool,
    /// Relative mismatch between the injected and the collected current.
    pub balance_error: f64,
    pub elapsed_ms: f64,
}

/// Everything the viewport needs to draw the solved flow.  Flat arrays, so the
/// frontend can wrap them in typed arrays without per-item objects.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FieldPayload {
    /// Node positions, `[x, y, z, …]`, part frame, mm.
    pub node_pos: Vec<f32>,
    /// Node potential, 1 at the source and 0 at the sink (NaN when floating).
    pub node_v: Vec<f32>,
    /// Bead edges as node pairs `[a, b, …]`, `a → b` in print order.
    pub edge_nodes: Vec<u32>,
    /// Current along `a → b` as a share of the total current.
    pub edge_current: Vec<f32>,
    /// |j| over the typical current density `j_ref` — along the bead, or
    /// through it where a vertical drive crosses it, whichever is larger.
    pub edge_load: Vec<f32>,
    /// Arc length of the print path at `a`, mm — a phase that runs on without a
    /// jump from one edge to the next along a path.
    pub edge_phase: Vec<f32>,
    /// Path each edge belongs to.
    pub edge_path: Vec<u32>,
    /// Junction midpoints `[x, y, z, …]`.
    pub junction_pos: Vec<f32>,
    /// The two bead nodes each junction joins, `[a, b, …]`.
    pub junction_nodes: Vec<u32>,
    /// Current through the junction along `a → b`, as a share of the total.
    pub junction_current: Vec<f32>,
    /// Power lost in the junction as a share of the total.
    pub junction_loss: Vec<f32>,
    /// Junction resistance expressed as bead length, mm.
    pub junction_eq_len: Vec<f32>,
    /// 0 = crossing, 1 = parallel.
    pub junction_kind: Vec<u8>,
    /// Centre-line coordinate of the source and sink contact planes.
    pub source_coord: f32,
    pub sink_coord: f32,
    pub axis: CurrentAxis,
    pub source_at_max: bool,
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
    pub diameter: f32,
    /// Typical current density in the working material (power-weighted mean).
    pub j_ref: f32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConductionReport {
    pub axis: CurrentAxis,
    pub factors: Factors,
    /// Conductance for unit solid conductivity, mm: `G = σ_s · this`.
    pub conductance: f64,
    pub geometry: GeometryStats,
    pub junctions: JunctionStats,
    pub robustness: Robustness,
    pub status: SolveStatus,
    pub field: Option<FieldPayload>,
}
