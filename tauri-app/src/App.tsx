import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { message } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { FemProgressOverlay } from "@/components/FemProgressOverlay";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { saveProjectToPath, saveProjectAsToDisk, pathStem } from "@/lib/project";
import { TopBar }      from "@/components/TopBar";
import { StructureBar } from "@/components/StructureBar";
import { ActivityBar } from "@/components/ActivityBar";
import { Inspector }   from "@/components/Inspector";
import { Viewport }    from "@/components/Viewport";
import { ProjectView, ProjectEmpty } from "@/components/ProjectView";
import { FiguresView } from "@/components/FiguresView";
import { StatusBar }   from "@/components/StatusBar";
import { PrintDialogHost } from "@/components/PrintDialogHost";
import { useBuiltMeasures } from "@/lib/useBuiltMeasures";
import { useApp } from "@/store";
import { type ParseResult } from "@/lib/types";

/**
 * App shell:
 *
 *   ┌──────────────────────────────────────────────┐
 *   │ TopBar (44 px · drag region)                 │
 *   ├──┬───────┬─────────────────────────────────┤
 *   │AB│Insp.  │  Three.js viewport (fills)      │
 *   ├──┴───────┴─────────────────────────────────┤
 *   │ StatusBar (28 px)                           │
 *   └──────────────────────────────────────────────┘
 */
export default function App() {
  // Exact printed length for built structures saved without one.
  useBuiltMeasures();
  const { t } = useTranslation();
  const setLoaded = useApp((s) => s.setLoaded);
  const setTab    = useApp((s) => s.setTab);
  const tab       = useApp((s) => s.tab);
  const structureCount = useApp((s) => s.structures.length);

  // ── Drag-and-drop a .gcode file onto the window to open it ────────────────
  useEffect(() => {
    if (!isTauri()) return;

    const unlistenP = getCurrentWindow().onDragDropEvent(async (e) => {
      if (e.payload.type !== "drop") return;
      const paths = e.payload.paths.filter((p) =>
        /\.(gcode|gc|g|gco|ngc)$/i.test(p),
      );
      if (paths.length === 0) return;
      const path = paths[0];
      try {
        const result = await invoke<ParseResult>("parse_gcode_file", { path });
        const name = path.split(/[\\/]/).pop() ?? path;
        setLoaded(name, result, path);
        setTab("file");
      } catch (err) {
        console.error("drag-drop parse failed:", err);
      }
    });
    return () => { unlistenP.then((u) => u()); };
  }, [setLoaded, setTab]);

  // ── Intercept window close to prompt for unsaved changes ──────────────────
  useEffect(() => {
    if (!isTauri()) return;

    const unlistenCloseP = getCurrentWindow().onCloseRequested(async (event) => {
      const state = useApp.getState();
      if (!state.projectDirty) {
        // No unsaved changes, allow close to proceed naturally.
        return;
      }

      // Prevent the immediate close
      event.preventDefault();

      try {
        const choice = await message(
          t("dialog.save_changes_message"),
          {
            title: t("dialog.save_changes_title"),
            kind: "warning",
            buttons: {
              yes: t("dialog.save_button"),
              no: t("dialog.dont_save_button"),
              cancel: t("dialog.cancel_button"),
            },
          }
        );

        if (choice === t("dialog.save_button")) {
          const { projectPath, projectName, getProject, markProjectSaved } = useApp.getState();
          if (projectPath) {
            const res = await saveProjectToPath(projectPath, getProject());
            if (res.path) {
              markProjectSaved(res.path);
              await getCurrentWindow().destroy();
            } else if (res.error) {
              await message(t("dialog.save_error_message", { error: res.error }), {
                title: t("dialog.save_error_title"),
                kind: "error",
              });
            }
          } else {
            const res = await saveProjectAsToDisk(getProject(), projectName);
            if (res.path) {
              markProjectSaved(res.path, pathStem(res.path));
              await getCurrentWindow().destroy();
            } else if (res.error) {
              await message(t("dialog.save_error_message", { error: res.error }), {
                title: t("dialog.save_error_title"),
                kind: "error",
              });
            }
          }
        } else if (choice === t("dialog.dont_save_button")) {
          await getCurrentWindow().destroy();
        }
      } catch (err) {
        console.error("Error handling window close:", err);
      }
    });

    return () => {
      unlistenCloseP.then((unlisten) => unlisten());
    };
  }, [t]);

  // ── FEM progress events → store (drives the blurred progress overlay) ─────
  useEffect(() => {
    if (!isTauri()) return;
    const unlistenP = listen<{ stage: string; fraction: number }>("fem-progress", (e) => {
      useApp.getState().setFemProgress({
        stage: e.payload.stage,
        fraction: e.payload.fraction,
      });
    });
    return () => { unlistenP.then((u) => u()); };
  }, []);

  // ── Periodic autosave (global, tab-independent) ───────────────────────────
  // Saves the whole project — including all FEM tab settings & cached results —
  // every `autosaveMinutes`, but only when there are unsaved changes and a file
  // path is known.  Never writes on every edit; just marks the project dirty.
  const autosaveEnabled = useApp((s) => s.autosaveEnabled);
  const autosaveMinutes = useApp((s) => s.autosaveMinutes);
  useEffect(() => {
    if (!isTauri() || !autosaveEnabled) return;
    const periodMs = Math.max(1, autosaveMinutes) * 60_000;
    const id = setInterval(async () => {
      const { projectDirty, projectPath, getProject, markProjectSaved } = useApp.getState();
      if (!projectDirty || !projectPath) return;
      const res = await saveProjectToPath(projectPath, getProject());
      if (res.path) markProjectSaved(res.path);
    }, periodMs);
    return () => clearInterval(id);
  }, [autosaveEnabled, autosaveMinutes]);

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden text-foreground">
      <TopBar />
      <StructureBar />

      {/*
       * Viewport fills the full area absolutely so the Three.js canvas extends
       * UNDER the floating panels.  This is what makes backdrop-filter actually
       * blur real content — the 3D grid and scene are the glass backdrop.
       */}
      <div className="flex-1 min-h-0 relative">
        <Viewport />

        {/* Project view — full-area parameter tables, overlaid above the canvas
            but below the floating panels so the ActivityBar/Inspector stay usable. */}
        {tab === "project" && (structureCount > 0 ? <ProjectView /> : <ProjectEmpty />)}

        {/* Figures view — the composed publication figure, full-area. */}
        {tab === "figures" && <FiguresView />}

        {/* Panels float over the canvas — backdrop-filter blurs the 3D scene */}
        <div className="absolute inset-y-0 left-0 flex z-20 pointer-events-auto">
          <ActivityBar />
          {/* Keep the 3D viewport alive even if an inspector panel errors. */}
          <ErrorBoundary>
            <Inspector />
          </ErrorBoundary>
        </div>
      </div>

      <StatusBar />

      {/* Blurred FEM progress modal (mesh generation / solve) */}
      <FemProgressOverlay />

      {/* The one Prepare G-code dialog (Build and Export tabs open it). */}
      <PrintDialogHost />
    </div>
  );
}
