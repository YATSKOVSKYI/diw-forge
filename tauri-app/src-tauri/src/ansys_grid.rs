//! Structured-lattice ANSYS field core.
//!
//! AEDT's "Field Calculator -> Export -> Grid" writes a **perfect regular
//! lattice** and declares its geometry on line 1:
//!
//! ```text
//! Grid Output Min: [0mm 0mm 0mm] Max: [20mm 20mm 10mm] Grid Size: [0.2mm 0.2mm 0.2mm]
//! X, Y, Z, Vector data "<Jx,Jy,Jz>"
//! ```
//!
//! The older importer (`ansys.rs`) threw that structure away and handed the
//! frontend a bag of scattered points, which then had to *guess* the field back
//! with inverse-distance weighting over a spatial hash. Measured against the
//! true grid interpolant on the user's own 0.2 mm export that costs a median
//! 6.6 % (p99 123 %) vector error, and -- because IDW answers anywhere within
//! 1.6 cells of a node -- it paints field over **twice** the conductor volume:
//! half of every arrow and streamline drawn was sitting in air.
//!
//! This module keeps the lattice instead. The full-resolution field lives in a
//! process-side registry; the frontend never receives it, only the small
//! payloads it actually draws (glyphs, streamlines, slices, isosurfaces).
//!
//! **Domain definition.** Cells whose field is `Nan` are outside the conductor.
//! Trilinear interpolation of that 0/1 validity gives an *occupancy* field, and
//! the conductor is defined as `occupancy >= 0.5` -- exactly the surface
//! marching cubes extracts from the same mask. Every sampler, the streamline
//! integrator and the isosurface therefore agree on where the metal ends, to
//! within half a cell, with no tunable fudge radius anywhere.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

pub const FIELD_VOLTAGE: u32 = 0;
pub const FIELD_CURRENT_DENSITY: u32 = 1;
pub const FIELD_CURRENT_MAGNITUDE: u32 = 2;
pub const FIELD_ELECTRIC: u32 = 3;

// -- Grid header -------------------------------------------------------------

/// Lattice geometry declared by an AEDT Grid-export preamble, in millimetres.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GridSpec {
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub step: [f64; 3],
    pub dims: [usize; 3],
}

/// Scale factor to millimetres for an AEDT length-token suffix.
fn unit_to_mm(unit: &str) -> f64 {
    match unit {
        "m" => 1000.0,
        "cm" => 10.0,
        "mm" => 1.0,
        "um" | "un" => 1e-3,
        "nm" => 1e-6,
        "mil" => 0.0254,
        "in" => 25.4,
        _ => 1.0,
    }
}

/// Pull the three numbers out of a `[<num><unit> <num><unit> <num><unit>]`
/// bracket group at or after `from`, converting each to millimetres. Returns
/// the triple and the index of the closing bracket so the caller can continue
/// scanning after it.
fn bracket_triple(s: &str, from: usize) -> Option<([f64; 3], usize)> {
    let open = s[from..].find('[')? + from;
    let close = s[open..].find(']')? + open;
    let body = &s[open + 1..close];
    let mut out = [0.0f64; 3];
    let mut n = 0;
    for tok in body.split_whitespace() {
        if n == 3 {
            break;
        }
        // Split the token into its numeric head and unit tail.
        let split = tok
            .find(|c: char| c.is_ascii_alphabetic())
            .unwrap_or(tok.len());
        let (num, unit) = tok.split_at(split);
        let v: f64 = num.parse().ok()?;
        out[n] = v * unit_to_mm(unit.trim());
        n += 1;
    }
    if n != 3 {
        return None;
    }
    Some((out, close))
}

