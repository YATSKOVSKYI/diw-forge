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

import { slice as fetchSlice, glyphs as fetchGlyphs, bodySection } from "./ansysGrid";
import type { GridSummary } from "./ansysGrid";
import type { AnsysGridState } from "./types";
import {
  buildSection,
  fitSection,
  outlineSvg,
  fillSvg,
  arrowsSvg,
  bandColor,
  legendSvg,
  legendWidth,
  makeBandScale,
  planeQuad,
  magnifier,
  scaleBar,
  type BandScale,
  type RampName,
  type SectionData,
  type SectionStyle,
  type Vec3,
} from "./femFigure";
import { assembleFigureSvg, imagePanel, panelLabel, axisTriad, type FigStyle } from "./figureSvg";
import { sliceMesh, sectionToGridPath, type BodyMesh } from "./femBody";

const SERIF = "Times New Roman, Times, serif";
const INK = "#1c2530";
const f = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "0");
const esc = (t: string) => t.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!);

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
  /** Centre of the section window, in fractions of the model's extent on the
   *  plane. Only used when `sectionSpanMm` crops the panel. */
  windowU: number;
  windowV: number;
}

export interface FemFigureSettings {
  sections: FemSection[];

  /**
   * Where the section panel comes from.
   *
   * `view` renders **the viewport itself**, cut at the section plane and seen
   * down the plane normal: the same arrows, the same glyph shape, the same
   * density, the same shell, the same colours, because it is the same scene
   * and the same renderer. Copying settings between two drawing systems can
   * only ever get close; this is the picture, opened up.
   *
   * `outline` is the vector composition — a cut outline with SVG arrows on it.
   * It scales without limit and every arrow is selectable, but it is a
   * re-drawing, and a re-drawing of a million instanced arrows is not the same
   * object. Choose it when the figure has to survive magnification more than it
   * has to match the screen.
   */
  sectionSource: "view" | "outline";

  /** Pixels across a view-sourced section panel. */
  sectionPixels: number;

  /**
   * Width of the section panel in millimetres of model. 0 shows the whole cut.
   *
   * The single reason a section of this scaffold comes out looking like dust.
   * Measured off the published AEDT panels this figure is compared against:
   * their scale bars say each one spans 1.5-2 mm, and an arrow in them is 3-4 %
   * of the panel's width. Drawn across the whole 15 mm cut the same arrow is
   * 0.9 % — a third of the size, at a tenth of the area per arrow — and no
   * amount of density or colour work makes that legible. A solver figure of a
   * lattice is always a crop of a few cells; this is that crop.
   */
  sectionSpanMm: number;

  /**
   * Keep the figure equal to the Results view, continuously.
   *
   * On by default, and it is the default because the alternative was tried and
   * is worse: as a button you have to remember, the figure sits on whatever it
   * was last set to and quietly publishes a different picture from the one the
   * author checked. Everything `matchFemFigureToView` copies is re-copied
   * whenever the view changes.
   *
   * Turn it off to compose a figure that deliberately differs from the view —
   * a second colour window, another cut — without the view overwriting it.
   */
  followView: boolean;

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
  /** Millimetres the section outline may be moved by dropping points that lie
   *  on the line between their neighbours.
   *
   *  The cut of a tessellated cylinder repeats the same straight line hundreds
   *  of times. At two microns — a fifth of the import's own chord tolerance, and
   *  a fiftieth of a pixel at page size — nothing moves that anyone can see, and
   *  the exported SVG carries thousands of nodes instead of hundreds of
   *  thousands, which is the difference between a file Illustrator opens and one
   *  it stalls on. Zero keeps every point the cut produced. */
  outlineSimplifyMm: number;

