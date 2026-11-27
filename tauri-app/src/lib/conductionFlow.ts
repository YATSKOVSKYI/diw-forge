/**
 * Current arrows that flow inside the filaments.
 *
 * Each arrow is a small solid (a round shaft and a cone) sized from the
 * filament diameter so that it stays inside the bead, and bent along the
 * centre line of the path the current takes.  The bending happens on the GPU:
 *
 *   * the loaded filaments are chained into runs — stretches of one print path
 *     (or one stack of interlayer columns) with the current running one way —
 *     and every corner of a run is rounded with a small circular fillet, so
 *     the curve an arrow follows has a continuous tangent;
 *   * each run is sampled at a fixed arc-length step into two float textures
 *     (position + local j/J₀, and unit tangent);
 *   * one arrow template, instanced, places every ring of every arrow by its
 *     own arc length along its run — so an arrow in a U-turn is curved, not
 *     assembled from straight pieces — and moves the arrows along the run
 *     with time.
 */

import * as THREE from "three";

import type { CondField } from "@/lib/conduction";

/** Arrow proportions in filament diameters. */
const SHAFT_LEN = 0.85;
const HEAD_LEN = 0.55;
const ARROW_LEN = SHAFT_LEN + HEAD_LEN;
const SHAFT_R = 0.1;
const HEAD_R = 0.27;
/** Distance between successive arrows on a run, in filament diameters. */
const SPACING = 3.0;
/** Corner fillet radius of the flow lines, in filament diameters. */
const FILLET_R = 0.6;
/** Arc-length step of the sampled runs, in filament diameters. */
const SAMPLE_STEP = 0.07;
/** Pace of the arrows at j = J₀, in filament diameters per second. */
const BASE_SPEED = 2.5;
const MAX_ARROWS = 40_000;
const MAX_SAMPLES = 1_000_000;
const TEX_WIDTH = 2048;

export interface FlowInput {
  field: CondField;
  /** j/J₀ of every bead edge. */
  edgeValue: Float32Array;
  /** Largest j/J₀ of the beads meeting at each node. */
  nodeValue: Float32Array;
  /** Material below this j/J₀ gets no arrows. */
  floor: number;
  /** Filament diameter, mm. */
  d: number;
}

export interface FlowLook {
  /** Shared, animated by the overlay. */
  time: { value: number };
  speed: { value: number };
  animate: boolean;
  /** Colour scale; `null` paints every arrow `color`. */
  lut: THREE.Texture | null;
  levels: number;
  scaleMin: number;
  scaleMax: number;
  color: THREE.Color;
  /** Draw over everything instead of inside the part. */
  xray: boolean;
  /** Distance between arrows along a filament, in filament diameters (default 3). */
  spacing?: number;
}

export interface FlowArrows {
  mesh: THREE.Mesh;
  textures: THREE.Texture[];
}

/** A chain of flow edges in the direction of the current. */
interface FlowRun {
  /** Node positions, xyz per node. */
  pts: number[];
  /** j/J₀ per segment. */
  vals: number[];
}

interface FlowEdge {
  from: number;
  to: number;
  /** Print path, or −1 for interlayer columns. */
  group: number;
  value: number;
}

