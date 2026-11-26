import { useEffect, useState, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Sparkles, Play, RotateCcw, CheckCircle2, AlertCircle, FileCode2, Check, ChevronDown, Undo2, Loader2 } from "lucide-react";
import { InspectorFooter } from "@/components/InspectorFooter";
import { BuildSummary } from "@/components/tabs/build/BuildSummary";
import { VolumeTarget } from "@/components/tabs/build/VolumeTarget";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { Switch }   from "@/components/ui/Toggle";
import { SciLabel, SYM, SYM_PLAIN } from "@/lib/sci";
import { ConductionAdvisor } from "@/components/tabs/ConductionAdvisor";
import {
  honeycombAmplitude, honeycombWallAngle,
} from "@/lib/scaffoldMetrics";
import { useApp }   from "@/store";
import { changedBuildKeys, type BuildKey } from "@/lib/generatedParams";
import {
  type LayoutSummary, type ParseResult, type PShapeScaffoldParams,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

const PATH_RADIUS_STEP = 0.01;

/** Allowed range of the U-turn (path) radius Rₚ. The lower bound keeps the
 *  turn wider than the filament; the upper one is half the U width for a
 *  raster, and for a honeycomb its tightest pair of walls — it turns between
 *  them, not across the pitch. */
function pathRadiusLimits(p: PShapeScaffoldParams): { min: number; max: number } {
  const min = ceilToStep(p.filament_diameter * 0.5 + 0.01, PATH_RADIUS_STEP);
  const max = floorToStep(
    p.pattern === "honeycomb"
      ? 0.45 * Math.min(p.honeycomb_wall_length, Math.max(0, p.filament_spacing - honeycombAmplitude(p)))
      : Math.max(0, p.u_shape_width * 0.5),
    PATH_RADIUS_STEP,
  );
  return { min, max };
}
/** Layer-height limits — shared by the hℓ slider and the H field that solves it. */
const LAYER_HEIGHT_MIN = 0.01;
const LAYER_HEIGHT_MAX = 5;

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function floorToStep(v: number, step: number) {
  return Math.floor((v + 1e-9) / step) * step;
}

function ceilToStep(v: number, step: number) {
  return Math.ceil((v - 1e-9) / step) * step;
}


const OrthogonalIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <rect x="2" y="2" width="20" height="20" rx="3.5" strokeWidth="1.5" className="opacity-25" />
    <line x1="8" y1="2" x2="8" y2="22" strokeWidth="2.2" />
    <line x1="16" y1="2" x2="16" y2="22" strokeWidth="2.2" />
    <line x1="2" y1="8" x2="22" y2="8" strokeWidth="2.2" />
    <line x1="2" y1="16" x2="22" y2="16" strokeWidth="2.2" />
  </svg>
);

const DiamondIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <rect x="2" y="2" width="20" height="20" rx="3.5" strokeWidth="1.5" className="opacity-25" />
    <line x1="2" y1="10" x2="14" y2="22" strokeWidth="2.2" />
    <line x1="10" y1="2" x2="22" y2="14" strokeWidth="2.2" />
    <line x1="2" y1="14" x2="14" y2="2" strokeWidth="2.2" />
    <line x1="10" y1="22" x2="22" y2="10" strokeWidth="2.2" />
  </svg>
);

/** Two zigzag rows joined by the bonds that close the hexagons between them. */
const HoneycombIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <rect x="2" y="2" width="20" height="20" rx="3.5" strokeWidth="1.5" className="opacity-25" />
    {/* zigzag rows */}
    <polyline points="2,6 6,3.5 10,6 14,3.5 18,6 22,3.5" strokeWidth="2" />
    <polyline points="2,12 6,14.5 10,12 14,14.5 18,12 22,14.5" strokeWidth="2" />
    <polyline points="2,20.5 6,18 10,20.5 14,18 18,20.5 22,18" strokeWidth="2" />
    {/* bonds */}
    <line x1="6" y1="3.5" x2="6" y2="14.5" strokeWidth="2" />
    <line x1="14" y1="3.5" x2="14" y2="14.5" strokeWidth="2" />
    <line x1="10" y1="12" x2="10" y2="20.5" strokeWidth="2" />
    <line x1="18" y1="12" x2="18" y2="20.5" strokeWidth="2" />
  </svg>
);

/** Pattern picker rows, in the order the dropdown lists them. */
const PATTERNS = [
  { id: "orthogonal", Icon: OrthogonalIcon },
  { id: "diamond",    Icon: DiamondIcon },
  { id: "honeycomb",  Icon: HoneycombIcon },
] as const;

