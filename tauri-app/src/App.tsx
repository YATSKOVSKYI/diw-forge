import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TopBar }      from "@/components/TopBar";
import { ActivityBar } from "@/components/ActivityBar";
import { Inspector }   from "@/components/Inspector";
import { Viewport }    from "@/components/Viewport";
import { StatusBar }   from "@/components/StatusBar";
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
  const setLoaded = useApp((s) => s.setLoaded);
  const setTab    = useApp((s) => s.setTab);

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
        setLoaded(name, result);
        setTab("file");
      } catch (err) {
        console.error("drag-drop parse failed:", err);
      }
    });
    return () => { unlistenP.then((u) => u()); };
  }, [setLoaded, setTab]);

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden text-foreground">
      <TopBar />
      <div className="flex-1 flex min-h-0">
        <ActivityBar />
        <Inspector />
        <Viewport />
      </div>
      <StatusBar />
    </div>
  );
}
