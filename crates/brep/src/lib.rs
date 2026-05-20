pub mod toolpath;
pub mod pipeline;

pub use pipeline::{BrepParams, BrepFuseMode, ExportStats, write_brep_step};
pub use toolpath::extract_toolpaths;

// Re-export AtomicUsize so callers don't need to import std themselves.
pub use std::sync::atomic::AtomicUsize;
