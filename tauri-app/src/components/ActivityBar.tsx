import { motion, AnimatePresence } from "framer-motion";
import {
  FileText, Palette, Boxes, Layers3, Upload, Wrench, Sun, Moon, PlayCircle,
} from "lucide-react";
import { type Tab } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";

interface TabDef {
  key:   Tab;
  label: string;
  Icon:  typeof FileText;
  tip:   string;
}

const TABS: TabDef[] = [
  { key: "file",     label: "File",     Icon: FileText,   tip: "Open file · stats" },
  { key: "look",     label: "Look",     Icon: Palette,    tip: "Material · render" },
  { key: "model",    label: "Model",    Icon: Boxes,      tip: "Tube · transform" },
  { key: "layers",   label: "Layers",   Icon: Layers3,    tip: "Range · section filters" },
  { key: "export",   label: "Export",   Icon: Upload,     tip: "STL · OBJ · STEP · B-Rep" },
  { key: "scaffold", label: "Build",    Icon: Wrench,     tip: "Scaffold generator" },
  { key: "simulate", label: "Simulate", Icon: PlayCircle, tip: "Print simulation" },
];

export function ActivityBar() {
  const active = useApp((s) => s.tab);
  const setTab = useApp((s) => s.setTab);
  const theme  = useApp((s) => s.theme);
  const toggleTheme = useApp((s) => s.toggleTheme);

  return (
    <div
      className={cn(
        "w-[60px] h-full flex flex-col items-stretch py-2 gap-1",
        "border-r border-border/50",
        "bg-card/30 backdrop-blur-xl",
      )}
    >
      {TABS.map((t) => (
        <ActivityItem
          key={t.key}
          tab={t}
          active={active === t.key}
          onClick={() => setTab(t.key)}
        />
      ))}

      <div className="flex-1" />

      {/* Theme toggle pinned to the bottom */}
      <button
        type="button"
        onClick={toggleTheme}
        title={theme === "dark" ? "Light theme" : "Dark theme"}
        className={cn(
          "relative h-12 mx-1 flex flex-col items-center justify-center gap-0.5",
          "text-muted-foreground hover:text-foreground",
          "rounded-lg hover:bg-accent/40 transition-colors"
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={theme}
            initial={{ rotate: -90, opacity: 0 }}
            animate={{ rotate: 0,   opacity: 1 }}
            exit   ={{ rotate: 90,  opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="block"
          >
            {theme === "dark"
              ? <Sun  className="w-[18px] h-[18px]" />
              : <Moon className="w-[18px] h-[18px]" />}
          </motion.span>
        </AnimatePresence>
        <span className="text-[9px] font-medium tracking-wide">
          {theme === "dark" ? "Light" : "Dark"}
        </span>
      </button>
    </div>
  );
}

interface ItemProps { tab: TabDef; active: boolean; onClick: () => void; }

function ActivityItem({ tab, active, onClick }: ItemProps) {
  const { Icon, label, tip } = tab;
  return (
    <button
      type="button"
      onClick={onClick}
      title={tip}
      className={cn(
        "relative h-14 mx-1 flex flex-col items-center justify-center gap-1",
        "rounded-lg group transition-colors",
        active
          ? "text-primary bg-primary/8"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/40"
      )}
    >
      {/* Left-rail accent indicator (animates with layoutId) */}
      {active && (
        <motion.span
          layoutId="active-rail"
          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-primary"
          transition={{ type: "spring", stiffness: 380, damping: 32 }}
        />
      )}
      <Icon className="w-[18px] h-[18px]" strokeWidth={1.75} />
      <span className="text-[9px] font-medium tracking-wide">
        {label}
      </span>
    </button>
  );
}
