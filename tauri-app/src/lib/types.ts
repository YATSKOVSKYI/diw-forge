// TypeScript mirror of the Rust types exposed via Tauri IPC.
// Hand-maintained for now; if the contract drifts, switch to `ts-rs` codegen.

import type { DimVarId } from "@/lib/dimensionVars";
import { DIM_DEFAULT_ITEMS } from "@/lib/dimensions3d";
import type { FemFigureSettings } from "@/lib/femFigureBuild";
import type { CondVizState } from "@/lib/conduction";

export type SectionType =
  | "perimeter" | "inner_perimeter" | "infill" | "solid_infill"
  | "support" | "skirt" | "brim" | "bridge" | "raft" | "travel" | "unknown"
  | "overlap";

export interface Segment {
  start:        [number, number, number];
  end:          [number, number, number];
  section:      SectionType;
  layer:        number;
  is_extrusion: boolean;
}

export interface ParseResult {
  segments:    Segment[];
  layer_count: number;
  bounds_min:  [number, number, number];
  bounds_max:  [number, number, number];
  center:      [number, number, number];
}

// Printer kinematics. Toolpaths always stay in nozzle-relative logical XYZ;
// this profile is applied only while exporting controller-ready G-code.
export type ControllerAxis = "x" | "y" | "z";
export type MotionComponent = "toolhead" | "bed";
export type PrintStartMode = "manual_gap" | "controller_position" | "home";

export interface PrinterAxisConfig {
  controller_axis: ControllerAxis;
  motion: MotionComponent;
  invert: boolean;
}

export interface PrinterProfile {
  name: string;
  bed_size: [number, number, number];
  work_offset: [number, number, number];
  axes: [PrinterAxisConfig, PrinterAxisConfig, PrinterAxisConfig];
  home_before_print: boolean;
  disable_motors_after_print: boolean;
  start_mode?: PrintStartMode | null;
  manual_anchor?: "center" | "first_point";
}

export const DEFAULT_PRINTER_PROFILE: PrinterProfile = {
  name: "Generic Cartesian DIW",
  bed_size: [200, 200, 200],
  work_offset: [0, 0, 0],
  axes: [
    { controller_axis: "x", motion: "toolhead", invert: false },
    { controller_axis: "y", motion: "toolhead", invert: false },
    { controller_axis: "z", motion: "toolhead", invert: false },
  ],
  home_before_print: true,
  disable_motors_after_print: true,
};

// ── Scaffold generator types ────────────────────────────────────────────────

export type TrimSide = "both" | "left" | "right" | "both_x" | "front" | "back" | "all";

/** Which end of the legs holds a layer's U-turns.
 *  `auto` lets the generator minimise inter-layer travel (the phase then
 *  depends on where the previous layer ended); `aligned` keeps every layer of
 *  one orientation turning at the same end; `mirrored` swaps the end on each
 *  next layer of that orientation. */
export type UTurnPhase = "auto" | "aligned" | "mirrored";

/** How the tiling remainder is absorbed at the structure edges.
 *  `centred` keeps the entered pitch and splits the leftover into equal
 *  margins (outer legs sit inside the boundary — ribbed side walls when the
 *  two axes don't tile alike); `flush` stretches each orientation's pitch so
 *  its outermost legs land on the boundary. */
export type EdgeFit = "centred" | "flush";

/** Infill topology.  `honeycomb` is the hexagonal wall lattice of the FEA
 *  reference structure — see `ScaffoldPattern` in scaffold-gen/src/params.rs. */
export type ScaffoldPattern = "orthogonal" | "diamond" | "honeycomb";

/** Which pair of scaffold faces the silver plates attach to.
 *  `y` = the front/back terminals (default), `x` = left/right, `z` = bottom/top. */
export type ElectrodeAxis = "x" | "y" | "z";

/** Which of the two faces along {@link ElectrodeAxis} get a plate. */
export type ElectrodeSides = "both" | "min" | "max" | "none";

/** Where a plate sits inside the scaffold face when it is smaller than it. */
export type ElectrodeAlign = "min" | "center" | "max";

export interface PShapeScaffoldParams {
  structure_length: number;
  structure_width:  number;
  pattern:          ScaffoldPattern;
  diamond_angle_1:  number;
  diamond_angle_2:  number;
  /** Honeycomb inclined wall length ℓ (mm) — the zigzag segment. */
  honeycomb_wall_length: number;
  /** Honeycomb cell opening angle α (°) at a zigzag vertex; θc = 90 − α/2. */
  honeycomb_cell_angle:  number;
  /** Split the wall network across zigzag/bond layers, the way the reference
   *  structure was printed.  `false` puts the whole cell in every layer. */
  honeycomb_bond_layers: boolean;
  /** Turn the honeycomb a quarter turn: rows along Y, bonds along X. */
  honeycomb_rotate_90:   boolean;
  filament_diameter: number;
  filament_spacing:  number;
  layer_spacing:     number;
  layer_count:       number;
  u_shape_width:     number;
  u_shape_length:    number;
  edge_offset:       number;
  line_path_radius:  number;
  alternate_layer_rotation: boolean;
  alternate_path_direction: boolean;
  u_turn_phase:     UTurnPhase;
  edge_fit:         EdgeFit;
  fit_to_structure: boolean;
  extend_leg_ends:  boolean;
  clean_layer_start: boolean;
  skirt_loops: number;
  skirt_gap:   number;
  // ── G-code print settings ────────────────────────────────────────────────
  print_speed:          number;   // mm/min
  skirt_speed:          number;   // mm/min
  travel_speed:         number;   // mm/min
  z_speed:              number;   // mm/min
  first_layer_speed:    number;   // 0.1–1.0 multiplier
  extrusion_multiplier: number;
  feed_diameter:        number;   // mm (syringe inner ø or filament ø)
  // ── Trimming & Electrodes ────────────────────────────────────────────────
  trim_enabled:         boolean;
  trim_applied:         boolean;
  trim_offset:          number;
  applied_trim_offset:  number | null;
  trim_side:            TrimSide;
  electrodes_enabled:      boolean;
  electrode_thickness:     number;
  electrode_corner_radius: number;
  electrode_corner_mode:   "corners" | "full";
  /** Footprint width (mm), measured face-on. 0 = follow the scaffold (flush).
   *  When `electrode_width_var` is set this field is *derived* — the store
   *  recomputes it from the bound part dimension on every edit. */
  electrode_width:         number;
  /** Footprint height (mm), measured face-on. 0 = follow the scaffold (flush).
   *  Derived when `electrode_height_var` is set. */
  electrode_height:        number;
  /** Part dimension the width follows (`""` = plain manual number). */
  electrode_width_var:     DimVarId | "";
  /** Multiplier applied to the bound width variable. */
  electrode_width_k:       number;
  /** Part dimension the height follows (`""` = plain manual number). */
  electrode_height_var:    DimVarId | "";
  /** Multiplier applied to the bound height variable. */
  electrode_height_k:      number;
  /** Which pair of scaffold faces carries the plates. */
  electrode_axis:          ElectrodeAxis;
  /** Which of those two faces get a plate. */
  electrode_sides:         ElectrodeSides;
  /** Uniform in-plane grow (+) / shrink (−) of the flush footprint, mm. */
  electrode_margin:        number;
  electrode_align_width:   ElectrodeAlign;
  electrode_align_height:  ElectrodeAlign;
  electrode_offset_width:  number;
  electrode_offset_height: number;
  /** Stand-off along the plate normal: 0 = flush, >0 = air gap, <0 = pressed in. */
  electrode_gap:           number;
  fuse_layers:             boolean;
}

