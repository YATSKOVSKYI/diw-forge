// Publication figures for a solved field: where the section was taken, what the
// current does inside it, and what the colours mean.
//
// The parts of a figure that carry data — the section outline, the arrows, the
// legend — are drawn as **vector** SVG here rather than captured as pixels. Two
// reasons. A journal figure gets scaled, and an arrow field that was rasterised
// at the wrong size turns into mush. And a reader who wants to check a number
// can select the text in the legend.
//
// Only the 3-D panel is a raster, because it is a rendering of the model and
// there is nothing to select in it. The cut plane drawn on top of that panel is
// vector again, using the projection the renderer hands back, so the plane and
// its label stay crisp and editable.
//
// Everything in this module works in **grid coordinates** — the (u, v) indices
// of the slice — and is mapped to page points at the last moment. That keeps
// the arrow geometry independent of how large the panel ends up.

import type { GlyphData, SliceData, SliceMeta } from "./ansysGrid";
import { getColormap } from "./ansysViz";
import type { ColormapPreset } from "./types";

export type Vec3 = [number, number, number];
export interface Rect { x: number; y: number; w: number; h: number }

const SERIF = "Times New Roman, Times, serif";
const INK = "#1c2530";

const f = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "0");

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);
}

// ─────────────────────────────── colour scale ────────────────────────────────

/** Ramps a figure may be drawn in.
 *
 *  The first four are the figure's own. The rest are the viewport's colormaps,
 *  named identically to `ColormapPreset`, so that a figure can be made to be
 *  the same picture as the view rather than merely a similar one — the whole
 *  point of the "match the view" action is that the two are not allowed to
 *  disagree about what a colour means. */
export type RampName =
  | "solver" | "viridis" | "inferno" | "grey"
  | ColormapPreset;

/** Anchor colours, low value first. */
const RAMPS: Partial<Record<RampName, string[]>> = {
  // The banded spectrum solvers have used since the 1980s. It is not
  // perceptually uniform and it is not colour-blind safe, but it is what a
  // reviewer comparing against an Ansys screenshot expects to see.
  solver: [
    "#0a1a4a", "#10328c", "#1a5cd0", "#2f8fe0", "#46c8e0",
    "#2fa855", "#6fc040", "#b8d130", "#f0e020", "#f08a20", "#e02020",
  ],
  // Perceptually uniform: equal steps in the data are equal steps to the eye,
  // and it survives being printed in greyscale.
  viridis: [
    "#440154", "#472d7b", "#3b528b", "#2c728e", "#21918c",
    "#28ae80", "#5ec962", "#addc30", "#fde725",
  ],
  inferno: [
    "#000004", "#1b0c41", "#4a0c6b", "#781c6d", "#a52c60",
    "#cf4446", "#ed6925", "#fb9b06", "#f7d13d", "#fcffa4",
  ],
  grey: ["#111111", "#3a3a3a", "#666666", "#949494", "#c4c4c4", "#f2f2f2"],
};

/** Sample one of the viewport's colormaps into the anchor list a ramp is.
 *
 *  33 stops: fine enough that the piecewise-linear interpolation between them
 *  is indistinguishable from the function, coarse enough to stay readable in
 *  the exported SVG's gradient. */
function fromPreset(preset: ColormapPreset): string[] {
  const cmap = getColormap(preset);
  return Array.from({ length: 33 }, (_, i) => {
    const [r, g, b] = cmap(i / 32);
    const h = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0");
    return `#${h(r)}${h(g)}${h(b)}`;
  });
}

for (const preset of ["rainbow", "viridis", "plasma", "coolwarm", "jet", "turbo", "cividis"] as const) {
  // `viridis` exists in both lists; the viewport's version wins, because the
  // point is that the figure and the view agree.
  RAMPS[preset] = fromPreset(preset);
}

function hex(c: string): [number, number, number] {
  return [
    parseInt(c.slice(1, 3), 16),
    parseInt(c.slice(3, 5), 16),
    parseInt(c.slice(5, 7), 16),
  ];
}

function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hex(a);
  const [br, bg, bb] = hex(b);
  const to = (x: number, y: number) => Math.round(x + (y - x) * t).toString(16).padStart(2, "0");
  return `#${to(ar, br)}${to(ag, bg)}${to(ab, bb)}`;
}

