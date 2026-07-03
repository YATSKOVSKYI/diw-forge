//! Imported-part mode: a continuous closed-loop G-code trajectory ("extruder
//! goes round in a circle") must export as a watertight, AP214-manifold tube
//! with **no cap faces** at the seam — and only when `imported_mode` is on.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};

mod common;
use common::manifold_violations;

/// Build a multi-layer closed polygon ring as raw G-code (one continuous loop
/// per layer, returning exactly to the start point so it welds closed).
fn ring_gcode(sides: usize, radius: f32, layers: usize, layer_h: f32) -> String {
    use std::f32::consts::TAU;
    let mut s = String::from("G21\nG90\nM82\n");
    let mut e = 0.0_f32;
    for l in 0..layers {
        let z = layer_h * (l as f32 + 1.0);
        s.push_str(&format!("; layer {}, Z = {z}\n", l + 1));
        // Travel to the loop start (no extrusion).
        let x0 = radius;
        let y0 = 0.0;
        s.push_str(&format!("G0 X{x0:.3} Y{y0:.3} Z{z:.3}\n"));
        for k in 1..=sides {
            let a = TAU * (k as f32) / (sides as f32);
            let x = radius * a.cos();
            let y = radius * a.sin();
            e += 0.5;
            s.push_str(&format!("G1 X{x:.3} Y{y:.3} E{e:.4}\n"));
        }
    }
    s
}

fn build_step(gcode: &str, bp: &BrepParams) -> String {
    let parsed = gcode_parser::parse(gcode);
    let tps = extract_toolpaths(&parsed.segments, 0, u32::MAX, 0.0, 0, None);
    assert!(!tps.is_empty(), "no toolpaths extracted from ring g-code");
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, bp, &progress).expect("write step");
    String::from_utf8(buf).expect("utf8 step")
}

fn count(step: &str, needle: &str) -> usize {
    step.matches(needle).count()
}

#[test]
fn imported_mode_welds_closed_loops_without_caps() {
    let gcode = ring_gcode(24, 10.0, 2, 0.6);

    let bp = BrepParams {
        radius: 0.3,
        imported_mode: true,
        ..BrepParams::default()
    };
    let step = build_step(&gcode, &bp);

    let v = manifold_violations(&step);
    assert!(
        v.is_empty(),
        "closed-loop import is not manifold:\n{}",
        v.join("\n")
    );

    // A capped open sweep would emit PLANE cap faces; a welded loop must not.
    assert_eq!(
        count(&step, "PLANE("),
        0,
        "closed loop in imported mode should not emit planar caps"
    );
}

#[test]
fn scaffold_mode_is_unaffected_by_the_new_flag() {
    // Same geometry WITHOUT imported_mode → the legacy capped sweep runs, so
    // planar caps ARE present.  This proves the new behaviour is gated.
    let gcode = ring_gcode(24, 10.0, 1, 0.6);
    let bp = BrepParams { radius: 0.3, ..BrepParams::default() };
    let step = build_step(&gcode, &bp);
    assert!(
        count(&step, "PLANE(") > 0,
        "legacy (non-imported) sweep must still emit caps"
    );
}

/// An over-revolving ring — the extruder runs PAST one full turn (1.25 rev) so
/// its end lands on top of an earlier pass, exactly like a printed perimeter
/// seam.  `trim_self_overlap` must cut the overlap so the swept tube is a clean,
/// fully AP214-manifold closed loop (no self-intersection re-opening the shell)
/// and nothing sticks out past the ring radius + filament radius.
#[test]
fn over_revolving_ring_imports_watertight_without_spikes() {
    use std::f32::consts::TAU;
    let (radius, sides) = (10.0_f32, 32usize);
    let mut g = String::from("G21\nG90\nM82\n; layer 1, Z = 0.6\n");
    g.push_str(&format!("G0 X{radius:.3} Y0.000 Z0.6\n"));
    let mut e = 0.0_f32;
    // 1.25 revolutions: the last quarter retraces the first quarter.
    let steps = sides + sides / 4;
    for k in 1..=steps {
        let a = TAU * (k as f32) / (sides as f32);
        e += 0.5;
        g.push_str(&format!("G1 X{:.3} Y{:.3} E{e:.4}\n", radius * a.cos(), radius * a.sin()));
    }

    let bp = BrepParams { radius: 0.3, imported_mode: true, ..BrepParams::default() };
    let step = build_step(&g, &bp);

    let v = manifold_violations(&step);
    assert!(v.is_empty(), "over-revolving ring not manifold:\n{}", v.join("\n"));

    // No vertex may sit past the tube envelope (radius + filament) — a spike.
    let mut max_r = 0.0_f64;
    for caps in step.split("CARTESIAN_POINT('v',(").skip(1) {
        if let Some(end) = caps.find(')') {
            let n: Vec<f64> = caps[..end].split(',').filter_map(|s| s.trim().parse().ok()).collect();
            if n.len() == 3 {
                max_r = max_r.max((n[0] * n[0] + n[1] * n[1]).sqrt());
            }
        }
    }
    assert!(
        max_r < radius as f64 + 0.3 + 0.05,
        "spike: vertex at r={max_r:.2} exceeds ring envelope {:.2}",
        radius as f64 + 0.3
    );
}

