// Publication figure of the conduction field (Figures tab).
//
// The rendered scaffold is the one raster in it; the colour bar, the
// annotations, the axis triad and the result line are vector, in the same
// serif and ink as the other figures, so they stay sharp and editable after
// the SVG is ungrouped in Word or PowerPoint.

import { getColormap } from "@/lib/ansysViz";
import {
  bandColor,
  fmtSig,
  fmtTick,
  scaleTicks,
  tickDecimals,
  type CondScale,
} from "@/lib/conduction";
import { axisTriad, assembleFigureSvg, imagePanel, labelWidth, type AxisDir, type FigStyle, type Pt } from "@/lib/figureSvg";
import { splitMath } from "@/lib/mathText";
import type { ColormapPreset } from "@/lib/types";

const SERIF = "Times New Roman, Times, serif";
const INK = "#1c2530";

const f = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "0");

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));
}

/** A lone letter is a quantity and is set in italic; words and numbers are not. */
const SYMBOL = /^[A-Za-zα-ωΑ-Ωℓ]$/u;

function runs(text: string, italicSymbols: boolean): string {
  if (!italicSymbols) return esc(text);
  // Split on word boundaries while keeping every character.
  return text
    .split(/([\p{L}]+)/u)
    .map((part) => (SYMBOL.test(part) ? `<tspan font-style="italic">${esc(part)}</tspan>` : esc(part)))
    .join("");
}

/**
 * `P_c/P = 0.02 %` as SVG text: symbols in italic, subscripts dropped with
 * `dy` and raised back afterwards (PowerPoint ignores `baseline-shift`).
 */
export function mathSvg(text: string): string {
  const out: string[] = [];
  for (const part of splitMath(text)) {
    if (part.sub) {
      // `em` in `dy` is the tspan's own size: 0.28 × 0.68 of the text size down,
      // the same distance back up at full size.
      out.push(
        `<tspan font-size="0.68em" dy="0.28em">${runs(part.text, false)}</tspan>` +
          `<tspan dy="-0.19em"> </tspan>`,
      );
    } else {
      out.push(runs(part.text, true));
    }
  }
  return out.join("");
}

export interface ConductionFigureInput {
  /** Page size, pt. */
  w: number;
  h: number;
  /** Rendered model, and where it sits on the page. */
  png: string;
  panel: { x: number; y: number; w: number; h: number };
  /** World → page. */
  project: (p: [number, number, number]) => Pt;
  axes: Record<"x" | "y" | "z", AxisDir>;
  st: FigStyle;
  axisAnchor: Pt;
  title: string;
  titlePt: number;
  /** World anchors and texts to set beside the model. */
  annotations: { anchor: [number, number, number]; text: string; kind: string }[];
  legend: null | {
    scale: CondScale;
    levels: number;
    colormap: ColormapPreset;
    /** Quantity with its symbol, `_` subscripts allowed. */
    title: string;
    /** One or two lines under the title. */
    note: string;
    /** Arrow key under the bar, when vectors are drawn. */
    vectors: string | null;
    /** Marker key under the bar, when contacts are marked outside their view. */
    contacts: string | null;
    /** Filament-load bar: ticks at 0, 0.5, 1, 1.5, 2 with words, and a swatch for dead material. */
    load?: { even: string; double: string; none: string; noneColour: string };
  };
  /** Result lines under the colour bar. */
  caption: string[];
}

