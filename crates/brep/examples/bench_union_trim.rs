//! Timing harness for the export pipeline on the 15 × 15 mm, 12-layer benchmark scaffold
//! (docs/benchmarks/union_trim_2026-11-12): the same generator and `write_brep_step` call the
//! DIW Forge Export tab makes, with "Combine filaments" + "Trim terminals" on.
//!
//! cargo run --release -p brep --example bench_union_trim -- <out.step> [raw|fuse|fusetrim] [repeats]

use std::sync::atomic::AtomicUsize;
use std::time::Instant;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let mut a = std::env::args().skip(1);
    let out = a.next().unwrap_or_else(|| "bench_union_trim.step".into());
    let mode = a.next().unwrap_or_else(|| "fusetrim".into());
    let repeats: usize = a.next().and_then(|s| s.parse().ok()).unwrap_or(1);

    let sp = PShapeScaffoldParams {
        structure_length: 15.0,
        structure_width: 15.0,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.45,
        layer_count: 12,
        u_shape_width: 4.0,
        u_shape_length: 18.0,
        edge_offset: 0.0,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        alternate_path_direction: false,
        u_turn_phase: scaffold_gen::UTurnPhase::Aligned,
        edge_fit: scaffold_gen::EdgeFit::Flush,
        fit_to_structure: true,
        extend_leg_ends: true,
        clean_layer_start: true,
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
        trim_offset: 0.28,
        applied_trim_offset: None,
        trim_side: TrimSide::Both,
        electrodes_enabled: false,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.0,
        electrode_corner_mode: ElectrodeCornerMode::Corners,
        electrode_width: 0.0,
        electrode_height: 0.0,
        fuse_layers: false,
    };
    // BENCH_PARAMS=<json>: the structure's own parameters, exactly as DIW Forge
    // stores them in a .scaffoldproj (honeycomb, diamond, ...); else the grid above.
    let sp: PShapeScaffoldParams = match std::env::var("BENCH_PARAMS") {
        Ok(path) => serde_json::from_str(&std::fs::read_to_string(&path).expect("params file")).expect("params json"),
        Err(_) => sp,
    };
    eprintln!("pattern {:?}, trim offset {}", sp.pattern, sp.trim_offset);
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let fuse = mode != "raw";
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        simplify_eps: 0.005,
        fuzzy_tolerance: 0.002,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        trim_enabled: fuse && mode == "fusetrim",
        cut_after_fuse: fuse,
        trim_offset: sp.trim_offset as f64,
        trim_side: Some("both".into()),
        fuse_layers: fuse,
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    eprintln!("segments: {}", parse.segments.len());
    // BENCH_MC=<n>: Monte-Carlo volume of the SAME solid from the kernel's
    // point-membership model (exact tubes ∩ kept half-spaces) — an oracle for
    // the exported B-Rep's volume that does not go through the B-Rep at all.
    if let Some(n) = std::env::var("BENCH_MC").ok().and_then(|v| v.parse::<usize>().ok()) {
        let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
        if let Some(lat) = brep::scaffold_lattice(&tps, &bp) {
            let model = lat.model(0.0);
            let (lo, hi) = model.bounds();
            let ext = hi - lo;
            let threads = std::thread::available_parallelism().map_or(1, |c| c.get());
            let per = n / threads;
            let hits: usize = std::thread::scope(|s| {
                let hs: Vec<_> = (0..threads)
                    .map(|k| {
                        let model = &model;
                        s.spawn(move || {
                            let mut st: u64 = 0x9E37_79B9_7F4A_7C15 ^ (k as u64 + 1).wrapping_mul(0xD1B5_4A32_D192_ED03);
                            let mut rnd = || {
                                st ^= st << 13;
                                st ^= st >> 7;
                                st ^= st << 17;
                                (st >> 11) as f64 / (1u64 << 53) as f64
                            };
                            (0..per)
                                .filter(|_| {
                                    let p = cadcore::math::Point3::new(lo.x + ext.x * rnd(), lo.y + ext.y * rnd(), lo.z + ext.z * rnd());
                                    model.contains(p)
                                })
                                .count()
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).sum()
            });
            let total = per * threads;
            let vbox = ext.x * ext.y * ext.z;
            let f = hits as f64 / total as f64;
            let sd = vbox * (f * (1.0 - f) / total as f64).sqrt();
            println!("monte-carlo volume {:.3} ± {:.3} mm3 ({} samples)", vbox * f, sd, total);
        }
    }
    for r in 0..repeats {
        let t = Instant::now();
        let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
        let mut buf: Vec<u8> = Vec::new();
        let progress = AtomicUsize::new(0);
        let st = write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
        let ms = t.elapsed().as_secs_f64() * 1e3;
        std::fs::write(&out, &buf).unwrap();
        println!(
            "run {r}: {ms:.0} ms  solids={} bytes={} manifold_violations={} step={:?}",
            st.solids,
            buf.len(),
            st.manifold_violations,
            st.step.as_ref().map(|s| (s.cylindrical_faces, s.toroidal_faces, s.polyline_trim_curves, s.shared_edge_curves))
        );
    }
}