/** Sample a ramp at `t` in [0, 1]. */
export function rampAt(name: RampName, t: number): string {
  const c = RAMPS[name] ?? RAMPS.solver!;
  const x = Math.min(Math.max(t, 0), 1) * (c.length - 1);
  const i = Math.min(Math.floor(x), c.length - 2);
  return mix(c[i], c[i + 1], x - i);
}

/**
 * A banded scale — the discrete kind a solver legend shows, not a continuous
 * gradient.
 *
 * Bands are deliberate. Current density in a conductor spans orders of
 * magnitude, and a continuous ramp turns that into a picture where everything
 * except the hottest corner is the same dark colour. Discrete bands on a log
 * axis give every decade the same amount of ink, so the reader can see where
 * the field is 10x higher rather than only where it is 1000x higher.
 */
export interface BandScale {
  /** `bands + 1` boundaries, ascending. */
  edges: number[];
  /** One colour per band, low first. */
  colors: string[];
  log: boolean;
}

export function makeBandScale(
  min: number,
  max: number,
  bands: number,
  log: boolean,
  ramp: RampName,
): BandScale {
  const n = Math.max(2, Math.min(24, Math.round(bands)));
  let lo = min;
  let hi = max;
  if (log) {
    // A log axis cannot start at zero, and a field that is genuinely zero in
    // the air around the conductor would otherwise drag the bottom of the scale
    // to nothing. Four decades below the top is what a solver legend defaults
    // to and what fits on a page.
    hi = Math.max(hi, 1e-30);
    lo = lo > 0 ? lo : hi * 1e-4;
    if (lo >= hi) lo = hi * 1e-4;
  } else if (hi <= lo) {
    hi = lo + 1;
  }
  const edges: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    edges.push(log ? Math.exp(Math.log(lo) + (Math.log(hi) - Math.log(lo)) * t) : lo + (hi - lo) * t);
  }
  const colors = Array.from({ length: n }, (_, i) => rampAt(ramp, (i + 0.5) / n));
  return { edges, colors, log };
}

