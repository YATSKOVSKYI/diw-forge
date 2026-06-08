import { useEffect, useMemo, useRef, useState } from "react";
import { save, open } from "@tauri-apps/plugin-dialog";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sectionVisibilityMask, type FemLegendEntry } from "@/lib/types";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import {
  buildFemOverlay,
  buildPotentialMesh,
  DEFAULT_VIZ_OPTIONS,
  type FemVizOptions,
} from "@/lib/femViz";
import {
  Play,
  Boxes,
  RotateCcw,
  Download,
  Cpu,
  Loader2,
  Zap,
  CircleCheck,
  CircleAlert,
  FolderOpen,
} from "lucide-react";
import {
  femGenerateMesh,
  femRunSimulation,
  femCancelSimulation,
  femExportResults,
  femGetVisualizationData,
  femUpdateCutPlane,
  femComputeStreamlines,
  femSampleField,
  femMeshGeometry,
  femImportCache,
  femExportCache,
  defaultSimulationInput,
  type SimulationInput,
  type FemResultSummary,
  type MeshInfo,
  type CurrentAxis,
  type EffectiveLengthMode,
  type CrossSectionMode,
  type FemGeometryOptions,
  type VisualizationPayload,
  type MeshGeometry,
  femImportStepFile,
  femRunBrepSimulation,
} from "@/lib/fem";

// ── Small inline numeric field (sci-notation friendly, unlike a slider) ─────────

function NumField({
  label,
  unit,
  value,
  onChange,
  step = "any",
}: {
  label: string;
  unit?: string;
  value: number;
  onChange: (v: number) => void;
  step?: string | number;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          step={step}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const v = parseFloat(e.target.value);
            if (Number.isFinite(v)) onChange(v);
          }}
          className="w-24 h-7 px-2 text-right text-[12px] font-mono rounded-md border border-border/50 bg-muted/10 focus:outline-none focus:ring-1 focus:ring-primary/40"
        />
        {unit && <span className="text-[10px] text-muted-foreground/70 w-8">{unit}</span>}
      </span>
    </label>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="space-y-1.5">
      <span className="text-[11px] text-muted-foreground leading-none">{label}</span>
      <div
        className="grid gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10"
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((o) => {
          const active = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              onClick={() => onChange(o.value)}
              className={cn(
                "py-1 px-1.5 text-[10px] font-semibold rounded-md transition-all text-center focus:outline-none",
                active
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
              )}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ResultRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between font-mono text-[10px]">
      <span className="text-muted-foreground">{k}</span>
      <span className="text-foreground/90">{v}</span>
    </div>
  );
}

// Engineering format with SI-ish suffix for readability.
function eng(v: number, unit: string, digits = 4): string {
  if (!Number.isFinite(v)) return "∞";
  const abs = Math.abs(v);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e5)) return `${v.toExponential(digits - 1)} ${unit}`;
  return `${v.toPrecision(digits)} ${unit}`;
}

