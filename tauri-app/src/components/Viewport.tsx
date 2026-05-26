import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { FileText, Loader2, Move3d } from "lucide-react";
import { ThreeScene } from "@/lib/threeScene";
import { sceneRef } from "@/lib/sceneRef";
import { SimBar } from "@/components/SimBar";
import { OrientationGizmo } from "@/components/OrientationGizmo";
import { draggingMaterial } from "@/components/tabs/MaterialTab";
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
export function Viewport() {
  const canvasRef  = useRef<HTMLCanvasElement>(null);
  const localScene = useRef<ThreeScene | null>(null);
  const gizmoRefs  = useRef<Array<HTMLElement | null>>(Array(6).fill(null));

  // ── Local state: mesh build progress (two transitions per build, no RAF cost)
  const [buildMsg, setBuildMsg] = useState<string | null>(null);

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

  const setMaterial  = useApp((s) => s.setMaterial);
  const setSubstrate = useApp((s) => s.setSubstrate);

  const sim    = useApp((s) => s.sim);
  const setSim = useApp((s) => s.setSim);

  const simFloatRef   = useRef(0);
  const simTotalRef   = useRef(0);
  const simPlayingRef = useRef(false);
  const simSpeedRef   = useRef(sim.speed);
  simPlayingRef.current = sim.playing;
  simSpeedRef.current   = sim.speed;

  // Track which fileName we've already auto-fitted — so re-generating a scaffold
  // with changed parameters does NOT snap the camera back (only a genuinely new
  // file or first-ever load should auto-fit).
  const fittedFileName = useRef<string | null>(null);

  // ── Mount / unmount Three.js once ─────────────────────────────────────────
  useEffect(() => {
    if (!canvasRef.current) return;
    const scene = new ThreeScene(theme);
    scene.setStatsCallback(setStats);
    scene.setGizmoRefs(gizmoRefs.current);
    scene.attach(canvasRef.current);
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
  useEffect(() => { localScene.current?.setMaterial(material);  }, [material]);
  useEffect(() => { localScene.current?.setRender(render);      }, [render]);
  useEffect(() => { localScene.current?.setTransform(transform);}, [transform]);
  useEffect(() => { localScene.current?.setShowGrid(showGrid);  }, [showGrid]);
  useEffect(() => { localScene.current?.setSubstrate(substrate);}, [substrate]);
  useEffect(() => { localScene.current?.setTheme(theme);        }, [theme]);

  // ── Rebuild mesh — debounced 120 ms, shows frosted overlay while in flight ─
  useEffect(() => {
    if (!parsed || sim.mode) {
      localScene.current?.setMesh(null);
      setBuildMsg(null);
      if (!parsed) fittedFileName.current = null;
      return;
    }

    let cancelled = false;

    const timer = setTimeout(async () => {
      if (cancelled) return;

      // Show overlay only once the IPC call actually starts
      const cmd = brepPrev ? "build_brep_preview" : "build_mesh";
      setBuildMsg(brepPrev ? "Building B-Rep preview…" : "Building mesh…");

      try {
        const data = await invoke<MeshData>(cmd, {
          parsed,
          params: tube,
          showTravel,
          sectionVisible: sectionVisibilityMask(secVis),
          layerMin,
          layerMax,
        });
        if (!cancelled) {
          setBuildMsg(null);
          localScene.current?.setMesh(data);
          if (fittedFileName.current !== fileName) {
            localScene.current?.fitToBounds();
            fittedFileName.current = fileName;
          }
        }
      } catch (e) {
        console.error("mesh build failed:", e);
        if (!cancelled) setBuildMsg(null);
      }
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      setBuildMsg(null);
    };
  }, [parsed, tube, showTravel, brepPrev, layerMin, layerMax, secVis, sim.mode, fileName]);

  // ── Enter / exit simulation mode ──────────────────────────────────────────
  useEffect(() => {
    const scene = localScene.current;
    if (!scene) return;
    if (sim.mode && parsed) {
      const substrateLift = (transform.place_on_bed && substrate.enabled)
        ? substrate.thickness : 0;
      const zOffset = transform.place_on_bed
        ? -(parsed.bounds_min[2] - scaffold.filament_diameter / 2) + substrateLift : 0;
      const totalDist = scene.setSimSegments(parsed.segments, showTravel, {
        filamentDiameter: scaffold.filament_diameter,
        layerSpacing:     scaffold.layer_spacing,
        material,
        zOffset,
      });
      simTotalRef.current = totalDist;
      simFloatRef.current = 0;
      scene.setSimProgress(0);
      setSim({ progress: 0, playing: false });
    } else {
      scene.clearSim();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim.mode, parsed, showTravel, scaffold.filament_diameter, scaffold.layer_spacing,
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
      const total = simTotalRef.current;
      if (total === 0) { setSim({ playing: false }); return; }
      simFloatRef.current = Math.min(simFloatRef.current + simSpeedRef.current * dt, total);
      localScene.current?.setSimProgress(simFloatRef.current);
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

  // ── Seek callback ─────────────────────────────────────────────────────────
  const seekToProgress = useCallback((p: number) => {
    const total = simTotalRef.current;
    simFloatRef.current = p * total;
    localScene.current?.setSimProgress(simFloatRef.current);
    setSim({ progress: p, playing: false });
  }, [setSim]);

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

      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
        onDragOver={(e) => { if (draggingMaterial) e.preventDefault(); }}
        onDrop={(e) => {
          if (!draggingMaterial) return;
          e.preventDefault();
          const target = localScene.current?.pickObjectAt(e.clientX, e.clientY);
          if (target === "substrate") {
            // Apply material colour to substrate tint
            setSubstrate({ color: draggingMaterial.override_color ? draggingMaterial.color : "#ddeeff" });
          } else if (target === "model") {
            setMaterial({ ...draggingMaterial });
          }
        }}
      />

      {/* ── Empty-state hint ─────────────────────────────────────────────── */}
      {!fileName && (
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
            <h3 className="text-base font-semibold">Open a G-code file</h3>
            <p className="text-[12px] text-muted-foreground">
              or use the <span className="text-foreground/80 font-medium">Build</span>{" "}
              tab to generate a scaffold
            </p>
            <div className="flex items-center gap-1.5 mt-1 text-[11px] text-muted-foreground">
              <Move3d className="w-3.5 h-3.5" />
              <span>Left drag orbits · Middle pans · Scroll zooms</span>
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

      {/* ── Orientation gizmo (position handled in OrientationGizmo.tsx) ─── */}
      <OrientationGizmo
        refsRef={gizmoRefs}
        onSnapTo={(id) => localScene.current?.snapToAxis(id)}
      />

      {/* ── Simulation playback bar ───────────────────────────────────────── */}
      <SimBar
        totalSegments={simTotalRef.current}
        onSeek={seekToProgress}
      />
    </div>
  );
}
