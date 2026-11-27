//! Verification tests against analytical references.
//!
//! The canonical check is a homogeneous rectangular conductor between two
//! electrodes, for which Ohm's law gives `R = L / (σ·A)` exactly.  Trilinear
//! hexes reproduce the resulting linear potential field exactly, so the FEM
//! result must match the analytical value to solver tolerance at any
//! resolution.

use crate::mesh::build_solid_box;
use crate::types::*;
use crate::{post, solve_on_mesh};

/// Minimal input for a block test: σ, ΔV, axis X, thin contact bands so only
/// the extreme face plane is a Dirichlet contact (→ full length conducts).
fn block_input(sigma: f64, voltage: f64, h: f32) -> SimulationInput {
    SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage,
        input_current: 0.0,
        sigma_scaffold: sigma,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::X,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: 0.4,
        // Grab only the single extreme node plane at each end.
        contact_depth: Some(h * 0.49),
        mesh: MeshSettings {
            target_element_size: h,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: true,
        },
        solver: SolverSettings {
            prefer_gpu: false,
            tolerance: 1e-12,
            max_iterations: 20_000,
            preconditioner: Preconditioner::Jacobi,
            max_threads: None,
            max_ram_mb: None,
        },
        max_glyphs: 0,
    }
}

#[test]
fn rectangular_block_matches_ohms_law() {
    // L=4, A=2×2=4, σ=2 ⇒ R = L/(σA) = 4/8 = 0.5, I = ΔV/R = 1/0.5 = 2.
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let sigma = 2.0;
    let dv = 1.0;

    let input = block_input(sigma, dv, h);
    let mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    let sim = solve_on_mesh(1, mesh, &input).unwrap();

    let area = (ly * lz) as f64;
    let r_expected = lx as f64 / (sigma * area);
    let i_expected = dv / r_expected;

    assert!(
        (sim.summary.resistance - r_expected).abs() / r_expected < 1e-4,
        "R: got {}, expected {}",
        sim.summary.resistance,
        r_expected
    );
    assert!(
        (sim.summary.total_current - i_expected).abs() / i_expected < 1e-4,
        "I: got {}, expected {}",
        sim.summary.total_current,
        i_expected
    );
    // σ_eff of a solid block with bbox cross-section must recover σ.
    assert!(
        (sim.summary.effective_conductivity - sigma).abs() / sigma < 1e-4,
        "σ_eff: got {}, expected {}",
        sim.summary.effective_conductivity,
        sigma
    );
    assert!(sim.summary.convergence.converged);
}

#[test]
fn mesh_refinement_stays_accurate() {
    // Linear field ⇒ exact at any h. Check two resolutions both match Ohm's law.
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let sigma = 1.0;
    let dv = 1.0;
    let area = (ly * lz) as f64;
    let r_expected = lx as f64 / (sigma * area);

    for h in [0.5f32, 0.25] {
        let input = block_input(sigma, dv, h);
        let mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
        let sim = solve_on_mesh(1, mesh, &input).unwrap();
        let err = (sim.summary.resistance - r_expected).abs() / r_expected;
        assert!(err < 1e-3, "h={h}: R error {err} too large");
    }
}

#[test]
fn reversing_electrodes_reverses_current_keeps_resistance() {
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let sigma = 1.5;

    let fwd_in = block_input(sigma, 1.0, h);
    let fwd_mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, fwd_in.contact_depth, sigma);
    let fwd = solve_on_mesh(1, fwd_mesh, &fwd_in).unwrap();

    // Reversed bias = electrodes swapped.
    let rev_in = block_input(sigma, -1.0, h);
    let rev_mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, rev_in.contact_depth, sigma);
    let rev = solve_on_mesh(2, rev_mesh, &rev_in).unwrap();

    // Current flips sign…
    assert!(
        fwd.summary.total_current * rev.summary.total_current < 0.0,
        "currents should have opposite sign: {} vs {}",
        fwd.summary.total_current,
        rev.summary.total_current
    );
    // …but the resistance magnitude is preserved.
    assert!(
        (fwd.summary.resistance.abs() - rev.summary.resistance.abs()).abs()
            / fwd.summary.resistance.abs()
            < 1e-6
    );
}

