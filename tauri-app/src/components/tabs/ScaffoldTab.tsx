import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Sparkles, Play, RotateCcw, CheckCircle2, AlertCircle, FileCode2 } from "lucide-react";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { Switch }   from "@/components/ui/Toggle";
import { useApp }   from "@/store";
import {
  type GcodeExportResult, type LayoutSummary, type ParseResult, type PShapeScaffoldParams,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export function ScaffoldTab() {
  const tauriReady  = isTauri();
  const params      = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const resetScaffold = useApp((s) => s.resetScaffold);
  const setLoaded   = useApp((s) => s.setLoaded);
  const setTube     = useApp((s) => s.setTube);

  const [layout, setLayout] = useState<LayoutSummary | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const minLinePathRadius = params.filament_diameter / 2 + 0.01;
  const isRadiusInvalid = params.line_path_radius > 0 && params.line_path_radius < minLinePathRadius;

  // Live layout preview — debounced to avoid IPC spam while dragging
  useEffect(() => {
    if (!tauriReady) { setLayout(null); return; }
    const id = setTimeout(() => {
      invoke<LayoutSummary>("compute_scaffold_layout", { params })
        .then(setLayout)
        .catch(console.error);
    }, 60);
    return () => clearTimeout(id);
  }, [params]);

  async function generate() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Generation uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    try {
      const result = await invoke<ParseResult>("generate_scaffold", { params });
      const tag = `Scaffold ${params.structure_length}×${params.structure_width} mm`;
      setLoaded(tag, result);
      // Sync the viewport tube diameter to the scaffold's filament diameter so
      // the user doesn't have to manually match it in the Render tab.
      setTube({ diameter: params.filament_diameter });
      setStatus({ ok: true, msg: `Generated · ${result.segments.length} segments · ${result.layer_count} layers` });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function suggest() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Suggest uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    try {
      const updated = await invoke<PShapeScaffoldParams>("snap_scaffold_pitch", { params });
      setScaffold(updated);
    } catch (e) {
      console.error(e);
    }
  }

  function reset() { resetScaffold(); setStatus(null); }

  async function exportGcode() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Export uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    const path = await save({
      defaultPath: `scaffold_${params.structure_length}x${params.structure_width}.gcode`,
      filters: [{ name: "G-code", extensions: ["gcode", "gc"] }],
    });
    if (!path) return;
    try {
      const res = await invoke<GcodeExportResult>("export_scaffold_gcode", { params, path });
      setStatus({
        ok: true,
        msg: `Exported · ${res.extrude_moves} extrusion + ${res.travel_moves} travel moves`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  return (
    <>
      {/* ── Structure ───────────────────────────────────────────────────────── */}
      <Section title="Structure">
        <Slider
          label="Length" unit="mm"
          value={params.structure_length}
          min={0.5} max={200} step={0.5} digits={1}
          onChange={(v) => setScaffold({ structure_length: v })}
        />
        <Slider
          label="Width" unit="mm"
          value={params.structure_width}
          min={0.5} max={200} step={0.5} digits={1}
          onChange={(v) => setScaffold({ structure_width: v })}
        />
        <Slider
          label="Edge offset" unit="mm"
          value={params.edge_offset}
          min={0} max={20} step={0.1} digits={1}
          onChange={(v) => setScaffold({ edge_offset: v })}
        />
      </Section>

      {/* ── Filament ────────────────────────────────────────────────────────── */}
      <Section title="Filament">
        <Slider
          label="Diameter" unit="mm"
          value={params.filament_diameter}
          min={0.05} max={5} step={0.01} digits={2}
          onChange={(v) => setScaffold({ filament_diameter: v })}
        />
        <Slider
          label="Spacing" unit="mm"
          value={params.filament_spacing}
          min={0.05} max={20} step={0.05} digits={2}
          onChange={(v) => setScaffold({ filament_spacing: v })}
        />
        <Switch
          label="Line path radius"
          hint="Rounds the centre line before the filament is swept"
          checked={params.line_path_radius > 0}
          onChange={(v) => setScaffold({ line_path_radius: v ? Math.max(params.line_path_radius, minLinePathRadius) : 0 })}
        />
        {params.line_path_radius > 0 && (
          <Slider
            label="Path radius" unit="mm"
            value={Math.max(params.line_path_radius, minLinePathRadius)}
            min={minLinePathRadius} max={50} step={0.05} digits={2}
            onChange={(v) => setScaffold({ line_path_radius: Math.max(v, minLinePathRadius) })}
          />
        )}
        {params.line_path_radius > 0 && params.line_path_radius < minLinePathRadius && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-3 text-[12px] flex items-start gap-2 mt-2">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              Path radius (<strong>{params.line_path_radius.toFixed(2)} mm</strong>) is less than the physical minimum (<strong>{minLinePathRadius.toFixed(2)} mm</strong>) for a <strong>{params.filament_diameter} mm</strong> filament. Please adjust the Path radius slider to update it.
            </span>
          </div>
        )}
      </Section>

      {/* ── Leg length ──────────────────────────────────────────────────────── */}
      <Section title="Leg length">
        <Switch
          label="Fit to structure"
          hint="Legs span the perpendicular extent per layer"
          checked={params.fit_to_structure}
          onChange={(v) => setScaffold({ fit_to_structure: v })}
        />
        <Slider
          label="Manual length" unit="mm"
          value={params.u_shape_length}
          min={0.1} max={200} step={0.1} digits={1}
          disabled={params.fit_to_structure}
          onChange={(v) => setScaffold({ u_shape_length: v })}
        />
      </Section>

      {/* ── Layers ──────────────────────────────────────────────────────────── */}
      <Section title="Layers">
        <Slider
          label="Count"
          value={params.layer_count}
          min={1} max={100} step={1} digits={0}
          onChange={(v) => setScaffold({ layer_count: Math.max(1, Math.round(v)) })}
        />
        <Slider
          label="Spacing" unit="mm"
          value={params.layer_spacing}
          min={0.01} max={5} step={0.01} digits={2}
          onChange={(v) => setScaffold({ layer_spacing: v })}
        />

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

      {/* ── Live preview ────────────────────────────────────────────────────── */}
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

      {/* ── Skirt ───────────────────────────────────────────────────────────── */}
      <Section title="Skirt">
        <Slider
          label="Loops"
          value={params.skirt_loops}
          min={0} max={10} step={1} digits={0}
          onChange={(v) => setScaffold({ skirt_loops: Math.max(0, Math.round(v)) })}
        />
        <Slider
          label="Gap from part" unit="mm"
          value={params.skirt_gap}
          min={0} max={20} step={0.1} digits={1}
          disabled={params.skirt_loops === 0}
          onChange={(v) => setScaffold({ skirt_gap: Math.max(0, v) })}
        />
      </Section>

      {/* ── Print settings ──────────────────────────────────────────────────── */}
      <Section title="Print settings">
        <Slider
          label="Infill speed" unit="mm/min"
          value={params.print_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => setScaffold({ print_speed: v })}
        />
        <Slider
          label="Skirt speed" unit="mm/min"
          value={params.skirt_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => setScaffold({ skirt_speed: v })}
        />
        <Slider
          label="Travel speed" unit="mm/min"
          value={params.travel_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => setScaffold({ travel_speed: v })}
        />
        <Slider
          label="Z speed" unit="mm/min"
          value={params.z_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => setScaffold({ z_speed: v })}
        />
        <Slider
          label="First layer" unit="%"
          value={Math.round(params.first_layer_speed * 100)}
          min={10} max={100} step={5} digits={0}
          onChange={(v) => setScaffold({ first_layer_speed: v / 100 })}
        />
        <Slider
          label="Extrusion mult."
          value={params.extrusion_multiplier}
          min={0.1} max={5.0} step={0.05} digits={2}
          onChange={(v) => setScaffold({ extrusion_multiplier: v })}
        />
        <Slider
          label="Feed ø (syringe/fil)" unit="mm"
          value={params.feed_diameter}
          min={0.5} max={20.0} step={0.1} digits={2}
          onChange={(v) => setScaffold({ feed_diameter: v })}
        />
      </Section>

      {/* ── Actions ─────────────────────────────────────────────────────────── */}
      <Section>
        <div className="grid grid-cols-3 gap-1.5">
          <Button variant="primary" size="md" icon={<Play className="w-3.5 h-3.5" />} onClick={generate} disabled={isRadiusInvalid}>
            Generate
          </Button>
          <Button
            variant="outline" size="md"
            icon={<Sparkles className="w-3.5 h-3.5" />}
            onClick={suggest}
            title="Snap pitch to a value that tiles the structure exactly"
          >
            Suggest
          </Button>
          <Button variant="ghost" size="md" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={reset}>
            Reset
          </Button>
        </div>
        <Button
          variant="outline" size="md"
          icon={<FileCode2 className="w-3.5 h-3.5" />}
          className="w-full mt-1.5"
          onClick={exportGcode}
          disabled={isRadiusInvalid}
          title="Generate G-code and save to file"
        >
          Export G-code
        </Button>
        {status && (
          <p className={cn(
            "text-[12px] flex items-start gap-1.5 mt-1",
            status.ok ? "text-success" : "text-destructive",
          )}>
            {status.ok
              ? <CheckCircle2 className="w-3.5 h-3.5 mt-0.5" />
              : <AlertCircle  className="w-3.5 h-3.5 mt-0.5" />}
            {status.msg}
          </p>
        )}
      </Section>
    </>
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
