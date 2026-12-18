"""只读实验：能不能用 OSM 的具名**面**（landuse / place / amenity / leisure）把
`match=none` 的体块诚实地归到某个具名小区/园区？

**结论（2026-11-23，南山 5×5 实测）：不可用于命名，只作为记录留档，别再重复试。**
- 抽样 500 栋 `match=none`：66.2% 整块落在具名面内（推算 ≈4,803/7,255 栋"可覆盖"）；
- 但对照实验（500 栋**已具名**体块）：79.8% 也落在具名面内，其中 **95.7% 面名 ≠ 楼名** ——
  面名是"小区/园区"级（香山美墅·果岭、科苑花园东区、新塘村、澳特科兴科学园…），不是楼名；
- 因此**不放宽 `partial`、不加 `complex` 字段、不写 `name`**（Lead 2026-11-23 裁决）。
- 缺的主要是 OSM 的"面名"：78.6% 的 none 体块落在任意 landuse 面内，其中 82.2% 的面有名字。

本脚本保留的价值：任何人再想"用 landuse 补覆盖率"时，跑一遍就能看到 95.7% 这个数字。

背景：南山 5×5 的 12,194 栋体块里有 7,255 栋（59%）`match=none`——它们在 OSM 里没有建筑级要素。
问题是：OSM 里往往有**面**（`landuse=residential` 的「某某花园」、`place=neighbourhood`、
`amenity=university` 的「某某大学」），体块整块落在里面。把面名继承给体块，是"诚实"还是"错名"？

本脚本只回答这个问题，**不产出任何正式数据**（不写 ident、不改 scene JSON）：
- 确定性抽样 `--sample`（默认 500）栋 `match=none` 的体块；
- 统计它们落在具名面里的比例（按 `landuse/place/amenity/leisure` 分桶）；
- 用**已经有建筑名的体块**做对照：它们里有多大比例也落在具名面里、且面名与建筑名不同——
  这是"用面名会不会覆盖掉更精确的真名"的错名风险代理指标；
- 抽 `--examples` 个例子打印经纬度/名字/距离，人工可判。

用法（仓库根目录）：
    python world/tools/build-city/identify/experiment_landuse.py --scene nanshan
    python world/tools/build-city/identify/experiment_landuse.py --scene nanshan --refresh
    python world/tools/build-city/identify/experiment_landuse.py --scene nanshan-wide --sample 800

数据：面数据缓存在 `identify/data/<scene>-landuse-osm.json`（Overpass 原始响应，ODbL），
`--refresh` 重抓。缓存缺失时自动抓一次。
"""

import argparse
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import build_city as bc  # noqa: E402
import identify as ident  # noqa: E402

from shapely import STRtree  # noqa: E402
from shapely.geometry import Point, Polygon, box  # noqa: E402
from shapely.ops import transform  # noqa: E402

DATA = HERE / 'data'
ENDPOINTS = (
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
)
USER_AGENT = ('aio-world-ident/1.0 (+https://github.com/mohammadatiq472-source/ai-social-aio-dev; '
              'landuse aggregation feasibility study)')
# 只取"能命名一片地方"的面类型：小区/园区/校园/商圈/公园。纯自然面（forest/meadow）不取——
# 把「某某山」当楼名没有意义。
LANDUSE_VALUES = ('residential', 'commercial', 'industrial', 'retail', 'education', 'religious',
                  'civic', 'construction')
AMENITY_VALUES = ('university', 'college', 'school', 'hospital', 'marketplace', 'townhall')
LEISURE_VALUES = ('park', 'sports_centre', 'stadium')
PLACE_VALUES = ('neighbourhood', 'quarter', 'suburb')
# 体块"基本落在面内"的阈值：交集 / 体块面积。
COVERAGE = 0.5


