//! Derived fields: the quantities that are *zero* in uniform flow.
//!
//! Arrows drawn from raw **J** in a DIW scaffold look like rows of identical
//! parallel sticks, and that is not a rendering fault — it is what the data
//! says. Inside a straight filament of uniform conductivity the current really
//! is uniform and axial, and that interior is ~95 % of the volume. Colouring by
//! |J| does not rescue it either: between p50 and p99 the magnitude spans only
//! about a factor of two, so every arrow gets nearly the same length and nearly
//! the same colour.
//!
//! All the behaviour worth looking at lives in the few percent of the volume
//! where the flow *stops* being uniform: filament junctions where current
//! splits, layer contacts where it climbs, and electrode edges where it crowds.
//! The way to make that visible is not more arrows — it is to plot a quantity
//! that vanishes wherever the flow is straight, so the uniform interior goes
//! dark and the features light themselves up.
//!
//! Note what is deliberately *not* here. For DC conduction in a homogeneous
//! conductor `J = -sigma grad V`, so `curl J = 0` and `div J = 0` identically:
//! the usual vector-field diagnostics are degenerate on this problem and would
//! show nothing but discretisation noise. The quantities below are the ones
//! that carry real signal.
//!
//! Every field is computed only where the finite-difference stencil is fully
//! inside the conductor, and is `NaN` elsewhere. A one-sided difference taken
//! across the staircase of the mask boundary produces large values that look
//! exactly like a physical feature, and painting those would be the same class
//! of dishonesty as drawing arrows in air.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::ansys_grid::GridField;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Derived {
    /// `|J|` itself — the field already stored, offered here so callers can
    /// treat every colour source uniformly.
    #[default]
    Magnitude,
    /// Curvature of the field line through the cell, `|(Jhat . grad) Jhat|`, in
    /// 1/mm. Exactly zero wherever the current runs straight; large where it
    /// turns. Its reciprocal is the radius of curvature of the current path, so
    /// a reading of 2 /mm means the current is turning through a 0.5 mm radius.
    Curvature,
    /// Fraction of the current running across the conducting axis,
    /// `|J_perp| / |J|`, 0..1. Zero in a filament aligned with the flow, near 1
    /// in a cross-filament or a vertical layer-to-layer transfer.
    Transverse,
    /// Signed alignment with the conducting axis, `Jhat . axis`, -1..1.
    /// Separates current going with the applied field from current doubling
    /// back, which a magnitude plot cannot show at all.
    Alignment,
    /// Relative gradient of the magnitude, `|grad |J|| / |J|`, in 1/mm — the
    /// crowding measure. Zero in uniform flow; peaks where the cross-section
    /// narrows and the current has to squeeze.
    Crowding,
}

impl Derived {
    pub fn label(self) -> &'static str {
        match self {
            Derived::Magnitude => "|J|",
            Derived::Curvature => "curvature",
            Derived::Transverse => "transverse fraction",
            Derived::Alignment => "axial alignment",
            Derived::Crowding => "crowding",
        }
    }

    pub fn unit(self) -> &'static str {
        match self {
            Derived::Magnitude => "A/m²",
            Derived::Curvature | Derived::Crowding => "1/mm",
            Derived::Transverse | Derived::Alignment => "",
        }
    }

    /// Does a *low* value mean "nothing happening here"? Drives whether the UI
    /// offers to hide the quiet regions.
    pub fn zero_is_uniform(self) -> bool {
        matches!(self, Derived::Curvature | Derived::Crowding | Derived::Transverse)
    }
}

/// A derived field, packed valid-only in the same slot order as `GridField`.
pub struct DerivedField {
    pub kind: Derived,
    pub values: Vec<f32>,
    /// Cells where the stencil left the conductor and no value could be formed.
    pub undefined: usize,
    pub min: f32,
    pub max: f32,
    /// Ascending order statistics, for percentile colour ranges without a sort
    /// on every request.
    quantiles: Vec<f32>,
}

impl DerivedField {
    pub fn percentile(&self, p: f64) -> f32 {
        let q = &self.quantiles;
        if q.is_empty() {
            return 0.0;
        }
        let x = (p.clamp(0.0, 100.0) / 100.0) * (q.len() - 1) as f64;
        let i = x.floor() as usize;
        let j = (i + 1).min(q.len() - 1);
        let t = (x - i as f64) as f32;
        q[i] * (1.0 - t) + q[j] * t
    }
}

fn registry() -> &'static Mutex<HashMap<(u64, Derived, usize), Arc<DerivedField>>> {
    static REG: OnceLock<Mutex<HashMap<(u64, Derived, usize), Arc<DerivedField>>>> =
        OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Fetch a derived field, computing it once per (field, kind, axis).
///
/// A full pass over five million cells with a neighbour stencil is not
/// something to repeat on every slider drag, and the result never changes for a
/// given import.
pub fn get(field_id: u64, f: &GridField, kind: Derived, axis: usize) -> Arc<DerivedField> {
    let key = (field_id, kind, axis);
    if let Some(hit) = registry().lock().unwrap().get(&key) {
        return hit.clone();
    }
    let built = Arc::new(compute(f, kind, axis));
    registry().lock().unwrap().insert(key, built.clone());
    built
}

/// Drop everything cached for a field. Called when the field is released.
pub fn forget(field_id: u64) {
    registry().lock().unwrap().retain(|(id, _, _), _| *id != field_id);
}

/// Unit direction at a lattice cell, or `None` if the cell is air or the field
/// vanishes there.
#[inline]
fn dir_at(f: &GridField, ix: usize, iy: usize, iz: usize) -> Option<[f32; 3]> {
    let sl = f.slot(f.linear(ix, iy, iz))?;
    let v = f.vec_at(sl);
    let m = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if m < 1e-30 {
        return None;
    }
    Some([v[0] / m, v[1] / m, v[2] / m])
}

