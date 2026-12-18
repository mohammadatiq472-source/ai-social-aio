"""片区分区（T-037 步骤 1）：OSM landuse + 城中村自动识别 + 人工锚点 → `assets/city/zones/<scene>.json`。

为什么要有分区：`facade-grammar.ts#categoryOf()` 只按高度分（≥65 tower / ≥24 office / 其余 generic），
`urban_village` 这一类从没被分到任何楼。M1 要按真实片区套组件（CBD 玻璃塔 ≠ 城中村握手楼），
所以先把"哪里是什么片区"画出来给人确认（步骤 2 出图），确认后才写进楼数据（步骤 3，另一个写域）。

数据来源（每块写 source）：
- `osm-landuse`：Overpass 拉 landuse / leisure=park / 少量 amenity，按表映射成候选类型；
- `auto-cluster`：楼底面 ≤250m²、与最近邻楼 <3m、高度 12–35m、连片 ≥30 栋 → 握手楼群凸包；
- `manual`：人工锚点（福田 CBD 核心、市民中心、岗厦村）。**只写有证据的**：锚点必须能在
  本场景数据里找到依据（地标坐标 / 具名 OSM 面 / 具名楼群），找不到的写进 `unresolved` 不瞎画。

坐标：场景本地米坐标（与 `<scene>.json` 的楼/路同一套），由 `build_city.frame(origin)` 换算。

重叠规则（`assign_buildings()`，本文件/出图脚本/单测共用的唯一实现）：
1. **来源优先级**：`manual`（人工锚点）与 `auto-cluster`（自动识别的城中村）**优先于** `osm-landuse`。
   理由：CBD 核心这类人工锚点面积大、OSM 的小商业面会把它切碎；若纯按面积小优先，CBD 塔楼会被
   标成"商业街"，违背"真实片区"的目的。
2. 同一优先级内：**面积小的分区优先**（小片区更具体，如某小区盖在某大商业面里）。
先命中者胜，所以每栋楼最多归一个分区。

用法（仓库根目录）：
    python world/tools/build-city/zones.py futian                 # 抓/用缓存 → 写 zones/futian.json
    python world/tools/build-city/zones.py futian --refresh       # 强制重抓 OSM
    python world/tools/build-city/zones.py futian --cache tmp/agents/T-037/landuse-raw.json
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import urllib.parse
import urllib.request
from pathlib import Path

from shapely import STRtree
from shapely.geometry import MultiPolygon, Point, Polygon, shape
from shapely.ops import transform, unary_union

HERE = Path(__file__).resolve().parent
WORLD = HERE.parent.parent
sys.path.insert(0, str(HERE))

import build_city as bc  # noqa: E402 —— 只借 frame() 的投影，不写任何城市数据

ASSETS = WORLD / 'assets' / 'city'

# ---------------------------------------------------------------------------
# 分区类型（常量；加类型必须先问 Lead）
# ---------------------------------------------------------------------------
ZONE_TYPES = (
    'cbd_tower',          # CBD 玻璃幕墙塔楼
    'urban_village',      # 城中村握手楼
    'old_residential',    # 老住宅小区
    'new_residential',    # 新住宅小区
    'commercial_street',  # 商业街 / 商圈
    'industrial',         # 工业 / 厂房
    'civic',              # 政府 / 文化 / 场馆
    'park',               # 公园绿地
)
ZONE_TYPE_ZH = {
    'cbd_tower': 'CBD 塔楼',
    'urban_village': '城中村',
    'old_residential': '老住宅',
    'new_residential': '新住宅',
    'commercial_street': '商业街',
    'industrial': '工业',
    'civic': '政务文化',
    'park': '公园绿地',
}

# 楼型（= facade-grammar.ts 的 BUILDING_CATEGORIES；分区只当背景，楼型由「楼高 + 分区」决定）
BUILDING_CATEGORIES = ('tower', 'office', 'residential', 'urban_village', 'industrial', 'civic', 'landmark', 'generic')

# 分区类型 → 楼型（低层/一般高度的默认去向；具体见 category_for）
ZONE_TO_CATEGORY = {
    'cbd_tower': 'office',
    'commercial_street': 'office',
    'new_residential': 'residential',
    'old_residential': 'residential',
    'urban_village': 'urban_village',
    'industrial': 'industrial',
    'civic': 'civic',
    'park': 'generic',
}

# OSM 标签 → 分区类型（None = 不当作分区）。
LANDUSE_MAP = {
    'commercial': 'commercial_street',
    'retail': 'commercial_street',
    'residential': 'new_residential',   # T-037 返工：用户确认住宅统一当新住宅（old_residential 先不用，等点名）
    'industrial': 'industrial',
    'park': 'park',
    'grass': 'park',
    'forest': 'park',
    'flowerbed': 'park',
    'recreation_ground': 'park',
    'village_green': 'park',
    'construction': None,
    'cemetery': None,
}
AMENITY_MAP = {
    'townhall': 'civic',
    'courthouse': 'civic',
    'community_centre': 'civic',
    'theatre': 'civic',
    'museum': 'civic',
    'marketplace': 'commercial_street',
}

# 城中村自动识别阈值（来自任务书）
VILLAGE_MAX_FOOTPRINT = 250.0     # m²
VILLAGE_MAX_GAP = 3.0             # m
VILLAGE_HEIGHT = (12.0, 35.0)     # m
VILLAGE_MIN_COUNT = 30            # 栋
MIN_ZONE_AREA = 1500.0            # m²，过滤 OSM 里的碎片面


def category_for(zone_type, height):
    """楼型 = 「楼高 + 所在分区」（T-037 返工，用户确认）。纯函数，四条分支：

    1. 住宅分区（新/老住宅）：**不论多高都保持 residential**；
    2. `cbd_tower` / `commercial_street` 分区且 height ≥ 65：**tower**（玻璃塔楼）；
       24–65 按高度推断为 office，24 以下同样落到 office（分区背景是办公/商业底商）；
    3. 其它已识别分区（城中村/工业/政务/公园）：直接用分区对应楼型；
    4. `zone_type is None`（没被分区覆盖）：返回 None，由调用方按现有 `categoryOf(height)` 推断。

    返回值 ∈ BUILDING_CATEGORIES 或 None。
    """
    if zone_type is None:
        return None
    if zone_type in ('new_residential', 'old_residential'):
        return 'residential'
    if zone_type in ('cbd_tower', 'commercial_street'):
        return 'tower' if height >= 65 else 'office'
    return ZONE_TO_CATEGORY.get(zone_type, 'generic')


def inferred_category(height):
    """没有分区时的兜底：与 facade-grammar.ts#categoryOf() 的高度口径一致（≥65 塔楼，≥24 办公，其余通用）。"""
    return 'tower' if height >= 65 else 'office' if height >= 24 else 'generic'


