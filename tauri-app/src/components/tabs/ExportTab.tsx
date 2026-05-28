import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  FileDown, Download, CheckCircle2, AlertCircle, Loader2, Code2,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { Slider } from "@/components/ui/Slider";
import { useApp } from "@/store";
import {
  sectionVisibilityMask,
  type BrepCornerMode,
  type BrepExportResult,
  type ExportResult,
  type GcodeExportResult,
} from "@/lib/types";
import { applyTransformToParseResult } from "@/lib/transform";
import { cn } from "@/lib/utils";

type MeshFormat = "stl" | "obj" | "step";

const CORNER_MODES: Array<{ mode: BrepCornerMode; label: string; hint: string }> = [
  {
    mode: "auto",
    label: "Auto",
    hint: "Uses analytic arcs when safe, restores tight bends to a sharp CAD corner",
  },
  {
    mode: "centerline_radius",
    label: "Path radius",
    hint: "Rounds the centre line first, then sweeps one continuous tube",
  },
  {
    mode: "edge_chamfer",
    label: "90deg edge",
    hint: "Keeps the path corner at 90 degrees and exports a miter-safe solid",
  },
];

export function ExportTab() {
  const parsed      = useApp((s) => s.parsed);
  const tube        = useApp((s) => s.tube);
  const showTravel  = useApp((s) => s.showTravel);
  const brepPreview = useApp((s) => s.brepPreview);
  const sectionVis  = useApp((s) => s.sectionVisible);
  const layerMin    = useApp((s) => s.layerMin);
  const layerMax    = useApp((s) => s.layerMax);
  const transform   = useApp((s) => s.transform);
  const brep        = useApp((s) => s.brepFillet);
  const setBrep     = useApp((s) => s.setBrepFillet);

  const [busy,   setBusy]   = useState<null | "mesh" | "brep" | "gcode">(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const minPathRadius = tube.diameter / 2 + 0.01;
  const safeCenterlineRadius = Math.max(brep.centerline_radius, minPathRadius);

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
        simplify_eps:        0.0,
        max_segments:        0,
        fuse_mode:           "per_path" as const,
        fuzzy_tolerance:     0.002,
        use_pipe_shell:      false,
        corner_mode:         brep.mode,
        // In centerline mode the radius must be larger than the tube radius,
        // otherwise the swept torus self-intersects and CAD importers reject it.
        fillet_radius:       brep.mode === "centerline_radius" ? safeCenterlineRadius : 0.0,
        solid_fillet_radius: 0.0,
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
        <div className="space-y-2">
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground">
            Corner handling
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {CORNER_MODES.map((item) => (
              <Button
                key={item.mode}
                size="sm"
                variant={brep.mode === item.mode ? "primary" : "outline"}
                disabled={disabled}
                onClick={() => setBrep({ mode: item.mode })}
                title={item.hint}
              >
                {item.label}
              </Button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {CORNER_MODES.find((item) => item.mode === brep.mode)?.hint}
          </p>
        </div>

        {brep.mode === "centerline_radius" && (
          <Slider
            label="Centre-line radius"
            unit="mm"
            value={safeCenterlineRadius}
            min={minPathRadius}
            max={50.0}
            step={0.05}
            digits={2}
            onChange={(v) => setBrep({ centerline_radius: v })}
          />
        )}

        {brep.mode === "centerline_radius" && brep.centerline_radius < minPathRadius && (
          <p className="text-[11px] text-warning">
            Radius is clamped to {minPathRadius.toFixed(2)} mm so the swept tube cannot self-intersect.
          </p>
        )}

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

        <p className="text-[11px] text-muted-foreground">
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
