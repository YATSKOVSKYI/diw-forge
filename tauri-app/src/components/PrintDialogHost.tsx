// The one "Prepare G-code" dialog. The Build and Export tabs both open it, so
// both write the same file: the generated model as placed on the bed, printed
// with the structure's print settings (speeds, skirt, extrusion, feed).

import { useMemo } from "react";
import { PrintPreparation } from "@/components/PrintPreparation";
import { selectModelScaffold, useApp } from "@/store";
import { rebuildAndSortParseResult } from "@/lib/transform";
import { structureSource } from "@/lib/structureMetrics";

export function PrintDialogHost() {
  const open = useApp((s) => s.printDialogOpen);
  const setOpen = useApp((s) => s.setPrintDialogOpen);
  const parsed = useApp((s) => s.parsed);
  const transform = useApp((s) => s.transform);
  const params = useApp(selectModelScaffold);
  const imported = useApp((s) => {
    const st = s.structures.find((x) => x.id === s.activeId);
    return st ? structureSource(st) === "imported" : false;
  });
  const placed = useMemo(() => (open && parsed ? rebuildAndSortParseResult(parsed, transform) : null), [open, parsed, transform]);
  if (!open || !placed) return null;
  return <PrintPreparation params={params} parsed={placed} imported={imported} onClose={() => setOpen(false)} />;
}
