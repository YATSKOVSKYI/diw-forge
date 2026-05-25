import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { FileDown, Download, CheckCircle2, AlertCircle, Loader2, Code2 } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sectionVisibilityMask, type BrepExportResult, type ExportResult, type GcodeExportResult } from "@/lib/types";
import { applyTransformToParseResult } from "@/lib/transform";
import { cn } from "@/lib/utils";

type Format = "stl" | "obj" | "step";

export function ExportTab() {
  const parsed       = useApp((s) => s.parsed);
  const tube         = useApp((s) => s.tube);
  const showTravel   = useApp((s) => s.showTravel);
  const brepPreview  = useApp((s) => s.brepPreview);
  const sectionVis   = useApp((s) => s.sectionVisible);
  const layerMin     = useApp((s) => s.layerMin);
  const layerMax     = useApp((s) => s.layerMax);
  const transform    = useApp((s) => s.transform);
  const brep         = useApp((s) => s.brepFillet);
  const setBrep      = useApp((s) => s.setBrepFillet);

  const [busy,   setBusy]   = useState<null | "mesh" | "brep" | "gcode">(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  const disabled = !parsed || busy !== null;

  function sectionVec(): boolean[] {
    return sectionVisibilityMask(sectionVis);
  }

  async function exportMesh(format: Format) {
    if (!parsed) return;
    const ext = format;
    const path = await save({
      defaultPath: `gcode_export.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!path) return;

    setBusy("mesh");
    setStatus(null);
    try {
      const cmd = format === "stl" ? "export_stl"
                : format === "obj" ? "export_obj"
                                   : "export_step";
      const transformedParsed = applyTransformToParseResult(parsed, transform);
      const res = await invoke<ExportResult>(cmd, {
        parsed: transformedParsed, params: tube, showTravel, sectionVisible: sectionVec(),
        layerMin, layerMax, brepPreview, path,
      });
      setStatus({
        ok: true,
        msg: `Wrote ${res.triangles.toLocaleString()} triangles → ${trim(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function exportBrepStep() {
    if (!parsed) return;
    const path = await save({
      defaultPath: "gcode_brep.step",
      filters: [{ name: "STEP", extensions: ["step", "stp"] }],
    });
    if (!path) return;

    setBusy("brep");
    setStatus(null);
    try {
      const brepParams = {
        radius:              tube.diameter / 2,
        simplify_eps:        0.0,
        max_segments:        0,
        fuse_mode:           "per_path" as const,
        fuzzy_tolerance:     0.002,
        use_pipe_shell:      false,
        fillet_radius:       brep.per_path_enabled ? brep.per_path_radius : 0.0,
        solid_fillet_radius: brep.solid_enabled    ? brep.solid_radius    : 0.0,
      };
      const transformedParsed = applyTransformToParseResult(parsed, transform);
      const res = await invoke<BrepExportResult>("export_brep_step", {
        parsed: transformedParsed, brepParams, sectionVisible: sectionVec(),
        layerMin, layerMax, path,
      });
      setStatus({
        ok: true,
        msg: `${res.stats.toolpaths} toolpaths · ${res.stats.solids} solids · ${res.stats.segments} segments → ${trim(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function exportGcode() {
    if (!parsed) return;
    const path = await save({
      defaultPath: "gcode_export.gcode",
      filters: [{ name: "G-code", extensions: ["gcode", "gc", "g", "ngc"] }],
    });
    if (!path) return;

    setBusy("gcode");
    setStatus(null);
    try {
      const transformedParsed = applyTransformToParseResult(parsed, transform);
      const res = await invoke<GcodeExportResult>("export_gcode", {
        parsed: transformedParsed,
        path,
      });
      setStatus({
        ok: true,
        msg: `${res.extrude_moves.toLocaleString()} extrusion + ${res.travel_moves.toLocaleString()} travel moves → ${trim(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Section title="Mesh export">
        <div className="grid grid-cols-3 gap-1.5">
          <Button size="md" variant="outline" disabled={disabled}
            icon={busy === "mesh" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileDown className="w-3.5 h-3.5" />}
            onClick={() => exportMesh("stl")}
          >STL</Button>
          <Button size="md" variant="outline" disabled={disabled}
            icon={busy === "mesh" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileDown className="w-3.5 h-3.5" />}
            onClick={() => exportMesh("obj")}
          >OBJ</Button>
          <Button size="md" variant="outline" disabled={disabled}
            icon={busy === "mesh" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileDown className="w-3.5 h-3.5" />}
            onClick={() => exportMesh("step")}
          >STEP</Button>
        </div>
        <p className="text-[11px] text-muted-foreground -mt-1">
          Triangle mesh from current viewport (uses live tube + filter settings).
        </p>
      </Section>

      <Section title="B-Rep STEP (CAD)">
        <Switch
          label="Per-path fillet"
          hint="Round each path solid after sweeping"
          checked={brep.per_path_enabled}
          onChange={(v) => setBrep({ per_path_enabled: v })}
        />
        {brep.per_path_enabled && (
          <Slider
            label="Radius" unit="mm"
            value={brep.per_path_radius}
            min={0.05} max={2.0} step={0.05} digits={2}
            onChange={(v) => setBrep({ per_path_radius: v })}
          />
        )}

        <Switch
          label="Final-solid fillet"
          hint="Round all edges of the fused solid (post-fuse)"
          checked={brep.solid_enabled}
          onChange={(v) => setBrep({ solid_enabled: v })}
        />
        {brep.solid_enabled && (
          <Slider
            label="Radius" unit="mm"
            value={brep.solid_radius}
            min={0.01} max={1.0} step={0.01} digits={2}
            onChange={(v) => setBrep({ solid_radius: v })}
          />
        )}

        <Button
          size="lg"
          variant="primary"
          full
          disabled={disabled}
          icon={busy === "brep"
            ? <Loader2 className="w-4 h-4 animate-spin" />
            : <Download className="w-4 h-4" />}
          onClick={exportBrepStep}
        >
          {busy === "brep" ? "Building solid…" : "Export B-Rep STEP"}
        </Button>
        <p className="text-[11px] text-muted-foreground">
          Real OCCT sweep-solid B-Rep (for SpaceClaim · FEM).
          Heavy: may take 10-60 s on big models.
        </p>
      </Section>

      {/* ── G-code export ────────────────────────────────────────────────── */}
      <Section title="G-code export">
        <Button
          size="lg"
          variant="outline"
          full
          disabled={disabled}
          icon={busy === "gcode"
            ? <Loader2 className="w-4 h-4 animate-spin" />
            : <Code2 className="w-4 h-4" />}
          onClick={exportGcode}
        >
          {busy === "gcode" ? "Writing G-code…" : "Export G-code"}
        </Button>
        <p className="text-[11px] text-muted-foreground">
          Converts the current path back to printable G-code.
          Useful for re-exporting generated scaffolds.
          Extrusion amounts are approximate (0.4 mm nozzle / 1.75 mm filament).
        </p>
      </Section>

      {status && (
        <div className={cn(
          "rounded-xl border p-3 flex items-start gap-2 text-[12px]",
          status.ok
            ? "border-success/30 bg-success/5 text-success"
            : "border-destructive/30 bg-destructive/5 text-destructive",
        )}>
          {status.ok
            ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            : <AlertCircle  className="w-4 h-4 mt-0.5 shrink-0" />}
          <span className="break-all">{status.msg}</span>
        </div>
      )}
    </>
  );
}

function trim(path: string, max = 38): string {
  if (path.length <= max) return path;
  return `…${path.slice(-max + 1)}`;
}
