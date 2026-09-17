// Figures tab: settings of the conduction-field figure.
//
// The figure shows the same quantity, layers and colour scale as the viewport
// (`condViz`), so what was checked on screen is what gets published.

import { useTranslation } from "react-i18next";

import { CondVizOptions } from "@/components/ConductionHints";
import { Section } from "@/components/ui/Section";
import { Segmented } from "@/components/ui/Segmented";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import { fmtSig, type ConductionReport, type CondVizState } from "@/lib/conduction";
import { MathText } from "@/lib/mathText";

export function ConductionFigureControls({
  busy,
  error,
  report,
}: {
  busy: boolean;
  error: string | null;
  report: ConductionReport | null;
}) {
  const { t } = useTranslation();
  const viz = useApp((s) => s.condViz);
  const setViz = useApp((s) => s.setCondViz);
  const parsed = useApp((s) => s.parsed);

  const status = !parsed
    ? t("cond.fig_need_geometry")
    : busy
      ? t("cond.fig_solving")
      : error
        ? t(`cond.reason_${error}`, { defaultValue: error })
        : report?.status.connected
          ? t("cond.fig_ready", { value: fmtSig(report.factors.sigma_ratio), axis: report.axis.toUpperCase() })
          : "";

  return (
    <Section title={t("cond.fig_section")}>
      {status && (
        <p className={error ? "text-[11px] leading-snug text-amber-600 dark:text-amber-500" : "text-[11px] leading-snug text-muted-foreground"}>
          <MathText>{status}</MathText>
        </p>
      )}
      <Segmented<CondVizState["figView"]>
        label={t("cond.fig_view")}
        value={viz.figView}
        options={(["iso", "top", "front"] as const).map((v) => ({ value: v, label: t(`cond.fig_view_${v}`) }))}
        onChange={(v) => setViz({ figView: v })}
      />
      <CondVizOptions forFigure />
      <Switch
        label={t("cond.fig_caption")}
        checked={viz.figCaption}
        onChange={(v) => setViz({ figCaption: v })}
      />
    </Section>
  );
}
