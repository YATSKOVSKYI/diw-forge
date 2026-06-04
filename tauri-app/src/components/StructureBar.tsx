import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "framer-motion";
import {
  Plus, Copy, Trash2, FolderOpen, Save, Box, Layers as LayersIcon,
} from "lucide-react";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import {
  saveProjectAsToDisk, saveProjectToPath, openProjectFromDisk, pathStem,
} from "@/lib/project";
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
    st.setTube({ diameter: active.scaffold.filament_diameter });
    st.setLoaded(tagFor(active.scaffold), result);
  } catch (e) {
    console.error("[structures] auto-generate failed:", e);
  }
}

export function StructureBar() {
  const structures = useApp((s) => s.structures);
  const activeId   = useApp((s) => s.activeId);
  const addStructure       = useApp((s) => s.addStructure);
  const duplicateStructure = useApp((s) => s.duplicateStructure);
  const selectStructure    = useApp((s) => s.selectStructure);
  const removeStructure    = useApp((s) => s.removeStructure);
  const renameStructure    = useApp((s) => s.renameStructure);
  const reorderStructure   = useApp((s) => s.reorderStructure);
  const loadProject        = useApp((s) => s.loadProject);
  const getProject         = useApp((s) => s.getProject);
  const markProjectSaved   = useApp((s) => s.markProjectSaved);
  const setTab             = useApp((s) => s.setTab);
  const projectName        = useApp((s) => s.projectName);
  const projectPath        = useApp((s) => s.projectPath);
  const projectDirty       = useApp((s) => s.projectDirty);

  const [editingId, setEditingId]   = useState<string | null>(null);
  const [draftName, setDraftName]   = useState("");
  const [busy, setBusy]             = useState<"save" | "open" | null>(null);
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

  async function handleSave() {
    setBusy("save");
    try {
      const res = projectPath
        ? await saveProjectToPath(projectPath, getProject())
        : await saveProjectAsToDisk(getProject(), projectName);
      if (res.path) {
        const name = pathStem(res.path);
        markProjectSaved(res.path, name);
      }
      else if (res.error) console.error(res.error);
    } finally {
      setBusy(null);
    }
  }

  async function handleOpen() {
    setBusy("open");
    try {
      const res = await openProjectFromDisk();
      if (res.project) {
        loadProject(res.project);
        if (res.path) {
          const name = pathStem(res.path);
          markProjectSaved(res.path, name);
        }
        setTimeout(generateActive, 0);
      } else if (res.error) {
        console.error(res.error);
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="h-[72px] shrink-0 flex items-stretch gap-2 px-3 py-2 glass border-b border-border/50 select-none">
      {/* ── Project cluster ───────────────────────────────────────────────── */}
      <div className="flex flex-col justify-center pr-2.5 mr-0.5 border-r border-border/50 min-w-[124px]">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground/70 font-medium">
          Project
        </span>
        <span className="text-[12px] font-semibold text-foreground/90 truncate max-w-[120px]" title={projectName}>
          {projectName}{projectDirty ? " *" : ""}
        </span>
        <div className="flex items-center gap-1 mt-1">
          <ProjectBtn icon={<FolderOpen className="w-3 h-3" />} label="Open" onClick={handleOpen} busy={busy === "open"} />
          <ProjectBtn icon={<Save className="w-3 h-3" />} label="Save" onClick={handleSave} busy={busy === "save"} />
        </div>
      </div>

      {/* ── Structure cards (scrollable) ──────────────────────────────────── */}
      <div className="flex items-center gap-2 overflow-x-auto overflow-y-hidden flex-1 pr-1 thin-scroll">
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
                onDragStart={() => { dragId.current = s.id; }}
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
                onClick={() => handleSelect(s.id)}
                className={cn(
                  "group relative flex items-center gap-2 h-[54px] pl-1 pr-2 rounded-xl border cursor-pointer shrink-0",
                  "transition-colors duration-150 w-[190px] border-border/50 bg-card/40",
                  "hover:bg-card/70 hover:border-border",
                  dragOverId === s.id && dragId.current && dragId.current !== s.id
                    ? "ring-2 ring-primary/50"
                    : "",
                )}
                title={`${s.name} — click to view`}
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
                <div className="relative z-[1] flex-1 min-w-0">
                  {editingId === s.id ? (
                    <input
                      autoFocus
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      onBlur={commitRename}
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
                  <p className="text-[10px] text-muted-foreground font-mono tabular-nums truncate flex items-center gap-1 mt-0.5">
                    <span>{p.structure_length}×{p.structure_width}</span>
                    <span className="opacity-50">·</span>
                    <LayersIcon className="w-2.5 h-2.5 inline" />
                    <span>{p.layer_count}</span>
                    <span className="opacity-50">·</span>
                    <span>⌀{p.filament_diameter.toFixed(2)}</span>
                  </p>
                  {!s.parsed && (
                    <span className="text-[8.5px] text-muted-foreground/60 uppercase tracking-wide">
                      not generated
                    </span>
                  )}
                </div>

                {/* Hover actions */}
                <div className="absolute top-1 right-1 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                  <CardBtn
                    icon={<Copy className="w-3 h-3" />}
                    title="Duplicate"
                    onClick={(e) => { e.stopPropagation(); handleDuplicate(s.id); }}
                  />
                  <CardBtn
                    icon={<Trash2 className="w-3 h-3" />}
                    title="Delete"
                    danger
                    onClick={(e) => { e.stopPropagation(); removeStructure(s.id); }}
                  />
                </div>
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
          title="Add structure"
        >
          <Plus className="w-4 h-4" />
          <span className="text-[9px] font-medium">Add</span>
        </button>
      </div>
    </div>
  );
}

function ProjectBtn({
  icon, label, onClick, busy,
}: { icon: React.ReactNode; label: string; onClick: () => void; busy?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className={cn(
        "h-5 px-1.5 inline-flex items-center gap-1 rounded-md border border-border/60 bg-card/60",
        "text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60",
        "transition-colors disabled:opacity-50",
      )}
    >
      {icon}
      {label}
    </button>
  );
}

function CardBtn({
  icon, title, onClick, danger,
}: {
  icon: React.ReactNode;
  title: string;
  onClick: (e: React.MouseEvent) => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        "w-5 h-5 rounded-md flex items-center justify-center bg-background/80 border border-border/50",
        "transition-colors",
        danger
          ? "text-muted-foreground hover:text-destructive hover:border-destructive/40"
          : "text-muted-foreground hover:text-foreground hover:border-border",
      )}
    >
      {icon}
    </button>
  );
}
