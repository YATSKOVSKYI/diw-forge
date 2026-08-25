//! Write a scaffold STEP with the app's own pipeline, so the section-outline
//! diagnostic has a body that is actually the thing the figure draws.
//!
//! cargo run --release -p brep --example gen_scaffold -- <out.step> [L] [layers] [d] [pitch] [hl]

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let mut a = std::env::args().skip(1);
    let out = a.next().unwrap_or_else(|| "scaffold_fig.step".into());
    let l: f64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(20.0);
    let layers: usize = a.next().and_then(|s| s.parse().ok()).unwrap_or(6);
    let d: f64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(0.55);
    let pitch: f64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(1.2);
    let hl: f64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(0.43);

    let sp = PShapeScaffoldParams {
        structure_length: l as f32,
        structure_width: l as f32,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: d as f32,
        filament_spacing: pitch as f32,
        layer_spacing: hl as f32,
        layer_count: layers as u32,
        u_shape_width: 1.2,
        u_shape_length: l as f32,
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
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: d / 2.0,
        line_path_radius: 0.5,
        fuse_layers: true,
        structure_length: l,
        structure_width: l,
        layer_spacing: hl,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    std::fs::write(&out, &buf).unwrap();
    println!(
        "wrote {out} ({} bytes, {} shells)",
        buf.len(),
        String::from_utf8_lossy(&buf).matches("CLOSED_SHELL").count()
    );
}
