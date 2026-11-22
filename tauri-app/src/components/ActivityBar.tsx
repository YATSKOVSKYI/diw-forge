import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import {
  FileText, Palette, Settings, Code2, Upload,
  Wrench, GlassWater, PlayCircle, Cpu, Table2, Images,
  BarChart4,
} from "lucide-react";
import { type Tab } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";

interface TabDef {
  key:   Tab;
  Icon:  typeof FileText;
}

const TABS: TabDef[] = [
  { key: "file",      Icon: FileText   },
  { key: "project",   Icon: Table2     },
  { key: "material",  Icon: Palette    },
  { key: "gcode",     Icon: Code2      },
  { key: "export",    Icon: Upload     },
  { key: "scaffold",  Icon: Wrench     },
  { key: "figures",   Icon: Images     },
  { key: "substrate", Icon: GlassWater },
  { key: "simulate",  Icon: PlayCircle },
  { key: "fem",       Icon: Cpu        },
  { key: "results",   Icon: BarChart4  },
];

export function ActivityBar() {
  const { t } = useTranslation();
  const active      = useApp((s) => s.tab);
  const setTab      = useApp((s) => s.setTab);

  return (
    <div data-doc="activitybar" className="w-[60px] h-full flex flex-col items-stretch py-1.5 gap-0.5 glass-panel">
      {TABS.map((tab) => (
        <ActivityItem
          key={tab.key}
          tab={tab}
          label={t(`tabs.${tab.key}`)}
          tip={t(`tabs_tip.${tab.key}`)}
          active={active === tab.key}
          onClick={() => setTab(tab.key)}
        />
      ))}

      <div className="flex-1" />

      {/* Settings button */}
      <button
        type="button"
        onClick={() => setTab("settings")}
        data-doc-tab="settings"
        title={t("tabs_tip.settings")}
        className={cn(
          "relative h-11 mx-1 flex flex-col items-center justify-center gap-0.5",
          active === "settings"
            ? "text-primary bg-primary/8"
            : "text-muted-foreground hover:text-foreground",
          "rounded-lg hover:bg-accent/40 transition-colors",
        )}
      >
        {active === "settings" && (
          <motion.span
            layoutId="active-rail"
            className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-primary"
            transition={{ type: "spring", stiffness: 380, damping: 32 }}
          />
        )}
        <Settings className="w-[17px] h-[17px]" />
        <span className="text-[8px] font-medium tracking-wide">
          {t("tabs.settings")}
        </span>
      </button>
    </div>
  );
}

interface ItemProps { tab: TabDef; label: string; tip: string; active: boolean; onClick: () => void; }

function ActivityItem({ tab, label, tip, active, onClick }: ItemProps) {
  const { Icon } = tab;
  return (
    <button
      type="button"
      onClick={onClick}
      data-doc-tab={tab.key}
      title={tip}
      className={cn(
        "relative h-[52px] mx-1 flex flex-col items-center justify-center gap-0.5",
        "rounded-lg group transition-colors",
        active
          ? "text-primary bg-primary/8"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/40",
      )}
    >
      {/* Left-rail accent indicator */}
      {active && (
        <motion.span
          layoutId="active-rail"
          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-primary"
          transition={{ type: "spring", stiffness: 380, damping: 32 }}
        />
      )}
      <Icon className="w-[17px] h-[17px]" strokeWidth={1.75} />
      <span className="text-[8px] font-medium tracking-wide leading-none">
        {label}
      </span>
    </button>
  );
}