def building_category(zone_type, height):
    """最终楼型：有分区走 category_for，没有则按高度推断。"""
    category = category_for(zone_type, height)
    return category if category is not None else inferred_category(height)


# ---------------------------------------------------------------------------
# OSM 抓取
# ---------------------------------------------------------------------------
def bbox_lonlat(scene_data):
    """场景本地米 bounds → Overpass 的 (south, west, north, east)。"""
    origin = scene_data['origin']
    frame = bc.frame(origin)
    x0, z0, x1, z1 = scene_data['bounds']
    # 反算：x = (lon-origin_lon)*sx → lon = origin + x/sx；z = -(lat-origin_lat)*sz
    latitude = math.radians(origin[1])
    e = 1 - bc.E2 * math.sin(latitude) ** 2
    sx = bc.SEMI_MAJOR / math.sqrt(e) * math.cos(latitude) * math.pi / 180
    sz = bc.SEMI_MAJOR * (1 - bc.E2) / e ** 1.5 * math.pi / 180
    south = origin[1] - z1 / sz
    north = origin[1] - z0 / sz
    west = origin[0] + x0 / sx
    east = origin[0] + x1 / sx
    return (min(south, north), min(west, east), max(south, north), max(west, east))


def fetch_overpass(bbox):
    s, w, n, e = bbox
    box = f'({s:.6f},{w:.6f},{n:.6f},{e:.6f})'
    query = ('[out:json][timeout:180];('
             f'way["landuse"]{box};'
             f'way["leisure"="park"]{box};'
             f'way["amenity"~"^(townhall|courthouse|community_centre|theatre|museum|marketplace)$"]{box};'
             f'node["place"~"^(village|neighbourhood|quarter)$"]{box};'
             ');out geom;')
    data = urllib.parse.urlencode({'data': query}).encode()
    request = urllib.request.Request('https://overpass-api.de/api/interpreter', data=data,
                                     headers={'User-Agent': 'aio-world-zones/1.0 (+https://github.com/mohammadatiq472-source/ai-social-aio-dev)'})
    with urllib.request.urlopen(request, timeout=200) as response:
        return json.loads(response.read())


def load_osm(scene_data, cache: Path, refresh: bool):
    if cache.exists() and not refresh:
        return json.loads(cache.read_text(encoding='utf-8'))
    payload = fetch_overpass(bbox_lonlat(scene_data))
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    return payload


# ---------------------------------------------------------------------------
# 几何工具
# ---------------------------------------------------------------------------
def to_local_polygon(element, to_local):
    geometry = element.get('geometry') or []
    points = [to_local(node['lon'], node['lat']) for node in geometry if 'lon' in node and 'lat' in node]
    if len(points) < 3:
        return None
    polygon = Polygon(points)
    if not polygon.is_valid:
        polygon = polygon.buffer(0)
    if polygon.is_empty:
        return None
    return polygon


def ring_points(ring_coords, ndigits=1):
    coords = [(round(x, ndigits), round(z, ndigits)) for x, z in ring_coords]
    if coords and coords[0] == coords[-1]:
        coords = coords[:-1]
    return coords


