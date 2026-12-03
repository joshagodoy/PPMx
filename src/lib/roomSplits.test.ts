import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import area from '@turf/area';
import { centroidsHitByCut, splitRoom, type RoomFeature } from './roomSplits';

const rooms = JSON.parse(readFileSync('static/data/pompeii_rooms_v3.geojson', 'utf8'))
  .features as RoomFeature[];
const room = rooms.find(
  (f) => (f.properties as { splittable?: boolean }).splittable && f.geometry.type === 'Polygon'
)!;

// A line through the room's bounding-box centre, extended well past its walls
function crossingLine(r: RoomFeature, vertical: boolean) {
  const ring = (r.geometry.coordinates as number[][][])[0];
  const xs = ring.map((p) => p[0]),
    ys = ring.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
  return vertical
    ? [
        [cx, y0 - 0.001],
        [cx, y1 + 0.001]
      ]
    : [
        [x0 - 0.001, cy],
        [x1 + 0.001, cy]
      ];
}

describe('splitRoom', () => {
  it('returns the whole room with no cuts', () => {
    expect(splitRoom(room, [])).toHaveLength(1);
  });

  it('splits a large room along crossing cuts, preserving area', () => {
    const one = splitRoom(room, [crossingLine(room, true)]);
    expect(one.length).toBeGreaterThanOrEqual(2);
    const two = splitRoom(room, [crossingLine(room, true), crossingLine(room, false)]);
    expect(two.length).toBeGreaterThan(one.length);
    const total = two.reduce((s, p) => s + area(p), 0);
    expect(total / area(room)).toBeGreaterThan(0.9);
    expect(two.every((p) => p.properties.node_id === room.properties.node_id)).toBe(true);
  });

  it('tracks P-LOD centroids: blocks cuts through them, counts them per piece', () => {
    const twoRoom = rooms.find((f) => f.properties.plod_centroids?.length === 2)!;
    const [[ax, ay], [bx, by]] = twoRoom.properties.plod_centroids!;
    expect(splitRoom(twoRoom, [])[0].properties.centroids).toBe(2);

    // through a centroid: blocked
    expect(
      centroidsHitByCut(twoRoom, [
        [ax - 0.001, ay],
        [ax + 0.001, ay]
      ])
    ).toHaveLength(1);

    // perpendicular bisector of the two centroids: allowed, and separates them
    const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
    const [dx, dy] = [-(by - ay), bx - ax].map((v) => v * 1000);
    const bisector = [
      [mx - dx, my - dy],
      [mx + dx, my + dy]
    ];
    expect(centroidsHitByCut(twoRoom, bisector)).toHaveLength(0);
    const counts = splitRoom(twoRoom, [bisector]).map((p) => p.properties.centroids);
    expect(Math.max(...counts)).toBe(1);
    expect(counts.reduce((s, n) => s + n, 0)).toBe(2);
  });

  it('does not split on a line that stays inside the room', () => {
    const [a, b] = crossingLine(room, true);
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const short = [mid, [mid[0], mid[1] + 0.000005]];
    expect(splitRoom(room, [short])).toHaveLength(1);
  });
});
