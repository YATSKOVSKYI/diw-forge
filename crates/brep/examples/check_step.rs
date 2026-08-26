//! Tell in one shot whether an exported STEP has its corners rounded.
//!
//! ```text
//! cargo run -p brep --example check_step -- path/to/file.step
//! ```
//!
//! A filleted corner shows up as a spline patch (the writer emits torus elbows
//! as exact rational patches); a mitred one leaves an `ELLIPSE` edge, which is a
//! cylinder cut by an angled plane.  So: elbows > 0 and ellipses == 0 is a good
//! export; ellipses > 0 means some layer fell back to sharp corners.

use std::collections::HashMap;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).ok_or("usage: check_step <file.step>")?;
    let text = std::fs::read_to_string(&path)?;

    let solids = text.matches("MANIFOLD_SOLID_BREP").count();
    let faces = text.matches("ADVANCED_FACE").count();
    let elbows = text.matches("B_SPLINE_SURFACE_WITH_KNOTS").count();
    let ellipses = text.matches("ELLIPSE(").count();
    let cylinders = text.matches("CYLINDRICAL_SURFACE").count();

    println!("{path}");
    println!("  solids {solids}   faces {faces}   cylinders {cylinders}");
    println!("  rounded corners (spline elbows): {elbows}");
    println!("  mitred corners  (ellipse edges): {ellipses}");

    // Per-layer: every entity carrying points, bucketed by its mean Z.
    let mut points: HashMap<u64, f64> = HashMap::new();
    for line in text.split(';') {
        let Some(rest) = line.trim_start().strip_prefix('#') else { continue };
        let Some((id, body)) = rest.split_once('=') else { continue };
        let Ok(id) = id.trim().parse::<u64>() else { continue };
        if !body.trim_start().starts_with("CARTESIAN_POINT") { continue; }
        let nums: Vec<f64> = body
            .split(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == 'E' || c == '+'))
            .filter(|t| !t.is_empty())
            .filter_map(|t| t.parse().ok())
            .collect();
        if nums.len() >= 3 { points.insert(id, nums[nums.len() - 1]); }
    }
    let mut per_layer: HashMap<i64, (usize, usize)> = HashMap::new();
    for line in text.split(';') {
        let body = line.trim_start();
        let is_elbow = body.contains("B_SPLINE_SURFACE_WITH_KNOTS");
        let is_cyl = body.contains("= CYLINDRICAL_SURFACE") || body.contains("=CYLINDRICAL_SURFACE");
        if !is_elbow && !is_cyl { continue; }
        let zs: Vec<f64> = body
            .split('#')
            .skip(1)
            .filter_map(|t| t.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok())
            .filter_map(|id: u64| points.get(&id).copied())
            .collect();
        if zs.is_empty() { continue; }
        let z = zs.iter().sum::<f64>() / zs.len() as f64;
        let key = (z * 20.0).round() as i64; // 0.05 mm buckets
        let slot = per_layer.entry(key).or_insert((0, 0));
        if is_elbow { slot.1 += 1 } else { slot.0 += 1 }
    }
    let mut layers: Vec<_> = per_layer.into_iter().filter(|(_, (c, e))| *c + *e > 4).collect();
    layers.sort_by_key(|(k, _)| *k);
    if !layers.is_empty() {
        println!("\n     Z    cylinders   elbows");
        for (k, (c, e)) in &layers {
            let flag = if *e == 0 { "   ← NO ROUNDING" } else { "" };
            println!("  {:6.2} {:10} {:8}{flag}", *k as f64 / 20.0, c, e);
        }
    }

    println!(
        "\n  verdict: {}",
        if ellipses == 0 && elbows > 0 { "OK — every corner is rounded" } else { "BROKEN — some corners are mitred" },
    );
    Ok(())
}