def shapes_of(polygon, ndigits=1):
    """Polygon/MultiPolygon → {polygon: 外环, holes: [内环...]}（保留最大面的洞）。

    CBD 是"道路框扣掉住宅/公园"，扣完必然带洞；只存外环会把住宅又吞回去（实测踩过）。
    """
    if isinstance(polygon, MultiPolygon):
        polygon = max(polygon.geoms, key=lambda g: g.area)
    return {
        'polygon': ring_points(polygon.exterior.coords, ndigits),
        'holes': [ring_points(interior.coords, ndigits) for interior in polygon.interiors if len(interior.coords) >= 3],
    }


def to_shapely(zone):
    return Polygon([(x, z) for x, z in zone['polygon']],
                   [[(x, z) for x, z in hole] for hole in zone.get('holes', [])])


# ---------------------------------------------------------------------------
# 来源 1：OSM landuse
# ---------------------------------------------------------------------------
def from_osm(payload, to_local):
    zones = []
    for element in payload.get('elements', []):
        tags = element.get('tags') or {}
        zone_type = None
        if 'landuse' in tags:
            zone_type = LANDUSE_MAP.get(tags['landuse'])
        elif tags.get('leisure') == 'park':
            zone_type = 'park'
        elif 'amenity' in tags:
            zone_type = AMENITY_MAP.get(tags['amenity'])
        if not zone_type:
            continue
        polygon = to_local_polygon(element, to_local)
        if polygon is None or polygon.area < MIN_ZONE_AREA:
            continue
        name = tags.get('name') or ''
        label = tags.get('landuse') or tags.get('leisure') or tags.get('amenity')
        zones.append({
            'id': f'osm-{element["type"]}-{element["id"]}',
            'name': name or f'{ZONE_TYPE_ZH[zone_type]}（未具名）',
            'type': zone_type,
            **shapes_of(polygon.simplify(2.0, preserve_topology=True)),
            'source': 'osm-landuse',
            'confidence': 0.6,
            'note': f'OSM {label}={tags.get(label, "")}'.rstrip('=') + (f'；name={name}' if name else ''),
            '_area': polygon.area,
        })
    return zones


# ---------------------------------------------------------------------------
# 来源 2：城中村自动识别
# ---------------------------------------------------------------------------
def footprint_polygon(building):
    rings = building.get('rings') or []
    if not rings:
        return None
    polygon = Polygon([(x, z) for x, z in rings[0]])
    if not polygon.is_valid:
        polygon = polygon.buffer(0)
    return None if polygon.is_empty else polygon


def detect_villages(scene_data, osm_named_village_polygons):
    buildings = []
    for building in scene_data['buildings']:
        polygon = footprint_polygon(building)
        if polygon is None:
            continue
        buildings.append((building, polygon, polygon.representative_point()))

    low, high = VILLAGE_HEIGHT
    candidates = [(b, p, rp) for (b, p, rp) in buildings
                  if p.area <= VILLAGE_MAX_FOOTPRINT and low <= (b.get('height') or 0) <= high]
    if len(candidates) < VILLAGE_MIN_COUNT:
        return []

    points = [rp for (_, _, rp) in candidates]
    tree = STRtree([p for (_, p, _) in candidates])
    # 邻接：楼底面距离 < 3m（用 envelope 预筛 + 精确距离）
    adjacency = {i: set() for i in range(len(candidates))}
    for i, (_, polygon, _) in enumerate(candidates):
        envelope = polygon.buffer(VILLAGE_MAX_GAP).envelope
        for j in tree.query(envelope):
            j = int(j)
            if j == i or j in adjacency[i]:
                continue
            if polygon.distance(candidates[j][1]) < VILLAGE_MAX_GAP:
                adjacency[i].add(j)
                adjacency[j].add(i)

    seen = set()
    components = []
    for i in range(len(candidates)):
        if i in seen:
            continue
        stack, component = [i], []
        seen.add(i)
        while stack:
            current = stack.pop()
            component.append(current)
            for neighbour in adjacency[current]:
                if neighbour not in seen:
                    seen.add(neighbour)
                    stack.append(neighbour)
        if len(component) >= VILLAGE_MIN_COUNT:
            components.append(component)

    zones = []
    for component in components:
        polys = [candidates[i][1] for i in component]
        merged = unary_union(polys)
        hull = merged.buffer(4.0).convex_hull
        if hull.area < MIN_ZONE_AREA:
            continue
        name = ''
        note_parts = [f'{len(component)} 栋握手楼（底面≤250m²、间距<3m、高 12–35m）凸包外扩 4m']
        for osm_id, osm_poly, osm_name in osm_named_village_polygons:
            if hull.intersection(osm_poly).area > 0.25 * hull.area:
                name = osm_name
                note_parts.append(f'与 OSM 具名面 {osm_id}（{osm_name}）重叠 >25%，沿用其名')
                break
        centroid = hull.representative_point()
        zones.append({
            'id': f'auto-village-{int(centroid.x)}-{int(centroid.y)}',
            'name': name or f'城中村候选（{len(component)} 栋）',
            'type': 'urban_village',
            **shapes_of(hull.simplify(1.5, preserve_topology=True)),
            'source': 'auto-cluster',
            'confidence': 0.65 if name else 0.45,
            'note': '；'.join(note_parts),
            '_area': hull.area,
        })
    return zones


