//! Audit every corner of a generated layer: turn angle, the segments that meet
//! there, and what `round_corners` can actually fit into it.
//!
//! A corner that ends up with no arc — or with one clamped to a hair — is where
//! a CAD import tears: the sweep has to close a sharp reversal or a degenerate
//! elbow.
//!
//! ```text
//! cargo run -p scaffold-gen --example corner_audit
//! ```

use scaffold_gen::{
    build_p_shape_toolpaths, EdgeFit, PShapeScaffoldParams, ScaffoldPattern,
};

/// Mirror of the clamp inside `round_corners`.
const ARC_CLAMP: f32 = 0.45;

fn audit(name: &str, p: &PShapeScaffoldParams) {
    // Raw corners: the same paths without the arc substitution.
    let mut sharp = *p;
    sharp.line_path_radius = 0.0;
    let paths = build_p_shape_toolpaths(&sharp);
    let r = p.line_path_radius;

    let mut total = 0usize;
    let (mut reversal, mut collinear, mut starved, mut ok) = (0usize, 0usize, 0usize, 0usize);
    let mut worst: Vec<(f32, f32, f32, f32)> = Vec::new(); // (turn°, in, out, built r)

    for tp in &paths {
        let q = &tp.points;
        for i in 1..q.len().saturating_sub(1) {
            let (a, c, b) = (q[i - 1], q[i], q[i + 1]);
            let (ix, iy) = (c[0] - a[0], c[1] - a[1]);
            let (ox, oy) = (b[0] - c[0], b[1] - c[1]);
            let (il, ol) = ((ix * ix + iy * iy).sqrt(), (ox * ox + oy * oy).sqrt());
            if il < 1e-6 || ol < 1e-6 { continue; }
            total += 1;

            let dot = ((ix / il) * (ox / ol) + (iy / il) * (oy / ol)).clamp(-1.0, 1.0);
            let turn = dot.acos().to_degrees();
            if dot > 0.999 { collinear += 1; continue; }
            if dot < -0.999 {
                reversal += 1;
                worst.push((turn, il, ol, 0.0));
                continue;
            }
            let tan_half = ((1.0 - dot) / (1.0 + dot)).sqrt();
            let t = (r * tan_half).min(il * ARC_CLAMP).min(ol * ARC_CLAMP);
            let built = t / tan_half;                     // radius actually built
            // Same rule the generator applies: an arc tighter than the tube's own
            // radius would sweep a self-intersecting elbow, so it is left sharp.
            if built < p.filament_diameter * 0.5 {
                starved += 1;
                worst.push((turn, il, ol, built));
            } else {
                ok += 1;
            }
        }
    }
    worst.sort_by(|x, y| x.3.partial_cmp(&y.3).unwrap());
    worst.dedup_by(|x, y| (x.0 - y.0).abs() < 0.5 && (x.1 - y.1).abs() < 1e-3 && (x.3 - y.3).abs() < 1e-4);

    println!("── {name}  (Rₚ = {r} mm)");
    println!("   corners {total}: {ok} rounded · {starved} left sharp · {reversal} reversals · {collinear} straight");
    for (turn, il, ol, built) in worst.iter().take(8) {
        let tag = if *built == 0.0 {
            "REVERSAL — no arc at all".to_string()
        } else {
            format!("arc would be r {built:.3} < tube radius {:.3} — kept sharp", p.filament_diameter * 0.5)
        };
        println!("     turn {turn:6.1}°  segments {il:6.3} / {ol:6.3} mm  → built r {built:.4} mm   {tag}");
    }
    println!();
}

/// Segments that point along no filament family — each becomes a stray face.
fn strays(name: &str, p: &PShapeScaffoldParams, families: &[f32]) {
    let mut sharp = *p;
    sharp.line_path_radius = 0.0;
    println!("── {name}: segments off every family axis");
    let mut n = 0;
    for tp in build_p_shape_toolpaths(&sharp) {
        for q in tp.points.windows(2) {
            let (dx, dy) = (q[1][0] - q[0][0], q[1][1] - q[0][1]);
            let len = (dx * dx + dy * dy).sqrt();
            if len < 1e-9 { continue; }
            let a = dy.atan2(dx).to_degrees().rem_euclid(180.0);
            if families.iter().any(|f| (a - f).abs() < 1.0 || (a - f).abs() > 179.0) { continue; }
            n += 1;
            if n <= 6 {
                println!("     layer {:2}  {:7.3} mm at {:6.2}°   ({:.3},{:.3}) → ({:.3},{:.3})",
                         tp.layer_index, len, a, q[0][0], q[0][1], q[1][0], q[1][1]);
            }
        }
    }
    println!("     total {n}
");
}

/// Points per layer with and without the arc substitution: a rounded corner adds
/// a whole arc's worth of samples, so a layer that gains none was never rounded.
fn per_layer(name: &str, p: &PShapeScaffoldParams) {
    let mut sharp = *p;
    sharp.line_path_radius = 0.0;
    let a = build_p_shape_toolpaths(&sharp);
    let b = build_p_shape_toolpaths(p);
    println!("── {name}: points per layer (sharp → rounded)");
    for (x, y) in a.iter().zip(b.iter()) {
        let gained = y.points.len() as i64 - x.points.len() as i64;
        println!("     layer {:2}  {:4} → {:5}   (+{gained})   {}",
                 x.layer_index, x.points.len(), y.points.len(),
                 if gained == 0 { "NOT ROUNDED" } else { "" });
    }
    println!();
}

fn main() {
    let base = PShapeScaffoldParams {
        structure_length: 15.55,
        structure_width:  15.55,
        filament_diameter: 0.55,
        layer_spacing:     0.50,
        layer_count:       12,
        line_path_radius:  0.50,
        edge_fit:          EdgeFit::Flush,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };

    audit("diamond-grid", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        filament_spacing: 1.515, u_shape_width: 1.515,
        diamond_angle_1: 45.0, diamond_angle_2: 135.0,
        ..base
    });
    // The parameter set recovered from the user's Grid-Diamand.step, which tears
    // at two box corners on every 135° layer.
    audit("diamond — reported STEP (14.06 × 13.94, hℓ 0.37)", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06,
        structure_width:  13.94,
        layer_spacing:    0.37,
        filament_spacing: 1.4385, u_shape_width: 1.4385,
        diamond_angle_1: 45.0, diamond_angle_2: 135.0,
        ..base
    });
    per_layer("diamond — reported STEP", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06, structure_width: 13.94, layer_spacing: 0.37,
        filament_spacing: 1.4385, u_shape_width: 1.4385,
        diamond_angle_1: 45.0, diamond_angle_2: 135.0,
        ..base
    });

    strays("diamond — reported STEP", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06,
        structure_width:  13.94,
        layer_spacing:    0.37,
        filament_spacing: 1.4385, u_shape_width: 1.4385,
        diamond_angle_1: 45.0, diamond_angle_2: 135.0,
        ..base
    }, &[0.0, 45.0, 90.0, 135.0]);

    audit("orthogonal-grid", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        filament_spacing: 1.50, u_shape_width: 1.50,
        ..base
    });
    audit("honeycomb", &PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        filament_spacing: 1.80, u_shape_width: 1.80,
        honeycomb_wall_length: 1.2, honeycomb_cell_angle: 120.0,
        line_path_radius: 0.45,
        ..base
    });
}
