// Global app state via Zustand — small surface, no boilerplate, lives
// outside React's tree so 3D viewport updates don't trigger card re-renders.

import { extrusionLengthMm, structureSource } from "@/lib/structureMetrics";
import { create } from "zustand";
import i18n from "@/i18n/config";
import {
  type Tab, type Theme, type ParseResult, type PShapeScaffoldParams,
  type MaterialState, type TubeState, type TransformState,
  type SectionType, type RenderState, type RenderStats,
  type SimState, type SubstrateState, type MaterialPreset,
  type Structure, type ProjectFileV1, type FigureResult, type FemPersisted,
  type FemLegendEntry,
  type PrinterProfile,
  type DimensionConfig, getDefaultDimensionConfigs,
  type Dim3dState, DEFAULT_DIM3D,
  type AnsysResultsState, type AnsysFieldDataset, DEFAULT_ANSYS_RESULTS,
  type AnsysGridState, DEFAULT_ANSYS_GRID,
  type AnsysGlyphScale, type StructureAnsys,
  SCAFFOLD_DEFAULTS, DEFAULT_MATERIAL, DEFAULT_TUBE, DEFAULT_TRANSFORM,
  DEFAULT_RENDER, DEFAULT_RENDER_STATS, DEFAULT_SIM,
  DEFAULT_SUBSTRATE, SECTION_TYPES, SECTION_TYPE_BY_INDEX,
  DEFAULT_PRINTER_PROFILE,
} from "@/lib/types";
import { alignTrimWithPlates, applyElectrodeBindings, syncTrimApplied } from "@/lib/electrodes";
import { migrateScaffold } from "@/lib/project";
import { modelParams, rememberGenerated, withBuildKeys } from "@/lib/generatedParams";
import type { FaceMesh } from "@/lib/fem";
import type { GridSummary } from "@/lib/ansysGrid";
import { DEFAULT_FEM_FIGURE, type FemFigureSettings } from "@/lib/femFigureBuild";
import {
  DEFAULT_COND_VIZ,
  mergeCondViz,
  type AdvisorReport,
  type ConductionReport,
  type CondVizState,
} from "@/lib/conduction";

// ── Structure / project helpers ──────────────────────────────────────────────

let _structureSeq = 0;
function genId(): string {
  _structureSeq += 1;
  return `s-${Date.now().toString(36)}-${_structureSeq}`;
}

/** Viewport label for a generated scaffold — keep the "Scaffold" prefix because
 *  Viewport.tsx keys trim/structure logic off `fileName.startsWith("Scaffold")`. */
function scaffoldTag(p: PShapeScaffoldParams): string {
  return `Scaffold ${p.structure_length}×${p.structure_width} mm`;
}

/** The Results/figure state a structure starts life with. */
function freshAnsys(): StructureAnsys {
  return {
    grid: { ...DEFAULT_ANSYS_GRID },
    figure: { ...DEFAULT_FEM_FIGURE },
    fieldPaths: [],
    activePath: null,
    stepPath: null,
    stepScale: 1,
  };
}

/** Restore a structure's Results/figure state onto the live slices.
 *
 *  The field id is re-matched **by path** against what the Rust registry is
 *  currently holding. Within a session that makes switching structures
 *  instant — the export is already loaded, so the picture comes straight back.
 *  After a restart nothing matches, the id lands on null, and the tab shows the
 *  remembered folder with the file waiting to be opened, which is the honest
 *  answer: it cannot show a field it has not read.
 */
function restoreAnsys(st: Structure | undefined, fields: GridSummary[]) {
  const a = st?.ansys;
  if (!a) {
    return {
      ansysGrid: { ...DEFAULT_ANSYS_GRID },
      femFigure: { ...DEFAULT_FEM_FIGURE },
      ansysGlyphScale: null,
    };
  }
  const match = a.activePath ? fields.find((f) => f.path === a.activePath) : undefined;
  return {
    ansysGrid: { ...DEFAULT_ANSYS_GRID, ...a.grid, activeId: match?.id ?? null },
    femFigure: { ...DEFAULT_FEM_FIGURE, ...a.figure },
    ansysGlyphScale: null,
  };
}

/** The ANSYS state belonging to whichever structure is active. */
function activeAnsys(s: { structures: Structure[]; activeId: string }): StructureAnsys | null {
  return s.structures.find((st) => st.id === s.activeId)?.ansys ?? null;
}

/** Fold a change to the live ANSYS state back into the structure it belongs to.
 *
 *  Written through on every change rather than captured on the way out, the
 *  same way `setScaffold` does it: a commit-on-switch has to be remembered at
 *  every exit, and the one that gets forgotten is the one that loses an hour of
 *  a user's settings. The payload is a few dozen numbers. */
function withAnsys(
  s: { structures: Structure[]; activeId: string },
  patch: Partial<StructureAnsys>,
): Structure[] {
  return s.structures.map((st) =>
    st.id === s.activeId ? { ...st, ansys: { ...(st.ansys ?? freshAnsys()), ...patch } } : st,
  );
}

function cloneMaterial(m: MaterialState = DEFAULT_MATERIAL): MaterialState {
  return { ...m };
}

function makeStructure(
  name: string,
  scaffold: PShapeScaffoldParams = SCAFFOLD_DEFAULTS,
  tubeDiameter = DEFAULT_TUBE.diameter,
  material: MaterialState = DEFAULT_MATERIAL,
  transform: TransformState = DEFAULT_TRANSFORM,
): Structure {
  return {
    id: genId(),
    name,
    fileName: null,
    source: "generated",
    scaffold,
    material: cloneMaterial(material),
    tubeDiameter,
    transform: { ...transform },
    parsed: null,
    thumbnail: null,
    createdAt: Date.now(),
  };
}

interface AppState {
  // UI
  tab:     Tab;
  theme:   Theme;
  setTab:    (t: Tab) => void;
  setTheme:  (t: Theme) => void;
  toggleTheme: () => void;

  // Precision
  precision: number;
  setPrecision: (v: number) => void;

  // Controller-ready DIW printer kinematics, shared by every G-code exporter.
  printerProfile: PrinterProfile;
  setPrinterProfile: (p: Partial<PrinterProfile>) => void;
  resetPrinterProfile: () => void;

  // File
  fileName: string | null;
  parsed:   ParseResult | null;
  /** Absolute path of the last imported G-code file (null for generated
   *  scaffolds or text-loaded geometry) — kept so overlap highlighting can
   *  re-parse the same file on demand. */
  gcodePath: string | null;
  setLoaded: (name: string, parsed: ParseResult, path?: string | null) => void;
  /** Replace only the parsed geometry (keeps layer range / transform / mode) —
   *  used when re-parsing the current file with a different option. */
  setParsed: (parsed: ParseResult) => void;
  clearLoaded: () => void;