# ---------------------------------------------------------------------------
# 来源 3：人工锚点（只画有证据的）
# ---------------------------------------------------------------------------
def landmark_rings(scene_data, name_part):
    rings = []
    for building in scene_data['buildings']:
        if name_part in (building.get('name') or ''):
            polygon = footprint_polygon(building)
            if polygon is not None:
                rings.append(polygon)
    return rings


def cbd_frame(scene_data, anchor):
    """用四条主干道（宽 ≥ 12m）的实际坐标夹出 CBD 矩形，返回 (Polygon, 说明文字)。

    取法（可复算）：东西向干道里，跨过 anchor.x 的按 z 分成南北两组，各取"夹得最近又跨得够宽"的一条；
    南北向干道里，跨过 anchor.z 的按 x 分成东西两组，各取一条。四条路的坐标即矩形四边。
    """
    ns, ew = [], []
    for road in scene_data['roads']:
        if road['walkway'] or road['width'] < 12 or len(road['points']) < 2:
            continue
        xs = [point[0] for point in road['points']]
        zs = [point[1] for point in road['points']]
        if max(xs) - min(xs) >= max(zs) - min(zs):
            if min(xs) <= anchor.x <= max(xs):
                ew.append((sum(zs) / len(zs), max(xs) - min(xs), road['width']))
        else:
            if min(zs) <= anchor.y <= max(zs):
                ns.append((sum(xs) / len(xs), max(zs) - min(zs), road['width']))

    def pick(candidates, side):
        """side=-1 取坐标小于锚点的一侧（北/西），+1 取大于的一侧（南/东）。"""
        filtered = [item for item in candidates if (item[0] - (anchor.y if candidates is ew else anchor.x)) * side > 0]
        if not filtered:
            return None
        # 先要跨得够宽（≥300m），再取离锚点最近的
        wide = [item for item in filtered if item[1] >= 300]
        pool = wide or filtered
        return min(pool, key=lambda item: abs(item[0] - (anchor.y if candidates is ew else anchor.x)))

    north = pick(ew, -1)
    south = pick(ew, +1)
    west = pick(ns, -1)
    east = pick(ns, +1)
    if not all((north, south, west, east)):
        fallback = anchor.buffer(600).envelope
        return Polygon([(fallback.bounds[0], fallback.bounds[1]), (fallback.bounds[2], fallback.bounds[1]),
                        (fallback.bounds[2], fallback.bounds[3]), (fallback.bounds[0], fallback.bounds[3])]), '缺主干道，按 600m 方框兜底'
    z_north, z_south = north[0], south[0]
    x_west, x_east = west[0], east[0]
    polygon = Polygon([(x_west, z_north), (x_east, z_north), (x_east, z_south), (x_west, z_south)])
    note = (f'北 z={z_north:.0f}（宽{north[2]:.0f}m）· 南 z={z_south:.0f}· 西 x={x_west:.0f}· 东 x={x_east:.0f}，'
            f'范围 {x_east - x_west:.0f}×{z_south - z_north:.0f}m')
    return polygon, note


def cbd_frame_wide(scene_data, anchor):
    """T-055 后海：每条边取「跨度最大」的主干道（≥300m），说明文字里带 way id。

    为什么不用 `cbd_frame`（取离锚点最近的宽路）：春笋在后海片区的东北角，最近的南北向宽路
    落在片区内部（实测围出 21m×1460m 的细条，只盖 1 栋楼）。跨度最大的路才是片区边界大道
    （后海大道/滨海大道这类），也同样是"数据里的真实道路坐标"，不是手画。
    """
    ns, ew = [], []
    for road in scene_data['roads']:
        if road['walkway'] or road['width'] < 12 or len(road['points']) < 2:
            continue
        xs = [point[0] for point in road['points']]
        zs = [point[1] for point in road['points']]
        if max(xs) - min(xs) >= max(zs) - min(zs):
            if min(xs) <= anchor.x <= max(xs):
                ew.append((sum(zs) / len(zs), max(xs) - min(xs), road['id']))
        else:
            if min(zs) <= anchor.y <= max(zs):
                ns.append((sum(xs) / len(xs), max(zs) - min(zs), road['id']))

    def widest(candidates, coord, side):
        pool = [item for item in candidates if (item[0] - coord) * side > 0 and item[1] >= 300]
        if not pool:
            return None
        return max(pool, key=lambda item: (item[1], -abs(item[0] - coord)))

    north = widest(ew, anchor.y, -1)
    south = widest(ew, anchor.y, +1)
    west = widest(ns, anchor.x, -1)
    east = widest(ns, anchor.x, +1)
    if not all((north, south, west, east)):
        fallback = anchor.buffer(600).envelope
        return Polygon([(fallback.bounds[0], fallback.bounds[1]), (fallback.bounds[2], fallback.bounds[1]),
                        (fallback.bounds[2], fallback.bounds[3]), (fallback.bounds[0], fallback.bounds[3])]), '缺主干道，按 600m 方框兜底'
    polygon = Polygon([(west[0], north[0]), (east[0], north[0]), (east[0], south[0]), (west[0], south[0])])
    note = (f'北 z={north[0]:.0f}（{north[2]}，跨{north[1]:.0f}m）· 南 z={south[0]:.0f}（{south[2]}，跨{south[1]:.0f}m）· '
            f'西 x={west[0]:.0f}（{west[2]}，跨{west[1]:.0f}m）· 东 x={east[0]:.0f}（{east[2]}，跨{east[1]:.0f}m），'
            f'范围 {east[0] - west[0]:.0f}×{south[0] - north[0]:.0f}m')
    return polygon, note


