// The colour window: the two numbers that decide whether a field plot says
// anything, set against the distribution they have to cover.
//
// Lifted out of the Results tab because it is the control the pictures live or
// die by, and because it can then be looked at on its own (`colourwindow.html`,
// dev only) without a gigabyte field export in the way.

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as ag from "@/lib/ansysGrid";
import { colormapCssGradient } from "@/lib/ansysViz";
import type { ColormapPreset } from "@/lib/types";
import { cn } from "@/lib/utils";
import { NumberField } from "@/components/ui/NumberField";

/**
 * The colour window, laid over the distribution it has to cover.
 *
 * The two numbers that decide whether a field plot says anything are the ends
 * of the colour scale, and they are not a matter of taste. |J| inside a
 * conductor is strongly left-skewed: a narrow band holds most of the volume
 * while a tail runs decades below it. Open the window on the full range and
 * nearly every cell lands in one or two bands — the picture comes out a single
 * flat colour and the reader learns nothing. Close it too far and the tail
 * saturates and stops being readable.
 *
 * So the histogram is not decoration here: it is the thing you are aiming at.
 * Drag the handles, or type the ends; the shaded span is what the colormap is
 * spread across, and the bars outside it are the volume being clamped flat.
 * The line underneath says how much of the conductor the busiest single band
 * holds, which is the number that decides whether the picture will read at all.
 */
