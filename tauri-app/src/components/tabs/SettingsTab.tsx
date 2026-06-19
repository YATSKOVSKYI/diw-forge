import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImagePlus, Sun, Moon, Globe } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import { setLanguage } from "@/i18n/config";
import { type EnvironmentPreset, type ShadowQuality } from "@/lib/types";

const ENVIRONMENTS: { key: EnvironmentPreset; labelKey: string; tipKey: string }[] = [
  { key: "studio",  labelKey: "settings.env_studio",  tipKey: "settings.env_tip_studio" },
  { key: "softbox", labelKey: "settings.env_softbox", tipKey: "settings.env_tip_softbox" },
  { key: "neutral", labelKey: "settings.env_neutral", tipKey: "settings.env_tip_neutral" },
  { key: "warm",    labelKey: "settings.env_warm",    tipKey: "settings.env_tip_warm" },
  { key: "cool",    labelKey: "settings.env_cool",    tipKey: "settings.env_tip_cool" },
  { key: "none",    labelKey: "settings.env_none",    tipKey: "settings.env_tip_none" },
];

const SHADOW_QUALITIES: { key: ShadowQuality; labelKey: string; tipKey: string }[] = [
  { key: "low",    labelKey: "settings.shadow_quality_low",   tipKey: "settings.shadow_quality_tip_low" },
  { key: "medium", labelKey: "settings.shadow_quality_med",   tipKey: "settings.shadow_quality_tip_med" },
  { key: "high",   labelKey: "settings.shadow_quality_high",  tipKey: "settings.shadow_quality_tip_high" },
  { key: "ultra",  labelKey: "settings.shadow_quality_ultra", tipKey: "settings.shadow_quality_tip_ultra" },
];

const LANGUAGES = [
  { code: "en", label: "EN" },
  { code: "ru", label: "RU" },
  { code: "zh", label: "ZH" },
] as const;