export const SCAFFOLD_DEFAULTS: PShapeScaffoldParams = {
  structure_length: 20.0,
  structure_width:  20.0,
  pattern:          "orthogonal",
  diamond_angle_1:  45.0,
  diamond_angle_2:  135.0,
  // Regular hexagon, 1 mm wall — the cell of the FEA reference structure.
  honeycomb_wall_length: 1.0,
  honeycomb_cell_angle:  120.0,
  honeycomb_bond_layers: true,
  honeycomb_rotate_90:   false,
  filament_diameter: 0.40,
  filament_spacing:  1.20,
  layer_spacing:     0.30,
  layer_count:       6,
  u_shape_width:     4.0,
  u_shape_length:    18.0,
  edge_offset:       0.0,
  line_path_radius:  0.50,
  alternate_layer_rotation: true,
  alternate_path_direction: false,
  u_turn_phase:     "auto",
  edge_fit:         "flush",
  fit_to_structure: true,
  extend_leg_ends:  false,
  clean_layer_start: false,
  skirt_loops: 0,
  skirt_gap:   2.0,
  print_speed:          360.0,
  skirt_speed:          180.0,
  travel_speed:         720.0,
  z_speed:              720.0,
  first_layer_speed:    0.5,
  extrusion_multiplier: 1.0,
  feed_diameter:        1.75,
  trim_enabled:         false,
  trim_applied:         false,
  // = filament_diameter / 2 for the default 0.40 mm filament.
  // The kernel automatically clamps this up to line_path_radius so the cut
  // is never mid-arc (which would produce an angled cap face in the BRep export).
  trim_offset:          0.2,
  applied_trim_offset:  null,
  trim_side:            "both",
  electrodes_enabled:      false,
  electrode_thickness:     0.5,
  electrode_corner_radius: 0.0,
  electrode_corner_mode:   "corners",
  electrode_width:         0.0,
  electrode_height:        0.0,
  electrode_width_var:     "",
  electrode_width_k:       1.0,
  electrode_height_var:    "",
  electrode_height_k:      1.0,
  electrode_axis:          "y",
  electrode_sides:         "both",
  electrode_margin:        0.0,
  electrode_align_width:   "center",
  electrode_align_height:  "center",
  electrode_offset_width:  0.0,
  electrode_offset_height: 0.0,
  electrode_gap:           0.0,
  fuse_layers:             false,
};

// ── Project / multi-structure model ─────────────────────────────────────────

/**
 * A single named scaffold structure inside a project.
 *
 * `scaffold` is the full parameter set, `parsed` is the (runtime-only) generated
 * geometry cache, and `thumbnail` is a small JPEG data-URL preview captured from
 * the viewport.  `parsed` is intentionally **not** persisted to disk — it is
 * regenerated deterministically from `scaffold`, keeping project files tiny.
 */
/** Persisted FEM simulation cache for one structure.
 *  Lets a solved simulation (mesh + field + results + view settings) survive
 *  save/load so the user never re-meshes/re-solves unless the inputs change.
 *  Types are kept loose (`unknown`) to avoid coupling `types.ts` to the FEM IPC
 *  module; `FemSimulation` casts them back. */
export interface FemPersisted {
  input:   unknown;   // SimulationInput at solve time (for invalidation)
  vizOpts: unknown;   // FemVizOptions
  display: unknown;   // scaffold/electrode opacity
  cut:     unknown;   // cut-plane state
  summary: unknown;   // FemResultSummary
  cache:   unknown;   // serialized CachedSimulation blob (mesh + field)
}

/** One colour-bar entry shown in the viewport FEM legend (right side). */
export interface FemLegendEntry {
  title:    string;
  kind:     "rainbow" | "fixed" | "direction";
  min?:     number;   // numeric range for `rainbow` (ticks interpolated)
  max?:     number;
  unit?:    string;
  color?:   string;   // for `fixed`
}

// ── ANSYS FEM Results Viewer ───────────────────────────────────────────────

export type AnsysFieldType = "voltage" | "current_density" | "current_magnitude" | "electric_field";
export type ColormapPreset = "rainbow" | "viridis" | "plasma" | "coolwarm" | "jet" | "turbo" | "cividis" | "load";
export type CrossSectionAxis = "X" | "Y" | "Z";
export type VectorColorMode = "magnitude" | "fixed" | "direction";
export type StreamlineColorMode = "magnitude" | "fixed";

export interface AnsysFieldDataset {
  id:          string;
  name:        string;
  fileName:    string;
  fieldType:   AnsysFieldType;
  nodeCount:   number;
  bounds:      { min: [number, number, number]; max: [number, number, number] };
  scalarRange: { min: number; max: number };
  hasVectors:  boolean;
  // Float32 (not Float64) — half the memory and zero-copy views over the Rust
  // IPC blob, so multi-hundred-million-node imports stay within webview RAM.
  // f32 precision is more than enough for field visualization.
  nodes:       Float32Array;
  scalars:     Float32Array;
  vectors:     Float32Array | null;
  /** Real (non-NaN) nodes in the source file before import decimation.
   *  When > nodeCount, the point cloud was spatially downsampled to the budget. */
  sourceNodeCount?: number;
}

