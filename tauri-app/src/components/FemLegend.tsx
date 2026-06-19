// FEM colour-bar legend — floating, viewport-anchored (right side).
//
// Shows one colour bar per active field layer (potential V, |J| for vectors /
// streamlines, …) with min/max labels, so the rainbow colours are readable.
// Reads transient legend entries from the store (set by FemSimulation).

import { useApp } from "@/store";
import { useTranslation } from "react-i18next";

// Matches `rainbow()` in lib/femViz.ts: t=0 → blue (hue 240°), t=1 → red (0°).
// Vertical bar: top = max (red), bottom = min (blue).
const RAINBOW_CSS =
  "linear-gradient(to top, hsl(240,100%,50%), hsl(180,100%,50%), hsl(120,100%,50%), hsl(60,100%,50%), hsl(0,100%,50%))";

export function FemLegend() {
  const { t } = useTranslation();
  const tab = useApp((s) => s.tab);
  const legend = useApp((s) => s.femLegend);

  if (tab !== "fem" || !legend || legend.length === 0) return null;

  return (
    <div className="absolute top-28 right-4 z-10 flex flex-col gap-2 pointer-events-none">
      {legend.map((e, i) => (
        <div
          key={i}
          className="rounded-lg border border-white/10 bg-background/55 backdrop-blur-md px-2 py-2 shadow-lg"
        >
          <div className="text-[9px] font-semibold text-foreground/90 mb-1.5 max-w-[120px] leading-tight">
            {e.title}
          </div>

          {e.kind === "rainbow" && (
            <div className="flex items-stretch gap-1.5">
              {/* Bar with tick marks; labels run max (top) → min (bottom). */}
              <div className="relative" style={{ height: BAR_H }}>
                <div className="w-3 h-full rounded-sm" style={{ background: RAINBOW_CSS }} />
                {ticks(e.min, e.max).map((_, i, arr) => (
                  <span
                    key={i}
                    className="absolute -right-[3px] w-[6px] h-px bg-foreground/40"
                    style={{ top: `${(i / (arr.length - 1)) * 100}%` }}
                  />
                ))}
              </div>
              <div className="relative text-[9px] font-mono text-muted-foreground" style={{ height: BAR_H }}>
                {ticks(e.min, e.max).map((v, i, arr) => {
                  const top = (i / (arr.length - 1)) * 100;
                  const edge = i === 0 || i === arr.length - 1;
                  return (
                    <span
                      key={i}
                      className={edge ? "text-foreground/80 absolute -translate-y-1/2 whitespace-nowrap" : "absolute -translate-y-1/2 whitespace-nowrap"}
                      style={{ top: `${top}%` }}
                    >
                      {fmt(v)}
                      {i === 0 && e.unit ? ` ${e.unit}` : ""}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {e.kind === "fixed" && (
            <div className="flex items-center gap-1.5">
              <span
                className="w-4 h-4 rounded-sm border border-white/20"
                style={{ background: e.color ?? "#ffffff" }}
              />
              <span className="text-[9px] text-muted-foreground">{t("fem_sim.fixed_colour")}</span>
            </div>
          )}

          {e.kind === "direction" && (
            <div className="space-y-0.5 text-[9px] font-mono">
              <Swatch c="#ff5555" label="X" />
              <Swatch c="#55ff55" label="Y" />
              <Swatch c="#5588ff" label="Z" />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function Swatch({ c, label }: { c: string; label: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-3 h-3 rounded-sm border border-white/20" style={{ background: c }} />
      <span className="text-muted-foreground">{label}</span>
    </div>
  );
}

// Bar height (px) and number of tick graduations.
const BAR_H = 110;
const TICKS = 6;

/** Evenly-spaced tick values from max (index 0, top) down to min (bottom). */
function ticks(min?: number, max?: number): number[] {
  const a = min ?? 0;
  const b = max ?? 0;
  const out: number[] = [];
  for (let i = 0; i < TICKS; i++) {
    const t = i / (TICKS - 1); // 0 → top (max), 1 → bottom (min)
    out.push(b + (a - b) * t);
  }
  return out;
}

function fmt(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e5)) return v.toExponential(1);
  return v.toPrecision(3);
}
