import { Images } from "lucide-react";
import { useApp } from "@/store";
import { useTranslation } from "react-i18next";

// Clears the floating ActivityBar + Inspector on the left.
const PANEL_W = 60 + 320;

/**
 * Full-area figure view — shows the *composed* publication figure (not the live
 * 3D scene) on a white "paper" canvas so the dark vector annotations read
 * correctly.  The SVG is injected inline so embedded raster + vector overlay
 * render exactly as they will export.
 */
export function FiguresView() {
  const { t } = useTranslation();
  const figure = useApp((s) => s.figure);
  const selectedDimIds = useApp((s) => s.selectedDimIds);
  const setSelectedDimIds = useApp((s) => s.setSelectedDimIds);

  const handleClick = (e: React.MouseEvent) => {
    const target = e.target as SVGElement;
    const group = target.closest("[data-dim-id]");
    if (group) {
      const dimId = group.getAttribute("data-dim-id");
      if (dimId) {
        e.stopPropagation();
        if (e.shiftKey || e.metaKey) {
          if (selectedDimIds.includes(dimId)) {
            setSelectedDimIds(selectedDimIds.filter((id) => id !== dimId));
          } else {
            setSelectedDimIds([...selectedDimIds, dimId]);
          }
        } else {
          setSelectedDimIds([dimId]);
        }
        return;
      }
    }
    setSelectedDimIds([]);
  };

  return (
    <div
      className="absolute inset-0 z-10 bg-background overflow-auto"
      style={{ paddingLeft: PANEL_W }}
    >
      <div className="min-h-full flex items-center justify-center p-8">
        {figure ? (
          <div 
            className="figure-canvas-wrapper rounded-xl bg-white shadow-2xl shadow-black/40 border border-border/40 p-3 max-w-full"
            onClick={handleClick}
          >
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
              {t("figures.empty_hint")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