/** Position of a value on the scale, 0 at the bottom band and 1 at the top. */
export function bandT(s: BandScale, v: number): number {
  const lo = s.edges[0];
  const hi = s.edges[s.edges.length - 1];
  if (!Number.isFinite(v)) return 0;
  if (s.log) {
    if (v <= lo) return 0;
    if (v >= hi) return 1;
    return (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  }
  return Math.min(Math.max((v - lo) / (hi - lo), 0), 1);
}

export function bandColor(s: BandScale, v: number): string {
  const t = bandT(s, v);
  const i = Math.min(s.colors.length - 1, Math.floor(t * s.colors.length));
  return s.colors[i];
}

/** `1.234E+05`, the way a solver legend writes it. */
export function sci(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  const e = Math.floor(Math.log10(Math.abs(v)));
  const m = v / 10 ** e;
  const sign = e < 0 ? "-" : "+";
  return `${m.toFixed(digits)}E${sign}${String(Math.abs(e)).padStart(2, "0")}`;
}

// ───────────────────────────── section geometry ──────────────────────────────

export interface SectionArrow {
  /** Grid coordinates on the plane. */
  u: number;
  v: number;
  /** In-plane components of the vector, in millimetres of field per unit. */
  du: number;
  dv: number;
  /** Full magnitude in 3-D, including the part perpendicular to the plane. */
  mag: number;
  /** Fraction of the vector that lies out of the plane, 0 to 1. */
  outOfPlane: number;
  /** Where the arrow sits in world millimetres, and which way it points there.
   *  Kept so the body panel can draw the same arrows in three dimensions
   *  instead of a second, differently-derived set. */
  world: [number, number, number];
  dir: [number, number, number];
}

export interface SectionData {
  nu: number;
  nv: number;
  /** 1 where the plane is inside the conductor. */
  inside: Uint8Array;
  /** Trilinear occupancy of the mask, which is what the outline contours. */
  occupancy: Float32Array;
  /** Field magnitude on the plane; NaN outside. */
  scalar: Float32Array;
  arrows: SectionArrow[];
  /** Millimetres per grid step, for the scale bar and for arrow lengths. */
  mmPerU: number;
  mmPerV: number;
  /** Range of the scalar over the covered part of the plane. */
  min: number;
  max: number;
}

function len3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

/**
 * Put the glyphs the solver returned onto the plane's own grid.
 *
 * The arrows come back in world coordinates, and the plane has its own basis;
 * this expresses each one in that basis. The component perpendicular to the
 * plane is kept as a number rather than thrown away, because an arrow drawn
 * short in section may be short only because it is heading out of the page, and
 * a figure that does not say so is misleading.
 */
export function projectArrows(g: GlyphData, m: SliceMeta): SectionArrow[] {
  const du = m.du as Vec3;
  const dv = m.dv as Vec3;
  const lu = len3(du) || 1;
  const lv = len3(dv) || 1;
  const eu: Vec3 = [du[0] / lu, du[1] / lu, du[2] / lu];
  const ev: Vec3 = [dv[0] / lv, dv[1] / lv, dv[2] / lv];
  const o = m.origin as Vec3;

  const out: SectionArrow[] = [];
  for (let i = 0; i < g.meta.count; i++) {
    const px = g.positions[i * 3] - o[0];
    const py = g.positions[i * 3 + 1] - o[1];
    const pz = g.positions[i * 3 + 2] - o[2];
    const vx = g.vectors[i * 3];
    const vy = g.vectors[i * 3 + 1];
    const vz = g.vectors[i * 3 + 2];

    const u = (px * eu[0] + py * eu[1] + pz * eu[2]) / lu;
    const v = (px * ev[0] + py * ev[1] + pz * ev[2]) / lv;
    const au = vx * eu[0] + vy * eu[1] + vz * eu[2];
    const av = vx * ev[0] + vy * ev[1] + vz * ev[2];
    const mag = Math.hypot(vx, vy, vz);
    const inPlane = Math.hypot(au, av);
    out.push({
      u,
      v,
      du: au,
      dv: av,
      mag,
      outOfPlane: mag > 0 ? Math.min(1, Math.sqrt(Math.max(0, 1 - (inPlane / mag) ** 2))) : 0,
      world: [g.positions[i * 3], g.positions[i * 3 + 1], g.positions[i * 3 + 2]],
      dir: mag > 0 ? [vx / mag, vy / mag, vz / mag] : [0, 0, 0],
    });
  }
  return out;
}

/** Slice payload plus glyphs, reduced to what the drawing code needs. */
export function buildSection(slice: SliceData, glyphs: GlyphData | null): SectionData {
  const { nu, nv } = slice.meta;
  const inside = new Uint8Array(nu * nv);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < nu * nv; i++) {
    const s = slice.scalars[i];
    if (Number.isFinite(s)) {
      inside[i] = 1;
      if (s < min) min = s;
      if (s > max) max = s;
    }
  }
  return {
    nu,
    nv,
    inside,
    occupancy: slice.occupancy,
    scalar: slice.scalars,
    arrows: glyphs ? projectArrows(glyphs, slice.meta) : [],
    mmPerU: len3(slice.meta.du as Vec3),
    mmPerV: len3(slice.meta.dv as Vec3),
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 1,
  };
}

/**
 * Outline of the material on the plane, as SVG path data in grid coordinates.
 *
 * Marching squares over the mask's **occupancy**, contoured at one half. The
 * occupancy is a trilinear interpolation of the export's own validity mask, so
 * the crossing between two samples can be placed by interpolation rather than
 * halfway, and the outline follows the wall instead of following the grid. On a
 * 0.55 mm filament that is the difference between a circle and a staircase.
 *
 * `smooth` rounds the result with corner cutting. It moves the line by at most
 * a quarter of a grid step, and it is off unless asked for, because a boundary
 * that has been prettied up is no longer the boundary the solver used.
 */
