//! Correctness gates for the structured-lattice ANSYS path.
//!
//! The point of this viewer is that what it draws is defensible, so the tests
//! check physics against closed-form answers rather than checking that the code
//! agrees with itself: a uniform current in a cylinder has a known total
//! current and known straight field lines, and the loader, the quadrature and
//! the integrator each have to reproduce them.

use crate::ansys_analysis as an;
use crate::ansys_derive::{self as dv, Derived};
use crate::ansys_load::load_grid;
use crate::ansys_surface as sf;

/// Write a synthetic AEDT-style grid export: a cylinder of radius `r_mm`
/// running along X carrying a uniform current density `j0` (A/m^2), with
/// everything outside it written as `Nan` exactly the way AEDT marks grid
/// points that miss the body. Coordinates go out in metres, as the real files
/// do, so the loader's unit detection is exercised too.
fn write_cylinder(path: &std::path::Path, r_mm: f64, j0: f64) -> [usize; 3] {
    let (lx, ly, lz) = (10.0f64, 8.0, 8.0);
    let h = 0.2f64;
    let dims = [
        (lx / h) as usize + 1,
        (ly / h) as usize + 1,
        (lz / h) as usize + 1,
    ];
    let (cy, cz) = (ly / 2.0, lz / 2.0);
    let mut s = String::with_capacity(1 << 21);
    s.push_str(&format!(
        "Grid Output Min: [0mm 0mm 0mm] Max: [{lx}mm {ly}mm {lz}mm] Grid Size: [{h}mm {h}mm {h}mm] \n"
    ));
    s.push_str("X, Y, Z, Vector data \"<Jx,Jy,Jz>\"\n");
    for ix in 0..dims[0] {
        for iy in 0..dims[1] {
            for iz in 0..dims[2] {
                let (x, y, z) = (ix as f64 * h, iy as f64 * h, iz as f64 * h);
                let rr = ((y - cy).powi(2) + (z - cz).powi(2)).sqrt();
                s.push_str(&format!(
                    "{:.16e} {:.16e} {:.16e}  ",
                    x * 1e-3,
                    y * 1e-3,
                    z * 1e-3
                ));
                if rr <= r_mm {
                    s.push_str(&format!(
                        "{j0:.16e} 0.0000000000000000e+00 0.0000000000000000e+00\n"
                    ));
                } else {
                    s.push_str("Nan Nan Nan\n");
                }
            }
        }
    }
    std::fs::write(path, s).unwrap();
    dims
}

fn tmp(name: &str) -> std::path::PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("diwforge_ansys_{name}.fld"));
    p
}

#[test]
fn loads_the_declared_lattice_and_detects_metre_coordinates() {
    let p = tmp("load");
    let dims = write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).expect("should load");
    assert_eq!(g.field.dims, dims);
    assert_eq!(g.off_lattice, 0, "every row must land on a lattice node");
    assert_eq!(g.out_of_box, 0);
    assert!(g.field.has_vectors);
    // A cylinder of radius 2 in an 8x8 cross-section fills pi*4/64 = 19.6 %.
    let fill = g.field.valid_count as f64 / (dims[0] * dims[1] * dims[2]) as f64;
    assert!(fill > 0.17 && fill < 0.22, "unexpected fill fraction {fill}");
    let _ = std::fs::remove_file(&p);
}

#[test]
fn plane_current_recovers_the_analytic_value() {
    let p = tmp("current");
    let (r, j0) = (2.0f64, 1.0e4f64);
    write_cylinder(&p, r, j0);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    // I = J0 * pi * r^2, with r in metres because J is A/m^2.
    let expect = j0 * std::f64::consts::PI * (r * 1e-3).powi(2);
    let curve = an::plane_currents(&g.field, 0, 3);
    let mean = curve.mean as f64;
    assert!(
        (mean - expect).abs() / expect < 0.02,
        "plane current {mean:.6e} A vs analytic {expect:.6e} A"
    );
    // A uniform field in a prismatic conductor conserves exactly; whatever is
    // left is quadrature noise and has to stay small.
    assert!(
        curve.scatter < 0.02,
        "conservation scatter {} too large",
        curve.scatter
    );
    let _ = std::fs::remove_file(&p);
}

