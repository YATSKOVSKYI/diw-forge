// Current field in the viewport: the controller that solves the geometry on
// screen and hands the result to the 3-D overlay, the toolbar toggle with its
// display options, and the colour bar.
//
// The overlay itself (lib/conductionViz.ts) is imperative and lives in the
// scene; nothing here re-renders per frame.

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { isTauri } from "@tauri-apps/api/core";
import { ChevronUp, Loader2, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Segmented } from "@/components/ui/Segmented";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import {
  analyzeConductionField,
  effectiveLevels,
  effectiveColormap,
  fieldScale,
  isLoadView,
  fmtSig,
  fmtTick,
  idealDensityFactor,
  markedContacts,
  scaleGradientCss,
  scaleTicks,
  tickDecimals,
  type CondScale,
  type CondVizMode,
  type CondVizState,
} from "@/lib/conduction";
import { ConductionOverlay } from "@/lib/conductionViz";
import { MathText } from "@/lib/mathText";
import type { ColormapPreset } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Tabs that already paint their own field over the part. */
const HIDDEN_ON = new Set(["figures", "fem", "results"]);

/** Whether the field should be on screen right now. */
function useFieldActive(): boolean {
  const enabled = useApp((s) => s.condViz.enabled);
  const hasGeometry = useApp((s) => s.parsed !== null);
  const tab = useApp((s) => s.tab);
  const simMode = useApp((s) => s.sim.mode);
  return enabled && hasGeometry && !simMode && !HIDDEN_ON.has(tab);
}

/**
 * Solve the displayed geometry when the field is on, and keep the overlay in
 * step with the result, the options and the model mesh.
 */
export function ConductionController() {
  const { t } = useTranslation();
  const active = useFieldActive();
  const parsed = useApp((s) => s.parsed);
  const axis = useApp((s) => s.scaffold.electrode_axis ?? "y");
  const diameter = useApp((s) => s.tube.diameter);
  const viz = useApp((s) => s.condViz);
  const report = useApp((s) => s.condField);
  const setField = useApp((s) => s.setCondField);
  const setBusy = useApp((s) => s.setCondFieldBusy);
  const theme = useApp((s) => s.theme);
  const [meshVersion, setMeshVersion] = useState(0);
  const request = useRef(0);
  const overlayRef = useRef<ConductionOverlay | null>(null);
  const solvedFor = useRef<object | null>(null);

  // A rebuilt model mesh invalidates the surface layer, which borrows its
  // buffers.  The scene is created by the Viewport's own effect, which runs
  // after this child's, so the listener is attached on first use.
  const listening = useRef<(() => void) | null>(null);
  const listenForMeshes = () => {
    const scene = sceneRef.get();
    if (!scene || listening.current) return;
    const bump = () => setMeshVersion((v) => v + 1);
    scene.addMeshListener(bump);
    listening.current = () => scene.removeMeshListener(bump);
  };

  // ── Solve ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!active || !parsed || !isTauri()) return;
    const id = ++request.current;
    // A different part must not be painted with the previous part's field.
    if (solvedFor.current !== parsed) setField(null);
    setBusy(true);
    const timer = setTimeout(() => {
      analyzeConductionField(parsed, diameter, axis, viz.flip)
        .then((r) => {
          if (id !== request.current) return;
          solvedFor.current = parsed;
          setField(r, r.status.connected ? null : r.status.reason ?? "no_path");
        })
        .catch((err) => {
          if (id !== request.current || String(err).includes("superseded")) return;
          console.error("[conduction] field failed:", err);
          setField(null, String(err));
        })
        .finally(() => {
          if (id === request.current) setBusy(false);
        });
    }, 120);
    return () => clearTimeout(timer);
  }, [active, parsed, diameter, axis, viz.flip, setField, setBusy]);

  // ── Overlay ───────────────────────────────────────────────────────────────
  const { opacity, speed } = viz;
  // Everything but the look needs a rebuild; the master switch is `active`.
  // The legend and the figure settings do not touch the scene.
  const structuralKey = JSON.stringify({
    ...viz, enabled: null, opacity: null, speed: null, legend: null, figView: null, figCaption: null, advisor: null, theme,
  });
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    listenForMeshes();
    if (!active || !report?.field || !report.status.connected) {
      if (overlayRef.current) {
        scene.setConductionOverlay(null);
        overlayRef.current = null;
      }
      return;
    }
    const overlay = overlayRef.current ?? new ConductionOverlay();
    try {
      const crop = report.status.cropped
        ? { min: report.status.crop_min, max: report.status.crop_max }
        : null;
      overlay.build(
        report.field,
        scene.getModelGeometry(),
        useApp.getState().condViz,
        {
          source: t("cond.hint_source"),
          sink: t("cond.hint_sink"),
          current: t("cond.hint_current"),
          neck: (loss, eq) => t("cond.hint_neck", { loss, eq }),
          cropped: t("cond.hint_cropped"),
        },
        crop,
        {
          densityFactor: idealDensityFactor(report),
          current: fieldScale(report, "current", useApp.getState().condViz.colormap),
          contacts: fieldScale(report, "bottlenecks"),
        },
        theme,
      );
      overlayRef.current = overlay;
      scene.setConductionOverlay(overlay);
    } catch (err) {
      console.error("[conduction] overlay failed:", err);
      scene.setConductionOverlay(null);
      overlayRef.current = null;
    }
    // Opacity and speed are applied below without a rebuild.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, report, structuralKey, meshVersion, t]);

  useEffect(() => {
    overlayRef.current?.setLook(opacity, speed);
  }, [opacity, speed, report]);

  // Drop the overlay on unmount.
  useEffect(() => () => {
    sceneRef.get()?.setConductionOverlay(null);
    overlayRef.current = null;
    listening.current?.();
    listening.current = null;
  }, []);

  return null;
}