export interface AnsysResultsState {
  datasets:            AnsysFieldDataset[];
  activeDatasetId:     string | null;
  activeFieldType:     AnsysFieldType;
  importMaxPointsM:    number; // render budget for import, in millions of points
  showGeometry:        boolean;
  geometryOpacity:     number;
  geometryWireframe:   boolean;
  showField:           boolean;
  fieldOpacity:        number;
  colormap:            ColormapPreset;
  colormapReverse:     boolean;
  clampMin:            number;
  clampMax:            number;
  scalarLogScale:      boolean;
  pointSize:           number;
  pointDensityPct:     number;
  showLegend:          boolean;
  showVectors:         boolean;
  vectorDensity:       number;
  vectorScale:         number;
  vectorNormalize:     boolean;
  vectorColorMode:     VectorColorMode;
  vectorColor:         string;
  vectorMinMagnitudePct: number;
  vectorThicknessScale: number;
  vectorHeadSize:      number;
  showStreamlines:     boolean;
  streamlineDensity:   number;
  streamlineMaxLength: number;
  streamlineSeedMode:  "uniform" | "cross_layer";
  streamlineColorMode: StreamlineColorMode;
  streamlineColor:     string;
  streamlineRadius:    number;
  streamlineAnimate:   boolean;
  crossSectionEnabled: boolean;
  crossSectionAxis:    CrossSectionAxis;
  crossSectionPos:     number;
  crossSectionShowBothHalves: boolean;
}

export const DEFAULT_ANSYS_RESULTS: AnsysResultsState = {
  datasets:            [],
  activeDatasetId:     null,
  activeFieldType:     "voltage",
  importMaxPointsM:    3,
  showGeometry:        true,
  geometryOpacity:     0.35,
  geometryWireframe:   false,
  showField:           true,
  fieldOpacity:        1.0,
  colormap:            "turbo",
  colormapReverse:     false,
  clampMin:            0,
  clampMax:            1,
  scalarLogScale:      false,
  pointSize:           1.0,
  pointDensityPct:     100,
  showLegend:          true,
  showVectors:         false,
  vectorDensity:       1500,
  vectorScale:         1.0,
  vectorNormalize:     false,
  vectorColorMode:     "magnitude",
  vectorColor:         "#38bdf8",
  vectorMinMagnitudePct: 0,
  vectorThicknessScale: 1.0,
  vectorHeadSize:      0.3,
  showStreamlines:     false,
  streamlineDensity:   60,
  streamlineMaxLength: 800,
  streamlineSeedMode:  "uniform",
  streamlineColorMode: "magnitude",
  streamlineColor:     "#ffffff",
  streamlineRadius:    1.0,
  streamlineAnimate:   false,
  crossSectionEnabled: false,
  crossSectionAxis:    "Y",
  crossSectionPos:     0.5,
  crossSectionShowBothHalves: false,
};

// -- Structured-lattice ANSYS viewer -----------------------------------------
// State for the grid pipeline (lib/ansysGrid.ts). The field itself lives in the
// Rust process; nothing here holds bulk data, only the id plus what to draw.

export type AnsysSeedMode = "uniform" | "magnitude" | "cross_layer" | "rake" | "points";
export type AnsysGlyphColorMode = "magnitude" | "direction" | "fixed";

/** Scalars that can drive glyph colour or placement density.
 *  The feature fields are zero wherever the flow is uniform, which is what lets
 *  a scaffold's straight interior fall away and its junctions stand out. */
export type AnsysDerived =
  | "magnitude"
  | "curvature"
  | "transverse"
  | "alignment"
  | "crowding";

export type AnsysPlacement = "lattice" | "poisson" | "poisson_weighted";

/** How arrow density is asked for: a count to fit, or a spacing to hold. */
export type AnsysDensityMode = "budget" | "spacing";

/** The scale the arrows are actually painted on, when it is not the scale bar's
 *  own field — a feature field like curvature is in 1/mm and cannot share an
 *  A/m² bar. Published by the Results tab so the legend can draw it rather than
 *  leave the arrows unexplained. */
export interface AnsysGlyphScale {
  label: string;
  unit: string;
  min: number;
  max: number;
}

/** How arrow length encodes magnitude. `percentile` uses the rank rather than
 *  the value, which is the only mode that shows contrast when the distribution
 *  is as narrow as |J| inside a conductor. */
export type AnsysLengthMode = "linear" | "log" | "percentile" | "fixed";

/** How a single vector is drawn.
 *  A solid arrow is ~48 triangles; a line segment is two vertices; the flat
 *  ANSYS glyph is three triangles. That is what decides whether a hundred
 *  thousand vectors or several million are on the table.
 *
 *  `flat` is the glyph ANSYS Electronics Desktop draws — a hairline shaft with
 *  a filled head, billboarded, unlit, in exactly the legend's colour. It is the
 *  style to use for figures: see `lib/flatArrows.ts` for what was measured out
 *  of the AEDT project and the published figure to pin it down. */
export type AnsysGlyphStyle = "arrow" | "line" | "flat";
/** Where the sampled point sits along the arrow that represents it.
 *  Not cosmetic: a tail-anchored arrow says "the field at this point flows that
 *  way", a centred one keeps the glyph's mass over its sample. */
export type AnsysArrowAnchor = "tail" | "centre" | "head";

export type AnsysShellStyle = "ghost" | "solid";
export type AnsysShellColorSource = "fixed" | "field";

export interface AnsysGridState {
  /** Linked ANSYS folder: the export directory this project watches. */
  folder: string | null;
  /** Recurse one level into subfolders when scanning (AEDT scatters exports). */
  scanRecursive: boolean;

  activeId: number | null;

  // Colour scale
  colormap: ColormapPreset;
  colormapReverse: boolean;
  clampMin: number;
  clampMax: number;
  logScale: boolean;
  /** Discrete colour bands across the scale, endpoints included; 0 or 1 leaves
   *  the ramp continuous. ANSYS bands its spectrum plots, and a banded bar is
   *  the only one a reader can match an arrow against by eye. */
  colorLevels: number;
  /** Percentile window used by "auto range"; kept so the label can state it. */
  autoRangeLo: number;
  autoRangeHi: number;
  showLegend: boolean;

  // Geometry
  /** Draw the *generated* scaffold alongside the field.
   *
   *  Off by default, and that is not a taste. The scaffold is built from the
   *  structure's parameters and placed by its own transform; the field sits at
   *  the coordinates AEDT exported it at, and the export already carries its own
   *  body — the mask shell, or the CAD when one is loaded. Two bodies from two
   *  sources in two frames do not coincide, they interpenetrate, and the result
   *  reads as a broken model rather than as two things being compared. Turn it
   *  on deliberately when comparing them is the point; the panel then says how
   *  far apart they actually are. */
  showGeometry: boolean;
  geometryOpacity: number;
  geometryWireframe: boolean;