#[test]
fn streamlines_stay_inside_the_conductor() {
    let p = tmp("stream");
    let r = 2.0f64;
    write_cylinder(&p, r, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let f = &g.field;

    let (meta, blob) = an::streamlines(
        f,
        &an::StreamlineOptions {
            seed_mode: an::SeedMode::Uniform,
            count: 200,
            max_length_mm: 40.0,
            step_frac: 0.35,
            bidirectional: true,
            rake_axis: None,
            rake_pos: None,
            points: None,
            min_magnitude_frac: 0.0,
        },
    )
    .expect("streamlines");
    assert!(meta.line_count > 20, "only {} lines", meta.line_count);

    // Check every vertex against the true cylinder, not against the viewer's
    // own notion of where the domain ends.
    let mut o = 8 + meta.line_count * 4;
    let rd = |b: &[u8], i: usize| f32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let (cy, cz) = (4.0f32, 4.0f32);
    // Half a cell of slack: the domain boundary is the occupancy 0.5 level set,
    // which sits within h/2 of the true surface.
    let tol = f.step[1] * 0.5 + 1e-4;
    for _ in 0..meta.point_count {
        let (y, z) = (rd(&blob, o + 4), rd(&blob, o + 8));
        o += 12;
        let rr = ((y - cy).powi(2) + (z - cz).powi(2)).sqrt();
        assert!(
            rr <= r as f32 + tol,
            "streamline vertex at radius {rr:.4} mm escaped the {r} mm cylinder"
        );
    }
    let _ = std::fs::remove_file(&p);
}

#[test]
fn uniform_glyph_sampling_respects_and_reports_its_stride() {
    let p = tmp("glyph");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let (meta, blob) = an::glyphs(
        1,
        &g.field,
        &an::GlyphOptions {
            budget: 500,
            stride: None,
            spacing_mm: None,
            placement: an::Placement::Lattice,
            color_by: Derived::Magnitude,
            weight_by: Derived::Curvature,
            axis: 0,
            min_magnitude_frac: 0.0,
            min_color_percentile: 0.0,
            clip_axis: None,
            clip_pos: None,
            clip_thickness: None,
        },
    );
    assert!(meta.count <= 500, "budget overrun: {}", meta.count);
    assert!(meta.count > 0);
    assert!(meta.stride > 1, "a 500-glyph budget must thin the lattice");
    assert_eq!(meta.total_valid, g.field.valid_count);
    // 8-byte header + count*3 positions + count*3 vectors + count scalars.
    assert_eq!(blob.len(), 8 + meta.count * 28);
    let _ = std::fs::remove_file(&p);
}

#[test]
fn probe_reads_the_solved_value_inside_and_air_outside() {
    let p = tmp("probe");
    let j0 = 1.0e4f32;
    write_cylinder(&p, 2.0, j0 as f64);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    let inside = an::probe(&g.field, [5.0, 4.0, 4.0]);
    assert!(inside.inside);
    assert!((inside.magnitude - j0).abs() / j0 < 1e-3);

    let outside = an::probe(&g.field, [5.0, 0.4, 0.4]);
    assert!(!outside.inside, "corner of the box must read as air");
    let _ = std::fs::remove_file(&p);
}

#[test]
fn hotspots_group_the_hot_region_into_one_cluster() {
    // Two separated hot bars in an otherwise cool slab: the clusterer must
    // report exactly two concentrations, not one merged blob and not noise.
    let p = tmp("hot");
    let h = 0.2f64;
    let (lx, ly, lz) = (10.0f64, 4.0, 4.0);
    let dims = [
        (lx / h) as usize + 1,
        (ly / h) as usize + 1,
        (lz / h) as usize + 1,
    ];
    let mut s = format!(
        "Grid Output Min: [0mm 0mm 0mm] Max: [{lx}mm {ly}mm {lz}mm] Grid Size: [{h}mm {h}mm {h}mm]\n"
    );
    s.push_str("X, Y, Z, Vector data \"<Jx,Jy,Jz>\"\n");
    for ix in 0..dims[0] {
        for iy in 0..dims[1] {
            for iz in 0..dims[2] {
                let x = ix as f64 * h;
                s.push_str(&format!(
                    "{:.16e} {:.16e} {:.16e}  ",
                    x * 1e-3,
                    iy as f64 * h * 1e-3,
                    iz as f64 * h * 1e-3
                ));
                let hot = (1.0..2.0).contains(&x) || (7.0..8.0).contains(&x);
                let j = if hot { 1.0e5 } else { 1.0e3 };
                s.push_str(&format!("{j:.16e} 0.0e+00 0.0e+00\n"));
            }
        }
    }
    std::fs::write(&p, s).unwrap();

    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let rep = an::hotspots(
        &g.field,
        &an::HotspotOptions {
            percentile: 90.0,
            threshold: Some(5.0e4),
            min_cells: 8,
            limit: 10,
        },
    );
    assert_eq!(rep.cluster_count, 2, "expected two separate hot bars");
    // Each bar is 1 mm of a 10 mm span, so ~10 % of the volume apiece.
    for c in &rep.clusters {
        assert!(
            c.volume_mm3 > 10.0,
            "cluster too small: {} mm^3",
            c.volume_mm3
        );
    }
    let _ = std::fs::remove_file(&p);
}

/// Runs against a real AEDT export when `ANSYS_TEST_FILE` points at one.
/// Skipped otherwise so the suite does not depend on a file outside the repo.
#[test]
fn real_export_loads_when_provided() {
    let Ok(path) = std::env::var("ANSYS_TEST_FILE") else {
        eprintln!("ANSYS_TEST_FILE not set - skipping real-export check");
        return;
    };
    let g = load_grid(&path, |_| {}).expect("real export should load");
    let f = &g.field;
    let stats = an::field_stats(f, 32);
    eprintln!(
        "\n{path}\n  lattice {:?}  solved nodes {} ({:.1} % fill)\n  |J| {:.4e} .. {:.4e} A/m^2, \
         p50 {:.4e}, p99 {:.4e}\n  conductor {:.2} mm^3, {:.0} cells across a filament (under-resolved: {})\n  \
         off-lattice rows {}, out-of-box rows {}",
        f.dims,
        f.valid_count,
        100.0 * f.valid_count as f64 / (f.dims[0] * f.dims[1] * f.dims[2]) as f64,
        stats.min,
        stats.max,
        stats.percentiles[3],
        stats.percentiles[6],
        stats.conductor_volume_mm3,
        stats.cells_across_feature,
        stats.under_resolved,
        g.off_lattice,
        g.out_of_box,
    );
    assert_eq!(g.off_lattice, 0, "real export must land exactly on its lattice");
    assert!(f.valid_count > 0);

    let (m, _) = an::streamlines(
        f,
        &an::StreamlineOptions {
            seed_mode: an::SeedMode::Uniform,
            count: 300,
            max_length_mm: 60.0,
            step_frac: 0.35,
            bidirectional: true,
            rake_axis: None,
            rake_pos: None,
            points: None,
            min_magnitude_frac: 0.02,
        },
    )
    .expect("streamlines on the real export");
    eprintln!(
        "  streamlines: {} lines / {} points, stride {}, step {:.3} mm, {} hit the length limit",
        m.line_count, m.point_count, m.stride, m.step_mm, m.truncated
    );

    let rep = an::hotspots(
        f,
        &an::HotspotOptions {
            percentile: 99.0,
            threshold: None,
            min_cells: 4,
            limit: 5,
        },
    );
    eprintln!(
        "  hotspots at p99 (|J| >= {:.4e}): {} clusters over {:.3} mm^3",
        rep.threshold, rep.cluster_count, rep.hot_volume_mm3
    );
    for (i, c) in rep.clusters.iter().enumerate() {
        eprintln!(
            "    #{}: {:.4} mm^3 at [{:.2} {:.2} {:.2}], peak {:.3e}, {:.2}x the mean, {:.2} % of the total",
            i + 1,
            c.volume_mm3,
            c.centroid[0],
            c.centroid[1],
            c.centroid[2],
            c.peak,
            c.concentration,
            100.0 * c.share
        );
    }
    eprintln!(
        "  ({} raw clusters at this threshold, {} survived the min-cell filter)",
        rep.clusters_found, rep.cluster_count
    );

    // The solved body, extracted from the mask.
    for (label, budget) in [("full", 0usize), ("display", 400_000usize)] {
        let (m, _) = sf::conductor_surface(
            f,
            &sf::SurfaceOptions {
                stride: if budget == 0 { Some(1) } else { None },
                budget_tris: budget,
                smooth_iterations: 3,
            },
        );
        eprintln!(
            "  shell ({label}): {} tris / {} verts, stride {} ({:.3} mm cells),              smoothing moved <= {:.4} mm, surface |J| {:.3e}..{:.3e}",
            m.triangle_count, m.vertex_count, m.stride, m.cell_mm, m.max_shift_mm,
            m.scalar_min, m.scalar_max
        );
    }

    // How unevenly is the current actually distributed?
    {
        let mut v: Vec<f32> = f.scalars.clone();
        v.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap());
        let at = |q: f64| v[((q / 100.0) * (v.len() - 1) as f64) as usize];
        eprintln!(
            "  |J| ladder: p0.1 {:.3e}  p1 {:.3e}  p5 {:.3e}  p25 {:.3e}  p50 {:.3e}",
            at(0.1), at(1.0), at(5.0), at(25.0), at(50.0)
        );
        eprintln!(
            "              p75 {:.3e}  p95 {:.3e}  p99 {:.3e}  p99.9 {:.3e}  max {:.3e}",
            at(75.0), at(95.0), at(99.0), at(99.9), v[v.len() - 1]
        );
        eprintln!(
            "  spread: max/min = {:.0}x,  p99/p50 = {:.2}x,  p50/p1 = {:.1}x",
            v[v.len() - 1] / v[0].max(1e-30),
            at(99.0) / at(50.0),
            at(50.0) / at(1.0)
        );
        // Lorenz-style: what share of the volume carries what share of |J|dV?
        let total: f64 = v.iter().map(|&x| x as f64).sum();
        eprintln!("  share of the |J| volume-integral, by volume decile (weakest first):");
        let mut acc = 0f64;
        for d in 1..=10 {
            let hi = (d * v.len()) / 10;
            let lo = ((d - 1) * v.len()) / 10;
            let part: f64 = v[lo..hi].iter().map(|&x| x as f64).sum();
            acc += part;
            eprintln!(
                "    decile {:>2}: {:>5.2} % of the integral   (cumulative {:>6.2} %)",
                d, 100.0 * part / total, 100.0 * acc / total
            );
        }
    }

    // Feature fields: how much dynamic range is there to colour by?
    for kind in [
        Derived::Curvature,
        Derived::Transverse,
        Derived::Crowding,
        Derived::Alignment,
    ] {
        let d = dv::get(9001, f, kind, 0);
        let sm = dv::summarise(&d);
        eprintln!(
            "  {:<20} p50 {:>10.4} p95 {:>10.4} p99 {:>10.4} max {:>10.4} {:<5} defined on {:.1} %",
            sm.label,
            sm.p50,
            sm.p95,
            sm.p99,
            sm.max,
            sm.unit,
            100.0 * sm.defined as f64 / (sm.defined + sm.undefined) as f64,
        );
    }

    // Placement cost at display density: the panel has to stay responsive.
    for (label, placement, budget) in [
        ("blue noise 60k", an::Placement::Poisson, 60_000usize),
        ("blue noise 250k", an::Placement::Poisson, 250_000),
        ("feature-led 60k", an::Placement::PoissonWeighted, 60_000),
        ("lattice 60k", an::Placement::Lattice, 60_000),
    ] {
        let t0 = std::time::Instant::now();
        let (m, _) = an::glyphs(
            9001,
            f,
            &an::GlyphOptions {
                budget,
                stride: None,
                spacing_mm: None,
                placement,
                color_by: Derived::Curvature,
                weight_by: Derived::Curvature,
                axis: 0,
                min_magnitude_frac: 0.0,
                min_color_percentile: 0.0,
                clip_axis: None,
                clip_pos: None,
                clip_thickness: None,
            },
        );
        eprintln!(
            "  {label:<16} {:>7} glyphs, spacing {:.3} mm, {:>6} ms",
            m.count,
            m.sample_spacing,
            t0.elapsed().as_millis()
        );
    }

    // Charge conservation along each axis: a real check on the export itself.
    for axis in 0..3 {
        let c = an::plane_currents(f, axis, 3);
        let live = c.areas.iter().filter(|&&a| a > 0.0).count();
        eprintln!(
            "  I through {}-planes: mean {:+.4} mA over {} live planes, scatter {:.1} %",
            ["X", "Y", "Z"][axis],
            c.mean * 1e3,
            live,
            100.0 * c.scatter
        );
    }
}

