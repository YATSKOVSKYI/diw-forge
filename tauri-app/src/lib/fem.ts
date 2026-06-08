// FEM (steady-state DC conduction) IPC types + thin invoke wrappers.
//
// These mirror the serde structs in `crates/fem-solver/src/types.rs`.  Field
// names are snake_case to match the Rust serialization (consistent with the
// rest of the DIW Forge IPC surface).

import { invoke } from "@tauri-apps/api/core";
import type { ParseResult } from "@/lib/types";

export type CurrentAxis = "x" | "y" | "z";
export type InputMode = "voltage" | "current";
export type ElectrodeMode = "dirichlet_contact" | "solid_silver";
export type MeshType = "voxel" | "tetrahedral";
export type Preconditioner = "none" | "jacobi";

export type EffectiveLengthMode =
  | { mode: "full" }
  | { mode: "auto_trimmed" }
  | { mode: "user_defined"; value: number };

export type CrossSectionMode =
  | { mode: "bounding_box" }
  | { mode: "conductive" }
  | { mode: "user_defined"; value: number };

export interface MeshSettings {
  target_element_size: number;
  refine_electrodes: boolean;
  mesh_type: MeshType;
  weld_contacts: boolean;
}

export interface SolverSettings {
  prefer_gpu: boolean;
  tolerance: number;
  max_iterations: number;
  preconditioner: Preconditioner;
  max_threads?: number;
  max_ram_mb?: number;
}

export interface SimulationInput {
  enabled: boolean;
  input_mode: InputMode;
  voltage: number;
  input_current: number;
  sigma_scaffold: number;
  sigma_silver: number;
  electrode_mode: ElectrodeMode;
  current_axis: CurrentAxis;
  source_at_max: boolean;
  effective_length: EffectiveLengthMode;
  cross_section: CrossSectionMode;
  filament_diameter: number;
  contact_depth: number | null;
  mesh: MeshSettings;
  solver: SolverSettings;
  max_glyphs: number;
}

export interface FemGeometryOptions {
  section_visible?: boolean[];
  layer_min?: number;
  layer_max?: number;
  trim_enabled?: boolean;
  trim_offset?: number;
  trim_side?: string;
  structure_width?: number;
  structure_length?: number;
  line_path_radius?: number;
}

export interface MeshInfo {
  node_count: number;
  element_count: number;
  boundary_face_count: number;
  element_size: number;
  grid_dims: [number, number, number];
  origin: [number, number, number];
  quality_min?: number | null;
  quality_avg?: number | null;
}

export interface MeshGeometry {
  info: MeshInfo;
  kind: "voxel" | "tetrahedral";
  node_positions: number[];
  boundary_quads: number[];
  surface_tris: number[];
}

export interface ConvergenceInfo {
  solver: string;
  iterations: number;
  residual: number;
  converged: boolean;
  solve_ms: number;
  memory_ram_mb?: number | null;
  memory_vram_mb?: number | null;
}

export interface FemResultSummary {
  result_id: number;
  delta_v: number;
  total_current: number;
  resistance: number;
  effective_conductivity: number;
  effective_length: number;
  effective_area: number;
  sigma_scaffold: number;
  current_density_range: [number, number];
  potential_range: [number, number];
  convergence: ConvergenceInfo;
  mesh: MeshInfo;
}

export interface VisualizationPayload {
  result_id: number;
  node_positions: number[];
  potential: number[];
  surface_indices: number[];
  glyph_positions: number[];
  glyph_vectors: number[];
  glyph_magnitude: number[];
  potential_range: [number, number];
  e_magnitude_range: [number, number];
  j_magnitude_range: [number, number];
}

export type StreamlineDirection = "forward" | "backward" | "both";
export type SeedMode = "source_face" | "volume";

export interface StreamlineOptions {
  seed_stride: number;
  max_steps: number;
  step_scale: number;
  direction: StreamlineDirection;
  color_by_potential: boolean;
  seed_mode: SeedMode;
  seed_subdiv: number;
}

export interface StreamlinePayload {
  result_id: number;
  positions: number[];
  scalar: number[];
  counts: number[];
  scalar_range: [number, number];
}

export interface CutPlaneOptions {
  axis: CurrentAxis;
  position: number;
  thickness?: number | null;
}

export interface CutPlanePayload {
  result_id: number;
  positions: number[];
  potential: number[];
  current_density: number[];
  magnitude: number[];
  potential_range: [number, number];
  j_magnitude_range: [number, number];
}

// ── Invoke wrappers ─────────────────────────────────────────────────────────────

export function femGenerateMesh(
  parsed: ParseResult,
  input: SimulationInput,
  geometry?: FemGeometryOptions,
): Promise<MeshGeometry> {
  return invoke<MeshGeometry>("fem_generate_mesh", { parsed, input, geometry });
}

