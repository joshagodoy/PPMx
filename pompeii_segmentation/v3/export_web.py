"""Export a trimmed copy of rooms_v3_wgs84.geojson for the web map (static/data/).

Drops exterior/fragment polygons, keeps a few properties, and rounds coordinates to 7 decimals (~1 cm).
Large rooms that s4_split_rooms.py cut into quarters keep their quarters (`room_quarter`, with a `centroids`
count): the map shows these by default. Each is also exported as one merged whole room flagged `splittable`,
the base for users who choose to draw their own segmentation in the browser (see src/lib/roomSplits.ts).

Each splittable room also lists the P-LOD room centroids inside it (`plod_centroids`: [lon, lat, name]);
the map requires user cuts to keep each centroid inside a piece, and flags pieces holding more than one.

Requires shapely (pip install shapely).
Usage: python3 pompeii_segmentation/v3/export_web.py
"""

import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import shapely
from shapely.geometry import MultiPolygon, Polygon, mapping, shape
from shapely.ops import unary_union

HERE = Path(__file__).resolve().parent
SRC = HERE / 'rooms_v3_wgs84.geojson'
PLOD = HERE.parent / 'georef/plod_reference.geojson'
DST = HERE.parents[1] / 'static/data/pompeii_rooms_v3.geojson'
KEEP_CLASSES = {'room', 'street'}
KEEP_PROPS = ('node_id', 'parent_room_id', 'node_class', 'area_m2')
# Quarters were traced separately from the raster, leaving gaps of up to ~0.25 m between them.
# Close them by growing each quarter, merging, then shrinking back (mitred so corners stay square).
GAP_M = 0.3


def round_coords(c):
    if isinstance(c[0], (int, float)):
        return [round(c[0], 7), round(c[1], 7)]
    return [round_coords(x) for x in c]


src = json.loads(SRC.read_text())
LAT0 = 40.75
M_PER_DEG_LAT = 110_540
M_PER_DEG_LON = 111_320 * math.cos(math.radians(LAT0))
SCALE = (M_PER_DEG_LON, M_PER_DEG_LAT)  # local equirectangular metres; fine at the scale of one room
to_m = lambda g: shapely.transform(g, lambda xy: xy * SCALE)
to_deg = lambda g: shapely.transform(g, lambda xy: xy / SCALE)
stats = {'multipart': 0, 'area_ratio': [], 'centroids': []}


def merge_quarters(quarters):
    parts = [to_m(shape(f['geometry'])).buffer(GAP_M, join_style='mitre') for f in quarters]
    merged = unary_union(parts).buffer(-GAP_M, join_style='mitre').simplify(0.02)
    # A few rooms stay in several pieces (quarters joined only through a gap wider than GAP_M): keep them all.
    polys = [Polygon(p.exterior, [r for r in p.interiors if Polygon(r).area >= 0.5])
             for p in getattr(merged, 'geoms', [merged]) if p.area >= 0.5]
    stats['multipart'] += len(polys) > 1
    merged = polys[0] if len(polys) == 1 else MultiPolygon(polys)
    stats['area_ratio'].append(merged.area / sum(to_m(shape(f['geometry'])).area for f in quarters))
    return mapping(to_deg(merged))


def plod_room_centroids():
    """Centroid of every P-LOD room; the point-on-surface stands in when a concave room's centroid falls outside it."""
    out = []
    for f in json.loads(PLOD.read_text())['features']:
        p = f['properties']
        if p.get('scope') != 'room':
            continue
        g = shapely.force_2d(shape(f['geometry']))
        c = g.centroid if g.contains(g.centroid) else g.point_on_surface()
        out.append((c, p['name']))
    return out


centroids = plod_room_centroids()
centroid_tree = shapely.STRtree([c for c, _ in centroids])
features = []
quarters_by_room = defaultdict(list)
for f in src['features']:
    p = f['properties']
    if p['node_class'] == 'room_quarter':
        quarters_by_room[p['parent_room_id']].append(f)
    elif p['node_class'] in KEEP_CLASSES:
        features.append({
            'type': 'Feature',
            'properties': {k: p[k] for k in KEEP_PROPS},
            'geometry': {'type': f['geometry']['type'], 'coordinates': round_coords(f['geometry']['coordinates'])},
        })

for room_id, quarters in quarters_by_room.items():
    # The original quarters are what the map shows by default...
    for q in quarters:
        p = q['properties']
        features.append({
            'type': 'Feature',
            'properties': {
                **{k: p[k] for k in KEEP_PROPS},
                'centroids': len(centroid_tree.query(shape(q['geometry']), predicate='contains')),
            },
            'geometry': {'type': q['geometry']['type'], 'coordinates': round_coords(q['geometry']['coordinates'])},
        })
    # ...and the whole room is the base a user's own cuts are applied to, if they choose to customize it.
    geom = merge_quarters(quarters)
    inside = centroid_tree.query(shape(geom), predicate='contains')
    stats['centroids'].append(len(inside))
    features.append({
        'type': 'Feature',
        'properties': {
            'node_id': min(q['properties']['node_id'] for q in quarters),
            'parent_room_id': room_id,
            'node_class': 'room',
            'area_m2': round(sum(q['properties']['area_m2'] for q in quarters), 2),
            'splittable': True,
            'plod_centroids': [
                [round(centroids[i][0].x, 7), round(centroids[i][0].y, 7), centroids[i][1]] for i in sorted(inside)
            ],
        },
        'geometry': {'type': geom['type'], 'coordinates': round_coords(geom['coordinates'])},
    })

DST.parent.mkdir(parents=True, exist_ok=True)
DST.write_text(json.dumps({'type': 'FeatureCollection', 'features': features}, separators=(',', ':')))
r = sorted(stats['area_ratio'])
print(f'{len(features)} features ({len(quarters_by_room)} splittable rooms) -> {DST} ({DST.stat().st_size / 1e6:.1f} MB)')
print(f'merged/quarter area ratio min {r[0]:.3f} median {r[len(r) // 2]:.3f} max {r[-1]:.3f}; multipart merges {stats["multipart"]}')
c = Counter(min(n, 3) for n in stats['centroids'])
print(f'P-LOD room centroids per splittable room: 0: {c[0]}, 1: {c[1]}, 2: {c[2]}, 3+: {c[3]}')
