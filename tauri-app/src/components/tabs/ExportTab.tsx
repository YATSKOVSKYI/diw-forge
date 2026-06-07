import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  FileDown, Download, CheckCircle2, AlertCircle, Loader2, Code2,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import {
  sectionVisibilityMask,
  type BrepExportResult,
  type ExportResult,
  type GcodeExportResult,
} from "@/lib/types";
import { applyTransformToParseResult } from "@/lib/transform";
import { cn } from "@/lib/utils";

type MeshFormat = "stl" | "obj" | "step";

export function ExportTab() {
  const parsed      = useApp((s) => s.parsed);
  const tube        = useApp((s) => s.tube);
  const scaffold    = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const showTravel  = useApp((s) => s.showTravel);
  const brepPreview = useApp((s) => s.brepPreview);
  const sectionVis  = useApp((s) => s.sectionVisible);
  const layerMin    = useApp((s) => s.layerMin);
  const layerMax    = useApp((s) => s.layerMax);
  const transform   = useApp((s) => s.transform);

  const [busy,   setBusy]   = useState<null | "mesh" | "brep" | "gcode">(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const disabled = !parsed || busy !== null;

  function sectionVec(): boolean[] {
    return sectionVisibilityMask(sectionVis);
  }

  // ── Mesh export (triangulated STL / OBJ / STEP) ───────────────────────────
  async function exportMesh(format: MeshFormat) {
    if (!parsed) return;
    const path = await save({
      defaultPath: `scaffold_mesh.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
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
        parsed: transformedParsed,
        params: tube,
        showTravel,
        sectionVisible: sectionVec(),
        layerMin,
        layerMax,
        brepPreview,
        path,
      });
      setStatus({
        ok: true,
        msg: `${res.triangles.toLocaleString()} triangles → ${trimPath(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  // ── B-Rep STEP via cadcore ────────────────────────────────────────────────
  async function exportBrepStep() {
    if (!parsed) return;
    const path = await save({
      defaultPath: "scaffold_brep.step",
      filters: [{ name: "STEP file", extensions: ["step", "stp"] }],
    });
    if (!path) return;

    setBusy("brep");
    setStatus(null);
    try {
      const brepParams = {
        radius:              tube.diameter / 2,
        simplify_eps:        0.005,
        max_segments:        0,
        fuse_mode:           "per_path" as const,
        fuzzy_tolerance:     0.002,
        use_pipe_shell:      false,
        line_path_radius:    Math.max(0, scaffold.line_path_radius),
        corner_fillet_radius: 0.0,
        corner_mode:         "auto" as const,
        fillet_radius:       0.0,
        solid_fillet_radius: 0.0,
        structure_length:    scaffold.structure_length,
        structure_width:     scaffold.structure_width,
        trim_enabled:        false,
        trim_offset:         scaffold.applied_trim_offset ?? scaffold.trim_offset,
        trim_side:           scaffold.trim_side,
        electrodes_enabled:      scaffold.electrodes_enabled,
        electrode_thickness:     scaffold.electrode_thickness,
        electrode_corner_radius: scaffold.electrode_corner_radius ?? 0,
        electrode_corner_mode:   scaffold.electrode_corner_mode ?? "vertical",
        electrode_width:         scaffold.electrode_width,
        electrode_height:        scaffold.electrode_height,
        fuse_layers:             false,
        layer_spacing:       scaffold.layer_spacing,
      };
      const transformedParsed = applyTransformToParseResult(parsed, transform);
      const res = await invoke<BrepExportResult>("export_brep_step", {
        parsed:         transformedParsed,
        brepParams,
        sectionVisible: sectionVec(),
        layerMin,
        layerMax,
        path,
      });
      setStatus({
        ok: true,
        msg: `${res.stats.toolpaths} paths · ${res.stats.solids} solids · ${res.stats.segments} segs → ${trimPath(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  // ── G-code export ─────────────────────────────────────────────────────────
  async function exportGcode() {
    if (!parsed) return;
    const path = await save({
      defaultPath: "scaffold.gcode",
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
        msg: `${res.extrude_moves.toLocaleString()} extrusion + ${res.travel_moves.toLocaleString()} travel → ${trimPath(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {/* ── Mesh export ─────────────────────────────────────────────────── */}
      <Section title="Mesh export">
        <div className="grid grid-cols-3 gap-1.5">
          {(["stl", "obj", "step"] as MeshFormat[]).map((fmt) => (
            <Button
              key={fmt}
              size="md"
              variant="outline"
              disabled={disabled}
              icon={
                busy === "mesh"
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  : <FileDown className="w-3.5 h-3.5" />
              }
              onClick={() => exportMesh(fmt)}
            >
              {fmt.toUpperCase()}
            </Button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground -mt-1">
          Triangulated mesh from the current viewport — uses tube diameter and layer filter.
        </p>
      </Section>

      {/* ── CAD B-Rep STEP ──────────────────────────────────────────────── */}
      <Section title="CAD B-Rep · STEP">
        <div className="flex flex-col gap-3 mb-3 p-3 rounded-lg border border-border/40 bg-muted/10">
          <Switch
            label="Add silver electrodes"
            hint="Attach silver plate contact boundaries"
            checked={scaffold.electrodes_enabled}
            onChange={(v) => setScaffold({ electrodes_enabled: v })}
          />
          <Switch
            label="Trim terminals"
            hint="Trimmed B-Rep STEP export is under development (disabled)"
            checked={false}
            disabled={true}
            onChange={() => {}}
          />
        </div>

        <Button
          size="lg"
          variant="primary"
          full
          disabled={disabled}
          icon={
            busy === "brep"
              ? <Loader2 className="w-4 h-4 animate-spin" />
              : <Download className="w-4 h-4" />
          }
          onClick={exportBrepStep}
        >
          {busy === "brep" ? "Building solid…" : "Export B-Rep STEP"}
        </Button>

        <p className="text-[11px] text-muted-foreground mt-2">
          Exact analytic surfaces (cylinders · toruses · planes) via{" "}
          <span className="font-medium text-foreground/70">cadcore</span>.
          Opens in FreeCAD, SolidWorks, Rhino, SpaceClaim.
          Pure Rust · O(N) construction · no Boolean ops.
        </p>
      </Section>

      {/* ── G-code export ───────────────────────────────────────────────── */}
      <Section title="G-code export">
        <Button
          size="lg"
          variant="outline"
          full
          disabled={disabled}
          icon={
            busy === "gcode"
              ? <Loader2 className="w-4 h-4 animate-spin" />
              : <Code2 className="w-4 h-4" />
          }
          onClick={exportGcode}
        >
          {busy === "gcode" ? "Writing G-code…" : "Export G-code"}
        </Button>
        <p className="text-[11px] text-muted-foreground">
          Re-exports the current path as printable G-code.
          Extrusion amounts are approximate (0.4 mm nozzle · 1.75 mm filament).
        </p>
      </Section>

      {/* ── Status ──────────────────────────────────────────────────────── */}
      {status && (
        <div
          className={cn(
            "rounded-xl border p-3 flex items-start gap-2 text-[12px]",
            status.ok
              ? "border-success/30 bg-success/5 text-success"
              : "border-destructive/30 bg-destructive/5 text-destructive",
          )}
        >
          {status.ok
            ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            : <AlertCircle  className="w-4 h-4 mt-0.5 shrink-0" />}
          <span className="break-all">{status.msg}</span>
        </div>
      )}
    </>
  );
}

function trimPath(path: string, max = 42): string {
  if (path.length <= max) return path;
  return `…${path.slice(-(max - 1))}`;
}
