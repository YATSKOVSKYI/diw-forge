// Volume target: find the value of one parameter that gives a target filament
// volume. Every candidate is measured by Rust on the generated path
// (`measure_scaffolds`, one call per pass), so the answer is right for every
// topology. For the pitch it also offers the clean-tiling value from the same
// algorithm as Suggest (`snap_scaffold_pitch`). Nothing is applied until an
// option is clicked; then it goes into the draft like any other edit.

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { AlertCircle, ChevronDown, Check, Loader2 } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { sanitizeNumeric } from "@/components/ui/NumberField";
import { cn } from "@/lib/utils";
import type { PShapeScaffoldParams } from "@/lib/types";

type Var = "spacing" | "diameter" | "layers" | "length" | "width";
const VARS: Var[] = ["spacing", "diameter", "layers", "length", "width"];
interface Option { value: number; volume: number; clean?: boolean }
interface Result { variable: Var; target: number; options: Option[] }

function patchFor(v: Var, x: number): Partial<PShapeScaffoldParams> {
  switch (v) {
    case "spacing":  return { filament_spacing: x, u_shape_width: x };
    case "diameter": return { filament_diameter: x };
    case "layers":   return { layer_count: Math.round(x) };
    case "length":   return { structure_length: x };
    case "width":    return { structure_width: x };
  }
}

function range(v: Var, p: PShapeScaffoldParams): [number, number] {
  switch (v) {
    case "spacing":  return [p.filament_diameter + 0.01, Math.max(p.filament_diameter + 1, Math.min(p.structure_length, p.structure_width) * 0.5)];
    case "diameter": return [0.05, Math.max(0.06, p.filament_spacing - 0.01)];
    case "layers":   return [1, 100];
    case "length":   return [Math.max(0.5, 2 * p.filament_spacing), 200];
    case "width":    return [Math.max(0.5, 2 * p.filament_spacing), 200];
  }
}

