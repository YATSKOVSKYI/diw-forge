// Assembling the FEM figure: one row per section, a shared legend, and enough
// annotation that the figure can be read without the caption.
//
// The layout is the one a reader of this literature already knows. Each row
// answers three questions in order, left to right: *where* was the cut taken
// (the body with the plane drawn on it), *what* does the field do on it (the
// section with its vectors), and *what does that look like close up* (the
// detail circle). One legend serves every row, because a legend that changes
// between panels invites the reader to compare things that are not comparable.
//
// Everything except the rendered body is vector. See `femFigure.ts` for why.

import { slice as fetchSlice, glyphs as fetchGlyphs } from "./ansysGrid";
import type { GridSummary } from "./ansysGrid";
import {
  buildSection,
  fitSection,
  outlineSvg,
  fillSvg,
  arrowsSvg,
  legendSvg,
  legendWidth,
  makeBandScale,
  planeQuad,
  planeSvg,
  magnifier,
  scaleBar,
  type BandScale,
  type RampName,
  type SectionData,
  type SectionStyle,
  type Vec3,
} from "./femFigure";
import { assembleFigureSvg, imagePanel, panelLabel, axisTriad, type FigStyle } from "./figureSvg";

const SERIF = "Times New Roman, Times, serif";
const INK = "#1c2530";
const f = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "0");

/** One cut through the body. */
export interface FemSection {
  id: string;
  /** 0 = X, 1 = Y, 2 = Z. */
  axis: 0 | 1 | 2;
  /** Where along that axis, as a fraction of the field's own extent. */
  posFrac: number;
  /** Caption written under the row, e.g. "Oblique section A–A". */
  caption: string;
  /** Centre of the detail circle, in fractions of the section. */
  detailU: number;
  detailV: number;
  /** Radius of the detail circle as a fraction of the section's short side. */
  detailR: number;
}

export interface FemFigureSettings {
  sections: FemSection[];

  // What is drawn
  showBody: boolean;
  showPlane: boolean;
  showSection: boolean;
  showDetail: boolean;
  showLegend: boolean;
  showAxes: boolean;
  showScaleBar: boolean;
  panelLabels: boolean;

  // Field sampling
  sliceRefine: number;
  arrowBudget: number;
  /** Half-thickness of the slab the arrows are taken from, in millimetres. */
  slabMm: number;
  /** Drop arrows below this fraction of the peak, to keep the air clean. */
  minMagnitudeFrac: number;

  // Colour
  bands: number;
  log: boolean;
  ramp: RampName;
  /** null means "take it from the data", between the two percentiles below. */
  scaleMin: number | null;
  scaleMax: number | null;
  /** Percentiles the automatic range spans. Using the outright minimum and
   *  maximum spends most of the scale on a handful of cells and leaves every
   *  band but the top two unused. */
  rangeLoPct: number;
  rangeHiPct: number;
  legendTitle: string;
  legendUnit: string;
  vectorSymbol: string;
  legendBoxed: boolean;
  legendDigits: number;

  // Arrows
  arrowMode: "rank" | "linear" | "uniform";
  /** Longest arrow, in millimetres of the model. */
  arrowMax: number;
  arrowWidth: number;
  /** Head length as a fraction of the arrow. */
  arrowHead: number;
  colorArrows: boolean;
  arrowColor: string;
  markOutOfPlane: boolean;

  // Section body
  fillSection: boolean;
  fillOpacity: number;
  outlineWidth: number;
  /** Corner-cutting passes over the outline; zero keeps the mask's own line. */
  outlineSmooth: number;

  // Plane overlay
  planeColor: string;
  planeOpacity: number;
  /** Cut the rendered body open at the section plane. */
  cutBody: boolean;
  /** Which half of the body survives the cut. */
  cutKeep: "below" | "above";

  // Detail
  detailZoom: number;

  // Typography
  font: number;
  titlePt: number;
  labelPt: number;
  title: string;
}

