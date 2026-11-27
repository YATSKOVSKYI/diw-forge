// Conduction advisor — IPC mirror of `scaffold_gen::conduction` plus the few
// pure helpers the panel and the viewport share.
//
// The model lives in Rust (see crates/scaffold-gen/src/conduction/mod.rs):
//
//   σ_eff / σ_s = φ · S · Ψ        S = U / τ²       Ψ = K_f · β
//
// φ volume fraction · S path-shape factor · Ψ interlayer coupling factor; the
// product equals the solved conductivity exactly (an identity, not a fit).

import { invoke } from "@tauri-apps/api/core";
import { getColormap, type Rgb } from "@/lib/ansysViz";
import type { ColormapPreset, ElectrodeAxis, ParseResult, PShapeScaffoldParams, ScaffoldPattern } from "@/lib/types";

export type CurrentAxis = ElectrodeAxis;

export interface CondFactors {
  sigma_ratio: number;
  density: number;
  utilization: number;
  tortuosity: number;
  straightness: number;
  fusion: number;
  junction: number;
  interlayer: number;
  efficiency: number;
}

export interface CondGeometry {
  diameter: number;
  length: number;
  face_area: number;
  solid_volume: number;
  active_volume: number;
  swept_volume: number;
  bbox_min: [number, number, number];
  bbox_max: [number, number, number];
  levels: number;
  level_spacing: number;
  overlap_ratio: number;
  path_length: number;
}

export interface CondJunctions {
  count: number;
  crossings: number;
  parallel: number;
  merged: number;
  density: number;
  crossing_footprint: number;
  neck_ratio: number;
  equivalent_length: number;
  hops: number;
  loss_share: number;
}

export interface CondRobustness {
  parallel_paths: number;
  path_density: number;
  junction_sensitivity: number | null;
  dead_fraction: number;
  hot_fraction: number;
  peak_junction_share: number;
}

export interface CondStatus {
  connected: boolean;
  reason: string | null;
  floating_fraction: number;
  cropped: boolean;
  crop_min: [number, number, number];
  crop_max: [number, number, number];
  nodes: number;
  edges: number;
  iterations: number;
  residual: number;
  converged: boolean;
  balance_error: number;
  elapsed_ms: number;
}

/** Flat arrays straight off the IPC; wrap them in typed arrays before use. */
export interface CondField {
  node_pos: number[];
  node_v: (number | null)[];
  edge_nodes: number[];
  edge_current: number[];
  edge_load: number[];
  edge_phase: number[];
  edge_path: number[];
  junction_pos: number[];
  /** Bead nodes each junction joins, `[a, b, …]`. */
  junction_nodes: number[];
  /** Current along `a → b` as a share of the total (signed). */
  junction_current: number[];
  junction_loss: number[];
  junction_eq_len: number[];
  junction_kind: number[];
  source_coord: number;
  sink_coord: number;
  axis: CurrentAxis;
  source_at_max: boolean;
  bbox_min: [number, number, number];
  bbox_max: [number, number, number];
  diameter: number;
  j_ref: number;
}

export interface ConductionReport {
  axis: CurrentAxis;
  factors: CondFactors;
  conductance: number;
  geometry: CondGeometry;
  junctions: CondJunctions;
  robustness: CondRobustness;
  status: CondStatus;
  field: CondField | null;
}

/** A partial scaffold parameter set, applied verbatim by `setScaffold`. */
export type CondPatch = Partial<Pick<PShapeScaffoldParams,
  | "pattern" | "layer_spacing" | "filament_spacing" | "u_shape_width"
  | "diamond_angle_1" | "diamond_angle_2"
  | "honeycomb_wall_length" | "honeycomb_cell_angle"
  | "honeycomb_bond_layers" | "honeycomb_rotate_90"
  | "alternate_layer_rotation" | "edge_fit" | "electrode_axis"
>>;

export type CondPrinciple = "density" | "straightness" | "interlayer" | "setup";

