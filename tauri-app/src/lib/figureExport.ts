// Saving publication figures.
//
// Three formats, because three different things happen to a figure: SVG for the
// journal and for anyone who wants to edit it, PNG for the places that still
// only take pixels, and PowerPoint for a talk. All three come from the *same*
// SVG, so what the preview shows is what every one of them contains.
//
// File writes go through the Rust commands; the frontend is deliberately not
// given a broad filesystem scope.

import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

import { buildPptx, buildEditablePptx, type SlideSize } from "./pptx";

/** Save a vector SVG (opens in Illustrator / PowerPoint with editable vectors). */
export async function saveSvgFile(svg: string, name: string): Promise<string | null> {
  if (!isTauri()) return null;
  const path = await save({
    defaultPath: `${name}.svg`,
    filters: [{ name: "SVG (vector)", extensions: ["svg"] }],
  });
  if (!path) return null;
  await invoke("save_text_file", { path, contents: svg });
  return path;
}

/**
 * Rasterise a figure SVG at a chosen pixel size.
 *
 * The SVG's own `width` and `height` are rewritten to the target before it is
 * handed to the image decoder. Without that the browser rasterises at the
 * figure's nominal size — ten inches, so 960 pixels — and `drawImage` then
 * *enlarges that bitmap*, so asking for 300 dpi gives a soft 96 dpi picture
 * scaled up. Rewriting the attributes makes the decoder do the work at full
 * resolution, and the text and strokes come out sharp.
 */
export function rasterizeSvg(
  svg: string,
  w: number,
  h: number,
  background: string | null = null,
): Promise<Blob> {
  const sized = svg.replace(
    /^(<svg\b[^>]*?)\swidth="[^"]*"\s+height="[^"]*"/,
    `$1 width="${Math.round(w)}" height="${Math.round(h)}"`,
  );
  return new Promise((resolve, reject) => {
    const blob = new Blob([sized], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(w));
        c.height = Math.max(1, Math.round(h));
        const ctx = c.getContext("2d");
        if (!ctx) {
          reject(new Error("no 2d context"));
          return;
        }
        if (background) {
          ctx.fillStyle = background;
          ctx.fillRect(0, 0, c.width, c.height);
        }
        ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob((b) => (b ? resolve(b) : reject(new Error("png encode failed"))), "image/png");
      } catch (e) {
        URL.revokeObjectURL(url);
        reject(e);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("svg render failed"));
    };
    img.src = url;
  });
}

/** Save a PNG blob. */
export async function savePngFile(png: Blob, name: string): Promise<string | null> {
  if (!isTauri()) return null;
  const path = await save({
    defaultPath: `${name}.png`,
    filters: [{ name: "PNG", extensions: ["png"] }],
  });
  if (!path) return null;
  await saveBytes(path, new Uint8Array(await png.arrayBuffer()));
  return path;
}

/**
 * Save a one-slide deck holding the figure.
 *
 * The picture carries the vector and the raster together — see `pptx.ts` — so
 * the slide stays sharp at any projector size in current PowerPoint and still
 * shows something in everything else.
 */
export async function savePptxFile(
  svg: string,
  widthPt: number,
  heightPt: number,
  name: string,
  opts: { slide?: SlideSize; pixelWidth?: number; title?: string } = {},
): Promise<string | null> {
  if (!isTauri()) return null;
  const path = await save({
    defaultPath: `${name}.pptx`,
    filters: [{ name: "PowerPoint", extensions: ["pptx"] }],
  });
  if (!path) return null;
  const pw = Math.max(600, Math.round(opts.pixelWidth ?? widthPt * 4));
  const png = await rasterizeSvg(svg, pw, Math.round((pw * heightPt) / widthPt), "#ffffff");
  const deck = buildPptx({
    svg,
    png: new Uint8Array(await png.arrayBuffer()),
    widthPt,
    heightPt,
    title: opts.title ?? name,
    slide: opts.slide,
  });
  await saveBytes(path, deck);
  return path;
}

/**
 * Save a one-slide deck holding the figure as PowerPoint's own objects —
 * pictures, lines, freeforms and text boxes, grouped as the figure is (see
 * `buildEditablePptx`) — at `widthPt` on the slide.
 */
export async function saveEditablePptxFile(
  svg: string,
  widthPt: number,
  name: string,
  opts: { slide?: SlideSize; title?: string } = {},
): Promise<string | null> {
  if (!isTauri()) return null;
  const path = await save({
    defaultPath: `${name}.pptx`,
    filters: [{ name: "PowerPoint", extensions: ["pptx"] }],
  });
  if (!path) return null;
  const deck = buildEditablePptx({ svg, widthPt, title: opts.title ?? name, slide: opts.slide });
  await saveBytes(path, deck);
  return path;
}

/**
 * Hand bytes to Rust as base64.
 *
 * The byte-array command turns every byte into its own JSON number, which the
 * WebView copes with for a thumbnail and chokes on for a twenty-megabyte deck.
 * Base64 is a third larger on the wire and orders of magnitude cheaper to
 * serialise, and it is chunked here so the intermediate string never has to be
 * built by a single `apply` with a million arguments.
 */
async function saveBytes(path: string, bytes: Uint8Array): Promise<void> {
  await invoke("save_base64_file", { path, data: toBase64(bytes) });
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}
