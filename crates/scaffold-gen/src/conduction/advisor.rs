//! Parameter changes the network says pay off, and how the three topologies
//! compare at the same material use.
//!
//! Every suggestion is *evaluated*, not guessed: the changed parameter set is
//! generated, solved, and kept only if it conducts better.  The rules below
//! only decide which changes are worth trying — one family per design rule:
//!
//! * **density** — a tighter pitch packs more parallel paths into the face;
//! * **straightness** — turn the filament families towards the current;
//! * **inter-layer** — a lower layer height fuses the levels deeper.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use super::{analyze, lattice_from_params, network, AnalysisOptions, ConductionReport, CurrentAxis, Factors, ModelConstants};
use crate::params::{EdgeFit, PShapeScaffoldParams, ScaffoldPattern};
use crate::toolpaths::build_p_shape_toolpaths;

/// A partial parameter set.  Field names match the frontend's scaffold
/// parameters so the patch can be applied there verbatim.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ParamPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<ScaffoldPattern>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_spacing: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filament_spacing: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub u_shape_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diamond_angle_1: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diamond_angle_2: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub honeycomb_wall_length: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub honeycomb_cell_angle: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub honeycomb_bond_layers: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub honeycomb_rotate_90: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alternate_layer_rotation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_fit: Option<EdgeFit>,
    /// Not a generator parameter: which pair of faces carries the plates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub electrode_axis: Option<CurrentAxis>,
}

/// The fillet radius the Build tab would keep for this parameter set — a
/// mirror of `sanitizeScaffold` in ScaffoldTab.tsx: at least half a bead plus
/// 0.01 mm, at most half the U-turn width, dropped when neither fits.
fn sanitized_radius(p: &PShapeScaffoldParams) -> f32 {
    if p.line_path_radius <= 1e-6 {
        return 0.0;
    }
    let step = 0.01f32;
    let min = ((p.filament_diameter * 0.5 + 0.01) / step - 1e-6).ceil() * step;
    let max = ((p.u_shape_width * 0.5) / step + 1e-6).floor() * step;
    if p.filament_spacing < 2.0 * min || max < min {
        0.0
    } else {
        p.line_path_radius.clamp(min, max)
    }
}

impl ParamPatch {
    pub fn apply(&self, p: &PShapeScaffoldParams) -> PShapeScaffoldParams {
        let mut q = self.apply_raw(p);
        q.line_path_radius = sanitized_radius(&q);
        q
    }

    fn apply_raw(&self, p: &PShapeScaffoldParams) -> PShapeScaffoldParams {
        let mut q = *p;
        if let Some(v) = self.pattern {
            q.pattern = v;
        }
        if let Some(v) = self.layer_spacing {
            q.layer_spacing = v;
        }
        if let Some(v) = self.filament_spacing {
            q.filament_spacing = v;
            q.u_shape_width = v;
        }
        if let Some(v) = self.u_shape_width {
            q.u_shape_width = v;
        }
        if let Some(v) = self.diamond_angle_1 {
            q.diamond_angle_1 = v;
        }
        if let Some(v) = self.diamond_angle_2 {
            q.diamond_angle_2 = v;
        }
        if let Some(v) = self.honeycomb_wall_length {
            q.honeycomb_wall_length = v;
        }
        if let Some(v) = self.honeycomb_cell_angle {
            q.honeycomb_cell_angle = v;
        }
        if let Some(v) = self.honeycomb_bond_layers {
            q.honeycomb_bond_layers = v;
        }
        if let Some(v) = self.honeycomb_rotate_90 {
            q.honeycomb_rotate_90 = v;
        }
        if let Some(v) = self.alternate_layer_rotation {
            q.alternate_layer_rotation = v;
        }
        if let Some(v) = self.edge_fit {
            q.edge_fit = v;
        }
        q
    }
}