export interface CondSuggestion {
  id: string;
  principle: CondPrinciple;
  patch: CondPatch;
  from: number;
  to: number;
  factors: CondFactors;
  gain: number;
  density_change: number;
  warnings: string[];
  critical: boolean;
}

export interface CondTopology {
  pattern: ScaffoldPattern;
  patch: CondPatch;
  factors: CondFactors;
  connected: boolean;
  current: boolean;
  best: boolean;
  note: string;
}

export interface AdvisorReport {
  base: ConductionReport;
  anisotropy: [number, number, number];
  suggestions: CondSuggestion[];
  topologies: CondTopology[];
  elapsed_ms: number;
  valid: boolean;
  error: string | null;
}

export function adviseConduction(params: PShapeScaffoldParams, axis: CurrentAxis): Promise<AdvisorReport> {
  return invoke<AdvisorReport>("conduction_advise", {
    params,
    options: { axis, suggestions: true, topologies: true },
  });
}

export function analyzeConductionField(
  parsed: ParseResult,
  diameter: number,
  axis: CurrentAxis,
  sourceAtMax: boolean,
): Promise<ConductionReport> {
  return invoke<ConductionReport>("conduction_field", {
    parsed,
    request: { diameter, axis, source_at_max: sourceAtMax },
  });
}

// ── Field display settings ──────────────────────────────────────────────────

/** Which scalar the field display paints the scaffold with. */
export type CondVizMode = "current" | "straightness" | "bottlenecks" | "potential";

/** Bumped when a default changes meaning; older saved settings drop the
 *  fields listed in `mergeCondViz`. */
export const COND_VIZ_VERSION = 4;

export interface CondVizState {
  version: number;
  /** Master switch of the whole analysis in the Build tab. */
  advisor: boolean;
  /** Master switch for the field display. */
  enabled: boolean;
  mode: CondVizMode;
  /** Arrows move along the flow lines. */
  flow: boolean;
  /** Current arrows inside the filaments. */
  arrows: boolean;
  /** Electrode planes and the terminal-current arrow. */
  electrodes: boolean;
  /** Markers on the interlayer contacts with the largest losses. */
  necks: boolean;
  /** Annotations in the viewport. */
  labels: boolean;
  /** Draw the arrows over the part instead of inside it. */
  xray: boolean;
  /** Colour the part with the chosen scalar (plain otherwise). */
  tint: boolean;
  colormap: ColormapPreset;
  /** Colour bands across the scale; 0 = continuous. */
  levels: number;
  /** Opacity of the part; below 1 the arrows inside show through. */
  opacity: number;
  /** Tracer speed multiplier. */
  speed: number;
  /** Swap the electrode polarity. */
  flip: boolean;
  /** Colour bar in the viewport. */
  legend: boolean;
  /** View of the conduction figure in the Figures tab. */
  figView: "iso" | "top" | "front";
  /** Result line (σ_eff/σ_s, axis) under the figure's colour bar. */
  figCaption: boolean;
  /** Arrow spacing in filament diameters; a figure sets it sparser than the viewport. */
  arrowSpacing?: number;
}

export const DEFAULT_COND_VIZ: CondVizState = {
  version: COND_VIZ_VERSION,
  advisor: true,
  enabled: false,
  mode: "current",
  flow: true,
  arrows: true,
  electrodes: true,
  necks: true,
  labels: true,
  xray: false,
  tint: false,
  colormap: "load",
  levels: 10,
  opacity: 0.3,
  speed: 1,
  flip: false,
  legend: true,
  figView: "iso",
  figCaption: true,
};

/** Saved settings over the defaults; older settings keep only the choices
 *  whose meaning did not change since they were saved (version 3 put the
 *  arrows inside a translucent part, so the look is reset). */