function MeshQualitySection({ mesh }: { mesh: MeshInfo }) {
  if (mesh.quality_avg == null || mesh.quality_min == null) return null;

  const avg = mesh.quality_avg;
  const min = mesh.quality_min;

  // Determine status rating and colors (similar to ANSYS)
  let rating = "Poor";
  let colorClass = "text-red-400 bg-red-400/10 border-red-500/20";
  let progressColor = "bg-red-500";

  if (avg >= 0.75) {
    rating = "Excellent";
    colorClass = "text-emerald-400 bg-emerald-400/10 border-emerald-500/20";
    progressColor = "bg-emerald-500";
  } else if (avg >= 0.50) {
    rating = "Good";
    colorClass = "text-green-400 bg-green-400/10 border-green-500/20";
    progressColor = "bg-green-500";
  } else if (avg >= 0.30) {
    rating = "Fair";
    colorClass = "text-amber-400 bg-amber-400/10 border-amber-500/20";
    progressColor = "bg-amber-500";
  }

  const showWarning = min < 0.25;

  return (
    <div className="rounded-lg border border-border/30 bg-muted/5 p-3 space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80 flex items-center gap-1.5">
          <Boxes className="w-3.5 h-3.5 text-primary" /> Mesh Quality Report
        </div>
        <span className={cn("text-[9px] px-1.5 py-0.5 rounded-full font-semibold border", colorClass)}>
          {rating}
        </span>
      </div>

      <div className="space-y-2">
        <div className="space-y-1">
          <div className="flex justify-between text-[10px] font-mono">
            <span className="text-muted-foreground">Average Element Quality</span>
            <span className="text-foreground/90 font-semibold">{(avg * 100).toFixed(1)}% ({avg.toFixed(3)})</span>
          </div>
          <div className="h-1.5 w-full bg-secondary/30 rounded-full overflow-hidden">
            <div className={cn("h-full rounded-full transition-all duration-500", progressColor)} style={{ width: `${avg * 100}%` }} />
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex justify-between text-[10px] font-mono">
            <span className="text-muted-foreground">Worst Element Quality (Min)</span>
            <span className={cn("font-semibold", min < 0.25 ? "text-amber-400" : "text-foreground/90")}>
              {(min * 100).toFixed(1)}% ({min.toFixed(3)})
            </span>
          </div>
          <div className="h-1.5 w-full bg-secondary/30 rounded-full overflow-hidden">
            <div 
              className={cn("h-full rounded-full transition-all duration-500", min < 0.25 ? "bg-amber-400" : "bg-primary")} 
              style={{ width: `${min * 100}%` }} 
            />
          </div>
        </div>
      </div>

      {showWarning && (
        <div className="rounded-md border border-amber-500/20 bg-amber-500/5 p-2 space-y-1.5">
          <div className="flex items-center gap-1.5 text-amber-400 font-semibold text-[10px]">
            <CircleAlert className="w-3.5 h-3.5 shrink-0" /> Actionable Recommendations
          </div>
          <ul className="list-disc pl-3.5 text-[9px] text-muted-foreground/90 space-y-1 leading-relaxed">
            <li>
              <strong>Finer Resolution</strong>: Reduce <i>Mesh resolution</i> to at most 1/3 or 1/4 of the filament diameter (e.g. <b>{(mesh.element_size * 0.75).toFixed(2)} mm</b> or lower) to resolve rounded segment caps.
            </li>
            <li>
              <strong>Avoid Thin Angles</strong>: Conformal marching tetrahedra are sensitive to near-boundary voxels. Finer meshes lead to better geometric mapping and higher minimum angles.
            </li>
            <li>
              <strong>Check Geometry</strong>: If layers are just barely touching, it creates highly distorted boundary tetrahedra. Ensure a solid layer overlap.
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}

// ── Main ────────────────────────────────────────────────────────────────────────

export function FemSimulation() {
  const parsed = useApp((s) => s.parsed);
  const scaffold = useApp((s) => s.scaffold);
  const material = useApp((s) => s.material);
  const secVis = useApp((s) => s.sectionVisible);
  const layerMin = useApp((s) => s.layerMin);
  const layerMax = useApp((s) => s.layerMax);
  const activeId = useApp((s) => s.activeId);
  const femCache = useApp(
    (s) => s.structures.find((st) => st.id === s.activeId)?.femCache ?? null,
  );
  const setFemCache = useApp((s) => s.setFemCache);
  const setFemSettings = useApp((s) => s.setFemSettings);
  const setFemLegend = useApp((s) => s.setFemLegend);
  const setFemProgress = useApp((s) => s.setFemProgress);
  const femProgress = useApp((s) => s.femProgress);

  // B-Rep CAD simulation state
  const femMode = useApp((s) => s.femMode);
  const setFemMode = useApp((s) => s.setFemMode);
  const femStepPath = useApp((s) => s.femStepPath);
  const setFemStepPath = useApp((s) => s.setFemStepPath);
  const setFemStepFaces = useApp((s) => s.setFemStepFaces);
  const femSourceFaces = useApp((s) => s.femSourceFaces);
  const setFemSourceFaces = useApp((s) => s.setFemSourceFaces);
  const femSinkFaces = useApp((s) => s.femSinkFaces);
  const setFemSinkFaces = useApp((s) => s.setFemSinkFaces);
  const femTargetElementSize = useApp((s) => s.femTargetElementSize);
  const setFemTargetElementSize = useApp((s) => s.setFemTargetElementSize);
  const femSigma = useApp((s) => s.femSigma);
  const setFemSigma = useApp((s) => s.setFemSigma);
  const femMeshType = useApp((s) => s.femMeshType);
  const setFemMeshType = useApp((s) => s.setFemMeshType);

  const [input, setInput] = useState<SimulationInput>(() => {
    const base = defaultSimulationInput(scaffold.filament_diameter);
    return { ...base, sigma_scaffold: material.conductivity ?? base.sigma_scaffold };
  });
  // Keep filament diameter in sync with the scaffold so the conductive domain
  // matches the printed geometry.
  useEffect(() => {
    setInput((p) => ({ ...p, filament_diameter: scaffold.filament_diameter }));
  }, [scaffold.filament_diameter]);
  // The scaffold material is the source of truth for σ — sync it in (the field
  // remains editable here for quick what-if sweeps).
  useEffect(() => {
    if (material.conductivity != null) {
      setInput((p) => ({ ...p, sigma_scaffold: material.conductivity as number }));
    }
  }, [material.conductivity]);

  const [mesh, setMesh] = useState<MeshInfo | null>(null);
  const [result, setResult] = useState<FemResultSummary | null>(null);
  const [busy, setBusy] = useState<null | "mesh" | "solve">(null);
  const [error, setError] = useState<string | null>(null);

  // Reset local busy state if progress overlay is dismissed or stopped
  useEffect(() => {
    if (!femProgress.active && busy !== null) {
      setBusy(null);
    }
  }, [femProgress.active, busy]);

  // ── Visualization state ──────────────────────────────────────────────────
  const [viz, setViz] = useState<VisualizationPayload | null>(null);
  const [meshGeom, setMeshGeom] = useState<MeshGeometry | null>(null);
  const [vizOpts, setVizOpts] = useState<FemVizOptions>(DEFAULT_VIZ_OPTIONS);
  const [cut, setCut] = useState({
    enabled: false,
    axis: "x" as CurrentAxis,
    position: 0,
    invert: false,
    bothHalves: false,
    showScalar: true,
    showVectors: true,
  });
  const [display, setDisplay] = useState({ scaffoldOpacity: 1, electrodeOpacity: 1 });
  const [meshLoadedKey, setMeshLoadedKey] = useState(0);

  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    const handleMeshChanged = () => {
      setMeshLoadedKey((prev) => prev + 1);
    };
    scene.addMeshListener(handleMeshChanged);
    // Trigger immediately if already loaded
    if (scene.getModelGeometry()) {
      handleMeshChanged();
    }
    return () => {
      scene.removeMeshListener(handleMeshChanged);
    };
  }, []);

  const patchViz = (p: Partial<FemVizOptions>) => setVizOpts((s) => ({ ...s, ...p }));
  const patchCut = (p: Partial<typeof cut>) => setCut((s) => ({ ...s, ...p }));
  const patchDisplay = (p: Partial<typeof display>) => setDisplay((s) => ({ ...s, ...p }));

  // Apply scaffold / electrode opacity to the live scene.
  useEffect(() => {
    const s = sceneRef.get();
    s?.setModelOpacity(display.scaffoldOpacity);
    s?.setElectrodeOpacity(display.electrodeOpacity);
  }, [display]);
  // Restore full opacity when leaving the tab.
  useEffect(
    () => () => {
      const s = sceneRef.get();
      s?.setModelOpacity(1);
      s?.setElectrodeOpacity(1);
    },
    [],
  );

  const patch = (p: Partial<SimulationInput>) => setInput((s) => ({ ...s, ...p }));

  const geometry: FemGeometryOptions = useMemo(
    () => ({
      section_visible: sectionVisibilityMask(secVis),
      layer_min: layerMin,
      layer_max: layerMax,
      trim_enabled: scaffold.trim_enabled && scaffold.trim_applied,
      trim_offset: scaffold.applied_trim_offset ?? scaffold.trim_offset,
      trim_side: scaffold.trim_side,
      structure_width: scaffold.structure_width,
      structure_length: scaffold.structure_length,
      line_path_radius: scaffold.line_path_radius,
    }),
    [secVis, layerMin, layerMax, scaffold],
  );

  // Restore a persisted simulation when the active structure changes (or on
  // first mount).  Re-imports the cached field into the Rust registry so all the
  // visualization works again — without re-meshing or re-solving.
  const lastActive = useRef<string | null>(null);
  // JSON of the settings last written to the store — lets the live-sync effect
  // distinguish a genuine user change from the values we just restored, so
  // loading a project never spuriously marks it dirty.
  const lastWritten = useRef<string | null>(null);
  const firstSync = useRef(true);
  useEffect(() => {
    if (lastActive.current === activeId) return; // ignore our own femCache writes
    lastActive.current = activeId;

    // Reset the panel for the newly-active structure.
    setResult(null);
    setViz(null);
    setMesh(null);
    setMeshGeom(null);
    const scene = sceneRef.get();
    scene?.clearFemOverlay();
    scene?.setFemClip(null);

    // Restore the saved panel settings (always, even if never solved).  MERGE
    // over the current defaults so a cache saved by an older build (missing
    // newer fields) can never leave a control with an `undefined` value — that
    // used to crash the Slider (`undefined.toFixed`) → white screen.
    if (femCache) {
      const mergedInput = femCache.input
        ? { ...defaultSimulationInput(scaffold.filament_diameter), ...(femCache.input as object) } as SimulationInput
        : null;
      const mergedViz = femCache.vizOpts
        ? { ...DEFAULT_VIZ_OPTIONS, ...(femCache.vizOpts as object) } as FemVizOptions
        : null;
      const mergedDisplay = femCache.display
        ? { ...display, ...(femCache.display as object) }
        : null;
      const mergedCut = femCache.cut ? { ...cut, ...(femCache.cut as object) } : null;
      if (mergedInput) setInput(mergedInput);
      if (mergedViz) setVizOpts(mergedViz);
      if (mergedDisplay) setDisplay(mergedDisplay);
      if (mergedCut) setCut(mergedCut);
      // Mark these as "already persisted" so the sync effect stays quiet.
      lastWritten.current = JSON.stringify({
        input: mergedInput ?? input,
        vizOpts: mergedViz ?? vizOpts,
        display: mergedDisplay ?? display,
        cut: mergedCut ?? cut,
      });
    }

    let alive = true;
    (async () => {
      // 1. Try to restore visualization directly from the in-memory registry (very common on tab switching)
      if (femCache?.summary) {
        const rId = (femCache.summary as FemResultSummary).result_id;
        try {
          const payload = await femGetVisualizationData(rId);
          if (!alive) return;
          setResult(femCache.summary as FemResultSummary);
          setMesh((femCache.summary as FemResultSummary).mesh);
          setViz(payload);
          try {
            const geo = await femMeshGeometry(rId);
            if (alive) setMeshGeom(geo);
          } catch {
            /* non-fatal */
          }
          return; // Successfully restored from in-memory registry!
        } catch (e) {
          console.log("Result not found in active registry, trying to import cache blob...", e);
        }
      }

      // 2. If it's not in the memory registry, try to import the cache from the saved blob
      if (femCache?.cache) {
        try {
          const summary = await femImportCache(femCache.cache);
          if (!alive) return;
          setResult(summary);
          setMesh(summary.mesh);
          const payload = await femGetVisualizationData(summary.result_id);
          if (alive) setViz(payload);
          try {
            const geo = await femMeshGeometry(summary.result_id);
            if (alive) setMeshGeom(geo);
          } catch {
            /* non-fatal */
          }
        } catch (err) {
          console.error("Cache import failed:", err);
          /* cache incompatible/outdated - fall back to summary only */
          if (alive && femCache.summary) {
            setResult(femCache.summary as FemResultSummary);
            setMesh((femCache.summary as FemResultSummary).mesh);
          }
        }
      } else {
        // No cache blob available, but we have a summary - display it
        if (alive && femCache?.summary) {
          setResult(femCache.summary as FemResultSummary);
          setMesh((femCache.summary as FemResultSummary).mesh);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeId, femCache]);

  // Live-persist FEM tab settings to the project (in-memory only; marks dirty).
  // Disk writes happen on manual save or the autosave interval — never here.
  useEffect(() => {
    const json = JSON.stringify({ input, vizOpts, display, cut });
    if (firstSync.current) {
      firstSync.current = false;
      return; // don't persist on the initial mount render
    }
    if (json === lastWritten.current) return; // unchanged / just restored
    lastWritten.current = json;
    setFemSettings({ input, vizOpts, display, cut });
  }, [input, vizOpts, display, cut, setFemSettings]);

  // Rebuild the 3D overlay whenever the field data, the display options, or the
  // cut-plane settings change.  Cut-plane samples are fetched from the backend
  // (they depend on the solved field), guarded against stale async results.
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    if (!viz || !result) {
      // No solved field yet — still show the generated mesh wireframe if asked.
      try {
        if (meshGeom && vizOpts.showMesh) {
          const { group } = buildFemOverlay(null, null, meshGeom, null, null, vizOpts, false, false);
          scene.setFemOverlay(group);
          scene.setFemFlow(null);
        } else {
          scene.clearFemOverlay();
        }
      } catch (e) {
        console.error("FEM mesh overlay build failed:", e);
        scene.clearFemOverlay();
      }
      return;
    }
    let alive = true;
    (async () => {
      try {
      // Smooth, contour-accurate potential: colour the REAL scaffold geometry
      // by sampling the FEM field at each of its vertices (not the blocky voxel
      // boundary).  Sampling runs in Rust; rendering on the GPU.
      let potentialMesh = null;
      if (vizOpts.showPotential) {
        const scene = sceneRef.get();
        const geom = scene?.getModelGeometry() ?? null;
        const positions = scene?.getModelPositions() ?? null;
        if (geom && positions) {
          try {
            const sampled = await femSampleField(result.result_id, positions);
            if (!alive) return;
            potentialMesh = buildPotentialMesh(
              geom,
              sampled.potential,
              sampled.potential_range,
              vizOpts.potentialOpacity,
            );
          } catch {
            /* result dropped */
          }
        }
      }

      // Streamlines: computed in Rust (confined to the conductive body).
      let streamlines = null;
      if (vizOpts.showStreamlines) {
        try {
          // Estimate the seed-candidate count so the density slider maps to an
          // intuitive number of lines: for source-face seeding the candidates
          // are ~one cross-section of elements; for volume it's all elements.
          const ai = cut.axis === "x" ? 0 : cut.axis === "y" ? 1 : 2;
          const axisIdx = result.mesh.grid_dims[ai] || 1;
          const candidates =
            vizOpts.streamlineSeedMode === "source_face"
              ? Math.max(1, Math.round(result.mesh.element_count / axisIdx))
              : result.mesh.element_count;
          const seedStride = Math.max(1, Math.round(candidates / Math.max(1, vizOpts.streamlineSeeds)));
          streamlines = await femComputeStreamlines(result.result_id, {
            seed_stride: seedStride,
            max_steps: Math.round(vizOpts.streamlineLength),
            step_scale: vizOpts.streamlineStep,
            direction: vizOpts.streamlineDir,
            color_by_potential: false,
            seed_mode: vizOpts.streamlineSeedMode,
            seed_subdiv: Math.round(vizOpts.streamlineSubdiv),
          });
        } catch {
          /* result dropped — skip streamlines */
        }
      }
      // Cut-plane field samples.
      let cutPayload = null;
      if (cut.enabled) {
        try {
          cutPayload = await femUpdateCutPlane(result.result_id, {
            axis: cut.axis,
            position: cut.position,
            thickness: null,
          });
        } catch {
          /* result may have been dropped; fall through with no cut layer */
        }
      }
      if (!alive) return;
      const { group, flow } = buildFemOverlay(
        viz,
        potentialMesh,
        meshGeom,
        streamlines,
        cutPayload,
        vizOpts,
        cut.showScalar,
        cut.showVectors,
      );
      const scene = sceneRef.get();
      scene?.setFemOverlay(group);
      scene?.setFemFlow(vizOpts.streamlineAnimate ? flow : null);
      // Real geometry clipping so the user can see inside the filaments.
      scene?.setFemClip(
        cut.enabled
          ? {
              axis: cut.axis === "x" ? 0 : cut.axis === "y" ? 1 : 2,
              position: cut.position,
              invert: cut.invert,
              bothHalves: cut.bothHalves,
            }
          : null,
      );
      } catch (e) {
        // A visualization builder failing must never blank the app.
        console.error("FEM overlay build failed:", e);
        sceneRef.get()?.clearFemOverlay();
      }
    })();
    return () => {
      alive = false;
    };
  }, [viz, result, vizOpts, cut, meshGeom, meshLoadedKey]);

  // Clear the overlay + clip when the tab unmounts.
  useEffect(
    () => () => {
      const s = sceneRef.get();
      s?.clearFemOverlay();
      s?.setFemClip(null);
      setFemLegend(null);
    },
    [setFemLegend],
  );

  // Maintain the viewport colour-bar legend for the active field layers.
  useEffect(() => {
    if (!result) {
      setFemLegend(null);
      return;
    }
    const entries: FemLegendEntry[] = [];
    if (vizOpts.showPotential || (cut.enabled && cut.showScalar)) {
      entries.push({
        title: "Potential V",
        kind: "rainbow",
        min: result.potential_range[0],
        max: result.potential_range[1],
        unit: "V",
      });
    }
    const jMagBar = (title: string) => ({
      title,
      kind: "rainbow" as const,
      min: result.current_density_range[0],
      max: result.current_density_range[1],
      unit: "A/mm²",
    });
    if (vizOpts.showVectors) {
      if (vizOpts.vectorColorMode === "magnitude") entries.push(jMagBar("Current density |J| (vectors)"));
      else if (vizOpts.vectorColorMode === "direction")
        entries.push({ title: "J direction (vectors)", kind: "direction" });
      else entries.push({ title: "J vectors", kind: "fixed", color: vizOpts.vectorColor });
    }
    if (vizOpts.showStreamlines) {
      if (vizOpts.streamlineColorMode === "fixed")
        entries.push({ title: "Streamlines", kind: "fixed", color: vizOpts.streamlineColor });
      else entries.push(jMagBar("Streamlines |J|"));
    }
    if (cut.enabled && cut.showVectors && !vizOpts.showVectors) {
      entries.push(jMagBar("Cut-plane |J|"));
    }
    setFemLegend(entries);
  }, [result, vizOpts, cut, setFemLegend]);

  async function onImportStep() {
    setError(null);
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: "STEP CAD Model", extensions: ["step", "stp"] }],
      });
      if (!path || typeof path !== "string") return;

      setBusy("mesh");
      setFemProgress({ active: true, stage: "Importing STEP CAD model...", fraction: 0 });
      
      const faces = await femImportStepFile(path);
      setFemStepPath(path);
      setFemStepFaces(faces);
      setFemSourceFaces([]);
      setFemSinkFaces([]);

      const scene = sceneRef.get();
      scene?.setCadRep(faces);
      scene?.setCadSelections([], []);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
      setFemProgress({ active: false });
    }
  }

  async function onGenerateMesh() {
    if (femMode === "brep") {
      onRun();
      return;
    }
    if (!parsed) return;
    setBusy("mesh");
    setError(null);
    setFemProgress({ active: true, stage: "Meshing scaffold", fraction: 0 });
    try {
      const geo = await femGenerateMesh(parsed, input, geometry);
      if (useApp.getState().femCancelTriggered) return;
      setMesh(geo.info);
      setMeshGeom(geo);
    } catch (e) {
      if (useApp.getState().femCancelTriggered) return;
      setError(String(e));
    } finally {
      if (!useApp.getState().femCancelTriggered) {
        setBusy(null);
        setFemProgress({ active: false });
      }
    }
  }

  async function onRun() {
    if (femMode === "brep") {
      if (!femStepPath) {
        setError("Please load a STEP file first.");
        return;
      }
      if (femSourceFaces.length === 0 || femSinkFaces.length === 0) {
        setError("Please select at least one Source face and one Sink face in the viewport.");
        return;
      }
      setBusy("solve");
      setError(null);
      setFemProgress({ active: true, stage: "Solving B-Rep conduction...", fraction: 0 });
      try {
        const res = await femRunBrepSimulation(
          femStepPath,
          femTargetElementSize,
          femSourceFaces,
          femSinkFaces,
          femSigma,
          femMeshType,
        );
        if (useApp.getState().femCancelTriggered) return;
        setResult(res);
        setMesh(res.mesh);

        // Pull the visualization payload for the 3D overlay
        const payload = await femGetVisualizationData(res.result_id);
        setViz(payload);

        // Boundary geometry for the mesh wireframe
        try {
          setMeshGeom(await femMeshGeometry(res.result_id));
        } catch {
          /* non-fatal */
        }

        // Set viz defaults from B-Rep mesh
        const midX = res.mesh.origin[0] + (res.mesh.grid_dims[0] * res.mesh.element_size) / 2;
        const nextVizOpts = { ...vizOpts, elementSize: res.mesh.element_size };
        const nextCut = { ...cut, axis: "x" as CurrentAxis, position: midX };
        setVizOpts(nextVizOpts);
        setCut(nextCut);

        // Persist simulation cache
        let exportedCache = null;
        try {
          exportedCache = await femExportCache(res.result_id);
        } catch (err) {
          console.warn("Failed to export B-Rep simulation cache:", err);
        }
        try {
          setFemCache({
            input: {
              ...input,
              mesh: { ...input.mesh, target_element_size: femTargetElementSize, mesh_type: femMeshType },
              sigma_scaffold: femSigma,
            },
            vizOpts: nextVizOpts,
            display,
            cut: nextCut,
            summary: res,
            cache: exportedCache,
          });
        } catch {
          /* non-fatal */
        }
      } catch (e) {
        if (useApp.getState().femCancelTriggered) return;
        setError(String(e));
      } finally {
        if (!useApp.getState().femCancelTriggered) {
          setBusy(null);
          setFemProgress({ active: false });
        }
      }
      return;
    }

    if (!parsed) return;
    setBusy("solve");
    setError(null);
    setFemProgress({ active: true, stage: "Starting…", fraction: 0 });
    try {
      const res = await femRunSimulation(parsed, input, geometry);
      if (useApp.getState().femCancelTriggered) return;
      setResult(res);
      setMesh(res.mesh);
      // Pull the visualization payload (surface + glyphs) for the 3D overlay.
      const payload = await femGetVisualizationData(res.result_id);
      setViz(payload);
      // Boundary geometry for the "Show mesh" wireframe toggle.
      try {
        setMeshGeom(await femMeshGeometry(res.result_id));
      } catch {
        /* non-fatal */
      }
      // Seed viz defaults from the solved mesh.
      const a = input.current_axis;
      const ai = a === "x" ? 0 : a === "y" ? 1 : 2;
      const mid = res.mesh.origin[ai] + (res.mesh.grid_dims[ai] * res.mesh.element_size) / 2;
      const nextVizOpts = { ...vizOpts, elementSize: res.mesh.element_size };
      const nextCut = { ...cut, axis: a, position: mid };
      setVizOpts(nextVizOpts);
      setCut(nextCut);
      // Persist the solved simulation into the project so it survives reloads
      // without re-meshing/re-solving.
      let exportedCache = null;
      try {
        exportedCache = await femExportCache(res.result_id);
      } catch (err) {
        console.warn("Failed to export simulation cache:", err);
      }
      try {
        setFemCache({
          input,
          vizOpts: nextVizOpts,
          display,
          cut: nextCut,
          summary: res,
          cache: exportedCache,
        });
      } catch {
        /* non-fatal: results still usable this session */
      }
    } catch (e) {
      if (useApp.getState().femCancelTriggered) return;
      setError(String(e));
    } finally {
      if (!useApp.getState().femCancelTriggered) {
        setBusy(null);
        setFemProgress({ active: false });
      }
    }
  }

  async function onReset() {
    if (result) {
      try {
        await femCancelSimulation(result.result_id);
      } catch {
        /* ignore */
      }
    }
    setResult(null);
    setMesh(null);
    setViz(null);
    setMeshGeom(null);
    setError(null);
    setFemCache(null); // drop the persisted cache for this structure
    setFemLegend(null);
    setFemSourceFaces([]);
    setFemSinkFaces([]);
    const s = sceneRef.get();
    s?.clearFemOverlay();
    s?.setFemClip(null);
    s?.setCadSelections([], []);
  }

  async function onExport(format: "json" | "csv") {
    if (!result) return;
    const path = await save({
      defaultPath: `fem_result.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (!path) return;
    try {
      await femExportResults(result.result_id, format, path);
    } catch (e) {
      setError(String(e));
    }
  }

  const noGeometry = !parsed;

  return (
    <>
      <Section title="DC conduction simulation">
        <Segmented<'scaffold' | 'brep'>
          label="Simulation Domain"
          value={femMode}
          onChange={(v) => {
            setFemMode(v);
            sceneRef.get()?.setFemMode(v);
          }}
          options={[
            { value: "scaffold", label: "G-code Scaffold" },
            { value: "brep", label: "CAD B-Rep STEP" },
          ]}
        />

        {femMode === "scaffold" ? (
          <>
            {noGeometry && (
              <div className="rounded-lg border border-dashed border-border/60 bg-muted/5 p-3 text-center text-[10px] text-muted-foreground mt-2">
                Load or generate a scaffold first — the FEM domain is built from the
                printed filament geometry.
              </div>
            )}

            <div className="mt-2">
              <Switch
                label="Enable FEM simulation"
                hint="Steady-state div(σ·∇V)=0 with ideal electrode contacts"
                checked={input.enabled}
                onChange={(v) => patch({ enabled: v })}
              />
            </div>

            {input.enabled && (
              <div className="space-y-3 pt-1">
                <Segmented<"voltage" | "current">
                  label="Drive (input excitation)"
                  value={input.input_mode}
                  onChange={(v) => patch({ input_mode: v })}
                  options={[
                    { value: "voltage", label: "Voltage (V)" },
                    { value: "current", label: "Current (A)" },
                  ]}
                />
                {input.input_mode === "voltage" ? (
                  <NumField
                    label="Input voltage ΔV (V_in)"
                    unit="V"
                    value={input.voltage}
                    onChange={(v) => patch({ voltage: v })}
                  />
                ) : (
                  <NumField
                    label="Input current I"
                    unit="A"
                    value={input.input_current}
                    onChange={(v) => patch({ input_current: v })}
                  />
                )}
                <NumField
                  label="Scaffold conductivity σ (material)"
                  unit="S/mm"
                  value={input.sigma_scaffold}
                  onChange={(v) => patch({ sigma_scaffold: v })}
                />
                {input.electrode_mode === "solid_silver" && (
                  <NumField
                    label="Silver conductivity σ_Ag"
                    unit="S/mm"
                    value={input.sigma_silver}
                    onChange={(v) => patch({ sigma_silver: v })}
                  />
                )}

                <Segmented<"dirichlet_contact" | "solid_silver">
                  label="Electrode mode"
                  value={input.electrode_mode}
                  onChange={(v) => patch({ electrode_mode: v })}
                  options={[
                    { value: "dirichlet_contact", label: "Dirichlet contact" },
                    { value: "solid_silver", label: "Solid silver" },
                  ]}
                />

                <Segmented<CurrentAxis>
                  label="Current axis"
                  value={input.current_axis}
                  onChange={(v) => patch({ current_axis: v })}
                  options={[
                    { value: "x", label: "X" },
                    { value: "y", label: "Y" },
                    { value: "z", label: "Z" },
                  ]}
                />

                {(() => {
                  const a = input.current_axis;
                  const minLabel = a === "x" ? "Left (−X)" : a === "y" ? "Front (−Y)" : "Bottom (−Z)";
                  const maxLabel = a === "x" ? "Right (+X)" : a === "y" ? "Back (+Y)" : "Top (+Z)";
                  const driveWord = input.input_mode === "current" ? "current" : "voltage";
                  return (
                    <div className="space-y-1.5">
                      <Segmented<"min" | "max">
                        label="Source electrode (drive)"
                        value={input.source_at_max ? "max" : "min"}
                        onChange={(v) => patch({ source_at_max: v === "max" })}
                        options={[
                          { value: "min", label: minLabel },
                          { value: "max", label: maxLabel },
                        ]}
                      />
                      <p className="text-[9px] text-muted-foreground/70 leading-normal">
                        {`${input.source_at_max ? maxLabel : minLabel} electrode applies the ${driveWord}; ${
                          input.source_at_max ? minLabel : maxLabel
                        } is ground (0 V). Current flows between them along ${a.toUpperCase()}.`}
                      </p>
                    </div>
                  );
                })()}

                {/* Effective length */}
                <Segmented<EffectiveLengthMode["mode"]>
                  label="Effective length L_eff"
                  value={input.effective_length.mode}
                  onChange={(m) =>
                    patch({
                      effective_length:
                        m === "user_defined"
                          ? { mode: "user_defined", value: result?.effective_length ?? mesh?.element_size ?? 1 }
                          : ({ mode: m } as EffectiveLengthMode),
                    })
                  }
                  options={[
                    { value: "full", label: "Full" },
                    { value: "auto_trimmed", label: "Trimmed" },
                    { value: "user_defined", label: "Custom" },
                  ]}
                />
                {input.effective_length.mode === "user_defined" && (
                  <NumField
                    label="L_eff value"
                    unit="mm"
                    value={input.effective_length.value}
                    onChange={(v) => patch({ effective_length: { mode: "user_defined", value: v } })}
                  />
                )}

                {/* Cross-section */}
                <Segmented<CrossSectionMode["mode"]>
                  label="Cross-section A_eff"
                  value={input.cross_section.mode}
                  onChange={(m) =>
                    patch({
                      cross_section:
                        m === "user_defined"
                          ? { mode: "user_defined", value: result?.effective_area ?? 1 }
                          : ({ mode: m } as CrossSectionMode),
                    })
                  }
                  options={[
                    { value: "bounding_box", label: "Bbox" },
                    { value: "conductive", label: "Conductive" },
                    { value: "user_defined", label: "Custom" },
                  ]}
                />
                {input.cross_section.mode === "user_defined" && (
                  <NumField
                    label="A_eff value"
                    unit="mm²"
                    value={input.cross_section.value}
                    onChange={(v) => patch({ cross_section: { mode: "user_defined", value: v } })}
                  />
                )}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-3 pt-2">
            <div className="space-y-1.5">
              <span className="text-[11px] text-muted-foreground leading-none">CAD Geometry Model</span>
              <Button
                variant="outline"
                size="md"
                full
                onClick={onImportStep}
                disabled={busy !== null}
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {femStepPath ? "Change STEP file..." : "Import STEP file..."}
              </Button>
              {femStepPath && (
                <div className="text-[10px] text-muted-foreground/85 font-mono break-all p-2 rounded bg-muted/5 border border-border/30">
                  {femStepPath.split(/[\\/]/).pop()}
                </div>
              )}
            </div>

            <NumField
              label="Scaffold conductivity σ"
              unit="S/mm"
              value={femSigma}
              onChange={setFemSigma}
            />

            <Segmented<"voxel" | "tetrahedral">
              label="Mesh type"
              value={femMeshType}
              onChange={setFemMeshType}
              options={[
                { value: "voxel", label: "Voxel (hex)" },
                { value: "tetrahedral", label: "Tetrahedral" },
              ]}
            />
            <p className="text-[9px] text-muted-foreground/70 leading-normal">
              {femMeshType === "tetrahedral"
                ? "Conformal tetrahedral mesh (marching-tets) following the CAD boundary surfaces. Accurate but heavier to build."
                : "Structured voxel/hex mesh — fast to build, blocky surface."}
            </p>

            <NumField
              label={femMeshType === "voxel" ? "Target voxel size" : "Mesh resolution (element size)"}
              unit="mm"
              value={femTargetElementSize}
              step={0.05}
              onChange={setFemTargetElementSize}
            />

            <div className="space-y-2 rounded-lg border border-border/30 bg-muted/5 p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-primary" /> Boundary Conditions
              </div>
              
              <div className="flex justify-between items-center text-[11px]">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#ff3366]" />
                  Source Electrodes (V+)
                </span>
                <span className="font-mono font-semibold text-red-400">
                  {femSourceFaces.length} faces selected
                </span>
              </div>

              <div className="flex justify-between items-center text-[11px]">
                <span className="text-muted-foreground flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#33aaff]" />
                  Sink Electrodes (GND)
                </span>
                <span className="font-mono font-semibold text-sky-400">
                  {femSinkFaces.length} faces selected
                </span>
              </div>

              <p className="text-[9px] text-muted-foreground/70 leading-normal pt-1 border-t border-border/30">
                Click on individual faces of the CAD model in the 3D viewport to label them as Source electrodes or Sink electrodes.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1">
              <Button
                variant="primary"
                size="md"
                className="col-span-2 font-semibold"
                disabled={!femStepPath || femSourceFaces.length === 0 || femSinkFaces.length === 0 || busy !== null}
                onClick={onRun}
              >
                {busy === "solve" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                Run B-Rep simulation
              </Button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={onReset}>
                <RotateCcw className="w-3 h-3" /> Reset
              </Button>
              <Button variant="ghost" size="sm" disabled={!result} onClick={() => onExport("csv")}>
                <Download className="w-3 h-3" /> CSV
              </Button>
              <Button variant="ghost" size="sm" disabled={!result} onClick={() => onExport("json")}>
                <Download className="w-3 h-3" /> JSON
              </Button>
            </div>

            {mesh && !result && (
              <div className="space-y-2.5">
                <div className="rounded-lg border border-border/30 bg-muted/5 p-2 space-y-1">
                  <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                    Mesh preview
                  </div>
                  <ResultRow k="Nodes" v={mesh.node_count.toLocaleString()} />
                  <ResultRow k="Elements" v={mesh.element_count.toLocaleString()} />
                  <ResultRow k="Boundary faces" v={mesh.boundary_face_count.toLocaleString()} />
                  <ResultRow k="Element size" v={`${mesh.element_size.toFixed(3)} mm`} />
                  <ResultRow
                    k="Grid"
                    v={`${mesh.grid_dims[0]}×${mesh.grid_dims[1]}×${mesh.grid_dims[2]}`}
                  />
                </div>
                <MeshQualitySection mesh={mesh} />
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
                <CircleAlert className="w-3.5 h-3.5 text-destructive shrink-0 mt-0.5" />
                <p className="text-[10px] text-muted-foreground font-mono break-all">{error}</p>
              </div>
            )}
          </div>
        )}
      </Section>

      {femMode === "scaffold" && input.enabled && (
        <Section title="Mesh & solver">
          <Segmented<"voxel" | "tetrahedral">
            label="Mesh type"
            value={input.mesh.mesh_type}
            onChange={(v) => patch({ mesh: { ...input.mesh, mesh_type: v } })}
            options={[
              { value: "voxel", label: "Voxel (hex)" },
              { value: "tetrahedral", label: "Tetrahedral" },
            ]}
          />
          <p className="text-[9px] text-muted-foreground/70 leading-normal">
            {input.mesh.mesh_type === "tetrahedral"
              ? "Conformal tetrahedral mesh (marching-tets) following the filament surfaces — like professional FEM. Accurate but heavier to build."
              : "Structured voxel/hex mesh — fast to build, blocky surface."}
          </p>
          <NumField
            label="Mesh resolution (element size)"
            unit="mm"
            value={input.mesh.target_element_size}
            step={0.01}
            onChange={(v) => patch({ mesh: { ...input.mesh, target_element_size: v } })}
          />
          {input.mesh.mesh_type === "voxel" && (
            <Switch
              label="Weld filament contacts"
              hint="OFF = true filament radius (honest cross-section / σ_eff). Turn ON only if layers come out disconnected — it thickens filaments and inflates σ_eff."
              checked={input.mesh.weld_contacts}
              onChange={(v) => patch({ mesh: { ...input.mesh, weld_contacts: v } })}
            />
          )}
          <p className="text-[9px] text-muted-foreground/70 leading-normal">
            For real conduction between layers, use a fine element size (≈ ⅓ of
            the filament diameter or less) so the inter-layer overlap is resolved.
          </p>
          <Switch
            label="Prefer GPU (Tesla V100)"
            hint="GPU compute path is a build-time feature; until enabled the solver runs multi-threaded on all CPU cores (see solver name in Results)."
            checked={input.solver.prefer_gpu}
            onChange={(v) => patch({ solver: { ...input.solver, prefer_gpu: v } })}
          />
          <NumField
            label="Solver tolerance"
            value={input.solver.tolerance}
            onChange={(v) => patch({ solver: { ...input.solver, tolerance: v } })}
          />
          <NumField
            label="Max iterations"
            value={input.solver.max_iterations}
            step={100}
            onChange={(v) => patch({ solver: { ...input.solver, max_iterations: Math.round(v) } })}
          />
          <Slider
            label="CPU thread limit"
            value={input.solver.max_threads ?? (window.navigator.hardwareConcurrency || 4)}
            min={1}
            max={window.navigator.hardwareConcurrency || 16}
            step={1}
            digits={0}
            onChange={(v) => patch({ solver: { ...input.solver, max_threads: v } })}
          />
          <Slider
            label="CPU RAM limit"
            value={input.solver.max_ram_mb ?? 16384}
            min={1024}
            max={65536}
            step={1024}
            digits={0}
            unit="MB"
            onChange={(v) => patch({ solver: { ...input.solver, max_ram_mb: v } })}
          />

          {/* Controls */}
          <div className="grid grid-cols-2 gap-2 pt-1">
            <Button
              variant="outline"
              size="md"
              disabled={noGeometry || busy !== null}
              onClick={onGenerateMesh}
            >
              {busy === "mesh" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Boxes className="w-3.5 h-3.5" />}
              Generate mesh
            </Button>
            <Button
              variant="primary"
              size="md"
              className="font-semibold"
              disabled={noGeometry || busy !== null}
              onClick={onRun}
            >
              {busy === "solve" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Run simulation
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={onReset}>
              <RotateCcw className="w-3 h-3" /> Reset
            </Button>
            <Button variant="ghost" size="sm" disabled={!result} onClick={() => onExport("csv")}>
              <Download className="w-3 h-3" /> CSV
            </Button>
            <Button variant="ghost" size="sm" disabled={!result} onClick={() => onExport("json")}>
              <Download className="w-3 h-3" /> JSON
            </Button>
          </div>

          {mesh && !result && (
            <div className="space-y-2.5">
              <div className="rounded-lg border border-border/30 bg-muted/5 p-2 space-y-1">
                <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                  Mesh preview
                </div>
                <ResultRow k="Nodes" v={mesh.node_count.toLocaleString()} />
                <ResultRow k="Elements" v={mesh.element_count.toLocaleString()} />
                <ResultRow k="Boundary faces" v={mesh.boundary_face_count.toLocaleString()} />
                <ResultRow k="Element size" v={`${mesh.element_size.toFixed(3)} mm`} />
                <ResultRow
                  k="Grid"
                  v={`${mesh.grid_dims[0]}×${mesh.grid_dims[1]}×${mesh.grid_dims[2]}`}
                />
              </div>
              <MeshQualitySection mesh={mesh} />
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
              <CircleAlert className="w-3.5 h-3.5 text-destructive shrink-0 mt-0.5" />
              <p className="text-[10px] text-muted-foreground font-mono break-all">{error}</p>
            </div>
          )}
        </Section>
      )}

      {result && (
        <Section title="Results">
          {/* Headline electrical figures */}
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-primary/20 bg-primary/5 p-2">
              <div className="text-[9px] uppercase tracking-wider text-primary/80 flex items-center gap-1">
                <Zap className="w-3 h-3" /> Resistance R
              </div>
              <div className="text-[13px] font-mono font-semibold text-foreground mt-0.5">
                {eng(result.resistance, "Ω")}
              </div>
            </div>
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-2">
              <div className="text-[9px] uppercase tracking-wider text-emerald-400/80">σ_eff</div>
              <div className="text-[13px] font-mono font-semibold text-foreground mt-0.5">
                {eng(result.effective_conductivity, "S/mm")}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-border/30 bg-muted/5 p-2 space-y-1">
            <ResultRow k="Total current I" v={eng(result.total_current, "A")} />
            <ResultRow k="Voltage ΔV" v={eng(result.delta_v, "V")} />
            <ResultRow k="Effective length L_eff" v={`${result.effective_length.toFixed(3)} mm`} />
            <ResultRow k="Cross-section A_eff" v={`${result.effective_area.toFixed(4)} mm²`} />
            <ResultRow k="σ_scaffold" v={eng(result.sigma_scaffold, "S/mm")} />
            <ResultRow
              k="|J| range"
              v={`${eng(result.current_density_range[0], "")}…${eng(result.current_density_range[1], "A/mm²")}`}
            />
            <ResultRow
              k="V range"
              v={`${result.potential_range[0].toFixed(3)}…${result.potential_range[1].toFixed(3)} V`}
            />
          </div>

          {/* Mesh + solver diagnostics */}
          <div className="rounded-lg border border-border/30 bg-muted/5 p-2 space-y-1">
            <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60 flex items-center gap-1">
              <Cpu className="w-3 h-3" /> Solver
            </div>
            <ResultRow k="Nodes" v={result.mesh.node_count.toLocaleString()} />
            <ResultRow k="Elements" v={result.mesh.element_count.toLocaleString()} />
            <ResultRow k="Solver" v={result.convergence.solver} />
            <ResultRow k="Iterations" v={String(result.convergence.iterations)} />
            <ResultRow k="Residual" v={result.convergence.residual.toExponential(2)} />
            <ResultRow k="Solve time" v={`${result.convergence.solve_ms.toFixed(1)} ms`} />
            {result.convergence.memory_ram_mb != null && (
              <ResultRow k="CPU Memory" v={`${result.convergence.memory_ram_mb.toFixed(2)} MB`} />
            )}
            {result.convergence.memory_vram_mb != null && result.convergence.memory_vram_mb > 0 && (
              <ResultRow k="GPU VRAM" v={`${result.convergence.memory_vram_mb.toFixed(2)} MB`} />
            )}
            <div className="flex items-center gap-1.5 pt-0.5">
              {result.convergence.converged ? (
                <span className="flex items-center gap-1 text-[10px] text-emerald-400 font-semibold">
                  <CircleCheck className="w-3.5 h-3.5" /> Converged
                </span>
              ) : (
                <span className="flex items-center gap-1 text-[10px] text-amber-400 font-semibold">
                  <CircleAlert className="w-3.5 h-3.5" /> Not converged (raise max iterations)
                </span>
              )}
            </div>
          </div>
          <MeshQualitySection mesh={result.mesh} />
        </Section>
      )}

      {(viz && result) || meshGeom ? (
        <Section title="Visualization">
          {/* FEM mesh wireframe */}
          <Switch
            label="Show FEM mesh"
            hint="Wireframe of the generated voxel/hex mesh"
            checked={vizOpts.showMesh}
            onChange={(v) => patchViz({ showMesh: v })}
          />
          {vizOpts.showMesh && (
            <Slider
              label="Mesh opacity"
              value={vizOpts.meshOpacity}
              min={0.05}
              max={1}
              step={0.05}
              digits={2}
              onChange={(v) => patchViz({ meshOpacity: v })}
            />
          )}

          {/* Display opacity (see inside) */}
          <Slider
            label="Scaffold opacity"
            value={display.scaffoldOpacity}
            min={0}
            max={1}
            step={0.05}
            digits={2}
            onChange={(v) => patchDisplay({ scaffoldOpacity: v })}
          />
          <Slider
            label="Electrode opacity"
            value={display.electrodeOpacity}
            min={0}
            max={1}
            step={0.05}
            digits={2}
            onChange={(v) => patchDisplay({ electrodeOpacity: v })}
          />

          {!result && (
            <p className="text-[10px] text-muted-foreground/70 leading-normal">
              Mesh generated. Run the simulation to enable field, vectors,
              streamlines and the cut plane.
            </p>
          )}

          {result && (
            <>
          {/* Potential rainbow */}
          <Switch
            label="Potential field V (rainbow)"
            hint="Scalar colormap on the scaffold surface"
            checked={vizOpts.showPotential}
            onChange={(v) => patchViz({ showPotential: v })}
          />
          {vizOpts.showPotential && (
            <Slider
              label="Potential opacity"
              value={vizOpts.potentialOpacity}
              min={0.1}
              max={1}
              step={0.05}
              digits={2}
              onChange={(v) => patchViz({ potentialOpacity: v })}
            />
          )}

          {/* J vectors */}
          <Switch
            label="Current density J (vectors)"
            hint="Arrow glyphs of J = σ·E"
            checked={vizOpts.showVectors}
            onChange={(v) => patchViz({ showVectors: v })}
          />
          {vizOpts.showVectors && (
            <div className="space-y-2.5 pl-1">
              <Slider
                label="Vector density (1 / N)"
                value={vizOpts.vectorDensity}
                min={1}
                max={32}
                step={1}
                digits={0}
                onChange={(v) => patchViz({ vectorDensity: v })}
              />
              <Slider
                label="Vector scale"
                value={vizOpts.vectorScale}
                min={0.1}
                max={8}
                step={0.1}
                digits={1}
                onChange={(v) => patchViz({ vectorScale: v })}
              />
              <Switch
                label="Normalize length"
                checked={vizOpts.vectorNormalize}
                onChange={(v) => patchViz({ vectorNormalize: v })}
              />
              <Segmented<"magnitude" | "fixed" | "direction">
                label="Vector color"
                value={vizOpts.vectorColorMode}
                onChange={(v) => patchViz({ vectorColorMode: v })}
                options={[
                  { value: "magnitude", label: "|J|" },
                  { value: "direction", label: "Dir" },
                  { value: "fixed", label: "Fixed" },
                ]}
              />
            </div>
          )}

          {/* Streamlines */}
          <Switch
            label="Streamlines (current flow)"
            hint="Integrated along the J field"
            checked={vizOpts.showStreamlines}
            onChange={(v) => patchViz({ showStreamlines: v })}
          />
          {vizOpts.showStreamlines && (
            <div className="space-y-2.5 pl-1">
              <Segmented<"source_face" | "volume">
                label="Seeding"
                value={vizOpts.streamlineSeedMode}
                onChange={(v) => patchViz({ streamlineSeedMode: v })}
                options={[
                  { value: "source_face", label: "From source" },
                  { value: "volume", label: "Volume" },
                ]}
              />
              <Slider
                label="Seed density (lines)"
                value={vizOpts.streamlineSeeds}
                min={4}
                max={2000}
                step={4}
                digits={0}
                onChange={(v) => patchViz({ streamlineSeeds: v })}
              />
              {vizOpts.streamlineSeedMode === "source_face" && (
                <Slider
                  label="Seeds per cell (× per filament)"
                  value={vizOpts.streamlineSubdiv}
                  min={1}
                  max={5}
                  step={1}
                  digits={0}
                  onChange={(v) => patchViz({ streamlineSubdiv: v })}
                />
              )}
              <Slider
                label="Max length (steps)"
                value={vizOpts.streamlineLength}
                min={10}
                max={1000}
                step={10}
                digits={0}
                onChange={(v) => patchViz({ streamlineLength: v })}
              />
              <Slider
                label="Step size (× elem)"
                value={vizOpts.streamlineStep}
                min={0.1}
                max={2}
                step={0.1}
                digits={1}
                onChange={(v) => patchViz({ streamlineStep: v })}
              />
              <Slider
                label="Tube radius (× elem)"
                value={vizOpts.streamlineRadius}
                min={0.04}
                max={0.6}
                step={0.02}
                digits={2}
                onChange={(v) => patchViz({ streamlineRadius: v })}
              />
              {vizOpts.streamlineSeedMode === "volume" && (
                <Segmented<"forward" | "backward" | "both">
                  label="Direction"
                  value={vizOpts.streamlineDir}
                  onChange={(v) => patchViz({ streamlineDir: v })}
                  options={[
                    { value: "forward", label: "Fwd" },
                    { value: "backward", label: "Bwd" },
                    { value: "both", label: "Both" },
                  ]}
                />
              )}
              <Switch
                label="Animate current flow"
                hint="Travelling pulse along the streamlines"
                checked={vizOpts.streamlineAnimate}
                onChange={(v) => patchViz({ streamlineAnimate: v })}
              />
              <Segmented<"magnitude" | "fixed">
                label="Streamline color"
                value={vizOpts.streamlineColorMode === "potential" ? "magnitude" : vizOpts.streamlineColorMode}
                onChange={(v) => patchViz({ streamlineColorMode: v })}
                options={[
                  { value: "magnitude", label: "|J|" },
                  { value: "fixed", label: "Fixed" },
                ]}
              />
            </div>
          )}

          {/* Cut plane */}
          <Switch
            label="Cut plane (internal inspection)"
            hint="Sample V and J on an interior slice"
            checked={cut.enabled}
            onChange={(v) => patchCut({ enabled: v })}
          />
          {cut.enabled && (
            <div className="space-y-2.5 pl-1">
              <Segmented<CurrentAxis>
                label="Plane axis"
                value={cut.axis}
                onChange={(v) => {
                  const ai = v === "x" ? 0 : v === "y" ? 1 : 2;
                  const mid =
                    result.mesh.origin[ai] +
                    (result.mesh.grid_dims[ai] * result.mesh.element_size) / 2;
                  patchCut({ axis: v, position: mid });
                }}
                options={[
                  { value: "x", label: "X" },
                  { value: "y", label: "Y" },
                  { value: "z", label: "Z" },
                ]}
              />
              {(() => {
                const ai = cut.axis === "x" ? 0 : cut.axis === "y" ? 1 : 2;
                const lo = result.mesh.origin[ai];
                const hi = lo + result.mesh.grid_dims[ai] * result.mesh.element_size;
                return (
                  <Slider
                    label="Plane position"
                    unit="mm"
                    value={cut.position}
                    min={lo}
                    max={hi}
                    step={Math.max(0.01, result.mesh.element_size / 2)}
                    digits={2}
                    onChange={(v) => patchCut({ position: v })}
                  />
                );
              })()}
              <Switch
                label="Show both halves (no clip)"
                hint="Keep the whole model; only sample the slice"
                checked={cut.bothHalves}
                onChange={(v) => patchCut({ bothHalves: v })}
              />
              {!cut.bothHalves && (
                <Switch
                  label="Invert side"
                  hint="Flip which half is cut away"
                  checked={cut.invert}
                  onChange={(v) => patchCut({ invert: v })}
                />
              )}
              <Switch
                label="Show scalar V on slice"
                checked={cut.showScalar}
                onChange={(v) => patchCut({ showScalar: v })}
              />
              <Switch
                label="Show J vectors on slice"
                checked={cut.showVectors}
                onChange={(v) => patchCut({ showVectors: v })}
              />
            </div>
          )}

          {/* Color legend */}
          <div className="rounded-lg border border-border/30 bg-muted/5 p-2 space-y-1">
            <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">
              |J| range (A/mm²)
            </div>
            <div
              className="h-2 rounded-full"
              style={{
                background:
                  "linear-gradient(to right, hsl(240,100%,50%), hsl(180,100%,50%), hsl(120,100%,50%), hsl(60,100%,50%), hsl(0,100%,50%))",
              }}
            />
            <div className="flex justify-between font-mono text-[9px] text-muted-foreground">
              <span>{eng(result.current_density_range[0], "")}</span>
              <span>{eng(result.current_density_range[1], "")}</span>
            </div>
          </div>
            </>
          )}
        </Section>
      ) : null}
    </>
  );
}