/// The frontend decodes these blobs by pointer arithmetic (`lib/ansysGrid.ts`),
/// so the byte layout is a contract between the two halves. Pin it here: a
/// silent change on the Rust side would otherwise surface as garbled geometry
/// in the viewport rather than as a failing build.
#[test]
fn binary_payload_layouts_match_the_frontend_decoder() {
    let p = tmp("layout");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let f = &g.field;

    // Glyphs: u32 count | u32 stride | f32[count*3] pos | f32[count*3] vec
    let (gm, gb) = an::glyphs(
        2,
        f,
        &an::GlyphOptions {
            budget: 300,
            stride: None,
            spacing_mm: None,
            placement: an::Placement::Lattice,
            color_by: Derived::Magnitude,
            weight_by: Derived::Curvature,
            axis: 0,
            min_magnitude_frac: 0.0,
            min_color_percentile: 0.0,
            clip_axis: None,
            clip_pos: None,
            clip_thickness: None,
        },
    );
    assert_eq!(gb.len(), 8 + gm.count * 28);
    assert_eq!(u32::from_le_bytes(gb[0..4].try_into().unwrap()) as usize, gm.count);
    assert_eq!(u32::from_le_bytes(gb[4..8].try_into().unwrap()) as usize, gm.stride);

    // Streamlines: u32 lines | u32 points | u32[lines] counts
    //            | f32[points*3] pos | f32[points] magnitudes
    let (sm, sb) = an::streamlines(
        f,
        &an::StreamlineOptions {
            seed_mode: an::SeedMode::Uniform,
            count: 40,
            max_length_mm: 20.0,
            step_frac: 0.5,
            bidirectional: true,
            rake_axis: None,
            rake_pos: None,
            points: None,
            min_magnitude_frac: 0.0,
        },
    )
    .unwrap();
    assert_eq!(sb.len(), 8 + sm.line_count * 4 + sm.point_count * 16);
    assert_eq!(u32::from_le_bytes(sb[0..4].try_into().unwrap()) as usize, sm.line_count);
    assert_eq!(u32::from_le_bytes(sb[4..8].try_into().unwrap()) as usize, sm.point_count);
    // The per-line vertex counts must add up to the declared total, or the
    // frontend walks off the end of the position array.
    let mut sum = 0usize;
    for i in 0..sm.line_count {
        let o = 8 + i * 4;
        sum += u32::from_le_bytes(sb[o..o + 4].try_into().unwrap()) as usize;
    }
    assert_eq!(sum, sm.point_count, "per-line counts must sum to point_count");

    // Slice: u32 nu | u32 nv | f32[nu*nv] scalars | f32[nu*nv] occupancy
    let (slm, slb) = an::slice(f, 0, 5.0, 2);
    assert_eq!(slb.len(), 8 + slm.nu * slm.nv * 8);
    assert_eq!(u32::from_le_bytes(slb[0..4].try_into().unwrap()) as usize, slm.nu);
    assert_eq!(u32::from_le_bytes(slb[4..8].try_into().unwrap()) as usize, slm.nv);
    assert!(slm.covered > 0, "a slice through the middle must hit conductor");

    let _ = std::fs::remove_file(&p);
}

