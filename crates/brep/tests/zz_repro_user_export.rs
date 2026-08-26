//! Diagnostic: which export settings reproduce the user's Grid-Diamand.step
//! (14 solids, 330 cylinders, 144 elbows, 174 ellipse edges).
//!
//! Run: cargo test -p brep --test zz_repro_user_export -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn sp() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06,
        structure_width: 13.94,
        filament_diameter: 0.55,
        filament_spacing: 1.4385,
        u_shape_width: 1.4385,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        layer_spacing: 0.37,
        layer_count: 12,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    }
}

fn run_rp(rp: f32) {
    let mut p = sp();
    p.line_path_radius = rp;
    let Ok(parse) = generate_p_shape_scaffold(&p) else { println!("Rp {rp:5.2}   invalid"); return; };
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: p.filament_diameter as f64 * 0.5,
        line_path_radius: rp as f64,
        structure_length: p.structure_length as f64,
        structure_width: p.structure_width as f64,
        electrodes_enabled: true,
        electrode_thickness: 0.3,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    if write_brep_step(&mut buf, &tps, &bp, &progress).is_err() { println!("Rp {rp}: ERROR"); return; }
    let s = String::from_utf8_lossy(&buf);
    println!(
        "Rp {rp:5.2}   solids {:3}  cyl {:4}  elbows {:4}  ELLIPSES {:4}",
        s.matches("MANIFOLD_SOLID_BREP").count(),
        s.matches("CYLINDRICAL_SURFACE").count(),
        s.matches("B_SPLINE_SURFACE_WITH_KNOTS").count(),
        s.matches("ELLIPSE(").count(),
    );
}

#[test]
#[ignore = "diagnostic"]
fn sweep_line_path_radius() {
    println!("target (user's file):  solids  14  cyl  330  elbows  144  ELLIPSES  174
");
    for rp in [0.0f32, 0.29, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.70] {
        run_rp(rp);
    }
}

fn run(label: &str, mutate: impl FnOnce(&mut BrepParams)) {
    let p = sp();
    let parse = generate_p_shape_scaffold(&p).expect("gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let mut bp = BrepParams {
        radius: p.filament_diameter as f64 * 0.5,
        line_path_radius: p.line_path_radius as f64,
        structure_length: p.structure_length as f64,
        structure_width: p.structure_width as f64,
        ..BrepParams::default()
    };
    mutate(&mut bp);
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    if let Err(e) = write_brep_step(&mut buf, &tps, &bp, &progress) {
        println!("{label:34} ERROR {e}");
        return;
    }
    let s = String::from_utf8_lossy(&buf);
    println!(
        "{label:34} solids {:3}  cyl {:4}  elbows {:4}  ELLIPSES {:4}",
        s.matches("MANIFOLD_SOLID_BREP").count(),
        s.matches("CYLINDRICAL_SURFACE").count(),
        s.matches("B_SPLINE_SURFACE_WITH_KNOTS").count(),
        s.matches("ELLIPSE(").count(),
    );
}

#[test]
#[ignore = "diagnostic"]
fn which_settings_reproduce_the_report() {
    println!("target (user's file):              solids  14  cyl  330  elbows  144  ELLIPSES  174\n");
    run("default (as my example)", |_| {});
    run("imported_mode = true", |b| b.imported_mode = true);
    run("fuse_layers = true", |b| b.fuse_layers = true);
    run("simplify_eps = 0.005", |b| b.simplify_eps = 0.005);
    run("fuzzy 0.002 + simplify 0.005", |b| {
        b.simplify_eps = 0.005;
        b.fuzzy_tolerance = 0.002;
    });
    run("electrodes on", |b| {
        b.electrodes_enabled = true;
        b.electrode_thickness = 0.3;
    });
    run("app-like: simplify+electrodes", |b| {
        b.simplify_eps = 0.005;
        b.fuzzy_tolerance = 0.002;
        b.electrodes_enabled = true;
        b.electrode_thickness = 0.3;
    });
}
