//! Export one of the paper-2 lattices to STEP without going through the app —
//! handy for checking a CAD import after a generator change.
//!
//! ```text
//! cargo run -p brep --example export_step -- diamond out.step
//! ```
//!
//! Cases: `diamond` (the 14.06 × 13.94 set from the reported `Grid-Diamand.step`),
//! `orthogonal`, `honeycomb`.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let case = std::env::args().nth(1).unwrap_or_else(|| "diamond".into());
    let out = std::env::args().nth(2).unwrap_or_else(|| format!("{case}.step"));

    let base = PShapeScaffoldParams {
        filament_diameter: 0.55,
        layer_spacing: 0.37,
        layer_count: 12,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };
    let sp = match case.as_str() {
        "diamond" => PShapeScaffoldParams {
            pattern: ScaffoldPattern::Diamond,
            structure_length: 14.06,
            structure_width: 13.94,
            filament_spacing: 1.4385,
            u_shape_width: 1.4385,
            diamond_angle_1: 45.0,
            diamond_angle_2: 135.0,
            ..base
        },
        "orthogonal" => PShapeScaffoldParams {
            pattern: ScaffoldPattern::Orthogonal,
            structure_length: 15.55,
            structure_width: 15.55,
            filament_spacing: 1.50,
            u_shape_width: 1.50,
            layer_spacing: 0.50,
            ..base
        },
        "honeycomb" => PShapeScaffoldParams {
            pattern: ScaffoldPattern::Honeycomb,
            structure_length: 15.56,
            structure_width: 15.51,
            filament_spacing: 1.80,
            u_shape_width: 1.80,
            honeycomb_wall_length: 1.2,
            honeycomb_cell_angle: 120.0,
            layer_spacing: 0.50,
            line_path_radius: 0.45,
            ..base
        },
        other => return Err(format!("unknown case '{other}'").into()),
    };
    sp.validate()?;

    let parse = generate_p_shape_scaffold(&sp)?;
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress)?;

    println!(
        "{case}: {} solids, {} cylinders, {} spline elbows, {} bytes",
        buf.windows(19).filter(|w| w == b"MANIFOLD_SOLID_BREP").count(),
        buf.windows(19).filter(|w| w == b"CYLINDRICAL_SURFACE").count(),
        buf.windows(15).filter(|w| w == b"B_SPLINE_SURFAC").count(),
        buf.len(),
    );
    std::fs::write(&out, &buf)?;
    println!("wrote {out}");
    Ok(())
}
