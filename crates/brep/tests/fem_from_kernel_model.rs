//! The built-in FEM solved on the KERNEL's solid model.
//!
//! The voxel mesher rasterises `cadcore::union::LatticeModel` — the fused tubes
//! with flat trimmed terminals, i.e. the solid the B-Rep export writes — and
//! the current has to agree with Ansys Maxwell solving that very export
//! (6 mm orthogonal grid, 4 layers, trimmed to y ∈ [1, 5], 5 V, σ = 64.1 S/m:
//! Maxwell gives I = 0.2725 A; see `out/universal/verification`).

use brep::{extract_toolpaths, scaffold_lattice, BrepParams};
use fem_solver::mesh::SolidOracle;
use fem_solver::types::*;
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

const MAXWELL_CURRENT_A: f64 = 0.2725;

fn input(h: f32) -> SimulationInput {
    SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 5.0,
        input_current: 0.0,
        sigma_scaffold: 64.1,
        sigma_silver: 6.3e7,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::Y,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: 0.55,
        // the electrodes touch the flat cut faces: one voxel layer at each end
        contact_depth: Some(h * 0.6),
        mesh: MeshSettings {
            target_element_size: h,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: false,
        },
        solver: SolverSettings { max_iterations: 100_000, ..SolverSettings::default() },
        max_glyphs: 0,
    }
}

#[test]
fn builtin_fem_on_the_kernel_model_agrees_with_maxwell() {
    let sp = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: 6.0,
        structure_width: 6.0,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.35,
        layer_count: 4,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: 0.275,
        line_path_radius: 0.5,
        structure_length: 6.0,
        structure_width: 6.0,
        trim_enabled: true,
        trim_offset: 1.0,
        ..BrepParams::default()
    };
    let lattice = scaffold_lattice(&tps, &bp).expect("a generated grid is a kernel lattice");
    assert_eq!(lattice.filaments.len(), 4);
    assert_eq!(lattice.keep.len(), 2, "two terminal planes");

    // the model itself: trimmed flat at y = 1 and y = 5, volume of the export
    let model = lattice.model(0.0);
    let v = model.sampled_volume([150, 150, 40]);
    assert!((v - 20.66).abs() < 0.2, "kernel model volume {v} mm³ (export: 20.66)");

    // The solver works in millimetres: σ goes in as S/mm.  Its Dirichlet
    // electrodes take the whole first voxel layer at each end, so the
    // conducting length is 4 mm − 2h; Maxwell's plates sit on the cut faces.
    let run = |h: f32| -> f64 {
        let mut inp = input(h);
        inp.sigma_scaffold = 64.1e-3;
        let (lo, hi) = model.bounds();
        let make = |extra: f32| -> Box<dyn Fn([f32; 3]) -> bool + Send + Sync> {
            let m = lattice.model(extra as f64);
            Box::new(move |p: [f32; 3]| m.contains(brep::KernelPoint::new(p[0] as f64, p[1] as f64, p[2] as f64)))
        };
        let solid = SolidOracle {
            lo: [lo.x as f32, 1.0, lo.z as f32],
            hi: [hi.x as f32, 5.0, hi.z as f32],
            make: &make,
        };
        let mesh = fem_solver::generate_mesh_from_solid_with_progress(&solid, &inp, &|_, _| {})
            .expect("voxel family")
            .expect("mesh");
        let sim = fem_solver::solve_on_mesh(1, mesh, &inp).expect("solve");
        let s = &sim.summary;
        assert!(s.convergence.converged);
        let i_full_length = s.total_current * (4.0 - 2.0 * h as f64) / 4.0;
        eprintln!(
            "built-in FEM on the kernel model, h = {h}: I = {:.4} A ({:.4} A over the full 4 mm), {} elements",
            s.total_current, i_full_length, s.mesh.element_count
        );
        i_full_length
    };
    let coarse = run(0.05);
    let fine = run(0.03);
    for (name, i) in [("h = 0.05", coarse), ("h = 0.03", fine)] {
        let rel = (i - MAXWELL_CURRENT_A) / MAXWELL_CURRENT_A;
        eprintln!("{name}: {:+.1} % vs Maxwell {MAXWELL_CURRENT_A} A", rel * 100.0);
    }
    let rel = (fine - MAXWELL_CURRENT_A).abs() / MAXWELL_CURRENT_A;
    assert!(rel < 0.04, "I = {fine} A vs Maxwell {MAXWELL_CURRENT_A} A ({:.1} %)", rel * 100.0);
}
