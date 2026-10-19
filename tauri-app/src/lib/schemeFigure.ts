// Process schemes: rendered laboratory objects, arrows and labels as one SVG
// figure in printed points (one unit = one point), ready for the figure
// exports - SVG, PNG and editable PowerPoint (pptx.ts).
//
// What is a picture and what is not. Only the objects are rasters (labRender):
// every arrow is a closed vector outline, every label real text, every leader
// a line. In PowerPoint the arrows are shapes whose colour and outline can be
// changed, the labels are text boxes, and each object is one picture that can
// be moved on its own.
//
// A scheme is laid out in millimetres on the page, as printed. Objects stand
// by their base (the middle of the bottom) or by one of their marks (named
// points, e.g. the surface of a liquid), so an object can be put exactly where
// another one needs it: the powder stream of a tipped bottle ends in the
// beaker's vortex whatever the two scales.

import type * as THREE from "three";
import { shootLab, type LabShot } from "@/lib/labRender";
import * as L from "@/lib/labObjects";

const PT = 72 / 25.4;
const SERIF = "Times New Roman, Times, serif";
const INK = "#1c2530";

export interface SchemeItem {
  id: string;
  make: () => THREE.Object3D;
  /** Printed millimetres per millimetre of the object. */
  scale: number;
  /** Where the object stands: its origin (or `mark`) at (x, y) mm, or at a
   *  mark of an object placed before it. */
  at: { x: number; y: number } | { item: string; mark: string };
  mark?: string;
  elev?: number;
  azim?: number;
  /** Floor and contact shadows (0: none, e.g. for an object held in the air). */
  shadow?: number;
}

export interface SchemeLabel {
  lines: string[];
  x: number;
  /** Baseline of the first line, mm. */
  y: number;
  anchor?: "start" | "middle" | "end";
  /** A leader from `from` (mm) to a mark of an object, stopping `gap` mm short. */
  leader?: { from: [number, number]; item: string; mark: string; gap?: number };
}

export interface SchemeArrow {
  /** Start, bend (control point of a quadratic curve) and tip, mm. For a
   *  straight arrow leave `via` out. */
  from: [number, number];
  via?: [number, number];
  to: [number, number];
  /** Shaft width, head length and head width, mm. */
  shaft?: number;
  head?: number;
  headW?: number;
}

export interface SchemeSpec {
  id: string;
  widthMm: number;
  heightMm: number;
  items: SchemeItem[];
  arrows: SchemeArrow[];
  labels: SchemeLabel[];
}

export interface SchemeOptions {
  /** Text size, points (the paper's text size: 10). */
  fontPt?: number;
  /** A tinted panel with a rounded frame under the scheme. */
  panel?: boolean;
  panelColor?: string;
  arrowColor?: string;
  /** Resolution of the object pictures, pixels per printed inch. */
  dpi?: number;
  /** Ink contour around each object, printed mm (0: none). */
  contourMm?: number;
  /** Floor and contact shadows, 0..1. */
  shadow?: number;
}

const f = (n: number) => n.toFixed(2);
const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);

/** Outline of an arrow along a quadratic curve (or a straight line): a shaft
 *  of constant width and a triangular head, as one closed path, mm -> pt. */
function arrowPath(a: SchemeArrow): string {
  const shaft = a.shaft ?? 1.6;
  const head = a.head ?? 3.2;
  const headW = a.headW ?? 4.2;
  const p0 = a.from, p2 = a.to;
  const p1 = a.via ?? [(p0[0] + p2[0]) / 2, (p0[1] + p2[1]) / 2];
  const at = (t: number): [number, number] => {
    const u = 1 - t;
    return [u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]];
  };
  const n = 48;
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) pts.push(at(i / n));
  const len: number[] = [0];
  for (let i = 1; i <= n; i++) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = len[n];
  // Shaft up to the base of the head.
  let k = n;
  while (k > 1 && total - len[k] < head) k--;
  const tangent = (i: number): [number, number] => {
    const a0 = pts[Math.max(0, i - 1)], a1 = pts[Math.min(n, i + 1)];
    const dx = a1[0] - a0[0], dy = a1[1] - a0[1];
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  };
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i <= k; i++) {
    const [tx, ty] = tangent(i);
    left.push([pts[i][0] - ty * shaft / 2, pts[i][1] + tx * shaft / 2]);
    right.push([pts[i][0] + ty * shaft / 2, pts[i][1] - tx * shaft / 2]);
  }
  const [tx, ty] = tangent(k);
  const base = pts[k];
  const hl: [number, number] = [base[0] - ty * headW / 2, base[1] + tx * headW / 2];
  const hr: [number, number] = [base[0] + ty * headW / 2, base[1] - tx * headW / 2];
  const ring = [...left, hl, p2, hr, ...right.reverse()];
  return "M" + ring.map(([x, y]) => `${f(x * PT)} ${f(y * PT)}`).join(" L") + " Z";
}

