/**
 * SubstrateTab — glass print-plate configuration.
 *
 * Separated from LookTab so material editing lives in MaterialTab and
 * substrate geometry / optical settings live here.
 */
import { useRef, useState } from "react";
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

const GLASS_PRESETS: { label: string; tip: string; p: GlassPreset }[] = [
  { label: "Clear",   tip: "Optically clear borosilicate glass",
    p: { color: "#ddeeff", transmission: 0.96, roughness: 0.02, ior: 1.52 } },
  { label: "Blue",    tip: "Tinted laboratory slide glass",
    p: { color: "#7ab8e0", transmission: 0.88, roughness: 0.04, ior: 1.52 } },
  { label: "Frosted", tip: "Acid-etched / sandblasted glass",
    p: { color: "#e0eaf2", transmission: 0.72, roughness: 0.55, ior: 1.52 } },
  { label: "Crystal", tip: "High-IOR lead crystal",
    p: { color: "#f0f0ff", transmission: 0.97, roughness: 0.01, ior: 2.10 } },
];

const TEXTURES: { key: MaterialTexture; label: string; tip: string }[] = [
  { key: "none",      label: "None",      tip: "No surface texture" },
  { key: "rough",     label: "Rough",     tip: "Multi-octave sine noise" },
  { key: "noise",     label: "Noise",     tip: "Fractal value noise" },
  { key: "cells",     label: "Cells",     tip: "Voronoi cellular noise" },
  { key: "ripple",    label: "Ripple",    tip: "Diagonal wave" },
  { key: "scratches", label: "Scratches", tip: "Fine parallel scratch lines" },
  { key: "brushed",   label: "Brushed",   tip: "Parallel ridges" },
  { key: "fabric",    label: "Fabric",    tip: "Woven textile impression" },
];

export function SubstrateTab() {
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
      <Section title="Print plate">
        <Switch
          label="Glass print plate"
          hint="Transparent plate on which the scaffold rests"
          checked={substrate.enabled}
          onChange={(v) => setSubstrate({ enabled: v })}
        />
      </Section>

      {substrate.enabled && (
        <>
          {/* ── Glass preset ─────────────────────────────────────────────── */}
          <Section title="Glass type">
            <div className="grid grid-cols-4 gap-1.5">
              {GLASS_PRESETS.map((gp) => {
                const active =
                  substrate.color        === gp.p.color        &&
                  substrate.transmission === gp.p.transmission &&
                  substrate.roughness    === gp.p.roughness    &&
                  substrate.ior          === gp.p.ior;
                return (
                  <button
                    key={gp.label}
                    type="button"
                    title={gp.tip}
                    onClick={() => setSubstrate(gp.p)}
                    className={cn(
                      "h-9 rounded-lg text-[11px] font-medium transition-all border",
                      active
                        ? "bg-primary text-primary-foreground border-primary shadow-sm"
                        : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                    )}
                  >
                    {gp.label}
                  </button>
                );
              })}
            </div>
          </Section>

          {/* ── Dimensions ───────────────────────────────────────────────── */}
          <Section title="Dimensions">
            <Slider label="Width, mm"     value={substrate.width}         min={5}   max={200} step={1}   digits={0} onChange={(v) => setSubstrate({ width: v })} />
            <Slider label="Depth, mm"     value={substrate.depth}         min={5}   max={200} step={1}   digits={0} onChange={(v) => setSubstrate({ depth: v })} />
            <Slider label="Thickness, mm" value={substrate.thickness}     min={0.5} max={15}  step={0.1} digits={1} onChange={(v) => setSubstrate({ thickness: v })} />
            <Slider label="Corner radius" value={substrate.corner_radius} min={0}   max={12}  step={0.1} digits={1} onChange={(v) => setSubstrate({ corner_radius: v })} />
          </Section>

          {/* ── Position ─────────────────────────────────────────────────── */}
          <Section title="Position">
            <Slider label="Center X, mm" value={substrate.cx} min={-100} max={100} step={0.5} digits={1} onChange={(v) => setSubstrate({ cx: v })} />
            <Slider label="Center Y, mm" value={substrate.cy} min={-100} max={100} step={0.5} digits={1} onChange={(v) => setSubstrate({ cy: v })} />
            <Button
              variant="outline"
              size="sm"
              full
              onClick={() => {
                const c = sceneRef.get()?.getModelCenter();
                if (c) setSubstrate({ cx: c[0], cy: c[1] });
              }}
            >
              Center under model
            </Button>
          </Section>

          {/* ── Optical properties ───────────────────────────────────────── */}
          <Section title="Optical">
            <Slider label="Transmission" value={substrate.transmission} min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ transmission: v })} />
            <Slider label="Roughness"    value={substrate.roughness}    min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ roughness: v })} />
            <Slider label="IOR"          value={substrate.ior}          min={1.0} max={2.5} step={0.01} digits={2} onChange={(v) => setSubstrate({ ior: v })} />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] text-muted-foreground">Tint color</span>
              <input
                type="color"
                value={substrate.color}
                onChange={(e) => setSubstrate({ color: e.target.value })}
                className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
              />
            </div>
          </Section>

          {/* ── Surface texture ───────────────────────────────────────────── */}
          <Section title="Surface texture">
            <div className="grid grid-cols-4 gap-1.5">
              {TEXTURES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  title={t.tip}
                  onClick={() => setSubstrate({ texture: t.key })}
                  className={cn(
                    "h-8 rounded-lg text-[10px] font-medium border transition-all",
                    substrate.texture === t.key
                      ? "bg-primary text-primary-foreground border-primary shadow-sm"
                      : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                  )}
                >
                  {t.label}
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
              Load height map
            </Button>
            {subTexName && (
              <p className="text-[11px] text-muted-foreground truncate">
                Map: <span className="text-foreground/80 font-mono">{subTexName}</span>
              </p>
            )}

            {substrate.texture !== "none" && (
              <>
                <Slider label="Scale, mm" value={substrate.texture_scale}    min={0.01} max={8}   step={0.01} digits={2} onChange={(v) => setSubstrate({ texture_scale: v })} />
                <Slider label="Strength"  value={substrate.texture_strength} min={0}    max={2}   step={0.05} digits={2} onChange={(v) => setSubstrate({ texture_strength: v })} />
                <Slider label="Rotation"  value={substrate.texture_rotation} min={0}    max={360} step={5}    digits={0} unit="°" onChange={(v) => setSubstrate({ texture_rotation: v })} />
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-muted-foreground">Direction</span>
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
                        {inv ? "Concave" : "Convex"}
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