#[test]
fn current_is_conserved() {
    // Insulating side walls ⇒ input current = −output current.
    let h = 0.5;
    let sigma = 1.0;
    let input = block_input(sigma, 1.0, h);
    let mesh = build_solid_box([4.0, 2.0, 2.0], h, CurrentAxis::X, input.contact_depth, sigma);
    let sim = solve_on_mesh(1, mesh, &input).unwrap();

    let (i_in, i_out) = post::electrode_currents(&sim.mesh, &sim.system, &sim.potential);
    assert!(
        (i_in + i_out).abs() / i_in.abs() < 1e-6,
        "current not conserved: in={i_in}, out={i_out}"
    );
}

#[test]
fn effective_length_scales_sigma_eff() {
    // σ_eff = I·L_eff/(A·ΔV): halving L_eff must halve σ_eff (same solve).
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let sigma = 1.0;

    let mut input = block_input(sigma, 1.0, h);
    let mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    let full = solve_on_mesh(1, mesh, &input).unwrap();

    input.effective_length = EffectiveLengthMode::UserDefined {
        value: (lx as f64 / 2.0) as f32,
    };
    let mesh2 = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    let half = solve_on_mesh(2, mesh2, &input).unwrap();

    let ratio = half.summary.effective_conductivity / full.summary.effective_conductivity;
    assert!(
        (ratio - 0.5).abs() < 1e-6,
        "σ_eff should halve with half L_eff, ratio={ratio}"
    );
}

#[test]
fn current_drive_matches_voltage_drive() {
    // Driving by a prescribed current must yield the same R as the equivalent
    // voltage drive, and reproduce that current exactly.
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let sigma = 2.0;

    // Voltage drive at ΔV = 1 → I = ?
    let v_in = block_input(sigma, 1.0, h);
    let v_mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, v_in.contact_depth, sigma);
    let v_sim = solve_on_mesh(1, v_mesh, &v_in).unwrap();
    let i_target = v_sim.summary.total_current;

    // Current drive at that same I → ΔV should come back to ~1, R unchanged.
    let mut c_in = block_input(sigma, 1.0, h);
    c_in.input_mode = InputMode::Current;
    c_in.input_current = i_target;
    let c_mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, c_in.contact_depth, sigma);
    let c_sim = solve_on_mesh(2, c_mesh, &c_in).unwrap();

    assert!(
        (c_sim.summary.total_current - i_target).abs() / i_target < 1e-9,
        "current drive should reproduce I: {} vs {}",
        c_sim.summary.total_current,
        i_target
    );
    assert!(
        (c_sim.summary.delta_v - 1.0).abs() < 1e-6,
        "recovered ΔV should be ~1 V, got {}",
        c_sim.summary.delta_v
    );
    assert!(
        (c_sim.summary.resistance - v_sim.summary.resistance).abs() / v_sim.summary.resistance
            < 1e-6
    );
}

#[test]
fn streamlines_stay_inside_domain() {
    // Every streamline vertex must lie within the solid box bounds (with a small
    // tolerance for the trilinear edge), proving they never leak into the void.
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let input = block_input(1.0, 1.0, h);
    let mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, 1.0);
    let sim = solve_on_mesh(1, mesh, &input).unwrap();

    let sl = sim.streamlines(StreamlineOptions {
        seed_stride: 1,
        max_steps: 500,
        step_scale: 0.5,
        direction: StreamlineDirection::Both,
        color_by_potential: false,
        seed_mode: SeedMode::SourceFace,
        seed_subdiv: 1,
    });
    assert!(!sl.counts.is_empty(), "expected some streamlines");
    let tol = h; // one cell of slack
    let n = sl.positions.len() / 3;
    for i in 0..n {
        let x = sl.positions[i * 3];
        let y = sl.positions[i * 3 + 1];
        let z = sl.positions[i * 3 + 2];
        assert!(
            x >= -tol && x <= lx + tol && y >= -tol && y <= ly + tol && z >= -tol && z <= lz + tol,
            "streamline vertex left domain: ({x},{y},{z})"
        );
    }
    // In a uniform-field block the flow is along +x, so vertices should span a
    // good fraction of the length.
    let xmax = (0..n).map(|i| sl.positions[i * 3]).fold(f32::MIN, f32::max);
    assert!(xmax > lx * 0.5, "streamlines too short, xmax={xmax}");
}

