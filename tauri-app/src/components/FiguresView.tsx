import { Images } from "lucide-react";
import { useApp } from "@/store";

// Clears the floating ActivityBar + Inspector on the left.
const PANEL_W = 60 + 320;

/**
 * Full-area figure view — shows the *composed* publication figure (not the live
 * 3D scene) on a white "paper" canvas so the dark vector annotations read
 * correctly.  The SVG is injected inline so embedded raster + vector overlay
 * render exactly as they will export.
 */
export function FiguresView() {
  const figure = useApp((s) => s.figure);

  return (
    <div
      className="absolute inset-0 z-10 bg-background/96 overflow-auto"
      style={{ paddingLeft: PANEL_W }}
    >
      <div className="min-h-full flex items-center justify-center p-8">
        {figure ? (
          <div className="rounded-xl bg-white shadow-2xl shadow-black/40 border border-border/40 p-3 max-w-full">
            <div
              className="figure-host"
              style={{ maxWidth: "100%" }}
              dangerouslySetInnerHTML={{ __html: figure.svg }}
            />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-muted-foreground">
            <Images className="w-9 h-9 opacity-40" />
            <p className="text-[13px]">
              Generate or open a model, then pick a figure type in the panel.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