/// Parse the `Grid Output Min: [..] Max: [..] Grid Size: [..]` preamble.
/// Returns `None` for exports that are not regular grids (point lists, line
/// probes, surface exports) -- those still go through the scattered importer.
pub fn parse_grid_spec(line: &str) -> Option<GridSpec> {
    let low = line.to_ascii_lowercase();
    if !low.contains("grid") {
        return None;
    }
    let mi = low.find("min")?;
    let (min, after_min) = bracket_triple(line, mi)?;
    let ma = low[after_min..].find("max")? + after_min;
    let (max, after_max) = bracket_triple(line, ma)?;
    let si = low[after_max..].find("size")? + after_max;
    let (step, _) = bracket_triple(line, si)?;

    let mut dims = [0usize; 3];
    for a in 0..3 {
        if step[a] <= 0.0 || max[a] < min[a] {
            return None;
        }
        // Grid Size need not divide the span exactly; round to the nearest
        // node count. Coordinates are re-checked against the lattice while
        // streaming, so a wrong guess here is detected rather than silently
        // scrambling the field.
        let n = ((max[a] - min[a]) / step[a]).round() as i64 + 1;
        if n < 1 || n > 8192 {
            return None;
        }
        dims[a] = n as usize;
    }
    Some(GridSpec {
        min,
        max,
        step,
        dims,
    })
}

// -- Sparse structured field -------------------------------------------------

/// A regular lattice whose cells are either *valid* (the solver reported a
/// field there -- inside the conductor) or absent (`Nan` -- air).
///
/// ~87 % of an AEDT grid export is air, so values are packed valid-only and
/// addressed through a bitset plus per-word popcount prefix sums: O(1) lookup,
/// and a 0.025 mm export over 20x20x10 mm costs 48 MB of index instead of the
/// 1 GB a dense `u32`-per-cell table would need.
pub struct GridField {
    pub origin: [f32; 3],
    pub step: [f32; 3],
    pub dims: [usize; 3],
    pub field_type: u32,
    pub has_vectors: bool,
    /// Source file, for the UI and for reload-on-change.
    pub path: String,
    pub file_len: u64,
    pub mtime: u64,

    mask: Vec<u64>,
    /// Number of valid cells in all words before word `i`.
    prefix: Vec<u32>,
    /// Packed `3 * valid_count` vector components (empty when `!has_vectors`).
    pub vectors: Vec<f32>,
    /// Packed `valid_count` scalars. For a vector field this is `|J|`, stored
    /// rather than recomputed because every colour lookup and every percentile
    /// needs it.
    pub scalars: Vec<f32>,
    pub valid_count: usize,
    pub scalar_min: f32,
    pub scalar_max: f32,
    /// Evenly-spaced order statistics of `scalars`, ascending.
    ///
    /// Computed once at load. Percentiles are needed by almost every call --
    /// glyph and streamline thresholds, hotspot cut-offs, the colour range --
    /// and sorting a full 33-million-value copy on each slider drag would cost
    /// a 132 MB allocation and seconds of latency. 64 Ki quantiles resolve a
    /// percentile to well under 0.01 % for any realistic export and cost 256 KB.
    quantiles: Vec<f32>,
}

/// Everything a loader has to supply to build a `GridField`.
pub struct GridParts {
    pub origin: [f32; 3],
    pub step: [f32; 3],
    pub dims: [usize; 3],
    pub field_type: u32,
    pub has_vectors: bool,
    pub path: String,
    pub file_len: u64,
    pub mtime: u64,
    /// One bit per lattice cell, set where the solver reported a field.
    pub mask: Vec<u64>,
    /// Packed valid-only values, in ascending linear-index order.
    pub vectors: Vec<f32>,
    pub scalars: Vec<f32>,
}