  // Display
  showGrid:    boolean;
  showTravel:  boolean;
  brepPreview: boolean;
  setShowGrid:    (v: boolean) => void;
  setShowTravel:  (v: boolean) => void;
  setBrepPreview: (v: boolean) => void;

  // Material
  material: MaterialState;
  setMaterial: (m: Partial<MaterialState>) => void;

  // Render
  render: RenderState;
  renderStats: RenderStats;
  setRender: (r: Partial<RenderState>) => void;
  setRenderStats: (stats: RenderStats) => void;

  // Layer range (visible from..to)
  layerMin: number;
  layerMax: number;
  setLayerMin: (v: number) => void;
  setLayerMax: (v: number) => void;

  // Section visibility (one bool per section type)
  sectionVisible: Record<SectionType, boolean>;
  toggleSection: (s: SectionType) => void;
  setAllSections: (visible: boolean) => void;
  invertSections: () => void;

  // Tube
  tube: TubeState;
  setTube: (t: Partial<TubeState>) => void;

  // Imported-part mode for the B-Rep STEP build (seamless closed-loop welding).
  // Lives in the store so the G-code tab (where it is configured) and the Export
  // tab (where it is consumed) stay in sync.  `importedTouched` records that the
  // user explicitly set it, which suppresses the auto-derive on file load.
  importedMode: boolean;
  importedTouched: boolean;
  setImportedMode: (v: boolean) => void;

  // Imported-part fusion (new cadcore-union engine).  `fuseBandMm` = sequential
  // Z-band height: filaments are fused band-by-band ("N floors at a time") so a
  // tall dense part exports in seconds; 0 = one fully-fused solid (slower).
  // `fuseOnlyCaps` restricts fusion to the dense Solid-Fill caps (the rest is
  // swept as independent tubes).
  importedFuseBandMm: number;
  setImportedFuseBandMm: (v: number) => void;
  importedFuseOnlyCaps: boolean;
  setImportedFuseOnlyCaps: (v: boolean) => void;

  // Seam-overlap highlighting (opt-in).  Off by default: the wall stays one
  // coherent type / one closed loop per layer.  When on, the file is re-parsed
  // with retrace detection so overlap passes show red and can be hidden /
  // excluded from export.  Configured in the G-code tab.
  highlightOverlaps: boolean;
  setHighlightOverlaps: (v: boolean) => void;

  // Transform
  transform: TransformState;
  setTransform:   (t: Partial<TransformState>) => void;
  resetTransform: () => void;

  // Print simulation
  sim: SimState;
  setSim:   (s: Partial<SimState>) => void;
  resetSim: () => void;

  // Scaffold params (mirror of the active structure's params)
  /** The draft edited on the Build tab. */
  scaffold:    PShapeScaffoldParams;
  /** What the geometry on screen was generated from; null before the first
   *  Generate and for imported parts. Read the model's parameters through
   *  `selectModelScaffold`, never `scaffold`. */
  built:       PShapeScaffoldParams | null;
  setScaffold: (p: Partial<PShapeScaffoldParams>) => void;
  /** Build parameters back to the defaults; electrode / trim settings kept. */
  resetScaffold: () => void;
  /** Install freshly generated geometry and record what it was built from. */
  commitBuild: (parsed: ParseResult, params: PShapeScaffoldParams) => void;
  /** Discard draft edits that were never generated. */
  revertDraft: () => void;
  /** Path lengths measured for built structures that had none (old files). */
  setBuiltLengths: (lengths: Record<string, number>) => void;
  /** The single "Prepare G-code" dialog (components/PrintDialogHost.tsx). */
  printDialogOpen: boolean;
  setPrintDialogOpen: (open: boolean) => void;

  // ── Project: multiple named structures ──────────────────────────────────────
  projectName: string;
  projectPath: string | null;
  projectDirty: boolean;
  autosaveEnabled: boolean;
  autosaveMinutes: number;
  setProjectName: (n: string) => void;
  setAutosaveEnabled: (v: boolean) => void;
  setAutosaveMinutes: (m: number) => void;
  markProjectSaved: (path: string | null, name?: string) => void;
  structures: Structure[];
  activeId:   string;
  addStructure:       () => void;
  duplicateStructure: (id: string) => void;
  selectStructure:    (id: string) => void;
  removeStructure:    (id: string) => void;
  renameStructure:    (id: string, name: string) => void;
  reorderStructure:   (dragId: string, dropId: string) => void;
  setStructureThumbnail: (id: string, dataUrl: string) => void;
  setFemCache:        (data: FemPersisted | null) => void;
  setFemSettings:     (settings: { input: unknown; vizOpts: unknown; display: unknown; cut: unknown }) => void;
  femLegend:          FemLegendEntry[] | null;
  setFemLegend:       (entries: FemLegendEntry[] | null) => void;
  femCancelTriggered: boolean;
  triggerFemCancel:   () => void;
  femProgress:        { active: boolean; stage: string; fraction: number };
  setFemProgress:     (p: Partial<{ active: boolean; stage: string; fraction: number }>) => void;

  femMode: 'scaffold' | 'brep';
  femStepPath: string | null;
  femStepFaces: FaceMesh[];
  femSourceFaces: number[];
  femSinkFaces: number[];
  femTargetElementSize: number;
  femSigma: number;
  femMeshType: 'voxel' | 'tetrahedral';
  setFemMode: (mode: 'scaffold' | 'brep') => void;
  setFemStepPath: (path: string | null) => void;
  setFemStepFaces: (faces: FaceMesh[]) => void;
  setFemSourceFaces: (faces: number[]) => void;
  setFemSinkFaces: (faces: number[]) => void;
  setFemTargetElementSize: (size: number) => void;
  setFemSigma: (sigma: number) => void;
  setFemMeshType: (type: 'voxel' | 'tetrahedral') => void;
  loadProject:        (p: ProjectFileV1) => void;
  getProject:         () => ProjectFileV1;

  // Substrate / print-plate
  substrate:      SubstrateState;
  setSubstrate:   (s: Partial<SubstrateState>) => void;
  resetSubstrate: () => void;

  // User-saved material presets (built-ins live in MaterialTab constants)
  userPresets:      MaterialPreset[];
  addUserPreset:    (name: string, material: MaterialState) => void;
  updateUserPreset: (id: string, material: MaterialState) => void;
  deleteUserPreset: (id: string) => void;

