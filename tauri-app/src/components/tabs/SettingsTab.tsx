import { useRef, useState } from "react";
import { ImagePlus, Sun, Moon } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import { type EnvironmentPreset, type ShadowQuality } from "@/lib/types";

const ENVIRONMENTS: { key: EnvironmentPreset; label: string; tip: string }[] = [
  { key: "studio",  label: "Studio",  tip: "Balanced CAD studio lighting" },
  { key: "softbox", label: "Softbox", tip: "Large soft reflections" },
  { key: "neutral", label: "Neutral", tip: "Even product-review lighting" },
  { key: "warm",    label: "Warm",    tip: "Warm front key light" },
  { key: "cool",    label: "Cool",    tip: "Cool technical studio" },
  { key: "none",    label: "None",    tip: "Direct lights only" },
];

const SHADOW_QUALITIES: { key: ShadowQuality; label: string; tip: string }[] = [
  { key: "low",    label: "Low",   tip: "1024 shadow map - fastest" },
  { key: "medium", label: "Med",   tip: "2048 shadow map" },
  { key: "high",   label: "High",  tip: "4096 shadow map" },
  { key: "ultra",  label: "Ultra", tip: "8192 shadow map - heavy" },
];

export function SettingsTab() {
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
      {/* ── Theme ──────────────────────────────────────────────────────── */}
      <Section title="Theme">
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
            <Sun className="w-3.5 h-3.5" /> Light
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
            <Moon className="w-3.5 h-3.5" /> Dark
          </button>
        </div>
      </Section>

      {/* ── Decimal Precision ─────────────────────────────────────────── */}
      <Section title="Decimal Precision">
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
      <Section title="Environment">
        <div className="grid grid-cols-3 gap-1.5">
          {ENVIRONMENTS.map((p) => {
            const active = render.environment === p.key;
            return (
              <button
                key={p.key}
                type="button"
                title={p.tip}
                onClick={() => { setHdriName(null); setRender({ environment: p.key }); }}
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
        <Slider label="Exposure"      value={render.exposure}      min={0.35} max={2.4} step={0.01} digits={2} onChange={(v) => setRender({ exposure: v })} />
        <Slider label="HDR intensity" value={render.env_intensity} min={0}    max={3}   step={0.05} digits={2} onChange={(v) => setRender({ env_intensity: v })} />
      </Section>

      {/* ── Shadows ────────────────────────────────────────────────────── */}
      <Section title="Shadows">
        <Switch label="High-quality shadows" checked={render.shadows} onChange={(v) => setRender({ shadows: v })} />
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
        <Slider label="Strength" value={render.shadow_strength} min={0} max={1} step={0.01} digits={2} disabled={!render.shadows} onChange={(v) => setRender({ shadow_strength: v })} />
        <Slider label="Softness" value={render.shadow_softness} min={0} max={1} step={0.01} digits={2} disabled={!render.shadows} onChange={(v) => setRender({ shadow_softness: v })} />
      </Section>

      {/* ── Grid ───────────────────────────────────────────────────────── */}
      <Section title="Grid">
        <Switch
          label="Show grid"
          hint="Reference grid on the Z = 0 print bed"
          checked={showGrid}
          onChange={setShowGrid}
        />
        <Slider
          label="Spacing" unit="mm"
          value={render.grid_spacing}
          min={1} max={50} step={1} digits={0}
          disabled={!showGrid}
          onChange={(v) => setRender({ grid_spacing: Math.max(1, Math.round(v)) })}
        />
        <p className="text-[11px] text-muted-foreground">
          Bound to the Z = 0 bed · {Math.round(600 / Math.max(1, render.grid_spacing))} divisions across 600 mm
        </p>
      </Section>

      {/* ── Display ────────────────────────────────────────────────────── */}
      <Section title="Display">
        <Switch
          label="CAD edge lines"
          hint="Shows silhouette and hard joins like a CAD viewport"
          checked={render.cad_edges}
          onChange={(v) => setRender({ cad_edges: v })}
        />
        <Slider label="Edge opacity" value={render.cad_edge_opacity} min={0.08} max={0.9} step={0.01} digits={2} disabled={!render.cad_edges} onChange={(v) => setRender({ cad_edge_opacity: v })} />
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] text-muted-foreground">Edge color</span>
          <input
            type="color"
            value={render.cad_edge_color}
            disabled={!render.cad_edges}
            onChange={(e) => setRender({ cad_edge_color: e.target.value })}
            className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer disabled:opacity-50"
          />
        </div>
        <Slider label="Crease angle" unit="deg" value={render.cad_edge_threshold} min={1} max={45} step={1} digits={0} disabled={!render.cad_edges} onChange={(v) => setRender({ cad_edge_threshold: v })} />
        <Switch
          label="B-Rep preview"
          hint="Analytic-export preview without spherical joint blobs"
          checked={brepPreview}
          onChange={setBrepPreview}
        />
        <Switch label="Show travel moves" checked={showTravel} onChange={setShowTravel} />
      </Section>

      {/* ── Tube mesh ──────────────────────────────────────────────────── */}
      <Section title="Tube mesh">
        <Slider
          label="Sides"
          value={tube.sides} min={3} max={64} step={1} digits={0}
          onChange={(v) => setTube({ sides: Math.round(v) })}
        />
        <p className="text-[11px] text-muted-foreground">
          Cross-section resolution of the rendered filament tubes.
        </p>
      </Section>

      {/* ── Performance ────────────────────────────────────────────────── */}
      <Section title="Performance">
        <Switch label="Show FPS" checked={render.show_fps} onChange={(v) => setRender({ show_fps: v })} />
        <Slider label="Render scale" value={render.pixel_ratio} min={0.75} max={2.0} step={0.05} digits={2} onChange={(v) => setRender({ pixel_ratio: v })} />
        <div className="grid grid-cols-2 gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setRender({ pixel_ratio: 1.0, shadow_quality: "medium", shadow_softness: 0.35 })}>
            Fast
          </Button>
          <Button variant="outline" size="sm" onClick={() => setRender({ pixel_ratio: 1.5, shadow_quality: "high", shadow_softness: 0.55 })}>
            Quality
          </Button>
        </div>
      </Section>
    </>
  );
}
