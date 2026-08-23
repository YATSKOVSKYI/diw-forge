//! Take a real section out of a real export, so the figure code can be checked
//! against the data it will actually be given.
//!
//! The figure is assembled in TypeScript from two backend calls: a slice and a
//! slab of glyphs. This runs those same two calls outside the app and writes
//! what they returned as JSON, which the drawing code can then be pointed at.
//! Testing the drawing against invented numbers only proves the drawing runs.
//!
//! `cargo run --release --example section_dump -- <field.fld> <axis> <frac> <out.json>`

use diw_forge_lib::ansys_analysis::{self, GlyphOptions, Placement};
use diw_forge_lib::ansys_derive::Derived;
use diw_forge_lib::ansys_load::load_grid;
use diw_forge_lib::ansys_surface::{conductor_surface, SurfaceOptions};

fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: section_dump <field.fld> <axis 0|1|2> <position 0..1> <out.json> [refine] [budget] [slab_mm]");
        std::process::exit(2);
    }
    let path = &a[1];
    let axis: usize = a[2].parse().unwrap_or(2);
    let frac: f32 = a[3].parse().unwrap_or(0.5);
    let out = &a[4];
    let refine: usize = a.get(5).and_then(|x| x.parse().ok()).unwrap_or(3);
    let budget: usize = a.get(6).and_then(|x| x.parse().ok()).unwrap_or(4000);
    let slab: f32 = a.get(7).and_then(|x| x.parse().ok()).unwrap_or(0.15);

    let t0 = std::time::Instant::now();
    let loaded = load_grid(path, |f| {
        if (f * 100.0) as u32 % 20 == 0 {
            eprint!("\rloading {:.0}%", f * 100.0);
        }
    })
    .expect("load");
    let f = loaded.field;
    let (lo, hi) = f.conductor_bounds();
    eprintln!(
        "
loaded in {:.1}s: {} rows, conductor bounds {lo:?}..{hi:?}",
        t0.elapsed().as_secs_f32(),
        loaded.rows,
    );

    let world = lo[axis] + (hi[axis] - lo[axis]) * frac.clamp(0.0, 1.0);
    eprintln!("section at axis {axis} = {world:.4} mm");

    let (sm, sbytes) = ansys_analysis::slice(&f, axis, world, refine);
    let n = sm.nu * sm.nv;
    let scalars: Vec<f32> = (0..n)
        .map(|i| f32::from_le_bytes(sbytes[8 + i * 4..12 + i * 4].try_into().unwrap()))
        .collect();
    let occ: Vec<f32> = (0..n)
        .map(|i| {
            let o = 8 + n * 4 + i * 4;
            f32::from_le_bytes(sbytes[o..o + 4].try_into().unwrap())
        })
        .collect();

    let go = GlyphOptions {
        budget,
        stride: None,
        placement: Placement::Poisson,
        color_by: Derived::Magnitude,
        weight_by: Derived::Curvature,
        axis: 0,
        min_magnitude_frac: 0.0,
        min_color_percentile: 0.0,
        clip_axis: Some(axis),
        clip_pos: Some(world),
        clip_thickness: Some(slab),
    };
    let (gm, gbytes) = ansys_analysis::glyphs(0, &f, &go);
    let gc = gm.count;
    let flo = |base: usize, i: usize| f32::from_le_bytes(gbytes[base + i * 4..base + 4 + i * 4].try_into().unwrap());
    let pos: Vec<f32> = (0..gc * 3).map(|i| flo(8, i)).collect();
    let vec: Vec<f32> = (0..gc * 3).map(|i| flo(8 + gc * 12, i)).collect();
    eprintln!("slice {}x{} covered {}, glyphs {}", sm.nu, sm.nv, sm.covered, gc);

    // The body the figure draws: the same surface the app would fetch. Dumping
    // it here is what makes the outline and the 3-D panel checkable outside the
    // application.
    let (surf_meta, surf_bytes) = conductor_surface(
        &f,
        &SurfaceOptions {
            stride: None,
            budget_tris: 400_000,
            smooth_iterations: 3,
        },
    );
    let vc = surf_meta.vertex_count;
    let tc = surf_meta.triangle_count;
    let rf = |base: usize, i: usize| {
        f32::from_le_bytes(surf_bytes[base + i * 4..base + 4 + i * 4].try_into().unwrap())
    };
    let spos: Vec<f32> = (0..vc * 3).map(|i| rf(8, i)).collect();
    let snor: Vec<f32> = (0..vc * 3).map(|i| rf(8 + vc * 12, i)).collect();
    let ibase = 8 + vc * 12 + vc * 12 + vc * 4;
    let sidx: Vec<u32> = (0..tc * 3)
        .map(|i| u32::from_le_bytes(surf_bytes[ibase + i * 4..ibase + 4 + i * 4].try_into().unwrap()))
        .collect();
    eprintln!("surface {vc} vertices, {tc} triangles");

    let json = serde_json::json!({
        "body": { "positions": spos, "normals": snor, "indices": sidx },
        "field": {
            "boundsMin": [lo[0], lo[1], lo[2]],
            "boundsMax": [hi[0], hi[1], hi[2]],
        },
        "world": world,
        "axis": axis,
        "sliceMeta": sm,
        "scalars": scalars,
        "occupancy": occ,
        "glyphMeta": gm,
        "positions": pos,
        "vectors": vec,
    });
    std::fs::write(out, serde_json::to_vec(&json).unwrap()).expect("write");
    eprintln!("wrote {out}");
}
