import { TopBar }      from "@/components/TopBar";
import { ActivityBar } from "@/components/ActivityBar";
import { Inspector }   from "@/components/Inspector";
import { Viewport }    from "@/components/Viewport";
import { StatusBar }   from "@/components/StatusBar";

/**
 * App shell:
 *
 *   ┌──────────────────────────────────────────────┐
 *   │ TopBar (44 px · drag region)                 │
 *   ├──┬───────┬─────────────────────────────────┤
 *   │AB│Inspec │  Three.js viewport (fills)      │
 *   ├──┴───────┴─────────────────────────────────┤
 *   │ StatusBar (28 px)                           │
 *   └──────────────────────────────────────────────┘
 */
export default function App() {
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
