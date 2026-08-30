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
        // Any parameter set, straight from the UI numbers:
        //   PATTERN=diamond L=13.5 W=13.94 D=0.55 HP=1.4383838 HL=0.37 N=12         //   RP=0.29 A1=45 A2=125 cargo run -p brep --example export_step -- env out.step
        "env" => {
            let f = |k: &str, d: f32| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
            let pat = std::env::var("PATTERN").unwrap_or_else(|_| "diamond".into());
            let hp = f("HP", 1.4383838);
            PShapeScaffoldParams {
                pattern: match pat.as_str() {
                    "orthogonal" => ScaffoldPattern::Orthogonal,
                    "honeycomb" => ScaffoldPattern::Honeycomb,
                    _ => ScaffoldPattern::Diamond,
                },
                structure_length: f("L", 14.06),
                structure_width: f("W", 13.94),
                filament_diameter: f("D", 0.55),
                filament_spacing: hp,
                u_shape_width: hp,
                diamond_angle_1: f("A1", 45.0),
                diamond_angle_2: f("A2", 135.0),
                honeycomb_wall_length: f("WALL", 1.2),
                honeycomb_cell_angle: f("ALPHA", 120.0),
                layer_spacing: f("HL", 0.37),
                layer_count: f("N", 12.0) as u32,
                line_path_radius: f("RP", 0.29),
                ..base
            }
        }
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
