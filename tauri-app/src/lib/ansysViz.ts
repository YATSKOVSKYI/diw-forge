// ANSYS imported-field visualization — builds THREE objects from an
// AnsysFieldDataset (see components/tabs/ResultsTab.tsx for the CSV import).
//
// Pure builder (no React, no scene state): returns a THREE.Group the caller
// parents via ThreeScene.setAnsysOverlay(). Three layers, each independently
// toggled:
//   • scalar point cloud   (colormap over V / |J| / E, linear or log scale)
//   • vector glyphs        (J or E arrows, barbed, 3 colour modes)
//   • streamlines          (lit tube geometry, traced through a spatial-hash
//                           vector-field sample, optional animated flow)

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { AnsysFieldDataset, ColormapPreset, VectorColorMode, StreamlineColorMode } from "@/lib/types";
import { fieldSurfaceMaterial, linearizeColours, setSrgb } from "@/lib/fieldColour";

// ── Colormaps ────────────────────────────────────────────────────────────────

export type Rgb = [number, number, number];

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function stopsColormap(stops: Rgb[]): (t: number) => Rgb {
  return (t: number) => {
    const tt = clamp01(t);
    const n = stops.length - 1;
    const f = tt * n;
    const i = Math.min(n - 1, Math.floor(f));
    const local = f - i;
    const a = stops[i], b = stops[i + 1];
    return [
      lerp(a[0], b[0], local) / 255,
      lerp(a[1], b[1], local) / 255,
      lerp(a[2], b[2], local) / 255,
    ];
  };
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hk = (n: number) => {
    let t = h + n;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [hk(1 / 3), hk(0), hk(-1 / 3)];
}

const RAINBOW = (t: number): Rgb => {
  const h = (1 - clamp01(t)) * 240;
  return hslToRgb(h / 360, 1.0, 0.5);
};

const JET = (t: number): Rgb => {
  const tt = clamp01(t);
  return [
    clamp01(1.5 - Math.abs(4 * tt - 3)),
    clamp01(1.5 - Math.abs(4 * tt - 2)),
    clamp01(1.5 - Math.abs(4 * tt - 1)),
  ];
};

// Google's Turbo colormap polynomial fit (public domain).
const TURBO = (t: number): Rgb => {
  const x = clamp01(t);
  const r = clamp01((34.61 + x * (1172.33 - x * (10793.56 - x * (33300.12 - x * (38394.49 - x * 14825.05))))) / 255);
  const g = clamp01((23.31 + x * (557.33 + x * (1225.33 - x * (3574.96 - x * (1073.77 + x * 707.56))))) / 255);
  const b = clamp01((27.2 + x * (3211.1 - x * (15327.97 - x * (27814 - x * (22569.18 - x * 6838.66))))) / 255);
  return [r, g, b];
};

// Approximate matplotlib viridis / plasma / cividis via a handful of
// interpolated stops. Cividis is a colorblind-safe (deuteranopia/protanopia)
// perceptually-uniform map — recommended alongside viridis for scientific
// figures where color-vision accessibility matters.
const VIRIDIS = stopsColormap([[68, 1, 84], [59, 82, 139], [33, 144, 140], [94, 201, 98], [253, 231, 37]]);
const PLASMA = stopsColormap([[13, 8, 135], [126, 3, 168], [204, 71, 120], [248, 149, 64], [240, 249, 33]]);
const COOLWARM = stopsColormap([[59, 76, 192], [221, 221, 221], [180, 4, 38]]);
const CIVIDIS = stopsColormap([[0, 32, 76], [66, 78, 108], [124, 123, 120], [187, 173, 105], [255, 233, 69]]);

/**
 * Filament load, j/J₀ on a 0…2 bar: an even share (1) sits in the middle as a
 * neutral grey, underloaded filaments turn blue and overloaded ones red, so the
 * eye reads "grey = fine, colour = departure, red = bottleneck" without the
 * numbers. Diverging blue–red after ColorBrewer RdBu, with a grey centre that
 * stays visible on the light viewport.
 */
const LOAD: (t: number) => Rgb = (() => {
  // Position on the 0…2 bar → colour. 0.8…1.2 (±20 % of an even share) is one
  // neutral grey: within that the filament is "about as loaded as it should
  // be", and a sharp turn at exactly 1 would flag +5 % as overload.
  const stops: Array<[number, Rgb]> = [
    [0.0, [33, 102, 172]],
    [0.2, [92, 158, 204]],
    [0.4, [205, 208, 212]],
    [0.6, [205, 208, 212]],
    [0.8, [232, 128, 92]],
    [1.0, [178, 24, 43]],
  ];
  return (t: number): Rgb => {
    const x = clamp01(t);
    let i = 0;
    while (i < stops.length - 2 && x > stops[i + 1][0]) i++;
    const [t0, a] = stops[i];
    const [t1, b] = stops[i + 1];
    const u = t1 > t0 ? (x - t0) / (t1 - t0) : 0;
    return [lerp(a[0], b[0], u) / 255, lerp(a[1], b[1], u) / 255, lerp(a[2], b[2], u) / 255];
  };
})();

export function getColormap(preset: ColormapPreset): (t: number) => Rgb {
  switch (preset) {
    case "load": return LOAD;
    case "viridis": return VIRIDIS;
    case "plasma": return PLASMA;
    case "coolwarm": return COOLWARM;
    case "jet": return JET;
    case "turbo": return TURBO;
    case "cividis": return CIVIDIS;
    default: return RAINBOW;
  }
}

/**
 * Snap a 0..1 colour coordinate onto `levels` evenly spaced values, endpoints
 * included.
 *
 * This is how ANSYS Electronics Desktop colours a spectrum plot, and it is not
 * a guess: the published J figure was read back pixel by pixel and every arrow
 * head lands on one of ten hues spaced exactly 1/9 apart in this colormap's
 * parameter. The handful of intermediate hues in that image are image-resampling
 * blends between two bands, not extra colours.
 *
 * Banding is not decoration. A reader can put an arrow in a band by eye and read
 * its value off the bar; nobody can do that with a continuous ramp. `levels < 2`
 * leaves the ramp continuous.
 */
export function quantize01(t: number, levels: number): number {
  if (!(levels >= 2)) return t;
  const n = Math.round(levels) - 1;
  return Math.round(clamp01(t) * n) / n;
}

/** CSS gradient string for a colorbar legend, sampled from the same colormap
 *  function used for the point cloud (so the legend always matches).
 *
 *  With `levels >= 2` the bar is drawn as hard-edged bands matching
 *  `quantize01`, so the legend shows the colours the field is actually painted
 *  in rather than a ramp the picture never uses. */
export function colormapCssGradient(
  preset: ColormapPreset,
  reverse: boolean,
  stops = 12,
  levels = 0,
  direction: "to top" | "to right" = "to top",
): string {
  const cmap = getColormap(preset);
  const parts: string[] = [];
  if (levels >= 2) {
    const n = Math.round(levels);
    for (let i = 0; i < n; i++) {
      // Band i is exactly the set of values `quantize01` snaps to i/(n-1):
      // everything within half a step of it. The first and last bands are half
      // as wide as the rest, and the bar has to show that or it is lying about
      // which values share a colour.
      const lo = Math.max(0, (i - 0.5) / (n - 1));
      const hi = Math.min(1, (i + 0.5) / (n - 1));
      let t = i / (n - 1);
      if (reverse) t = 1 - t;
      const [r, g, b] = cmap(t);
      const css = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
      parts.push(`${css} ${lo * 100}%`, `${css} ${hi * 100}%`);
    }
    return `linear-gradient(${direction}, ${parts.join(", ")})`;
  }
  for (let i = 0; i <= stops; i++) {
    let t = i / stops;
    if (reverse) t = 1 - t;
    const [r, g, b] = cmap(t);
    parts.push(`rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)}) ${(i / stops) * 100}%`);
  }
  return `linear-gradient(${direction}, ${parts.join(", ")})`;
}

function boundsDiag(ds: AnsysFieldDataset): number {
  const dx = ds.bounds.max[0] - ds.bounds.min[0];
  const dy = ds.bounds.max[1] - ds.bounds.min[1];
  const dz = ds.bounds.max[2] - ds.bounds.min[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
}

/** Linear or log-scale normalization of a scalar into [0,1] against [lo,hi].
 *  Log mode degrades gracefully to linear when the range straddles/includes
 *  non-positive values (log of a negative/zero value is undefined). */
export function normalize(v: number, lo: number, hi: number, log: boolean): number {
  if (hi <= lo) return 0.5;
  if (log && lo > 0 && v > 0) {
    return clamp01((Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)));
  }
  return clamp01((v - lo) / (hi - lo));
}

/** Robust (percentile-based) scalar range — avoids a handful of outliers
 *  stretching the whole colormap into a near-uniform blob, the same trick
 *  behind "robust" scaling in seaborn/matplotlib. Samples a subset for speed
 *  on large datasets rather than sorting every node. */
export function robustScalarRange(ds: AnsysFieldDataset, loPct = 2, hiPct = 98): { min: number; max: number } {
  const n = ds.nodeCount;
  if (n === 0) return { min: 0, max: 1 };
  const maxSamples = 20000;
  const stride = Math.max(1, Math.floor(n / maxSamples));
  const sample: number[] = [];
  for (let i = 0; i < n; i += stride) sample.push(ds.scalars[i]);
  sample.sort((a, b) => a - b);
  const at = (pct: number) => sample[Math.min(sample.length - 1, Math.max(0, Math.round((pct / 100) * (sample.length - 1))))];
  return { min: at(loPct), max: at(hiPct) };
}

/** Z-stratified spatially-uniform subsampling for flat layered structures
 *  (DIW scaffolds are ~3× wider than tall, with discrete filament floors).
 *  A plain cubic-cell pick undersamples z: one 1.7mm cell spans 4+ floors and
 *  keeps a single node — whole floors end up with no glyphs/seeds at all.
 *  Here every grid z-slab gets its share of the budget (proportional to its
 *  node count), distributed 2D-uniformly within the slab, so every floor is
 *  covered. Returns the mean in-plane spacing between picks for glyph sizing. */
function pickStratifiedZ(
  ds: AnsysFieldDataset,
  targetCount: number,
  spacing: number,
): { indices: number[]; cellXY: number } {
  const n = ds.nodeCount;
  const dx = ds.bounds.max[0] - ds.bounds.min[0] || 1;
  const dy = ds.bounds.max[1] - ds.bounds.min[1] || 1;

  if (targetCount >= n) {
    return { indices: Array.from({ length: n }, (_, i) => i), cellXY: spacing };
  }
  if (targetCount <= 0) return { indices: [], cellXY: spacing };

  // Group nodes by grid z-slab.
  const slabs = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const zi = Math.round((ds.nodes[i * 3 + 2] - ds.bounds.min[2]) / spacing);
    let arr = slabs.get(zi);
    if (!arr) { arr = []; slabs.set(zi, arr); }
    arr.push(i);
  }

  // In-plane cell size so the total picks across all slabs ≈ targetCount.
  const slabCount = slabs.size;
  const perSlab = Math.max(1, targetCount / slabCount);
  const cellXY = Math.max(spacing, Math.sqrt((dx * dy) / perSlab));

  const out: number[] = [];
  for (const arr of slabs.values()) {
    const bestPerCell = new Map<string, number>();
    for (const i of arr) {
      const kx = Math.floor((ds.nodes[i * 3] - ds.bounds.min[0]) / cellXY);
      const ky = Math.floor((ds.nodes[i * 3 + 1] - ds.bounds.min[1]) / cellXY);
      const key = `${kx},${ky}`;
      // Keep the node closest to its cell centre (not just the first in file
      // order) so picks don't all crowd the low-corner of every cell.
      const cxc = (kx + 0.5) * cellXY + ds.bounds.min[0];
      const cyc = (ky + 0.5) * cellXY + ds.bounds.min[1];
      const prev = bestPerCell.get(key);
      if (prev === undefined) {
        bestPerCell.set(key, i);
      } else {
        const dPrev = (ds.nodes[prev * 3] - cxc) ** 2 + (ds.nodes[prev * 3 + 1] - cyc) ** 2;
        const dCur = (ds.nodes[i * 3] - cxc) ** 2 + (ds.nodes[i * 3 + 1] - cyc) ** 2;
        if (dCur < dPrev) bestPerCell.set(key, i);
      }
    }
    for (const i of bestPerCell.values()) out.push(i);
  }
  return { indices: out, cellXY };
}

