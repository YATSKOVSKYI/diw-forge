// Build-tab section: effective conductivity of the current parameters.
//
// Reports the network-model result σ_eff/σ_s and its exact decomposition
// φ·S·Ψ, the contact and path statistics behind it, the conductivity along
// each axis, the parameter changes the model evaluated, and the three
// topologies compared at the same volume fraction.  The field display in the
// viewport is switched from here as well as from the toolbar.

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import * as RSwitch from "@radix-ui/react-switch";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";

import { CondVizOptions } from "@/components/ConductionHints";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import {
  adviseConduction,
  fmtChange,
  fmtPct,
  fmtSig,
  type AdvisorReport,
  type CondFactors,
  type CondPatch,
  type CondSuggestion,
  type CondTopology,
  type CurrentAxis,
} from "@/lib/conduction";
import { geometryIsStale } from "@/lib/generatedParams";
import { MathText } from "@/lib/mathText";
import { cn } from "@/lib/utils";

/** Run the model for the current parameters, debounced, newest wins. */
function useAdvice(enabled: boolean) {
  const params = useApp((s) => s.scaffold);
  const setAdvice = useApp((s) => s.setCondAdvice);
  const setBusy = useApp((s) => s.setCondAdviceBusy);
  const seq = useRef(0);
  const axis: CurrentAxis = params.electrode_axis ?? "y";

  useEffect(() => {
    if (!enabled || !isTauri()) return;
    const id = ++seq.current;
    const timer = setTimeout(() => {
      setBusy(true);
      adviseConduction(params, axis)
        .then((report) => {
          if (id !== seq.current || report.error === "superseded") return;
          setAdvice(report);
        })
        .catch((err) => {
          if (id === seq.current) console.error("[conduction] model failed:", err);
        })
        .finally(() => {
          if (id === seq.current) setBusy(false);
        });
    }, 280);
    return () => clearTimeout(timer);
  }, [enabled, params, axis, setAdvice, setBusy]);
}

export function ConductionAdvisor({
  onApply,
  onRegenerate,
}: {
  /** Commit a parameter patch (sanitised by the caller). */
  onApply: (patch: CondPatch) => void;
  /** Rebuild the geometry from the current parameters. */
  onRegenerate: () => void;
}) {
  const { t } = useTranslation();
  const on = useApp((s) => s.condViz.advisor);
  const setViz = useApp((s) => s.setCondViz);
  useAdvice(on);
  const advice = useApp((s) => s.condAdvice);
  const busy = useApp((s) => s.condAdviceBusy);
  const params = useApp((s) => s.scaffold);
  const [open, setOpen] = useState(true);
  const axis: CurrentAxis = params.electrode_axis ?? "y";

  const base = advice?.base;
  const f = base?.factors;
  const connected = !!base?.status.connected;

  const apply = (patch: CondPatch) => {
    const next: CondPatch = { ...patch };
    // A raster's U-turn width follows its pitch, exactly as the pitch slider does it.
    if (next.filament_spacing !== undefined) next.u_shape_width = next.filament_spacing;
    onApply(next);
    if (useApp.getState().parsed) onRegenerate();
  };

  return (
    <Section
      title={t("cond.title")}
      action={
        <div className="flex items-center gap-2">
          {on && busy && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
          <RSwitch.Root
            checked={on}
            // Switching the analysis off takes its field off the screen too.
            onCheckedChange={(v) => setViz(v ? { advisor: true } : { advisor: false, enabled: false })}
            title={t(on ? "cond.turn_off" : "cond.turn_on")}
            aria-label={t("cond.title")}
            className={cn(
              "relative h-[16px] w-7 shrink-0 rounded-full transition-colors",
              "bg-secondary data-[state=checked]:bg-primary",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
            )}
          >
            <RSwitch.Thumb
              className={cn(
                "block h-3 w-3 translate-x-[2px] rounded-full bg-background shadow-sm transition-transform",
                "data-[state=checked]:translate-x-[14px]",
              )}
            />
          </RSwitch.Root>
          {on && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              title={t(open ? "cond.collapse" : "cond.expand")}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
            </button>
          )}
        </div>
      }
    >
      {!on && (
        <p className="text-[10px] leading-snug text-muted-foreground">{t("cond.off_hint")}</p>
      )}
      {on && open && (
        <div className="space-y-2.5">
          <p className="text-[10px] leading-snug text-muted-foreground">
            <MathText>{t("cond.model_line", { axis: axis.toUpperCase() })}</MathText>
          </p>

          {!isTauri() && <Notice tone="info">{t("cond.needs_desktop")}</Notice>}
          {base && !connected && (
            <Notice tone="error">
              {t(`cond.reason_${base.status.reason ?? "no_path"}`, { defaultValue: base.status.reason ?? "" })}
            </Notice>
          )}
          {advice && !advice.valid && advice.error && advice.error !== "superseded" && (
            <Notice tone="warn">{t("cond.invalid_params", { error: advice.error })}</Notice>
          )}

          {advice && f && connected && (
            <>
              <ResultBlock advice={advice} factors={f} />
              <DecompositionBlock factors={f} />
              <ContactsBlock advice={advice} />
            </>
          )}

          <AxisBlock
            axis={axis}
            anisotropy={advice?.anisotropy ?? null}
            onPick={(a) => onApply({ electrode_axis: a })}
          />

          {advice && (advice.suggestions.length > 0 || connected) && (
            <ChangesBlock advice={advice} base={connected ? f ?? null : null} onApply={apply} />
          )}

          {advice && advice.topologies.length > 0 && (
            <TopologyBlock advice={advice} axis={axis} onSwitch={apply} />
          )}

          <FieldBlock onRegenerate={onRegenerate} />
          <ModelBlock advice={advice} />
        </div>
      )}
    </Section>
  );
}

