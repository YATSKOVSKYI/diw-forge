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

/// If the real continuous-trajectory sample sits in the repo root, exercise the
/// first few layers end-to-end.  Imported mode must export successfully and be
/// **at least as manifold** as the legacy (non-imported) sweep — the seamless
/// closed-loop welding removes the coincident-cap violations the legacy path
/// produces at every loop seam.
///
/// Note: a perfectly watertight single shell is NOT achievable here because the
/// raw toolpath self-overlaps (the extruder retraces / overlaps earlier passes
/// within one continuous path); representing a self-intersecting swept tube
/// needs a Boolean union, which is tracked separately.  This test guards that
/// imported mode is a strict improvement and never regresses.
#[test]
fn real_continuous_sample_imported_beats_legacy_when_present() {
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
    assert!(
        imported <= legacy,
        "imported mode regressed manifoldness: legacy={legacy} imported={imported}"
    );
}
