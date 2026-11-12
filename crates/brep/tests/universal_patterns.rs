//! The universal fuse → terminal cut → separate electrodes pipeline on every
//! lattice the generator produces (orthogonal grid, diamond, honeycomb) and on
//! a specimen-sized grid.  Each export must be ONE watertight scaffold solid
//! (plus the two plates) with the STEP-text manifold gate clean.
//!
//! Set `CADCORE_STEP_OUT=<dir>` to keep the files for an external check.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

mod common;
use common::manifold_violations;

fn params(pattern: ScaffoldPattern, size: f32, layers: u32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern,
        structure_length: size,
        structure_width: size,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.35,
        layer_count: layers,
        line_path_radius: 0.5,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    }
}

fn export(name: &str, sp: &PShapeScaffoldParams, trim: bool, electrodes: bool) -> String {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        fuse_layers: true,
        imported_fuse_band_mm: 0.0,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        trim_enabled: trim,
        trim_offset: std::env::var("TRIM_OFFSET").ok().and_then(|v| v.parse().ok()).unwrap_or(1.0),
        electrodes_enabled: electrodes,
        electrode_thickness: 0.4,
        cut_after_fuse: true,
        ..BrepParams::default()
    };
    let t0 = std::time::Instant::now();
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8");
    eprintln!(
        "[{name}] {} toolpaths → {} bytes in {} ms",
        tps.len(),
        step.len(),
        t0.elapsed().as_millis()
    );
    if let Ok(dir) = std::env::var("CADCORE_STEP_OUT") {
        std::fs::write(format!("{dir}/{name}.step"), &step).expect("write file");
    }
    step
}

fn check(name: &str, step: &str, solids_expected: usize) {
    let v = manifold_violations(step);
    assert!(v.is_empty(), "[{name}] {} manifold violations e.g. {:?}", v.len(), &v[..v.len().min(6)]);
    let solids = step.matches("MANIFOLD_SOLID_BREP").count();
    assert_eq!(solids, solids_expected, "[{name}] solids");
    lines_reference_vectors(name, step);
}

/// Every `LINE` must reference a `VECTOR`, never a bare `DIRECTION` — the
/// latter is malformed AP214 and OpenCASCADE-based readers access-violate on
/// it (it used to hide in the sharp electrode box).
fn lines_reference_vectors(name: &str, step: &str) {
    use std::collections::HashMap;
    let mut kind: HashMap<&str, &str> = HashMap::new();
    for l in step.lines() {
        if let Some((id, rest)) = l.split_once(" = ") {
            let k = rest.split('(').next().unwrap_or("");
            kind.insert(id.trim(), k);
        }
    }
    for l in step.lines() {
        let Some((_, rest)) = l.split_once(" = LINE(") else { continue };
        let dir = rest.trim_end_matches(");").rsplit(',').next().unwrap_or("").trim();
        assert_eq!(kind.get(dir).copied(), Some("VECTOR"), "[{name}] LINE references {dir} = {:?}: {l}", kind.get(dir));
    }
}

#[test]
fn grid_6mm_4_layers_cut_with_electrodes() {
    let sp = params(ScaffoldPattern::Orthogonal, 6.0, 4);
    let step = export("grid_6mm_4l", &sp, true, true);
    check("grid", &step, 3);
}

#[test]
fn diamond_6mm_4_layers_cut_with_electrodes() {
    let sp = params(ScaffoldPattern::Diamond, 6.0, 4);
    let step = export("diamond_6mm_4l", &sp, true, true);
    check("diamond", &step, 3);
}

#[test]
fn honeycomb_6mm_4_layers_cut_with_electrodes() {
    let mut sp = params(ScaffoldPattern::Honeycomb, 6.0, 4);
    sp.filament_spacing = 1.5;
    let step = export("honeycomb_6mm_4l", &sp, true, true);
    check("honeycomb", &step, 3);
}

/// A specimen-sized grid (10 × 10 mm, 8 layers) — timing and robustness.
#[test]
fn grid_10mm_8_layers_cut_with_electrodes() {
    let sp = params(ScaffoldPattern::Orthogonal, 10.0, 8);
    let step = export("grid_10mm_8l", &sp, true, true);
    check("grid10", &step, 3);
}

/// A real specimen: 15 × 15 mm, 12 layers (the size of the paper-1 lattices).
/// Heavy — run on demand: `cargo test --release -p brep --test
/// universal_patterns grid_15mm -- --ignored --nocapture`.
#[test]
#[ignore = "specimen-sized timing run"]
fn grid_15mm_12_layers_cut_with_electrodes() {
    let sp = params(ScaffoldPattern::Orthogonal, 15.0, 12);
    let step = export("grid_15mm_12l", &sp, true, true);
    check("grid15", &step, 3);
}