/// Write a *closed* cylinder: radius `r_mm` along X but spanning only
/// x in [2, 8] of a 10 mm box, so the body never touches the export walls and
/// the extracted shell must come out sealed at both ends.
fn write_closed_cylinder(path: &std::path::Path, r_mm: f64, j0: f64) -> (f64, f64) {
    let (lx, ly, lz) = (10.0f64, 8.0, 8.0);
    let h = 0.2f64;
    let (x0, x1) = (2.0f64, 8.0);
    let dims = [
        (lx / h) as usize + 1,
        (ly / h) as usize + 1,
        (lz / h) as usize + 1,
    ];
    let (cy, cz) = (ly / 2.0, lz / 2.0);
    let mut s = format!(
        "Grid Output Min: [0mm 0mm 0mm] Max: [{lx}mm {ly}mm {lz}mm] Grid Size: [{h}mm {h}mm {h}mm]\n"
    );
    s.push_str("X, Y, Z, Vector data \"<Jx,Jy,Jz>\"\n");
    for ix in 0..dims[0] {
        for iy in 0..dims[1] {
            for iz in 0..dims[2] {
                let (x, y, z) = (ix as f64 * h, iy as f64 * h, iz as f64 * h);
                let rr = ((y - cy).powi(2) + (z - cz).powi(2)).sqrt();
                s.push_str(&format!(
                    "{:.16e} {:.16e} {:.16e}  ",
                    x * 1e-3,
                    y * 1e-3,
                    z * 1e-3
                ));
                if rr <= r_mm && (x0..=x1).contains(&x) {
                    s.push_str(&format!("{j0:.16e} 0.0e+00 0.0e+00\n"));
                } else {
                    s.push_str("Nan Nan Nan\n");
                }
            }
        }
    }
    std::fs::write(path, s).unwrap();
    (x0, x1)
}