export function outlinePath(
  occ: Float32Array | Uint8Array,
  nu: number,
  nv: number,
  level = 0.5,
  smooth = 0,
): string {
  const at = (u: number, v: number) =>
    u < 0 || v < 0 || u >= nu || v >= nv ? 0 : Number(occ[v * nu + u]);
  // Where the level sits between two samples.
  const cut = (a: number, b: number) => {
    const d = b - a;
    return Math.abs(d) < 1e-9 ? 0.5 : Math.min(Math.max((level - a) / d, 0), 1);
  };

  const segs: [number, number, number, number][] = [];
  for (let v = -1; v < nv; v++) {
    for (let u = -1; u < nu; u++) {
      const a = at(u, v);          // bottom-left
      const b = at(u + 1, v);      // bottom-right
      const c = at(u + 1, v + 1);  // top-right
      const d = at(u, v + 1);      // top-left
      const code =
        (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (d >= level ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const B: [number, number] = [u + cut(a, b), v];
      const R: [number, number] = [u + 1, v + cut(b, c)];
      const T: [number, number] = [u + cut(d, c), v + 1];
      const L: [number, number] = [u, v + cut(a, d)];
      const push = (p: [number, number], q: [number, number]) => segs.push([p[0], p[1], q[0], q[1]]);
      switch (code) {
        case 1: case 14: push(L, B); break;
        case 2: case 13: push(B, R); break;
        case 3: case 12: push(L, R); break;
        case 4: case 11: push(R, T); break;
        case 6: case 9: push(B, T); break;
        case 7: case 8: push(L, T); break;
        // Saddles: both diagonals are drawn, which is the neutral reading when
        // the mask alone cannot say which way the material connects.
        case 5: push(L, B); push(R, T); break;
        case 10: push(L, T); push(B, R); break;
        default: break;
      }
    }
  }
  if (!smooth) {
    return segs.map((s) => `M${f(s[0])} ${f(s[1])}L${f(s[2])} ${f(s[3])}`).join("");
  }

  // Chain the segments into polylines, then cut corners. Chaining is by
  // endpoint match on a coarse key; segments that find no partner stay as they
  // are rather than being dropped.
  const key = (x: number, y: number) => `${Math.round(x * 64)},${Math.round(y * 64)}`;
  const from = new Map<string, number[]>();
  segs.forEach((s, i) => {
    const k = key(s[0], s[1]);
    if (!from.has(k)) from.set(k, []);
    from.get(k)!.push(i);
  });
  const used = new Array(segs.length).fill(false);
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const pts: [number, number][] = [[segs[i][0], segs[i][1]], [segs[i][2], segs[i][3]]];
    for (let guard = 0; guard < 100000; guard++) {
      const tail = pts[pts.length - 1];
      const cand = (from.get(key(tail[0], tail[1])) ?? []).find((j) => !used[j]);
      if (cand === undefined) break;
      used[cand] = true;
      pts.push([segs[cand][2], segs[cand][3]]);
    }
    let chain = pts;
    for (let r = 0; r < smooth; r++) {
      const next: [number, number][] = [chain[0]];
      for (let j = 0; j < chain.length - 1; j++) {
        const p = chain[j];
        const q = chain[j + 1];
        next.push([p[0] * 0.75 + q[0] * 0.25, p[1] * 0.75 + q[1] * 0.25]);
        next.push([p[0] * 0.25 + q[0] * 0.75, p[1] * 0.25 + q[1] * 0.75]);
      }
      next.push(chain[chain.length - 1]);
      chain = next;
    }
    out.push(`M${chain.map((p) => `${f(p[0])} ${f(p[1])}`).join("L")}`);
  }
  return out.join("");
}

// ──────────────────────────────── drawing ────────────────────────────────────

export interface SectionStyle {
  /** Page units per grid step. Computed by [`fitSection`]. */
  scale: number;
  /** Where grid (0,0) lands on the page. */
  ox: number;
  oy: number;
  /** Flip v so the plane's second axis points up the page, as a reader expects. */
  flipV: boolean;

  outlineWidth: number;
  outlineColor: string;
  /** null draws no fill; otherwise the section is tinted by the scale. */
  fill: BandScale | null;
  fillOpacity: number;

  arrowWidth: number;
  /** Length of the longest arrow, in **millimetres of the model**.
   *
   *  Not in page points: the same figure is drawn twice, once in the overview
   *  and once magnified in the detail, and an arrow measured on the page would
   *  come out the same size in both — which is not a magnification, it is two
   *  different pictures. Measured on the model, it scales with whatever it is
   *  drawn on and needs no special case. */
  arrowMax: number;
  /** `rank` spaces arrows by percentile, which is the only setting that shows
   *  structure when the magnitude spans decades. */
  arrowMode: "rank" | "linear" | "uniform";
  arrowScale: BandScale | null;
  arrowColor: string;
  /** Head length as a fraction of the arrow, so it stays in proportion. */
  arrowHead: number;
  /** Draw a dot instead of an arrow when the vector is mostly out of plane. */
  markOutOfPlane: boolean;
  /** Corner-cutting passes over the outline. Zero keeps the mask's own line. */
  outlineSmooth: number;
}

export function fitSection(d: SectionData, rect: Rect, pad = 0): SectionStyle {
  const w = Math.max(1, d.nu - 1);
  const h = Math.max(1, d.nv - 1);
  const scale = Math.min((rect.w - 2 * pad) / w, (rect.h - 2 * pad) / h);
  return {
    scale,
    ox: rect.x + (rect.w - w * scale) / 2,
    oy: rect.y + (rect.h - h * scale) / 2,
    flipV: true,
    outlineWidth: 0.6,
    outlineColor: INK,
    fill: null,
    fillOpacity: 1,
    arrowWidth: 0.35,
    arrowMax: 0.4,
    arrowMode: "rank",
    arrowScale: null,
    arrowColor: "#e2761b",
    arrowHead: 0.34,
    markOutOfPlane: true,
    outlineSmooth: 0,
  };
}

function place(st: SectionStyle, d: SectionData, u: number, v: number): [number, number] {
  const y = st.flipV ? (d.nv - 1 - v) : v;
  return [st.ox + u * st.scale, st.oy + y * st.scale];
}

/** The conductor outline on the plane. */
export function outlineSvg(d: SectionData, st: SectionStyle, meshPath?: string): string {
  // The CAD outline wins whenever there is one: it is where the plane meets the
  // body, not where it meets a 0.05 mm sampling of the body.
  const path = meshPath || outlinePath(d.occupancy ?? d.inside, d.nu, d.nv, 0.5, st.outlineSmooth);
  if (!path) return "";
  const flip = st.flipV
    ? `translate(${f(st.ox)} ${f(st.oy + (d.nv - 1) * st.scale)}) scale(${f(st.scale)} ${f(-st.scale)})`
    : `translate(${f(st.ox)} ${f(st.oy)}) scale(${f(st.scale)})`;
  return (
    // Round joins as well as round caps. The outline is a closed curve with
    // corners as sharp as the geometry makes them, and a mitre on a corner of a
    // couple of degrees — which the union produces wherever two filaments meet
    // at a shallow angle — throws a spike several times the line width long.
    `<g transform="${flip}" fill="none" stroke="${st.outlineColor}" ` +
    `stroke-width="${(st.outlineWidth / st.scale).toFixed(4)}" ` +
    `stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="${path}"/></g>`
  );
}

/**
 * The section tinted by the field.
 *
 * Drawn as one rectangle per grid cell rather than as an image, so the figure
 * stays resolution independent. The slice is refined on the Rust side, so this
 * is a few thousand rectangles at most — heavy for a browser to lay out, light
 * for a vector renderer to draw.
 */
export function fillSvg(d: SectionData, st: SectionStyle): string {
  if (!st.fill) return "";
  const s = st.scale;
  const out: string[] = [`<g opacity="${st.fillOpacity}">`];
  for (let v = 0; v < d.nv - 1; v++) {
    for (let u = 0; u < d.nu - 1; u++) {
      const val = d.scalar[v * d.nu + u];
      if (!Number.isFinite(val)) continue;
      const [x, y] = place(st, d, u, st.flipV ? v + 1 : v);
      out.push(
        `<rect x="${f(x)}" y="${f(y)}" width="${f(s * 1.02)}" height="${f(s * 1.02)}" ` +
          `fill="${bandColor(st.fill, val)}" stroke="none"/>`,
      );
    }
  }
  out.push("</g>");
  return out.join("");
}

/**
 * The vector field on the plane.
 *
 * Arrow length is by **rank** unless asked otherwise. Current density in a
 * scaffold spans four decades, so a length proportional to magnitude leaves
 * every arrow outside the hottest few percent as an invisible dot — the picture
 * then shows where the maximum is, which was never in doubt, and nothing else.
 * Ranking by percentile spends the available length on the range that actually
 * varies, and the legend still carries the true numbers.
 */
export function arrowsSvg(d: SectionData, st: SectionStyle, quantiles?: number[]): string {
  if (!d.arrows.length) return "";

  const mags = d.arrows.map((a) => a.mag);
  const sorted = quantiles && quantiles.length > 2 ? quantiles : [...mags].sort((x, y) => x - y);
  const rank = (m: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < m) lo = mid + 1;
      else hi = mid;
    }
    return sorted.length > 1 ? lo / (sorted.length - 1) : 1;
  };
  const peak = sorted[sorted.length - 1] || 1;

  // Page length of a full-size arrow: the model length the caller asked for,
  // expressed at whatever scale this copy of the section is drawn.
  const ptPerMm = st.scale / Math.max(d.mmPerU, 1e-9);
  const fullLen = st.arrowMax * ptPerMm;

  const parts: string[] = [];
  const dots: string[] = [];
  for (const a of d.arrows) {
    const inPlane = Math.hypot(a.du, a.dv);
    const [x, y] = place(st, d, a.u, a.v);

    if (st.markOutOfPlane && a.outOfPlane > 0.94) {
      // Nearly perpendicular to the plane: a foreshortened arrow would read as
      // a weak field. A dot says "coming at you" instead of lying about it.
      dots.push(
        `<circle cx="${f(x)}" cy="${f(y)}" r="${f(st.arrowWidth * 1.6)}" ` +
          `fill="${st.arrowScale ? bandColor(st.arrowScale, a.mag) : st.arrowColor}"/>`,
      );
      continue;
    }
    if (inPlane <= 0) continue;

    const t =
      st.arrowMode === "uniform" ? 1 : st.arrowMode === "linear" ? a.mag / peak : rank(a.mag);
    const L = fullLen * Math.max(0.12, t);
    const ux = a.du / inPlane;
    const uy = (st.flipV ? -a.dv : a.dv) / inPlane;
    const ex = x + ux * L;
    const ey = y + uy * L;
    // The head is a fraction of the arrow it belongs to. A fixed head length
    // looks right on the long arrows and swallows the short ones whole — past
    // the point where it is longer than the arrow, the stem is drawn backwards
    // and a weak vector reads as a fat blob pointing the wrong way.
    const head = L * Math.min(Math.max(st.arrowHead, 0.05), 0.6);
    const hw = head * 0.42;
    const hx = ex - ux * head;
    const hy = ey - uy * head;
    const col = st.arrowScale ? bandColor(st.arrowScale, a.mag) : st.arrowColor;
    parts.push(
      `<path d="M${f(x)} ${f(y)}L${f(hx)} ${f(hy)}" stroke="${col}" ` +
        `stroke-width="${f(st.arrowWidth)}" fill="none" stroke-linecap="round"/>` +
        `<path d="M${f(ex)} ${f(ey)}L${f(hx - uy * hw)} ${f(hy + ux * hw)}` +
        `L${f(hx + uy * hw)} ${f(hy - ux * hw)}Z" fill="${col}" stroke="none"/>`,
    );
  }
  return parts.join("") + dots.join("");
}