  // Plane overlay
  planeColor: string;
  planeOpacity: number;
  /** What the leader in the body panel calls the plane. */
  planeLabel: string;
  /** Cut the rendered body open at the section plane. */
  cutBody: boolean;
  /** Which half of the body survives the cut. */
  cutKeep: "below" | "above";
  /** Fill the cut face, so the section reads as a face and not a hole. */
  capCut: boolean;
  /** Where the camera stands for the body panel, in degrees. */
  bodyAzimuth: number;
  bodyElevation: number;
  bodyColor: string;
  /** How solid the body panel is overall; multiplies both halves. */
  bodyOpacity: number;
  /** How solid each half of the body is, on either side of the section plane.
   *  The near half at zero gives the cut-open view; at a fifth the whole model
   *  stays in the picture with the section legible through it. */
  opacityBelow: number;
  opacityAbove: number;
  /** Draw the section's own arrows inside the body panel, in three dimensions.
   *  Same arrows as the section, projected — not a second sampling. */
  bodyArrows: boolean;
  /**
   * How the body panel is drawn.
   *
   * `shaded` renders it as an image. That is a raster, and it is the right
   * answer here despite the word: a shaded solid is a per-pixel visibility
   * problem, and at the export's own resolution the panel lands at roughly
   * eight hundred dots to the inch, which no reader will out-zoom.
   *
   * `vector` draws every facet as a polygon. It survives magnification, and it
   * costs the model: the mesh has to be decimated to keep the file openable,
   * and at any size that is openable a woodpile stops looking like filaments
   * and starts looking like frosted glass. Kept because the choice should be
   * the author's, not recommended.
   */
  bodyStyle: "shaded" | "vector";
  /** Facets kept when drawing the body as vector. */
  bodyFacets: number;
  /** Pixels across the body render. Higher costs file size and buys zoom. */
  bodyPixels: number;
  /** Hide arrows the body is in front of, so the field reads as being inside
   *  the model rather than painted over it. */
  occludeArrows: boolean;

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
    { id: "a", axis: 2, posFrac: 0.5, caption: "", detailU: 0.5, detailV: 0.5, detailR: 0.12, windowU: 0.5, windowV: 0.5 },
  ],
  followView: true,
  sectionSource: "view",
  sectionPixels: 3000,
  sectionSpanMm: 2.0,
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
  outlineSimplifyMm: 0.002,

  planeColor: "#2f6fd0",
  planeOpacity: 0.35,
  planeLabel: "clipping plane",
  // Not cut by default any more: the half in front of the section is drawn
  // faintly instead of removed, so the whole model stays in the picture and the
  // section still reads through it. `cutBody` remains as the quick way to drop
  // that half entirely.
  cutBody: false,
  cutKeep: "below",
  capCut: true,
  bodyAzimuth: 38,
  bodyElevation: 26,
  bodyColor: "#c8ccd4",
  // Opaque, not translucent. Six layers of filaments seen through each other
  // average out to a grey haze in which nothing is legible. The field still
  // shows: the arrows on the section are drawn wherever the model has a pore
  // and hidden where it has material, which is what a section through a real
  // body looks like.
  bodyOpacity: 1,
  opacityBelow: 1,
  opacityAbove: 0.18,
  bodyArrows: true,
  bodyStyle: "shaded",
  bodyFacets: 24000,
  bodyPixels: 3000,
  occludeArrows: true,

  detailZoom: 5,

  font: 9,
  titlePt: 12,
  labelPt: 13,
  title: "",
};

/**
 * The figure, made into the picture the viewport is showing.
 *
 * A figure that disagrees with the view it was made from is worse than no
 * figure: the author checks the numbers on screen and publishes the other
 * thing. Everything here is a straight copy of a setting that exists on both
 * sides — colour scale, cut plane, arrow rule — so the two cannot drift.
 *
 * Three deliberate exceptions, each because the two media are not the same:
 *
 *  • **Arrow count.** The viewport draws instanced geometry and is happy with a
 *    million; the figure draws one SVG path per arrow, and a hundred thousand
 *    paths is a file no vector editor will open. Capped, and the cap is
 *    reported rather than hidden.
 *  • **Bands.** A continuous ramp on screen is fine because the reader can
 *    hover a value; on paper there is nothing to hover, so a continuous scale
 *    becomes the figure's default band count instead of zero.
 *  • **Arrow length.** On screen it is a fraction of the sample spacing, which
 *    is a quantity the figure does not have until it has sampled; it is
 *    converted through the export's own cell size.
 */
