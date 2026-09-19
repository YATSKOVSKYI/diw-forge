//! The conduction network against the eleven Maxwell solutions of the
//! dissertation.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example conduction_paper2
//! CF=0.16 cargo run --release -p scaffold-gen --example conduction_paper2
//! ```
//!
//! Every model is rebuilt with the generator parameters of its DIW Forge
//! project (spacing series: `First_paper/Models/1.0/Frist-paper.scaffoldproj`,
//! current along x; layer-height series: `3-paper/3paper.scaffoldproj`;
//! topology series: the nominal lattices of paper 2).  Maxwell solved each
//! lattice between two silver plates at 5 V; the plates are ideal
//! conductors, so the lattice itself conducts
//!
//! ```text
//!   σ_lat / σ_s = (I / V) · L_lat / (A · σ_s)
//! ```
//!
//! with `L_lat` the lattice length between the plate faces (the reported
//! `L_eff` minus the plates) and `A` the envelope face.  `σ_s` is the value
//! entered in each project: 64.1 S/m for the spacing series, 64 S/m for the
//! other two.  The currents of the topology series are those of the solver
//! records, `I = P / V` from the dissipated power of the converged pass
//! (dissertation Table 5.3); the second manuscript interchanges the currents
//! of the diamond grid and the honeycomb.  The network reports the same
//! quantity over the envelope of the swept solid and its own current-weighted
//! length; on the trimmed lattices that is the conductance ratio itself.

use scaffold_gen::conduction::advisor::{advise, AdviseOptions};
use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis, ModelConstants};
use scaffold_gen::params::TrimSide;
use scaffold_gen::{EdgeFit, PShapeScaffoldParams, ScaffoldPattern, UTurnPhase};

struct Case {
    name: String,
    p: PShapeScaffoldParams,
    axis: CurrentAxis,
    /// Terminal current at 5 V, A.
    current: f64,
    sigma_s: f64,
    l_lat: f64,
    area: f64,
    /// Used to fit the fusion gain.
    cross_ply: bool,
}

fn cross_ply(length: f32, width: f32, pitch: f32, hl: f32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: length,
        structure_width: width,
        filament_diameter: 0.55,
        filament_spacing: pitch,
        u_shape_width: pitch,
        layer_spacing: hl,
        layer_count: 12,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        alternate_path_direction: true,
        edge_fit: EdgeFit::Flush,
        fit_to_structure: true,
        extend_leg_ends: true,
        clean_layer_start: true,
        trim_enabled: true,
        trim_applied: true,
        trim_offset: 0.275,
        ..PShapeScaffoldParams::default()
    }
}

fn cases() -> Vec<Case> {
    let mut out = Vec::new();
    // Spacing series (Chapter 3): rebuilt on the measured envelope, plates
    // recessed into the trimmed ends, so L_lat = L − 0.55 mm.
    for (hp, l, w, hl, i) in [
        (1.028f32, 15.00f32, 14.94f32, 0.437_272_7f32, 0.53729),
        (1.212, 15.09, 15.43, 0.421_818_2, 0.46058),
        (1.406, 14.61, 14.60, 0.416_363_6, 0.40550),
        (1.600, 14.95, 14.88, 0.413_636_4, 0.35774),
    ] {
        let mut p = cross_ply(l, w, hp, hl);
        p.u_turn_phase = UTurnPhase::Aligned;
        p.trim_side = TrimSide::BothX;
        out.push(Case {
            name: format!("spacing hp {hp:.3}"),
            p,
            axis: CurrentAxis::X,
            current: i,
            sigma_s: 64.1,
            l_lat: l as f64 - 0.55,
            area: w as f64 * (11.0 * hl as f64 + 0.55),
            cross_ply: true,
        });
    }
    // Layer-height series (Chapter 4): 15 × 15 mm, 13 filaments per layer,
    // trimmed by 0.275 mm, plates outside, L_lat = 14.45 mm.
    for (hl, trim, i) in [(0.50f32, 0.275f32, 0.437736), (0.45, 0.275, 0.457328), (0.40, 0.274, 0.470699), (0.35, 0.275, 0.478564)] {
        let mut p = cross_ply(15.0, 15.0, 1.204_166_7, hl);
        p.trim_offset = trim;
        p.trim_side = TrimSide::Both;
        out.push(Case {
            name: format!("layer height {hl:.2}"),
            p,
            axis: CurrentAxis::Y,
            current: i,
            sigma_s: 64.0,
            l_lat: 14.45,
            area: 15.0 * (11.0 * hl as f64 + 0.55),
            cross_ply: true,
        });
    }
    // Topology series (Chapter 5): nominal lattices, grids trimmed by 0.275 mm
    // (L_lat = 15.00 mm), honeycomb untrimmed (L_lat = 15.51 mm).
    let base = PShapeScaffoldParams {
        filament_diameter: 0.55,
        layer_spacing: 0.50,
        layer_count: 12,
        edge_fit: EdgeFit::Flush,
        line_path_radius: 0.0,
        alternate_layer_rotation: true,
        trim_enabled: true,
        trim_applied: true,
        trim_offset: 0.275,
        trim_side: TrimSide::Both,
        ..PShapeScaffoldParams::default()
    };
    out.push(Case {
        name: "orthogonal grid".into(),
        p: PShapeScaffoldParams {
            pattern: ScaffoldPattern::Orthogonal,
            structure_length: 15.55,
            structure_width: 15.55,
            filament_spacing: 1.50,
            u_shape_width: 1.50,
            ..base
        },
        axis: CurrentAxis::Y,
        current: 0.3639,
        sigma_s: 64.0,
        l_lat: 15.00,
        area: 94.07,
        cross_ply: true,
    });
    out.push(Case {
        name: "diamond grid ±45°".into(),
        p: PShapeScaffoldParams {
            pattern: ScaffoldPattern::Diamond,
            structure_length: 15.55,
            structure_width: 15.55,
            filament_spacing: 1.51,
            u_shape_width: 1.51,
            diamond_angle_1: 45.0,
            diamond_angle_2: 135.0,
            ..base
        },
        axis: CurrentAxis::Y,
        current: 0.3534,
        sigma_s: 64.0,
        l_lat: 15.00,
        area: 94.07,
        cross_ply: false,
    });
    // The solved honeycomb (Honey-cumb-test.stp) has 1.2 mm walls and carries
    // its current along the zigzag rows: the plates sit on the ends of the rows.
    out.push(Case {
        name: "zigzag honeycomb".into(),
        p: PShapeScaffoldParams {
            pattern: ScaffoldPattern::Honeycomb,
            structure_length: 15.51,
            structure_width: 15.56,
            filament_spacing: 1.80,
            u_shape_width: 1.80,
            honeycomb_wall_length: 1.2,
            honeycomb_cell_angle: 120.0,
            trim_enabled: false,
            trim_applied: false,
            ..base
        },
        axis: CurrentAxis::X,
        current: 0.3248,
        sigma_s: 64.0,
        l_lat: 15.51,
        area: 94.138,
        cross_ply: false,
    });
    out
}