// ──────────────────────────────── the legend ─────────────────────────────────

export interface LegendOptions {
  /** Quantity name, e.g. `|J|`. Rendered as-is, so markup is allowed. */
  title: string;
  /** Unit, set below the name. */
  unit: string;
  /** Symbol for the arrows, drawn beside a short arrow at the top. */
  vectorSymbol?: string;
  font: number;
  /** Boxes drawn with a value beside each, the way a solver writes it. */
  boxed: boolean;
  digits: number;
}

/**
 * How wide the legend wants to be: a fixed colour column plus room for the
 * widest number it will print.
 */
export function legendWidth(font: number, digits: number, boxed: boolean): number {
  const chars = digits + 6; // "1.234E+05"
  const text = font * 0.82 * 0.56 * chars;
  return font * 3.4 + text + font * (boxed ? 1.4 : 0.8);
}

/**
 * The banded legend, values and all.
 *
 * Written top down with the largest value first, which is the convention every
 * solver uses and therefore the one a reader will assume even if the figure
 * says otherwise.
 */
export function legendSvg(s: BandScale, rect: Rect, o: LegendOptions): string {
  const n = s.colors.length;
  const fs = o.font;
  const headH = fs * (o.vectorSymbol ? 3.2 : 2.2);
  const rows = n;
  const rowH = (rect.h - headH) / rows;
  // The colour column keeps a fixed, readable width and the numbers get what
  // they need; splitting the available width by a ratio instead is what makes
  // a legend sprawl across a quarter of the figure.
  const swatchW = Math.min(rect.w * 0.55, fs * 3.4);
  const parts: string[] = [];

  // Header: the arrow symbol on the left, the quantity on the right, in a box
  // that matches the value boxes below it.
  if (o.vectorSymbol) {
    const cy = rect.y + fs * 1.05;
    parts.push(
      `<path d="M${f(rect.x + fs * 0.2)} ${f(cy)}L${f(rect.x + swatchW - fs * 0.5)} ${f(cy)}" ` +
        `stroke="${INK}" stroke-width="${f(fs * 0.09)}" fill="none"/>` +
        `<path d="M${f(rect.x + swatchW)} ${f(cy)}L${f(rect.x + swatchW - fs * 0.42)} ${f(cy - fs * 0.2)}` +
        `L${f(rect.x + swatchW - fs * 0.42)} ${f(cy + fs * 0.2)}Z" fill="${INK}"/>` +
        `<text x="${f(rect.x + swatchW * 0.42)}" y="${f(cy - fs * 0.42)}" text-anchor="middle" ` +
        `font-family="${SERIF}" font-size="${f(fs)}" font-style="italic" fill="${INK}">${esc(o.vectorSymbol)}</text>`,
    );
  }
  parts.push(
    `<text x="${f(rect.x + rect.w * 0.62)}" y="${f(rect.y + fs * 1.1)}" text-anchor="middle" ` +
      `font-family="${SERIF}" font-size="${f(fs)}" fill="${INK}">${o.title}</text>`,
  );
  if (o.unit) {
    parts.push(
      `<text x="${f(rect.x + rect.w * 0.62)}" y="${f(rect.y + fs * 2.25)}" text-anchor="middle" ` +
        `font-family="${SERIF}" font-size="${f(fs * 0.86)}" fill="${INK}">${o.unit}</text>`,
    );
  }

  // Bands, largest at the top.
  for (let i = 0; i < rows; i++) {
    const band = rows - 1 - i;
    const y = rect.y + headH + i * rowH;
    parts.push(
      `<rect x="${f(rect.x)}" y="${f(y)}" width="${f(swatchW)}" height="${f(rowH)}" ` +
        `fill="${s.colors[band]}" stroke="${INK}" stroke-width="${f(fs * 0.05)}"/>`,
    );
    const label = sci(s.edges[band + 1], o.digits);
    if (o.boxed) {
      parts.push(
        `<rect x="${f(rect.x + swatchW)}" y="${f(y)}" width="${f(rect.w - swatchW)}" height="${f(rowH)}" ` +
          `fill="#ffffff" stroke="${INK}" stroke-width="${f(fs * 0.05)}"/>`,
      );
    }
    parts.push(
      `<text x="${f(rect.x + swatchW + (rect.w - swatchW) / 2)}" y="${f(y + rowH / 2 + fs * 0.34)}" ` +
        `text-anchor="middle" font-family="${SERIF}" font-size="${f(fs * 0.82)}" fill="${INK}">${esc(label)}</text>`,
    );
  }
  return parts.join("");
}

