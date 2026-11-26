import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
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
} from "@/lib/types";
import { electrodeBrepParams, trimSideForPlates } from "@/lib/electrodes";
import { overallHeight } from "@/lib/dimensionVars";
import { placedElectrodeAxis, placedStructureBox } from "@/lib/partFrame";
import { rebuildAndSortParseResult, toolpathPlacement } from "@/lib/transform";
import { PrintPreparation } from "@/components/PrintPreparation";
import { cn } from "@/lib/utils";

type MeshFormat = "stl" | "obj" | "step";

export function ExportTab() {
  const { t } = useTranslation();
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
  const printerProfile = useApp((s) => s.printerProfile);
  const [preparingPrint, setPreparingPrint] = useState(false);
  const fileName = useApp((s) => s.fileName);
  // "Imported part" mode now lives in the store and is configured on the G-code
  // tab; the export simply consumes it (seamless welding of continuous
  // closed-loop trajectories into capless tubes).  Kept fully separate from the
  // scaffold settings so the existing scaffold export is untouched.
  const importedMode = useApp((s) => s.importedMode);
  const fuseBandMm       = useApp((s) => s.importedFuseBandMm);
  const fuseOnlyCaps     = useApp((s) => s.importedFuseOnlyCaps);

  // The part's envelope box as the kernel must read it for the *placed* body it
  // is handed — see lib/partFrame.ts.  It goes through the same placement as
  // the toolpath, so the trim planes and the plates land on the part wherever
  // it was parked (a corner placement parks the outer centre line at the
  // origin, i.e. the envelope half a filament below it).
  const placedBox = () =>
    placedStructureBox(
      transform,
      {
        L: scaffold.structure_length,
        W: scaffold.structure_width,
        H: overallHeight(scaffold),
      },
      parsed ? toolpathPlacement(parsed, transform) : (p) => p,
    );

  const [busy,   setBusy]   = useState<null | "mesh" | "brep">(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  // Combine (analytic union) toggle for the B-Rep STEP export.
  const [fuseLayers, setFuseLayers] = useState(false);
  // Cut the terminals off the FUSED part (fuse → planar cut → separate plates).
  const [trimTerminals, setTrimTerminals] = useState(false);
  // Imprint the lattice's cut faces onto the plates (conformal FEM contact).
  const [imprintContacts, setImprintContacts] = useState(false);
  const canImprint = fuseLayers && !importedMode && trimTerminals && scaffold.electrodes_enabled;
  // Live progress for the B-Rep export (emitted on the `brep-progress` channel).
  const [brepProg, setBrepProg] = useState<{ stage: string; fraction: number } | null>(null);
  const disabled = !parsed || busy !== null;

  useEffect(() => {
    const un = listen<{ stage: string; fraction: number }>("brep-progress", (e) => {
      setBrepProg(e.payload);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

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
      const transformedParsed = rebuildAndSortParseResult(parsed, transform);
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
    setBrepProg({ stage: "Preparing", fraction: 0 });
    try {
      const box = placedBox();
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
        // The toolpath below is exported *placed* — turned and parked on the bed
        // — while these name part axes.  The kernel reads them as spans along
        // world X and Y (`contact_faces` anchors the electrode faces off them),
        // so they go through the placement as well; off a corner-placed quarter
        // turn they come back as 0 and the kernel measures the body instead.
        structure_length:    box.length,
        structure_width:     box.width,
        structure_origin:    box.origin,
        // The terminals are cut off the FUSED solid by the kernel (planar
        // half-space cut), so this only applies to a generated scaffold exported
        // as one fused part.
        trim_enabled:        fuseLayers && !importedMode && trimTerminals,
        cut_after_fuse:      fuseLayers && !importedMode,
        trim_offset:         scaffold.applied_trim_offset ?? scaffold.trim_offset,
        // Cut the terminals where the plates go, in the placed frame: a part
        // turned on the bed moves its electrode axis, and the trim with it.
        trim_side:           scaffold.trim_side === "all"
          ? "all"
          : trimSideForPlates(placedElectrodeAxis(transform, scaffold.electrode_axis ?? "y"), scaffold.electrode_sides ?? "both")
            ?? scaffold.trim_side,
        ...electrodeBrepParams(scaffold),
        electrode_imprint:   canImprint && imprintContacts,
        electrode_axis:      placedElectrodeAxis(transform, scaffold.electrode_axis ?? "y"),
        fuse_layers:             fuseLayers,
        layer_spacing:       scaffold.layer_spacing,
        imported_mode:           importedMode,
        // New cadcore-union engine for imported parts (watertight caps + fast).
        imported_new_union:      true,
        imported_fuse_band_mm:   fuseBandMm,
        // Selective fusion: 3 = SolidInfill (the dense caps); empty = fuse all.
        imported_fuse_sections:  fuseOnlyCaps ? [3] : [],
        closed_loop_tolerance:   0.0, // 0 → kernel derives it from the radius
      };
      const transformedParsed = rebuildAndSortParseResult(parsed, transform);
      const res = await invoke<BrepExportResult>("export_brep_step", {
        parsed:         transformedParsed,
        brepParams,
        sectionVisible: sectionVec(),
        layerMin,
        layerMax,
        path,
      });
      const step = res.stats.step;
      // Success = a WATERTIGHT result (0 AP214 edge-sharing violations), NOT
      // "exactly one solid".  Banded / selective fusion intentionally emits many
      // watertight solids (one per Z-band / capped tube), so `solids === 1` is no
      // longer the criterion — a valid part can be 1 or hundreds of closed solids.
      const viol = res.stats.manifold_violations ?? 0;
      const watertight = viol === 0;
      const combined = fuseLayers
        ? watertight
          ? ` · watertight ✓ (${res.stats.solids} solid${res.stats.solids === 1 ? "" : "s"})`
          : ` · ⚠ ${viol} open edges`
        : "";
      const contacts = (res.stats.contact_patches ?? 0) > 0
        ? ` · contacts imprinted: ${res.stats.contact_patches} (${(res.stats.contact_area ?? 0).toFixed(2)} mm²)`
        : canImprint && imprintContacts
          ? " · ⚠ no contact imprinted (plates must sit flush on the cut faces, sharp corners)"
          : "";
      const stepDiag = step
        ? ` · STEP: Cyl ${step.cylindrical_faces} · Tor ${step.toroidal_faces} · Poly ${step.polyline_trim_curves} · Shared ${step.shared_edge_curves}`
        : "";
      setStatus({
        ok: !fuseLayers || watertight,
        msg: `${res.stats.toolpaths} paths · ${res.stats.solids} solids · ${res.stats.segments} segs${combined}${contacts}${stepDiag} → ${trimPath(res.path)}`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    } finally {
      setBusy(null);
      setBrepProg(null);
    }
  }

  return (
    <>
      {preparingPrint && parsed && <PrintPreparation params={scaffold} parsed={rebuildAndSortParseResult(parsed, transform)} imported={!!fileName && !fileName.startsWith("Scaffold")} onClose={() => setPreparingPrint(false)} />}
      {/* ── Mesh export ─────────────────────────────────────────────────── */}
      <Section title={t("export.mesh_export")}>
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
          {t("export.mesh_hint")}
        </p>
      </Section>

      {/* ── CAD B-Rep STEP ──────────────────────────────────────────────── */}
      <Section title={t("export.cad_brep_step")}>
        <div className="flex flex-col gap-3 mb-3 p-3 rounded-lg border border-border/40 bg-muted/10">
          <p className="text-[11px] text-muted-foreground -mb-1">
            {importedMode
              ? t("export.imported_active", { d: tube.diameter.toFixed(2) })
              : t("export.imported_inactive")}
          </p>
          <Switch
            label={t("export.combine_union")}
            hint={t("export.combine_hint")}
            checked={fuseLayers}
            onChange={setFuseLayers}
          />
          <Switch
            label={t("export.add_electrodes")}
            hint={t("export.add_electrodes_hint")}
            checked={scaffold.electrodes_enabled}
            onChange={(v) => setScaffold({ electrodes_enabled: v })}
          />
          <Switch
            label={t("export.trim_terminals")}
            hint={
              fuseLayers && !importedMode
                ? t("export.trim_terminals_hint", {
                    d: (scaffold.applied_trim_offset ?? scaffold.trim_offset).toFixed(2),
                  })
                : t("export.trim_terminals_hint_needs_fuse")
            }
            checked={fuseLayers && !importedMode && trimTerminals}
            disabled={!fuseLayers || importedMode}
            onChange={setTrimTerminals}
          />
          <Switch
            label={t("export.imprint_contacts")}
            hint={canImprint ? t("export.imprint_contacts_hint") : t("export.imprint_contacts_needs")}
            checked={canImprint && imprintContacts}
            disabled={!canImprint}
            onChange={setImprintContacts}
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
          {busy === "brep" ? t("export.building_solid") : t("export.export_brep_step")}
        </Button>

        {busy === "brep" && brepProg && (
          <div className="mt-2">
            <div className="flex justify-between text-[11px] text-muted-foreground mb-1">
              <span>{brepProg.stage}…</span>
              <span>{Math.round(brepProg.fraction * 100)}%</span>
            </div>
            <div className="h-1.5 rounded-full bg-muted/40 overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-150"
                style={{ width: `${Math.max(4, brepProg.fraction * 100)}%` }}
              />
            </div>
          </div>
        )}

        <p className="text-[11px] text-muted-foreground mt-2">
          {t("export.brep_description")}
          {" "}
          {fuseLayers
            ? t("export.brep_combine_on")
            : t("export.brep_combine_off")}
        </p>
      </Section>

      {/* ── G-code export ───────────────────────────────────────────────── */}
      <Section title={t("export.gcode_export")}>
        <div className="rounded-lg border border-border/50 bg-muted/10 px-2.5 py-2 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground/80">{printerProfile.name}</span>
          <span className="block font-mono mt-0.5">
            {printerProfile.axes.map((a, i) => `${"XYZ"[i]}→${a.controller_axis.toUpperCase()} ${a.motion === "bed" ? t("settings.bed_motion") : t("settings.toolhead")}`).join(" · ")}
          </span>
        </div>
        <Button
          size="lg"
          variant="outline"
          full
          disabled={disabled}
          icon={<Code2 className="w-4 h-4" />}
          onClick={() => setPreparingPrint(true)}
        >
          {t("export.export_gcode")}
        </Button>
        <p className="text-[11px] text-muted-foreground">
          {t("export.gcode_hint")}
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
