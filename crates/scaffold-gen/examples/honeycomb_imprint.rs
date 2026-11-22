//! Export the honeycomb reference structure as G-code, for comparison against
//! the imprint it was reverse-engineered from (`examples/gcode/honeycomb-1.0.gcode` in the
//! repository root — the structure that was printed and solved in Maxwell).
//!
//! ```text
//! cargo run -p scaffold-gen --example honeycomb_imprint -- out.gcode
//! ```
//!
//! Prints the cell layout it built so the numbers can be read off without a
//! G-code viewer, then writes the file (default `honeycomb_imprint.gcode`).

use scaffold_gen::{
    compute_layout, generate_scaffold_gcode, EdgeFit, PShapeScaffoldParams, ScaffoldPattern,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out = std::env::args().nth(1).unwrap_or_else(|| "honeycomb_imprint.gcode".into());

    // The reference lattice: regular hexagon, ℓ = 1 mm wall, 0.55 mm filament
    // (the slicer's own wall width — the 0.5 in the profile header is the skirt),
    // hₚ = 1.5 mm row pitch, 12 layers at 0.55 mm.  Centre lines are inset half a
    // diameter, so the reference's 15.526 × 14.004 mm of trace is entered as
    // 16.08 × 14.55 mm of structure.
    let params = PShapeScaffoldParams {
        pattern:               ScaffoldPattern::Honeycomb,
        structure_length:      16.08,
        structure_width:       14.55,
        filament_diameter:     0.55,
        filament_spacing:      1.5,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle:  120.0,
        layer_spacing:         0.55,
        layer_count:           12,
        edge_fit:              EdgeFit::Flush,
        line_path_radius:      0.0,
        ..PShapeScaffoldParams::default()
    };
    params.validate()?;

    let layout = compute_layout(&params);
    let hc = layout.honeycomb.expect("honeycomb pattern reports a cell layout");
    println!("θc {:.1}° (crossing)   wall {:.1}°   ℓ {:.3} mm   h {:.3} mm   hₚ {:.3} mm",
             hc.crossing_angle, hc.wall_angle,
             params.honeycomb_wall_length, hc.bond_length, hc.row_pitch);
    println!("cell {:.3} × {:.3} mm   pore {:.3} mm²",
             hc.cell_pitch_x, hc.cell_pitch_y, hc.pore_area);
    println!("{} rows   {} bonds per gap   {} whole cells",
             hc.rows, hc.bond_columns, hc.cells);
    println!("layer length: zigzag {:.1} mm   bond {:.1} mm   (reference: 177.5 / 177.4)",
             hc.zig_layer_length, hc.bond_layer_length);
    println!("height {:.2} mm", layout.total_height);

    // Totals, so the sheet carries what the app's Mass & Geometry panel shows.
    let zig_layers = (params.layer_count + 1) / 2;
    let total_len = zig_layers as f32 * hc.zig_layer_length
                  + (params.layer_count - zig_layers) as f32 * hc.bond_layer_length;
    let r = params.filament_diameter * 0.5;
    let vol_cm3 = std::f32::consts::PI * r * r * total_len / 1000.0;
    println!("path {:.0} mm   volume {:.3} cm³   mass @1.8 g/cm³ {:.3} g   \
              surface {:.2} cm²",
             total_len, vol_cm3, vol_cm3 * 1.8,
             std::f32::consts::PI * params.filament_diameter * total_len / 100.0);

    std::fs::write(&out, generate_scaffold_gcode(&params)?)?;
    println!("wrote {out}");

    // Reference table for the `scaffoldMetrics.ts` mirror: these are the lengths
    // the generator actually builds, so `honeycombLayerLengths` has to reproduce
    // them.  Columns: α, ℓ, hₚ, Rₚ, rows, cells, zigzag layer, bond layer.
    println!("\nmirror check (α, ℓ, hp, Rp) -> rows cells zig bond");
    for (alpha, wall, pitch, radius) in [
        (120.0, 1.0, 1.5, 0.0),
        (120.0, 1.0, 1.5, 0.4),
        (90.0,  0.8, 1.4, 0.0),
        (90.0,  0.8, 1.4, 0.3),
        (140.0, 1.2, 1.2, 0.2),
    ] {
        let mut q = params;
        q.honeycomb_cell_angle  = alpha;
        q.honeycomb_wall_length = wall;
        q.filament_spacing      = pitch;
        q.line_path_radius      = radius;
        if let Err(e) = q.validate() {
            println!("({alpha}, {wall}, {pitch}, {radius}) invalid: {e}");
            continue;
        }
        let hc = compute_layout(&q).honeycomb.expect("cell layout");
        println!("({alpha:5.1}, {wall:.2}, {pitch:.2}, {radius:.2}) -> {:2} {:3} {:8.3} {:8.3}",
                 hc.rows, hc.cells, hc.zig_layer_length, hc.bond_layer_length);
    }
    Ok(())
}