def manual_anchors(scene_data, osm_named_village_polygons, osm_zones, unresolved):
    zones = []

    # 福田 CBD 核心：四边主干道围合（深南—滨河—新洲—彩田），再扣掉住宅/公园/政务/工业等非 CBD 面。
    # 为什么扣：CBD 规划框里夹着中海华庭/城中雅苑/发展兴苑等住宅小区；纯几何框会把它们吞进 CBD，
    # 旧凸包就是这样把 189 栋 <24m 的住宅算成了塔楼（Lead 反馈）。
    pafc = landmark_rings(scene_data, '平安金融中心')
    if pafc:
        anchor = unary_union(pafc).centroid
        box_polygon, note_box = cbd_frame(scene_data, anchor)
        subtract_types = {'new_residential', 'old_residential', 'park', 'civic', 'industrial'}
        subtract = [to_shapely(zone) for zone in osm_zones if zone['type'] in subtract_types]
        polygon = box_polygon
        if subtract:
            polygon = box_polygon.difference(unary_union(subtract))
            if isinstance(polygon, MultiPolygon):
                polygon = max(polygon.geoms, key=lambda g: g.area)
        zones.append({
            'id': 'futian-cbd',
            'name': '福田 CBD 核心',
            'type': 'cbd_tower',
            **shapes_of(polygon.simplify(2.0, preserve_topology=True)),
            'source': 'manual',
            'confidence': 0.75,
            'note': f'道路围合（{note_box}），并扣掉已识别的住宅/公园/政务/工业面 {len(subtract)} 块；以平安金融中心为中心',
            '_area': polygon.area,
        })
    else:
        unresolved.append({'name': '福田 CBD 核心', 'reason': '场景里找不到「平安金融中心」楼，无法定位'})

    # 市民中心：数据里有 roofWave 地标（center/halfLength/halfWidth/yaw）
    centers = [scene_data.get('landmark'), *(scene_data.get('landmarks') or [])]
    civic = None
    for landmark in centers:
        if landmark and '市民中心' in (landmark.get('name') or '') and landmark.get('roofWave'):
            civic = landmark
            break
    if civic:
        roof = civic['roofWave']
        cx, cz = roof['center']
        half_length, half_width, yaw = roof['halfLength'], roof['halfWidth'], roof.get('yaw', 0.0)
        cos, sin = math.cos(yaw), math.sin(yaw)
        corner = lambda u, v: (cx + u * cos - v * sin, cz + u * sin + v * cos)
        ring = [corner(-half_length, -half_width), corner(half_length, -half_width),
                corner(half_length, half_width), corner(-half_length, half_width)]
        polygon = Polygon(ring).buffer(30)
        zones.append({
            'id': 'civic-center',
            'name': '市民中心',
            'type': 'civic',
            **shapes_of(polygon),
            'source': 'manual',
            'confidence': 0.9,
            'note': f'数据内 roofWave 地标「{civic["name"]}」屋顶矩形外扩 30m',
            '_area': polygon.area,
        })
    else:
        unresolved.append({'name': '市民中心', 'reason': '场景里没有 roofWave 地标'})

    # 城中村人工锚点：只有 OSM 具名面命中的才画
    wanted = ['岗厦村', '皇岗村', '下沙村', '上沙村', '沙尾村', '石厦村', '新洲村', '水围村']
    drawn = set()
    for osm_id, osm_poly, osm_name in osm_named_village_polygons:
        if osm_name in wanted:
            zones.append({
                'id': f'village-{osm_name}',
                'name': osm_name,
                'type': 'urban_village',
                **shapes_of(osm_poly.simplify(1.5, preserve_topology=True)),
                'source': 'manual',
                'confidence': 0.8,
                'note': f'人工锚点，依据 OSM 具名面 {osm_id}（landuse=residential，name={osm_name}）',
                '_area': osm_poly.area,
            })
            drawn.add(osm_name)
    for name in wanted:
        if name not in drawn:
            unresolved.append({
                'name': name,
                'reason': '本场景 bbox 内无 OSM 具名面、无楼群证据（多在场景边界外），按「不许瞎画」跳过，待全深圳扩展时补',
            })
    return zones