#[test]
fn parallel_solver_matches_analytic_on_large_block() {
    // Big enough (>50k DOFs) to exercise the multi-threaded CG kernels; result
    // must still match R = L/(σ·A) exactly.
    let (lx, ly, lz) = (20.0f32, 10.0f32, 10.0f32);
    let h = 0.25; // ~136k nodes
    let sigma = 1.0;
    let dv = 1.0;
    let input = block_input(sigma, dv, h);
    let mesh = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    assert!(mesh.node_count() > 50_000, "want a large system, got {}", mesh.node_count());
    let sim = solve_on_mesh(1, mesh, &input).unwrap();

    let r_expected = lx as f64 / (sigma * (ly * lz) as f64);
    assert!(
        (sim.summary.resistance - r_expected).abs() / r_expected < 1e-3,
        "parallel R {} vs expected {}",
        sim.summary.resistance,
        r_expected
    );
    assert!(sim.summary.convergence.converged);
}

#[test]
fn electrode_contact_is_mesh_independent() {
    // A straight bar solved coarse vs fine must give a similar resistance.  When
    // the electrode depth was tied to the voxel size, the fine mesh contacted
    // only the filament tips → V_in pinned to a corner → wildly different R.
    use gcode_parser::{Segment, SectionType};
    let bar = vec![Segment {
        start: [0.0, 1.0, 0.0],
        end: [10.0, 1.0, 0.0],
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    }];
    let run = |h: f32| -> (f64, bool) {
        let mut input = SimulationInput {
            enabled: true,
            input_mode: InputMode::Voltage,
            voltage: 1.0,
            input_current: 0.0,
            sigma_scaffold: 1.0,
            sigma_silver: 6.3e4,
            electrode_mode: ElectrodeMode::DirichletContact,
            current_axis: CurrentAxis::X,
            source_at_max: false,
            effective_length: EffectiveLengthMode::AutoTrimmed,
            cross_section: CrossSectionMode::BoundingBox,
            filament_diameter: 0.8,
            contact_depth: None, // exercise the physical-depth default
            mesh: MeshSettings {
                target_element_size: h,
                refine_electrodes: false,
                mesh_type: MeshType::Voxel,
                weld_contacts: false,
            },
            solver: SolverSettings::default(),
            max_glyphs: 0,
        };
        input.solver.max_iterations = 50_000;
        let sim = crate::run_simulation(1, &bar, &input).expect("runs");
        (sim.summary.resistance, sim.summary.convergence.converged)
    };
    let (r_coarse, c1) = run(0.4);
    let (r_fine, c2) = run(0.15);
    assert!(c1 && c2, "both resolutions must converge");
    assert!(r_coarse.is_finite() && r_fine.is_finite());
    let ratio = r_fine / r_coarse;
    assert!(
        ratio > 0.6 && ratio < 1.6,
        "R should be mesh-independent: coarse={r_coarse}, fine={r_fine}, ratio={ratio}"
    );
}

#[test]
fn tet_mesh_agrees_with_voxel() {
    // The conformal tet mesh must give a resistance close to the trusted voxel
    // solver for the same bar geometry (both approximate the same cylinder).
    use gcode_parser::{Segment, SectionType};
    let bar = vec![Segment {
        start: [0.0, 1.0, 1.0],
        end: [10.0, 1.0, 1.0],
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    }];
    let mk = |mt: MeshType| SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 1.0,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::X,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::Conductive,
        filament_diameter: 1.2,
        contact_depth: None,
        mesh: MeshSettings {
            target_element_size: 0.3,
            refine_electrodes: false,
            mesh_type: mt,
            weld_contacts: false,
        },
        solver: SolverSettings { max_iterations: 60_000, ..SolverSettings::default() },
        max_glyphs: 0,
    };

    let vox = crate::run_simulation(1, &bar, &mk(MeshType::Voxel)).expect("voxel runs");
    let tet = crate::run_simulation(2, &bar, &mk(MeshType::Tetrahedral)).expect("tet runs");

    assert!(tet.mesh.tets.len() > 100, "tet mesh should be built ({} tets)", tet.mesh.tets.len());
    assert!(tet.summary.convergence.converged, "tet solve must converge");
    assert!(tet.summary.resistance.is_finite() && tet.summary.resistance > 0.0);

    let ratio = tet.summary.resistance / vox.summary.resistance;
    println!("TET R = {}, VOX R = {}, RATIO = {}", tet.summary.resistance, vox.summary.resistance, ratio);
    assert!(
        ratio > 0.6 && ratio < 1.6,
        "tet R {} vs voxel R {} (ratio {ratio})",
        tet.summary.resistance,
        vox.summary.resistance
    );

    // Conformal surface must exist for rendering.
    assert!(!tet.mesh.surface_tris.is_empty());
    // Fields/sampling for tets must produce finite values.
    let viz = tet.visualization();
    assert!(viz.potential.iter().all(|x| x.is_finite()));
}

