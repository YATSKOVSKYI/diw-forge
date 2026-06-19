/**
 * SubstrateTab — glass print-plate configuration.
 *
 * Separated from LookTab so material editing lives in MaterialTab and
 * substrate geometry / optical settings live here.
 */
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImagePlus } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import type { MaterialTexture, SubstrateState } from "@/lib/types";

type GlassPreset = Pick<SubstrateState, "color" | "transmission" | "roughness" | "ior">;

const GLASS_PRESETS: { labelKey: string; tipKey: string; p: GlassPreset }[] = [
  { labelKey: "substrate.preset_clear",   tipKey: "substrate.preset_tip_clear",
    p: { color: "#ddeeff", transmission: 0.96, roughness: 0.02, ior: 1.52 } },
  { labelKey: "substrate.preset_blue",    tipKey: "substrate.preset_tip_blue",
    p: { color: "#7ab8e0", transmission: 0.88, roughness: 0.04, ior: 1.52 } },
  { labelKey: "substrate.preset_frosted", tipKey: "substrate.preset_tip_frosted",
    p: { color: "#e0eaf2", transmission: 0.72, roughness: 0.55, ior: 1.52 } },
  { labelKey: "substrate.preset_crystal", tipKey: "substrate.preset_tip_crystal",
    p: { color: "#f0f0ff", transmission: 0.97, roughness: 0.01, ior: 2.10 } },
];

const TEXTURES: { key: MaterialTexture; labelKey: string; tipKey: string }[] = [
  { key: "none",      labelKey: "substrate.texture_none",      tipKey: "substrate.texture_tip_none" },
  { key: "rough",     labelKey: "substrate.texture_rough",     tipKey: "substrate.texture_tip_rough" },
  { key: "noise",     labelKey: "substrate.texture_noise",     tipKey: "substrate.texture_tip_noise" },
  { key: "cells",     labelKey: "substrate.texture_cells",     tipKey: "substrate.texture_tip_cells" },
  { key: "ripple",    labelKey: "substrate.texture_ripple",    tipKey: "substrate.texture_tip_ripple" },
  { key: "scratches", labelKey: "substrate.texture_scratches", tipKey: "substrate.texture_tip_scratches" },
  { key: "brushed",   labelKey: "substrate.texture_brushed",   tipKey: "substrate.texture_tip_brushed" },
  { key: "fabric",    labelKey: "substrate.texture_fabric",    tipKey: "substrate.texture_tip_fabric" },
];

