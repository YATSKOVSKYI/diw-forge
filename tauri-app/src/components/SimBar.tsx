/**
 * SimBar — animated playback control overlay that sits at the bottom of the
 * viewport when simulation mode is active.
 *
 * Layout (bottom → top):
 *   ┌─────────────────────────────────────────────────────────────┐
 *   │  ▶ PLAY  ↺ RESET  ──────[progress]──────  12.3 / 240 mm  1 mm/s  │
 *   └─────────────────────────────────────────────────────────────┘
 *
 * Positioning: the motion.div is full-width (inset-x-0) and uses flex
 * justify-center so the content is always centred in the 3D viewport.
 * Avoiding CSS translate on the motion element prevents Framer Motion
 * from clobbering the horizontal offset when it injects its own y-transform.
 */
import { useTranslation } from "react-i18next";
import { useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Play, Pause, RotateCcw, Gauge } from "lucide-react";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";

// Width of the floating left panels (ActivityBar 60 + Inspector 320).
// Used to offset the SimBar so it centres in the visible 3D area.
const PANEL_W = 60 + 320; // 380 px

// Speed presets in mm/s — from ultra-slow detail review to fast overview.
// Ceramic extrusion is typically 1–15 mm/s; go slower to trace each bead.
const SPEED_PRESETS = [
  { label: "0.25x", value: 0.25 },
  { label: "0.5x",  value: 0.5  },
  { label: "1x",    value: 1.0  },
  { label: "2x",    value: 2.0  },
  { label: "5x",    value: 5.0  },
  { label: "10x",   value: 10.0 },
];

/** Float-safe equality for speed preset highlight. */
const speedEq = (a: number, b: number) => Math.abs(a - b) < 0.001;

interface Props {
  /** Total path distance in mm (from sim setup). */
  totalSegments: number;
  /** Called when the user drags/clicks the progress bar. */
  onSeek: (progress: number) => void;
}

export function SimBar({ totalSegments, onSeek }: Props) {
  const { t } = useTranslation();
  const sim    = useApp((s) => s.sim);
  const setSim = useApp((s) => s.setSim);

  const trackRef = useRef<HTMLDivElement>(null);

  if (!sim.mode) return null;

  const progress   = Math.min(Math.max(sim.progress, 0), 1);
  const currentMm  = progress * totalSegments;
  const currentSeg = Math.round(progress * totalSegments);

  // ── Progress bar interaction ───────────────────────────────────────────────
  function pointerOnTrack(e: React.PointerEvent) {
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const p    = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    onSeek(p);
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
        /*
         * Use inset-x-0 + flex justify-center instead of left-1/2 -translate-x-1/2
         * because Framer Motion replaces the `transform` CSS property when animating
         * `y`, which would clobber Tailwind's translateX(-50%) and push the bar
         * off-centre.  flex justify-center is immune to that issue.
         */
        <motion.div
          key="simbar"
          initial={{ y: 80, opacity: 0 }}
          animate={{ y: 0,  opacity: 1 }}
          exit  ={{ y: 80, opacity: 0 }}
          transition={{ type: "spring", stiffness: 340, damping: 32 }}
          className="absolute bottom-3 flex justify-center px-4 pointer-events-none"
          style={{ left: PANEL_W, right: 0 }}
        >
          <div data-doc="simbar" className={cn(
            "pointer-events-auto w-full max-w-[680px]",
            "glass shadow-2xl shadow-black/30",
            "rounded-2xl border border-border/50",
            "px-4 py-3",
          )}>
            <div className="flex items-center gap-3">

              {/* Play / Pause */}
              <button
                type="button"
                onClick={togglePlay}
                title={sim.playing ? t("simbar.pause") : t("simbar.play")}
                className={cn(
                  "flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center",
                  "transition-colors",
                  sim.playing
                    ? "bg-primary text-primary-foreground hover:bg-primary/90"
                    : "bg-secondary/80 text-foreground hover:bg-accent",
                )}
              >
                {sim.playing
                  ? <Pause className="w-4 h-4" />
                  : <Play  className="w-4 h-4" />}
              </button>

              {/* Reset */}
              <button
                type="button"
                onClick={reset}
                title={t("simbar.reset_tip")}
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
                  <span>{t("simbar.current_mm", { value: currentMm.toFixed(1) })}</span>
                  <span>{t("simbar.total_mm", { value: totalSegments.toFixed(0) })}</span>
                </div>
              </div>

              {/* Speed selector */}
              <div className="flex-shrink-0 flex items-center gap-1">
                <div className="flex flex-col items-center gap-0.5 mr-0.5">
                  <Gauge className="w-3 h-3 text-muted-foreground" />
                  <span className="text-[8px] text-muted-foreground leading-none">{t("simbar.speed")}</span>
                </div>
                <div className="flex gap-px rounded-lg border border-border/60 overflow-hidden bg-secondary/40">
                  {SPEED_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      onClick={() => setSim({ speed: p.value })}
                      className={cn(
                        "px-1.5 h-6 text-[10px] font-medium transition-colors",
                        speedEq(sim.speed, p.value)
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
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
