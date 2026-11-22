// Parameter-comparison table model shared by the Project overlay and the
// Project inspector tab.  Each row carries a scientific symbol (JSX, for
// display), a plain label (for clipboard), and a value extractor.
//
// Values come from `structureMetrics`, so a generated scaffold reports its
// analytic parameters while an imported G-code structure reports the same
// quantities measured from its toolpath.

import { type ReactNode } from "react";
import { type Structure } from "@/lib/types";
import { SYM, SYM_PLAIN } from "@/lib/sci";
import { structureMetrics, structureSource } from "@/lib/structureMetrics";
import { formatNumeric } from "@/components/ui/NumberField";
import { useApp } from "@/store";

export interface TableRow {
  /** Scientific symbol for on-screen display. */
  sym: ReactNode;
  /** Plain-text label for clipboard / CSV. */
  plain: string;
  /** Unit string, or "" for none. */
  unit: string;
  /** i18n key for the on-screen label when `sym` is a word, not a symbol.
   *  The clipboard formats keep `plain` (English, for papers). */
  labelKey?: string;
  /** Formatted value for a structure. */
  get: (s: Structure) => string;
}

/** Em-dash placeholder for a quantity that doesn't exist for this structure. */
const NONE = "—";

/** Format a nullable measurement; `null` (not recoverable) renders as "—".
 *  Uses the same padding-with-honesty rule as the parameter fields, so a
 *  user-entered 14.25 isn't reported here as 14.3. */
function fmt(v: number | null, digits: number): string {
  return v === null || !Number.isFinite(v) ? NONE : formatNumeric(v, digits);
}

/** At least `min` decimals, more if the user raised the precision setting. */
function prec(min = 0): number {
  return Math.max(min, useApp.getState().precision);
}

export const PROJECT_ROWS: TableRow[] = [
  { sym: "Source", plain: "Source", labelKey: "project.row_source", unit: "",
    get: (s) => (structureSource(s) === "imported"
      ? (s.fileName ?? "Imported G-code")
      : "Generated") },
  { sym: "Pattern", plain: "Pattern", labelKey: "project.row_pattern", unit: "",
    get: (s) => structureMetrics(s).pattern ?? NONE },
  { sym: SYM.L, plain: SYM_PLAIN.L, unit: "mm",
    get: (s) => fmt(structureMetrics(s).L, 1) },
  { sym: SYM.W, plain: SYM_PLAIN.W, unit: "mm",
    get: (s) => fmt(structureMetrics(s).W, 1) },
  { sym: SYM.H, plain: SYM_PLAIN.H, unit: "mm",
    get: (s) => fmt(structureMetrics(s).H, 2) },
  { sym: SYM.d, plain: SYM_PLAIN.d, unit: "mm",
    get: (s) => fmt(structureMetrics(s).d, prec(2)) },
  { sym: SYM.hp, plain: SYM_PLAIN.hp, unit: "mm",
    get: (s) => fmt(structureMetrics(s).hp, prec()) },
  { sym: SYM.hl, plain: SYM_PLAIN.hl, unit: "mm",
    get: (s) => fmt(structureMetrics(s).hl, prec(2)) },
  { sym: SYM.N, plain: SYM_PLAIN.N, unit: "layers",
    get: (s) => fmt(structureMetrics(s).N, 0) },
  { sym: SYM.Rp, plain: SYM_PLAIN.Rp, unit: "mm",
    get: (s) => fmt(structureMetrics(s).Rp, prec(2)) },
  { sym: "Volume", plain: "Volume", labelKey: "project.row_volume", unit: "cm³",
    get: (s) => structureMetrics(s).volumeCm3.toFixed(3) },
  { sym: "Surface", plain: "Surface area", labelKey: "project.row_surface", unit: "cm²",
    get: (s) => structureMetrics(s).surfaceCm2.toFixed(2) },
  { sym: "Length", plain: "Path length", labelKey: "project.row_length", unit: "m",
    get: (s) => (structureMetrics(s).lengthMm / 1000).toFixed(2) },
  { sym: "Mass", plain: "Mass (clay 1.8)", labelKey: "project.row_mass", unit: "g",
    get: (s) => structureMetrics(s).massG.toFixed(2) },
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
