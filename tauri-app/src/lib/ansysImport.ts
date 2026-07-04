// CSV parser for ANSYS exported field data.
//
// ANSYS Electronics Desktop's "Field Calculator → Export → Grid" writes a
// non-standard file even when saved with a .csv extension:
//   line 0:  free-text preamble, e.g. `Grid Output Min: [0mm ...] Max: [...]`
//   line 1:  header, comma-separated, e.g. `X, Y, Z, Vector data "<Jx,Jy,Jz>"`
//   data:    whitespace-separated (NOT comma-separated), values in meters,
//            and `Nan Nan Nan` for every grid point OUTSIDE the solved body
// "Field Calculator → Export → Table"/rectangular-plot exports can instead
// produce clean comma-separated data with an explicit unit column, e.g.
// `X [mm], Y [mm], Z [mm], Voltage [V]`. Both are handled below by locating
// the header line by content (not assuming it's line 0), splitting data rows
// on comma-or-whitespace, and reading field values positionally after X/Y/Z.

import type { AnsysFieldDataset, AnsysFieldType } from "@/lib/types";

export function parseAnsysCsv(
  text: string,
  fileName: string,
): AnsysFieldDataset | null {
  const rawLines = text.trim().split(/\r?\n/);
  if (rawLines.length < 2) return null;

  // Locate the header row: the first line that mentions X, Y and Z as
  // distinct tokens (handles both the "Grid" preamble+header and plain CSV).
  let headerIdx = rawLines.findIndex(
    (l) => /\bx\b/i.test(l) && /\by\b/i.test(l) && /\bz\b/i.test(l),
  );
  if (headerIdx < 0) headerIdx = 0;

  const headerLine = rawLines[headerIdx].toLowerCase();

  const hasUnitAnnotation = /\[\s*mm\s*\]/.test(headerLine) || /\[\s*cm\s*\]/.test(headerLine) || /\[\s*m\s*\]/.test(headerLine);
  // AEDT's "Grid" export carries no unit suffix on X/Y/Z and always writes
  // coordinates in meters; scale to mm to match the rest of the app.
  const unitScale = hasUnitAnnotation ? (/\[\s*m\s*\]/.test(headerLine) ? 1000 : 1) : 1000;

  const hasVectors =
    /\bjx\b/.test(headerLine) && /\bjy\b/.test(headerLine) && /\bjz\b/.test(headerLine) ||
    headerLine.includes("vector data");

  let fieldType: AnsysFieldType;
  if (headerLine.includes("voltage") || headerLine.includes("potential")) {
    fieldType = "voltage";
  } else if (headerLine.includes("current_magnitude") || headerLine.includes("j_mag") || headerLine.includes("j_total") || headerLine.includes("|j|")) {
    fieldType = "current_magnitude";
  } else if (hasVectors) {
    fieldType = "current_density";
  } else if (headerLine.includes("electric_field") || /\bex\b/.test(headerLine)) {
    fieldType = "electric_field";
  } else {
    fieldType = "voltage";
  }

  // Explicit scalar/magnitude column present alongside (or instead of) a
  // vector — only meaningful for the clean comma-separated export variant.
  const headerTokens = rawLines[headerIdx].toLowerCase().split(",").map((h) => h.trim());
  const explicitScalarIdx = headerTokens.findIndex((h) =>
    h.includes("voltage") || h.includes("potential") || h === "v" || h === "v [v]" ||
    h.includes("current_magnitude") || h.includes("j_mag") || h.includes("j_total") || h === "|j|",
  );

  const dataLines = rawLines.slice(headerIdx + 1).filter((l) => l.trim().length > 0);
  if (dataLines.length === 0) return null;

  // AEDT's "Grid" export covers the whole bounding box and writes `Nan` for
  // every grid point OUTSIDE the solved body (air / non-conductive region) —
  // typically the vast majority of rows.  Those rows are not data: keeping
  // them (as zeros) buries the real structure in a fog of fake null points
  // and breaks density sampling, ranges and streamline seeding.  Skip them.
  const nodesArr: number[] = [];
  const scalarsArr: number[] = [];
  const vectorsArr: number[] = [];

  let sMin = Infinity, sMax = -Infinity;
  const bMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (const line of dataLines) {
    // Split on comma OR runs of whitespace — covers both delimiter styles.
    const cols = line.trim().split(/[,\s]+/);
    if (cols.length < 3) continue;

    const x = parseFloat(cols[0]) * unitScale;
    const y = parseFloat(cols[1]) * unitScale;
    const z = parseFloat(cols[2]) * unitScale;
    if (isNaN(x) || isNaN(y) || isNaN(z)) continue;

    let jx = 0, jy = 0, jz = 0;
    if (hasVectors && cols.length >= 6) {
      jx = parseFloat(cols[3]);
      jy = parseFloat(cols[4]);
      jz = parseFloat(cols[5]);
      // Outside-the-body grid point → no field solution here; drop the node.
      if (isNaN(jx) || isNaN(jy) || isNaN(jz)) continue;
    }

    let s: number;
    if (explicitScalarIdx >= 0 && explicitScalarIdx < cols.length) {
      s = parseFloat(cols[explicitScalarIdx]);
      if (isNaN(s)) continue;
    } else if (hasVectors) {
      s = Math.sqrt(jx * jx + jy * jy + jz * jz);
    } else {
      s = cols.length > 3 ? parseFloat(cols[3]) : NaN;
      if (isNaN(s)) continue;
    }

    nodesArr.push(x, y, z);
    scalarsArr.push(s);
    if (hasVectors) vectorsArr.push(jx, jy, jz);

    if (x < bMin[0]) bMin[0] = x;
    if (y < bMin[1]) bMin[1] = y;
    if (z < bMin[2]) bMin[2] = z;
    if (x > bMax[0]) bMax[0] = x;
    if (y > bMax[1]) bMax[1] = y;
    if (z > bMax[2]) bMax[2] = z;

    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }

  const n = scalarsArr.length;
  if (n === 0) return null;

  return {
    id: `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: fileName.replace(/\.[^.]+$/, ""),
    fileName,
    fieldType,
    nodeCount: n,
    bounds: { min: bMin, max: bMax },
    scalarRange: { min: sMin, max: sMax },
    hasVectors,
    nodes: Float64Array.from(nodesArr),
    scalars: Float64Array.from(scalarsArr),
    vectors: hasVectors ? Float64Array.from(vectorsArr) : null,
  };
}
