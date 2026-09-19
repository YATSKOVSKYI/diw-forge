//! The lattice as a resistor network, solved and read back as factors.
//!
//! Nodes sit on the bead centre lines: every print-path vertex, and both ends
//! of every contact between two beads.  Edges are
//!
//! * **bead edges** — a stretch of one bead, `R = ℓ / (σ · k_f · πd²/4)`;
//! * **junctions** — one per contact between beads of different levels,
//!   `R = k_c · (R_holm(neck) + R_body)`; same-level contacts where the beads
//!   run into each other are fused into a single node.
//!
//! The electrodes are the two planes normal to the current that bound the
//! centre lines; every node on them is held at 1 V or 0 V.  Free path ends
//! carried up to half a bead beyond the turns beside them ("extend end-caps")
//! press into the same plate as those turns.

use std::f64::consts::PI;
use std::time::Instant;

use super::contact::{
    body_resistance, constriction_resistance, crossing_shape, parallel_shape, PARALLEL_SIN,
};
use super::report::*;
use super::solve::{pcg, Csr};

/// A set of print paths with one bead diameter — the input of the analysis.
#[derive(Debug, Clone, Default)]
pub struct Lattice {
    pub paths: Vec<Vec<[f64; 3]>>,
    pub diameter: f64,
}

impl Lattice {
    pub fn path_length(&self) -> f64 {
        self.paths
            .iter()
            .flat_map(|p| p.windows(2))
            .map(|w| dist(w[0], w[1]))
            .sum()
    }

    /// Centre-line bounding box, or `None` when empty.
    pub fn bbox(&self) -> Option<([f64; 3], [f64; 3])> {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for q in self.paths.iter().flatten() {
            for k in 0..3 {
                lo[k] = lo[k].min(q[k]);
                hi[k] = hi[k].max(q[k]);
            }
        }
        lo[0].is_finite().then_some((lo, hi))
    }
}

#[inline]
pub(crate) fn dist(a: [f64; 3], b: [f64; 3]) -> f64 {
    ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2) + (b[2] - a[2]).powi(2)).sqrt()
}

/// Bounding box of the solid the paths sweep, or `None` when empty.
///
/// Every stretch of bead is a cylinder of diameter `d` closed by plane faces:
/// across its own axis it reaches `d/2·√(1 − t_k²)` beyond its centre line in
/// direction `k`, along it no further than its end points.  Interior vertices
/// are joints and reach `d/2` in every direction; the two free ends of a path
/// are plane caps and reach nowhere beyond their end points.  This is the
/// envelope the swept solid really has — the centre-line box grown by one
/// diameter overstates it by `d/2` wherever a free end is carried to the face
/// ("extend end-caps"), and a trimmed end is a plane face as well.
pub fn solid_envelope(lat: &Lattice) -> Option<([f64; 3], [f64; 3])> {
    let r = 0.5 * lat.diameter.max(0.0);
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for path in &lat.paths {
        if path.len() < 2 {
            continue;
        }
        for (i, w) in path.windows(2).enumerate() {
            let (a, b) = (w[0], w[1]);
            let len = dist(a, b);
            if len <= 1e-12 {
                continue;
            }
            for k in 0..3 {
                let t = (b[k] - a[k]) / len;
                let ext = r * (1.0 - t * t).max(0.0).sqrt();
                lo[k] = lo[k].min(a[k].min(b[k]) - ext);
                hi[k] = hi[k].max(a[k].max(b[k]) + ext);
            }
            // The vertex that joins this stretch to the next one.
            if i + 2 < path.len() {
                for k in 0..3 {
                    lo[k] = lo[k].min(b[k] - r);
                    hi[k] = hi[k].max(b[k] + r);
                }
            }
        }
    }
    lo[0].is_finite().then_some((lo, hi))
}

// ── Path preparation ────────────────────────────────────────────────────────