/** Chain edges into runs through nodes that have exactly one way on. */
function chain(edges: FlowEdge[], P: ArrayLike<number>): FlowRun[] {
  const key = (group: number, node: number) => (group + 1) * 16_777_216 + node;
  const out = new Map<number, number[]>();
  const inc = new Map<number, number[]>();
  const push = (m: Map<number, number[]>, k: number, i: number) => {
    const list = m.get(k);
    if (list) list.push(i);
    else m.set(k, [i]);
  };
  edges.forEach((fe, i) => {
    push(out, key(fe.group, fe.from), i);
    push(inc, key(fe.group, fe.to), i);
  });
  const next = (i: number): number => {
    const list = out.get(key(edges[i].group, edges[i].to));
    if (!list || list.length !== 1) return -1;
    const j = list[0];
    const back = inc.get(key(edges[j].group, edges[j].from));
    return back && back.length === 1 ? j : -1;
  };
  const prev = (i: number): number => {
    const list = inc.get(key(edges[i].group, edges[i].from));
    if (!list || list.length !== 1) return -1;
    const j = list[0];
    const fwd = out.get(key(edges[j].group, edges[j].to));
    return fwd && fwd.length === 1 ? j : -1;
  };

  const used = new Uint8Array(edges.length);
  const runs: FlowRun[] = [];
  for (let i = 0; i < edges.length; i++) {
    if (used[i]) continue;
    // Back to the start of the chain; a closed loop has none, so stop where
    // the walk began.
    let s = i;
    for (let guard = 0; guard < edges.length; guard++) {
      const p = prev(s);
      if (p < 0 || used[p] || p === i) break;
      s = p;
    }
    const f = edges[s].from;
    const pts = [P[3 * f], P[3 * f + 1], P[3 * f + 2]];
    const vals: number[] = [];
    for (let k = s; k >= 0 && !used[k]; k = next(k)) {
      used[k] = 1;
      const t = edges[k].to;
      pts.push(P[3 * t], P[3 * t + 1], P[3 * t + 2]);
      vals.push(edges[k].value);
    }
    runs.push({ pts, vals });
  }
  return runs;
}

/** The runs of a solved field: along the beads, and up the interlayer columns
 *  when the drive is vertical. */
function collectRuns(input: FlowInput): FlowRun[] {
  const { field, edgeValue, nodeValue, floor } = input;
  const P = field.node_pos;
  const dist = (a: number, b: number) =>
    Math.hypot(P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]);

  const beads: FlowEdge[] = [];
  for (let e = 0; e < field.edge_current.length; e++) {
    const value = edgeValue[e];
    const cur = field.edge_current[e];
    if (!(value >= floor) || cur === 0) continue;
    const a = field.edge_nodes[2 * e];
    const b = field.edge_nodes[2 * e + 1];
    if (dist(a, b) < 1e-6) continue;
    const group = field.edge_path[e];
    beads.push(cur > 0 ? { from: a, to: b, group, value } : { from: b, to: a, group, value });
  }
  const runs = chain(beads, P);

  if (field.axis === "z") {
    const cols: FlowEdge[] = [];
    for (let j = 0; j < field.junction_current.length; j++) {
      const share = field.junction_current[j];
      if (share === 0) continue;
      const a = field.junction_nodes[2 * j];
      const b = field.junction_nodes[2 * j + 1];
      const dz = Math.abs(P[3 * b + 2] - P[3 * a + 2]);
      // Only contacts that run along the drive are columns an arrow can climb.
      if (dz < 1e-4 || dz < 0.5 * dist(a, b)) continue;
      const value = Math.max(nodeValue[a], nodeValue[b]);
      if (!(value >= floor)) continue;
      cols.push(share > 0 ? { from: a, to: b, group: -1, value } : { from: b, to: a, group: -1, value });
    }
    runs.push(...chain(cols, P));
  }
  return runs;
}

type V3 = [number, number, number];

type Prim =
  | { line: true; a: V3; t: V3; len: number }
  | { line: false; o: V3; e1: V3; e2: V3; r: number; len: number };

/**
 * A run as a tangent-continuous curve — straight pieces joined by circular
 * fillets — sampled every `h` of arc length into `pos` (xyz, j/J₀) and `tan`.
 * Samples past the end continue along the last tangent, so every run has a
 * whole number of steps.
 */