/// Sharp corners must NOT export as long flat miter ellipses (which strict
/// AP214 kernels like ANSYS SpaceClaim reject) — `imported_corner_pieces` rounds
/// the hard ones into torus fillets / splits, so every ELLIPSE edge stays
/// near-circular.  A sharp zig-zag (≈90° turns) is the worst case.
#[test]
fn sharp_imported_corners_emit_no_elongated_ellipses() {
    // Dense zig-zag with hard ~90° turns, like infill.
    let mut g = String::from("G21\nG90\nM82\n; layer 1, Z = 0.6\n; infill\n");
    g.push_str("G0 X0 Y0 Z0.6\n");
    let mut e = 0.0_f32;
    for k in 0..8 {
        let x = (k as f32) * 2.0;
        let y = if k % 2 == 0 { 6.0 } else { 0.0 };
        e += 1.0;
        g.push_str(&format!("G1 X{x:.3} Y{y:.3} E{e:.3}\n"));
    }
    let bp = BrepParams { radius: 0.3, imported_mode: true, ..BrepParams::default() };
    let step = build_step(&g, &bp);

    assert!(
        manifold_violations(&step).is_empty(),
        "sharp imported zig-zag is not manifold"
    );

    // Every ELLIPSE semi_major/semi_minor must stay ≤ ~1.6 (the 1.5 rounding
    // threshold plus a tolerance margin).
    let mut worst = 1.0_f64;
    for line in step.lines().filter(|l| l.contains("= ELLIPSE")) {
        let nums: Vec<f64> = line
            .split(|c: char| c == '(' || c == ',' || c == ')' || c == ';')
            .filter_map(|s| s.trim().parse::<f64>().ok())
            .collect();
        if nums.len() >= 2 {
            let (a, b) = (nums[nums.len() - 2], nums[nums.len() - 1]);
            worst = worst.max(a.max(b) / a.min(b).max(1e-9));
        }
    }
    assert!(
        worst <= 1.6,
        "elongated miter ellipse {worst:.2}x slipped through (SpaceClaim would reject it)"
    );
}

/// The real continuous-trajectory sample, exported end-to-end in imported mode,
/// must be **fully AP214-manifold** (zero violations) — the faithful literal
/// sweep plus `trim_self_overlap` closes the seam over-revolution that used to
/// re-open the shell.
#[test]
fn real_continuous_sample_imported_is_watertight_when_present() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../0622zhixian_continuous_after17.gcode"
    );
    let Ok(text) = std::fs::read_to_string(path) else {
        eprintln!("sample g-code not present — skipping");
        return;
    };
    let parsed = gcode_parser::parse(&text);
    // Limit to the first 3 layers to keep the test fast.
    let tps = extract_toolpaths(&parsed.segments, 0, 2, 0.0, 0, None);
    assert!(!tps.is_empty());

    let run = |imported: bool| -> usize {
        let bp = BrepParams {
            radius: 0.3,
            imported_mode: imported,
            ..BrepParams::default()
        };
        let mut buf: Vec<u8> = Vec::new();
        let progress = AtomicUsize::new(0);
        write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
        let step = String::from_utf8(buf).unwrap();
        manifold_violations(&step).len()
    };

    let legacy = run(false);
    let imported = run(true);
    eprintln!("real sample violations — legacy={legacy} imported={imported}");
    assert_eq!(
        imported, 0,
        "imported mode must be fully manifold (legacy={legacy}, imported={imported})"
    );
}
