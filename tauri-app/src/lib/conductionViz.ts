/**
 * Current field of the conduction model, drawn on the scaffold.
 *
 * Layers, each switchable:
 *   * surface   — the scaffold itself coloured with the selected scalar
 *                 (j/J₀, |cos θ| or V/U) on a banded colour scale; a clone of
 *                 the model mesh that shares its buffers;
 *   * arrows    — current arrows drawn into a camera-facing ribbon along
 *                 every loaded filament (and up the interlayer columns for a
 *                 vertical drive), laid out in path length so they bend with
 *                 the print path; optionally flowing along it;
 *   * contacts  — markers on the interlayer contacts with the largest share
 *                 of the dissipated power;
 *   * electrodes— the two equipotential planes and the terminal current;
 *   * labels    — DOM annotations, projected every frame like the dimensions.
 *
 * Every colour comes from one scale (`CondScale` + colormap + band count), the
 * same one the legend draws, so a reader can take a value off the bar.
 * Everything is authored in the part frame under the model group, so the
 * scene's placement applies to it for free.
 */

import * as THREE from "three";

import { getColormap, unitArrowGeometry, type Rgb } from "@/lib/ansysViz";
import {
  AXIS_INDEX,
  bandColor,
  effectiveLevels,
  markedContacts,
  scalePosition,
  type CondField,
  type CondScale,
  type CondVizState,
} from "@/lib/conduction";
import { appendMath } from "@/lib/mathText";

export interface CondOverlayText {
  source: string;
  sink: string;
  current: string;
  /** Annotation for a contact: loss share and equivalent length, pre-formatted. */
  neck: (loss: string, eqLen: string) => string;
  cropped: string;
}

/** Scales and normalisation the overlay needs besides the field itself. */
export interface CondOverlayScales {
  /** j/J₀ per unit of `edge_load`. */
  densityFactor: number;
  /** Bar of the current density, j/J₀. */
  current: CondScale;
  /** Bar of the contact losses, P_c/P (log). */
  contacts: CondScale;
}

interface Label {
  el: HTMLElement;
  anchor: THREE.Vector3;
  /** Rendered width, measured once the label is laid out. */
  w: number;
  /** Offset of the leader tick from the label's left edge, as last written. */
  tip: number;
  shown: boolean;
}

/** Gap kept between an annotation and the edge of the visible canvas, px. */
const LABEL_MARGIN = 8;

const SOURCE_COLOR = new THREE.Color("#c2413d");
const SINK_COLOR = new THREE.Color("#3a67b5");
const NO_DATA: Rgb = [0.42, 0.44, 0.48];

export type OverlayTheme = "light" | "dark";

/** Colours of everything drawn outside the colour scale, per background. */
const PALETTE: Record<OverlayTheme, { neutral: string; terminal: string; box: string }> = {
  dark: { neutral: "#d4d7dd", terminal: "#c9cdd4", box: "#b8bcc6" },
  light: { neutral: "#262b33", terminal: "#3b4250", box: "#6b7280" },
};

function srgb(hex: string): Rgb {
  const c = new THREE.Color(hex);
  const out = { r: 0, g: 0, b: 0 };
  c.getRGB(out, THREE.SRGBColorSpace);
  return [out.r, out.g, out.b];
}

/** A world-space annotation the figure writer can place as vector text. */
export interface OverlayAnnotation {
  /** Part frame, mm. */
  anchor: [number, number, number];
  text: string;
  kind: string;
}
const Z_AXIS = new THREE.Vector3(0, 0, 1);

/** Most filament segments that carry arrows. */
const PATH_ARROW_BUDGET = 250_000;
/** Smallest single-contact loss share that earns an annotation there. */
const CONTACT_LABEL_MIN = 0.002;
/** Arrows skip material carrying less than this share of the top of the
 *  j/J₀ bar: its direction is not information. */
const VECTOR_FLOOR = 0.03;

/** One straight stretch of a path the arrows run along, entry → exit. */
interface PathSeg {
  a: Rgb;
  b: Rgb;
  /** Entry and exit nodes and the print path, for joining neighbours; −1 for
   *  an interlayer column. */
  na: number;
  nb: number;
  path: number;
  /** Path length at the entry point, increasing along the current. */
  u0: number;
  len: number;
  /** j/J₀. */
  value: number;
}

/** Edges of the field as typed arrays, with the per-edge values every layer uses. */
class Edges {
  readonly count: number;
  readonly a: Float32Array; // start xyz
  readonly b: Float32Array; // end xyz
  readonly len: Float32Array;
  readonly current: Float32Array;
  /** j/J₀ — along the filament, or through it for a vertical drive. */
  readonly value: Float32Array;
  readonly phase: Float32Array;
  /** |cos θ| between the filament and the current axis. */
  readonly align: Float32Array;
  readonly va: Float32Array;
  readonly vb: Float32Array;
  /** Largest j/J₀ of the filaments meeting at each node. */
  readonly nodeValue: Float32Array;

