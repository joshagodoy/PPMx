// User-drawn segmentation of the large (splittable) rooms on the segmented map. These rooms show the
// pipeline's original quarters unless the user chooses to customize one.
// Cuts are stored per browser in localStorage: { [node_id]: cut lines as [lng, lat][] }.
// Each splittable room carries the P-LOD room centroids inside it (see export_web.py): a cut may not
// pass through one, and the goal is one centroid per piece.
import type { Feature, MultiPolygon, Polygon, Position } from 'geojson';
import buffer from '@turf/buffer';
import difference from '@turf/difference';
import area from '@turf/area';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import pointToLineDistance from '@turf/point-to-line-distance';
import { featureCollection, lineString, polygon } from '@turf/helpers';

export type RoomCuts = Record<number, Position[][]>;
/** [lon, lat, P-LOD room name] */
export type Centroid = [number, number, string];
export type RoomFeature = Feature<
  Polygon | MultiPolygon,
  { node_id: number; parent_room_id: number; area_m2?: number; plod_centroids?: Centroid[] }
>;
export type PieceProps = { node_id: number; piece: number; area_m2: number; centroids: number };

const STORAGE_KEY = 'ppm-room-splits-v1';
const CUT_HALF_WIDTH_M = 0.15; // each cut becomes a 30 cm wall between the new pieces
const CENTROID_CLEARANCE_M = 0.5; // how close a cut may come to a centroid
const MIN_PIECE_M2 = 0.5; // drop slivers left where a cut grazes a wall

export function loadCuts(): RoomCuts {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
  } catch {
    return {};
  }
}

/** A room with an entry (even an empty one: the whole room, not yet cut) uses the user's own segmentation;
 * a room without one keeps the original pipeline segmentation. */
export function saveCuts(cuts: RoomCuts) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cuts));
}

/** The room's P-LOD centroids that a cut along `line` would pass through or too close to. */
export function centroidsHitByCut(room: RoomFeature, line: Position[]): Centroid[] {
  const cut = lineString(line);
  return (room.properties.plod_centroids ?? []).filter(
    ([lon, lat]) => pointToLineDistance([lon, lat], cut, { units: 'meters' }) < CENTROID_CLEARANCE_M
  );
}

/** Cut a room along each line, returning the resulting pieces with how many centroids each holds. */
export function splitRoom(room: RoomFeature, lines: Position[][]): Feature<Polygon, PieceProps>[] {
  let shape: Feature<Polygon | MultiPolygon> | null = room;
  for (const line of lines) {
    const cutter = buffer(lineString(line), CUT_HALF_WIDTH_M, { units: 'meters' });
    if (!cutter || !shape) continue;
    shape = difference(featureCollection([shape, cutter as Feature<Polygon | MultiPolygon>]));
  }
  if (!shape) return [];
  const rings =
    shape.geometry.type === 'Polygon' ? [shape.geometry.coordinates] : shape.geometry.coordinates;
  const centroids = room.properties.plod_centroids ?? [];
  return rings
    .map((coords) => polygon(coords))
    .map((p) => ({ p, a: area(p) }))
    .filter(({ a }) => a >= MIN_PIECE_M2)
    .map(({ p, a }, i) => ({
      ...p,
      properties: {
        node_id: room.properties.node_id,
        piece: i + 1,
        area_m2: Math.round(a * 10) / 10,
        centroids: centroids.filter(([lon, lat]) => booleanPointInPolygon([lon, lat], p)).length
      }
    }));
}
