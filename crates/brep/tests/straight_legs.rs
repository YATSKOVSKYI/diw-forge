//! The kernel filaments must follow the generator's toolpath: a leg of an
//! orthogonal lattice is parallel to an axis, exactly.
//!
//! Regression: corner recovery glued the last step of a rounded corner (1.9°
//! off the leg) to the leg and took the run's direction from that step, so
//! every leg left its corner askew — 0.5 mm sideways over a 15 mm leg.  The
//! exported lattice was visibly slanted.
use brep::{extract_toolpaths, scaffold_lattice, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn legs_are_axis_aligned(size: f32, spacing: f32) {
    let sp = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: size,
        structure_width: size,
        filament_diameter: 0.55,
        filament_spacing: spacing,
        layer_spacing: 0.44,
        layer_count: 2,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("generate");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: 0.275,
        line_path_radius: 0.5,
        structure_length: size as f64,
        structure_width: size as f64,
        ..BrepParams::default()
    };
    let lat = scaffold_lattice(&tps, &bp).expect("lattice");
    assert!(!lat.filaments.is_empty());
    for (fi, f) in lat.filaments.iter().enumerate() {
        assert!(f.legs.len() >= 3, "filament {fi} lost its serpentine");
        for (li, l) in f.legs.iter().enumerate() {
            let d = l.surf.axis().as_vec();
            let off_axis = d.x.abs().min(d.y.abs());
            assert!(
                // toolpath points are f32: 1e-4 is float noise on a 0.09 mm connector;
                // the regression was 3.3e-2
                off_axis < 1.0e-4 && d.z.abs() < 1.0e-4,
                "spacing {spacing}: filament {fi} leg {li} is askew: dir = ({:.6}, {:.6}, {:.6})",
                d.x, d.y, d.z
            );
        }
        for e in &f.elbows {
            assert!(((e.theta_hi - e.theta_lo).abs() - std::f64::consts::FRAC_PI_2).abs() < 1.0e-3, "an elbow of an orthogonal lattice turns 90°");
        }
    }
}

#[test]
fn sparse_grid_legs_are_axis_aligned() {
    legs_are_axis_aligned(6.0, 1.6);
}

/// Dense lattice: the U-turn connector (0.09 mm) is shorter than a leg has to
/// be, so the two corners come from the apex of the turn.
#[test]
fn dense_grid_legs_are_axis_aligned() {
    legs_are_axis_aligned(6.0, 0.9);
    legs_are_axis_aligned(15.0, 0.9);
}