def osm_named_polygons(payload, to_local, matches):
    """OSM way 里 `matches(name, tags)` 为真的具名面 → [(osm_id, name, tags, polygon)]。

    T-055 用：南山锚点的依据必须是 OSM 具名面或场景内的具名楼群，不按印象画圈。
    """
    found = []
    for element in payload.get('elements', []):
        if element.get('type') != 'way':
            continue
        tags = element.get('tags') or {}
        name = tags.get('name') or ''
        if not name or not matches(name, tags):
            continue
        polygon = to_local_polygon(element, to_local)
        if polygon is not None and not polygon.is_empty:
            found.append((f'{element["type"]}-{element["id"]}', name, tags, polygon))
    return found


def large_parts(polygon, threshold=MIN_ZONE_AREA):
    """MultiPolygon → 面积 ≥ threshold 的各块（按面积降序）；单块直接返回。"""
    if isinstance(polygon, MultiPolygon):
        inside = [part for part in polygon.geoms if part.area >= threshold]
        return sorted(inside, key=lambda part: -part.area)
    return [polygon] if polygon.area >= threshold else []


def small_building_count(scene_data, polygon):
    """分区内"还像握手楼"的楼数：底面≤250m²、高 12–35m（白石洲"核实剩余"用）。"""
    low, high = VILLAGE_HEIGHT
    count = 0
    for building in scene_data['buildings']:
        height = building.get('height') or 0
        if not (low <= height <= high):
            continue
        footprint = footprint_polygon(building)
        if footprint is None or footprint.area > VILLAGE_MAX_FOOTPRINT:
            continue
        if polygon.contains(footprint.representative_point()):
            count += 1
    return count