/// Which of the design rules a suggestion acts on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Principle {
    Density,
    Straightness,
    Interlayer,
    /// Not the lattice: where the electrodes go.
    Setup,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Suggestion {
    /// Stable message key: `lower_hl`, `denser_hp`, `restore_overlap`, …
    pub id: String,
    pub principle: Principle,
    pub patch: ParamPatch,
    /// The value the message quotes before and after the change.
    pub from: f64,
    pub to: f64,
    pub factors: Factors,
    /// Relative change of σ_eff: 0.18 = +18 %.
    pub gain: f64,
    /// Change of the solid fraction φ (absolute).
    pub density_change: f64,
    /// `printability_hl`, `pore_small`, `setup_change`, `porosity_drop`.
    pub warnings: Vec<String>,
    /// The structure does not conduct as it stands.
    pub critical: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopologyScore {
    pub pattern: ScaffoldPattern,
    /// Switches the current structure to this topology at the same density.
    pub patch: ParamPatch,
    pub factors: Factors,
    pub connected: bool,
    pub current: bool,
    pub best: bool,
    /// `rows_along_current`, `bonds_along_current`, …
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdviseOptions {
    #[serde(default)]
    pub axis: CurrentAxis,
    #[serde(default)]
    pub model: ModelConstants,
    #[serde(default = "default_budget")]
    pub max_nodes: usize,
    #[serde(default = "yes")]
    pub suggestions: bool,
    #[serde(default = "yes")]
    pub topologies: bool,
}

fn default_budget() -> usize {
    60_000
}
fn yes() -> bool {
    true
}

impl Default for AdviseOptions {
    fn default() -> Self {
        Self {
            axis: CurrentAxis::Y,
            model: ModelConstants::default(),
            max_nodes: default_budget(),
            suggestions: true,
            topologies: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AdvisorReport {
    pub base: ConductionReport,
    /// σ_eff / σ_s along x, y and z.
    pub anisotropy: [f64; 3],
    pub suggestions: Vec<Suggestion>,
    pub topologies: Vec<TopologyScore>,
    pub elapsed_ms: f64,
    pub valid: bool,
    pub error: Option<String>,
}

/// Run `f` over `items` on every core, keeping the order.
fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism()
        .map(|v| v.get())
        .unwrap_or(1)
        .min(items.len())
        .max(1);
    let next = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<R>>> = items.iter().map(|_| Mutex::new(None)).collect();
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= items.len() {
                    break;
                }
                let r = f(&items[i]);
                *slots[i].lock().unwrap() = Some(r);
            });
        }
    });
    slots.into_iter().map(|m| m.into_inner().unwrap().expect("every slot filled")).collect()
}

/// A parameter set the generator accepts once fillets are ignored.
fn admissible(p: &PShapeScaffoldParams) -> bool {
    let mut q = *p;
    q.line_path_radius = 0.0;
    q.validate().is_ok()
}

/// A smaller copy of the design when the full part is over the node budget:
/// the same pitch, cell and layer height on a box of a dozen cells, so the
/// comparison between candidates stays like for like.
fn representative(p: &PShapeScaffoldParams, axis: CurrentAxis, budget: usize) -> (PShapeScaffoldParams, bool) {
    let est = |q: &PShapeScaffoldParams| network::estimate_nodes(&lattice_from_params(q));
    if est(p) <= budget as f64 {
        return (*p, false);
    }
    let mut q = *p;
    let cell = match p.pattern {
        ScaffoldPattern::Honeycomb => p.filament_spacing.max(2.0 * p.honeycomb_half_period()),
        _ => p.filament_spacing,
    };
    let min_len = (12.0 * cell).max(4.0 * p.filament_diameter);
    if axis != CurrentAxis::Z && q.layer_count > 12 {
        q.layer_count = 12;
    }
    for _ in 0..12 {
        let e = est(&q);
        if e <= budget as f64 {
            break;
        }
        let f = (budget as f64 / e).sqrt().clamp(0.5, 0.95) as f32;
        let (along, across) = match axis {
            CurrentAxis::X => (&mut q.structure_length, &mut q.structure_width),
            _ => (&mut q.structure_width, &mut q.structure_length),
        };
        let before = (*along, *across);
        *across = (*across * f).max(min_len.min(before.1));
        if axis == CurrentAxis::Z {
            *along = (*along * f).max(min_len.min(before.0));
        } else if (*across - before.1).abs() < 1e-4 {
            *along = (*along * f).max((1.5 * min_len).min(before.0));
        }
        if (*along - before.0).abs() < 1e-4 && (*across - before.1).abs() < 1e-4 {
            if q.layer_count > 4 {
                q.layer_count = (q.layer_count - 2).max(4);
            } else {
                break;
            }
        }
    }
    q.u_shape_length = q.u_shape_length.min(q.structure_length.max(q.structure_width));
    (q, true)
}