impl GridField {
    /// Build a field from a mask plus packed values.
    ///
    /// The popcount prefix table is derived here rather than passed in: it must
    /// agree with `mask` exactly or every lookup silently reads the wrong cell,
    /// so it is not something a caller should be able to get wrong.
    pub fn from_parts(p: GridParts) -> Self {
        let words = (p.dims[0] * p.dims[1] * p.dims[2]).div_ceil(64).max(1);
        let mut mask = p.mask;
        mask.resize(words, 0);

        let mut prefix = vec![0u32; words];
        let mut acc = 0u32;
        for w in 0..words {
            prefix[w] = acc;
            acc += mask[w].count_ones();
        }
        let valid_count = acc as usize;

        let mut scalar_min = f32::INFINITY;
        let mut scalar_max = f32::NEG_INFINITY;
        for &s in &p.scalars {
            if s.is_finite() {
                scalar_min = scalar_min.min(s);
                scalar_max = scalar_max.max(s);
            }
        }

        // Sort a copy once here so no later call ever has to.
        const QUANTILES: usize = 1 << 16;
        let mut sorted = p.scalars.clone();
        sorted.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let quantiles: Vec<f32> = if sorted.len() <= QUANTILES {
            sorted
        } else {
            (0..QUANTILES)
                .map(|i| sorted[i * (sorted.len() - 1) / (QUANTILES - 1)])
                .collect()
        };

        GridField {
            origin: p.origin,
            step: p.step,
            dims: p.dims,
            field_type: p.field_type,
            has_vectors: p.has_vectors,
            path: p.path,
            file_len: p.file_len,
            mtime: p.mtime,
            mask,
            prefix,
            vectors: p.vectors,
            scalars: p.scalars,
            valid_count,
            scalar_min: if scalar_min.is_finite() { scalar_min } else { 0.0 },
            scalar_max: if scalar_max.is_finite() { scalar_max } else { 0.0 },
            quantiles,
        }
    }

    /// Share of the scalar's volume integral carried by each tenth of the
    /// conductor volume, weakest first.
    ///
    /// This is the number that answers "where does the current actually go".
    /// A percentile ladder says how the values are spread; this says how much
    /// of the *work* each part of the body does — on a lattice scaffold the
    /// quiet half of the volume can carry well under a fifth of the current,
    /// and no colour map states that outright.
    ///
    /// Computed from the cached order statistics: summing the quantile function
    /// over a decile is a Riemann sum of the same integral, to a precision far
    /// beyond what the export itself justifies.
    pub fn decile_shares(&self) -> Vec<f32> {
        let q = &self.quantiles;
        if q.is_empty() {
            return vec![0.0; 10];
        }
        let total: f64 = q.iter().map(|&v| v as f64).sum();
        if total <= 0.0 {
            return vec![0.0; 10];
        }
        (0..10)
            .map(|d| {
                let lo = d * q.len() / 10;
                let hi = ((d + 1) * q.len() / 10).max(lo + 1).min(q.len());
                let part: f64 = q[lo..hi].iter().map(|&v| v as f64).sum();
                (part / total) as f32
            })
            .collect()
    }

    /// Volume-weighted percentile of the scalar over the conductor.
    ///
    /// Every valid cell has the same volume, so an order statistic over the
    /// cell values *is* a volume percentile -- "p99" means "the level 1 % of
    /// the conductor's volume exceeds", which is what a reader assumes.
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

    #[inline]
    pub fn linear(&self, ix: usize, iy: usize, iz: usize) -> usize {
        (ix * self.dims[1] + iy) * self.dims[2] + iz
    }

    /// Packed slot for a lattice cell, or `None` when the cell is air.
    #[inline]
    pub fn slot(&self, li: usize) -> Option<usize> {
        let w = li >> 6;
        let b = li & 63;
        let word = self.mask[w];
        if word >> b & 1 == 0 {
            return None;
        }
        let below = if b == 0 { 0 } else { word & ((1u64 << b) - 1) };
        Some(self.prefix[w] as usize + below.count_ones() as usize)
    }

    #[inline]
    pub fn is_valid(&self, li: usize) -> bool {
        self.mask[li >> 6] >> (li & 63) & 1 == 1
    }

    #[inline]
    pub fn vec_at(&self, slot: usize) -> [f32; 3] {
        [
            self.vectors[slot * 3],
            self.vectors[slot * 3 + 1],
            self.vectors[slot * 3 + 2],
        ]
    }

    /// World position (mm) of a lattice node.
    #[inline]
    pub fn pos(&self, ix: usize, iy: usize, iz: usize) -> [f32; 3] {
        [
            self.origin[0] + ix as f32 * self.step[0],
            self.origin[1] + iy as f32 * self.step[1],
            self.origin[2] + iz as f32 * self.step[2],
        ]
    }

