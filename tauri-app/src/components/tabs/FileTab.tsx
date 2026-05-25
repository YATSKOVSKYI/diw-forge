import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, MousePointerClick, Move, ZoomIn } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { type ParseResult } from "@/lib/types";
import { fmtCount } from "@/lib/utils";

export function FileTab() {
  const parsed   = useApp((s) => s.parsed);
  const fileName = useApp((s) => s.fileName);
  const setLoaded = useApp((s) => s.setLoaded);

  async function pickAndOpen() {
    const path = await open({
      multiple: false,
      filters: [{ name: "G-code", extensions: ["gcode", "gc", "g", "gco", "ngc"] }],
    });
    if (!path || typeof path !== "string") return;
    try {
      const result = await invoke<ParseResult>("parse_gcode_file", { path });
      const base = path.split(/[\\/]/).pop() ?? path;
      setLoaded(base, result);
    } catch (e) {
      console.error("parse_gcode_file failed:", e);
    }
  }

  return (
    <>
      <Section title="Open">
        <Button
          variant="primary"
          size="lg"
          full
          icon={<FolderOpen className="w-4 h-4" />}
          onClick={pickAndOpen}
        >
          Open G-code…
        </Button>
        <p className="text-[11px] text-muted-foreground -mt-1">
          Drag & drop also works (coming in polish phase).
        </p>
      </Section>

      {parsed && (
        <Section title="Statistics">
          <StatRow label="Layers"    value={String(parsed.layer_count)} />
          <StatRow label="Segments"  value={fmtCount(parsed.segments.length)} />
          <StatRow label="Bounds X"  value={`${parsed.bounds_min[0].toFixed(1)} → ${parsed.bounds_max[0].toFixed(1)} mm`} />
          <StatRow label="Bounds Y"  value={`${parsed.bounds_min[1].toFixed(1)} → ${parsed.bounds_max[1].toFixed(1)} mm`} />
          <StatRow label="Bounds Z"  value={`${parsed.bounds_min[2].toFixed(1)} → ${parsed.bounds_max[2].toFixed(1)} mm`} />
        </Section>
      )}

      <Section title="Mouse">
        <HintRow Icon={MousePointerClick} label="Orbit"  hint="Left drag" />
        <HintRow Icon={Move}               label="Pan"    hint="Middle drag" />
        <HintRow Icon={ZoomIn}             label="Zoom"   hint="Scroll" />
      </Section>

      {fileName && (
        <p className="text-[11px] text-muted-foreground px-1">
          Loaded: <span className="text-foreground/80 font-mono">{fileName}</span>
        </p>
      )}
    </>
  );
}

function StatRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[12px] font-mono tabular-nums text-foreground/90">{value}</span>
    </div>
  );
}

function HintRow({ Icon, label, hint }: { Icon: typeof MousePointerClick; label: string; hint: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="w-6 h-6 rounded-md bg-secondary/60 flex items-center justify-center">
        <Icon className="w-3.5 h-3.5 text-muted-foreground" />
      </div>
      <span className="text-[12px] flex-1">{label}</span>
      <span className="text-[11px] text-muted-foreground">{hint}</span>
    </div>
  );
}