fn evaluate(p: &PShapeScaffoldParams, axis: CurrentAxis, opts: &AdviseOptions, sensitivity: bool) -> Option<ConductionReport> {
    if !admissible(p) {
        return None;
    }
    let (q, reduced) = representative(p, axis, opts.max_nodes);
    if reduced && !admissible(&q) {
        return None;
    }
    let lattice = lattice_from_params(&q);
    let mut report = analyze(
        &lattice,
        &AnalysisOptions {
            axis,
            source_at_max: false,
            want_field: false,
            junction_sensitivity: sensitivity,
            max_nodes: opts.max_nodes,
            model: opts.model,
        },
    );
    if reduced {
        report.status.cropped = true;
        report.status.crop_min = [0.0, 0.0, 0.0];
        report.status.crop_max = [q.structure_length as f64, q.structure_width as f64, q.layer_count as f64 * q.layer_spacing as f64];
    }
    Some(report)
}

/// Swept solid fraction straight from the toolpaths — cheap enough to drive a
/// bisection.
fn quick_density(p: &PShapeScaffoldParams) -> f64 {
    let mut q = *p;
    q.line_path_radius = 0.0;
    let paths = build_p_shape_toolpaths(&q);
    let d = p.filament_diameter as f64;
    let (mut lo, mut hi) = ([f64::MAX; 3], [f64::MIN; 3]);
    let mut len = 0.0;
    for tp in &paths {
        for w in tp.points.windows(2) {
            let (a, b) = (w[0], w[1]);
            len += (((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2) + (b[2] - a[2]).powi(2)) as f64).sqrt();
        }
        for v in &tp.points {
            for k in 0..3 {
                lo[k] = lo[k].min(v[k] as f64);
                hi[k] = hi[k].max(v[k] as f64);
            }
        }
    }
    if len <= 0.0 {
        return 0.0;
    }
    let volume: f64 = (0..3).map(|k| hi[k] - lo[k] + d).product();
    0.25 * std::f64::consts::PI * d * d * len / volume
}

/// Bisect `x` on `[lo, hi]` so that `density(make(x))` meets `target`; the
/// density falls as `x` grows.
fn match_density(
    target: f64,
    lo: f32,
    hi: f32,
    make: impl Fn(f32) -> PShapeScaffoldParams,
) -> Option<PShapeScaffoldParams> {
    let (mut a, mut b) = (lo, hi);
    let mut best: Option<(f64, PShapeScaffoldParams)> = None;
    for _ in 0..16 {
        let m = 0.5 * (a + b);
        let q = make(m);
        if !admissible(&q) {
            // Too tight to build: open it up.
            a = m;
            continue;
        }
        let phi = quick_density(&q);
        let err = (phi - target).abs();
        if best.as_ref().map_or(true, |(e, _)| err < *e) {
            best = Some((err, q));
        }
        if phi > target {
            a = m;
        } else {
            b = m;
        }
    }
    best.map(|(_, q)| q)
}

fn round_to(x: f32, step: f32) -> f32 {
    (x / step).round() * step
}

/// Acute angle between two in-plane directions, degrees.
fn acute(a: f32, b: f32) -> f32 {
    let d = (a - b).rem_euclid(180.0);
    if d > 90.0 {
        180.0 - d
    } else {
        d
    }
}

struct Candidate {
    id: &'static str,
    principle: Principle,
    patch: ParamPatch,
    from: f64,
    to: f64,
    critical: bool,
}

