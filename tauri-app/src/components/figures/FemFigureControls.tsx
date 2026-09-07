// Controls for the FEM section figure.
//
// Kept out of FiguresTab because the figure has its own vocabulary — planes,
// slabs, decades, detail circles — that has nothing to say about the scaffold
// drawings the rest of that tab makes.

import { Plus, Trash2 } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Segmented } from "@/components/ui/Segmented";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import type { FemFigureSettings, FemSection } from "@/lib/femFigureBuild";
import type { RampName } from "@/lib/femFigure";
import { rampAt } from "@/lib/femFigure";

const AXES = ["X", "Y", "Z"] as const;

/** The figure's own ramps first, then the viewport's — so "the same colours as
 *  the view" is a choice you can make by hand as well as with the sync button. */
const RAMP_CHOICES: RampName[] = [
  "solver", "inferno", "grey",
  "rainbow", "turbo", "viridis", "plasma", "coolwarm", "jet", "cividis",
];

interface Props {
  value: FemFigureSettings;
  onChange: (patch: Partial<FemFigureSettings>) => void;
  /** World extent of the field, so a plane position can be shown in mm. */
  boundsMin: [number, number, number] | null;
  boundsMax: [number, number, number] | null;
  /** Where the body being drawn came from. */
  bodySource: "step" | "mask" | null;
  onLoadStep: () => void;
  onClearStep: () => void;
  stepBusy: boolean;
  stepNote: string | null;
  /** Copy the viewport's own settings onto the figure. */
  onMatchView: () => void;
  /** What the copy could not carry across verbatim, if anything. */
  matchNotes: string[] | null;
  /** Put the viewport into the state a section render needs. */
  onPrepareView: () => void;
}

/** A small strip of the ramp, so the choice is made by eye rather than by name. */
function RampSwatch({ name }: { name: RampName }) {
  const stops = Array.from({ length: 12 }, (_, i) => rampAt(name, i / 11));
  return (
    <span className="flex h-2.5 w-full overflow-hidden rounded-[3px]">
      {stops.map((c, i) => (
        <span key={i} className="flex-1" style={{ background: c }} />
      ))}
    </span>
  );
}