  // The solved body, rebuilt from the export's own mask
  showShell: boolean;
  shellStyle: AnsysShellStyle;
  shellColorSource: AnsysShellColorSource;
  shellColor: string;
  /** Face-on opacity. */
  shellOpacity: number;
  /** Extra opacity at grazing angles, so the silhouette reads. */
  shellRim: number;
  shellBudgetTris: number;
  shellSmooth: number;
  /** Chord tolerance for the imported CAD body, mm. 0 = derive it from the
   *  export's cell. Takes effect on the next load. */
  stepChordTol: number;

  // Glyphs
  showGlyphs: boolean;
  glyphBudget: number;
  /** null = derive the stride from the budget. */
  glyphStride: number | null;
  /** Whether density is set as a count or as a spacing. AEDT's own control is a
   *  spacing, so matching one of its plots means naming the same number. */
  glyphDensityMode: AnsysDensityMode;
  /** Blue-noise spacing in mm when `glyphDensityMode` is "spacing". */
  glyphSpacingMm: number;
  glyphLengthScale: number;
  glyphNormalize: boolean;
  glyphThickness: number;
  glyphHeadSize: number;
  glyphMinMagnitudePct: number;
  glyphColorMode: AnsysGlyphColorMode;
  glyphColor: string;
  /** Which scalar colours the arrows when `glyphColorMode` is "magnitude". */
  glyphColorBy: AnsysDerived;
  glyphPlacement: AnsysPlacement;
  /** Importance field for weighted placement. */
  glyphWeightBy: AnsysDerived;
  /** Hide glyphs below this percentile of the colour field. */
  glyphMinColorPct: number;
  glyphLengthMode: AnsysLengthMode;
  glyphStyle: AnsysGlyphStyle;
  /** Upper percentile of the colour field mapped to the top of the colormap. */
  glyphContrastPct: number;
  /** Confine glyphs to the slice slab when a slice is shown. */
  glyphsFollowSlice: boolean;

  // Flat (ANSYS) arrow shape — only read when `glyphStyle` is "flat".
  /** Head length as a fraction of the arrow. AEDT's published figure: 0.30. */
  flatHeadLength: number;
  /** Head width as a fraction of the arrow's length. Measured 0.14. */
  flatHeadWidth: number;
  /** Shaft width as a fraction of the arrow's length. Measured 0.035. */
  flatShaftWidth: number;
  /** Floor on the shaft width in screen pixels. AEDT's shaft is exactly one. */
  flatMinShaftPx: number;
  /** Fade the shaft toward the background, 0..1. */
  flatTailFade: number;
  /** Where the sample point sits along the arrow. */
  flatAnchor: AnsysArrowAnchor;

  // Streamlines
  showStreamlines: boolean;
  seedMode: AnsysSeedMode;
  seedCount: number;
  maxLengthMm: number;
  stepFrac: number;
  bidirectional: boolean;
  streamMinMagnitudePct: number;
  streamRadiusScale: number;
  streamColorMode: "magnitude" | "fixed";
  streamColor: string;
  streamAnimate: boolean;

  // Slice
  /** A cut plane exists: it clips the model, and the arrows are re-sampled onto
   *  a slab around it when `glyphsFollowSlice` is on. */
  showSlice: boolean;
  /** Paint the field on that plane as an image.
   *
   *  Separate from `showSlice` because the two are wanted independently and
   *  used to be one switch: turning the plane on to get the arrows placed on it
   *  also laid a coloured texture over them, which is the picture the arrows
   *  were meant to be. A solver's section figure is one or the other, rarely
   *  both. */
  sliceAsImage: boolean;
  sliceAxis: 0 | 1 | 2;
  /** 0..1 along the axis. */
  slicePos: number;
  sliceRefine: number;
  /** Clip the 3-D model at the slice so the plane is visible inside it. */
  sliceClipsModel: boolean;

  // Hotspots
  showHotspots: boolean;
  hotspotPercentile: number;
  /** Smallest cluster worth reporting, in mm³.
   *  Expressed as a volume rather than a cell count so the same setting means
   *  the same thing at any export resolution — 8 cells is a sixth of a filament
   *  at 0.2 mm and an invisible speck at 0.05 mm. */
  hotspotMinVolumeMm3: number;
  hotspotLimit: number;

  /** Quadrature refinement for plane-current integrals. */
  currentRefine: number;
}

export const DEFAULT_ANSYS_GRID: AnsysGridState = {
  folder: null,
  scanRecursive: true,
  activeId: null,

  colormap: "turbo",
  colormapReverse: false,
  clampMin: 0,
  clampMax: 1,
  logScale: false,
  colorLevels: 0,
  autoRangeLo: 1,
  autoRangeHi: 99,
  showLegend: true,

  showGeometry: false,
  geometryOpacity: 0.25,
  geometryWireframe: false,

  showShell: true,
  shellStyle: "ghost",
  shellColorSource: "fixed",
  shellColor: "#7dd3fc",
  shellOpacity: 0.12,
  shellRim: 0.55,
  shellBudgetTris: 400000,
  shellSmooth: 3,
  stepChordTol: 0,

  showGlyphs: true,
  glyphBudget: 60000,
  glyphStride: null,
  glyphDensityMode: "budget",
  glyphSpacingMm: 0.5,
  glyphLengthScale: 1.0,
  glyphNormalize: false,
  glyphThickness: 1.0,
  glyphHeadSize: 0.3,
  glyphMinMagnitudePct: 0,
  glyphColorMode: "magnitude",
  glyphColor: "#38bdf8",
  glyphColorBy: "magnitude",
  glyphPlacement: "poisson",
  glyphWeightBy: "curvature",
  glyphMinColorPct: 0,
  glyphLengthMode: "percentile",
  glyphStyle: "arrow",
  glyphContrastPct: 99,
  glyphsFollowSlice: false,

  // Measured off AEDT's own output; see `lib/flatArrows.ts`.
  flatHeadLength: 0.3,
  flatHeadWidth: 0.14,
  flatShaftWidth: 0.035,
  flatMinShaftPx: 1,
  flatTailFade: 0,
  flatAnchor: "tail",

  showStreamlines: false,
  seedMode: "uniform",
  seedCount: 400,
  maxLengthMm: 60,
  stepFrac: 0.35,
  bidirectional: true,
  streamMinMagnitudePct: 2,
  streamRadiusScale: 1.0,
  streamColorMode: "magnitude",
  streamColor: "#ffffff",
  streamAnimate: false,

  showSlice: false,
  sliceAsImage: true,
  sliceAxis: 1,
  slicePos: 0.5,
  sliceRefine: 2,
  sliceClipsModel: true,

  showHotspots: false,
  hotspotPercentile: 99,
  hotspotMinVolumeMm3: 0.005,
  hotspotLimit: 12,

  currentRefine: 3,
};

