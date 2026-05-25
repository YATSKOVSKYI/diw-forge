import { useEffect, useRef } from "react";
import { motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { FileText, Move3d } from "lucide-react";
import { ThreeScene } from "@/lib/threeScene";
import { sceneRef } from "@/lib/sceneRef";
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
  const canvasRef  = useRef<HTMLCanvasElement>(null);
  const localScene = useRef<ThreeScene | null>(null);

  const parsed     = useApp((s) => s.parsed);
  const tube       = useApp((s) => s.tube);
  const showTravel = useApp((s) => s.showTravel);
  const brepPrev   = useApp((s) => s.brepPreview);
  const layerMin   = useApp((s) => s.layerMin);
  const layerMax   = useApp((s) => s.layerMax);
  const secVis     = useApp((s) => s.sectionVisible);
  const material   = useApp((s) => s.material);
  const render     = useApp((s) => s.render);
  const showGrid   = useApp((s) => s.showGrid);
  const theme      = useApp((s) => s.theme);
  const fileName   = useApp((s) => s.fileName);
  const setStats   = useApp((s) => s.setRenderStats);

  // ── Mount / unmount Three.js once ─────────────────────────────────────────
  useEffect(() => {
    if (!canvasRef.current) return;
    const scene = new ThreeScene(theme);
    scene.setStatsCallback(setStats);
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
  useEffect(() => { localScene.current?.setShowGrid(showGrid); }, [showGrid]);
  useEffect(() => { localScene.current?.setTheme(theme); },      [theme]);

  // ── Rebuild mesh when geometry-affecting inputs change ────────────────────
  // Debounced so dragging the diameter slider doesn't spam IPC.
  useEffect(() => {
    if (!parsed) {
      localScene.current?.setMesh(null);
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
          localScene.current?.fitToBounds();
        }
      } catch (e) {
        console.error("mesh build failed:", e);
      }
    }, 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [parsed, tube, showTravel, brepPrev, layerMin, layerMax, secVis]);

  return (
    <div className="relative flex-1 h-full bg-background overflow-hidden">
      {/* Faint dotted-pattern backdrop — gives the viewport visual depth
          when nothing is loaded */}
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

      {!fileName && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
          className={cn(
            "absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2",
            "flex flex-col items-center gap-3",
            "px-8 py-6 rounded-2xl",
            "glass shadow-2xl shadow-black/20",
            "max-w-[420px] text-center pointer-events-none",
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
      )}
    </div>
  );
}