export function mergeCondViz(saved: Partial<CondVizState> | undefined): CondVizState {
  if (!saved) return { ...DEFAULT_COND_VIZ };
  const version = saved.version ?? 1;
  if (version < 2) {
    const { enabled, mode, electrodes, labels, flip } = saved;
    return { ...DEFAULT_COND_VIZ, ...stripUndefined({ enabled, mode, electrodes, labels, flip }) };
  }
  if (version < 3) {
    const { flow: _f, arrows: _a, tint: _t, opacity: _o, speed: _s, xray: _x, colormap: _c, ...kept } = saved;
    return { ...DEFAULT_COND_VIZ, ...stripUndefined(kept), version: COND_VIZ_VERSION };
  }
  if (version < COND_VIZ_VERSION) {
    // v4: the current view gets its own filament-load scale.
    const { colormap: _c, ...kept } = saved;
    return { ...DEFAULT_COND_VIZ, ...stripUndefined(kept), version: COND_VIZ_VERSION };
  }
  return { ...DEFAULT_COND_VIZ, ...saved, version: COND_VIZ_VERSION };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ── Scales ──────────────────────────────────────────────────────────────────

/**
 * Current density of the ideal reference structure, J₀ = I / (φ·A): straight
 * filaments parallel to the current with the same volume fraction.  The field
 * payload carries |j| over the power-weighted mean j̄; this is the factor that
 * turns those numbers into j / J₀.
 */
export function idealDensityFactor(report: ConductionReport): number {
  const f = report.field;
  if (!f) return 1;
  const area = report.factors.density * report.geometry.face_area;
  const j0 = area > 0 ? report.conductance / area : 0;
  return j0 > 0 && f.j_ref > 0 ? f.j_ref / j0 : 1;
}

/** A value range for the colour bar. */
export interface CondScale {
  min: number;
  max: number;
  log: boolean;
  /** Largest value in the data (the bar may be clipped below it). */
  peak: number;
}

/** Smallest of 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10ᵏ not below `v`. */
export function niceCeil(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const k = Math.floor(Math.log10(v));
  const base = 10 ** k;
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (m * base >= v * (1 - 1e-9)) return m * base;
  }
  return 10 * base;
}

const scaleCache = new WeakMap<ConductionReport, Map<string, CondScale>>();

/**
 * Range of the displayed scalar.  j/J₀ runs from 0 to a round number just
 * above its length-weighted 99th percentile, so a few crowded contacts do not
 * flatten the rest of the picture; the contact losses span three decades
 * below the worst contact.
 */
/** Below this j/J₀ a filament counts as carrying no current (dead material). */
export const LOAD_DEAD = 0.05;

/** The filament-load scale is for the current view only; elsewhere it falls back to Spectrum. */
export function effectiveColormap(mode: CondVizMode, colormap: ColormapPreset): ColormapPreset {
  return colormap === "load" && mode !== "current" ? "rainbow" : colormap;
}

/** True when the current view is drawn as filament load (fixed 0…2, dead material plain). */
export function isLoadView(mode: CondVizMode, colormap: ColormapPreset): boolean {
  return mode === "current" && colormap === "load";
}

export function fieldScale(report: ConductionReport, mode: CondVizMode, colormap?: ColormapPreset): CondScale {
  let perReport = scaleCache.get(report);
  if (!perReport) {
    perReport = new Map();
    scaleCache.set(report, perReport);
  }
  const load = isLoadView(mode, colormap ?? "rainbow");
  const key = load ? "current:load" : mode;
  const hit = perReport.get(key);
  if (hit) return hit;
  const field = report.field;
  let scale: CondScale = { min: 0, max: 1, log: false, peak: 1 };
  if (field && mode === "current") {
    const k = idealDensityFactor(report);
    const m = field.edge_load.length;
    const vals: { v: number; w: number }[] = new Array(m);
    let total = 0;
    let peak = 0;
    const P = field.node_pos;
    for (let e = 0; e < m; e++) {
      const a = field.edge_nodes[2 * e];
      const b = field.edge_nodes[2 * e + 1];
      const w = Math.hypot(P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]);
      const v = field.edge_load[e] * k;
      vals[e] = { v, w };
      total += w;
      if (v > peak) peak = v;
    }
    vals.sort((x, y) => x.v - y.v);
    let acc = 0;
    let p99 = peak;
    for (const { v, w } of vals) {
      acc += w;
      if (acc >= 0.99 * total) {
        p99 = v;
        break;
      }
    }
    // The load view is centred on an even share: a fixed 0…2 bar puts 1 in the
    // middle and makes lattices comparable; values above 2 are clipped and the
    // peak is reported under the bar.
    scale = { min: 0, max: load ? 2 : niceCeil(Math.max(p99, 1e-6)), log: false, peak };
  } else if (field && mode === "bottlenecks") {
    let peak = 0;
    for (const l of field.junction_loss) if (l > peak) peak = l;
    const top = peak > 0 ? 10 ** Math.ceil(Math.log10(peak)) : 1e-2;
    scale = { min: top / 1000, max: top, log: true, peak };
  }
  perReport.set(key, scale);
  return scale;
}