export function femMeshGeometry(resultId: number): Promise<MeshGeometry> {
  return invoke<MeshGeometry>("fem_mesh_geometry", { resultId });
}

export function femRunSimulation(
  parsed: ParseResult,
  input: SimulationInput,
  geometry?: FemGeometryOptions,
): Promise<FemResultSummary> {
  return invoke<FemResultSummary>("fem_run_simulation", { parsed, input, geometry });
}

export function femGetVisualizationData(resultId: number): Promise<VisualizationPayload> {
  return invoke<VisualizationPayload>("fem_get_visualization_data", { resultId });
}

export function femUpdateCutPlane(
  resultId: number,
  options: CutPlaneOptions,
): Promise<CutPlanePayload> {
  return invoke<CutPlanePayload>("fem_update_cut_plane", { resultId, options });
}

export interface SampledField {
  potential: number[];
  j_mag: number[];
  potential_range: [number, number];
  j_magnitude_range: [number, number];
}

export function femSampleField(resultId: number, points: Float32Array | number[]): Promise<SampledField> {
  return invoke<SampledField>("fem_sample_field", {
    resultId,
    points: Array.from(points),
  });
}

// The serde cache blob is opaque to the frontend — we just round-trip it
// through the project file.  Typed as unknown to avoid coupling to the Rust
// struct shape.
export type FemCacheBlob = unknown;

export function femExportCache(resultId: number): Promise<FemCacheBlob> {
  return invoke<FemCacheBlob>("fem_export_cache", { resultId });
}

export function femImportCache(cache: FemCacheBlob): Promise<FemResultSummary> {
  return invoke<FemResultSummary>("fem_import_cache", { cache });
}

export function femComputeStreamlines(
  resultId: number,
  options: StreamlineOptions,
): Promise<StreamlinePayload> {
  return invoke<StreamlinePayload>("fem_compute_streamlines", { resultId, options });
}

export function femCancelSimulation(resultId: number): Promise<void> {
  return invoke("fem_cancel_simulation", { resultId });
}

export function femExportResults(
  resultId: number,
  format: "json" | "csv",
  path: string,
): Promise<string> {
  return invoke<string>("fem_export_results", { resultId, format, path });
}

export interface FaceMesh {
  face_id: number;
  solid_id: number;
  positions: number[];
  normals: number[];
  indices: number[];
}

export function femImportStepFile(path: string): Promise<FaceMesh[]> {
  return invoke<FaceMesh[]>("fem_import_step_file", { path });
}

export function femRunBrepSimulation(
  path: string,
  targetElementSize: number,
  sourceFaces: number[],
  sinkFaces: number[],
  sigma: number,
  meshType: MeshType,
): Promise<FemResultSummary> {
  return invoke<FemResultSummary>("fem_run_brep_simulation", {
    path,
    targetElementSize,
    sourceFaces,
    sinkFaces,
    sigma,
    meshType,
  });
}

// ── Defaults ────────────────────────────────────────────────────────────────────

export function defaultSimulationInput(filamentDiameter: number): SimulationInput {
  return {
    enabled: true,
    input_mode: "voltage",
    voltage: 1.0,
    input_current: 0.01,
    // Conductive ceramic composite ballpark: ~1e3 S/m = 1.0 S/mm.
    sigma_scaffold: 1.0,
    sigma_silver: 6.3e4,
    electrode_mode: "dirichlet_contact",
    current_axis: "x",
    source_at_max: false,
    effective_length: { mode: "auto_trimmed" },
    cross_section: { mode: "bounding_box" },
    filament_diameter: filamentDiameter,
    contact_depth: null,
    mesh: {
      // ~2 voxels across the filament: keeps the node count (and CG iteration
      // budget) reasonable while `weld_contacts` still bridges the inter-layer
      // overlap.  Going finer (e.g. d/3) multiplies nodes and can exceed the CG
      // iteration cap → a half-solved, "only a corner is hot" field.
      target_element_size: Math.max(0.05, filamentDiameter / 2),
      refine_electrodes: false,
      mesh_type: "voxel",
      // Off: the true radius gives an honest cross-section (correct σ_eff).
      // Layers still connect at crossings via 26-connectivity.  Turn on only if
      // a model disconnects.
      weld_contacts: false,
    },
    solver: {
      prefer_gpu: false,
      tolerance: 1e-7,
      max_iterations: 30000,
      preconditioner: "jacobi",
      max_threads: Math.max(1, Math.min((window.navigator.hardwareConcurrency || 4) - 2, 10)),
      max_ram_mb: 16384, // 16 GB default
    },
    max_glyphs: 20000,
  };
}
