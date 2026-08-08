// Project file save / open helpers.
//
// File I/O goes through the Rust `save_project` / `open_project` commands
// (see src-tauri/src/commands.rs) so the frontend needs no broad fs scope.
// The user picks paths with the dialog plugin. Plain saves reuse the known
// project path; Save As always asks for a new path.

import { invoke, isTauri } from "@tauri-apps/api/core";
import { save, open } from "@tauri-apps/plugin-dialog";
import { applyElectrodeBindings } from "@/lib/electrodes";
import {
  SCAFFOLD_DEFAULTS,
  type ElectrodeSides,
  type ProjectFileV1,
  type PShapeScaffoldParams,
  PROJECT_FILE_EXT,
} from "@/lib/types";

const FILTERS = [{ name: "Scaffold Project", extensions: [PROJECT_FILE_EXT] }];

/** Result of a save/open attempt. `null` path means the user cancelled. */
export interface ProjectIoResult {
  path: string | null;
  error?: string;
}

async function writeProject(path: string, project: ProjectFileV1): Promise<ProjectIoResult> {
  try {
    const contents = JSON.stringify(project, null, 2);
    await invoke("save_project", { path, contents });
    return { path };
  } catch (e) {
    return { path: null, error: String(e) };
  }
}

/** Serialise and write a project to a known path. */
export async function saveProjectToPath(
  path: string,
  project: ProjectFileV1,
): Promise<ProjectIoResult> {
  if (!isTauri()) {
    return { path: null, error: "Saving requires the desktop app." };
  }
  return writeProject(path, project);
}

/** Serialise and write a project. Prompts for a path with the save dialog. */
export async function saveProjectAsToDisk(
  project: ProjectFileV1,
  suggestedName = "untitled",
): Promise<ProjectIoResult> {
  if (!isTauri()) {
    return { path: null, error: "Saving requires the desktop app." };
  }
  try {
    const path = await save({
      defaultPath: `${suggestedName}.${PROJECT_FILE_EXT}`,
      filters: FILTERS,
    });
    if (!path) return { path: null };
    return writeProject(path, project);
  } catch (e) {
    return { path: null, error: String(e) };
  }
}

/** Open a project file with the open dialog and parse it. */
export async function openProjectFromDisk(): Promise<
  ProjectIoResult & { project?: ProjectFileV1 }
> {
  if (!isTauri()) {
    return { path: null, error: "Opening requires the desktop app." };
  }
  try {
    const picked = await open({ multiple: false, filters: FILTERS });
    const path = typeof picked === "string" ? picked : null;
    if (!path) return { path: null };
    const contents = await invoke<string>("open_project", { path });
    const project = parseProject(contents);
    return { path, project };
  } catch (e) {
    return { path: null, error: String(e) };
  }
}

/**
 * Fill in parameters added after a project was saved.
 *
 * Straight defaults would be wrong for `electrode_sides`: before the plates had
 * their own placement controls they appeared only where a Y trim plane did, so a
 * file saved back then means "follow the trim side", not "both".  Deriving it
 * here keeps an old project looking the way its author left it, and keeps the
 * controls showing what the kernel will actually build.
 */
function migrateScaffold(s: PShapeScaffoldParams): PShapeScaffoldParams {
  const legacySides: ElectrodeSides =
    s.trim_side === "left" ? "min"
    : s.trim_side === "right" ? "max"
    : s.trim_side === "both" || s.trim_side === "all" || s.trim_side === undefined ? "both"
    : "none";
  return applyElectrodeBindings({
    ...SCAFFOLD_DEFAULTS,
    ...s,
    electrode_sides: s.electrode_sides ?? legacySides,
  });
}

/** Validate + migrate a raw JSON string into a `ProjectFileV1`. */
export function parseProject(text: string): ProjectFileV1 {
  const raw = JSON.parse(text) as Partial<ProjectFileV1>;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.structures)) {
    throw new Error("Not a valid scaffold project file.");
  }
  // Only v1 exists today; future versions migrate here.
  return {
    version: 1,
    app: "diw-forge",
    activeId: raw.activeId ?? raw.structures[0]?.id ?? "",
    structures: raw.structures.map((st) => ({
      ...st,
      scaffold: migrateScaffold(st.scaffold),
    })),
  };
}

/** Derive a file-name stem from a full path (for the save-as default name). */
export function pathStem(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  return base.replace(/\.[^.]+$/, "");
}
