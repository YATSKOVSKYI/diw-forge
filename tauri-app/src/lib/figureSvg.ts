// Vector SVG figure builder.
//
// The SVG uses a fixed publication coordinate system in points. The embedded
// model PNG can be high resolution, but editable text and strokes stay at
// Word/PowerPoint-friendly sizes after SVG ungrouping.

export interface Pt { x: number; y: number; }

/** Styling shared by every annotation. */
export interface FigStyle {
  k: number;
  line: number;
  axisLine?: number;
  /** Editable SVG text size in real points, matching Word/PowerPoint units. */
  font: number;
  axisFont?: number;
  arrowSize?: number;
  axisArrowSize?: number;
}

export interface AxisDir extends Pt {
  /** Positive means the positive world axis points toward the viewer. */
  depth: number;
}

const SERIF = "Times New Roman, Times, serif";
const COLOR = "#1c2530";

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));
}

// Two decimals of a point — a third of a micron on the page. One decimal is
// 35 µm, which is a tenth of a pixel at 300 dpi and a visible step once the
// figure is enlarged, and the extra digit costs a few kilobytes.
const f = (n: number) => n.toFixed(2);
const pt = (n: number) => `${n.toFixed(2)}`;

export function drawHandle(pt: Pt, k: number): string {
  const size = 5.5 * k;
  const half = size / 2;
  return `<rect x="${f(pt.x - half)}" y="${f(pt.y - half)}" width="${f(size)}" height="${f(size)}" fill="#ffffff" stroke="#2563eb" stroke-width="${(1.2 * k).toFixed(1)}" rx="${0.8 * k}"/>`;
}

const stripTags = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&[^;]+;/g, "x");

export function labelWidth(labelSvg: string, fs: number): number {
  const plain = stripTags(labelSvg).trim();
  return Math.max(fs * 0.9, plain.length * fs * 0.58);
}

/** Italic symbol + optional subscript, e.g. h, "p" -> h_p.
 *
 *  The subscript is dropped with `dy` rather than `baseline-shift`. Browsers
 *  honour either; PowerPoint and Illustrator ignore `baseline-shift` and set the
 *  subscript on the baseline, which turns h_p into "hp" in the one place the
 *  figure is most likely to end up. `dy` is understood everywhere. The drop is
 *  not cancelled afterwards, which is safe because the result is always a whole
 *  label; anything appended to it would inherit the shift. */
export function symTspan(base: string, sub?: string): string {
  const b = `<tspan font-style="italic">${esc(base)}</tspan>`;
  const s = sub
    ? `<tspan font-style="italic" font-size="0.66em" dy="0.26em">${esc(sub)}</tspan>`
    : "";
  return b + s;
}

/**
 * Engineering dimension with extension lines. If the span is too short for
 * text and arrowheads, arrows and text are moved outside like CAD dimensions.
 */
