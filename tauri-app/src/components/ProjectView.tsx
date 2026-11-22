import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Copy, Check, Table2, FileText, Box } from "lucide-react";
import { useApp } from "@/store";
import {
  PROJECT_ROWS, tableToTSV, tableToMarkdown, structureToTSV,
} from "@/lib/projectTable";
import { hasImported } from "@/lib/structureMetrics";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

// Width of the floating ActivityBar + Inspector panels (kept clear on the left).
const PANEL_W = 60 + 320;

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for environments without async clipboard.
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/**
 * Full-area Project view — a scientific parameter-comparison table across every
 * structure in the project, copyable to Excel (TSV) or Markdown (LLM/notes).
 */
export function ProjectView() {
  const { t } = useTranslation();
  const structures   = useApp((s) => s.structures);
  const activeId     = useApp((s) => s.activeId);
  const projectName  = useApp((s) => s.projectName);
  const selectStruct = useApp((s) => s.selectStructure);

  const [copied, setCopied] = useState<string | null>(null);

  function flashCopied(id: string) {
    setCopied(id);
    window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1400);
  }

  async function copy(kind: string, text: string) {
    if (await copyText(text)) flashCopied(kind);
  }

  return (
    <div
      className="absolute inset-0 z-10 bg-background/92 backdrop-blur-sm overflow-auto"
      style={{ paddingLeft: PANEL_W }}
    >
      <div className="max-w-[1100px] mx-auto px-8 py-7">
        {/* ── Header ─────────────────────────────────────────────────────── */}
        <div className="flex items-end justify-between gap-4 mb-5">
          <div>
            <div className="flex items-center gap-2 text-muted-foreground text-[11px] uppercase tracking-wider font-medium">
              <Table2 className="w-3.5 h-3.5" /> {t("project.overview")}
            </div>
            <h1 className="text-[22px] font-semibold tracking-tight mt-0.5">
              {projectName}
            </h1>
            <p className="text-[12px] text-muted-foreground mt-0.5">
              {t("project.structures_count", { count: structures.length })}
              {" · "}
              {t("project.params_and_geometry")}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <CopyButton
              label={t("project.copy_table")}
              hint={t("project.copy_table_hint")}
              icon={<Table2 className="w-3.5 h-3.5" />}
              done={copied === "tsv"}
              onClick={() => copy("tsv", tableToTSV(structures))}
              t={t}
            />
            <CopyButton
              label={t("project.copy_markdown")}
              hint={t("project.copy_markdown_hint")}
              icon={<FileText className="w-3.5 h-3.5" />}
              done={copied === "md"}
              onClick={() => copy("md", tableToMarkdown(structures))}
              t={t}
            />
          </div>
        </div>

        {/* ── Comparison table ───────────────────────────────────────────── */}
        <div className="rounded-xl border border-border/60 overflow-hidden bg-card/40 shadow-sm">
          <div className="overflow-x-auto thin-scroll">
            <table data-doc="projecttable" className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="bg-secondary/40">
                  <th className="sticky left-0 z-10 bg-secondary/60 backdrop-blur-sm text-left font-medium text-muted-foreground px-3 py-2.5 min-w-[150px] border-b border-border/60">
                    {t("project.parameter")}
                  </th>
                  {structures.map((s, i) => {
                    const isActive = s.id === activeId;
                    return (
                      <th
                        key={s.id}
                        onClick={() => selectStruct(s.id)}
                        className={cn(
                          "px-3 py-2 text-left border-b border-border/60 cursor-pointer transition-colors min-w-[120px]",
                          isActive ? "bg-primary/12" : "hover:bg-secondary/50",
                        )}
                        title={t("project.click_to_view")}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className={cn(
                                "w-4 h-4 rounded-full text-[9px] font-bold flex items-center justify-center shrink-0",
                                isActive ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground",
                              )}>
                                {i + 1}
                              </span>
                              <span className="font-semibold text-foreground truncate">
                                {s.name}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            title={t("project.copy_structure")}
                            onClick={(e) => { e.stopPropagation(); copy(`col-${s.id}`, structureToTSV(s)); }}
                            className="shrink-0 w-5 h-5 rounded flex items-center justify-center text-muted-foreground/60 hover:text-foreground hover:bg-background/60"
                          >
                            {copied === `col-${s.id}`
                              ? <Check className="w-3 h-3 text-success" />
                              : <Copy className="w-3 h-3" />}
                          </button>
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {PROJECT_ROWS.map((row, ri) => (
                  <tr
                    key={row.plain}
                    className={cn(
                      "border-b border-border/30 last:border-0",
                      ri % 2 ? "bg-background/20" : "",
                    )}
                  >
                    <td className="sticky left-0 z-10 bg-card/80 backdrop-blur-sm px-3 py-1.5 font-medium text-foreground/85 whitespace-nowrap">
                      <span className="inline-flex items-baseline gap-1.5">
                        <span>{row.labelKey ? t(row.labelKey) : row.sym}</span>
                        {row.unit && (
                          <span className="text-[10px] text-muted-foreground/70">
                            {row.unit === "layers" ? t("project.unit_layers") : row.unit}
                          </span>
                        )}
                      </span>
                    </td>
                    {structures.map((s) => (
                      <td
                        key={s.id}
                        className={cn(
                          "px-3 py-1.5 font-mono tabular-nums text-foreground/90 whitespace-nowrap",
                          s.id === activeId ? "bg-primary/[0.06]" : "",
                        )}
                      >
                        {row.labelKey === "project.row_source" || row.labelKey === "project.row_pattern"
                          ? t(`project.val_${row.get(s).toLowerCase()}`, { defaultValue: row.get(s) })
                          : row.get(s)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <p className="text-[11px] text-muted-foreground/70 mt-3">
          {t("project.symbols_note")}
        </p>
        {hasImported(structures) && (
          <p className="text-[11px] text-muted-foreground/70 mt-1.5">
            {t("project.measured_note")}
          </p>
        )}
      </div>
    </div>
  );
}

function CopyButton({
  label, hint, icon, done, onClick, t,
}: {
  label: string; hint: string; icon: React.ReactNode;
  done: boolean; onClick: () => void; t: (key: string) => string;
}) {
  return (
    <button
      type="button"
      title={hint}
      onClick={onClick}
      className={cn(
        "h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border text-[12px] font-medium transition-colors",
        done
          ? "border-success/40 bg-success/10 text-success"
          : "border-border/60 bg-card/60 text-foreground/80 hover:bg-accent/60 hover:text-foreground",
      )}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={done ? "done" : "idle"}
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.8 }}
          transition={{ duration: 0.12 }}
          className="flex items-center"
        >
          {done ? <Check className="w-3.5 h-3.5" /> : icon}
        </motion.span>
      </AnimatePresence>
      {done ? t("project.copied") : label}
    </button>
  );
}

/** Empty placeholder shown when there are no structures (defensive). */
export function ProjectEmpty() {
  const { t } = useTranslation();
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center" style={{ paddingLeft: PANEL_W }}>
      <div className="flex flex-col items-center gap-2 text-muted-foreground">
        <Box className="w-8 h-8 opacity-40" />
        <p className="text-[13px]">{t("project.no_structures")}</p>
      </div>
    </div>
  );
}