    /// Bounding box of the conductor (valid cells), not of the export box --
    /// an AEDT grid usually spans a box that is mostly air.
    pub fn conductor_bounds(&self) -> ([f32; 3], [f32; 3]) {
        let mut lo = [f32::INFINITY; 3];
        let mut hi = [f32::NEG_INFINITY; 3];
        for ix in 0..self.dims[0] {
            for iy in 0..self.dims[1] {
                for iz in 0..self.dims[2] {
                    if self.is_valid(self.linear(ix, iy, iz)) {
                        let p = self.pos(ix, iy, iz);
                        for a in 0..3 {
                            lo[a] = lo[a].min(p[a]);
                            hi[a] = hi[a].max(p[a]);
                        }
                    }
                }
            }
        }
        if lo[0] > hi[0] {
            (self.origin, self.origin)
        } else {
            (lo, hi)
        }
    }

    /// Volume of one lattice cell, mm^3.
    #[inline]
    pub fn cell_volume(&self) -> f64 {
        self.step[0] as f64 * self.step[1] as f64 * self.step[2] as f64
    }

    /// Conductor volume as counted by the mask, mm^3.
    pub fn conductor_volume(&self) -> f64 {
        self.valid_count as f64 * self.cell_volume()
    }

    /// Mean lattice step, mm -- the natural length unit for step sizes and
    /// glyph scaling on a (usually isotropic) export grid.
    #[inline]
    pub fn mean_step(&self) -> f32 {
        (self.step[0] + self.step[1] + self.step[2]) / 3.0
    }

    /// Locate `p` in the lattice: base corner indices + local 0..1 fractions.
    /// `None` when `p` is outside the lattice box.
    #[inline]
    fn locate(&self, p: [f32; 3]) -> Option<([usize; 3], [f32; 3])> {
        let mut i = [0usize; 3];
        let mut t = [0f32; 3];
        for a in 0..3 {
            if self.dims[a] < 2 {
                if (p[a] - self.origin[a]).abs() > self.step[a] {
                    return None;
                }
                i[a] = 0;
                t[a] = 0.0;
                continue;
            }
            let f = (p[a] - self.origin[a]) / self.step[a];
            if !(f >= 0.0) || f > (self.dims[a] - 1) as f32 {
                return None;
            }
            let c = (f.floor() as usize).min(self.dims[a] - 2);
            i[a] = c;
            t[a] = f - c as f32;
        }
        Some((i, t))
    }

    /// Mask-aware trilinear sample.
    ///
    /// Returns `(vector, scalar, occupancy)` where `occupancy` is the trilinear
    /// interpolation of cell validity -- 1 deep inside the conductor, 0 in open
    /// air, and exactly 0.5 on the surface marching cubes would extract from
    /// the same mask. Field values are renormalised by the occupancy, so a
    /// point near the wall reads the true local field instead of one damped
    /// toward zero by its air-side neighbours.
    ///
    /// Callers decide what counts as "inside" via the occupancy; nothing here
    /// invents a smoothing radius.
    pub fn sample(&self, p: [f32; 3]) -> Option<([f32; 3], f32, f32)> {
        let (i, t) = self.locate(p)?;
        let mut v = [0f32; 3];
        let mut s = 0f32;
        let mut occ = 0f32;
        for c in 0..8u32 {
            let dx = (c & 1) as usize;
            let dy = (c >> 1 & 1) as usize;
            let dz = (c >> 2 & 1) as usize;
            let w = (if dx == 1 { t[0] } else { 1.0 - t[0] })
                * (if dy == 1 { t[1] } else { 1.0 - t[1] })
                * (if dz == 1 { t[2] } else { 1.0 - t[2] });
            if w <= 0.0 {
                continue;
            }
            let li = self.linear(i[0] + dx, i[1] + dy, i[2] + dz);
            if let Some(sl) = self.slot(li) {
                occ += w;
                s += self.scalars[sl] * w;
                if self.has_vectors {
                    let vv = self.vec_at(sl);
                    v[0] += vv[0] * w;
                    v[1] += vv[1] * w;
                    v[2] += vv[2] * w;
                }
            }
        }
        if occ <= 1e-6 {
            return Some(([0.0; 3], 0.0, 0.0));
        }
        let inv = 1.0 / occ;
        Some(([v[0] * inv, v[1] * inv, v[2] * inv], s * inv, occ))
    }