export function matchFemFigureToView(
  view: AnsysGridState,
  field: GridSummary,
  current: FemFigureSettings,
): { patch: Partial<FemFigureSettings>; notes: string[] } {
  const notes: string[] = [];
  const cell = Math.max(...field.step);

  // The cut: same axis, same position along it.
  const sections = current.sections.length
    ? current.sections.map((sec, i) =>
        i === 0 ? { ...sec, axis: view.sliceAxis, posFrac: view.slicePos } : sec,
      )
    : [{ id: "a", axis: view.sliceAxis, posFrac: view.slicePos, caption: "", detailU: 0.5, detailV: 0.5, detailR: 0.12, windowU: 0.5, windowV: 0.5 }];

  const budget = Math.min(Math.round(view.glyphBudget), ARROW_SVG_CEILING);
  if (budget < Math.round(view.glyphBudget)) {
    notes.push(`arrows ${Math.round(view.glyphBudget).toLocaleString()} → ${budget.toLocaleString()}`);
  }

  const arrowMode: FemFigureSettings["arrowMode"] =
    view.glyphLengthMode === "fixed"
      ? "uniform"
      : view.glyphLengthMode === "percentile"
        ? "rank"
        : "linear";

  const bands = view.colorLevels >= 2 ? Math.round(view.colorLevels) : current.bands;
  if (view.colorLevels < 2) notes.push("bands kept: the view's scale is continuous");

  return {
    patch: {
      sections,
      // Colour: the same ramp, the same window, the same axis.
      ramp: view.colormap as RampName,
      bands,
      log: view.logScale,
      scaleMin: view.clampMin,
      scaleMax: view.clampMax,
      // Arrows.
      arrowBudget: budget,
      minMagnitudeFrac: view.glyphMinMagnitudePct / 100,
      arrowMode,
      arrowMax: cell * 4 * view.glyphLengthScale,
      arrowHead: view.flatHeadLength,
      colorArrows: view.glyphColorMode !== "fixed",
      arrowColor: view.glyphColor,
      // The slab the view takes its section arrows from is one cell either way.
      slabMm: cell,
    },
    notes,
  };
}

/** Arrows a figure may carry before the SVG stops being openable.
 *
 *  Not a guess about taste: each arrow is a path with a head, and past this the
 *  exported file runs into tens of megabytes and Illustrator stalls on it. The
 *  viewport's own ceiling is three orders of magnitude higher because it draws
 *  instanced geometry, not paths. */
export const ARROW_SVG_CEILING = 20_000;

/** Everything one row needs, fetched once. */
export interface RowData {
  section: FemSection;
  data: SectionData;
  /** World position of the plane along its axis. */
  world: number;
  /** The slice grid in world coordinates: where node (0,0) sits and what one
   *  step along u and v is worth. Carried so a panel rendered by the 3-D scene
   *  and an outline drawn in grid coordinates can be put on top of each other
   *  without either guessing where the other thinks the model is. */
  gridOrigin: Vec3;
  gridDu: Vec3;
  gridDv: Vec3;
  /** Order statistics of |J| over the arrows, for rank-based lengths. */
  quantiles: number[];
  /** Outline where the plane meets the CAD body, in slice grid coordinates.
   *  Empty when no body was available and the mask contour has to stand in. */
  outline: string;
  /** Where that outline came from, so the figure can be honest about it. */
  outlineSource: "step" | "mask" | "grid";
  /** How the outline was worked out. `union` is the boundary of the material,
   *  with filament crossings resolved; `chain` is the raw triangle cut, which
   *  draws each filament straight through its neighbour and is only used when
   *  the body could not be sectioned on the Rust side. */
  outlineMethod: "union" | "chain" | "none";
  /** Crossing pieces the union removed, and curves that would not close. Both
   *  are worth showing: the first says the union did something, the second that
   *  the body has a hole in it. */
  outlineDropped: number;
  outlineOpen: number;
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
  body: BodyMesh | null,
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
    const gridOrigin = sl.meta.origin as Vec3;
    const gridDu = sl.meta.du as Vec3;
    const gridDv = sl.meta.dv as Vec3;