/**
 * Everything the Results tab and the section figure need to come back to one
 * structure, so two models in a project do not share a colour window, a cut
 * plane or a CAD body.
 *
 * What is here and what is not follows one rule: **paths persist, handles do
 * not**. A field is registered in the Rust process and referred to by a number
 * that means nothing after a restart; the file it came from means the same
 * thing forever. So the file names are saved and the ids are re-matched against
 * whatever is loaded, which also makes switching structures within a session
 * instant — the field is already in the registry — while a reopened project
 * asks for one click rather than silently pointing at the wrong export.
 */
export interface StructureAnsys {
  /** The Results view for this structure. */
  grid: AnsysGridState;
  /** The section figure for this structure. */
  figure: FemFigureSettings;
  /** Field exports that were open, by path. */
  fieldPaths: string[];
  /** Which of them was showing. */
  activePath: string | null;
  /** CAD body loaded against that field. */
  stepPath: string | null;
  stepScale: number;
}

export interface Structure {
  id:           string;
  name:         string;
  fileName:     string | null;
  /** Where the geometry came from: generated from `scaffold`, or an imported
   *  G-code file (in which case `scaffold` describes nothing and every reported
   *  parameter must be measured from `parsed`).  Optional — projects saved
   *  before this field existed fall back to a file-name heuristic. */
  source?:      "generated" | "imported";
  /** The draft: what the Build tab shows and edits. */
  scaffold:     PShapeScaffoldParams;
  /** The parameters the geometry was last generated from (see
   *  lib/generatedParams.ts). Null until the first Generate, and for imported
   *  structures. Absent in older project files: their draft was the build. */
  built?:       PShapeScaffoldParams | null;
  /** Printed path length of the built part, mm — measured on the generated
   *  toolpath (exact for every topology) and saved with the project, so the
   *  Project table needs no geometry to report volume and mass. */
  builtLengthMm?: number | null;
  material:     MaterialState;
  tubeDiameter: number;
  transform:    TransformState;
  parsed:       ParseResult | null;
  thumbnail:    string | null;      // data-URL (small), serialised
  createdAt:    number;
  /** Cached FEM simulation for this structure (optional). */
  femCache?:    FemPersisted | null;
  /** ANSYS results and figure state belonging to this structure.
   *  Absent on projects written before this existed — the store falls back to
   *  the defaults, which is the same thing those projects had. */
  ansys?:       StructureAnsys | null;
}

/** A structure as written to a `.scaffoldproj` file, including warm caches. */
export type PersistedStructure = Structure;

export interface DimensionConfig {
  gap: number;
  arrowSize: number;
  lineW: number;
  fontPt: number;
  arrowsOutside: "auto" | "inside" | "outside";
  ptrX: number;
  ptrY: number;
  labelText: string;
  targetLayer: number;
  side?: "left" | "right" | "top" | "bottom";
  targetIndex?: number;
  /** Pointer: how each leader ends at its anchor. */
  end?: "dot" | "arrow" | "none";
  /** Pointer: length of the horizontal shoulder at a side label, figure units (0 = none). */
  shelf?: number;
  /** Pointer: where the label sits relative to the leaders' end ("auto": from the label offset). */
  textPos?: "auto" | "left" | "right" | "above" | "below";
  /** Pointer: nudge of each anchor, figure units. */
  anc?: [number, number][];
}

export function getDefaultDimensionConfigs(): Record<string, DimensionConfig> {
  return {
    dim_L: { gap: 27, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "<tspan font-style=\"italic\">L</tspan>", targetLayer: 1, side: "bottom", targetIndex: 1 },
    dim_W: { gap: 27, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "<tspan font-style=\"italic\">W</tspan>", targetLayer: 1, side: "left", targetIndex: 1 },
    dim_hp: { gap: 18, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "<tspan font-style=\"italic\">h</tspan><tspan baseline-shift=\"sub\" font-size=\"0.66em\">p</tspan>", targetLayer: 1, side: "right", targetIndex: 1 },
    dim_H: { gap: 27, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "<tspan font-style=\"italic\">H</tspan>", targetLayer: 1, side: "left", targetIndex: 1 },
    dim_hl: { gap: 18, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "<tspan font-style=\"italic\">h</tspan><tspan baseline-shift=\"sub\" font-size=\"0.66em\">ℓ</tspan>", targetLayer: 1, side: "right", targetIndex: 1 },
    dim_d: { gap: 25, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 0, labelText: "⌀<tspan font-style=\"italic\">d</tspan>", targetLayer: 2, side: "right", targetIndex: 1 },
    ptr_core: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: -30, ptrY: -35, labelText: i18n.t("dimensions.ptr_core"), targetLayer: 1, side: "right", targetIndex: 1 },
    // Assembly figure: one label for each pair, below the drawing (ptrY = drop
    // below the drawing's lowest point), leaders rising to the two objects.
    ptr_border: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 8, labelText: "sacrificial terminal units", targetLayer: 1, side: "right", targetIndex: 1, textPos: "below" },
    ptr_trimmed: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: -45, labelText: i18n.t("dimensions.ptr_trimmed"), targetLayer: 1, side: "right", targetIndex: 1 },
    ptr_electrode: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 8, labelText: "silver plates", targetLayer: 1, side: "right", targetIndex: 1, textPos: "below" },
    // Boundary-condition figure (offsets from the anchor, figure units).
    ptr_dom_scaffold: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: -160, labelText: "Scaffold", targetLayer: 1, side: "right", targetIndex: 1, textPos: "above" },
    ptr_dom_in: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: -80, ptrY: 64, labelText: "Electrode, <tspan font-style=\"italic\">V</tspan> = <tspan font-style=\"italic\">U</tspan>", targetLayer: 1, side: "right", targetIndex: 1, textPos: "left" },
    ptr_dom_out: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 70, ptrY: -62, labelText: "Electrode, <tspan font-style=\"italic\">V</tspan> = 0", targetLayer: 1, side: "right", targetIndex: 1, textPos: "right" },
    ptr_dom_air: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 70, ptrY: 50, labelText: "Air region, <tspan font-style=\"italic\">σ</tspan> = 0", targetLayer: 1, side: "right", targetIndex: 1, textPos: "right" },
    ptr_dom_ins: { gap: 0, arrowSize: 1.0, lineW: 1.0, fontPt: 12.0, arrowsOutside: "auto", ptrX: 0, ptrY: 14, labelText: "Electrical insulation, <tspan font-weight=\"bold\">n</tspan>·<tspan font-weight=\"bold\">J</tspan> = 0", targetLayer: 1, side: "right", targetIndex: 1, textPos: "below" },
  };
}

