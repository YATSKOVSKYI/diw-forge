// Writing a PowerPoint deck that holds the figure, with no library to do it.
//
// A .pptx is a ZIP of XML parts. The only awkward one is the picture: a figure
// wants to stay vector so it can be enlarged on a projector or ungrouped and
// recoloured, and PowerPoint does support SVG — but only from Microsoft 365
// onwards, and older builds (and Keynote, and Google Slides) show a blank frame
// where they cannot read one.
//
// PowerPoint's own answer, which this follows, is to store **both**: the picture
// carries a PNG in `a:blip` and the SVG alongside it in an extension. Anything
// that understands the extension draws the vector; anything that does not draws
// the PNG and is none the wiser. That is what makes the deck open the same
// everywhere instead of opening differently depending on the reader's Office
// version.
//
// Everything is written with stored (uncompressed) ZIP entries. The XML parts
// are a few kilobytes and the images are already compressed, so deflating would
// buy almost nothing and cost a dependency.

import { SYMBOL_CHARS, SYMBOL_FONT } from "./figureSvg";

/** English Metric Units — the unit PowerPoint measures everything in. */
const EMU_PER_IN = 914400;
const EMU_PER_PT = EMU_PER_IN / 72;

/** Standard slide sizes, in points. */
export const SLIDE_SIZES = {
  /** 13.333 × 7.5 in — the modern default, and what a projector expects. */
  widescreen: { w: 960, h: 540 },
  /** 10 × 7.5 in — the older 4:3 deck. */
  standard: { w: 720, h: 540 },
} as const;

export type SlideSize = keyof typeof SLIDE_SIZES | "figure";

export interface PptxFigure {
  /** The figure as SVG text. Drawn by anything that can read the extension. */
  svg: string;
  /** The same figure rasterised. Drawn by everything else. */
  png: Uint8Array;
  /** Figure size in points, which fixes the aspect ratio on the slide. */
  widthPt: number;
  heightPt: number;
  /** Shown in the file's properties and as the picture's name. */
  title: string;
  /** Slide to place it on. `figure` makes the slide exactly the figure's size,
   *  so nothing is scaled at all. */
  slide?: SlideSize;
  /** Fraction of the slide left as margin when the figure is fitted. */
  margin?: number;
}

// ───────────────────────────────── the deck ──────────────────────────────────

