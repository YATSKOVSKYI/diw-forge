// Dev-only harness for the colour window (`colourwindow.html`).
//
// `vite.config.ts` declares no extra rollup inputs, so neither this module nor
// its page reaches a production build. It exists because the control is worth
// looking at directly: the distribution it is laid over is synthesised here in
// the shape a real one has — a narrow band holding most of the volume with a
// tail running decades below it — so the panel can be judged without loading a
// gigabyte export first.

import { useState } from "react";
import { createRoot } from "react-dom/client";
import "./i18n/config";
import "./styles.css";
import { ColourWindow } from "@/components/ColourWindow";
import type { FieldStats } from "@/lib/ansysGrid";

/** A |J|-shaped distribution: log-normal bulk plus a decade-long weak tail. */
function makeStats(bins = 64): FieldStats {
  const lo = 500;
  const hi = 40000;
  const edges: number[] = [];
  for (let i = 0; i <= bins; i++) {
    edges.push(Math.exp(Math.log(lo) + (Math.log(hi) - Math.log(lo)) * (i / bins)));
  }
  const counts = edges.slice(0, bins).map((e, i) => {
    const mid = Math.sqrt(e * edges[i + 1]);
    const z = (Math.log(mid) - Math.log(9000)) / 0.42;
    const bulk = Math.exp(-0.5 * z * z) * 12000;
    const tail = 220 * Math.exp(-(Math.log(mid) - Math.log(lo)) / 1.4);
    return Math.round(bulk + tail);
  });
  return {
    validCells: counts.reduce((a, b) => a + b, 0),
    latticeCells: 9_900_000,
    conductorVolumeMm3: 421.7,
    cellVolumeMm3: 1.25e-4,
    min: 4.94,
    max: 371000,
    mean: 9400,
    percentiles: [900, 2400, 6100, 9000, 13000, 22000, 31000, 52000],
    percentileLevels: [1, 5, 25, 50, 75, 95, 99, 99.9],
    histCounts: counts,
    histEdges: edges,
    histLog: true,
    shareByDecile: [0.01, 0.02, 0.04, 0.06, 0.08, 0.1, 0.12, 0.15, 0.19, 0.23],
    cellsAcrossFeature: 8,
    underResolved: false,
  };
}

function Harness() {
  const stats = makeStats();
  const [lo, setLo] = useState(stats.percentiles[0]);
  const [hi, setHi] = useState(stats.percentiles[6]);
  const [levels, setLevels] = useState(10);

  return (
    <div className="min-h-screen bg-background text-foreground p-6 flex gap-6 items-start">
      <div className="w-[300px] rounded-xl border border-border/40 bg-card/40 p-3 space-y-3">
        <ColourWindow
          stats={stats}
          kind={1}
          lo={lo}
          hi={hi}
          levels={levels}
          colormap="rainbow"
          reverse={false}
          onChange={(a, b) => {
            setLo(a);
            setHi(b);
          }}
        />
        <div className="flex gap-1">
          {[0, 5, 6, 8, 10].map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setLevels(n)}
              className={
                "flex-1 py-1 text-[9px] rounded-md border " +
                (levels === n ? "border-primary/60 bg-primary/15" : "border-border/40")
              }
            >
              {n === 0 ? "smooth" : n}
            </button>
          ))}
        </div>
      </div>
      <pre className="text-[11px] text-muted-foreground font-mono">
        {JSON.stringify({ lo, hi, levels }, null, 2)}
      </pre>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
