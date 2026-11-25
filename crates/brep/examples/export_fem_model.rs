//! Export the FEM model of one structure exactly as the Export tab does it —
//! fused lattice, both terminals cut at `trim_offset` through the axes of the
//! outermost filaments, silver plates on the cut faces — from the structure's
//! own parameters (the `scaffold` object of a `.scaffoldproj`).
//!
//! The part is left where the generator builds it (its envelope box starts at
//! the origin), so the plates occupy [0, d/2] and [L − d/2, L] along the
//! current.  `IMPRINT=1` imprints the lattice's cut faces onto the plates.
//! `GAP` overrides the plate stand-off (`electrode_gap`, mm; 0 =
//! flush on the cut faces).
//!
//! ```text
//! BENCH_PARAMS=<structure.json> cargo run --release -p brep --example export_fem_model -- <out.step>
//! ```

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let out = std::env::args().nth(1).expect("out.step");
    let path = std::env::var("BENCH_PARAMS").expect("BENCH_PARAMS=<structure json>");
    let sp: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(&path).expect("params")).expect("json");
    let raw: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let s = |k: &str, d: &str| raw.get(k).and_then(|v| v.as_str()).unwrap_or(d).to_string();
    let f = |k: &str, d: f64| raw.get(k).and_then(|v| v.as_f64()).unwrap_or(d);
    let gap = std::env::var("GAP").ok().and_then(|v| v.parse().ok()).unwrap_or_else(|| f("electrode_gap", 0.0));
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.005, 0, None);
    let axis = s("electrode_axis", "x");
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        simplify_eps: 0.005,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        structure_origin: [0.0, 0.0],
        layer_spacing: sp.layer_spacing as f64,
        fuse_layers: true,
        cut_after_fuse: true,
        trim_enabled: true,
        trim_offset: sp.trim_offset as f64,
        trim_side: Some(if axis == "x" { "both_x".into() } else { "both".into() }),
        electrodes_enabled: true,
        electrode_thickness: f("electrode_thickness", 0.275),
        electrode_width: f("electrode_width", 0.0),
        electrode_height: f("electrode_height", 0.0),
        electrode_axis: axis,
        electrode_sides: s("electrode_sides", "both"),
        electrode_margin: f("electrode_margin", 0.0),
        electrode_align_width: s("electrode_align_width", "center"),
        electrode_align_height: s("electrode_align_height", "center"),
        electrode_gap: gap,
        electrode_imprint: std::env::var("IMPRINT").is_ok_and(|v| v != "0"),
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let stats = write_brep_step(&mut buf, &tps, &bp, &AtomicUsize::new(0)).expect("write step");
    std::fs::write(&out, &buf).expect("write file");
    eprintln!(
        "[export_fem_model] {out}: {} solids, {} open edges, gap {gap}, {} contact patches ({:.4} mm²)",
        stats.solids, stats.manifold_violations, stats.contact_patches, stats.contact_area
    );
}
