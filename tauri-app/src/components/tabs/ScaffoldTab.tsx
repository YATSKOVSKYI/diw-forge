import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Sparkles, Play, RotateCcw, CheckCircle2, AlertCircle } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import {
  type LayoutSummary, type ParseResult, type PShapeScaffoldParams,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export function ScaffoldTab() {
  const tauriReady = isTauri();
  const params      = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const resetScaffold = useApp((s) => s.resetScaffold);
  const setLoaded   = useApp((s) => s.setLoaded);

  const [layout, setLayout] = useState<LayoutSummary | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  // Live layout preview — debounced to avoid IPC spam while dragging
  useEffect(() => {
    if (!tauriReady) {
      setLayout(null);
      return;
    }

    const id = setTimeout(() => {
      invoke<LayoutSummary>("compute_scaffold_layout", { params })
        .then(setLayout)
        .catch(console.error);
    }, 60);
    return () => clearTimeout(id);
  }, [params]);

  async function generate() {
    if (!tauriReady) {
      setStatus({
        ok: false,
        msg: "Generation uses Tauri IPC. Start the desktop app with `npm run tauri dev`.",
      });
      return;
    }

    try {
      const result = await invoke<ParseResult>("generate_scaffold", { params });
      const tag = `Scaffold ${params.structure_length}×${params.structure_width} mm`;
      setLoaded(tag, result);
      setStatus({
        ok: true,
        msg: `Generated · ${result.segments.length} segments · ${result.layer_count} layers`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function suggest() {
    if (!tauriReady) {
      setStatus({
        ok: false,
        msg: "Suggest uses Tauri IPC. Start the desktop app with `npm run tauri dev`.",
      });
      return;
    }

    try {
      const updated = await invoke<PShapeScaffoldParams>("snap_scaffold_pitch", { params });
      setScaffold(updated);
    } catch (e) {
      console.error(e);
    }
  }

  function reset() {
    resetScaffold();
    setStatus(null);
  }

  return (
    <>
      <Section title="Structure">
        <NumberRow label="Length, mm" value={params.structure_length}
          step={0.5} onChange={(v) => setScaffold({ structure_length: v })} />
        <NumberRow label="Width, mm" value={params.structure_width}
          step={0.5} onChange={(v) => setScaffold({ structure_width: v })} />
        <NumberRow label="Edge offset, mm" value={params.edge_offset}
          step={0.1} onChange={(v) => setScaffold({ edge_offset: v })} />
      </Section>

      <Section title="Filament">
        <NumberRow label="Diameter, mm" value={params.filament_diameter}
          step={0.01} digits={2}
          onChange={(v) => setScaffold({ filament_diameter: v })} />
        <NumberRow label="Spacing, mm" value={params.filament_spacing}
          step={0.05} digits={2}
          onChange={(v) => setScaffold({ filament_spacing: v })} />
        <NumberRow label="Corner radius, mm" value={params.corner_radius}
          step={0.05} digits={2}
          onChange={(v) => setScaffold({ corner_radius: Math.max(0, v) })} />
      </Section>

      <Section title="Leg length">
        <Switch
          label="Fit to structure"
          hint="Legs span the perpendicular extent per layer"
          checked={params.fit_to_structure}
          onChange={(v) => setScaffold({ fit_to_structure: v })}
        />
        <NumberRow
          label="Manual length, mm"
          value={params.u_shape_length}
          step={0.1}
          disabled={params.fit_to_structure}
          onChange={(v) => setScaffold({ u_shape_length: v })}
        />
      </Section>

      <Section title="Layers">
        <NumberRow label="Count" value={params.layer_count}
          step={1} digits={0}
          onChange={(v) => setScaffold({ layer_count: Math.max(1, Math.round(v)) })} />
        <NumberRow label="Spacing, mm" value={params.layer_spacing}
          step={0.01} digits={2}
          onChange={(v) => setScaffold({ layer_spacing: v })} />

        <div className="pt-1 space-y-2">
          <Switch
            label="Alternate orientation (90°)"
            checked={params.alternate_layer_rotation}
            onChange={(v) => setScaffold({ alternate_layer_rotation: v })}
          />
          <Switch
            label="Alternate direction (180°)"
            checked={params.alternate_path_direction}
            onChange={(v) => setScaffold({ alternate_path_direction: v })}
          />
          <Switch
            label="Extend end-caps to edge"
            checked={params.extend_leg_ends}
            onChange={(v) => setScaffold({ extend_leg_ends: v })}
          />
        </div>
      </Section>

      {layout && (
        <Section title="Live preview">
          <PreviewLine
            ok={layout.y_oriented.clean_tile}
            text={`Y-layer · ${layout.y_oriented.u_count} filaments · leg ${layout.y_oriented.u_length.toFixed(2)} mm`}
          />
          {params.alternate_layer_rotation && (
            <PreviewLine
              ok={layout.x_oriented.clean_tile}
              text={`X-layer · ${layout.x_oriented.u_count} filaments · leg ${layout.x_oriented.u_length.toFixed(2)} mm`}
            />
          )}
          <p className="text-[11px] text-muted-foreground pt-0.5">
            Bounds: {params.structure_length.toFixed(1)} × {params.structure_width.toFixed(1)} ×{" "}
            {layout.total_height.toFixed(1)} mm
          </p>
          {layout.fully_clean ? (
            <p className="text-[11px] text-success flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" /> Tiles cleanly
            </p>
          ) : (
            <p className="text-[11px] text-warning flex items-center gap-1">
              <AlertCircle className="w-3 h-3" />
              Suggested pitch for clean tile: {layout.suggested_pitch.toFixed(3)} mm
            </p>
          )}
        </Section>
      )}

      <Section>
        <div className="grid grid-cols-3 gap-1.5">
          <Button variant="primary" size="md" icon={<Play className="w-3.5 h-3.5" />} onClick={generate}>
            Generate
          </Button>
          <Button variant="outline" size="md" icon={<Sparkles className="w-3.5 h-3.5" />} onClick={suggest}
            title="Snap pitch to a value that tiles the structure exactly">
            Suggest
          </Button>
          <Button variant="ghost" size="md" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={reset}>
            Reset
          </Button>
        </div>
        {status && (
          <p className={cn(
            "text-[12px] flex items-start gap-1.5 mt-1",
            status.ok ? "text-success" : "text-destructive",
          )}>
            {status.ok ? <CheckCircle2 className="w-3.5 h-3.5 mt-0.5" />
                       : <AlertCircle  className="w-3.5 h-3.5 mt-0.5" />}
            {status.msg}
          </p>
        )}
      </Section>
    </>
  );
}

// ── Sub-components ──────────────────────────────────────────────────────────

interface NumberRowProps {
  label: string;
  value: number;
  step:  number;
  digits?: number;          // reserved for future display formatting
  disabled?: boolean;
  onChange: (v: number) => void;
}

function NumberRow({ label, value, step, disabled, onChange }: NumberRowProps) {
  return (
    <div className={cn(
      "flex items-center justify-between gap-3",
      disabled && "opacity-50 pointer-events-none",
    )}>
      <label className="text-[12px] text-muted-foreground flex-1">{label}</label>
      <input
        type="number"
        value={value}
        step={step}
        onChange={(e) => {
          const v = parseFloat(e.target.value);
          if (!Number.isNaN(v)) onChange(v);
        }}
        className={cn(
          "w-20 h-7 px-2 text-right text-[12px] font-mono tabular-nums",
          "rounded-md border border-border bg-card/40",
          "focus:outline-none focus:border-primary/60 focus:bg-card/60",
          "[appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none",
          "[&::-webkit-inner-spin-button]:appearance-none",
        )}
      />
    </div>
  );
}

function PreviewLine({ ok, text }: { ok: boolean; text: string }) {
  return (
    <p className={cn(
      "text-[12px] font-mono flex items-center gap-1.5",
      ok ? "text-foreground/85" : "text-warning",
    )}>
      <span className="text-[10px]">{ok ? "✓" : "⚠"}</span>
      {text}
    </p>
  );
}