/** The scheme as an SVG document in printed points. */
export async function buildSchemeSvg(spec: SchemeSpec, o: SchemeOptions = {}): Promise<{ svg: string; wPt: number; hPt: number }> {
  const fs = o.fontPt ?? 10;
  const dpi = o.dpi ?? 1000;
  const wPt = spec.widthMm * PT;
  const hPt = spec.heightMm * PT;
  const placed: Record<string, { shot: LabShot; x: number; y: number }> = {};
  let images = "";
  for (const it of spec.items) {
    // Let the page breathe between pictures.
    await new Promise((r) => setTimeout(r, 0));
    const shot = shootLab(it.make(), {
      scale: it.scale,
      dpi,
      elev: it.elev,
      azim: it.azim,
      contourMm: o.contourMm ?? 0.05,
      shadow: it.shadow ?? o.shadow ?? 1,
    });
    let tx: number, ty: number;
    if ("item" in it.at) {
      const ref = placed[it.at.item];
      const m = ref?.shot.marks[it.at.mark];
      tx = ref && m ? ref.x + m.x : 0;
      ty = ref && m ? ref.y + m.y : 0;
    } else {
      tx = it.at.x;
      ty = it.at.y;
    }
    const own = it.mark ? shot.marks[it.mark] : { x: shot.ox, y: shot.oy };
    const x = tx - (own?.x ?? shot.ox);
    const y = ty - (own?.y ?? shot.oy);
    placed[it.id] = { shot, x, y };
    images +=
      `<image data-item="${it.id}" href="${shot.url}" xlink:href="${shot.url}" x="${f(x * PT)}" y="${f(y * PT)}" ` +
      `width="${f(shot.wMm * PT)}" height="${f(shot.hMm * PT)}" preserveAspectRatio="none"/>`;
  }

  const arrowColor = o.arrowColor ?? "#4f7294";
  let arrows = "";
  for (const a of spec.arrows) {
    arrows += `<path d="${arrowPath(a)}" fill="${arrowColor}" stroke="${INK}" stroke-width="0.5" stroke-linejoin="round"/>`;
  }

  let labels = "";
  const lineH = (fs * 1.15) / PT; // mm
  for (const lb of spec.labels) {
    const anchor = lb.anchor ?? "middle";
    const x = lb.x * PT;
    let t = `<text x="${f(x)}" y="${f(lb.y * PT)}" font-family="${SERIF}" font-size="${f(fs)}" fill="${INK}" text-anchor="${anchor}">`;
    lb.lines.forEach((line, i) => {
      t += i === 0 ? esc(line) : `<tspan x="${f(x)}" dy="${f(lineH * PT)}">${esc(line)}</tspan>`;
    });
    labels += t + "</text>";
    if (lb.leader) {
      const ref = placed[lb.leader.item];
      const m = ref?.shot.marks[lb.leader.mark];
      if (ref && m) {
        const ex = ref.x + m.x, ey = ref.y + m.y;
        const [sx, sy] = lb.leader.from;
        const d = Math.hypot(ex - sx, ey - sy) || 1;
        const g = Math.min(lb.leader.gap ?? 0.5, d * 0.4);
        const kx = ex - ((ex - sx) / d) * g, ky = ey - ((ey - sy) / d) * g;
        labels += `<line x1="${f(sx * PT)}" y1="${f(sy * PT)}" x2="${f(kx * PT)}" y2="${f(ky * PT)}" stroke="${INK}" stroke-width="0.5" stroke-linecap="round"/>`;
      }
    }
  }

  const panel = o.panel === false
    ? ""
    : `<rect x="${f(0.4 * PT)}" y="${f(0.4 * PT)}" width="${f((spec.widthMm - 0.8) * PT)}" height="${f((spec.heightMm - 0.8) * PT)}" ` +
      `rx="${f(2.6 * PT)}" fill="${o.panelColor ?? "#eef3f8"}" stroke="${INK}" stroke-width="0.6"/>`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${(wPt / 72).toFixed(3)}in" height="${(hPt / 72).toFixed(3)}in" viewBox="0 0 ${f(wPt)} ${f(hPt)}">` +
    panel +
    `<g data-dim-id="Objects">${images}</g>` +
    `<g data-dim-id="Arrows">${arrows}</g>` +
    `<g data-dim-id="Labels">${labels}</g>` +
    `</svg>`;
  return { svg, wPt, hPt };
}

