//! Analysis kernels over a `GridField`.
//!
//! Everything here runs on the **full-resolution lattice** in the Rust process.
//! The frontend receives only what it draws, so raising glyph density or seed
//! count costs a payload, never a re-parse and never a JS-side field rebuild.
//!
//! Three principles hold throughout, because the point of this viewer is that
//! the picture is defensible:
//!
//! 1. **The conductor is the `occupancy >= 0.5` level set** of the mask. Glyphs,
//!    streamlines and slices all use that one definition, so nothing is ever
//!    drawn in air.
//! 2. **Sampling is disclosed, never hidden.** Uniform glyph and seed placement
//!    walks a sub-lattice of the export's own grid at an integer stride, and the
//!    stride is returned so the UI can say "1 node in 4^3" instead of implying
//!    the picture shows every node.
//! 3. **Statistics come from every valid cell**, not from a subsample, and are
//!    volume-weighted (one valid cell = one equal volume), so a percentile means
//!    "this fraction of the conductor's volume", which is what a reader assumes.

use serde::{Deserialize, Serialize};

use crate::ansys_derive::Derived;
use crate::ansys_grid::GridField;

// -- Shared helpers ----------------------------------------------------------

/// Smallest integer stride whose sub-lattice of valid cells still fits `budget`.
///
/// The candidate stride is always *counted* for real, never extrapolated from
/// the fill fraction: a scaffold's valid cells are far from uniformly spread, so
/// an estimate alone can miss the budget by several times. The cube-root
/// estimate only chooses where to start counting.
fn stride_for_budget(f: &GridField, budget: usize) -> usize {
    if budget == 0 || f.valid_count <= budget {
        return 1;
    }
    let max_stride = f.dims.iter().copied().max().unwrap_or(1).max(1);

    // Seed the search from the ideal cube-root stride rather than walking up
    // from 1: `count_sublattice(_, 1)` visits every lattice cell, which on a
    // 0.025 mm export is 257 million bit tests on every slider drag.
    let est = ((f.valid_count as f64 / budget as f64).cbrt().ceil() as usize).max(1);
    let mut s = est.min(max_stride);

    if count_sublattice(f, s) <= budget {
        // The estimate fits; a smaller stride shows more of the field, so walk
        // down while it still fits.
        while s > 1 && count_sublattice(f, s - 1) <= budget {
            s -= 1;
        }
        return s;
    }
    while s < max_stride {
        s += 1;
        if count_sublattice(f, s) <= budget {
            return s;
        }
    }
    max_stride
}

fn count_sublattice(f: &GridField, stride: usize) -> usize {
    let mut n = 0;
    let mut ix = 0;
    while ix < f.dims[0] {
        let mut iy = 0;
        while iy < f.dims[1] {
            let mut iz = 0;
            while iz < f.dims[2] {
                if f.is_valid(f.linear(ix, iy, iz)) {
                    n += 1;
                }
                iz += stride;
            }
            iy += stride;
        }
        ix += stride;
    }
    n
}

// -- Field statistics --------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldStats {
    pub valid_cells: usize,
    pub lattice_cells: usize,
    pub conductor_volume_mm3: f64,
    pub cell_volume_mm3: f64,
    pub min: f32,
    pub max: f32,
    pub mean: f32,
    /// p1, p5, p25, p50, p75, p95, p99, p99.9 -- volume-weighted.
    pub percentiles: Vec<f32>,
    pub percentile_levels: Vec<f32>,
    /// Histogram of the scalar over the conductor volume.
    pub hist_counts: Vec<u32>,
    pub hist_edges: Vec<f32>,
    /// `true` when the bin edges are log-spaced. A conductor's |J| is strongly
    /// left-skewed -- most of the volume sits in a narrow band while a long
    /// tail runs decades below it -- and linear bins put nearly everything in
    /// the last few, hiding exactly the dead regions worth seeing.
    pub hist_log: bool,
    /// Share of the volume integral carried by each tenth of the volume,
    /// weakest first. Sums to 1.
    pub share_by_decile: Vec<f32>,
    /// Median conductor thickness, in lattice cells.
    pub cells_across_feature: f32,
    /// `true` when the export is too coarse to resolve the field across a
    /// filament, i.e. fewer than 4 cells span the conductor.
    pub under_resolved: bool,
}

pub fn field_stats(f: &GridField, bins: usize) -> FieldStats {
    let s = &f.scalars;
    let levels = vec![1.0f32, 5.0, 25.0, 50.0, 75.0, 95.0, 99.0, 99.9];
    let percentiles: Vec<f32> = levels.iter().map(|&p| f.percentile(p as f64)).collect();
    let mean = if s.is_empty() {
        0.0
    } else {
        (s.iter().map(|&v| v as f64).sum::<f64>() / s.len() as f64) as f32
    };

    // Histogram between p0.1 and p99.9 so a single outlier cell cannot squash
    // the whole distribution into the first bin.
    let bins = bins.clamp(8, 512);
    let lo = f.percentile(0.1);
    let hi = f.percentile(99.9);
    let (lo, hi) = if hi > lo { (lo, hi) } else { (lo, lo + 1.0) };

    // Log bins once the spread is wide enough to need them.
    let hist_log = lo > 0.0 && hi / lo >= 50.0;
    let mut edges = Vec::with_capacity(bins + 1);
    if hist_log {
        let (l0, l1) = (lo.ln(), hi.ln());
        for i in 0..=bins {
            edges.push((l0 + (l1 - l0) * (i as f32 / bins as f32)).exp());
        }
    } else {
        for i in 0..=bins {
            edges.push(lo + (hi - lo) * (i as f32 / bins as f32));
        }
    }

    let mut counts = vec![0u32; bins];
    for &v in s {
        let t = if hist_log {
            if v <= 0.0 {
                0.0
            } else {
                (v.ln() - lo.ln()) / (hi.ln() - lo.ln())
            }
        } else {
            (v - lo) / (hi - lo)
        };
        let k = ((t * bins as f32).floor() as isize).clamp(0, bins as isize - 1) as usize;
        counts[k] += 1;
    }

    let across = f.cells_across_feature();
    FieldStats {
        valid_cells: f.valid_count,
        lattice_cells: f.dims[0] * f.dims[1] * f.dims[2],
        conductor_volume_mm3: f.conductor_volume(),
        cell_volume_mm3: f.cell_volume(),
        min: f.scalar_min,
        max: f.scalar_max,
        mean,
        percentiles,
        percentile_levels: levels,
        hist_counts: counts,
        hist_edges: edges,
        hist_log,
        share_by_decile: f.decile_shares(),
        cells_across_feature: across,
        under_resolved: across > 0.0 && across < 4.0,
    }
}

