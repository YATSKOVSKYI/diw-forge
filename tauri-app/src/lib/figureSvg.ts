// Vector SVG figure builder.
//
// A figure = a high-resolution transparent PNG of the 3D model (embedded as an
// <image>) plus VECTOR annotations (dimension lines, arrowheads, italic labels,
// an axis triad, a title).  Exporting the SVG keeps every annotation as true
// vector geometry, so it opens cleanly in Adobe Illustrator / PowerPoint.
//
// PowerPoint notes: its SVG renderer is fussy — it ignores `paint-order`, so a
// white text "halo" would paint OVER the glyphs and make text invisible.  We
// therefore use NO text strokes and a Times New Roman font, and place labels in
// clear areas (dimension-line breaks, corners).

export interface Pt { x: number; y: number; }

/** Styling shared by every annotation (resolution scale + user multipliers). */
export interface FigStyle {
  k: number;     // resolution scale (figure-height based)
  line: number;  // line-width multiplier (user control)
  font: number;  // font-size multiplier (user control)
}

const SERIF = "'Times New Roman', Times, serif";
const COLOR = "#1c2530";

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));
}
const f = (n: number) => n.toFixed(1);

/** Italic symbol + optional subscript, e.g. h, "p" → hₚ. */
export function symTspan(base: string, sub?: string): string {
  const b = `<tspan font-style="italic">${esc(base)}</tspan>`;
  const s = sub
    ? `<tspan font-style="italic" baseline-shift="sub" font-size="0.66em">${esc(sub)}</tspan>`
    : "";
  return b + s;
}

/**
 * Engineering dimension: extension lines, an arrow-terminated dimension line
 * that is BROKEN in the middle, and the label centred in that break.
 */
export function dimension(
  pa: Pt, pb: Pt, center: Pt, labelSvg: string, st: FigStyle,
  opts: { gap?: number } = {},
): string {
  const k = st.k;
  const lw = 1.5 * k * st.line;
  const ew = 1.2 * k * st.line;
  const fs = 22 * k * st.font;
  const gap = opts.gap ?? 52 * k;

  const dx = pb.x - pa.x, dy = pb.y - pa.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  let nx = -uy, ny = ux;
  const mcx = (pa.x + pb.x) / 2, mcy = (pa.y + pb.y) / 2;
  if ((mcx - center.x) * nx + (mcy - center.y) * ny < 0) { nx = -nx; ny = -ny; }

  const a2: Pt = { x: pa.x + nx * gap, y: pa.y + ny * gap };
  const b2: Pt = { x: pb.x + nx * gap, y: pb.y + ny * gap };
  const mid: Pt = { x: (a2.x + b2.x) / 2, y: (a2.y + b2.y) / 2 };

  // Direction along the dimension line (a2 → b2) and a label-sized break.
  const lAx = (b2.x - a2.x) / len, lAy = (b2.y - a2.y) / len;
  const half = Math.min(fs * 0.85, len * 0.4);
  const p1: Pt = { x: mid.x - lAx * half, y: mid.y - lAy * half };
  const p2: Pt = { x: mid.x + lAx * half, y: mid.y + lAy * half };

  const ext = (p: Pt, q: Pt) =>
    `<line x1="${f(p.x + nx * 6 * k)}" y1="${f(p.y + ny * 6 * k)}" x2="${f(q.x + nx * 5 * k)}" y2="${f(q.y + ny * 5 * k)}" stroke="${COLOR}" stroke-width="${ew.toFixed(2)}"/>`;

  const seg = (p: Pt, q: Pt) =>
    `<line x1="${f(p.x)}" y1="${f(p.y)}" x2="${f(q.x)}" y2="${f(q.y)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>`;

  const arrow = (tip: Pt, ax: number, ay: number) => {
    const sz = 12 * k * Math.sqrt(st.line), wd = 4 * k * Math.sqrt(st.line);
    const bx = tip.x + ax * sz, by = tip.y + ay * sz;
    const px = -ay, py = ax;
    return `<polygon points="${f(tip.x)},${f(tip.y)} ${f(bx + px * wd)},${f(by + py * wd)} ${f(bx - px * wd)},${f(by - py * wd)}" fill="${COLOR}"/>`;
  };
  const arrows = arrow(a2, lAx, lAy) + arrow(b2, -lAx, -lAy);

  // Label centred in the break, upright, baseline manually centred (no
  // dominant-baseline — PowerPoint ignores it).
  const ly = mid.y + fs * 0.34;
  const text =
    `<text x="${f(mid.x)}" y="${f(ly)}" fill="${COLOR}" font-size="${fs.toFixed(1)}" font-family="${SERIF}" text-anchor="middle">${labelSvg}</text>`;

  return `<g>${ext(pa, a2)}${ext(pb, b2)}${seg(a2, p1)}${seg(p2, b2)}${arrows}${text}</g>`;
}