export function dimension(
  pa: Pt,
  pb: Pt,
  center: Pt,
  labelSvg: string,
  st: FigStyle,
  opts: {
    gap?: number;
    arrowSize?: number;
    lineW?: number;
    fontPt?: number;
    arrowsOutside?: "auto" | "inside" | "outside";
    id?: string;
    isSelected?: boolean;
    labelText?: string;
  } = {},
): string {
  const k = st.k;
  const lineWVal = opts.lineW ?? st.line;
  const lw = 0.85 * lineWVal * k;
  const ew = 0.65 * lineWVal * k;
  const fs = (opts.fontPt ?? st.font) * k;
  const gap = opts.gap !== undefined ? opts.gap * k : 27 * k;

  const dx = pb.x - pa.x;
  const dy = pb.y - pa.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  let nx = -uy;
  let ny = ux;
  const mcx = (pa.x + pb.x) / 2;
  const mcy = (pa.y + pb.y) / 2;
  if ((mcx - center.x) * nx + (mcy - center.y) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }

  const a2: Pt = { x: pa.x + nx * gap, y: pa.y + ny * gap };
  const b2: Pt = { x: pb.x + nx * gap, y: pb.y + ny * gap };
  const mid: Pt = { x: (a2.x + b2.x) / 2, y: (a2.y + b2.y) / 2 };
  const lAx = ux;
  const lAy = uy;

  const activeLabel = opts.labelText ?? labelSvg;
  const textW = labelWidth(activeLabel, fs);
  const arrowMul = opts.arrowSize ?? st.arrowSize ?? 1.0;
  const arrowSz = 5.6 * Math.sqrt(lineWVal) * k * arrowMul;
  const arrowWd = 2.1 * Math.sqrt(lineWVal) * k * arrowMul;
  
  const forceOutside = opts.arrowsOutside === "outside";
  const forceInside = opts.arrowsOutside === "inside";
  const isInside = forceInside || (!forceOutside && (len >= textW + arrowSz * 3 + 10 * k));

  const strokeColor = opts.isSelected ? "#2563eb" : COLOR;

  const ext = (p: Pt, q: Pt) =>
    `<line x1="${f(p.x + nx * 3 * k)}" y1="${f(p.y + ny * 3 * k)}" x2="${f(q.x + nx * 3 * k)}" y2="${f(q.y + ny * 3 * k)}" stroke="${strokeColor}" stroke-width="${ew.toFixed(2)}"/>`;

  const seg = (p: Pt, q: Pt) =>
    `<line x1="${f(p.x)}" y1="${f(p.y)}" x2="${f(q.x)}" y2="${f(q.y)}" stroke="${strokeColor}" stroke-width="${lw.toFixed(2)}"/>`;

  const arrow = (tip: Pt, ax: number, ay: number) => {
    const bx = tip.x + ax * arrowSz;
    const by = tip.y + ay * arrowSz;
    const px = -ay;
    const py = ax;
    return `<polygon points="${f(tip.x)},${f(tip.y)} ${f(bx + px * arrowWd)},${f(by + py * arrowWd)} ${f(bx - px * arrowWd)},${f(by - py * arrowWd)}" fill="${strokeColor}"/>`;
  };

  const halo = opts.isSelected
    ? `<line x1="${f(a2.x)}" y1="${f(a2.y)}" x2="${f(b2.x)}" y2="${f(b2.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>` +
      `<line x1="${f(pa.x)}" y1="${f(pa.y)}" x2="${f(a2.x)}" y2="${f(a2.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>` +
      `<line x1="${f(pb.x)}" y1="${f(pb.y)}" x2="${f(b2.x)}" y2="${f(b2.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>`
    : "";

  const handles = opts.isSelected
    ? drawHandle(a2, k) + drawHandle(b2, k) + drawHandle(pa, k) + drawHandle(pb, k)
    : "";

  const clickTarget = opts.id
    ? `<line x1="${f(a2.x)}" y1="${f(a2.y)}" x2="${f(b2.x)}" y2="${f(b2.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>` +
      `<line x1="${f(pa.x)}" y1="${f(pa.y)}" x2="${f(a2.x)}" y2="${f(a2.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>` +
      `<line x1="${f(pb.x)}" y1="${f(pb.y)}" x2="${f(b2.x)}" y2="${f(b2.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>`
    : "";

  let body = "";

  if (!isInside) {
    const out = Math.max(14 * k, arrowSz * 2.4);
    const labelPad = Math.max(7 * k, fs * 0.55);
    const aOut: Pt = { x: a2.x - lAx * out, y: a2.y - lAy * out };
    const bOut: Pt = { x: b2.x + lAx * out, y: b2.y + lAy * out };

    const isVertical = Math.abs(lAy) > Math.abs(lAx);
    let text = "";
    let callout = "";

    if (isVertical) {
      const isA2Upper = a2.y < b2.y;
      const pTop = isA2Upper ? a2 : b2;
      const uTopY = isA2Upper ? -lAy : lAy;
      const labelX = pTop.x + nx * (textW / 2 + labelPad);
      const labelY = pTop.y + uTopY * 4 * k;
      text = `<text x="${f(labelX)}" y="${f(labelY)}" fill="${strokeColor}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="middle">${activeLabel}</text>`;
    } else {
      const labelOffset = Math.max(fs * 1.25, arrowSz * 2.3) + labelPad;
      const label: Pt = { x: mid.x + nx * labelOffset, y: mid.y + ny * labelOffset };
      const leaderEnd: Pt = Math.abs(nx) > Math.abs(ny)
        ? { x: label.x - nx * (textW / 2 + labelPad), y: label.y }
        : { x: label.x, y: label.y - ny * (fs * 0.55 + labelPad * 0.5) };
      callout = seg(mid, leaderEnd);
      text = `<text x="${f(label.x)}" y="${f(label.y + fs * 0.34)}" fill="${strokeColor}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="middle">${activeLabel}</text>`;
    }

    body = `${halo}${ext(pa, a2)}${ext(pb, b2)}${seg(aOut, a2)}${seg(b2, bOut)}${arrow(a2, -lAx, -lAy)}${arrow(b2, lAx, lAy)}${callout}${text}${clickTarget}${handles}`;
  } else {
    const half = Math.min(textW * 0.5 + fs * 0.4, len * 0.4);
    const p1: Pt = { x: mid.x - lAx * half, y: mid.y - lAy * half };
    const p2: Pt = { x: mid.x + lAx * half, y: mid.y + lAy * half };
    const text =
      `<text x="${f(mid.x)}" y="${f(mid.y + fs * 0.34)}" fill="${strokeColor}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="middle">${activeLabel}</text>`;
    body = `${halo}${ext(pa, a2)}${ext(pb, b2)}${seg(a2, p1)}${seg(p2, b2)}${arrow(a2, lAx, lAy)}${arrow(b2, -lAx, -lAy)}${text}${clickTarget}${handles}`;
  }

  const idAttr = opts.id ? ` data-dim-id="${opts.id}"` : "";
  const classAttr = opts.id ? ` class="interactive-dim group"` : "";
  return `<g${idAttr}${classAttr}>${body}</g>`;
}

