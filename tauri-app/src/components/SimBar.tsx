/**
 * SimBar — animated playback control overlay that sits at the bottom of the
 * viewport when simulation mode is active.
 *
 * Layout (bottom → top):
 *   ┌─────────────────────────────────────────────────────────────┐
 *   │  ▶ PLAY  ↺ RESET  ──────[progress]──────  1000/12345  1×   │
 *   └─────────────────────────────────────────────────────────────┘
 */
import { useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Play, Pause, RotateCcw, Gauge } from "lucide-react";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";

// Speed presets in mm/s.  ×1 ≈ 60 mm/s matches a real mid-speed ceramic printer.
const SPEED_PRESETS = [
  { label: "×¼",  value: 15  },   //  15 mm/s — very slow detail
  { label: "×½",  value: 30  },   //  30 mm/s — slow
  { label: "×1",  value: 60  },   //  60 mm/s — real-time (typical ceramic/FDM)
  { label: "×2",  value: 120 },   // 120 mm/s
  { label: "×5",  value: 300 },   // 300 mm/s
  { label: "×10", value: 600 },   // 600 mm/s — fast overview
];

interface Props {
  /** Total segment count (from sim setup). */
  totalSegments: number;
  /** Called when the user drags/clicks the progress bar. */
  onSeek: (progress: number) => void;
}

export function SimBar({ totalSegments, onSeek }: Props) {
  const sim    = useApp((s) => s.sim);
  const setSim = useApp((s) => s.setSim);

  const trackRef = useRef<HTMLDivElement>(null);

  if (!sim.mode) return null;

  const progress    = Math.min(Math.max(sim.progress, 0), 1);
  const currentMm   = progress * totalSegments;          // totalSegments = totalDist mm
  const currentSeg  = Math.round(progress * totalSegments);

  // ── Progress bar interaction ───────────────────────────────────────────────
  function pointerOnTrack(e: React.PointerEvent) {
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const p    = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    onSeek(p);

    // Capture pointer so drag works outside the element
    trackRef.current.setPointerCapture(e.pointerId);
  }

  function pointerMoveOnTrack(e: React.PointerEvent) {
    if (e.buttons === 0 || !trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const p    = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    onSeek(p);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  function togglePlay() {
    if (sim.progress >= 1) {
      // At end — restart
      onSeek(0);
      setSim({ playing: true });
    } else {
      setSim({ playing: !sim.playing });
    }
  }

  function reset() {
    onSeek(0);
    setSim({ playing: false });
  }

  return (
    <AnimatePresence>
      {sim.mode && (
        <motion.div
          key="simbar"
          initial={{ y: 80, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit  ={{ y: 80, opacity: 0 }}
          transition={{ type: "spring", stiffness: 340, damping: 32 }}
          className={cn(
            "absolute bottom-3 left-1/2 -translate-x-1/2",
            "w-[min(680px,calc(100%-32px))]",
            "glass shadow-2xl shadow-black/30",
            "rounded-2xl border border-border/50",
            "px-4 py-3",
          )}
        >
          <div className="flex items-center gap-3">

            {/* Play / Pause */}
            <button
              type="button"
              onClick={togglePlay}
              title={sim.playing ? "Pause" : "Play"}
              className={cn(
                "flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center",
                "transition-colors",
                sim.playing
                  ? "bg-primary text-primary-foreground hover:bg-primary/90"
                  : "bg-secondary/80 text-foreground hover:bg-accent",
              )}
            >
              {sim.playing
                ? <Pause  className="w-4 h-4" />
                : <Play   className="w-4 h-4" />}
            </button>

            {/* Reset */}
            <button
              type="button"
              onClick={reset}
              title="Reset to start"
              className={cn(
                "flex-shrink-0 w-8 h-8 rounded-xl flex items-center justify-center",
                "bg-secondary/60 text-muted-foreground hover:text-foreground hover:bg-accent",
                "transition-colors",
              )}
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>

            {/* Progress track */}
            <div className="flex-1 flex flex-col gap-1 min-w-0">
              {/* Track */}
              <div
                ref={trackRef}
                role="slider"
                aria-valuemin={0}
                aria-valuemax={totalSegments}
                aria-valuenow={currentSeg}
                tabIndex={0}
                className="relative h-2 rounded-full bg-secondary/70 cursor-pointer group"
                onPointerDown={pointerOnTrack}
                onPointerMove={pointerMoveOnTrack}
                onKeyDown={(e) => {
                  const step = 0.01;
                  if (e.key === "ArrowRight") onSeek(Math.min(progress + step, 1));
                  if (e.key === "ArrowLeft")  onSeek(Math.max(progress - step, 0));
                }}
              >
                {/* Filled portion */}
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-primary transition-none"
                  style={{ width: `${progress * 100}%` }}
                />
                {/* Thumb */}
                <div
                  className={cn(
                    "absolute top-1/2 -translate-y-1/2 -translate-x-1/2",
                    "w-3.5 h-3.5 rounded-full bg-primary border-2 border-background",
                    "shadow-md opacity-0 group-hover:opacity-100 transition-opacity",
                  )}
                  style={{ left: `${progress * 100}%` }}
                />
              </div>

              {/* Distance counter */}
              <div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
                <span>{currentMm.toFixed(1)} mm</span>
                <span>{totalSegments.toFixed(0)} mm total</span>
              </div>
            </div>

            {/* Speed selector */}
            <div className="flex-shrink-0 flex items-center gap-1.5">
              <Gauge className="w-3 h-3 text-muted-foreground" />
              <div className="flex gap-px rounded-lg border border-border/60 overflow-hidden bg-secondary/40">
                {SPEED_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setSim({ speed: p.value })}
                    className={cn(
                      "px-2 h-6 text-[10px] font-medium transition-colors",
                      sim.speed === p.value
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground hover:bg-accent/60",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
