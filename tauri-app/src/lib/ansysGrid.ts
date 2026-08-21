// Structured-lattice ANSYS results — IPC layer.
//
// The field itself lives in the Rust process at full resolution and is never
// shipped here. Each call below names a loaded field by `id` and gets back only
// what the viewport is about to draw, so raising glyph density or seed count is
// one round trip rather than a re-parse plus a JS-side field rebuild.
//
// Bulk payloads arrive as a single binary response with a JSON header packed in
// front (`u32 jsonLen | json | body`); `unpack` splits them.

import { invoke } from "@tauri-apps/api/core";

// ── Types mirrored from the Rust side ────────────────────────────────────────

export type AnsysFieldKind = 0 | 1 | 2 | 3; // voltage | J | |J| | E

export interface GridSummary {
  id: number;
  path: string;
  fileName: string;
  fieldType: AnsysFieldKind;
  hasVectors: boolean;
  dims: [number, number, number];
  origin: [number, number, number];
  step: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  latticeCells: number;
  validCells: number;
  conductorVolumeMm3: number;
  scalarMin: number;
  scalarMax: number;
  cellsAcrossFeature: number;
  mtime: number;
  fileLen: number;
}

export interface ScanEntry {
  path: string;
  fileName: string;
  size: number;
  mtime: number;
  isGrid: boolean;
  dims: [number, number, number] | null;
  step: [number, number, number] | null;
  header: string;
  columns: string;
}

export interface FieldStats {
  validCells: number;
  latticeCells: number;
  conductorVolumeMm3: number;
  cellVolumeMm3: number;
  min: number;
  max: number;
  mean: number;
  percentiles: number[];
  percentileLevels: number[];
  histCounts: number[];
  histEdges: number[];
  cellsAcrossFeature: number;
  underResolved: boolean;
}

export interface PlaneCurrentCurve {
  axis: number;
  positions: number[];
  currents: number[];
  areas: number[];
  mean: number;
  std: number;
  scatter: number;
}

export interface CurrentSummary {
  axis: number;
  totalCurrentA: number;
  perAxisCurrentA: [number, number, number];
  conservationError: number;
  livePlanes: number;
  curve: PlaneCurrentCurve;
}

export interface Hotspot {
  cells: number;
  volumeMm3: number;
  centroid: [number, number, number];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  peak: number;
  peakAt: [number, number, number];
  mean: number;
  share: number;
  concentration: number;
}

export interface HotspotReport {
  threshold: number;
  percentile: number;
  hotCells: number;
  hotVolumeMm3: number;
  hotVolumeFrac: number;
  clustersFound: number;
  clusterCount: number;
  clusters: Hotspot[];
  reportedShare: number;
}

export interface Probe {
  inside: boolean;
  occupancy: number;
  position: [number, number, number];
  vector: [number, number, number];
  magnitude: number;
  scalar: number;
  nearestNode: [number, number, number];
  nearestValue: number | null;
}

export interface GlyphMeta {
  count: number;
  stride: number;
  sampleSpacing: number;
  candidates: number;
  totalValid: number;
  magnitudeP99: number;
}

export interface GlyphData {
  meta: GlyphMeta;
  positions: Float32Array;
  vectors: Float32Array;
}

export type SeedMode = "uniform" | "magnitude" | "cross_layer" | "rake" | "points";

export interface StreamlineOptions {
  seedMode: SeedMode;
  count: number;
  maxLengthMm: number;
  stepFrac: number;
  bidirectional: boolean;
  rakeAxis?: number | null;
  rakePos?: number | null;
  points?: [number, number, number][] | null;
  minMagnitudeFrac: number;
}

export interface StreamlineMeta {
  lineCount: number;
  pointCount: number;
  seedsRequested: number;
  seedsUsed: number;
  stride: number;
  stepMm: number;
  truncated: number;
  magnitudeP99: number;
  biasedSeeding: boolean;
}

