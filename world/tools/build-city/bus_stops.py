"""Generate real OSM bus-stop placement sidecars for every city scene."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

from PIL import Image, ImageDraw
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import transform, unary_union
from shapely.strtree import STRtree

import build_city

REPO = Path(__file__).resolve().parents[3]
WORLD = Path(__file__).resolve().parents[2]
ASSETS = WORLD / 'assets' / 'city'
DEFAULT_RAW_DIR = REPO / 'tmp' / 'agents' / 'T-122' / 'raw'
OVERPASS_ENDPOINTS = (
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
)
SHELTER_HALF_LENGTH = 2.7
SHELTER_HALF_DEPTH = 0.95
SIDEWALK_OFFSET = 1.5
JUNCTION_CLEARANCE = 15.0
BUILDING_CLEARANCE = 0.25
DUPLICATE_CLEARANCE = 12.0
AD_VARIANTS = {
    'wage-rights': (1, 2, 5),
    'civility': (3,),
    'waste-sorting': (4, 6),
}


def bbox_size_m(bbox):
    west, south, east, north = bbox
    lat = math.radians((south + north) * 0.5)
    width = (east - west) * 111_320 * math.cos(lat)
    height = (north - south) * 110_574
    return width, height


def split_bbox(bbox, max_diagonal=5000.0):
    width, height = bbox_size_m(bbox)
    diagonal = math.hypot(width, height)
    parts = max(1, math.ceil(max(width / max_diagonal, height / max_diagonal,
                                 diagonal / max_diagonal)))
    west, south, east, north = bbox
    dx, dy = (east - west) / parts, (north - south) / parts
    return [(west + x * dx, south + y * dy, west + (x + 1) * dx, south + (y + 1) * dy)
            for y in range(parts) for x in range(parts)]


def overpass_query(bbox):
    south, west, north, east = bbox[1], bbox[0], bbox[3], bbox[2]
    area = f'({south},{west},{north},{east})'
    return (f'[out:json][timeout:180];('
            f'node["highway"="bus_stop"]{area};'
            f'node["public_transport"="platform"]{area};'
            f'way["public_transport"="platform"]{area};'
            f'relation["public_transport"="platform"]{area};'
            f');out body geom;')


def fetch_tile(scene, index, bbox, raw_dir, refresh=False):
    raw_dir.mkdir(parents=True, exist_ok=True)
    path = raw_dir / f'{scene}-{index:02d}.json'
    if path.is_file() and not refresh:
        return json.loads(path.read_text(encoding='utf-8')), path
    body = urllib.parse.urlencode({'data': overpass_query(bbox)}).encode('utf-8')
    errors = []
    for endpoint in OVERPASS_ENDPOINTS:
        try:
            request = urllib.request.Request(
                endpoint, data=body, headers={'User-Agent': 'aio-world-build-city-bus-stops'})
            with urllib.request.urlopen(request, timeout=180) as response:
                payload = json.loads(response.read())
            if payload.get('remark'):
                raise RuntimeError(payload['remark'])
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            return payload, path
        except Exception as error:
            errors.append(f'{endpoint}: {error}')
    raise RuntimeError(' | '.join(errors))


def fetch_scene(scene, raw_dir, refresh=False):
    config = build_city.SCENES[scene]
    elements, files, snapshots = [], [], []
    for index, bbox in enumerate(split_bbox(config['bbox'])):
        payload, path = fetch_tile(scene, index, bbox, raw_dir, refresh)
        elements.extend(payload.get('elements', []))
        snapshot = (payload.get('osm3s') or {}).get('timestamp_osm_base')
        if snapshot:
            snapshots.append(snapshot)
        files.append({'file': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    return elements, files, max(snapshots) if snapshots else 'unknown'


def element_geometry(element):
    if element.get('type') == 'node':
        return Point(element['lon'], element['lat'])
    geometry = element.get('geometry') or []
    points = [(point['lon'], point['lat']) for point in geometry if 'lon' in point and 'lat' in point]
    if len(points) >= 3 and points[0] == points[-1]:
        return Polygon(points).representative_point()
    if len(points) >= 2:
        return LineString(points).interpolate(0.5, normalized=True)
    if element.get('type') == 'relation':
        parts = []
        for member in element.get('members') or []:
            geometry = member.get('geometry') or []
            member_points = [(point['lon'], point['lat']) for point in geometry
                             if 'lon' in point and 'lat' in point]
            if len(member_points) >= 2:
                parts.append(LineString(member_points))
        if parts:
            return unary_union(parts).representative_point()
    return None


def stop_features(elements, to_local):
    features = []
    for element in elements:
        tags = element.get('tags') or {}
        if tags.get('highway') != 'bus_stop' and tags.get('public_transport') != 'platform':
            continue
        geometry = element_geometry(element)
        if geometry is None:
            continue
        lon, lat = geometry.x, geometry.y
        x, z = to_local(lon, lat)
        kind = 'platform' if tags.get('public_transport') == 'platform' else 'stop'
        name = tags.get('name') or (f"{tags['ref']} 公交站" if tags.get('ref') else '公交站')
        features.append({
            'id': f"{element['type']}/{element['id']}",
            'name': name,
            'kind': kind,
            'priority': 1 if kind == 'platform' else 0,
            'lon': lon,
            'lat': lat,
            'point': Point(x, z),
        })
    return features


def boundary_geometry(scene, to_local):
    filename = build_city.SCENES[scene].get('boundary')
    if not filename:
        return None
    path = Path(build_city.__file__).resolve().parent / 'source' / filename
    payload = json.loads(path.read_text(encoding='utf-8'))
    return unary_union([transform(to_local, build_city.shape(feature['geometry']))
                        for feature in payload['features']])


def junction_points(roads):
    network = unary_union([road[0] for road in roads])
    lines = [network] if network.geom_type == 'LineString' else list(getattr(network, 'geoms', []))
    degree = Counter()
    for line in lines:
        if line.geom_type != 'LineString' or line.length < 0.1:
            continue
        for point in (line.coords[0], line.coords[-1]):
            degree[(round(point[0], 5), round(point[1], 5))] += 1
    return [Point(point) for point, count in degree.items() if count != 2]


def road_candidates(roads, tree, point, maximum=40.0):
    candidates = []
    for index in tree.query(point.buffer(maximum)):
        line, width, walkway = roads[int(index)]
        if walkway or width < 4:
            continue
        distance = line.distance(point)
        if distance <= maximum:
            candidates.append((distance, int(index)))
    return sorted(candidates)


def footprint(center, yaw):
    x_axis = (math.cos(yaw), -math.sin(yaw))
    z_axis = (math.sin(yaw), math.cos(yaw))
    corners = []
    for along, depth in ((-SHELTER_HALF_LENGTH, -SHELTER_HALF_DEPTH),
                         (SHELTER_HALF_LENGTH, -SHELTER_HALF_DEPTH),
                         (SHELTER_HALF_LENGTH, SHELTER_HALF_DEPTH),
                         (-SHELTER_HALF_LENGTH, SHELTER_HALF_DEPTH)):
        corners.append((center[0] + x_axis[0] * along + z_axis[0] * depth,
                        center[1] + x_axis[1] * along + z_axis[1] * depth))
    return Polygon(corners)


def placement_reason(candidate, yaw, bounds, roads, road_tree, buildings, building_tree,
                     junctions, junction_tree):
    shape = footprint(candidate, yaw)
    if not bounds.covers(shape):
        return 'outside_bounds'
    if junction_tree and any(shape.distance(junctions[int(index)]) < JUNCTION_CLEARANCE
                             for index in junction_tree.query(shape.buffer(JUNCTION_CLEARANCE))):
        return 'near_intersection'
    for index in road_tree.query(shape):
        line, width, walkway = roads[int(index)]
        if not walkway and shape.intersects(line.buffer(width * 0.5 + 0.05)):
            return 'on_road'
    for index in building_tree.query(shape):
        if shape.distance(buildings[int(index)]) < BUILDING_CLEARANCE:
            return 'building_overlap'
    return None


def snap_feature(feature, roads, road_tree, buildings, building_tree,
                 junctions, junction_tree, bounds, boundary):
    point = feature['point']
    if boundary is not None and not boundary.covers(point):
        return None, None, None, 'outside_boundary'
    candidates = road_candidates(roads, road_tree, point)
    if not candidates:
        return None, None, None, 'no_nearby_road'
    _, road_index = candidates[0]
    line, width, _ = roads[road_index]
    distance = line.project(point)
    nearest = line.interpolate(distance)
    before = line.interpolate(max(0.0, distance - 0.75))
    after = line.interpolate(min(line.length, distance + 0.75))
    dx, dz = after.x - before.x, after.y - before.y
    length = math.hypot(dx, dz)
    if length < 0.01:
        return None, None, None, 'no_nearby_road'
    dx, dz = dx / length, dz / length
    normal = (-dz, dx)
    if (point.x - nearest.x) * normal[0] + (point.y - nearest.y) * normal[1] < 0:
        normal = (-normal[0], -normal[1])
    offset = width * 0.5 + SIDEWALK_OFFSET
    center = (nearest.x + normal[0] * offset, nearest.y + normal[1] * offset)
    front = (-normal[0], -normal[1])
    yaw = math.atan2(front[0], front[1])
    reason = placement_reason(center, yaw, bounds, roads, road_tree, buildings,
                              building_tree, junctions, junction_tree)
    if reason:
        return None, None, None, reason
    return center, yaw, road_index, None


def assign_ads(stops):
    ranked = sorted(stops, key=lambda stop: (stop['hash'], stop['id']))
    for rank, stop in enumerate(ranked):
        digest = stop['hash']
        if rank % 2 == 0:
            stop['ad'] = 'wage-rights'
        elif int(digest[16:24], 16) % 2:
            stop['ad'] = 'waste-sorting'
        else:
            stop['ad'] = 'civility'
        variants = AD_VARIANTS[stop['ad']]
        stop['variant'] = variants[int(digest[24:32], 16) % len(variants)]
    return sorted(ranked, key=lambda stop: stop['id'])


def build_sidecar(scene, city, elements, raw_files, snapshot):
    to_local = build_city.frame(city['origin'])
    features = stop_features(elements, to_local)
    roads = [(LineString(road['points']), road['width'], road['walkway']) for road in city['roads']]
    road_tree = STRtree([road[0] for road in roads])
    buildings = [Polygon(building['rings'][0], building['rings'][1:]) for building in city['buildings']]
    building_tree = STRtree(buildings)
    junctions = junction_points(roads)
    junction_tree = STRtree(junctions) if junctions else None
    bounds = box(*city['bounds'])
    boundary = boundary_geometry(scene, to_local)
    skipped = Counter()
    accepted = []
    for feature in sorted(features, key=lambda item: (-item['priority'], item['id'])):
        if any(feature['point'].distance(other['sourcePoint']) < DUPLICATE_CLEARANCE for other in accepted):
            skipped['duplicate'] += 1
            continue
        center, yaw, road_index, reason = snap_feature(
            feature, roads, road_tree, buildings, building_tree,
            junctions, junction_tree, bounds, boundary)
        if reason:
            skipped[reason] += 1
            continue
        road = city['roads'][road_index]
        accepted.append({
            'id': feature['id'],
            'name': feature['name'],
            'source': feature['kind'],
            'sourcePoint': feature['point'],
            'lon': round(feature['lon'], 7),
            'lat': round(feature['lat'], 7),
            'x': round(center[0], 2),
            'z': round(center[1], 2),
            'y': city['spawn'][1],
            'yaw': round(yaw, 6),
            'roadId': road['id'],
            'hash': hashlib.sha256(feature['id'].encode('utf-8')).hexdigest(),
        })
    stops = assign_ads(accepted)
    for stop in stops:
        del stop['sourcePoint']
    ads = Counter(stop['ad'] for stop in stops)
    return {
        'version': 1,
        'scene': scene,
        'module': 'st2_bus_stop',
        'origin': city['origin'],
        'bounds': city['bounds'],
        'source': {
            'provider': 'OpenStreetMap via Overpass',
            'license': 'ODbL 1.0',
            'snapshot': snapshot,
            'rawFiles': raw_files,
            'query': 'highway=bus_stop + public_transport=platform',
        },
        'counts': {
            'osmFeatures': len(features),
            'placed': len(stops),
            'skipped': dict(sorted(skipped.items())),
            'ads': dict(sorted(ads.items())),
        },
        'stops': stops,
    }


def validate_sidecar(scene, payload, city):
    bounds = box(*city['bounds'])
    roads = [(LineString(road['points']), road['width'], road['walkway']) for road in city['roads']]
    road_tree = STRtree([road[0] for road in roads])
    buildings = [Polygon(building['rings'][0], building['rings'][1:]) for building in city['buildings']]
    building_tree = STRtree(buildings)
    junctions = junction_points(roads)
    junction_tree = STRtree(junctions) if junctions else None
    assert payload['scene'] == scene
    assert payload['counts']['placed'] == len(payload['stops'])
    assert sum(payload['counts']['skipped'].values()) + len(payload['stops']) == payload['counts']['osmFeatures']
    expected_wage = (len(payload['stops']) + 1) // 2
    assert sum(stop['ad'] == 'wage-rights' for stop in payload['stops']) == expected_wage
    for stop in payload['stops']:
        center = Point(stop['x'], stop['z'])
        center_xy = (stop['x'], stop['z'])
        shape = footprint(center_xy, stop['yaw'])
        assert bounds.covers(shape), (scene, stop['id'], 'bounds')
        assert placement_reason(center_xy, stop['yaw'], bounds, roads, road_tree,
                                buildings, building_tree, junctions, junction_tree) is None, (scene, stop['id'])
        candidates = road_candidates(roads, road_tree, center, maximum=30.0)
        assert candidates, (scene, stop['id'], 'road')
        nearest = roads[candidates[0][1]][0].interpolate(roads[candidates[0][1]][0].project(center))
        direction = (nearest.x - center.x, nearest.y - center.y)
        length = math.hypot(*direction)
        front = (math.sin(stop['yaw']), math.cos(stop['yaw']))
        alignment = (direction[0] * front[0] + direction[1] * front[1]) / length
        assert alignment > 0.95, (scene, stop['id'], 'yaw', alignment)


def render_map(scene, city, payload, output):
    width, height = 1600, 1600
    margin = 70
    xmin, zmin, xmax, zmax = city['bounds']
    scale = min((width - margin * 2) / (xmax - xmin), (height - margin * 2) / (zmax - zmin))
    offset_x = (width - (xmax - xmin) * scale) * 0.5
    offset_y = (height - (zmax - zmin) * scale) * 0.5

    def pixel(x, z):
        return offset_x + (x - xmin) * scale, offset_y + (z - zmin) * scale

    image = Image.new('RGB', (width, height), (242, 240, 233))
    draw = ImageDraw.Draw(image)
    for building in city['buildings']:
        ring = building['rings'][0]
        draw.polygon([pixel(x, z) for x, z in ring], fill=(210, 211, 205), outline=(188, 190, 183))
    for road in city['roads']:
        points = [pixel(x, z) for x, z in road['points']]
        draw.line(points, fill=(255, 255, 255), width=max(2, round(road['width'] * scale)), joint='curve')
        if not road['walkway']:
            draw.line(points, fill=(166, 169, 164), width=1, joint='curve')
    for index, stop in enumerate(payload['stops'], 1):
        x, y = pixel(stop['x'], stop['z'])
        draw.ellipse((x - 8, y - 8, x + 8, y + 8), fill=(27, 104, 77), outline=(255, 255, 255), width=3)
        if index % 5 == 1 or len(payload['stops']) <= 20:
            draw.text((x + 11, y - 7), str(index), fill=(24, 57, 46))
    title = f"{scene}: {len(payload['stops'])} placed / {sum(payload['counts']['skipped'].values())} skipped"
    draw.rectangle((margin, 24, width - margin, 58), fill=(242, 240, 233))
    draw.text((margin, 32), title, fill=(25, 45, 38))
    output.parent.mkdir(parents=True, exist_ok=True)
    image.save(output, optimize=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Fetch and place real OSM bus stops')
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument('--scene', action='append', choices=build_city.SCENE_NAMES)
    selection.add_argument('--all', action='store_true')
    parser.add_argument('--raw-dir', type=Path, default=DEFAULT_RAW_DIR)
    parser.add_argument('--refresh', action='store_true')
    parser.add_argument('--map-dir', type=Path)
    args = parser.parse_args(argv)
    scenes = build_city.SCENE_NAMES if args.all else args.scene
    reports = []
    for scene in scenes:
        config = build_city.SCENES[scene]
        city_path = ASSETS / config['output']
        city = json.loads(city_path.read_text(encoding='utf-8'))
        elements, raw_files, snapshot = fetch_scene(scene, args.raw_dir, args.refresh)
        payload = build_sidecar(scene, city, elements, raw_files, snapshot)
        validate_sidecar(scene, payload, city)
        output = ASSETS / scene / 'bus-stops.json'
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        if args.map_dir:
            render_map(scene, city, payload, args.map_dir / f'{scene}-bus-stops.png')
        reports.append({'scene': scene, 'output': str(output), **payload['counts']})
        print(json.dumps(reports[-1], ensure_ascii=False))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f'ERROR: {error}', file=sys.stderr)
        raise SystemExit(1)