// -- Plane current -----------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaneCurrentCurve {
    pub axis: usize,
    /// Plane position along `axis`, mm.
    pub positions: Vec<f32>,
    /// Net current through each plane, amperes (J is A/m^2, areas in m^2).
    pub currents: Vec<f32>,
    /// Conductor cross-section area of each plane, mm^2.
    pub areas: Vec<f32>,
    pub mean: f32,
    pub std: f32,
    /// Scatter as a fraction of |mean|. For a steady current with electrodes
    /// only at the two ends of `axis`, charge conservation forces this to zero;
    /// what is left measures the export's own discretisation error.
    pub scatter: f32,
}

/// Net current through planes perpendicular to `axis`, by direct quadrature of
/// `J . n` over the conductor cross-section.
///
/// The cross-section is integrated on a `refine`x-finer 2-D grid inside the
/// plane, admitting a sub-sample when `occupancy >= 0.5`. Summing whole lattice
/// cells instead would quantise the area to a staircase, which on a 0.2 mm grid
/// over a 0.4 mm filament is a tens-of-percent error all by itself.
pub fn plane_currents(f: &GridField, axis: usize, refine: usize) -> PlaneCurrentCurve {
    let axis = axis.min(2);
    let (a1, a2) = match axis {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    let refine = refine.clamp(1, 8);
    let n1 = (f.dims[a1] - 1).max(1) * refine + 1;
    let n2 = (f.dims[a2] - 1).max(1) * refine + 1;
    let d1 = f.step[a1] / refine as f32;
    let d2 = f.step[a2] / refine as f32;
    // J is A/m^2 while the lattice is in mm.
    let da_m2 = (d1 as f64 * 1e-3) * (d2 as f64 * 1e-3);

    let mut positions = Vec::with_capacity(f.dims[axis]);
    let mut currents = Vec::with_capacity(f.dims[axis]);
    let mut areas = Vec::with_capacity(f.dims[axis]);

    for i in 0..f.dims[axis] {
        let pos = f.origin[axis] + i as f32 * f.step[axis];
        let mut acc = 0f64;
        let mut area = 0f64;
        for u in 0..n1 {
            for v in 0..n2 {
                let mut p = [0f32; 3];
                p[axis] = pos;
                p[a1] = f.origin[a1] + u as f32 * d1;
                p[a2] = f.origin[a2] + v as f32 * d2;
                if let Some((vec, _, occ)) = f.sample(p) {
                    if occ >= 0.5 {
                        acc += vec[axis] as f64 * da_m2;
                        area += (d1 as f64) * (d2 as f64);
                    }
                }
            }
        }
        positions.push(pos);
        currents.push(acc as f32);
        areas.push(area as f32);
    }

    // Summarise only over planes that actually cut conductor -- empty planes
    // carry zero current trivially and would fake a good conservation figure.
    let live: Vec<f32> = currents
        .iter()
        .zip(areas.iter())
        .filter(|(_, &a)| a > 0.0)
        .map(|(&c, _)| c)
        .collect();
    let mean = if live.is_empty() {
        0.0
    } else {
        live.iter().sum::<f32>() / live.len() as f32
    };
    let std = if live.len() < 2 {
        0.0
    } else {
        (live.iter().map(|&c| (c - mean).powi(2)).sum::<f32>() / (live.len() - 1) as f32).sqrt()
    };
    let scatter = if mean.abs() > 1e-30 {
        std / mean.abs()
    } else {
        0.0
    };

    PlaneCurrentCurve {
        axis,
        positions,
        currents,
        areas,
        mean,
        std,
        scatter,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentSummary {
    /// Axis the net current actually flows along, 0=X 1=Y 2=Z.
    pub axis: usize,
    /// Total current, amperes (signed: positive means along +axis).
    pub total_current_a: f32,
    /// Net current along each axis, amperes.
    pub per_axis_current_a: [f32; 3],
    /// Plane-to-plane spread along the conducting axis, relative to the total.
    /// Charge conservation forces this to zero for a two-terminal problem, so
    /// what is measured is the export's own discretisation error -- an upper
    /// bound on how far any integral quantity read off this file can be trusted.
    pub conservation_error: f32,
    /// Planes along the conducting axis that actually cut conductor.
    pub live_planes: usize,
    pub curve: PlaneCurrentCurve,
}

/// Work out which way the current flows and how well the export conserves it.
///
/// Integrates `J . n` over every plane of all three axes. The conducting axis is
/// the one with the largest net flux; the transverse axes net to ~zero by
/// symmetry, which is itself a sanity check. Reporting this means the viewer can
/// state the total current and its trustworthiness without the user having to
/// remember how the model was set up in AEDT.
pub fn current_summary(f: &GridField, refine: usize) -> CurrentSummary {
    let curves: Vec<PlaneCurrentCurve> = (0..3).map(|a| plane_currents(f, a, refine)).collect();
    let per_axis = [curves[0].mean, curves[1].mean, curves[2].mean];

    let axis = (0..3)
        .max_by(|&a, &b| {
            per_axis[a]
                .abs()
                .partial_cmp(&per_axis[b].abs())
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(0);

    let curve = curves[axis].clone();
    let live_planes = curve.areas.iter().filter(|&&a| a > 0.0).count();
    // Normalise the spread by the total current, not by each axis's own mean:
    // a transverse axis has a near-zero mean, which would otherwise blow its
    // relative scatter up to meaningless hundreds of percent.
    let denom = per_axis[axis].abs().max(1e-30);
    let conservation_error = curve.std / denom;

    CurrentSummary {
        axis,
        total_current_a: per_axis[axis],
        per_axis_current_a: per_axis,
        conservation_error,
        live_planes,
        curve,
    }
}

// -- Vector glyphs -----------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Placement {
    /// Every `stride`-th node of the export grid.
    Lattice,
    /// Blue-noise (Poisson-disk) points at uniform density.
    #[default]
    Poisson,
    /// Blue noise whose local spacing tightens where an importance field is
    /// high -- more arrows where something is actually happening.
    PoissonWeighted,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlyphOptions {
    /// Maximum glyphs to return.
    pub budget: usize,
    /// Force this sub-lattice stride (lattice placement only).
    pub stride: Option<usize>,
    /// Name the blue-noise spacing outright, in mm, instead of deriving it from
    /// `budget` — the analogue of AEDT's `ArrowSpacing`, which is the number a
    /// user of that program actually reaches for. `budget` still caps the
    /// result. Ignored by lattice placement, which has `stride` for the job.
    #[serde(default)]
    pub spacing_mm: Option<f32>,
    /// Absent or unknown values fall back to the defaults rather than failing
    /// the request: a caller running slightly ahead of or behind this binary
    /// should get a picture, not an error that blanks every other layer too.
    #[serde(default)]
    pub placement: Placement,
    /// Scalar carried back per glyph, for colour.
    #[serde(default)]
    pub color_by: Derived,
    /// Importance field for `PoissonWeighted`.
    #[serde(default = "default_weight")]
    pub weight_by: Derived,
    /// Conducting axis, for the direction-relative derived fields.
    #[serde(default)]
    pub axis: usize,
    /// Drop glyphs weaker than this fraction (0..1) of the p99 magnitude.
    pub min_magnitude_frac: f32,
    /// Drop glyphs whose colour field is below this percentile. This is what
    /// clears the uniform interior out of the way when plotting a feature
    /// field, leaving only the places the flow is doing something.
    #[serde(default)]
    pub min_color_percentile: f32,
    /// Restrict to a slab around `clip_pos` on `clip_axis`, mm.
    pub clip_axis: Option<usize>,
    pub clip_pos: Option<f32>,
    pub clip_thickness: Option<f32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlyphMeta {
    pub count: usize,
    /// Sub-lattice stride, or 0 when the placement is not lattice-based.
    pub stride: usize,
    /// Mean spacing between returned glyphs, mm -- the length a glyph may take
    /// before neighbours start to overlap.
    pub sample_spacing: f32,
    pub candidates: usize,
    pub total_valid: usize,
    pub magnitude_p99: f32,
    /// 65 ascending order statistics of |J| over the whole conductor, so the
    /// frontend can map a magnitude to its percentile for rank-based arrow
    /// lengths without shipping the whole distribution.
    pub magnitude_quantiles: Vec<f32>,
    /// Summary of the scalar returned per glyph.
    pub color: crate::ansys_derive::DerivedSummary,
    /// Was the density deliberately biased? The UI has to say so when it was.
    pub weighted: bool,
}

fn default_weight() -> Derived {
    Derived::Curvature
}

/// Stride for a deterministic scattered walk over every lattice cell.
///
/// Multiplying the counter by a large prime modulo the cell count visits every
/// cell exactly once in an order with no spatial correlation -- the shuffle a
/// blue-noise sampler needs, without allocating a permutation of five million
/// indices or pulling in an RNG. Determinism matters here: the same dataset and
/// settings must always produce the same picture.
const SCATTER_PRIME: u64 = 2_654_435_761;

/// Poisson-disk placement over the conductor.
///
/// A regular sub-lattice is unbiased, but it is also *periodic* -- and so is a
/// printed scaffold. Sampling one with the other lines the arrows up in rows
/// and beats the two periods against each other, which reads as structure that
/// is not in the data. Poisson-disk points have the same density everywhere and
/// no preferred direction, so what is left in the picture is the field.
struct BlueNoise {
    r_base: f32,
    origin: [f32; 3],
    dim: [usize; 3],
    cell: f32,
    bins: Vec<Vec<u32>>,
    pts: Vec<[f32; 3]>,
    radii: Vec<f32>,
}

impl BlueNoise {
    fn new(lo: [f32; 3], hi: [f32; 3], r_base: f32, r_max: f32) -> Self {
        let cell = r_max.max(1e-6);
        let mut dim = [1usize; 3];
        for a in 0..3 {
            dim[a] = (((hi[a] - lo[a]) / cell).ceil() as usize + 3).max(1);
        }
        BlueNoise {
            r_base,
            origin: lo,
            dim,
            cell,
            bins: vec![Vec::new(); dim[0] * dim[1] * dim[2]],
            pts: Vec::new(),
            radii: Vec::new(),
        }
    }

    #[inline]
    fn bin_of(&self, p: [f32; 3]) -> [usize; 3] {
        let mut b = [0usize; 3];
        for a in 0..3 {
            let k = ((p[a] - self.origin[a]) / self.cell).floor() as isize + 1;
            b[a] = k.clamp(0, self.dim[a] as isize - 1) as usize;
        }
        b
    }

    /// Accept `p` unless it lands inside the exclusion disk of a sample already
    /// taken. The test uses the larger of the two radii, so neither point ends
    /// up sitting inside the other's spacing.
    fn try_insert(&mut self, p: [f32; 3], r: f32) -> bool {
        let b = self.bin_of(p);
        for dx in -1isize..=1 {
            for dy in -1isize..=1 {
                for dz in -1isize..=1 {
                    let (x, y, z) = (b[0] as isize + dx, b[1] as isize + dy, b[2] as isize + dz);
                    if x < 0 || y < 0 || z < 0 {
                        continue;
                    }
                    let (x, y, z) = (x as usize, y as usize, z as usize);
                    if x >= self.dim[0] || y >= self.dim[1] || z >= self.dim[2] {
                        continue;
                    }
                    let bi = (x * self.dim[1] + y) * self.dim[2] + z;
                    for &i in &self.bins[bi] {
                        let q = self.pts[i as usize];
                        let d2 = (q[0] - p[0]).powi(2)
                            + (q[1] - p[1]).powi(2)
                            + (q[2] - p[2]).powi(2);
                        let need = r.max(self.radii[i as usize]);
                        if d2 < need * need {
                            return false;
                        }
                    }
                }
            }
        }
        let idx = self.pts.len() as u32;
        self.pts.push(p);
        self.radii.push(r);
        let bi = (b[0] * self.dim[1] + b[1]) * self.dim[2] + b[2];
        self.bins[bi].push(idx);
        true
    }
}

/// Sample the vector field for display.
///
/// Whatever the placement, the rule that produced it is reported back in the
/// metadata: the picture must never imply a density the data does not have.
/// Conductor volume inside the requested slab, or the whole conductor when no
/// slab was asked for.
///
/// Counted from the mask rather than assumed uniform: a scaffold is mostly air,
/// and the fraction of it that is metal varies a great deal between one height
/// and the next.
fn slab_volume(f: &GridField, o: &GlyphOptions, half: f32) -> f64 {
    let full = f.conductor_volume().max(1e-9);
    let (a, c) = match (o.clip_axis, o.clip_pos) {
        (Some(a), Some(c)) if half > 0.0 => (a.min(2), c),
        _ => return full,
    };
    let step = f.step[a].max(1e-9);
    let lo = (((c - half - f.origin[a]) / step).floor()).max(0.0) as usize;
    let hi = (((c + half - f.origin[a]) / step).ceil()).max(0.0) as usize;
    let hi = hi.min(f.dims[a].saturating_sub(1));
    if lo > hi {
        return f.cell_volume().max(1e-9);
    }
    let (nx, ny, nz) = (f.dims[0], f.dims[1], f.dims[2]);
    let mut count = 0usize;
    let range = |k: usize| if k == a { (lo, hi) } else { (0, [nx, ny, nz][k].saturating_sub(1)) };
    let (x0, x1) = range(0);
    let (y0, y1) = range(1);
    let (z0, z1) = range(2);
    for ix in x0..=x1 {
        for iy in y0..=y1 {
            for iz in z0..=z1 {
                if f.slot(f.linear(ix, iy, iz)).is_some() {
                    count += 1;
                }
            }
        }
    }
    (count as f64 * f.cell_volume()).max(f.cell_volume())
}

pub fn glyphs(field_id: u64, f: &GridField, o: &GlyphOptions) -> (GlyphMeta, Vec<u8>) {
    let p99 = f.percentile(99.0).max(1e-30);
    let min_mag = o.min_magnitude_frac.clamp(0.0, 1.0) * p99;
    let half = o.clip_thickness.unwrap_or(0.0) * 0.5;
    let budget = o.budget.max(1);

    let color = crate::ansys_derive::get(field_id, f, o.color_by, o.axis);
    let color_floor = if o.min_color_percentile > 0.0 {
        color.percentile(o.min_color_percentile.clamp(0.0, 100.0) as f64)
    } else {
        f32::NEG_INFINITY
    };

    let in_slab = |p: &[f32; 3]| match (o.clip_axis, o.clip_pos) {
        (Some(a), Some(c)) if half > 0.0 => (p[a.min(2)] - c).abs() <= half,
        _ => true,
    };

    let mut pos: Vec<f32> = Vec::new();
    let mut vecs: Vec<f32> = Vec::new();
    let mut scal: Vec<f32> = Vec::new();
    let mut candidates = 0usize;
    let mut stride_used = 0usize;
    // Assigned by every branch below; the placements disagree on what sets it.
    let spacing;

    match o.placement {
        Placement::Lattice => {
            let stride = o
                .stride
                .filter(|&s| s >= 1)
                .unwrap_or_else(|| stride_for_budget(f, budget));
            stride_used = stride;
            spacing = f.mean_step() * stride as f32;

            let mut ix = 0;
            while ix < f.dims[0] {
                let mut iy = 0;
                while iy < f.dims[1] {
                    let mut iz = 0;
                    while iz < f.dims[2] {
                        if let Some(sl) = f.slot(f.linear(ix, iy, iz)) {
                            candidates += 1;
                            let p = f.pos(ix, iy, iz);
                            let c = color.values[sl];
                            if in_slab(&p)
                                && f.scalars[sl] >= min_mag
                                && c.is_finite()
                                && c >= color_floor
                            {
                                pos.extend_from_slice(&p);
                                vecs.extend_from_slice(&f.vec_at(sl));
                                scal.push(c);
                            }
                        }
                        iz += stride;
                    }
                    iy += stride;
                }
                ix += stride;
            }
        }

        Placement::Poisson | Placement::PoissonWeighted => {
            let weighted = o.placement == Placement::PoissonWeighted;
            let weight = if weighted {
                Some(crate::ansys_derive::get(field_id, f, o.weight_by, o.axis))
            } else {
                None
            };

            // Spacing that packs `budget` points into the region the caller
            // asked about. The 0.75 factor accounts for Poisson-disk packing
            // being looser than the cubic lattice the naive cube root assumes.
            //
            // When a slab is requested the spacing must come from **the slab**,
            // not from the whole body. Sizing it on the body and then throwing
            // away everything outside the slab delivers a few per cent of the
            // budget: a section asked for four thousand arrows and got eight
            // hundred, which is not a sparse picture of the field, it is a
            // picture of the wrong volume.
            let vol = slab_volume(f, o, half);
            let mut r_base = match o.spacing_mm.filter(|s| *s > 0.0) {
                // Spacing named outright, the way AEDT's `ArrowSpacing` names
                // it. Nothing is derived from the budget in this branch: the
                // budget stays a hard cap, so asking for a spacing finer than
                // the machine can draw truncates the picture rather than
                // quietly widening the arrows apart from each other.
                Some(s) => s,
                None => {
                    let mut r = ((vol / budget as f64).cbrt() as f32) * 0.75;
                    // A slab thinner than that spacing is packed in two
                    // dimensions, not three, and the cube-root estimate would
                    // space the arrows far too widely across the face of it.
                    let thickness = (2.0 * half) as f64;
                    if half > 0.0 && (r as f64) > thickness {
                        let area = vol / thickness.max(1e-9);
                        r = ((area / budget as f64).sqrt() as f32) * 0.85;
                    }
                    r
                }
            };
            let (mut r_min, mut r_max) = (r_base * 0.45, r_base * 2.2);

            // Reference for the importance mapping: p95, so a handful of
            // extreme cells cannot collapse the spacing everywhere else.
            let w_ref = weight.as_ref().map(|w| w.percentile(95.0).max(1e-30));

            // Correct the spacing for the weighting before placing anything.
            //
            // Point density goes as 1/r^3, and r = r_base / ratio^(1/3), so the
            // count scales with the *mean* importance ratio. A feature field is
            // mostly small — the whole point of it — so leaving `r_base` at its
            // uniform value spaces the low-importance bulk far apart and the
            // run ends up delivering a fraction of the budget while walking
            // every cell looking for room. Rescaling by the mean ratio makes
            // the weighted mode hit the same count as the uniform one.
            //
            // Skipped when the caller named a spacing: rescaling would move the
            // mean spacing off the number they asked for, and then the control
            // would not mean what it says.
            if let (Some(w), Some(wr), None) = (&weight, w_ref, o.spacing_mm.filter(|s| *s > 0.0)) {
                let lo_r = (r_base / r_max).powi(3);
                let hi_r = (r_base / r_min).powi(3);
                let mut sum = 0f64;
                let mut n = 0usize;
                for &v in &w.values {
                    if v.is_finite() {
                        sum += ((v.abs() / wr).clamp(lo_r, hi_r)) as f64;
                        n += 1;
                    }
                }
                if n > 0 && sum > 0.0 {
                    let mean_ratio = (sum / n as f64) as f32;
                    r_base *= mean_ratio.cbrt();
                    r_min = r_base * 0.45;
                    r_max = r_base * 2.2;
                }
            }

            let (lo, hi) = f.conductor_bounds();
            let mut bn = BlueNoise::new(lo, hi, r_base, r_max);

            let (nx, ny, nz) = (f.dims[0], f.dims[1], f.dims[2]);
            let total = (nx * ny * nz) as u64;

            // How many candidate points to offer per cell.
            //
            // The loop below walks the lattice and offers **one** jittered point
            // per cell, so the densest picture it could ever draw was one arrow
            // per export cell. That is a hard ceiling nothing in the interface
            // could get past, and it bites exactly where it matters: a solver's
            // own section figure of this scaffold wants arrows about 0.06 mm
            // apart, and the export is 0.05 mm, so the wanted spacing is barely
            // over one cell. Asking for it produced a sparse, visibly gridded
            // field — one candidate per cell, most of them rejected by their
            // neighbours, the survivors sitting a lattice step apart.
            //
            // The field is trilinearly interpolable everywhere, so there is no
            // reason a glyph has to belong to a cell at all. Offering several
            // independently jittered candidates per cell lifts the ceiling; blue
            // noise still decides which survive, so the minimum-distance
            // property — the whole point of it — is untouched. Capped, because
            // this multiplies the walk.
            let cell = f.mean_step().max(1e-6);
            let passes = if r_base >= cell {
                1usize
            } else {
                ((cell / r_base).powi(3).ceil() as usize).clamp(1, 64)
            };

            let mut k: u64 = 0;
            let sweep = total * passes as u64;
            while k < sweep && bn.pts.len() < budget {
                let pass = (k / total) as u32;
                let li = ((k.wrapping_mul(SCATTER_PRIME)) % total) as usize;
                k += 1;

                let Some(sl) = f.slot(li) else { continue };
                candidates += 1;

                let iz = li % nz;
                let iy = (li / nz) % ny;
                let ix = li / (nz * ny);
                let node = f.pos(ix, iy, iz);

                // Jitter off the node, then read the field where the arrow
                // actually sits.
                //
                // Blue noise decorrelates *which* cells are chosen, but if every
                // arrow still sits exactly on an export node, the positions stay
                // quantised to the 0.05 mm lattice — and on a printed scaffold,
                // whose filaments are themselves periodic, that residue is
                // enough to read as rows. Offsetting inside the cell and
                // sampling trilinearly puts the glyph at a genuinely continuous
                // position, using the same interpolant the streamline
                // integrator and the slice already use.
                // Seeded by the pass as well, so a cell visited twice offers
                // two different points rather than the same one twice.
                let h = ((li as u64).wrapping_mul(SCATTER_PRIME))
                    ^ 0x9E37_79B9_7F4A_7C15
                    ^ ((pass as u64).wrapping_mul(0xD1B5_4A32_D192_ED03));
                let jit = |shift: u32| -> f32 {
                    (((h >> shift) & 0xFFFF) as f32 / 65535.0) - 0.5
                };
                let p = [
                    node[0] + jit(0) * f.step[0],
                    node[1] + jit(16) * f.step[1],
                    node[2] + jit(32) * f.step[2],
                ];

                let c = color.values[sl];
                if !in_slab(&p) || f.scalars[sl] < min_mag || !c.is_finite() || c < color_floor {
                    continue;
                }

                // The jittered point must still be inside the conductor, by the
                // same occupancy >= 0.5 rule everything else obeys.
                let Some((jv, _, occ)) = f.sample(p) else {
                    continue;
                };
                if occ < 0.5 {
                    continue;
                }

                let r = match (&weight, w_ref) {
                    (Some(w), Some(wr)) => {
                        let wv = w.values[sl];
                        if !wv.is_finite() {
                            r_max
                        } else {
                            // Density goes with importance, so spacing goes
                            // with its cube root in three dimensions.
                            let ratio = (wv.abs() / wr).max(1e-6);
                            (r_base / ratio.cbrt()).clamp(r_min, r_max)
                        }
                    }
                    _ => r_base,
                };

                if bn.try_insert(p, r) {
                    pos.extend_from_slice(&p);
                    // Direction and length come from the interpolated vector at
                    // the glyph's own position; the colour scalar stays the
                    // cell's, because the feature fields are finite differences
                    // defined on the lattice and interpolating them would blur
                    // the very edges they exist to sharpen.
                    vecs.extend_from_slice(&jv);
                    scal.push(c);
                }
            }
            spacing = bn.r_base;
        }
    }

    let count = scal.len();
    let mut blob = Vec::with_capacity(8 + count * 28);
    blob.extend_from_slice(&(count as u32).to_le_bytes());
    blob.extend_from_slice(&(stride_used as u32).to_le_bytes());
    for v in &pos {
        blob.extend_from_slice(&v.to_le_bytes());
    }
    for v in &vecs {
        blob.extend_from_slice(&v.to_le_bytes());
    }
    for v in &scal {
        blob.extend_from_slice(&v.to_le_bytes());
    }

    let magnitude_quantiles: Vec<f32> = (0..=64)
        .map(|i| f.percentile(i as f64 * 100.0 / 64.0))
        .collect();

    (
        GlyphMeta {
            count,
            stride: stride_used,
            sample_spacing: spacing,
            candidates,
            total_valid: f.valid_count,
            magnitude_p99: p99,
            magnitude_quantiles,
            color: crate::ansys_derive::summarise(&color),
            weighted: o.placement == Placement::PoissonWeighted,
        },
        blob,
    )
}

// -- Streamlines -------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeedMode {
    /// Every `stride`-th valid node -- spatially unbiased.
    Uniform,
    /// Sampled with probability proportional to |J|: deliberately biased toward
    /// the hot regions. The UI must label it as such.
    Magnitude,
    /// Only where the flow is vertical-dominant (|Jz| > |Jxy|) -- the
    /// filament-to-filament contacts, which are ~1 % of the volume and which
    /// uniform seeding almost never lands on.
    CrossLayer,
    /// A regular rake on a plane, for showing what crosses a section.
    Rake,
    /// Around explicit world points (a viewport click).
    Points,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamlineOptions {
    pub seed_mode: SeedMode,
    /// Target number of seeds.
    pub count: usize,
    /// Arc-length limit per direction, mm.
    pub max_length_mm: f32,
    /// Integration step as a fraction of the lattice step. 0.35 resolves the
    /// bends inside a junction; below ~0.1 it only costs time.
    pub step_frac: f32,
    /// Trace upstream as well as downstream from each seed.
    pub bidirectional: bool,
    /// Rake plane, when `seed_mode == Rake`.
    pub rake_axis: Option<usize>,
    pub rake_pos: Option<f32>,
    /// Explicit seeds, when `seed_mode == Points`.
    pub points: Option<Vec<[f32; 3]>>,
    /// Skip seeds weaker than this fraction (0..1) of the p99 magnitude.
    pub min_magnitude_frac: f32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamlineMeta {
    pub line_count: usize,
    pub point_count: usize,
    pub seeds_requested: usize,
    pub seeds_used: usize,
    pub stride: usize,
    pub step_mm: f32,
    /// Lines that ran into the arc-length limit rather than reaching a
    /// boundary. A high share means `max_length_mm` is truncating the picture.
    pub truncated: usize,
    pub magnitude_p99: f32,
    pub biased_seeding: bool,
}

struct Line {
    pts: Vec<f32>,
    mags: Vec<f32>,
    truncated: bool,
}

/// Trace one field line from `seed`, integrating `dp/ds = J/|J|` with classical
/// RK4 and stopping at the conductor surface.
///
/// The stop test is `occupancy < 0.5` -- the same level set the mask's
/// marching-cubes surface would have -- so a line ends where the metal ends, to
/// within half a cell, instead of wherever a smoothing kernel happened to run
/// out of neighbours.
fn trace(f: &GridField, seed: [f32; 3], step: f32, max_len: f32, sign: f32) -> Line {
    let h = step * sign;
    let max_steps = ((max_len / step).ceil() as usize).clamp(1, 200_000);
    let mut p = seed;
    let mut pts: Vec<f32> = Vec::new();
    let mut mags: Vec<f32> = Vec::new();
    let mut truncated = true;

    for _ in 0..max_steps {
        let Some((k1, occ)) = f.direction(p) else {
            truncated = false;
            break;
        };
        if occ < 0.5 {
            truncated = false;
            break;
        }
        let mid1 = [
            p[0] + k1[0] * h * 0.5,
            p[1] + k1[1] * h * 0.5,
            p[2] + k1[2] * h * 0.5,
        ];
        let k2 = f.direction(mid1).map(|(d, _)| d).unwrap_or(k1);
        let mid2 = [
            p[0] + k2[0] * h * 0.5,
            p[1] + k2[1] * h * 0.5,
            p[2] + k2[2] * h * 0.5,
        ];
        let k3 = f.direction(mid2).map(|(d, _)| d).unwrap_or(k2);
        let end = [p[0] + k3[0] * h, p[1] + k3[1] * h, p[2] + k3[2] * h];
        let k4 = f.direction(end).map(|(d, _)| d).unwrap_or(k3);

        let mut d = [
            (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0]) / 6.0,
            (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1]) / 6.0,
            (k1[2] + 2.0 * k2[2] + 2.0 * k3[2] + k4[2]) / 6.0,
        ];
        let dm = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
        if dm < 1e-9 {
            truncated = false;
            break;
        }
        d = [d[0] / dm, d[1] / dm, d[2] / dm];

        let next = [p[0] + d[0] * h, p[1] + d[1] * h, p[2] + d[2] * h];
        // Do not emit a vertex the integrator cannot stand behind: check the
        // destination before committing to it.
        match f.sample(next) {
            Some((v, _, o)) if o >= 0.5 => {
                p = next;
                pts.extend_from_slice(&p);
                mags.push((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt());
            }
            _ => {
                truncated = false;
                break;
            }
        }
    }

    Line {
        pts,
        mags,
        truncated,
    }
}

pub fn streamlines(f: &GridField, o: &StreamlineOptions) -> Result<(StreamlineMeta, Vec<u8>), String> {
    if !f.has_vectors {
        return Err("this dataset has no vector field to trace".into());
    }
    let p99 = f.percentile(99.0).max(1e-30);
    let min_mag = o.min_magnitude_frac.clamp(0.0, 1.0) * p99;

    let want = o.count.max(1);
    let (seeds, stride) = build_seeds(f, o, want, min_mag)?;

    let step = f.mean_step() * o.step_frac.clamp(0.02, 1.0);
    let max_len = o.max_length_mm.max(step * 2.0);

    // One worker per core; seeds are independent so this is a plain split.
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(seeds.len().max(1));
    let chunk = seeds.len().div_ceil(threads.max(1));
    let mut lines: Vec<Line> = Vec::with_capacity(seeds.len());

    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for part in seeds.chunks(chunk.max(1)) {
            handles.push(scope.spawn(move || {
                let mut out: Vec<Line> = Vec::with_capacity(part.len());
                for &s in part {
                    let fwd = trace(f, s, step, max_len, 1.0);
                    let mut pts: Vec<f32> = Vec::new();
                    let mut mags: Vec<f32> = Vec::new();
                    if o.bidirectional {
                        let bwd = trace(f, s, step, max_len, -1.0);
                        // Reverse the upstream half so the polyline runs
                        // strictly along the current.
                        let n = bwd.mags.len();
                        for i in (0..n).rev() {
                            pts.extend_from_slice(&bwd.pts[i * 3..i * 3 + 3]);
                            mags.push(bwd.mags[i]);
                        }
                    }
                    pts.extend_from_slice(&s);
                    mags.push(
                        f.sample(s)
                            .map(|(v, _, _)| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt())
                            .unwrap_or(0.0),
                    );
                    pts.extend_from_slice(&fwd.pts);
                    mags.extend_from_slice(&fwd.mags);
                    if mags.len() >= 2 {
                        out.push(Line {
                            pts,
                            mags,
                            truncated: fwd.truncated,
                        });
                    }
                }
                out
            }));
        }
        for h in handles {
            if let Ok(part) = h.join() {
                lines.extend(part);
            }
        }
    });

    let truncated = lines.iter().filter(|l| l.truncated).count();
    let point_count: usize = lines.iter().map(|l| l.mags.len()).sum();

    // u32 line_count | u32 point_count | u32[line_count] counts
    // | f32[point_count*3] positions | f32[point_count] magnitudes
    let mut blob = Vec::with_capacity(8 + lines.len() * 4 + point_count * 16);
    blob.extend_from_slice(&(lines.len() as u32).to_le_bytes());
    blob.extend_from_slice(&(point_count as u32).to_le_bytes());
    for l in &lines {
        blob.extend_from_slice(&(l.mags.len() as u32).to_le_bytes());
    }
    for l in &lines {
        for v in &l.pts {
            blob.extend_from_slice(&v.to_le_bytes());
        }
    }
    for l in &lines {
        for v in &l.mags {
            blob.extend_from_slice(&v.to_le_bytes());
        }
    }

    Ok((
        StreamlineMeta {
            line_count: lines.len(),
            point_count,
            seeds_requested: want,
            seeds_used: seeds.len(),
            stride,
            step_mm: step,
            truncated,
            magnitude_p99: p99,
            biased_seeding: o.seed_mode == SeedMode::Magnitude,
        },
        blob,
    ))
}

fn build_seeds(
    f: &GridField,
    o: &StreamlineOptions,
    want: usize,
    min_mag: f32,
) -> Result<(Vec<[f32; 3]>, usize), String> {
    let mut seeds: Vec<[f32; 3]> = Vec::new();
    let mut stride = 1usize;

    match o.seed_mode {
        SeedMode::Points => {
            let pts = o
                .points
                .as_ref()
                .ok_or_else(|| "point seeding requires `points`".to_string())?;
            for p in pts {
                if let Some((_, _, occ)) = f.sample(*p) {
                    if occ >= 0.5 {
                        seeds.push(*p);
                    }
                }
            }
        }
        SeedMode::Rake => {
            let axis = o.rake_axis.unwrap_or(0).min(2);
            let pos = o
                .rake_pos
                .unwrap_or(f.origin[axis] + f.step[axis] * (f.dims[axis] - 1) as f32 * 0.5);
            let (a1, a2) = match axis {
                0 => (1, 2),
                1 => (0, 2),
                _ => (0, 1),
            };
            // Square-ish rake sized to the request.
            let n = (want as f64).sqrt().ceil().max(1.0) as usize;
            for u in 0..n {
                for v in 0..n {
                    let mut p = [0f32; 3];
                    p[axis] = pos;
                    p[a1] = f.origin[a1]
                        + f.step[a1] * (f.dims[a1] - 1) as f32 * (u as f32 + 0.5) / n as f32;
                    p[a2] = f.origin[a2]
                        + f.step[a2] * (f.dims[a2] - 1) as f32 * (v as f32 + 0.5) / n as f32;
                    if let Some((vec, _, occ)) = f.sample(p) {
                        let m = (vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2]).sqrt();
                        if occ >= 0.5 && m >= min_mag {
                            seeds.push(p);
                        }
                    }
                }
            }
        }
        SeedMode::CrossLayer => {
            // Collect every contact-zone node, then thin evenly to the budget.
            let mut cand: Vec<[f32; 3]> = Vec::new();
            for ix in 0..f.dims[0] {
                for iy in 0..f.dims[1] {
                    for iz in 0..f.dims[2] {
                        if let Some(sl) = f.slot(f.linear(ix, iy, iz)) {
                            if f.scalars[sl] < min_mag {
                                continue;
                            }
                            let v = f.vec_at(sl);
                            if v[2].abs() > (v[0] * v[0] + v[1] * v[1]).sqrt() {
                                cand.push(f.pos(ix, iy, iz));
                            }
                        }
                    }
                }
            }
            if cand.len() <= want {
                seeds = cand;
            } else {
                let step = cand.len() as f64 / want as f64;
                for k in 0..want {
                    seeds.push(cand[(k as f64 * step) as usize]);
                }
            }
        }
        SeedMode::Magnitude => {
            // Deterministic |J|-weighted thinning: walk the valid cells
            // accumulating magnitude and drop a seed each time the running sum
            // crosses another 1/want of the total. No RNG, so the same dataset
            // and count always give the same picture.
            let total: f64 = f.scalars.iter().map(|&v| v as f64).sum();
            if total <= 0.0 {
                return Err("field magnitude is zero everywhere".into());
            }
            let quantum = total / want as f64;
            let mut acc = 0f64;
            let mut next = quantum * 0.5;
            for ix in 0..f.dims[0] {
                for iy in 0..f.dims[1] {
                    for iz in 0..f.dims[2] {
                        if let Some(sl) = f.slot(f.linear(ix, iy, iz)) {
                            acc += f.scalars[sl] as f64;
                            while acc >= next && seeds.len() < want {
                                seeds.push(f.pos(ix, iy, iz));
                                next += quantum;
                            }
                        }
                    }
                }
            }
        }
        SeedMode::Uniform => {
            stride = stride_for_budget(f, want);
            let mut ix = 0;
            while ix < f.dims[0] {
                let mut iy = 0;
                while iy < f.dims[1] {
                    let mut iz = 0;
                    while iz < f.dims[2] {
                        if let Some(sl) = f.slot(f.linear(ix, iy, iz)) {
                            if f.scalars[sl] >= min_mag {
                                seeds.push(f.pos(ix, iy, iz));
                            }
                        }
                        iz += stride;
                    }
                    iy += stride;
                }
                ix += stride;
            }
        }
    }

    if seeds.is_empty() {
        return Err("no seed landed inside the conductor (lower the magnitude threshold)".into());
    }
    Ok((seeds, stride))
}

// -- Hotspots ----------------------------------------------------------------

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotOptions {
    /// Percentile of the scalar (by conductor volume) above which a cell counts
    /// as hot. 99 means "the hottest 1 % of the conductor by volume".
    pub percentile: f32,
    /// Absolute threshold; overrides `percentile` when set.
    pub threshold: Option<f32>,
    /// Discard clusters smaller than this many cells -- single-cell specks are
    /// usually mesh noise, not physics.
    pub min_cells: usize,
    /// Return at most this many clusters, largest current share first.
    pub limit: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hotspot {
    pub cells: usize,
    pub volume_mm3: f64,
    pub centroid: [f32; 3],
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
    pub peak: f32,
    pub peak_at: [f32; 3],
    pub mean: f32,
    /// This cluster's share of the whole conductor's integral of the scalar
    /// over volume -- "how much of the action happens here".
    pub share: f32,
    /// Mean inside the cluster divided by the mean over the whole conductor:
    /// the plain-language "the field is N times stronger here" number. Share
    /// answers how much total current a spot carries; concentration answers how
    /// crowded it is, and a small spot can be extreme on one and negligible on
    /// the other.
    pub concentration: f32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotReport {
    pub threshold: f32,
    pub percentile: f32,
    pub hot_cells: usize,
    pub hot_volume_mm3: f64,
    pub hot_volume_frac: f32,
    /// Clusters found before the `min_cells` filter. When this greatly exceeds
    /// `cluster_count` the threshold is picking up isolated specks -- on a
    /// coarse export that is surface sampling noise, not physics.
    pub clusters_found: usize,
    /// Clusters that survived `min_cells`.
    pub cluster_count: usize,
    pub clusters: Vec<Hotspot>,
    /// Share of the volume integral carried by the returned clusters.
    pub reported_share: f32,
}

/// Find where the field concentrates: threshold the scalar, then group the hot
/// cells into 6-connected clusters and rank them.
///
/// This is the quantitative answer to "where do the vectors pile up". A colour
/// map only shows that *something* is bright somewhere; this returns each
/// concentration as an object with a volume, a centroid to fly the camera to, a
/// peak value and the fraction of the total it carries.
pub fn hotspots(f: &GridField, o: &HotspotOptions) -> HotspotReport {
    let percentile = o.percentile.clamp(0.0, 100.0);
    let threshold = o
        .threshold
        .unwrap_or_else(|| f.percentile(percentile as f64));

    // Labels indexed by *packed slot*, not by lattice cell: air is ~87 % of the
    // box, and a dense i32-per-cell array would be 1 GB on a 0.025 mm export.
    let mut label: Vec<i32> = vec![-1; f.valid_count];
    let total_integral: f64 = f.scalars.iter().map(|&v| v as f64).sum();

    struct Acc {
        cells: usize,
        sum: f64,
        c: [f64; 3],
        lo: [f32; 3],
        hi: [f32; 3],
        peak: f32,
        peak_at: [f32; 3],
    }
    let mut accs: Vec<Acc> = Vec::new();
    let mut stack: Vec<(usize, usize, usize)> = Vec::new();

    for ix in 0..f.dims[0] {
        for iy in 0..f.dims[1] {
            for iz in 0..f.dims[2] {
                let li = f.linear(ix, iy, iz);
                let Some(sl) = f.slot(li) else { continue };
                if label[sl] != -1 || f.scalars[sl] < threshold {
                    continue;
                }
                let id = accs.len() as i32;
                accs.push(Acc {
                    cells: 0,
                    sum: 0.0,
                    c: [0.0; 3],
                    lo: [f32::INFINITY; 3],
                    hi: [f32::NEG_INFINITY; 3],
                    peak: f32::NEG_INFINITY,
                    peak_at: [0.0; 3],
                });
                label[sl] = id;
                stack.push((ix, iy, iz));

                while let Some((x, y, z)) = stack.pop() {
                    let cli = f.linear(x, y, z);
                    let csl = match f.slot(cli) {
                        Some(s) => s,
                        None => continue,
                    };
                    let v = f.scalars[csl];
                    let p = f.pos(x, y, z);
                    let a = &mut accs[id as usize];
                    a.cells += 1;
                    a.sum += v as f64;
                    for k in 0..3 {
                        a.c[k] += p[k] as f64;
                        a.lo[k] = a.lo[k].min(p[k]);
                        a.hi[k] = a.hi[k].max(p[k]);
                    }
                    if v > a.peak {
                        a.peak = v;
                        a.peak_at = p;
                    }

                    let neigh = [
                        (x.wrapping_sub(1), y, z),
                        (x + 1, y, z),
                        (x, y.wrapping_sub(1), z),
                        (x, y + 1, z),
                        (x, y, z.wrapping_sub(1)),
                        (x, y, z + 1),
                    ];
                    for (nx, ny, nz) in neigh {
                        if nx >= f.dims[0] || ny >= f.dims[1] || nz >= f.dims[2] {
                            continue;
                        }
                        if let Some(nsl) = f.slot(f.linear(nx, ny, nz)) {
                            if label[nsl] == -1 && f.scalars[nsl] >= threshold {
                                label[nsl] = id;
                                stack.push((nx, ny, nz));
                            }
                        }
                    }
                }
            }
        }
    }

    let cell_vol = f.cell_volume();
    let hot_cells: usize = accs.iter().map(|a| a.cells).sum();
    let global_mean = if f.valid_count > 0 {
        total_integral / f.valid_count as f64
    } else {
        0.0
    };
    let mut out: Vec<Hotspot> = accs
        .iter()
        .filter(|a| a.cells >= o.min_cells.max(1))
        .map(|a| Hotspot {
            cells: a.cells,
            volume_mm3: a.cells as f64 * cell_vol,
            centroid: [
                (a.c[0] / a.cells as f64) as f32,
                (a.c[1] / a.cells as f64) as f32,
                (a.c[2] / a.cells as f64) as f32,
            ],
            bbox_min: a.lo,
            bbox_max: a.hi,
            peak: a.peak,
            peak_at: a.peak_at,
            mean: (a.sum / a.cells as f64) as f32,
            share: if total_integral > 0.0 {
                (a.sum / total_integral) as f32
            } else {
                0.0
            },
            concentration: if global_mean > 0.0 {
                ((a.sum / a.cells as f64) / global_mean) as f32
            } else {
                0.0
            },
        })
        .collect();
    out.sort_by(|x, y| y.share.partial_cmp(&x.share).unwrap_or(std::cmp::Ordering::Equal));
    let clusters_found = accs.len();
    let cluster_count = out.len();
    out.truncate(o.limit.max(1));
    let reported_share = out.iter().map(|h| h.share).sum();

    HotspotReport {
        threshold,
        percentile,
        hot_cells,
        hot_volume_mm3: hot_cells as f64 * cell_vol,
        hot_volume_frac: if f.valid_count > 0 {
            hot_cells as f32 / f.valid_count as f32
        } else {
            0.0
        },
        clusters_found,
        cluster_count,
        clusters: out,
        reported_share,
    }
}

// -- Slice -------------------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceMeta {
    pub nu: usize,
    pub nv: usize,
    pub axis: usize,
    pub position: f32,
    pub origin: [f32; 3],
    pub du: [f32; 3],
    pub dv: [f32; 3],
    pub min: f32,
    pub max: f32,
    pub covered: usize,
}

/// Sample an axis-aligned plane into a regular image.
///
/// Rendering a slice as a texture rather than as a fog of points is the
/// difference between reading a value off the picture and guessing it: the
/// image is a direct trilinear evaluation of the field at each texel, with the
/// occupancy carried in the alpha channel so the conductor's outline is the
/// same `0.5` level set used everywhere else.
pub fn slice(f: &GridField, axis: usize, position: f32, refine: usize) -> (SliceMeta, Vec<u8>) {
    let axis = axis.min(2);
    let (a1, a2) = match axis {
        0 => (1, 2),
        1 => (0, 2),
        _ => (0, 1),
    };
    let refine = refine.clamp(1, 8);
    let nu = ((f.dims[a1] - 1).max(1) * refine + 1).min(4096);
    let nv = ((f.dims[a2] - 1).max(1) * refine + 1).min(4096);
    let d1 = f.step[a1] * (f.dims[a1] - 1) as f32 / (nu - 1).max(1) as f32;
    let d2 = f.step[a2] * (f.dims[a2] - 1) as f32 / (nv - 1).max(1) as f32;

    let mut origin = [0f32; 3];
    origin[axis] = position;
    origin[a1] = f.origin[a1];
    origin[a2] = f.origin[a2];
    let mut du = [0f32; 3];
    du[a1] = d1;
    let mut dv = [0f32; 3];
    dv[a2] = d2;

    let mut scal = Vec::with_capacity(nu * nv);
    let mut occs = Vec::with_capacity(nu * nv);
    let mut mn = f32::INFINITY;
    let mut mx = f32::NEG_INFINITY;
    let mut covered = 0usize;

    for v in 0..nv {
        for u in 0..nu {
            let mut p = origin;
            p[a1] += u as f32 * d1;
            p[a2] += v as f32 * d2;
            match f.sample(p) {
                Some((_, s, occ)) if occ >= 0.5 => {
                    scal.push(s);
                    occs.push(occ);
                    covered += 1;
                    mn = mn.min(s);
                    mx = mx.max(s);
                }
                // Outside the conductor the field has no value, but the
                // occupancy still does — and it is what the drawing code
                // contours to find the wall. Zeroing it here would round every
                // outline to the nearest whole cell.
                other => {
                    scal.push(f32::NAN);
                    occs.push(other.map(|(_, _, o)| o).unwrap_or(0.0));
                }
            }
        }
    }

    let mut blob = Vec::with_capacity(8 + scal.len() * 8);
    blob.extend_from_slice(&(nu as u32).to_le_bytes());
    blob.extend_from_slice(&(nv as u32).to_le_bytes());
    for s in &scal {
        blob.extend_from_slice(&s.to_le_bytes());
    }
    for o in &occs {
        blob.extend_from_slice(&o.to_le_bytes());
    }

    (
        SliceMeta {
            nu,
            nv,
            axis,
            position,
            origin,
            du,
            dv,
            min: if mn.is_finite() { mn } else { 0.0 },
            max: if mx.is_finite() { mx } else { 0.0 },
            covered,
        },
        blob,
    )
}

// -- Probe -------------------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub inside: bool,
    pub occupancy: f32,
    pub position: [f32; 3],
    pub vector: [f32; 3],
    pub magnitude: f32,
    pub scalar: f32,
    /// Nearest lattice node, so the reader can tell an interpolated value from
    /// a solved one.
    pub nearest_node: [usize; 3],
    pub nearest_value: Option<f32>,
}

pub fn probe(f: &GridField, p: [f32; 3]) -> Probe {
    let (vector, scalar, occupancy) = f.sample(p).unwrap_or(([0.0; 3], 0.0, 0.0));
    let mut node = [0usize; 3];
    for a in 0..3 {
        let i = ((p[a] - f.origin[a]) / f.step[a]).round();
        node[a] = i.clamp(0.0, (f.dims[a] - 1) as f32) as usize;
    }
    let nearest_value = f
        .slot(f.linear(node[0], node[1], node[2]))
        .map(|sl| f.scalars[sl]);
    Probe {
        inside: occupancy >= 0.5,
        occupancy,
        position: p,
        vector,
        magnitude: (vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2]).sqrt(),
        scalar,
        nearest_node: node,
        nearest_value,
    }
}