function sampleRun(
  run: FlowRun,
  h: number,
  fillet: number,
  pos: Float32Array,
  tan: Float32Array,
  at: number,
): { count: number; length: number; mean: number } | null {
  const pts: V3[] = [];
  const vals: number[] = [];
  const src = run.pts;
  for (let i = 0; i < src.length / 3; i++) {
    const p: V3 = [src[3 * i], src[3 * i + 1], src[3 * i + 2]];
    const last = pts[pts.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < 1e-6) continue;
    if (last) vals.push(run.vals[i - 1]);
    pts.push(p);
  }
  if (pts.length < 2) return null;
  const nSeg = pts.length - 1;
  const dir: V3[] = [];
  const len: number[] = [];
  let origLen = 0;
  let weighted = 0;
  for (let i = 0; i < nSeg; i++) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dy = pts[i + 1][1] - pts[i][1];
    const dz = pts[i + 1][2] - pts[i][2];
    const l = Math.hypot(dx, dy, dz);
    dir.push([dx / l, dy / l, dz / l]);
    len.push(l);
    origLen += l;
    weighted += l * vals[i];
  }

  // Fillet at every interior corner, limited to half of each neighbour.
  const tl = new Float64Array(pts.length);
  const rad = new Float64Array(pts.length);
  const ang = new Float64Array(pts.length);
  for (let i = 1; i < nSeg; i++) {
    const u = dir[i - 1];
    const w = dir[i];
    const phi = Math.acos(Math.max(-1, Math.min(1, u[0] * w[0] + u[1] * w[1] + u[2] * w[2])));
    // Straight on, or a reversal that no fillet can round: keep the corner.
    if (phi < 0.01 || phi > Math.PI - 0.05) continue;
    const tanHalf = Math.tan(phi / 2);
    const r = Math.min(fillet, (0.5 * Math.min(len[i - 1], len[i])) / tanHalf);
    tl[i] = r * tanHalf;
    rad[i] = r;
    ang[i] = phi;
  }

  const prims: Prim[] = [];
  for (let i = 0; i < nSeg; i++) {
    const u = dir[i];
    const a = pts[i];
    const lineLen = len[i] - tl[i] - tl[i + 1];
    if (lineLen > 1e-9) {
      prims.push({
        line: true,
        a: [a[0] + u[0] * tl[i], a[1] + u[1] * tl[i], a[2] + u[2] * tl[i]],
        t: u,
        len: lineLen,
      });
    }
    const v = i + 1;
    if (v < nSeg && rad[v] > 0) {
      const w = dir[v];
      const along = w[0] * u[0] + w[1] * u[1] + w[2] * u[2];
      const e2: V3 = [w[0] - u[0] * along, w[1] - u[1] * along, w[2] - u[2] * along];
      const el = Math.hypot(e2[0], e2[1], e2[2]) || 1;
      e2[0] /= el;
      e2[1] /= el;
      e2[2] /= el;
      const r = rad[v];
      const A: V3 = [pts[v][0] - u[0] * tl[v], pts[v][1] - u[1] * tl[v], pts[v][2] - u[2] * tl[v]];
      prims.push({ line: false, o: [A[0] + e2[0] * r, A[1] + e2[1] * r, A[2] + e2[2] * r], e1: u, e2, r, len: r * ang[v] });
    }
  }
  let length = 0;
  for (const p of prims) length += p.len;
  if (prims.length === 0 || length < 1e-6) return null;

  const count = Math.ceil(length / h) + 1;
  if (at + count > pos.length / 4) return null;
  const toOrig = origLen / length;
  let pi = 0;
  let pStart = 0;
  let si = 0;
  let sStart = 0;
  for (let k = 0; k < count; k++) {
    const q = Math.min(k * h, length);
    const extra = k * h - q;
    while (pi < prims.length - 1 && q > pStart + prims[pi].len) {
      pStart += prims[pi].len;
      pi++;
    }
    const pr = prims[pi];
    const local = Math.max(0, Math.min(pr.len, q - pStart));
    let x: number, y: number, z: number, tx: number, ty: number, tz: number;
    if (pr.line) {
      x = pr.a[0] + pr.t[0] * local;
      y = pr.a[1] + pr.t[1] * local;
      z = pr.a[2] + pr.t[2] * local;
      [tx, ty, tz] = pr.t;
    } else {
      // P = O − r·e2·cos α + r·e1·sin α;  T = e1·cos α + e2·sin α
      const al = local / pr.r;
      const ca = Math.cos(al);
      const sa = Math.sin(al);
      x = pr.o[0] - pr.r * pr.e2[0] * ca + pr.r * pr.e1[0] * sa;
      y = pr.o[1] - pr.r * pr.e2[1] * ca + pr.r * pr.e1[1] * sa;
      z = pr.o[2] - pr.r * pr.e2[2] * ca + pr.r * pr.e1[2] * sa;
      tx = pr.e1[0] * ca + pr.e2[0] * sa;
      ty = pr.e1[1] * ca + pr.e2[1] * sa;
      tz = pr.e1[2] * ca + pr.e2[2] * sa;
    }
    // The value is the one of the original segment at the same share of length.
    const qo = q * toOrig;
    while (si < nSeg - 1 && qo > sStart + len[si]) {
      sStart += len[si];
      si++;
    }
    const o = 4 * (at + k);
    pos[o] = x + tx * extra;
    pos[o + 1] = y + ty * extra;
    pos[o + 2] = z + tz * extra;
    pos[o + 3] = vals[si];
    tan[o] = tx;
    tan[o + 1] = ty;
    tan[o + 2] = tz;
    tan[o + 3] = 0;
  }
  return { count, length, mean: origLen > 0 ? weighted / origLen : 0 };
}