// ── schemes ────────────────────────────────────────────────────────────────

/** Preparation of the graphene/SiC paste for DIW (paper 1, Fig. 8): PCS
 *  dissolved in n-hexane with glycerol and TMAH, the composite powder stirred
 *  in, a printable paste. */
export const PASTE_SCHEME: SchemeSpec = {
  id: "paste",
  widthMm: 164.6,
  heightMm: 53.7,
  items: [
    { id: "pcs", make: () => L.jar({ content: "powder" }), scale: 0.24, at: { x: 15.5, y: 23.4 } },
    { id: "hexane", make: () => L.reagentBottle({ r: 17, body: 40, liquid: "solvent", fill: 0.62 }), scale: 0.24, at: { x: 15.5, y: 48.4 } },
    { id: "beaker1", make: () => L.stirredBeaker({ liquid: "solution", vortex: 11, stirBar: true, bubbles: true }), scale: 0.21, at: { x: 36.0, y: 47.8 } },
    { id: "glycerol", make: () => L.vial({ liquid: "glycerol" }), scale: 0.24, at: { x: 55.0, y: 17.0 } },
    { id: "tmah", make: () => L.vial({ liquid: "tmah" }), scale: 0.24, at: { x: 72.0, y: 17.0 } },
    { id: "beaker2", make: () => L.stirredBeaker({ liquid: "suspension", vortex: 9 }), scale: 0.21, at: { x: 91.5, y: 47.8 } },
    { id: "pour", make: () => L.pouringBottle({ label: "Graphene/SiC" }), scale: 0.21, at: { item: "beaker2", mark: "liquid" }, mark: "drop", shadow: 0 },
    { id: "paste", make: () => L.jar({ content: "paste", r: 26, h: 46, lid: false }), scale: 0.27, at: { x: 147.0, y: 43.5 } },
  ],
  arrows: [
    { from: [22.0, 17.4], via: [24.8, 23.8], to: [29.8, 25.2] },
    { from: [22.0, 37.8], via: [24.4, 31.2], to: [29.8, 29.8] },
    { from: [51.4, 9.6], via: [45.2, 7.6], to: [41.2, 15.6] },
    { from: [48.5, 34.4], to: [79.0, 34.4], shaft: 2.0, head: 3.8, headW: 4.8 },
    { from: [106.0, 34.4], to: [134.5, 34.4], shaft: 2.0, head: 3.8, headW: 4.8 },
  ],
  labels: [
    { lines: ["PCS powder"], x: 15.5, y: 5.6, leader: { from: [15.5, 6.8], item: "pcs", mark: "@top", gap: 0.5 } },
    { lines: ["n-hexane"], x: 15.5, y: 27.6, leader: { from: [15.5, 28.8], item: "hexane", mark: "@top", gap: 0.5 } },
    { lines: ["Glycerol", "(Humectant)"], x: 53.6, y: 21.8 },
    { lines: ["TMAH", "(Dispersant)"], x: 74.6, y: 21.8 },
    { lines: ["+"], x: 63.5, y: 10.8 },
    { lines: ["Binder dissolution"], x: 63.7, y: 31.3 },
    { lines: ["Magnetic stirring", "until clear solution"], x: 63.7, y: 40.2 },
    { lines: ["Graphene/SiC", "composite powder"], x: 97.6, y: 8.2, anchor: "start", leader: { from: [96.8, 9.7], item: "pour", mark: "flank", gap: 0.4 } },
    { lines: ["Homogenization", "& paste formation"], x: 120.3, y: 27.1 },
    { lines: ["Magnetic stirring, 4 h"], x: 120.3, y: 40.2 },
    { lines: ["Printable graphene/SiC", "paste for DIW"], x: 147.0, y: 20.2, leader: { from: [147.0, 25.4], item: "paste", mark: "@top", gap: 0.5 } },
  ],
};

export const SCHEMES: Record<string, SchemeSpec> = { paste: PASTE_SCHEME };