  // Current built publication figure (shown full-area on the Figures tab).
  figure:    FigureResult | null;
  setFigure: (f: FigureResult | null) => void;

  // Selected dimension / pointer IDs
  selectedDimIds: string[];
  setSelectedDimIds: (ids: string[]) => void;

  // Custom dimension configurations
  customDimensions: Record<string, DimensionConfig>;
  setCustomDimensions: (config: Record<string, Partial<DimensionConfig>>) => void;

  // Viewport 3-D dimension annotations
  dim3d: Dim3dState;
  setDim3d: (p: Partial<Dim3dState>) => void;
  toggleDim3dItem: (id: string) => void;

  // Conduction advisor: viewport hint settings (saved with the project) and
  // the latest results (transient — recomputed from the geometry).
  condViz: CondVizState;
  setCondViz: (p: Partial<CondVizState>) => void;
  /** Solve of the geometry on screen, with the field the overlay draws. */
  condField: ConductionReport | null;
  condFieldBusy: boolean;
  condFieldError: string | null;
  setCondField: (r: ConductionReport | null, error?: string | null) => void;
  setCondFieldBusy: (busy: boolean) => void;
  /** Advisor run for the current parameters. */
  condAdvice: AdvisorReport | null;
  condAdviceBusy: boolean;
  setCondAdvice: (r: AdvisorReport | null) => void;
  setCondAdviceBusy: (busy: boolean) => void;

  // ANSYS FEM results viewer
  ansysResults:        AnsysResultsState;
  setAnsysResults:     (r: Partial<AnsysResultsState>) => void;
  addAnsysDataset:     (d: AnsysFieldDataset) => void;
  removeAnsysDataset:  (id: string) => void;
  resetAnsysResults:   () => void;

  // Structured-lattice ANSYS viewer (grid pipeline)
  ansysGrid:        AnsysGridState;
  setAnsysGrid:     (r: Partial<AnsysGridState>) => void;
  ansysFields:      GridSummary[];
  addAnsysField:    (f: GridSummary) => void;
  removeAnsysField: (id: number) => void;
  resetAnsysGrid:   () => void;
  /** Scale the arrows are painted on when it is not the colour bar's own field.
   *  Written by the Results tab, read by the legend. */
  ansysGlyphScale:    AnsysGlyphScale | null;
  setAnsysGlyphScale: (s: AnsysGlyphScale | null) => void;
  /** Remember which CAD file this structure's results were shown on. The mesh
   *  itself stays in `ansysBodyRef`; only the provenance is saved. */
  setAnsysStep:       (path: string | null, scale?: number) => void;

  /** How the FEM figure is composed.
   *
   *  In the store rather than in the Figures tab because the Inspector unmounts
   *  a tab the moment you leave it. Held as component state, every one of these
   *  — the sections, the colour scale, the arrow style, the camera — was thrown
   *  away and rebuilt from defaults on the walk back from Results, which reads
   *  as the program forgetting what you told it. */
  femFigure:    FemFigureSettings;
  setFemFigure: (patch: Partial<FemFigureSettings>) => void;

  /** STEP sources of the assembly and boundary-condition figures (see
   *  lib/cadFigure.ts): the assembly as solved (lattice + plates) and the
   *  untrimmed model it was cut from. Null = drawn from the tube preview. */
  figCad: { assembly: string | null; untrimmed: string | null };
  setFigCad: (patch: Partial<{ assembly: string | null; untrimmed: string | null }>) => void;

  // Incremented when a custom height-map texture is uploaded, so the live
  // preview ball in the Inspector knows to re-render.
  customTexVersion:      number;
  bumpCustomTexVersion:  () => void;
}

// Load persisted settings
const savedTheme = localStorage.getItem("gcode-studio:theme") as Theme | null;
const initialTheme: Theme = savedTheme || (document.documentElement.classList.contains("dark") ? "dark" : "light");

if (initialTheme === "dark") {
  document.documentElement.classList.add("dark");
} else {
  document.documentElement.classList.remove("dark");
}

const savedPrecisionStr = localStorage.getItem("gcode-studio:precision");
const initialPrecision = savedPrecisionStr ? parseInt(savedPrecisionStr, 10) : 3;

let initialRender = DEFAULT_RENDER;
const savedRenderStr = localStorage.getItem("gcode-studio:render");
if (savedRenderStr) {
  try {
    initialRender = { ...DEFAULT_RENDER, ...JSON.parse(savedRenderStr) };
  } catch (e) {
    console.error("Failed to parse saved render settings:", e);
  }
}

let initialTube = DEFAULT_TUBE;
const savedTubeSidesStr = localStorage.getItem("gcode-studio:tube-sides");
if (savedTubeSidesStr) {
  const sides = parseInt(savedTubeSidesStr, 10);
  if (Number.isInteger(sides) && sides >= 3) {
    initialTube = { ...DEFAULT_TUBE, sides };
  }
}

const initialShowGrid = localStorage.getItem("gcode-studio:show-grid") !== "false";
const initialShowTravel = localStorage.getItem("gcode-studio:show-travel") === "true";
const initialBrepPreview = localStorage.getItem("gcode-studio:brep-preview") === "true";

let initialPrinterProfile: PrinterProfile = structuredClone(DEFAULT_PRINTER_PROFILE);
const savedPrinterProfile = localStorage.getItem("diw-forge:printer-profile");
if (savedPrinterProfile) {
  try {
    const value = JSON.parse(savedPrinterProfile) as Partial<PrinterProfile>;
    initialPrinterProfile = {
      ...structuredClone(DEFAULT_PRINTER_PROFILE),
      ...value,
      bed_size: value.bed_size ?? [...DEFAULT_PRINTER_PROFILE.bed_size],
      work_offset: value.work_offset ?? [...DEFAULT_PRINTER_PROFILE.work_offset],
      axes: value.axes ?? structuredClone(DEFAULT_PRINTER_PROFILE.axes),
    } as PrinterProfile;
  } catch (e) {
    console.error("Failed to parse saved printer profile:", e);
  }
}

const _initialStructure = makeStructure(i18n.t("structure.default_name", { n: 1 }));