/**
 * One arrow along +s: a shaft, a cone, the tail disc and the back of the head.
 * `aProfile` = (s, r, nr, nt) in filament diameters — arc position, radius,
 * and the local normal as radial and tangential parts; `aAngle` = angle round
 * the axis.
 */
function arrowTemplate(radial = 10): THREE.InstancedBufferGeometry {
  const profile: number[] = [];
  const angle: number[] = [];
  const index: number[] = [];
  let count = 0;
  const ring = (s: number, r: number, nr: number, nt: number): number => {
    const start = count;
    for (let k = 0; k <= radial; k++) {
      profile.push(s, r, nr, nt);
      angle.push((2 * Math.PI * k) / radial);
      count++;
    }
    return start;
  };
  const strip = (a: number, b: number) => {
    for (let k = 0; k < radial; k++) index.push(a + k, b + k, a + k + 1, a + k + 1, b + k, b + k + 1);
  };

  let prev = -1;
  const shaftRings = 8;
  for (let i = 0; i <= shaftRings; i++) {
    const r = ring((SHAFT_LEN * i) / shaftRings, SHAFT_R, 1, 0);
    if (prev >= 0) strip(prev, r);
    prev = r;
  }
  const centre = count;
  profile.push(0, 0, 0, -1);
  angle.push(0);
  count++;
  const tail = ring(0, SHAFT_R, 0, -1);
  for (let k = 0; k < radial; k++) index.push(centre, tail + k + 1, tail + k);
  strip(ring(SHAFT_LEN, SHAFT_R, 0, -1), ring(SHAFT_LEN, HEAD_R, 0, -1));
  const slant = Math.hypot(HEAD_LEN, HEAD_R);
  prev = -1;
  const headRings = 4;
  for (let i = 0; i <= headRings; i++) {
    const f = i / headRings;
    const r = ring(SHAFT_LEN + HEAD_LEN * f, HEAD_R * (1 - f), HEAD_LEN / slant, HEAD_R / slant);
    if (prev >= 0) strip(prev, r);
    prev = r;
  }

  const geom = new THREE.InstancedBufferGeometry();
  // Unused by the shader, but the renderer sizes draws and bounds from it.
  geom.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(3 * count), 3));
  geom.setAttribute("aProfile", new THREE.Float32BufferAttribute(profile, 4));
  geom.setAttribute("aAngle", new THREE.Float32BufferAttribute(angle, 1));
  geom.setIndex(index);
  return geom;
}