def query(bbox):
    west, south, east, north = bbox
    area = f'({south},{west},{north},{east})'
    parts = [f'way["landuse"~"^{"|".join(LANDUSE_VALUES)}$"]{area}',
             f'relation["landuse"~"^{"|".join(LANDUSE_VALUES)}$"]{area}',
             f'way["place"~"^{"|".join(PLACE_VALUES)}$"]{area}',
             f'way["amenity"~"^{"|".join(AMENITY_VALUES)}$"]{area}',
             f'way["leisure"~"^{"|".join(LEISURE_VALUES)}$"]{area}',
             f'node["place"~"^{"|".join(PLACE_VALUES)}$"]{area}']
    return f'[out:json][timeout:600];({";".join(parts)};);out tags geom;'


def fetch(bbox, timeout=600):
    body = urllib.parse.urlencode({'data': query(bbox)}).encode()
    last = None
    for endpoint in ENDPOINTS:
        try:
            request = urllib.request.Request(endpoint, data=body, headers={'User-Agent': USER_AGENT})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read())
            if payload.get('remark'):
                raise RuntimeError(payload['remark'])
            print(f'  抓到 {len(payload.get("elements", []))} 个面/点（{endpoint}）')
            return payload
        except Exception as error:  # noqa: BLE001
            last = f'{endpoint}: {type(error).__name__}: {error}'
            print(f'  失败 {last}')
            time.sleep(2)
    raise SystemExit(f'Overpass 三个端点都失败：{last}')


def load_features(scene, refresh=False):
    """返回 [(kind, value, name, geometry_lonlat)]；node 的 place 面用 Point。"""
    cache = DATA / f'{scene}-landuse-osm.json'
    if refresh or not cache.exists():
        print(f'抓取 {scene} 的 landuse/place 面 …')
        payload = fetch(bc.SCENES[scene]['bbox'])
        DATA.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(payload, ensure_ascii=False) + '\n', encoding='utf-8')
    else:
        payload = json.loads(cache.read_text(encoding='utf-8'))
    features, skipped = [], 0
    for element in payload.get('elements') or []:
        tags = element.get('tags') or {}
        name = (tags.get('name') or tags.get('name:zh') or '').strip()
        kind, value = None, None
        for key, allowed in (('landuse', LANDUSE_VALUES), ('place', PLACE_VALUES),
                             ('amenity', AMENITY_VALUES), ('leisure', LEISURE_VALUES)):
            if tags.get(key) in allowed:
                kind, value = key, tags[key]
                break
        if kind is None:
            continue
        if element.get('type') == 'node':
            if element.get('lat') is None:
                skipped += 1
                continue
            geometry = Point(float(element['lon']), float(element['lat']))
        else:
            coordinates = element.get('geometry') or []
            if len(coordinates) < 4:
                skipped += 1
                continue
            ring = [(float(p['lon']), float(p['lat'])) for p in coordinates]
            if ring[0] != ring[-1]:
                ring.append(ring[0])
            geometry = Polygon(ring)
            if not geometry.is_valid or geometry.area <= 0:
                skipped += 1
                continue
        features.append((kind, value, name, geometry))
    named = sum(1 for _, _, name, _ in features if name)
    print(f'  面/点 {len(features)} 个，其中具名 {named} 个（跳过无效 {skipped}）')
    return features


def inverse_frame(origin, to_local):
    """frame() 只给正向变换；这里用两次探测反推比例尺，避免重写一份投影公式。"""
    x0, _ = to_local(origin[0], origin[1])
    x1, _ = to_local(origin[0] + 1.0, origin[1])
    _, z0 = to_local(origin[0], origin[1])
    _, z1 = to_local(origin[0], origin[1] + 1.0)
    scale_x, scale_z = x1 - x0, z0 - z1

    def to_wgs84(x, z):
        return (origin[0] + x / scale_x, origin[1] - z / scale_z)

    return to_wgs84


