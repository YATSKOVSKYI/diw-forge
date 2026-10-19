import type { PrinterProfile } from "./types";

export type Position = [number | null, number | null, number | null];
export interface PrintMove {
  line: number;
  from: Position;
  to: Position;
  feed: number;
  extrusion: boolean;
  layer: number;
}

/** Interpreter for the deliberately small dialect emitted by print_program.rs.
 * Keeps unknown coordinates unknown, and includes pre-print travel. This is
 * separate from the geometry importer, which intentionally hides that travel.
 */
export function inspectPrintProgram(text: string) {
  const lines = text.split(/\r?\n/);
  const moves: PrintMove[] = [];
  const errors: string[] = [];
  let position: Position = [null, null, null];
  let e = 0, feed = 0, layer = 0, feedOn = false, home = false;
  lines.forEach((raw, line) => {
    const tag = raw.match(/^; layer (\d+)/);
    if (tag) layer = Number(tag[1]);
    const code = raw.split(";")[0].trim();
    if (!code) return;
    const [op, ...args] = code.split(/\s+/);
    const words = new Map(args.map(word => [word[0], Number(word.slice(1))]));
    if ([...words.values()].some(v => !Number.isFinite(v))) {
      errors.push(`L${line + 1}: non-finite argument`); return;
    }
    if (op === "G28") { home = true; position = [null, null, null]; return; }
    if (op === "G92") {
      position = position.map((v, i) => words.get("XYZ"[i]) ?? v) as Position;
      e = words.get("E") ?? e; return;
    }
    if (op === "M101") { feedOn = true; return; }
    if (op === "M103") { feedOn = false; return; }
    if (["G21", "G90", "M82", "M400", "M84"].includes(op)) return;
    if (op !== "G1") { errors.push(`L${line + 1}: unsupported command ${op}`); return; }
    feed = words.get("F") ?? feed;
    const nextE = words.get("E") ?? e;
    const extrusion = nextE > e + 1e-8;
    const to = position.map((v, i) => words.get("XYZ"[i]) ?? v) as Position;
    if (feed <= 0) errors.push(`L${line + 1}: missing or invalid speed`);
    if (extrusion && !feedOn) errors.push(`L${line + 1}: extrusion while feed is off`);
    if (!extrusion && feedOn) errors.push(`L${line + 1}: travel while feed is on`);
    if (extrusion && position.some(v => v === null)) errors.push(`L${line + 1}: unknown start of extrusion`);
    moves.push({ line, from: [...position], to, feed, extrusion, layer });
    position = to; e = nextE;
  });
  if (!moves.some(m => m.extrusion)) errors.push("No printing moves");
  return { lines, moves, errors, home };
}

export function workPosition(at: Position, profile: PrinterProfile): Position {
  return profile.axes.map((axis, i) => {
    const v = at["xyz".indexOf(axis.controller_axis)];
    if (v === null) return null;
    const reversed = (axis.motion === "bed") !== axis.invert;
    return (reversed ? profile.bed_size[i] - v : v) - profile.work_offset[i];
  }) as Position;
}
