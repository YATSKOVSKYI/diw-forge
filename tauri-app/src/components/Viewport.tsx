import { useCallback, useEffect, useRef } from "react";
import { motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { FileText, Move3d } from "lucide-react";
import { ThreeScene } from "@/lib/threeScene";
import { sceneRef } from "@/lib/sceneRef";
import { SimBar } from "@/components/SimBar";
import { OrientationGizmo } from "@/components/OrientationGizmo";
import {
  sectionVisibilityMask, type MeshData,
} from "@/lib/types";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";

/**
 * 3D viewport — Three.js scene + PBR + MSAA + OrbitControls.
 *
 * The `ThreeScene` instance is created once on mount and torn down on
 * unmount.  React effects only push deltas (new mesh, material updates,
 * grid toggle, theme change) into it — no re-renders touch WebGL state.
 */
export function Viewport() {
  const canvasRef    = useRef<HTMLCanvasElement>(null);
  const localScene   = useRef<ThreeScene | null>(null);
  // DOM refs for the 6 axis balls — populated by <OrientationGizmo> before
  // the mount effect runs (React commits children before parent effects).
  const gizmoRefs = useRef<Array<HTMLElement | null>>(Array(6).fill(null));

  const parsed     = useApp((s) => s.parsed);
  const tube       = useApp((s) => s.tube);
  const scaffold   = useApp((s) => s.scaffold);
  const showTravel = useApp((s) => s.showTravel);
  const brepPrev   = useApp((s) => s.brepPreview);
  const layerMin   = useApp((s) => s.layerMin);
  const layerMax   = useApp((s) => s.layerMax);
  const secVis     = useApp((s) => s.sectionVisible);
  const material   = useApp((s) => s.material);
  const render     = useApp((s) => s.render);
  const transform  = useApp((s) => s.transform);
  const showGrid   = useApp((s) => s.showGrid);
  const substrate  = useApp((s) => s.substrate);
  const theme      = useApp((s) => s.theme);
  const fileName   = useApp((s) => s.fileName);
  const setStats   = useApp((s) => s.setRenderStats);

  // ── Simulation state ────────────────────────────────────────────────────────
  const sim     = useApp((s) => s.sim);
  const setSim  = useApp((s) => s.setSim);

  // Float accumulator for smooth playback (not in Zustand — no re-renders)
  const simFloatRef   = useRef(0);   // current position as distance in mm
  const simTotalRef   = useRef(0);   // total path distance in mm
  const simPlayingRef = useRef(false);
  const simSpeedRef   = useRef(sim.speed);
  simPlayingRef.current = sim.playing;
  simSpeedRef.current   = sim.speed;

  const fittedParsed = useRef<unknown>(null);

  // ── Mount / unmount Three.js once ─────────────────────────────────────────
  useEffect(() => {
    if (!canvasRef.current) return;
    const scene = new ThreeScene(theme);
    scene.setStatsCallback(setStats);
    // Pass orientation-gizmo DOM refs — React commits them before this effect runs.
    scene.setGizmoRefs(gizmoRefs.current);
    scene.attach(canvasRef.current);
    localScene.current = scene;
    sceneRef.set(scene);            // expose to top-bar buttons
    return () => {
      scene.dispose();
      localScene.current = null;
      sceneRef.set(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Push material / grid / theme deltas into the scene ────────────────────
  useEffect(() => { localScene.current?.setMaterial(material); }, [material]);
  useEffect(() => { localScene.current?.setRender(render); }, [render]);
  useEffect(() => { localScene.current?.setTransform(transform); }, [transform]);
  useEffect(() => { localScene.current?.setShowGrid(showGrid); }, [showGrid]);
  useEffect(() => { localScene.current?.setSubstrate(substrate); }, [substrate]);
  useEffect(() => { localScene.current?.setTheme(theme); },      [theme]);

  // ── Rebuild mesh when geometry-affecting inputs change ────────────────────
  // Skip if simulation mode is active (sim uses its own line geometry).
  // Debounced so dragging the diameter slider doesn't spam IPC.
  useEffect(() => {
    if (!parsed || sim.mode) {
      localScene.current?.setMesh(null);
      if (!parsed) fittedParsed.current = null;
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const cmd = brepPrev ? "build_brep_preview" : "build_mesh";
        const data = await invoke<MeshData>(cmd, {
          parsed,
          params: tube,
          showTravel,
          sectionVisible: sectionVisibilityMask(secVis),
          layerMin,
          layerMax,
        });
        if (!cancelled) {
          localScene.current?.setMesh(data);
          if (fittedParsed.current !== parsed) {
            localScene.current?.fitToBounds();
            fittedParsed.current = parsed;
          }
        }
      } catch (e) {
        console.error("mesh build failed:", e);
      }
    }, 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [parsed, tube, showTravel, brepPrev, layerMin, layerMax, secVis, sim.mode]);

  // ── Enter / exit simulation mode ──────────────────────────────────────────
  // Re-runs when tube.diameter changes so bead size stays in sync with the
  // Look-tab tube-diameter slider even while simulation is active.
  useEffect(() => {
    const scene = localScene.current;
    if (!scene) return;

    if (sim.mode && parsed) {
      // Use scaffold's ground-truth filament_diameter and layer_spacing so bead
      // size and Z-squash match the path that was actually generated.
      // tube.diameter is kept as a fallback for imported G-code (no scaffold).
      //
      // zOffset: when place_on_bed is active the 3D mesh is shifted so its
      // bottom touches Z = substrateLift (= substrate.thickness when enabled, else 0).
      // The simulation must apply the same lift so beads rest on the glass surface.
      // Formula mirrors applyModelTransform: -(bounds_min_z - bead_radius) + substrateLift
      const substrateLift = (transform.place_on_bed && substrate.enabled)
        ? substrate.thickness
        : 0;
      const zOffset = transform.place_on_bed
        ? -(parsed.bounds_min[2] - scaffold.filament_diameter / 2) + substrateLift
        : 0;
      const totalDist = scene.setSimSegments(parsed.segments, showTravel, {
        filamentDiameter: scaffold.filament_diameter,
        layerSpacing:     scaffold.layer_spacing,
        material,
        zOffset,
      });
      simTotalRef.current   = totalDist;
      simFloatRef.current   = 0;
      scene.setSimProgress(0);
      setSim({ progress: 0, playing: false });
    } else {
      scene.clearSim();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim.mode, parsed, showTravel, scaffold.filament_diameter, scaffold.layer_spacing, transform.place_on_bed, substrate.enabled, substrate.thickness]);

  // ── Live material sync while simulation is active ─────────────────────────
  // Lightweight: only updates bead surface + colours; does NOT reset playback.
  useEffect(() => {
    if (!sim.mode) return;
    localScene.current?.updateSimMaterial(material);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [material, sim.mode]);

  // ── RAF animation loop for simulation playback ────────────────────────────
  useEffect(() => {
    if (!sim.playing) return;
    let rafId: number;
    let last = performance.now();
    let progressThrottle = 0;

    const tick = (now: number) => {
      if (!simPlayingRef.current) return;

      const dt = (now - last) / 1000;   // seconds since last frame
      last = now;

      const total = simTotalRef.current;   // total path in mm
      if (total === 0) { setSim({ playing: false }); return; }

      // simSpeedRef.current is now mm/s — physically meaningful speed
      simFloatRef.current = Math.min(simFloatRef.current + simSpeedRef.current * dt, total);
      localScene.current?.setSimProgress(simFloatRef.current);

      // Throttle Zustand updates to ~15 fps so the progress bar renders
      // without causing 60 re-renders/sec for the whole app.
      if (now - progressThrottle > 66) {
        setSim({ progress: simFloatRef.current / total });
        progressThrottle = now;
      }

      if (simFloatRef.current >= total) {
        setSim({ playing: false, progress: 1 });
        localScene.current?.setSimProgress(total);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [sim.playing, setSim]);

  // ── Seek callback exposed to SimBar ───────────────────────────────────────
  const seekToProgress = useCallback((p: number) => {
    const total = simTotalRef.current;
    simFloatRef.current = p * total;        // distance in mm
    localScene.current?.setSimProgress(simFloatRef.current);
    setSim({ progress: p, playing: false });
  }, [setSim]);

  return (
    <div className="absolute inset-0 bg-background overflow-hidden">
      {/* Faint dotted-pattern backdrop */}
      <div
        className={cn(
          "absolute inset-0",
          "[background-image:radial-gradient(circle_at_1px_1px,hsl(var(--muted-foreground)/0.15)_1px,transparent_0)]",
          "[background-size:18px_18px]",
        )}
        aria-hidden
      />

      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
      />

      {/* Empty-state hint — flex-centred in the viewport area (not the full window) */}
      {!fileName && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className={cn(
              "flex flex-col items-center gap-3",
              "px-8 py-6 rounded-2xl",
              "glass shadow-2xl shadow-black/20",
              "max-w-[420px] text-center",
            )}
          >
            <div className="w-12 h-12 rounded-xl bg-primary/15 flex items-center justify-center">
              <FileText className="w-6 h-6 text-primary" />
            </div>
            <h3 className="text-base font-semibold">Open a G-code file</h3>
            <p className="text-[12px] text-muted-foreground">
              or use the <span className="text-foreground/80 font-medium">Build</span>{" "}
              tab to generate a scaffold
            </p>
            <div className="flex items-center gap-1.5 mt-1 text-[11px] text-muted-foreground">
              <Move3d className="w-3.5 h-3.5" />
              <span>Left drag orbits  ·  Middle pans  ·  Scroll zooms</span>
            </div>
          </motion.div>
        </div>
      )}

      {/* Orientation gizmo — bottom-left, DOM-driven, zero re-renders */}
      <OrientationGizmo
        refsRef={gizmoRefs}
        onSnapTo={(id) => localScene.current?.snapToAxis(id)}
      />

      {/* Simulation playback bar — slides in when sim mode is active */}
      <SimBar
        totalSegments={simTotalRef.current}
        onSeek={seekToProgress}
      />
    </div>
  );
}
