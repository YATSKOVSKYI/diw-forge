pub mod toolpath;
pub mod electrodes;
pub mod pipeline;
pub mod voxelizer;

pub use pipeline::{
    BrepParams, BrepFuseMode, ExportStats, write_brep_step,
    TrimDiagnostics, TrimErrorDiag, LongitudinalDiag, run_trim_diagnostics,
    TrimPlanesInfo, ClipStats, ToolpathClipDetail,
    scaffold_lattice, ScaffoldLattice,
};
pub use electrodes::{
    plan_electrodes, scaffold_envelope, Align, CornerStyle, ElectrodeAxis, ElectrodeSides,
    ElectrodeSpec, Envelope, Plate,
};
pub use toolpath::extract_toolpaths;
// Tessellation, STEP import and plane sections live in the kernel
// (`cadcore-mesh`); re-exported here under the names the app has always used.
pub use cadcore::mesh::{section, step_import, step_reader, tessellate};
pub use cadcore::mesh::{
    import_step, mesh_brep, mesh_volume, plane_axes, read_step_to_brep, section_outline,
    tessellate_brep, FaceMesh, ImportOptions, ImportReport, SectionOptions, SectionOutline,
};
pub use voxelizer::{build_voxel_mesh_from_brep, build_tet_mesh_from_brep};

// Re-export AtomicUsize so callers don't need to import std themselves.
pub use std::sync::atomic::AtomicUsize;

/// The kernel's point type, for callers that talk to `cadcore` models through
/// this crate without depending on the kernel directly.
pub use cadcore::math::Point3 as KernelPoint;