#[test]
fn floating_islands_are_dropped() {
    // A conductor spanning both electrodes, plus an isolated island that touches
    // neither electrode.  The island must be removed (else the system is
    // singular) and the solve must converge to a finite, positive resistance.
    use gcode_parser::{Segment, SectionType};
    let seg = |a: [f32; 3], b: [f32; 3]| Segment {
        start: a,
        end: b,
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    };
    let segments = vec![
        // Main bar along X, electrode-to-electrode.
        seg([0.0, 1.0, 0.0], [8.0, 1.0, 0.0]),
        // Isolated island in the middle, far from both X-ends and disconnected.
        seg([3.5, 5.0, 0.0], [4.5, 5.0, 0.0]),
    ];

    let input = SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 1.0,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::X,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: 0.6,
        contact_depth: None,
        mesh: MeshSettings {
            target_element_size: 0.3,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: true,
        },
        solver: SolverSettings::default(),
        max_glyphs: 0,
    };

    let sim = crate::run_simulation(9, &segments, &input).expect("sim runs");
    assert!(sim.summary.convergence.converged, "should converge after dropping island");
    assert!(
        sim.summary.resistance.is_finite() && sim.summary.resistance > 0.0,
        "R must be finite/positive, got {}",
        sim.summary.resistance
    );
    // Potential must be finite everywhere (no floating NaNs).
    assert!(sim.potential.iter().all(|v| v.is_finite()));
}

#[test]
fn voxel_mesh_from_segments_runs() {
    // A small grid of crossing filaments should mesh and solve without panic,
    // and yield a finite, positive resistance.
    use gcode_parser::{Segment, SectionType};
    let seg = |a: [f32; 3], b: [f32; 3]| Segment {
        start: a,
        end: b,
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    };
    let mut segments = Vec::new();
    // 3 X-filaments + 3 Y-filaments forming a mesh in a 4×4 area.
    for y in [1.0, 2.0, 3.0] {
        segments.push(seg([0.0, y, 0.0], [4.0, y, 0.0]));
    }
    for x in [1.0, 2.0, 3.0] {
        segments.push(seg([x, 0.0, 0.0], [x, 4.0, 0.0]));
    }

    let input = SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 1.0,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::X,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: 0.6,
        contact_depth: None,
        mesh: MeshSettings {
            target_element_size: 0.2,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: true,
        },
        solver: SolverSettings::default(),
        max_glyphs: 5000,
    };

    let sim = crate::run_simulation(7, &segments, &input).expect("sim runs");
    assert!(sim.summary.mesh.element_count > 0);
    assert!(sim.summary.resistance.is_finite() && sim.summary.resistance > 0.0);
    // Visualization payload is well-formed.
    let viz = sim.visualization();
    assert_eq!(viz.node_positions.len(), sim.mesh.node_count() * 3);
    assert_eq!(viz.potential.len(), sim.mesh.node_count());
}

#[test]
fn tet_mesh_quality_metrics() {
    use crate::mesh::tet_shape_factor;

    let a = [0.0, 0.0, 0.0];
    let b = [1.0, 0.0, 0.0];
    let c = [0.5, 3.0f32.sqrt() / 2.0, 0.0];
    let d = [0.5, 1.0 / (2.0 * 3.0f32.sqrt()), (2.0f32 / 3.0).sqrt()];

    let q_regular = tet_shape_factor(a, b, c, d);
    assert!((q_regular - 1.0).abs() < 1e-4, "regular tet should have quality 1.0, got {q_regular}");

    // Flat degenerate tetrahedron (all points in a plane)
    let d_flat = [0.5, 0.25, 0.0];
    let q_flat = tet_shape_factor(a, b, c, d_flat);
    assert!((q_flat - 0.0).abs() < 1e-6, "flat tet should have quality 0.0, got {q_flat}");

    // Slightly distorted tetrahedron
    let d_distorted = [0.5, 0.25, 0.1];
    let q_distorted = tet_shape_factor(a, b, c, d_distorted);
    assert!(q_distorted > 0.0 && q_distorted < 0.9, "distorted tet should have intermediate quality, got {q_distorted}");
}

