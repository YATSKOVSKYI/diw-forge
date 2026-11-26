//! Size of the printed part, measured on the toolpath the generator builds.
//!
//! One source of truth for the Build tab's summary, the volume-target solver
//! and anything else that reports how much material a lattice takes: the same
//! `generate_p_shape_scaffold` that makes the model, so every topology —
//! orthogonal, diamond, honeycomb — is measured as it is built.

use crate::{generate_p_shape_scaffold, PShapeScaffoldParams, ScaffoldError};
use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct ScaffoldMeasure {
    /// Centre-line length of all printed moves, mm.
    pub path_length_mm: f64,
    /// Filament volume π d²/4 · length, mm³ (overlaps between layers counted
    /// twice, as in the deposited-paste volume).
    pub volume_mm3: f64,
    /// Lateral filament surface π d · length, mm².
    pub surface_mm2: f64,
    pub layers: u32,
}

/// Measure the part the parameters build (no skirt: it is not part of it).
pub fn measure_scaffold(p: &PShapeScaffoldParams) -> Result<ScaffoldMeasure, ScaffoldError> {
    let path = generate_p_shape_scaffold(p)?;
    let length: f64 = path
        .segments
        .iter()
        .filter(|s| s.is_extrusion)
        .map(|s| {
            let d = [s.end[0] - s.start[0], s.end[1] - s.start[1], s.end[2] - s.start[2]];
            ((d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) as f64).sqrt()
        })
        .sum();
    let d = p.filament_diameter as f64;
    Ok(ScaffoldMeasure {
        path_length_mm: length,
        volume_mm3: std::f64::consts::PI * d * d / 4.0 * length,
        surface_mm2: std::f64::consts::PI * d * length,
        layers: path.layer_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ScaffoldPattern;

    #[test]
    fn every_topology_is_measured_and_grows_with_layers() {
        for pattern in [ScaffoldPattern::Orthogonal, ScaffoldPattern::Diamond, ScaffoldPattern::Honeycomb] {
            let mut p = PShapeScaffoldParams::default();
            p.pattern = pattern;
            if pattern == ScaffoldPattern::Honeycomb {
                p.line_path_radius = 0.0;
            }
            let a = measure_scaffold(&p).unwrap_or_else(|e| panic!("{pattern:?}: {e}"));
            assert!(a.path_length_mm > 0.0 && a.volume_mm3 > 0.0, "{pattern:?}");
            p.layer_count *= 2;
            let b = measure_scaffold(&p).unwrap();
            let ratio = b.volume_mm3 / a.volume_mm3;
            assert!((1.8..2.2).contains(&ratio), "{pattern:?}: doubling layers gave ×{ratio}");
        }
    }

    #[test]
    fn skirt_does_not_count() {
        let mut p = PShapeScaffoldParams::default();
        let bare = measure_scaffold(&p).unwrap();
        p.skirt_loops = 3;
        assert_eq!(measure_scaffold(&p).unwrap(), bare);
    }
}