    // The outline comes from the Rust side, which cuts the body and takes the
    // *union* of what the plane meets. That is the whole difference between a
    // section and a heap of overlapping filament outlines — see `ansys_body`.
    let outline = "";
    let outlineSource: RowData["outlineSource"] = "grid";
    let outlineMethod: RowData["outlineMethod"] = "none";
    let outlineDropped = 0;
    let outlineOpen = 0;
    try {
      const cut = await bodySection(id, sec.axis, world, { simplify: s.outlineSimplifyMm });
      if (cut.loops.length) {
        outline = sectionToGridPath(cut.loops, cut.meta.closed, cut.meta.planeAxes, sl.meta);
        outlineSource = cut.meta.source;
        outlineMethod = "union";
        outlineDropped = cut.meta.interiorDropped;
        outlineOpen = cut.meta.openChains;
      }
    } catch {
      // No body registered on the Rust side — an older session, or the mask
      // surface was never built. The mesh the frontend holds still cuts.
    }
    if (!outline && body) {
      outline = sliceMesh(body, sec.axis, world, sl.meta);
      outlineSource = body.source;
      outlineMethod = outline ? "chain" : "none";
    }
    rows.push({
      section: sec,
      data,
      world,
      quantiles: gl ? gl.meta.magnitudeQuantiles : [],
      outline,
      outlineSource: outline ? outlineSource : "grid",
      outlineMethod,
      outlineDropped,
      outlineOpen,
      gridOrigin,
      gridDu,
      gridDv,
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

/**
 * The viewport, rendered down a section plane's normal and cut at it.
 *
 * `project` maps a world point into this panel's own pixel coordinates, which
 * is what lets the detail circle magnify a named place on the model rather than
 * a guessed fraction of the image.
 */
export interface SectionView {
  png: string;
  width: number;
  height: number;
  project: (p: Vec3) => { x: number; y: number };
  /** The same scene rendered again over the detail circle's own, smaller
   *  region. Rendering twice is what makes the circle a magnification instead
   *  of an enlargement of the panel's pixels. */
  detail?: {
    png: string;
    width: number;
    height: number;
    project: (p: Vec3) => { x: number; y: number };
  } | null;
}

export interface BodyView {
  /** Raster panel, when the body was rendered as an image. */
  png?: string;
  /** Whether a world point is in front of the body. Absent means "always". */
  visibleAt?: (p: Vec3) => boolean;
  /** Vector panel, drawn in a `0 0 width height` box. */
  svg?: string;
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
  /** One rendered viewport per row, when the section is drawn from the view. */
  sectionViews?: (SectionView | null)[];
  field: GridSummary;
  /** Extent of the body actually drawn. The CAD is not always exactly the box
   *  the field was exported over, and framing the picture on the wrong one
   *  crops the model or leaves it swimming. */
  bodyBBox?: [Vec3, Vec3];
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
  // A windowed panel is square by construction; the grid's own aspect describes
  // the whole cut and would set the row height for a panel that is not shown.
  const windowed = s.sectionSource === "view" && s.sectionSpanMm > 0;
  const aspect = o.rows.map((r) =>
    windowed ? 1 : (r.data.nv - 1) / Math.max(1, r.data.nu - 1),
  );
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
        // One uniform fit for the panel, used by the picture *and* by every
        // annotation drawn over it.
        //
        // The raster is placed with `preserveAspectRatio`, which scales it
        // uniformly and centres it. Projecting the arrows with a separate
        // stretch-to-fit — which is what this did — puts them at a different
        // scale from the body they belong to, and the field ends up floating
        // around the model instead of inside it. The vector panel had the
        // matching fault from the other side: stretched to the box, so the
        // model itself came out squashed.
        const bs = Math.min(col.body / body.width, h / body.height);
        const bw = body.width * bs;
        const bh = body.height * bs;
        const bx = x + (col.body - bw) / 2;
        const by = y + (h - bh) / 2;
        const onPanel = (p: Vec3) => {
          const q = body.project(p);
          return { x: bx + q.x * bs, y: by + q.y * bs };
        };

        if (body.png) {
          images += imagePanel(body.png, bx, by, bw, bh);
        } else if (body.svg) {
          // The vector panel goes in by transform rather than as an <image>
          // box, so its coordinates stay in the same document as the rest of
          // the annotations and nothing is resampled.
          bodySvg +=
            `<g transform="translate(${f(bx)} ${f(by)}) scale(${bs.toFixed(5)})">` +
            body.svg +
            `</g>`;
        }
        if (s.showPlane) {
          // The plane itself is drawn inside the render, where the depth buffer
          // can put the body in front of it. All that is left here is saying
          // what it is — and that has to be vector, so it stays legible and
          // editable at print size.
          const project = onPanel;
          const bb = o.bodyBBox ?? [o.field.boundsMin as Vec3, o.field.boundsMax as Vec3];
          const quad = planeQuad(
            bb[0],
            bb[1],
            row.section.axis,
            row.world,
          );
          if (i === 0) {
            // Anchor on whichever corner of the plane sits highest on the page,
            // so the leader always leaves the body upwards into clear paper
            // instead of crossing it.
            const p0 = quad
              .map(project)
              .reduce((best, q) => (q.y < best.y ? q : best));
            const lx = p0.x + col.body * 0.1;
            const ly = p0.y - h * 0.12;
            bodySvg +=
              `<path d="M${f(p0.x)} ${f(p0.y)}L${f(lx)} ${f(ly)}" ` +
              `stroke="${INK}" stroke-width="${f(st.line)}" fill="none"/>` +
              `<circle cx="${f(p0.x)}" cy="${f(p0.y)}" r="${f(s.font * 0.16)}" fill="${INK}"/>` +
              `<text x="${f(lx + s.font * 0.3)}" y="${f(ly + s.font * 0.32)}" text-anchor="start" ` +
              `font-family="${SERIF}" font-size="${f(s.font)}" fill="${INK}">${esc(s.planeLabel)}</text>`;
          }
        }
        // The section's arrows, drawn into the body panel in three dimensions.
        // Vector, so they survive being zoomed into; the same arrows as the
        // section beside them, projected rather than sampled again.
        if (s.bodyArrows && row.data.arrows.length) {
          const project = onPanel;
          // One millimetre of model, measured on this panel, so the arrows are
          // the same physical length here as in the section.
          const p0 = project([0, 0, 0]);
          const p1 = project([1, 0, 0]);
          const p2 = project([0, 1, 0]);
          const p3 = project([0, 0, 1]);
          const ptPerMm = Math.max(
            Math.hypot(p1.x - p0.x, p1.y - p0.y),
            Math.hypot(p2.x - p0.x, p2.y - p0.y),
            Math.hypot(p3.x - p0.x, p3.y - p0.y),
          );
          const qs = row.quantiles;
          const rank = (m: number) => {
            if (qs.length < 3) return 1;
            let lo2 = 0;
            let hi2 = qs.length - 1;
            while (lo2 < hi2) {
              const mid = (lo2 + hi2) >> 1;
              if (qs[mid] < m) lo2 = mid + 1;
              else hi2 = mid;
            }
            return lo2 / (qs.length - 1);
          };
          const parts: string[] = [];
          for (const a of row.data.arrows) {
            if (s.occludeArrows && body.visibleAt && !body.visibleAt(a.world)) continue;
            const t = s.arrowMode === "uniform" ? 1 : rank(a.mag);
            const L = s.arrowMax * Math.max(0.12, t);
            const tip: Vec3 = [
              a.world[0] + a.dir[0] * L,
              a.world[1] + a.dir[1] * L,
              a.world[2] + a.dir[2] * L,
            ];
            const A = project(a.world);
            const B = project(tip);
            const dx = B.x - A.x;
            const dy = B.y - A.y;
            const len = Math.hypot(dx, dy);
            if (len < 0.05) continue;
            const ux = dx / len;
            const uy = dy / len;
            const head = len * Math.min(Math.max(s.arrowHead, 0.05), 0.6);
            const hx = B.x - ux * head;
            const hy = B.y - uy * head;
            const hw = head * 0.42;
            const col2 = s.colorArrows ? bandColor(o.scale, a.mag) : s.arrowColor;
            parts.push(
              `<path d="M${f(A.x)} ${f(A.y)}L${f(hx)} ${f(hy)}" stroke="${col2}" ` +
                `stroke-width="${f(s.arrowWidth)}" fill="none" stroke-linecap="round"/>` +
                `<path d="M${f(B.x)} ${f(B.y)}L${f(hx - uy * hw)} ${f(hy + ux * hw)}` +
                `L${f(hx + uy * hw)} ${f(hy - ux * hw)}Z" fill="${col2}" stroke="none"/>`,
            );
          }
          const _ = ptPerMm;
          void _;
          bodySvg += parts.join("");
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
    //
    // Two sources, and they are not two styles of the same drawing. `view` is
    // the scene itself, cut; `outline` re-draws the cut as vector. Everything
    // below that positions a panel is shared; only what goes inside it differs.
    const secView = s.sectionSource === "view" ? (o.sectionViews?.[i] ?? null) : null;
    let secStyle: SectionStyle | null = null;
    let secContent = "";
    if ((s.showSection || s.showDetail) && !secView) {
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
        outlineSvg(row.data, secStyle, row.outline) +
        arrowsSvg(row.data, secStyle, row.quantiles);
    }

    // Where a view panel sits on the page, and how the model maps onto it.
    // `preserveAspectRatio` fits the render uniformly and centres it, so the
    // same fit has to be reproduced here or every annotation lands off the
    // model it points at.
    const viewRect = (() => {
      if (!secView) return null;
      const w = col.section || col.detail;
      const sc = Math.min(w / secView.width, h / secView.height);
      return {
        sc,
        w: secView.width * sc,
        h: secView.height * sc,
        x: x + (w - secView.width * sc) / 2,
        y: y + (h - secView.height * sc) / 2,
      };
    })();
    /** A world point in page coordinates, on the view panel. */
    const onView = (p: Vec3) => {
      const q = secView!.project(p);
      return { x: viewRect!.x + q.x * viewRect!.sc, y: viewRect!.y + q.y * viewRect!.sc };
    };

    /** The grid-to-page mapping of a render, taken from its own projection.
     *
     *  Derived rather than assumed: the render is an axis-aligned orthographic
     *  view, so grid u and v land on page x and y (up to a flip), and three
     *  projected points fix the mapping exactly. Assuming it instead would put
     *  the cut line a few tenths of a millimetre off the material it is the
     *  edge of, which is precisely the error a section figure exists to
     *  rule out. */
    const styleForView = (
      view: { project: (p: Vec3) => { x: number; y: number } },
      rect: { x: number; y: number; sc: number },
    ): SectionStyle | null => {
      const at = (u: number, v: number): Vec3 => [
        row.gridOrigin[0] + row.gridDu[0] * u + row.gridDv[0] * v,
        row.gridOrigin[1] + row.gridDu[1] * u + row.gridDv[1] * v,
        row.gridOrigin[2] + row.gridDu[2] * u + row.gridDv[2] * v,
      ];
      const onPage = (p: Vec3) => {
        const q = view.project(p);
        return { x: rect.x + q.x * rect.sc, y: rect.y + q.y * rect.sc };
      };
      const p00 = onPage(at(0, 0));
      const p10 = onPage(at(1, 0));
      const p01 = onPage(at(0, 1));
      const sx = p10.x - p00.x;
      const sy = p01.y - p00.y;
      // u must run along the page's x and v along its y, or this is not the
      // view this outline belongs on and drawing it would be a fiction.
      if (Math.abs(sx) < 1e-9 || Math.abs(sy) < 1e-9) return null;
      if (Math.abs(p10.y - p00.y) > Math.abs(sx) * 0.05) return null;
      if (Math.abs(p01.x - p00.x) > Math.abs(sy) * 0.05) return null;
      const flipV = sy < 0;
      const scale = Math.abs(sx);
      return {
        scale,
        ox: p00.x,
        oy: flipV ? p00.y - (row.data.nv - 1) * scale : p00.y,
        flipV,
        outlineWidth: s.outlineWidth,
        outlineColor: INK,
        outlineSmooth: s.outlineSmooth,
        fill: null,
        fillOpacity: 0,
        arrowWidth: s.arrowWidth,
        arrowMax: s.arrowMax,
        arrowMode: s.arrowMode,
        arrowScale: null,
        arrowColor: s.arrowColor,
        arrowHead: s.arrowHead,
        markOutOfPlane: false,
      } as SectionStyle;
    };

    if (s.showSection && secView && viewRect) {
      images += imagePanel(secView.png, viewRect.x, viewRect.y, viewRect.w, viewRect.h);
      // The cut line, as a line. The panel underneath is the scene; this is the
      // boundary of the material on the plane, vector, at whatever weight the
      // author set — the one thing a rendered view cannot give you and the one
      // a section figure is judged on.
      if (s.outlineWidth > 0 && row.outline) {
        const os = styleForView(secView, viewRect);
        if (os) {
          // Clipped to the panel. The outline is the cut of the **whole** body,
          // in grid coordinates that span the whole cut; a windowed panel shows
          // a couple of millimetres of it, so unclipped the rest of the model's
          // section is drawn straight across the page as loose arcs.
          const cid = `femsec-${i}`;
          bodySvg +=
            `<clipPath id="${cid}"><rect x="${f(viewRect.x)}" y="${f(viewRect.y)}" ` +
            `width="${f(viewRect.w)}" height="${f(viewRect.h)}"/></clipPath>` +
            `<g clip-path="url(#${cid})">` +
            outlineSvg(row.data, os, row.outline) +
            `</g>`;
        }
      }
      if (s.showScaleBar) {
        // Measured off the render's own projection rather than assumed: two
        // world points a millimetre apart, projected.
        const a = onView(o.bodyBBox![0]);
        const bpt: Vec3 = [...o.bodyBBox![0]] as Vec3;
        const along = row.section.axis === 0 ? 1 : 0;
        bpt[along] += 1;
        const b = onView(bpt);
        const pxPerMm = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        bodySvg += scaleBar({
          x: x + (col.section || col.detail) * 0.55,
          y: y + h - s.font * 0.5,
          pxPerMm,
          font: s.font * 0.85,
        });
      }
      if (s.showAxes) {
        const a1 = row.section.axis === 0 ? 1 : 0;
        const a2 = row.section.axis === 2 ? 1 : 2;
        const ax = x + (col.section || col.detail) * 0.04;
        const ay = y + h - s.font * 0.9;
        const L = s.font * 1.7;
        bodySvg +=
          `<path d="M${f(ax)} ${f(ay)}h${f(L)}M${f(ax)} ${f(ay)}v${f(-L)}" stroke="${INK}" ` +
          `stroke-width="${f(st.axisLine ?? 0.7)}" fill="none"/>` +
          `<text x="${f(ax + L + s.font * 0.3)}" y="${f(ay + s.font * 0.3)}" font-family="${SERIF}" ` +
          `font-size="${f(s.font)}" font-style="italic" fill="${INK}">${AXIS_NAME[a1]}</text>` +
          `<text x="${f(ax - s.font * 0.15)}" y="${f(ay - L - s.font * 0.25)}" text-anchor="middle" ` +
          `font-family="${SERIF}" font-size="${f(s.font)}" font-style="italic" fill="${INK}">${AXIS_NAME[a2]}</text>`;
      }
      if (s.panelLabels && !s.showBody) {
        bodySvg += panelLabel(x + s.font * 0.2, y + s.labelPt, `(${letters[i]})`, st, s.labelPt);
      }
      x += (col.section || col.detail) + gap;
    } else if (s.showSection && secStyle) {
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
    //
    // On a view-sourced section the magnifier scales the render, because there
    // is nothing else to scale: the panel is pixels. It is the one place the
    // figure trades resolution for fidelity, which is why `sectionPixels`
    // exists — the circle magnifies by `detailZoom`, so the render has to carry
    // that many times the panel's own dots.
    if (s.showDetail && secView && viewRect) {
      const toR = Math.min(col.detail, h) * 0.45;
      const toX = x + col.detail / 2;
      const toY = y + h / 2;
      const z = Math.max(1.2, s.detailZoom);
      // The detail point, named on the model and then projected, so the circle
      // magnifies the same place whatever the camera did.
      const bb = o.bodyBBox ?? [o.field.boundsMin as Vec3, o.field.boundsMax as Vec3];
      const a1 = row.section.axis === 0 ? 1 : 0;
      const a2 = row.section.axis === 2 ? 1 : 2;
      const at: Vec3 = [...bb[0]] as Vec3;
      at[row.section.axis] = row.world;
      at[a1] = bb[0][a1] + (bb[1][a1] - bb[0][a1]) * row.section.detailU;
      at[a2] = bb[0][a2] + (bb[1][a2] - bb[0][a2]) * row.section.detailV;
      const from = onView(at);
      const fromR = Math.max(2, row.section.detailR * Math.min(viewRect.w, viewRect.h));
      // A second render of the same scene over a region `z` times smaller, when
      // one was made: that is a magnification. Falling back to scaling the
      // panel's own pixels is an enlargement, and it looks like one.
      let inner: string;
      const det = secView.detail;
      if (det) {
        const dsc = (toR * 2) / Math.min(det.width, det.height);
        const dRect = {
          x: toX - (det.width * dsc) / 2,
          y: toY - (det.height * dsc) / 2,
          sc: dsc,
        };
        inner = imagePanel(det.png, dRect.x, dRect.y, det.width * dsc, det.height * dsc);
        if (s.outlineWidth > 0 && row.outline) {
          const ds = styleForView(det, dRect);
          // The magnifier already clips to its circle, so the outline needs no
          // clip of its own here — but it does need the same guard against a
          // mapping that is not axis-aligned.
          if (ds) inner += outlineSvg(row.data, ds, row.outline);
        }
      } else {
        inner =
          `<image href="${secView.png}" xlink:href="${secView.png}" ` +
          `x="${f(toX + (viewRect.x - from.x) * z)}" y="${f(toY + (viewRect.y - from.y) * z)}" ` +
          `width="${f(viewRect.w * z)}" height="${f(viewRect.h * z)}" ` +
          `preserveAspectRatio="xMidYMid meet"/>`;
      }
      bodySvg += magnifier({
        from: { x: from.x, y: from.y, r: fromR },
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
    } else if (s.showDetail && secStyle) {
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
        outlineSvg(row.data, detailStyle, row.outline) +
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