#[test]
#[cfg(feature = "cuda")]
fn gpu_solver_matches_cpu() {
    let (lx, ly, lz) = (4.0f32, 2.0f32, 2.0f32);
    let h = 0.5;
    let sigma = 2.0;
    let dv = 1.0;

    let mut input = block_input(sigma, dv, h);
    
    // 1. Solve on CPU
    input.solver.prefer_gpu = false;
    let mesh_cpu = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    let sim_cpu = solve_on_mesh(1, mesh_cpu, &input).unwrap();
    
    // 2. Solve on GPU
    input.solver.prefer_gpu = true;
    let mesh_gpu = build_solid_box([lx, ly, lz], h, CurrentAxis::X, input.contact_depth, sigma);
    let sim_gpu = solve_on_mesh(2, mesh_gpu, &input).unwrap();
    
    // Ensure GPU was actually used and didn't fall back
    println!("GPU solver name reported: {}", sim_gpu.summary.convergence.solver);
    assert_eq!(sim_gpu.summary.convergence.solver, "GPU PCG (V100)");

    // Ensure solutions are identical
    let diff = (sim_cpu.summary.resistance - sim_gpu.summary.resistance).abs() / sim_cpu.summary.resistance;
    assert!(diff < 1e-5, "Resistance mismatch: CPU={}, GPU={}, diff={}", sim_cpu.summary.resistance, sim_gpu.summary.resistance, diff);
    
    for (v_cpu, v_gpu) in sim_cpu.potential.iter().zip(&sim_gpu.potential) {
        assert!((v_cpu - v_gpu).abs() < 1e-4, "Potential mismatch: CPU={}, GPU={}", v_cpu, v_gpu);
    }
}

#[test]
fn test_hex_stiffness_scaling() {
    use crate::assemble::hex_unit_stiffness;
    let h = 0.5;
    let ke = hex_unit_stiffness(h);
    let left = [0, 3, 4, 7];
    let mut sum_left = 0.0;
    for &a in &left {
        for &b in &left {
            sum_left += ke[a][b];
        }
    }
    println!("HEX SUM LEFT = {}, EXPECTED = {}", sum_left, h);
    assert!((sum_left - h).abs() < 1e-9);
}

#[test]
fn test_tet_stiffness_scaling() {
    use crate::assemble::tet_stiffness;
    // The 6 Kuhn tetrahedra of a cube, by corner id x + 2y + 4z.
    const KUHN_TETS: [[usize; 4]; 6] = [
        [0, 1, 3, 7],
        [0, 1, 5, 7],
        [0, 2, 3, 7],
        [0, 2, 6, 7],
        [0, 4, 5, 7],
        [0, 4, 6, 7],
    ];
    let h = 0.5f64;
    let mut corners = [[0.0f64; 3]; 8];
    for id in 0..8 {
        let off = crate::mesh::HEX_NODE_OFFSETS[id];
        corners[id] = [off[0] as f64 * h, off[1] as f64 * h, off[2] as f64 * h];
    }

    
    let left = [0, 3, 4, 7];
    let mut k_cube = [[0.0f64; 8]; 8];
    for tet in &KUHN_TETS {
        let p = [
            corners[tet[0]],
            corners[tet[1]],
            corners[tet[2]],
            corners[tet[3]],
        ];
        let k_tet = tet_stiffness(p);
        for a in 0..4 {
            for b in 0..4 {
                k_cube[tet[a]][tet[b]] += k_tet[a][b];
            }
        }
    }
    
    let mut sum_left = 0.0;
    for &a in &left {
        for &b in &left {
            sum_left += k_cube[a][b];
        }
    }
    
    println!("TET SUM LEFT = {}, EXPECTED = {}", sum_left, h);
    assert!((sum_left - h).abs() < 1e-9);
}