def main(argv=None):
    parser = argparse.ArgumentParser(description='具名 landuse 面聚合的可行性实验（只读，不产出数据）')
    parser.add_argument('--scene', default='nanshan', choices=sorted(ident.SCENE_INPUTS))
    parser.add_argument('--sample', type=int, default=500, help='抽样 none 体块数（默认 500）')
    parser.add_argument('--examples', type=int, default=10, help='打印多少个例子（默认 10）')
    parser.add_argument('--refresh', action='store_true', help='重新抓取面数据')
    args = parser.parse_args(argv)

    scene = args.scene
    origin = bc.SCENES[scene]['origin']
    to_local = bc.frame(origin)
    to_wgs84 = inverse_frame(origin, to_local)

    print(f'[{scene}] 读场景数据与匹配结果 …')
    payload = ident.build_scene(scene)
    buildings = payload['buildings']
    city, city_meta = ident.load_city_buildings(scene)
    blocks = {}
    for building in city:
        if building.get('rings'):
            blocks[building['id']] = ident.polygon_from_rings(building['rings'])

    none_ids = sorted(bid for bid, record in buildings.items() if record['match'] == 'none')
    named_ids = sorted(bid for bid, record in buildings.items() if record.get('name'))
    print(f'  体块 {len(buildings)}，none {len(none_ids)}，已具名 {len(named_ids)}')

    features = load_features(scene, refresh=args.refresh)
    # 面数据是经纬度，体块是局部米制：必须用**同一份** frame() 投影后再比较。这里漏掉投影会
    # 得到"0% 命中"——度和米差 5 个数量级，两个几何根本不相交。
    features = [(kind, value, name, transform(to_local, geometry))
                for kind, value, name, geometry in features]
    named_features = [(kind, value, name, geometry) for kind, value, name, geometry in features
                      if name]
    polygons = [(index, item) for index, item in enumerate(named_features)
                if item[3].geom_type == 'Polygon']
    points = [(index, item) for index, item in enumerate(named_features)
              if item[3].geom_type == 'Point']
    # 面（含**不具名**的）单独建一棵树：用来回答"缺口是几何不够还是名字不够"。
    all_polygons = [(index, item) for index, item in enumerate(features)
                    if item[3].geom_type == 'Polygon']
    tree = STRtree([item[3] for _, item in polygons])
    point_tree = STRtree([item[3] for _, item in points])
    all_tree = STRtree([item[3] for _, item in all_polygons])

    def probe(block):
        """返回 (best, others)：best 只认**面包含**（覆盖 ≥ COVERAGE 或质心在面内）。

        早先版本把 300m 内的 `place=*` 点也当候选，结果抽样"命中"的全是 130–250m 外的社区名
        （coverage=0、inside=False）——那是"附近有个地名"，不是"这栋楼属于它"。点只做参考输出，
        不参与归属统计。
        """
        candidates = []
        envelope = box(*block.bounds)
        for position in tree.query(envelope):
            _, item = polygons[position]
            geometry = item[3]
            if not block.intersects(geometry):
                continue
            coverage = block.intersection(geometry).area / block.area if block.area else 0.0
            inside = geometry.contains(block.centroid)
            if coverage >= COVERAGE or (inside and coverage > 0.2):
                candidates.append((coverage, inside, item))
        if not candidates:
            return None, []
        candidates.sort(key=lambda item: (-item[0], 0 if item[1] else 1, item[2][2] or ''))
        return candidates[0], candidates[1:]

    def nearest_named_point(block):
        envelope = box(*block.bounds).buffer(300.0)
        best = None
        for position in point_tree.query(envelope):
            _, item = points[position]
            distance = item[3].distance(block.centroid)
            if best is None or distance < best[0]:
                best = (distance, item)
        return best

    def in_any_landuse(block):
        """落在**任意** landuse/place 面里（不论有没有名字）：判断缺口性质用。"""
        for position in all_tree.query(box(*block.bounds)):
            _, item = all_polygons[position]
            geometry = item[3]
            if not block.intersects(geometry):
                continue
            coverage = block.intersection(geometry).area / block.area if block.area else 0.0
            if coverage >= COVERAGE or geometry.contains(block.centroid):
                return True, coverage, item
        return False, 0.0, None

    step = max(1, len(none_ids) // args.sample)
    sample = none_ids[::step][:args.sample]
    print(f'  抽样 {len(sample)} 栋（每 {step} 栋取 1，确定性）')

    buckets = {}
    covered = 0
    in_any = 0
    in_any_named = 0
    examples = []
    point_near = 0
    for building_id in sample:
        block = blocks[building_id]
        any_hit, any_coverage, any_item = in_any_landuse(block)
        if any_hit:
            in_any += 1
            if any_item[2]:
                in_any_named += 1
        best, others = probe(block)
        nearest_point = nearest_named_point(block)
        if nearest_point is not None and nearest_point[0] <= 300.0:
            point_near += 1
        if best is None:
            continue
        covered += 1
        coverage, inside, item = best[0], best[1], best[2]
        kind, value, name, _ = item
        buckets[f'{kind}={value}'] = buckets.get(f'{kind}={value}', 0) + 1
        if len(examples) < args.examples:
            centroid = block.centroid
            lon, lat = to_wgs84(centroid.x, centroid.y)
            distance = item[3].distance(centroid) if item[3].geom_type == 'Point' else 0.0
            examples.append({'id': building_id, 'name': name, 'kind': f'{kind}={value}',
                             'coverage': round(coverage, 3), 'inside': inside,
                             'distance': round(distance, 1),
                             'lon': round(lon, 5), 'lat': round(lat, 5),
                             'conflicts': [other[2][2] for other in others[:3]]})

    total_none = len(none_ids)
    ratio = covered / len(sample) if sample else 0.0
    print()
    print(f'== 结论（{scene}） ==')
    print(f'1) 抽样 {len(sample)} 栋 none 体块，**整块落在具名面内** {covered} 栋 → {ratio * 100:.1f}%；'
          f'按此推算全场景可覆盖 ≈ {int(round(ratio * total_none))} 栋 / {total_none} 栋')
    for key, count in sorted(buckets.items(), key=lambda item: -item[1]):
        print(f'     {key:28s} {count:4d}  ({count / len(sample) * 100:5.1f}% of sample)')
    print(f'   缺口性质：抽样里落在**任意** landuse/place 面内 {in_any} 栋（{in_any / len(sample) * 100:.1f}%），'
          f'其中面**有名字**的只有 {in_any_named} 栋（{in_any_named / max(1, in_any) * 100:.1f}% of 落面）'
          f' → 缺的是 OSM 的"面名"，不是面本身')
    print(f'   参考（不计入归属）：300m 内有具名 place 点的 {point_near} 栋 —— 地名点在附近不等于这栋楼属于它')

    # 错名风险：已经具名的体块里，有多少也落在**另一个**具名面里（面名 ≠ 建筑名）。
    risk_sample = named_ids[::max(1, len(named_ids) // args.sample)][:args.sample]
    in_face = different = 0
    for building_id in risk_sample:
        best, _ = probe(blocks[building_id])
        if best is None:
            continue
        in_face += 1
        face_name = best[2][2]
        building_name = buildings[building_id].get('name') or ''
        if face_name and face_name != building_name and face_name not in (building_name or ''):
            different += 1
    print(f'2) 错名风险对照：抽样 {len(risk_sample)} 栋**已具名**体块，其中 {in_face} 栋也落在具名面里'
          f'（{in_face / len(risk_sample) * 100:.1f}%），'
          f'而面名与建筑名**不同**的有 {different} 栋（{different / max(1, in_face) * 100:.1f}% of 落面）')
    print('     → 面名多半是"小区/园区"级名字（如「某某花园」「某某科技园」），不是这栋楼的名字。')
    print(f'3) 例子（--examples {args.examples}），"coverage" = 体块面积落在面内的比例：')
    for example in examples:
        print(f"   - {example['id']:22s} {example['name']!s:24s} {example['kind']:22s} "
              f"coverage={example['coverage']:.2f} inside={example['inside']} "
              f"d={example['distance']}m lonlat=({example['lon']},{example['lat']})"
              + (f" 其他面={example['conflicts']}" if example['conflicts'] else ''))
    print('4) 本实验不写 ident、不改场景 JSON；面数据缓存在 '
          f'{ident.rel(DATA / f"{scene}-landuse-osm.json")}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