export function ColourWindow({
  stats,
  kind,
  lo,
  hi,
  levels,
  colormap,
  reverse,
  onChange,
}: {
  stats: ag.FieldStats;
  kind: ag.AnsysFieldKind;
  lo: number;
  hi: number;
  levels: number;
  colormap: ColormapPreset;
  reverse: boolean;
  onChange: (lo: number, hi: number) => void;
}) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<"lo" | "hi" | null>(null);
  const [dragging, setDragging] = useState<"lo" | "hi" | null>(null);

  const counts = stats.histCounts ?? [];
  const edges = stats.histEdges ?? [];
  if (counts.length === 0 || edges.length < 2) return null;

  // The axis is the histogram's own span (p0.1..p99.9, so one outlier cell
  // cannot squash the distribution into the first bin), widened whenever the
  // window reaches past it — a handle parked invisibly against the edge is a
  // control the user cannot get back.
  const axLo = Math.min(edges[0], lo);
  const axHi = Math.max(edges[edges.length - 1], hi);
  const useLog = stats.histLog && axLo > 0 && axHi > axLo;

  const tOf = (v: number) => {
    if (!(axHi > axLo)) return 0;
    const f = useLog && v > 0
      ? (Math.log(v) - Math.log(axLo)) / (Math.log(axHi) - Math.log(axLo))
      : (v - axLo) / (axHi - axLo);
    return Math.min(1, Math.max(0, f));
  };
  const vOf = (f: number) => {
    const c = Math.min(1, Math.max(0, f));
    return useLog
      ? Math.exp(Math.log(axLo) + (Math.log(axHi) - Math.log(axLo)) * c)
      : axLo + (axHi - axLo) * c;
  };

  const tLo = tOf(lo);
  const tHi = tOf(hi);

  /** Volume inside the window, and the share held by its busiest band.
   *  Cells are all the same size, so a count fraction is a volume fraction. */
  const total = counts.reduce((a, b) => a + b, 0) || 1;
  // A continuous ramp has no bands, so there is no busiest one to report; the
  // question only means something once the scale is stepped.
  const banded = levels >= 2;
  let inside = 0;
  const bands = Math.max(2, Math.round(levels || 0));
  const bandCounts = new Array(banded ? bands : 1).fill(0);
  for (let i = 0; i < counts.length; i++) {
    const mid = useLog
      ? Math.sqrt(Math.max(edges[i], 1e-30) * Math.max(edges[i + 1], 1e-30))
      : (edges[i] + edges[i + 1]) / 2;
    if (mid < lo || mid > hi) continue;
    inside += counts[i];
    if (banded) {
      const f = hi > lo
        ? useLog && lo > 0
          ? (Math.log(mid) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))
          : (mid - lo) / (hi - lo)
        : 0;
      bandCounts[Math.round(Math.min(1, Math.max(0, f)) * (bands - 1))] += counts[i];
    } else {
      bandCounts[0] += counts[i];
    }
  }
  const busiest = Math.max(...bandCounts) / total;

  const fracFromEvent = (clientX: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  /** Keep the ends apart by a bin, so the window can never collapse to a point
   *  the drag cannot reopen. */
  const gap = (axHi - axLo) / Math.max(counts.length, 1);
  const apply = (which: "lo" | "hi", f: number) => {
    // Four significant figures: a dragged handle otherwise stores the pixel it
    // landed on to fifteen decimals, which then has to be read in a text field.
    const v = Number(vOf(f).toPrecision(4));
    if (which === "lo") onChange(Math.min(v, hi - gap * 0.5), hi);
    else onChange(lo, Math.max(v, lo + gap * 0.5));
  };
  /** Decimals worth showing at this magnitude. */
  const digitsFor = (v: number) => {
    const a = Math.abs(v);
    if (a >= 1000) return 0;
    if (a >= 10) return 1;
    if (a >= 1) return 2;
    return 4;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const f = fracFromEvent(e.clientX);
    const which = Math.abs(f - tLo) <= Math.abs(f - tHi) ? "lo" : "hi";
    dragRef.current = which;
    setDragging(which);
    e.currentTarget.setPointerCapture(e.pointerId);
    apply(which, f);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    apply(dragRef.current, fracFromEvent(e.clientX));
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    setDragging(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const W = 100;
  const H = 34;
  const peak = Math.max(1, ...counts);

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between">
        <span className="text-[11px] text-muted-foreground leading-none">
          {t("resg.colour_window")}
        </span>
        <span className="text-[8px] text-muted-foreground">
          {stats.histLog ? t("resg.hist_log") : t("resg.hist_linear")}
        </span>
      </div>

      <div
        ref={trackRef}
        className="relative select-none touch-none cursor-ew-resize"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-[54px] block">
          {/* Bars are placed by their real edges, not by index, so the axis can
              widen for an out-of-range handle without the distribution sliding. */}
          {counts.map((c, i) => {
            const x0 = tOf(edges[i]) * W;
            const x1 = tOf(edges[i + 1]) * W;
            const mid = (x0 + x1) / 2;
            const within = mid >= tLo * W && mid <= tHi * W;
            return (
              <rect
                key={i}
                x={x0}
                y={H - (c / peak) * H}
                width={Math.max(x1 - x0 - 0.08, 0.12)}
                height={(c / peak) * H}
                className={within ? "fill-primary/80" : "fill-muted-foreground/25"}
              />
            );
          })}
          <rect
            x={tLo * W}
            width={Math.max((tHi - tLo) * W, 0.2)}
            y={0}
            height={H}
            className="fill-primary/10"
          />
          {([["lo", tLo], ["hi", tHi]] as const).map(([which, f]) => (
            <line
              key={which}
              x1={f * W}
              x2={f * W}
              y1={0}
              y2={H}
              strokeWidth={dragging === which ? 1.2 : 0.7}
              vectorEffect="non-scaling-stroke"
              className={dragging === which ? "stroke-amber-300" : "stroke-foreground/70"}
            />
          ))}
        </svg>

        {/* The bands the window is actually painted in, aligned under it. */}
        <div className="h-2 mt-0.5 rounded-sm overflow-hidden bg-muted/20">
          <div
            className="h-full"
            style={{
              marginLeft: `${tLo * 100}%`,
              width: `${Math.max((tHi - tLo) * 100, 1)}%`,
              backgroundImage: colormapCssGradient(colormap, reverse, 12, levels, "to right"),
            }}
          />
        </div>
      </div>

      {/* The axis the handles run along — the window's own values live in the
          fields below, so they are not repeated here. */}
      <div className="flex justify-between text-[8px] font-mono text-muted-foreground -mt-0.5">
        <span>{ag.fmtField(axLo, kind, 2)}</span>
        <span>{ag.fmtField(axHi, kind, 2)}</span>
      </div>

      <div className="flex items-center gap-1.5">
        <NumberField
          value={lo}
          onChange={(v) => onChange(Math.min(v, hi - gap * 0.5), hi)}
          step={gap}
          digits={digitsFor(lo)}
          aria-label={t("resg.window_min")}
          className="text-[10px] flex-1 min-w-0"
        />
        <NumberField
          value={hi}
          onChange={(v) => onChange(lo, Math.max(v, lo + gap * 0.5))}
          step={gap}
          digits={digitsFor(hi)}
          aria-label={t("resg.window_max")}
          className="text-[10px] flex-1 min-w-0"
        />
        <span className="text-[9px] font-mono text-muted-foreground shrink-0">
          {ag.FIELD_UNITS[kind]}
        </span>
      </div>

      <div className="grid grid-cols-4 gap-1">
        {(
          [
            ["p1–p99", stats.percentiles[0], stats.percentiles[6]],
            ["p5–p95", stats.percentiles[1], stats.percentiles[5]],
            ["p25–p99.9", stats.percentiles[2], stats.percentiles[7]],
            [t("resg.range_full"), stats.min, stats.max],
          ] as const
        ).map(([label, a, b]) => (
          <button
            key={label}
            type="button"
            onClick={() => onChange(a, b > a ? b : a + 1)}
            className={cn(
              "py-1 text-[8px] font-semibold rounded-md border transition-colors",
              Math.abs(lo - a) < 1e-9 && Math.abs(hi - b) < 1e-9
                ? "border-primary/60 bg-primary/15 text-foreground"
                : "border-border/40 text-muted-foreground hover:text-foreground hover:bg-secondary/40",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <p className="text-[9px] text-muted-foreground leading-normal">
        {banded
          ? t("resg.window_report", {
              inside: ((100 * inside) / total).toFixed(0),
              busiest: (100 * busiest).toFixed(0),
            })
          : t("resg.window_report_smooth", { inside: ((100 * inside) / total).toFixed(0) })}
      </p>
      {banded && busiest > 0.5 && (
        <p className="text-[9px] text-amber-300/90 leading-normal">{t("resg.window_flat")}</p>
      )}
    </div>
  );
}