export const DEFAULT_FEM_FIGURE: FemFigureSettings = {
  sections: [
    { id: "a", axis: 2, posFrac: 0.5, caption: "", detailU: 0.5, detailV: 0.5, detailR: 0.12 },
  ],
  showBody: true,
  showPlane: true,
  showSection: true,
  showDetail: true,
  showLegend: true,
  showAxes: true,
  showScaleBar: false,
  panelLabels: true,

  sliceRefine: 3,
  arrowBudget: 4000,
  slabMm: 0.15,
  minMagnitudeFrac: 0.0,

  bands: 11,
  log: true,
  ramp: "solver",
  scaleMin: null,
  scaleMax: null,
  rangeLoPct: 2,
  rangeHiPct: 99.5,
  legendTitle: "|J|",
  legendUnit: "A m⁻²",
  vectorSymbol: "J",
  legendBoxed: true,
  legendDigits: 3,

  arrowMode: "rank",
  arrowMax: 0.4,
  arrowWidth: 0.35,
  arrowHead: 0.34,
  colorArrows: true,
  arrowColor: "#e2761b",
  markOutOfPlane: true,

  fillSection: false,
  fillOpacity: 1,
  outlineWidth: 0.6,
  outlineSmooth: 0,

  planeColor: "#2f6fd0",
  planeOpacity: 0.35,
  cutBody: true,
  cutKeep: "below",

  detailZoom: 5,

  font: 9,
  titlePt: 12,
  labelPt: 13,
  title: "",
};

/** Everything one row needs, fetched once. */
export interface RowData {
  section: FemSection;
  data: SectionData;
  /** World position of the plane along its axis. */
  world: number;
  /** Order statistics of |J| over the arrows, for rank-based lengths. */
  quantiles: number[];
}

/**
 * Pull the field data for every row.
 *
 * Arrows are taken from a **slab** around the plane rather than from the plane
 * itself. A plane has no thickness, so nothing would land exactly on it; the
 * slab is what makes the arrow field a section rather than an empty page. Its
 * thickness is a setting, because too thin gives a sparse picture and too thick
 * shows structure from somewhere the caption does not mention.
 */
export async function fetchRows(
  id: number,
  field: GridSummary,
  s: FemFigureSettings,
): Promise<RowData[]> {
  const rows: RowData[] = [];
  for (const sec of s.sections) {
    const lo = field.boundsMin[sec.axis];
    const hi = field.boundsMax[sec.axis];
    const world = lo + (hi - lo) * Math.min(Math.max(sec.posFrac, 0), 1);

    const sl = await fetchSlice(id, sec.axis, world, s.sliceRefine);
    let gl = null;
    try {
      gl = await fetchGlyphs(id, {
        budget: s.arrowBudget,
        stride: null,
        placement: "poisson",
        colorBy: "magnitude",
        weightBy: "curvature",
        axis: 0,
        minMagnitudeFrac: s.minMagnitudeFrac,
        minColorPercentile: 0,
        clipAxis: sec.axis,
        clipPos: world,
        clipThickness: s.slabMm,
      });
    } catch {
      gl = null;
    }
    const data = buildSection(sl, gl);
    rows.push({
      section: sec,
      data,
      world,
      quantiles: gl ? gl.meta.magnitudeQuantiles : [],
    });
  }
  return rows;
}

/** Range the colour scale should cover, from the data unless overridden. */
export function scaleFromRows(rows: RowData[], s: FemFigureSettings): BandScale {
  // Percentiles, not extremes. The solver returns order statistics of the
  // magnitude with every glyph request; a scale run from the outright minimum
  // to the outright maximum puts almost every arrow in the top two bands and
  // leaves the rest of the legend decorative.
  const at = (q: number[], pct: number) =>
    q.length ? q[Math.min(q.length - 1, Math.max(0, Math.round((pct / 100) * (q.length - 1))))] : NaN;

  let lo = Infinity;
  let hi = -Infinity;
  let haveQ = false;
  for (const r of rows) {
    const q = r.quantiles.filter((x) => Number.isFinite(x) && x > 0);
    if (q.length > 2) {
      haveQ = true;
      lo = Math.min(lo, at(q, s.rangeLoPct));
      hi = Math.max(hi, at(q, s.rangeHiPct));
    }
  }
  if (!haveQ) {
    for (const r of rows) {
      if (Number.isFinite(r.data.min)) lo = Math.min(lo, r.data.min);
      if (Number.isFinite(r.data.max)) hi = Math.max(hi, r.data.max);
    }
  }
  if (!Number.isFinite(lo)) lo = 0;
  if (!Number.isFinite(hi)) hi = 1;
  return makeBandScale(s.scaleMin ?? lo, s.scaleMax ?? hi, s.bands, s.log, s.ramp);
}