/** A simple leader line from a model point to a label. */
export function leader(from: Pt, to: Pt, labelSvg: string, st: FigStyle): string {
  const k = st.k;
  const lw = 0.75 * st.line * k;
  const fs = st.font * k;
  const dot = `<circle cx="${f(from.x)}" cy="${f(from.y)}" r="${(1.8 * k).toFixed(1)}" fill="${COLOR}"/>`;
  const line = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>`;
  const text = `<text x="${f(to.x + 4 * k)}" y="${f(to.y + fs * 0.34)}" fill="${COLOR}" font-size="${pt(fs)}" font-family="${SERIF}">${labelSvg}</text>`;
  return `<g>${line}${dot}${text}</g>`;
}

/** A leader line with an arrowhead pointing to a circle, a diagonal line, a horizontal shelf, and a label. */
export function leaderWithShelf(
  circleCenter: Pt,
  circleRadius: number,
  angleRad: number,
  shelfLength: number,
  labelSvg: string,
  st: FigStyle,
  opts: {
    id?: string;
    isSelected?: boolean;
    arrowSize?: number;
    lineW?: number;
    fontPt?: number;
    labelText?: string;
    gap?: number;
  } = {},
): string {
  const k = st.k;
  const lineWVal = opts.lineW ?? st.line;
  const lw = 0.75 * lineWVal * k;
  const fs = (opts.fontPt ?? st.font) * k;

  const arrowMul = opts.arrowSize ?? st.arrowSize ?? 1.0;
  const arrowSz = 4.5 * Math.sqrt(lineWVal) * k * arrowMul;
  const arrowWd = 1.8 * Math.sqrt(lineWVal) * k * arrowMul;

  const strokeColor = opts.isSelected ? "#2563eb" : COLOR;

  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const from: Pt = {
    x: circleCenter.x + circleRadius * cos,
    y: circleCenter.y + circleRadius * sin,
  };

  const diagLen = 18 * k;
  const to: Pt = {
    x: from.x + cos * diagLen,
    y: from.y + sin * diagLen,
  };

  const isRight = cos >= 0;
  const activeLabel = opts.labelText ?? labelSvg;
  
  const shelfLenVal = opts.gap !== undefined ? opts.gap * k : shelfLength;
  const shelfEndX = to.x + (isRight ? shelfLenVal : -shelfLenVal);

  const shelfLine = `<line x1="${f(to.x)}" y1="${f(to.y)}" x2="${f(shelfEndX)}" y2="${f(to.y)}" stroke="${strokeColor}" stroke-width="${lw.toFixed(2)}"/>`;
  const diagLine = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${strokeColor}" stroke-width="${lw.toFixed(2)}"/>`;

  const bx = from.x + cos * arrowSz;
  const by = from.y + sin * arrowSz;
  const px = -sin;
  const py = cos;
  const arrow = `<polygon points="${f(from.x)},${f(from.y)} ${f(bx + px * arrowWd)},${f(by + py * arrowWd)} ${f(bx - px * arrowWd)},${f(by - py * arrowWd)}" fill="${strokeColor}"/>`;

  const textX = to.x + (isRight ? 2 * k : -shelfLenVal + 2 * k);
  const textY = to.y - 2.5 * k;
  const text = `<text x="${f(textX)}" y="${f(textY)}" fill="${strokeColor}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="start">${activeLabel}</text>`;

  const halo = opts.isSelected
    ? `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>` +
      `<line x1="${f(to.x)}" y1="${f(to.y)}" x2="${f(shelfEndX)}" y2="${f(to.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>`
    : "";

  const handles = opts.isSelected
    ? drawHandle(from, k) + drawHandle(to, k) + drawHandle({ x: shelfEndX, y: to.y }, k)
    : "";

  const clickTarget = opts.id
    ? `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>` +
      `<line x1="${f(to.x)}" y1="${f(to.y)}" x2="${f(shelfEndX)}" y2="${f(to.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>`
    : "";

  const idAttr = opts.id ? ` data-dim-id="${opts.id}"` : "";
  const classAttr = opts.id ? ` class="interactive-dim group"` : "";

  return `<g${idAttr}${classAttr}>${halo}${diagLine}${shelfLine}${arrow}${text}${clickTarget}${handles}</g>`;
}

