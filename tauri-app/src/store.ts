// Global app state via Zustand — small surface, no boilerplate, lives
// outside React's tree so 3D viewport updates don't trigger card re-renders.

import { create } from "zustand";
import {
  type Tab, type Theme, type ParseResult, type PShapeScaffoldParams,
  type MaterialState, type TubeState, type TransformState,
  type BrepFilletState, type SectionType, type RenderState, type RenderStats,
  type SimState, type SubstrateState, type MaterialPreset,
  SCAFFOLD_DEFAULTS, DEFAULT_MATERIAL, DEFAULT_TUBE, DEFAULT_TRANSFORM,
  DEFAULT_BREP_FILLET, DEFAULT_RENDER, DEFAULT_RENDER_STATS, DEFAULT_SIM,
  DEFAULT_SUBSTRATE, SECTION_TYPES, SECTION_TYPE_BY_INDEX,
} from "@/lib/types";

interface AppState {
  // UI
  tab:     Tab;
  theme:   Theme;
  setTab:    (t: Tab) => void;
  setTheme:  (t: Theme) => void;
  toggleTheme: () => void;

  // File
  fileName: string | null;
  parsed:   ParseResult | null;
  setLoaded: (name: string, parsed: ParseResult) => void;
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

  // Transform
  transform: TransformState;
  setTransform:   (t: Partial<TransformState>) => void;
  resetTransform: () => void;

  // B-Rep fillet (for export tab)
  brepFillet:    BrepFilletState;
  setBrepFillet: (f: Partial<BrepFilletState>) => void;

  // Print simulation
  sim: SimState;
  setSim:   (s: Partial<SimState>) => void;
  resetSim: () => void;

  // Scaffold params
  scaffold:    PShapeScaffoldParams;
  setScaffold: (p: Partial<PShapeScaffoldParams>) => void;
  resetScaffold: () => void;

  // Substrate / print-plate
  substrate:      SubstrateState;
  setSubstrate:   (s: Partial<SubstrateState>) => void;
  resetSubstrate: () => void;

  // User-saved material presets (built-ins live in MaterialTab constants)
  userPresets:      MaterialPreset[];
  addUserPreset:    (name: string, material: MaterialState) => void;
  updateUserPreset: (id: string, material: MaterialState) => void;
  deleteUserPreset: (id: string) => void;

  // Incremented when a custom height-map texture is uploaded, so the live
  // preview ball in the Inspector knows to re-render.
  customTexVersion:      number;
  bumpCustomTexVersion:  () => void;
}

// Read initial theme from <html class> so SSR / pre-paint matches
const initialTheme: Theme =
  document.documentElement.classList.contains("dark") ? "dark" : "light";

export const useApp = create<AppState>((set) => ({
  tab:   "file",
  theme: initialTheme,
  setTab:   (tab)   => set({ tab }),
  setTheme: (theme) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    set({ theme });
  },
  toggleTheme: () => set((s) => {
    const next: Theme = s.theme === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("dark", next === "dark");
    return { theme: next };
  }),

  fileName: null,
  parsed:   null,
  // Setting a new file also resets the visible layer range to the full extent.
  setLoaded: (fileName, parsed) => set({
    fileName, parsed,
    layerMin: 0,
    layerMax: Math.max(0, parsed.layer_count - 1),
    transform: DEFAULT_TRANSFORM,
  }),
  clearLoaded: () => set({ fileName: null, parsed: null, layerMin: 0, layerMax: 0 }),

  showGrid:    true,
  showTravel:  false,
  brepPreview: false,
  setShowGrid:    (v) => set({ showGrid:    v }),
  setShowTravel:  (v) => set({ showTravel:  v }),
  setBrepPreview: (v) => set({ brepPreview: v }),

  material: DEFAULT_MATERIAL,
  setMaterial: (m) => set((s) => ({ material: { ...s.material, ...m } })),

  render: DEFAULT_RENDER,
  renderStats: DEFAULT_RENDER_STATS,
  setRender: (r) => set((s) => ({ render: { ...s.render, ...r } })),
  setRenderStats: (renderStats) => set({ renderStats }),

  layerMin: 0,
  layerMax: 0,
  setLayerMin: (v) => set({ layerMin: v }),
  setLayerMax: (v) => set({ layerMax: v }),

  sectionVisible: Object.fromEntries(
    SECTION_TYPE_BY_INDEX.map((s) => [s, true]),
  ) as Record<SectionType, boolean>,
  toggleSection: (sec) => set((s) => ({
    sectionVisible: { ...s.sectionVisible, [sec]: !s.sectionVisible[sec] },
  })),
  setAllSections: (visible) => set({
    sectionVisible: Object.fromEntries(
      SECTION_TYPES.map((s) => [s, visible]),
    ) as Record<SectionType, boolean>,
  }),
  invertSections: () => set((s) => ({
    sectionVisible: Object.fromEntries(
      SECTION_TYPES.map((sec) => [sec, !s.sectionVisible[sec]]),
    ) as Record<SectionType, boolean>,
  })),

  tube: DEFAULT_TUBE,
  setTube: (t) => set((s) => ({ tube: { ...s.tube, ...t } })),

  transform:    DEFAULT_TRANSFORM,
  setTransform: (t) => set((s) => ({ transform: { ...s.transform, ...t } })),
  resetTransform: () => set({ transform: DEFAULT_TRANSFORM }),

  brepFillet:    DEFAULT_BREP_FILLET,
  setBrepFillet: (f) => set((s) => ({ brepFillet: { ...s.brepFillet, ...f } })),

  sim: DEFAULT_SIM,
  setSim:   (s) => set((st) => ({ sim: { ...st.sim, ...s } })),
  resetSim: ()  => set({ sim: DEFAULT_SIM }),

  scaffold:    SCAFFOLD_DEFAULTS,
  setScaffold: (p) => set((s) => ({ scaffold: { ...s.scaffold, ...p } })),
  resetScaffold: () => set({ scaffold: SCAFFOLD_DEFAULTS }),

  substrate:      DEFAULT_SUBSTRATE,
  setSubstrate:   (s) => set((st) => ({ substrate: { ...st.substrate, ...s } })),
  resetSubstrate: () => set({ substrate: DEFAULT_SUBSTRATE }),

  userPresets: [],
  addUserPreset: (name, material) => set((s) => ({
    userPresets: [
      ...s.userPresets,
      { id: `user-${Date.now()}`, name, isBuiltIn: false, material },
    ],
  })),
  updateUserPreset: (id, material) => set((s) => ({
    userPresets: s.userPresets.map((p) =>
      p.id === id ? { ...p, material } : p
    ),
  })),
  deleteUserPreset: (id) => set((s) => ({
    userPresets: s.userPresets.filter((p) => p.id !== id),
  })),

  customTexVersion:     0,
  bumpCustomTexVersion: () => set((s) => ({ customTexVersion: s.customTexVersion + 1 })),
}));
