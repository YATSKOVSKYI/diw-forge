// Exact plane cuts of the closed bodies a publication figure draws.
//
// A figure that explains how a conduction model was prepared has to show the
// cuts that preparation made: the lattice cut flat through the axes of its
// outermost filaments (0.275 mm in from each terminal face), the sacrificial
// terminal units that came off, the plates that took their place. The viewport
// does its trims on the GPU - clipping planes, with stencil caps painted over
// the opening - which is fine for a working view and wrong for a figure: the
// caps of different cuts share one stencil buffer and paint into each other,
// and an ambient-occlusion pass cannot see a clipping plane at all. So a figure
// cuts the tessellated B-rep bodies here, for real: every triangle is clipped
// against the plane, and the opening of every body is closed with a planar cap
// triangulated from the loop the cut leaves in its surface. The result is
// ordinary closed geometry that any render pass can use.
//
// The tessellation of `figure_brep_faces` is watertight - both faces along an
// edge get the same points - so the cut loops close exactly. Intersection
// points are computed from the edge in a canonical vertex order and vertices
// lying on the plane are used as they are, so two triangles that share an edge
// produce bit-identical points and the loops chain by value.

import * as THREE from "three";

/** One half-space: keep the points whose `axis` coordinate is >= `at` (keep = 1) or <= `at` (keep = -1). */
export interface AxisCut {
  axis: 0 | 1 | 2;
  at: number;
  keep: 1 | -1;
}

/** Triangle soup of one body: 9 floats of position and 9 of normal per triangle, a cap flag per triangle. */
interface Soup {
  pos: Float64Array;
  nrm: Float64Array;
  cap: Uint8Array;
  n: number;
}

class SoupBuilder {
  pos: Float64Array;
  nrm: Float64Array;
  cap: Uint8Array;
  n = 0;
  constructor(capacity: number) {
    const c = Math.max(16, capacity);
    this.pos = new Float64Array(c * 9);
    this.nrm = new Float64Array(c * 9);
    this.cap = new Uint8Array(c);
  }
  private grow() {
    const c = this.cap.length * 2;
    const p = new Float64Array(c * 9);
    p.set(this.pos);
    const q = new Float64Array(c * 9);
    q.set(this.nrm);
    const f = new Uint8Array(c);
    f.set(this.cap);
    this.pos = p;
    this.nrm = q;
    this.cap = f;
  }
  push(a: ArrayLike<number>, na: ArrayLike<number>, b: ArrayLike<number>, nb: ArrayLike<number>, c: ArrayLike<number>, nc: ArrayLike<number>, cap: number) {
    if (this.n >= this.cap.length) this.grow();
    const o = this.n * 9;
    const P = this.pos;
    const N = this.nrm;
    P[o] = a[0]; P[o + 1] = a[1]; P[o + 2] = a[2];
    P[o + 3] = b[0]; P[o + 4] = b[1]; P[o + 5] = b[2];
    P[o + 6] = c[0]; P[o + 7] = c[1]; P[o + 8] = c[2];
    N[o] = na[0]; N[o + 1] = na[1]; N[o + 2] = na[2];
    N[o + 3] = nb[0]; N[o + 4] = nb[1]; N[o + 5] = nb[2];
    N[o + 6] = nc[0]; N[o + 7] = nc[1]; N[o + 8] = nc[2];
    this.cap[this.n] = cap;
    this.n++;
  }
  soup(): Soup {
    return { pos: this.pos, nrm: this.nrm, cap: this.cap, n: this.n };
  }
}

type V3 = [number, number, number];

const key = (p: V3) => `${p[0]},${p[1]},${p[2]}`;

/** Lexicographic order of two points, for a canonical edge direction. */
function before(p: V3, q: V3): boolean {
  if (p[0] !== q[0]) return p[0] < q[0];
  if (p[1] !== q[1]) return p[1] < q[1];
  return p[2] < q[2];
}

function norm(n: V3): V3 {
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

/** Where the edge p-q crosses the plane, with the interpolated normal. */
function cross(p: V3, np: V3, dp: number, q: V3, nq: V3, dq: number, axis: number, at: number): [V3, V3] {
  if (dp === 0) return [p, np];
  if (dq === 0) return [q, nq];
  if (before(q, p)) {
    [p, q] = [q, p];
    [np, nq] = [nq, np];
    [dp, dq] = [dq, dp];
  }
  const t = dp / (dp - dq);
  const x: V3 = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), p[2] + t * (q[2] - p[2])];
  x[axis] = at;
  return [x, norm([np[0] + t * (nq[0] - np[0]), np[1] + t * (nq[1] - np[1]), np[2] + t * (nq[2] - np[2])])];
}