/** Viewport dimension-annotation settings. */
export interface Dim3dState {
  /** Master toggle for the whole overlay. */
  enabled: boolean;
  /** Per-dimension visibility, keyed by `DimId`. */
  items: Record<string, boolean>;
  /** Show the FRONT / BACK / … face badges. */
  sides: boolean;
  /** Leader stand-off multiplier (1 = the tuned default). */
  spread: number;
}

export const DEFAULT_DIM3D: Dim3dState = {
  enabled: false,
  items: { ...DIM_DEFAULT_ITEMS },
  sides: true,
  spread: 1,
};

export interface ProjectSettingsV1 {
  projectName: string;
  material: MaterialState;
  tube: TubeState;
  render: RenderState;
  transform: TransformState;
  substrate: SubstrateState;
  tab: Tab;
  theme: Theme;
  showGrid: boolean;
  showTravel: boolean;
  brepPreview: boolean;
  layerMin: number;
  layerMax: number;
  sectionVisible: Record<SectionType, boolean>;
  userPresets: MaterialPreset[];
  figure: FigureResult | null;
  customDimensions?: Record<string, DimensionConfig>;
  selectedDimIds?: string[];
  dim3d?: Dim3dState;
  /** Conduction advisor viewport hints. */
  condViz?: Partial<CondVizState>;
  autosaveEnabled?: boolean;
  autosaveMinutes?: number;
  femMode?: 'scaffold' | 'brep';
  femStepPath?: string | null;
  femStepFaces?: any[];
  femSourceFaces?: number[];
  femSinkFaces?: number[];
  femTargetElementSize?: number;
  femSigma?: number;
  femMeshType?: 'voxel' | 'tetrahedral';
  printerProfile?: PrinterProfile;
}

/** Versioned on-disk project format. */
export interface ProjectFileV1 {
  version:    1;
  app:        "diw-forge";
  activeId:   string;
  structures: PersistedStructure[];
  settings?:  ProjectSettingsV1;
}

export const PROJECT_FILE_EXT = "scaffoldproj";

/** A built publication figure: a self-contained vector SVG + its raster sources. */
export interface FigureResult {
  /** Full vector SVG document (embedded model raster + vector annotations). */
  svg:      string;
  width:    number;
  height:   number;
  /** Transparent model raster(s) data-URL (first panel) for PNG export. */
  modelPng: string;
}

export interface OrientationLayout {
  u_length:      number;
  u_count:       number;
  used_extent:   number;
  usable_extent: number;
  /** Pitch actually built — differs from `filament_spacing` under edge_fit "flush". */
  effective_pitch: number;
  clean_tile:    boolean;
}

/** Cell-level numbers the two-orientation summary cannot express — a honeycomb
 *  layer is one lattice, not a raster with a direction.  Mirror of
 *  `HoneycombLayout` in scaffold-gen/src/toolpaths.rs. */
export interface HoneycombLayout {
  /** Zigzag rows across the structure. */
  rows:              number;
  /** Bonds in the busiest row gap. */
  bond_columns:      number;
  /** Pores closed on all six sides (partial boundary cells excluded). */
  cells:             number;
  /** Row pitch hₚ actually built. */
  row_pitch:         number;
  /** Straight bond wall length h = hₚ − ℓ·sin θc (mm). */
  bond_length:       number;
  /** θc — local crossing angle between filaments of adjacent layers (°); the
   *  descriptor the papers tabulate against the grids' 90°.  Equals α/2. */
  crossing_angle:    number;
  /** Inclination of an inclined wall from the row axis (°) = 90 − α/2. */
  wall_angle:        number;
  /** Cell width — the lattice repeat along a row: 2·ℓ·cos θc (mm). */
  cell_pitch_x:      number;
  /** Cell height: hₚ + ℓ·sin θc (mm). */
  cell_pitch_y:      number;
  /** Centre-line length of one zigzag layer (mm). */
  zig_layer_length:  number;
  /** Centre-line length of one bond layer (mm). */
  bond_layer_length: number;
  /** Open area of one pore (mm²). */
  pore_area:         number;
}

export interface LayoutSummary {
  y_oriented:      OrientationLayout;
  x_oriented:      OrientationLayout;
  total_height:    number;
  fully_clean:     boolean;
  suggested_pitch: number;
  /** Present only for the honeycomb pattern. */
  honeycomb:       HoneycombLayout | null;
}

// ── Section colors — mirror of mesh_gen::section_color ──────────────────────

// UI order (Travel hidden; that toggle lives on the Look tab)
export const SECTION_TYPES: SectionType[] = [
  "perimeter", "inner_perimeter", "bridge", "infill", "solid_infill",
  "support", "skirt", "brim", "raft", "overlap", "unknown",
];

// MUST match the Rust `#[repr(usize)] enum SectionType` numeric order.
// Used when packing the section_visible mask for the build_mesh IPC.
export const SECTION_TYPE_BY_INDEX: SectionType[] = [
  "perimeter",      // 0
  "inner_perimeter",// 1
  "infill",         // 2
  "solid_infill",   // 3
  "support",        // 4
  "skirt",          // 5
  "brim",           // 6
  "bridge",         // 7
  "raft",           // 8
  "travel",         // 9
  "unknown",        // 10
  "overlap",        // 11
];

export function sectionVisibilityMask(
  visible: Partial<Record<SectionType, boolean>>,
): boolean[] {
  return SECTION_TYPE_BY_INDEX.map((section) => visible[section] ?? true);
}

import i18n from "../i18n/config";

export const SECTION_LABEL: Record<SectionType, string> = {
  perimeter:       "Perimeter",
  inner_perimeter: "Inner Wall",
  infill:          "Infill",
  solid_infill:    "Solid Fill",
  support:         "Support",
  skirt:           "Skirt",
  brim:            "Brim",
  bridge:          "Bridge",
  raft:            "Raft",
  travel:          "Travel",
  unknown:         "Other",
  overlap:         "Overlap",
};

export function getSectionLabel(section: SectionType): string {
  return i18n.t(`sections.${section}`);
}

export const SECTION_COLOR: Record<SectionType, string> = {
  perimeter:       "#27d94d",
  inner_perimeter: "#338cf2",
  bridge:          "#f2d91a",
  infill:          "#e6731a",
  solid_infill:    "#f2b30d",
  support:         "#a633cc",
  skirt:           "#66e6e6",
  brim:            "#66e6e6",
  raft:            "#6666d9",
  travel:          "#8c8c8c",
  unknown:         "#cccccc",
  overlap:         "#e6334d",
};