export function SubstrateTab() {
  const { t } = useTranslation();
  const substrate    = useApp((s) => s.substrate);
  const setSubstrate = useApp((s) => s.setSubstrate);

  const subTexInput = useRef<HTMLInputElement>(null);
  const [subTexName, setSubTexName] = useState<string | null>(null);

  async function loadSubTexture(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await sceneRef.get()?.loadCustomSubstrateTexture(reader.result as string);
        setSubTexName(file.name);
        setSubstrate({ texture: "custom" });
      } catch (e) {
        console.error("Substrate height map load failed:", e);
      }
    };
    reader.readAsDataURL(file);
    if (subTexInput.current) subTexInput.current.value = "";
  }

  return (
    <>
      {/* ── Enable ─────────────────────────────────────────────────────── */}
      <Section title={t("substrate.print_plate")}>
        <Switch
          label={t("substrate.glass_print_plate")}
          hint={t("substrate.glass_print_plate_hint")}
          checked={substrate.enabled}
          onChange={(v) => setSubstrate({ enabled: v })}
        />
      </Section>

      {substrate.enabled && (
        <>
          {/* ── Glass preset ─────────────────────────────────────────────── */}
          <Section title={t("substrate.glass_type")}>
            <div className="grid grid-cols-4 gap-1.5">
              {GLASS_PRESETS.map((gp) => {
                const active =
                  substrate.color        === gp.p.color        &&
                  substrate.transmission === gp.p.transmission &&
                  substrate.roughness    === gp.p.roughness    &&
                  substrate.ior          === gp.p.ior;
                return (
                  <button
                    key={gp.labelKey}
                    type="button"
                    title={t(gp.tipKey)}
                    onClick={() => setSubstrate(gp.p)}
                    className={cn(
                      "h-9 rounded-lg text-[11px] font-medium transition-all border",
                      active
                        ? "bg-primary text-primary-foreground border-primary shadow-sm"
                        : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                    )}
                  >
                    {t(gp.labelKey)}
                  </button>
                );
              })}
            </div>
          </Section>

          {/* ── Dimensions ───────────────────────────────────────────────── */}
          <Section title={t("substrate.dimensions")}>
            <Slider label={t("substrate.width_mm")}     value={substrate.width}         min={5}   max={200} step={1}   digits={0} onChange={(v) => setSubstrate({ width: v })} />
            <Slider label={t("substrate.depth_mm")}     value={substrate.depth}         min={5}   max={200} step={1}   digits={0} onChange={(v) => setSubstrate({ depth: v })} />
            <Slider label={t("substrate.thickness_mm")} value={substrate.thickness}     min={0.5} max={15}  step={0.1} digits={1} onChange={(v) => setSubstrate({ thickness: v })} />
            <Slider label={t("substrate.corner_radius")} value={substrate.corner_radius} min={0}   max={12}  step={0.1} digits={1} onChange={(v) => setSubstrate({ corner_radius: v })} />
          </Section>

          {/* ── Position ─────────────────────────────────────────────────── */}
          <Section title={t("substrate.position")}>
            <Slider label={t("substrate.center_x")} value={substrate.cx} min={-100} max={100} step={0.5} digits={1} onChange={(v) => setSubstrate({ cx: v })} />
            <Slider label={t("substrate.center_y")} value={substrate.cy} min={-100} max={100} step={0.5} digits={1} onChange={(v) => setSubstrate({ cy: v })} />
            <Button
              variant="outline"
              size="sm"
              full
              onClick={() => {
                const c = sceneRef.get()?.getModelCenter();
                if (c) setSubstrate({ cx: c[0], cy: c[1] });
              }}
            >
              {t("substrate.center_under_model")}
            </Button>
          </Section>

          {/* ── Optical properties ───────────────────────────────────────── */}
          <Section title={t("substrate.optical")}>
            <Slider label={t("substrate.transmission")} value={substrate.transmission} min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ transmission: v })} />
            <Slider label={t("substrate.roughness")}    value={substrate.roughness}    min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ roughness: v })} />
            <Slider label={t("substrate.ior")}          value={substrate.ior}          min={1.0} max={2.5} step={0.01} digits={2} onChange={(v) => setSubstrate({ ior: v })} />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] text-muted-foreground">{t("substrate.tint_color")}</span>
              <input
                type="color"
                value={substrate.color}
                onChange={(e) => setSubstrate({ color: e.target.value })}
                className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
              />
            </div>
          </Section>

          {/* ── Surface texture ───────────────────────────────────────────── */}
          <Section title={t("substrate.surface_texture")}>
            <div className="grid grid-cols-4 gap-1.5">
              {TEXTURES.map((tex) => (
                <button
                  key={tex.key}
                  type="button"
                  title={t(tex.tipKey)}
                  onClick={() => setSubstrate({ texture: tex.key })}
                  className={cn(
                    "h-8 rounded-lg text-[10px] font-medium border transition-all",
                    substrate.texture === tex.key
                      ? "bg-primary text-primary-foreground border-primary shadow-sm"
                      : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                  )}
                >
                  {t(tex.labelKey)}
                </button>
              ))}
            </div>

            <input
              ref={subTexInput}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => loadSubTexture(e.target.files?.[0])}
            />
            <Button
              variant={substrate.texture === "custom" ? "primary" : "outline"}
              size="md"
              full
              icon={<ImagePlus className="w-3.5 h-3.5" />}
              onClick={() => subTexInput.current?.click()}
            >
              {t("substrate.load_height_map")}
            </Button>
            {subTexName && (
              <p className="text-[11px] text-muted-foreground truncate">
                {t("substrate.map_label")} <span className="text-foreground/80 font-mono">{subTexName}</span>
              </p>
            )}

            {substrate.texture !== "none" && (
              <>
                <Slider label={t("substrate.scale_mm")} value={substrate.texture_scale}    min={0.01} max={8}   step={0.01} digits={2} onChange={(v) => setSubstrate({ texture_scale: v })} />
                <Slider label={t("substrate.strength")}  value={substrate.texture_strength} min={0}    max={2}   step={0.05} digits={2} onChange={(v) => setSubstrate({ texture_strength: v })} />
                <Slider label={t("substrate.rotation")}  value={substrate.texture_rotation} min={0}    max={360} step={5}    digits={0} unit="°" onChange={(v) => setSubstrate({ texture_rotation: v })} />
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-muted-foreground">{t("substrate.direction")}</span>
                  <div className="flex gap-1 ml-auto">
                    {([false, true] as const).map((inv) => (
                      <button
                        key={String(inv)}
                        type="button"
                        onClick={() => setSubstrate({ texture_invert: inv })}
                        className={cn(
                          "px-2.5 h-7 rounded-md text-[11px] font-medium border transition-all",
                          substrate.texture_invert === inv
                            ? "bg-primary text-primary-foreground border-primary"
                            : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                        )}
                      >
                        {inv ? t("substrate.concave") : t("substrate.convex")}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </Section>
        </>
      )}
    </>
  );
}
