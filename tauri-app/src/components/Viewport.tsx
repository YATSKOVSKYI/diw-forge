import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { ChevronUp, FileText, Loader2, Move3d, RotateCcw, Ruler } from "lucide-react";
import { ThreeScene } from "@/lib/threeScene";
import { sceneRef } from "@/lib/sceneRef";
import { DIM_SYMBOLS, type DimId } from "@/lib/dimensions3d";
import { SimBar } from "@/components/SimBar";
import { ViewCube } from "@/components/ViewCube";
import { FemLegend } from "@/components/FemLegend";
import { AnsysLegend } from "@/components/AnsysLegend";
import { ConductionController, ConductionLegend, ConductionToggle } from "@/components/ConductionHints";
import { NumberField } from "@/components/ui/NumberField";
import { useTranslation } from "react-i18next";
// draggingMaterial is managed by MaterialCard pointer events — no import needed here
import {
  sectionVisibilityMask, type Dim3dState, type MeshData,
} from "@/lib/types";
import { selectModelScaffold, useApp } from "@/store";
import { rebuildAndSortParseResult } from "@/lib/transform";
import { overallHeight } from "@/lib/dimensionVars";
import { placedStructureSpans } from "@/lib/partFrame";
import { cn } from "@/lib/utils";

// Width of the floating glass panels (ActivityBar + Inspector).
// Used to offset centred overlays so they appear centred in the *visible* 3D area.
const PANEL_W = 60 + 320; // 380 px

/**
 * 3D viewport — Three.js scene + PBR + MSAA + OrbitControls.
 *
 * Performance notes
 * ─────────────────
 * • ThreeScene lives in a ref — the RAF loop never touches React state.
 * • The loading overlay is a pure CSS backdrop-filter; Loader2 spins via CSS
 *   animation.  The only JS cost is TWO state transitions per mesh build.
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { FileText, Loader2, Move3d } from "lucide-react";
import { ThreeScene } from "@/lib/threeScene";
import { sceneRef } from "@/lib/sceneRef";
import { SimBar } from "@/components/SimBar";
import { ViewCube } from "@/components/ViewCube";
// draggingMaterial is managed by MaterialCard pointer events — no import needed here
import {
  sectionVisibilityMask, type MeshData,
} from "@/lib/types";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";

// Width of the floating glass panels (ActivityBar + Inspector).
// Used to offset centred overlays so they appear centred in the *visible* 3D area.
const PANEL_W = 60 + 320; // 380 px

/**
 * 3D viewport — Three.js scene + PBR + MSAA + OrbitControls.
 *
 * Performance notes
 * ─────────────────
 * • ThreeScene lives in a ref — the RAF loop never touches React state.
 * • The loading overlay is a pure CSS backdrop-filter; Loader2 spins via CSS
 *   animation.  The only JS cost is TWO state transitions per mesh build.
 * • Zustand selectors are identity-checked, so only genuinely changed slices
 *   trigger re-renders.
 */

/** Which callouts a dimension row drives, grouped the way a reader thinks. */
const DIM_ROWS: { group: "part" | "detail" | "plate"; ids: DimId[] }[] = [
  { group: "part", ids: ["L", "W", "H"] },
  { group: "detail", ids: ["hl", "hp", "d"] },
  { group: "plate", ids: ["plate_t", "plate_w", "plate_h", "plate_gap"] },
];

/**
 * Dimension overlay control in the floating view panel: a toggle, plus a
 * popover to pick exactly which callouts are drawn and how far their leaders
 * stand off the part.
 */
