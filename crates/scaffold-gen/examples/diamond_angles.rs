//! What a pair of diamond layer angles actually builds: the two filament
//! families, the crossing angle between adjacent layers, the built pitch, and
//! whether every corner still takes a fillet.
//!
//! ```text
//! cargo run -p scaffold-gen --example diamond_angles -- 45 135  45 155  45 105
//! ```
//!
//! The box defaults to the fired-specimen size; override it for the CAD one:
//!
//! ```text
//! BOX_L=15.55 BOX_W=15.55 HP=1.515 cargo run -p scaffold-gen --example diamond_angles -- 45 145
//! ```
//!
//! Whether a pair is clean depends on the box and the pitch as much as on the
//! angles — a line that lands a hair from a box corner leaves a stub too short
//! for any fillet — so check every candidate at the size you will actually
//! build.

use scaffold_gen::{build_p_shape_toolpaths, EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn base() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: std::env::var("BOX_L").ok().and_then(|v| v.parse().ok()).unwrap_or(14.06),
        structure_width: std::env::var("BOX_W").ok().and_then(|v| v.parse().ok()).unwrap_or(13.94),
        filament_diameter: 0.55,
        filament_spacing: std::env::var("HP").ok().and_then(|v| v.parse().ok()).unwrap_or(1.4383838),
        u_shape_width: std::env::var("HP").ok().and_then(|v| v.parse().ok()).unwrap_or(1.4383838),
        layer_spacing: 0.37,
        layer_count: 12,
        line_path_radius: 0.29,
        edge_fit: EdgeFit::Flush,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    }
}

/// Acute angle between two in-plane directions, degrees.
fn crossing(a1: f32, a2: f32) -> f32 {
    let d = (a2 - a1).rem_euclid(180.0);
    if d > 90.0 { 180.0 - d } else { d }
}

fn report(a1: f32, a2: f32) {
    let mut p = base();
    p.diamond_angle_1 = a1;
    p.diamond_angle_2 = a2;
    if let Err(e) = p.validate() {
        println!("{a1:5.0}° / {a2:5.0}° — invalid: {e}");
        return;
    }
    let paths = build_p_shape_toolpaths(&p);

    // Direction families per layer parity, weighted by length.
    let family = |layer_parity: u32| -> Vec<(i32, f32)> {
        let mut acc: std::collections::BTreeMap<i32, f32> = Default::default();
        for tp in paths.iter().filter(|t| t.layer_index % 2 == layer_parity) {
            for q in tp.points.windows(2) {
                let (dx, dy) = (q[1][0] - q[0][0], q[1][1] - q[0][1]);
                let len = (dx * dx + dy * dy).sqrt();
                if len < 0.4 { continue; }             // skip arc chords
                let a = dy.atan2(dx).to_degrees().rem_euclid(180.0);
                *acc.entry(a.round() as i32).or_default() += len;
            }
        }
        let mut v: Vec<_> = acc.into_iter().collect();
        v.sort_by(|x, y| y.1.partial_cmp(&x.1).unwrap());
        v.truncate(3);
        v
    };

    // Corner health: an arc tighter than the tube is left sharp by the generator.
    let mut sharp = p;
    sharp.line_path_radius = 0.0;
    let raw = build_p_shape_toolpaths(&sharp);
    let (mut total, mut starved) = (0usize, 0usize);
    for tp in &raw {
        for i in 1..tp.points.len().saturating_sub(1) {
            let (a, c, b) = (tp.points[i - 1], tp.points[i], tp.points[i + 1]);
            let (ix, iy) = (c[0] - a[0], c[1] - a[1]);
            let (ox, oy) = (b[0] - c[0], b[1] - c[1]);
            let (il, ol) = ((ix * ix + iy * iy).sqrt(), (ox * ox + oy * oy).sqrt());
            if il < 1e-6 || ol < 1e-6 { continue; }
            let dot = ((ix / il) * (ox / ol) + (iy / il) * (oy / ol)).clamp(-1.0, 1.0);
            if dot > 0.999 { continue; }
            total += 1;
            let tan_half = ((1.0 - dot) / (1.0 + dot)).sqrt();
            let t = (p.line_path_radius * tan_half).min(il * 0.45).min(ol * 0.45);
            if t / tan_half < p.filament_diameter * 0.5 { starved += 1; }
        }
    }

    let f0 = family(0);
    let f1 = family(1);
    println!("{a1:5.0}° / {a2:5.0}°   θc (crossing) = {:.0}°", crossing(a1, a2));
    println!("      even layers: {:?}", f0.iter().map(|(a, l)| (*a, (l * 10.0).round() / 10.0)).collect::<Vec<_>>());
    println!("      odd  layers: {:?}", f1.iter().map(|(a, l)| (*a, (l * 10.0).round() / 10.0)).collect::<Vec<_>>());
    println!("      corners {total}, of which too tight to fillet: {starved}\n");
}

fn main() {
    let args: Vec<f32> = std::env::args().skip(1).filter_map(|a| a.parse().ok()).collect();
    if args.len() >= 2 {
        for pair in args.chunks(2) {
            if pair.len() == 2 { report(pair[0], pair[1]); }
        }
    } else {
        for (a, b) in [(45.0, 135.0), (45.0, 155.0), (45.0, 105.0), (45.0, 115.0)] {
            report(a, b);
        }
    }
}