const FLOW_VERT = /* glsl */ `
  uniform sampler2D uPos;
  uniform sampler2D uTan;
  uniform float uTexW;
  uniform float uH;
  uniform float uTime;
  uniform float uSpeed;
  uniform float uAnimate;
  uniform float uD;
  attribute vec4 aProfile;
  attribute float aAngle;
  attribute vec4 aRun;
  attribute vec4 aMotion;
  varying vec3 vNormalV;
  varying float vValue;

  vec4 texAt(sampler2D tex, int g) {
    int w = int(uTexW);
    return texelFetch(tex, ivec2(g % w, g / w), 0);
  }

  int sampleIndex(float qc, out float t) {
    float fi = qc / uH;
    int n = int(aRun.y + 0.5);
    int i0 = min(int(floor(fi)), n - 2);
    t = clamp(fi - float(i0), 0.0, 1.0);
    return int(aRun.x + 0.5) + i0;
  }

  void main() {
    float L = aRun.z;
    float arrowLen = ${ARROW_LEN.toFixed(3)} * uD;
    // The arrow's middle runs round the run; near either end the whole arrow
    // scales down about it, so it stays inside the run and keeps its shape.
    float c = mod(aMotion.x + uAnimate * uTime * uSpeed * aMotion.y, aRun.w);
    float scale = smoothstep(0.0, 1.0, clamp(min(c, L - c) / (0.5 * arrowLen), 0.0, 1.0));
    float q = c + (aProfile.x * uD - 0.5 * arrowLen) * scale;

    float t;
    int g = sampleIndex(clamp(q, 0.0, L), t);
    vec3 T = normalize(mix(texAt(uTan, g).xyz, texAt(uTan, g + 1).xyz, t));
    vec3 P = mix(texAt(uPos, g).xyz, texAt(uPos, g + 1).xyz, t);

    // One arrow, one colour: the value at its middle.
    float tm;
    int gm = sampleIndex(clamp(c, 0.0, L), tm);
    vValue = mix(texAt(uPos, gm).w, texAt(uPos, gm + 1).w, tm);

    vec3 c1 = cross(T, vec3(0.0, 0.0, 1.0));
    vec3 N = dot(c1, c1) > 0.04 ? normalize(c1) : normalize(cross(T, vec3(1.0, 0.0, 0.0)));
    vec3 B = cross(T, N);
    vec3 radial = cos(aAngle) * N + sin(aAngle) * B;
    vec3 p = P + radial * (aProfile.y * uD * scale);
    vNormalV = normalize(normalMatrix * normalize(radial * aProfile.z + T * aProfile.w));
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const FLOW_FRAG = /* glsl */ `
  uniform sampler2D uLut;
  uniform float uLevels;
  uniform float uOnScale;
  uniform float uScaleMin;
  uniform float uScaleMax;
  uniform vec3 uColor;
  varying vec3 vNormalV;
  varying float vValue;
  void main() {
    vec3 base = uColor;
    if (uOnScale > 0.5) {
      float t = clamp((vValue - uScaleMin) / max(uScaleMax - uScaleMin, 1e-9), 0.0, 1.0);
      if (uLevels >= 2.0) {
        float k = min(uLevels - 1.0, floor(t * uLevels));
        base = texture2D(uLut, vec2((k + 0.5) / uLevels, 0.5)).rgb;
      } else {
        base = texture2D(uLut, vec2(t * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).rgb;
      }
    }
    vec3 n = normalize(vNormalV);
    vec3 l = normalize(vec3(-0.25, 0.35, 1.0));
    float lambert = max(dot(n, l), 0.0);
    // A faint highlight, so the arrows read as round and not as flat paint.
    float spec = pow(max(dot(n, normalize(l + vec3(0.0, 0.0, 1.0))), 0.0), 32.0) * 0.15;
    gl_FragColor = vec4(base * (0.55 + 0.45 * lambert) + vec3(spec), 1.0);
    #include <colorspace_fragment>
  }
`;

/** Build the flowing arrows of a solved field, or `null` when nothing carries current. */
export function buildFlowArrows(input: FlowInput, look: FlowLook): FlowArrows | null {
  const { d } = input;
  const runs = collectRuns(input);
  if (runs.length === 0) return null;

  let total = 0;
  for (const run of runs) {
    for (let i = 0; i + 1 < run.pts.length / 3; i++) {
      total += Math.hypot(
        run.pts[3 * i + 3] - run.pts[3 * i],
        run.pts[3 * i + 4] - run.pts[3 * i + 1],
        run.pts[3 * i + 5] - run.pts[3 * i + 2],
      );
    }
  }
  const h = Math.max(SAMPLE_STEP * d, total / MAX_SAMPLES);
  // Room for every run's samples plus the one past its end, and a margin for
  // the fillets, which never lengthen a run.
  const capacity = Math.ceil(total / h) + 2 * runs.length + 16;
  const rows = Math.max(1, Math.ceil(capacity / TEX_WIDTH));
  const pos = new Float32Array(4 * TEX_WIDTH * rows);
  const tan = new Float32Array(4 * TEX_WIDTH * rows);

  const placed: { start: number; count: number; length: number; mean: number }[] = [];
  let at = 0;
  for (const run of runs) {
    const s = sampleRun(run, h, FILLET_R * d, pos, tan, at);
    if (!s) continue;
    placed.push({ start: at, count: s.count, length: s.length, mean: s.mean });
    at += s.count;
  }
  if (placed.length === 0) return null;

  let span = 0;
  for (const p of placed) span += p.length;
  const spacing = Math.max((look.spacing ?? SPACING) * d, span / MAX_ARROWS);
  const run: number[] = [];
  const motion: number[] = [];
  for (const p of placed) {
    // Evenly spaced middles; a run shorter than an arrow gets one smaller
    // arrow, scaled by the shader.
    const n = Math.max(1, Math.round(p.length / spacing));
    const speed = BASE_SPEED * d * Math.min(1.6, Math.max(0.35, Math.sqrt(Math.max(0, p.mean))));
    for (let k = 0; k < n; k++) {
      run.push(p.start, p.count, p.length, p.length);
      motion.push(((k + 0.5) * p.length) / n, speed, 0, 0);
    }
  }

  const texture = (data: Float32Array) => {
    const tex = new THREE.DataTexture(data, TEX_WIDTH, rows, THREE.RGBAFormat, THREE.FloatType);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  };
  const posTex = texture(pos);
  const tanTex = texture(tan);

  const geom = arrowTemplate();
  geom.setAttribute("aRun", new THREE.InstancedBufferAttribute(new Float32Array(run), 4));
  geom.setAttribute("aMotion", new THREE.InstancedBufferAttribute(new Float32Array(motion), 4));
  geom.instanceCount = run.length / 4;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uPos: { value: posTex },
      uTan: { value: tanTex },
      uTexW: { value: TEX_WIDTH },
      uH: { value: h },
      uTime: look.time,
      uSpeed: look.speed,
      uAnimate: { value: look.animate ? 1 : 0 },
      uD: { value: d },
      uLut: { value: look.lut },
      uLevels: { value: look.levels >= 2 ? Math.round(look.levels) : 0 },
      uOnScale: { value: look.lut ? 1 : 0 },
      uScaleMin: { value: look.scaleMin },
      uScaleMax: { value: look.scaleMax },
      uColor: { value: look.color },
    },
    vertexShader: FLOW_VERT,
    fragmentShader: FLOW_FRAG,
    // X-ray: drawn with the transparent pass, after the part, over it.
    depthTest: !look.xray,
    transparent: look.xray,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = "condArrows";
  mesh.frustumCulled = false;
  mesh.renderOrder = look.xray ? 30 : 2;
  return { mesh, textures: [posTex, tanTex] };
}
