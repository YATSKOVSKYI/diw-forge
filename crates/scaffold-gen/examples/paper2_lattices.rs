//! The three lattices of paper 2 ("Topology-governed effective electrical
//! conductivity of direct ink written graphene/SiC lattices"), as this generator
//! builds them — one sheet per architecture, checked against the numbers the
//! paper publishes.
//!
//! ```text
//! cargo run -p scaffold-gen --example paper2_lattices
//! ```
//!
//! Sources for every entered value:
//!   * Table 1 of the paper — θc, hₚ, L, W, H per architecture.
//!   * Methods — "a 0.55 mm nozzle diameter, 0.5 mm programmed layer height,
//!     and 6 mm s⁻¹", i.e. d = 0.55, hℓ = 0.50, feed 360 mm/min.
//!   * Terminal preparation — δ = 0.275 mm removed from each ±y end for the two
//!     grids; the honeycomb was not trimmed.
//!   * `Paper2_GrapheneSiC_Lattices.scaffoldproj`, the project saved from this
//!     app, which carries the same numbers.

use scaffold_gen::params::TrimSide;
use scaffold_gen::{
    build_p_shape_toolpaths, compute_layout, EdgeFit, PShapeScaffoldParams, ScaffoldPattern,
};

/// Paper 2, Table 4 / §Discussion: terminal-prepared lattice-core volumes (mm³).
const VEFF_PAPER: [(&str, f32); 3] = [
    ("orthogonal-grid", 472.946),
    ("diamond-grid",    467.206),
    ("zigzag-honeycomb", 443.748),
];

fn base() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        filament_diameter: 0.55,   // 0.55 mm nozzle, every paper of the series
        layer_spacing:     0.50,   // programmed layer height
        layer_count:       12,
        edge_fit:          EdgeFit::Flush,
        print_speed:       360.0,  // 6 mm/s
        travel_speed:      720.0,
        trim_offset:       0.275,  // δ — used only when trimming is switched on
        trim_side:         TrimSide::Both,
        ..PShapeScaffoldParams::default()
    }
}

fn orthogonal() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern:          ScaffoldPattern::Orthogonal,
        structure_length: 15.55,
        structure_width:  15.55,
        filament_spacing: 1.50,
        u_shape_width:    1.50,
        line_path_radius: 0.50,
        alternate_layer_rotation: true,
        ..base()
    }
}

fn diamond() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern:          ScaffoldPattern::Diamond,
        structure_length: 15.55,
        structure_width:  15.55,
        // Measured on Grid-for-FEA.stp (the file Maxwell imported): the
        // perpendicular spacing of adjacent parallel diagonals is 1.5152 mm on
        // 10 of 12 gaps.  Table 1 rounds it to 1.51.
        filament_spacing: 1.515,
        u_shape_width:    1.515,
        diamond_angle_1:  45.0,
        diamond_angle_2:  135.0,
        line_path_radius: 0.50,
        alternate_layer_rotation: true,
        ..base()
    }
}

fn honeycomb() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern:          ScaffoldPattern::Honeycomb,
        // Table 1 lists L along the current direction (+y) and W across it; this
        // generator's `structure_length` is the X extent, so the two swap.
        // Leff = L0 + 2·te = 16.11 pins L0 = 15.51 to y.
        structure_length: 15.56,   // paper's W (x)
        structure_width:  15.51,   // paper's L (y, current direction)
        // Read straight off the geometry Maxwell imported
        // (OneDrive/study/MODELS/shienshi/Honey-cumb-test.stp): cylinder radius
        // 0.275, wall families ±60° from the bond axis, half period 1.039 mm.
        // → ℓ = 1.039/cos30 = 1.200 and a row pitch of ℓ·(1+sin30) = 1.800, i.e.
        // a *regular* cell (bond h = 1.200 = ℓ).  Table 1's "hₚ 2.07" is the cell
        // *width* 2a = 2·ℓ·cos30 = 2.078 — for a grid that equals the filament
        // pitch, which is why the same column carries both.
        filament_spacing: 1.80,        // row pitch
        u_shape_width:    1.80,
        honeycomb_wall_length: 1.2,
        honeycomb_cell_angle:  120.0,
        line_path_radius: 0.45,
        ..base()
    }
}