/// Drop repeated points and merge runs that stay within `eps` of a straight
/// line (Douglas–Peucker).  The generator subdivides every edge into 0.5 mm
/// pieces and every fillet into 24 chords; none of that changes how the bead
/// conducts, and all of it would become nodes.
fn simplify(path: &[[f64; 3]], eps: f64) -> Vec<[f64; 3]> {
    let mut pts: Vec<[f64; 3]> = Vec::with_capacity(path.len());
    for &q in path {
        if pts.last().map_or(true, |&l| dist(l, q) > 1e-7) {
            pts.push(q);
        }
    }
    if pts.len() < 3 {
        return pts;
    }
    let mut keep = vec![false; pts.len()];
    keep[0] = true;
    *keep.last_mut().unwrap() = true;
    let mut stack = vec![(0usize, pts.len() - 1)];
    while let Some((i, j)) = stack.pop() {
        if j <= i + 1 {
            continue;
        }
        let (a, b) = (pts[i], pts[j]);
        let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
        let (mut worst, mut at) = (0.0, i);
        for (k, q) in pts.iter().enumerate().take(j).skip(i + 1) {
            let aq = [q[0] - a[0], q[1] - a[1], q[2] - a[2]];
            let t = if l2 > 0.0 {
                ((aq[0] * ab[0] + aq[1] * ab[1] + aq[2] * ab[2]) / l2).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let e = dist(*q, [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]);
            if e > worst {
                worst = e;
                at = k;
            }
        }
        if worst > eps {
            keep[at] = true;
            stack.push((i, at));
            stack.push((at, j));
        }
    }
    pts.into_iter().zip(keep).filter_map(|(q, k)| k.then_some(q)).collect()
}

/// Clip every path to an axis-aligned box, keeping the pieces inside.
pub(crate) fn crop_paths(paths: &[Vec<[f64; 3]>], lo: [f64; 3], hi: [f64; 3]) -> Vec<Vec<[f64; 3]>> {
    let inside = |q: [f64; 3]| (0..3).all(|k| q[k] >= lo[k] - 1e-9 && q[k] <= hi[k] + 1e-9);
    let mut out = Vec::new();
    for path in paths {
        let mut cur: Vec<[f64; 3]> = Vec::new();
        for w in path.windows(2) {
            let (a, b) = (w[0], w[1]);
            // Liang–Barsky against the six slabs.
            let (mut t0, mut t1) = (0.0f64, 1.0f64);
            let mut empty = false;
            for k in 0..3 {
                let dk = b[k] - a[k];
                for (p, q) in [(-dk, a[k] - lo[k]), (dk, hi[k] - a[k])] {
                    if p.abs() < 1e-15 {
                        if q < 0.0 {
                            empty = true;
                        }
                    } else {
                        let r = q / p;
                        if p < 0.0 {
                            t0 = t0.max(r);
                        } else {
                            t1 = t1.min(r);
                        }
                    }
                }
            }
            if empty || t0 > t1 {
                if cur.len() >= 2 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.clear();
                continue;
            }
            let lerp = |t: f64| [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
            let (pa, pb) = (lerp(t0), lerp(t1));
            if cur.last().map_or(true, |&l| dist(l, pa) > 1e-9) {
                if cur.len() >= 2 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.clear();
                cur.push(pa);
            }
            cur.push(pb);
            if t1 < 1.0 || !inside(b) {
                if cur.len() >= 2 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.clear();
            }
        }
        if cur.len() >= 2 {
            out.push(cur);
        }
    }
    out
}

// ── Network ─────────────────────────────────────────────────────────────────

struct Seg {
    path: u32,
    a: [f64; 3],
    b: [f64; 3],
    len: f64,
    /// Unit direction in plan view (zero for a vertical piece).
    t: [f64; 2],
    z: f64,
    /// Print-path arc length at `a`.
    s0: f64,
    node_a: u32,
    node_b: u32,
    free_a: bool,
    free_b: bool,
    planar: bool,
    /// Largest fusion gain a crossing bead of another level gives this one
    /// (0 = none), before `FUSION_REACH` limits where it applies.
    fusion: f64,
}

impl Seg {
    fn at(&self, u: f64) -> [f64; 3] {
        let f = if self.len > 0.0 { u / self.len } else { 0.0 };
        [
            self.a[0] + f * (self.b[0] - self.a[0]),
            self.a[1] + f * (self.b[1] - self.a[1]),
            self.a[2] + f * (self.b[2] - self.a[2]),
        ]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Crossing,
    Parallel,
    Merge,
}

struct Contact {
    seg_p: u32,
    u_p: f64,
    seg_q: u32,
    u_q: f64,
    kind: Kind,
    /// Axis distance between the two beads at the contact.
    gap: f64,
    /// Resistance parts for unit σ, before `neck_gain`.
    r_holm: f64,
    r_body: f64,
    footprint: f64,
    neck: f64,
    lens: f64,
    /// |sin| of the crossing angle (crossings only).
    sin_t: f64,
}

struct Dsu(Vec<u32>);

impl Dsu {
    fn new(n: usize) -> Self {
        Dsu((0..n as u32).collect())
    }
    fn find(&mut self, x: u32) -> u32 {
        let mut r = x;
        while self.0[r as usize] != r {
            r = self.0[r as usize];
        }
        let mut c = x;
        while self.0[c as usize] != r {
            let n = self.0[c as usize];
            self.0[c as usize] = r;
            c = n;
        }
        r
    }
    fn union(&mut self, a: u32, b: u32) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.0[ra.max(rb) as usize] = ra.min(rb);
        }
    }
}

struct BeadEdge {
    a: u32,
    b: u32,
    len: f64,
    kf: f64,
    path: u32,
    phase: f64,
}

struct JunctionEdge {
    a: u32,
    b: u32,
    pos: [f64; 3],
    r_holm: f64,
    r_body: f64,
    kind: Kind,
}

pub(crate) struct Network {
    nodes: Vec<[f64; 3]>,
    /// The node is the first or last point of a print path (a free end).
    ends: Vec<bool>,
    beads: Vec<BeadEdge>,
    junctions: Vec<JunctionEdge>,
    d: f64,
    swept_volume: f64,
    lens_volume: f64,
    path_length: f64,
    levels: Vec<f64>,
    crossing_footprints: Vec<f64>,
    crossing_necks: Vec<f64>,
    merged: u32,
}

fn cluster_levels(mut zs: Vec<f64>, tol: f64) -> Vec<f64> {
    zs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mut levels: Vec<f64> = Vec::new();
    let mut count = 0usize;
    for z in zs {
        match levels.last_mut() {
            Some(l) if z - *l <= tol => {
                // Running mean keeps a level from drifting along a long list.
                count += 1;
                *l += (z - *l) / count as f64;
            }
            _ => {
                levels.push(z);
                count = 1;
            }
        }
    }
    levels
}

pub(crate) fn build_network(lat: &Lattice, model: &ModelConstants) -> Network {
    let d = lat.diameter.max(1e-4);
    let r = 0.5 * d;
    let eps = (0.02 * d).max(1e-4);
    let same_level = 0.05 * d;

    // ── Vertices and segments ───────────────────────────────────────────────
    let mut nodes: Vec<[f64; 3]> = Vec::new();
    let mut ends: Vec<bool> = Vec::new();
    let mut segs: Vec<Seg> = Vec::new();
    let mut path_length = 0.0;
    for (pi, raw) in lat.paths.iter().enumerate() {
        let p = simplify(raw, eps);
        if p.len() < 2 {
            continue;
        }
        let base = nodes.len() as u32;
        nodes.extend_from_slice(&p);
        ends.extend((0..p.len()).map(|k| k == 0 || k + 1 == p.len()));
        let mut s = 0.0;
        let last = p.len() - 2;
        for k in 0..=last {
            let (a, b) = (p[k], p[k + 1]);
            let len = dist(a, b);
            let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
            let plan = (dx * dx + dy * dy).sqrt();
            let planar = (b[2] - a[2]).abs() <= 0.2 * len.max(1e-9);
            segs.push(Seg {
                path: pi as u32,
                a,
                b,
                len,
                t: if plan > 1e-12 { [dx / plan, dy / plan] } else { [0.0, 0.0] },
                z: 0.5 * (a[2] + b[2]),
                s0: s,
                node_a: base + k as u32,
                node_b: base + k as u32 + 1,
                free_a: k == 0,
                free_b: k == last,
                planar: planar && plan > 1e-12,
                fusion: 0.0,
            });
            s += len;
        }
        path_length += s;
    }

    let levels = cluster_levels(segs.iter().filter(|s| s.planar).map(|s| s.z).collect(), 0.25 * d);

    // ── Spatial hash over plan view ─────────────────────────────────────────
    let cell = 1.25 * d;
    let (mut xmin, mut ymin, mut xmax, mut ymax) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for s in &segs {
        for q in [s.a, s.b] {
            xmin = xmin.min(q[0]);
            ymin = ymin.min(q[1]);
            xmax = xmax.max(q[0]);
            ymax = ymax.max(q[1]);
        }
    }
    let mut contacts: Vec<Contact> = Vec::new();
    // Per segment: stretches `(u_lo, u_hi, section)` along which it shares a
    // lens with a bead laid along it; each of the two keeps half of the lens,
    // so a stacked wall conducts through its union section, not twice it.
    let mut shared: Vec<Vec<(f64, f64, f64)>> = vec![Vec::new(); segs.len()];
    if !segs.is_empty() {
        let nx = (((xmax - xmin) / cell).floor() as usize + 3).max(1);
        let ny = (((ymax - ymin) / cell).floor() as usize + 3).max(1);
        let cell_of = |x: f64, y: f64| -> (usize, usize) {
            (
                (((x - xmin) / cell).floor() as isize + 1).clamp(0, nx as isize - 1) as usize,
                (((y - ymin) / cell).floor() as isize + 1).clamp(0, ny as isize - 1) as usize,
            )
        };
        let mut grid: Vec<Vec<u32>> = vec![Vec::new(); nx * ny];
        let mut marks: Vec<usize> = Vec::new();
        for (si, s) in segs.iter().enumerate() {
            if !s.planar {
                continue;
            }
            marks.clear();
            let steps = ((s.len / (0.5 * cell)).ceil() as usize).max(1);
            for k in 0..=steps {
                let q = s.at(s.len * k as f64 / steps as f64);
                let (cx, cy) = cell_of(q[0], q[1]);
                for gx in cx.saturating_sub(1)..=(cx + 1).min(nx - 1) {
                    for gy in cy.saturating_sub(1)..=(cy + 1).min(ny - 1) {
                        marks.push(gx + gy * nx);
                    }
                }
            }
            marks.sort_unstable();
            marks.dedup();
            for &m in &marks {
                grid[m].push(si as u32);
            }
        }

        // Candidate pairs: same cell, levels closer than one diameter.
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        for list in grid.iter_mut() {
            if list.len() < 2 {
                continue;
            }
            list.sort_unstable_by(|&a, &b| segs[a as usize].z.partial_cmp(&segs[b as usize].z).unwrap());
            for i in 0..list.len() {
                let zi = segs[list[i] as usize].z;
                for j in i + 1..list.len() {
                    if segs[list[j] as usize].z - zi >= d {
                        break;
                    }
                    let (a, b) = (list[i].min(list[j]), list[i].max(list[j]));
                    pairs.push((a, b));
                }
            }
        }
        pairs.sort_unstable();
        pairs.dedup();

        for (pi, qi) in pairs {
            let (sp, sq) = (&segs[pi as usize], &segs[qi as usize]);
            // Neighbours along one path already share a vertex.
            if sp.path == sq.path && (sp.node_b == sq.node_a || sq.node_b == sp.node_a) {
                continue;
            }
            // Order so that P is the lower bead.
            let (pi, qi) = if sp.z <= sq.z { (pi, qi) } else { (qi, pi) };
            let (sp, sq) = (&segs[pi as usize], &segs[qi as usize]);
            let s = sq.z - sp.z;
            if s >= d {
                continue;
            }
            let cross = sp.t[0] * sq.t[1] - sp.t[1] * sq.t[0];
            let sin_t = cross.abs();
            let level = s < same_level;

            if sin_t > PARALLEL_SIN {
                // Plan-view intersection of the two centre lines.
                let w = [sq.a[0] - sp.a[0], sq.a[1] - sp.a[1]];
                let u = (w[0] * sq.t[1] - w[1] * sq.t[0]) / cross;
                let v = (w[0] * sp.t[1] - w[1] * sp.t[0]) / cross;
                // A bead's rounded end still touches what crosses just past it,
                // but an interior vertex belongs to one of its two segments only.
                let ext = r.min(0.5 * sp.len.min(sq.len));
                let tol = 1e-7;
                let ok = |x: f64, len: f64, free_a: bool, free_b: bool| {
                    let lo = if free_a { -ext } else { -tol };
                    let within_hi = if free_b { x <= len + ext } else { x < len - tol };
                    x >= lo && within_hi
                };
                if !ok(u, sp.len, sp.free_a, sp.free_b) || !ok(v, sq.len, sq.free_a, sq.free_b) {
                    continue;
                }
                let (u, v) = (u.clamp(0.0, sp.len), v.clamp(0.0, sq.len));
                if level {
                    contacts.push(Contact {
                        seg_p: pi, u_p: u, seg_q: qi, u_q: v, kind: Kind::Merge,
                        gap: 0.0, r_holm: 0.0, r_body: 0.0, footprint: 0.0, neck: 0.0, lens: 0.0, sin_t: 0.0,
                    });
                } else {
                    let shape = crossing_shape(d, s, sin_t);
                    // Two beads that cross at θ share their lens.  Currents at
                    // right angles superpose in it without cost; the component
                    // along each other's direction, cos²θ of it, is material
                    // counted twice — each bead keeps half of that part.
                    let cos2 = (1.0 - sin_t.min(1.0).powi(2)).max(0.0);
                    if cos2 > 1e-9 && shape.reach > 1e-9 {
                        let section = 0.5 * shape.lens_volume * cos2 / (2.0 * shape.reach);
                        shared[pi as usize].push((u - shape.reach, u + shape.reach, section));
                        shared[qi as usize].push((v - shape.reach, v + shape.reach, section));
                    }
                    contacts.push(Contact {
                        seg_p: pi,
                        u_p: u,
                        seg_q: qi,
                        u_q: v,
                        kind: Kind::Crossing,
                        gap: s,
                        r_holm: constriction_resistance(d, shape.neck),
                        r_body: body_resistance(d, s, 2.0 * shape.reach),
                        footprint: shape.footprint,
                        neck: shape.neck,
                        lens: shape.lens_volume,
                        sin_t,
                    });
                }
            } else {
                // Near-parallel: overlap interval along P, lateral offset from Q.
                let proj = |q: [f64; 3]| (q[0] - sp.a[0]) * sp.t[0] + (q[1] - sp.a[1]) * sp.t[1];
                let (qa, qb) = (proj(sq.a), proj(sq.b));
                let lo = qa.min(qb).max(0.0);
                let hi = qa.max(qb).min(sp.len);
                if hi - lo <= 1e-6 {
                    continue;
                }
                let mid = sp.at(0.5 * (lo + hi));
                let v_mid = (mid[0] - sq.a[0]) * sq.t[0] + (mid[1] - sq.a[1]) * sq.t[1];
                let qm = sq.at(v_mid.clamp(0.0, sq.len));
                let lateral = ((qm[0] - sp.a[0]) * sp.t[1] - (qm[1] - sp.a[1]) * sp.t[0]).abs();
                let gap = (s * s + lateral * lateral).sqrt();
                if gap >= d {
                    continue;
                }
                let shape = parallel_shape(d, gap);
                let span = hi - lo;
                if !(level && gap < 0.05 * d) {
                    let on_q = |u: f64| {
                        let pt = sp.at(u);
                        ((pt[0] - sq.a[0]) * sq.t[0] + (pt[1] - sq.a[1]) * sq.t[1]).clamp(0.0, sq.len)
                    };
                    let (va, vb) = (on_q(lo), on_q(hi));
                    shared[pi as usize].push((lo, hi, 0.5 * shape.lens_area));
                    shared[qi as usize].push((va.min(vb), va.max(vb), 0.5 * shape.lens_area));
                }
                // A ladder with rungs at both ends of the overlap (trapezoid
                // weights): stacked walls meet the rest of the lattice at their
                // end vertices, and a rung only in the middle would leave those
                // vertices joined to nothing on the other level.
                let n = ((span / (2.0 * d)).round() as usize).max(1);
                let step = span / n as f64;
                for k in 0..=n {
                    let u = lo + k as f64 * step;
                    let piece = if k == 0 || k == n { 0.5 * step } else { step };
                    let pt = sp.at(u);
                    let v = ((pt[0] - sq.a[0]) * sq.t[0] + (pt[1] - sq.a[1]) * sq.t[1]).clamp(0.0, sq.len);
                    if level && gap < 0.05 * d {
                        contacts.push(Contact {
                            seg_p: pi, u_p: u, seg_q: qi, u_q: v, kind: Kind::Merge,
                            gap, r_holm: 0.0, r_body: 0.0, footprint: 0.0, neck: 0.0, lens: 0.0, sin_t: 0.0,
                        });
                        continue;
                    }
                    let neck = shape.chord * piece;
                    contacts.push(Contact {
                        seg_p: pi,
                        u_p: u,
                        seg_q: qi,
                        u_q: v,
                        kind: Kind::Parallel,
                        gap,
                        r_holm: constriction_resistance(d, neck),
                        r_body: body_resistance(d, gap, piece),
                        footprint: shape.chord * piece,
                        neck,
                        lens: shape.lens_area * piece,
                        sin_t: 0.0,
                    });
                }
            }
        }
    }

    // Fusion gain comes from the closest bead of another level that crosses
    // this one: the crossing bead's material next to the junction widens the
    // path.  A bead laid *along* another one gains nothing — the two share
    // their lens, which is counted once below.  The widening reaches
    // `FUSION_REACH` along the bead either side of a crossing; the cross-ply
    // lattices the gain was calibrated on (pitch ≤ 2·FUSION_REACH) are covered
    // end to end, a bead crossed only at its ends is not.
    let mut crossed: Vec<Vec<f64>> = vec![Vec::new(); segs.len()];
    for c in &contacts {
        if c.kind != Kind::Crossing {
            continue;
        }
        // Only the part of the crossing bead that is idle with respect to the
        // current along this one widens it: all of it at 90°, none of it when
        // the two run together and carry their own current.
        let gain = model.fusion_gain * (1.0 - (c.gap / d).powi(2)).max(0.0).sqrt() * c.sin_t * c.sin_t;
        for (si, u) in [(c.seg_p, c.u_p), (c.seg_q, c.u_q)] {
            let s = &mut segs[si as usize];
            s.fusion = s.fusion.max(gain);
            crossed[si as usize].push(u);
        }
    }
    let reach = FUSION_REACH * d;

    // ── Split beads at contacts ─────────────────────────────────────────────
    // (u, request) per segment; request k·2 is contact k's P side, k·2+1 its Q side.
    let mut splits: Vec<Vec<(f64, u32)>> = vec![Vec::new(); segs.len()];
    for (k, c) in contacts.iter().enumerate() {
        splits[c.seg_p as usize].push((c.u_p, 2 * k as u32));
        splits[c.seg_q as usize].push((c.u_q, 2 * k as u32 + 1));
    }
    let mut request_node = vec![0u32; 2 * contacts.len()];
    let merge_mu = (0.02 * d).max(1e-4);
    let mut beads: Vec<BeadEdge> = Vec::new();
    let mut swept_volume = 0.0;
    let a0 = 0.25 * PI * d * d;
    for (si, seg) in segs.iter().enumerate() {
        let list = &mut splits[si];
        list.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
        let mut chain: Vec<(f64, u32)> = vec![(0.0, seg.node_a)];
        for &(u, req) in list.iter() {
            let node = if u <= merge_mu {
                seg.node_a
            } else if u >= seg.len - merge_mu {
                seg.node_b
            } else if chain.last().map_or(false, |&(lu, _)| u - lu <= merge_mu) {
                chain.last().unwrap().1
            } else {
                nodes.push(seg.at(u));
                ends.push(false);
                let id = nodes.len() as u32 - 1;
                chain.push((u, id));
                id
            };
            request_node[req as usize] = node;
        }
        if chain.last().map_or(true, |&(_, n)| n != seg.node_b) {
            chain.push((seg.len, seg.node_b));
        }
        let kf = 1.0 + seg.fusion;
        // Stretches of this segment within `reach` of a crossing, merged.
        let mut near: Vec<(f64, f64)> = Vec::new();
        let mut us = crossed[si].clone();
        us.sort_by(|a, b| a.partial_cmp(b).unwrap());
        for u in us {
            let (lo, hi) = ((u - reach).max(0.0), (u + reach).min(seg.len));
            match near.last_mut() {
                Some(last) if lo <= last.1 => last.1 = last.1.max(hi),
                _ => near.push((lo, hi)),
            }
        }
        for w in chain.windows(2) {
            let len = w[1].0 - w[0].0;
            if len <= 1e-9 || w[0].1 == w[1].1 {
                continue;
            }
            let covered: f64 = near.iter().map(|&(lo, hi)| (w[1].0.min(hi) - w[0].0.max(lo)).max(0.0)).sum();
            let kf = 1.0 + (kf - 1.0) * (covered / len).min(1.0);
            // Half of every lens shared with a bead laid along this stretch.
            let lost: f64 = shared[si]
                .iter()
                .map(|&(lo, hi, section)| (w[1].0.min(hi) - w[0].0.max(lo)).max(0.0) * section)
                .sum();
            beads.push(BeadEdge {
                a: w[0].1,
                b: w[1].1,
                len,
                kf: (kf - lost / (a0 * len)).max(0.25),
                path: seg.path,
                phase: seg.s0 + w[0].0,
            });
        }
        swept_volume += a0 * seg.len;
    }

    // ── Junctions and fused nodes ───────────────────────────────────────────
    let mut dsu = Dsu::new(nodes.len());
    let mut junctions: Vec<JunctionEdge> = Vec::new();
    let mut lens_volume = 0.0;
    let mut crossing_footprints = Vec::new();
    let mut crossing_necks = Vec::new();
    let mut merged = 0u32;
    for (k, c) in contacts.iter().enumerate() {
        let (na, nb) = (request_node[2 * k], request_node[2 * k + 1]);
        match c.kind {
            Kind::Merge => {
                dsu.union(na, nb);
                merged += 1;
            }
            kind => {
                lens_volume += c.lens;
                if kind == Kind::Crossing {
                    crossing_footprints.push(c.footprint);
                    crossing_necks.push(c.neck);
                }
                let (pa, pb) = (nodes[na as usize], nodes[nb as usize]);
                junctions.push(JunctionEdge {
                    a: na,
                    b: nb,
                    pos: [0.5 * (pa[0] + pb[0]), 0.5 * (pa[1] + pb[1]), 0.5 * (pa[2] + pb[2])],
                    r_holm: c.r_holm * model.neck_gain,
                    r_body: c.r_body * model.neck_gain,
                    kind,
                });
            }
        }
    }
    if merged > 0 {
        for b in beads.iter_mut() {
            b.a = dsu.find(b.a);
            b.b = dsu.find(b.b);
        }
        for j in junctions.iter_mut() {
            j.a = dsu.find(j.a);
            j.b = dsu.find(j.b);
        }
        beads.retain(|b| b.a != b.b);
        junctions.retain(|j| j.a != j.b);
    }

    Network {
        nodes,
        ends,
        beads,
        junctions,
        d,
        swept_volume,
        lens_volume,
        path_length,
        levels,
        crossing_footprints,
        crossing_necks,
        merged,
    }
}

fn median(mut v: Vec<f64>) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let m = v.len() / 2;
    if v.len() % 2 == 1 {
        v[m]
    } else {
        0.5 * (v[m - 1] + v[m])
    }
}

