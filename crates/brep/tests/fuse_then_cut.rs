//! The export order the process actually needs: **sinter the whole part, then
//! chop the terminals, then weld the electrodes on**.
//!
//! Until now `fuse_layers` and `trim_enabled` were mutually exclusive in
//! `write_brep_step` — turning on the trim silently disabled the native fuse,
//! so the terminals were cut off loose per-path sweep solids and the plates
//! shipped as separate bodies.  These tests pin the new order down.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{
    ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide,
};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

mod common;
use common::manifold_violations;

/// A small rounded scaffold — `line_path_radius > 0` is what makes it
/// expressible as serpentine filaments, i.e. eligible for the native fuse.
fn scaffold(len: f32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        structure_length: len,
        structure_width: len,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.35,
        layer_count: 2,
        u_shape_width: 1.2,
        u_shape_length: len,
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
        fuse_layers: false,
    }
}

fn brep_params(len: f32, trim: bool, electrodes: bool) -> BrepParams {
    BrepParams {
        radius: 0.275,
        line_path_radius: 0.5,
        fuse_layers: true,
        // 0 = one pass over the whole part → ONE solid, which is the
        // precondition for cutting the sintered shell.
        imported_fuse_band_mm: 0.0,
        structure_length: len as f64,
        structure_width: len as f64,
        trim_enabled: trim,
        trim_offset: 0.8,
        electrodes_enabled: electrodes,
        electrode_thickness: 0.4,
        cut_after_fuse: true,
        ..BrepParams::default()
    }
}

fn build(len: f32, trim: bool, electrodes: bool) -> String {
    let sp = scaffold(len);
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1000, 0.0, 0, None);
    assert!(!tps.is_empty(), "no toolpaths extracted");
    let bp = brep_params(len, trim, electrodes);
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8 step");
    if let Ok(dir) = std::env::var("CADCORE_STEP_OUT") {
        let name = format!("p_fuse_cut_{len}_{}{}.step", if trim { "trim" } else { "notrim" }, if electrodes { "_el" } else { "" });
        std::fs::write(format!("{dir}/{name}"), &step).expect("write step file");
    }
    step
}

fn solids(step: &str) -> usize {
    step.matches("MANIFOLD_SOLID_BREP").count()
}

/// Baseline: fusing the whole part in one pass gives ONE solid.
#[test]
fn whole_part_fuses_into_one_solid() {
    let step = build(3.0, false, false);
    assert_eq!(solids(&step), 1, "band = 0 must fuse the part into one solid");
    let v = manifold_violations(&step);
    assert!(v.is_empty(), "{} manifold violations", v.len());
}

/// Trim no longer disables the fuse: the part is sintered first, and the
/// terminals come off the fused shell.  It must stay ONE watertight solid.
///
/// RED — `half_space_cut` is watertight on its own fixtures but not on a real
/// scaffold.  Measured on this 3 mm 2-layer part: the cut runs (21 → 18 faces,
/// 2 + 3 caps, 5 + 6 faces dropped) but the result comes back with ~3 000
/// manifold violations, and the per-2-point-segment edge emission blows the
/// STEP up from 12 polyline curves to 3 329.  Note the FUSED input already
/// reports `wire=4 distance=6` before the cut, so part of this is inherited.
#[test]
fn trim_runs_on_the_fused_part() {
    let step = build(3.0, true, false);
    assert_eq!(
        solids(&step),
        1,
        "the cut part must still be a single solid — trimming used to fall back \
         to loose per-path sweeps"
    );
    let v = manifold_violations(&step);
    assert!(
        v.is_empty(),
        "{} manifold violations after the cut e.g. {:?}",
        v.len(),
        &v[..v.len().min(8)]
    );
}

/// …and the electrode plates ride along as SEPARATE bodies pressed flush
/// onto the cut faces: one watertight scaffold solid plus two plate solids.
/// (The kernel can weld them — `weld_plate` — but the solver wants the
/// contact, so the export never does.)
#[test]
fn electrodes_are_separate_bodies_on_the_cut_part() {
    let step = build(3.0, true, true);
    assert_eq!(
        solids(&step),
        3,
        "one cut scaffold + two plates"
    );
    let v = manifold_violations(&step);
    assert!(
        v.is_empty(),
        "{} manifold violations e.g. {:?}",
        v.len(),
        &v[..v.len().min(8)]
    );
}
