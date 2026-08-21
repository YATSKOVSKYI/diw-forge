//! D×HL configuration matrix: mini scaffolds across filament diameters AND
//! layer spacings.  The user's real workflow varies both.
//! Run: cargo test -p brep --test gen_dhl_matrix -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

#[test]
#[ignore = "diagnostic / file-writer"]
fn gen_dhl_matrix() {
    use std::path::PathBuf;
    // (diameter, layer spacing) — HL from deep overlap to near-tangent,
    // diameters around the production range.
    let combos: &[(f32, f32)] = &[
        (0.40, 0.25),
        (0.40, 0.32),
        (0.40, 0.36),
        (0.55, 0.35),
        (0.55, 0.45),
        (0.55, 0.50),
        (0.70, 0.45),
        (0.70, 0.55),
        (0.70, 0.63),
        (0.30, 0.20),
        (0.90, 0.60),
        (0.90, 0.80),
    ];
    for &(d, hl) in combos {
        // keep ~odd leg count: width = 0.3 + 4*spacing-ish; spacing stays 1.2
        let sp = PShapeScaffoldParams {
            structure_length: 5.4,
            structure_width: 5.4,
            pattern: ScaffoldPattern::Orthogonal,
            diamond_angle_1: 45.0,
            diamond_angle_2: 135.0,
            honeycomb_wall_length: 1.0,
            honeycomb_cell_angle: 120.0,
            honeycomb_bond_layers: true,
            honeycomb_rotate_90: false,
            filament_diameter: d,
            filament_spacing: 1.2,
            layer_spacing: hl,
            layer_count: 4,
            u_shape_width: 1.2,
            u_shape_length: 5.4,
            edge_offset: 0.0,
            line_path_radius: 0.5,
            alternate_layer_rotation: true,
            alternate_path_direction: false,
            u_turn_phase: scaffold_gen::UTurnPhase::Auto,
            edge_fit: scaffold_gen::EdgeFit::Centred,
            fit_to_structure: true,
            extend_leg_ends: false,
            clean_layer_start: false,
            skirt_loops: 0,
            skirt_gap: 2.0,
            print_speed: 360.0,
            skirt_speed: 180.0,
            travel_speed: 720.0,
            z_speed: 720.0,
            first_layer_speed: 0.5,
            extrusion_multiplier: 1.0,
            feed_diameter: 1.75,
            trim_enabled: false,
            trim_applied: false,
            trim_offset: 0.0,
            applied_trim_offset: None,
            trim_side: TrimSide::Both,
            electrodes_enabled: false,
            electrode_thickness: 0.5,
            electrode_corner_radius: 0.0,
            electrode_corner_mode: ElectrodeCornerMode::Corners,
            electrode_width: 0.0,
            electrode_height: 0.0,
            fuse_layers: true,
        };
        let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
        let tps = extract_toolpaths(&parse.segments, 0, 1000, 0.0, 0, None);
        let bp = BrepParams {
            radius: (d as f64) / 2.0,
            line_path_radius: 0.5,
            fuse_layers: true,
            structure_length: 5.4,
            structure_width: 5.4,
            ..BrepParams::default()
        };
        let mut buf: Vec<u8> = Vec::new();
        let progress = AtomicUsize::new(0);
        write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
        let step = String::from_utf8(buf).expect("utf8");
        let out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../repro");
        let name = format!(
            "matrix_D{:03}_HL{:03}_FUSED.step",
            (d * 100.0).round() as u32,
            (hl * 100.0).round() as u32
        );
        std::fs::write(out.join(&name), &step).unwrap();
        let shells = step.matches("CLOSED_SHELL").count();
        println!(
            "D={d:.2} HL={hl:.2} (web={:.2}): shells={shells} bytes={}",
            d - hl,
            step.len()
        );
        assert!(step.len() > 10_000, "D={d} HL={hl}: file suspiciously small");
    }
}
