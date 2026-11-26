// Read-only summary of the draft: what the parameters on the Build tab will
// build. Sizes are measured by Rust (`measure_scaffold`) on the same generator
// that makes the model, so they are exact for every topology; mass uses the
// one density on the Material tab.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { useApp } from "@/store";
import type { LayoutSummary, PShapeScaffoldParams } from "@/lib/types";

interface Measure { path_length_mm: number; volume_mm3: number; surface_mm2: number; layers: number }

export function BuildSummary({ params, layout }: { params: PShapeScaffoldParams; layout: LayoutSummary | null }) {
  const { t } = useTranslation();
  const density = useApp((s) => s.material.density ?? 1.8);
  const [m, setM] = useState<Measure | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    const id = setTimeout(() => {
      invoke<Measure>("measure_scaffold", { params })
        .then((r) => { setM(r); setErr(null); })
        .catch((e) => { setM(null); setErr(String(e)); });
    }, 150);
    return () => clearTimeout(id);
  }, [params]);

  const H = (params.layer_count - 1) * params.layer_spacing + params.filament_diameter;
  const hc = params.pattern === "honeycomb" ? layout?.honeycomb ?? null : null;
  // Raster counts and the tiling check describe the orthogonal and honeycomb
  // layouts; the diamond's inclined meanders have no such counts.
  const showTiling = !!layout && params.pattern !== "diamond";

  return (
    <Section title={t("scaffold.summary")}>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
        <Row k={t("scaffold.path_length")} v={m ? `${(m.path_length_mm / 1000).toFixed(3)} m` : "—"} />
        <Row k={t("scaffold.volume")} v={m ? `${(m.volume_mm3 / 1000).toFixed(3)} ${t("common.cm3")}` : "—"} />
        <Row k={t("scaffold.surface_area")} v={m ? `${(m.surface_mm2 / 100).toFixed(2)} cm²` : "—"} />
        <Row k={t("scaffold.mass")} v={m ? `${((m.volume_mm3 / 1000) * density).toFixed(3)} ${t("common.g")}` : "—"} />
      </div>
      <p className="text-[10.5px] text-muted-foreground leading-snug">
        {t("scaffold.bounds", { l: params.structure_length.toFixed(2), w: params.structure_width.toFixed(2), h: H.toFixed(2) })}
        {" · "}{t("scaffold.summary_density", { rho: density.toFixed(2) })}
      </p>
      {hc && (
        <p className="text-[10.5px] text-muted-foreground leading-snug">
          {t("scaffold.hc_rows_line", { rows: hc.rows, length: layout!.y_oriented.u_length.toFixed(2) })}
          {" · "}{t("scaffold.hc_cells_line", { cells: hc.cells, bonds: hc.bond_columns })}
        </p>
      )}
      {showTiling && (layout!.fully_clean ? (
        <p className="text-[11px] text-success flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> {t("scaffold.tiles_cleanly")}
        </p>
      ) : (
        <p className="text-[11px] text-warning flex items-start gap-1.5 leading-snug">
          <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {t("scaffold.not_tiling")}
        </p>
      ))}
      {err && <p className="text-[11px] text-destructive leading-snug">{err}</p>}
    </Section>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] text-muted-foreground truncate">{k}</p>
      <p className="font-mono tabular-nums text-[12px] text-foreground/90">{v}</p>
    </div>
  );
}