export function SettingsTab() {
  const { t, i18n } = useTranslation();
  const theme          = useApp((s) => s.theme);
  const setTheme       = useApp((s) => s.setTheme);
  const precision      = useApp((s) => s.precision);
  const setPrecision   = useApp((s) => s.setPrecision);

  const render         = useApp((s) => s.render);
  const setRender      = useApp((s) => s.setRender);
  const showGrid       = useApp((s) => s.showGrid);
  const showTravel     = useApp((s) => s.showTravel);
  const brepPreview    = useApp((s) => s.brepPreview);
  const setShowGrid    = useApp((s) => s.setShowGrid);
  const setShowTravel  = useApp((s) => s.setShowTravel);
  const setBrepPreview = useApp((s) => s.setBrepPreview);
  const tube           = useApp((s) => s.tube);
  const setTube        = useApp((s) => s.setTube);

  const hdriInput = useRef<HTMLInputElement>(null);
  const [hdriName, setHdriName] = useState<string | null>(null);

  async function loadHdri(file: File | undefined) {
    if (!file) return;
    try {
      await sceneRef.get()?.loadHdriFile(file);
      setHdriName(file.name);
      setRender({ environment: "custom" });
    } catch (e) {
      console.error("HDRI load failed:", e);
    } finally {
      if (hdriInput.current) hdriInput.current.value = "";
    }
  }

  return (
    <>
      {/* ── Language ─────────────────────────────────────────────────── */}
      <Section title={<span className="flex items-center gap-1.5"><Globe className="w-3.5 h-3.5" /> {t("settings.language", "Language")}</span>}>
        <div className="grid grid-cols-3 gap-1.5">
          {LANGUAGES.map((lang) => (
            <button
              key={lang.code}
              type="button"
              onClick={() => setLanguage(lang.code)}
              className={cn(
                "h-9 rounded-lg text-[12px] font-medium transition-all border flex items-center justify-center gap-1.5",
                i18n.language === lang.code
                  ? "bg-primary text-primary-foreground border-primary shadow-sm"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
              )}
            >
              {lang.label}
            </button>
          ))}
        </div>
      </Section>

      {/* ── Theme ──────────────────────────────────────────────────────── */}
      <Section title={t("settings.theme")}>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setTheme("light")}
            className={cn(
              "h-9 rounded-lg text-[12px] font-medium transition-all border flex items-center justify-center gap-1.5",
              theme === "light"
                ? "bg-primary text-primary-foreground border-primary shadow-sm"
                : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
            )}
          >
            <Sun className="w-3.5 h-3.5" /> {t("settings.light")}
          </button>
          <button
            type="button"
            onClick={() => setTheme("dark")}
            className={cn(
              "h-9 rounded-lg text-[12px] font-medium transition-all border flex items-center justify-center gap-1.5",
              theme === "dark"
                ? "bg-primary text-primary-foreground border-primary shadow-sm"
                : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
            )}
          >
            <Moon className="w-3.5 h-3.5" /> {t("settings.dark")}
          </button>
        </div>
      </Section>

      {/* ── Decimal Precision ─────────────────────────────────────────── */}
      <Section title={t("settings.decimal_precision")}>
        <div className="grid grid-cols-4 gap-1">
          {([1, 2, 3, 4] as const).map((p) => {
            const labels = { 1: ".0", 2: ".00", 3: ".000", 4: ".0000" };
            const active = precision === p;
            return (
              <button
                key={p}
                type="button"
                onClick={() => setPrecision(p)}
                className={cn(
                  "h-8 text-[11px] rounded-md transition-colors border font-mono font-medium",
                  active
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                )}
              >
                {labels[p]}
              </button>
            );
          })}
        </div>
      </Section>

      {/* ── Environment ────────────────────────────────────────────────── */}
      <Section title={t("settings.environment")}>
        <div className="grid grid-cols-3 gap-1.5">
          {ENVIRONMENTS.map((p) => {
            const active = render.environment === p.key;
            return (
              <button
                key={p.key}
                type="button"
                title={t(p.tipKey)}
                onClick={() => { setHdriName(null); setRender({ environment: p.key }); }}
                className={cn(
                  "h-9 rounded-lg text-[12px] font-medium transition-all border",
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                )}
              >
                {t(p.labelKey)}
              </button>
            );
          })}
        </div>
        <input
          ref={hdriInput}
          type="file"
          accept=".hdr"
          className="hidden"
          onChange={(e) => loadHdri(e.target.files?.[0])}
        />
        <Button
          variant={render.environment === "custom" ? "primary" : "outline"}
          size="md"
          full
          icon={<ImagePlus className="w-3.5 h-3.5" />}
          onClick={() => hdriInput.current?.click()}
        >
          {t("settings.load_hdri")}
        </Button>
        {hdriName && (
          <p className="text-[11px] text-muted-foreground truncate">
            {t("settings.hdri_label")} <span className="text-foreground/80 font-mono">{hdriName}</span>
          </p>
        )}
        <Slider label={t("settings.exposure")}      value={render.exposure}      min={0.35} max={2.4} step={0.01} digits={2} onChange={(v) => setRender({ exposure: v })} />
        <Slider label={t("settings.hdr_intensity")} value={render.env_intensity} min={0}    max={3}   step={0.05} digits={2} onChange={(v) => setRender({ env_intensity: v })} />
      </Section>

      {/* ── Shadows ────────────────────────────────────────────────────── */}
      <Section title={t("settings.shadows")}>
        <Switch label={t("settings.hq_shadows")} checked={render.shadows} onChange={(v) => setRender({ shadows: v })} />
        <div>
          <p className="text-[11px] text-muted-foreground mb-1.5">{t("settings.shadow_quality")}</p>
          <div className="grid grid-cols-4 gap-1">
            {SHADOW_QUALITIES.map((q) => (
              <button
                key={q.key}
                type="button"
                title={t(q.tipKey)}
                disabled={!render.shadows}
                onClick={() => setRender({ shadow_quality: q.key })}
                className={cn(
                  "h-8 text-[11px] rounded-md transition-colors border",
                  render.shadow_quality === q.key
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                  !render.shadows && "opacity-50",
                )}
              >
                {t(q.labelKey)}
              </button>
            ))}
          </div>
        </div>
        <Slider label={t("settings.shadow_strength")} value={render.shadow_strength} min={0} max={1} step={0.01} digits={2} disabled={!render.shadows} onChange={(v) => setRender({ shadow_strength: v })} />
        <Slider label={t("settings.shadow_softness")} value={render.shadow_softness} min={0} max={1} step={0.01} digits={2} disabled={!render.shadows} onChange={(v) => setRender({ shadow_softness: v })} />
      </Section>

      {/* ── Grid ───────────────────────────────────────────────────────── */}
      <Section title={t("settings.grid")}>
        <Switch
          label={t("settings.show_grid")}
          hint={t("settings.show_grid_hint")}
          checked={showGrid}
          onChange={setShowGrid}
        />
        <Slider
          label={t("settings.grid_spacing")} unit="mm"
          value={render.grid_spacing}
          min={1} max={50} step={1} digits={0}
          disabled={!showGrid}
          onChange={(v) => setRender({ grid_spacing: Math.max(1, Math.round(v)) })}
        />
        <p className="text-[11px] text-muted-foreground">
          {t("settings.grid_divisions", { count: Math.round(600 / Math.max(1, render.grid_spacing)) })}
        </p>
      </Section>

      {/* ── Display ────────────────────────────────────────────────────── */}
      <Section title={t("settings.display")}>
        <Switch
          label={t("settings.cad_edges")}
          hint={t("settings.cad_edges_hint")}
          checked={render.cad_edges}
          onChange={(v) => setRender({ cad_edges: v })}
        />
        <Slider label={t("settings.edge_opacity")} value={render.cad_edge_opacity} min={0.08} max={0.9} step={0.01} digits={2} disabled={!render.cad_edges} onChange={(v) => setRender({ cad_edge_opacity: v })} />
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] text-muted-foreground">{t("settings.edge_color")}</span>
          <input
            type="color"
            value={render.cad_edge_color}
            disabled={!render.cad_edges}
            onChange={(e) => setRender({ cad_edge_color: e.target.value })}
            className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer disabled:opacity-50"
          />
        </div>
        <Slider label={t("settings.crease_angle")} unit="deg" value={render.cad_edge_threshold} min={1} max={45} step={1} digits={0} disabled={!render.cad_edges} onChange={(v) => setRender({ cad_edge_threshold: v })} />
        <Switch
          label={t("settings.brep_preview")}
          hint={t("settings.brep_preview_hint")}
          checked={brepPreview}
          onChange={setBrepPreview}
        />
        <Switch label={t("settings.show_travel")} checked={showTravel} onChange={setShowTravel} />
      </Section>

      {/* ── Tube mesh ──────────────────────────────────────────────────── */}
      <Section title={t("settings.tube_mesh")}>
        <Slider
          label={t("settings.tube_sides")}
          value={tube.sides} min={3} max={64} step={1} digits={0}
          onChange={(v) => setTube({ sides: Math.round(v) })}
        />
        <p className="text-[11px] text-muted-foreground">
          {t("settings.tube_sides_note")}
        </p>
      </Section>

      {/* ── Performance ────────────────────────────────────────────────── */}
      <Section title={t("settings.performance")}>
        <Switch label={t("settings.show_fps")} checked={render.show_fps} onChange={(v) => setRender({ show_fps: v })} />
        <Slider label={t("settings.render_scale")} value={render.pixel_ratio} min={0.75} max={2.0} step={0.05} digits={2} onChange={(v) => setRender({ pixel_ratio: v })} />
        <div className="grid grid-cols-2 gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setRender({ pixel_ratio: 1.0, shadow_quality: "medium", shadow_softness: 0.35 })}>
            {t("settings.fast")}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setRender({ pixel_ratio: 1.5, shadow_quality: "high", shadow_softness: 0.55 })}>
            {t("settings.quality")}
          </Button>
        </div>
      </Section>
    </>
  );
}