/**
 * Monochrome CAD axis triad. In-plane axes are arrows; axes normal to the
 * page use dot (toward viewer) and cross (away from viewer) notation.
 */
export function axisTriad(
  anchor: Pt,
  dirs: { x: AxisDir; y: AxisDir; z: AxisDir },
  st: FigStyle,
): string {
  const k = st.k;
  const axisMul = st.axisLine ?? st.line;
  const lw = 0.9 * axisMul * k;
  const fs = (st.axisFont ?? Math.max(8, st.font * 0.85)) * k;
  const size = 34 * k;
  const arrowMul = st.axisArrowSize ?? st.arrowSize ?? 1.0;

  const hasNormalAxis = Object.values(dirs).some((d) => {
    const screenLen = Math.hypot(d.x, d.y);
    return screenLen < 0.18 || Math.abs(d.depth) > 0.86;
  });

  const axis = (d: AxisDir, label: string) => {
    const screenLen = Math.hypot(d.x, d.y);
    if (screenLen < 0.18 || Math.abs(d.depth) > 0.86) {
      const r = 5.1 * k * arrowMul;
      const circle = `<circle cx="${f(anchor.x)}" cy="${f(anchor.y)}" r="${r.toFixed(1)}" fill="none" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>`;
      const mark = d.depth >= 0
        ? `<circle cx="${f(anchor.x)}" cy="${f(anchor.y)}" r="${(1.7 * k * arrowMul).toFixed(1)}" fill="${COLOR}"/>`
        : `<path d="M ${f(anchor.x - r * 0.58)} ${f(anchor.y - r * 0.58)} L ${f(anchor.x + r * 0.58)} ${f(anchor.y + r * 0.58)} M ${f(anchor.x + r * 0.58)} ${f(anchor.y - r * 0.58)} L ${f(anchor.x - r * 0.58)} ${f(anchor.y + r * 0.58)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}" fill="none"/>`;
      const text = `<text x="${f(anchor.x - r - 4 * k)}" y="${f(anchor.y + r + fs * 0.75)}" fill="${COLOR}" font-size="${pt(fs)}" font-style="italic" font-family="${SERIF}" text-anchor="end">${label}</text>`;
      return circle + mark + text;
    }

    const ex = anchor.x + d.x * size;
    const ey = anchor.y + d.y * size;
    const px = -d.y;
    const py = d.x;
    const ah = 5.4 * Math.sqrt(axisMul) * k * arrowMul;
    const aw = 2.2 * Math.sqrt(axisMul) * k * arrowMul;
    const hx = ex - d.x * ah + px * aw;
    const hy = ey - d.y * ah + py * aw;
    const hx2 = ex - d.x * ah - px * aw;
    const hy2 = ey - d.y * ah - py * aw;

    let sx = anchor.x;
    let sy = anchor.y;
    if (hasNormalAxis && screenLen > 0.01) {
      const r = 5.1 * k * arrowMul;
      sx += (d.x / screenLen) * r;
      sy += (d.y / screenLen) * r;
    }

    // End line halfway into the arrowhead to join cleanly without poking through the tip
    const lx = ex - d.x * (ah * 0.5);
    const ly = ey - d.y * (ah * 0.5);

    return (
      `<line x1="${f(sx)}" y1="${f(sy)}" x2="${f(lx)}" y2="${f(ly)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>` +
      `<polygon points="${f(ex)},${f(ey)} ${f(hx)},${f(hy)} ${f(hx2)},${f(hy2)}" fill="${COLOR}"/>` +
      `<text x="${f(ex + d.x * 9 * k)}" y="${f(ey + d.y * 9 * k + fs * 0.34)}" fill="${COLOR}" font-size="${pt(fs)}" font-style="italic" font-family="${SERIF}" text-anchor="middle">${label}</text>`
    );
  };

  const origin = hasNormalAxis
    ? ""
    : `<circle cx="${f(anchor.x)}" cy="${f(anchor.y)}" r="${1.8 * k}" fill="${COLOR}"/>`;
  return `<g>${axis(dirs.z, "z")}${axis(dirs.y, "y")}${axis(dirs.x, "x")}${origin}</g>`;
}