export function VolumeTarget({ params, sanitize, commit, precision }: {
  params: PShapeScaffoldParams;
  sanitize: (p: PShapeScaffoldParams) => PShapeScaffoldParams;
  commit: (patch: Partial<PShapeScaffoldParams>) => void;
  precision: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [variable, setVariable] = useState<Var>("spacing");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);

  const measure = async (xs: number[]) => {
    const cands = xs.map((x) => sanitize({ ...params, ...patchFor(variable, x) }));
    const res = await invoke<({ volume_mm3: number } | null)[]>("measure_scaffolds", { params: cands });
    return res.map((m, i) => (m ? { value: valueOf(variable, cands[i]), volume: m.volume_mm3 / 1000 } : null));
  };

  async function solve() {
    const goal = parseFloat(target);
    if (!Number.isFinite(goal) || goal <= 0) { setError(t("scaffold.invalid_volume")); setResult(null); return; }
    if (!isTauri()) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const [lo, hi] = range(variable, params);
      const integer = variable === "layers";
      const grid = (a: number, b: number, n: number) =>
        integer ? Array.from({ length: Math.round(b - a) + 1 }, (_, i) => a + i)
                : Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
      // Coarse pass over the whole range, then a fine pass around the best.
      const pick = (opts: (Option | null)[]) =>
        opts.filter((o): o is Option => !!o).sort((a, b) => Math.abs(a.volume - goal) - Math.abs(b.volume - goal))[0];
      let best = pick(await measure(grid(lo, hi, 120)));
      if (best && !integer) {
        const step = (hi - lo) / 120;
        const fine = pick(await measure(grid(Math.max(lo, best.value - step), Math.min(hi, best.value + step), 40)));
        if (fine && Math.abs(fine.volume - goal) < Math.abs(best.volume - goal)) best = fine;
      }
      if (!best) { setError(t("scaffold.solve_failed")); return; }
      const options: Option[] = [best];
      if (variable === "spacing") {
        // The clean-tiling pitch nearest the answer — Suggest's own algorithm.
        const snapped = await invoke<PShapeScaffoldParams>("snap_scaffold_pitch", { params: sanitize({ ...params, ...patchFor("spacing", best.value) }) });
        const m = await invoke<{ volume_mm3: number }>("measure_scaffold", { params: sanitize(snapped) }).catch(() => null);
        if (m && Math.abs(snapped.filament_spacing - best.value) > 1e-4) {
          options.push({ value: snapped.filament_spacing, volume: m.volume_mm3 / 1000, clean: true });
        } else if (m) {
          options[0] = { ...best, clean: true };
        }
      }
      setResult({ variable, target: goal, options });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const label = (v: Var) => t(`scaffold.solve_var_${v}`);
  const fmt = (v: Var, x: number) => (v === "layers" ? x.toFixed(0) : `${x.toFixed(precision)} mm`);

  return (
    <Section
      title={
        <button type="button" onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between uppercase tracking-wider">
          <span>{t("scaffold.volume_target")}</span>
          <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", open && "rotate-180")} />
        </button>
      }
    >
      {open && (
        <div className="space-y-2.5">
          <p className="text-[11px] text-muted-foreground leading-snug">{t("scaffold.solver_hint")}</p>
          <div className="space-y-1">
            <p className="text-[10px] text-muted-foreground uppercase tracking-wider">{t("scaffold.solve_for")}</p>
            <div className="flex flex-wrap gap-1">
              {VARS.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => { setVariable(v); setResult(null); }}
                  className={cn(
                    "px-2.5 py-1 text-[11px] font-medium rounded-lg border transition-all",
                    variable === v
                      ? "bg-primary text-primary-foreground border-primary/80"
                      : "bg-transparent border-border/40 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                  )}
                >
                  {label(v)}
                </button>
              ))}
            </div>
          </div>
          <div className="flex gap-1.5 items-center">
            <div className="relative flex-1">
              <input
                type="text"
                value={target}
                inputMode="decimal"
                onChange={(e) => setTarget(sanitizeNumeric(e.target.value))}
                onKeyDown={(e) => { if (e.key === "Enter") solve(); }}
                placeholder={t("scaffold.target_placeholder")}
                className="w-full h-8 px-2 pr-10 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground font-mono focus:outline-none focus:border-primary/50"
              />
              <span className="absolute right-2.5 top-2 text-[9px] text-muted-foreground uppercase font-semibold">{t("common.cm3")}</span>
            </div>
            <Button size="sm" variant="outline" onClick={solve} disabled={busy}
              icon={busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : undefined}>
              {busy ? t("scaffold.solving") : t("scaffold.solve")}
            </Button>
          </div>
          {error && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/5 text-destructive p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {result && (
            <div className={cn("grid gap-2", result.options.length > 1 ? "grid-cols-2" : "grid-cols-1")}>
              {result.options.map((o) => {
                const current = Math.abs(valueOf(result.variable, params) - o.value) < 1e-4;
                return (
                  <button
                    key={`${o.value}-${o.clean}`}
                    type="button"
                    onClick={() => commit(patchFor(result.variable, o.value))}
                    title={t("scaffold.option_apply")}
                    className={cn(
                      "text-left p-2.5 rounded-xl border text-[11px] transition-all hover:bg-secondary/20",
                      current ? "border-primary bg-primary/5" : "border-border/40 bg-card/30",
                    )}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-semibold text-foreground">
                        {o.clean ? t("scaffold.clean_tiling") : result.options.length > 1 ? t("scaffold.continuous") : label(result.variable)}
                      </span>
                      {current && <span className="w-1.5 h-1.5 rounded-full bg-primary" />}
                    </div>
                    <p className="font-mono font-medium text-[12px] text-foreground/90">{fmt(result.variable, o.value)}</p>
                    <p className="text-[10px] text-muted-foreground mt-0.5">
                      {t("scaffold.vol_label", { value: o.volume.toFixed(3) })} · {t("scaffold.err_label", { value: Math.abs(o.volume - result.target).toFixed(4) })}
                    </p>
                    {o.clean && (
                      <span className="text-[9px] text-success font-medium mt-1 flex items-center gap-0.5">
                        <Check className="w-3 h-3" /> {t("scaffold.tiles_cleanly")}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Section>
  );
}

function valueOf(v: Var, p: PShapeScaffoldParams): number {
  switch (v) {
    case "spacing":  return p.filament_spacing;
    case "diameter": return p.filament_diameter;
    case "layers":   return p.layer_count;
    case "length":   return p.structure_length;
    case "width":    return p.structure_width;
  }
}