/**
 * Bands actually used for a view.  The contact-loss bar spans three decades,
 * so a banded one gets three bands per decade and every decade falls on a
 * band edge.
 */
export function effectiveLevels(mode: CondVizMode, levels: number): number {
  if (levels < 2) return 0;
  return mode === "bottlenecks" ? 9 : Math.round(levels);
}

/** Outside the contact-loss view, contacts are marked only when all of them
 *  together dissipate at least this share of the power. */
export const CONTACTS_WORTH = 0.01;
/** …and then only those dissipating more than this multiple of the mean. */
export const CONTACT_EXCESS = 2.5;

const markCache = new WeakMap<CondField, Map<string, number[]>>();

/**
 * Contacts the display marks, largest loss first.  The contact-loss view marks
 * every contact on its bar; the other views only the few that dissipate well
 * above the mean — the overlay and the legend share this one choice.
 */
export function markedContacts(field: CondField, focus: boolean, barMin: number): number[] {
  let perField = markCache.get(field);
  if (!perField) {
    perField = new Map();
    markCache.set(field, perField);
  }
  const key = `${focus}:${barMin}`;
  const hit = perField.get(key);
  if (hit) return hit;
  const loss = field.junction_loss;
  const idx: number[] = [];
  let total = 0;
  for (let i = 0; i < loss.length; i++) {
    if (loss[i] > 0) {
      idx.push(i);
      total += loss[i];
    }
  }
  idx.sort((a, b) => loss[b] - loss[a]);
  let out: number[];
  if (focus) {
    out = idx.filter((i) => loss[i] >= barMin).slice(0, 4000);
  } else if (total < CONTACTS_WORTH || idx.length === 0) {
    out = [];
  } else {
    const mean = total / idx.length;
    out = idx.filter((i) => loss[i] > CONTACT_EXCESS * mean).slice(0, 60);
  }
  perField.set(key, out);
  return out;
}

/** Position of `v` on the bar, 0 … 1. */
export function scalePosition(scale: CondScale, v: number): number {
  if (scale.log) {
    if (!(v > 0)) return 0;
    const t = (Math.log10(v) - Math.log10(scale.min)) / (Math.log10(scale.max) - Math.log10(scale.min));
    return Math.min(1, Math.max(0, t));
  }
  const span = scale.max - scale.min;
  return span > 0 ? Math.min(1, Math.max(0, (v - scale.min) / span)) : 0;
}

/**
 * Colour of bar position `t`.  With `levels ≥ 2` the bar is split into equal
 * bands, band k covering [k/n, (k+1)/n) and painted with the colormap at
 * k/(n−1) — so the band edges are round values of the scalar and the first and
 * last bands carry the two ends of the map.
 */
export function bandColor(cmap: (t: number) => Rgb, t: number, levels: number): Rgb {
  if (levels >= 2) {
    const n = Math.round(levels);
    const k = Math.min(n - 1, Math.max(0, Math.floor(t * n)));
    return cmap(k / (n - 1));
  }
  return cmap(Math.min(1, Math.max(0, t)));
}

