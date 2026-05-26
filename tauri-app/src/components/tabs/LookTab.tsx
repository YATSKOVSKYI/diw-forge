import { useRef, useState } from "react";
import { ImagePlus } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import {
  type EnvironmentPreset, type MaterialState, type MaterialTexture,
  type ShadowQuality, type SubstrateState,
} from "@/lib/types";

interface Preset {
  key:  MaterialState["preset"];
  label: string;
  /** metallic */ m:   number;
  /** roughness */ r:  number;
  /** clearcoat */ cc: number;
  /** clearcoat roughness */ ccr: number;
  /** sheen */ sh:     number;
  /** sheen color */ shc: string;
  tip: string;
}
// Four ceramic-specific presets (row 1) + four general ones (row 2).
// All values drive MeshPhysicalMaterial directly.
const PRESETS: Preset[] = [
  // ── Ceramics ──────────────────────────────────────────────────────────────
  { key: "clay",      label: "Clay",      m: 0.0, r: 0.90, cc: 0.0,  ccr: 0.30, sh: 0.35, shc: "#c8a060",
    tip: "Raw unfired ceramic — velvety matte with a warm sheen" },
  { key: "porcelain", label: "Porcelain", m: 0.0, r: 0.52, cc: 0.65, ccr: 0.12, sh: 0.0,  shc: "#ffffff",
    tip: "Fine fired porcelain — smooth with a soft glaze" },
  { key: "glazed",    label: "Glazed",    m: 0.0, r: 0.78, cc: 0.92, ccr: 0.04, sh: 0.0,  shc: "#ffffff",
    tip: "Fired ceramic with a bright smooth glaze" },
  { key: "matte",     label: "Matte",     m: 0.0, r: 0.85, cc: 0.0,  ccr: 0.20, sh: 0.0,  shc: "#ffffff",
    tip: "Flat matte — painted or uncoated plastic" },
  // ── General ───────────────────────────────────────────────────────────────
  { key: "satin",     label: "Satin",     m: 0.0, r: 0.45, cc: 0.0,  ccr: 0.20, sh: 0.0,  shc: "#ffffff",
    tip: "Semi-gloss plastic / coated surface" },
  { key: "gloss",     label: "Gloss",     m: 0.0, r: 0.10, cc: 0.0,  ccr: 0.20, sh: 0.0,  shc: "#ffffff",
    tip: "Polished high-gloss plastic" },
  { key: "metal",     label: "Metal",     m: 1.0, r: 0.55, cc: 0.0,  ccr: 0.20, sh: 0.0,  shc: "#ffffff",
    tip: "Brushed or anodised metal" },
  { key: "polish",    label: "Polish",    m: 1.0, r: 0.08, cc: 0.0,  ccr: 0.20, sh: 0.0,  shc: "#ffffff",
    tip: "Mirror-polished metal" },
];

const ENVIRONMENTS: { key: EnvironmentPreset; label: string; tip: string }[] = [
  { key: "studio",  label: "Studio",  tip: "Balanced CAD studio lighting" },
  { key: "softbox", label: "Softbox", tip: "Large soft reflections" },
  { key: "neutral", label: "Neutral", tip: "Even product-review lighting" },
  { key: "warm",    label: "Warm",    tip: "Warm front key light" },
  { key: "cool",    label: "Cool",    tip: "Cool technical studio" },
  { key: "none",    label: "None",    tip: "Direct lights only" },
];

const SHADOW_QUALITIES: { key: ShadowQuality; label: string; tip: string }[] = [
  { key: "low",    label: "Low",    tip: "1024 shadow map - fastest" },
  { key: "medium", label: "Med",    tip: "2048 shadow map" },
  { key: "high",   label: "High",   tip: "4096 shadow map" },
  { key: "ultra",  label: "Ultra",  tip: "8192 shadow map - heavy" },
];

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
  // Row 1 — height / noise
  { key: "none",      label: "None",      tip: "No surface texture — flat normals" },
  { key: "rough",     label: "Rough",     tip: "Multi-octave sine noise (unglazed clay)" },
  { key: "noise",     label: "Noise",     tip: "Fractal value noise — organic random bumps" },
  { key: "cells",     label: "Cells",     tip: "Voronoi cells — cracked / mosaic ceramic" },
  // Row 2 — directional / geometric
  { key: "ripple",    label: "Ripple",    tip: "Diagonal wave (thrown-pottery ring marks)" },
  { key: "scratches", label: "Scratches", tip: "Fine parallel scratch lines" },
  { key: "brushed",   label: "Brushed",   tip: "Parallel ridges — lathe / nozzle marks" },
  { key: "fabric",    label: "Fabric",    tip: "Woven textile impression in clay" },
];