export interface StreamlineData {
  meta: StreamlineMeta;
  /** Vertices per polyline. */
  counts: Uint32Array;
  positions: Float32Array;
  magnitudes: Float32Array;
}

export interface SliceMeta {
  nu: number;
  nv: number;
  axis: number;
  position: number;
  origin: [number, number, number];
  du: [number, number, number];
  dv: [number, number, number];
  min: number;
  max: number;
  covered: number;
}

export interface SurfaceMeta {
  vertexCount: number;
  triangleCount: number;
  stride: number;
  cellMm: number;
  smoothIterations: number;
  maxShiftMm: number;
  scalarMin: number;
  scalarMax: number;
}

export interface SurfaceData {
  meta: SurfaceMeta;
  positions: Float32Array;
  normals: Float32Array;
  /** Field value just inside the wall; NaN where the mask resolves no solid. */
  scalars: Float32Array;
  indices: Uint32Array;
}

export interface SliceData {
  meta: SliceMeta;
  /** NaN where the plane is outside the conductor. */
  scalars: Float32Array;
  /** Trilinear occupancy, for anti-aliasing the conductor outline. */
  occupancy: Float32Array;
}

// ── Binary unpacking ─────────────────────────────────────────────────────────

/** Normalise a Tauri IPC response to a 0-offset ArrayBuffer.
 *  A nonzero byteOffset would desync the Float32 views taken below, which must
 *  stay 4-byte aligned. */
function toBuffer(resp: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (resp instanceof ArrayBuffer) return resp;
  const v = resp as ArrayBufferView;
  return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
}

function unpack<M>(resp: ArrayBuffer | ArrayBufferView): { meta: M; buf: ArrayBuffer; offset: number } {
  const buf = toBuffer(resp);
  const dv = new DataView(buf);
  const jsonLen = dv.getUint32(0, true);
  const json = new TextDecoder().decode(new Uint8Array(buf, 4, jsonLen));
  return { meta: JSON.parse(json) as M, buf, offset: 4 + jsonLen };
}

/** Copy `n` floats out of `buf` at `off`.
 *  A copy rather than a view: the packed header makes the body's alignment
 *  arbitrary, and an unaligned Float32Array view throws. */
function floats(buf: ArrayBuffer, off: number, n: number): Float32Array {
  return new Float32Array(buf.slice(off, off + n * 4));
}

// ── Commands ─────────────────────────────────────────────────────────────────

/** Find every ANSYS field export under a folder. */
export function scanFolder(path: string, recursive = true): Promise<ScanEntry[]> {
  return invoke<ScanEntry[]>("ansys_scan_folder", { path, recursive });
}

export function isGridExport(path: string): Promise<boolean> {
  return invoke<boolean>("ansys_is_grid", { path });
}

/** Load a grid export at full resolution into the Rust-side registry. */
export function loadGrid(path: string): Promise<GridSummary> {
  return invoke<GridSummary>("ansys_load_grid", { path });
}

export function releaseGrid(id: number): Promise<void> {
  return invoke<void>("ansys_release", { id });
}

/** Has the source file changed since import (e.g. AEDT re-solved)? */
export function isStale(id: number): Promise<boolean> {
  return invoke<boolean>("ansys_is_stale", { id });
}

export function fieldStats(id: number, bins = 64): Promise<FieldStats> {
  return invoke<FieldStats>("ansys_stats", { id, bins });
}

export function planeCurrents(id: number, axis: number, refine = 3): Promise<PlaneCurrentCurve> {
  return invoke<PlaneCurrentCurve>("ansys_plane_currents", { id, axis, refine });
}

export function currentSummary(id: number, refine = 3): Promise<CurrentSummary> {
  return invoke<CurrentSummary>("ansys_current_summary", { id, refine });
}

export function hotspots(
  id: number,
  options: { percentile: number; threshold?: number | null; minCells: number; limit: number },
): Promise<HotspotReport> {
  return invoke<HotspotReport>("ansys_hotspots", { id, options });
}

