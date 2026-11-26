// Fill in the printed length of built structures that have none yet — a
// project saved before lengths were stored, or structures not visited since
// opening. One batched Rust call (`measure_scaffolds`) measures them on the
// same generator that builds the model, so the Project table is exact for
// every topology without generating any geometry on screen.

import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useApp } from "@/store";
import { structureSource } from "@/lib/structureMetrics";

type Measure = { path_length_mm: number } | null;

export function useBuiltMeasures() {
  const structures = useApp((s) => s.structures);
  useEffect(() => {
    if (!isTauri()) return;
    const missing = structures.filter(
      (st) => structureSource(st) === "generated" && st.built && st.builtLengthMm == null,
    );
    if (missing.length === 0) return;
    let cancelled = false;
    invoke<Measure[]>("measure_scaffolds", { params: missing.map((st) => st.built) })
      .then((res) => {
        if (cancelled) return;
        const lengths: Record<string, number> = {};
        res.forEach((m, i) => { if (m) lengths[missing[i].id] = m.path_length_mm; });
        if (Object.keys(lengths).length) useApp.getState().setBuiltLengths(lengths);
      })
      .catch((e) => console.error("[measure] built lengths failed:", e));
    return () => { cancelled = true; };
  }, [structures]);
}