/** CSS gradient of the bar, bottom (min) to top (max). */
export function scaleGradientCss(preset: ColormapPreset, levels: number): string {
  const cmap = getColormap(preset);
  const css = (c: Rgb) => `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;
  const parts: string[] = [];
  if (levels >= 2) {
    const n = Math.round(levels);
    for (let k = 0; k < n; k++) {
      const c = css(cmap(k / (n - 1)));
      parts.push(`${c} ${((100 * k) / n).toFixed(3)}%`, `${c} ${((100 * (k + 1)) / n).toFixed(3)}%`);
    }
  } else {
    for (let i = 0; i <= 16; i++) parts.push(`${css(cmap(i / 16))} ${((100 * i) / 16).toFixed(2)}%`);
  }
  return `linear-gradient(to top, ${parts.join(", ")})`;
}

/**
 * Labelled values on the bar (`pos` 0 = bottom).  A banded linear bar is
 * labelled at its band edges — the only values a reader can locate on it; a
 * log bar at its decades.
 */
export function scaleTicks(scale: CondScale, levels: number): { value: number; pos: number }[] {
  if (scale.log) {
    const lo = Math.round(Math.log10(scale.min));
    const hi = Math.round(Math.log10(scale.max));
    const out: { value: number; pos: number }[] = [];
    for (let e = lo; e <= hi; e++) out.push({ value: 10 ** e, pos: (e - lo) / Math.max(1, hi - lo) });
    return out;
  }
  const n = levels >= 2 ? Math.round(levels) : 5;
  // More than about ten labels do not fit the bar: label every other edge.
  const stride = n > 10 ? 2 : 1;
  const out: { value: number; pos: number }[] = [];
  for (let k = 0; k <= n; k += stride) {
    out.push({ value: scale.min + ((scale.max - scale.min) * k) / n, pos: k / n });
  }
  if (out[out.length - 1].pos < 1) out.push({ value: scale.max, pos: 1 });
  return out;
}

// ── Number formatting ───────────────────────────────────────────────────────

/** `v` to `digits` significant figures, with a true minus sign. */
export function fmtSig(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  let s = a !== 0 && (a < 1e-3 || a >= 1e5) ? v.toExponential(digits - 1) : v.toPrecision(digits);
  // Exponent form as a power of ten: 1.88e+3 → 1.88·10³.
  const m = /^(-?[\d.]+)e([+-]\d+)$/.exec(s);
  if (m) s = `${m[1]}·10${superscript(Number(m[2]))}`;
  return s.replace("-", "−");
}

/** A share as a percentage, e.g. 0.0123 → "1.2 %". */
export function fmtPct(v: number, decimals = 1): string {
  if (!Number.isFinite(v)) return "—";
  return `${(100 * v).toFixed(decimals).replace("-", "−")} %`;
}

/** A signed relative change, e.g. 0.23 → "+23 %". */
export function fmtChange(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const pct = 100 * v;
  const body = Math.abs(pct) < 10 ? Math.abs(pct).toFixed(1) : Math.abs(pct).toFixed(0);
  return `${pct >= 0 ? "+" : "−"}${body} %`;
}

/** Decimals that print every tick of a linear bar exactly and alike. */
export function tickDecimals(scale: CondScale, levels: number): number {
  const n = levels >= 2 ? Math.round(levels) : 5;
  const step = (scale.max - scale.min) / n;
  for (let d = 0; d < 5; d++) {
    const k = step * 10 ** d;
    if (Math.abs(k - Math.round(k)) < 1e-6 * Math.max(1, k)) return d;
  }
  return 4;
}

/** Tick label: fixed decimals on a linear bar, powers of ten on a log bar. */
export function fmtTick(v: number, log: boolean, decimals = 2): string {
  if (log) {
    const e = Math.round(Math.log10(v));
    return `10${superscript(e)}`;
  }
  return v.toFixed(decimals).replace("-", "−");
}

const SUPERSCRIPT: Record<string, string> = {
  "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
};

function superscript(n: number): string {
  return String(n).split("").map((c) => SUPERSCRIPT[c] ?? c).join("");
}

export const AXIS_INDEX: Record<CurrentAxis, 0 | 1 | 2> = { x: 0, y: 1, z: 2 };