  constructor(field: CondField, axis: 0 | 1 | 2, densityFactor: number) {
    const m = field.edge_current.length;
    this.count = m;
    this.a = new Float32Array(3 * m);
    this.b = new Float32Array(3 * m);
    this.len = new Float32Array(m);
    this.current = Float32Array.from(field.edge_current);
    this.value = new Float32Array(m);
    this.phase = Float32Array.from(field.edge_phase);
    this.align = new Float32Array(m);
    this.va = new Float32Array(m);
    this.vb = new Float32Array(m);
    this.nodeValue = new Float32Array(field.node_pos.length / 3);
    const P = field.node_pos;
    const V = field.node_v;
    for (let e = 0; e < m; e++) {
      const na = field.edge_nodes[2 * e];
      const nb = field.edge_nodes[2 * e + 1];
      let l2 = 0;
      for (let k = 0; k < 3; k++) {
        const pa = P[3 * na + k];
        const pb = P[3 * nb + k];
        this.a[3 * e + k] = pa;
        this.b[3 * e + k] = pb;
        l2 += (pb - pa) * (pb - pa);
      }
      const l = Math.sqrt(l2);
      const value = field.edge_load[e] * densityFactor;
      this.len[e] = l;
      this.value[e] = value;
      this.align[e] = l > 0 ? Math.abs(P[3 * nb + axis] - P[3 * na + axis]) / l : 0;
      this.va[e] = V[na] ?? Number.NaN;
      this.vb[e] = V[nb] ?? Number.NaN;
      if (value > this.nodeValue[na]) this.nodeValue[na] = value;
      if (value > this.nodeValue[nb]) this.nodeValue[nb] = value;
    }
  }
}

/**
 * Uniform grid over the edges, dilated by one cell so a lookup in the cell of
 * a point finds every edge within one cell of it.
 */
class EdgeGrid {
  private readonly cell: number;
  private readonly min: Rgb;
  private readonly nx: number;
  private readonly ny: number;
  private readonly buckets = new Map<number, number[]>();

  constructor(private readonly edges: Edges, cell: number, lo: Rgb, hi: Rgb) {
    this.cell = cell;
    this.min = [lo[0] - 2 * cell, lo[1] - 2 * cell, lo[2] - 2 * cell];
    this.nx = Math.ceil((hi[0] - this.min[0]) / cell) + 3;
    this.ny = Math.ceil((hi[1] - this.min[1]) / cell) + 3;
    const seen = new Set<number>();
    for (let e = 0; e < edges.count; e++) {
      seen.clear();
      const steps = Math.max(1, Math.ceil(edges.len[e] / (0.5 * cell)));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = edges.a[3 * e] + t * (edges.b[3 * e] - edges.a[3 * e]);
        const y = edges.a[3 * e + 1] + t * (edges.b[3 * e + 1] - edges.a[3 * e + 1]);
        const z = edges.a[3 * e + 2] + t * (edges.b[3 * e + 2] - edges.a[3 * e + 2]);
        const [cx, cy, cz] = this.index(x, y, z);
        for (let dz = -1; dz <= 1; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const key = this.key(cx + dx, cy + dy, cz + dz);
              if (seen.has(key)) continue;
              seen.add(key);
              let list = this.buckets.get(key);
              if (!list) {
                list = [];
                this.buckets.set(key, list);
              }
              list.push(e);
            }
          }
        }
      }
    }
  }

  private index(x: number, y: number, z: number): [number, number, number] {
    return [
      Math.floor((x - this.min[0]) / this.cell),
      Math.floor((y - this.min[1]) / this.cell),
      Math.floor((z - this.min[2]) / this.cell),
    ];
  }

  private key(ix: number, iy: number, iz: number): number {
    return ix + this.nx * (iy + this.ny * iz);
  }

  /** Squared distance from p to edge e, and the clamped parameter along it. */
  distance(e: number, x: number, y: number, z: number, out: { d2: number; t: number }) {
    const E = this.edges;
    const ax = E.a[3 * e], ay = E.a[3 * e + 1], az = E.a[3 * e + 2];
    const bx = E.b[3 * e] - ax, by = E.b[3 * e + 1] - ay, bz = E.b[3 * e + 2] - az;
    const l2 = bx * bx + by * by + bz * bz;
    let t = l2 > 0 ? ((x - ax) * bx + (y - ay) * by + (z - az) * bz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = ax + t * bx - x, dy = ay + t * by - y, dz = az + t * bz - z;
    out.d2 = dx * dx + dy * dy + dz * dz;
    out.t = t;
  }

  nearest(x: number, y: number, z: number, out: { d2: number; t: number }): number {
    const [cx, cy, cz] = this.index(x, y, z);
    const list = this.buckets.get(this.key(cx, cy, cz));
    if (!list) return -1;
    let best = -1;
    let bestD = Infinity;
    let bestT = 0;
    for (const e of list) {
      this.distance(e, x, y, z, out);
      if (out.d2 < bestD) {
        bestD = out.d2;
        bestT = out.t;
        best = e;
      }
    }
    out.d2 = bestD;
    out.t = bestT;
    return best;
  }
}

