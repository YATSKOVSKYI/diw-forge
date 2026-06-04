// Vector SVG figure builder.
//
// A figure = a high-resolution transparent PNG of the 3D model (embedded as an
// <image>) plus VECTOR annotations (dimension lines, arrowheads, italic labels,
// an axis triad, a title).  Exporting the SVG keeps every annotation as true
// vector geometry, so it opens cleanly in Adobe Illustrator / PowerPoint while
// the model stays a crisp transparent raster.

export interface Pt { x: number; y: number; }

const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = "Inter, system-ui, sans-serif";

function esc(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));
}

/** Italic symbol + optional subscript, as SVG tspans (e.g. h, "p" → hₚ). */
export function symTspan(base: string, sub?: string): string {
  const b = `<tspan font-style="italic">${esc(base)}</tspan>`;
  const s = sub
    ? `<tspan font-style="italic" baseline-shift="sub" font-size="0.68em">${esc(sub)}</tspan>`
    : "";
  return b + s;
}

const f = (n: number) => n.toFixed(1);

/**
 * An engineering dimension between two projected points: extension lines, a
 * dimension line with arrowheads, and a label — all offset outward (away from
 * `center`).  `labelSvg` is raw SVG tspan markup (use `symTspan`).
 */
export function dimension(
  pa: Pt, pb: Pt, center: Pt, labelSvg: string,
  opts: { gap?: number; color?: string; value?: string } = {},
): string {
  const gap = opts.gap ?? 48;
  const color = opts.color ?? "#1d2530";
  const dx = pb.x - pa.x, dy = pb.y - pa.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  let nx = -uy, ny = ux;
  const mx = (pa.x + pb.x) / 2, my = (pa.y + pb.y) / 2;
  if ((mx - center.x) * nx + (my - center.y) * ny < 0) { nx = -nx; ny = -ny; }

  const a2: Pt = { x: pa.x + nx * gap, y: pa.y + ny * gap };
  const b2: Pt = { x: pb.x + nx * gap, y: pb.y + ny * gap };

  const ext = (p: Pt, p2: Pt) =>
    `<line x1="${f(p.x + nx * 6)}" y1="${f(p.y + ny * 6)}" x2="${f(p2.x + nx * 5)}" y2="${f(p2.y + ny * 5)}" stroke="${color}" stroke-width="1.2"/>`;

  const dim = `<line x1="${f(a2.x)}" y1="${f(a2.y)}" x2="${f(b2.x)}" y2="${f(b2.y)}" stroke="${color}" stroke-width="1.4"/>`;

  const arrow = (tip: Pt, ax: number, ay: number) => {
    const size = 11, half = 3.6;
    const bx = tip.x + ax * size, by = tip.y + ay * size;
    const px = -ay, py = ax;
    return `<polygon points="${f(tip.x)},${f(tip.y)} ${f(bx + px * half)},${f(by + py * half)} ${f(bx - px * half)},${f(by - py * half)}" fill="${color}"/>`;
  };
  const dAx = (b2.x - a2.x) / len, dAy = (b2.y - a2.y) / len;
  const arrows = arrow(a2, dAx, dAy) + arrow(b2, -dAx, -dAy);

  const lx = (a2.x + b2.x) / 2 + nx * 18;
  const ly = (a2.y + b2.y) / 2 + ny * 18;
  const value = opts.value
    ? `<tspan font-style="normal" font-size="0.74em" fill="#5a6675"> = ${esc(opts.value)}</tspan>`
    : "";
  const text =
    `<text x="${f(lx)}" y="${f(ly)}" fill="${color}" font-size="20" font-family="${SERIF}" text-anchor="middle" dominant-baseline="middle" paint-order="stroke" stroke="#ffffff" stroke-width="3" stroke-linejoin="round">${labelSvg}${value}</text>`;

  return `<g>${ext(pa, a2)}${ext(pb, b2)}${dim}${arrows}${text}</g>`;
}

/** A leader line from a model point to a label (for d / part callouts). */
export function leader(from: Pt, to: Pt, labelSvg: string, color = "#1d2530"): string {
  const dot = `<circle cx="${f(from.x)}" cy="${f(from.y)}" r="3" fill="${color}"/>`;
  const line = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${color}" stroke-width="1.2"/>`;
  const text = `<text x="${f(to.x + 6)}" y="${f(to.y)}" fill="${color}" font-size="20" font-family="${SERIF}" dominant-baseline="middle" paint-order="stroke" stroke="#fff" stroke-width="3" stroke-linejoin="round">${labelSvg}</text>`;
  return `<g>${line}${dot}${text}</g>`;
}

/**
 * A small vector axis triad at `anchor`, oriented by projecting world axes.
 * `dirs` are the screen directions of +X,+Y,+Z (unit-ish vectors, y-down).
 */
export function axisTriad(
  anchor: Pt,
  dirs: { x: Pt; y: Pt; z: Pt },
  size = 46,
): string {
  const axis = (d: Pt, color: string, label: string) => {
    const ex = anchor.x + d.x * size, ey = anchor.y + d.y * size;
    const px = -d.y, py = d.x;
    const hx = ex + (-d.x + px) * 6, hy = ey + (-d.y + py) * 6;
    const hx2 = ex + (-d.x - px) * 6, hy2 = ey + (-d.y - py) * 6;
    return `<g>
      <line x1="${f(anchor.x)}" y1="${f(anchor.y)}" x2="${f(ex)}" y2="${f(ey)}" stroke="${color}" stroke-width="2"/>
      <polygon points="${f(ex)},${f(ey)} ${f(hx)},${f(hy)} ${f(hx2)},${f(hy2)}" fill="${color}"/>
      <text x="${f(ex + d.x * 12)}" y="${f(ey + d.y * 12)}" fill="${color}" font-size="17" font-weight="700" font-family="${SANS}" text-anchor="middle" dominant-baseline="middle" paint-order="stroke" stroke="#fff" stroke-width="3" stroke-linejoin="round">${label}</text>
    </g>`;
  };
  return `<g>${axis(dirs.z, "#3b6fd6", "z")}${axis(dirs.y, "#3a9c4e", "y")}${axis(dirs.x, "#cf4646", "x")}</g>`;
}

/** Assemble the final SVG document (embedded raster + vector overlay). */
export function assembleFigureSvg(o: {
  w: number; h: number; pngHref: string; body: string; title?: string;
}): string {
  const title = o.title
    ? `<text x="${f(o.w / 2)}" y="40" text-anchor="middle" font-family="${SANS}" font-size="24" font-weight="600" fill="#1d2530">${esc(o.title)}</text>`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${o.w}" height="${o.h}" viewBox="0 0 ${o.w} ${o.h}">` +
    `<image xlink:href="${o.pngHref}" x="0" y="0" width="${o.w}" height="${o.h}" preserveAspectRatio="xMidYMid meet"/>` +
    title + o.body +
    `</svg>`
  );
}