const PATTERN_LABEL: Record<(typeof PATTERNS)[number]["id"], string> = {
  orthogonal: "scaffold.orthogonal_grid",
  diamond:    "scaffold.diamond_grid",
  honeycomb:  "scaffold.honeycomb",
};

export function ScaffoldTab() {
  const { t } = useTranslation();
  const tauriReady  = isTauri();
  const params      = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const resetScaffold = useApp((s) => s.resetScaffold);
  // What the model on screen was built from; the form edits the draft above.
  const built       = useApp((s) => s.built);
  const revertDraft = useApp((s) => s.revertDraft);
  const [generating, setGenerating] = useState(false);
  const pending = changedBuildKeys(params, built);
  const precision   = useApp((s) => s.precision);

  const [layout, setLayout] = useState<LayoutSummary | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string; generated?: boolean } | null>(null);
  const isHoneycomb = params.pattern === "honeycomb";
  const isDiamond   = params.pattern === "diamond";
  const [pathOpen, setPathOpen] = useState(false);
  // One rule for the slider and for sanitising: see pathRadiusLimits.
  const { min: minLinePathRadius, max: maxLinePathRadius } = pathRadiusLimits(params);
  const linePathAvailable = maxLinePathRadius >= minLinePathRadius;
  const isRadiusInvalid = params.line_path_radius > 0
    && (params.line_path_radius < minLinePathRadius - 1e-6
      || params.line_path_radius > maxLinePathRadius + 1e-6);

  // ── Overall height ──────────────────────────────────────────────────────────
  // H is not stored: the generator's solid spans H = (N−1)·hℓ + d.  Entering H
  // therefore back-solves the layer height, and its slider bounds are hℓ's own
  // limits mapped through that relation so every reachable H — and only those —
  // can be dialled in.  With a single layer hℓ has nothing to span, so H is
  // pinned to the filament diameter and the field is inert.
  // Projects saved before the phase control existed carry no field — those
  // scaffolds were generated with the travel-optimised behaviour, i.e. "auto".
  const uTurnPhase    = params.u_turn_phase ?? "auto";
  // Must match the Rust serde default: a project saved before this setting
  // existed regenerates flush, the same as the backend will build it.
  const edgeFit       = params.edge_fit ?? "flush";

  // ── Honeycomb cell ────────────────────────────────────────────────────────
  // `layout.honeycomb` is what the backend actually built.  The same numbers are
  // derived locally as a fallback so the readout never blanks between a slider
  // move and the debounced round-trip landing.
  const hcLayout     = isHoneycomb ? layout?.honeycomb ?? null : null;
  // θc is the crossing angle between filaments of adjacent layers — the letter
  // the papers tabulate against the grids' 90°, not the wall's own inclination.
  const hcCrossAngle = hcLayout?.crossing_angle ?? params.honeycomb_cell_angle / 2;
  const hcWallAngle  = hcLayout?.wall_angle ?? honeycombWallAngle(params);
  const hcAmplitude  = honeycombAmplitude(params);
  const hcBondLength = hcLayout?.bond_length ?? Math.max(0, params.filament_spacing - hcAmplitude);
  const hcCellX      = hcLayout?.cell_pitch_x
    ?? 2 * params.honeycomb_wall_length * Math.cos((honeycombWallAngle(params) * Math.PI) / 180);
  const hcCellY      = hcLayout?.cell_pitch_y ?? params.filament_spacing + hcAmplitude;
  // Below one diameter the two rows meet in a blob instead of a wall — still
  // printable, so it warns rather than blocking.
  const hcBondTooShort = isHoneycomb && hcBondLength < params.filament_diameter - 1e-4;

  // How far the two orientations end up offset from each other at the side
  // walls — half the tiling leftover, mirrored on both edges.  This is exactly
  // the step the user sees as ribbing, so it is worth naming in the warning.
  const ribStepMm = layout
    ? Math.max(
        (layout.y_oriented.usable_extent - layout.y_oriented.used_extent) / 2,
        (layout.x_oriented.usable_extent - layout.x_oriented.used_extent) / 2,
      )
    : 0;

  // Flush reaches the boundary by moving the pitch off the entered hₚ, and the
  // two orientations tile different axes, so they land on different pitches.
  // The readout keeps showing what was entered, which would otherwise make the
  // adjustment invisible — on a scaffold the pitch *is* the pore size.
  const builtPitchL = layout?.y_oriented.effective_pitch ?? params.filament_spacing;
  const builtPitchW = params.alternate_layer_rotation
    ? (layout?.x_oriented.effective_pitch ?? params.filament_spacing)
    : builtPitchL;
  const pitchWasAdjusted = !!layout && (
    Math.abs(builtPitchL - params.filament_spacing) > 5e-4 ||
    Math.abs(builtPitchW - params.filament_spacing) > 5e-4);

  const singleLayer   = params.layer_count <= 1;
  const totalHeight   = (params.layer_count - 1) * params.layer_spacing + params.filament_diameter;
  const minTotalHeight = singleLayer ? params.filament_diameter
    : params.filament_diameter + (params.layer_count - 1) * LAYER_HEIGHT_MIN;
  const maxTotalHeight = singleLayer ? params.filament_diameter + 1
    : params.filament_diameter + (params.layer_count - 1) * LAYER_HEIGHT_MAX;

  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  function sanitizeScaffold(next: PShapeScaffoldParams): PShapeScaffoldParams {
    const filamentDiameter = Math.max(0.05, next.filament_diameter);
    const minPath = ceilToStep(filamentDiameter * 0.5 + 0.01, PATH_RADIUS_STEP);

    // Usable bounds
    const edgeOffset = Math.max(0, next.edge_offset);
    const usableL = Math.max(0.01, next.structure_length - 2 * edgeOffset);
    const usableW = Math.max(0.01, next.structure_width - 2 * edgeOffset);

    // Restrict spacing so it fits perpendicular to both orientations
    let maxSpacing = next.alternate_layer_rotation ? Math.min(usableL, usableW) : usableL;
    // For the honeycomb hₚ is the row pitch, so it also has to clear the
    // zigzag's own climb plus a bond of at least one diameter — the backend
    // rejects anything tighter, and a slider should not be able to reach it.
    const minSpacing = next.pattern === "honeycomb"
      ? honeycombAmplitude(next) + filamentDiameter
      : filamentDiameter + 0.01;

    // Determine if we can have a line path radius
    const canHaveLinePath = next.filament_spacing >= minPath * 2;
    const wantsLinePath = next.line_path_radius > 0 && canHaveLinePath;

    // Clamp spacing
    const spacing = clamp(
      next.filament_spacing,
      Math.max(minSpacing, wantsLinePath ? minPath * 2 : 0),
      Math.max(minSpacing, maxSpacing)
    );

    const uShapeWidth = spacing;
    // The same limits the slider shows (honeycomb: its walls, not hₚ/2), so a
    // value the slider can reach is never stored out of range.
    const lim = pathRadiusLimits({ ...next, filament_diameter: filamentDiameter, filament_spacing: spacing, u_shape_width: uShapeWidth });
    const linePathRadius =
      wantsLinePath && lim.max >= lim.min
        ? clamp(next.line_path_radius, lim.min, lim.max)
        : 0;

    return {
      ...next,
      filament_diameter: filamentDiameter,
      filament_spacing: spacing,
      diamond_angle_1: next.diamond_angle_1 ?? 45.0,
      diamond_angle_2: next.diamond_angle_2 ?? 135.0,
      u_shape_width: uShapeWidth,
      line_path_radius: parseFloat(linePathRadius.toFixed(4)),
      layer_count: Math.max(1, Math.round(next.layer_count)),
      edge_offset: edgeOffset,
    };
  }

  function commitScaffold(patch: Partial<PShapeScaffoldParams>) {
    const current = useApp.getState().scaffold;
    setScaffold(sanitizeScaffold({ ...current, ...patch }));
  }

  // Live layout preview — debounced to avoid IPC spam while dragging
  useEffect(() => {
    if (!tauriReady) { setLayout(null); return; }
    const id = setTimeout(() => {
      invoke<LayoutSummary>("compute_scaffold_layout", { params })
        .then(setLayout)
        .catch(console.error);
    }, 60);
    return () => clearTimeout(id);
  }, [params]);

  /** Apply the draft: generate it and make it the model. Reads the store, so
   *  a patch committed in the same event is included. */
  async function generate() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Generation uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    const draft = useApp.getState().scaffold;
    const structureId = useApp.getState().activeId;
    setGenerating(true);
    try {
      const result = await invoke<ParseResult>("generate_scaffold", { params: draft });
      // Switched to another structure meanwhile: this result is not its model.
      if (useApp.getState().activeId !== structureId) return;
      useApp.getState().commitBuild(result, draft);
      setStatus({ ok: true, generated: true, msg: t("scaffold.generated_status", { segments: result.segments.length, layers: result.layer_count }) });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setGenerating(false);
    }
  }

  async function suggest() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Suggest uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    try {
      // Suggest does one thing: snap the pitch so the lattice tiles the part.
      // (Hitting a target volume is the Volume target tool's job.)
      // Take only what the snap is about from the result: everything else would
      // come back through f32 and differ from the draft in the 8th digit.
      const snapped = await invoke<PShapeScaffoldParams>("snap_scaffold_pitch", { params });
      const updated = sanitizeScaffold({
        ...params,
        filament_spacing: snapped.filament_spacing,
        u_shape_width: snapped.u_shape_width,
        line_path_radius: snapped.line_path_radius,
      });
      setScaffold(updated);
      // Name every field it moved — the snap may change the pitch, the layer
      // height (honeycomb) and the path radius; a value changing under you with
      // no explanation reads as a bug rather than the button doing its job.
      const moved = [
        [SYM_PLAIN.hp, params.filament_spacing, updated.filament_spacing],
        [SYM_PLAIN.hl, params.layer_spacing, updated.layer_spacing],
        [SYM_PLAIN.Rp, params.line_path_radius, updated.line_path_radius],
      ] as const;
      const msg = moved
        .filter(([, from, to]) => Math.abs(from - to) > 5e-4)
        .map(([sym, from, to]) => `${sym} ${from.toFixed(3)} → ${to.toFixed(3)} mm`)
        .join(" · ");
      setStatus({ ok: true, msg: msg ? `Suggested · ${msg}` : "Already the closest fit — nothing to change" });
    } catch (e) {
      console.error(e);
      setStatus({ ok: false, msg: String(e) });
    }
  }

  function reset() { resetScaffold(); setStatus(null); }

  return (
    <>
      {/* ── Topology ────────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.topology")} className={cn("transition-all duration-200", dropdownOpen && "relative z-50")}>
        <div className="relative" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen(!dropdownOpen)}
            className="flex items-center justify-between w-full px-2.5 py-1.5 text-xs font-medium rounded-lg border border-border/50 bg-secondary/35 hover:bg-secondary/50 hover:border-border transition-all duration-200 shadow-sm"
          >
            <div className="flex items-center gap-2.5">
              <span className="p-1 rounded bg-background/50 border border-border/30 text-primary flex items-center justify-center shrink-0">
                {(() => {
                  const Active = (PATTERNS.find((q) => q.id === params.pattern) ?? PATTERNS[0]).Icon;
                  return <Active className="w-3.5 h-3.5" />;
                })()}
              </span>
              <span className="text-foreground font-medium text-[11px]">
                {t(PATTERN_LABEL[params.pattern] ?? PATTERN_LABEL.orthogonal)}
              </span>
            </div>
            <ChevronDown
              className={cn(
                "w-3.5 h-3.5 text-muted-foreground transition-transform duration-200 mr-0.5",
                dropdownOpen && "rotate-180"
              )}
            />
          </button>

          {dropdownOpen && (
            <div className="absolute left-0 right-0 z-50 mt-1.5 p-1 bg-background/95 backdrop-blur-md border border-border rounded-lg shadow-xl animate-in fade-in slide-in-from-top-1 duration-100 flex flex-col gap-0.5">
              {PATTERNS.map(({ id, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    commitScaffold({ pattern: id });
                    setDropdownOpen(false);
                  }}
                  className={cn(
                    "flex items-center justify-between w-full p-2 rounded-md transition-colors text-left",
                    params.pattern === id
                      ? "bg-primary/10 text-primary"
                      : "hover:bg-secondary/40 text-foreground"
                  )}
                >
                  <div className="flex items-center gap-3">
                    <span className="p-1.5 rounded-md bg-secondary/50 border border-border/40 text-primary shrink-0 flex items-center justify-center">
                      <Icon className="w-4 h-4" />
                    </span>
                    <div>
                      <div className="text-[11px] font-semibold">{t(PATTERN_LABEL[id])}</div>
                      <div className="text-[9px] text-muted-foreground leading-normal mt-0.5">
                        {t(`scaffold.${id === "orthogonal" ? "orthogonal" : id === "diamond" ? "diamond" : "honeycomb"}_desc`)}
                      </div>
                    </div>
                  </div>
                  {params.pattern === id && (
                    <Check className="w-3.5 h-3.5 text-primary shrink-0 mr-1" />
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        {params.pattern === "diamond" && (
          <div className="mt-4 pt-3.5 border-t border-border/30 flex flex-col gap-3.5">
            <Slider
              label={t("scaffold.layer1_angle")} unit={t("common.deg")}
              value={params.diamond_angle_1}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_1: v })}
            />
            <Slider
              label={t("scaffold.layer2_angle")} unit={t("common.deg")}
              value={params.diamond_angle_2}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_2: v })}
            />
          </div>
        )}

        {/* ── Honeycomb cell ──────────────────────────────────────────────
            ℓ and α are the cell; the row pitch hₚ that closes it into a
            hexagon lives with the other spacings under Filament, so the two
            readouts below name what the entered numbers came out as. */}
        {params.pattern === "honeycomb" && (
          <div className="mt-4 pt-3.5 border-t border-border/30 flex flex-col gap-3.5">
            <Slider
              label={<SciLabel sym={SYM.l} desc={t("scaffold.hc_wall_length")} />} unit={t("common.mm")}
              value={params.honeycomb_wall_length}
              min={0.1} max={10} step={0.05} digits={2}
              onChange={(v) => commitScaffold({ honeycomb_wall_length: v })}
            />
            <Slider
              label={<SciLabel sym={SYM.alpha} desc={t("scaffold.hc_cell_angle")} />} unit={t("common.deg")}
              value={params.honeycomb_cell_angle}
              min={30} max={170} step={1} digits={0}
              onChange={(v) => commitScaffold({ honeycomb_cell_angle: v })}
            />

            <div className="rounded-lg border border-border/40 bg-secondary/20 px-2.5 py-2 text-[11px] leading-relaxed">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">
                  {SYM.thetac} <span className="text-[10px]">{t("scaffold.hc_crossing_angle")}</span>
                </span>
                <span className="font-mono text-foreground/90">{hcCrossAngle.toFixed(1)}°</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_wall_angle")}</span>
                <span className="font-mono text-foreground/90">{hcWallAngle.toFixed(1)}°</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">
                  {SYM.h} <span className="text-[10px]">{t("scaffold.hc_bond_length")}</span>
                </span>
                <span className={cn("font-mono", hcBondTooShort ? "text-amber-500" : "text-foreground/90")}>
                  {hcBondLength.toFixed(3)} {t("common.mm")}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_cell_size")}</span>
                <span className="font-mono text-foreground/90">
                  {hcCellX.toFixed(3)} × {hcCellY.toFixed(3)} {t("common.mm")}
                </span>
              </div>
              {hcLayout && (
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_counts")}</span>
                  <span className="font-mono text-foreground/90">
                    {t("scaffold.hc_counts_value", {
                      rows: hcLayout.rows,
                      cells: hcLayout.cells,
                      pore: hcLayout.pore_area.toFixed(3),
                    })}
                  </span>
                </div>
              )}
              {hcBondTooShort && (
                <p className="mt-1 text-amber-500">{t("scaffold.hc_bond_short_warning")}</p>
              )}
            </div>

            <Switch
              label={t("scaffold.hc_bond_layers")}
              hint={t("scaffold.hc_bond_layers_hint")}
              checked={params.honeycomb_bond_layers}
              onChange={(v) => commitScaffold({ honeycomb_bond_layers: v })}
            />
            <Switch
              label={t("scaffold.hc_rotate_90")}
              hint={t("scaffold.hc_rotate_90_hint")}
              checked={params.honeycomb_rotate_90}
              onChange={(v) => commitScaffold({ honeycomb_rotate_90: v })}
            />
          </div>
        )}
      </Section>

      {/* ── Structure ───────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.structure")}>
        <Slider
          label={<SciLabel sym={SYM.L} desc={t("scaffold.length")} />} unit={t("common.mm")}
          value={params.structure_length}
          min={0.5} max={200} step={0.5} digits={1}
          onChange={(v) => commitScaffold({ structure_length: v })}
        />
        <Slider
          label={<SciLabel sym={SYM.W} desc={t("scaffold.width")} />} unit={t("common.mm")}
          value={params.structure_width}
          min={0.5} max={200} step={0.5} digits={1}
          onChange={(v) => commitScaffold({ structure_width: v })}
        />
        <Slider
          label={t("scaffold.edge_offset")} unit={t("common.mm")}
          value={params.edge_offset}
          min={0} max={20} step={0.1} digits={1}
          onChange={(v) => commitScaffold({ edge_offset: v })}
        />

        {/* Where the tiling leftover goes.  A single pitch can only sit flush
            on both axes when the structure is square, so on a non-square one
            the leftover shows up as a step between the two orientations. */}
        {/* The diamond's inclined meanders ignore the edge fit. */}
        {!isDiamond && (
        <div className="space-y-1.5 pt-1">
          <p className="text-[11px] text-foreground/80">{t("scaffold.edge_fit")}</p>
          <div className="grid grid-cols-2 gap-1">
            {(["centred", "flush"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => commitScaffold({ edge_fit: mode })}
                className={cn(
                  "py-1 text-[10px] font-medium rounded-md transition-colors border",
                  edgeFit === mode
                    ? "bg-secondary text-secondary-foreground border-border/80"
                    : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                )}
              >
                {t(`scaffold.edge_fit_${mode}`)}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t(`scaffold.edge_fit_${edgeFit}_hint`)}
          </p>
          {edgeFit === "centred" && ribStepMm > 0.005 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{t("scaffold.edge_fit_rib_warning", { step: ribStepMm.toFixed(3) })}</span>
            </div>
          )}
        </div>
        )}
      </Section>

      {/* ── Filament ────────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.filament")}>
        <Slider
          label={<SciLabel sym={SYM.d} desc={t("scaffold.diameter")} />} unit={t("common.mm")}
          value={params.filament_diameter}
          min={0.05} max={5} step={0.01} digits={Math.max(2, precision)}
          onChange={(v) => commitScaffold({ filament_diameter: v })}
        />
        <Slider
          label={<SciLabel
            sym={SYM.hp}
            desc={isHoneycomb ? t("scaffold.hc_row_pitch") : t("scaffold.filament_spacing")}
          />} unit={t("common.mm")}
          value={params.filament_spacing}
          min={isHoneycomb ? Math.max(0.05, hcAmplitude + params.filament_diameter) : 0.05}
          max={20} step={precision === 4 ? 0.0001 : precision === 3 ? 0.001 : precision === 2 ? 0.01 : 0.1} digits={precision}
          onChange={(v) => commitScaffold({ filament_spacing: v, u_shape_width: v })}
        />
        {pitchWasAdjusted && (
          <p className="text-[11px] text-muted-foreground -mt-0.5">
            {/* At least 3 decimals: at 1 the readout would show the built pitch
                as the entered one and the line would read as nonsense. */}
            {/* One lattice, one pitch — the honeycomb has no second orientation
                to report separately. */}
            {!isHoneycomb && params.alternate_layer_rotation
              ? t("scaffold.built_pitch_both", {
                  l: builtPitchL.toFixed(Math.max(3, precision)),
                  w: builtPitchW.toFixed(Math.max(3, precision)),
                })
              : t("scaffold.built_pitch_one", {
                  value: builtPitchL.toFixed(Math.max(3, precision)),
                })}
          </p>
        )}
        <Switch
          label={t("scaffold.line_path_radius")}
          hint={t("scaffold.line_path_radius_hint", { min: minLinePathRadius.toFixed(2), max: maxLinePathRadius.toFixed(2) })}
          checked={params.line_path_radius > 0 && linePathAvailable}
          onChange={(v) => commitScaffold({ line_path_radius: v ? Math.min(Math.max(params.line_path_radius, minLinePathRadius), Math.max(maxLinePathRadius, minLinePathRadius)) : 0 })}
        />
        {params.line_path_radius > 0 && linePathAvailable && (
          <Slider
            label={<SciLabel sym={SYM.Rp} desc={t("scaffold.path_radius")} />} unit={t("common.mm")}
            value={clamp(params.line_path_radius, minLinePathRadius, maxLinePathRadius)}
            min={minLinePathRadius} max={maxLinePathRadius} step={PATH_RADIUS_STEP} digits={Math.max(2, precision)}
            onChange={(v) => commitScaffold({ line_path_radius: v })}
          />
        )}
        {isRadiusInvalid && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-3 text-[12px] flex items-start gap-2 mt-2">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {t("scaffold.path_radius_warning", { current: params.line_path_radius.toFixed(2), min: minLinePathRadius.toFixed(2), max: maxLinePathRadius.toFixed(2) })}
            </span>
          </div>
        )}
      </Section>

      {/* ── Layers ──────────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.layers_title")}>
        <Slider
          label={<SciLabel sym={SYM.N} desc={t("scaffold.layer_count")} />}
          value={params.layer_count}
          min={1} max={100} step={1} digits={0}
          onChange={(v) => commitScaffold({ layer_count: Math.max(1, Math.round(v)) })}
        />
        <Slider
          label={<SciLabel sym={SYM.hl} desc={t("scaffold.layer_height")} />} unit={t("common.mm")}
          value={params.layer_spacing}
          min={LAYER_HEIGHT_MIN} max={LAYER_HEIGHT_MAX} step={0.01} digits={Math.max(2, precision)}
          onChange={(v) => commitScaffold({ layer_spacing: v })}
        />
        <Slider
          label={<SciLabel sym={SYM.H} desc={t("scaffold.total_height")} />} unit={t("common.mm")}
          value={totalHeight}
          min={minTotalHeight} max={maxTotalHeight} step={0.01} digits={Math.max(2, precision)}
          disabled={singleLayer}
          onChange={(v) => commitScaffold({
            layer_spacing: clamp(
              (v - params.filament_diameter) / (params.layer_count - 1),
              LAYER_HEIGHT_MIN, LAYER_HEIGHT_MAX,
            ),
          })}
        />
        <p className="text-[11px] text-muted-foreground">
          {singleLayer
            ? t("scaffold.total_height_single")
            : t("scaffold.total_height_hint")}
        </p>

        {isHoneycomb && (
          <p className="text-[11px] text-muted-foreground">
            {params.honeycomb_bond_layers
              ? t("scaffold.hc_layer_alternation")
              : t("scaffold.hc_layer_full_network")}
          </p>
        )}
      </Section>

      {/* ── Path (collapsed): order and turns of the printed path ──────────
          Only options that change something for this topology are shown: the
          diamond's inclined meanders ignore leg length, U-turn placement and
          direction alternation; the honeycomb's walls have none of these. */}
      {!isHoneycomb && (
      <Section
        title={
          <button type="button" onClick={() => setPathOpen((o) => !o)} className="w-full flex items-center justify-between uppercase tracking-wider">
            <span>{t("scaffold.path_section")}</span>
            <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", pathOpen && "rotate-180")} />
          </button>
        }
      >
        {!pathOpen ? (
          <p className="text-[10.5px] text-muted-foreground leading-snug">{t("scaffold.path_section_hint")}</p>
        ) : (
        <div className="space-y-2">
          <Switch
            label={t("scaffold.alternate_orientation")}
            checked={params.alternate_layer_rotation}
            onChange={(v) => commitScaffold({ alternate_layer_rotation: v })}
          />
          {!isDiamond && (
          <Switch
            label={t("scaffold.alternate_direction")}
            checked={params.alternate_path_direction}
            onChange={(v) => commitScaffold({ alternate_path_direction: v })}
          />
          )}

          {/* Where the П-shaped turns land.  Within a layer they must alternate
              between the two leg ends; the free choice is which end starts —
              flipping it mirrors that layer's turns to the opposite side. */}
          {!isDiamond && (
          <div className="space-y-1.5 pt-0.5">
            <p className="text-[11px] text-foreground/80">{t("scaffold.uturn_phase")}</p>
            <div className="grid grid-cols-3 gap-1">
              {(["auto", "aligned", "mirrored"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => commitScaffold({ u_turn_phase: mode })}
                  className={cn(
                    "py-1 text-[10px] font-medium rounded-md transition-colors border",
                    uTurnPhase === mode
                      ? "bg-secondary text-secondary-foreground border-border/80"
                      : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                  )}
                >
                  {t(`scaffold.uturn_phase_${mode}`)}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t(`scaffold.uturn_phase_${uTurnPhase}_hint`)}
            </p>
          </div>
          )}
          <Switch
            label={t("scaffold.extend_end_caps")}
            checked={params.extend_leg_ends}
            onChange={(v) => commitScaffold({ extend_leg_ends: v })}
          />
          <Switch
            label={t("scaffold.clean_layer_start")}
            hint={t("scaffold.clean_layer_start_hint")}
            checked={params.clean_layer_start}
            onChange={(v) => commitScaffold({ clean_layer_start: v })}
          />
          {params.clean_layer_start && layout && !layout.fully_clean && !isDiamond && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{t("scaffold.clean_tile_warning")}</span>
            </div>
          )}

          {/* A U-shape leg spans the structure (orthogonal only). */}
          {!isDiamond && (
          <div className="space-y-2 pt-1 border-t border-border/30">
            <Switch
              label={t("scaffold.fit_to_structure")}
              hint={t("scaffold.fit_to_structure_hint")}
              checked={params.fit_to_structure}
              onChange={(v) => commitScaffold({ fit_to_structure: v })}
            />
            <Slider
              label={t("scaffold.manual_length")} unit={t("common.mm")}
              value={params.u_shape_length}
              min={0.1} max={200} step={0.1} digits={1}
              disabled={params.fit_to_structure}
              onChange={(v) => commitScaffold({ u_shape_length: v })}
            />
          </div>
          )}
        </div>
        )}
      </Section>
      )}

      {/* ── Conduction advisor ──────────────────────────────────────────────── */}
      <ConductionAdvisor
        onApply={(patch) => commitScaffold(patch)}
        onRegenerate={generate}
      />

      {/* ── Summary of the draft (measured by Rust, every topology) ──────── */}
      <BuildSummary params={params} layout={layout} />

      {/* ── Volume target (collapsed) ───────────────────────────────────── */}
      <VolumeTarget params={params} sanitize={sanitizeScaffold} commit={commitScaffold} precision={precision} />

      {/* ── Actions: pinned under the scroller, never scroll away ──────────── */}
      <InspectorFooter>
        <div className="space-y-1.5">
          {built && pending.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-[1px] shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold text-foreground leading-tight">{t("scaffold.pending_title")}</p>
                <p className="text-[10px] text-muted-foreground leading-snug mt-0.5">
                  {t("scaffold.pending_body", { list: pendingLabels(pending, t) })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => { revertDraft(); setStatus(null); }}
                title={t("scaffold.revert_tip")}
                className="shrink-0 flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground/90 hover:bg-accent/50 transition-colors"
              >
                <Undo2 className="w-3 h-3" />
                {t("scaffold.revert")}
              </button>
            </div>
          )}
          {!built && !generating && (
            <p className="text-[10.5px] text-muted-foreground leading-snug px-0.5">{t("scaffold.not_generated")}</p>
          )}
          {/* Generate is disabled for this reason; say so where the button is. */}
          {isRadiusInvalid && (
            <p className="text-[10.5px] text-amber-600 dark:text-amber-400 leading-snug px-0.5 flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 mt-[1px] shrink-0" />
              {t("scaffold.path_radius_warning", { current: params.line_path_radius.toFixed(2), min: minLinePathRadius.toFixed(2), max: maxLinePathRadius.toFixed(2) })}
            </p>
          )}
          <Button
            variant="primary" size="md" full
            icon={generating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            onClick={generate}
            disabled={isRadiusInvalid || generating}
            className={cn(built && pending.length > 0 && "ring-2 ring-amber-500/50 ring-offset-1 ring-offset-background")}
          >
            {generating ? t("scaffold.generating") : built && pending.length > 0 ? t("scaffold.generate_apply") : t("scaffold.generate")}
          </Button>
          <div className="grid grid-cols-3 gap-1.5">
            <Button
              variant="outline" size="md"
              icon={<Sparkles className="w-3.5 h-3.5" />}
              onClick={suggest}
              title={t("scaffold.suggest_tip")}
            >
              {t("scaffold.suggest")}
            </Button>
            <Button variant="ghost" size="md" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={reset}>
              {t("scaffold.reset")}
            </Button>
            <Button
              variant="outline" size="md"
              icon={<FileCode2 className="w-3.5 h-3.5" />}
              onClick={() => useApp.getState().setPrintDialogOpen(true)}
              disabled={!built}
              title={!built ? t("scaffold.export_gcode_need_build") : pending.length > 0 ? t("scaffold.export_gcode_pending") : t("scaffold.export_gcode_tip")}
            >
              G-code
            </Button>
          </div>
          {/* "Generated" would contradict the pending notice; other lines show. */}
          {status && !(status.generated && pending.length > 0) && (
            <p className={cn(
              "text-[11px] flex items-start gap-1.5 leading-snug",
              status.ok ? "text-success" : "text-destructive",
            )}>
              {status.ok
                ? <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                : <AlertCircle  className="w-3.5 h-3.5 mt-0.5 shrink-0" />}
              {status.msg}
            </p>
          )}
        </div>
      </InspectorFooter>
    </>
  );
}


/** Short names of the changed build parameters, for the pending notice. */
function pendingLabels(keys: BuildKey[], t: (k: string) => string): string {
  const SYMBOL: Partial<Record<BuildKey, string>> = {
    pattern: "topology", structure_length: "L", structure_width: "W",
    filament_diameter: "d", filament_spacing: "hₚ", layer_spacing: "hℓ", layer_count: "N",
    line_path_radius: "Rₚ", diamond_angle_1: "θ₁", diamond_angle_2: "θ₂",
    honeycomb_wall_length: "ℓ", honeycomb_cell_angle: "α",
  };
  const names: string[] = [];
  let layout = false;
  for (const k of keys) {
    if (k === "pattern") names.push(t("scaffold.topology").toLowerCase());
    else if (SYMBOL[k]) names.push(SYMBOL[k]!);
    else layout = true;
  }
  if (layout) names.push(t("scaffold.pending_layout"));
  return names.join(", ");
}
