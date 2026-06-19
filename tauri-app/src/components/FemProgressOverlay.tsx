// Full-window blurred progress modal shown while the FEM mesh/solve runs.
//
// The Rust commands run on a blocking worker and emit `fem-progress` events
// (stage + fraction).  A global listener (in App) writes them into the store;
// this overlay renders them so the app clearly shows "working…", what stage,
// and how far along — instead of looking frozen.

import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "framer-motion";
import { Loader2, Cpu, Square } from "lucide-react";
import { useApp } from "@/store";

export function FemProgressOverlay() {
  const { t } = useTranslation();
  const { active, stage, fraction } = useApp((s) => s.femProgress);
  const triggerFemCancel = useApp((s) => s.triggerFemCancel);
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);

  return (
    <AnimatePresence>
      {active && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          // Cover the whole window, blur everything behind, block interaction.
          className="fixed inset-0 z-50 flex items-center justify-center backdrop-blur-md bg-background/40"
        >
          <motion.div
            initial={{ scale: 0.96, y: 8 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.98, y: 4 }}
            transition={{ duration: 0.18 }}
            className="w-[340px] rounded-2xl border border-white/10 bg-background/80 backdrop-blur-xl shadow-2xl p-5"
          >
            <div className="flex items-center gap-2.5 mb-3">
              <Cpu className="w-4 h-4 text-primary" />
              <span className="text-[13px] font-semibold text-foreground">{t("progress.title")}</span>
              <Loader2 className="w-3.5 h-3.5 text-primary animate-spin ml-auto" />
            </div>

            {/* Progress bar */}
            <div className="h-2 rounded-full bg-muted/30 overflow-hidden">
              <motion.div
                className="h-full bg-primary rounded-full"
                animate={{ width: `${pct}%` }}
                transition={{ duration: 0.2 }}
              />
            </div>

            <div className="flex items-center justify-between mt-2">
              <span className="text-[11px] text-muted-foreground">{stage || t("progress.starting")}</span>
              <span className="text-[11px] font-mono font-semibold text-foreground/90">{pct}%</span>
            </div>

            <div className="flex items-start justify-between gap-4 mt-4">
              <p className="text-[10px] text-muted-foreground/70 leading-normal flex-1">
                {t("progress.paused_note")}
              </p>
              <button
                type="button"
                onClick={triggerFemCancel}
                className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold rounded-lg bg-destructive/15 text-destructive hover:bg-destructive/25 transition-colors border border-destructive/20 focus:outline-none shrink-0"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>{t("progress.stop")}</span>
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
