import { type ParseResult, type Segment, type TransformState } from "./types";

type Vec3 = [number, number, number];

export function applyTransformToParseResult(
  parsed: ParseResult,
  transform: TransformState,
): ParseResult {
  const center = parsed.center;
  const rx = degToRad(transform.rx);
  const ry = degToRad(transform.ry);
  const rz = degToRad(transform.rz);

  const rotatedSegments = parsed.segments.map((segment) => ({
    ...segment,
    start: rotatePoint(segment.start, center, rx, ry, rz),
    end: rotatePoint(segment.end, center, rx, ry, rz),
  }));

  const rotatedBounds = measureBounds(rotatedSegments);
  const tx = transform.xy === "center"
    ? -(rotatedBounds.min[0] + rotatedBounds.max[0]) * 0.5
    : transform.xy === "corner"
      ? -rotatedBounds.min[0]
      : 0;
  const ty = transform.xy === "center"
    ? -(rotatedBounds.min[1] + rotatedBounds.max[1]) * 0.5
    : transform.xy === "corner"
      ? -rotatedBounds.min[1]
      : 0;
  const tz = transform.place_on_bed ? -rotatedBounds.min[2] : 0;
  const offset: Vec3 = [tx, ty, tz];

  const segments = rotatedSegments.map((segment) => ({
    ...segment,
    start: translatePoint(segment.start, offset),
    end: translatePoint(segment.end, offset),
  }));
  const bounds = measureBounds(segments);

  return {
    ...parsed,
    segments,
    bounds_min: bounds.min,
    bounds_max: bounds.max,
    center: [
      (bounds.min[0] + bounds.max[0]) * 0.5,
      (bounds.min[1] + bounds.max[1]) * 0.5,
      (bounds.min[2] + bounds.max[2]) * 0.5,
    ],
  };
}

function degToRad(deg: number) {
  return deg * Math.PI / 180;
}

function rotatePoint(point: Vec3, center: Vec3, rx: number, ry: number, rz: number): Vec3 {
  let x = point[0] - center[0];
  let y = point[1] - center[1];
  let z = point[2] - center[2];

  let c = Math.cos(rx), s = Math.sin(rx);
  [y, z] = [y * c - z * s, y * s + z * c];

  c = Math.cos(ry); s = Math.sin(ry);
  [x, z] = [x * c + z * s, -x * s + z * c];

  c = Math.cos(rz); s = Math.sin(rz);
  [x, y] = [x * c - y * s, x * s + y * c];

  return [x + center[0], y + center[1], z + center[2]];
}

function translatePoint(point: Vec3, offset: Vec3): Vec3 {
  return [point[0] + offset[0], point[1] + offset[1], point[2] + offset[2]];
}

function measureBounds(segments: Segment[]): { min: Vec3; max: Vec3 } {
  let bounds = measureBoundsFor(segments, true);
  if (!bounds) bounds = measureBoundsFor(segments, false);
  return bounds ?? { min: [0, 0, 0], max: [0, 0, 0] };
}

function measureBoundsFor(
  segments: Segment[],
  extrusionOnly: boolean,
): { min: Vec3; max: Vec3 } | null {
  const min: Vec3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max: Vec3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let found = false;

  for (const segment of segments) {
    if (extrusionOnly && !segment.is_extrusion) continue;
    for (const point of [segment.start, segment.end]) {
      found = true;
      for (let i = 0; i < 3; i += 1) {
        min[i] = Math.min(min[i], point[i]);
        max[i] = Math.max(max[i], point[i]);
      }
    }
  }

  return found ? { min, max } : null;
}

export function rebuildAndSortParseResult(
  parsed: ParseResult,
  transform: TransformState,
): ParseResult {
  // 1. Get the transformed segments
  const transformed = applyTransformToParseResult(parsed, transform);
  
  // 2. Group segments by their original layer index
  const groups = new Map<number, Segment[]>();
  for (const seg of transformed.segments) {
    const l = seg.layer;
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l)!.push(seg);
  }

  // 3. For each group, calculate the average Z height of its segments
  const layerInfos = Array.from(groups.entries()).map(([layerId, segs]) => {
    let sumZ = 0;
    let count = 0;
    for (const seg of segs) {
      sumZ += seg.start[2] + seg.end[2];
      count += 2;
    }
    const avgZ = count > 0 ? (sumZ / count) : 0;
    return { layerId, segs, avgZ };
  });

  // 4. Sort the layers by their average Z height in ascending order (bottom-up)
  layerInfos.sort((a, b) => a.avgZ - b.avgZ);

  // 5. Re-assemble segments and re-index the layers
  const rebuiltSegments: Segment[] = [];
  layerInfos.forEach((info, newLayerIndex) => {
    for (const seg of info.segs) {
      rebuiltSegments.push({
        ...seg,
        layer: newLayerIndex,
      });
    }
  });

  return {
    ...transformed,
    segments: rebuiltSegments,
    layer_count: layerInfos.length,
  };
}
