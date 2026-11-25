import { applyMat4, placementRotation, type Mat4 } from "./partFrame";
import { type ParseResult, type Segment, type TransformState } from "./types";

type Vec3 = [number, number, number];

/**
 * Bake a placement into the toolpath.
 *
 * The rotation itself comes from `partFrame` so this and the viewport can never
 * disagree about what "rz = 90" means.  The *offset*, though, is measured off
 * the rotated segments rather than off a transformed box: an exported toolpath
 * is parked by where its extrusion moves actually land, not by where a bounding
 * box says they should.
 */
export function applyTransformToParseResult(
  parsed: ParseResult,
  transform: TransformState,
): ParseResult {
  const { rotatedSegments, offset } = resolvePlacement(parsed, transform);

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

/**
 * The rotation and the offset a placement bakes into a toolpath.  The offset is
 * measured off the rotated extrusion moves (see above), so it is only known
 * once the segments have been turned.
 */
function resolvePlacement(parsed: ParseResult, transform: TransformState) {
  const center = parsed.center;
  const rotation = placementRotation(transform);

  const rotatedSegments = parsed.segments.map((segment) => ({
    ...segment,
    start: rotatePoint(segment.start, center, rotation),
    end: rotatePoint(segment.end, center, rotation),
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
  return { center, rotation, rotatedSegments, offset };
}

/**
 * Where a placement puts a point of the part — the very map
 * {@link applyTransformToParseResult} applies to the toolpath.
 *
 * Anything that has to be told where the *part* ended up (the kernel's trim
 * planes and electrode plates are anchored to the part's envelope box, not to
 * its centre lines) sends the box through this rather than guessing: a
 * corner placement parks the outermost **centre line** at the origin, so the
 * envelope of a part built flush to its box lands half a filament below it.
 */
export function toolpathPlacement(
  parsed: ParseResult,
  transform: TransformState,
): (point: Vec3) => Vec3 {
  const { center, rotation, offset } = resolvePlacement(parsed, transform);
  return (point) => translatePoint(rotatePoint(point, center, rotation), offset);
}

function rotatePoint(point: Vec3, center: Vec3, rotation: Mat4): Vec3 {
  const local: Vec3 = [
    point[0] - center[0],
    point[1] - center[1],
    point[2] - center[2],
  ];
  const turned = applyMat4(rotation, local);
  return [turned[0] + center[0], turned[1] + center[1], turned[2] + center[2]];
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