#[test]
fn test_filament_intersection_mesh_study() {
    use gcode_parser::{Segment, SectionType};
    use crate::generate_mesh;

    fn f3(p: [f32; 3]) -> [f64; 3] {
        [p[0] as f64, p[1] as f64, p[2] as f64]
    }

    // Two crossing filaments:
    // Filament 1: (0, 5, 0) -> (10, 5, 0)
    // Filament 2: (5, 0, 0.3) -> (5, 10, 0.3)
    // Radius r = 0.2 (Diameter 0.4)
    // Overlap in z: [0.1, 0.2] (thickness 0.1 mm)
    // Overlap in xy: 0.4 x 0.4 square
    let seg1 = Segment {
        start: [0.0, 5.0, 0.0],
        end: [10.0, 5.0, 0.0],
        section: SectionType::Infill,
        layer: 0,
        is_extrusion: true,
    };
    let seg2 = Segment {
        start: [5.0, 0.0, 0.3],
        end: [5.0, 10.0, 0.3],
        section: SectionType::Infill,
        layer: 1,
        is_extrusion: true,
    };
    let segments = vec![seg1, seg2];
    let diameter = 0.4f32;
    let sigma_scaffold = 1.0f64;

    let resolutions = [0.1f32, 0.05f32, 0.02f32];

    println!("\n=================== MESH INTERSECTION STUDY ===================");

    for &h in &resolutions {
        println!("\nResolution h = {} mm", h);
        
        let mut input = SimulationInput {
            enabled: true,
            input_mode: InputMode::Voltage,
            voltage: 1.0,
            input_current: 0.0,
            sigma_scaffold,
            sigma_silver: 6.3e4,
            electrode_mode: ElectrodeMode::DirichletContact,
            current_axis: CurrentAxis::Z,
            source_at_max: false,
            effective_length: EffectiveLengthMode::AutoTrimmed,
            cross_section: CrossSectionMode::BoundingBox,
            filament_diameter: diameter,
            contact_depth: Some(h * 0.9),
            mesh: MeshSettings {
                target_element_size: h,
                refine_electrodes: false,
                mesh_type: MeshType::Voxel,
                weld_contacts: false,
            },
            solver: SolverSettings {
                prefer_gpu: false,
                tolerance: 1e-9,
                max_iterations: 10000,
                preconditioner: Preconditioner::Jacobi,
                max_threads: None,
                max_ram_mb: None,
            },
            max_glyphs: 0,
        };

        // 1. Voxel Mesh (weld_contacts = false)
        input.mesh.mesh_type = MeshType::Voxel;
        input.mesh.weld_contacts = false;
        if let Ok(mesh_v) = generate_mesh(&segments, &input) {
            let info = mesh_v.info();
            let vol = info.element_count as f64 * (h as f64).powi(3);
            if let Ok(sim) = solve_on_mesh(1, mesh_v, &input) {
                println!("Voxel (weld=false): Nodes={}, Elements={}, Vol={:.5} mm3, R={:.5} Ohm, I={:.5} A",
                    info.node_count, info.element_count, vol, sim.summary.resistance, sim.summary.total_current);
            } else {
                println!("Voxel (weld=false): Nodes={}, Elements={}, Vol={:.5} mm3, Solve failed (Disconnected?)",
                    info.node_count, info.element_count, vol);
            }
        }

        // 2. Voxel Mesh (weld_contacts = true)
        input.mesh.weld_contacts = true;
        if let Ok(mesh_vw) = generate_mesh(&segments, &input) {
            let info = mesh_vw.info();
            let vol = info.element_count as f64 * (h as f64).powi(3);
            if let Ok(sim) = solve_on_mesh(2, mesh_vw, &input) {
                println!("Voxel (weld=true) : Nodes={}, Elements={}, Vol={:.5} mm3, R={:.5} Ohm, I={:.5} A",
                    info.node_count, info.element_count, vol, sim.summary.resistance, sim.summary.total_current);
            } else {
                println!("Voxel (weld=true) : Nodes={}, Elements={}, Vol={:.5} mm3, Solve failed (Disconnected?)",
                    info.node_count, info.element_count, vol);
            }
        }

        // 3. Tetrahedral Mesh
        input.mesh.mesh_type = MeshType::Tetrahedral;
        if let Ok(mesh_t) = generate_mesh(&segments, &input) {
            let info = mesh_t.info();
            let mut tet_vol = 0.0;
            for t in &mesh_t.tets {
                let p = [
                    f3(mesh_t.nodes[t[0] as usize]),
                    f3(mesh_t.nodes[t[1] as usize]),
                    f3(mesh_t.nodes[t[2] as usize]),
                    f3(mesh_t.nodes[t[3] as usize]),
                ];
                tet_vol += crate::assemble::tet_gradients(p).0;
            }
            if let Ok(sim) = solve_on_mesh(3, mesh_t, &input) {
                println!("Tetrahedral        : Nodes={}, Elements={}, Vol={:.5} mm3, R={:.5} Ohm, I={:.5} A",
                    info.node_count, info.element_count, tet_vol, sim.summary.resistance, sim.summary.total_current);
            } else {
                println!("Tetrahedral        : Nodes={}, Elements={}, Vol={:.5} mm3, Solve failed (Disconnected?)",
                    info.node_count, info.element_count, tet_vol);
            }
        }
    }
    println!("===============================================================");
}




