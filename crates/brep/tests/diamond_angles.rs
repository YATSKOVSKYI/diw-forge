//! A diamond lattice at any filament angle fuses into one solid, its terminals
//! cut cleanly, and the plates sit on the cut faces wherever the part is placed.
//!
//! Regressions locked in here (all found on the ±25° lattice the conductivity
//! advisor proposes for the measured specimen 14.06 × 13.94 mm, 12 layers):
//!
//! * **One stub clamped every elbow of a layer.**  At ±25° a diagonal leaves a
//!   0.37 mm run next to a box corner.  The bend radius was resolved once per
//!   path, so that run clamped all 26 elbows of the layer to 0.167 mm — below
//!   the tube radius, i.e. spindle tori — and the fuse came out with 100 000
//!   open edges.  The two turns of such a stub are now one bend.
//! * **The second terminal cut lost faces** (±40°): the first cut handed the
//!   junction rims of the faces it rebuilt on as chords.
//! * **A vertex grafted onto a circle it merely passes** (±30°): the trim plane
//!   runs 8 µm past a junction rim.
//! * **Plates and cut planes kept different reference boxes**, so a part placed
//!   in the corner of the bed came out with its plates half a filament away
//!   from its cut faces.

use std::sync::atomic::AtomicUsize;

use brep::toolpath::Toolpath;
use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

mod common;
use common::manifold_violations;

const L: f64 = 14.06;
const W: f64 = 13.94;
const R: f64 = 0.275;

fn lattice(angle: f32, layers: u32) -> (PShapeScaffoldParams, Vec<Toolpath>) {
    let sp = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: L as f32,
        structure_width: W as f32,
        filament_diameter: 0.55,
        filament_spacing: 1.438_383_8,
        u_shape_width: 1.438_383_8,
        diamond_angle_1: angle,
        diamond_angle_2: 180.0 - angle,
        layer_spacing: 0.37,
        layer_count: layers,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        edge_fit: scaffold_gen::EdgeFit::Flush,
        clean_layer_start: true,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    (sp, tps)
}

/// Fuse, cut both X terminals at d/2 and press plates onto them — the export
/// the FEM model of the paper needs.  `shift` moves the whole part, as a
/// placement does.
fn export(angle: f32, layers: u32, shift: [f64; 2]) -> String {
    export_with(angle, layers, shift, -0.275, false).0
}