function inRing(pt: number[], r: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export interface CutReport {
  /** Cap loops that did not close (a crack in the tessellation). */
  openLoops: number;
  loops: number;
}

/** Cut one body's soup by one half-space and cap the opening. */
function cutSoup(s: Soup, cut: AxisCut, report: CutReport): Soup {
  const { axis, at, keep } = cut;
  const out = new SoupBuilder(s.n + 64);
  const segA: V3[] = [];
  const segB: V3[] = [];
  const v: V3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const nv: V3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const d = [0, 0, 0];
  for (let t = 0; t < s.n; t++) {
    const o = t * 9;
    let kept = 0;
    for (let i = 0; i < 3; i++) {
      v[i] = [s.pos[o + 3 * i], s.pos[o + 3 * i + 1], s.pos[o + 3 * i + 2]];
      nv[i] = [s.nrm[o + 3 * i], s.nrm[o + 3 * i + 1], s.nrm[o + 3 * i + 2]];
      d[i] = keep * (v[i][axis] - at);
      if (d[i] >= 0) kept++;
    }
    if (kept === 3) {
      out.push(v[0], nv[0], v[1], nv[1], v[2], nv[2], s.cap[t]);
      continue;
    }
    if (kept === 0) continue;
    const poly: V3[] = [];
    const pn: V3[] = [];
    let pin: V3 | null = null;
    let pout: V3 | null = null;
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      const ki = d[i] >= 0;
      const kj = d[j] >= 0;
      if (ki) {
        poly.push(v[i]);
        pn.push(nv[i]);
      }
      if (ki !== kj) {
        const [x, nx] = cross(v[i], nv[i], d[i], v[j], nv[j], d[j], axis, at);
        poly.push(x);
        pn.push(nx);
        if (ki) pout = x;
        else pin = x;
      }
    }
    for (let i = 1; i + 1 < poly.length; i++) {
      const a = poly[0];
      const b = poly[i];
      const c = poly[i + 1];
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
      const cx = uy * wz - uz * wy, cy = uz * wx - ux * wz, cz = ux * wy - uy * wx;
      if (cx * cx + cy * cy + cz * cz < 1e-24) continue;
      out.push(a, pn[0], b, pn[i], c, pn[i + 1], s.cap[t]);
    }
    if (pin && pout && key(pin) !== key(pout)) {
      segA.push(pin);
      segB.push(pout);
    }
  }
  if (segA.length) capLoops(segA, segB, cut, out, report);
  return out.soup();
}

/** Chain the cut segments into loops and fill them with planar caps facing out of the kept side. */
function capLoops(segA: V3[], segB: V3[], cut: AxisCut, out: SoupBuilder, report: CutReport) {
  const { axis, keep } = cut;
  // Undirected: a triangle wound the wrong way somewhere must not break a loop.
  const at = new Map<string, number[]>();
  const add = (k: string, i: number) => {
    const l = at.get(k);
    if (l) l.push(i);
    else at.set(k, [i]);
  };
  const ka = segA.map(key);
  const kb = segB.map(key);
  for (let i = 0; i < segA.length; i++) {
    add(ka[i], i);
    add(kb[i], i);
  }
  const used = new Uint8Array(segA.length);
  const loops: V3[][] = [];
  for (let s0 = 0; s0 < segA.length; s0++) {
    if (used[s0]) continue;
    used[s0] = 1;
    const loop: V3[] = [segA[s0]];
    const startKey = ka[s0];
    let curKey = kb[s0];
    let curPt = segB[s0];
    let closed = false;
    for (let guard = 0; guard < segA.length + 2; guard++) {
      if (curKey === startKey) {
        closed = true;
        break;
      }
      loop.push(curPt);
      const next = (at.get(curKey) ?? []).find((i) => !used[i]);
      if (next === undefined) break;
      used[next] = 1;
      if (ka[next] === curKey) {
        curKey = kb[next];
        curPt = segB[next];
      } else {
        curKey = ka[next];
        curPt = segA[next];
      }
    }
    if (closed && loop.length >= 3) loops.push(loop);
    else report.openLoops++;
  }
  report.loops += loops.length;
  if (!loops.length) return;

  const ua = (axis + 1) % 3;
  const va = (axis + 2) % 3;
  const rings = loops.map((l) => l.map((p) => [p[ua], p[va]]));
  // Nesting decides outer rings and holes; winding is not trusted.
  const depth = rings.map((r, i) => rings.reduce((n, o, j) => (j !== i && inRing(r[0], o) ? n + 1 : n), 0));
  const capN: V3 = [0, 0, 0];
  capN[axis] = -keep;
  for (let i = 0; i < rings.length; i++) {
    if (depth[i] % 2 !== 0) continue;
    const holes: number[] = [];
    for (let j = 0; j < rings.length; j++) {
      if (depth[j] === depth[i] + 1 && inRing(rings[j][0], rings[i])) holes.push(j);
    }
    const contour = rings[i].map(([x, y]) => new THREE.Vector2(x, y));
    const holeRings = holes.map((j) => rings[j].map(([x, y]) => new THREE.Vector2(x, y)));
    let faces: number[][];
    try {
      faces = THREE.ShapeUtils.triangulateShape(contour, holeRings);
    } catch {
      continue;
    }
    const pts: V3[] = [...loops[i], ...holes.flatMap((j) => loops[j])];
    // triangulateShape drops a duplicated closing point; the loops have none.
    for (const f of faces) {
      const a = pts[f[0]];
      const b = pts[f[1]];
      const c = pts[f[2]];
      if (!a || !b || !c) continue;
      // Face the cap out of the kept side: its normal along -keep on the cut axis.
      const area2 = (b[ua] - a[ua]) * (c[va] - a[va]) - (b[va] - a[va]) * (c[ua] - a[ua]);
      if (Math.abs(area2) < 1e-24) continue;
      if (Math.sign(area2) === -keep) out.push(a, capN, b, capN, c, capN, 1);
      else out.push(a, capN, c, capN, b, capN, 1);
    }
  }
}