// ── Building blocks ─────────────────────────────────────────────────────────

function Heading({ children, hint }: { children: ReactNode; hint?: string }) {
  return (
    <div className="space-y-0.5 border-t border-border/40 pt-2.5">
      <h4 className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/80">{children}</h4>
      {hint && (
        <p className="text-[9.5px] leading-snug text-muted-foreground/80">
          <MathText>{hint}</MathText>
        </p>
      )}
    </div>
  );
}

function Notice({ tone, children }: { tone: "info" | "warn" | "error"; children: string }) {
  return (
    <p
      className={cn(
        "rounded-md border px-2 py-1.5 text-[10.5px] leading-snug",
        tone === "error" && "border-red-500/40 text-red-500",
        tone === "warn" && "border-amber-500/40 text-amber-600 dark:text-amber-500",
        tone === "info" && "border-border/40 text-muted-foreground",
      )}
    >
      <MathText>{children}</MathText>
    </p>
  );
}

interface QuantityRow {
  sym: string;
  name: string;
  value: string;
  /** Definition, opened under the row on click. */
  def?: string;
  /** Sub-factor of the row above. */
  sub?: boolean;
  tone?: "warn" | "bad";
}

/**
 * Symbol · quantity · value, one aligned grid for the whole block.  A row with
 * a definition opens it underneath on click — the definitions are formulas,
 * which a native tooltip cannot typeset.
 */