export function LookTab() {
  const mat            = useApp((s) => s.material);
  const setMaterial    = useApp((s) => s.setMaterial);
  const render         = useApp((s) => s.render);
  const setRender      = useApp((s) => s.setRender);
  const showGrid       = useApp((s) => s.showGrid);
  const showTravel     = useApp((s) => s.showTravel);
  const brepPreview    = useApp((s) => s.brepPreview);
  const setShowGrid    = useApp((s) => s.setShowGrid);
  const setShowTravel  = useApp((s) => s.setShowTravel);
  const setBrepPreview = useApp((s) => s.setBrepPreview);
  const substrate      = useApp((s) => s.substrate);
  const setSubstrate   = useApp((s) => s.setSubstrate);

  const hdriInput    = useRef<HTMLInputElement>(null);
  const matTexInput  = useRef<HTMLInputElement>(null);
  const subTexInput  = useRef<HTMLInputElement>(null);

  const [hdriName,   setHdriName]   = useState<string | null>(null);
  const [matTexName, setMatTexName] = useState<string | null>(null);
  const [subTexName, setSubTexName] = useState<string | null>(null);

  function fileToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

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

  async function loadMatTexture(file: File | undefined) {
    if (!file) return;
    try {
      const url = await fileToDataUrl(file);
      await sceneRef.get()?.loadCustomTexture(url);
      setMatTexName(file.name);
      setMaterial({ texture: "custom" });
    } catch (e) {
      console.error("Height map load failed:", e);
    } finally {
      if (matTexInput.current) matTexInput.current.value = "";
    }
  }

  async function loadSubTexture(file: File | undefined) {
    if (!file) return;
    try {
      const url = await fileToDataUrl(file);
      await sceneRef.get()?.loadCustomSubstrateTexture(url);
      setSubTexName(file.name);
      setSubstrate({ texture: "custom" });
    } catch (e) {
      console.error("Substrate height map load failed:", e);
    } finally {
      if (subTexInput.current) subTexInput.current.value = "";
    }
  }

  return (
    <>
      <Section title="Environment">
        <div className="grid grid-cols-3 gap-1.5">
          {ENVIRONMENTS.map((p) => {
            const active = render.environment === p.key;
            return (
              <button
                key={p.key}
                type="button"
                title={p.tip}
                onClick={() => {
                  setHdriName(null);
                  setRender({ environment: p.key });
                }}
                className={cn(
                  "h-9 rounded-lg text-[12px] font-medium transition-all border",
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                )}
              >
                {p.label}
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
          Load HDRI
        </Button>
        {hdriName && (
          <p className="text-[11px] text-muted-foreground truncate">
            HDRI: <span className="text-foreground/80 font-mono">{hdriName}</span>
          </p>
        )}
        <Slider
          label="Exposure"
          value={render.exposure}
          min={0.35} max={2.4} step={0.01}
          digits={2}
          onChange={(v) => setRender({ exposure: v })}
        />
        <Slider
          label="HDR intensity"
          value={render.env_intensity}
          min={0} max={3} step={0.05}
          digits={2}
          onChange={(v) => setRender({ env_intensity: v })}
        />
      </Section>

      <Section title="Shadows">
        <Switch
          label="High-quality shadows"
          checked={render.shadows}
          onChange={(v) => setRender({ shadows: v })}
        />
        <Switch
          label="Studio floor"
          hint="Receives model shadows below the grid"
          checked={render.studio_floor}
          onChange={(v) => setRender({ studio_floor: v })}
        />
        <div>
          <p className="text-[11px] text-muted-foreground mb-1.5">Shadow quality</p>
          <div className="grid grid-cols-4 gap-1">
            {SHADOW_QUALITIES.map((q) => (
              <button
                key={q.key}
                type="button"
                title={q.tip}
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
                {q.label}
              </button>
            ))}
          </div>
        </div>
        <Slider
          label="Strength"
          value={render.shadow_strength}
          min={0} max={1} step={0.01}
          digits={2}
          disabled={!render.shadows}
          onChange={(v) => setRender({ shadow_strength: v })}
        />
        <Slider
          label="Softness"
          value={render.shadow_softness}
          min={0} max={1} step={0.01}
          digits={2}
          disabled={!render.shadows}
          onChange={(v) => setRender({ shadow_softness: v })}
        />
      </Section>

      <Section title="Performance">
        <Switch
          label="Show FPS"
          checked={render.show_fps}
          onChange={(v) => setRender({ show_fps: v })}
        />
        <Slider
          label="Render scale"
          value={render.pixel_ratio}
          min={0.75} max={2.0} step={0.05}
          digits={2}
          onChange={(v) => setRender({ pixel_ratio: v })}
        />
        <div className="grid grid-cols-2 gap-1.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setRender({
              pixel_ratio: 1.0,
              shadow_quality: "medium",
              shadow_softness: 0.35,
            })}
          >
            Fast
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setRender({
              pixel_ratio: 1.5,
              shadow_quality: "high",
              shadow_softness: 0.55,
            })}
          >
            Quality
          </Button>
        </div>
      </Section>

      <Section title="Material preset">
        {/* 4-column grid: ceramics (row 1) + general (row 2) */}
        <div className="grid grid-cols-4 gap-1.5">
          {PRESETS.map((p) => {
            const active = mat.preset === p.key;
            return (
              <button
                key={p.key}
                type="button"
                title={p.tip}
                onClick={() => setMaterial({
                  preset:              p.key,
                  metallic:            p.m,
                  roughness:           p.r,
                  clearcoat:           p.cc,
                  clearcoat_roughness: p.ccr,
                  sheen:               p.sh,
                  sheen_color:         p.shc,
                })}
                className={cn(
                  "h-9 rounded-lg text-[11px] font-medium transition-all border",
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40"
                )}
              >
                {p.label}
              </button>
            );
          })}
        </div>
        {/* Row labels so users know which row is which */}
        <div className="flex justify-between text-[10px] text-muted-foreground/60 px-0.5 -mt-0.5">
          <span>← ceramic</span>
          <span>general →</span>
        </div>
      </Section>

      <Section title="Fine-tune">
        <Slider
          label="Roughness"
          value={mat.roughness}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ roughness: v, preset: "custom" })}
        />
        <Slider
          label="Metallic"
          value={mat.metallic}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ metallic: v, preset: "custom" })}
        />

        {/* ── Clearcoat ── gloss lacquer / ceramic glaze ───────────────────── */}
        <Slider
          label="Clearcoat"
          value={mat.clearcoat}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ clearcoat: v, preset: "custom" })}
        />
        {mat.clearcoat > 0.01 && (
          <Slider
            label="Clearcoat roughness"
            value={mat.clearcoat_roughness}
            min={0} max={1} step={0.01}
            digits={2}
            onChange={(v) => setMaterial({ clearcoat_roughness: v, preset: "custom" })}
          />
        )}

        {/* ── Sheen ── retroreflective velvet bloom for raw clay ────────────── */}
        <Slider
          label="Sheen"
          value={mat.sheen}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ sheen: v, preset: "custom" })}
        />
        {mat.sheen > 0.01 && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] text-muted-foreground">Sheen color</span>
            <input
              type="color"
              value={mat.sheen_color}
              onChange={(e) => setMaterial({ sheen_color: e.target.value })}
              className="w-8 h-8 rounded-md border border-border bg-transparent cursor-pointer"
            />
          </div>
        )}

        {/* ── Color override ────────────────────────────────────────────────── */}
        <div className="flex items-center gap-3 pt-1">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={mat.override_color}
              onChange={(e) => setMaterial({ override_color: e.target.checked })}
              className="accent-primary w-3.5 h-3.5"
            />
            <span className="text-[12px]">Override color</span>
          </label>
          {mat.override_color && (
            <input
              type="color"
              value={mat.color}
              onChange={(e) => setMaterial({ color: e.target.value })}
              className="w-7 h-7 rounded-md border border-border bg-transparent cursor-pointer"
            />
          )}
        </div>
      </Section>

      {/* ── Surface texture ──────────────────────────────────────────────── */}
      <Section title="Surface texture">
        {/* 4 × 2 grid — row 1: height/noise  row 2: directional/geometric */}
        <div className="grid grid-cols-4 gap-1.5">
          {TEXTURES.map((t) => {
            const active = mat.texture === t.key;
            return (
              <button
                key={t.key}
                type="button"
                title={t.tip}
                onClick={() => setMaterial({ texture: t.key })}
                className={cn(
                  "h-9 rounded-lg text-[11px] font-medium transition-all border",
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                )}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        <div className="flex justify-between text-[10px] text-muted-foreground/55 px-0.5 -mt-0.5">
          <span>← height / noise</span>
          <span>directional →</span>
        </div>

        {/* Hidden file input for custom height-map */}
        <input
          ref={matTexInput}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => loadMatTexture(e.target.files?.[0])}
        />
        <Button
          variant={mat.texture === "custom" ? "primary" : "outline"}
          size="md"
          full
          icon={<ImagePlus className="w-3.5 h-3.5" />}
          onClick={() => matTexInput.current?.click()}
        >
          Load height map
        </Button>
        {matTexName && (
          <p className="text-[11px] text-muted-foreground truncate">
            Map: <span className="text-foreground/80 font-mono">{matTexName}</span>
          </p>
        )}

        {mat.texture !== "none" && (
          <>
            <Slider
              label="Scale, mm"
              value={mat.texture_scale}
              min={0.01} max={8} step={0.01}
              digits={2}
              onChange={(v) => setMaterial({ texture_scale: v })}
            />
            <Slider
              label="Strength"
              value={mat.texture_strength}
              min={0} max={3} step={0.05}
              digits={2}
              onChange={(v) => setMaterial({ texture_strength: v })}
            />

            {/* Convex / Concave direction toggle */}
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-muted-foreground">Direction</span>
              <div className="flex gap-1 ml-auto">
                {([false, true] as const).map((inv) => {
                  const active = mat.texture_invert === inv;
                  return (
                    <button
                      key={String(inv)}
                      type="button"
                      title={inv ? "Invert normals — bumps become recessed dips" : "Default — bumps are raised"}
                      onClick={() => setMaterial({ texture_invert: inv })}
                      className={cn(
                        "px-2.5 h-7 rounded-md text-[11px] font-medium border transition-all",
                        active
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                      )}
                    >
                      {inv ? "Concave" : "Convex"}
                    </button>
                  );
                })}
              </div>
            </div>

            <Slider
              label="Rotation"
              unit="°"
              value={mat.texture_rotation}
              min={0} max={360} step={5}
              digits={0}
              onChange={(v) => setMaterial({ texture_rotation: v })}
            />
          </>
        )}
      </Section>

      {/* ── Substrate / print plate ──────────────────────────────────────── */}
      <Section title="Substrate">
        <Switch
          label="Glass print plate"
          hint="Transparent plate on which the scaffold rests"
          checked={substrate.enabled}
          onChange={(v) => setSubstrate({ enabled: v })}
        />

        {substrate.enabled && (
          <>
            {/* Glass presets */}
            <div className="grid grid-cols-4 gap-1 pt-0.5">
              {GLASS_PRESETS.map((gp) => {
                const active =
                  substrate.color        === gp.p.color        &&
                  substrate.transmission === gp.p.transmission &&
                  substrate.roughness    === gp.p.roughness     &&
                  substrate.ior          === gp.p.ior;
                return (
                  <button
                    key={gp.label}
                    type="button"
                    title={gp.tip}
                    onClick={() => setSubstrate(gp.p)}
                    className={cn(
                      "h-8 rounded-lg text-[11px] font-medium transition-all border",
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

            {/* Dimensions */}
            <Slider label="Width, mm"     value={substrate.width}         min={5}   max={200} step={1}    digits={0} onChange={(v) => setSubstrate({ width: v })} />
            <Slider label="Depth, mm"     value={substrate.depth}         min={5}   max={200} step={1}    digits={0} onChange={(v) => setSubstrate({ depth: v })} />
            <Slider label="Thickness, mm" value={substrate.thickness}     min={0.5} max={15}  step={0.1}  digits={1} onChange={(v) => setSubstrate({ thickness: v })} />
            <Slider label="Corner radius" value={substrate.corner_radius} min={0}   max={12}  step={0.1}  digits={1} onChange={(v) => setSubstrate({ corner_radius: v })} />

            {/* XY placement */}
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

            {/* Optical properties */}
            <Slider label="Transmission"  value={substrate.transmission}  min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ transmission: v })} />
            <Slider label="Roughness"     value={substrate.roughness}     min={0}   max={1}   step={0.01} digits={2} onChange={(v) => setSubstrate({ roughness: v })} />
            <Slider label="IOR"           value={substrate.ior}           min={1.0} max={2.5} step={0.01} digits={2} onChange={(v) => setSubstrate({ ior: v })} />

            {/* Tint colour */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] text-muted-foreground">Tint color</span>
              <input
                type="color"
                value={substrate.color}
                onChange={(e) => setSubstrate({ color: e.target.value })}
                className="w-8 h-8 rounded-md border border-border bg-transparent cursor-pointer"
              />
            </div>

            {/* Surface texture */}
            <p className="text-[11px] text-muted-foreground pt-0.5">Surface texture</p>
            <div className="grid grid-cols-4 gap-1.5">
              {TEXTURES.map((t) => {
                const active = substrate.texture === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    title={t.tip}
                    onClick={() => setSubstrate({ texture: t.key })}
                    className={cn(
                      "h-8 rounded-lg text-[11px] font-medium transition-all border",
                      active
                        ? "bg-primary text-primary-foreground border-primary shadow-sm"
                        : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                    )}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
            {/* Hidden file input for substrate custom height-map */}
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
                <Slider
                  label="Scale, mm"
                  value={substrate.texture_scale}
                  min={0.01} max={8} step={0.01}
                  digits={2}
                  onChange={(v) => setSubstrate({ texture_scale: v })}
                />
                <Slider
                  label="Strength"
                  value={substrate.texture_strength}
                  min={0} max={2} step={0.05}
                  digits={2}
                  onChange={(v) => setSubstrate({ texture_strength: v })}
                />

                {/* Convex / Concave direction toggle */}
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-muted-foreground">Direction</span>
                  <div className="flex gap-1 ml-auto">
                    {([false, true] as const).map((inv) => {
                      const active = substrate.texture_invert === inv;
                      return (
                        <button
                          key={String(inv)}
                          type="button"
                          title={inv ? "Invert normals — bumps become recessed dips" : "Default — bumps are raised"}
                          onClick={() => setSubstrate({ texture_invert: inv })}
                          className={cn(
                            "px-2.5 h-7 rounded-md text-[11px] font-medium border transition-all",
                            active
                              ? "bg-primary text-primary-foreground border-primary"
                              : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                          )}
                        >
                          {inv ? "Concave" : "Convex"}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <Slider
                  label="Rotation"
                  unit="°"
                  value={substrate.texture_rotation}
                  min={0} max={360} step={5}
                  digits={0}
                  onChange={(v) => setSubstrate({ texture_rotation: v })}
                />
              </>
            )}
          </>
        )}
      </Section>

      <Section title="Display">
        <Switch
          label="Show grid"
          checked={showGrid}
          onChange={setShowGrid}
        />
        <Switch
          label="CAD edge lines"
          hint="Shows cylinder sides, end caps, and hard joins like a CAD viewport"
          checked={render.cad_edges}
          onChange={(v) => setRender({ cad_edges: v })}
        />
        <Slider
          label="Edge opacity"
          value={render.cad_edge_opacity}
          min={0.08} max={0.9} step={0.01}
          digits={2}
          disabled={!render.cad_edges}
          onChange={(v) => setRender({ cad_edge_opacity: v })}
        />
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] text-muted-foreground">Edge color</span>
          <input
            type="color"
            value={render.cad_edge_color}
            disabled={!render.cad_edges}
            onChange={(e) => setRender({ cad_edge_color: e.target.value })}
            className="w-8 h-8 rounded-md border border-border bg-transparent cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </div>
        <Slider
          label="Crease angle"
          unit="deg"
          value={render.cad_edge_threshold}
          min={1} max={45} step={1}
          digits={0}
          disabled={!render.cad_edges}
          onChange={(v) => setRender({ cad_edge_threshold: v })}
        />
        <Switch
          label="B-Rep preview"
          hint="Sphere joints + cylinder segments — same geometry as STEP export"
          checked={brepPreview}
          onChange={setBrepPreview}
        />
        <Switch
          label="Show travel moves"
          checked={showTravel}
          onChange={setShowTravel}
        />
      </Section>
    </>
  );
}
