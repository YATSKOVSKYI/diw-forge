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

    #[test]
    fn skirt_is_printed_first_in_the_gcode() {
        let mut params = PShapeScaffoldParams::default();
        let mut machine = MachineProfile::default();
        // The skirt lies outside the part; leave it room on the bed.
        machine.work_offset = [20.0, 20.0, 0.0];
        let bare = generate_scaffold_gcode_for_machine(&params, &machine).unwrap();
        assert!(!bare.contains("; feature skirt"));

        params.skirt_loops = 2;
        let gcode = generate_scaffold_gcode_for_machine(&params, &machine).unwrap();
        let skirt_at = gcode.find("; feature skirt").expect("a skirt section");
        let part_at = gcode.find("; feature ").filter(|&i| i != skirt_at)
            .or_else(|| gcode[skirt_at + 1..].find("; feature ").map(|i| i + skirt_at + 1))
            .expect("a part section");
        assert!(skirt_at < part_at, "the skirt must come before the part");
        assert!(gcode.len() > bare.len());
    }

    #[test]
    fn manual_gap_skirt_around_a_part_at_the_origin_is_printable() {
        use crate::machine::PrintStartMode;
        let mut params = PShapeScaffoldParams::default();
        params.skirt_loops = 2;
        let mut machine = MachineProfile::default();
        // Anchored to the nozzle: the skirt below x = 0 must not be rejected.
        machine.start_mode = Some(PrintStartMode::ManualGap);
        let gcode = generate_scaffold_gcode_for_machine(&params, &machine).unwrap();
        assert!(gcode.contains("; feature skirt"));
        // Absolute coordinates: the same program does not fit, and says so.
        machine.start_mode = Some(PrintStartMode::Home);
        let err = generate_scaffold_gcode_for_machine(&params, &machine).unwrap_err();
        assert!(err.to_string().contains("work envelope"), "{err}");
    }
}
