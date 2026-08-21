//! Honeycomb through the B-Rep pipeline: sweep the reference lattice and write
//! STEP, unfused and fused, for external validity checks.
//!
//! The honeycomb brings wall crossings the grid never produces — 30° stacks and
//! the bond's T-junction onto a row — so the sweep is worth exercising on its
//! own before the geometry is trusted in a solver.
//!
//! Run: cargo test -p brep --test gen_honeycomb -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

/// The reference structure, entered in this generator's convention.
fn honeycomb_params(fuse: bool, layers: u32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        structure_length: 16.08,
        structure_width: 14.55,
        filament_diameter: 0.55,
        filament_spacing: 1.5,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        layer_spacing: 0.55,
        layer_count: layers,
        line_path_radius: 0.5,
        fuse_layers: fuse,
        ..PShapeScaffoldParams::default()
    }
}

fn build(sp: &PShapeScaffoldParams, fuse: bool) -> String {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        fuse_layers: fuse,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    String::from_utf8(buf).expect("utf8")
}

fn report(name: &str, step: &str) {
    println!(
        "{name}: solids={} toruses={} cyls={} planes={} bytes={}",
        step.matches("MANIFOLD_SOLID_BREP").count(),
        step.matches("TOROIDAL_SURFACE").count(),
        step.matches("CYLINDRICAL_SURFACE").count(),
        step.matches("PLANE(").count(),
        step.len(),
    );
    let out = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../repro");
    let _ = std::fs::create_dir_all(&out);
    std::fs::write(out.join(format!("{name}.step")), step).unwrap();
}

/// Every honeycomb path has to sweep into a solid — this is the export the
/// solver consumes, so an empty or truncated STEP here is a hard failure.
#[test]
fn honeycomb_sweeps_to_step_unfused() {
    let sp = honeycomb_params(false, 12);
    let step = build(&sp, false);
    report("honeycomb_16x14.5x12_UNFUSED", &step);

    // 10 zigzag rows per odd layer + 14 staircases per even layer, over 12
    // layers — one solid each, and nothing may silently drop out.
    let solids = step.matches("MANIFOLD_SOLID_BREP").count();
    assert!(solids >= 6 * 10 + 6 * 14, "only {solids} solids came out of the sweep");
    assert!(step.contains("ISO-10303-21"), "STEP header missing");
    assert!(step.trim_end().ends_with("END-ISO-10303-21;"), "STEP truncated");
}

/// Fusing meets the configurations the honeycomb adds: a 30° wall resting on the
/// wall below it, and a bond ending on a row.  Two layers is enough to see both.
#[test]
fn honeycomb_fuses_two_layers() {
    let sp = honeycomb_params(true, 2);
    let step = build(&sp, true);
    report("honeycomb_16x14.5x2_FUSED", &step);
    assert!(step.matches("MANIFOLD_SOLID_BREP").count() >= 1, "fuse produced no solid");
    assert!(step.trim_end().ends_with("END-ISO-10303-21;"), "STEP truncated");
}
