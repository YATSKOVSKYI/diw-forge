import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, MousePointerClick, Move, ZoomIn, Scale, Ruler, Activity } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { type ParseResult } from "@/lib/types";
import { fmtCount } from "@/lib/utils";
import { cn } from "@/lib/utils";

export function FileTab() {
  const parsed   = useApp((s) => s.parsed);
  const fileName = useApp((s) => s.fileName);
  const setLoaded = useApp((s) => s.setLoaded);
  const tube     = useApp((s) => s.tube);

  const [filterMode, setFilterMode] = useState<"all" | "infill">("all");
  const [densityType, setDensityType] = useState<"clay" | "pla" | "water" | "custom">("clay");
  const [customDensity, setCustomDensity] = useState<number>(1.8);

  async function pickAndOpen() {
    const path = await open({
      multiple: false,
      filters: [{ name: "G-code", extensions: ["gcode", "gc", "g", "gco", "ngc"] }],
    });
    if (!path || typeof path !== "string") return;
    try {
      const result = await invoke<ParseResult>("parse_gcode_file", { path });
      const base = path.split(/[\\/]/).pop() ?? path;
      setLoaded(base, result);
    } catch (e) {
      console.error("parse_gcode_file failed:", e);
    }
  }

  // --- Mass & Geometry Calculations ---
  let totalLengthMm = 0;
  if (parsed) {
    for (const seg of parsed.segments) {
      if (!seg.is_extrusion) continue;
      if (filterMode === "infill" && seg.section !== "infill") continue;

      const dx = seg.end[0] - seg.start[0];
      const dy = seg.end[1] - seg.start[1];
      const dz = seg.end[2] - seg.start[2];
      const len = Math.sqrt(dx*dx + dy*dy + dz*dz);
      totalLengthMm += len;
    }
  }

  const filamentDiameter = tube.diameter; // in mm
  const totalLengthM = totalLengthMm / 1000;
  const radiusMm = filamentDiameter / 2;
  const volumeMm3 = Math.PI * radiusMm * radiusMm * totalLengthMm;
  const volumeCm3 = volumeMm3 / 1000; // cm³ or mL

  const surfaceAreaMm2 = Math.PI * filamentDiameter * totalLengthMm;
  const surfaceAreaCm2 = surfaceAreaMm2 / 100; // cm²

  const density = 
    densityType === "clay" ? 1.8 :
    densityType === "pla" ? 1.24 :
    densityType === "water" ? 1.0 :
    customDensity;

  const massGrams = volumeCm3 * density;

  return (
    <>
      <Section title="Open">
        <Button
          variant="primary"
          size="lg"
          full
          icon={<FolderOpen className="w-4 h-4" />}
          onClick={pickAndOpen}
        >
          Open G-code…
        </Button>
        <p className="text-[11px] text-muted-foreground -mt-1">
          Drag & drop also works.
        </p>
      </Section>

      {parsed && (
        <>
          <Section title="Statistics">
            <StatRow label="Layers"    value={String(parsed.layer_count)} />
            <StatRow label="Segments"  value={fmtCount(parsed.segments.length)} />
            <StatRow label="Bounds X"  value={`${parsed.bounds_min[0].toFixed(1)} → ${parsed.bounds_max[0].toFixed(1)} mm`} />
            <StatRow label="Bounds Y"  value={`${parsed.bounds_min[1].toFixed(1)} → ${parsed.bounds_max[1].toFixed(1)} mm`} />
            <StatRow label="Bounds Z"  value={`${parsed.bounds_min[2].toFixed(1)} → ${parsed.bounds_max[2].toFixed(1)} mm`} />
          </Section>

          <Section title="Mass & Geometry Properties">
            {/* Filter Mode Selector */}
            <div className="grid grid-cols-2 gap-1 mb-2 bg-secondary/30 p-0.5 rounded-lg border border-border/40">
              <button
                type="button"
                onClick={() => setFilterMode("all")}
                className={cn(
                  "py-1 text-[11px] font-medium rounded-md transition-colors",
                  filterMode === "all"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                All Extrusions
              </button>
              <button
                type="button"
                onClick={() => setFilterMode("infill")}
                className={cn(
                  "py-1 text-[11px] font-medium rounded-md transition-colors",
                  filterMode === "infill"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Infill Only
              </button>
            </div>

            {/* Calculations Grid */}
            <div className="grid grid-cols-2 gap-2 bg-card/30 p-2.5 rounded-xl border border-border/40">
              <div className="space-y-0.5">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                  <Ruler className="w-3.5 h-3.5 text-primary/80" /> Path Length
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {totalLengthM.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">m</span>
                </p>
              </div>

              <div className="space-y-0.5">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                  <Activity className="w-3.5 h-3.5 text-primary/80" /> Surface Area
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {surfaceAreaCm2.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">cm²</span>
                </p>
              </div>

              <div className="space-y-0.5">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                  <Scale className="w-3.5 h-3.5 text-primary/80" /> Volume
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {volumeCm3.toFixed(3)} <span className="text-[10px] font-normal text-muted-foreground">cm³</span>
                </p>
              </div>

              <div className="space-y-0.5">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                  <Scale className="w-3.5 h-3.5 text-primary/80" /> Est. Weight
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {massGrams.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">g</span>
                </p>
              </div>
            </div>

            {/* Density Configurator */}
            <div className="space-y-1.5 mt-2">
              <p className="text-[11px] text-muted-foreground">Material Density (g/cm³)</p>
              <div className="grid grid-cols-4 gap-1">
                {(["clay", "pla", "water", "custom"] as const).map((type) => {
                  const labels = { clay: "Clay", pla: "PLA", water: "Water", custom: "Custom" };
                  return (
                    <button
                      key={type}
                      type="button"
                      onClick={() => setDensityType(type)}
                      className={cn(
                        "py-1 text-[10px] font-medium rounded-md transition-colors border",
                        densityType === type
                          ? "bg-secondary text-secondary-foreground border-border/80"
                          : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                      )}
                    >
                      {labels[type]}
                    </button>
                  );
                })}
              </div>

              {densityType === "custom" && (
                <div className="flex items-center gap-2 mt-1.5">
                  <input
                    type="number"
                    min={0.1}
                    max={10.0}
                    step={0.05}
                    value={customDensity}
                    onChange={(e) => setCustomDensity(parseFloat(e.target.value) || 1.0)}
                    className="w-full h-7 px-2 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground font-mono focus:outline-none focus:border-primary/50"
                  />
                  <span className="text-[11px] text-muted-foreground shrink-0">g/cm³</span>
                </div>
              )}
            </div>
          </Section>
        </>
      )}

      <Section title="Mouse">
        <HintRow Icon={MousePointerClick} label="Orbit"  hint="Left drag" />
        <HintRow Icon={Move}               label="Pan"    hint="Middle drag" />
        <HintRow Icon={ZoomIn}             label="Zoom"   hint="Scroll" />
      </Section>

      {fileName && (
        <p className="text-[11px] text-muted-foreground px-1">
          Loaded: <span className="text-foreground/80 font-mono">{fileName}</span>
        </p>
      )}
    </>
  );
}

function StatRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[12px] font-mono tabular-nums text-foreground/90">{value}</span>
    </div>
  );
}

function HintRow({ Icon, label, hint }: { Icon: typeof MousePointerClick; label: string; hint: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="w-6 h-6 rounded-md bg-secondary/60 flex items-center justify-center">
        <Icon className="w-3.5 h-3.5 text-muted-foreground" />
      </div>
      <span className="text-[12px] flex-1">{label}</span>
      <span className="text-[11px] text-muted-foreground">{hint}</span>
    </div>
  );
}