/// Decode the surface payload into (positions, normals, scalars, indices).
fn decode_surface(blob: &[u8], m: &sf::SurfaceMeta) -> (Vec<[f32; 3]>, Vec<f32>, Vec<[u32; 3]>) {
    let rf = |o: usize| f32::from_le_bytes(blob[o..o + 4].try_into().unwrap());
    let ru = |o: usize| u32::from_le_bytes(blob[o..o + 4].try_into().unwrap());
    let v = m.vertex_count;
    let t = m.triangle_count;
    let mut pos = Vec::with_capacity(v);
    let mut o = 8;
    for i in 0..v {
        pos.push([rf(o + i * 12), rf(o + i * 12 + 4), rf(o + i * 12 + 8)]);
    }
    o += v * 12; // positions
    o += v * 12; // normals
    let mut scal = Vec::with_capacity(v);
    for i in 0..v {
        scal.push(rf(o + i * 4));
    }
    o += v * 4;
    let mut idx = Vec::with_capacity(t);
    for i in 0..t {
        idx.push([ru(o + i * 12), ru(o + i * 12 + 4), ru(o + i * 12 + 8)]);
    }
    (pos, scal, idx)
}

/// The shell must be a closed, consistently-outward-wound manifold whose
/// enclosed volume matches the body it came from.
///
/// Signed volume via the divergence theorem tests three things at once: it is
/// only correct if the mesh is watertight, only positive if the winding is
/// outward, and only accurate if the geometry is right. Cheaper and stricter
/// than checking any of them separately.
#[test]
fn extracted_shell_is_closed_outward_and_encloses_the_right_volume() {
    let p = tmp("surface");
    let r = 2.0f64;
    let (x0, x1) = write_closed_cylinder(&p, r, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    let (meta, blob) = sf::conductor_surface(
        &g.field,
        &sf::SurfaceOptions {
            stride: Some(1),
            budget_tris: 0,
            // No smoothing: this test is about the extraction, not the polish.
            smooth_iterations: 0,
        },
    );
    assert!(meta.triangle_count > 1000, "only {} triangles", meta.triangle_count);
    assert_eq!(meta.max_shift_mm, 0.0, "no smoothing was requested");

    let (pos, _scal, idx) = decode_surface(&blob, &meta);
    assert_eq!(idx.len(), meta.triangle_count);
    assert_eq!(pos.len(), meta.vertex_count);

    // Every directed edge must appear exactly once, and its reverse exactly
    // once -- the definition of a closed, consistently oriented manifold.
    use std::collections::HashMap;
    let mut edges: HashMap<(u32, u32), i32> = HashMap::new();
    for t in &idx {
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            let key = if a < b { (a, b) } else { (b, a) };
            *edges.entry(key).or_insert(0) += if a < b { 1 } else { -1 };
        }
    }
    let unbalanced = edges.values().filter(|&&c| c != 0).count();
    assert_eq!(unbalanced, 0, "{unbalanced} edges are not shared by two oppositely-wound triangles");

    // Enclosed volume: sum of signed tetrahedron volumes to the origin.
    let mut vol = 0f64;
    for t in &idx {
        let a = pos[t[0] as usize];
        let b = pos[t[1] as usize];
        let c = pos[t[2] as usize];
        let cross = [
            (b[1] - a[1]) as f64 * (c[2] - a[2]) as f64 - (b[2] - a[2]) as f64 * (c[1] - a[1]) as f64,
            (b[2] - a[2]) as f64 * (c[0] - a[0]) as f64 - (b[0] - a[0]) as f64 * (c[2] - a[2]) as f64,
            (b[0] - a[0]) as f64 * (c[1] - a[1]) as f64 - (b[1] - a[1]) as f64 * (c[0] - a[0]) as f64,
        ];
        vol += (a[0] as f64 * cross[0] + a[1] as f64 * cross[1] + a[2] as f64 * cross[2]) / 6.0;
    }

    let analytic = std::f64::consts::PI * r * r * (x1 - x0);
    assert!(vol > 0.0, "shell is wound inward: signed volume {vol:.3} mm^3");
    assert!(
        (vol - analytic).abs() / analytic < 0.10,
        "enclosed volume {vol:.3} mm^3 vs analytic {analytic:.3} mm^3"
    );

    // And it must agree with what the mask itself says the body is.
    let mask_vol = g.field.conductor_volume();
    assert!(
        (vol - mask_vol).abs() / mask_vol < 0.10,
        "shell volume {vol:.3} disagrees with mask volume {mask_vol:.3}"
    );
    let _ = std::fs::remove_file(&p);
}

