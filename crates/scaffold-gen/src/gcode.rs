//! G-code emitter for scaffold toolpaths.
//!
//! Delegates to the same print-program emitter as placed toolpaths. The
//! printer profile explicitly selects homing, existing controller coordinates,
//! or manual placement with the working gap already set. M101/M103 control
//! paste feed; controller compatibility must be checked for the actual machine.
//!
//! ## E calculation
//! ```text
//! E_per_mm = (nozzle_width × layer_height) / (π × (feed_radius)²) × multiplier
//!          = (filament_diameter × layer_spacing) / (π × (feed_diameter/2)²) × extrusion_multiplier
//! ```
//! For a 10 mL syringe (inner ø ≈ 14.5 mm), set `feed_diameter = 14.5`.
//! For standard 1.75 mm FDM feed, keep the default.

use crate::machine::MachineProfile;
use crate::params::{PShapeScaffoldParams, ScaffoldError};
use crate::toolpaths::generate_p_shape_scaffold;

/// Generate G-code for the scaffold described by `p`.
///
/// Returns the complete G-code as a `String`.  The caller is responsible for
/// writing it to a file (see the `export_scaffold_gcode` Tauri command).
pub fn generate_scaffold_gcode(p: &PShapeScaffoldParams) -> Result<String, ScaffoldError> {
    generate_scaffold_gcode_for_machine(p, &MachineProfile::default())
}

/// Generate controller-ready G-code using an explicit printer kinematics
/// profile. Toolpaths remain in nozzle-relative work coordinates; the profile
/// performs the only conversion to physical controller axes.
pub fn generate_scaffold_gcode_for_machine(
    p: &PShapeScaffoldParams,
    machine: &MachineProfile,
) -> Result<String, ScaffoldError> {
    let result = generate_p_shape_scaffold(p)?;
    crate::print_program::generate_print_program(&result, p, machine)
        .map_err(|message| ScaffoldError::MachineProfile { message })
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine::MotionComponent;

    #[test]
    fn scaffold_export_applies_moving_bed_kinematics() {
        let params = PShapeScaffoldParams::default();
        let mut machine = MachineProfile::default();
        machine.axes[1].motion = MotionComponent::Bed;

        let gcode = generate_scaffold_gcode_for_machine(&params, &machine).unwrap();
        assert!(gcode.contains("Axis mapping: Y -> Y (bed, reversed)"));

        let first_xy = gcode
            .lines()
            .find(|line| line.starts_with("G1 ") && line.contains("X") && line.contains("Y"))
            .expect("an XY move");
        let y = first_xy
            .split_whitespace()
            .find_map(|word| word.strip_prefix('Y'))
            .unwrap()
            .parse::<f32>()
            .unwrap();
        assert!(y > 150.0, "bed coordinate was not reversed: {first_xy}");
    }
}