function QuantityTable({ rows }: { rows: QuantityRow[] }) {
  const [openSym, setOpenSym] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-[3px]">
      {rows.map((r) => {
        const open = openSym === r.sym;
        const toggle = r.def ? () => setOpenSym(open ? null : r.sym) : undefined;
        return (
          <Fragment key={r.sym}>
            <span
              onClick={toggle}
              className={cn(
                "whitespace-nowrap font-['Cambria','Times_New_Roman',serif] text-[12px] italic text-foreground/90",
                r.sub && "pl-3 text-[11px] text-foreground/75",
                toggle && "cursor-pointer",
              )}
            >
              <MathText>{r.sym}</MathText>
            </span>
            {toggle ? (
              <button
                type="button"
                onClick={toggle}
                aria-expanded={open}
                className="text-left text-[10px] leading-snug text-muted-foreground underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
              >
                <MathText>{r.name}</MathText>
              </button>
            ) : (
              <span className="text-[10px] leading-snug text-muted-foreground">
                <MathText>{r.name}</MathText>
              </span>
            )}
            <span
              onClick={toggle}
              className={cn(
                "whitespace-nowrap text-right font-mono text-[10.5px] tabular-nums text-foreground",
                r.sub && "text-foreground/80",
                r.tone === "warn" && "text-amber-600 dark:text-amber-500",
                r.tone === "bad" && "text-red-500",
                toggle && "cursor-pointer",
              )}
            >
              {r.value}
            </span>
            {open && r.def && (
              <p className="col-span-3 mb-1 rounded border-l-2 border-border/60 bg-muted/10 px-1.5 py-1 text-[9.5px] leading-snug text-muted-foreground">
                <MathText>{r.def}</MathText>
              </p>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

function ResultBlock({ advice, factors }: { advice: AdvisorReport; factors: CondFactors }) {
  const { t } = useTranslation();
  const sigmaS = useApp((s) => s.material.conductivity ?? 1.0); // S/mm
  const g = advice.base.geometry;
  const conductance = advice.base.conductance; // mm, for σ_s = 1 S/mm
  const resistance = sigmaS > 0 && conductance > 0 ? 1 / (sigmaS * conductance) : Number.NaN;
  const sigmaEff = factors.sigma_ratio * sigmaS * 1000; // S/m
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <Metric label="σ_eff/σ_s" value={fmtSig(factors.sigma_ratio)} />
        <Metric label={t("cond.metric_sigma")} value={`${fmtSig(sigmaEff)} S/m`} />
      </div>
      <QuantityTable
        rows={[
          { sym: "R", name: t("cond.row_resistance"), value: `${fmtSig(resistance)} Ω` },
          { sym: "η", name: t("cond.row_eta"), value: fmtSig(factors.efficiency), def: t("cond.row_eta_def") },
          { sym: "L", name: t("cond.row_length"), value: `${fmtSig(g.length)} mm`, def: t("cond.row_length_def") },
          { sym: "A", name: t("cond.row_area"), value: `${fmtSig(g.face_area)} mm²` },
        ]}
      />
      <p className="text-[9px] leading-snug text-muted-foreground/80">
        <MathText>{t("cond.sigma_s_note", { sigma: fmtSig(sigmaS * 1000) })}</MathText>
      </p>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border/40 bg-muted/5 px-2 py-1.5">
      <div className="text-[9px] text-muted-foreground">
        <MathText>{label}</MathText>
      </div>
      <div className="mt-0.5 font-mono text-[13px] font-semibold tabular-nums text-foreground">{value}</div>
    </div>
  );
}

function DecompositionBlock({ factors: f }: { factors: CondFactors }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <Heading>{t("cond.sec_decomposition")}</Heading>
      <div className="rounded-md border border-border/40 bg-muted/5 px-2 py-1.5 text-center">
        <div className="font-['Cambria','Times_New_Roman',serif] text-[13px] italic text-foreground">
          <MathText>σ_eff/σ_s = φ · S · Ψ</MathText>
        </div>
        <div className="font-['Cambria','Times_New_Roman',serif] text-[11px] italic text-muted-foreground">
          <MathText>S = U/τ²,   Ψ = K_f · β</MathText>
        </div>
        <div className="mt-1 font-mono text-[10.5px] tabular-nums text-muted-foreground">
          {fmtSig(f.sigma_ratio)} = {fmtSig(f.density)} × {fmtSig(f.straightness)} × {fmtSig(f.interlayer)}
        </div>
      </div>
      <QuantityTable
        rows={[
          { sym: "φ", name: t("cond.f_phi"), value: fmtSig(f.density), def: t("cond.f_phi_def") },
          { sym: "S", name: t("cond.f_s"), value: fmtSig(f.straightness), def: t("cond.f_s_def") },
          { sym: "U", name: t("cond.f_u"), value: fmtSig(f.utilization), def: t("cond.f_u_def"), sub: true },
          { sym: "τ", name: t("cond.f_tau"), value: fmtSig(f.tortuosity, 4), def: t("cond.f_tau_def"), sub: true },
          { sym: "Ψ", name: t("cond.f_psi"), value: fmtSig(f.interlayer), def: t("cond.f_psi_def") },
          { sym: "K_f", name: t("cond.f_kf"), value: fmtSig(f.fusion), def: t("cond.f_kf_def"), sub: true },
          { sym: "β", name: t("cond.f_beta"), value: fmtSig(f.junction), def: t("cond.f_beta_def"), sub: true },
        ]}
      />
    </div>
  );
}

function ContactsBlock({ advice }: { advice: AdvisorReport }) {
  const { t } = useTranslation();
  const b = advice.base;
  const rows: QuantityRow[] = [];
  if (b.geometry.levels > 1) {
    const overlap = b.geometry.overlap_ratio;
    rows.push({
      sym: "δ/d",
      name: t("cond.d_overlap"),
      value: fmtSig(Math.max(0, overlap)),
      def: t("cond.d_overlap_def"),
      tone: overlap <= 0.001 ? "bad" : overlap < 0.08 ? "warn" : undefined,
    });
  }
  if (b.junctions.crossings > 0) {
    rows.push({
      sym: "A_n/A_f",
      name: t("cond.d_neck"),
      value: fmtSig(b.junctions.neck_ratio),
      def: t("cond.d_neck_def"),
      tone: b.junctions.neck_ratio < 0.15 ? "warn" : undefined,
    });
    rows.push({
      sym: "A_c",
      name: t("cond.d_footprint"),
      value: `${fmtSig(b.junctions.crossing_footprint)} mm²`,
      def: t("cond.d_footprint_def"),
    });
  }
  if (b.junctions.count > 0) {
    rows.push({
      sym: "ℓ_eq",
      name: t("cond.d_eqlen"),
      value: `${fmtSig(b.junctions.equivalent_length)} mm`,
      def: t("cond.d_eqlen_def"),
    });
  }
  rows.push({
    sym: "n",
    name: t("cond.d_hops"),
    value: fmtSig(b.junctions.hops),
    def: t("cond.d_hops_def"),
    tone: b.junctions.hops > 4 ? "warn" : undefined,
  });
  rows.push({
    sym: "P_c/P",
    name: t("cond.d_loss"),
    value: b.junctions.loss_share < 1e-4 ? "<0.01 %" : fmtPct(b.junctions.loss_share, b.junctions.loss_share < 0.01 ? 2 : 1),
    def: t("cond.d_loss_def"),
    tone: b.junctions.loss_share > 0.3 ? "warn" : undefined,
  });
  rows.push({
    sym: "f_0",
    name: t("cond.d_dead"),
    value: fmtPct(b.robustness.dead_fraction, 1),
    def: t("cond.d_dead_def"),
    tone: b.robustness.dead_fraction > 0.45 ? "warn" : undefined,
  });
  rows.push({
    sym: "N_eff",
    name: t("cond.d_paths"),
    value: b.robustness.parallel_paths.toFixed(0),
    def: t("cond.d_paths_def", { density: fmtSig(b.robustness.path_density) }),
    tone: b.robustness.parallel_paths < 12 ? "warn" : undefined,
  });
  const sens = b.robustness.junction_sensitivity;
  if (sens !== null) {
    rows.push({
      sym: "Δσ/σ",
      name: t("cond.d_sens"),
      value: fmtChange(-sens),
      def: t("cond.d_sens_def"),
      tone: sens > 0.35 ? "bad" : sens > 0.15 ? "warn" : undefined,
    });
  }
  const chi = b.robustness.junction_free;
  if (chi !== null && chi !== undefined) {
    rows.push({
      sym: "χ",
      name: t("cond.d_free"),
      value: fmtPct(chi, 0),
      def: t("cond.d_free_def"),
      tone: chi < 0.5 ? "bad" : chi < 0.8 ? "warn" : undefined,
    });
  }
  return (
    <div className="space-y-2">
      <Heading>{t("cond.sec_contacts")}</Heading>
      <QuantityTable rows={rows} />
    </div>
  );
}

function AxisBlock({
  axis, anisotropy, onPick,
}: {
  axis: CurrentAxis; anisotropy: [number, number, number] | null; onPick: (a: CurrentAxis) => void;
}) {
  const { t } = useTranslation();
  const axes: CurrentAxis[] = ["x", "y", "z"];
  return (
    <div className="space-y-2">
      <Heading hint={t("cond.axis_hint")}>{t("cond.sec_axis")}</Heading>
      <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/40 bg-muted/10 p-0.5">
        {axes.map((a, i) => {
          const active = a === axis;
          return (
            <button
              key={a}
              type="button"
              aria-pressed={active}
              onClick={() => onPick(a)}
              className={cn(
                "rounded-md px-1.5 py-1 text-center transition-colors focus:outline-none",
                active
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
              )}
            >
              <div className="text-[10px] font-semibold">I ∥ {a.toUpperCase()}</div>
              <div className="font-mono text-[10px] tabular-nums">
                {anisotropy ? fmtSig(anisotropy[i]) : "—"}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ChangesBlock({
  advice, base, onApply,
}: {
  advice: AdvisorReport; base: CondFactors | null; onApply: (patch: CondPatch) => void;
}) {
  const { t } = useTranslation();
  const list = advice.suggestions.slice(0, 6);
  return (
    <div className="space-y-2">
      <Heading hint={t("cond.changes_hint")}>{t("cond.sec_changes")}</Heading>
      {list.length === 0 ? (
        <p className="text-[10px] leading-snug text-muted-foreground">
          <MathText>{t("cond.no_changes")}</MathText>
        </p>
      ) : (
        list.map((s) => <ChangeRow key={s.id} s={s} base={base} onApply={() => onApply(s.patch)} />)
      )}
    </div>
  );
}

function ChangeRow({ s, base, onApply }: { s: CondSuggestion; base: CondFactors | null; onApply: () => void }) {
  const { t } = useTranslation();
  // Both ends of the change with the same precision: "1.200 → 0.960", "45 → 30".
  const whole = Math.abs(s.from) >= 10 || Math.abs(s.to) >= 10;
  const fine = !whole && (Math.min(Math.abs(s.from), Math.abs(s.to)) < 1 || Math.abs(s.from - s.to) < 0.05);
  const fmt = (v: number) => v.toFixed(whole ? 0 : fine ? 3 : 2);
  // Against a part that does not conduct there is no relative change: state
  // the conductivity the change restores instead.
  const restores = !base || base.sigma_ratio <= 0;
  const effect = restores
    ? t("cond.restores", { value: fmtSig(s.factors.sigma_ratio) })
    : fmtChange(s.gain);
  const deltas: { sym: string; from: number; to: number }[] = [];
  if (base && !restores) {
    if (Math.abs(s.factors.density - base.density) > 0.005) deltas.push({ sym: "φ", from: base.density, to: s.factors.density });
    if (Math.abs(s.factors.straightness - base.straightness) > 0.005) deltas.push({ sym: "S", from: base.straightness, to: s.factors.straightness });
    if (Math.abs(s.factors.interlayer - base.interlayer) > 0.005) deltas.push({ sym: "Ψ", from: base.interlayer, to: s.factors.interlayer });
  }
  const warnings = s.warnings.map((w) => t(`cond.w_${w}`, { pp: (100 * Math.abs(s.density_change)).toFixed(1) }));
  return (
    <div className={cn("space-y-1 rounded-md border px-2 py-1.5", s.critical ? "border-red-500/40" : "border-border/40")}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[10.5px] font-medium leading-snug text-foreground">
          <MathText>{t(`cond.s_${s.id}`, { from: fmt(s.from), to: fmt(s.to) })}</MathText>
        </span>
        <span
          title={restores ? undefined : t("cond.effect_hint")}
          className="shrink-0 whitespace-nowrap font-mono text-[10.5px] font-semibold tabular-nums text-foreground"
        >
          <MathText>{effect}</MathText>
        </span>
      </div>
      <p className="text-[9.5px] leading-snug text-muted-foreground">
        <MathText>{t(`cond.s_${s.id}_why`)}</MathText>
      </p>
      {deltas.length > 0 && (
        <p className="flex flex-wrap gap-x-3 font-mono text-[9.5px] tabular-nums text-muted-foreground">
          {deltas.map((dl) => (
            <span key={dl.sym}>
              <span className="font-['Cambria','Times_New_Roman',serif] italic text-foreground/80">{dl.sym}</span> {fmtSig(dl.from)} → {fmtSig(dl.to)}
            </span>
          ))}
        </p>
      )}
      {warnings.length > 0 && (
        <p className="text-[9.5px] leading-snug text-amber-600 dark:text-amber-500">
          <MathText>{t("cond.w_prefix", { list: warnings.join("; ") })}</MathText>
        </p>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={onApply}
          className="rounded border border-border/60 px-2 py-0.5 text-[10px] text-foreground/90 transition-colors hover:bg-accent/50"
        >
          {t("cond.apply")}
        </button>
      </div>
    </div>
  );
}

function TopologyBlock({
  advice, axis, onSwitch,
}: {
  advice: AdvisorReport; axis: CurrentAxis; onSwitch: (patch: CondPatch) => void;
}) {
  const { t } = useTranslation();
  const phi = advice.base.status.connected ? fmtSig(advice.base.factors.density) : "—";
  return (
    <div className="space-y-2">
      <Heading hint={t("cond.topologies_note", { phi, axis: axis.toUpperCase() })}>{t("cond.sec_topologies")}</Heading>
      <table className="w-full border-collapse text-[10px]">
        <thead>
          <tr className="border-b border-border/50 text-[9px] text-muted-foreground">
            <th className="py-1 text-left font-medium">{t("cond.col_topology")}</th>
            <th className="py-1 pl-1 text-right font-medium">
              <MathText>σ_eff/σ_s</MathText>
            </th>
            <th className="py-1 pl-1.5 text-right font-medium">η</th>
            <th className="py-1" />
          </tr>
        </thead>
        <tbody>
          {advice.topologies.map((top) => (
            <TopologyRow key={`${top.pattern}-${top.note}`} top={top} onSwitch={() => onSwitch(top.patch)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TopologyRow({ top, onSwitch }: { top: CondTopology; onSwitch: () => void }) {
  const { t } = useTranslation();
  return (
    <tr className="border-b border-border/25 align-top">
      <td className="py-1 pr-1">
        <div className="text-foreground/90">{t(`cond.pattern_${top.pattern}`)}</div>
        <div className="text-[9px] text-muted-foreground">
          <MathText>{t(`cond.topo_note_${top.note}`, { defaultValue: top.note })}</MathText>
        </div>
      </td>
      <td className={cn("py-1 pl-1 text-right font-mono tabular-nums", top.best ? "font-semibold text-foreground" : "text-foreground/80")}>
        {top.connected ? fmtSig(top.factors.sigma_ratio) : "—"}
      </td>
      <td className="py-1 pl-1.5 text-right font-mono tabular-nums text-muted-foreground">
        {top.connected ? fmtSig(top.factors.efficiency, 2) : "—"}
      </td>
      <td className="py-1 pl-1.5 text-right">
        {top.current ? null : (
          <button
            type="button"
            onClick={onSwitch}
            className="rounded border border-border/60 px-1.5 py-0.5 text-[9px] text-foreground/90 transition-colors hover:bg-accent/50"
          >
            {t("cond.topo_switch")}
          </button>
        )}
      </td>
    </tr>
  );
}

function FieldBlock({ onRegenerate }: { onRegenerate: () => void }) {
  const { t } = useTranslation();
  const viz = useApp((s) => s.condViz);
  const setViz = useApp((s) => s.setCondViz);
  const params = useApp((s) => s.scaffold);
  const parsed = useApp((s) => s.parsed);
  const [showOptions, setShowOptions] = useState(false);
  const stale = geometryIsStale(parsed, params);
  return (
    <div className="space-y-2">
      <Heading>{t("cond.sec_field")}</Heading>
      <Switch
        label={t("cond.field_switch")}
        hint={t("cond.field_switch_hint")}
        checked={viz.enabled}
        onChange={(v) => setViz({ enabled: v })}
      />
      {viz.enabled && (
        <>
          <div className="flex items-start justify-between gap-2">
            <p className="text-[9.5px] leading-snug text-muted-foreground">
              {!parsed ? t("cond.field_need_geometry") : stale ? t("cond.field_stale") : t("cond.field_live")}
            </p>
            {(stale || !parsed) && (
              <button
                type="button"
                onClick={onRegenerate}
                className="flex shrink-0 items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-foreground/90 transition-colors hover:bg-accent/50"
              >
                <RefreshCw className="h-3 w-3" />
                {t("cond.regenerate")}
              </button>
            )}
          </div>
          <Slider
            label={t("cond.opacity")}
            value={viz.opacity}
            min={0.05}
            max={1}
            step={0.05}
            digits={2}
            onChange={(v) => setViz({ opacity: v })}
          />
          <button
            type="button"
            onClick={() => setShowOptions((v) => !v)}
            aria-expanded={showOptions}
            className="flex w-full items-center justify-between text-[10px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>{t("cond.options")}</span>
            <ChevronDown className={cn("h-3 w-3 transition-transform", showOptions && "rotate-180")} />
          </button>
          {showOptions && <CondVizOptions />}
        </>
      )}
    </div>
  );
}

function ModelBlock({ advice }: { advice: AdvisorReport | null }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const status = advice?.base.status;
  const paragraphs = ["method", "elements", "decomposition", "validation", "assumptions", "limits"] as const;
  return (
    <div className="space-y-1.5 border-t border-border/40 pt-2.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/80 transition-colors hover:text-foreground"
      >
        <span>{t("cond.sec_model")}</span>
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="space-y-1.5 text-[9.5px] leading-relaxed text-muted-foreground">
          {paragraphs.map((p) => (
            <p key={p}>
              <span className="font-semibold text-foreground/85">{t(`cond.model_${p}_h`)} </span>
              <MathText>{t(`cond.model_${p}`)}</MathText>
            </p>
          ))}
          {status && advice && (
            <p className="font-mono text-[9px] text-muted-foreground/80">
              {t("cond.model_stats", {
                nodes: status.nodes.toLocaleString(),
                edges: status.edges.toLocaleString(),
                iterations: status.iterations,
                residual: fmtSig(status.residual, 2),
                ms: advice.elapsed_ms.toFixed(0),
              })}
              {status.cropped && ` · ${t("cond.model_rve")}`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
