import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { Maximize2 } from "lucide-react";
import { BrandMark } from "@/components/ui/BrandMark";
import { cn, displayFileName } from "@/lib/utils";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";

export function TopBar() {
  const { t } = useTranslation();
  const fileName = useApp((s) => s.fileName);
  const tab = useApp((s) => s.tab);

  return (
    <div
      data-doc="topbar"
      data-tauri-drag-region
      className={cn(
        "h-11 flex items-center gap-3 px-4 select-none",
        "glass border-b border-border/50",
      )}
    >
      {/* Brand */}
      <div className="flex items-center gap-2 pointer-events-none">
        <BrandMark className="w-[18px] h-[18px]" />
        <span className="font-semibold text-[13px] tracking-tight">
          {t("topbar.brand")}
        </span>
      </div>

      {/* File pill */}
      {fileName && (
        <motion.div
          initial={{ opacity: 0, y: -3 }}
          animate={{ opacity: 1, y: 0 }}
          className={cn(
            "ml-2 px-2.5 py-1 rounded-md text-[12px]",
            "bg-secondary/60 text-muted-foreground border border-border/50",
            "max-w-[280px] truncate"
          )}
        >
          {displayFileName(fileName, t)}
        </motion.div>
      )}

      {/* Right cluster: view presets + fit */}
      {tab !== "figures" && (
        <div className="ml-auto flex items-center gap-2 pointer-events-auto">
          <ViewPresets />
          <button
            type="button"
            onClick={() => sceneRef.get()?.fitToBounds()}
            className={cn(
              "h-7 px-2.5 inline-flex items-center gap-1.5",
              "text-[12px] text-muted-foreground hover:text-foreground",
              "rounded-md border border-border/60 bg-card/60",
              "transition-colors"
            )}
            title={t("topbar.fit_tip")}
          >
            <Maximize2 className="w-3.5 h-3.5" />
            {t("topbar.fit")}
          </button>
        </div>
      )}
    </div>
  );
}

function ViewPresets() {
  const { t } = useTranslation();
  const presets = [
    { label: t("topbar.view_iso"),   key: "iso"   as const },
    { label: t("topbar.view_top"),   key: "top"   as const },
    { label: t("topbar.view_front"), key: "front" as const },
    { label: t("topbar.view_right"), key: "right" as const },
  ];

  return (
    <div className="flex p-0.5 rounded-md border border-border/60 bg-card/60 gap-px">
      {presets.map((p) => (
        <button
          key={p.key}
          type="button"
          onClick={() => sceneRef.get()?.setView(p.key)}
          className={cn(
            "h-6 px-2.5 text-[11px] font-medium",
            "text-muted-foreground hover:text-foreground",
            "hover:bg-accent/60 rounded-[5px] transition-colors"
          )}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}