fn candidates(p: &PShapeScaffoldParams, axis: CurrentAxis) -> Vec<Candidate> {
    let d = p.filament_diameter;
    let hl = p.layer_spacing;
    let hp = p.filament_spacing;
    let mut out: Vec<Candidate> = Vec::new();
    let mut push = |id: &'static str, principle, patch, from: f32, to: f32| {
        out.push(Candidate {
            id,
            principle,
            patch,
            from: from as f64,
            to: to as f64,
            critical: id == "restore_overlap",
        })
    };

    // ── Inter-layer: fuse the levels ────────────────────────────────────────
    if p.layer_count > 1 {
        if hl >= 0.98 * d {
            // Beads that only kiss carry nothing between levels.
            let to = round_to(0.8 * d, 0.01);
            let patch = ParamPatch { layer_spacing: Some(to), ..Default::default() };
            push("restore_overlap", Principle::Interlayer, patch, hl, to);
        } else {
            for f in [0.92, 0.84, 0.76] {
                let to = round_to((hl * f).max(0.6 * d), 0.01);
                if to < hl - 0.004 {
                    push("lower_hl", Principle::Interlayer, ParamPatch { layer_spacing: Some(to), ..Default::default() }, hl, to);
                }
            }
        }
    }

    // ── Density: tighter pitch ──────────────────────────────────────────────
    let min_hp = match p.pattern {
        ScaffoldPattern::Honeycomb => p.honeycomb_amplitude() + 1.2 * d,
        _ => d + (0.25 * d).max(0.15),
    };
    for f in [0.9, 0.8] {
        let to = round_to((hp * f).max(min_hp), 0.005);
        if to < hp - 0.004 {
            push("denser_hp", Principle::Density, ParamPatch { filament_spacing: Some(to), ..Default::default() }, hp, to);
        }
    }

    // ── Straightness, per topology ──────────────────────────────────────────
    match p.pattern {
        ScaffoldPattern::Orthogonal => {
            if !p.alternate_layer_rotation && axis == CurrentAxis::X {
                // Every leg runs along Y, across the current.
                push(
                    "grid_measure_along_legs",
                    Principle::Setup,
                    ParamPatch { electrode_axis: Some(CurrentAxis::Y), ..Default::default() },
                    0.0,
                    1.0,
                );
                push(
                    "grid_cross_ply",
                    Principle::Straightness,
                    ParamPatch { alternate_layer_rotation: Some(true), ..Default::default() },
                    0.0,
                    1.0,
                );
            }
            if p.edge_fit == EdgeFit::Centred {
                push("edge_fit_flush", Principle::Density, ParamPatch { edge_fit: Some(EdgeFit::Flush), ..Default::default() }, 0.0, 1.0);
            }
        }
        ScaffoldPattern::Diamond if axis != CurrentAxis::Z => {
            let (a1, a2) = (p.diamond_angle_1, p.diamond_angle_2);
            // Families symmetric about the current keep the tensor unrotated:
            // their bisector must lie on an axis.
            let bis = ((a1 + a2) * 0.5).rem_euclid(90.0);
            let shift = if bis <= 45.0 { -bis } else { 90.0 - bis };
            if shift.abs() > 0.5 {
                push(
                    "diamond_symmetric",
                    Principle::Straightness,
                    ParamPatch {
                        diamond_angle_1: Some(a1 + shift),
                        diamond_angle_2: Some(a2 + shift),
                        ..Default::default()
                    },
                    a1,
                    a1 + shift,
                );
            }
            let along = if axis == CurrentAxis::X { 0.0 } else { 90.0 };
            let worst = acute(a1, along).max(acute(a2, along));
            for beta in [35.0f32, 30.0, 25.0] {
                if beta < worst - 1.0 {
                    let (n1, n2) = if axis == CurrentAxis::X { (beta, 180.0 - beta) } else { (90.0 - beta, 90.0 + beta) };
                    push(
                        "diamond_align",
                        Principle::Straightness,
                        ParamPatch { diamond_angle_1: Some(n1), diamond_angle_2: Some(n2), ..Default::default() },
                        worst,
                        beta,
                    );
                }
            }
        }
        ScaffoldPattern::Honeycomb => {
            if axis != CurrentAxis::Z {
                push(
                    "hc_rotate",
                    Principle::Straightness,
                    ParamPatch { honeycomb_rotate_90: Some(!p.honeycomb_rotate_90), ..Default::default() },
                    0.0,
                    1.0,
                );
            }
            if p.honeycomb_bond_layers {
                push(
                    "hc_full_network",
                    Principle::Interlayer,
                    ParamPatch { honeycomb_bond_layers: Some(false), ..Default::default() },
                    0.0,
                    1.0,
                );
            }
            // Flatter or steeper zigzag, bond length kept.
            let amp = p.honeycomb_amplitude();
            let bond = (hp - amp).max(0.0);
            for da in [10.0f32, 20.0, -10.0] {
                let alpha = p.honeycomb_cell_angle + da;
                if !(60.0..=160.0).contains(&alpha) {
                    continue;
                }
                let amp2 = p.honeycomb_wall_length * ((90.0 - alpha * 0.5).to_radians()).sin();
                let hp2 = round_to((bond + amp2).max(amp2 + 1.05 * d), 0.005);
                push(
                    "hc_cell_angle",
                    Principle::Straightness,
                    ParamPatch {
                        honeycomb_cell_angle: Some(alpha),
                        filament_spacing: Some(hp2),
                        ..Default::default()
                    },
                    p.honeycomb_cell_angle,
                    alpha,
                );
            }
            let l2 = round_to(p.honeycomb_wall_length * 0.85, 0.01);
            let hp2 = round_to(hp * 0.85, 0.005);
            push(
                "hc_smaller_cell",
                Principle::Density,
                ParamPatch { honeycomb_wall_length: Some(l2), filament_spacing: Some(hp2), ..Default::default() },
                p.honeycomb_wall_length,
                l2,
            );
        }
        _ => {}
    }
    out
}