/// Smoothing must tidy the staircase without moving the surface further than
/// the half-cell tolerance the rest of the pipeline already carries, and
/// without deflating the body (which is the whole reason for Taubin over a
/// plain Laplacian).
#[test]
fn smoothing_stays_within_half_a_cell_and_preserves_volume() {
    let p = tmp("surface_smooth");
    let r = 2.0f64;
    write_closed_cylinder(&p, r, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    let volume_of = |m: &sf::SurfaceMeta, blob: &[u8]| -> f64 {
        let (pos, _, idx) = decode_surface(blob, m);
        let mut vol = 0f64;
        for t in &idx {
            let a = pos[t[0] as usize];
            let b = pos[t[1] as usize];
            let c = pos[t[2] as usize];
            let cr = [
                (b[1] - a[1]) as f64 * (c[2] - a[2]) as f64 - (b[2] - a[2]) as f64 * (c[1] - a[1]) as f64,
                (b[2] - a[2]) as f64 * (c[0] - a[0]) as f64 - (b[0] - a[0]) as f64 * (c[2] - a[2]) as f64,
                (b[0] - a[0]) as f64 * (c[1] - a[1]) as f64 - (b[1] - a[1]) as f64 * (c[0] - a[0]) as f64,
            ];
            vol += (a[0] as f64 * cr[0] + a[1] as f64 * cr[1] + a[2] as f64 * cr[2]) / 6.0;
        }
        vol
    };

    let opts = |it: usize| sf::SurfaceOptions {
        stride: Some(1),
        budget_tris: 0,
        smooth_iterations: it,
    };
    let (m0, b0) = sf::conductor_surface(&g.field, &opts(0));
    let (m1, b1) = sf::conductor_surface(&g.field, &opts(4));

    assert_eq!(m0.vertex_count, m1.vertex_count, "smoothing must not change topology");
    let half_cell = g.field.mean_step() * 0.5;
    assert!(
        m1.max_shift_mm <= half_cell + 1e-4,
        "smoothing moved a vertex {:.4} mm, past the {:.4} mm half-cell tolerance",
        m1.max_shift_mm,
        half_cell
    );
    assert!(m1.max_shift_mm > 0.0, "4 iterations should have moved something");

    let (v0, v1) = (volume_of(&m0, &b0), volume_of(&m1, &b1));
    assert!(
        (v1 - v0).abs() / v0 < 0.05,
        "Taubin deflated the body: {v0:.3} -> {v1:.3} mm^3"
    );
    let _ = std::fs::remove_file(&p);
}

/// Scanning a folder that holds AEDT projects but no exports must come back
/// with an explanation, not just an empty list. Point `ANSYS_TEST_FOLDER` at a
/// real study directory to check it against one.
#[test]
fn folder_scan_explains_an_empty_result() {
    let Ok(folder) = std::env::var("ANSYS_TEST_FOLDER") else {
        eprintln!("ANSYS_TEST_FOLDER not set - skipping folder-scan check");
        return;
    };
    let r = tauri::async_runtime::block_on(crate::ansys_cmd::ansys_scan_folder(
        folder.clone(),
        true,
    ))
    .expect("scan should succeed on a real directory");
    eprintln!(
        "
{folder}
  {} exports, {} dirs walked, {} candidates opened, {} rejected
           projects: {:?}
  root is an .aedtresults folder: {}",
        r.entries.len(),
        r.dirs_scanned,
        r.examined,
        r.rejected,
        r.projects,
        r.root_is_results_folder,
    );
    // Whatever it found, it must be able to account for itself.
    assert!(r.dirs_scanned > 0, "scan reported walking no directories at all");
}


/// Write a synthetic grid export from an arbitrary field function.
///
/// `field(x, y, z) -> Option<[f64; 3]>` returns `None` outside the conductor,
/// which the writer emits as `Nan` exactly as AEDT does.
fn write_field<F>(
    path: &std::path::Path,
    extent: [f64; 3],
    h: f64,
    field: F,
) -> [usize; 3]
where
    F: Fn(f64, f64, f64) -> Option<[f64; 3]>,
{
    let dims = [
        (extent[0] / h) as usize + 1,
        (extent[1] / h) as usize + 1,
        (extent[2] / h) as usize + 1,
    ];
    let mut s = format!(
        "Grid Output Min: [0mm 0mm 0mm] Max: [{}mm {}mm {}mm] Grid Size: [{h}mm {h}mm {h}mm]\n",
        extent[0], extent[1], extent[2]
    );
    s.push_str("X, Y, Z, Vector data \"<Jx,Jy,Jz>\"\n");
    for ix in 0..dims[0] {
        for iy in 0..dims[1] {
            for iz in 0..dims[2] {
                let (x, y, z) = (ix as f64 * h, iy as f64 * h, iz as f64 * h);
                s.push_str(&format!(
                    "{:.16e} {:.16e} {:.16e}  ",
                    x * 1e-3,
                    y * 1e-3,
                    z * 1e-3
                ));
                match field(x, y, z) {
                    Some(v) => s.push_str(&format!("{:.10e} {:.10e} {:.10e}\n", v[0], v[1], v[2])),
                    None => s.push_str("Nan Nan Nan\n"),
                }
            }
        }
    }
    std::fs::write(path, s).unwrap();
    dims
}

/// Field-line curvature must reproduce its closed form.
///
/// For a purely circular field about the z axis, the field line through radius
/// r *is* a circle of radius r, so its curvature is exactly 1/r. That gives a
/// analytic target that varies across the domain — a much stronger check than
/// "straight flow gives zero", which a stencil could pass while being wrong
/// everywhere else.
#[test]
fn curvature_matches_the_analytic_value_for_circular_flow() {
    let p = tmp("curv_ring");
    let (cx, cy) = (6.0f64, 6.0);
    let (r_in, r_out) = (2.0f64, 5.0);
    write_field(&p, [12.0, 12.0, 1.2], 0.1, |x, y, _z| {
        let (dx, dy) = (x - cx, y - cy);
        let r = (dx * dx + dy * dy).sqrt();
        if r < r_in || r > r_out {
            return None;
        }
        // Unit-speed circulation: direction is what curvature depends on.
        Some([-dy / r * 1.0e4, dx / r * 1.0e4, 0.0])
    });

    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let f = &g.field;
    let d = dv::get(901, f, Derived::Curvature, 0);

    // Compare cell by cell against 1/r, over the interior where the stencil is
    // fully inside the ring.
    let mut errs: Vec<f32> = Vec::new();
    for ix in 0..f.dims[0] {
        for iy in 0..f.dims[1] {
            for iz in 0..f.dims[2] {
                let Some(sl) = f.slot(f.linear(ix, iy, iz)) else {
                    continue;
                };
                let k = d.values[sl];
                if !k.is_finite() {
                    continue;
                }
                let pos = f.pos(ix, iy, iz);
                let r = (((pos[0] as f64) - cx).powi(2) + ((pos[1] as f64) - cy).powi(2)).sqrt();
                // Stay a couple of cells clear of both walls.
                if r < r_in + 0.3 || r > r_out - 0.3 {
                    continue;
                }
                let expect = 1.0 / r as f32;
                errs.push(((k - expect) / expect).abs());
            }
        }
    }
    assert!(errs.len() > 1000, "only {} interior samples", errs.len());
    errs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = errs[errs.len() / 2];
    let p95 = errs[(errs.len() as f64 * 0.95) as usize];
    assert!(
        median < 0.02,
        "median curvature error {:.1} % against 1/r",
        median * 100.0
    );
    assert!(p95 < 0.08, "p95 curvature error {:.1} %", p95 * 100.0);
    let _ = std::fs::remove_file(&p);
}

/// The whole point of the feature fields: they must vanish where the flow is
/// uniform, or they cannot pick features out of a scaffold's straight interior.
#[test]
fn feature_fields_vanish_in_uniform_flow() {
    let p = tmp("curv_straight");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let f = &g.field;

    for kind in [Derived::Curvature, Derived::Crowding, Derived::Transverse] {
        let d = dv::get(902, f, kind, 0);
        // The cylinder carries a uniform axial current, so every feature field
        // must be ~0 wherever it is defined at all.
        assert!(
            d.percentile(99.0) < 1e-3,
            "{:?} p99 = {:.3e} in strictly uniform flow",
            kind,
            d.percentile(99.0)
        );
        assert!(d.values.len() == f.valid_count);
    }

    // Alignment, by contrast, must be 1: the flow is entirely along X.
    let a = dv::get(902, f, Derived::Alignment, 0);
    assert!(
        (a.percentile(50.0) - 1.0).abs() < 1e-3,
        "axial alignment median {} for flow along X",
        a.percentile(50.0)
    );
    let _ = std::fs::remove_file(&p);
}

/// Blue-noise placement must honour its own spacing and hit the budget.
///
/// The minimum-distance property is the whole reason for using it over a
/// lattice: it is what removes the rows-of-arrows look without biasing density.
#[test]
fn blue_noise_glyphs_respect_their_spacing() {
    let p = tmp("bluenoise");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    let (meta, blob) = an::glyphs(
        903,
        &g.field,
        &an::GlyphOptions {
            budget: 4000,
            stride: None,
            spacing_mm: None,
            placement: an::Placement::Poisson,
            color_by: Derived::Magnitude,
            weight_by: Derived::Curvature,
            axis: 0,
            min_magnitude_frac: 0.0,
            min_color_percentile: 0.0,
            clip_axis: None,
            clip_pos: None,
            clip_thickness: None,
        },
    );
    assert!(meta.count > 1500, "only {} glyphs placed", meta.count);
    assert!(meta.count <= 4000);
    assert_eq!(meta.stride, 0, "poisson placement is not lattice-based");
    assert_eq!(blob.len(), 8 + meta.count * 28);

    // No two samples closer than the reported spacing.
    let rd = |i: usize| f32::from_le_bytes(blob[i..i + 4].try_into().unwrap());
    let pts: Vec<[f32; 3]> = (0..meta.count)
        .map(|i| [rd(8 + i * 12), rd(8 + i * 12 + 4), rd(8 + i * 12 + 8)])
        .collect();
    let r = meta.sample_spacing;
    let mut worst = f32::INFINITY;
    // Checking every pair is O(n^2); a strided sample of pairs is enough to
    // catch a broken spacing rule.
    for i in (0..pts.len()).step_by(7) {
        for j in (i + 1)..pts.len() {
            let d2 = (pts[i][0] - pts[j][0]).powi(2)
                + (pts[i][1] - pts[j][1]).powi(2)
                + (pts[i][2] - pts[j][2]).powi(2);
            worst = worst.min(d2.sqrt());
        }
    }
    assert!(
        worst >= r * 0.99,
        "two glyphs {worst:.4} mm apart, below the {r:.4} mm Poisson radius"
    );
    let _ = std::fs::remove_file(&p);
}

/// A named spacing must be the spacing, not a hint.
///
/// AEDT's own control is `ArrowSpacing` in millimetres, so matching one of its
/// plots means asking for the same number and getting it. The budget stays a
/// ceiling rather than a target: a spacing that asks for more arrows than the
/// ceiling allows must truncate the picture, not silently spread the arrows
/// apart to fit — the first is visible and reported, the second is a lie about
/// the density.
#[test]
fn a_named_glyph_spacing_is_honoured_exactly() {
    let p = tmp("spacing_named");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();

    let ask = 0.25f32;
    let opts = |spacing: Option<f32>, budget: usize| an::GlyphOptions {
        budget,
        stride: None,
        spacing_mm: spacing,
        placement: an::Placement::Poisson,
        color_by: Derived::Magnitude,
        weight_by: Derived::Curvature,
        axis: 0,
        min_magnitude_frac: 0.0,
        min_color_percentile: 0.0,
        clip_axis: None,
        clip_pos: None,
        clip_thickness: None,
    };

    let (meta, blob) = an::glyphs(9031, &g.field, &opts(Some(ask), 1_000_000));
    assert!(
        (meta.sample_spacing - ask).abs() < 1e-6,
        "asked {ask} mm, reported {} mm",
        meta.sample_spacing
    );
    assert!(meta.count > 0, "a 0.25 mm spacing placed nothing");

    // The spacing is a real minimum distance, not a label on the metadata.
    let rd = |i: usize| f32::from_le_bytes(blob[i..i + 4].try_into().unwrap());
    let pts: Vec<[f32; 3]> = (0..meta.count)
        .map(|i| [rd(8 + i * 12), rd(8 + i * 12 + 4), rd(8 + i * 12 + 8)])
        .collect();
    let mut worst = f32::INFINITY;
    for i in (0..pts.len()).step_by(7) {
        for j in (i + 1)..pts.len() {
            let d2 = (pts[i][0] - pts[j][0]).powi(2)
                + (pts[i][1] - pts[j][1]).powi(2)
                + (pts[i][2] - pts[j][2]).powi(2);
            worst = worst.min(d2.sqrt());
        }
    }
    assert!(
        worst >= ask * 0.99,
        "two glyphs {worst:.4} mm apart under a {ask} mm spacing"
    );

    // Halving the spacing must raise the count, or the number means nothing.
    let (fine, _) = an::glyphs(9032, &g.field, &opts(Some(ask * 0.5), 1_000_000));
    assert!(
        fine.count > meta.count,
        "{} glyphs at {} mm vs {} at {ask} mm",
        fine.count,
        ask * 0.5,
        meta.count
    );

    // The budget still caps, and the spacing is not widened to make room.
    let capped = meta.count / 2;
    let (cut, _) = an::glyphs(9033, &g.field, &opts(Some(ask), capped));
    assert!(cut.count <= capped, "budget overrun: {}", cut.count);
    assert!(
        (cut.sample_spacing - ask).abs() < 1e-6,
        "spacing moved to {} mm when the budget bit",
        cut.sample_spacing
    );

    let _ = std::fs::remove_file(&p);
}

/// A spacing finer than the export cell must still be honoured.
///
/// The sampler used to offer one candidate point per lattice cell, which put a
/// hard ceiling of one arrow per cell on every picture it could draw. That is
/// exactly where a solver's own section figure lives: it wants arrows about a
/// cell apart, and asking for that produced a sparse, visibly gridded field
/// instead — the survivors of one-per-cell sitting a lattice step from each
/// other. The field is interpolable everywhere, so the ceiling was an artefact
/// of the loop, not of the data.
#[test]
fn spacing_finer_than_a_cell_is_still_honoured() {
    let p = tmp("subcell");
    // 0.05 mm cells, matching the exports this is used on.
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let cell = g.field.mean_step();

    let opts = |spacing: f32| an::GlyphOptions {
        budget: 2_000_000,
        stride: None,
        spacing_mm: Some(spacing),
        placement: an::Placement::Poisson,
        color_by: Derived::Magnitude,
        weight_by: Derived::Curvature,
        axis: 0,
        min_magnitude_frac: 0.0,
        min_color_percentile: 0.0,
        clip_axis: None,
        clip_pos: None,
        clip_thickness: None,
    };

    let (coarse, _) = an::glyphs(9101, &g.field, &opts(cell * 3.0));
    let (fine, _) = an::glyphs(9102, &g.field, &opts(cell * 1.2));

    // Density goes as 1/r^3, so cutting the spacing by 2.5 should multiply the
    // count by roughly fifteen. Anything near 1 means the per-cell ceiling is
    // still in force.
    let ratio = fine.count as f64 / coarse.count.max(1) as f64;
    assert!(
        ratio > 6.0,
        "sub-cell spacing gained almost nothing: {} -> {} glyphs (x{ratio:.1})",
        coarse.count,
        fine.count
    );
    // And it is still a real minimum distance, not just more points.
    assert!(
        (fine.sample_spacing - cell * 1.2).abs() < 1e-6,
        "reported {} for a requested {}",
        fine.sample_spacing,
        cell * 1.2
    );

    let _ = std::fs::remove_file(&p);
}

/// Blue-noise glyphs must sit at continuous positions, not on export nodes.
///
/// Decorrelating *which* cells are picked is not enough: if every arrow still
/// lands exactly on a lattice node, the positions stay quantised to the export
/// grid, and on a periodic scaffold that residue is what reads as "rows".
#[test]
fn blue_noise_glyphs_are_not_stuck_to_lattice_nodes() {
    let p = tmp("jitter");
    write_cylinder(&p, 2.0, 1.0e4);
    let g = load_grid(p.to_str().unwrap(), |_| {}).unwrap();
    let f = &g.field;

    let (meta, blob) = an::glyphs(
        904,
        f,
        &an::GlyphOptions {
            budget: 3000,
            stride: None,
            spacing_mm: None,
            placement: an::Placement::Poisson,
            color_by: Derived::Magnitude,
            weight_by: Derived::Curvature,
            axis: 0,
            min_magnitude_frac: 0.0,
            min_color_percentile: 0.0,
            clip_axis: None,
            clip_pos: None,
            clip_thickness: None,
        },
    );
    assert!(meta.count > 500);

    let rd = |i: usize| f32::from_le_bytes(blob[i..i + 4].try_into().unwrap());
    let mut on_node = 0usize;
    let mut max_off = 0f32;
    for i in 0..meta.count {
        let mut worst = 0f32;
        for a in 0..3 {
            let v = rd(8 + i * 12 + a * 4);
            let frac = (v - f.origin[a]) / f.step[a];
            // Distance to the nearest lattice plane, in cells.
            let d = (frac - frac.round()).abs();
            worst = worst.max(d);
        }
        if worst < 0.01 {
            on_node += 1;
        }
        max_off = max_off.max(worst);
    }
    let frac_on_node = on_node as f32 / meta.count as f32;
    assert!(
        frac_on_node < 0.05,
        "{:.0} % of glyphs sit exactly on lattice nodes - positions are still quantised",
        frac_on_node * 100.0
    );
    assert!(
        max_off > 0.4,
        "largest off-node offset only {max_off:.3} cells; the jitter is not spanning the cell"
    );
    let _ = std::fs::remove_file(&p);
}
