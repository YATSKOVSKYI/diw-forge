import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "framer-motion";
import {
  Plus, Copy, Trash2, Box, Layers as LayersIcon, Edit2, AlertTriangle, MoreVertical,
} from "lucide-react";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { rememberGenerated } from "@/lib/generatedParams";
import { type ParseResult, type PShapeScaffoldParams } from "@/lib/types";
import { cn } from "@/lib/utils";

function tagFor(p: PShapeScaffoldParams): string {
  return `Scaffold ${p.structure_length}×${p.structure_width} mm`;
}

/** Generate geometry for the active structure if it has none yet (lazy). */
async function generateActive() {
  if (!isTauri()) return;
  const st = useApp.getState();
  const active = st.structures.find((s) => s.id === st.activeId);
  if (!active || active.parsed) return;
  try {
    const result = await invoke<ParseResult>("generate_scaffold", {
      params: active.scaffold,
    });
    // The user may have switched away while we were generating.
    if (useApp.getState().activeId !== active.id) return;
    rememberGenerated(result, active.scaffold);
    st.setTube({ diameter: active.scaffold.filament_diameter });
    st.setLoaded(tagFor(active.scaffold), result);
  } catch (e) {
    console.error("[structures] auto-generate failed:", e);
  }
}

export function StructureBar() {
  const { t } = useTranslation();
  const structures = useApp((s) => s.structures);
  const activeId   = useApp((s) => s.activeId);
  const addStructure       = useApp((s) => s.addStructure);
  const duplicateStructure = useApp((s) => s.duplicateStructure);
  const selectStructure    = useApp((s) => s.selectStructure);
  const removeStructure    = useApp((s) => s.removeStructure);
  const renameStructure    = useApp((s) => s.renameStructure);
  const reorderStructure   = useApp((s) => s.reorderStructure);
  const setTab             = useApp((s) => s.setTab);
  const projectName        = useApp((s) => s.projectName);
  const projectDirty       = useApp((s) => s.projectDirty);

  const [editingId, setEditingId]   = useState<string | null>(null);
  const [draftName, setDraftName]   = useState("");
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  const dragId = useRef<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const active = structures.find((s) => s.id === activeId);

  // ── Lazy thumbnail capture ─────────────────────────────────────────────────
  // When the active structure has geometry but no preview yet, snapshot the
  // viewport once the mesh has had time to build + frame.
  useEffect(() => {
    if (!active || !active.parsed || active.thumbnail) return;
    const id = active.id;
    const timer = setTimeout(() => {
      const scene = sceneRef.get();
      if (!scene) return;
      const data = scene.captureThumbnail();
      if (data && useApp.getState().structures.some((s) => s.id === id)) {
        useApp.getState().setStructureThumbnail(id, data);
      }
    }, 1000);
    return () => clearTimeout(timer);
  }, [active?.id, active?.parsed, active?.thumbnail]);

  function handleSelect(id: string) {
    if (id === activeId) return;
    selectStructure(id);
    setTimeout(generateActive, 0);
  }

  function handleAdd() {
    addStructure();
    setTab("scaffold");
    setTimeout(generateActive, 0);
  }

  function handleDuplicate(id: string) {
    duplicateStructure(id);
    setTimeout(generateActive, 0);
  }

  function startRename(id: string, current: string) {
    setEditingId(id);
    setDraftName(current);
  }
  function commitRename() {
    if (editingId) {
      const name = draftName.trim();
      if (name) renameStructure(editingId, name);
    }
    setEditingId(null);
  }

  return (
    <div data-doc="structurebar" className="h-[80px] shrink-0 flex items-stretch gap-2 px-3 glass border-b border-border/50 select-none">
      {/* ── Project cluster ───────────────────────────────────────────────── */}
      <button
        type="button"
        onClick={() => setTab("file")}
        className="flex flex-col justify-center pr-2.5 mr-0.5 border-r border-border/50 min-w-[124px] text-left hover:bg-card/20 rounded-lg my-2 pl-1 transition-colors"
        title={t("structure.open_project_tip")}
      >
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground/70 font-medium">
          {t("structure.project")}
        </span>
        <span className="text-[12px] font-semibold text-foreground/90 truncate max-w-[120px]" title={projectName}>
          {projectName}{projectDirty ? " *" : ""}
        </span>
        <span className={cn(
          "text-[10px] mt-0.5 font-medium",
          projectDirty ? "text-warning" : "text-success",
        )}>
          {projectDirty ? t("structure.unsaved") : t("structure.saved")}
        </span>
      </button>

      {/* ── Structure cards (scrollable) ──────────────────────────────────── */}
      {/* pl-1 / pr-1: the active card's ring is drawn 2 px outside the card,
          and this scroller would clip it at its edges. */}
      <div className="flex items-center gap-2 overflow-x-auto overflow-y-hidden flex-1 py-2 pl-1 pr-1 thin-scroll">
        <AnimatePresence initial={false}>
          {structures.map((s, i) => {
            const isActive = s.id === activeId;
            const p = s.scaffold;
            return (
              <motion.div
                key={s.id}
                layout
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.9 }}
                whileTap={{ scale: 0.96 }}
                transition={{ type: "spring", stiffness: 480, damping: 32 }}
                style={{ willChange: "transform" }}
                draggable={editingId !== s.id}
                onDragStart={(e) => {
                  const target = e.target as HTMLElement;
                  if (target.closest("button")) {
                    e.preventDefault();
                    return;
                  }
                  dragId.current = s.id;
                }}
                onDragOver={(e) => { e.preventDefault(); setDragOverId(s.id); }}
                onDragLeave={() => setDragOverId((d) => (d === s.id ? null : d))}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragId.current && dragId.current !== s.id) {
                    reorderStructure(dragId.current, s.id);
                  }
                  dragId.current = null;
                  setDragOverId(null);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setMenuAnchorRect(rect);
                  setMenuOpenId(s.id);
                }}
                onClick={() => handleSelect(s.id)}
                className={cn(
                  "group relative flex items-center gap-2 h-[54px] pl-1 pr-2 rounded-xl border cursor-pointer shrink-0",
                  "transition-colors duration-150 w-[224px] border-border/50 bg-card/40",
                  "hover:bg-card/70 hover:border-border",
                  dragOverId === s.id && dragId.current && dragId.current !== s.id
                    ? "ring-2 ring-primary/50"
                    : "",
                )}
                title={t("structure.click_to_view", { name: s.name })}
              >
                {/* Shared-layout active highlight — instantly "flies" to the
                    clicked card (GPU-composited transform), giving immediate
                    click feedback even before the viewport mesh swaps. */}
                {isActive && (
                  <motion.div
                    layoutId="activeStructureHighlight"
                    className="absolute inset-0 rounded-xl ring-2 ring-primary bg-primary/12 shadow-sm shadow-primary/15 pointer-events-none"
                    transition={{ type: "spring", stiffness: 650, damping: 40 }}
                    style={{ willChange: "transform" }}
                  />
                )}
                {/* Thumbnail with rank badge inside its top-left corner */}
                <div className="relative z-[1] w-[64px] h-[40px] rounded-lg overflow-hidden bg-background/60 border border-border/40 shrink-0 flex items-center justify-center">
                  {s.thumbnail ? (
                    <img src={s.thumbnail} alt={s.name} className="w-full h-full object-cover" draggable={false} />
                  ) : (
                    <Box className="w-4 h-4 text-muted-foreground/40" />
                  )}
                  <span className={cn(
                    "absolute top-0.5 left-0.5 min-w-[14px] h-[14px] px-1 rounded-md text-[9px] font-bold leading-none",
                    "flex items-center justify-center backdrop-blur-sm ring-1",
                    isActive
                      ? "bg-primary/90 text-primary-foreground ring-primary/40"
                      : "bg-black/45 text-white ring-white/15",
                  )}>
                    {i + 1}
                  </span>
                </div>

                {/* Name + params */}
                <div className="relative z-[1] flex-1 min-w-0 pr-1 flex flex-col justify-center">
                  {editingId === s.id ? (
                    <input
                      autoFocus
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      onBlur={commitRename}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRename();
                        if (e.key === "Escape") setEditingId(null);
                      }}
                      className="w-full h-5 px-1 text-[12px] font-semibold bg-background border border-primary/50 rounded text-foreground focus:outline-none"
                    />
                  ) : (
                    <p
                      className="text-[12px] font-semibold text-foreground/90 truncate leading-tight"
                      onDoubleClick={(e) => { e.stopPropagation(); startRename(s.id, s.name); }}
                    >
                      {s.name}
                    </p>
                  )}
                  <p className="text-[10px] text-muted-foreground font-mono tabular-nums truncate flex items-center gap-0.5 mt-0.5">
                    <span>{p.structure_length}×{p.structure_width}</span>
                    <span className="opacity-50">·</span>
                    <LayersIcon className="w-2.5 h-2.5 inline" />
                    <span>{p.layer_count}</span>
                    <span className="opacity-50">·</span>
                    <span>⌀{p.filament_diameter.toFixed(2)}</span>
                  </p>
                  {!s.parsed && (
                    <span className="block text-[9px] leading-tight text-muted-foreground/70 uppercase tracking-wide whitespace-nowrap truncate">
                      {t("structure.not_generated")}
                    </span>
                  )}
                </div>

                {/* Menu trigger button */}
                <button
                  type="button"
                  title={t("structure.actions")}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (menuOpenId === s.id) {
                      setMenuOpenId(null);
                      setMenuAnchorRect(null);
                    } else {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setMenuAnchorRect(rect);
                      setMenuOpenId(s.id);
                    }
                  }}
                  className={cn(
                    "absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-md flex items-center justify-center",
                    "text-muted-foreground hover:text-foreground hover:bg-accent/40 border border-transparent hover:border-border/50",
                    "opacity-0 group-hover:opacity-100 transition-opacity z-10",
                    menuOpenId === s.id ? "opacity-100 bg-accent/40 border-border/50" : ""
                  )}
                >
                  <MoreVertical className="w-3.5 h-3.5" />
                </button>
              </motion.div>
            );
          })}
        </AnimatePresence>

        {/* Add */}
        <button
          type="button"
          onClick={handleAdd}
          className={cn(
            "shrink-0 w-[54px] h-[54px] rounded-xl border border-dashed border-border/60",
            "flex flex-col items-center justify-center gap-0.5",
            "text-muted-foreground hover:text-primary hover:border-primary/50 hover:bg-primary/5",
            "transition-colors",
          )}
          title={t("structure.add_tip")}
        >
          <Plus className="w-4 h-4" />
          <span className="text-[9px] font-medium">{t("structure.add")}</span>
        </button>
      </div>

      {/* ── Actions Dropdown Menu (fixed overlay via Portal) ─────────────── */}
      {createPortal(
        <AnimatePresence>
          {menuOpenId && menuAnchorRect && (
            <>
              {/* Click-away backdrop */}
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-30"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpenId(null);
                  setMenuAnchorRect(null);
                }}
              />
              {/* Dropdown Box */}
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: -4 }}
                transition={{ duration: 0.12 }}
                style={{
                  position: "fixed",
                  left: `${menuAnchorRect.right - 130}px`,
                  top: `${menuAnchorRect.bottom + 4}px`,
                }}
                className="w-[130px] rounded-xl border border-border bg-background/95 backdrop-blur-xl shadow-xl py-1 z-40 flex flex-col gap-0.5 select-none"
              >
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const id = menuOpenId;
                    setMenuOpenId(null);
                    setMenuAnchorRect(null);
                    const stName = structures.find((st) => st.id === id)?.name ?? "";
                    startRename(id, stName);
                  }}
                  className="flex items-center gap-2 px-3 py-1.5 text-[11px] font-medium text-foreground hover:bg-accent/50 text-left transition-colors"
                >
                  <Edit2 className="w-3 h-3 text-muted-foreground" />
                  <span>{t("structure.rename")}</span>
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const id = menuOpenId;
                    setMenuOpenId(null);
                    setMenuAnchorRect(null);
                    handleDuplicate(id);
                  }}
                  className="flex items-center gap-2 px-3 py-1.5 text-[11px] font-medium text-foreground hover:bg-accent/50 text-left transition-colors"
                >
                  <Copy className="w-3 h-3 text-muted-foreground" />
                  <span>{t("structure.duplicate")}</span>
                </button>
                <div className="h-[1px] bg-border/40 my-0.5" />
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const id = menuOpenId;
                    setMenuOpenId(null);
                    setMenuAnchorRect(null);
                    setDeleteConfirmId(id);
                  }}
                  className="flex items-center gap-2 px-3 py-1.5 text-[11px] font-semibold text-destructive hover:bg-destructive/10 text-left transition-colors"
                >
                  <Trash2 className="w-3 h-3 text-destructive" />
                  <span>{t("structure.delete")}</span>
                </button>
              </motion.div>
            </>
          )}
        </AnimatePresence>,
        document.body
      )}

      {/* ── Delete Confirmation Modal (fixed overlay via Portal) ─────────── */}
      {createPortal(
        <AnimatePresence>
          {deleteConfirmId && (
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
              {/* Backdrop */}
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setDeleteConfirmId(null)}
                className="absolute inset-0 bg-black/60 backdrop-blur-[6px]"
              />
              
              {/* Modal Box */}
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 16 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 16 }}
                transition={{ type: "spring", stiffness: 350, damping: 28 }}
                className="relative w-full max-w-[400px] rounded-2xl border border-white/10 dark:border-white/5 bg-background/70 backdrop-blur-xl p-6 shadow-2xl flex flex-col gap-4 text-foreground z-10"
              >
                <div className="flex items-start gap-4">
                  <div className="w-10 h-10 rounded-full bg-destructive/10 dark:bg-destructive/20 flex items-center justify-center text-destructive shrink-0">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-[16px] font-semibold tracking-tight text-foreground">
                      {t("structure.delete_title")}
                    </h3>
                    <p className="text-[13px] text-muted-foreground mt-1.5 leading-relaxed">
                      {t("structure.delete_confirm", { name: structures.find(s => s.id === deleteConfirmId)?.name })}
                    </p>
                  </div>
                </div>
                
                <div className="flex items-center justify-end gap-2.5 mt-2">
                  <button
                    type="button"
                    onClick={() => setDeleteConfirmId(null)}
                    className="px-4 py-2 text-[12px] font-semibold rounded-xl border border-border/80 bg-card/40 hover:bg-accent/60 transition-colors text-muted-foreground hover:text-foreground"
                  >
                    {t("structure.cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (deleteConfirmId) {
                        removeStructure(deleteConfirmId);
                        setDeleteConfirmId(null);
                      }
                    }}
                    className="px-4 py-2 text-[12px] font-semibold rounded-xl bg-destructive hover:bg-destructive/90 active:scale-98 transition-all text-destructive-foreground shadow-sm shadow-destructive/25"
                  >
                    {t("structure.delete")}
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </div>
  );
}