fn warnings_for(c: &Candidate, q: &PShapeScaffoldParams, density_change: f64) -> Vec<String> {
    let mut w = Vec::new();
    let d = q.filament_diameter;
    if c.patch.layer_spacing.is_some() && q.layer_spacing / d < 0.65 {
        w.push("printability_hl".to_string());
    }
    let pore = match q.pattern {
        ScaffoldPattern::Honeycomb => q.honeycomb_bond_length().min(2.0 * q.honeycomb_half_period()) - d,
        _ => q.filament_spacing - d,
    };
    if (c.patch.filament_spacing.is_some() || c.patch.honeycomb_wall_length.is_some()) && pore < 0.3 {
        w.push("pore_small".to_string());
    }
    if c.principle == Principle::Setup {
        w.push("setup_change".to_string());
    }
    if density_change > 0.05 {
        w.push("porosity_drop".to_string());
    }
    w
}

/// Score the current parameter set, try the rule-based changes, and compare
/// the three topologies at the same solid fraction.
pub fn advise(p: &PShapeScaffoldParams, opts: &AdviseOptions) -> AdvisorReport {
    advise_with(p, opts, &|| false)
}

/// [`advise`] that gives up as soon as `stale()` says a newer request has
/// arrived — a slider drag should not queue a dozen full evaluations.
pub fn advise_with(p: &PShapeScaffoldParams, opts: &AdviseOptions, stale: &(dyn Fn() -> bool + Sync)) -> AdvisorReport {
    let started = Instant::now();
    if !admissible(p) {
        let mut q = *p;
        q.line_path_radius = 0.0;
        return AdvisorReport {
            valid: false,
            error: q.validate().err().map(|e| e.to_string()),
            ..Default::default()
        };
    }
    let axis = opts.axis;

    enum Job {
        Base(CurrentAxis),
        Suggest(usize),
        Topology(usize),
    }
    let cands = if opts.suggestions { candidates(p, axis) } else { Vec::new() };

    // Topology variants at the current solid fraction.
    let target = quick_density(p);
    let d = p.filament_diameter;
    let mut topo: Vec<(ScaffoldPattern, PShapeScaffoldParams, ParamPatch, &'static str, bool)> = Vec::new();
    if opts.topologies {
        let classic_grid = |hp: f32| {
            ParamPatch {
                pattern: Some(ScaffoldPattern::Orthogonal),
                alternate_layer_rotation: Some(true),
                filament_spacing: Some(hp),
                ..Default::default()
            }
        };
        let classic_diamond = |hp: f32| ParamPatch {
            pattern: Some(ScaffoldPattern::Diamond),
            alternate_layer_rotation: Some(true),
            diamond_angle_1: Some(45.0),
            diamond_angle_2: Some(135.0),
            filament_spacing: Some(hp),
            ..Default::default()
        };
        let bond_layers = if p.pattern == ScaffoldPattern::Honeycomb { p.honeycomb_bond_layers } else { true };
        let classic_honeycomb = |l: f32, rotate: bool| ParamPatch {
            pattern: Some(ScaffoldPattern::Honeycomb),
            honeycomb_wall_length: Some(l),
            honeycomb_cell_angle: Some(120.0),
            honeycomb_bond_layers: Some(bond_layers),
            honeycomb_rotate_90: Some(rotate),
            filament_spacing: Some(1.5 * l),
            ..Default::default()
        };
        let hp_lo = d * 1.05 + 0.02;
        let hp_hi = (d * 10.0).max(p.filament_spacing * 3.0);
        for pattern in [ScaffoldPattern::Orthogonal, ScaffoldPattern::Diamond, ScaffoldPattern::Honeycomb] {
            if pattern == p.pattern {
                topo.push((pattern, *p, ParamPatch::default(), "current", true));
                continue;
            }
            match pattern {
                ScaffoldPattern::Orthogonal => {
                    if let Some(q) = match_density(target, hp_lo, hp_hi, |hp| classic_grid(hp).apply(p)) {
                        let patch = classic_grid(round_to(q.filament_spacing, 0.001));
                        topo.push((pattern, patch.apply(p), patch, "cross_ply", false));
                    }
                }
                ScaffoldPattern::Diamond => {
                    if let Some(q) = match_density(target, hp_lo, hp_hi, |hp| classic_diamond(hp).apply(p)) {
                        let patch = classic_diamond(round_to(q.filament_spacing, 0.001));
                        topo.push((pattern, patch.apply(p), patch, "diamond_45", false));
                    }
                }
                ScaffoldPattern::Honeycomb => {
                    for (rotate, note) in [(false, "hc_unrotated"), (true, "hc_rotated")] {
                        if let Some(q) = match_density(target, d * 1.05, hp_hi, |l| classic_honeycomb(l, rotate).apply(p)) {
                            let l = round_to(q.honeycomb_wall_length, 0.001);
                            let patch = classic_honeycomb(l, rotate);
                            topo.push((pattern, patch.apply(p), patch, note, false));
                        }
                    }
                }
            }
        }
    }

    let mut jobs: Vec<Job> = CurrentAxis::ALL.iter().map(|&a| Job::Base(a)).collect();
    jobs.extend((0..cands.len()).map(Job::Suggest));
    jobs.extend((0..topo.len()).filter(|&i| !topo[i].4).map(Job::Topology));

    let results = par_map(&jobs, |job| match *job {
        _ if stale() => None,
        Job::Base(a) => evaluate(p, a, opts, a == axis),
        Job::Suggest(i) => {
            let c = &cands[i];
            let q = c.patch.apply(p);
            evaluate(&q, c.patch.electrode_axis.unwrap_or(axis), opts, false)
        }
        Job::Topology(i) => evaluate(&topo[i].1, axis, opts, false),
    });

    if stale() {
        return AdvisorReport { valid: false, error: Some("superseded".into()), ..Default::default() };
    }
    let mut base: Option<ConductionReport> = None;
    let mut anisotropy = [0.0; 3];
    let mut suggest_reports: Vec<Option<ConductionReport>> = vec![None; cands.len()];
    let mut topo_reports: Vec<Option<ConductionReport>> = vec![None; topo.len()];
    for (job, res) in jobs.iter().zip(results) {
        match job {
            Job::Base(a) => {
                if let Some(r) = &res {
                    anisotropy[a.index()] = r.factors.sigma_ratio;
                }
                if *a == axis {
                    base = res;
                }
            }
            Job::Suggest(i) => suggest_reports[*i] = res,
            Job::Topology(i) => topo_reports[*i] = res,
        }
    }
    let base = base.unwrap_or_default();
    let sigma0 = base.factors.sigma_ratio;

    // Best evaluated value per suggestion id.
    let mut suggestions: Vec<Suggestion> = Vec::new();
    for (c, rep) in cands.iter().zip(suggest_reports) {
        let Some(rep) = rep else { continue };
        if !rep.status.connected {
            continue;
        }
        let sigma = rep.factors.sigma_ratio;
        let gain = if sigma0 > 1e-12 { sigma / sigma0 - 1.0 } else { f64::INFINITY };
        let q = c.patch.apply(p);
        // Against a part that does not conduct there is nothing to compare.
        let density_change = if base.status.connected {
            rep.factors.density - base.factors.density
        } else {
            0.0
        };
        let s = Suggestion {
            id: c.id.to_string(),
            principle: c.principle,
            patch: c.patch.clone(),
            from: c.from,
            to: c.to,
            factors: rep.factors,
            gain: if gain.is_finite() { gain } else { 1e6 },
            density_change,
            warnings: warnings_for(c, &q, density_change),
            critical: c.critical || !base.status.connected,
        };
        match suggestions.iter_mut().find(|x| x.id == s.id) {
            Some(existing) if existing.gain >= s.gain => {}
            Some(existing) => *existing = s,
            None => suggestions.push(s),
        }
    }
    suggestions.retain(|s| s.critical || s.gain > 0.015);
    suggestions.sort_by(|a, b| {
        b.critical
            .cmp(&a.critical)
            .then(b.gain.partial_cmp(&a.gain).unwrap_or(std::cmp::Ordering::Equal))
    });

    // Topologies: keep the better honeycomb orientation, mark the winner.
    let mut topologies: Vec<TopologyScore> = Vec::new();
    for (i, (pattern, _, patch, note, is_current)) in topo.iter().enumerate() {
        let rep = if *is_current { Some(base.clone()) } else { topo_reports[i].take() };
        let Some(rep) = rep else { continue };
        let score = TopologyScore {
            pattern: *pattern,
            patch: patch.clone(),
            factors: rep.factors,
            connected: rep.status.connected,
            current: *is_current,
            best: false,
            note: if *is_current { "current".into() } else { note.to_string() },
        };
        match topologies.iter_mut().find(|t| t.pattern == score.pattern) {
            Some(t) if t.current || t.factors.sigma_ratio >= score.factors.sigma_ratio => {}
            Some(t) => *t = score,
            None => topologies.push(score),
        }
    }
    if let Some(best) = topologies
        .iter_mut()
        .filter(|t| t.connected && t.factors.sigma_ratio > 0.0)
        .max_by(|a, b| a.factors.sigma_ratio.partial_cmp(&b.factors.sigma_ratio).unwrap_or(std::cmp::Ordering::Equal))
    {
        best.best = true;
    }
    // Name the honeycomb orientation by what it does to the current.
    for t in topologies.iter_mut() {
        if t.pattern != ScaffoldPattern::Honeycomb || t.current {
            continue;
        }
        let rotated = t.patch.honeycomb_rotate_90.unwrap_or(false);
        // Unrotated rows run along X.
        let rows_along = match axis {
            CurrentAxis::X => !rotated,
            CurrentAxis::Y => rotated,
            CurrentAxis::Z => false,
        };
        t.note = if axis == CurrentAxis::Z {
            "hc_vertical".into()
        } else if rows_along {
            "rows_along_current".into()
        } else {
            "bonds_along_current".into()
        };
    }

    AdvisorReport {
        base,
        anisotropy,
        suggestions,
        topologies,
        elapsed_ms: started.elapsed().as_secs_f64() * 1e3,
        valid: true,
        error: None,
    }
}