/** Colour table of the scale: one texel per band, or a fine ramp. */
function scaleTexture(preset: CondVizState["colormap"], levels: number): THREE.DataTexture {
  const cmap = getColormap(preset);
  const banded = levels >= 2;
  const n = banded ? Math.round(levels) : 256;
  const data = new Uint8Array(4 * n);
  for (let i = 0; i < n; i++) {
    const c = cmap(i / (n - 1));
    data[4 * i] = Math.round(c[0] * 255);
    data[4 * i + 1] = Math.round(c[1] * 255);
    data[4 * i + 2] = Math.round(c[2] * 255);
    data[4 * i + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, n, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = banded ? THREE.NearestFilter : THREE.LinearFilter;
  tex.minFilter = banded ? THREE.NearestFilter : THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const SURFACE_VERT = /* glsl */ `
  attribute float aScalar;
  varying float vScalar;
  varying float vValid;
  varying vec3 vNormalV;
  void main() {
    vScalar = max(aScalar, 0.0);
    vValid = aScalar < 0.0 ? 0.0 : 1.0;
    vNormalV = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SURFACE_FRAG = /* glsl */ `
  uniform sampler2D uLut;
  uniform float uLevels;
  uniform vec3 uNoData;
  uniform float uOpacity;
  varying float vScalar;
  varying float vValid;
  varying vec3 vNormalV;
  void main() {
    float t = clamp(vScalar, 0.0, 1.0);
    vec3 base;
    if (uLevels >= 2.0) {
      // Band k covers [k/n, (k+1)/n); one texel per band.
      float k = min(uLevels - 1.0, floor(t * uLevels));
      base = texture2D(uLut, vec2((k + 0.5) / uLevels, 0.5)).rgb;
    } else {
      base = texture2D(uLut, vec2(t * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).rgb;
    }
    if (vValid < 0.5) base = uNoData;
    // Headlight shading: enough relief to read the filaments, never a hue
    // shift, and never brighter than the colour the legend shows.  No tone
    // mapping for the same reason.
    vec3 n = normalize(vNormalV);
    if (!gl_FrontFacing) n = -n;
    float lambert = max(dot(n, normalize(vec3(-0.25, 0.35, 1.0))), 0.0);
    gl_FragColor = vec4(base * (0.58 + 0.42 * lambert), uOpacity);
    #include <colorspace_fragment>
  }
`;

const PATH_ARROW_VERT = /* glsl */ `
  uniform float uHalfWidth;
  attribute vec3 aTangent;
  attribute float aSide;
  attribute float aU;
  attribute vec3 aColor;
  varying float vU;
  varying float vSide;
  varying vec3 vColor;
  void main() {
    vU = aU;
    vSide = aSide;
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec3 t = normalize((modelViewMatrix * vec4(aTangent, 0.0)).xyz);
    // Turn the ribbon about its own axis to face the eye.
    bool ortho = projectionMatrix[3][3] == 1.0;
    vec3 toEye = ortho ? vec3(0.0, 0.0, 1.0) : normalize(-mv.xyz);
    vec3 across = cross(t, toEye);
    float len = length(across);
    across = len > 1e-4 ? across / len : vec3(1.0, 0.0, 0.0);
    mv.xyz += across * aSide * uHalfWidth;
    gl_Position = projectionMatrix * mv;
  }
`;

const PATH_ARROW_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uSpeed;
  uniform float uAnimate;
  uniform float uPeriod;
  uniform float uShaft;
  uniform float uHead;
  varying float vU;
  varying float vSide;
  varying vec3 vColor;
  void main() {
    // Where this fragment sits inside one arrow period, measured along the
    // path, so the arrow bends wherever the path does.
    float x = mod(vU - uTime * uSpeed * uAnimate * 0.8 * uPeriod, uPeriod);
    float v = abs(vSide);
    float au = max(fwidth(vU), 1e-5);
    float av = max(fwidth(vSide), 1e-5);
    float shaft = smoothstep(0.0, au, x) * (1.0 - smoothstep(uShaft - au, uShaft, x))
      * (1.0 - smoothstep(0.26 - av, 0.26 + av, v));
    // The head: full ribbon width at its base, a point at the tip.
    float t = (x - uShaft + 0.1 * uHead) / uHead;
    float hw = clamp(1.0 - t, 0.0, 1.0);
    float head = step(0.0, t) * (1.0 - smoothstep(1.0 - au / uHead, 1.0, t))
      * (1.0 - smoothstep(hw - av, hw + av, v));
    float a = max(shaft, head);
    if (a < 0.02) discard;
    gl_FragColor = vec4(vColor, a);
    #include <colorspace_fragment>
  }
`;

export class ConductionOverlay {
  readonly group = new THREE.Group();
  /** Hide the plain model while the coloured clone stands in for it. */
  hidesModel = false;

  private readonly uniforms = {
    uTime: { value: 0 },
    uSpeed: { value: 1 },
    uAnimate: { value: 0 },
    uHalfWidth: { value: 0.2 },
    uPeriod: { value: 1.6 },
    uShaft: { value: 0.7 },
    uHead: { value: 0.45 },
  };
  private labelHost: HTMLElement | null = null;
  /** Canvas width hidden under the inspector (`data-inset-left` on the host). */
  private labelInset = 0;
  private labels: Label[] = [];
  private labelSpecs: { anchor: THREE.Vector3; text: string; kind: string }[] = [];
  private readonly textures: THREE.Texture[] = [];
  private palette = PALETTE.dark;
  /** Terminal-current arrow of the last build, part frame. */
  private terminalArrow: { start: THREE.Vector3; end: THREE.Vector3 } | null = null;
  private readonly _p = new THREE.Vector3();

  constructor() {
    this.group.name = "conductionField";
    this.group.renderOrder = 5;
  }

  setLabelHost(el: HTMLElement | null) {
    if (this.labelHost === el) return;
    this.clearLabels();
    this.labelHost = el;
    this.labelInset = Number(el?.dataset.insetLeft) || 0;
    this.rebuildLabels();
  }

  /**
   * Build every layer.  `model` is the scaffold geometry on screen (part
   * frame); without it the surface layer is skipped.
   */
  build(
    field: CondField,
    model: THREE.BufferGeometry | null,
    opts: CondVizState,
    text: CondOverlayText,
    crop: { min: Rgb; max: Rgb } | null,
    scales: CondOverlayScales,
    theme: OverlayTheme = "dark",
  ) {
    this.clear();
    this.palette = PALETTE[theme];
    const neutral = srgb(this.palette.neutral);
    const axis = AXIS_INDEX[field.axis];
    const edges = new Edges(field, axis, scales.densityFactor);
    const d = field.diameter || 0.4;
    const lo = field.bbox_min as Rgb;
    const hi = field.bbox_max as Rgb;
    const cmap = getColormap(opts.colormap);
    // Glyphs carry the scale only when nothing else does: over a coloured
    // surface they would vanish into it, and in the other views the bar
    // describes a different quantity.  Otherwise they show direction alone.
    const glyphsOnScale = opts.mode === "current" && !opts.tint;
    const glyphColor = (value: number): Rgb =>
      glyphsOnScale ? bandColor(cmap, scalePosition(scales.current, value), opts.levels) : neutral;
    const floor = VECTOR_FLOOR * scales.current.max;

    this.uniforms.uSpeed.value = opts.speed;

    if (opts.tint && model) this.buildSurface(edges, model, opts, scales, d, lo, hi);
    // Animation moves the arrows, so asking for it shows them.  The
    // contact-loss view is about the contacts: no arrows over its backdrop.
    if ((opts.arrows || opts.flow) && opts.mode !== "bottlenecks") {
      this.buildPathArrows(edges, field, opts, d, floor, glyphColor);
    }
    if (opts.necks || opts.mode === "bottlenecks") this.buildContacts(field, opts, scales, d, text);
    if (opts.electrodes) this.buildElectrodes(field, axis, d, text);
    if (crop) this.buildCropBox(crop, d, text);

    this.group.traverse((o) => {
      o.frustumCulled = false;
      o.castShadow = false;
      o.receiveShadow = false;
    });
    this.rebuildLabels(opts.labels);
  }

  /** Opacity of the coloured surface and arrow speed — no rebuild needed. */
  setLook(opacity: number, speed: number) {
    this.uniforms.uSpeed.value = speed;
    const surface = this.group.getObjectByName("condSurface") as THREE.Mesh | undefined;
    const mat = surface?.material as THREE.ShaderMaterial | undefined;
    if (!mat) return;
    const o = Math.max(0.05, Math.min(1, opacity * (mat.userData.opacityScale ?? 1)));
    const transparent = o < 0.999;
    if (mat.transparent !== transparent) mat.needsUpdate = true;
    mat.transparent = transparent;
    mat.depthWrite = !transparent;
    mat.uniforms.uOpacity.value = o;
  }

  /** Advance the flowing arrows.  Their sizes are world sizes, so the zoom
   *  (`_pxPerMm`) does not enter. */
  tick(seconds: number, _pxPerMm: number) {
    this.uniforms.uTime.value = seconds;
  }

  /** Move the DOM annotations to their anchors. */
  project(camera: THREE.Camera, width: number, height: number) {
    if (this.labels.length === 0 || !this.group.visible) return;
    this.group.updateWorldMatrix(true, false);
    const hw = width / 2;
    const hh = height / 2;
    const left = this.labelInset + LABEL_MARGIN;
    const right = width - LABEL_MARGIN;
    for (const l of this.labels) {
      this._p.copy(l.anchor).applyMatrix4(this.group.matrixWorld).project(camera);
      const x = this._p.x * hw + hw;
      const y = -this._p.y * hh + hh;
      // An annotation whose anchor is off screen (or under the inspector)
      // points at nothing: hide it.
      const off = this._p.z > 1 || this._p.z < -1 || x < left || x > right || y < 0 || y > height;
      if (off) {
        if (l.shown) {
          l.el.style.visibility = "hidden";
          l.shown = false;
        }
        continue;
      }
      if (l.w <= 0) l.w = l.el.offsetWidth;
      // Slide the label back on screen; the tick keeps pointing at the anchor.
      const half = 0.5 * l.w;
      const cx = Math.max(left + half, Math.min(x, right - half));
      const tip = Math.round(Math.max(6, Math.min(l.w - 6, half + x - cx)));
      if (tip !== l.tip) {
        l.el.style.setProperty("--cond-tip", `${tip}px`);
        l.tip = tip;
      }
      l.el.style.transform = `translate(-50%, -100%) translate(${cx.toFixed(1)}px, ${y.toFixed(1)}px)`;
      if (!l.shown) {
        l.el.style.visibility = "visible";
        l.shown = true;
      }
    }
  }

  /** The annotations of the last build, for a figure to set as vector text. */
  annotations(): OverlayAnnotation[] {
    return this.labelSpecs.map((l) => ({ anchor: [l.anchor.x, l.anchor.y, l.anchor.z], text: l.text, kind: l.kind }));
  }

  /** Where the terminal-current arrow of the last build runs, part frame. */
  terminal(): { start: [number, number, number]; end: [number, number, number] } | null {
    const a = this.terminalArrow;
    return a ? { start: [a.start.x, a.start.y, a.start.z], end: [a.end.x, a.end.y, a.end.z] } : null;
  }

  dispose() {
    this.clear();
    this.labelHost = null;
  }

  // ── Layers ──────────────────────────────────────────────────────────────

  private buildSurface(
    edges: Edges,
    model: THREE.BufferGeometry,
    opts: CondVizState,
    scales: CondOverlayScales,
    d: number,
    lo: Rgb,
    hi: Rgb,
  ) {
    const position = model.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!position || edges.count === 0) return;
    const grid = new EdgeGrid(edges, Math.max(d, 0.05), lo, hi);
    const n = position.count;
    // Scale position per vertex; −1 marks a vertex with no value (floating
    // material, or no filament near it).
    const scalar = new Float32Array(n);
    const r = 0.5 * d;
    const accept = (1.35 * r) * (1.35 * r);
    const probe = { d2: 0, t: 0 };
    // The contact-loss view shows the part as a neutral backdrop.
    const neutral = opts.mode === "bottlenecks";
    let last = -1;
    const arr = position.array as ArrayLike<number>;
    for (let i = 0; i < n; i++) {
      if (neutral) {
        scalar[i] = -1;
        continue;
      }
      const x = arr[3 * i], y = arr[3 * i + 1], z = arr[3 * i + 2];
      let e = -1;
      if (last >= 0) {
        grid.distance(last, x, y, z, probe);
        if (probe.d2 <= accept && probe.t > 0.001 && probe.t < 0.999) e = last;
      }
      if (e < 0) {
        e = grid.nearest(x, y, z, probe);
        last = e;
      }
      if (e < 0) {
        scalar[i] = -1;
        continue;
      }
      switch (opts.mode) {
        case "straightness":
          scalar[i] = edges.align[e];
          break;
        case "potential": {
          const v = edges.va[e] + probe.t * (edges.vb[e] - edges.va[e]);
          scalar[i] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : -1;
          break;
        }
        default:
          scalar[i] = scalePosition(scales.current, edges.value[e]);
      }
    }

    // Share the model's buffers; only the scalar is ours.
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", position);
    const normal = model.getAttribute("normal");
    if (normal) geom.setAttribute("normal", normal);
    if (model.index) geom.setIndex(model.index);
    geom.setAttribute("aScalar", new THREE.BufferAttribute(scalar, 1));
    geom.userData.sharesModel = true;

    const lut = scaleTexture(opts.colormap, opts.levels);
    this.textures.push(lut);
    if (!geom.getAttribute("normal")) geom.computeVertexNormals();
    const opacityScale = neutral ? 0.35 : 1;
    const opacity = Math.max(0.05, Math.min(1, opts.opacity * opacityScale));
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uLut: { value: lut },
        uLevels: { value: opts.levels >= 2 ? Math.round(opts.levels) : 0 },
        uNoData: { value: new THREE.Color().setRGB(NO_DATA[0], NO_DATA[1], NO_DATA[2], THREE.SRGBColorSpace) },
        uOpacity: { value: opacity },
      },
      vertexShader: SURFACE_VERT,
      fragmentShader: SURFACE_FRAG,
      transparent: opacity < 0.999,
      depthWrite: opacity >= 0.999,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    mat.userData.opacityScale = opacityScale;
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = "condSurface";
    mesh.renderOrder = 1;
    this.group.add(mesh);
    this.hidesModel = true;
  }

  /**
   * Current arrows that follow the print path: a thin ribbon along every
   * loaded filament, turned to face the camera, with the arrows drawn into it
   * by path length — so an arrow in a U-turn bends with the filament.  With
   * `flow` they travel along the path at a steady pace.
   */
  private buildPathArrows(
    edges: Edges,
    field: CondField,
    opts: CondVizState,
    d: number,
    floor: number,
    glyphColor: (value: number) => Rgb,
  ) {
    // On an opaque part the ribbon rides on the filament's crown.
    const lift = opts.xray ? 0 : 0.62 * d;
    const segs: PathSeg[] = [];
    for (let e = 0; e < edges.count && segs.length < PATH_ARROW_BUDGET; e++) {
      const value = edges.value[e];
      const l = edges.len[e];
      if (value < floor || l < 1e-5 || edges.current[e] === 0) continue;
      const forward = edges.current[e] > 0;
      const i = 3 * e;
      const from = forward ? edges.a : edges.b;
      const to = forward ? edges.b : edges.a;
      const n0 = field.edge_nodes[2 * e];
      const n1 = field.edge_nodes[2 * e + 1];
      segs.push({
        a: [from[i], from[i + 1], from[i + 2] + lift],
        b: [to[i], to[i + 1], to[i + 2] + lift],
        na: forward ? n0 : n1,
        nb: forward ? n1 : n0,
        path: field.edge_path[e],
        // Print order forwards, or the mirrored arc length when the current
        // runs against it: either way it grows along the current and runs on
        // from one segment into the next.
        u0: forward ? edges.phase[e] : -(edges.phase[e] + l),
        len: l,
        value,
      });
    }
    // A vertical drive runs through the interlayer columns.
    if (field.axis === "z") {
      const P = field.node_pos;
      for (let j = 0; j < field.junction_current.length && segs.length < PATH_ARROW_BUDGET; j++) {
        const na = field.junction_nodes[2 * j];
        const nb = field.junction_nodes[2 * j + 1];
        const dz = P[3 * nb + 2] - P[3 * na + 2];
        const share = field.junction_current[j];
        const value = Math.max(edges.nodeValue[na], edges.nodeValue[nb]);
        if (Math.abs(dz) < 1e-4 || share === 0 || value < floor) continue;
        // Entry is the node the current leaves: a when it runs a → b.
        const from = share > 0 ? na : nb;
        const to = from === na ? nb : na;
        const rising = P[3 * to + 2] > P[3 * from + 2];
        segs.push({
          a: [P[3 * from], P[3 * from + 1], P[3 * from + 2]],
          b: [P[3 * to], P[3 * to + 1], P[3 * to + 2]],
          na: -1,
          nb: -1,
          path: -1,
          // Height is a path length that runs on from one floor to the next.
          u0: rising ? P[3 * from + 2] : -P[3 * from + 2],
          len: Math.abs(dz),
          value,
        });
      }
    }
    if (segs.length === 0) return;

    const n = segs.length;
    // Segment directions, then one shared direction at every joint where a
    // path runs on through a node: the two quads meet edge to edge instead of
    // overlapping on the outside of a bend and gapping on the inside, which
    // is what turns an arrow in a U-turn into a saw.
    const dir = new Float32Array(3 * n);
    const startsAt = new Map<number, number[]>();
    const endsAt = new Map<number, number[]>();
    segs.forEach((sg, k) => {
      const tx = sg.b[0] - sg.a[0];
      const ty = sg.b[1] - sg.a[1];
      const tz = sg.b[2] - sg.a[2];
      const tl = Math.hypot(tx, ty, tz) || 1;
      dir[3 * k] = tx / tl;
      dir[3 * k + 1] = ty / tl;
      dir[3 * k + 2] = tz / tl;
      if (sg.path < 0) return;
      const push = (m: Map<number, number[]>, key: number) => {
        const list = m.get(key);
        if (list) list.push(k);
        else m.set(key, [k]);
      };
      push(startsAt, sg.na);
      push(endsAt, sg.nb);
    });
    /** The one segment of the same path that continues through `node`. */
    const neighbour = (m: Map<number, number[]>, node: number, k: number): number => {
      const list = m.get(node);
      if (!list) return -1;
      let found = -1;
      for (const j of list) {
        if (j === k || segs[j].path !== segs[k].path) continue;
        if (found >= 0) return -1;
        found = j;
      }
      return found;
    };
    const joint = (k: number, j: number, out: Float32Array, at: number) => {
      let x = dir[3 * k];
      let y = dir[3 * k + 1];
      let z = dir[3 * k + 2];
      if (j >= 0) {
        x += dir[3 * j];
        y += dir[3 * j + 1];
        z += dir[3 * j + 2];
        const l = Math.hypot(x, y, z);
        // Opposite directions (a reversal) have no bisector: keep our own.
        if (l < 1e-3) {
          x = dir[3 * k];
          y = dir[3 * k + 1];
          z = dir[3 * k + 2];
        } else {
          x /= l;
          y /= l;
          z /= l;
        }
      }
      out[at] = x;
      out[at + 1] = y;
      out[at + 2] = z;
    };
    const pos = new Float32Array(12 * n);
    const tan = new Float32Array(12 * n);
    const side = new Float32Array(4 * n);
    const u = new Float32Array(4 * n);
    const col = new Float32Array(12 * n);
    const index = new Uint32Array(6 * n);
    const c = new THREE.Color();
    segs.forEach((sg, k) => {
      const before = sg.path < 0 ? -1 : neighbour(endsAt, sg.na, k);
      const after = sg.path < 0 ? -1 : neighbour(startsAt, sg.nb, k);
      const rgb = glyphColor(sg.value);
      c.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
      for (let v = 0; v < 4; v++) {
        const end = v >= 2 ? sg.b : sg.a;
        const o = 4 * k + v;
        pos.set(end, 3 * o);
        joint(k, v >= 2 ? after : before, tan, 3 * o);
        side[o] = v % 2 === 0 ? -1 : 1;
        u[o] = v >= 2 ? sg.u0 + sg.len : sg.u0;
        col[3 * o] = c.r;
        col[3 * o + 1] = c.g;
        col[3 * o + 2] = c.b;
      }
      const b = 4 * k;
      index.set([b, b + 1, b + 2, b + 1, b + 3, b + 2], 6 * k);
    });
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geom.setAttribute("aTangent", new THREE.BufferAttribute(tan, 3));
    geom.setAttribute("aSide", new THREE.BufferAttribute(side, 1));
    geom.setAttribute("aU", new THREE.BufferAttribute(u, 1));
    geom.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
    geom.setIndex(new THREE.BufferAttribute(index, 1));

    this.uniforms.uAnimate.value = opts.flow ? 1 : 0;
    this.uniforms.uHalfWidth.value = 0.42 * d;
    this.uniforms.uPeriod.value = 4 * d;
    this.uniforms.uShaft.value = 1.7 * d;
    this.uniforms.uHead.value = 1.1 * d;
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: PATH_ARROW_VERT,
      fragmentShader: PATH_ARROW_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: !opts.xray,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = "condArrows";
    mesh.renderOrder = 11;
    this.group.add(mesh);
  }

  private buildContacts(field: CondField, opts: CondVizState, scales: CondOverlayScales, d: number, text: CondOverlayText) {
    const focus = opts.mode === "bottlenecks";
    const shown = markedContacts(field, focus, scales.contacts.min);
    if (shown.length === 0) return;

    const cmap = getColormap(opts.colormap);
    const sphere = new THREE.SphereGeometry(1, 16, 10);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, depthTest: false, transparent: true, opacity: 0.95 });
    const mesh = new THREE.InstancedMesh(sphere, mat, shown.length);
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const at = new THREE.Vector3();
    const color = new THREE.Color();
    const rad = (focus ? 0.24 : 0.3) * d;
    shown.forEach((j, i) => {
      at.set(field.junction_pos[3 * j], field.junction_pos[3 * j + 1], field.junction_pos[3 * j + 2]);
      s.set(rad, rad, rad);
      m4.compose(at, q, s);
      mesh.setMatrixAt(i, m4);
      if (focus) {
        const c = bandColor(cmap, scalePosition(scales.contacts, field.junction_loss[j]), effectiveLevels("bottlenecks", opts.levels));
        color.setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
      } else {
        color.set(this.palette.neutral);
      }
      mesh.setColorAt(i, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.renderOrder = 20;
    mesh.name = "condContacts";
    this.group.add(mesh);

    // Annotate the largest few — only where a single contact matters.
    for (const j of shown.slice(0, 3)) {
      const loss = field.junction_loss[j];
      if (!focus && loss < CONTACT_LABEL_MIN) break;
      // Below a hundredth of a percent the digits carry no information.
      const pct = loss < 1e-4 ? "<0.01" : (100 * loss).toFixed(loss < 0.01 ? 2 : 1);
      const eq = (field.junction_eq_len[j] ?? 0).toFixed(2);
      this.labelSpecs.push({
        anchor: new THREE.Vector3(field.junction_pos[3 * j], field.junction_pos[3 * j + 1], field.junction_pos[3 * j + 2] + 0.9 * d),
        text: text.neck(pct, eq),
        kind: "neck",
      });
    }
  }

  private buildElectrodes(field: CondField, axis: 0 | 1 | 2, d: number, text: CondOverlayText) {
    const lo = field.bbox_min;
    const hi = field.bbox_max;
    const r = 0.5 * d;
    const others = ([0, 1, 2] as const).filter((k) => k !== axis);
    const size = others.map((k) => hi[k] - lo[k] + d);
    const centre = [0.5 * (lo[0] + hi[0]), 0.5 * (lo[1] + hi[1]), 0.5 * (lo[2] + hi[2])];
    const sign = field.sink_coord >= field.source_coord ? 1 : -1;

    const plate = (coord: number, color: THREE.Color, outward: number) => {
      const geom = new THREE.PlaneGeometry(size[0], size[1]);
      // Plane is authored in XY with its normal on +Z; rotate that normal onto the axis.
      const basis = new THREE.Matrix4();
      const ex = new THREE.Vector3().setComponent(others[0], 1);
      const ey = new THREE.Vector3().setComponent(others[1], 1);
      const ez = new THREE.Vector3().setComponent(axis, 1);
      basis.makeBasis(ex, ey, ez);
      geom.applyMatrix4(basis);
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.12,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(geom, mat);
      const p = new THREE.Vector3(centre[0], centre[1], centre[2]);
      p.setComponent(axis, coord + outward * (r + 0.02 * d));
      mesh.position.copy(p);
      mesh.renderOrder = 4;
      this.group.add(mesh);
      const line = new THREE.LineSegments(
        new THREE.EdgesGeometry(geom),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }),
      );
      line.position.copy(p);
      this.group.add(line);
      return p;
    };
    const src = plate(field.source_coord, SOURCE_COLOR, -sign);
    const snk = plate(field.sink_coord, SINK_COLOR, sign);

    // The terminal current runs beside the part, parallel to the axis.
    const span = Math.abs(field.sink_coord - field.source_coord) + d;
    const side = others[0] === 2 ? others[1] : others[0];
    const offset = 0.12 * Math.max(span, size[0], size[1]) + 2 * d;
    const start = src.clone();
    const end = snk.clone();
    for (const p of [start, end]) {
      p.setComponent(side, lo[side] - offset);
      if (axis !== 2) p.setComponent(2, centre[2]);
    }
    if (axis === 2) {
      // A stack is short next to its footprint: lengthen the arrow so it
      // reads, centred on the mid-height of the part.
      const want = Math.max(span * 1.6, 0.35 * Math.max(size[0], size[1]));
      const mid = 0.5 * (start.z + end.z);
      const dirz = Math.sign(end.z - start.z) || 1;
      start.setComponent(2, mid - 0.5 * want * dirz);
      end.setComponent(2, mid + 0.5 * want * dirz);
    }
    const along = end.clone().sub(start);
    const length = along.length();
    const dirv = along.clone().normalize();
    const radius = Math.max(0.05 * d, 0.006 * length);
    const arrow = new THREE.Mesh(
      unitArrowGeometry(Math.min(0.2, (9 * radius) / Math.max(length, 1e-6))),
      new THREE.MeshBasicMaterial({ color: this.palette.terminal, toneMapped: false }),
    );
    arrow.userData.sharedGeometry = true;
    arrow.scale.set(radius, radius, length);
    arrow.position.copy(start);
    arrow.quaternion.setFromUnitVectors(Z_AXIS, dirv);
    arrow.name = "condTerminalCurrent";
    this.group.add(arrow);
    this.terminalArrow = { start: start.clone(), end: end.clone() };

    const lift = (p: THREE.Vector3) => {
      const q = p.clone();
      if (axis === 2) {
        // Planes lie flat: name them at their far corner, clear of the part.
        q.setComponent(others[0], hi[others[0]] + 0.5 * d);
        q.setComponent(others[1], hi[others[1]] + 0.5 * d);
      } else {
        q.setComponent(2, hi[2] + 2.2 * d);
      }
      return q;
    };
    this.labelSpecs.push({ anchor: lift(src), text: text.source, kind: "source" });
    this.labelSpecs.push({ anchor: lift(snk), text: text.sink, kind: "sink" });
    const mid = start.clone().lerp(end, 0.5);
    mid.setComponent(2, mid.z + 4 * radius);
    this.labelSpecs.push({ anchor: mid, text: text.current, kind: "current" });
  }

  private buildCropBox(crop: { min: Rgb; max: Rgb }, d: number, text: CondOverlayText) {
    const size = new THREE.Vector3(
      Math.max(d, crop.max[0] - crop.min[0]),
      Math.max(d, crop.max[1] - crop.min[1]),
      Math.max(d, crop.max[2] - crop.min[2] + d),
    );
    const geom = new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z));
    const line = new THREE.LineSegments(
      geom,
      new THREE.LineDashedMaterial({ color: this.palette.box, dashSize: 2 * d, gapSize: d, transparent: true, opacity: 0.9 }),
    );
    line.computeLineDistances();
    line.position.set(
      0.5 * (crop.min[0] + crop.max[0]),
      0.5 * (crop.min[1] + crop.max[1]),
      0.5 * (crop.min[2] + crop.max[2]),
    );
    this.group.add(line);
    this.labelSpecs.push({
      anchor: new THREE.Vector3(crop.max[0], crop.max[1], crop.max[2] + d),
      text: text.cropped,
      kind: "info",
    });
  }

  // ── Labels ──────────────────────────────────────────────────────────────

  private labelsOn = true;

  private rebuildLabels(on: boolean = this.labelsOn) {
    this.labelsOn = on;
    this.clearLabels();
    if (!this.labelHost || !on) return;
    for (const spec of this.labelSpecs) {
      const el = document.createElement("div");
      el.className = `cond-label cond-label-${spec.kind}`;
      appendMath(el, spec.text);
      // Hidden until the first projection has placed it.
      el.style.visibility = "hidden";
      this.labelHost.appendChild(el);
      this.labels.push({ el, anchor: spec.anchor, w: 0, tip: -1, shown: false });
    }
  }

  private clearLabels() {
    for (const l of this.labels) l.el.remove();
    this.labels = [];
  }

  private clear() {
    this.clearLabels();
    this.labelSpecs = [];
    this.terminalArrow = null;
    this.hidesModel = false;
    const drop: THREE.Object3D[] = [...this.group.children];
    for (const child of drop) {
      this.group.remove(child);
      child.traverse((o) => {
        const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        // A surface mesh borrows the model's buffers and the arrows share a
        // cached unit glyph: disposing either would delete GPU data still in use.
        if (g && !g.userData.sharesModel && !o.userData.sharedGeometry) g.dispose();
        const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
        else m?.dispose();
        if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
      });
    }
    for (const tex of this.textures.splice(0)) tex.dispose();
  }
}