// ── UI state ────────────────────────────────────────────────────────────────

export type Tab =
  | "file" | "material" | "settings" | "gcode"
  | "export" | "scaffold" | "substrate" | "simulate" | "fem" | "results" | "project" | "figures";

/** A saved material configuration — either a built-in preset or a user creation. */
export interface MaterialPreset {
  id:        string;
  name:      string;
  isBuiltIn: boolean;
  material:  MaterialState;
}

export type Theme = "light" | "dark";

export type EnvironmentPreset =
  | "studio" | "softbox" | "warm" | "cool" | "neutral" | "custom" | "none";

export type ShadowQuality = "low" | "medium" | "high" | "ultra";

// Mirror of the Rust `MeshData` returned by `build_mesh` IPC.
export interface MeshData {
  positions:    number[];
  normals:      number[];
  colors:       number[];
  indices:      number[];
  vertex_count: number;
  index_count:  number;
  progress:     number[];
  clean_y_bounds: [number, number];
  clean_x_bounds: [number, number];
}

export interface TubeState {
  diameter:    number;   // mm
  sides:       number;   // polygon resolution
  miter_limit: number;   // 1 = bevel, 5 = sharp
}

export const DEFAULT_TUBE: TubeState = {
  diameter:    0.40,
  sides:       64,
  miter_limit: 3.0,
};

export type XyPlacement = "keep" | "center" | "corner";

export interface TransformState {
  rx: number;          // degrees
  ry: number;
  rz: number;
  place_on_bed: boolean;
  xy: XyPlacement;
}

export const DEFAULT_TRANSFORM: TransformState = {
  rx: 0, ry: 0, rz: 0,
  place_on_bed: true,
  xy: "corner",
};

// Mirror of brep::BrepParams (Rust) — all distances in mm.
export interface BrepParams {
  radius:              number;
  simplify_eps:        number;
  max_segments:        number;
  fuse_mode:           "per_path" | "per_layer" | "whole_model";
  fuzzy_tolerance:     number;
  use_pipe_shell:      boolean;
  line_path_radius:    number;
  corner_fillet_radius: number;
  fillet_radius:       number;
  solid_fillet_radius: number;
  corner_mode:         BrepCornerMode;
  electrode_width:     number;
  electrode_height:    number;
}

export interface ExportResult {
  path:      string;
  triangles: number;
  vertices:  number;
}

export interface BrepExportResult {
  path:  string;
  stats: {
    toolpaths: number;
    solids: number;
    segments: number;
    union?: {
      elbow_broad_phase: number;
      elbow_real_overlaps: number;
      elbow_overlap_found: number;
      elbow_curves: number;
      elbow_open_curves: number;
      elbow_open_trims: number;
      elbow_closed_trims: number;
      cylinder_cross_trims: number;
      marching_fallbacks: number;
      partial_open_trims: boolean;
    } | null;
    step?: {
      cylindrical_faces: number;
      toroidal_faces: number;
      generic_swept_faces: number;
      polyline_trim_curves: number;
      shared_edge_curves: number;
    } | null;
    /** AP214 edge-sharing violations in the emitted STEP (0 = watertight). */
    manifold_violations?: number;
    /** Contact patches imprinted onto the electrode plates, and their area (mm²). */
    contact_patches?: number;
    contact_area?: number;
  };
}

export type BrepCornerMode = "auto" | "centerline_radius" | "edge_chamfer";

// Surface texture types for the procedural normal-map generator.
export type MaterialTexture =
  | "none"
  | "rough"       // multi-octave sine noise
  | "noise"       // tileable fractal value noise (organic bumps)
  | "cells"       // Voronoi cellular noise (cracked / mosaic)
  | "ripple"      // diagonal wave
  | "scratches"   // sharp parallel lines
  | "brushed"     // smooth parallel ridges
  | "fabric"      // woven grid impression
  | "custom";     // user-supplied image converted to height → normal map

export interface MaterialState {
  metallic:  number;
  roughness: number;
  preset:    "clay" | "glazed" | "porcelain" | "matte" | "satin" | "gloss" | "metal" | "polish" | "custom";
  override_color: boolean;
  color:     string;   // hex

  // ── MeshPhysicalMaterial PBR extensions ─────────────────────────────────
  /** Gloss coat over the base surface (0 = none, 1 = full).
   *  At 1.0 + low clearcoat_roughness → fired ceramic glaze. */
  clearcoat:           number;
  /** Roughness of the clearcoat layer itself (0 = mirror, 1 = matte). */
  clearcoat_roughness: number;
  /** Retroreflection at grazing angles (0 = off, 1 = full).
   *  Creates the soft velvet highlight of raw unfired clay. */
  sheen:               number;
  /** Tint colour for the sheen highlight (hex). */
  sheen_color:         string;

  // ── Procedural surface texture ────────────────────────────────────────────
  /** Texture pattern — canvas-generated normal map. */
  texture:          MaterialTexture;
  /** Tile size in mm — smaller = finer pattern, larger = coarser. */
  texture_scale:    number;
  /** Bump intensity (0 = flat, 1 = standard, 3 = very strong). */
  texture_strength: number;
  /** Invert bump direction: false = convex (raised), true = concave (recessed). */
  texture_invert:   boolean;
  /** Rotate the texture pattern 0–360 degrees (in-place, no canvas re-bake). */
  texture_rotation: number;
  /** Persisted source image for a custom height-map texture. */
  custom_texture_data_url?: string;
  /** Display name for the custom height-map source. */
  custom_texture_name?: string;

  // ── Physical (non-visual) properties ───────────────────────────────────────
  /** Electrical conductivity σ of the printed scaffold material, in S/mm.
   *  Consumed by the FEM DC-conduction solver as the default σ_scaffold.
   *  Conductive ceramic composites (graphene/SiC) ≈ 0.1 – 100 S/mm. */
  conductivity?: number;
  /** Density of the printed material, g/cm³ — the one value every mass
   *  estimate uses (Build summary, File tab, Project table). */
  density?: number;
}

export const DEFAULT_MATERIAL: MaterialState = {
  metallic:            0.0,
  roughness:           0.90,
  preset:              "clay",
  override_color:      false,
  color:               "#c0c8d8",
  clearcoat:           0.0,
  clearcoat_roughness: 0.3,
  sheen:               0.35,
  sheen_color:         "#c8a060",
  texture:             "none",
  texture_scale:       5.0,
  texture_strength:    1.0,
  texture_invert:      false,
  texture_rotation:    0,
  conductivity:        1.0,   // S/mm — sensible default for a conductive composite
  density:             1.8,   // g/cm³ — ceramic paste
};