export function FemFigureControls({
  value: s,
  onChange,
  boundsMin,
  boundsMax,
  bodySource,
  onLoadStep,
  onClearStep,
  stepBusy,
  stepNote,
  onMatchView,
  matchNotes,
  onPrepareView,
}: Props) {
  const { t } = useTranslation();

  const patchSection = (id: string, patch: Partial<FemSection>) =>
    onChange({ sections: s.sections.map((x) => (x.id === id ? { ...x, ...patch } : x)) });

  const addSection = () => {
    const id = String.fromCharCode(97 + s.sections.length);
    onChange({
      sections: [
        ...s.sections,
        {
          id, axis: 2, posFrac: 0.5, caption: "",
          detailU: 0.5, detailV: 0.5, detailR: 0.12,
          windowU: 0.5, windowV: 0.5,
        },
      ],
    });
  };

  // Position is shown in millimetres when the field says how big it is. A
  // field with no extent along an axis falls back to a percentage rather than
  // handing the slider a zero-width range.
  const mmOf = (sec: FemSection) => {
    if (!boundsMin || !boundsMax) return null;
    const lo = boundsMin[sec.axis];
    const hi = boundsMax[sec.axis];
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi - lo <= 1e-9) return null;
    return lo + (hi - lo) * sec.posFrac;
  };

  return (
    <>
      {/* Making the figure be the view, first: the commonest way to publish the
          wrong picture is to tune one and export the other. */}
      <Section title={t("femfig.match_view")}>
        <Switch
          label={t("femfig.follow_view")}
          hint={t("femfig.follow_view_hint")}
          checked={s.followView}
          onChange={(v) => onChange({ followView: v })}
        />
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          disabled={s.followView}
          onClick={onMatchView}
        >
          {s.followView ? t("femfig.match_view_following") : t("femfig.match_view_action")}
        </Button>
        <p className="text-[9px] text-muted-foreground leading-normal">
          {t("femfig.match_view_hint")}
        </p>
        <Segmented<"view" | "outline">
          label={t("femfig.section_source")}
          value={s.sectionSource}
          onChange={(v) => onChange({ sectionSource: v })}
          options={[
            { value: "view", label: t("femfig.source_view") },
            { value: "outline", label: t("femfig.source_outline") },
          ]}
        />
        <p className="text-[9px] text-muted-foreground leading-normal">
          {t(`femfig.source_${s.sectionSource}_hint`)}
        </p>
        {s.sectionSource === "view" && (
          <>
            <Button variant="outline" size="sm" className="w-full" onClick={onPrepareView}>
              {t("femfig.prepare_view")}
            </Button>
            <p className="text-[9px] text-muted-foreground leading-normal">
              {t("femfig.prepare_view_hint")}
            </p>
            <Slider
              label={t("femfig.section_span")}
              unit={t("common.mm")}
              value={s.sectionSpanMm}
              min={0}
              max={16}
              step={0.25}
              digits={2}
              onChange={(v) => onChange({ sectionSpanMm: v })}
            />
            <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
              {s.sectionSpanMm > 0
                ? t("femfig.section_span_hint", { span: s.sectionSpanMm.toFixed(2) })
                : t("femfig.section_span_whole")}
            </p>
            {s.sectionSpanMm > 0 && s.sections[0] && (
              <div className="grid grid-cols-2 gap-1.5">
                <Slider
                  label="u"
                  unit=""
                  value={s.sections[0].windowU}
                  min={0}
                  max={1}
                  step={0.01}
                  digits={2}
                  onChange={(v) => patchSection(s.sections[0].id, { windowU: v })}
                />
                <Slider
                  label="v"
                  unit=""
                  value={s.sections[0].windowV}
                  min={0}
                  max={1}
                  step={0.01}
                  digits={2}
                  onChange={(v) => patchSection(s.sections[0].id, { windowV: v })}
                />
              </div>
            )}
            <Slider
              label={t("femfig.section_pixels")}
              unit="px"
              value={s.sectionPixels}
              min={600}
              max={6000}
              step={100}
              digits={0}
              onChange={(v) => onChange({ sectionPixels: Math.round(v) })}
            />
            <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
              {t("femfig.section_pixels_hint", {
                dpi: Math.round(s.sectionPixels / 3),
                zoom: Math.max(1.2, s.detailZoom).toFixed(1),
              })}
            </p>
          </>
        )}
        {matchNotes && matchNotes.length > 0 && (
          <p className="text-[9px] text-amber-300/90 leading-normal">
            {t("femfig.match_view_notes", { notes: matchNotes.join("; ") })}
          </p>
        )}
      </Section>

      {/* Where the geometry comes from, next, because nothing else in this
          panel matters as much. The mask-derived surface is a contour of the
          export's 0.05 mm sampling: filaments come out lumpy and the silhouette
          wobbles. The CAD is the shape that was actually printed. */}
      <Section title={t("femfig.body_source")}>
        <div
          className={cn(
            "rounded-lg border p-2 space-y-2",
            bodySource === "step"
              ? "border-emerald-500/30 bg-emerald-500/5"
              : "border-amber-500/30 bg-amber-500/5",
          )}
        >
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {bodySource === "step" ? t("femfig.source_step_ok") : t("femfig.source_mask_warn")}
          </p>
          {stepNote && (
            <p className="text-[10px] leading-relaxed text-muted-foreground/80">{stepNote}</p>
          )}
          <div className="flex gap-1.5">
            <Button variant="outline" size="sm" className="flex-1" disabled={stepBusy} onClick={onLoadStep}>
              {stepBusy ? t("femfig.step_loading") : t("femfig.load_step")}
            </Button>
            {bodySource === "step" && (
              <Button variant="outline" size="sm" onClick={onClearStep}>
                {t("femfig.clear_step")}
              </Button>
            )}
          </div>
        </div>
      </Section>

      <Section
        title={t("femfig.sections")}
        action={
          s.sections.length < 4 ? (
            <button
              type="button"
              onClick={addSection}
              className="flex items-center gap-1 text-[11px] text-primary hover:underline"
            >
              <Plus className="w-3 h-3" />
              {t("femfig.add_section")}
            </button>
          ) : undefined
        }
      >
        <div className="space-y-3">
          {s.sections.map((sec, i) => {
            const mm = mmOf(sec);
            return (
              <div key={sec.id} className="rounded-lg border border-border/50 bg-card/30 p-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-foreground">
                    ({String.fromCharCode(97 + i)})
                  </span>
                  {s.sections.length > 1 && (
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() =>
                        onChange({ sections: s.sections.filter((x) => x.id !== sec.id) })
                      }
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <Segmented
                  label={t("femfig.plane_normal")}
                  value={String(sec.axis)}
                  options={AXES.map((a, k) => ({ value: String(k), label: a }))}
                  onChange={(v) => patchSection(sec.id, { axis: Number(v) as 0 | 1 | 2 })}
                />
                <Slider
                  label={t("femfig.plane_position")}
                  unit={mm != null ? "mm" : "%"}
                  value={mm != null ? mm : sec.posFrac * 100}
                  min={mm != null && boundsMin ? boundsMin[sec.axis] : 0}
                  max={mm != null && boundsMax ? boundsMax[sec.axis] : 100}
                  step={mm != null ? 0.05 : 1}
                  digits={2}
                  onChange={(v) => {
                    if (!boundsMin || !boundsMax) {
                      patchSection(sec.id, { posFrac: v / 100 });
                      return;
                    }
                    const lo = boundsMin[sec.axis];
                    const hi = boundsMax[sec.axis];
                    patchSection(sec.id, { posFrac: hi > lo ? (v - lo) / (hi - lo) : 0.5 });
                  }}
                />
                <input
                  value={sec.caption}
                  onChange={(e) => patchSection(sec.id, { caption: e.target.value })}
                  placeholder={t("femfig.caption_placeholder")}
                  className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
                />
                {s.showDetail && (
                  <div className="grid grid-cols-3 gap-1.5">
                    <Slider
                      label="u"
                      value={sec.detailU * 100}
                      min={0}
                      max={100}
                      step={1}
                      digits={0}
                      onChange={(v) => patchSection(sec.id, { detailU: v / 100 })}
                    />
                    <Slider
                      label="v"
                      value={sec.detailV * 100}
                      min={0}
                      max={100}
                      step={1}
                      digits={0}
                      onChange={(v) => patchSection(sec.id, { detailV: v / 100 })}
                    />
                    <Slider
                      label="r"
                      value={sec.detailR * 100}
                      min={2}
                      max={40}
                      step={1}
                      digits={0}
                      onChange={(v) => patchSection(sec.id, { detailR: v / 100 })}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Section>

      <Section title={t("femfig.panels")}>
        <div className="space-y-2">
          <Switch label={t("femfig.show_body")} checked={s.showBody} onChange={(v) => onChange({ showBody: v })} />
          <Switch
            label={t("femfig.show_plane")}
            hint={t("femfig.show_plane_hint")}
            checked={s.showPlane}
            onChange={(v) => onChange({ showPlane: v })}
            disabled={!s.showBody}
          />
          <Switch
            label={t("femfig.cut_body")}
            hint={t("femfig.cut_body_hint")}
            checked={s.cutBody}
            onChange={(v) => onChange({ cutBody: v })}
            disabled={!s.showBody}
          />
          {s.showBody && s.cutBody && (
            <Switch
              label={t("femfig.cap_cut")}
              hint={t("femfig.cap_cut_hint")}
              checked={s.capCut}
              onChange={(v) => onChange({ capCut: v })}
            />
          )}
          {s.showBody && s.cutBody && (
            <Segmented
              label={t("femfig.cut_keep")}
              value={s.cutKeep}
              options={[
                { value: "below", label: t("femfig.keep_below") },
                { value: "above", label: t("femfig.keep_above") },
              ]}
              onChange={(v) => onChange({ cutKeep: v as "below" | "above" })}
            />
          )}
          <Switch label={t("femfig.show_section")} checked={s.showSection} onChange={(v) => onChange({ showSection: v })} />
          <Switch label={t("femfig.show_detail")} checked={s.showDetail} onChange={(v) => onChange({ showDetail: v })} />
          <Switch label={t("femfig.show_legend")} checked={s.showLegend} onChange={(v) => onChange({ showLegend: v })} />
          <Switch label={t("femfig.show_axes")} checked={s.showAxes} onChange={(v) => onChange({ showAxes: v })} />
          <Switch label={t("femfig.show_scale_bar")} checked={s.showScaleBar} onChange={(v) => onChange({ showScaleBar: v })} />
          <Switch label={t("femfig.panel_labels")} checked={s.panelLabels} onChange={(v) => onChange({ panelLabels: v })} />
        </div>
        {s.showBody && (
          <>
            <Slider
              label={t("femfig.body_azimuth")}
              unit="°"
              value={s.bodyAzimuth}
              min={-180}
              max={180}
              step={1}
              digits={0}
              onChange={(v) => onChange({ bodyAzimuth: v })}
            />
            <Slider
              label={t("femfig.body_elevation")}
              unit="°"
              value={s.bodyElevation}
              min={-85}
              max={85}
              step={1}
              digits={0}
              onChange={(v) => onChange({ bodyElevation: v })}
            />
            <Segmented
              label={t("femfig.body_style")}
              hint={t("femfig.body_style_hint")}
              value={s.bodyStyle}
              options={[
                { value: "vector", label: t("femfig.style_vector") },
                { value: "shaded", label: t("femfig.style_shaded") },
              ]}
              onChange={(v) => onChange({ bodyStyle: v as "vector" | "shaded" })}
            />
            {s.bodyStyle === "vector" && (
              <Slider
                label={t("femfig.body_facets")}
                value={s.bodyFacets}
                min={2000}
                max={120000}
                step={1000}
                digits={0}
                onChange={(v) => onChange({ bodyFacets: Math.round(v) })}
              />
            )}
            {s.bodyStyle === "shaded" && (
              <Slider
                label={t("femfig.body_pixels")}
                unit="px"
                value={s.bodyPixels}
                min={800}
                max={6000}
                step={100}
                digits={0}
                onChange={(v) => onChange({ bodyPixels: Math.round(v) })}
              />
            )}
            {s.bodyStyle === "shaded" && (
              <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                {/* The body panel is about 3 inches wide on a 10-inch figure,
                    so this is the dots per inch it really has — and the point
                    past which zooming into the preview stops resolving
                    anything. Every other mark in the figure is vector and has
                    no such limit. */}
                {t("femfig.body_pixels_hint", { dpi: Math.round(s.bodyPixels / 3) })}
              </p>
            )}
            <Switch
              label={t("femfig.occlude_arrows")}
              hint={t("femfig.occlude_arrows_hint")}
              checked={s.occludeArrows}
              onChange={(v) => onChange({ occludeArrows: v })}
            />
            <Slider
              label={t("femfig.body_opacity")}
              unit="%"
              value={s.bodyOpacity * 100}
              min={5}
              max={100}
              step={5}
              digits={0}
              onChange={(v) => onChange({ bodyOpacity: v / 100 })}
            />
            <Slider
              label={t("femfig.opacity_below")}
              unit="%"
              value={s.opacityBelow * 100}
              min={0}
              max={100}
              step={5}
              digits={0}
              onChange={(v) => onChange({ opacityBelow: v / 100 })}
            />
            <Slider
              label={t("femfig.opacity_above")}
              unit="%"
              value={s.opacityAbove * 100}
              min={0}
              max={100}
              step={5}
              digits={0}
              onChange={(v) => onChange({ opacityAbove: v / 100 })}
              disabled={s.cutBody}
            />
            <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.opacity_hint")}</p>
            <Switch
              label={t("femfig.body_arrows")}
              hint={t("femfig.body_arrows_hint")}
              checked={s.bodyArrows}
              onChange={(v) => onChange({ bodyArrows: v })}
            />
            <div className="flex items-center gap-2">
              <label className="text-[11px] text-muted-foreground flex-1">{t("femfig.body_colour")}</label>
              <input
                type="color"
                value={s.bodyColor}
                onChange={(e) => onChange({ bodyColor: e.target.value })}
                className="h-7 w-12 rounded border border-border/50 bg-transparent"
              />
            </div>
          </>
        )}
        {s.showDetail && (
          <Slider
            label={t("femfig.detail_zoom")}
            unit="×"
            value={s.detailZoom}
            min={1.5}
            max={20}
            step={0.5}
            digits={1}
            onChange={(v) => onChange({ detailZoom: v })}
          />
        )}
      </Section>

      <Section title={t("femfig.sampling")}>
        <Slider
          label={t("femfig.slice_refine")}
          value={s.sliceRefine}
          min={1}
          max={6}
          step={1}
          digits={0}
          onChange={(v) => onChange({ sliceRefine: v })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.slice_refine_hint")}</p>
        <Slider
          label={t("femfig.arrow_budget")}
          value={s.arrowBudget}
          min={200}
          max={40000}
          step={200}
          digits={0}
          onChange={(v) => onChange({ arrowBudget: Math.round(v) })}
        />
        <Slider
          label={t("femfig.slab")}
          unit="mm"
          value={s.slabMm}
          min={0.02}
          max={2}
          step={0.01}
          digits={2}
          onChange={(v) => onChange({ slabMm: v })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.slab_hint")}</p>
        <Slider
          label={t("femfig.min_magnitude")}
          unit="%"
          value={s.minMagnitudeFrac * 100}
          min={0}
          max={50}
          step={1}
          digits={0}
          onChange={(v) => onChange({ minMagnitudeFrac: v / 100 })}
        />
      </Section>

      <Section title={t("femfig.colour")}>
        <div className="grid grid-cols-2 gap-1.5">
          {RAMP_CHOICES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => onChange({ ramp: r })}
              className={cn(
                "rounded-md border p-1.5 space-y-1 transition-colors",
                s.ramp === r ? "border-primary bg-primary/10" : "border-border/50 bg-card/40 hover:bg-card/70",
              )}
            >
              <RampSwatch name={r} />
              <span className="block text-[10px] text-muted-foreground">{t(`femfig.ramp_${r}`)}</span>
            </button>
          ))}
        </div>
        <Switch
          label={t("femfig.log_scale")}
          hint={t("femfig.log_scale_hint")}
          checked={s.log}
          onChange={(v) => onChange({ log: v })}
        />
        <Slider
          label={t("femfig.bands")}
          value={s.bands}
          min={3}
          max={20}
          step={1}
          digits={0}
          onChange={(v) => onChange({ bands: Math.round(v) })}
        />
        <div className="grid grid-cols-2 gap-1.5">
          <Slider
            label={t("femfig.range_lo")}
            unit="%"
            value={s.rangeLoPct}
            min={0}
            max={20}
            step={0.5}
            digits={1}
            onChange={(v) => onChange({ rangeLoPct: v })}
          />
          <Slider
            label={t("femfig.range_hi")}
            unit="%"
            value={s.rangeHiPct}
            min={80}
            max={100}
            step={0.1}
            digits={1}
            onChange={(v) => onChange({ rangeHiPct: v })}
          />
        </div>
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.range_hint")}</p>
        <div className="grid grid-cols-2 gap-1.5">
          <div className="space-y-1">
            <label className="text-[10px] text-muted-foreground">{t("femfig.scale_min")}</label>
            <input
              value={s.scaleMin ?? ""}
              placeholder={t("femfig.auto")}
              onChange={(e) => {
                const v = e.target.value.trim();
                onChange({ scaleMin: v === "" ? null : Number(v) });
              }}
              className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[10px] text-muted-foreground">{t("femfig.scale_max")}</label>
            <input
              value={s.scaleMax ?? ""}
              placeholder={t("femfig.auto")}
              onChange={(e) => {
                const v = e.target.value.trim();
                onChange({ scaleMax: v === "" ? null : Number(v) });
              }}
              className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <div className="space-y-1">
            <label className="text-[10px] text-muted-foreground">{t("femfig.legend_title")}</label>
            <input
              value={s.legendTitle}
              onChange={(e) => onChange({ legendTitle: e.target.value })}
              className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[10px] text-muted-foreground">{t("femfig.legend_unit")}</label>
            <input
              value={s.legendUnit}
              onChange={(e) => onChange({ legendUnit: e.target.value })}
              className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
            />
          </div>
        </div>
        <Switch label={t("femfig.legend_boxed")} checked={s.legendBoxed} onChange={(v) => onChange({ legendBoxed: v })} />
      </Section>

      <Section title={t("femfig.arrows")}>
        <Segmented
          label={t("femfig.arrow_mode")}
          hint={t("femfig.arrow_mode_hint")}
          value={s.arrowMode}
          options={[
            { value: "rank", label: t("femfig.mode_rank") },
            { value: "linear", label: t("femfig.mode_linear") },
            { value: "uniform", label: t("femfig.mode_uniform") },
          ]}
          onChange={(v) => onChange({ arrowMode: v as FemFigureSettings["arrowMode"] })}
        />
        <Slider
          label={t("femfig.arrow_length")}
          unit="mm"
          value={s.arrowMax}
          min={0.05}
          max={3}
          step={0.05}
          digits={2}
          onChange={(v) => onChange({ arrowMax: v })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.arrow_length_hint")}</p>
        <Slider
          label={t("femfig.arrow_width")}
          unit="pt"
          value={s.arrowWidth}
          min={0.1}
          max={2}
          step={0.05}
          digits={2}
          onChange={(v) => onChange({ arrowWidth: v })}
        />
        <Slider
          label={t("femfig.arrow_head")}
          unit="%"
          value={s.arrowHead * 100}
          min={10}
          max={60}
          step={1}
          digits={0}
          onChange={(v) => onChange({ arrowHead: v / 100 })}
        />
        <Switch
          label={t("femfig.colour_arrows")}
          checked={s.colorArrows}
          onChange={(v) => onChange({ colorArrows: v })}
        />
        {!s.colorArrows && (
          <div className="flex items-center gap-2">
            <label className="text-[11px] text-muted-foreground flex-1">{t("femfig.arrow_colour")}</label>
            <input
              type="color"
              value={s.arrowColor}
              onChange={(e) => onChange({ arrowColor: e.target.value })}
              className="h-7 w-12 rounded border border-border/50 bg-transparent"
            />
          </div>
        )}
        <Switch
          label={t("femfig.mark_out_of_plane")}
          hint={t("femfig.mark_out_of_plane_hint")}
          checked={s.markOutOfPlane}
          onChange={(v) => onChange({ markOutOfPlane: v })}
        />
      </Section>

      <Section title={t("femfig.section_body")}>
        <Switch
          label={t("femfig.fill_section")}
          hint={t("femfig.fill_section_hint")}
          checked={s.fillSection}
          onChange={(v) => onChange({ fillSection: v })}
        />
        {s.fillSection && (
          <Slider
            label={t("femfig.fill_opacity")}
            value={s.fillOpacity * 100}
            min={10}
            max={100}
            step={5}
            digits={0}
            onChange={(v) => onChange({ fillOpacity: v / 100 })}
          />
        )}
        <Slider
          label={t("femfig.outline_smooth")}
          value={s.outlineSmooth}
          min={0}
          max={3}
          step={1}
          digits={0}
          onChange={(v) => onChange({ outlineSmooth: Math.round(v) })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.outline_smooth_hint")}</p>
        <Slider
          label={t("femfig.outline_simplify")}
          unit="µm"
          value={s.outlineSimplifyMm * 1000}
          min={0}
          max={20}
          step={1}
          digits={0}
          onChange={(v) => onChange({ outlineSimplifyMm: v / 1000 })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">{t("femfig.outline_simplify_tip")}</p>
        <Slider
          label={t("femfig.outline_width")}
          unit="pt"
          value={s.outlineWidth}
          min={0.1}
          max={8}
          step={0.05}
          digits={2}
          onChange={(v) => onChange({ outlineWidth: v })}
        />
        {/* Line weights are quoted in points by every journal, so the slider
            stays in points — but the number people reach for is millimetres,
            and one is 2.835 of the other. Printing both saves the conversion
            and stops a "1 mm line" being set as 1 pt by mistake. */}
        <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
          {t("femfig.outline_width_hint", { mm: (s.outlineWidth / 2.8346).toFixed(2) })}
        </p>
        {s.showPlane && (
          <>
            <div className="space-y-1">
              <label className="text-[10px] text-muted-foreground">{t("femfig.plane_label")}</label>
              <input
                value={s.planeLabel}
                onChange={(e) => onChange({ planeLabel: e.target.value })}
                className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
              />
            </div>
            <div className="flex items-center gap-2">
              <label className="text-[11px] text-muted-foreground flex-1">{t("femfig.plane_colour")}</label>
              <input
                type="color"
                value={s.planeColor}
                onChange={(e) => onChange({ planeColor: e.target.value })}
                className="h-7 w-12 rounded border border-border/50 bg-transparent"
              />
            </div>
            <Slider
              label={t("femfig.plane_opacity")}
              value={s.planeOpacity * 100}
              min={5}
              max={90}
              step={5}
              digits={0}
              onChange={(v) => onChange({ planeOpacity: v / 100 })}
            />
          </>
        )}
      </Section>

      <Section title={t("femfig.typography")}>
        <div className="space-y-1">
          <label className="text-[10px] text-muted-foreground">{t("femfig.title")}</label>
          <input
            value={s.title}
            onChange={(e) => onChange({ title: e.target.value })}
            className="w-full h-7 px-2 rounded-md bg-card/60 border border-border/50 text-[11px] outline-none focus:border-primary"
          />
        </div>
        <Slider
          label={t("femfig.font")}
          unit="pt"
          value={s.font}
          min={5}
          max={18}
          step={0.5}
          digits={1}
          onChange={(v) => onChange({ font: v })}
        />
        <Slider
          label={t("femfig.label_size")}
          unit="pt"
          value={s.labelPt}
          min={7}
          max={24}
          step={0.5}
          digits={1}
          onChange={(v) => onChange({ labelPt: v })}
        />
        <Slider
          label={t("femfig.title_size")}
          unit="pt"
          value={s.titlePt}
          min={7}
          max={24}
          step={0.5}
          digits={1}
          onChange={(v) => onChange({ titlePt: v })}
        />
      </Section>

      <p className="px-3 pb-2 text-[10px] leading-relaxed text-muted-foreground">
        {t("femfig.footnote")}
      </p>
      <div className="px-3 pb-3">
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          onClick={() => onChange({ scaleMin: null, scaleMax: null })}
        >
          {t("femfig.reset_scale")}
        </Button>
      </div>
    </>
  );
}