/** Soup of one body of an indexed geometry. */
function bodySoup(pos: ArrayLike<number>, nrm: ArrayLike<number>, idx: ArrayLike<number>, iStart: number, iCount: number): Soup {
  const n = Math.floor(iCount / 3);
  const P = new Float64Array(n * 9);
  const N = new Float64Array(n * 9);
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = idx[iStart + 3 * t + k] * 3;
      const o = t * 9 + 3 * k;
      P[o] = pos[vi]; P[o + 1] = pos[vi + 1]; P[o + 2] = pos[vi + 2];
      N[o] = nrm[vi]; N[o + 1] = nrm[vi + 1]; N[o + 2] = nrm[vi + 2];
    }
  }
  return { pos: P, nrm: N, cap: new Uint8Array(n), n };
}

/** Range of one closed body inside a merged geometry (see cadFigure.mergeBodies). */
export interface BodyRange {
  iStart: number;
  iCount: number;
  /** 1 when the body's filaments run along x, 0 along y. */
  alongX: number;
  /** Axis height of the layer the body belongs to (part frame, mm). */
  zAxis: number;
}

/**
 * Cut the closed bodies of `geom` by the intersection of half-spaces and close
 * every opening with a cap. Returns non-indexed geometry with `aFigCap` (1 on
 * the caps) and `aFigDir` (the body's filament direction) per vertex.
 * `select` can leave bodies out (e.g. layers above a layer cut).
 */
export function cutBodies(
  geom: THREE.BufferGeometry,
  cuts: AxisCut[],
  select?: (b: BodyRange) => boolean,
): { geometry: THREE.BufferGeometry; report: CutReport } {
  const pos = geom.getAttribute("position").array as ArrayLike<number>;
  const nrm = geom.getAttribute("normal").array as ArrayLike<number>;
  const idx = geom.getIndex()!.array as ArrayLike<number>;
  const bodies: BodyRange[] = geom.userData.bodies ?? [{ iStart: 0, iCount: idx.length, alongX: 1, zAxis: 0 }];
  const report: CutReport = { openLoops: 0, loops: 0 };
  const parts: { s: Soup; dir: number }[] = [];
  let total = 0;
  for (const b of bodies) {
    if (select && !select(b)) continue;
    let s = bodySoup(pos, nrm, idx, b.iStart, b.iCount);
    for (const c of cuts) {
      if (!s.n) break;
      s = cutSoup(s, c, report);
    }
    if (!s.n) continue;
    parts.push({ s, dir: b.alongX });
    total += s.n;
  }
  const P = new Float32Array(total * 9);
  const N = new Float32Array(total * 9);
  const C = new Float32Array(total * 3);
  const D = new Float32Array(total * 3);
  let o = 0;
  for (const { s, dir } of parts) {
    P.set(s.pos.subarray(0, s.n * 9), o * 9);
    N.set(s.nrm.subarray(0, s.n * 9), o * 9);
    for (let t = 0; t < s.n; t++) {
      const f = s.cap[t];
      C[(o + t) * 3] = f; C[(o + t) * 3 + 1] = f; C[(o + t) * 3 + 2] = f;
      D[(o + t) * 3] = dir; D[(o + t) * 3 + 1] = dir; D[(o + t) * 3 + 2] = dir;
    }
    o += s.n;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(N, 3));
  g.setAttribute("aFigCap", new THREE.BufferAttribute(C, 1));
  g.setAttribute("aFigDir", new THREE.BufferAttribute(D, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return { geometry: g, report };
}
