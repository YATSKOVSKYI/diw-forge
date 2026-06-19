import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { type XyPlacement } from "@/lib/types";

const XY_PLACEMENTS: { key: XyPlacement; labelKey: string; tipKey: string }[] = [
  { key: "corner", labelKey: "model.xy_corner", tipKey: "model.xy_corner_tip" },
  { key: "center", labelKey: "model.xy_center", tipKey: "model.xy_center_tip" },
  { key: "keep",   labelKey: "model.xy_keep",   tipKey: "model.xy_keep_tip" },
];

export function ModelTab() {
  const { t } = useTranslation();
  const parsed  = useApp((s) => s.parsed);
  const tr      = useApp((s) => s.transform);
  const setTr   = useApp((s) => s.setTransform);
  const resetTr = useApp((s) => s.resetTransform);

  const modelLoaded = parsed !== null;

  if (!modelLoaded) {
    return (
      <Section>
        <p className="text-[12px] text-muted-foreground">
          {t("model.no_model")}
        </p>
      </Section>
    );
  }

  return (
    <Section
      title={t("model.transform")}
      action={
        <Button
          size="sm"
          variant="ghost"
          icon={<RotateCcw className="w-3 h-3" />}
          onClick={resetTr}
        >
          {t("model.reset")}
        </Button>
      }
    >
      <Slider
        label={t("model.rotate_x")} unit="°"
        value={tr.rx} min={-180} max={180} step={1} digits={0}
        onChange={(v) => setTr({ rx: v })}
      />
      <Slider
        label={t("model.rotate_y")} unit="°"
        value={tr.ry} min={-180} max={180} step={1} digits={0}
        onChange={(v) => setTr({ ry: v })}
      />
      <Slider
        label={t("model.rotate_z")} unit="°"
        value={tr.rz} min={-180} max={180} step={1} digits={0}
        onChange={(v) => setTr({ rz: v })}
      />

      <div>
        <p className="text-[11px] text-muted-foreground mb-1.5">{t("model.quick_rotations")}</p>
        <div className="grid grid-cols-3 gap-1">
          {(["X", "Y", "Z"] as const).map((axis) =>
            ([90, -90] as const).map((deg) => (
              <Button
                key={`${axis}${deg}`}
                size="sm"
                variant="outline"
                onClick={() => {
                  const k = `r${axis.toLowerCase()}` as "rx" | "ry" | "rz";
                  setTr({ [k]: deg } as Partial<typeof tr>);
                }}
              >
                {axis}{deg >= 0 ? "+" : "−"}90°
              </Button>
            ))
          )}
        </div>
      </div>

      <Switch
        label={t("model.place_on_bed")}
        hint={t("model.place_on_bed_hint")}
        checked={tr.place_on_bed}
        onChange={(v) => setTr({ place_on_bed: v })}
      />

      <div>
        <p className="text-[11px] text-muted-foreground mb-1.5">{t("model.xy_placement")}</p>
        <div className="grid grid-cols-3 gap-1">
          {XY_PLACEMENTS.map((p) => (
            <button
              key={p.key}
              type="button"
              title={t(p.tipKey)}
              onClick={() => setTr({ xy: p.key })}
              className={cn(
                "h-8 text-[12px] rounded-md transition-colors border",
                tr.xy === p.key
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
              )}
            >
              {t(p.labelKey)}
            </button>
          ))}
        </div>
      </div>
    </Section>
  );
}