/** Estimate the export's grid spacing: median distance between consecutive
 *  nodes in file order.  AEDT Grid exports are written in axis-nested loops,
 *  so consecutive kept nodes are overwhelmingly one grid step apart; the
 *  median is robust against the jumps at filament boundaries.  Falls back to
 *  a bounding-box heuristic for scattered (non-grid) data. */
export function estimateGridSpacing(ds: AnsysFieldDataset): number {
  const n = ds.nodeCount;
  if (n < 2) return boundsDiag(ds) / 50;
  const samples: number[] = [];
  const maxPairs = 4000;
  const stride = Math.max(1, Math.floor((n - 1) / maxPairs));
  for (let i = 0; i + 1 < n; i += stride) {
    const dx = ds.nodes[(i + 1) * 3] - ds.nodes[i * 3];
    const dy = ds.nodes[(i + 1) * 3 + 1] - ds.nodes[i * 3 + 1];
    const dz = ds.nodes[(i + 1) * 3 + 2] - ds.nodes[i * 3 + 2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > 1e-9) samples.push(d);
  }
  if (samples.length === 0) return boundsDiag(ds) / 50;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/** Robust (98th percentile) |J| over a sampled subset — the shared magnitude
 *  reference for arrow lengths, streamline colours and seed thresholds, so a
 *  single hotspot cannot flatten the whole visualization. */
function robustMaxMagnitude(ds: AnsysFieldDataset): number {
  if (!ds.vectors) return 1;
  const n = ds.nodeCount;
  const mags: number[] = [];
  const stride = Math.max(1, Math.floor(n / 20000));
  for (let i = 0; i < n; i += stride) {
    const jx = ds.vectors[i * 3], jy = ds.vectors[i * 3 + 1], jz = ds.vectors[i * 3 + 2];
    mags.push(Math.sqrt(jx * jx + jy * jy + jz * jz));
  }
  mags.sort((a, b) => a - b);
  const v = mags[Math.round(0.98 * (mags.length - 1))] || 0;
  return v > 0 ? v : 1;
}

// ── Circular point sprite (cached) ──────────────────────────────────────────
// A soft round dot reads far better than WebGL's default square point for a
// scientific scatter — cheap canvas texture, built once and reused.

let _dotTexture: THREE.Texture | null = null;
function dotTexture(): THREE.Texture | null {
  if (_dotTexture) return _dotTexture;
  if (typeof document === "undefined") return null; // non-browser (e.g. tests)
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0.0, "rgba(255,255,255,1)");
  grad.addColorStop(0.7, "rgba(255,255,255,1)");
  grad.addColorStop(1.0, "rgba(255,255,255,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  _dotTexture = new THREE.CanvasTexture(canvas);
  return _dotTexture;
}

// ── Display options ──────────────────────────────────────────────────────────

export type AnsysStreamlineSeedMode = "uniform" | "cross_layer";

export interface AnsysVizOptions {
  showField: boolean;
  colormap: ColormapPreset;
  colormapReverse: boolean;
  fieldOpacity: number;
  clampMin: number;
  clampMax: number;
  scalarLogScale: boolean;
  pointSize: number;
  pointDensityPct: number; // 5..100 — % of nodes shown (spatially uniform)
  showVectors: boolean;
  vectorDensity: number;   // target arrow count, spatially-uniform sampling (not a raw stride)
  vectorScale: number;
  vectorNormalize: boolean;
  vectorColorMode: VectorColorMode;
  vectorColor: string;
  vectorMinMagnitudePct: number; // 0..100 — cull vectors below this % of max magnitude
  vectorThicknessScale: number;  // multiplier on the auto shaft/head radius
  vectorHeadSize: number;        // 0..1 — fraction of arrow length that is the cone head
  showStreamlines: boolean;
  streamlineDensity: number;    // seed count
  streamlineMaxLength: number;  // integration steps
  streamlineSeedMode: AnsysStreamlineSeedMode; // uniform floors vs. cross-layer contact zones
  streamlineColorMode: StreamlineColorMode;
  streamlineColor: string;
  streamlineRadius: number;     // multiplier on the auto radius
  streamlineAnimate: boolean;
}

// ── Scalar point cloud ───────────────────────────────────────────────────────
//
// The viewport camera is ORTHOGRAPHIC (pure-CAD projection), and three.js's
// points shader ignores sizeAttenuation for ortho — `size` is interpreted in
// PIXELS. To get world-locked point sizes (points that scale with zoom, like
// a real data glyph), we store the desired world diameter in
// `material.userData.worldSize`; ThreeScene re-derives the pixel size from
// the current ortho frustum every frame (see updateAnsysPointSizes).

function buildScalarPoints(ds: AnsysFieldDataset, o: AnsysVizOptions): THREE.Points | null {
  const total = ds.nodeCount;
  if (total === 0) return null;

  const pct = Math.min(100, Math.max(1, o.pointDensityPct));
  const indices: number[] | null =
    pct >= 100
      ? null
      : pickStratifiedZ(ds, Math.max(1, Math.round((pct / 100) * total)), estimateGridSpacing(ds)).indices;
  const n = indices ? indices.length : total;

  const positions = new Float32Array(n * 3);
  const colors = new Float32Array(n * 3);
  const cmap = getColormap(o.colormap);
  const lo = o.clampMin, hi = o.clampMax;

  for (let k = 0; k < n; k++) {
    const i = indices ? indices[k] : k;
    positions[k * 3] = ds.nodes[i * 3];
    positions[k * 3 + 1] = ds.nodes[i * 3 + 1];
    positions[k * 3 + 2] = ds.nodes[i * 3 + 2];

    let t = normalize(ds.scalars[i], lo, hi, o.scalarLogScale);
    if (o.colormapReverse) t = 1 - t;
    const [r, g, b] = cmap(t);
    colors[k * 3] = r;
    colors[k * 3 + 1] = g;
    colors[k * 3 + 2] = b;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geom.setAttribute("color", new THREE.BufferAttribute(linearizeColours(colors), 3));

  const spacing = estimateGridSpacing(ds);
  const mat = new THREE.PointsMaterial({
    size: 3, // placeholder px — overwritten per frame from userData.worldSize
    map: dotTexture(),
    alphaTest: 0.35,
    vertexColors: true,
    toneMapped: false,
    transparent: o.fieldOpacity < 0.999,
    opacity: o.fieldOpacity,
    depthWrite: o.fieldOpacity >= 0.999,
    sizeAttenuation: false,
  });
  // World diameter: at 1.0 the dots touch at grid spacing (a solid-looking
  // field); smaller values open gaps so interior structure shows through.
  mat.userData.worldSize = spacing * 0.9 * o.pointSize;

  const points = new THREE.Points(geom, mat);
  points.name = "ansysScalarPoints";
  return points;
}

// ── Vector glyphs (lit 3D arrows: cylinder shaft + cone head) ───────────────
//
// Matches the visual language of ParaView/VTK's default "Arrow" glyph source
// (a cylinder + cone, lit so orientation reads from shading, not just from a
// 2D projection of barbs) rather than flat unlit line segments. Built as a
// single InstancedMesh — one draw call regardless of arrow count — with
// per-instance colour, so even a few thousand glyphs stay interactive.

const ARROW_RADIAL_SEGMENTS = 10;
const _arrowGeomCache = new Map<number, THREE.BufferGeometry>();

/** Unit arrow (shaft radius 1, total length 1, tail at z=0, tip at z=1)
 *  pointing along +Z — instances are rotated/scaled onto each vector. */
export function unitArrowGeometry(headSize: number): THREE.BufferGeometry {
  const headLen = clamp01(headSize);
  const key = Math.round(headLen * 200);
  const cached = _arrowGeomCache.get(key);
  if (cached) return cached;

  const shaftLen = Math.max(1 - headLen, 1e-3);
  const shaft = new THREE.CylinderGeometry(1, 1, shaftLen, ARROW_RADIAL_SEGMENTS);
  shaft.rotateX(Math.PI / 2);
  shaft.translate(0, 0, shaftLen / 2);

  const head = new THREE.ConeGeometry(2.2, headLen, ARROW_RADIAL_SEGMENTS);
  head.rotateX(Math.PI / 2);
  head.translate(0, 0, shaftLen + headLen / 2);

  const merged = mergeGeometries([shaft, head], false) ?? shaft;
  shaft.dispose();
  head.dispose();
  _arrowGeomCache.set(key, merged);
  return merged;
}

const _dummy = new THREE.Object3D();
const _zAxis = new THREE.Vector3(0, 0, 1);

function buildVectorGlyphs(ds: AnsysFieldDataset, o: AnsysVizOptions): THREE.InstancedMesh | null {
  const n = ds.nodeCount;
  if (!ds.vectors || n === 0) return null;

  const spacing = estimateGridSpacing(ds);
  const { indices: kept, cellXY } = pickStratifiedZ(ds, Math.max(1, Math.round(o.vectorDensity)), spacing);
  if (kept.length === 0) return null;

  // Glyph length tracks the sampling cell so arrows tile the structure at
  // any density without overlapping (the standard glyph-sizing rule: glyph
  // extent ≤ sample spacing). Cranking density up automatically shrinks the
  // arrows to keep the field readable; `vectorScale` is a multiplier on top.
  // Capped at 4× grid spacing so sparse in-plane sampling can't produce
  // arrows long enough to skewer through the floor above/below.
  const baseLen = Math.min(cellXY * 0.8, spacing * 4) * o.vectorScale;
  // Shaft radius proportional to length (≈7%) — ParaView-like proportions —
  // instead of a fixed fraction of the model diagonal (which produced
  // hair-thin invisible arrows on dense fields).
  const baseThickness = baseLen * 0.07 * o.vectorThicknessScale;
  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.vectorColor);

  // Robust (98th percentile) magnitude reference: a single hotspot node would
  // otherwise compress every other arrow's length/colour toward zero.
  const maxMag = robustMaxMagnitude(ds);
  const minMag = (o.vectorMinMagnitudePct / 100) * maxMag;

  // Filter first so the InstancedMesh is sized exactly (no wasted GPU slots).
  const visible: number[] = [];
  for (const i of kept) {
    const jx = ds.vectors[i * 3], jy = ds.vectors[i * 3 + 1], jz = ds.vectors[i * 3 + 2];
    const mag = Math.sqrt(jx * jx + jy * jy + jz * jz);
    if (mag > 0 && mag >= minMag) visible.push(i);
  }
  if (visible.length === 0) return null;

  const geom = unitArrowGeometry(o.vectorHeadSize);
  const mat = fieldSurfaceMaterial();
  const mesh = new THREE.InstancedMesh(geom, mat, visible.length);
  mesh.name = "ansysVectorGlyphs";

  const dir = new THREE.Vector3();
  const color = new THREE.Color();
  for (let k = 0; k < visible.length; k++) {
    const i = visible[k];
    const px = ds.nodes[i * 3], py = ds.nodes[i * 3 + 1], pz = ds.nodes[i * 3 + 2];
    const jx = ds.vectors[i * 3], jy = ds.vectors[i * 3 + 1], jz = ds.vectors[i * 3 + 2];
    const mag = Math.sqrt(jx * jx + jy * jy + jz * jz);

    dir.set(jx, jy, jz).divideScalar(mag);
    const lenFrac = o.vectorNormalize ? 1 : Math.min(1, mag / maxMag);
    const len = baseLen * lenFrac;
    // Thickness follows length (floored) so weak arrows thin out instead of
    // becoming stubby cylinders, but never vanish entirely.
    const thick = baseThickness * Math.max(0.35, lenFrac);

    _dummy.position.set(px, py, pz);
    _dummy.quaternion.setFromUnitVectors(_zAxis, dir);
    _dummy.scale.set(thick, thick, Math.max(len, 1e-4));
    _dummy.updateMatrix();
    mesh.setMatrixAt(k, _dummy.matrix);

    if (o.vectorColorMode === "fixed") {
      color.copy(fixed);
    } else if (o.vectorColorMode === "direction") {
      setSrgb(color, [Math.abs(dir.x), Math.abs(dir.y), Math.abs(dir.z)]);
    } else {
      setSrgb(color, cmap(mag / maxMag));
    }
    mesh.setColorAt(k, color);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

// ── Streamlines ──────────────────────────────────────────────────────────────
//
// Traces polylines through the (possibly scattered) vector field by
// inverse-distance-weighted sampling over a uniform spatial hash — works for
// both structured-grid and scattered-point ANSYS exports without assuming a
// grid layout — then lofts each polyline into a lit tube (TubeGeometry), the
// same technique the FEM solver's own streamline overlay uses.

export interface AnsysStreamResult {
  object: THREE.Mesh;
  flow: { uniforms: { uTime: { value: number } } };
}

function buildStreamlines(ds: AnsysFieldDataset, o: AnsysVizOptions): AnsysStreamResult | null {
  const n = ds.nodeCount;
  if (!ds.vectors || n === 0) return null;

  // Interpolation support tied to the export's REAL grid spacing, not a
  // bounding-box heuristic.  Critical for lattice scaffolds: with a support
  // radius larger than the air gap between filaments, IDW blends J across
  // the gap and streamlines "tunnel" through empty space.  A hard cutoff at
  // ~1.6× spacing keeps the interpolant local to the conductor, and a sample
  // returning null doubles as the domain test (trace stops at the surface).
  const spacing = estimateGridSpacing(ds);
  const cell = spacing * 1.1;
  const cutoff2 = (spacing * 1.6) ** 2;
  const soft2 = (spacing * 0.3) ** 2;

  const hash = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const kx = Math.floor(ds.nodes[i * 3] / cell);
    const ky = Math.floor(ds.nodes[i * 3 + 1] / cell);
    const kz = Math.floor(ds.nodes[i * 3 + 2] / cell);
    const k = `${kx},${ky},${kz}`;
    let arr = hash.get(k);
    if (!arr) { arr = []; hash.set(k, arr); }
    arr.push(i);
  }

  const vectors = ds.vectors;
  const nodes = ds.nodes;

  function sampleVector(x: number, y: number, z: number): Rgb | null {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let sx = 0, sy = 0, sz = 0, wsum = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const arr = hash.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!arr) continue;
          for (const i of arr) {
            const ddx = nodes[i * 3] - x, ddy = nodes[i * 3 + 1] - y, ddz = nodes[i * 3 + 2] - z;
            const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d2 > cutoff2) continue;
            const w = 1 / (d2 + soft2);
            sx += vectors[i * 3] * w;
            sy += vectors[i * 3 + 1] * w;
            sz += vectors[i * 3 + 2] * w;
            wsum += w;
          }
        }
      }
    }
    if (wsum <= 0) return null;
    return [sx / wsum, sy / wsum, sz / wsum];
  }

  /** Normalized field direction at p (field-line geometry only needs dp/ds = J/|J|). */
  function sampleDir(x: number, y: number, z: number): Rgb | null {
    const v = sampleVector(x, y, z);
    if (!v) return null;
    const m = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    if (m < 1e-12) return null;
    return [v[0] / m, v[1] / m, v[2] / m];
  }

  const maxMag = robustMaxMagnitude(ds);

  // Seeding.
  //  • "uniform": z-stratified spatially-uniform — every filament floor gets
  //    its share of seeds (a cubic-cell pick leaves whole floors empty on
  //    flat scaffolds).  Seeds sitting in weak field (< 2% of the reference
  //    magnitude) are skipped: they produce stubby fragments in dead zones.
  //  • "cross_layer": seed only where the flow is vertical-dominant
  //    (|Jz| > |Jxy|) — the filament contact spots.  Lines from there render
  //    exactly the inter-floor exchange paths, which uniform seeding rarely
  //    hits because those zones are ~1% of the volume.
  const seedCount = Math.max(1, Math.round(o.streamlineDensity));
  let seeds: number[];
  if (o.streamlineSeedMode === "cross_layer") {
    const crossIdx: number[] = [];
    for (let i = 0; i < n; i++) {
      const jx = vectors[i * 3], jy = vectors[i * 3 + 1], jz = vectors[i * 3 + 2];
      if (Math.abs(jz) > Math.sqrt(jx * jx + jy * jy)) crossIdx.push(i);
    }
    if (crossIdx.length === 0) {
      seeds = pickStratifiedZ(ds, seedCount, spacing).indices;
    } else if (crossIdx.length <= seedCount) {
      seeds = crossIdx;
    } else {
      // Spatially thin the contact-zone candidates down to the budget.
      const stride = crossIdx.length / seedCount;
      seeds = [];
      for (let k = 0; k < seedCount; k++) seeds.push(crossIdx[Math.floor(k * stride)]);
    }
  } else {
    seeds = pickStratifiedZ(ds, seedCount, spacing).indices;
  }
  const stepLen = spacing * 0.6;
  const maxSteps = Math.max(2, Math.round(o.streamlineMaxLength));
  const seedMinMag = maxMag * 0.02;

  // Trace from (x0,y0,z0) along ±J with a classical RK4 integrator on the
  // normalized direction field; `sign` = +1 downstream, −1 upstream.  RK4
  // follows the bends inside filament junctions instead of cutting corners
  // the way forward-Euler does at this step size.
  const trace = (x0: number, y0: number, z0: number, sign: 1 | -1): THREE.Vector3[] => {
    let x = x0, y = y0, z = z0;
    const pts: THREE.Vector3[] = [];
    const h = stepLen * sign;
    for (let step = 0; step < maxSteps; step++) {
      const k1 = sampleDir(x, y, z);
      if (!k1) break;
      const k2 = sampleDir(x + k1[0] * h * 0.5, y + k1[1] * h * 0.5, z + k1[2] * h * 0.5) ?? k1;
      const k3 = sampleDir(x + k2[0] * h * 0.5, y + k2[1] * h * 0.5, z + k2[2] * h * 0.5) ?? k2;
      const k4 = sampleDir(x + k3[0] * h, y + k3[1] * h, z + k3[2] * h) ?? k3;
      let dx = (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]) / 6;
      let dy = (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]) / 6;
      let dz = (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]) / 6;
      const dm = Math.hypot(dx, dy, dz);
      if (dm < 1e-9) break;
      dx /= dm; dy /= dm; dz /= dm;
      x += dx * h;
      y += dy * h;
      z += dz * h;
      if (
        x < ds.bounds.min[0] - spacing || x > ds.bounds.max[0] + spacing ||
        y < ds.bounds.min[1] - spacing || y > ds.bounds.max[1] + spacing ||
        z < ds.bounds.min[2] - spacing || z > ds.bounds.max[2] + spacing
      ) break;
      const last = pts.length ? pts[pts.length - 1] : new THREE.Vector3(x0, y0, z0);
      const p = new THREE.Vector3(x, y, z);
      if (last.distanceToSquared(p) > 1e-12) pts.push(p);
    }
    return pts;
  };

  const curves: THREE.Vector3[][] = [];
  for (const s of seeds) {
    const x = nodes[s * 3], y = nodes[s * 3 + 1], z = nodes[s * 3 + 2];
    const v0 = sampleVector(x, y, z);
    if (!v0) continue;
    const m0 = Math.sqrt(v0[0] * v0[0] + v0[1] * v0[1] + v0[2] * v0[2]);
    if (m0 < seedMinMag) continue;

    // Integrate both directions and join: a seed in the middle of a filament
    // still yields the full current path through it, not just the tail half.
    const fwd = trace(x, y, z, 1);
    const bwd = trace(x, y, z, -1);
    const pts = [...bwd.reverse(), new THREE.Vector3(x, y, z), ...fwd];
    if (pts.length >= 2) curves.push(pts);
  }
  if (curves.length === 0) return null;

  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.streamlineColor);
  const radius = Math.max(0.004, spacing * 0.45 * o.streamlineRadius);

  const positions: number[] = [];
  const colors: number[] = [];
  const params: number[] = [];
  const indices: number[] = [];
  let vbase = 0;

  for (const pts of curves) {
    const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
    // ~0.75 segments per integration point resolves the RK4 path without
    // oversampling; cap keeps worst-case vertex count bounded.
    const tubularSegments = Math.min(360, Math.max(4, Math.floor(pts.length * 0.75)));
    const radialSegments = 6;
    const tube = new THREE.TubeGeometry(curve, tubularSegments, radius, radialSegments, false);
    const tp = tube.getAttribute("position");
    let ok = true;
    for (let i = 0; i < tp.count; i++) {
      const x = tp.getX(i);
      if (!Number.isFinite(x)) { ok = false; break; }
      positions.push(x, tp.getY(i), tp.getZ(i));
      const ring = Math.floor(i / (radialSegments + 1));
      const t = ring / tubularSegments;
      params.push(t);
      let rgb: Rgb;
      if (o.streamlineColorMode === "fixed") {
        rgb = [fixed.r, fixed.g, fixed.b];
      } else {
        const idx = pts[Math.min(pts.length - 1, Math.round(t * (pts.length - 1)))];
        const v = sampleVector(idx.x, idx.y, idx.z);
        const mag = v ? Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) : 0;
        rgb = cmap(mag / maxMag);
      }
      colors.push(rgb[0], rgb[1], rgb[2]);
    }
    if (ok && positions.length / 3 - vbase === tp.count) {
      const tIdx = tube.getIndex()!;
      for (let i = 0; i < tIdx.count; i++) indices.push(vbase + tIdx.getX(i));
      vbase += tp.count;
    } else {
      positions.length = vbase * 3;
      colors.length = vbase * 3;
      params.length = vbase;
    }
    tube.dispose();
  }

  if (positions.length === 0 || indices.length === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(colors), 3));
  geo.setAttribute("aParam", new THREE.Float32BufferAttribute(params, 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const uniforms = { uTime: { value: 0 }, uAnimate: { value: o.streamlineAnimate ? 1 : 0 } };
  const mat = fieldSurfaceMaterial({ vertexColors: true });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uAnimate = uniforms.uAnimate;
    shader.vertexShader =
      "attribute float aParam;\nvarying float vParam;\n" +
      shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  vParam = aParam;");
    shader.fragmentShader =
      "uniform float uTime;\nuniform float uAnimate;\nvarying float vParam;\n" +
      shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        "#include <dithering_fragment>\n  if (uAnimate > 0.5) {\n    float pulse = fract(vParam * 6.0 - uTime * 1.5);\n    float glow = smoothstep(0.85, 1.0, pulse);\n    gl_FragColor.rgb += glow * 0.9;\n  }",
      );
  };

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ansysStreamlines";
  return { object: mesh, flow: { uniforms } };
}

// ── Group assembly ───────────────────────────────────────────────────────────

export interface AnsysOverlayResult {
  group: THREE.Group;
  flow: { uniforms: { uTime: { value: number } } } | null;
}

export function buildAnsysOverlay(ds: AnsysFieldDataset, o: AnsysVizOptions): AnsysOverlayResult {
  const group = new THREE.Group();
  group.name = "ansysLayers";
  let flow: AnsysOverlayResult["flow"] = null;

  if (o.showField) {
    const pts = buildScalarPoints(ds, o);
    if (pts) group.add(pts);
  }
  if (o.showVectors && ds.hasVectors) {
    const g = buildVectorGlyphs(ds, o);
    if (g) group.add(g);
  }
  if (o.showStreamlines && ds.hasVectors) {
    const s = buildStreamlines(ds, o);
    if (s) {
      group.add(s.object);
      flow = s.flow;
    }
  }
  return { group, flow };
}