// ─────────────────────────── the cut plane on the 3-D view ───────────────────

export interface PlaneStyle {
  fill: string;
  fillOpacity: number;
  stroke: string;
  width: number;
}

/**
 * The cutting plane, drawn over the rendered body.
 *
 * The four corners are world points, projected with the renderer's own
 * projection, so the quad sits exactly where the section was taken rather than
 * approximately where it looks right.
 */
export function planeQuad(
  bboxMin: Vec3,
  bboxMax: Vec3,
  axis: number,
  position: number,
  overhang = 0.12,
): Vec3[] {
  const a1 = axis === 0 ? 1 : 0;
  const a2 = axis === 2 ? 1 : 2;
  const pad1 = (bboxMax[a1] - bboxMin[a1]) * overhang;
  const pad2 = (bboxMax[a2] - bboxMin[a2]) * overhang;
  const lo1 = bboxMin[a1] - pad1;
  const hi1 = bboxMax[a1] + pad1;
  const lo2 = bboxMin[a2] - pad2;
  const hi2 = bboxMax[a2] + pad2;
  const mk = (x: number, y: number): Vec3 => {
    const p: Vec3 = [0, 0, 0];
    p[axis] = position;
    p[a1] = x;
    p[a2] = y;
    return p;
  };
  return [mk(lo1, lo2), mk(hi1, lo2), mk(hi1, hi2), mk(lo1, hi2)];
}