/** A leader line from a model point to a label (for d / part callouts). */
export function leader(from: Pt, to: Pt, labelSvg: string, st: FigStyle): string {
  const k = st.k;
  const lw = 1.3 * k * st.line;
  const fs = 22 * k * st.font;
  const dot = `<circle cx="${f(from.x)}" cy="${f(from.y)}" r="${(3.2 * k).toFixed(1)}" fill="${COLOR}"/>`;
  const line = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>`;
  const text = `<text x="${f(to.x + 6 * k)}" y="${f(to.y + fs * 0.34)}" fill="${COLOR}" font-size="${fs.toFixed(1)}" font-family="${SERIF}">${labelSvg}</text>`;
  return `<g>${line}${dot}${text}</g>`;
}

/**
 * A small monochrome CAD axis triad at `anchor`, oriented by projecting the
 * world axes — auto-aligns to the view (Z up, etc.) like a journal figure.
 */
export function axisTriad(anchor: Pt, dirs: { x: Pt; y: Pt; z: Pt }, st: FigStyle): string {
  const k = st.k;
  const lw = 1.8 * k * st.line;
  const fs = 19 * k * st.font;
  const size = 52 * k;
  const axis = (d: Pt, label: string) => {
    const ex = anchor.x + d.x * size, ey = anchor.y + d.y * size;
    const px = -d.y, py = d.x;
    const ah = 8 * k * Math.sqrt(st.line), aw = 3.4 * k * Math.sqrt(st.line);
    const hx = ex - d.x * ah + px * aw, hy = ey - d.y * ah + py * aw;
    const hx2 = ex - d.x * ah - px * aw, hy2 = ey - d.y * ah - py * aw;
    return (
      `<line x1="${f(anchor.x)}" y1="${f(anchor.y)}" x2="${f(ex)}" y2="${f(ey)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>` +
      `<polygon points="${f(ex)},${f(ey)} ${f(hx)},${f(hy)} ${f(hx2)},${f(hy2)}" fill="${COLOR}"/>` +
      `<text x="${f(ex + d.x * 15 * k)}" y="${f(ey + d.y * 15 * k + fs * 0.34)}" fill="${COLOR}" font-size="${fs.toFixed(1)}" font-style="italic" font-family="${SERIF}" text-anchor="middle">${label}</text>`
    );
  };
  const origin = `<circle cx="${f(anchor.x)}" cy="${f(anchor.y)}" r="${(2.6 * k).toFixed(1)}" fill="${COLOR}"/>`;
  return `<g>${axis(dirs.z, "z")}${axis(dirs.y, "y")}${axis(dirs.x, "x")}${origin}</g>`;
}

/** A bold panel label like "(a)" placed at the panel's top-left. */
export function panelLabel(x: number, y: number, text: string, st: FigStyle): string {
  const fs = 28 * st.k * st.font;
  return `<text x="${f(x)}" y="${f(y)}" font-family="${SERIF}" font-size="${fs.toFixed(1)}" font-weight="700" fill="${COLOR}">${esc(text)}</text>`;
}

/** One embedded raster image panel (both href forms for max app compatibility). */
export function imagePanel(href: string, x: number, y: number, w: number, h: number): string {
  return `<image href="${href}" xlink:href="${href}" x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" preserveAspectRatio="xMidYMid meet"/>`;
}

/** Assemble the final SVG document (embedded raster panels + vector overlay). */
export function assembleFigureSvg(o: {
  w: number; h: number; images: string; body: string; title?: string;
}): string {
  const title = o.title
    ? `<text x="${f(o.w / 2)}" y="44" text-anchor="middle" font-family="${SERIF}" font-size="26" font-weight="600" fill="${COLOR}">${esc(o.title)}</text>`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${o.w}" height="${o.h}" viewBox="0 0 ${o.w} ${o.h}">` +
    o.images + title + o.body +
    `</svg>`
  );
}
