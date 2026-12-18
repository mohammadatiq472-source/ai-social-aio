"""从广东 PBF 里抽取景区设施（只读，不碰 `pbf_to_osm.py`）。

## 为什么自己写而不是等 `pbf_to_osm.py` 的 `wanted()`

`wanted()` 是**建城**用的过滤器（只要 building/highway 主干道），
而景区设施是完全不同的一类要素：`highway=steps`（石阶）、`natural=peak`（峰）、
`tourism=viewpoint`（观景台）、`amenity=shelter`（亭子）、`information=guidepost`（解说牌）。
把这些塞进 `wanted()` 会让建城管线多出几万个它不需要的元素；
而且那座文件是 Lead 的写域。这里独立只读 PBF，两边零冲突。

## 两遍扫描

PBF 是按 node → way 顺序存的，但 way 只有 node ref，没有坐标。
- **第一遍**：把 6 个场景框内的**所有** node 坐标收进字典（只要框内，几百 MB 的省域 PBF 也只留几千到几万个）
- **第二遍**：收有目标 tag 的 way，用第一遍的字典解析 ref → 坐标

为什么不用 `apply_file(locations=True)`：那会给**整个省**建 node 位置缓存
（几千万节点，几 GB 内存）。我们只要 6 个 6km 框内的点。

## 输出

`tmp/osm-features/<scene>.json`，坐标已经是**世界坐标**（米），与地形瓦片同一套原点。
高度不在这里算——`place_features.py` 用地形网格的双线性采样贴地。
"""
from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path

import osmium

sys.path.insert(0, str(Path(__file__).resolve().parent))

from mountains import MOUNTAINS, ORIGIN_LAT, ORIGIN_LON, SPAN_M  # noqa: E402

PBF = Path('tmp/province-raw/guangdong.osm.pbf')
TERRAIN_DIR = Path('tmp/terrain')
OUT_DIR = Path('tmp/osm-features')
METRES_PER_DEG_LAT = 110574.0

# 目标 tag → 输出分类。值 `None` 表示"这个 key 存在就算"。
TARGETS: dict[str, tuple[str, str | None]] = {
    'highway': ('path', None),
    'natural': ('peak', 'peak'),
    'tourism': ('tourism', None),
    'amenity': ('amenity', None),
    'information': ('guidepost', 'guidepost'),
    'man_made': ('tower', 'tower'),
}

PATH_KINDS = {'steps', 'path', 'footway', 'track', 'bridleway'}
TOURISM_KINDS = {'viewpoint', 'attraction', 'alpine_hut', 'wilderness_hut', 'picnic_site'}
AMENITY_KINDS = {'shelter', 'toilets', 'bench', 'drinking_water', 'parking', 'cafe',
                 'restaurant', 'shelter', 'ranger_station', 'shelter'}


def metres_per_deg_lon(lat: float) -> float:
    return 111320.0 * math.cos(math.radians(lat))


def scene_boxes() -> dict[str, dict]:
    """每个场景的世界坐标框（从 terrain JSON 的实测峰位读，不用公开坐标）。

    梧桐山是**已有场景**（Lead 2026-12-08 做的模板），它的地形源文件在
    `tmp/terrain-wutong/wutongshan-terrain.json`，不在 `tmp/terrain/` 下。
    这里显式映射，避免为了"统一路径"去动 Lead 的梧桐山产物。
    """
    sources = {
        'wutongshan': Path('tmp/terrain-wutong/wutongshan-terrain.json'),
    }
    boxes: dict[str, dict] = {}
    for key in [*MOUNTAINS, 'wutongshan']:
        path = sources.get(key, TERRAIN_DIR / ('%s-terrain.json' % key))
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding='utf-8'))
        lon, lat = data['center']
        span = data['spanM']
        m_lon = metres_per_deg_lon(ORIGIN_LAT)
        cx = (lon - ORIGIN_LON) * m_lon
        cz = -(lat - ORIGIN_LAT) * METRES_PER_DEG_LAT
        boxes[key] = {
            'lon': lon, 'lat': lat,
            'x0': cx - span / 2, 'x1': cx + span / 2,
            'z0': cz - span / 2, 'z1': cz + span / 2,
            'lon0': lon - (span / 2) / m_lon, 'lon1': lon + (span / 2) / m_lon,
            'lat0': lat - (span / 2) / METRES_PER_DEG_LAT,
            'lat1': lat + (span / 2) / METRES_PER_DEG_LAT,
        }
    return boxes


def to_world(lon: float, lat: float) -> tuple[float, float]:
    return ((lon - ORIGIN_LON) * metres_per_deg_lon(ORIGIN_LAT),
            -(lat - ORIGIN_LAT) * METRES_PER_DEG_LAT)