// ── Solve and read back ─────────────────────────────────────────────────────

struct Solution {
    v: Vec<f64>,
    current: f64,
    balance_error: f64,
    iterations: usize,
    residual: f64,
    converged: bool,
    source: Vec<bool>,
    /// 1 = source, 0 = sink, −1 = free, per node.
    fixed: Vec<i8>,
    floating_fraction: f64,
}

/// Potential with the given junction scale; `None` when the electrodes are not
/// joined.  An infinite scale removes the junctions altogether: what is left
/// conducts only along continuous in-layer paths.
fn solve_network(
    net: &Network,
    axis: usize,
    source_at_max: bool,
    junction_scale: f64,
) -> Result<Solution, &'static str> {
    let with_junctions = junction_scale.is_finite();
    let n = net.nodes.len();
    let mut used = vec![false; n];
    for b in &net.beads {
        used[b.a as usize] = true;
        used[b.b as usize] = true;
    }
    for j in &net.junctions {
        used[j.a as usize] = true;
        used[j.b as usize] = true;
    }
    let (mut cmin, mut cmax) = (f64::INFINITY, f64::NEG_INFINITY);
    // The same over the nodes that are not free ends of a path.
    let (mut imin, mut imax) = (f64::INFINITY, f64::NEG_INFINITY);
    for (i, q) in net.nodes.iter().enumerate() {
        if used[i] {
            cmin = cmin.min(q[axis]);
            cmax = cmax.max(q[axis]);
            if !net.ends[i] {
                imin = imin.min(q[axis]);
                imax = imax.max(q[axis]);
            }
        }
    }
    if !cmin.is_finite() || cmax - cmin < 1e-6 {
        return Err("empty");
    }
    let tol = (0.05 * net.d).max(1e-4);
    // A free end carried up to half a bead beyond the turns beside it
    // ("extend end-caps") is a cap pressed into the same plate as those turns:
    // the plate lies against the turns, not against the few caps alone.
    let cap = 0.5 * net.d + tol;
    let (lo_plane, hi_plane) = (
        if imin.is_finite() && imin - cmin > tol && imin - cmin <= cap { imin } else { cmin },
        if imax.is_finite() && cmax - imax > tol && cmax - imax <= cap { imax } else { cmax },
    );
    // 1 = source, 0 = sink, −1 = free.
    let mut fixed = vec![-1i8; n];
    let (lo_val, hi_val) = if source_at_max { (0i8, 1i8) } else { (1i8, 0i8) };
    let (mut n_lo, mut n_hi) = (0, 0);
    for (i, q) in net.nodes.iter().enumerate() {
        if !used[i] {
            continue;
        }
        if q[axis] <= lo_plane + tol {
            fixed[i] = lo_val;
            n_lo += 1;
        } else if q[axis] >= hi_plane - tol {
            fixed[i] = hi_val;
            n_hi += 1;
        }
    }
    if n_lo == 0 || n_hi == 0 {
        return Err(if n_lo == 0 { "no_source" } else { "no_sink" });
    }

    // Components: only those touching an electrode are solvable.
    let mut dsu = Dsu::new(n);
    for b in &net.beads {
        dsu.union(b.a, b.b);
    }
    if with_junctions {
        for j in &net.junctions {
            dsu.union(j.a, j.b);
        }
    }
    let mut has_src = vec![false; n];
    let mut has_snk = vec![false; n];
    for i in 0..n {
        if fixed[i] >= 0 {
            let r = dsu.find(i as u32) as usize;
            if fixed[i] == 1 {
                has_src[r] = true;
            } else {
                has_snk[r] = true;
            }
        }
    }
    let root: Vec<u32> = (0..n as u32).map(|i| dsu.find(i)).collect();
    let conducting = (0..n).any(|i| used[i] && has_src[root[i] as usize] && has_snk[root[i] as usize]);
    let a0 = 0.25 * PI * net.d * net.d;
    let (mut floating_vol, mut total_vol) = (0.0, 0.0);
    for b in &net.beads {
        total_vol += b.len;
        let r = root[b.a as usize] as usize;
        if !has_src[r] && !has_snk[r] {
            floating_vol += b.len;
        }
    }
    let floating_fraction = if total_vol > 0.0 { floating_vol / total_vol } else { 0.0 };
    if !conducting {
        return Err("no_path");
    }

    // Unknowns: used, free nodes in components that touch an electrode.
    let mut index = vec![u32::MAX; n];
    let mut free: Vec<u32> = Vec::new();
    for i in 0..n {
        let r = root[i] as usize;
        if used[i] && fixed[i] < 0 && (has_src[r] || has_snk[r]) {
            index[i] = free.len() as u32;
            free.push(i as u32);
        }
    }
    let fixed_v = |i: usize| -> f64 { if fixed[i] == 1 { 1.0 } else { 0.0 } };

    let mut trip: Vec<(u32, u32, f64)> = Vec::with_capacity(4 * (net.beads.len() + net.junctions.len()));
    let mut rhs = vec![0.0; free.len()];
    let mut stamp = |a: u32, b: u32, g: f64, trip: &mut Vec<(u32, u32, f64)>| {
        let (ia, ib) = (index[a as usize], index[b as usize]);
        match (ia != u32::MAX, ib != u32::MAX) {
            (true, true) => {
                trip.push((ia, ia, g));
                trip.push((ib, ib, g));
                trip.push((ia, ib, -g));
                trip.push((ib, ia, -g));
            }
            (true, false) => {
                trip.push((ia, ia, g));
                if fixed[b as usize] >= 0 {
                    rhs[ia as usize] += g * fixed_v(b as usize);
                }
            }
            (false, true) => {
                trip.push((ib, ib, g));
                if fixed[a as usize] >= 0 {
                    rhs[ib as usize] += g * fixed_v(a as usize);
                }
            }
            (false, false) => {}
        }
    };
    for b in &net.beads {
        stamp(b.a, b.b, b.kf * a0 / b.len, &mut trip);
    }
    if with_junctions {
        for j in &net.junctions {
            stamp(j.a, j.b, 1.0 / (junction_scale * (j.r_holm + j.r_body)), &mut trip);
        }
    }
    let a = Csr::from_triplets(free.len(), trip);

    // Uniform-field start: exact for a straight bundle.
    let span = cmax - cmin;
    let mut x: Vec<f64> = free
        .iter()
        .map(|&i| {
            let t = (net.nodes[i as usize][axis] - cmin) / span;
            if source_at_max { t } else { 1.0 - t }
        })
        .collect();
    let max_iter = (20 * free.len()).clamp(2_000, 60_000);
    let info = pcg(&a, &rhs, &mut x, 1e-10, max_iter);

    // Pieces touching one electrode only were solved with the rest and settle
    // at that electrode's potential; pieces touching neither stay NaN.
    let mut v = vec![f64::NAN; n];
    for i in 0..n {
        if fixed[i] >= 0 {
            v[i] = fixed_v(i);
        } else if index[i] != u32::MAX {
            v[i] = x[index[i] as usize];
        }
    }

    // Current injected at the source and collected at the sink.
    let source: Vec<bool> = fixed.iter().map(|&f| f == 1).collect();
    let (mut inj, mut col) = (0.0, 0.0);
    let mut edge_flux = |a: u32, b: u32, g: f64| {
        let (va, vb) = (v[a as usize], v[b as usize]);
        if !va.is_finite() || !vb.is_finite() {
            return;
        }
        let i_ab = g * (va - vb);
        let (fa, fb) = (fixed[a as usize], fixed[b as usize]);
        if fa == 1 && fb != 1 {
            inj += i_ab;
        }
        if fb == 1 && fa != 1 {
            inj -= i_ab;
        }
        if fb == 0 && fa != 0 {
            col += i_ab;
        }
        if fa == 0 && fb != 0 {
            col -= i_ab;
        }
    };
    for b in &net.beads {
        edge_flux(b.a, b.b, b.kf * a0 / b.len);
    }
    if with_junctions {
        for j in &net.junctions {
            edge_flux(j.a, j.b, 1.0 / (junction_scale * (j.r_holm + j.r_body)));
        }
    }
    let current = 0.5 * (inj + col);
    let balance_error = if current.abs() > 1e-300 { (inj - col).abs() / current.abs() } else { 0.0 };
    Ok(Solution {
        v,
        current,
        balance_error,
        iterations: info.iterations,
        residual: info.residual,
        converged: info.converged,
        source,
        fixed,
        floating_fraction,
    })
}