    /// Unit direction of the vector field at `p`, plus the occupancy there.
    /// `None` outside the lattice or where the field vanishes.
    #[inline]
    pub fn direction(&self, p: [f32; 3]) -> Option<([f32; 3], f32)> {
        let (v, _, occ) = self.sample(p)?;
        let m = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        if m < 1e-20 {
            return None;
        }
        Some(([v[0] / m, v[1] / m, v[2] / m], occ))
    }

    /// Median run length of consecutive valid cells along each axis, in cells.
    ///
    /// This is the export's honest resolution figure: a DIW filament ~0.4 mm
    /// across sampled on a 0.2 mm grid gives 2, meaning the export cannot
    /// resolve how current distributes *within* a filament, no matter how the
    /// viewer draws it. The UI surfaces this so a coarse export is never
    /// mistaken for a converged one.
    pub fn cells_across_feature(&self) -> f32 {
        let mut runs: Vec<u32> = Vec::new();
        // Scan along Y at a stride, which for a layered scaffold crosses the
        // filaments running in X.
        let sx = (self.dims[0] / 64).max(1);
        let sz = (self.dims[2] / 64).max(1);
        for ix in (0..self.dims[0]).step_by(sx) {
            for iz in (0..self.dims[2]).step_by(sz) {
                let mut run = 0u32;
                for iy in 0..self.dims[1] {
                    if self.is_valid(self.linear(ix, iy, iz)) {
                        run += 1;
                    } else if run > 0 {
                        runs.push(run);
                        run = 0;
                    }
                }
                if run > 0 {
                    runs.push(run);
                }
            }
        }
        if runs.is_empty() {
            return 0.0;
        }
        runs.sort_unstable();
        runs[runs.len() / 2] as f32
    }
}

// -- Registry ----------------------------------------------------------------

pub fn registry() -> &'static Mutex<HashMap<u64, Arc<GridField>>> {
    static REG: OnceLock<Mutex<HashMap<u64, Arc<GridField>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn get_field(id: u64) -> Result<Arc<GridField>, String> {
    registry()
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("no ANSYS grid field with id {id} (re-import the file)"))
}

/// Metadata returned to the frontend on import -- everything except the field.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridSummary {
    pub id: u64,
    pub path: String,
    pub file_name: String,
    pub field_type: u32,
    pub has_vectors: bool,
    pub dims: [usize; 3],
    pub origin: [f32; 3],
    pub step: [f32; 3],
    /// Bounding box of the *conductor*, not of the export box.
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub lattice_cells: usize,
    pub valid_cells: usize,
    pub conductor_volume_mm3: f64,
    pub scalar_min: f32,
    pub scalar_max: f32,
    /// Median conductor thickness in cells -- the honest resolution figure.
    /// Below ~4 the export cannot resolve the field across a filament.
    pub cells_across_feature: f32,
    pub mtime: u64,
    pub file_len: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_aedt_grid_preamble() {
        let line = "Grid Output Min: [0mm 0mm 0mm] Max: [20mm 20mm 10mm] Grid Size: [0.2mm 0.2mm 0.2mm] ";
        let g = parse_grid_spec(line).expect("preamble should parse");
        assert_eq!(g.min, [0.0, 0.0, 0.0]);
        assert_eq!(g.max, [20.0, 20.0, 10.0]);
        assert_eq!(g.step, [0.2, 0.2, 0.2]);
        // 101 x 101 x 51 = 520_251, exactly the row count of the user's export.
        assert_eq!(g.dims, [101, 101, 51]);
        assert_eq!(g.dims[0] * g.dims[1] * g.dims[2], 520_251);
    }

    #[test]
    fn grid_preamble_honours_units() {
        let line = "Grid Output Min: [0m 0m 0m] Max: [0.02m 0.02m 0.01m] Grid Size: [0.0002m 0.0002m 0.0002m]";
        let g = parse_grid_spec(line).unwrap();
        assert_eq!(g.dims, [101, 101, 51]);
        assert!((g.max[0] - 20.0).abs() < 1e-9, "metres must scale to mm");
    }

    #[test]
    fn rejects_non_grid_headers() {
        assert!(parse_grid_spec("X [mm], Y [mm], Z [mm], V [V]").is_none());
        assert!(parse_grid_spec("").is_none());
    }
}
