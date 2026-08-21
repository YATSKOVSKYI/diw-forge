//! Diagnostic: where a honeycomb's cost goes as the layer count grows, and how
//! much the preview-mesh IPC has to move for it.
//!
//! `build_mesh` returns `MeshData` — plain `Vec<f32>`/`Vec<u32>` — which Tauri
//! serialises as **JSON arrays of numbers**.  With the app's default 64-sided
//! tube every polyline point becomes 64 vertices, so the payload grows with the
//! segment count times 64.  That is the number this test prints.
//!
//! Run: cargo test -p brep --test zz_honeycomb_timing -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;
use std::time::Instant;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use gcode_parser::SectionType;
use mesh_gen::TubeParams;
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::{build_p_shape_toolpaths, generate_p_shape_scaffold};

fn honeycomb(layers: u32, fuse: bool) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        structure_length: 16.0,
        structure_width: 14.5,
        filament_diameter: 0.5,
        filament_spacing: 1.5,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        layer_spacing: 0.55,
        layer_count: layers,
        line_path_radius: 0.5,
        fuse_layers: fuse,
        ..PShapeScaffoldParams::default()
    }
}

/// The grid the app was tuned on, at the same box and layer count.
fn grid(layers: u32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: 16.0,
        structure_width: 14.5,
        filament_diameter: 0.5,
        filament_spacing: 1.5,
        layer_spacing: 0.55,
        layer_count: layers,
        line_path_radius: 0.5,
        ..PShapeScaffoldParams::default()
    }
}

#[test]
#[ignore = "diagnostic / timing"]
fn honeycomb_timing_by_layers() {
    for layers in [1u32, 2, 3, 4, 6, 8, 12] {
        for fuse in [false, true] {
            let sp = honeycomb(layers, fuse);

            let t = Instant::now();
            let paths = build_p_shape_toolpaths(&sp);
            let pts: usize = paths.iter().map(|p| p.points.len()).sum();
            let t_paths = t.elapsed();

            let t = Instant::now();
            let parse = generate_p_shape_scaffold(&sp).expect("gen");
            let t_gen = t.elapsed();

            let t = Instant::now();
            let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
            let t_extract = t.elapsed();

            let bp = BrepParams {
                radius: 0.25,
                line_path_radius: 0.5,
                fuse_layers: fuse,
                structure_length: 16.0,
                structure_width: 14.5,
                ..BrepParams::default()
            };
            let mut buf: Vec<u8> = Vec::new();
            let progress = AtomicUsize::new(0);
            let t = Instant::now();
            let ok = write_brep_step(&mut buf, &tps, &bp, &progress).is_ok();
            let t_step = t.elapsed();

            println!(
                "layers={layers:2} fuse={fuse:5} | paths {} pts {pts:6} segs {:6} \
                 | build {:>8.1?} gen {:>8.1?} extract {:>8.1?} step {:>9.1?} ok={ok} bytes={}",
                paths.len(), parse.segments.len(),
                t_paths, t_gen, t_extract, t_step, buf.len(),
            );
        }
    }
}

/// What the preview costs: mesh size and the JSON the IPC has to hand the
/// webview.  The app's default is a 64-sided tube (`DEFAULT_TUBE.sides`).
#[test]
#[ignore = "diagnostic / timing"]
fn preview_mesh_ipc_payload() {
    let params = TubeParams { diameter: 0.5, sides: 64, miter_limit: 3.0 };
    let mask = [true; SectionType::COUNT];

    println!("pattern    layers | segs  | rings   verts     numbers   json      mesh   json");
    for (name, sp) in [
        ("grid     ", grid(12)),
        ("honeycomb", honeycomb(2, false)),
        ("honeycomb", honeycomb(4, false)),
        ("honeycomb", honeycomb(6, false)),
        ("honeycomb", honeycomb(12, false)),
    ] {
        let parse = generate_p_shape_scaffold(&sp).expect("gen");

        let t = Instant::now();
        let (verts, idxs, prog) =
            mesh_gen::build_tube_mesh_with_progress(&parse.segments, &params, false, &mask, 0, u32::MAX);
        let t_mesh = t.elapsed();

        // Exactly what `pack` puts on the wire: positions + normals + colors +
        // progress as f32 arrays, indices as u32.
        let n = verts.len();
        let numbers = n * 3 + n * 3 + n * 4 + prog.len() + idxs.len();

        let positions: Vec<f32> = verts.iter().flat_map(|v| v.position).collect();
        let colors: Vec<f32> = verts.iter().flat_map(|v| v.color).collect();
        let t = Instant::now();
        let json = serde_json::to_string(&(&positions, &colors, &idxs, &prog)).expect("json");
        let t_json = t.elapsed();
        // positions+colors+indices+progress is 10 of the 11 numbers per vertex;
        // scale to the full payload (normals are the missing 3).
        let full = json.len() as f64 * numbers as f64
            / (positions.len() + colors.len() + idxs.len() + prog.len()) as f64;

        println!(
            "{name}  {:2} | {:6} | {:7} {:9} {:9} {:6.1} MB  {:>7.1?} {:>7.1?}",
            sp.layer_count, parse.segments.len(), n / params.sides as usize, n,
            numbers, full / 1e6, t_mesh, t_json,
        );
    }
}