/// Centre-line length the generator actually emits, mm.
fn path_length(p: &PShapeScaffoldParams) -> f32 {
    build_p_shape_toolpaths(p)
        .iter()
        .flat_map(|tp| tp.points.windows(2))
        .map(|q| {
            let (dx, dy, dz) = (q[1][0] - q[0][0], q[1][1] - q[0][1], q[1][2] - q[0][2]);
            (dx * dx + dy * dy + dz * dz).sqrt()
        })
        .sum()
}

fn volume_mm3(p: &PShapeScaffoldParams, len: f32) -> f32 {
    let r = p.filament_diameter * 0.5;
    std::f32::consts::PI * r * r * len
}

fn sheet(name: &str, p: &PShapeScaffoldParams) {
    if let Err(e) = p.validate() {
        println!("{name}: INVALID — {e}\n");
        return;
    }
    let layout = compute_layout(p);
    let h = (p.layer_count.saturating_sub(1) as f32) * p.layer_spacing + p.filament_diameter;

    println!("┌─ {name}");
    println!("│  pattern            {:?}", p.pattern);
    println!("│  L × W              {:.2} × {:.2} mm", p.structure_length, p.structure_width);
    println!("│  d                  {:.3} mm", p.filament_diameter);
    println!("│  hₚ                 {:.3} mm  (built {:.3})",
             p.filament_spacing, layout.y_oriented.effective_pitch);
    println!("│  hℓ × N             {:.2} mm × {}   → H {:.2} mm", p.layer_spacing, p.layer_count, h);
    println!("│  Rₚ                 {:.2} mm", p.line_path_radius);
    match p.pattern {
        ScaffoldPattern::Orthogonal => println!("│  filaments / layer  {} (Y) · {} (X)",
                                                layout.y_oriented.u_count, layout.x_oriented.u_count),
        ScaffoldPattern::Diamond => println!("│  angles             {:.0}° / {:.0}°   lines/layer {} · {}",
                                             p.diamond_angle_1, p.diamond_angle_2,
                                             layout.y_oriented.u_count, layout.x_oriented.u_count),
        ScaffoldPattern::Honeycomb => {
            let hc = layout.honeycomb.expect("cell layout");
            println!("│  ℓ / α              {:.2} mm / {:.0}°   → θc {:.0}° (crossing), wall {:.0}°",
                     p.honeycomb_wall_length, p.honeycomb_cell_angle, hc.crossing_angle, hc.wall_angle);
            println!("│  cell               {:.3} × {:.3} mm   bond h {:.3} mm",
                     hc.cell_pitch_x, hc.cell_pitch_y, hc.bond_length);
            println!("│  rows / cells       {} / {}", hc.rows, hc.cells);
        }
    }

    // Volume, sharp and as-entered, plus the trimmed core the paper reports.
    let sharp = { let mut q = *p; q.line_path_radius = 0.0; q };
    let (l_sharp, l_round) = (path_length(&sharp), path_length(p));
    let paper = VEFF_PAPER.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
    let dev = |v: f32| paper.map(|r| format!("{:+.1}%", 100.0 * (v / r - 1.0))).unwrap_or_default();
    println!("│  path               {:.0} mm sharp · {:.0} mm at Rₚ", l_sharp, l_round);
    println!("│  volume (swept)     {:.1} mm³ sharp {}   {:.1} mm³ at Rₚ {}",
             volume_mm3(p, l_sharp), dev(volume_mm3(p, l_sharp)),
             volume_mm3(p, l_round), dev(volume_mm3(p, l_round)));
    if let Some(r) = paper { println!("│  paper Veff         {r:.3} mm³"); }
    // Trimming removes δ from each ±y end of the *solid* — it flattens the round
    // end caps but takes nothing off the centre line, so a swept-length volume
    // cannot show it.  Worth ~6 mm³ on a grid; the honeycomb was not trimmed.
    println!("└─\n");
}

fn main() {
    println!("Paper 2 lattices — d 0.55 mm, hℓ 0.50 mm, N 12, edge fit flush\n");
    sheet("orthogonal-grid", &orthogonal());
    sheet("diamond-grid", &diamond());
    sheet("zigzag-honeycomb", &honeycomb());
}
