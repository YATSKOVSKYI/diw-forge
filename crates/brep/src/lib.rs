pub mod toolpath;
pub mod electrodes;
pub mod pipeline;
pub mod section;
pub mod step_import;
pub mod step_reader;
pub mod tessellate;
pub mod voxelizer;

pub use pipeline::{
    BrepParams, BrepFuseMode, ExportStats, write_brep_step,
    TrimDiagnostics, TrimErrorDiag, LongitudinalDiag, run_trim_diagnostics,
    TrimPlanesInfo, ClipStats, ToolpathClipDetail,
};
pub use electrodes::{
    plan_electrodes, scaffold_envelope, Align, CornerStyle, ElectrodeAxis, ElectrodeSides,
    ElectrodeSpec, Envelope, Plate,
};
pub use toolpath::extract_toolpaths;
pub use section::{plane_axes, section_outline, SectionOptions, SectionOutline};
pub use step_import::{import_step, mesh_volume, ImportOptions, ImportReport};
pub use step_reader::read_step_to_brep;
pub use tessellate::{tessellate_brep, FaceMesh};
pub use voxelizer::{build_voxel_mesh_from_brep, build_tet_mesh_from_brep};

// Re-export AtomicUsize so callers don't need to import std themselves.
pub use std::sync::atomic::AtomicUsize;
