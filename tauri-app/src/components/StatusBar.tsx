import { Cpu, Circle } from "lucide-react";
import { useApp } from "@/store";
import { fmtCount, cn } from "@/lib/utils";

export function StatusBar() {
  const fileName = useApp((s) => s.fileName);
  const parsed   = useApp((s) => s.parsed);
  const render   = useApp((s) => s.render);
  const stats    = useApp((s) => s.renderStats);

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
          parsed ? "text-success" : "text-muted-foreground/60",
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
        <span>No file loaded - open a G-code or generate a scaffold</span>
      )}

      <div className="ml-auto flex items-center gap-2">
        {render.show_fps && (
          <div
            className="flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-border/60 bg-card/40"
            title={`${stats.frame_ms.toFixed(1)} ms/frame`}
          >
            <span
              className={cn(
                "w-1.5 h-1.5 rounded-full",
                stats.fps >= 55
                  ? "bg-success"
                  : stats.fps >= 30
                    ? "bg-warning"
                    : "bg-destructive",
              )}
            />
            <span className="text-[10px] font-mono tabular-nums">
              {stats.fps || "--"} FPS
            </span>
          </div>
        )}
        <div
          className="flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-border/60 bg-card/40"
          title={stats.gpu}
        >
          <Cpu className="w-3 h-3" />
          <span className="text-[10px] max-w-[240px] truncate">
            {shortGpuLabel(stats.gpu)}
          </span>
        </div>
      </div>
    </div>
  );
}

function Dot() {
  return <span className="text-muted-foreground/50">·</span>;
}

function shortGpuLabel(gpu: string): string {
  const normalized = gpu.replace(/^ANGLE \((.*)\)$/i, "$1");
  if (/swiftshader|warp|software/i.test(normalized)) return "Software renderer";
  if (/nvidia/i.test(normalized)) return normalized.match(/NVIDIA[^,)]*/i)?.[0] ?? "NVIDIA GPU";
  if (/amd|radeon/i.test(normalized)) return normalized.match(/(AMD|Radeon)[^,)]*/i)?.[0] ?? "AMD GPU";
  if (/intel/i.test(normalized)) return normalized.match(/Intel[^,)]*/i)?.[0] ?? "Intel GPU";
  return normalized || "WebGL GPU";
}