function DimensionsControl({
  dim3d,
  setDim3d,
  toggleItem,
  electrodesOn,
}: {
  dim3d: Dim3dState;
  setDim3d: (p: Partial<Dim3dState>) => void;
  toggleItem: (id: string) => void;
  electrodesOn: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <div className="relative flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => setDim3d({ enabled: !dim3d.enabled })}
        title={t("dim3d.toggle_hint")}
        className={cn(
          "flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-[11px] font-medium transition-colors",
          dim3d.enabled
            ? "bg-primary/15 text-primary"
            : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
        )}
      >
        <Ruler className="h-3.5 w-3.5" />
        <span>{t("dim3d.toggle")}</span>
      </button>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={t("dim3d.options")}
        aria-expanded={open}
        className={cn(
          "rounded-md p-1 transition-colors",
          open ? "bg-accent/50 text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <ChevronUp className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            className="glass absolute bottom-[calc(100%+10px)] left-1/2 w-[248px] -translate-x-1/2 rounded-xl border border-white/10 p-2.5 shadow-2xl dark:border-white/5"
          >
            <div className="space-y-2">
              {DIM_ROWS.map(({ group, ids }) => {
                const dimmed = group === "plate" && !electrodesOn;
                return (
                  <div key={group} className={cn("space-y-1", dimmed && "opacity-40")}>
                    <div className="flex items-center justify-between">
                      <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                        {t(`dim3d.group_${group}`)}
                      </span>
                      {dimmed && (
                        <span className="text-[8px] text-muted-foreground/60">
                          {t("dim3d.needs_electrodes")}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {ids.map((id) => {
                        const active = dim3d.items[id] ?? false;
                        return (
                          <button
                            key={id}
                            type="button"
                            disabled={dimmed}
                            onClick={() => toggleItem(id)}
                            title={t(`dim3d.item_${id}`)}
                            className={cn(
                              "rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors",
                              active
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border/50 bg-card/30 text-muted-foreground hover:text-foreground",
                              dimmed && "cursor-not-allowed",
                            )}
                          >
                            {DIM_SYMBOLS[id]}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}

              <div className="h-[1px] bg-border/50" />

              <label className="flex cursor-pointer select-none items-center gap-2 text-[10px] text-muted-foreground hover:text-foreground">
                <input
                  type="checkbox"
                  checked={dim3d.sides}
                  onChange={(e) => setDim3d({ sides: e.target.checked })}
                  className="h-3 w-3 rounded border-border/80 bg-background/40 text-primary focus:ring-primary/20"
                />
                <span>{t("dim3d.side_badges")}</span>
              </label>

              <div className="flex items-center gap-2">
                <span className="w-[52px] shrink-0 text-[10px] text-muted-foreground">
                  {t("dim3d.spread")}
                </span>
                <input
                  type="range"
                  min={0.4}
                  max={2.5}
                  step={0.1}
                  value={dim3d.spread}
                  onChange={(e) => setDim3d({ spread: Number(e.target.value) })}
                  className="h-1 flex-1 cursor-pointer accent-primary"
                />
                <span className="w-[26px] text-right font-mono text-[10px] text-foreground/80">
                  {dim3d.spread.toFixed(1)}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function Viewport() {
  const { t } = useTranslation();
  const canvasRef  = useRef<HTMLCanvasElement>(null);
  const localScene = useRef<ThreeScene | null>(null);
  const cubeRef    = useRef<HTMLDivElement | null>(null);
  const axisRefs   = useRef<Array<HTMLElement | null>>(Array(6).fill(null));
  const lineRefs   = useRef<Array<SVGLineElement | null>>(Array(6).fill(null));
  const dimHostRef = useRef<HTMLDivElement | null>(null);
  const condHostRef = useRef<HTMLDivElement | null>(null);

  // ── Local state: mesh build progress (two transitions per build, no RAF cost)
  const [buildMsg, setBuildMsg] = useState<string | null>(null);

  const tab        = useApp((s) => s.tab);
  const parsed     = useApp((s) => s.parsed);
  const tube       = useApp((s) => s.tube);
  // The part on screen: built geometry + current FEM settings, not the Build-tab draft.
  const scaffold   = useApp(selectModelScaffold);
  const showTravel = useApp((s) => s.showTravel);
  const brepPrev   = useApp((s) => s.brepPreview);
  const layerMin   = useApp((s) => s.layerMin);
  const layerMax   = useApp((s) => s.layerMax);
  const secVis     = useApp((s) => s.sectionVisible);
  const material   = useApp((s) => s.material);
  const render     = useApp((s) => s.render);
  const transform  = useApp((s) => s.transform);
  const setTr      = useApp((s) => s.setTransform);
  const resetTr    = useApp((s) => s.resetTransform);
  const showGrid   = useApp((s) => s.showGrid);
  const substrate  = useApp((s) => s.substrate);
  const theme      = useApp((s) => s.theme);
  const fileName   = useApp((s) => s.fileName);
  // The grid pipeline owns the results now; the old scattered slice is no
  // longer written to, so asking it would leave the placeholder up forever.
  const ansysActiveId = useApp((s) => s.ansysGrid.activeId);
  const setStats   = useApp((s) => s.setRenderStats);
  const femProgressActive = useApp((s) => s.femProgress.active);
  const dim3d      = useApp((s) => s.dim3d);
  const setDim3d   = useApp((s) => s.setDim3d);
  const toggleDim  = useApp((s) => s.toggleDim3dItem);
  const precision  = useApp((s) => s.precision);

  const sim      = useApp((s) => s.sim);
  const setSim   = useApp((s) => s.setSim);
  const resetSim = useApp((s) => s.resetSim);

  // CAD B-Rep state
  const femMode = useApp((s) => s.femMode);
  const femStepFaces = useApp((s) => s.femStepFaces);
  const femSourceFaces = useApp((s) => s.femSourceFaces);
  const femSinkFaces = useApp((s) => s.femSinkFaces);
  const setFemSourceFaces = useApp((s) => s.setFemSourceFaces);
  const setFemSinkFaces = useApp((s) => s.setFemSinkFaces);

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    faceId: number;
    solidId: number;
  } | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const simFloatRef   = useRef(0);
  const simTotalRef   = useRef(0);
  const simPlayingRef = useRef(false);
  const simSpeedRef   = useRef(sim.speed);
  simPlayingRef.current = sim.playing;
  simSpeedRef.current   = sim.speed;

  const simTotalTimeRef = useRef(0);
  const simTimeRef      = useRef(0);
  const simSegmentsRef  = useRef<{
    length: number;
    speed: number;
    duration: number;
    cumTime: number;
    cumDist: number;
  }[]>([]);

  // Track which fileName we've already auto-fitted — so re-generating a scaffold
  // with changed parameters does NOT snap the camera back (only a genuinely new
  // file or first-ever load should auto-fit).
  const fittedFileName = useRef<string | null>(null);

  // Mesh cache — keyed by a signature of every input that affects the built
  // mesh.  Lets switching back to an unchanged structure reuse its mesh with no
  // IPC rebuild (instant).  `parsedIds` assigns a stable id to each parsed
  // object so the signature changes exactly when geometry is re-generated.
  const meshCache = useRef(new Map<string, { geom: THREE.BufferGeometry; edgesGeom: THREE.BufferGeometry | null }>());
  const parsedIds = useRef(new WeakMap<object, number>());
  const parsedSeq = useRef(0);

  // ── Mount / unmount Three.js once ─────────────────────────────────────────
  useEffect(() => {
    if (!canvasRef.current) return;
    const scene = new ThreeScene(theme);
    scene.setStatsCallback(setStats);
    scene.attach(canvasRef.current);
    scene.setViewCubeEl(cubeRef.current);
    scene.setCubeAxisEls(axisRefs.current);
    scene.setCubeLineEls(lineRefs.current);
    scene.setDimensionLabelHost(dimHostRef.current);
    scene.setConductionLabelHost(condHostRef.current);
    localScene.current = scene;
    sceneRef.set(scene);
    return () => {
      scene.dispose();
      localScene.current = null;
      sceneRef.set(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Push deltas into the scene (no re-render cost) ────────────────────────
  useEffect(() => {
    const scene = localScene.current;
    if (!scene) return;
    let cancelled = false;
    if (material.texture === "custom" && material.custom_texture_data_url) {
      scene.loadCustomTexture(material.custom_texture_data_url)
        .then(() => {
          if (!cancelled) scene.setMaterial(material);
        })
        .catch((e) => {
          console.error("custom material texture load failed:", e);
          if (!cancelled) scene.setMaterial({ ...material, texture: "none" });
        });
      return () => { cancelled = true; };
    }
    scene.setMaterial(material);
    return undefined;
  }, [material]);
  useEffect(() => { localScene.current?.setRender(render);      }, [render]);
  useEffect(() => { localScene.current?.setGridSpacing(render.grid_spacing); }, [render.grid_spacing]);
  useEffect(() => { localScene.current?.setTransform(transform);}, [transform]);
  useEffect(() => { localScene.current?.setShowGrid(showGrid);  }, [showGrid]);
  useEffect(() => { localScene.current?.setSubstrate(substrate);}, [substrate]);
  useEffect(() => { localScene.current?.setTheme(theme);        }, [theme]);
  // Dimension annotations: the scene owns the geometry and the label DOM, so
  // this only forwards the options — no per-frame React work.
  useEffect(() => {
    localScene.current?.setDimensions(
      { ...dim3d, digits: Math.max(2, precision) },
      (m) => t(m.labelKey),
    );
  }, [dim3d, precision, t]);
  useEffect(() => {
    localScene.current?.setTab(tab);
    localScene.current?.setViewCubeEl(tab === "figures" ? null : cubeRef.current);
    localScene.current?.setCubeAxisEls(tab === "figures" ? [] : axisRefs.current);
    localScene.current?.setCubeLineEls(tab === "figures" ? [] : lineRefs.current);
    if (tab !== "simulate" && sim.mode) resetSim();
  }, [tab]);
  useEffect(() => {
    if (!localScene.current) return;
    const modifiedScaffold = {
      ...scaffold,
      trim_enabled: tab === "fem" && scaffold.trim_enabled,
      trim_applied: tab === "fem" && scaffold.trim_enabled && scaffold.trim_applied,
      fuse_layers: false,
      electrodes_enabled: tab === "fem" && scaffold.electrodes_enabled,
    };
    localScene.current.setScaffold(modifiedScaffold);
  }, [scaffold, tab]);

  // ── Pause Cycle during FEM Simulation ───────────────────────────────────
  useEffect(() => {
    localScene.current?.setFemProgressActive(femProgressActive);
  }, [femProgressActive]);

  // ── Sync CAD B-Rep model representation and selections ───────────────────
  useEffect(() => {
    localScene.current?.setCadRep(femStepFaces);
  }, [femStepFaces]);

  useEffect(() => {
    localScene.current?.setFemMode(femMode);
  }, [femMode]);

  useEffect(() => {
    localScene.current?.setCadSelections(femSourceFaces, femSinkFaces);
  }, [femSourceFaces, femSinkFaces]);

  // ── Rebuild mesh — debounced 120 ms, shows frosted overlay while in flight ─
  const trimActive      = tab === "fem" && scaffold.trim_enabled && scaffold.trim_applied;
  const activeOffset    = trimActive ? (scaffold.applied_trim_offset ?? scaffold.trim_offset) : 0;
  const activeSide      = trimActive ? scaffold.trim_side         : "";
  const isScaffold      = fileName?.startsWith("Scaffold") ?? false;
  // A generated scaffold always knows its structural box, trim or no trim, and
  // the backend needs it for both jobs it does with these: anchoring the trim
  // planes *and* reporting the physical faces the electrodes snap to.  Sending
  // it only while trimming left the untrimmed case reading its faces off the
  // raw surface bbox — which the two protruding serpentine end-caps of
  // `extend_leg_ends` skew to one side as soon as the leg count is even, so the
  // plate came out half a filament radius off the grid (pitch 1.6 on a 14.88 mm
  // scaffold; 1.0 / 1.2 / 1.4 have odd counts and stayed symmetric).
  //
  // `structure_length` / `structure_width` name *part* axes, but the backend
  // reads them as spans along world X and Y of the toolpath it is handed.  Those
  // are the same thing only while the toolpath is still in part space — which it
  // is everywhere except simulation mode, where the placement is baked in before
  // meshing.  There the spans go through the placement too, or a quarter turn
  // would anchor the faces to the wrong pair of sides.
  const placedSpans     = sim.mode
    ? placedStructureSpans(transform, {
        L: scaffold.structure_length,
        W: scaffold.structure_width,
        H: overallHeight(scaffold),
      })
    : { length: scaffold.structure_length, width: scaffold.structure_width };
  const activeWidth     = isScaffold ? placedSpans.width   : null;
  const activeLength    = isScaffold ? placedSpans.length  : null;
  const activeArcRadius = trimActive ? (scaffold.line_path_radius ?? 0) : 0;
  const activeFuse      = false;

  useEffect(() => {
    if (!parsed) {
      localScene.current?.setMesh(null);
      setBuildMsg(null);
      fittedFileName.current = null;
      return;
    }

    // ── Mesh cache key ────────────────────────────────────────────────────────
    // Every input that changes the built mesh contributes to the signature.
    // `parsedId` is a stable per-object id: a structure keeps the SAME parsed
    // object until it is re-generated (which produces a new object), so the
    // signature only changes when the geometry or a display parameter actually
    // changes.  Switching back to an unchanged structure → identical signature
    // → instant cache hit (no IPC, no overlay, no rebuild).
    let parsedId = parsedIds.current.get(parsed as object);
    if (parsedId === undefined) {
      parsedId = ++parsedSeq.current;
      parsedIds.current.set(parsed as object, parsedId);
    }
    const sig = JSON.stringify({
      parsedId,
      brep: brepPrev,
      d: tube.diameter, s: tube.sides, m: tube.miter_limit,
      showTravel,
      sec: sectionVisibilityMask(secVis),
      layerMin, layerMax,
      trimActive, activeOffset, activeSide,
      activeWidth, activeLength, activeArcRadius, activeFuse,
      simMode: sim.mode,
      transform: sim.mode ? transform : null,
    });

    // Simulation mode meshes an already-placed toolpath, so the geometry is not
    // in the part's own frame; tell the scene, or its dimension callouts would
    // read a turned part's width as its length.
    const bakedPlacement = sim.mode ? transform : null;

    const applyMesh = (data: { geom: THREE.BufferGeometry; edgesGeom: THREE.BufferGeometry | null } | MeshData) => {
      localScene.current?.setMesh(data, bakedPlacement);
      if (fittedFileName.current !== fileName) {
        localScene.current?.fitToBounds();
        fittedFileName.current = fileName;
      }
    };

    // Cache hit → apply synchronously. Instant switch, no spinner.
    const cached = meshCache.current.get(sig);
    if (cached) {
      setBuildMsg(null);
      applyMesh(cached);
      return;
    }

    let cancelled = false;
    let overlayTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(async () => {
      if (cancelled) return;

      const cmd = brepPrev ? "build_brep_preview" : "build_mesh";
      // Only surface the overlay if the build is genuinely slow.
      overlayTimer = setTimeout(() => {
        if (!cancelled) setBuildMsg(brepPrev ? t("common.building_brep") : t("common.building_mesh"));
      }, 300);

      try {
        const transformedParsed = sim.mode
          ? rebuildAndSortParseResult(parsed, transform)
          : parsed;

        const ipcArgs = {
          parsed: transformedParsed,
          params: tube,
          showTravel,
          sectionVisible: sectionVisibilityMask(secVis),
          layerMin,
          layerMax,
          trimEnabled:      trimActive,
          trimOffset:       activeOffset,
          trimSide:         activeSide,
          structureWidth:   activeWidth,
          structureLength:  activeLength,
          linePathRadius:   activeArcRadius,
          fuseLayers:       activeFuse,
        };
        const data = await invoke<MeshData>(cmd, ipcArgs);
        if (overlayTimer) clearTimeout(overlayTimer);
        if (!cancelled) {
          // Render mesh
          localScene.current?.setMesh(data, bakedPlacement);

          // Retrieve built geometries and cache them
          const scene = localScene.current;
          if (scene && scene.getMesh()) {
            const geom = scene.getMesh()!.geometry;
            const edgesGeom = scene.getEdgeLines() ? scene.getEdgeLines()!.geometry : null;
            
            geom.userData.keep = true;
            if (edgesGeom) edgesGeom.userData.keep = true;
            
            const cache = meshCache.current;
            cache.set(sig, { geom, edgesGeom });
            if (cache.size > 16) {
              const oldestKey = cache.keys().next().value;
              if (oldestKey !== undefined) {
                const oldest = cache.get(oldestKey);
                if (oldest) {
                  oldest.geom.dispose();
                  if (oldest.edgesGeom) oldest.edgesGeom.dispose();
                }
                cache.delete(oldestKey);
              }
            }
          }

          if (fittedFileName.current !== fileName) {
            localScene.current?.fitToBounds();
            fittedFileName.current = fileName;
          }
          setBuildMsg(null);
        }
      } catch (e) {
        console.error("mesh build failed:", e);
        if (overlayTimer) clearTimeout(overlayTimer);
        if (!cancelled) setBuildMsg(null);
      }
    }, sim.mode ? 0 : 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (overlayTimer) clearTimeout(overlayTimer);
      setBuildMsg(null);
    };
  }, [parsed, tube, showTravel, brepPrev, layerMin, layerMax, secVis, fileName, trimActive, activeOffset, activeSide, activeWidth, activeLength, activeArcRadius, activeFuse, sim.mode]);

  const getTimeToDistance = useCallback((t: number): number => {
    const segments = simSegmentsRef.current;
    const n = segments.length;
    if (n === 0) return 0;
    if (t <= 0) return 0;
    if (t >= simTotalTimeRef.current) return simTotalRef.current;

    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].cumTime < t) lo = mid + 1;
      else                            hi = mid;
    }
    const idx = Math.min(lo, n - 1);

    const prevSeg = segments[idx - 1];
    const prevTime = prevSeg ? prevSeg.cumTime : 0;
    const prevDist = prevSeg ? prevSeg.cumDist : 0;

    const currSeg = segments[idx];
    const currTime = currSeg.cumTime;
    const currDist = currSeg.cumDist;

    const segmentDuration = currTime - prevTime;
    if (segmentDuration < 1e-6) return currDist;

    const fraction = (t - prevTime) / segmentDuration;
    return prevDist + fraction * (currDist - prevDist);
  }, []);

  const getDistanceToTime = useCallback((d: number): number => {
    const segments = simSegmentsRef.current;
    const n = segments.length;
    if (n === 0) return 0;
    if (d <= 0) return 0;
    if (d >= simTotalRef.current) return simTotalTimeRef.current;

    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].cumDist < d) lo = mid + 1;
      else                            hi = mid;
    }
    const idx = Math.min(lo, n - 1);

    const prevSeg = segments[idx - 1];
    const prevDist = prevSeg ? prevSeg.cumDist : 0;
    const prevTime = prevSeg ? prevSeg.cumTime : 0;

    const currSeg = segments[idx];
    const currDist = currSeg.cumDist;
    const currTime = currSeg.cumTime;

    const segmentDist = currDist - prevDist;
    if (segmentDist < 1e-6) return currTime;

    const fraction = (d - prevDist) / segmentDist;
    return prevTime + fraction * (currTime - prevTime);
  }, []);

  // ── Enter / exit simulation mode ──────────────────────────────────────────
  useEffect(() => {
    const scene = localScene.current;
    if (!scene) return;
    if (sim.mode && parsed) {
      const transformedParsed = rebuildAndSortParseResult(parsed, transform);
      const totalDist = scene.setSimSegments(transformedParsed.segments, showTravel, {
        filamentDiameter: tube.diameter,
        layerSpacing:     scaffold.layer_spacing,
        material,
        zOffset:          0,
      });
      simTotalRef.current = totalDist;

      // Compute speed and time mapping for each segment
      const minLayer = transformedParsed.segments.reduce((min, s) => s.layer < min ? s.layer : min, Infinity);
      let cumTime = 0;
      let cumDist = 0;
      const printSpeedSec = (scaffold.print_speed || 600) / 60;
      const skirtSpeedSec = (scaffold.skirt_speed || 600) / 60;
      const travelSpeedSec = (scaffold.travel_speed || 1200) / 60;
      const zSpeedSec = (scaffold.z_speed || 600) / 60;
      const firstLayerMult = scaffold.first_layer_speed !== undefined ? scaffold.first_layer_speed : 0.5;

      const timeSegments = transformedParsed.segments.map((seg) => {
        const dx = seg.end[0] - seg.start[0];
        const dy = seg.end[1] - seg.start[1];
        const dz = seg.end[2] - seg.start[2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz);

        let speed = printSpeedSec;
        if (seg.section === "skirt" || seg.section === "brim") {
          speed = skirtSpeedSec;
        } else if (!seg.is_extrusion || seg.section === "travel") {
          if (Math.abs(dz) > 1e-4) {
            speed = zSpeedSec;
          } else {
            speed = travelSpeedSec;
          }
        }

        if (seg.is_extrusion && seg.layer === minLayer) {
          speed *= firstLayerMult;
        }

        if (speed < 0.1) speed = 0.1; // Safety clamp

        const duration = len / speed;
        cumTime += duration;
        cumDist += len;

        return {
          length: len,
          speed,
          duration,
          cumTime,
          cumDist,
        };
      });

      simSegmentsRef.current = timeSegments;
      simTotalTimeRef.current = cumTime;
      simTimeRef.current = 0;
      simFloatRef.current = 0;

      scene.setSimProgress(0);
      setSim({ progress: 0, playing: false });
    } else {
      scene.clearSim();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim.mode, parsed, showTravel, scaffold.filament_diameter, scaffold.layer_spacing,
      scaffold.print_speed, scaffold.skirt_speed, scaffold.travel_speed, scaffold.z_speed, scaffold.first_layer_speed,
      transform.place_on_bed, substrate.enabled, substrate.thickness]);

  // ── Live material sync in sim mode ────────────────────────────────────────
  useEffect(() => {
    if (!sim.mode) return;
    localScene.current?.updateSimMaterial(material);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [material, sim.mode]);

  // ── RAF playback loop ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!sim.playing) return;
    let rafId: number;
    let last = performance.now();
    let progressThrottle = 0;

    const tick = (now: number) => {
      if (!simPlayingRef.current) return;
      const dt = (now - last) / 1000;
      last = now;
      const totalTime = simTotalTimeRef.current;
      const totalDist = simTotalRef.current;
      if (totalTime === 0 || totalDist === 0) { setSim({ playing: false }); return; }

      const speedMultiplier = simSpeedRef.current;
      simTimeRef.current = Math.min(simTimeRef.current + speedMultiplier * dt, totalTime);

      const distanceMm = getTimeToDistance(simTimeRef.current);
      simFloatRef.current = distanceMm;
      localScene.current?.setSimProgress(distanceMm);

      if (now - progressThrottle > 66) {
        setSim({ progress: distanceMm / totalDist });
        progressThrottle = now;
      }
      if (simTimeRef.current >= totalTime) {
        setSim({ playing: false, progress: 1 });
        localScene.current?.setSimProgress(totalDist);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [sim.playing, setSim, getTimeToDistance]);

  // ── Seek callback ─────────────────────────────────────────────────────────
  const seekToProgress = useCallback((p: number) => {
    const totalDist = simTotalRef.current;
    const distanceMm = p * totalDist;
    simFloatRef.current = distanceMm;
    simTimeRef.current = getDistanceToTime(distanceMm);

    localScene.current?.setSimProgress(distanceMm);
    setSim({ progress: p, playing: false });
  }, [getDistanceToTime, setSim]);

  const modelLoaded = parsed !== null;
  const showTransformPanel = modelLoaded && tab !== "figures" && tab !== "project" && !sim.mode;
  // Height of the floating transform bar (it wraps on narrow windows) — the
  // ViewCube sits above it instead of covering its first buttons.
  const [barH, setBarH] = useState(44);
  const barObs = useRef<ResizeObserver | null>(null);
  const barRef = useCallback((el: HTMLDivElement | null) => {
    barObs.current?.disconnect();
    if (!el) return;
    barObs.current = new ResizeObserver(() => setBarH(Math.round(el.offsetHeight)));
    barObs.current.observe(el);
  }, []);

  return (
    <div className="absolute inset-0 bg-background overflow-hidden">

      {/* Faint dot grid — visible when nothing is loaded */}
      <div
        aria-hidden
        className={cn(
          "absolute inset-0",
          "[background-image:radial-gradient(circle_at_1px_1px,hsl(var(--muted-foreground)/0.15)_1px,transparent_0)]",
          "[background-size:18px_18px]",
        )}
      />

      {/* Drop handled by MaterialCard pointer events — no HTML5 drag listeners needed */}
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
        onPointerDown={(e) => {
          pointerDownRef.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={(e) => {
          const down = pointerDownRef.current;
          if (!down) return;
          const dx = e.clientX - down.x;
          const dy = e.clientY - down.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          pointerDownRef.current = null;
          
          if (dist < 4) {
            setContextMenu(null);
            if (femMode === "brep") {
              const hit = localScene.current?.raycastCadFace(e.clientX, e.clientY);
              if (hit) {
                const rect = e.currentTarget.getBoundingClientRect();
                const x = e.clientX - rect.left + 8;
                const y = e.clientY - rect.top + 8;
                setContextMenu({
                  x,
                  y,
                  faceId: hit.faceId,
                  solidId: hit.solidId,
                });
              }
            }
          }
        }}
      />

      <AnimatePresence>
        {contextMenu && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{ duration: 0.1 }}
            className="absolute z-50 rounded-xl glass shadow-2xl border border-white/10 dark:border-white/5 backdrop-blur-lg bg-background/90 p-2 min-w-[160px] flex flex-col gap-1 pointer-events-auto"
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            <div className="px-2.5 py-1.5 border-b border-border/40 mb-1">
              <div className="text-[10px] uppercase font-bold text-muted-foreground tracking-wider">
                CAD Topology
              </div>
              <div className="text-[11px] font-semibold text-foreground/90 font-mono mt-0.5">
                Face #{contextMenu.faceId} (Solid #{contextMenu.solidId})
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                const newSources = [...femSourceFaces.filter((id) => id !== contextMenu.faceId), contextMenu.faceId];
                const newSinks = femSinkFaces.filter((id) => id !== contextMenu.faceId);
                setFemSourceFaces(newSources);
                setFemSinkFaces(newSinks);
                setContextMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] font-semibold hover:bg-red-500/10 text-red-400 transition-colors flex items-center gap-2"
            >
              <span className="w-2 h-2 rounded-full bg-red-500" />
              Set as Source (V+)
            </button>

            <button
              type="button"
              onClick={() => {
                const newSinks = [...femSinkFaces.filter((id) => id !== contextMenu.faceId), contextMenu.faceId];
                const newSources = femSourceFaces.filter((id) => id !== contextMenu.faceId);
                setFemSinkFaces(newSinks);
                setFemSourceFaces(newSources);
                setContextMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] font-semibold hover:bg-sky-500/10 text-sky-400 transition-colors flex items-center gap-2"
            >
              <span className="w-2 h-2 rounded-full bg-sky-500" />
              Set as Sink (GND)
            </button>

            <button
              type="button"
              onClick={() => {
                setFemSourceFaces(femSourceFaces.filter((id) => id !== contextMenu.faceId));
                setFemSinkFaces(femSinkFaces.filter((id) => id !== contextMenu.faceId));
                setContextMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] font-semibold hover:bg-muted text-muted-foreground hover:text-foreground transition-colors flex items-center gap-2"
            >
              <span className="w-2 h-2 rounded-full bg-muted-foreground/40" />
              Clear Selection
            </button>

            <div className="border-t border-border/40 my-1" />

            <button
              type="button"
              onClick={() => setContextMenu(null)}
              className="w-full text-center py-1 rounded-md text-[10px] font-semibold text-muted-foreground hover:text-foreground hover:bg-muted/40 transition-colors"
            >
              Close
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Empty-state hint ─────────────────────────────────────────────── */}
      {!fileName && ansysActiveId == null && (
        <div
          className="absolute inset-0 flex items-center justify-center pointer-events-none z-10"
          style={{ paddingLeft: PANEL_W }}
        >
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0  }}
            transition={{ type: "spring", stiffness: 320, damping: 26 }}
            className={cn(
              "flex flex-col items-center gap-3",
              "px-8 py-6 rounded-2xl",
              "glass shadow-2xl shadow-black/20",
              "max-w-[400px] text-center",
            )}
          >
            <div className="w-12 h-12 rounded-xl bg-primary/15 flex items-center justify-center">
              <FileText className="w-6 h-6 text-primary" />
            </div>
            <h3 className="text-base font-semibold">{t("viewport.empty_title")}</h3>
            <p className="text-[12px] text-muted-foreground">
              {t("viewport.empty_hint_before")}{" "}
              <span className="text-foreground/80 font-medium">{t("tabs.scaffold")}</span>
              {t("viewport.empty_hint_after") ? <>{" "}{t("viewport.empty_hint_after")}</> : null}
            </p>
            <div className="flex items-center gap-1.5 mt-1 text-[11px] text-muted-foreground">
              <Move3d className="w-3.5 h-3.5" />
              <span>{t("viewport.empty_controls")}</span>
            </div>
          </motion.div>
        </div>
      )}

      {/* ── Build loading overlay ─────────────────────────────────────────── */}
      {/*  GPU-accelerated backdrop-filter blur + CSS spinner → zero JS cost   */}
      <AnimatePresence>
        {buildMsg !== null && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit   ={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="absolute inset-0 z-10 flex items-center justify-center"
            style={{
              paddingLeft:          PANEL_W,
              backdropFilter:       "blur(5px)",
              WebkitBackdropFilter: "blur(5px)",
              background:           "hsl(240 10% 3% / 0.10)",
            }}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.90, y: 10 }}
              animate={{ opacity: 1, scale: 1,    y: 0  }}
              exit   ={{ opacity: 0, scale: 0.94,  y: 4 }}
              transition={{ type: "spring", stiffness: 380, damping: 26 }}
              className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl glass text-[13px]"
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary flex-shrink-0" />
              <span className="text-foreground/70">{buildMsg}</span>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── 3-D dimension labels ──────────────────────────────────────────
          Owned imperatively by ThreeScene: it creates one node per callout and
          rewrites its transform in the render loop, so orbiting never touches
          React. */}
      {/* Spans the canvas exactly (label positions are canvas coordinates) and
          is clipped so nothing bleeds under the inspector panel. */}
      <div
        ref={dimHostRef}
        className="dim3d-layer"
        style={{ clipPath: `inset(0 0 0 ${PANEL_W}px)` }}
        aria-hidden
      />

      {/* ── Conduction hint callouts (same placement rules as the dimensions) ── */}
      <div
        ref={condHostRef}
        className="cond-layer"
        style={{ clipPath: `inset(0 0 0 ${PANEL_W}px)` }}
        data-inset-left={PANEL_W}
        aria-hidden
      />
      <ConductionController />

      {/* ── CAD ViewCube — camera-locked orientation widget (top-right) ──── */}
      {tab !== "figures" && tab !== "project" && (
        <ViewCube
          cubeRef={cubeRef}
          axisRefs={axisRefs}
          lineRefs={lineRefs}
          onSnapTo={(dir) => localScene.current?.snapToDirection(dir)}
          bottom={showTransformPanel ? 24 + barH + 8 : sim.mode ? 76 : 16}
        />
      )}

      {/* ── FEM colour-bar legend (right side, FEM tab only) ──────────────── */}
      <FemLegend />
      <AnsysLegend />
      <ConductionLegend />

      {/* ── Simulation playback bar ───────────────────────────────────────── */}
      {tab !== "figures" && (
        <SimBar
          totalSegments={simTotalRef.current}
          onSeek={seekToProgress}
        />
      )}



      {/* ── Floating Transform Panel ───────────────────────────────────────── */}
      <AnimatePresence>
        {showTransformPanel && (
          <motion.div
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            transition={{ duration: 0.18 }}
            className="absolute bottom-6 left-0 right-0 flex justify-center pointer-events-none z-10"
            style={{ paddingLeft: PANEL_W }}
          >
            <div
              data-doc="transformbar"
              ref={barRef}
              className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1.5 mx-4 max-w-[calc(100%-2rem)] px-3 py-2 rounded-2xl glass shadow-2xl pointer-events-auto border border-white/10 dark:border-white/5 backdrop-blur-md bg-background/25"
            >
              
              {/* Reset */}
              <button
                type="button"
                onClick={resetTr}
                title={t("model.reset")}
                className="p-1.5 rounded-lg hover:bg-accent/40 text-muted-foreground hover:text-foreground transition-colors flex items-center gap-1.5 text-[11px] font-medium"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t("model.reset")}</span>
              </button>



              <div className="w-[1px] h-5 bg-border/60" />

              {/* Dimensions — toggle + what-to-show popover */}
              <DimensionsControl
                dim3d={dim3d}
                setDim3d={setDim3d}
                toggleItem={toggleDim}
                electrodesOn={scaffold.electrodes_enabled}
              />

              <div className="w-[1px] h-5 bg-border/60" />

              {/* Conduction hints — current flow, necks, electrodes */}
              <ConductionToggle />

              <div className="w-[1px] h-5 bg-border/60" />

              {/* Place on Bed Checkbox */}
              <label className="flex items-center gap-2 cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
                <input
                  type="checkbox"
                  checked={transform.place_on_bed}
                  onChange={(e) => setTr({ place_on_bed: e.target.checked })}
                  className="rounded border-border/80 text-primary focus:ring-primary/20 bg-background/40 w-3.5 h-3.5"
                />
                <span>{t("model.drop_z")}</span>
              </label>

              <div className="w-[1px] h-5 bg-border/60" />

              {/* XY Placement Buttons */}
              <div className="flex items-center gap-1">
                {(["corner", "center", "keep"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setTr({ xy: mode })}
                    title={t(`model.xy_${mode}_tip`)}
                    className={cn(
                      "px-2 py-0.5 rounded-md text-[10px] font-medium transition-colors border whitespace-nowrap",
                      transform.xy === mode
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-card/30 border-border/50 text-muted-foreground hover:text-foreground hover:bg-accent/40"
                    )}
                  >
                    {t(`model.xy_${mode}`)}
                  </button>
                ))}
              </div>

              <div className="w-[1px] h-5 bg-border/60" />

              {/* Angle sliders/numeric inputs */}
              <div className="flex items-center gap-2">
                {(["rx", "ry", "rz"] as const).map((axis) => {
                  const label = axis === "rx" ? "X" : axis === "ry" ? "Y" : "Z";
                  const val = transform[axis];
                  
                  // Increment / decrement handlers
                  const handleIncrement = () => {
                    let next = val + 5;
                    if (next > 180) next -= 360;
                    setTr({ [axis]: next });
                  };
                  const handleDecrement = () => {
                    let next = val - 5;
                    if (next < -180) next += 360;
                    setTr({ [axis]: next });
                  };
                  
                  return (
                    <div key={axis} className="flex items-center gap-1">
                      <span className="text-[11px] font-bold text-muted-foreground">{label}</span>
                      <div className="flex items-center rounded-lg border border-border/80 bg-background/40 px-1 py-0.5 h-7">
                        <button
                          type="button"
                          onClick={handleDecrement}
                          className="text-[10px] text-muted-foreground hover:text-foreground px-1 h-full flex items-center justify-center font-bold"
                        >
                          −
                        </button>
                        <NumberField
                          value={val}
                          min={-180}
                          max={180}
                          step={5}
                          digits={0}
                          onChange={(v) => setTr({ [axis]: v })}
                          className="w-9 text-[11px] font-semibold text-center border-0 focus:ring-0 p-0 h-full text-foreground"
                        />
                        <span className="text-[10px] text-muted-foreground select-none pr-1">°</span>
                        <button
                          type="button"
                          onClick={handleIncrement}
                          className="text-[10px] text-muted-foreground hover:text-foreground px-1 h-full flex items-center justify-center font-bold"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
