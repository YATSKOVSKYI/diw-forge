//! The section a figure draws through a fused scaffold.
//!
//! Guards the bug this was written for: the plane through a printed lattice was
//! coming out as every filament's own rectangle drawn straight through its
//! neighbour's, because the exporter writes the part as overlapping Z-band
//! shells and the figure was chaining the raw triangle cut. A section of a
//! solid body cannot have a line running through the middle of the material, so
//! the test is exactly that — **no two curves cross** — plus the two conditions
//! that have to hold for it to be meaningful: every face of the file was drawn,
//! and every curve closed.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, section_outline, write_brep_step, BrepParams, SectionOptions};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

/// A small orthogonal scaffold, written by the app's own exporter.
fn scaffold_step(side: f32, layers: u32, d: f32, pitch: f32, hl: f32) -> String {
    let sp = PShapeScaffoldParams {
        structure_length: side,
        structure_width: side,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: d,
        filament_spacing: pitch,
        layer_spacing: hl,
        layer_count: layers,
        u_shape_width: 1.2,
        u_shape_length: side,
        edge_offset: 0.0,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        alternate_path_direction: false,
        u_turn_phase: scaffold_gen::UTurnPhase::Auto,
        edge_fit: scaffold_gen::EdgeFit::Centred,
        fit_to_structure: true,
        extend_leg_ends: false,
        clean_layer_start: false,
        skirt_loops: 0,
        skirt_gap: 2.0,
        print_speed: 360.0,
        skirt_speed: 180.0,
        travel_speed: 720.0,
        z_speed: 720.0,
        first_layer_speed: 0.5,
        extrusion_multiplier: 1.0,
        feed_diameter: 1.75,
        trim_enabled: false,
        trim_applied: false,
        trim_offset: 0.0,
        applied_trim_offset: None,
        trim_side: TrimSide::Both,
        electrodes_enabled: false,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.0,
        electrode_corner_mode: ElectrodeCornerMode::Corners,
        electrode_width: 0.0,
        electrode_height: 0.0,
        fuse_layers: true,
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: d as f64 / 2.0,
        line_path_radius: 0.5,
        fuse_layers: true,
        structure_length: side as f64,
        structure_width: side as f64,
        layer_spacing: hl as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    write_brep_step(&mut buf, &tps, &bp, &AtomicUsize::new(0)).expect("write step");
    String::from_utf8(buf).expect("utf8")
}

fn mesh(step: &str) -> (Vec<f32>, Vec<u32>, brep::ImportReport) {
    let opts = brep::ImportOptions {
        chord_tol: 0.0125,
        ..Default::default()
    };
    let (faces, rep) = brep::import_step(step, &opts).expect("import");
    let mut pos: Vec<f32> = Vec::new();
    let mut idx: Vec<u32> = Vec::new();
    for f in &faces {
        let base = (pos.len() / 3) as u32;
        pos.extend(f.positions.iter().map(|v| *v as f32));
        idx.extend(f.indices.iter().map(|i| i + base));
    }
    (pos, idx, rep)
}

/// Where two segments cross, if they cross clear of both their ends.
///
/// "Clear of their ends" is the whole of it. Curves that meet at a shared point
/// — a pore corner, a place the union split an edge — register as crossing when
/// the arithmetic wobbles by a nanometre, and counting those would drown the
/// thing being looked for. A line drawn *through* material crosses well away
/// from any endpoint, by a fifth of a filament or more.
fn crossing_point(a: [[f64; 2]; 2], b: [[f64; 2]; 2], clear: f64) -> Option<[f64; 2]> {
    let r = [a[1][0] - a[0][0], a[1][1] - a[0][1]];
    let s = [b[1][0] - b[0][0], b[1][1] - b[0][1]];
    let den = r[0] * s[1] - r[1] * s[0];
    if den == 0.0 {
        return None;
    }
    let qp = [b[0][0] - a[0][0], b[0][1] - a[0][1]];
    let t = (qp[0] * s[1] - qp[1] * s[0]) / den;
    let u = (qp[0] * r[1] - qp[1] * r[0]) / den;
    if !(0.0..=1.0).contains(&t) || !(0.0..=1.0).contains(&u) {
        return None;
    }
    let p = [a[0][0] + r[0] * t, a[0][1] + r[1] * t];
    for e in [a[0], a[1], b[0], b[1]] {
        if (p[0] - e[0]).hypot(p[1] - e[1]) < clear {
            return None;
        }
    }
    Some(p)
}

fn count_crossings(loops: &[Vec<[f64; 2]>], closed: &[bool]) -> usize {
    let mut segs: Vec<[[f64; 2]; 2]> = Vec::new();
    for (k, l) in loops.iter().enumerate() {
        // A curve that did not close is drawn open, so its two ends are not
        // joined and there is no edge between them to cross anything. Joining
        // them here would invent the very artefact being looked for.
        let last = if closed.get(k).copied().unwrap_or(true) {
            l.len()
        } else {
            l.len() - 1
        };
        for i in 0..last {
            segs.push([l[i], l[(i + 1) % l.len()]]);
        }
    }
    // A tenth of a filament radius: far enough out that nothing but a line
    // through the material reaches it.
    let clear = 0.025;
    let mut n = 0usize;
    for i in 0..segs.len() {
        for j in (i + 1)..segs.len() {
            if crossing_point(segs[i], segs[j], clear).is_some() {
                n += 1;
            }
        }
    }
    n
}

#[test]
fn a_plane_through_a_fused_scaffold_draws_no_line_through_the_material() {
    // Six layers over eight millimetres: three Z-band shells, so consecutive
    // bands overlap and the crossings between them are the real thing.
    let step = scaffold_step(8.0, 6, 0.55, 1.2, 0.43);
    let (pos, idx, rep) = mesh(&step);

    // A face the importer refuses to draw is a hole in the outline, and the
    // holes land exactly on the crossings — which is how this started.
    assert_eq!(
        rep.faces_meshed, rep.faces_total,
        "{} of {} faces were not drawn: {:?}",
        rep.faces_total - rep.faces_meshed,
        rep.faces_total,
        rep.failures
    );

    // Between the second and third layers, which sit in *different* band shells
    // and pass through each other there. Deliberately not the midplane: the
    // curve where two filaments meet is horizontal at its widest, so a plane
    // through the exact middle grazes it along its whole length and the cut is
    // a row of slivers — a degenerate section in any CAD system, and not what a
    // figure is ever taken at.
    let z = 1.07;
    let out = section_outline(&pos, &idx, 2, z, &SectionOptions::default());

    assert!(out.segments > 500, "the plane met almost nothing");
    assert_eq!(
        out.loops.len(),
        out.closed.len(),
        "every curve must say whether it closed"
    );
    assert!(
        out.interior_dropped > 0,
        "nothing was dropped as interior, so the crossings were never resolved"
    );
    assert!(out.loops.len() > 4, "expected pores, got {} curves", out.loops.len());

    let crossings = count_crossings(&out.loops, &out.closed);
    assert_eq!(
        crossings, 0,
        "{crossings} places where the outline runs through itself — the filament \
         crossings are being drawn instead of merged"
    );
}

#[test]
fn the_raw_cut_is_the_thing_the_union_fixes() {
    // The same plane without the union: the crossings come back. Without this
    // the test above could pass on a model that simply has no crossings.
    let step = scaffold_step(8.0, 6, 0.55, 1.2, 0.43);
    let (pos, idx, _) = mesh(&step);
    let z = 1.07;
    let raw = section_outline(
        &pos,
        &idx,
        2,
        z,
        &SectionOptions {
            union: false,
            ..Default::default()
        },
    );
    assert!(
        count_crossings(&raw.loops, &raw.closed) > 0,
        "the raw cut of this model has no crossings, so the union test proves nothing"
    );
}

#[test]
fn the_section_of_one_layer_is_a_set_of_parallel_bands() {
    // A sanity check on the coordinates: cut through the middle of the bottom
    // layer, where only filaments running one way are present, and every curve
    // must be much longer than it is wide.
    let step = scaffold_step(4.0, 2, 0.55, 1.2, 0.43);
    let (pos, idx, _) = mesh(&step);
    let out = section_outline(&pos, &idx, 2, 0.43, &SectionOptions::default());
    assert!(!out.loops.is_empty());
    for l in &out.loops {
        if l.len() < 8 {
            continue; // a scrap off a sliver, not a band
        }
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for p in l {
            x0 = x0.min(p[0]);
            y0 = y0.min(p[1]);
            x1 = x1.max(p[0]);
            y1 = y1.max(p[1]);
        }
        let long = (x1 - x0).max(y1 - y0);
        let short = (x1 - x0).min(y1 - y0);
        assert!(
            long > 0.4 && short < long,
            "a filament band came out {long:.2} x {short:.2} mm"
        );
    }
}