#[inline]
fn mag_at(f: &GridField, ix: usize, iy: usize, iz: usize) -> Option<f32> {
    f.slot(f.linear(ix, iy, iz)).map(|sl| f.scalars[sl])
}

/// Central difference along `axis`, requiring *both* neighbours to be inside
/// the conductor.
///
/// Strictly central, never one-sided: a one-sided difference taken at the wall
/// straddles the mask staircase and yields a large value that is indexing the
/// surface roughness of the export, not the physics. Better to return nothing
/// and let the caller say "undefined here".
#[inline]
fn central<T, F>(f: &GridField, i: [usize; 3], axis: usize, h: f32, sample: F) -> Option<T>
where
    F: Fn(&GridField, usize, usize, usize) -> Option<T>,
    T: Diffable,
{
    if i[axis] == 0 || i[axis] + 1 >= f.dims[axis] {
        return None;
    }
    let mut lo = i;
    let mut hi = i;
    lo[axis] -= 1;
    hi[axis] += 1;
    let a = sample(f, lo[0], lo[1], lo[2])?;
    let b = sample(f, hi[0], hi[1], hi[2])?;
    Some(T::diff(b, a, 2.0 * h))
}

/// Minimal trait so `central` works for both scalars and vectors.
pub trait Diffable: Copy {
    fn diff(hi: Self, lo: Self, denom: f32) -> Self;
}

impl Diffable for f32 {
    #[inline]
    fn diff(hi: Self, lo: Self, denom: f32) -> Self {
        (hi - lo) / denom
    }
}

impl Diffable for [f32; 3] {
    #[inline]
    fn diff(hi: Self, lo: Self, denom: f32) -> Self {
        [
            (hi[0] - lo[0]) / denom,
            (hi[1] - lo[1]) / denom,
            (hi[2] - lo[2]) / denom,
        ]
    }
}

fn compute(f: &GridField, kind: Derived, axis: usize) -> DerivedField {
    let n = f.valid_count;
    let mut values = vec![f32::NAN; n];
    let mut undefined = 0usize;
    let axis = axis.min(2);

    for ix in 0..f.dims[0] {
        for iy in 0..f.dims[1] {
            for iz in 0..f.dims[2] {
                let li = f.linear(ix, iy, iz);
                let Some(sl) = f.slot(li) else { continue };
                let i = [ix, iy, iz];

                let v = match kind {
                    Derived::Magnitude => Some(f.scalars[sl]),

                    Derived::Curvature => {
                        // kappa = |(Jhat . grad) Jhat| : how fast the direction
                        // turns per unit length along the line.
                        dir_at(f, ix, iy, iz).and_then(|t| {
                            let mut acc = [0f32; 3];
                            for a in 0..3 {
                                let d: [f32; 3] = central(f, i, a, f.step[a], dir_at)?;
                                for k in 0..3 {
                                    acc[k] += t[a] * d[k];
                                }
                            }
                            Some((acc[0] * acc[0] + acc[1] * acc[1] + acc[2] * acc[2]).sqrt())
                        })
                    }

                    Derived::Transverse => dir_at(f, ix, iy, iz).map(|t| {
                        let along = t[axis];
                        (1.0 - along * along).max(0.0).sqrt()
                    }),

                    Derived::Alignment => dir_at(f, ix, iy, iz).map(|t| t[axis]),

                    Derived::Crowding => {
                        let m = f.scalars[sl];
                        if m <= 1e-30 {
                            None
                        } else {
                            let mut g = [0f32; 3];
                            let mut ok = true;
                            for a in 0..3 {
                                match central::<f32, _>(f, i, a, f.step[a], mag_at) {
                                    Some(d) => g[a] = d,
                                    None => {
                                        ok = false;
                                        break;
                                    }
                                }
                            }
                            if ok {
                                Some((g[0] * g[0] + g[1] * g[1] + g[2] * g[2]).sqrt() / m)
                            } else {
                                None
                            }
                        }
                    }
                };

                match v {
                    Some(x) if x.is_finite() => values[sl] = x,
                    _ => undefined += 1,
                }
            }
        }
    }

    let mut finite: Vec<f32> = values.iter().copied().filter(|x| x.is_finite()).collect();
    finite.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    const QUANTILES: usize = 1 << 14;
    let quantiles: Vec<f32> = if finite.len() <= QUANTILES {
        finite.clone()
    } else {
        (0..QUANTILES)
            .map(|k| finite[k * (finite.len() - 1) / (QUANTILES - 1)])
            .collect()
    };

    DerivedField {
        kind,
        min: finite.first().copied().unwrap_or(0.0),
        max: finite.last().copied().unwrap_or(0.0),
        values,
        undefined,
        quantiles,
    }
}

/// Summary of a derived field, for the UI's colour scale and readouts.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedSummary {
    pub kind: Derived,
    pub label: String,
    pub unit: String,
    pub min: f32,
    pub max: f32,
    pub p50: f32,
    pub p95: f32,
    pub p99: f32,
    /// Cells where the stencil left the conductor, so no value exists.
    pub undefined: usize,
    pub defined: usize,
    pub zero_is_uniform: bool,
}

pub fn summarise(d: &DerivedField) -> DerivedSummary {
    DerivedSummary {
        kind: d.kind,
        label: d.kind.label().to_string(),
        unit: d.kind.unit().to_string(),
        min: d.min,
        max: d.max,
        p50: d.percentile(50.0),
        p95: d.percentile(95.0),
        p99: d.percentile(99.0),
        undefined: d.undefined,
        defined: d.values.len() - d.undefined,
        zero_is_uniform: d.kind.zero_is_uniform(),
    }
}
