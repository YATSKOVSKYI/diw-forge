import type { PrinterProfile } from "./types";

export type Position = [number | null, number | null, number | null];
export interface PrintMove {
  line: number;
  from: Position;
  to: Position;
  feed: number;
  extrusion: boolean;
  layer: number;
  /** `; feature …` tag in force (infill, skirt, …); "" before the first tag. */
  feature: string;
  /** Straight-line length of the move, mm (0 when a coordinate is unknown). */
  length: number;
  /** Time at the programmed feed, s (no acceleration). */
  duration: number;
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
  let e = 0, feed = 0, layer = 0, feedOn = false, home = false, feature = "";
  lines.forEach((raw, line) => {
    const tag = raw.match(/^; layer (\d+)/);
    if (tag) layer = Number(tag[1]);
    const feat = raw.match(/^; feature (\S+)/);
    if (feat) feature = feat[1];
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
    const known = to.every((v, i) => v !== null && position[i] !== null);
    const length = known ? Math.hypot(to[0]! - position[0]!, to[1]! - position[1]!, to[2]! - position[2]!) : 0;
    const duration = feed > 0 ? (length / feed) * 60 : 0;
    moves.push({ line, from: [...position], to, feed, extrusion, layer, feature, length, duration });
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

export interface PrintSummary {
  layers: number[];
  printLength: number;
  travelLength: number;
  /** Seconds at the programmed feeds, acceleration ignored. */
  time: number;
  /** Elapsed time at the end of each move, s. */
  elapsed: Float64Array;
  /** Work-frame bounds of the deposited part (skirt excluded), mm. */
  min: [number, number, number];
  max: [number, number, number];
}

/** Totals of an inspected program, for the summary and the timeline. */
export function summarizePrint(moves: PrintMove[], profile: PrinterProfile): PrintSummary {
  const layers = new Set<number>();
  let printLength = 0, travelLength = 0, t = 0;
  const elapsed = new Float64Array(moves.length);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  moves.forEach((m, i) => {
    t += m.duration; elapsed[i] = t;
    if (m.extrusion) {
      printLength += m.length; layers.add(m.layer);
      // The part's size: the skirt is printed around it, not part of it.
      if (m.feature === "skirt") return;
      for (const p of [workPosition(m.from, profile), workPosition(m.to, profile)]) {
        p.forEach((v, k) => { if (v !== null) { min[k] = Math.min(min[k], v); max[k] = Math.max(max[k], v); } });
      }
    } else travelLength += m.length;
  });
  return { layers: [...layers].sort((a, b) => a - b), printLength, travelLength, time: t, elapsed, min, max };
}