class NodeCollector(osmium.SimpleHandler):
    """第一遍：框内所有 node 的坐标（不筛 tag，因为 way 的顶点没有 tag）。"""

    def __init__(self, boxes: dict[str, dict]) -> None:
        super().__init__()
        self.boxes = boxes
        self.coords: dict[int, tuple[float, float]] = {}
        self.peaks: list[dict] = []
        self.points: dict[str, list[dict]] = {key: [] for key in boxes}
        self.seen_nodes = 0

    def _box_of(self, lon: float, lat: float) -> str | None:
        for key, box in self.boxes.items():
            if box['lon0'] <= lon <= box['lon1'] and box['lat0'] <= lat <= box['lat1']:
                return key
        return None

    def node(self, n: osmium.Node) -> None:
        self.seen_nodes += 1
        if not n.location.valid():
            return
        lon, lat = n.location.lon, n.location.lat
        key = self._box_of(lon, lat)
        if key is None:
            return
        self.coords[n.id] = (lon, lat)
        tags = n.tags
        kind: str | None = None
        if tags.get('natural') == 'peak':
            kind = 'peaks'
        elif tags.get('tourism') in TOURISM_KINDS:
            kind = 'viewpoints' if tags.get('tourism') == 'viewpoint' else 'attractions'
        elif tags.get('amenity') in AMENITY_KINDS:
            kind = 'shelters' if tags.get('amenity') == 'shelter' else 'amenities'
        elif tags.get('information') == 'guidepost':
            kind = 'guideposts'
        elif tags.get('man_made') == 'tower':
            kind = 'towers'
        if kind is None:
            return
        x, z = to_world(lon, lat)
        entry = {
            'id': n.id, 'x': round(x, 2), 'z': round(z, 2),
            'lon': round(lon, 6), 'lat': round(lat, 6),
            'name': tags.get('name', ''),
            'kind': tags.get('amenity') or tags.get('tourism') or tags.get('information') or tags.get('man_made') or '',
        }
        ele = tags.get('ele')
        if ele:
            try:
                entry['ele'] = float(ele)
            except ValueError:
                pass
        self.points[key].append({'bucket': kind, **entry})


class WayCollector(osmium.SimpleHandler):
    """第二遍：收目标 way，用第一遍的坐标字典解析顶点。"""

    def __init__(self, boxes: dict[str, dict], coords: dict[int, tuple[float, float]]) -> None:
        super().__init__()
        self.boxes = boxes
        self.coords = coords
        self.paths: dict[str, list[dict]] = {key: [] for key in boxes}
        self.ways_seen = 0
        self.ways_matched = 0

    def _box_of(self, lon: float, lat: float) -> str | None:
        for key, box in self.boxes.items():
            if box['lon0'] <= lon <= box['lon1'] and box['lat0'] <= lat <= box['lat1']:
                return key
        return None

    def way(self, w: osmium.Way) -> None:
        self.ways_seen += 1
        tags = w.tags
        highway = tags.get('highway')
        if highway not in PATH_KINDS:
            return
        # 解析顶点：只保留**在框内**的连续段（一条路可能从框外穿进来）
        points: list[tuple[float, float]] = []
        for node_ref in w.nodes:
            coord = self.coords.get(node_ref.ref)
            if coord is None:
                continue
            points.append(to_world(*coord))
        if len(points) < 2:
            return
        self.ways_matched += 1
        # 归属：取中点所在框（跨框的路只算一次，避免重复生成）
        mid = points[len(points) // 2]
        lon, lat = None, None
        # 用中点世界坐标反查框
        key = None
        for name, box in self.boxes.items():
            if box['x0'] <= mid[0] <= box['x1'] and box['z0'] <= mid[1] <= box['z1']:
                key = name
                break
        if key is None:
            return
        self.paths[key].append({
            'id': w.id,
            'kind': highway,
            'name': tags.get('name', ''),
            'refs': [[round(x, 2), round(z, 2)] for x, z in points],
        })


def main() -> int:
    if not PBF.exists():
        print('缺少 PBF:', PBF)
        return 1
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    boxes = scene_boxes()

    started = time.time()
    print('第一遍：收集 %d 个场景框内的 node 坐标…' % len(boxes), flush=True)
    nodes = NodeCollector(boxes)
    nodes.apply_file(str(PBF))
    print('  扫过 %d 个 node，框内命中 %d 个，设施点 %d 个（%.0fs）' % (
        nodes.seen_nodes, len(nodes.coords),
        sum(len(v) for v in nodes.points.values()), time.time() - started), flush=True)

    print('第二遍：收集步道/石阶 way…', flush=True)
    ways = WayCollector(boxes, nodes.coords)
    ways.apply_file(str(PBF))
    print('  扫过 %d 个 way，命中 %d 条（%.0fs）' % (
        ways.ways_seen, ways.ways_matched, time.time() - started), flush=True)

    summary = []
    for key in boxes:
        buckets: dict[str, list[dict]] = {
            'paths': ways.paths[key], 'peaks': [], 'viewpoints': [], 'attractions': [],
            'shelters': [], 'amenities': [], 'guideposts': [], 'towers': [],
        }
        for point in nodes.points[key]:
            bucket = point.pop('bucket')
            buckets[bucket].append(point)
        name = MOUNTAINS[key]['name'] if key in MOUNTAINS else '梧桐山'
        payload = {
            'scene': key,
            'name': name,
            'bounds': [round(boxes[key]['x0'], 2), round(boxes[key]['z0'], 2),
                       round(boxes[key]['x1'], 2), round(boxes[key]['z1'], 2)],
            'counts': {name: len(items) for name, items in buckets.items()},
            **buckets,
        }
        target = OUT_DIR / ('%s-osm.json' % key)
        target.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        summary.append({'scene': key, **payload['counts'],
                        'bytes': target.stat().st_size})
        print('%-14s 步道 %3d  峰 %2d  观景台 %2d  景点 %2d  亭子 %2d  其他 %2d  牌 %2d  塔 %2d' % (
            key, len(buckets['paths']), len(buckets['peaks']), len(buckets['viewpoints']),
            len(buckets['attractions']), len(buckets['shelters']),
            len(buckets['amenities']), len(buckets['guideposts']), len(buckets['towers'])))

    (Path('tmp') / 'osm-features-summary.json').write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    print()
    print('总耗时 %.0fs，输出目录 %s' % (time.time() - started, OUT_DIR))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