/// [`export`] with the plate stand-off and the contact imprint as options;
/// also returns the export statistics.
fn export_with(angle: f32, layers: u32, shift: [f64; 2], gap: f64, imprint: bool) -> (String, brep::ExportStats) {
    let (_, mut tps) = lattice(angle, layers);
    for tp in &mut tps {
        for p in &mut tp.points {
            p[0] += shift[0];
            p[1] += shift[1];
        }
    }
    let bp = BrepParams {
        radius: R,
        line_path_radius: 0.29,
        fuse_layers: true,
        cut_after_fuse: true,
        imported_fuse_band_mm: 0.0,
        structure_length: L,
        structure_width: W,
        structure_origin: shift,
        layer_spacing: 0.37,
        trim_enabled: true,
        trim_offset: R,
        trim_side: Some("both_x".into()),
        electrodes_enabled: true,
        electrode_thickness: 0.275,
        electrode_axis: "x".into(),
        electrode_sides: "both".into(),
        electrode_gap: gap,
        electrode_imprint: imprint,
        electrode_width: W,
        electrode_height: (layers as f64 - 1.0) * 0.37 + 0.55,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let stats = write_brep_step(&mut buf, &tps, &bp, &AtomicUsize::new(0)).expect("write step");
    (String::from_utf8(buf).expect("utf8"), stats)
}

/// Bounding box of every vertex of the file.
fn vertex_box(step: &str) -> ([f64; 3], [f64; 3]) {
    use std::collections::HashMap;
    let mut pts: HashMap<&str, [f64; 3]> = HashMap::new();
    for line in step.lines() {
        let Some((id, rest)) = line.split_once(" = CARTESIAN_POINT(") else { continue };
        let Some((_, coords)) = rest.split_once(",(") else { continue };
        let nums: Vec<f64> = coords.trim_end_matches("));").split(',').filter_map(|t| t.trim().parse().ok()).collect();
        if nums.len() == 3 {
            pts.insert(id.trim(), [nums[0], nums[1], nums[2]]);
        }
    }
    let (mut lo, mut hi) = ([f64::MAX; 3], [f64::MIN; 3]);
    for line in step.lines() {
        let Some((_, rest)) = line.split_once(" = VERTEX_POINT('',") else { continue };
        let Some(p) = pts.get(rest.trim_end_matches(");").trim()) else { continue };
        for a in 0..3 {
            lo[a] = lo[a].min(p[a]);
            hi[a] = hi[a].max(p[a]);
        }
    }
    (lo, hi)
}

fn check(name: &str, step: &str) {
    let v = manifold_violations(step);
    assert!(v.is_empty(), "[{name}] {} manifold violations, e.g. {:?}", v.len(), &v[..v.len().min(4)]);
    assert_eq!(step.matches("MANIFOLD_SOLID_BREP").count(), 3, "[{name}] one lattice and two plates");
}

/// Every angle from a shallow 15° to a steep 60°, with the stub-in-the-corner
/// case (25°), the rim-grazing cut (30°) and the two-cut case (40°) among them.
#[test]
fn diamond_fuses_and_trims_at_every_angle() {
    for angle in [15.0_f32, 25.0, 30.0, 40.0, 60.0] {
        let step = export(angle, 4, [0.0, 0.0]);
        check(&format!("±{angle}°"), &step);
        // the terminals are cut through the axes of the outermost filaments,
        // and nothing reaches past them
        let (lo, hi) = vertex_box(&step);
        assert!((lo[0] - R).abs() < 1e-3 && (hi[0] - (L - R)).abs() < 1e-3, "[±{angle}°] x extent [{}, {}]", lo[0], hi[0]);
    }
}

/// The advisor's design for the measured specimen, at full height.
#[test]
fn advisor_diamond_25_degrees_12_layers() {
    check("±25° × 12", &export(25.0, 12, [0.0, 0.0]));
}

/// The corner of the box, where the tube cannot follow the generated corners
/// one by one: the path the generator emits must already be one the kernel can
/// sweep, i.e. the G-code and the solid describe the same bend.
#[test]
fn generator_emits_a_path_the_tube_can_follow() {
    let (_, tps) = lattice(25.0, 2);
    for tp in &tps {
        let verts: Vec<cadcore::math::Point3> = tp.points.iter().map(|p| cadcore::math::Point3::new(p[0], p[1], p[2])).collect();
        // Every corner is rounded: the path never kinks.  (An arc is sampled
        // in steps of a few degrees; the two corners of a box-corner stub used
        // to stay sharp, 90° and 65° within 0.37 mm.)
        for w in verts.windows(3) {
            let (u, v) = (w[1] - w[0], w[2] - w[1]);
            if u.length() < 1e-9 || v.length() < 1e-9 {
                continue;
            }
            let turn = (u.dot(v) / (u.length() * v.length())).clamp(-1.0, 1.0).acos().to_degrees();
            assert!(turn < 12.0, "the print path kinks by {turn:.1}° at ({:.3}, {:.3})", w[1].x, w[1].y);
        }
    }
}

/// A placement must not move the plates off the part: the whole export shifts
/// rigidly with the toolpath.  (A corner placement parks the outer centre line
/// at the origin, so the part's envelope starts at −d/2.)
#[test]
fn plates_and_cuts_follow_the_placement() {
    let at_home = export(25.0, 2, [0.0, 0.0]);
    let (lo0, hi0) = vertex_box(&at_home);
    for shift in [[-R, -R], [-7.03, -6.97], [3.5, 12.25]] {
        let placed = export(25.0, 2, shift);
        check("placed", &placed);
        let (lo, hi) = vertex_box(&placed);
        for a in 0..2 {
            assert!((lo[a] - (lo0[a] + shift[a])).abs() < 1e-6, "axis {a}: low face {} vs {}", lo[a], lo0[a] + shift[a]);
            assert!((hi[a] - (hi0[a] + shift[a])).abs() < 1e-6, "axis {a}: high face {} vs {}", hi[a], hi0[a] + shift[a]);
        }
        assert!((lo[2] - lo0[2]).abs() < 1e-9 && (hi[2] - hi0[2]).abs() < 1e-9);
    }
}

/// The contact imprint: plates flush on the cut faces get one patch per cut
/// face of the lattice, the file stays closed, and the plates grow by no more
/// than the micrometre that keeps the tangent outer filaments inside them.
#[test]
fn imprinted_plates_take_the_cut_faces_of_the_lattice() {
    for angle in [45.0_f32, 25.0] {
        let (plain, _) = export_with(angle, 4, [0.0, 0.0], 0.0, false);
        let (step, stats) = export_with(angle, 4, [0.0, 0.0], 0.0, true);
        check(&format!("±{angle}° imprinted"), &step);
        assert!(stats.contact_patches >= 2, "[±{angle}°] {} patches", stats.contact_patches);
        assert!(stats.contact_area > 1.0, "[±{angle}°] area {}", stats.contact_area);
        let faces = |s: &str| s.matches("ADVANCED_FACE").count();
        assert_eq!(faces(&step), faces(&plain) + stats.contact_patches, "[±{angle}°] one new plate face per patch (no holes here)");
        let ((lo0, hi0), (lo1, hi1)) = (vertex_box(&plain), vertex_box(&step));
        for k in 0..3 {
            assert!((lo1[k] - lo0[k]).abs() <= 1.0e-3 + 1e-9 && (hi1[k] - hi0[k]).abs() <= 1.0e-3 + 1e-9, "[±{angle}°] axis {k}: grew by more than 1 µm");
        }
    }
}

/// Without flush plates there is nothing to imprint: the export is unchanged.
#[test]
fn imprint_needs_flush_plates() {
    let (pressed, stats) = export_with(45.0, 2, [0.0, 0.0], -0.275, true);
    assert_eq!(stats.contact_patches, 0);
    let (plain, _) = export_with(45.0, 2, [0.0, 0.0], -0.275, false);
    assert_eq!(pressed.matches("ADVANCED_FACE").count(), plain.matches("ADVANCED_FACE").count());
}
