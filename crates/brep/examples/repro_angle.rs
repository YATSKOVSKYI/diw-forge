//! Fuse (and optionally trim) a diamond lattice at an arbitrary filament angle.
//!
//! cargo run --release -p brep --example repro_angle -- <out.step> <angle> [layers] [L] [W] [hl] [pitch] [rpath] [trim 0/1]

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let mut a = std::env::args().skip(1);
    let out = a.next().expect("out.step");
    let mut f = |d: f64| a.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(d);
    let angle = f(25.0);
    let layers = f(12.0) as u32;
    let l = f(14.06);
    let w = f(13.94);
    let hl = f(0.37);
    let pitch = f(1.4383838);
    let rpath = f(0.29);
    let trim = f(0.0) > 0.5;
    // placement: the whole toolpath moved by (dx, dy), as a corner placement does
    let (dx, dy) = (f(0.0), f(0.0));

    let sp = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: l as f32,
        structure_width: w as f32,
        filament_diameter: 0.55,
        filament_spacing: pitch as f32,
        u_shape_width: pitch as f32,
        diamond_angle_1: angle as f32,
        diamond_angle_2: 180.0 - angle as f32,
        layer_spacing: hl as f32,
        layer_count: layers,
        line_path_radius: rpath as f32,
        alternate_layer_rotation: true,
        edge_fit: scaffold_gen::EdgeFit::Flush,
        clean_layer_start: true,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let mut tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    for tp in &mut tps {
        for p in &mut tp.points {
            p[0] += dx;
            p[1] += dy;
        }
    }
    let bp = BrepParams {
        radius: 0.275,
        line_path_radius: rpath,
        fuse_layers: true,
        imported_fuse_band_mm: 0.0,
        structure_length: l,
        structure_width: w,
        structure_origin: [dx, dy],
        layer_spacing: hl,
        trim_enabled: trim,
        trim_offset: 0.275,
        trim_side: Some(std::env::var("TRIM_SIDE").unwrap_or_else(|_| "both_x".into())),
        electrodes_enabled: trim,
        electrode_thickness: 0.275,
        electrode_axis: "x".into(),
        electrode_sides: "both".into(),
        electrode_margin: 0.002,
        electrode_gap: -0.275,
        electrode_width: w,
        electrode_height: (layers as f64 - 1.0) * hl + 0.55,
        cut_after_fuse: true,
        ..BrepParams::default()
    };
    let t0 = std::time::Instant::now();
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    eprintln!("[repro] angle {angle}: {} toolpaths → {} bytes, {} solids, {} ms", tps.len(), buf.len(),
        String::from_utf8_lossy(&buf).matches("MANIFOLD_SOLID_BREP").count(), t0.elapsed().as_millis());
    std::fs::write(&out, &buf).expect("write file");
}
