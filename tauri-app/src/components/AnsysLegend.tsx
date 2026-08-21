// ANSYS results colour-bar legend — floating, viewport-anchored (right side).
//
// Shows the active colormap (matching whatever preset/reverse/log-scale is
// selected in the Results tab) plus min/max labels, and a fixed-colour swatch
// for vectors/streamlines when those layers use a fixed colour instead of the
// scalar colormap. Purely derived from `ansysResults` — no extra store wiring.

import { useApp } from "@/store";
import { useTranslation } from "react-i18next";
import { colormapCssGradient } from "@/lib/ansysViz";
import { FIELD_UNITS, type AnsysFieldKind } from "@/lib/ansysGrid";

const BAR_H = 130;
const TICKS = 6;

export function AnsysLegend() {
  const { t } = useTranslation();
  const tab = useApp((s) => s.tab);
  const r = useApp((s) => s.ansysGrid);
  const fields = useApp((s) => s.ansysFields);
  const activeDs = fields.find((f) => f.id === r.activeId) ?? null;

  if (tab !== "results" || !activeDs || !r.showLegend) return null;

  const kind = activeDs.fieldType as AnsysFieldKind;
  // The bar describes whichever layer the colormap is driving; if every visible
  // layer uses a fixed colour there is nothing for a scale to explain.
  const showScalarBar =
    (r.showGlyphs && r.glyphColorMode === "magnitude") ||
    (r.showStreamlines && r.streamColorMode === "magnitude") ||
    r.showSlice;
  const showVectorSwatch = r.showGlyphs && activeDs.hasVectors && r.glyphColorMode === "fixed";
  const showStreamlineSwatch = r.showStreamlines && activeDs.hasVectors && r.streamColorMode === "fixed";
  if (!showScalarBar && !showVectorSwatch && !showStreamlineSwatch) return null;

  const gradientCss = colormapCssGradient(r.colormap, r.colormapReverse);
  const fieldLabel = t(`results.field_${["voltage", "current_density", "current_magnitude", "electric_field"][kind]}`);

  return (
    <div className="absolute top-28 right-4 z-10 flex flex-col gap-2 pointer-events-none">
      {showScalarBar && (
        <div className="rounded-lg border border-white/10 bg-background/55 backdrop-blur-md px-2 py-2 shadow-lg">
          <div className="text-[9px] font-semibold text-foreground/90 mb-1.5 max-w-[130px] leading-tight">
            {fieldLabel} <span className="text-muted-foreground font-normal">[{FIELD_UNITS[kind]}]</span>
            {r.logScale && r.clampMin > 0 && <span className="text-muted-foreground font-normal"> (log)</span>}
          </div>
          <div className="flex items-stretch gap-1.5">
            <div className="relative" style={{ height: BAR_H }}>
              <div className="w-3 h-full rounded-sm" style={{ background: gradientCss }} />
              {ticks(r.clampMin, r.clampMax, r.logScale).map((_, i, arr) => (
                <span
                  key={i}
                  className="absolute -right-[3px] w-[6px] h-px bg-foreground/40"
                  style={{ top: `${(i / (arr.length - 1)) * 100}%` }}
                />
              ))}
            </div>
            <div className="relative text-[9px] font-mono text-muted-foreground" style={{ height: BAR_H }}>
              {ticks(r.clampMin, r.clampMax, r.logScale).map((v, i, arr) => {
                const top = (i / (arr.length - 1)) * 100;
                const edge = i === 0 || i === arr.length - 1;
                return (
                  <span
                    key={i}
                    className={edge ? "text-foreground/80 absolute -translate-y-1/2 whitespace-nowrap" : "absolute -translate-y-1/2 whitespace-nowrap"}
                    style={{ top: `${top}%` }}
                  >
                    {fmt(v)}
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {showVectorSwatch && (
        <div className="rounded-lg border border-white/10 bg-background/55 backdrop-blur-md px-2 py-2 shadow-lg">
          <div className="text-[9px] font-semibold text-foreground/90 mb-1.5">{t("resg.vectors")}</div>
          <Swatch color={r.glyphColor} />
        </div>
      )}

      {showStreamlineSwatch && (
        <div className="rounded-lg border border-white/10 bg-background/55 backdrop-blur-md px-2 py-2 shadow-lg">
          <div className="text-[9px] font-semibold text-foreground/90 mb-1.5">{t("resg.streamlines")}</div>
          <Swatch color={r.streamColor} />
        </div>
      )}
    </div>
  );
}

function Swatch({ color }: { color: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-4 h-4 rounded-sm border border-white/20" style={{ background: color }} />
    </div>
  );
}

/** Evenly-spaced tick values from max (index 0, top) down to min (bottom),
 *  matching whichever scale (linear/log) is actually driving the colormap. */
function ticks(min: number, max: number, log: boolean): number[] {
  const useLog = log && min > 0 && max > min;
  const out: number[] = [];
  for (let i = 0; i < TICKS; i++) {
    const t = i / (TICKS - 1); // 0 → top (max), 1 → bottom (min)
    if (useLog) {
      const lv = Math.log(max) + (Math.log(min) - Math.log(max)) * t;
      out.push(Math.exp(lv));
    } else {
      out.push(max + (min - max) * t);
    }
  }
  return out;
}

function fmt(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e5)) return v.toExponential(1);
  return v.toPrecision(3);
}