/// Estimated node count for a lattice — enough to decide whether to crop.
pub(crate) fn estimate_nodes(lat: &Lattice) -> f64 {
    let Some((lo, hi)) = lat.bbox() else { return 0.0 };
    let d = lat.diameter.max(1e-4);
    let levels = cluster_levels(lat.paths.iter().flatten().map(|q| q[2]).collect(), 0.25 * d).len().max(1) as f64;
    let area = ((hi[0] - lo[0] + d) * (hi[1] - lo[1] + d)).max(d * d);
    let per_level = lat.path_length() / levels;
    let contacts = (levels - 1.0).max(0.0) * (per_level * per_level / area + per_level / (2.0 * d));
    let vertices: usize = lat.paths.iter().map(|p| p.len()).sum();
    2.0 * contacts + (vertices as f64).min(lat.path_length() / (0.5 * d))
}

/// Shrink the lattice to a representative block when it is over budget: at
/// most 12 levels, then the directions across the current, then along it.
fn crop_to_budget(lat: &Lattice, axis: usize, budget: usize) -> Option<(Lattice, [f64; 3], [f64; 3])> {
    let est = estimate_nodes(lat);
    if est <= budget as f64 {
        return None;
    }
    let (lo, hi) = lat.bbox()?;
    let d = lat.diameter;
    let mut clo = lo;
    let mut chi = hi;
    let levels = cluster_levels(lat.paths.iter().flatten().map(|q| q[2]).collect(), 0.25 * d);
    let mut ratio = budget as f64 / est;
    if levels.len() > 12 && axis != 2 {
        let keep = 12.0 / levels.len() as f64;
        chi[2] = levels[11] + 0.25 * d;
        ratio /= keep;
    }
    // A window of `want` centred on the part, its edges moved into the
    // emptiest place nearby so the cut falls between beads, not through them —
    // otherwise whether the last leg is in or out swings the answer.
    let window = |k: usize, want: f64, clo: &mut [f64; 3], chi: &mut [f64; 3]| {
        let c = 0.5 * (lo[k] + hi[k]);
        let reach = (0.2 * want).max(2.0 * d);
        clo[k] = gap_near(lat, k, c - 0.5 * want, reach, lo[k], hi[k]);
        chi[k] = gap_near(lat, k, c + 0.5 * want, reach, lo[k], hi[k]);
        (chi[k] - clo[k]).max(1e-9)
    };
    if ratio < 1.0 {
        // Across the current first; keep at least 16 beads of each.
        let across: Vec<usize> = (0..3).filter(|&k| k != axis && !(k == 2 && axis != 2)).collect();
        let per = ratio.powf(1.0 / across.len().max(1) as f64);
        for &k in &across {
            let span = hi[k] - lo[k];
            let want = (span * per).max((16.0 * d).min(span));
            if want < span {
                let got = window(k, want, &mut clo, &mut chi);
                ratio /= got / span.max(1e-9);
            }
        }
        if ratio < 1.0 {
            let k = axis;
            let span = hi[k] - lo[k];
            let want = (span * ratio).max((16.0 * d).min(span));
            if want < span {
                window(k, want, &mut clo, &mut chi);
            }
        }
    }
    let paths = crop_paths(&lat.paths, clo, chi);
    Some((Lattice { paths, diameter: d }, clo, chi))
}