#[test]
fn every_vertex_of_the_true_filament_surface_gets_a_value() {
    // The coloured surface is the real filament geometry, sampled from the FEM
    // body. The voxel and tet bodies only approximate it, and at the neck where
    // two layers overlap the true surface folds into a groove the staircase
    // does not follow, so surface points there lie well outside the body. Each
    // must still take the value of the nearest point of the body: a NaN was
    // drawn as the bottom of the scale (blue specks in a 0.5 V region).
    use gcode_parser::{Segment, SectionType};
    let (r, hl) = (0.275f32, 0.37f32);
    let seg = |a: [f32; 3], b: [f32; 3], layer| Segment {
        start: a,
        end: b,
        section: SectionType::Infill,
        layer,
        is_extrusion: true,
    };
    // Two layers of a ±45° lattice: three filaments each way, overlapping.
    let mut segs = Vec::new();
    for k in 0..3 {
        let o = k as f32 * 1.4;
        segs.push(seg([0.0, o, 0.0], [5.0, o + 5.0, 0.0], 0));
        segs.push(seg([0.0, o + 5.0, hl], [5.0, o, hl], 1));
    }
    // Points on the true surface of every filament, keeping those not buried
    // inside another filament (the visible surface).
    let mut pts = Vec::new();
    for s in &segs {
        let d = [s.end[0] - s.start[0], s.end[1] - s.start[1]];
        let len = (d[0] * d[0] + d[1] * d[1]).sqrt();
        let (ux, uy) = (d[0] / len, d[1] / len);
        for i in 2..38 {
            let t = i as f32 / 40.0 * len;
            for a in 0..36 {
                let th = a as f32 * std::f32::consts::TAU / 36.0;
                let (c, sn) = (th.cos(), th.sin());
                let p = [
                    s.start[0] + ux * t - uy * r * c,
                    s.start[1] + uy * t + ux * r * c,
                    s.start[2] + r * sn,
                ];
                let buried = segs.iter().any(|o| {
                    if std::ptr::eq(o, s) {
                        return false;
                    }
                    let e = [o.end[0] - o.start[0], o.end[1] - o.start[1]];
                    let l2 = e[0] * e[0] + e[1] * e[1];
                    let w = (((p[0] - o.start[0]) * e[0] + (p[1] - o.start[1]) * e[1]) / l2).clamp(0.0, 1.0);
                    let q = [o.start[0] + e[0] * w, o.start[1] + e[1] * w, o.start[2]];
                    let dd = (p[0] - q[0]).powi(2) + (p[1] - q[1]).powi(2) + (p[2] - q[2]).powi(2);
                    dd < (r * 0.999).powi(2)
                });
                if !buried {
                    pts.push(p);
                }
            }
        }
    }
    for mesh_type in [MeshType::Voxel, MeshType::Tetrahedral] {
        let mut input = block_input(1.0, 1.0, 0.12);
        input.filament_diameter = 2.0 * r;
        input.contact_depth = None;
        input.mesh.mesh_type = mesh_type;
        input.solver.tolerance = 1e-10;
        let sim = crate::run_simulation(1, &segs, &input).expect("runs").into_cached();
        let (v, j) = sim.sample_field(&pts, None).expect("samples");
        let bad = v.iter().zip(&j).filter(|(a, b)| !a.is_finite() || !b.is_finite()).count();
        assert_eq!(bad, 0, "{mesh_type:?}: {bad} of {} surface points without a value", pts.len());
        let (lo, hi) = v.iter().fold((f32::MAX, f32::MIN), |(a, b), &x| (a.min(x), b.max(x)));
        assert!(lo >= -1e-3 && hi <= 1.0 + 1e-3, "{mesh_type:?}: V outside [0, 1]: {lo}..{hi}");
    }
}
