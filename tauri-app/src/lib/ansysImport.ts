// ANSYS field-export import — thin frontend wrapper over the Rust streaming
// parser (`import_ansys_field` in src-tauri/src/ansys.rs).
//
// The file is read, parsed, NaN-filtered and spatially decimated entirely in
// Rust; we receive a compact little-endian binary blob and decode it into an
// AnsysFieldDataset here. This replaces the old approach of reading the whole
// file into a JS string (which crashed the backend and hit V8's ~512 MB string
// limit on multi-GB exports).

import { invoke } from "@tauri-apps/api/core";
import type { AnsysFieldDataset, AnsysFieldType } from "@/lib/types";

const FIELD_TYPES: AnsysFieldType[] = [
  "voltage",
  "current_density",
  "current_magnitude",
  "electric_field",
];

export interface AnsysImportResult {
  dataset: AnsysFieldDataset;
  /** Nodes kept in the file before decimation (real, non-NaN). */
  totalBeforeDecimation: number;
}

/** Default render budget. ~3M points confined to the conductor gives ≈0.035 mm
 *  effective spacing (≈11 points across a 0.4 mm filament) — excellent detail,
 *  smooth in the webview. Raising it improves field sampling at the cost of GPU
 *  memory and interactivity. */
export const DEFAULT_MAX_POINTS = 3_000_000;

export async function importAnsysField(
  filePath: string,
  maxPoints: number = DEFAULT_MAX_POINTS,
): Promise<AnsysImportResult | null> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("import_ansys_field", {
    path: filePath,
    maxPoints,
  });

  // Tauri returns the raw IPC response as an ArrayBuffer, but on some platforms
  // as a typed-array view. Normalise to a 0-offset ArrayBuffer so the Float32
  // views below stay 4-byte aligned (a nonzero byteOffset would desync them).
  let buf: ArrayBuffer | null;
  if (resp instanceof ArrayBuffer) {
    buf = resp;
  } else if (ArrayBuffer.isView(resp)) {
    const view = resp as ArrayBufferView;
    buf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  } else {
    buf = null;
  }
  if (!buf) return null;

  const dv = new DataView(buf);
  let o = 0;
  const nodeCount = dv.getUint32(o, true); o += 4;
  const hasVectors = dv.getUint32(o, true) !== 0; o += 4;
  const fieldCode = dv.getUint32(o, true); o += 4;
  const totalBefore = dv.getUint32(o, true); o += 4;

  const bMin: [number, number, number] = [
    dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true),
  ];
  o += 12;
  const bMax: [number, number, number] = [
    dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true),
  ];
  o += 12;
  const sMin = dv.getFloat32(o, true); o += 4;
  const sMax = dv.getFloat32(o, true); o += 4;

  if (nodeCount === 0) return null;

  // Zero-copy Float32 views directly over the IPC payload — no copy, no f64
  // widening. For a 50M-node vector dataset that's ~1.4 GB held once, not ~4 GB.
  // The views keep `buf` alive as long as the dataset lives.
  const nodes = new Float32Array(buf, o, nodeCount * 3); o += nodeCount * 3 * 4;
  const scalars = new Float32Array(buf, o, nodeCount); o += nodeCount * 4;

  let vectors: Float32Array | null = null;
  if (hasVectors) {
    vectors = new Float32Array(buf, o, nodeCount * 3); o += nodeCount * 3 * 4;
  }

  const name = filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "data";
  const fileName = filePath.split(/[\\/]/).pop() ?? "data.csv";

  const dataset: AnsysFieldDataset = {
    id: `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    fileName,
    fieldType: FIELD_TYPES[fieldCode] ?? "voltage",
    nodeCount,
    bounds: { min: bMin, max: bMax },
    scalarRange: { min: sMin, max: sMax },
    hasVectors,
    nodes,
    scalars,
    vectors,
    sourceNodeCount: totalBefore,
  };

  return { dataset, totalBeforeDecimation: totalBefore };
}