export const useApp = create<AppState>((set, get) => ({
  tab:   "file",
  theme: initialTheme,
  precision: initialPrecision,
  setTab:   (tab)   => set({ tab }),
  setTheme: (theme) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("gcode-studio:theme", theme);
    set({ theme });
  },
  toggleTheme: () => set((s) => {
    const next: Theme = s.theme === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("dark", next === "dark");
    localStorage.setItem("gcode-studio:theme", next);
    return { theme: next };
  }),
  setPrecision: (precision) => {
    localStorage.setItem("gcode-studio:precision", String(precision));
    set({ precision });
  },

  printerProfile: initialPrinterProfile,
  setPrinterProfile: (patch) => set((s) => {
    const printerProfile = { ...s.printerProfile, ...patch };
    localStorage.setItem("diw-forge:printer-profile", JSON.stringify(printerProfile));
    return { printerProfile, projectDirty: true };
  }),
  resetPrinterProfile: () => {
    const printerProfile = structuredClone(DEFAULT_PRINTER_PROFILE);
    localStorage.setItem("diw-forge:printer-profile", JSON.stringify(printerProfile));
    set({ printerProfile, projectDirty: true });
  },

  fileName: null,
  parsed:   null,
  gcodePath: null,
  // Setting a new file also resets the visible layer range to the full extent,
  // and caches the geometry into the active structure so switching back to it
  // is instant (no re-generation needed).
  setLoaded: (fileName, parsed, path = null) => set((s) => {
    // Geometry loaded from a file is "imported": its scaffold parameters
    // describe nothing, so the Project table measures it from `parsed` instead.
    const source: Structure["source"] =
      path || (!!fileName && !fileName.startsWith("Scaffold")) ? "imported" : "generated";
    return {
      fileName, parsed,
      gcodePath: path,
      // Imported geometry was built from nothing in the draft.
      built: source === "imported" ? null : s.built,
      // A freshly loaded file starts with overlap highlighting off (coherent wall).
      highlightOverlaps: false,
      projectDirty: true,
      layerMin: 0,
      layerMax: Math.max(0, parsed.layer_count - 1),
      transform: DEFAULT_TRANSFORM,
      // Auto-enable imported-part handling for genuinely imported G-code (anything
      // not tagged as a generated "Scaffold…"), unless the user already overrode it.
      importedMode: s.importedTouched ? s.importedMode : source === "imported",
      structures: s.structures.map((st) =>
        st.id === s.activeId
          ? {
              ...st, fileName, source, parsed,
              // A generated scaffold prints at its own filament diameter; an
              // imported file carries none, so it keeps the diameter the
              // viewport currently draws (and the Project table reports) with.
              tubeDiameter: source === "imported" ? s.tube.diameter : s.scaffold.filament_diameter,
              transform: DEFAULT_TRANSFORM, thumbnail: null,
              built: source === "imported" ? null : st.built,
              builtLengthMm: source === "imported" ? null : st.builtLengthMm,
            }
          : st,
      ),
    };
  }),
  setParsed: (parsed) => set((s) => ({
    parsed,
    projectDirty: true,
    // Clamp the visible range in case the re-parse changed the layer count.
    layerMax: Math.min(s.layerMax, Math.max(0, parsed.layer_count - 1)),
    structures: s.structures.map((st) =>
      st.id === s.activeId ? { ...st, parsed } : st,
    ),
  })),
  clearLoaded: () => set((s) => ({
    fileName: null, parsed: null, layerMin: 0, layerMax: 0, projectDirty: true,
    structures: s.structures.map((st) =>
      st.id === s.activeId
        ? { ...st, fileName: null, source: "generated" as const, parsed: null }
        : st,
    ),
  })),

  showGrid:    initialShowGrid,
  showTravel:  initialShowTravel,
  brepPreview: initialBrepPreview,
  setShowGrid:    (v) => {
    localStorage.setItem("gcode-studio:show-grid", String(v));
    set({ showGrid: v });
  },
  setShowTravel:  (v) => {
    localStorage.setItem("gcode-studio:show-travel", String(v));
    set({ showTravel: v });
  },
  setBrepPreview: (v) => {
    localStorage.setItem("gcode-studio:brep-preview", String(v));
    set({ brepPreview: v });
  },

  material: cloneMaterial(_initialStructure.material),
  setMaterial: (m) => set((s) => {
    const material = { ...s.material, ...m };
    if (material.texture !== "custom") {
      delete material.custom_texture_data_url;
      delete material.custom_texture_name;
    }
    return {
      material,
      projectDirty: true,
      structures: s.structures.map((st) =>
        st.id === s.activeId ? { ...st, material: cloneMaterial(material), thumbnail: null } : st,
      ),
    };
  }),

  render: initialRender,
  renderStats: DEFAULT_RENDER_STATS,
  setRender: (r) => set((s) => {
    const render = { ...s.render, ...r };
    localStorage.setItem("gcode-studio:render", JSON.stringify(render));
    return { render };
  }),
  setRenderStats: (renderStats) => set({ renderStats }),

  layerMin: 0,
  layerMax: 0,
  setLayerMin: (v) => set({ layerMin: v, projectDirty: true }),
  setLayerMax: (v) => set({ layerMax: v, projectDirty: true }),

  sectionVisible: Object.fromEntries(
    SECTION_TYPE_BY_INDEX.map((s) => [s, true]),
  ) as Record<SectionType, boolean>,
  toggleSection: (sec) => set((s) => ({
    sectionVisible: { ...s.sectionVisible, [sec]: !s.sectionVisible[sec] },
    projectDirty: true,
  })),
  setAllSections: (visible) => set({
    sectionVisible: Object.fromEntries(
      SECTION_TYPES.map((s) => [s, visible]),
    ) as Record<SectionType, boolean>,
    projectDirty: true,
  }),
  invertSections: () => set((s) => ({
    sectionVisible: Object.fromEntries(
      SECTION_TYPES.map((sec) => [sec, !s.sectionVisible[sec]]),
    ) as Record<SectionType, boolean>,
    projectDirty: true,
  })),

  tube: initialTube,
  setTube: (t) => set((s) => {
    const tube = { ...s.tube, ...t };
    if (t.sides !== undefined) {
      localStorage.setItem("gcode-studio:tube-sides", String(t.sides));
    }
    const projectDirty = t.diameter !== undefined;
    const structures = t.diameter !== undefined
      ? s.structures.map((st) =>
          st.id === s.activeId ? { ...st, tubeDiameter: t.diameter!, thumbnail: null } : st
        )
      : s.structures;
    return { tube, projectDirty: projectDirty || s.projectDirty, structures };
  }),

  importedFuseBandMm: 1.2,
  setImportedFuseBandMm: (v) => set({ importedFuseBandMm: v }),
  importedFuseOnlyCaps: false,
  setImportedFuseOnlyCaps: (v) => set({ importedFuseOnlyCaps: v }),

  importedMode: false,
  importedTouched: false,
  setImportedMode: (v) => set({ importedMode: v, importedTouched: true }),

  highlightOverlaps: false,
  setHighlightOverlaps: (v) => set({ highlightOverlaps: v }),

  transform:    DEFAULT_TRANSFORM,
  setTransform: (t) => set((s) => {
    const nextTransform = { ...s.transform, ...t };
    return {
      transform: nextTransform,
      projectDirty: true,
      structures: s.structures.map((st) =>
        st.id === s.activeId ? { ...st, transform: nextTransform } : st
      ),
    };
  }),
  resetTransform: () => set((s) => ({
    transform: DEFAULT_TRANSFORM,
    projectDirty: true,
    structures: s.structures.map((st) =>
      st.id === s.activeId ? { ...st, transform: DEFAULT_TRANSFORM } : st
    ),
  })),

  sim: DEFAULT_SIM,
  setSim:   (s) => set((st) => ({ sim: { ...st.sim, ...s } })),
  resetSim: ()  => set({ sim: DEFAULT_SIM }),

  scaffold:    _initialStructure.scaffold,
  built:       null,
  printDialogOpen: false,
  setBuiltLengths: (lengths) => set((s) => ({
    structures: s.structures.map((st) => (st.id in lengths ? { ...st, builtLengthMm: lengths[st.id] } : st)),
  })),
  setPrintDialogOpen: (printDialogOpen) => set({ printDialogOpen }),
  // Edits flow into BOTH the live mirror and the active structure so they
  // persist when the user switches between structures.
  setScaffold: (p) => set((s) => {
    // A plate size bound to a part dimension is resolved here, once, so every
    // consumer downstream keeps reading a plain millimetre value — and a change
    // to the scaffold itself pulls the plate along with it.
    // …and the trimmed terminals stay on the faces the plates sit on.
    const scaffold = syncTrimApplied(alignTrimWithPlates(applyElectrodeBindings({ ...s.scaffold, ...p }), p));
    return {
      scaffold,
      projectDirty: true,
      structures: s.structures.map((st) =>
        st.id === s.activeId ? { ...st, scaffold } : st,
      ),
    };
  }),
  resetScaffold: () => set((s) => {
    // Only what the Build tab sets: electrodes, trim and the other FEM
    // settings live on other tabs and survive a reset of the lattice.
    const scaffold = syncTrimApplied(alignTrimWithPlates(applyElectrodeBindings(withBuildKeys(s.scaffold, SCAFFOLD_DEFAULTS))));
    return {
      scaffold,
      projectDirty: true,
      structures: s.structures.map((st) => (st.id === s.activeId ? { ...st, scaffold } : st)),
    };
  }),

  commitBuild: (parsed, params) => {
    rememberGenerated(parsed, params);
    get().setLoaded(scaffoldTag(params), parsed);
    set((s) => ({
      built: params,
      tube: { ...s.tube, diameter: params.filament_diameter },
      // Results computed on the previous geometry no longer describe it.
      condField: null,
      condFieldError: null,
      structures: s.structures.map((st) =>
        st.id === s.activeId
          ? { ...st, built: params, builtLengthMm: extrusionLengthMm(parsed), tubeDiameter: params.filament_diameter, femCache: null }
          : st,
      ),
    }));
  },

  revertDraft: () => set((s) => {
    if (!s.built) return {};
    const scaffold = withBuildKeys(s.scaffold, s.built);
    return {
      scaffold,
      projectDirty: true,
      structures: s.structures.map((st) => (st.id === s.activeId ? { ...st, scaffold } : st)),
    };
  }),

  // ── Project: structures ─────────────────────────────────────────────────────
  projectName: i18n.t("project.untitled"),
  projectPath: null,
  projectDirty: false,
  autosaveEnabled: true,
  autosaveMinutes: 5,
  setProjectName: (projectName) => set({ projectName, projectDirty: true }),
  setAutosaveEnabled: (autosaveEnabled) => set({ autosaveEnabled, projectDirty: true }),
  setAutosaveMinutes: (autosaveMinutes) =>
    set({ autosaveMinutes: Math.max(1, Math.round(autosaveMinutes)), projectDirty: true }),
  markProjectSaved: (projectPath, projectName) => set((s) => ({
    projectPath,
    projectName: projectName ?? s.projectName,
    projectDirty: false,
  })),
  structures: [_initialStructure],
  activeId:   _initialStructure.id,

  // Add a new variant seeded from the current active structure's parameters
  // (most common workflow: branch a design, then tweak).  Starts ungenerated.
  addStructure: () => set((s) => {
    const base = s.structures.find((st) => st.id === s.activeId);
    const ns = makeStructure(
      i18n.t("structure.default_name", { n: s.structures.length + 1 }),
      { ...(base?.scaffold ?? SCAFFOLD_DEFAULTS) },
      base?.tubeDiameter ?? DEFAULT_TUBE.diameter,
      cloneMaterial(base?.material ?? s.material),
    );
    return {
      structures: [...s.structures, ns],
      projectDirty: true,
      activeId:   ns.id,
      scaffold:   ns.scaffold,
      built:      null,
      material:   cloneMaterial(ns.material),
      parsed:     null,
      fileName:   null,
      layerMin: 0, layerMax: 0,
      tube: { ...s.tube, diameter: ns.tubeDiameter },
    };
  }),

  duplicateStructure: (id) => set((s) => {
    const src = s.structures.find((st) => st.id === id);
    if (!src) return {};
    const copy: Structure = {
      ...src,
      id: genId(),
      name: `${src.name} copy`,
      createdAt: Date.now(),
      transform: src.transform ? { ...src.transform } : DEFAULT_TRANSFORM,
    };
    const idx = s.structures.findIndex((st) => st.id === id);
    const structures = [...s.structures];
    structures.splice(idx + 1, 0, copy);
    return {
      structures,
      projectDirty: true,
      activeId: copy.id,
      scaffold: copy.scaffold,
      built:    copy.built ?? null,
      material: cloneMaterial(copy.material ?? DEFAULT_MATERIAL),
      transform: copy.transform ?? DEFAULT_TRANSFORM,
      parsed:   copy.parsed,
      fileName: copy.fileName ?? (copy.parsed ? scaffoldTag(copy.scaffold) : null),
      layerMin: 0,
      layerMax: copy.parsed ? Math.max(0, copy.parsed.layer_count - 1) : 0,
      tube: { ...s.tube, diameter: copy.tubeDiameter },
    };
  }),

  selectStructure: (id) => set((s) => {
    if (id === s.activeId) return {};
    const t = s.structures.find((st) => st.id === id);
    if (!t) return {};
    return {
      activeId: id,
      scaffold: t.scaffold,
      built:    t.built ?? null,
      material: cloneMaterial(t.material ?? DEFAULT_MATERIAL),
      transform: t.transform ?? DEFAULT_TRANSFORM,
      parsed:   t.parsed,
      fileName: t.fileName ?? (t.parsed ? scaffoldTag(t.scaffold) : null),
      layerMin: 0,
      layerMax: t.parsed ? Math.max(0, t.parsed.layer_count - 1) : 0,
      tube: { ...s.tube, diameter: t.tubeDiameter },
      // Each structure carries its own field, colour window, cut and figure.
      ...restoreAnsys(t, s.ansysFields),
    };
  }),

  removeStructure: (id) => set((s) => {
    if (s.structures.length <= 1) {
      const fresh = makeStructure(i18n.t("structure.default_name", { n: 1 }));
      return {
        structures: [fresh],
        activeId:   fresh.id,
        scaffold:   fresh.scaffold,
        built:      null,
        material:   cloneMaterial(fresh.material),
        transform:  fresh.transform,
        parsed:     null,
        fileName:   null,
        layerMin: 0, layerMax: 0,
        tube: { ...s.tube, diameter: fresh.tubeDiameter },
        ...restoreAnsys(fresh, s.ansysFields),
      };
    }
    const idx = s.structures.findIndex((st) => st.id === id);
    const structures = s.structures.filter((st) => st.id !== id);
    if (id !== s.activeId) return { structures, projectDirty: true };
    const next = structures[Math.min(idx, structures.length - 1)];
    return {
      structures,
      projectDirty: true,
      activeId: next.id,
      scaffold: next.scaffold,
      built:    next.built ?? null,
      material: cloneMaterial(next.material ?? DEFAULT_MATERIAL),
      transform: next.transform ?? DEFAULT_TRANSFORM,
      parsed:   next.parsed,
      fileName: next.fileName ?? (next.parsed ? scaffoldTag(next.scaffold) : null),
      layerMin: 0,
      layerMax: next.parsed ? Math.max(0, next.parsed.layer_count - 1) : 0,
      tube: { ...s.tube, diameter: next.tubeDiameter },
      ...restoreAnsys(next, s.ansysFields),
    };
  }),

  renameStructure: (id, name) => set((s) => ({
    structures: s.structures.map((st) =>
      st.id === id ? { ...st, name } : st,
    ),
    projectDirty: true,
  })),

  // Move `dragId` to occupy `dropId`'s slot (drag-and-drop ranking).
  reorderStructure: (dragId, dropId) => set((s) => {
    if (dragId === dropId) return {};
    const from = s.structures.findIndex((st) => st.id === dragId);
    const to   = s.structures.findIndex((st) => st.id === dropId);
    if (from < 0 || to < 0) return {};
    const structures = [...s.structures];
    const [moved] = structures.splice(from, 1);
    structures.splice(to, 0, moved);
    return { structures, projectDirty: true };
  }),

  setStructureThumbnail: (id, thumbnail) => set((s) => ({
    structures: s.structures.map((st) =>
      st.id === id ? { ...st, thumbnail } : st,
    ),
    projectDirty: true,
  })),

  // Persist (or clear) the FEM simulation cache for the active structure.
  setFemCache: (data) => set((s) => ({
    structures: s.structures.map((st) =>
      st.id === s.activeId ? { ...st, femCache: data } : st,
    ),
    projectDirty: true,
  })),

  // Persist live FEM tab settings (input/viz/display/cut) without touching the
  // heavy solved blob — so the panel restores exactly even if the user never
  // re-runs the solve.
  setFemSettings: (settings) => set((s) => ({
    structures: s.structures.map((st) => {
      if (st.id !== s.activeId) return st;
      const prev = (st.femCache ?? {}) as Record<string, unknown>;
      return {
        ...st,
        femCache: {
          input: settings.input,
          vizOpts: settings.vizOpts,
          display: settings.display,
          cut: settings.cut,
          summary: prev.summary ?? null,
          cache: prev.cache ?? null,
        },
      };
    }),
    projectDirty: true,
  })),

  // Viewport FEM colour-bar legend (transient, not persisted).
  femLegend: null,
  setFemLegend: (entries) => set({ femLegend: entries }),

  // FEM mesh/solve progress (transient).
  femCancelTriggered: false,
  triggerFemCancel: () => set((s) => ({
    femCancelTriggered: true,
    femProgress: { ...s.femProgress, active: false }
  })),
  femProgress: { active: false, stage: "", fraction: 0 },
  setFemProgress: (p) => set((s) => ({
    femProgress: { ...s.femProgress, ...p },
    ...(p.active === true ? { femCancelTriggered: false } : {})
  })),

  femMode: 'scaffold',
  femStepPath: null,
  femStepFaces: [],
  femSourceFaces: [],
  femSinkFaces: [],
  femTargetElementSize: 0.2,
  femSigma: 1.0,
  femMeshType: 'voxel',
  setFemMode: (mode) => set({ femMode: mode }),
  setFemStepPath: (path) => set({ femStepPath: path }),
  setFemStepFaces: (faces) => set({ femStepFaces: faces }),
  setFemSourceFaces: (faces) => set({ femSourceFaces: faces }),
  setFemSinkFaces: (faces) => set({ femSinkFaces: faces }),
  setFemTargetElementSize: (size) => set({ femTargetElementSize: size }),
  setFemSigma: (sigma) => set({ femSigma: sigma }),
  setFemMeshType: (type) => set({ femMeshType: type }),

  loadProject: (p) => set((s) => {
    const settings = p.settings;
    // A project handed over in code (docs and figure automation) skips
    // parseProject, so migrate here too: otherwise a file whose trim side and
    // plates point at different ends cuts one pair of faces and plates the
    // other. migrateScaffold is idempotent.
    const structures: Structure[] = p.structures.map((st) => ({
      ...st,
      scaffold: st.scaffold ? migrateScaffold(st.scaffold) : st.scaffold,
      fileName: st.fileName ?? null,
      material: cloneMaterial(st.material ?? DEFAULT_MATERIAL),
      transform: st.transform ?? settings?.transform ?? DEFAULT_TRANSFORM,
      parsed: st.parsed ?? null,
      thumbnail: st.thumbnail ?? null,
      // Files written before the draft/build split: the parameters were the
      // build. An imported structure has none.
      built: structureSource(st) === "imported" ? null : (st.built ? migrateScaffold(st.built) : st.scaffold ? migrateScaffold(st.scaffold) : st.scaffold),
    }));
    if (structures.length === 0) return {};
    const active =
      structures.find((st) => st.id === p.activeId) ?? structures[0];
    return {
      structures,
      activeId: active.id,
      scaffold: active.scaffold,
      built:    active.built ?? null,
      material: cloneMaterial(settings?.material ?? active.material ?? DEFAULT_MATERIAL),
      parsed:   active.parsed ?? null,
      fileName: active.fileName ?? (active.parsed ? scaffoldTag(active.scaffold) : null),
      layerMin: settings?.layerMin ?? 0,
      layerMax: settings?.layerMax ?? (active.parsed ? Math.max(0, active.parsed.layer_count - 1) : 0),
      tube: { ...s.tube, diameter: settings?.tube?.diameter ?? active.tubeDiameter },
      // A reopened project has no fields registered yet, so the id lands on
      // null and the tab offers the remembered folder.
      ...restoreAnsys(active, s.ansysFields),
      render: s.render,
      transform: active.transform ?? DEFAULT_TRANSFORM,
      substrate: settings?.substrate ?? s.substrate,
      // Settings and the withdrawn Results tab never reopen as the start tab.
      tab: settings?.tab && settings.tab !== "settings" && (settings.tab as string) !== "results" ? settings.tab : s.tab,
      theme: s.theme,
      projectName: settings?.projectName ?? s.projectName,
      showGrid: s.showGrid,
      showTravel: s.showTravel,
      brepPreview: s.brepPreview,
      sectionVisible: settings?.sectionVisible ?? s.sectionVisible,
      userPresets: settings?.userPresets ?? s.userPresets,
      figure: settings?.figure ?? null,
      customDimensions: settings?.customDimensions ?? getDefaultDimensionConfigs(),
      selectedDimIds: settings?.selectedDimIds ?? [],
      // Merge rather than replace: a project saved before a dimension existed
      // must still get a sane default for it.
      dim3d: settings?.dim3d
        ? {
            ...DEFAULT_DIM3D,
            ...settings.dim3d,
            items: { ...DEFAULT_DIM3D.items, ...(settings.dim3d.items ?? {}) },
          }
        : s.dim3d,
      condViz: settings?.condViz ? mergeCondViz(settings.condViz) : s.condViz,
      condField: null,
      condAdvice: null,
      autosaveEnabled: settings?.autosaveEnabled ?? s.autosaveEnabled,
      autosaveMinutes: settings?.autosaveMinutes ?? s.autosaveMinutes,
      femMode: settings?.femMode ?? s.femMode,
      femStepPath: settings?.femStepPath ?? s.femStepPath,
      femStepFaces: settings?.femStepFaces ?? s.femStepFaces,
      femSourceFaces: settings?.femSourceFaces ?? s.femSourceFaces,
      femSinkFaces: settings?.femSinkFaces ?? s.femSinkFaces,
      femTargetElementSize: settings?.femTargetElementSize ?? s.femTargetElementSize,
      femSigma: settings?.femSigma ?? s.femSigma,
      femMeshType: settings?.femMeshType ?? s.femMeshType,
      printerProfile: settings?.printerProfile ?? s.printerProfile,
      projectDirty: false,
    };
  }),

  getProject: () => {
    const s = get();
    return {
      version: 1,
      app: "diw-forge",
      activeId: s.activeId,
      // A *generated* structure's geometry is a pure function of its parameters,
      // so the file carries the parameters only.  Saving the toolpath as well
      // used to pin a project to the build that made it: reopening it restored
      // the old path, and every export — B-Rep STEP included — rebuilt the old
      // geometry no matter how new the app was.  It also grew project files to
      // tens of megabytes.  Imported structures keep their parsed G-code: there
      // is nothing to regenerate them from.
      structures: s.structures.map((st) =>
        structureSource(st) === "generated" ? { ...st, parsed: null } : st,
      ),
      settings: {
        projectName: s.projectName,
        material: s.material,
        tube: s.tube,
        render: s.render,
        transform: s.transform,
        substrate: s.substrate,
        tab: s.tab,
        theme: s.theme,
        showGrid: s.showGrid,
        showTravel: s.showTravel,
        brepPreview: s.brepPreview,
        layerMin: s.layerMin,
        layerMax: s.layerMax,
        sectionVisible: s.sectionVisible,
        userPresets: s.userPresets,
        figure: s.figure,
        customDimensions: s.customDimensions,
        selectedDimIds: s.selectedDimIds,
        dim3d: s.dim3d,
        condViz: s.condViz,
        autosaveEnabled: s.autosaveEnabled,
        autosaveMinutes: s.autosaveMinutes,
        femMode: s.femMode,
        femStepPath: s.femStepPath,
        femStepFaces: s.femStepFaces,
        femSourceFaces: s.femSourceFaces,
        femSinkFaces: s.femSinkFaces,
        femTargetElementSize: s.femTargetElementSize,
        femSigma: s.femSigma,
        femMeshType: s.femMeshType,
        printerProfile: s.printerProfile,
      },
    };
  },

  substrate:      DEFAULT_SUBSTRATE,
  setSubstrate:   (s) => set((st) => ({ substrate: { ...st.substrate, ...s }, projectDirty: true })),
  resetSubstrate: () => set({ substrate: DEFAULT_SUBSTRATE, projectDirty: true }),

  userPresets: [],
  addUserPreset: (name, material) => set((s) => ({
    userPresets: [
      ...s.userPresets,
      { id: `user-${Date.now()}`, name, isBuiltIn: false, material },
    ],
    projectDirty: true,
  })),
  updateUserPreset: (id, material) => set((s) => ({
    userPresets: s.userPresets.map((p) =>
      p.id === id ? { ...p, material } : p
    ),
    projectDirty: true,
  })),
  deleteUserPreset: (id) => set((s) => ({
    userPresets: s.userPresets.filter((p) => p.id !== id),
    projectDirty: true,
  })),

  figure:    null,
  setFigure: (figure) => set({ figure, projectDirty: true }),

  selectedDimIds: [],
  setSelectedDimIds: (selectedDimIds) => set({ selectedDimIds }),

  customDimensions: getDefaultDimensionConfigs(),
  setCustomDimensions: (config) => set((s) => {
    const next = { ...s.customDimensions };
    for (const [id, value] of Object.entries(config)) {
      next[id] = { ...next[id], ...value };
    }
    return { customDimensions: next, projectDirty: true };
  }),

  condViz: { ...DEFAULT_COND_VIZ },
  setCondViz: (p) => set((s) => ({ condViz: { ...s.condViz, ...p }, projectDirty: true })),
  condField: null,
  condFieldBusy: false,
  condFieldError: null,
  setCondField: (condField, error = null) => set({ condField, condFieldError: error }),
  setCondFieldBusy: (condFieldBusy) => set({ condFieldBusy }),
  condAdvice: null,
  condAdviceBusy: false,
  setCondAdvice: (condAdvice) => set({ condAdvice }),
  setCondAdviceBusy: (condAdviceBusy) => set({ condAdviceBusy }),

  dim3d: { ...DEFAULT_DIM3D, items: { ...DEFAULT_DIM3D.items } },
  setDim3d: (p) => set((s) => ({
    dim3d: { ...s.dim3d, ...p },
    projectDirty: true,
  })),
  toggleDim3dItem: (id) => set((s) => ({
    dim3d: {
      ...s.dim3d,
      items: { ...s.dim3d.items, [id]: !(s.dim3d.items[id] ?? false) },
    },
    projectDirty: true,
  })),

  ansysResults: { ...DEFAULT_ANSYS_RESULTS },
  setAnsysResults: (r) => set((s) => ({
    ansysResults: { ...s.ansysResults, ...r },
  })),
  addAnsysDataset: (d) => set((s) => ({
    ansysResults: {
      ...s.ansysResults,
      datasets: [...s.ansysResults.datasets, d],
      activeDatasetId: s.ansysResults.activeDatasetId ?? d.id,
      clampMin: d.scalarRange.min,
      clampMax: d.scalarRange.max,
    },
  })),
  removeAnsysDataset: (id) => set((s) => {
    const datasets = s.ansysResults.datasets.filter((d) => d.id !== id);
    return {
      ansysResults: {
        ...s.ansysResults,
        datasets,
        activeDatasetId: s.ansysResults.activeDatasetId === id
          ? (datasets[0]?.id ?? null)
          : s.ansysResults.activeDatasetId,
      },
    };
  }),
  resetAnsysResults: () => set({ ansysResults: { ...DEFAULT_ANSYS_RESULTS } }),

  ansysGrid: { ...DEFAULT_ANSYS_GRID },
  setAnsysGrid: (r) => set((s) => {
    const ansysGrid = { ...s.ansysGrid, ...r };
    return { ansysGrid, structures: withAnsys(s, { grid: ansysGrid }), projectDirty: true };
  }),
  ansysFields: [],
  addAnsysField: (f) => set((s) => {
    const ansysFields = [...s.ansysFields.filter((x) => x.id !== f.id), f];
    const ansysGrid = {
      ...s.ansysGrid,
      activeId: f.id,
      // Open on the full data range; the tab immediately narrows it to the
      // robust percentile window once stats come back.
      clampMin: f.scalarMin,
      clampMax: f.scalarMax,
      // The export carries its own body. Leaving the generated scaffold drawn
      // as well puts two solids from two frames in one scene, and they
      // interpenetrate — see `showGeometry`.
      showGeometry: false,
    };
    return {
      ansysFields,
      ansysGrid,
      // Remembered by path, not by id: the id is a handle into the Rust
      // registry and means nothing after a restart.
      structures: withAnsys(s, {
        grid: ansysGrid,
        fieldPaths: Array.from(new Set([...(activeAnsys(s)?.fieldPaths ?? []), f.path])),
        activePath: f.path,
      }),
      projectDirty: true,
    };
  }),
  removeAnsysField: (id) => set((s) => {
    const gone = s.ansysFields.find((f) => f.id === id);
    const fields = s.ansysFields.filter((f) => f.id !== id);
    const nextActive = s.ansysGrid.activeId === id ? (fields[0]?.id ?? null) : s.ansysGrid.activeId;
    const ansysGrid = { ...s.ansysGrid, activeId: nextActive };
    const keep = activeAnsys(s);
    return {
      ansysFields: fields,
      ansysGrid,
      structures: withAnsys(s, {
        grid: ansysGrid,
        fieldPaths: (keep?.fieldPaths ?? []).filter((p) => p !== gone?.path),
        activePath: fields.find((f) => f.id === nextActive)?.path ?? null,
      }),
      projectDirty: true,
    };
  }),
  resetAnsysGrid: () => set((s) => {
    // The folder survives: it is where this structure's exports live, and
    // unloading the fields is not a statement about the folder.
    const ansysGrid = { ...DEFAULT_ANSYS_GRID, folder: s.ansysGrid.folder };
    return {
      ansysFields: [],
      ansysGrid,
      ansysGlyphScale: null,
      structures: withAnsys(s, {
        grid: ansysGrid,
        fieldPaths: [],
        activePath: null,
        stepPath: null,
      }),
      projectDirty: true,
    };
  }),
  ansysGlyphScale: null,
  setAnsysGlyphScale: (s) => set({ ansysGlyphScale: s }),
  setAnsysStep: (path, scale = 1) => set((s) => ({
    structures: withAnsys(s, { stepPath: path, stepScale: scale }),
    projectDirty: true,
  })),

  femFigure: { ...DEFAULT_FEM_FIGURE },
  setFemFigure: (patch) => set((s) => {
    const femFigure = { ...s.femFigure, ...patch };
    return { femFigure, structures: withAnsys(s, { figure: femFigure }), projectDirty: true };
  }),

  figCad: { assembly: null, untrimmed: null },
  setFigCad: (patch) => set((s) => ({ figCad: { ...s.figCad, ...patch } })),

  customTexVersion:     0,
  bumpCustomTexVersion: () => set((s) => ({ customTexVersion: s.customTexVersion + 1 })),
}));

