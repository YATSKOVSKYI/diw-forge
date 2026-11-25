//! The conduction network against the published FEM.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example conduction_paper2
//! ```
//!
//! Paper 2 (Maxwell DC conduction, d = 0.55 mm, hℓ = 0.50 mm, 12 layers) gives
//! σ_FEM with `L_eff` measured across the two 0.3 mm silver plates; the plates
//! are ideal conductors, so the lattice itself conducts `σ_FEM · L₀ / L_eff`.
//! The solid fraction is the published lattice volume over `A · L₀`.
//!
//! Paper 1 gives the as-built cross-ply series hp = 1.0 … 1.6 mm; its σ is
//! printed as published (the plate correction is not stated there).

use scaffold_gen::conduction::advisor::{advise, AdviseOptions};
use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, ConductionReport, CurrentAxis, ModelConstants};
use scaffold_gen::params::TrimSide;
use scaffold_gen::{EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn base() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        filament_diameter: 0.55,
        layer_spacing: 0.50,
        layer_count: 12,
        edge_fit: EdgeFit::Flush,
        trim_offset: 0.275,
        trim_side: TrimSide::Both,
        line_path_radius: 0.0,
        ..PShapeScaffoldParams::default()
    }
}

fn trimmed(mut p: PShapeScaffoldParams) -> PShapeScaffoldParams {
    p.trim_enabled = true;
    p.trim_applied = true;
    p
}

fn orthogonal() -> PShapeScaffoldParams {
    trimmed(PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: 15.55,
        structure_width: 15.55,
        filament_spacing: 1.50,
        u_shape_width: 1.50,
        alternate_layer_rotation: true,
        ..base()
    })
}

fn diamond() -> PShapeScaffoldParams {
    trimmed(PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 15.55,
        structure_width: 15.55,
        filament_spacing: 1.515,
        u_shape_width: 1.515,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        alternate_layer_rotation: true,
        ..base()
    })
}

fn honeycomb() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        structure_length: 15.56,
        structure_width: 15.51,
        filament_spacing: 1.80,
        u_shape_width: 1.80,
        honeycomb_wall_length: 1.2,
        honeycomb_cell_angle: 120.0,
        ..base()
    }
}

fn row(name: &str, r: &ConductionReport, paper_sigma: Option<f64>, paper_phi: Option<f64>) {
    let f = &r.factors;
    let sens = r.robustness.junction_sensitivity.unwrap_or(f64::NAN);
    print!(
        "{name:<26} σ/σs {:.4}  φ {:.4}  η {:.3} │ U {:.3} τ {:.3} S {:.3} │ K_f {:.3} β {:.3} Ψ {:.3} │ hops {:.2} sens {:.3} dead {:.2} │ n {} it {} {:.0} ms",
        f.sigma_ratio, f.density, f.efficiency, f.utilization, f.tortuosity, f.straightness,
        f.fusion, f.junction, f.interlayer, r.junctions.hops, sens, r.robustness.dead_fraction,
        r.status.nodes, r.status.iterations, r.status.elapsed_ms,
    );
    if let (Some(s), Some(phi)) = (paper_sigma, paper_phi) {
        print!("  ║ FEM σ {:.4} ({:+.1} %)  η {:.3}", s, 100.0 * (f.sigma_ratio / s - 1.0), s / phi);
    }
    println!();
}

