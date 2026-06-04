// Save publication figures via the Rust file-IO commands (the app keeps file
// writes in Rust so the frontend needs no broad fs scope).

import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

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
 * Rasterise a full figure SVG (vector annotations + embedded model raster) into
 * a single transparent PNG — guaranteed to look identical to the preview and to
 * paste cleanly into apps with weak SVG support.
 */
export function rasterizeSvg(svg: string, w: number, h: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        if (!ctx) { reject(new Error("no 2d context")); return; }
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL("image/png"));
      } catch (e) {
        URL.revokeObjectURL(url);
        reject(e);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("svg render failed")); };
    img.src = url;
  });
}

/** Save a transparent PNG from a data-URL. */
export async function savePngFile(dataUrl: string, name: string): Promise<string | null> {
  if (!isTauri()) return null;
  const path = await save({
    defaultPath: `${name}.png`,
    filters: [{ name: "PNG (transparent)", extensions: ["png"] }],
  });
  if (!path) return null;
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  await invoke("save_binary_file", { path, bytes: Array.from(new Uint8Array(buf)) });
  return path;
}