/** A bold panel label like "(a)" placed at the panel's top-left. */
export function panelLabel(x: number, y: number, text: string, st: FigStyle, customFs?: number): string {
  const fs = (customFs ?? Math.max(st.font, st.font * 1.15)) * st.k;
  return `<text x="${f(x)}" y="${f(y)}" font-family="${SERIF}" font-size="${pt(fs)}" font-weight="700" fill="${COLOR}">${esc(text)}</text>`;
}

/** One embedded raster image panel. */
export function imagePanel(href: string, x: number, y: number, w: number, h: number): string {
  return `<image href="${href}" xlink:href="${href}" x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" preserveAspectRatio="xMidYMid meet"/>`;
}

/** Assemble the final SVG document. Width/height are expressed as inches. */
export function assembleFigureSvg(o: {
  w: number;
  h: number;
  images: string;
  body: string;
  title?: string;
  titlePt?: number;
}): string {
  const tPt = o.titlePt ?? 12;
  const title = o.title
    ? `<text x="${f(o.w / 2)}" y="${f(tPt * 1.8)}" text-anchor="middle" font-family="${SERIF}" font-size="${pt(tPt)}" font-weight="600" fill="${COLOR}">${esc(o.title)}</text>`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${(o.w / 72).toFixed(3)}in" height="${(o.h / 72).toFixed(3)}in" viewBox="0 0 ${o.w} ${o.h}">` +
    o.images + title + o.body +
    `</svg>`
  );
}