/// The coordinate along `k` within `reach` of `target` that the least bead
/// length projects onto — a gap between beads when there is one.
fn gap_near(lat: &Lattice, k: usize, target: f64, reach: f64, lo: f64, hi: f64) -> f64 {
    let bin = (0.125 * lat.diameter).max(1e-4);
    let (a, b) = ((target - reach).max(lo), (target + reach).min(hi));
    if b - a < 2.0 * bin {
        return target.clamp(lo, hi);
    }
    let n = ((b - a) / bin).ceil() as usize;
    let mut hist = vec![0.0f64; n];
    let r = 0.5 * lat.diameter;
    for w in lat.paths.iter().flat_map(|p| p.windows(2)) {
        let (p, q) = (w[0][k], w[1][k]);
        let (s0, s1) = (p.min(q) - r, p.max(q) + r);
        if s1 < a || s0 > b {
            continue;
        }
        // Spread the segment's length over the span it covers, bead radius included.
        let len = dist(w[0], w[1]).max(1e-9);
        let density = len / (s1 - s0);
        let i0 = (((s0 - a) / bin).floor().max(0.0)) as usize;
        let i1 = ((((s1 - a) / bin).ceil()) as usize).min(n);
        for h in hist.iter_mut().take(i1).skip(i0) {
            *h += density * bin;
        }
    }
    // Lightly smooth, then take the middle of the emptiest stretch nearest the
    // target: a flat gap between two legs is cut in its centre.
    let smooth: Vec<f64> = (0..n)
        .map(|i| {
            let l = hist[i.saturating_sub(1)];
            let r = hist[(i + 1).min(n - 1)];
            0.25 * l + 0.5 * hist[i] + 0.25 * r
        })
        .collect();
    let floor = smooth.iter().cloned().fold(f64::INFINITY, f64::min);
    let tol = floor.abs() * 0.02 + 1e-9;
    let x_of = |i: usize| a + (i as f64 + 0.5) * bin;
    let mut best: Option<(f64, f64)> = None; // (distance to target, centre)
    let mut i = 0;
    while i < n {
        if smooth[i] > floor + tol {
            i += 1;
            continue;
        }
        let j0 = i;
        while i < n && smooth[i] <= floor + tol {
            i += 1;
        }
        let centre = 0.5 * (x_of(j0) + x_of(i - 1));
        let dist = (centre - target).abs();
        if best.map_or(true, |(bd, _)| dist < bd) {
            best = Some((dist, centre));
        }
    }
    best.map_or(target, |(_, c)| c)
}