/** Lines of at most `max` characters, broken at spaces and after semicolons. */
function wrap(text: string, max: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n|;\s*/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > max) {
        out.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/** The colour bar: bands with their edge values, or a continuous ramp with ticks. */
function colourBar(o: NonNullable<ConductionFigureInput["legend"]>, x: number, y: number, h: number, fs: number): string {
  const cmap = getColormap(o.colormap);
  const barW = fs * 1.35;
  const parts: string[] = [];
  const decimals = tickDecimals(o.scale, o.levels);
  const hex = (c: [number, number, number]) =>
    `#${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("")}`;
  if (o.levels >= 2) {
    const n = Math.round(o.levels);
    const rowH = h / n;
    for (let k = 0; k < n; k++) {
      // Largest value at the top, as every solver writes it.
      const top = y + (n - 1 - k) * rowH;
      const t = (k + 0.5) / n;
      parts.push(
        `<rect x="${f(x)}" y="${f(top)}" width="${f(barW)}" height="${f(rowH)}" ` +
          `fill="${hex(bandColor(cmap, t, n))}" stroke="${INK}" stroke-width="${f(fs * 0.04)}"/>`,
      );
    }
  } else {
    const id = "condRamp";
    const stops = Array.from({ length: 17 }, (_, i) => {
      const t = i / 16;
      return `<stop offset="${f(100 * t)}%" stop-color="${hex(cmap(1 - t))}"/>`;
    }).join("");
    parts.push(
      `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient></defs>` +
        `<rect x="${f(x)}" y="${f(y)}" width="${f(barW)}" height="${f(h)}" fill="url(#${id})" ` +
        `stroke="${INK}" stroke-width="${f(fs * 0.04)}"/>`,
    );
  }
  const ticks = o.load
    ? [0, 0.5, 1, 1.5, 2].map((value) => ({ value, pos: value / 2 }))
    : scaleTicks(o.scale, o.levels);
  const dec = o.load ? 1 : decimals;
  for (const tk of ticks) {
    const ty = y + (1 - tk.pos) * h;
    const word = o.load ? (tk.value === 1 ? o.load.even : tk.value === 2 ? o.load.double : "") : "";
    parts.push(
      `<line x1="${f(x + barW)}" y1="${f(ty)}" x2="${f(x + barW + fs * 0.3)}" y2="${f(ty)}" ` +
        `stroke="${INK}" stroke-width="${f(fs * 0.05)}"/>` +
        `<text x="${f(x + barW + fs * 0.45)}" y="${f(ty + fs * 0.3)}" font-family="${SERIF}" ` +
        `font-size="${f(fs * 0.82)}" fill="${INK}">${esc(fmtTick(tk.value, o.scale.log, dec))}${word ? `  ${esc(word)}` : ""}</text>`,
    );
  }
  return parts.join("");
}

export function buildConductionFigureSvg(o: ConductionFigureInput): string {
  const k = o.st.k;
  const fs = o.st.font * k;
  const images = imagePanel(o.png, o.panel.x, o.panel.y, o.panel.w, o.panel.h);
  const body: string[] = [];

  // Annotations: a short leader down to the anchor and the text above it, on
  // a white ground so it reads over the coloured model.
  for (const a of o.annotations) {
    const p = o.project(a.anchor);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const size = fs * 0.9;
    const lift = fs * 0.9;
    const base = p.y - lift * 0.75;
    const w = labelWidth(a.text.replace(/_/g, ""), size) + size * 0.5;
    body.push(
      `<line x1="${f(p.x)}" y1="${f(p.y)}" x2="${f(p.x)}" y2="${f(p.y - lift * 0.55)}" ` +
        `stroke="${INK}" stroke-width="${f(0.6 * o.st.line * k)}"/>` +
        `<rect x="${f(p.x - w / 2)}" y="${f(base - size * 0.86)}" width="${f(w)}" height="${f(size * 1.18)}" ` +
        `rx="${f(size * 0.15)}" fill="#ffffff" fill-opacity="0.88" stroke="${INK}" stroke-width="${f(0.35 * o.st.line * k)}"/>` +
        `<text x="${f(p.x)}" y="${f(base)}" text-anchor="middle" font-family="${SERIF}" ` +
        `font-size="${f(size)}" fill="${INK}">${mathSvg(a.text)}</text>`,
    );
  }

  body.push(axisTriad(o.axisAnchor, o.axes, o.st));

  if (o.legend) {
    const lx = o.panel.x + o.panel.w + fs * 0.8;
    // Characters of note text that fit the column beside the panel.
    const noteChars = Math.max(16, Math.floor((o.w - lx - fs * 0.4) / (fs * 0.72 * 0.5)));
    let ly = o.panel.y + o.panel.h * 0.1;
    body.push(
      `<text x="${f(lx)}" y="${f(ly)}" font-family="${SERIF}" font-size="${f(fs)}" fill="${INK}">` +
        `${mathSvg(o.legend.title)}</text>`,
    );
    ly += fs * 0.35;
    for (const line of wrap(o.legend.note, noteChars)) {
      ly += fs * 0.95;
      body.push(
        `<text x="${f(lx)}" y="${f(ly)}" font-family="${SERIF}" font-size="${f(fs * 0.72)}" fill="${INK}">` +
          `${mathSvg(line)}</text>`,
      );
    }
    ly += fs * 0.9;
    const barH = Math.min(o.panel.h * 0.55, fs * 1.55 * Math.max(6, o.legend.levels || 10));
    body.push(colourBar(o.legend, lx, ly, barH, fs));
    ly += barH + fs * 1.4;
    if (o.legend.load) {
      const barW = fs * 1.35;
      body.push(
        `<rect x="${f(lx)}" y="${f(ly - fs * 0.72)}" width="${f(barW)}" height="${f(fs * 0.8)}" fill="${o.legend.load.noneColour}" ` +
          `stroke="${INK}" stroke-width="${f(fs * 0.04)}"/>` +
          `<text x="${f(lx + barW + fs * 0.45)}" y="${f(ly)}" font-family="${SERIF}" font-size="${f(fs * 0.78)}" fill="${INK}">` +
          `${mathSvg(o.legend.load.none)}</text>`,
      );
      ly += fs * 1.3;
    }
    if (o.legend.vectors) {
      const ax = lx;
      const ay = ly - fs * 0.3;
      body.push(
        `<line x1="${f(ax)}" y1="${f(ay)}" x2="${f(ax + fs * 1.6)}" y2="${f(ay)}" stroke="${INK}" stroke-width="${f(fs * 0.08)}"/>` +
          `<path d="M${f(ax + fs * 2.0)} ${f(ay)}L${f(ax + fs * 1.5)} ${f(ay - fs * 0.22)}L${f(ax + fs * 1.5)} ${f(ay + fs * 0.22)}Z" fill="${INK}"/>` +
          `<text x="${f(ax + fs * 2.4)}" y="${f(ay + fs * 0.28)}" font-family="${SERIF}" font-size="${f(fs * 0.78)}" fill="${INK}">` +
          `${mathSvg(o.legend.vectors)}</text>`,
      );
      ly += fs * 1.2;
    }
    if (o.legend.contacts) {
      const lines = wrap(o.legend.contacts, noteChars);
      body.push(
        `<circle cx="${f(lx + fs * 0.45)}" cy="${f(ly - fs * 0.32)}" r="${f(fs * 0.26)}" fill="${INK}"/>`,
      );
      for (const line of lines) {
        body.push(
          `<text x="${f(lx + fs * 1.1)}" y="${f(ly)}" font-family="${SERIF}" font-size="${f(fs * 0.72)}" fill="${INK}">` +
            `${mathSvg(line)}</text>`,
        );
        ly += fs * 0.95;
      }
      ly += fs * 0.35;
    }
    for (const line of o.caption) {
      body.push(
        `<text x="${f(lx)}" y="${f(ly)}" font-family="${SERIF}" font-size="${f(fs * 0.78)}" fill="${INK}">` +
          `${mathSvg(line)}</text>`,
      );
      ly += fs * 1.05;
    }
  } else if (o.caption.length > 0) {
    let ly = o.panel.y + o.panel.h - fs * 0.6 * o.caption.length;
    for (const line of o.caption) {
      body.push(
        `<text x="${f(o.panel.x + o.panel.w - fs * 0.5)}" y="${f(ly)}" text-anchor="end" font-family="${SERIF}" ` +
          `font-size="${f(fs * 0.78)}" fill="${INK}">${mathSvg(line)}</text>`,
      );
      ly += fs * 1.05;
    }
  }

  return assembleFigureSvg({ w: o.w, h: o.h, images, body: body.join(""), title: o.title, titlePt: o.titlePt });
}

/** `σ_eff/σ_s = 0.188`, the way the result line prints it. */
export function resultLine(sigmaRatio: number): string {
  return `σ_eff/σ_s = ${fmtSig(sigmaRatio)}`;
}
