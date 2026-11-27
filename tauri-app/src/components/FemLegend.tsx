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
          className="rounded-lg border border-white/10 bg-background/70 backdrop-blur-md px-3 py-2.5 shadow-lg"
        >
          {/* Quantity, unit — the unit lives in the heading (as in ANSYS), so
              the tick column is bare numbers and sets no width of its own. */}
          <div className="text-[12px] font-semibold text-foreground mb-2 max-w-[132px] leading-snug">
            {e.title}
            {e.kind === "rainbow" && e.unit ? <span className="font-normal text-foreground/75">, {e.unit}</span> : null}
          </div>

          {e.kind === "rainbow" && (
            <div className="flex items-stretch gap-2">
              {/* Bar with tick marks; labels run max (top) → min (bottom). */}
              <div className="relative" style={{ height: BAR_H }}>
                <div className="w-4 h-full rounded-sm" style={{ background: RAINBOW_CSS }} />
                {ticks(e.min, e.max).map((_, i, arr) => (
                  <span
                    key={i}
                    className="absolute -right-[3px] w-[6px] h-px bg-foreground/40"
                    style={{ top: `${(i / (arr.length - 1)) * 100}%` }}
                  />
                ))}
              </div>
              <div className="relative text-[11px] font-mono tabular-nums text-foreground/70 pr-1" style={{ height: BAR_H, minWidth: "4.2em" }}>
                {ticks(e.min, e.max).map((v, i, arr) => {
                  const digits = tickDigits(e.min, e.max);
                  const top = (i / (arr.length - 1)) * 100;
                  const edge = i === 0 || i === arr.length - 1;
                  return (
                    <span
                      key={i}
                      className={edge ? "text-foreground absolute -translate-y-1/2 whitespace-nowrap" : "absolute -translate-y-1/2 whitespace-nowrap"}
                      style={{ top: `${top}%` }}
                    >
                      {fmt(v, digits)}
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
              <span className="text-[11px] text-muted-foreground">{t("fem_sim.fixed_colour")}</span>
            </div>
          )}

          {e.kind === "direction" && (
            <div className="space-y-1 text-[11px] font-mono">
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
const BAR_H = 132;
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

/**
 * Decimals shared by every tick of a bar: enough to tell neighbouring ticks
 * apart (one more than the step needs), so the column reads 0.0215 … 0.0043,
 * 0.0000 rather than a mix of 3 significant digits. `null` → exponent form,
 * for bars whose values are tiny or huge.
 */
function tickDigits(min?: number, max?: number): number | null {
  const a = min ?? 0;
  const b = max ?? 0;
  const top = Math.max(Math.abs(a), Math.abs(b));
  if (top !== 0 && (top < 1e-3 || top >= 1e5)) return null;
  const step = Math.abs(b - a) / (TICKS - 1);
  if (!(step > 0)) return 2;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(step)) + 1));
}

function fmt(v: number, digits: number | null): string {
  if (!Number.isFinite(v)) return "—";
  if (digits === null) return v.toExponential(2);
  return (Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v).toFixed(digits);
}
