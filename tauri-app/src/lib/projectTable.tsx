// Parameter-comparison table model shared by the Project overlay and the
// Project inspector tab.  Each row carries a scientific symbol (JSX, for
// display), a plain label (for clipboard), and a value extractor.

import { type ReactNode } from "react";
import { type Structure } from "@/lib/types";
import { SYM, SYM_PLAIN } from "@/lib/sci";
import { scaffoldMetrics } from "@/lib/scaffoldMetrics";
import { useApp } from "@/store";

export interface TableRow {
  /** Scientific symbol for on-screen display. */
  sym: ReactNode;
  /** Plain-text label for clipboard / CSV. */
  plain: string;
  /** Unit string, or "" for none. */
  unit: string;
  /** Formatted value for a structure. */
  get: (s: Structure) => string;
}

export const PROJECT_ROWS: TableRow[] = [
  { sym: "Pattern", plain: "Pattern", unit: "",
    get: (s) => (s.scaffold.pattern === "diamond" ? "Diamond" : "Orthogonal") },
  { sym: SYM.L, plain: SYM_PLAIN.L, unit: "mm",
    get: (s) => s.scaffold.structure_length.toFixed(1) },
  { sym: SYM.W, plain: SYM_PLAIN.W, unit: "mm",
    get: (s) => s.scaffold.structure_width.toFixed(1) },
  { sym: SYM.H, plain: SYM_PLAIN.H, unit: "mm",
    get: (s) => scaffoldMetrics(s.scaffold).H.toFixed(2) },
  { sym: SYM.d, plain: SYM_PLAIN.d, unit: "mm",
    get: (s) => s.scaffold.filament_diameter.toFixed(Math.max(2, useApp.getState().precision)) },
  { sym: SYM.hp, plain: SYM_PLAIN.hp, unit: "mm",
    get: (s) => s.scaffold.filament_spacing.toFixed(useApp.getState().precision) },
  { sym: SYM.hl, plain: SYM_PLAIN.hl, unit: "mm",
    get: (s) => s.scaffold.layer_spacing.toFixed(Math.max(2, useApp.getState().precision)) },
  { sym: SYM.N, plain: SYM_PLAIN.N, unit: "layers",
    get: (s) => String(s.scaffold.layer_count) },
  { sym: SYM.Rp, plain: SYM_PLAIN.Rp, unit: "mm",
    get: (s) => (s.scaffold.line_path_radius > 0 ? s.scaffold.line_path_radius.toFixed(Math.max(2, useApp.getState().precision)) : "—") },
  { sym: "Volume", plain: "Volume", unit: "cm³",
    get: (s) => scaffoldMetrics(s.scaffold).volumeCm3.toFixed(3) },
  { sym: "Surface", plain: "Surface area", unit: "cm²",
    get: (s) => scaffoldMetrics(s.scaffold).surfaceCm2.toFixed(2) },
  { sym: "Length", plain: "Path length", unit: "m",
    get: (s) => (scaffoldMetrics(s.scaffold).lengthMm / 1000).toFixed(2) },
  { sym: "Mass", plain: "Mass (clay 1.8)", unit: "g",
    get: (s) => scaffoldMetrics(s.scaffold).massG.toFixed(2) },
];

/** Column header label for the parameter name + unit, e.g. "h_p (mm)". */
function rowLabel(r: TableRow): string {
  return r.unit ? `${r.plain} (${r.unit})` : r.plain;
}

/** Tab-separated values — pastes straight into Excel / Sheets as columns. */
export function tableToTSV(structures: Structure[]): string {
  const header = ["Parameter", ...structures.map((s) => s.name)].join("\t");
  const lines = PROJECT_ROWS.map((r) =>
    [rowLabel(r), ...structures.map((s) => r.get(s))].join("\t"),
  );
  return [header, ...lines].join("\n");
}

/** GitHub-flavoured Markdown table — for pasting into notes / LLMs. */
export function tableToMarkdown(structures: Structure[]): string {
  const header = `| Parameter | ${structures.map((s) => s.name).join(" | ")} |`;
  const sep = `| --- | ${structures.map(() => "---").join(" | ")} |`;
  const lines = PROJECT_ROWS.map(
    (r) => `| ${rowLabel(r)} | ${structures.map((s) => r.get(s)).join(" | ")} |`,
  );
  return [header, sep, ...lines].join("\n");
}

/** Single-structure two-column TSV (Parameter / Value). */
export function structureToTSV(s: Structure): string {
  const header = ["Parameter", s.name].join("\t");
  const lines = PROJECT_ROWS.map((r) => [rowLabel(r), r.get(s)].join("\t"));
  return [header, ...lines].join("\n");
}
