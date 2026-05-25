import { Cpu, Circle } from "lucide-react";
import { useApp } from "@/store";
import { fmtCount, cn } from "@/lib/utils";

export function StatusBar() {
  const fileName = useApp((s) => s.fileName);
  const parsed   = useApp((s) => s.parsed);

  return (
    <div
      className={cn(
        "h-7 px-4 flex items-center text-[11px] gap-2",
        "glass border-t border-border/50 text-muted-foreground select-none",
      )}
    >
      <Circle
        className={cn(
          "w-2 h-2 fill-current",
          parsed ? "text-success" : "text-muted-foreground/60"
        )}
      />
      {fileName ? (
        <>
          <span className="text-foreground font-medium">{fileName}</span>
          {parsed && (
            <>
              <Dot />
              <span>{parsed.layer_count} layers</span>
              <Dot />
              <span>{fmtCount(parsed.segments.length)} segments</span>
            </>
          )}
        </>
      ) : (
        <span>No file loaded — open a G-code or generate a scaffold</span>
      )}

      <div className="ml-auto flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-border/60 bg-card/40">
          <Cpu className="w-3 h-3" />
          <span className="text-[10px]">PBR · MSAA ×4 · WebGPU</span>
        </div>
      </div>
    </div>
  );
}

function Dot() {
  return <span className="text-muted-foreground/50">·</span>;
}