/// How much worse a printed junction is taken to be for the sensitivity
/// check: a poorly fused joint, not a perfect CAD union.
pub const DEFECT_JUNCTION_SCALE: f64 = 10.0;

/// How far along a bead, in diameters and on either side of a crossing, the
/// section a crossing adds to it carries current.
pub const FUSION_REACH: f64 = 2.0;

/// A junction counts as a conduction column for its beads' working density
/// only when its offset along the drive is at least this share of its length
/// (cos 60°).
const COLUMN_ALIGNMENT: f64 = 0.5;

/// Analyse a lattice: build, solve, decompose.
pub fn analyze(lattice: &Lattice, opts: &AnalysisOptions) -> ConductionReport {
    let started = Instant::now();
    let axis = opts.axis.index();
    let mut status = SolveStatus::default();
    let cropped = crop_to_budget(lattice, axis, opts.max_nodes);
    let lat = match &cropped {
        Some((l, lo, hi)) => {
            status.cropped = true;
            status.crop_min = *lo;
            status.crop_max = *hi;
            l
        }
        None => lattice,
    };

    let net = build_network(lat, &opts.model);
    let d = net.d;
    let a0 = 0.25 * PI * d * d;
    status.nodes = net.nodes.len() as u32;
    status.edges = (net.beads.len() + net.junctions.len()) as u32;

    let mut report = ConductionReport { axis: opts.axis, ..Default::default() };

    // Geometry that does not need a solution.
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for b in &net.beads {
        for q in [net.nodes[b.a as usize], net.nodes[b.b as usize]] {
            for k in 0..3 {
                lo[k] = lo[k].min(q[k]);
                hi[k] = hi[k].max(q[k]);
            }
        }
    }
    let level_gaps: Vec<f64> = net.levels.windows(2).map(|w| w[1] - w[0]).collect();
    let level_spacing = median(level_gaps);
    report.geometry = GeometryStats {
        diameter: d,
        solid_volume: (net.swept_volume - net.lens_volume).max(0.0),
        swept_volume: net.swept_volume,
        bbox_min: if lo[0].is_finite() { lo } else { [0.0; 3] },
        bbox_max: if hi[0].is_finite() { hi } else { [0.0; 3] },
        levels: net.levels.len() as u32,
        level_spacing,
        overlap_ratio: if net.levels.len() > 1 { 1.0 - level_spacing / d } else { 0.0 },
        path_length: net.path_length,
        ..Default::default()
    };
    report.junctions.count = net.junctions.len() as u32;
    report.junctions.crossings = net.junctions.iter().filter(|j| j.kind == Kind::Crossing).count() as u32;
    report.junctions.parallel = net.junctions.iter().filter(|j| j.kind == Kind::Parallel).count() as u32;
    report.junctions.merged = net.merged;
    report.junctions.crossing_footprint = median(net.crossing_footprints.clone());
    report.junctions.neck_ratio = median(net.crossing_necks.clone()) / a0;
    report.junctions.equivalent_length =
        median(net.junctions.iter().map(|j| (j.r_holm + j.r_body) * a0).collect());

    let sol = match solve_network(&net, axis, opts.source_at_max, 1.0) {
        Ok(s) => s,
        Err(reason) => {
            status.connected = false;
            let layers_apart = reason == "no_path"
                && net.levels.len() > 1
                && net.junctions.is_empty()
                && level_spacing >= d * 0.999;
            status.reason = Some(if layers_apart { "layers_apart" } else { reason }.to_string());
            status.elapsed_ms = started.elapsed().as_secs_f64() * 1e3;
            report.status = status;
            return report;
        }
    };
    status.connected = true;
    status.iterations = sol.iterations as u32;
    status.residual = sol.residual;
    status.converged = sol.converged;
    status.balance_error = sol.balance_error;
    status.floating_fraction = sol.floating_fraction;

    let current = sol.current.max(1e-300);
    let e_sign = if opts.source_at_max { -1.0 } else { 1.0 };
    let v = &sol.v;

    // ── Element sums ────────────────────────────────────────────────────────
    // Bead edges: conducting volume V = k_f·a0·ℓ, j = I / (k_f·a0).
    let mut sum_v = 0.0; // Σ V
    let mut sum_vj = 0.0; // Σ V |j|
    let mut sum_vj2 = 0.0; // Σ V j²  (= conduction power)
    let mut sum_idx = 0.0; // Σ I Δ
    let mut p_loss = 0.0;
    let mut bead_j: Vec<f64> = Vec::with_capacity(net.beads.len());
    let mut bead_i: Vec<f64> = Vec::with_capacity(net.beads.len());
    // A bead lying in an electrode plane is half beyond it: that half is
    // pressed into the plate, not part of the conductor between the planes.
    let in_plane = |b: &BeadEdge| {
        let (fa, fb) = (sol.fixed[b.a as usize], sol.fixed[b.b as usize]);
        fa >= 0 && fa == fb
    };
    let mut outside = 0.0;
    for b in &net.beads {
        let (va, vb) = (v[b.a as usize], v[b.b as usize]);
        let area = b.kf * a0;
        let weight = if in_plane(b) { 0.5 } else { 1.0 };
        let vol = area * b.len * weight;
        if weight < 1.0 {
            outside += a0 * b.len * (1.0 - weight);
        }
        // Floating material is in the part and carries nothing: it lowers U,
        // not the fusion gain.
        sum_v += vol;
        if !va.is_finite() || !vb.is_finite() {
            bead_j.push(0.0);
            bead_i.push(0.0);
            continue;
        }
        let i_ab = area / b.len * (va - vb);
        let j = (i_ab / area).abs();
        let delta = e_sign * (net.nodes[b.b as usize][axis] - net.nodes[b.a as usize][axis]);
        sum_vj += vol * j;
        sum_vj2 += vol * j * j;
        sum_idx += i_ab * delta;
        bead_j.push(j);
        bead_i.push(i_ab);
    }
    // Junctions: the body part counts as conduction when the junction moves
    // the charge along the current (vertical drive); the neck is always loss,
    // and so is any sideways detour.
    let mut hops = 0.0;
    let mut junction_i: Vec<f64> = Vec::with_capacity(net.junctions.len());
    let mut junction_loss: Vec<f64> = Vec::with_capacity(net.junctions.len());
    // Density of the current a node's bead carries through its thickness —
    // what the bead is working at when the drive is vertical.
    let mut column_j = vec![0.0f64; net.nodes.len()];
    for jn in &net.junctions {
        let (va, vb) = (v[jn.a as usize], v[jn.b as usize]);
        if !va.is_finite() || !vb.is_finite() {
            junction_i.push(0.0);
            junction_loss.push(0.0);
            continue;
        }
        let r_tot = jn.r_holm + jn.r_body;
        let i_ab = (va - vb) / r_tot;
        let delta = e_sign * (net.nodes[jn.b as usize][axis] - net.nodes[jn.a as usize][axis]);
        hops += i_ab.abs();
        junction_i.push(i_ab);
        if delta.abs() > 1e-9 && jn.r_body > 0.0 {
            // A column of length |Δ| and resistance r_body.
            let vol = delta * delta / jn.r_body;
            let area = delta.abs() / jn.r_body;
            let j = i_ab.abs() / area;
            // Only a contact that runs along the drive is a column its beads
            // work through.  One that runs across it with a sliver of offset
            // (round-off in a U-turn) has a vanishing "column" section and
            // would report a meaningless density; the sums above stay exact.
            let span = dist(net.nodes[jn.a as usize], net.nodes[jn.b as usize]);
            if delta.abs() >= COLUMN_ALIGNMENT * span {
                for n in [jn.a, jn.b] {
                    column_j[n as usize] = column_j[n as usize].max(j);
                }
            }
            sum_v += vol;
            sum_vj += vol * j;
            sum_vj2 += vol * j * j;
            sum_idx += i_ab * delta;
            let loss = i_ab * i_ab * jn.r_holm;
            p_loss += loss;
            junction_loss.push(loss);
        } else {
            let loss = i_ab * i_ab * r_tot;
            p_loss += loss;
            junction_loss.push(loss);
        }
    }
    let p_total = sum_vj2 + p_loss;

    // ── Geometry normalisation ──────────────────────────────────────────────
    // The solid envelope is the box the swept beads fill (see
    // [`solid_envelope`]) — except across a crop, where the cut runs through
    // material and the crop box itself is the envelope.
    let narrowed = |k: usize| match (&cropped, lattice.bbox()) {
        (Some((_, clo, chi)), Some((olo, ohi))) => clo[k] > olo[k] + 1e-9 || chi[k] < ohi[k] - 1e-9,
        _ => false,
    };
    let envelope = solid_envelope(lat);
    let face_area = (0..3)
        .filter(|&k| k != axis)
        .map(|k| {
            if narrowed(k) {
                status.crop_max[k] - status.crop_min[k]
            } else if let Some((elo, ehi)) = envelope {
                (ehi[k] - elo[k]).max(0.0)
            } else {
                (hi[k] - lo[k]).max(0.0) + d
            }
        })
        .product::<f64>();
    let length = (sum_idx / current).max(1e-9);
    let box_volume = face_area * length;
    let solid = (report.geometry.solid_volume - outside).max(1e-12);
    report.geometry.active_volume = solid;
    let sigma_ratio = current * length / face_area;

    let density = solid / box_volume;
    let utilization = if sum_v > 0.0 && sum_vj2 > 0.0 { sum_vj * sum_vj / (sum_v * sum_vj2) } else { 0.0 };
    let tortuosity = if sum_idx > 0.0 { sum_vj / (sum_idx) } else { f64::INFINITY };
    let straightness = if tortuosity.is_finite() { utilization / (tortuosity * tortuosity) } else { 0.0 };
    let fusion = if solid > 0.0 { sum_v.max(1e-300) / solid } else { 1.0 };
    let junction = if p_total > 0.0 { sum_vj2 / p_total } else { 1.0 };
    report.factors = Factors {
        sigma_ratio,
        density,
        utilization,
        tortuosity,
        straightness,
        fusion,
        junction,
        interlayer: fusion * junction,
        efficiency: if density > 0.0 { sigma_ratio / density } else { 0.0 },
    };
    report.conductance = current;
    report.geometry.length = length;
    report.geometry.face_area = face_area;

    report.junctions.density = net.junctions.len() as f64 / box_volume.max(1e-9);
    report.junctions.hops = hops / current;
    report.junctions.loss_share = if p_total > 0.0 { p_loss / p_total } else { 0.0 };

    // ── Robustness ──────────────────────────────────────────────────────────
    let j_ref = if sum_vj > 0.0 { sum_vj2 / sum_vj } else { 0.0 };
    // A bead works along itself or through itself (vertical drive), whichever
    // is more.
    let working_j: Vec<f64> = net
        .beads
        .iter()
        .zip(&bead_j)
        .map(|(b, &j)| j.max(column_j[b.a as usize]).max(column_j[b.b as usize]))
        .collect();
    let (mut dead, mut hot, mut vol_all) = (0.0, 0.0, 0.0);
    for (b, &j) in net.beads.iter().zip(&working_j) {
        let vol = b.kf * a0 * b.len * if in_plane(b) { 0.5 } else { 1.0 };
        vol_all += vol;
        if j < 0.05 * j_ref {
            dead += vol;
        } else if j > 1.5 * j_ref {
            hot += vol;
        }
    }
    // Entries at the source face: every edge leaving a source node.
    let mut entry: Vec<f64> = Vec::new();
    for (b, &i_ab) in net.beads.iter().zip(&bead_i) {
        let (sa, sb) = (sol.source[b.a as usize], sol.source[b.b as usize]);
        if sa != sb {
            entry.push(i_ab.abs());
        }
    }
    for (jn, &i_ab) in net.junctions.iter().zip(&junction_i) {
        let (sa, sb) = (sol.source[jn.a as usize], sol.source[jn.b as usize]);
        if sa != sb {
            entry.push(i_ab.abs());
        }
    }
    let s1: f64 = entry.iter().sum();
    let s2: f64 = entry.iter().map(|x| x * x).sum();
    let parallel_paths = if s2 > 0.0 { s1 * s1 / s2 } else { 0.0 };
    report.robustness = Robustness {
        parallel_paths,
        path_density: parallel_paths / face_area.max(1e-9),
        junction_sensitivity: None,
        dead_fraction: if vol_all > 0.0 { dead / vol_all } else { 0.0 },
        hot_fraction: if vol_all > 0.0 { hot / vol_all } else { 0.0 },
        peak_junction_share: junction_i.iter().fold(0.0f64, |m, x| m.max(x.abs())) / current,
        junction_free: None,
    };
    if opts.junction_sensitivity && !net.junctions.is_empty() {
        if let Ok(worse) = solve_network(&net, axis, opts.source_at_max, DEFECT_JUNCTION_SCALE) {
            report.robustness.junction_sensitivity = Some((1.0 - worse.current / current).max(0.0));
        }
        // No junctions at all: only continuous in-layer paths remain.  By
        // Rayleigh's monotonicity law this cannot conduct more than the whole.
        report.robustness.junction_free = Some(match solve_network(&net, axis, opts.source_at_max, f64::INFINITY) {
            Ok(alone) => (alone.current / current).clamp(0.0, 1.0),
            Err(_) => 0.0,
        });
    } else if opts.junction_sensitivity {
        report.robustness.junction_sensitivity = Some(0.0);
        report.robustness.junction_free = Some(1.0);
    }

    // ── Field for drawing ───────────────────────────────────────────────────
    if opts.want_field {
        let mut f = FieldPayload {
            axis: opts.axis,
            source_at_max: opts.source_at_max,
            diameter: d as f32,
            j_ref: j_ref as f32,
            ..Default::default()
        };
        f.node_pos = net.nodes.iter().flat_map(|q| q.iter().map(|&c| c as f32)).collect();
        f.node_v = v.iter().map(|&x| x as f32).collect();
        for ((b, &i_ab), &j) in net.beads.iter().zip(&bead_i).zip(&working_j) {
            f.edge_nodes.push(b.a);
            f.edge_nodes.push(b.b);
            f.edge_current.push((i_ab / current) as f32);
            f.edge_load.push(if j_ref > 0.0 { (j / j_ref) as f32 } else { 0.0 });
            f.edge_phase.push(b.phase as f32);
            f.edge_path.push(b.path);
        }
        for ((jn, &i_ab), &loss) in net.junctions.iter().zip(&junction_i).zip(&junction_loss) {
            f.junction_pos.extend(jn.pos.iter().map(|&c| c as f32));
            f.junction_nodes.push(jn.a);
            f.junction_nodes.push(jn.b);
            f.junction_current.push((i_ab / current) as f32);
            f.junction_loss.push(if p_total > 0.0 { (loss / p_total) as f32 } else { 0.0 });
            f.junction_eq_len.push(((jn.r_holm + jn.r_body) * a0) as f32);
            f.junction_kind.push(if jn.kind == Kind::Crossing { 0 } else { 1 });
        }
        let (src, snk) = if opts.source_at_max { (hi[axis], lo[axis]) } else { (lo[axis], hi[axis]) };
        f.source_coord = src as f32;
        f.sink_coord = snk as f32;
        f.bbox_min = [lo[0] as f32, lo[1] as f32, lo[2] as f32];
        f.bbox_max = [hi[0] as f32, hi[1] as f32, hi[2] as f32];
        report.field = Some(f);
    }

    status.elapsed_ms = started.elapsed().as_secs_f64() * 1e3;
    report.status = status;
    // JSON has no infinities: a degenerate factor reads as 0, not as null.
    let f = &mut report.factors;
    for v in [
        &mut f.sigma_ratio, &mut f.density, &mut f.utilization, &mut f.tortuosity, &mut f.straightness,
        &mut f.fusion, &mut f.junction, &mut f.interlayer, &mut f.efficiency,
    ] {
        if !v.is_finite() {
            *v = 0.0;
        }
    }
    report
}