def manual_anchors_nanshan(scene_data, payload, to_local, osm_named_villages, osm_zones, unresolved):
    """南山人工锚点（T-055），每个 note 写数据依据。

    和福田一样只画有证据的：
    - 后海中心区：以「春笋（中国华润大厦）」楼为锚，取四条主干道围合，再扣掉住宅/公园/政务/工业面；
    - 白石洲 / 南头古城 / 大冲：OSM 具名面（白石洲两块 residential、南头古城 quarter、华润城各期）；
    - 科技园：OSM 具名 commercial 面里带「科技/软件/高新/创新/孵化/研发」的块合并；
      注意按已拍板的 `category_for()`，商业街分区 ≥65m 仍是 tower（<24m 才会从 generic 变 office）；
    - 蛇口老街：本场景 bbox 南界 22.505°，老街在 22.48° 左右，场景外 → unresolved。
    """
    zones = []

    # ① 后海中心区（cbd_tower）：春笋 + 道路围合
    chunsun = landmark_rings(scene_data, '春笋')
    if chunsun:
        anchor = unary_union(chunsun).centroid
        box_polygon, note_box = cbd_frame_wide(scene_data, anchor)
        subtract_types = {'new_residential', 'old_residential', 'park', 'civic', 'industrial'}
        subtract = [to_shapely(zone) for zone in osm_zones if zone['type'] in subtract_types]
        polygon = box_polygon
        if subtract:
            polygon = box_polygon.difference(unary_union(subtract))
            if isinstance(polygon, MultiPolygon):
                polygon = max(polygon.geoms, key=lambda geometry: geometry.area)
        zones.append({
            'id': 'houhai-cbd',
            'name': '后海中心区',
            'type': 'cbd_tower',
            **shapes_of(polygon.simplify(2.0, preserve_topology=True)),
            'source': 'manual',
            'confidence': 0.75,
            'note': f'道路围合（{note_box}），扣掉已识别的住宅/公园/政务/工业面 {len(subtract)} 块；以春笋（中国华润大厦）为中心',
            '_area': polygon.area,
        })
    else:
        unresolved.append({'name': '后海中心区', 'reason': '场景里找不到「春笋」楼，无法定位'})

    # ② 白石洲（urban_village）：两块 OSM 具名 residential 面 + 核实剩余小楼
    baishizhou = osm_named_polygons(payload, to_local, lambda name, tags: name == '白石洲')
    if baishizhou:
        polygon = unary_union([item[3] for item in baishizhou])
        if isinstance(polygon, MultiPolygon):
            polygon = max(polygon.geoms, key=lambda geometry: geometry.area)
        remaining = small_building_count(scene_data, polygon)
        zones.append({
            'id': 'village-白石洲',
            'name': '白石洲',
            'type': 'urban_village',
            **shapes_of(polygon.simplify(1.5, preserve_topology=True)),
            'source': 'manual',
            'confidence': 0.8,
            'note': (f'人工锚点，依据 OSM 具名面 {"、".join(item[0] for item in baishizhou)}（landuse=residential）；'
                     f'大部分已拆（绿景白石洲在建），场景内仍剩 {remaining} 栋 12–35m 小楼'),
            '_area': polygon.area,
        })
    else:
        unresolved.append({'name': '白石洲', 'reason': 'OSM 无具名面，且 12–35m 小楼群不足以定位'})

    # ③ 南头古城（urban_village）：OSM landuse=residential + place=quarter 具名面
    nantou = osm_named_polygons(payload, to_local, lambda name, tags: name == '南头古城')
    if nantou:
        polygon = unary_union([item[3] for item in nantou])
        if isinstance(polygon, MultiPolygon):
            polygon = max(polygon.geoms, key=lambda geometry: geometry.area)
        tags = nantou[0][2]
        zones.append({
            'id': 'village-南头古城',
            'name': '南头古城',
            'type': 'urban_village',
            **shapes_of(polygon.simplify(1.5, preserve_topology=True)),
            'source': 'manual',
            'confidence': 0.8,
            'note': (f'人工锚点，依据 OSM 具名面 {nantou[0][0]}'
                     f'（landuse={tags.get("landuse", "")}、place={tags.get("place", "")}）'),
            '_area': polygon.area,
        })
    else:
        unresolved.append({'name': '南头古城', 'reason': 'OSM 无具名面'})

    # ④ 大冲（new_residential）：已改造为华润城，OSM 按华润城各期/大冲*花园具名
    dachong = osm_named_polygons(
        payload, to_local,
        lambda name, tags: name in ('大冲新城花园', '大冲都市花园', '大冲城市花园') or name.startswith('华润城·润'))
    if dachong:
        polygon = unary_union([item[3] for item in dachong])
        parts = large_parts(polygon)
        if parts:
            merged = parts[0] if len(parts) == 1 else unary_union(parts)
            names = sorted({item[1] for item in dachong})
            zones.append({
                'id': 'dachong-huarent',
                'name': '大冲（华润城）',
                'type': 'new_residential',
                **shapes_of(merged.simplify(1.5, preserve_topology=True)),
                'source': 'manual',
                'confidence': 0.75,
                'note': (f'人工锚点，大冲已改造为华润城；依据 OSM 具名 residential 面 {len(dachong)} 块'
                         f'（{names[0]} … {names[-1]}）'),
                '_area': merged.area,
            })
    else:
        unresolved.append({'name': '大冲', 'reason': 'OSM 无大冲村/华润城具名面'})

    # ⑤ 科技园（office 为主）：OSM 具名 commercial 面里带科技/软件/高新/创新/孵化/研发的块
    tech_names = ('科技', '软件', '高新', '创新', '孵化', '研发')
    tech = osm_named_polygons(
        payload, to_local,
        lambda name, tags: tags.get('landuse') == 'commercial' and any(key in name for key in tech_names))
    if tech:
        merged = unary_union([item[3] for item in tech]).buffer(4.0)
        parts = large_parts(merged)
        for index, part in enumerate(parts[:6]):
            # 用与该块重叠最多的具名面当区名，保证"名字有据"。
            best_name = max(tech, key=lambda item: item[3].intersection(part).area)[1]
            zones.append({
                'id': f'tech-park-{index}',
                'name': f'科技园·{best_name}',
                'type': 'commercial_street',
                **shapes_of(part.simplify(1.5, preserve_topology=True)),
                'source': 'manual',
                'confidence': 0.65,
                'note': (f'依据 OSM 具名 commercial 面 {len(tech)} 块中与本站相邻的部分（{best_name}）；'
                         f'按已拍板 category_for，商业街 ≥65m 仍为 tower，<24m 由 generic 变 office'),
                '_area': part.area,
            })
    else:
        unresolved.append({'name': '科技园', 'reason': 'OSM 无具名 commercial 面'})

    # ⑥ 蛇口老街：场景 bbox 外
    unresolved.append({
        'name': '蛇口老街',
        'reason': '本场景 bbox 南界 22.505°，蛇口老街在 22.48° 左右（场景外）；无 OSM 具名面/楼群证据，待全深圳扩展时补',
    })
    return zones


def manual_anchors_for(scene, scene_data, payload, to_local, osm_named_villages, osm_zones, unresolved):
    """按场景分派人工锚点；福田路径一个字不改（输出必须与 T-037 逐字节一致）。"""
    if scene == 'nanshan':
        return manual_anchors_nanshan(scene_data, payload, to_local, osm_named_villages, osm_zones, unresolved)
    return manual_anchors(scene_data, osm_named_villages, osm_zones, unresolved)


# ---------------------------------------------------------------------------
# 合并 / 归类 / 统计
# ---------------------------------------------------------------------------
ZONE_SOURCE_PRIORITY = {'manual': 0, 'auto-cluster': 0, 'osm-landuse': 1}


def assign_buildings(scene_data, zones):
    """每栋楼归到哪个分区：先按来源优先级（人工/自动锚点优先于 OSM），同级再按面积小优先。
    点落在外环内即命中。返回 {building_index: zone_id}。"""
    prepared = []
    for zone in zones:
        polygon = to_shapely(zone)
        priority = ZONE_SOURCE_PRIORITY.get(zone['source'], 2)
        prepared.append(((priority, polygon.area), zone['id'], polygon))
    prepared.sort(key=lambda item: item[0])
    assignment = {}
    for index, building in enumerate(scene_data['buildings']):
        polygon = footprint_polygon(building)
        if polygon is None:
            continue
        point = polygon.representative_point()
        for _, zone_id, zone_polygon in prepared:
            if zone_polygon.contains(point):
                assignment[index] = zone_id
                break
    return assignment