// ── The model's parameters ──────────────────────────────────────────────────
//
// What the part on screen was built from, with the current FEM settings
// (electrodes, trim). Everything that draws, measures, simulates or exports
// the part reads this; only the Build tab's form reads the draft `scaffold`.
// Memoised, and kept identical while only unbuilt draft values change, so a
// slider drag does not rebuild the scene.
let lastModelIn: { scaffold: PShapeScaffoldParams; built: PShapeScaffoldParams | null } | null = null;
let lastModelOut: PShapeScaffoldParams | null = null;

export function selectModelScaffold(s: Pick<AppState, "scaffold" | "built">): PShapeScaffoldParams {
  if (lastModelIn && lastModelOut && lastModelIn.scaffold === s.scaffold && lastModelIn.built === s.built) return lastModelOut;
  const next = modelParams(s.scaffold, s.built);
  const same = lastModelOut && (Object.keys(next) as (keyof PShapeScaffoldParams)[])
    .every((k) => next[k] === lastModelOut![k]) && Object.keys(lastModelOut).length === Object.keys(next).length;
  lastModelIn = { scaffold: s.scaffold, built: s.built };
  if (!same) lastModelOut = next;
  return lastModelOut!;
}

/** The parameters of a stored structure's model (see `selectModelScaffold`). */
export function structureModelParams(st: Structure): PShapeScaffoldParams {
  return modelParams(st.scaffold, st.built ?? null);
}