export interface RenderState {
  environment: EnvironmentPreset;
  exposure: number;
  env_intensity: number;
  show_fps: boolean;
  pixel_ratio: number;
  cad_edges: boolean;
  cad_edge_opacity: number;
  cad_edge_threshold: number;
  cad_edge_color: string;
  shadows: boolean;
  shadow_quality: ShadowQuality;
  shadow_strength: number;
  shadow_softness: number;
  studio_floor: boolean;
  /** Reference grid spacing in mm (distance between grid lines on the Z=0 bed). */
  grid_spacing: number;
}

export const DEFAULT_RENDER: RenderState = {
  environment: "studio",
  exposure: 1.05,
  env_intensity: 1.15,
  show_fps: true,
  pixel_ratio: 1.5,
  cad_edges: true,
  cad_edge_opacity: 0.46,
  cad_edge_threshold: 18,
  cad_edge_color: "#dfe7ff",
  shadows: true,
  shadow_quality: "high",
  shadow_strength: 0.72,
  shadow_softness: 0.55,
  studio_floor: false,   // removed — the substrate plate is the print bed now
  grid_spacing: 10,
};

export interface RenderStats {
  fps: number;
  frame_ms: number;
  triangles: number;
  gpu: string;
}

export const DEFAULT_RENDER_STATS: RenderStats = {
  fps: 0,
  frame_ms: 0,
  triangles: 0,
  gpu: "WebGL",
};

// ── Print simulation ─────────────────────────────────────────────────────────

export interface SimState {
  /** Simulation mode active (lines shown instead of tube mesh). */
  mode:     boolean;
  playing:  boolean;
  /** 0..1 fraction through all segments — drives the progress bar. */
  progress: number;
  /** Segments per second to advance during playback. */
  speed:    number;
}

export const DEFAULT_SIM: SimState = {
  mode:     false,
  playing:  false,
  progress: 0,
  speed:    1.0,   // mm/s — typical ceramic extrusion deposition speed
};

// ── Substrate / print plate ──────────────────────────────────────────────────

export interface SubstrateState {
  enabled:       boolean;
  /** Plate X extent in mm. */
  width:         number;
  /** Plate Y extent in mm. */
  depth:         number;
  /** Plate Z thickness in mm. */
  thickness:     number;
  /** Edge-rounding radius in mm (0 = sharp corners). */
  corner_radius: number;
  /** Plate XY centre offset from scene origin in mm. */
  cx:            number;
  cy:            number;
  /** Tint colour (hex). */
  color:         string;
  /** 0 = frosted / opaque, 1 = fully transmissive glass. */
  transmission:  number;
  /** Surface roughness (0 = mirror-smooth, 1 = fully diffuse). */
  roughness:     number;
  /** Index of refraction (glass ≈ 1.52, crystal ≈ 2.42). */
  ior:           number;
  // ── Surface normal-map texture ───────────────────────────────────────────
  /** Procedural surface texture applied as a normal map. */
  texture:          MaterialTexture;
  /** Tile size in mm (same convention as scaffold texture). */
  texture_scale:    number;
  /** Normal map intensity (0 = flat, 1 = standard). */
  texture_strength: number;
  /** Invert bump direction: false = convex (raised), true = concave (recessed). */
  texture_invert:   boolean;
  /** Rotate the texture pattern 0–360 degrees (in-place, no canvas re-bake). */
  texture_rotation: number;
}

export const DEFAULT_SUBSTRATE: SubstrateState = {
  enabled:       false,
  width:         30.0,
  depth:         30.0,
  thickness:     3.0,
  corner_radius: 1.5,
  cx:            0,
  cy:            0,
  color:         "#c8dff0",
  transmission:  0.92,
  roughness:     0.04,
  ior:           1.52,
  texture:          "none",
  texture_scale:    3.0,
  texture_strength: 0.5,
  texture_invert:   false,
  texture_rotation: 0,
};

// ── G-code export result ─────────────────────────────────────────────────────

export interface GcodeExportResult {
  path:            string;
  extrude_moves:   number;
  travel_moves:    number;
  total_segments:  number;
}

// ── Trim Diagnostics ─────────────────────────────────────────────────────────

export interface TrimErrorDiag {
  toolpath_index: number;
  error_type: string;
  message: string;
  start_point: [number, number, number];
  end_point: [number, number, number];
  waypoints: [number, number, number][];
}

export interface LongitudinalDiag {
  toolpath_index: number;
  segment_index: number;
  start_point: [number, number, number];
  end_point: [number, number, number];
  distance_to_plane: number;
  filament_radius: number;
  plane_origin: [number, number, number];
  plane_normal: [number, number, number];
  // debug detail
  segment_axis: string;          // "X", "Y", "Z", "diagonal"
  trim_plane_axis: string;       // "Y" or "X"
  lo_minus_margin: number;       // threshold the centerline had to beat
  gap_from_threshold: number;    // negative → below threshold → removed
  offset_to_keep: number;        // trim offset that would have kept this segment
}

/** Full derivation chain for the computed trim planes. */
export interface TrimPlanesInfo {
  planes_active: number;
  ref_y_lo: number;
  ref_y_hi: number;
  ref_x_lo: number;
  ref_x_hi: number;
  /** null = that side is not being trimmed */
  cut_y_min: number | null;
  cut_y_max: number | null;
  cut_x_min: number | null;
  cut_x_max: number | null;
  requested_offset: number;
  effective_offset_y: number;
  effective_offset_x: number;
  arc_radius: number;
  offset_raised_by_arc: boolean;
}

/** Per-toolpath clip statistics — how many paths were actually cut. */
export interface ClipStats {
  paths_total: number;
  paths_clipped: number;
  paths_unchanged: number;
  paths_dropped: number;
  sub_polys_total: number;
  flat_caps_start: number;
  flat_caps_end: number;
}

/** Per-toolpath clip detail — one entry per layer. */
export interface ToolpathClipDetail {
  toolpath_index: number;
  sub_poly_count: number;
  caps_at_lo: number;
  caps_at_hi: number;
  parallel_segs_removed: number;
  dominant_axis: string;       // "X", "Y", or "mixed"
  total_length_mm: number;
  removed_length_mm: number;
}

export interface TrimDiagnostics {
  total_toolpaths: number;
  successful_toolpaths: number;
  failed_toolpaths: number;
  errors: TrimErrorDiag[];
  longitudinal_disappeared: LongitudinalDiag[];
  /** null when trim is disabled */
  planes_info: TrimPlanesInfo | null;
  clip_stats: ClipStats;
  toolpath_details: ToolpathClipDetail[];
}

