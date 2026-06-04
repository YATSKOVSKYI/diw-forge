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
