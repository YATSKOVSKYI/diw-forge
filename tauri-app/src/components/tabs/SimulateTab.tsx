import { useTranslation } from "react-i18next";
import { Play, Square, Route } from "lucide-react";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { useApp }   from "@/store";
import { SECTION_COLOR, type SectionType } from "@/lib/types";
import { fmtCount } from "@/lib/utils";
import { cn }       from "@/lib/utils";

/** Maps SectionType to its i18n key under the "sections." namespace. */
const SECTION_I18N: Record<SectionType, string> = {
  perimeter:       "sections.perimeter",
  inner_perimeter: "sections.inner_perimeter",
  infill:          "sections.infill",
  solid_infill:    "sections.solid_infill",
  support:         "sections.support",
  skirt:           "sections.skirt",
  brim:            "sections.brim",
  bridge:          "sections.bridge",
  raft:            "sections.raft",
  travel:          "sections.travel",
  unknown:         "sections.unknown",
  overlap:         "sections.overlap",
};

/** Stats about the loaded path shown in the inspect panel. */
function PathStats() {
  const { t } = useTranslation();
  const parsed = useApp((s) => s.parsed);
  if (!parsed) {
    return (
      <p className="text-[12px] text-muted-foreground">
        {t("simulate.no_model")}
      </p>
    );
  }

  // Count by section type
  const counts = new Map<string, number>();
  let extrudeCount = 0;
  let travelCount  = 0;
  for (const seg of parsed.segments) {
    counts.set(seg.section, (counts.get(seg.section) ?? 0) + 1);
    if (seg.is_extrusion) extrudeCount++;
    else                  travelCount++;
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        <Stat label={t("simulate.stat_layers")}    value={String(parsed.layer_count)} />
        <Stat label={t("simulate.stat_segments")}  value={fmtCount(parsed.segments.length)} />
        <Stat label={t("simulate.stat_extrusion")} value={fmtCount(extrudeCount)} />
        <Stat label={t("simulate.stat_travel")}    value={fmtCount(travelCount)} />
      </div>
      {/* Section breakdown */}
      <div className="flex flex-wrap gap-1 pt-0.5">
        {(Array.from(counts.entries()) as [SectionType, number][])
          .filter(([, n]) => n > 0)
          .sort(([, a], [, b]) => b - a)
          .map(([type, n]) => (
            <span
              key={type}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] bg-secondary/50 border border-border/40"
            >
              <span
                className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                style={{ background: SECTION_COLOR[type] ?? "#888" }}
              />
              {t(SECTION_I18N[type]) ?? type}: {fmtCount(n)}
            </span>
          ))}
      </div>
    </>
  );
}

export function SimulateTab() {
  const { t } = useTranslation();
  const sim         = useApp((s) => s.sim);
  const setSim      = useApp((s) => s.setSim);
  const resetSim    = useApp((s) => s.resetSim);
  const parsed      = useApp((s) => s.parsed);

  const canSim = !!parsed;

  function enterSim() {
    resetSim();
    setSim({ mode: true, playing: false, progress: 0 });
  }

  function exitSim() {
    setSim({ mode: false, playing: false });
  }

  return (
    <>
      {/* ── Activation ─────────────────────────────────────────────────────── */}
      <Section title={t("simulate.title")}>
        {!sim.mode ? (
          <>
            <Button
              variant="primary"
              size="lg"
              full
              disabled={!canSim}
              icon={<Play className="w-4 h-4" />}
              onClick={enterSim}
            >
              {t("simulate.start")}
            </Button>
            <p className="text-[11px] text-muted-foreground -mt-1">
              {t("simulate.start_hint")}
            </p>
          </>
        ) : (
          <>
            <div className={cn(
              "flex items-center gap-2 px-3 py-2 rounded-xl",
              "bg-primary/10 border border-primary/20 text-primary",
              "text-[12px] font-medium",
            )}>
              <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
              {t("simulate.active")}
            </div>
            <Button
              variant="outline"
              size="md"
              full
              icon={<Square className="w-3.5 h-3.5" />}
              onClick={exitSim}
            >
              {t("simulate.exit")}
            </Button>
          </>
        )}
      </Section>

      {/* ── Speed ──────────────────────────────────────────────────────────── */}
      <Section title={t("simulate.playback_speed")}>
        <Slider
          label={t("simulate.speed_multiplier")}
          unit="x"
          value={sim.speed}
          min={0.1}
          max={20}
          step={0.1}
          digits={1}
          onChange={(v) => setSim({ speed: v })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">
          {t("simulate.speed_hint")}
        </p>
      </Section>

      {/* ── Path info ──────────────────────────────────────────────────────── */}
      <Section title={t("simulate.path_info")}>
        <div className="flex items-center gap-2 pb-0.5">
          <Route className="w-3.5 h-3.5 text-muted-foreground" />
          <span className="text-[12px] text-muted-foreground font-medium">{t("simulate.loaded_model")}</span>
        </div>
        <PathStats />
      </Section>

      {/* ── How-to ─────────────────────────────────────────────────────────── */}
      <Section title={t("simulate.controls")}>
        <div className="space-y-1.5">
          {([
            [t("simulate.ctrl_space"),  t("simulate.ctrl_space_desc")],
            [t("simulate.ctrl_click"),  t("simulate.ctrl_click_desc")],
            [t("simulate.ctrl_drag"),   t("simulate.ctrl_drag_desc")],
            [t("simulate.ctrl_speed"),  t("simulate.ctrl_speed_desc")],
            [t("simulate.ctrl_reset"),  t("simulate.ctrl_reset_desc")],
          ] as const).map(([key, desc]) => (
            <div key={key} className="flex items-center gap-2.5">
              <kbd className={cn(
                "px-1.5 py-0.5 rounded text-[10px] font-mono font-medium",
                "bg-secondary border border-border/60 text-foreground/80 flex-shrink-0",
              )}>
                {key}
              </kbd>
              <span className="text-[11px] text-muted-foreground">{desc}</span>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Legend ─────────────────────────────────────────────────────────── */}
      <Section title={t("simulate.color_legend")}>
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {(Object.entries(SECTION_COLOR) as [SectionType, string][])
            .filter(([k]) => k !== "travel")
            .map(([type, color]) => (
              <div key={type} className="flex items-center gap-1.5">
                <span
                  className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
                  style={{ background: color }}
                />
                <span className="text-[11px] text-muted-foreground">
                  {t(SECTION_I18N[type]) ?? type}
                </span>
              </div>
            ))}
        </div>
      </Section>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[12px] font-mono tabular-nums text-foreground/90">{value}</span>
    </div>
  );
}
