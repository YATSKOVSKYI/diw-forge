import { useState } from "react";
import { Table2, FileText, Check, ArrowRight } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { useApp } from "@/store";
import { tableToTSV, tableToMarkdown } from "@/lib/projectTable";
import { scaffoldMetrics } from "@/lib/scaffoldMetrics";
import { cn } from "@/lib/utils";

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { return false; }
}

export function ProjectTab() {
  const structures = useApp((s) => s.structures);
  const activeId   = useApp((s) => s.activeId);
  const [copied, setCopied] = useState<string | null>(null);

  function flash(id: string) {
    setCopied(id);
    window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1400);
  }
  async function copy(kind: string, text: string) {
    if (await copyText(text)) flash(kind);
  }

  // Project-wide totals (sum of per-structure volumes).
  const totalVolume = structures.reduce(
    (sum, s) => sum + scaffoldMetrics(s.scaffold).volumeCm3, 0,
  );

  return (
    <>
      <Section title="Overview">
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Structures" value={String(structures.length)} />
          <Stat label="Σ Volume" value={`${totalVolume.toFixed(2)} cm³`} />
        </div>
        <div className="flex items-start gap-2 mt-2 text-[11px] text-muted-foreground">
          <ArrowRight className="w-3.5 h-3.5 mt-0.5 shrink-0 text-primary" />
          <span>The full comparison table is shown in the main view — copy it as a
          whole or per structure there.</span>
        </div>
      </Section>

      <Section title="Copy parameters">
        <button
          type="button"
          onClick={() => copy("tsv", tableToTSV(structures))}
          className={cn(
            "w-full h-9 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            copied === "tsv"
              ? "border-success/40 bg-success/10 text-success"
              : "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60",
          )}
        >
          {copied === "tsv" ? <Check className="w-3.5 h-3.5" /> : <Table2 className="w-3.5 h-3.5" />}
          {copied === "tsv" ? "Copied for Excel" : "Copy all (Excel / TSV)"}
        </button>
        <button
          type="button"
          onClick={() => copy("md", tableToMarkdown(structures))}
          className={cn(
            "w-full h-9 mt-1.5 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            copied === "md"
              ? "border-success/40 bg-success/10 text-success"
              : "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60",
          )}
        >
          {copied === "md" ? <Check className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
          {copied === "md" ? "Copied as Markdown" : "Copy all (Markdown)"}
        </button>
      </Section>

      <Section title="Structures">
        <div className="space-y-1">
          {structures.map((s, i) => (
            <div
              key={s.id}
              className={cn(
                "flex items-center gap-2 px-2 py-1.5 rounded-lg border text-[12px]",
                s.id === activeId ? "border-primary/50 bg-primary/8" : "border-border/40 bg-card/30",
              )}
            >
              <span className={cn(
                "w-4 h-4 rounded-full text-[9px] font-bold flex items-center justify-center shrink-0",
                s.id === activeId ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground",
              )}>
                {i + 1}
              </span>
              <span className="flex-1 truncate font-medium">{s.name}</span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {scaffoldMetrics(s.scaffold).volumeCm3.toFixed(2)} cm³
              </span>
            </div>
          ))}
        </div>
      </Section>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border/40 bg-card/30 px-2.5 py-1.5">
      <p className="text-[10px] text-muted-foreground uppercase tracking-wider">{label}</p>
      <p className="text-[14px] font-semibold font-mono tabular-nums text-foreground/90 mt-0.5">{value}</p>
    </div>
  );
}