fn main() {
    let defaults = ModelConstants::default();
    let model = ModelConstants {
        fusion_gain: std::env::var("CF").ok().and_then(|v| v.parse().ok()).unwrap_or(defaults.fusion_gain),
        neck_gain: std::env::var("KC").ok().and_then(|v| v.parse().ok()).unwrap_or(defaults.neck_gain),
    };
    println!("model: fusion_gain {:.3}  neck_gain {:.3}\n", model.fusion_gain, model.neck_gain);
    println!(
        "{:<22} {:>8} {:>8} {:>7} {:>7} │ {:>6} {:>6} {:>6} {:>6} │ {:>5} {:>5} │ {:>5} {:>6}",
        "model", "network", "Maxwell", "dev %", "G %", "φ", "S", "Ψ", "η", "sens", "χ", "nodes", "ms"
    );
    let (mut worst_fit, mut sq, mut n_fit) = (0.0f64, 0.0f64, 0usize);
    let mut others = Vec::new();
    for c in cases() {
        let r = analyze(
            &lattice_from_params(&c.p),
            &AnalysisOptions { axis: c.axis, junction_sensitivity: true, max_nodes: 2_000_000, model, ..Default::default() },
        );
        let f = &r.factors;
        let fem = c.current / 5.0 * c.l_lat / (c.area * c.sigma_s) * 1e3;
        let dev = f.sigma_ratio / fem - 1.0;
        // Conductance of the same lattice between the same two planes.
        let g_dev = r.conductance * c.sigma_s * 1e-3 / (c.current / 5.0) - 1.0;
        println!(
            "{:<22} {:>8.4} {:>8.4} {:>+7.1} {:>+7.1} │ {:>6.3} {:>6.3} {:>6.3} {:>6.3} │ {:>5.3} {:>5.2} │ {:>5} {:>6.1}",
            c.name, f.sigma_ratio, fem, 100.0 * dev, 100.0 * g_dev, f.density, f.straightness, f.interlayer,
            f.efficiency, r.robustness.junction_sensitivity.unwrap_or(f64::NAN),
            r.robustness.junction_free.unwrap_or(f64::NAN), r.status.nodes, r.status.elapsed_ms,
        );
        if c.cross_ply {
            worst_fit = worst_fit.max(dev.abs());
            sq += dev * dev;
            n_fit += 1;
        } else {
            others.push((c.name.clone(), dev));
        }
    }
    println!(
        "\ncross-ply models (fit set, {n_fit}): rms {:.1} %, largest {:.1} %",
        100.0 * (sq / n_fit as f64).sqrt(),
        100.0 * worst_fit
    );
    for (name, dev) in others {
        println!("{name} (not fitted): {:+.1} %", 100.0 * dev);
    }

    println!("\n── Advisor on the paper diamond ────────────────────────────────────────");
    let diamond = cases().into_iter().find(|c| c.name.starts_with("diamond")).unwrap();
    let rep = advise(&diamond.p, &AdviseOptions { axis: CurrentAxis::Y, model, max_nodes: 200_000, ..Default::default() });
    println!(
        "base σ/σs {:.4}  anisotropy x {:.4} y {:.4} z {:.4}  ({:.0} ms)",
        rep.base.factors.sigma_ratio, rep.anisotropy[0], rep.anisotropy[1], rep.anisotropy[2], rep.elapsed_ms
    );
    for s in &rep.suggestions {
        println!(
            "  {:<24} {:>7.3} → {:<7.3} gain {:+6.1} %  Δφ {:+.3}  {:?}",
            s.id, s.from, s.to, 100.0 * s.gain, s.density_change, s.warnings
        );
    }
    for t in &rep.topologies {
        println!(
            "  topology {:?} {:<22} σ/σs {:.4} φ {:.3} η {:.3} {}",
            t.pattern, t.note, t.factors.sigma_ratio, t.factors.density, t.factors.efficiency,
            if t.best { "★" } else { "" }
        );
    }
}