def merge_zones(zones):
    """去重 id、按面积降序输出（面积大的先画/先列，便于人读）。"""
    unique = {}
    for zone in zones:
        unique[zone['id']] = zone
    ordered = sorted(unique.values(), key=lambda z: -z['_area'])
    return ordered


def stats(scene_data, zones, assignment, unresolved):
    by_type = {}
    buildings_by_type = {}
    buildings_by_category = {}
    tall_total = 0
    tall_tower = 0
    tall_in = {'cbd_tower': 0, 'commercial_street': 0, 'other': 0}
    for zone in zones:
        by_type[zone['type']] = by_type.get(zone['type'], 0) + 1
    zone_by_id = {zone['id']: zone for zone in zones}
    for index, building in enumerate(scene_data['buildings']):
        zone_id = assignment.get(index)
        zone_type = zone_by_id[zone_id]['type'] if zone_id else None
        height = building.get('height') or 0
        category = building_category(zone_type, height)
        buildings_by_category[category] = buildings_by_category.get(category, 0) + 1
        if zone_type:
            buildings_by_type[zone_type] = buildings_by_type.get(zone_type, 0) + 1
        if height >= 100:
            tall_total += 1
            if category == 'tower':
                tall_tower += 1
            tall_in[zone_type if zone_type in tall_in else 'other'] += 1
    by_source = {}
    for zone in zones:
        by_source[zone['source']] = by_source.get(zone['source'], 0) + 1
    # 自动识别的城中村与人工锚点对得上几个（同 id 名 / 多边形交集 >25%）
    auto = [z for z in zones if z['source'] == 'auto-cluster']
    manual_villages = [z for z in zones if z['source'] == 'manual' and z['type'] == 'urban_village']
    matches = []
    for manual in manual_villages:
        manual_polygon = to_shapely(manual)
        for candidate in auto:
            candidate_polygon = to_shapely(candidate)
            if candidate_polygon.intersection(manual_polygon).area > 0.25 * min(candidate_polygon.area, manual_polygon.area):
                matches.append({'manual': manual['name'], 'auto': candidate['name']})
    return {
        'zones_total': len(zones),
        'zones_by_type': by_type,
        'buildings_total': len(scene_data['buildings']),
        'buildings_covered': len(assignment),
        'buildings_uncovered': len(scene_data['buildings']) - len(assignment),
        'buildings_by_type': buildings_by_type,
        'buildings_by_category': buildings_by_category,
        'tall_100m': {'total': tall_total, 'as_tower': tall_tower, 'zone_split': tall_in},
        'zones_by_source': by_source,
        'auto_vs_manual_matches': matches,
        'unresolved_anchors': unresolved,
    }


def build_scene(scene: str, cache: Path, refresh: bool):
    scene_data = json.loads((ASSETS / f'{scene}.json').read_text(encoding='utf-8'))
    to_local = bc.frame(scene_data['origin'])
    payload = load_osm(scene_data, cache, refresh)

    unresolved = []
    osm_zones = from_osm(payload, to_local)
    # OSM 里的具名城中村面（landuse=residential 且名字带“村”）→ 给自动识别沿用名字 / 人工锚点直接用
    osm_named_villages = []
    for element in payload.get('elements', []):
        tags = element.get('tags') or {}
        name = tags.get('name') or ''
        if tags.get('landuse') == 'residential' and name.endswith('村'):
            polygon = to_local_polygon(element, to_local)
            if polygon is not None:
                osm_named_villages.append((f'{element["type"]}-{element["id"]}', polygon, name))

    auto_zones = detect_villages(scene_data, osm_named_villages)
    manual_zones = manual_anchors_for(scene, scene_data, payload, to_local, osm_named_villages, osm_zones, unresolved)

    zones = merge_zones(osm_zones + auto_zones + manual_zones)
    assignment = assign_buildings(scene_data, zones)
    summary = stats(scene_data, zones, assignment, unresolved)

    output = {
        'version': 1,
        'scene': scene,
        'zones': [{key: value for key, value in zone.items() if key != '_area'} for zone in zones],
    }
    out_path = ASSETS / 'zones' / f'{scene}.json'
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(output, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return out_path, summary


def main():
    parser = argparse.ArgumentParser(description='片区分区（T-037 步骤 1）')
    parser.add_argument('scene', nargs='?', default='futian')
    parser.add_argument('--refresh', action='store_true', help='强制重抓 OSM')
    parser.add_argument('--cache', default=str(WORLD.parent / 'tmp' / 'agents' / 'T-037' / 'landuse-raw.json'))
    args = parser.parse_args()
    out_path, summary = build_scene(args.scene, Path(args.cache), args.refresh)
    print(f'zones → {out_path}', flush=True)
    print('SUMMARY', json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()