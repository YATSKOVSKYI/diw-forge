//! Filament centrelines of a scaffold, as the native fuse sees them (straight legs + elbow arcs, in
//! print order), plus the trim planes — JSON for animation tools (the release video in Blender).
//!
//! BENCH_PARAMS=<structure json> cargo run --release -p brep --example dump_centerlines -- <out.json>

use brep::{extract_toolpaths, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

use cadcore::union::{fuse_and_trim, FuseOptions};

fn main() {
    let out = std::env::args().nth(1).unwrap_or_else(|| "centerlines.json".into());
    let path = std::env::var("BENCH_PARAMS").expect("BENCH_PARAMS=<structure json>");
    let sp: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(&path).expect("params")).expect("json");
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        simplify_eps: 0.005,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        trim_enabled: true,
        cut_after_fuse: true,
        trim_offset: sp.trim_offset as f64,
        trim_side: Some("both".into()),
        fuse_layers: true,
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
    let lat = brep::scaffold_lattice(&tps, &bp).expect("native filaments");
    // one STEP per filament, each built by the kernel's native sweep (the solids the union starts from)
    std::fs::create_dir_all(&out).unwrap();
    for (k, f) in lat.filaments.iter().enumerate() {
        let one = fuse_and_trim(std::slice::from_ref(f), &FuseOptions::default(), &[], 1.0e-6);
        std::fs::write(format!("{out}/fil{k:03}.step"), cadcore::brep_to_step(&one.brep).expect("step")).unwrap();
    }
    println!("{} filaments -> {out}", lat.filaments.len());
}
