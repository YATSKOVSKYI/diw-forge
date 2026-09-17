//! Conduction advisor commands — thin wrappers over `scaffold_gen::conduction`.
//!
//! Both run on a blocking worker.  The advisor is called on every parameter
//! edit, so each call takes a generation number and gives up once a newer one
//! has started: dragging a slider costs one full evaluation, not one per tick.

use std::sync::atomic::{AtomicU64, Ordering};

use gcode_parser::ParseResult;
use scaffold_gen::conduction::advisor::{advise_with, AdviseOptions, AdvisorReport};
use scaffold_gen::conduction::{
    analyze, lattice_from_parse, AnalysisOptions, ConductionReport, CurrentAxis, ModelConstants,
};
use scaffold_gen::PShapeScaffoldParams;
use serde::Deserialize;

static ADVISE_GENERATION: AtomicU64 = AtomicU64::new(0);
static FIELD_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Evaluate the parameter set, try the improvements, compare topologies.
/// Resolves with `valid: false, error: "superseded"` when a newer request
/// overtook it.
#[tauri::command]
pub async fn conduction_advise(
    params: PShapeScaffoldParams,
    options: AdviseOptions,
) -> Result<AdvisorReport, String> {
    let generation = ADVISE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let stale = || ADVISE_GENERATION.load(Ordering::SeqCst) != generation;
        advise_with(&params, &options, &stale)
    })
    .await
    .map_err(|e| format!("advisor task failed: {e}"))
}

#[derive(Debug, Clone, Deserialize)]
pub struct FieldRequest {
    /// Bead diameter the geometry is drawn with, mm.
    pub diameter: f64,
    #[serde(default)]
    pub axis: CurrentAxis,
    #[serde(default)]
    pub source_at_max: bool,
    #[serde(default)]
    pub model: Option<ModelConstants>,
    #[serde(default)]
    pub max_nodes: Option<usize>,
}

/// Solve the geometry that is on screen and return the flow for drawing.
#[tauri::command]
pub async fn conduction_field(parsed: ParseResult, request: FieldRequest) -> Result<ConductionReport, String> {
    let generation = FIELD_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let lattice = lattice_from_parse(&parsed, request.diameter);
        if FIELD_GENERATION.load(Ordering::SeqCst) != generation {
            return Err("superseded".to_string());
        }
        Ok(analyze(
            &lattice,
            &AnalysisOptions {
                axis: request.axis,
                source_at_max: request.source_at_max,
                want_field: true,
                junction_sensitivity: true,
                max_nodes: request.max_nodes.unwrap_or(300_000),
                model: request.model.unwrap_or_default(),
            },
        ))
    })
    .await
    .map_err(|e| format!("conduction task failed: {e}"))?
}