export function probe(id: number, point: [number, number, number]): Promise<Probe> {
  return invoke<Probe>("ansys_probe", { id, point });
}

export async function glyphs(
  id: number,
  options: {
    budget: number;
    stride?: number | null;
    minMagnitudeFrac: number;
    clipAxis?: number | null;
    clipPos?: number | null;
    clipThickness?: number | null;
  },
): Promise<GlyphData> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_glyphs", { id, options });
  const { meta, buf, offset } = unpack<GlyphMeta>(resp);
  // u32 count | u32 stride, then positions then vectors.
  const o = offset + 8;
  const n = meta.count;
  return {
    meta,
    positions: floats(buf, o, n * 3),
    vectors: floats(buf, o + n * 12, n * 3),
  };
}

export async function streamlines(id: number, options: StreamlineOptions): Promise<StreamlineData> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_streamlines", { id, options });
  const { meta, buf, offset } = unpack<StreamlineMeta>(resp);
  // u32 lineCount | u32 pointCount | u32[lineCount] counts | positions | magnitudes
  let o = offset + 8;
  const counts = new Uint32Array(buf.slice(o, o + meta.lineCount * 4));
  o += meta.lineCount * 4;
  const positions = floats(buf, o, meta.pointCount * 3);
  o += meta.pointCount * 12;
  const magnitudes = floats(buf, o, meta.pointCount);
  return { meta, counts, positions, magnitudes };
}

export async function slice(
  id: number,
  axis: number,
  position: number,
  refine = 2,
): Promise<SliceData> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_slice", {
    id,
    axis,
    position,
    refine,
  });
  const { meta, buf, offset } = unpack<SliceMeta>(resp);
  const o = offset + 8;
  const n = meta.nu * meta.nv;
  return {
    meta,
    scalars: floats(buf, o, n),
    occupancy: floats(buf, o + n * 4, n),
  };
}

/** The solved body as a mesh, extracted from the export's own mask. */
export async function surface(
  id: number,
  options: { stride?: number | null; budgetTris: number; smoothIterations: number },
): Promise<SurfaceData> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_surface", { id, options });
  const { meta, buf, offset } = unpack<SurfaceMeta>(resp);
  // u32 vcount | u32 tcount | positions | normals | scalars | indices
  let o = offset + 8;
  const v = meta.vertexCount;
  const positions = floats(buf, o, v * 3);
  o += v * 12;
  const normals = floats(buf, o, v * 3);
  o += v * 12;
  const scalars = floats(buf, o, v);
  o += v * 4;
  const indices = new Uint32Array(buf.slice(o, o + meta.triangleCount * 12));
  return { meta, positions, normals, scalars, indices };
}

// ── Presentation helpers ─────────────────────────────────────────────────────

export const FIELD_UNITS: Record<AnsysFieldKind, string> = {
  0: "V",
  1: "A/m²",
  2: "A/m²",
  3: "V/m",
};

/** Engineering-notation formatter for field values, e.g. `1.39e4 A/m²`. */
export function fmtField(v: number, kind: AnsysFieldKind, digits = 3): string {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const body = a !== 0 && (a < 1e-2 || a >= 1e5) ? v.toExponential(digits) : v.toPrecision(digits + 1);
  return `${body} ${FIELD_UNITS[kind]}`;
}

/** Current with an SI prefix — A, mA or µA as the magnitude warrants. */
export function fmtCurrent(a: number, digits = 4): string {
  if (!Number.isFinite(a)) return "—";
  const m = Math.abs(a);
  if (m >= 1) return `${a.toPrecision(digits)} A`;
  if (m >= 1e-3) return `${(a * 1e3).toPrecision(digits)} mA`;
  if (m >= 1e-6) return `${(a * 1e6).toPrecision(digits)} µA`;
  return `${a.toExponential(digits - 1)} A`;
}

export const AXIS_NAMES = ["X", "Y", "Z"] as const;
