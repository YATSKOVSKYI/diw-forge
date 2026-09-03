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
  /** Bin edges are log-spaced. */
  histLog: boolean;
  /** Share of the volume integral carried by each tenth of the volume,
   *  weakest first. Sums to 1. */
  shareByDecile: number[];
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

export type Derived = "magnitude" | "curvature" | "transverse" | "alignment" | "crowding";
export type Placement = "lattice" | "poisson" | "poisson_weighted";

export interface DerivedSummary {
  kind: Derived;
  label: string;
  unit: string;
  min: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
  /** Cells where the finite-difference stencil left the conductor. */
  undefined: number;
  defined: number;
  /** Does a low value mean "nothing happening here"? */
  zeroIsUniform: boolean;
}

export interface GlyphMeta {
  count: number;
  /** 0 when the placement is not lattice-based. */
  stride: number;
  sampleSpacing: number;
  candidates: number;
  totalValid: number;
  magnitudeP99: number;
  /** 65 ascending order statistics of |J|, for rank-based arrow lengths. */
  magnitudeQuantiles: number[];
  color: DerivedSummary;
  /** True when placement density was deliberately biased. */
  weighted: boolean;
}

export interface GlyphData {
  meta: GlyphMeta;
  positions: Float32Array;
  vectors: Float32Array;
  /** The colour scalar at each glyph. */
  scalars: Float32Array;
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

/** What a folder scan found — plus enough context to explain finding nothing. */
export interface ScanResult {
  entries: ScanEntry[];
  dirsScanned: number;
  examined: number;
  rejected: number;
  /** `.aedt` projects seen. Projects but no exports means the Field Calculator
   *  export step was never run. */
  projects: string[];
  /** A cap stopped the sweep; the listing is partial. */
  truncated: boolean;
  /** The linked folder is AEDT's solver-state directory, which never holds
   *  field exports — an easy folder to pick by mistake. */
  rootIsResultsFolder: boolean;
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
export function scanFolder(path: string, recursive = true): Promise<ScanResult> {
  return invoke<ScanResult>("ansys_scan_folder", { path, recursive });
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
    /** Blue-noise spacing in mm, named outright instead of derived from the
     *  budget — AEDT's `ArrowSpacing`. The budget still caps the count. */
    spacingMm?: number | null;
    placement: Placement;
    colorBy: Derived;
    weightBy: Derived;
    axis: number;
    minMagnitudeFrac: number;
    minColorPercentile: number;
    clipAxis?: number | null;
    clipPos?: number | null;
    clipThickness?: number | null;
  },
): Promise<GlyphData> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_glyphs", { id, options });
  const { meta, buf, offset } = unpack<GlyphMeta>(resp);
  // u32 count | u32 stride, then positions, vectors, scalars.
  const o = offset + 8;
  const n = meta.count;
  return {
    meta,
    positions: floats(buf, o, n * 3),
    vectors: floats(buf, o + n * 12, n * 3),
    scalars: floats(buf, o + n * 24, n),
  };
}