fn main() {
    let defaults = ModelConstants::default();
    let model = ModelConstants {
        fusion_gain: std::env::var("CF").ok().and_then(|v| v.parse().ok()).unwrap_or(defaults.fusion_gain),
        neck_gain: std::env::var("KC").ok().and_then(|v| v.parse().ok()).unwrap_or(defaults.neck_gain),
        neck_width: std::env::var("LEGACY").is_err(),
        fusion_angle: std::env::var("LEGACY").is_err(),
    };
    println!("model: fusion_gain {:.3}  neck_gain {:.3}\n", model.fusion_gain, model.neck_gain);
    let opts = |axis| AnalysisOptions { axis, junction_sensitivity: true, max_nodes: 2_000_000, model, ..Default::default() };

    // Paper 2 — σ_FEM · L₀/L_eff and V_eff / (A·L₀).
    let s_orth = 12.106 / 64.1 * 15.00 / 15.60;
    let s_dmd = 10.779 / 64.1 * 15.00 / 15.60;
    let s_hc = 11.979 / 64.1 * 15.51 / 16.11;
    let phi_orth = 472.946 / (94.07 * 15.00);
    let phi_dmd = 467.206 / (94.07 * 15.00);
    let phi_hc = 443.748 / (94.138 * 15.51);

    println!("── Paper 2 ─────────────────────────────────────────────────────────────");
    row("orthogonal ∥y (trimmed)", &analyze(&lattice_from_params(&orthogonal()), &opts(CurrentAxis::Y)), Some(s_orth), Some(phi_orth));
    row("diamond 45/135 ∥y (trim)", &analyze(&lattice_from_params(&diamond()), &opts(CurrentAxis::Y)), Some(s_dmd), Some(phi_dmd));
    let hc = honeycomb();
    row("honeycomb, I ∥ rows (x)", &analyze(&lattice_from_params(&hc), &opts(CurrentAxis::X)), Some(s_hc), Some(phi_hc));
    row("honeycomb, I ∥ bonds (y)", &analyze(&lattice_from_params(&hc), &opts(CurrentAxis::Y)), Some(s_hc), Some(phi_hc));
    let mut untrimmed = orthogonal();
    untrimmed.trim_applied = false;
    row("orthogonal ∥y (untrimmed)", &analyze(&lattice_from_params(&untrimmed), &opts(CurrentAxis::Y)), None, None);
    let mut dun = diamond();
    dun.trim_applied = false;
    row("diamond ∥y (untrimmed)", &analyze(&lattice_from_params(&dun), &opts(CurrentAxis::Y)), None, None);
    row("orthogonal ∥z", &analyze(&lattice_from_params(&orthogonal()), &opts(CurrentAxis::Z)), None, None);

    println!("\n── Paper 1 (as built, cross-ply, published σ_FEM/σs) ──────────────────");
    for (hp, hl, w, l_eff, sigma) in [
        (1.028f32, 0.437f32, 14.94f32, 15.00f32, 20.13f64),
        (1.212, 0.422, 15.09, 15.09, 17.36),
        (1.406, 0.416, 14.61, 14.61, 15.82),
        (1.600, 0.414, 14.95, 14.95, 14.10),
    ] {
        let p = trimmed(PShapeScaffoldParams {
            pattern: ScaffoldPattern::Orthogonal,
            structure_length: w,
            structure_width: l_eff + 0.55,
            filament_spacing: hp,
            u_shape_width: hp,
            layer_spacing: hl,
            alternate_layer_rotation: true,
            ..base()
        });
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        row(&format!("hp {hp:.3} hℓ {hl:.3}"), &r, Some(sigma / 64.1), Some(r.factors.density));
    }

    println!("\n── Dissertation hℓ series (cross-ply hp 1.204, W 15, L_eff 15.05) ─────");
    for (hl, eta) in [(0.50f32, 0.2265f64), (0.45, 0.2603), (0.40, 0.2977), (0.35, 0.3405)] {
        let p = trimmed(PShapeScaffoldParams {
            pattern: ScaffoldPattern::Orthogonal,
            structure_length: 15.0,
            structure_width: 15.05 + 0.55,
            filament_spacing: 1.204,
            u_shape_width: 1.204,
            layer_spacing: hl,
            alternate_layer_rotation: true,
            ..base()
        });
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        row(&format!("hℓ {hl:.2}"), &r, Some(eta), Some(r.factors.density));
    }

    println!("\n── Advisor on the paper diamond ────────────────────────────────────────");
    let rep = advise(&diamond(), &AdviseOptions { axis: CurrentAxis::Y, model, max_nodes: 200_000, ..Default::default() });
    println!("base σ/σs {:.4}  anisotropy x {:.4} y {:.4} z {:.4}  ({:.0} ms)",
        rep.base.factors.sigma_ratio, rep.anisotropy[0], rep.anisotropy[1], rep.anisotropy[2], rep.elapsed_ms);
    for s in &rep.suggestions {
        println!("  {:<24} {:>7.3} → {:<7.3} gain {:+6.1} %  Δφ {:+.3}  {:?}", s.id, s.from, s.to, 100.0 * s.gain, s.density_change, s.warnings);
    }
    for t in &rep.topologies {
        println!("  topology {:?} {:<22} σ/σs {:.4} φ {:.3} η {:.3} {}", t.pattern, t.note, t.factors.sigma_ratio, t.factors.density, t.factors.efficiency, if t.best { "★" } else { "" });
    }
}