const MODES: CondVizMode[] = ["current", "straightness", "potential", "bottlenecks"];

const LAYER_TOGGLES: { key: keyof CondVizState; label: string }[] = [
  { key: "tint", label: "cond.layer_tint" },
  { key: "arrows", label: "cond.layer_arrows" },
  { key: "necks", label: "cond.layer_necks" },
  { key: "electrodes", label: "cond.layer_electrodes" },
  { key: "labels", label: "cond.layer_labels" },
  { key: "legend", label: "cond.layer_legend" },
  { key: "flow", label: "cond.layer_flow" },
  { key: "xray", label: "cond.layer_xray" },
];

const COLORMAPS: { value: ColormapPreset; label: string }[] = [
  { value: "load", label: "cond.cmap_load" },
  { value: "rainbow", label: "cond.cmap_spectrum" },
  { value: "turbo", label: "Turbo" },
  { value: "viridis", label: "Viridis" },
  { value: "cividis", label: "Cividis" },
];

const LEVELS = [0, 6, 8, 10];

/** The field toggle in the viewport toolbar, with its display options. */
export function ConductionToggle() {
  const { t } = useTranslation();
  const viz = useApp((s) => s.condViz);
  const setViz = useApp((s) => s.setCondViz);
  const busy = useApp((s) => s.condFieldBusy);
  const [open, setOpen] = useState(false);

  return (
    <div className="relative flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => setViz({ enabled: !viz.enabled })}
        title={t("cond.toggle_hint")}
        className={cn(
          "flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-[11px] font-medium transition-colors",
          viz.enabled
            ? "bg-primary/15 text-primary"
            : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
        )}
      >
        {busy && viz.enabled
          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
          : <Zap className="h-3.5 w-3.5" />}
        <span>{t("cond.toggle")}</span>
      </button>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={t("cond.options")}
        aria-expanded={open}
        className={cn(
          "rounded-md p-1 transition-colors",
          open ? "bg-accent/50 text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <ChevronUp className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>

      <AnimatePresence>
        {open && (
          // Inside the blurred panel a backdrop filter cannot reach the scene,
          // so the popover carries its own near-opaque backing.
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.12 }}
            className="absolute bottom-[calc(100%+10px)] left-1/2 w-[272px] -translate-x-1/2 rounded-xl border border-border/60 bg-background/95 p-2.5 shadow-2xl"
          >
            <CondVizOptions />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Quantity, layers and scale — shared by the viewport popover, the Build tab
 * and the figure.  `forFigure` drops what a still image has no use for and
 * leaves the viewport display alone.
 */
export function CondVizOptions({ forFigure = false }: { forFigure?: boolean }) {
  const { t } = useTranslation();
  const viz = useApp((s) => s.condViz);
  const setViz = useApp((s) => s.setCondViz);
  const toggles = forFigure ? LAYER_TOGGLES.filter((l) => l.key !== "flow") : LAYER_TOGGLES;
  return (
    <div className="space-y-2.5">
      <Segmented
        label={t("cond.quantity")}
        columns={2}
        value={viz.mode}
        options={MODES.map((m) => ({ value: m, label: t(`cond.q_${m}`), hint: t(`cond.q_${m}_hint`) }))}
        onChange={(m) => setViz(forFigure ? { mode: m } : { mode: m, enabled: true })}
      />

      <div className="space-y-1">
        <span className="text-[11px] leading-none text-muted-foreground">{t("cond.display")}</span>
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {toggles.map(({ key, label }) => (
            <label
              key={key}
              className="flex min-w-0 cursor-pointer select-none items-center gap-1.5 text-[10px] text-muted-foreground hover:text-foreground"
            >
              <input
                type="checkbox"
                checked={Boolean(viz[key])}
                onChange={(e) => setViz({ [key]: e.target.checked } as Partial<CondVizState>)}
                className="h-3 w-3 shrink-0 rounded border-border/80 bg-background/40 text-primary focus:ring-primary/20"
              />
              <span className="truncate"><MathText>{t(label)}</MathText></span>
            </label>
          ))}
        </div>
      </div>

      <Segmented
        label={t("cond.colormap")}
        columns={4}
        value={viz.colormap}
        options={COLORMAPS.map((c) => ({ value: c.value, label: c.label.startsWith("cond.") ? t(c.label) : c.label }))}
        onChange={(v) => setViz({ colormap: v })}
      />
      <Segmented
        label={t("cond.levels")}
        columns={4}
        value={String(LEVELS.includes(viz.levels) ? viz.levels : 0)}
        options={LEVELS.map((n) => ({ value: String(n), label: n === 0 ? t("cond.levels_smooth") : String(n) }))}
        onChange={(v) => setViz({ levels: Number(v) })}
      />

      <RangeRow
        label={t("cond.opacity")}
        value={viz.opacity}
        min={0.05}
        max={1}
        step={0.05}
        onChange={(v) => setViz({ opacity: v })}
      />
      {viz.flow && !forFigure && (
        <RangeRow
          label={t("cond.speed")}
          value={viz.speed}
          min={0}
          max={3}
          step={0.1}
          onChange={(v) => setViz({ speed: v })}
        />
      )}
      <label className="flex cursor-pointer select-none items-center gap-1.5 text-[10px] text-muted-foreground hover:text-foreground">
        <input
          type="checkbox"
          checked={viz.flip}
          onChange={(e) => setViz({ flip: e.target.checked })}
          className="h-3 w-3 rounded border-border/80 bg-background/40 text-primary focus:ring-primary/20"
        />
        <span>{t("cond.flip")}</span>
      </label>
    </div>
  );
}

function RangeRow({
  label, value, min, max, step, onChange,
}: {
  label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-[104px] shrink-0 text-[10px] text-muted-foreground">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1 min-w-0 flex-1 cursor-pointer accent-primary"
      />
      <span className="w-[28px] text-right font-mono text-[10px] text-foreground/80">{value.toFixed(2)}</span>
    </div>
  );
}

const UNIT_SCALE: CondScale = { min: 0, max: 1, log: false, peak: 1 };
const BAR_H = 150;

/** Colour bar of whatever the field display paints, and the headline numbers. */
export function ConductionLegend() {
  const { t } = useTranslation();
  const active = useFieldActive();
  const viz = useApp((s) => s.condViz);
  const report = useApp((s) => s.condField);
  const error = useApp((s) => s.condFieldError);
  const busy = useApp((s) => s.condFieldBusy);
  if (!active || !viz.legend) return null;

  const mode = viz.mode;
  const scale = report && (mode === "current" || mode === "bottlenecks") ? fieldScale(report, mode, viz.colormap) : UNIT_SCALE;
  // Filament load: words on the bar and a swatch for dead material.
  const load = isLoadView(mode, viz.colormap);
  const legendKey = load ? "load" : mode;
  const levels = effectiveLevels(mode, viz.levels);
  // The load bar is labelled where its words go: none … even share … 2×.
  const ticks = load
    ? [0, 0.5, 1, 1.5, 2].map((value) => ({ value, pos: value / 2 }))
    : scaleTicks(scale, levels);
  const decimals = load ? 1 : tickDecimals(scale, levels);
  const f = report?.factors;
  // The bar is shown while something on screen is painted with it.
  const scaled = mode === "bottlenecks" || viz.tint || (mode === "current" && (viz.arrows || viz.flow));
  const showBar = !!report?.field && report.status.connected && scaled;
  // The same selection the overlay draws, so the key never names markers
  // that are not there.
  const contactsMarked =
    viz.necks && mode !== "bottlenecks" && !!report?.field &&
    markedContacts(report.field, false, fieldScale(report, "bottlenecks").min).length > 0;

  return (
    <div className="pointer-events-none absolute right-4 top-28 z-10 w-[200px] space-y-2">
      {showBar && (
        <div className="rounded-lg border border-white/10 bg-background/70 px-3 py-2.5 shadow-lg backdrop-blur-md">
          <div className="mb-0.5 text-[12px] font-semibold leading-snug text-foreground">
            <MathText>{t(`cond.legend_${legendKey}`)}</MathText>
          </div>
          <div className="mb-2 text-[10.5px] leading-snug text-muted-foreground">
            <MathText>{t(`cond.legend_${legendKey}_note`)}</MathText>
          </div>
          <div className="flex items-stretch gap-2">
            <div className="relative" style={{ height: BAR_H }}>
              <div className="h-full w-4 rounded-[2px] border border-white/10" style={{ background: scaleGradientCss(effectiveColormap(mode, viz.colormap), levels) }} />
              {ticks.map((m, i) => (
                <span
                  key={i}
                  className="absolute -right-[3px] h-px w-[6px] bg-foreground/40"
                  style={{ top: `${(1 - m.pos) * 100}%` }}
                />
              ))}
            </div>
            <div className="relative font-mono text-[11px] tabular-nums text-foreground/70" style={{ height: BAR_H }}>
              {ticks.map((m, i) => (
                <span
                  key={i}
                  className={cn(
                    "absolute -translate-y-1/2 whitespace-nowrap",
                    (m.pos === 0 || m.pos === 1) && "text-foreground",
                  )}
                  style={{ top: `${(1 - m.pos) * 100}%` }}
                >
                  {fmtTick(m.value, scale.log, decimals)}
                  {load && Math.abs(m.value - 1) < 1e-6 && (
                    <span className="ml-1.5 font-sans text-foreground">{t("cond.load_even")}</span>
                  )}
                  {load && Math.abs(m.value - 2) < 1e-6 && (
                    <span className="ml-1.5 font-sans text-foreground">{t("cond.load_double")}</span>
                  )}
                </span>
              ))}
            </div>
          </div>
          {load && (
            <div className="mt-2 flex items-center gap-2 text-[10.5px] text-muted-foreground">
              <span className="h-3 w-4 shrink-0 rounded-[2px] border border-white/10" style={{ background: "#7c8693" }} />
              <MathText>{t("cond.load_none")}</MathText>
            </div>
          )}
          {mode === "current" && scale.peak > scale.max && (
            <p className="mt-2 font-mono text-[10.5px] text-muted-foreground">
              {t("cond.legend_peak", { value: fmtSig(scale.peak) })}
            </p>
          )}
          {(viz.arrows || viz.flow) && mode !== "bottlenecks" && (
            <p className="mt-1.5 text-[10.5px] leading-snug text-muted-foreground">
              <MathText>{t(mode === "current" && !viz.tint ? "cond.legend_vectors_scaled" : "cond.legend_vectors_fixed")}</MathText>
            </p>
          )}
          {contactsMarked && (
            <p className="mt-1.5 text-[10.5px] leading-snug text-muted-foreground">
              <MathText>{t("cond.legend_contacts")}</MathText>
            </p>
          )}
        </div>
      )}

      <div className="rounded-lg border border-white/10 bg-background/70 px-3 py-2 text-[11.5px] shadow-lg backdrop-blur-md">
        {busy ? (
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>{t("cond.solving")}</span>
          </div>
        ) : error ? (
          <p className="leading-snug text-amber-500">
            <MathText>{t(`cond.reason_${error}`, { defaultValue: error })}</MathText>
          </p>
        ) : f && report ? (
          <div className="space-y-0.5 font-mono tabular-nums">
            <div className="flex justify-between gap-2">
              <MathText className="text-muted-foreground">σ_eff/σ_s</MathText>
              <span className="font-semibold text-foreground">{fmtSig(f.sigma_ratio)}</span>
            </div>
            <div className="flex justify-between gap-2 text-muted-foreground">
              <span>{t("cond.legend_axis")}</span>
              <span>I ∥ {report.axis.toUpperCase()}</span>
            </div>
            {report.status.cropped && (
              <p className="pt-0.5 font-sans text-[10.5px] leading-snug text-muted-foreground">{t("cond.legend_rve")}</p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