export function planeSvg(
  corners: Vec3[],
  project: (p: Vec3) => { x: number; y: number },
  st: PlaneStyle,
): string {
  const pts = corners.map(project).map((p) => `${f(p.x)},${f(p.y)}`).join(" ");
  return (
    `<polygon points="${pts}" fill="${st.fill}" fill-opacity="${st.fillOpacity}" ` +
    `stroke="${st.stroke}" stroke-width="${f(st.width)}" stroke-linejoin="round"/>`
  );
}

// ───────────────────────────────── magnifier ─────────────────────────────────

/**
 * A round detail view, joined to the place it came from by two tangent lines.
 *
 * The content is drawn twice — once at figure scale, once magnified and clipped
 * to the circle — from the same geometry, so the detail cannot drift out of
 * agreement with the overview.
 */
export function magnifier(o: {
  from: { x: number; y: number; r: number };
  to: { x: number; y: number; r: number };
  content: string;
  clipId: string;
  stroke: string;
  width: number;
}): string {
  const dx = o.to.x - o.from.x;
  const dy = o.to.y - o.from.y;
  const d = Math.hypot(dx, dy) || 1;
  const nx = -dy / d;
  const ny = dx / d;
  const leaders = [1, -1]
    .map((s) => {
      const ax = o.from.x + nx * s * o.from.r;
      const ay = o.from.y + ny * s * o.from.r;
      const bx = o.to.x + nx * s * o.to.r;
      const by = o.to.y + ny * s * o.to.r;
      return `<path d="M${f(ax)} ${f(ay)}L${f(bx)} ${f(by)}" stroke="${o.stroke}" stroke-width="${f(o.width)}" fill="none"/>`;
    })
    .join("");
  return (
    leaders +
    `<circle cx="${f(o.from.x)}" cy="${f(o.from.y)}" r="${f(o.from.r)}" fill="none" stroke="${o.stroke}" stroke-width="${f(o.width)}"/>` +
    `<clipPath id="${o.clipId}"><circle cx="${f(o.to.x)}" cy="${f(o.to.y)}" r="${f(o.to.r)}"/></clipPath>` +
    `<g clip-path="url(#${o.clipId})">${o.content}</g>` +
    `<circle cx="${f(o.to.x)}" cy="${f(o.to.y)}" r="${f(o.to.r)}" fill="none" stroke="${o.stroke}" stroke-width="${f(o.width)}"/>`
  );
}

/** A plain scale bar, so the reader can measure the section. */
export function scaleBar(o: {
  x: number;
  y: number;
  pxPerMm: number;
  font: number;
  color?: string;
}): string {
  // A round number of millimetres that comes out between a third and a half of
  // a typical panel.
  const targets = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];
  const want = 60 / o.pxPerMm;
  const mm = targets.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a), targets[0]);
  const w = mm * o.pxPerMm;
  const c = o.color ?? INK;
  return (
    `<path d="M${f(o.x)} ${f(o.y)}h${f(w)}" stroke="${c}" stroke-width="${f(o.font * 0.12)}"/>` +
    `<path d="M${f(o.x)} ${f(o.y - o.font * 0.3)}v${f(o.font * 0.6)}M${f(o.x + w)} ${f(o.y - o.font * 0.3)}v${f(o.font * 0.6)}" stroke="${c}" stroke-width="${f(o.font * 0.12)}"/>` +
    `<text x="${f(o.x + w / 2)}" y="${f(o.y - o.font * 0.5)}" text-anchor="middle" font-family="${SERIF}" font-size="${f(o.font)}" fill="${c}">${mm} mm</text>`
  );
}
