//! Parametric scaffold-structure generator.
//!
//! Produces `gcode_parser::ParseResult` values containing programmatically
//! generated toolpaths.  The result feeds directly into the existing
//! `mesh-gen` (viewport preview) and `brep` (CAD STEP export) pipelines —
//! no separate geometry path is needed.
//!
//! Currently implements **P-shape (U-shape) scaffolds**: each layer is a row of
//! U-shaped filaments; adjacent layers can be rotated 90° and/or reversed in
//! direction to form a 3-D lattice.  The same parameter set also drives a
//! diamond raster and a **hexagonal honeycomb** — see
//! [`params::ScaffoldPattern`].
//!
//! Add new scaffold variants by introducing additional `generate_*` functions
//! that share the same `ParseResult` output contract.

pub mod conduction;
pub mod gcode;
pub mod machine;
pub mod measure;
pub mod params;
pub mod print_program;
pub mod toolpaths;

pub use gcode::{generate_scaffold_gcode, generate_scaffold_gcode_for_machine};
pub use machine::{AxisConfig, ControllerAxis, MachineProfile, MotionComponent};
pub use params::{EdgeFit, ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldError, ScaffoldPattern, UTurnPhase};
pub use toolpaths::{
    build_p_shape_toolpaths, compute_layout, generate_p_shape_scaffold, snap_to_clean_tile,
    HoneycombLayout, LayoutSummary, OrientationLayout, Toolpath,
};