export function buildPptx(o: PptxFigure): Uint8Array {
  const slideKind = o.slide ?? "widescreen";
  const margin = o.margin ?? 0.04;
  const slide =
    slideKind === "figure"
      ? { w: o.widthPt, h: o.heightPt }
      : SLIDE_SIZES[slideKind];

  // Fit the figure inside the slide, keeping its aspect ratio, and centre it.
  const avail = {
    w: slide.w * (slideKind === "figure" ? 1 : 1 - 2 * margin),
    h: slide.h * (slideKind === "figure" ? 1 : 1 - 2 * margin),
  };
  const k = Math.min(avail.w / o.widthPt, avail.h / o.heightPt);
  const w = o.widthPt * k;
  const h = o.heightPt * k;
  const x = (slide.w - w) / 2;
  const y = (slide.h - h) / 2;

  const emu = (p: number) => Math.round(p * EMU_PER_PT);
  const enc = new TextEncoder();
  const files: ZipEntry[] = [];
  const add = (name: string, text: string) =>
    files.push({ name, data: enc.encode(text) });

  add("[Content_Types].xml", CONTENT_TYPES);
  add("_rels/.rels", ROOT_RELS);
  add("docProps/core.xml", coreXml(o.title));
  add("docProps/app.xml", APP_XML);
  add("ppt/presentation.xml", presentationXml(emu(slide.w), emu(slide.h)));
  add("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS);
  add("ppt/theme/theme1.xml", THEME);
  add("ppt/slideMasters/slideMaster1.xml", SLIDE_MASTER);
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", SLIDE_MASTER_RELS);
  add("ppt/slideLayouts/slideLayout1.xml", SLIDE_LAYOUT);
  add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", SLIDE_LAYOUT_RELS);
  add(
    "ppt/slides/slide1.xml",
    slideXml(o.title, emu(x), emu(y), emu(w), emu(h)),
  );
  add("ppt/slides/_rels/slide1.xml.rels", SLIDE_RELS);
  files.push({ name: "ppt/media/image1.png", data: o.png });
  files.push({ name: "ppt/media/image2.svg", data: enc.encode(o.svg) });

  return zipStore(files);
}

// ─────────────────────────── the editable deck ──────────────────────────────
//
// The picture-with-SVG deck above keeps the figure vector, but in PowerPoint it
// is still one picture. Ungroup it and Office converts the SVG by itself, and
// that conversion is not reliable: text comes apart letter by letter, the
// subscripts drop onto the baseline, fonts are substituted. A figure a
// co-author is meant to edit has to arrive as PowerPoint's own objects, so this
// walks the figure's SVG and writes each element as the DrawingML object that
// means the same thing:
//   image                    -> picture (the rendered model, PNG);
//   line                     -> straight connector;
//   polygon, polyline, path  -> freeform (custom geometry), filled or stroked;
//   circle, ellipse, rect    -> ellipse, rectangle;
//   text                     -> one text box per line, with runs for italic,
//                               bold, sub- and superscripts, placed so that the
//                               baseline falls where the SVG puts it;
//   g                        -> group, so a callout or a dimension moves as one.
// The whole figure is one group; ungrouped, every part is an ordinary shape
// with ordinary text, and nothing moves.
//
// PowerPoint does not scale text or line widths with a group, so the figure is
// written at the size it will have: `widthPt` is its width on the slide, and at
// the width it is printed at, the font sizes PowerPoint shows are the printed
// ones.

export interface EditablePptxInput {
  /** Standalone figure SVG (images as data: URLs), as `exportSvg` gives it. */
  svg: string;
  /** Width of the figure on the slide, points. */
  widthPt: number;
  title: string;
  /** `figure` (default): the slide is the figure. Otherwise a standard slide
   *  with the figure centred on it, made smaller only if it does not fit. */
  slide?: SlideSize;
  /** Shown as the file's author. */
  author?: string;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Rgba {
  hex: string;
  alpha: number;
}

interface Run {
  text: string;
  italic: boolean;
  bold: boolean;
  /** -1 subscript, +1 superscript, 0 on the baseline. */
  shift: number;
  color: Rgba;
  font: string;
}

/** Ascent and descent of the faces the figures use, in em (the Windows
 *  metrics PowerPoint lays a line out with). The line box runs from the
 *  largest ascent above the baseline to the largest descent below it, and a
 *  box anchored at its middle centres that. */
const FONT_V: Record<string, [number, number]> = {
  "Times New Roman": [0.891, 0.216],
  Arial: [0.905, 0.212],
  Cambria: [0.95, 0.222],
};

const NAMED: Record<string, string> = { white: "ffffff", black: "000000", red: "ff0000", blue: "0000ff", none: "" };

function parseColour(v: string | null | undefined): Rgba | null {
  if (!v) return null;
  v = v.trim().toLowerCase();
  if (v === "none" || v === "transparent") return null;
  if (NAMED[v]) return { hex: NAMED[v], alpha: 1 };
  let m = /^#([0-9a-f]{6})$/.exec(v);
  if (m) return { hex: m[1], alpha: 1 };
  m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return { hex: m[1].split("").map((c) => c + c).join(""), alpha: 1 };
  m = /^rgba?\(([^)]+)\)$/.exec(v);
  if (m) {
    const p = m[1].split(",").map((t) => parseFloat(t));
    const hex = p
      .slice(0, 3)
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0"))
      .join("");
    return { hex, alpha: p.length > 3 ? p[3] : 1 };
  }
  return null;
}

/** The first face of a font-family list, as Office names it. */
function faceOf(family: string | null): string {
  const first = (family ?? "Times New Roman").split(",")[0].trim().replace(/^['"]|['"]$/g, "");
  if (/^times|^serif$/i.test(first)) return "Times New Roman";
  if (/^(arial|helvetica|sans-serif)$/i.test(first)) return "Arial";
  return first;
}

/** Text width in em for a face, measured by the browser the SVG was drawn in. */
const measureEm = (() => {
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  try {
    ctx =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(8, 8).getContext("2d")
        : typeof document !== "undefined"
        ? document.createElement("canvas").getContext("2d")
        : null;
  } catch {
    ctx = null;
  }
  return (text: string, face: string, italic: boolean, bold: boolean): number => {
    if (!ctx) return text.length * 0.5;
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}100px "${face}"`;
    return ctx.measureText(text).width / 100;
  };
})();

export function buildEditablePptx(o: EditablePptxInput): Uint8Array {
  const doc = new DOMParser().parseFromString(o.svg, "image/svg+xml");
  const root = doc.documentElement;
  const vb = (root.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const hasVb = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
  const vbX = hasVb ? vb[0] : 0;
  const vbY = hasVb ? vb[1] : 0;
  const vbW = hasVb ? vb[2] : parseFloat(root.getAttribute("width") ?? "720");
  const vbH = hasVb ? vb[3] : parseFloat(root.getAttribute("height") ?? "540");

  // Slide and placement.
  const kind = o.slide ?? "figure";
  let s = o.widthPt / vbW; // points per SVG unit
  let slideW = o.widthPt;
  let slideH = vbH * s;
  let offX = 0;
  let offY = 0;
  if (kind !== "figure") {
    const sl = SLIDE_SIZES[kind];
    const fit = Math.min(1, (sl.w * 0.96) / slideW, (sl.h * 0.96) / slideH);
    s *= fit;
    offX = (sl.w - vbW * s) / 2;
    offY = (sl.h - vbH * s) / 2;
    slideW = sl.w;
    slideH = sl.h;
  }
  const EMU = (pt: number) => Math.round(pt * EMU_PER_PT);
  const X = (u: number) => EMU(offX + (u - vbX) * s);
  const Y = (u: number) => EMU(offY + (u - vbY) * s);
  const L = (u: number) => Math.max(0, EMU(u * s)); // a length

  const media: Uint8Array[] = [];
  let nextId = 2;
  const nid = () => nextId++;

  // ── styles ──
  const inherited = (el: Element, name: string): string | null => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const v = e.getAttribute(name);
      if (v !== null && v !== "inherit") return v;
      if (e === root) break;
    }
    return null;
  };
  const opacity = (el: Element, kind: "fill" | "stroke") => {
    let op = parseFloat(inherited(el, `${kind}-opacity`) ?? "1");
    for (let e: Element | null = el; e; e = e.parentElement) {
      op *= parseFloat(e.getAttribute("opacity") ?? "1");
      if (e === root) break;
    }
    return op;
  };
  const solid = (c: Rgba, op = 1) => {
    const a = Math.round(Math.max(0, Math.min(1, c.alpha * op)) * 100000);
    return `<a:solidFill><a:srgbClr val="${c.hex.toUpperCase()}">${a < 100000 ? `<a:alpha val="${a}"/>` : ""}</a:srgbClr></a:solidFill>`;
  };
  const strokeOf = (el: Element) => {
    const c = parseColour(inherited(el, "stroke"));
    const w = parseFloat(inherited(el, "stroke-width") ?? "1");
    return c && w > 0 ? { c, w } : null;
  };
  const fillOf = (el: Element) => parseColour(inherited(el, "fill") ?? "#000000");
  const lnXml = (el: Element) => {
    const st = strokeOf(el);
    if (!st) return "<a:ln><a:noFill/></a:ln>";
    const cap = inherited(el, "stroke-linecap");
    const join = inherited(el, "stroke-linejoin");
    const dash = inherited(el, "stroke-dasharray");
    let dashXml = '<a:prstDash val="solid"/>';
    if (dash && dash !== "none") {
      const d = dash.split(/[\s,]+/).map(Number).filter((x) => x > 0);
      if (d.length >= 2) {
        // Dash and gap in thousandths of a percent of the line width.
        const pc = (x: number) => Math.max(1000, Math.round((x / st.w) * 100000));
        dashXml = `<a:custDash><a:ds d="${pc(d[0])}" sp="${pc(d[1])}"/></a:custDash>`;
      }
    }
    return (
      `<a:ln w="${L(st.w)}" cap="${cap === "round" ? "rnd" : cap === "square" ? "sq" : "flat"}">` +
      solid(st.c, opacity(el, "stroke")) +
      dashXml +
      (join === "round" ? "<a:round/>" : join === "bevel" ? "<a:bevel/>" : '<a:miter lim="800000"/>') +
      "</a:ln>"
    );
  };
  const fillXml = (el: Element) => {
    const c = fillOf(el);
    return c ? solid(c, opacity(el, "fill")) : "<a:noFill/>";
  };
  const num = (el: Element, n: string) => parseFloat(el.getAttribute(n) ?? "0") || 0;

  // ── geometry ──
  const xfrm = (b: Box, flip = "") =>
    `<a:xfrm${flip}><a:off x="${X(b.x0)}" y="${Y(b.y0)}"/><a:ext cx="${L(b.x1 - b.x0)}" cy="${L(b.y1 - b.y0)}"/></a:xfrm>`;
  const spXml = (name: string, b: Box, geom: string, fill: string, ln: string) => {
    const id = nid();
    return (
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xesc(name)} ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr>${xfrm(b)}${geom}${fill}${ln}</p:spPr></p:sp>`
    );
  };
  type Seg = ["M" | "L", number, number] | ["C", number, number, number, number, number, number] | ["Z"];
  const custGeom = (segs: Seg[], b: Box) => {
    const w = Math.max(1, L(b.x1 - b.x0));
    const h = Math.max(1, L(b.y1 - b.y0));
    const px = (x: number) => Math.min(w, Math.max(0, L(x - b.x0)));
    const py = (y: number) => Math.min(h, Math.max(0, L(y - b.y0)));
    const p = (x: number, y: number) => `<a:pt x="${px(x)}" y="${py(y)}"/>`;
    let path = "";
    for (const sg of segs) {
      if (sg[0] === "M") path += `<a:moveTo>${p(sg[1], sg[2])}</a:moveTo>`;
      else if (sg[0] === "L") path += `<a:lnTo>${p(sg[1], sg[2])}</a:lnTo>`;
      else if (sg[0] === "C") path += `<a:cubicBezTo>${p(sg[1], sg[2])}${p(sg[3], sg[4])}${p(sg[5], sg[6])}</a:cubicBezTo>`;
      else path += "<a:close/>";
    }
    return (
      '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/>' +
      `<a:pathLst><a:path w="${w}" h="${h}">${path}</a:path></a:pathLst></a:custGeom>`
    );
  };
  const boxOfSegs = (segs: Seg[]): Box | null => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const sg of segs) {
      for (let i = 1; i + 1 < sg.length; i += 2) {
        xs.push(sg[i] as number);
        ys.push(sg[i + 1] as number);
      }
    }
    if (!xs.length) return null;
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  };
  /** SVG path data -> moves, lines, cubics, closes (absolute). Arcs are drawn
   *  as their chord; the figure code does not write any. */
  const parsePath = (d: string): Seg[] => {
    const out: Seg[] = [];
    const re = /([MLHVCSQTAZmlhvcsqtaz])([^MLHVCSQTAZmlhvcsqtaz]*)/g;
    let cx = 0, cy = 0, sx = 0, sy = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(d))) {
      const c = m[1];
      const rel = c === c.toLowerCase();
      const n = (m[2].match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
      const C = c.toUpperCase();
      if (C === "Z") {
        out.push(["Z"]);
        cx = sx;
        cy = sy;
        continue;
      }
      const step = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 }[C] ?? 2;
      for (let i = 0; i + step <= n.length; i += step) {
        const a = n.slice(i, i + step);
        const ox = rel ? cx : 0;
        const oy = rel ? cy : 0;
        if (C === "M" || C === "L" || C === "T") {
          const x = a[0] + ox, y = a[1] + oy;
          out.push([C === "M" && i === 0 ? "M" : "L", x, y]);
          if (C === "M" && i === 0) {
            sx = x;
            sy = y;
          }
          cx = x;
          cy = y;
        } else if (C === "H") {
          cx = a[0] + (rel ? cx : 0);
          out.push(["L", cx, cy]);
        } else if (C === "V") {
          cy = a[0] + (rel ? cy : 0);
          out.push(["L", cx, cy]);
        } else if (C === "C") {
          out.push(["C", a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy, a[4] + ox, a[5] + oy]);
          cx = a[4] + ox;
          cy = a[5] + oy;
        } else if (C === "Q") {
          const qx = a[0] + ox, qy = a[1] + oy, x = a[2] + ox, y = a[3] + oy;
          out.push(["C", cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), x, y]);
          cx = x;
          cy = y;
        } else if (C === "S") {
          out.push(["C", cx, cy, a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy]);
          cx = a[2] + ox;
          cy = a[3] + oy;
        } else if (C === "A") {
          cx = a[5] + ox;
          cy = a[6] + oy;
          out.push(["L", cx, cy]);
        }
      }
    }
    return out;
  };
  const union = (a: Box | null, b: Box | null): Box | null =>
    !a ? b : !b ? a : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };

  // ── text ──
  const runsOf = (
    el: Element,
    base: { italic: boolean; bold: boolean; shift: number; font: string; color: Rgba },
    out: Run[],
  ) => {
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType === 3) {
        const t = n.textContent ?? "";
        if (t) out.push({ text: t, ...base });
      } else if (n.nodeType === 1) {
        const c = n as Element;
        const fs = c.getAttribute("font-style");
        const fw = c.getAttribute("font-weight");
        const bs = c.getAttribute("baseline-shift");
        const dy = c.hasAttribute("x") ? 0 : parseFloat(c.getAttribute("dy") ?? "0") || 0;
        const shift =
          bs === "sub" || (bs !== null && parseFloat(bs) < 0) || dy > 0
            ? -1
            : bs === "super" || (bs !== null && parseFloat(bs) > 0) || dy < 0
            ? 1
            : base.shift;
        runsOf(
          c,
          {
            italic: fs ? fs === "italic" : base.italic,
            bold: fw ? fw === "bold" || parseInt(fw, 10) >= 600 : base.bold,
            shift,
            font: c.getAttribute("font-family") ? faceOf(c.getAttribute("font-family")) : base.font,
            color: parseColour(c.getAttribute("fill")) ?? base.color,
          },
          out,
        );
      }
    }
  };
  const textShape = (runs: Run[], x: number, y: number, fs: number, anchor: string, name: string) => {
    const wEm = runs.reduce((t, r) => t + measureEm(r.text, r.font, r.italic, r.bold) * (r.shift ? 0.66 : 1), 0);
    const pad = 0.15 * fs;
    const w = wEm * fs + 2 * pad;
    const h = 1.3 * fs;
    const asc = Math.max(...runs.map((r) => (FONT_V[r.font] ?? FONT_V["Times New Roman"])[0]));
    const desc = Math.max(...runs.map((r) => (FONT_V[r.font] ?? FONT_V["Times New Roman"])[1]));
    const cy = y - ((asc - desc) / 2) * fs;
    const x0 = anchor === "middle" ? x - w / 2 : anchor === "end" ? x - w + pad : x - pad;
    const b: Box = { x0, y0: cy - h / 2, x1: x0 + w, y1: cy + h / 2 };
    const algn = anchor === "middle" ? "ctr" : anchor === "end" ? "r" : "l";
    // hundredths of a point, rounded to 0.1 pt: 9.99 and 10.01 are the same size on paper
    const sz = Math.max(100, Math.round(fs * s * 10) * 10);
    const ins = L(pad);
    const rXml = runs
      .map((r) => {
        const f = xesc(r.font);
        return (
          `<a:r><a:rPr lang="en-US" sz="${sz}" b="${r.bold ? 1 : 0}" i="${r.italic ? 1 : 0}"` +
          (r.shift < 0 ? ' baseline="-25000"' : r.shift > 0 ? ' baseline="30000"' : "") +
          ' dirty="0">' +
          solid(r.color) +
          `<a:latin typeface="${f}"/><a:ea typeface="${f}"/><a:cs typeface="${f}"/><a:sym typeface="${f}"/>` +
          `</a:rPr><a:t>${xesc(r.text)}</a:t></a:r>`
        );
      })
      .join("");
    const id = nid();
    const xml =
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xesc(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr>${xfrm(b)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="none" lIns="${ins}" tIns="0" rIns="${ins}" bIns="0" anchor="ctr" anchorCtr="0" rtlCol="0"><a:noAutofit/></a:bodyPr>` +
      `<a:lstStyle/><a:p><a:pPr algn="${algn}"><a:lnSpc><a:spcPct val="100000"/></a:lnSpc><a:spcBef><a:spcPts val="0"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft></a:pPr>` +
      `${rXml}<a:endParaRPr lang="en-US" sz="${sz}" dirty="0"/></a:p></p:txBody></p:sp>`;
    return { xml, box: b };
  };
  const textXml = (c: Element): { xml: string; box: Box | null } => {
    const fs = parseFloat(inherited(c, "font-size") ?? "12");
    const face = faceOf(inherited(c, "font-family"));
    const anchor = inherited(c, "text-anchor") ?? "start";
    const base = {
      italic: (inherited(c, "font-style") ?? "") === "italic",
      bold: /bold|[6-9]00/.test(inherited(c, "font-weight") ?? ""),
      shift: 0,
      font: face,
      color: fillOf(c) ?? { hex: "000000", alpha: 1 },
    };
    // Lines: a tspan with its own x starts one (moved down by its dy).
    const x0 = num(c, "x");
    let y = num(c, "y");
    const lines: { x: number; y: number; runs: Run[] }[] = [{ x: x0, y, runs: [] }];
    for (const n of Array.from(c.childNodes)) {
      const el = n.nodeType === 1 ? (n as Element) : null;
      if (el && el.tagName.toLowerCase() === "tspan" && el.hasAttribute("x")) {
        y += parseFloat(el.getAttribute("dy") ?? "0") || 0;
        const nx = parseFloat(el.getAttribute("x") ?? "0");
        let line = lines[lines.length - 1];
        if (line.runs.length) {
          line = { x: nx, y, runs: [] };
          lines.push(line);
        }
        line.x = nx;
        line.y = y;
        const wrap = doc.createElementNS("http://www.w3.org/2000/svg", "g");
        const cl = el.cloneNode(true) as Element;
        cl.removeAttribute("dy");
        cl.removeAttribute("x");
        wrap.appendChild(cl);
        runsOf(wrap, base, line.runs);
      } else {
        const wrap = doc.createElementNS("http://www.w3.org/2000/svg", "g");
        wrap.appendChild(n.cloneNode(true));
        runsOf(wrap, base, lines[lines.length - 1].runs);
      }
    }
    let xml = "";
    let box: Box | null = null;
    for (const ln of lines) {
      // Signs the face lacks, in a face that has them (as `exportSvg` does).
      const runs: Run[] = [];
      for (const r of ln.runs) {
        let buf = "";
        for (const ch of Array.from(r.text)) {
          if (SYMBOL_CHARS.test(ch) && r.font !== SYMBOL_FONT) {
            if (buf) runs.push({ ...r, text: buf });
            buf = "";
            runs.push({ ...r, text: ch, font: SYMBOL_FONT });
          } else buf += ch;
        }
        if (buf) runs.push({ ...r, text: buf });
      }
      if (!runs.some((r) => r.text.trim())) continue;
      // Leading and trailing blanks would move the text in its box.
      runs[0] = { ...runs[0], text: runs[0].text.replace(/^\s+/, "") };
      runs[runs.length - 1] = { ...runs[runs.length - 1], text: runs[runs.length - 1].text.replace(/\s+$/, "") };
      const label = runs.map((r) => r.text).join("").slice(0, 40);
      const r = textShape(runs.filter((q) => q.text), ln.x, ln.y, fs, anchor, label);
      xml += r.xml;
      box = union(box, r.box);
    }
    return { xml, box };
  };

  // ── the walk ──
  const countShapes = (xml: string) => (xml.match(/<p:(sp|cxnSp|pic|grpSp)>/g) ?? []).length;
  const groupXml = (inner: string, b: Box, name: string) => {
    const id = nid();
    const ext = `<a:off x="${X(b.x0)}" y="${Y(b.y0)}"/><a:ext cx="${L(b.x1 - b.x0)}" cy="${L(b.y1 - b.y0)}"/>`;
    const ch = `<a:chOff x="${X(b.x0)}" y="${Y(b.y0)}"/><a:chExt cx="${L(b.x1 - b.x0)}" cy="${L(b.y1 - b.y0)}"/>`;
    return (
      `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="${xesc(name)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm>${ext}${ch}</a:xfrm></p:grpSpPr>${inner}</p:grpSp>`
    );
  };
  const walk = (el: Element): { xml: string; box: Box | null } => {
    let xml = "";
    let box: Box | null = null;
    const add = (r: { xml: string; box: Box | null }) => {
      xml += r.xml;
      box = union(box, r.box);
    };
    for (const c of Array.from(el.children)) {
      const tag = c.tagName.toLowerCase();
      if (tag === "g") {
        const r = walk(c);
        if (!r.xml) continue;
        if (countShapes(r.xml) <= 1 || !r.box) {
          add(r);
          continue;
        }
        add({ xml: groupXml(r.xml, r.box, c.getAttribute("data-dim-id") ?? `Group ${nextId}`), box: r.box });
      } else if (tag === "image") {
        const href = c.getAttribute("href") ?? c.getAttribute("xlink:href") ?? "";
        const m = /^data:image\/png;base64,(.*)$/.exec(href);
        if (!m) continue;
        const bytes = Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0));
        // The raster is fitted into its box, aspect kept, centred ("meet").
        const pw = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
        const ph = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
        const x = num(c, "x"), y = num(c, "y"), w = num(c, "width"), h = num(c, "height");
        const par = c.getAttribute("preserveAspectRatio") ?? "xMidYMid meet";
        const k = pw > 0 && ph > 0 && !/none/.test(par) ? Math.min(w / pw, h / ph) : 0;
        const dw = k ? pw * k : w;
        const dh = k ? ph * k : h;
        const full: Box = { x0: x + (w - dw) / 2, y0: y + (h - dh) / 2, x1: x + (w + dw) / 2, y1: y + (h + dh) / 2 };
        // The panels of a figure are laid out on a sheet that can be wider than
        // what is exported (a cropped viewBox): a raster reaching past the edge
        // is cropped to it, so no picture sticks out of the slide.
        const b: Box = {
          x0: Math.max(full.x0, vbX),
          y0: Math.max(full.y0, vbY),
          x1: Math.min(full.x1, vbX + vbW),
          y1: Math.min(full.y1, vbY + vbH),
        };
        if (b.x1 <= b.x0 || b.y1 <= b.y0) continue;
        const fw = full.x1 - full.x0;
        const fh = full.y1 - full.y0;
        const cut = [(b.x0 - full.x0) / fw, (b.y0 - full.y0) / fh, (full.x1 - b.x1) / fw, (full.y1 - b.y1) / fh].map((v) =>
          Math.max(0, Math.round(v * 100000)),
        );
        const srcRect = cut.some((v) => v > 0) ? `<a:srcRect l="${cut[0]}" t="${cut[1]}" r="${cut[2]}" b="${cut[3]}"/>` : "";
        media.push(bytes);
        const rid = `rId${media.length + 1}`;
        const id = nid();
        add({
          xml:
            `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Render ${media.length}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
            `<p:blipFill><a:blip r:embed="${rid}"/>${srcRect}<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
            `<p:spPr>${xfrm(b)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`,
          box: b,
        });
      } else if (tag === "line") {
        if (!strokeOf(c)) continue;
        const x1 = num(c, "x1"), y1 = num(c, "y1"), x2 = num(c, "x2"), y2 = num(c, "y2");
        const b: Box = { x0: Math.min(x1, x2), y0: Math.min(y1, y2), x1: Math.max(x1, x2), y1: Math.max(y1, y2) };
        const flip = (x2 < x1 ? ' flipH="1"' : "") + (y2 < y1 ? ' flipV="1"' : "");
        const id = nid();
        add({
          xml:
            `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="Line ${id}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
            `<p:spPr>${xfrm(b, flip)}<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${lnXml(c)}</p:spPr></p:cxnSp>`,
          box: b,
        });
      } else if (tag === "polygon" || tag === "polyline" || tag === "path") {
        const closedShape = tag === "polygon";
        let segs: Seg[];
        if (tag === "path") segs = parsePath(c.getAttribute("d") ?? "");
        else {
          const v = (c.getAttribute("points") ?? "").trim().split(/[\s,]+/).map(Number);
          segs = [];
          for (let i = 0; i + 1 < v.length; i += 2) segs.push([i ? "L" : "M", v[i], v[i + 1]]);
          if (closedShape) segs.push(["Z"]);
        }
        const b = boxOfSegs(segs);
        if (!b || segs.length < 2) continue;
        const filled = tag !== "polyline" && fillOf(c) !== null;
        if (!filled && !strokeOf(c)) continue;
        add({
          xml: spXml(filled ? "Shape" : "Line", b, custGeom(segs, b), filled ? fillXml(c) : "<a:noFill/>", lnXml(c)),
          box: b,
        });
      } else if (tag === "circle" || tag === "ellipse") {
        if (!fillOf(c) && !strokeOf(c)) continue;
        const cx = num(c, "cx"), cy = num(c, "cy");
        const rx = tag === "circle" ? num(c, "r") : num(c, "rx");
        const ry = tag === "circle" ? num(c, "r") : num(c, "ry");
        const b: Box = { x0: cx - rx, y0: cy - ry, x1: cx + rx, y1: cy + ry };
        add({ xml: spXml("Dot", b, '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>', fillXml(c), lnXml(c)), box: b });
      } else if (tag === "rect") {
        const wAttr = c.getAttribute("width") ?? "0";
        const f = fillOf(c);
        // The white sheet under the figure is the slide itself.
        const sheet = wAttr.endsWith("%") || (f?.hex === "ffffff" && !strokeOf(c) && num(c, "width") >= vbW * 0.99);
        if (sheet || (!f && !strokeOf(c))) continue;
        const x = num(c, "x"), y = num(c, "y");
        const b: Box = { x0: x, y0: y, x1: x + num(c, "width"), y1: y + num(c, "height") };
        const rx = num(c, "rx");
        const geom =
          rx > 0
            ? `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${Math.round((rx / Math.max(1e-6, Math.min(b.x1 - b.x0, b.y1 - b.y0))) * 100000)}"/></a:avLst></a:prstGeom>`
            : '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
        add({ xml: spXml("Box", b, geom, fillXml(c), lnXml(c)), box: b });
      } else if (tag === "text") {
        add(textXml(c));
      }
    }
    return { xml, box };
  };
  const body = walk(root);
  const tree = body.box && countShapes(body.xml) > 1 ? groupXml(body.xml, body.box, o.title) : body.xml;

  const enc = new TextEncoder();
  const files: ZipEntry[] = [];
  const add = (name: string, text: string) => files.push({ name, data: enc.encode(text) });
  add("[Content_Types].xml", CONTENT_TYPES);
  add("_rels/.rels", ROOT_RELS);
  add("docProps/core.xml", coreXml(o.title, o.author));
  add("docProps/app.xml", APP_XML);
  add("ppt/presentation.xml", presentationXml(EMU(slideW), EMU(slideH)));
  add("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS);
  add("ppt/theme/theme1.xml", THEME);
  add("ppt/slideMasters/slideMaster1.xml", SLIDE_MASTER);
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", SLIDE_MASTER_RELS);
  add("ppt/slideLayouts/slideLayout1.xml", SLIDE_LAYOUT);
  add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", SLIDE_LAYOUT_RELS);
  add(
    "ppt/slides/slide1.xml",
    HEAD +
      `<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
      tree +
      "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>",
  );
  add(
    "ppt/slides/_rels/slide1.xml.rels",
    HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${R_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      media.map((_, i) => `<Relationship Id="rId${i + 2}" Type="${R_NS}/image" Target="../media/image${i + 1}.png"/>`).join("") +
      "</Relationships>",
  );
  media.forEach((m, i) => files.push({ name: `ppt/media/image${i + 1}.png`, data: m }));
  return zipStore(files);
}

const xesc = (s: string) =>
  s.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!,
  );

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";

const CONTENT_TYPES =
  HEAD +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Default Extension="png" ContentType="image/png"/>' +
  '<Default Extension="svg" ContentType="image/svg+xml"/>' +
  '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
  '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
  '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
  '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
  '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
  "</Types>";

const ROOT_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="ppt/presentation.xml"/>` +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  `<Relationship Id="rId3" Type="${R_NS}/extended-properties" Target="docProps/app.xml"/>` +
  "</Relationships>";

function coreXml(title: string, author = "DIW Forge"): string {
  // No timestamp: the same figure exported twice should give the same bytes,
  // which is what makes a figure reproducible from the files it describes.
  return (
    HEAD +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${xesc(title)}</dc:title><dc:creator>${xesc(author)}</dc:creator>` +
    `<cp:lastModifiedBy>${xesc(author)}</cp:lastModifiedBy></cp:coreProperties>`
  );
}

const APP_XML =
  HEAD +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
  'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
  "<Slides>1</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides>" +
  "<ScaleCrop>false</ScaleCrop><LinksUpToDate>false</LinksUpToDate>" +
  "<SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged>" +
  "<Application>DIW Forge</Application><AppVersion>16.0000</AppVersion>" +
  "</Properties>";

function presentationXml(cx: number, cy: number): string {
  return (
    HEAD +
    `<p:presentation xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}" saveSubsetFonts="1">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
    `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="${cy}" cy="${cx}"/>` +
    "</p:presentation>"
  );
}

const PRESENTATION_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/slide" Target="slides/slide1.xml"/>` +
  `<Relationship Id="rId3" Type="${R_NS}/theme" Target="theme/theme1.xml"/>` +
  "</Relationships>";

/** Empty placeholder tree shared by the master and the layout. */
const EMPTY_TREE =
  "<p:spTree>" +
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/>" +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
  "</p:spTree>";

const CLR_MAP =
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ' +
  'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

const SLIDE_MASTER =
  HEAD +
  `<p:sldMaster xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}">` +
  "<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val=\"FFFFFF\"/></a:solidFill>" +
  "<a:effectLst/></p:bgPr></p:bg>" +
  EMPTY_TREE +
  "</p:cSld>" +
  CLR_MAP +
  '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
  "</p:sldMaster>";

const SLIDE_MASTER_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/theme" Target="../theme/theme1.xml"/>` +
  "</Relationships>";

const SLIDE_LAYOUT =
  HEAD +
  `<p:sldLayout xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}" type="blank" preserve="1">` +
  `<p:cSld name="Blank">${EMPTY_TREE}</p:cSld>` +
  "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>" +
  "</p:sldLayout>";

const SLIDE_LAYOUT_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
  "</Relationships>";

const SLIDE_RELS =
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="rId1" Type="${R_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
  `<Relationship Id="rId2" Type="${R_NS}/image" Target="../media/image1.png"/>` +
  `<Relationship Id="rId3" Type="${R_NS}/image" Target="../media/image2.svg"/>` +
  "</Relationships>";

/** The picture: PNG in the blip, SVG in the extension PowerPoint reads. */
function slideXml(name: string, x: number, y: number, cx: number, cy: number): string {
  return (
    HEAD +
    `<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}">` +
    "<p:cSld><p:spTree>" +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    "<p:pic>" +
    `<p:nvPicPr><p:cNvPr id="2" name="${xesc(name)}" descr="${xesc(name)}"/>` +
    '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
    "<p:blipFill>" +
    '<a:blip r:embed="rId2"><a:extLst>' +
    '<a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">' +
    '<asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rId3"/>' +
    "</a:ext></a:extLst></a:blip>" +
    "<a:stretch><a:fillRect/></a:stretch>" +
    "</p:blipFill>" +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    "</p:pic>" +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
  );
}

/** A theme is mandatory; this is the smallest complete one. */
const THEME = (() => {
  const clr = (n: string, v: string) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const font = (n: string) =>
    `<a:${n}><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:${n}>`;
  const fill =
    '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line =
    '<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr">' +
    '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>';
  return (
    HEAD +
    `<a:theme xmlns:a="${A_NS}" name="DIW Forge">` +
    "<a:themeElements>" +
    '<a:clrScheme name="Office">' +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    clr("dk2", "44546A") +
    clr("lt2", "E7E6E6") +
    clr("accent1", "4472C4") +
    clr("accent2", "ED7D31") +
    clr("accent3", "A5A5A5") +
    clr("accent4", "FFC000") +
    clr("accent5", "5B9BD5") +
    clr("accent6", "70AD47") +
    clr("hlink", "0563C1") +
    clr("folHlink", "954F72") +
    "</a:clrScheme>" +
    '<a:fontScheme name="Office">' +
    font("majorFont") +
    font("minorFont") +
    "</a:fontScheme>" +
    '<a:fmtScheme name="Office">' +
    `<a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst>` +
    `<a:lnStyleLst>${line}${line}${line}</a:lnStyleLst>` +
    "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>" +
    `<a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst>` +
    "</a:fmtScheme>" +
    "</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
  );
})();

// ─────────────────────────────────── ZIP ─────────────────────────────────────

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP with every entry stored rather than deflated.
 *
 * Valid by the specification and accepted by Office; the parts that would gain
 * from compression are the XML ones, and they come to a few kilobytes against
 * images that are already compressed.
 */
function zipStore(files: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const n = f.data.length;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0, true); // flags
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, 0, true); // time
    lv.setUint16(12, 0x21, true); // date: 1980-01-01, so exports are reproducible
    lv.setUint32(14, crc, true);
    lv.setUint32(18, n, true);
    lv.setUint32(22, n, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    locals.push(local, f.data);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, n, true);
    cv.setUint32(24, n, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length + n;
  }

  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total =
    locals.reduce((s, p) => s + p.length, 0) + centralSize + end.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of [...locals, ...centrals, end]) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