export interface BodyView {
  png: string;
  project: (p: Vec3) => { x: number; y: number };
  axes: Record<"x" | "y" | "z", { sx: number; sy: number; depth: number }>;
  width: number;
  height: number;
}

const AXIS_NAME = ["x", "y", "z"] as const;

/**
 * Draw the whole figure.
 *
 * A row's body may be null — the figure is still worth having without the
 * rendered model, and refusing to draw anything because the viewport was not
 * ready is worse than a figure with two columns instead of three.
 */
export function buildFemFigureSvg(o: {
  rows: RowData[];
  scale: BandScale;
  settings: FemFigureSettings;
  /** One rendered body per row: each row is cut at its own plane. */
  bodies: (BodyView | null)[];
  field: GridSummary;
  /** Document width in points. */
  width: number;
}): { svg: string; width: number; height: number } {
  const s = o.settings;

  // Column widths as fractions of the page. Any column that is switched off
  // gives its share back to the others rather than leaving a hole.
  const W = o.width;
  const gap = W * 0.012;
  // The legend takes exactly what its numbers need; the panels share the rest.
  // Giving it a fraction of the page instead makes it grow with the figure for
  // no reason and crowd out the thing being illustrated.
  const legendW = s.showLegend ? legendWidth(s.font, s.legendDigits, s.legendBoxed) : 0;
  const want = {
    body: s.showBody ? 1.05 : 0,
    section: s.showSection ? 0.95 : 0,
    detail: s.showDetail ? 0.95 : 0,
  };
  const total = want.body + want.section + want.detail || 1;
  const usable = W - gap * 3 - W * 0.04 - legendW;
  const col = {
    body: (want.body / total) * usable,
    section: (want.section / total) * usable,
    detail: (want.detail / total) * usable,
    legend: legendW,
  };

  // Row height follows the tallest thing in it: the section's own aspect.
  const aspect = o.rows.map((r) => (r.data.nv - 1) / Math.max(1, r.data.nu - 1));
  const rowH = o.rows.map((_, i) => {
    const secW = col.section || col.detail || col.body;
    return Math.min(Math.max(secW * (aspect[i] || 1), W * 0.16), W * 0.42);
  });
  const titleH = s.title ? s.titlePt * 2.4 : W * 0.012;
  const capH = o.rows.some((r) => r.section.caption) ? s.font * 2.0 : s.font * 0.6;
  const H = titleH + rowH.reduce((a, b) => a + b + capH, 0) + W * 0.02;

  const st: FigStyle = {
    k: 1,
    line: 0.8,
    axisLine: 0.7,
    font: s.font,
    axisFont: s.font,
    arrowSize: 1,
    axisArrowSize: 1,
  };

  let images = "";
  let bodySvg = "";
  let y = titleH;
  const letters = "abcdefghijkl";

  o.rows.forEach((row, i) => {
    const h = rowH[i];
    let x = W * 0.02;

    // ── the body, with the plane drawn where the cut was taken ───────────────
    const body = o.bodies[i] ?? null;
    if (s.showBody) {
      if (body) {
        images += imagePanel(body.png, x, y, col.body, h);
        if (s.showPlane) {
          const sx = col.body / body.width;
          const sy = h / body.height;
          const project = (p: Vec3) => {
            const q = body.project(p);
            return { x: x + q.x * sx, y: y + q.y * sy };
          };
          const quad = planeQuad(
            o.field.boundsMin as Vec3,
            o.field.boundsMax as Vec3,
            row.section.axis,
            row.world,
          );
          bodySvg += planeSvg(quad, project, {
            fill: s.planeColor,
            fillOpacity: s.planeOpacity,
            stroke: s.planeColor,
            width: st.line,
          });
          // Name the plane once, on the first row, the way the reference does.
          if (i === 0) {
            const p0 = project(quad[3]);
            bodySvg +=
              `<path d="M${f(p0.x)} ${f(p0.y)}L${f(p0.x - col.body * 0.16)} ${f(p0.y - h * 0.12)}" ` +
              `stroke="${INK}" stroke-width="${f(st.line)}" fill="none"/>` +
              `<circle cx="${f(p0.x)}" cy="${f(p0.y)}" r="${f(s.font * 0.16)}" fill="${INK}"/>` +
              `<text x="${f(p0.x - col.body * 0.17)}" y="${f(p0.y - h * 0.125)}" text-anchor="end" ` +
              `font-family="${SERIF}" font-size="${f(s.font)}" fill="${INK}">clipping plane</text>`;
          }
        }
        if (s.showAxes) {
          const axes = {
            x: { x: body.axes.x.sx, y: body.axes.x.sy, depth: body.axes.x.depth },
            y: { x: body.axes.y.sx, y: body.axes.y.sy, depth: body.axes.y.depth },
            z: { x: body.axes.z.sx, y: body.axes.z.sy, depth: body.axes.z.depth },
          };
          bodySvg += axisTriad({ x: x + col.body * 0.12, y: y + h * 0.86 }, axes, st);
        }
      } else {
        bodySvg +=
          `<rect x="${f(x)}" y="${f(y)}" width="${f(col.body)}" height="${f(h)}" fill="none" ` +
          `stroke="${INK}" stroke-width="${f(st.line)}" stroke-dasharray="4 3" opacity="0.4"/>` +
          `<text x="${f(x + col.body / 2)}" y="${f(y + h / 2)}" text-anchor="middle" ` +
          `font-family="${SERIF}" font-size="${f(s.font)}" fill="${INK}" opacity="0.6">no 3-D view</text>`;
      }
      if (s.panelLabels) {
        bodySvg += panelLabel(x + s.font * 0.2, y + s.labelPt, `(${letters[i]})`, st, s.labelPt);
      }
      x += col.body + gap;
    }

    // ── the section itself ───────────────────────────────────────────────────
    let secStyle: SectionStyle | null = null;
    let secContent = "";
    if (s.showSection || s.showDetail) {
      const rect = { x, y, w: col.section || col.detail, h };
      secStyle = fitSection(row.data, rect, Math.min(rect.w, rect.h) * 0.04);
      secStyle.outlineWidth = s.outlineWidth;
      secStyle.outlineSmooth = s.outlineSmooth;
      secStyle.fill = s.fillSection ? o.scale : null;
      secStyle.fillOpacity = s.fillOpacity;
      secStyle.arrowMode = s.arrowMode;
      secStyle.arrowMax = s.arrowMax;
      secStyle.arrowWidth = s.arrowWidth;
      secStyle.arrowHead = s.arrowHead;
      secStyle.arrowScale = s.colorArrows ? o.scale : null;
      secStyle.arrowColor = s.arrowColor;
      secStyle.markOutOfPlane = s.markOutOfPlane;
      secContent =
        fillSvg(row.data, secStyle) +
        outlineSvg(row.data, secStyle) +
        arrowsSvg(row.data, secStyle, row.quantiles);
    }

    if (s.showSection && secStyle) {
      bodySvg += secContent;
      if (s.showScaleBar) {
        const pxPerMm = secStyle.scale / (row.data.mmPerU || 1);
        bodySvg += scaleBar({
          x: x + col.section * 0.55,
          y: y + h - s.font * 0.5,
          pxPerMm,
          font: s.font * 0.85,
        });
      }
      // Which way is which on the section, named after the world axes the
      // plane is spanned by.
      if (s.showAxes) {
        const a1 = row.section.axis === 0 ? 1 : 0;
        const a2 = row.section.axis === 2 ? 1 : 2;
        // Bottom-left, clear of the panel label at the top and of the scale
        // bar on the right. Two annotations landing on the same corner is how
        // the first version came out unreadable.
        const bx = x + col.section * 0.04;
        const by = y + h - s.font * 0.9;
        const L = s.font * 1.7;
        bodySvg +=
          `<path d="M${f(bx)} ${f(by)}h${f(L)}M${f(bx)} ${f(by)}v${f(-L)}" stroke="${INK}" ` +
          `stroke-width="${f(st.axisLine ?? 0.7)}" fill="none"/>` +
          `<text x="${f(bx + L + s.font * 0.3)}" y="${f(by + s.font * 0.3)}" font-family="${SERIF}" ` +
          `font-size="${f(s.font)}" font-style="italic" fill="${INK}">${AXIS_NAME[a1]}</text>` +
          `<text x="${f(bx - s.font * 0.15)}" y="${f(by - L - s.font * 0.25)}" text-anchor="middle" ` +
          `font-family="${SERIF}" font-size="${f(s.font)}" font-style="italic" fill="${INK}">${AXIS_NAME[a2]}</text>`;
      }
      if (s.panelLabels && !s.showBody) {
        bodySvg += panelLabel(x + s.font * 0.2, y + s.labelPt, `(${letters[i]})`, st, s.labelPt);
      }
      x += col.section + gap;
    }

    // ── the detail circle ────────────────────────────────────────────────────
    if (s.showDetail && secStyle) {
      const short = Math.min(col.section || col.detail, h);
      const cu = row.section.detailU * (row.data.nu - 1);
      const cv = row.section.detailV * (row.data.nv - 1);
      const fromX = secStyle.ox + cu * secStyle.scale;
      const fromY = secStyle.oy + (secStyle.flipV ? row.data.nv - 1 - cv : cv) * secStyle.scale;
      const fromR = Math.max(2, row.section.detailR * short);
      const toR = Math.min(col.detail, h) * 0.45;
      const toX = x + col.detail / 2;
      const toY = y + h / 2;
      const z = Math.max(1.2, s.detailZoom);

      // The detail is redrawn at the larger scale rather than scaled up as a
      // group. Same geometry, same code, so it cannot disagree with the
      // overview — but the line weights are set in page units, which a
      // transform would have multiplied along with everything else and left the
      // outline four times too heavy.
      const detailStyle: SectionStyle = {
        ...secStyle,
        scale: secStyle.scale * z,
        ox: toX - cu * secStyle.scale * z,
        oy: toY - (secStyle.flipV ? row.data.nv - 1 - cv : cv) * secStyle.scale * z,
        // Arrow length is measured on the model, so it magnifies by itself.
        // Only the stem weight is a page quantity and needs a nudge.
        arrowWidth: secStyle.arrowWidth * Math.min(z, 2.5),
      };
      const inner =
        fillSvg(row.data, detailStyle) +
        outlineSvg(row.data, detailStyle) +
        arrowsSvg(row.data, detailStyle, row.quantiles);
      bodySvg += magnifier({
        from: { x: fromX, y: fromY, r: fromR },
        to: { x: toX, y: toY, r: toR },
        content: inner,
        clipId: `femdetail-${i}`,
        stroke: INK,
        width: st.line,
      });
      if (s.panelLabels && !s.showBody && !s.showSection) {
        bodySvg += panelLabel(x + s.font * 0.2, y + s.labelPt, `(${letters[i]})`, st, s.labelPt);
      }
      x += col.detail + gap;
    }

    if (row.section.caption) {
      bodySvg +=
        `<text x="${f(W * 0.02 + (col.body + col.section) / 2)}" y="${f(y + h + s.font * 1.4)}" ` +
        `text-anchor="middle" font-family="${SERIF}" font-size="${f(s.font)}" fill="${INK}">` +
        `${row.section.caption.replace(/[<>&]/g, "")}</text>`;
    }

    y += h + capH;
  });

  // ── one legend for the whole figure ────────────────────────────────────────
  if (s.showLegend) {
    const lx = W - W * 0.02 - col.legend;
    const ly = titleH + rowH[0] * 0.06;
    const lh = Math.max(rowH.reduce((a, b) => a + b + capH, 0) * 0.82, W * 0.18);
    bodySvg += legendSvg(o.scale, { x: lx, y: ly, w: col.legend, h: lh }, {
      title: s.legendTitle,
      unit: s.legendUnit,
      vectorSymbol: s.vectorSymbol || undefined,
      font: s.font,
      boxed: s.legendBoxed,
      digits: s.legendDigits,
    });
  }

  const svg = assembleFigureSvg({
    w: W,
    h: H,
    images,
    body: bodySvg,
    title: s.title,
    titlePt: s.titlePt,
  });
  return { svg, width: W, height: H };
}