/** Range, percentiles and coverage of a derived field. */
export function derivedSummary(id: number, kind: Derived, axis: number): Promise<DerivedSummary> {
  return invoke<DerivedSummary>("ansys_derived_summary", { id, kind, axis });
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

/** What the STEP importer made of the file itself, before any question of
 *  whether it lines up with the field. */
export interface ImportReport {
  solids: number;
  facesTotal: number;
  facesMeshed: number;
  facesFailed: number;
  triangles: number;
  vertices: number;
  /** Millimetres per file unit, read from the file's own unit context. */
  lengthScaleMm: number;
  /** Triangle edges used by only one triangle. Zero for a closed solid. */
  openEdges: number;
  /** Edges whose two triangles run the same way — a patch that is inside out. */
  inconsistentEdges: number;
  /** Faces the importer refused to draw, with the reason. */
  failures: string[];
  warnings: string[];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

export interface AlignmentReport {
  vertices: number;
  triangles: number;
  /** Fraction of CAD vertices sitting on the solved boundary. */
  onSurface: number;
  outside: number;
  inside: number;
  stepBoundsMin: [number, number, number];
  stepBoundsMax: [number, number, number];
  fieldBoundsMin: [number, number, number];
  fieldBoundsMax: [number, number, number];
  centreOffset: [number, number, number];
  sizeRatio: number;
  suggestedScale: number | null;
  accepted: boolean;
  verdict: string;
  /** Chord tolerance the mesh was actually built at, mm. */
  chordTolMm: number;
  /** What the tessellation cost, ms. */
  importMs: number;
  import: ImportReport;
}

export interface StepBody {
  report: AlignmentReport;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

/** Load a CAD body and check it against the field's mask.
 *  Geometry comes back empty when the check fails — the report always says why. */
/** The outline a plane cuts out of the loaded body, as closed curves. */
export interface SectionMeta {
  /** `step` when the curves came from imported CAD, `mask` from the export's
   *  own validity mask. */
  source: "step" | "mask";
  axis: number;
  position: number;
  /** Points in each curve, in order. */
  loops: number[];
  /** Whether each curve closed. One that did not is where the body has a gap. */
  closed: boolean[];
  segments: number;
  /** Curves that did not close — non-zero only when the body has a hole. */
  openChains: number;
  /** Cut pieces dropped as interior: the filament crossings that used to be
   *  drawn straight through one another. */
  interiorDropped: number;
  /** The two model axes the coordinates are in. */
  planeAxes: [number, number];
}

export interface SectionOutline {
  meta: SectionMeta;
  /** One curve per entry, as `[x0, y0, x1, y1, ...]` in millimetres. */
  loops: Float32Array[];
}

/**
 * Cut the loaded body with a plane and get back the boundary of the material.
 *
 * Not the same thing as chaining the raw triangle cut. A fused scaffold is
 * exported as overlapping Z-band shells, so the raw cut draws each filament's
 * own outline straight through its neighbour's at every crossing; this returns
 * the union, which is what a section is.
 */
export async function bodySection(
  id: number,
  axis: 0 | 1 | 2,
  position: number,
  options: { weld?: number; simplify?: number; raw?: boolean } = {},
): Promise<SectionOutline> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_body_section", {
    id,
    axis,
    position,
    options,
  });
  const { meta, buf, offset } = unpack<SectionMeta>(resp);
  let o = offset;
  const loops: Float32Array[] = [];
  for (const n of meta.loops) {
    loops.push(floats(buf, o, n * 2));
    o += n * 8;
  }
  return { meta, loops };
}

/** Forget the body kept for sectioning. */
export function clearBody(id: number): Promise<void> {
  return invoke<void>("ansys_clear_body", { id });
}

export async function loadStep(
  id: number,
  path: string,
  options: {
    scale: number;
    offset: [number, number, number];
    force: boolean;
    /** Mesh-to-surface tolerance in mm; null derives it from the field's cell. */
    chordTol?: number | null;
  },
): Promise<StepBody> {
  const resp = await invoke<ArrayBuffer | ArrayBufferView>("ansys_load_step", {
    id,
    path,
    options,
  });
  const { meta, buf, offset } = unpack<AlignmentReport>(resp);
  let o = offset;
  const dv = new DataView(buf);
  const v = dv.getUint32(o, true);
  const t = dv.getUint32(o + 4, true);
  o += 8;
  const positions = floats(buf, o, v * 3);
  o += v * 12;
  const normals = floats(buf, o, v * 3);
  o += v * 12;
  const indices = new Uint32Array(buf.slice(o, o + t * 12));
  return { report: meta, positions, normals, indices };
}

// ── Driving AEDT to produce the exports ──────────────────────────────────────

export interface ExportRequest {
  folder: string;
  projects?: string[];
  /** Grid spacing in model units (mm for these models). */
  spacing: number;
  quantity: string;
  outDir?: string;
  /** Report the plan and stop, without starting AEDT. */
  dryRun?: boolean;
  force?: boolean;
  overwrite?: boolean;
  graphical?: boolean;
  version?: string;
}

export interface ExportOutcome {
  exitCode: number;
  files: string[];
  events: Record<string, unknown>[];
  log: string;
  python: string;
}

/** One line of the exporter's output. */
export interface ExportLine {
  payload: Record<string, unknown> | null;
  raw: string;
  isStderr: boolean;
}

/** A tick's worth of lines, delivered on the `ansys-export` channel.
 *
 *  Batched on the Rust side: PyAEDT writes dozens of lines a second, and one
 *  event per line saturates the WebView's message queue to the point where
 *  Windows declares the window unresponsive. */
export interface ExportBatch {
  lines: ExportLine[];
}

/** Resolves to the Python interpreter that will be used, or rejects with a
 *  message explaining exactly what is missing. */
export function exportAvailable(): Promise<string> {
  return invoke<string>("ansys_export_available");
}

export function batchExport(request: ExportRequest): Promise<ExportOutcome> {
  return invoke<ExportOutcome>("ansys_batch_export", { request });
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
