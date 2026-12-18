"""建筑识别：把每个 GloBFP 体块匹配到现实中对应的 OSM 建筑，输出 `assets/city/ident/<scene>.json`。

契约见 `docs/world/建筑识别与重建-总计划.md` §2.1。三条必须遵守的硬约束：

1. **投影只有一份**：`build_city.py#frame(origin)`。两份投影会差几十米，匹配全错还查不出来。
2. **building id 是绝对钥匙**：输出以场景 JSON / 瓦片里的 `buildings[].id` 为键；地标与补充建筑
   （`way/…`）的 rings 直接来自 OSM，所以它们的匹配是**身份匹配**（同一 id），不靠几何猜。
3. **确定性**：同一输入两次运行逐字节相同（排序 + 固定浮点舍入 + 紧凑序列化）。

匹配五档（§2.1 原文实现）：
    exact     IoU ≥ 0.55
    contained overlap ≥ 0.6 且面积比 ≥ 0.75（一方基本包含另一方）
    partial   overlap ≥ 0.3
    nearest   无重叠但质心距 ≤ 15m
    none      都没有（键仍然写，方便统计覆盖率）

`overlap` 的口径是 **交集 / GloBFP 面积**（契约里的注释），所以 `contained` 的 overlap 对
"GloBFP 比 OSM 大"的情况会偏小——那正是面积比 ≥ 0.75 这条要一起判的原因。

一个 OSM 建筑对应多个 GloBFP 碎片（商场被切成几块很常见）时：全部继承名字，面积最大的一块
`shared: false`，其余 `shared: true`。

人工绑定见 `data/manual-landmarks.json`：用户给的 21 栋参考建筑里有一批 OSM 只有"1号楼/南塔"
这类名字，或场景裁片里根本没有它的轮廓；这些靠 way id / 锚点坐标显式绑定，`nameSource`
区分 `landmark-file`（场景 JSON 自带名字）/ `manual`（人工表）/ `osm`（OSM 标签）。

用法（仓库根目录）：
    python world/tools/build-city/identify/identify.py --scene futian
    python world/tools/build-city/identify/identify.py --scene nanshan --check
    python world/tools/build-city/identify/identify.py --report
    python world/tools/build-city/identify/identify.py --all
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BC = HERE.parent
WORLD = BC.parent.parent
SOURCE = BC / 'source'
ASSETS = WORLD / 'assets' / 'city'
IDENT = ASSETS / 'ident'
sys.path.insert(0, str(BC))

import build_city as bc  # noqa: E402

from shapely.geometry import Polygon, box  # noqa: E402
from shapely.ops import transform, unary_union  # noqa: E402

try:  # shapely 2.x
    from shapely import STRtree
except ImportError:  # pragma: no cover - 仓库其余脚本也是 2.x
    from shapely.strtree import STRtree

# 场景 → 输入。`osm` 是**建筑轮廓**（不是 `SCENES[].inputs` 里那份道路数据，见 README）。
# 南山两份 `source/*-buildings-osm.json` 是 Overpass 原始响应：仓库里只有福田的建筑是 GeoJSON。
#
# 福田用**外扩 300m 的裁片**（`futian-osm-margin.geojson`，见 `source/README-futian-margin.md`），
# 不是按 bbox 精确裁的 `futian-osm.geojson`：精确裁片把边缘整栋楼裁掉了（能源大厦双塔、音乐厅），
# 具名候选只有 229 个；外扩裁片 505 个。**场景 bounds 不变**——候选变多不会让体块多出来，
# 只是让"这块体块到底是谁"有更多正确答案可挑。
SCENE_INPUTS = {
    'futian': {'osm': 'futian-osm-margin.geojson', 'city': 'futian.json'},
    'nanshan': {'osm': 'nanshan-5x5-buildings-osm.json', 'city': 'nanshan.json'},
    'nanshan-wide': {'osm': 'nanshan-wide-buildings-osm.json',
                     'city': 'nanshan-wide/index.json', 'tiles': 'nanshan-wide'},
}

MANUAL_FILE = HERE / 'data' / 'manual-landmarks.json'

# 候选集外扩容差（米）：§2.1 "候选集：两个包围盒相交（外扩 3m 容差）"。
CANDIDATE_BUFFER = 3.0
# nearest 档的质心距上限（米）。
NEAREST_RADIUS = 15.0

TAG_KEYS = ('name', 'name:zh', 'name:zh-Hans', 'name:zh-Hant', 'name:en', 'official_name',
            'alt_name', 'old_name', 'addr:housename', 'wikidata', 'wikimedia_commons',
            'wikipedia', 'height', 'building:levels', 'building', 'amenity', 'building:material',
            'roof:shape', 'roof:colour', 'roof:material', 'tourism', 'shop', 'leisure', 'office')

# OSM 标签 → 用途分类（计划 §2.4 的 `kind` 口径）。先看 amenity/tourism/shop/leisure/office，
# 再看 building=*：OSM 的 building=commercial 既可能是写字楼也可能是商场，有 amenity/shop 时以它为准。
KIND_BY_VALUE = {
    'apartments': 'residential', 'residential': 'residential', 'house': 'residential',
    'detached': 'residential', 'semidetached_house': 'residential', 'terrace': 'residential',
    'bungalow': 'residential', 'dormitory': 'residential',
    'office': 'office', 'commercial': 'office',
    'hotel': 'hotel', 'hostel': 'hotel', 'guest_house': 'hotel', 'motel': 'hotel',
    'retail': 'mall', 'supermarket': 'mall', 'mall': 'mall', 'department_store': 'mall',
    'marketplace': 'mall',
    'public': 'civic', 'civic': 'civic', 'government': 'civic', 'townhall': 'civic',
    'museum': 'civic', 'library': 'civic', 'theatre': 'civic', 'arts_centre': 'civic',
    'community_centre': 'civic', 'exhibition_centre': 'civic', 'stadium': 'civic',
    'sports_centre': 'civic',
    'school': 'education', 'university': 'education', 'college': 'education',
    'kindergarten': 'education', 'research': 'education',
    'hospital': 'medical', 'clinic': 'medical', 'doctors': 'medical', 'healthcare': 'medical',
    'industrial': 'industrial', 'warehouse': 'industrial', 'factory': 'industrial',
    'manufacture': 'industrial', 'hangar': 'industrial',
    'train_station': 'transport', 'transportation': 'transport', 'bus_station': 'transport',
    'airport': 'transport', 'terminal': 'transport', 'parking': 'transport',
    'yes': 'other',
}
KIND_PRIORITY_KEYS = ('amenity', 'tourism', 'shop', 'leisure', 'office', 'building')

# 这些 OSM 要素**不是地面建筑**：地下车站箱体（`location=underground`、`layer=-1`、
# `building:levels=0`）、构筑物（`man_made=*`）、站台/出入口。它们是 OSM 里合法存在的要素，
# 但场景是"地表体块"模型：把 `市民中心站` 的名字贴到地面上的写字楼体块上是错的。
# 判据写成白名单反面（明确排除），不是"只留 building=yes"——那会把 `building=commercial`
# 这类正常的建筑类型也一起丢掉。
NON_BUILDING_MAN_MADE = {'tower', 'mast', 'storage_tank', 'silo', 'water_tower', 'pier',
                         'breakwater', 'pipeline', 'groyne', 'dyke', 'embankment', 'bridge'}
NON_BUILDING_BUILDING = {'subway_entrance', 'platform', 'roof', 'carport', 'bridge', 'no'}


def is_non_building(tags):
    """判据只看会和"地表建筑"冲突的标签；返回 (bool, 原因) 便于 stats 上报。"""
    building = (tags.get('building') or '').strip()
    if building in NON_BUILDING_BUILDING:
        return True, f'building={building}'
    location = (tags.get('location') or '').strip()
    if location in ('underground', 'underground_passage'):
        return True, 'location=underground'
    layer = str(tags.get('layer') or '').strip()
    if layer.startswith('-'):
        return True, 'layer<0'
    if str(tags.get('building:levels') or '').strip() in ('0', '-1', '-2'):
        return True, 'building:levels<=0'
    man_made = (tags.get('man_made') or '').strip()
    if man_made in NON_BUILDING_MAN_MADE and building in ('', 'yes'):
        return True, f'man_made={man_made}'
    return False, ''


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_text(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def rel(path):
    """仓库相对路径（正斜杠）：输出里不写本机绝对路径，否则换台机器就不是同一份产物。"""
    try:
        return Path(path).resolve().relative_to(WORLD).as_posix()
    except ValueError:
        return Path(path).as_posix()


def parse_metres(value):
    """`height` 标签 → 米。OSM 里见过 `35`、`35 m`、`~40`、`40.5m`；解析不出来就当没这个键。"""
    if value is None:
        return None
    match = re.search(r'(\d+(?:\.\d+)?)', str(value))
    if not match:
        return None
    number = float(match.group(1))
    return round(number, 2) if number > 0 else None


def parse_levels(value):
    if value is None:
        return None
    match = re.search(r'(-?\d+)', str(value))
    if not match:
        return None
    number = int(match.group(1))
    return number if number > 0 else None


def classify(tags):
    for key in KIND_PRIORITY_KEYS:
        value = tags.get(key)
        if isinstance(value, str) and value in KIND_BY_VALUE:
            return KIND_BY_VALUE[value]
    return 'other'


def name_of(tags):
    """OSM 展示名：优先 `name`，其次中文名；`name:en` 单独放 nameEn 不参与命名。"""
    for key in ('name', 'name:zh', 'name:zh-Hans'):
        value = (tags.get(key) or '').strip()
        if value:
            return value
    return None


class OsmBuilding:
    """一条 OSM 建筑轮廓（局部米制坐标）。"""

    __slots__ = ('osm_id', 'tags', 'geometry')

    def __init__(self, osm_id, tags, geometry):
        self.osm_id = osm_id
        self.tags = tags
        self.geometry = geometry


def load_osm_buildings(path):
    """读 OSM 建筑轮廓，支持两种形态（都是仓库里真实存在的）：

    1. GeoJSON FeatureCollection（`futian-osm.geojson`，侦察阶段已把 relation 摊平成 way）；
    2. Overpass 原始响应（`*-buildings-osm.json`，`out geom` 的 way 带坐标）。

    MultiPolygon 先并成一个几何：一个 OSM 要素对应一个"建筑"，拆成多个候选会让同一栋楼
    在输出里竞争两次，`shared` 统计也会失真。
    """
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    out, skipped = [], 0
    excluded = {}
    snapshot = (data.get('osm3s') or {}).get('timestamp_osm_base')
    features = data.get('features')
    if features is not None:
        for feature in features:
            properties = feature.get('properties') or {}
            if not properties.get('building') or properties['building'] == 'no':
                continue
            non_building, reason = is_non_building(properties)
            if non_building:
                excluded[reason] = excluded.get(reason, 0) + 1
                continue
            shape = feature.get('geometry') or {}
            geometry = _geometry_from_geojson(shape)
            if geometry is None:
                skipped += 1
                continue
            osm_id = feature.get('id') or f"way/{properties.get('osm_id')}"
            out.append(OsmBuilding(osm_id, properties, geometry))
        return out, {'format': 'geojson', 'skipped': skipped, 'excluded': excluded,
                     'snapshot': snapshot}
    for element in data.get('elements') or []:
        if element.get('type') != 'way':
            skipped += 1
            continue
        tags = element.get('tags') or {}
        if not tags.get('building') or tags['building'] == 'no':
            continue
        non_building, reason = is_non_building(tags)
        if non_building:
            excluded[reason] = excluded.get(reason, 0) + 1
            continue
        coordinates = element.get('geometry') or []
        if len(coordinates) < 4:
            skipped += 1
            continue
        ring = [(float(point['lon']), float(point['lat'])) for point in coordinates]
        if ring[0] != ring[-1]:
            ring.append(ring[0])
        polygon = Polygon(ring)
        if not polygon.is_valid or polygon.area <= 0:
            skipped += 1
            continue
        out.append(OsmBuilding(f"way/{element['id']}", tags, polygon))
    return out, {'format': 'overpass', 'skipped': skipped, 'excluded': excluded,
                 'snapshot': snapshot}


def _geometry_from_geojson(shape):
    kind = shape.get('type')
    if kind == 'Polygon':
        rings = shape.get('coordinates') or []
        if not rings:
            return None
        polygon = Polygon(rings[0], rings[1:])
        return polygon if polygon.is_valid and polygon.area > 0 else None
    if kind == 'MultiPolygon':
        parts = [Polygon(rings[0], rings[1:]) for rings in shape.get('coordinates') or []]
        parts = [part for part in parts if part.is_valid and part.area > 0]
        if not parts:
            return None
        return unary_union(parts) if len(parts) > 1 else parts[0]
    return None


def polygon_from_rings(rings):
    polygon = Polygon(rings[0], rings[1:])
    if not polygon.is_valid:
        polygon = polygon.buffer(0)
    return polygon


def load_city_buildings(scene):
    """读场景运行数据里的建筑（含 id / rings / 可选 name）。wide 走瓦片索引。

    为什么不用 GloBFP 原始 GeoJSON 自己重算：场景 JSON 里的体块已经被**地标裁剪/补充建筑替换/
    行政区边界裁剪**处理过，id 也是在那一步定下的（`{feature.id}:{polygon 序号}`）。用原始数据
    重算会得到另一套 id，和运行时渲染的楼对不上——而契约里 building id 是绝对钥匙。
    """
    config = SCENE_INPUTS[scene]
    city_path = ASSETS / config['city']
    if config.get('tiles'):
        index = json.loads(city_path.read_text(encoding='utf-8'))
        tile_dir = ASSETS / config['tiles']
        buildings = []
        for tile in sorted(index['tiles'], key=lambda item: item['id']):
            payload = json.loads((tile_dir / tile['file']).read_text(encoding='utf-8'))
            buildings.extend(payload.get('buildings') or [])
        meta = {'kind': 'tiles', 'path': rel(city_path), 'sha256': sha256_file(city_path),
                'tiles': len(index['tiles']), 'origin': index['origin'], 'bounds': index['bounds'],
                'landmarks': index.get('landmarks') or []}
        return buildings, meta
    payload = json.loads(city_path.read_text(encoding='utf-8'))
    meta = {'kind': 'json', 'path': rel(city_path), 'sha256': sha256_file(city_path),
            'origin': payload['origin'], 'bounds': payload['bounds'],
            'landmarks': payload.get('landmarks') or []}
    return payload.get('buildings') or [], meta


def load_manual():
    if not MANUAL_FILE.exists():
        return {'buildings': []}, None
    payload = json.loads(MANUAL_FILE.read_text(encoding='utf-8'))
    meta = {'path': rel(MANUAL_FILE), 'sha256': sha256_file(MANUAL_FILE),
            'entries': len(payload.get('buildings') or [])}
    return payload, meta


def _sort_key(osm_id):
    """OSM id 的稳定排序键：`way/123` → ('way', 123)。"""
    match = re.match(r'([a-z]+)/(\d+)', str(osm_id))
    if not match:
        return (str(osm_id), 0)
    return (match.group(1), int(match.group(2)))


def _metrics(block, candidate):
    intersection = block.intersection(candidate).area
    if intersection <= 0:
        return {'intersection': 0.0, 'iou': 0.0, 'overlap': 0.0, 'areaRatio': 0.0}
    union = block.area + candidate.area - intersection
    return {
        'intersection': intersection,
        'iou': intersection / union if union > 0 else 0.0,
        'overlap': intersection / block.area if block.area > 0 else 0.0,
        'areaRatio': min(block.area, candidate.area) / max(block.area, candidate.area),
    }


TEER_RANK = {'exact': 0, 'contained': 1, 'partial': 2, 'nearest': 3}


def choose_match(block, candidates):
    """按 §2.1 的规则选最佳候选；完全按契约的阈值，不额外放宽。

    `named` 只作为**同档同分**时的偏好（具名建筑信息量大，且覆盖率是验收指标），不改变档位：
    否则一个 IoU 更低但具名的候选会挤掉更贴合的几何匹配。

    返回 (best, hasNamedCandidate)：后者是"这块体块按同一套阈值本来能不能继承到名字"，
    用来算 `namedCeiling`——把"分组规则的选择"与"数据的上限"分开报，避免有人以为换个分组
    就能把覆盖率翻倍。
    """
    best = None
    has_named = False
    for osm in candidates:
        metrics = _metrics(block, osm.geometry)
        tier = None
        score = 0.0
        if metrics['iou'] >= 0.55:
            tier, score = 'exact', metrics['iou']
        elif metrics['overlap'] >= 0.6 and metrics['areaRatio'] >= 0.75:
            tier, score = 'contained', metrics['overlap']
        elif metrics['overlap'] >= 0.3:
            tier, score = 'partial', metrics['overlap']
        elif metrics['intersection'] <= 0:
            distance = block.centroid.distance(osm.geometry.centroid)
            if distance <= NEAREST_RADIUS:
                tier, score = 'nearest', -distance
                metrics['distance'] = distance
        if tier is None:
            continue
        if name_of(osm.tags):
            has_named = True
        key = (TEER_RANK[tier], -round(score, 6),
               0 if name_of(osm.tags) else 1, _sort_key(osm.osm_id))
        if best is None or key < best[0]:
            best = (key, osm, tier, metrics)
    return best, has_named


def _tags_payload(tags):
    """OSM 标签 → 契约字段（有才写，没有不写空键）。"""
    payload = {}
    name = name_of(tags)
    if name:
        payload['name'] = name
    name_en = (tags.get('name:en') or '').strip()
    if name_en:
        payload['nameEn'] = name_en
    official = (tags.get('official_name') or '').strip()
    if official and official != name:
        payload['officialName'] = official
    aliases = []
    for key in ('alt_name', 'short_name', 'short_name:zh', 'official_name', 'old_name',
                'addr:housename'):
        for value in (tags.get(key) or '').split(';'):
            value = value.strip()
            if value and value != name and value not in aliases:
                aliases.append(value)
    if aliases:
        payload['altNames'] = aliases
    for key, field in (('wikidata', 'wikidata'), ('wikimedia_commons', 'commons'),
                       ('wikipedia', 'wikipedia')):
        value = (tags.get(key) or '').strip()
        if value:
            payload[field] = value
    height = parse_metres(tags.get('height'))
    if height is not None:
        payload['height'] = height
    levels = parse_levels(tags.get('building:levels'))
    if levels is not None:
        payload['levels'] = levels
    building = (tags.get('building') or '').strip()
    if building:
        payload['building'] = building
    amenity = (tags.get('amenity') or tags.get('tourism') or '').strip()
    if amenity:
        payload['amenity'] = amenity
    material = (tags.get('building:material') or '').strip()
    if material:
        payload['material'] = material
    roof = {}
    if (tags.get('roof:shape') or '').strip():
        roof['shape'] = tags['roof:shape'].strip()
    if (tags.get('roof:colour') or '').strip():
        roof['colour'] = tags['roof:colour'].strip()
    if (tags.get('roof:material') or '').strip():
        roof['material'] = tags['roof:material'].strip()
    if roof:
        payload['roof'] = roof
    payload['kind'] = classify(tags)
    return payload


def build_scene(scene, limit=None):
    """算一个场景的识别结果（不落盘，便于 `--check` 与测试复用）。

    `limit` 只给预览用（先看字段是否对得上）：截断后 stats 口径也一起截断，payload 里会标
    `preview: {limit}`，避免有人把预览文件当全量数据。
    """
    if scene not in SCENE_INPUTS:
        raise SystemExit(f'未知场景 {scene!r}，可选：{", ".join(sorted(SCENE_INPUTS))}')
    config = SCENE_INPUTS[scene]
    origin = bc.SCENES[scene]['origin']
    to_local = bc.frame(origin)

    osm_path = SOURCE / config['osm']
    if not osm_path.exists():
        raise SystemExit(f'{scene}: 缺少 OSM 建筑轮廓 {rel(osm_path)}（先跑 fetch_osm_buildings.py）')
    osm_buildings, osm_meta = load_osm_buildings(osm_path)
    osm_local = []
    for item in osm_buildings:
        geometry = transform(to_local, item.geometry)
        if geometry.is_empty:
            continue
        osm_local.append(OsmBuilding(item.osm_id, item.tags, geometry))
    if not osm_local:
        raise SystemExit(f'{scene}: {rel(osm_path)} 里没有可用建筑轮廓')

    by_id = {item.osm_id: item for item in osm_local}
    tree = STRtree([item.geometry for item in osm_local])
    buildings, city_meta = load_city_buildings(scene)
    manual, manual_meta = load_manual()

    blocked = {}
    scene_names = {}
    for building in buildings:
        rings = building.get('rings') or []
        if not rings:
            continue
        blocked[building['id']] = polygon_from_rings(rings)
        if building.get('name'):
            scene_names[building['id']] = building['name']
    ids = sorted(blocked)
    if limit:
        ids = ids[:limit]

    matches = {}
    invalid = 0
    named_ceiling = 0
    for building_id in ids:
        block = blocked[building_id]
        if block.is_empty:
            invalid += 1
            matches[building_id] = None
            continue
        envelope = box(block.bounds[0] - CANDIDATE_BUFFER, block.bounds[1] - CANDIDATE_BUFFER,
                       block.bounds[2] + CANDIDATE_BUFFER, block.bounds[3] + CANDIDATE_BUFFER)
        candidates = [osm_local[index] for index in tree.query(envelope)]
        best, has_named = choose_match(block, candidates)
        matches[building_id] = best
        if has_named:
            named_ceiling += 1

    # 一个 OSM 建筑 → 多个 GloBFP 碎片：全部继承名字，面积最大的一块 shared=false。
    groups = {}
    for building_id, match in matches.items():
        if match is None:
            continue
        groups.setdefault(match[1].osm_id, []).append(building_id)
    primary = {}
    for osm_id, members in groups.items():
        members.sort(key=lambda bid: (-round(blocked[bid].area, 6), bid))
        primary[osm_id] = members[0]

    manual_by_osm = {}
    anchors = []
    scene_manual = []
    for entry in manual.get('buildings') or []:
        entry_scene = entry.get('scene')
        if entry_scene != scene and not (scene == 'nanshan-wide' and entry_scene == 'nanshan'):
            # wide 是 5×5 的超集：同一栋楼的人工绑定必须一起生效，否则 wide 的 21 栋里
            # 只有 OSM 自带名字的那几栋能被认出来。
            continue
        scene_manual.append(entry)
        for osm_id in entry.get('osmIds') or []:
            manual_by_osm.setdefault(osm_id, entry)
        if entry.get('status') == 'bound' and (entry.get('anchor') or entry.get('anchorLocal')):
            anchors.append(entry)

    # 人工 podium 例外表（2026-12-11 W-036）：某些体块是某栋塔的**裙房/碎片**，几何上
    # 与塔的 OSM 轮廓只有很低 IoU、自身 GloBFP 估算高度远低于塔高，但按"一 OSM 多碎片
    # 全部继承名字+高度"的规则会被过继成塔高（例：globfp:2265:95407:0 是 375.6m
    # 大百汇广场塔的 458m² 裙房碎片，GloBFP 估算 93.9m）。结构判据（IoU/面积比/主碎片/
    # estimate-osm 比值）实测都无法区分它与合法多碎片楼，故用人工事实表：**名字仍继承，
    # 但不继承 height/levels**（保留自身估算高度）。键是体块 id（不是 OSM way id），
    # 因为同一 way 下不同碎片要区别对待。
    podium_ids = set()
    for podium in manual.get('podiums') or []:
        if podium.get('scene') == scene and podium.get('id'):
            podium_ids.add(podium['id'])

    def attach_reference(record, entry):
        reference = entry.get('reference') or {}
        if not reference.get('prefix'):
            return
        directory = manual.get('referenceDir') or ''
        images = [f"{reference['prefix']}_{index:02d}.jpg"
                  for index in range(1, int(reference.get('count') or 0) + 1)]
        record['reference'] = {'dir': directory, 'images': images}

    output = {}
    counters = {'exact': 0, 'contained': 0, 'partial': 0, 'nearest': 0, 'none': 0}
    stale_scene_names = []
    for building_id in ids:
        block = blocked[building_id]
        record = {}
        match = matches.get(building_id)
        osm = match[1] if match else None
        tier = match[2] if match else 'none'
        metrics = match[3] if match else None
        counter_key = tier if tier in counters else 'none'
        counters[counter_key] += 1

        if osm is not None:
            record['match'] = tier
            record['iou'] = round(metrics['iou'], 3)
            record['overlap'] = round(metrics['overlap'], 3)
            if tier == 'nearest':
                record['centroidDistance'] = round(metrics['distance'], 2)
            record['osmId'] = osm.osm_id
            record['osmWayId'] = int(re.match(r'[a-z]+/(\d+)', osm.osm_id).group(1))
            record.update(_tags_payload(osm.tags))
            record['shared'] = building_id != primary.get(osm.osm_id, building_id)
            # 体块 id 本身是 OSM 要素（way/…、relation/…）时，rings 直接来自 OSM 轮廓：这是
            # 身份匹配，不是几何猜出来的，下游据此判断"质心距应当为 0"。
            record['matchBasis'] = 'identity' if '/' in building_id else 'geometry'
            record['osmCentroid'] = [round(osm.geometry.centroid.x, 2),
                                    round(osm.geometry.centroid.y, 2)]
        else:
            record['match'] = 'none'
            record['matchBasis'] = 'none'

        # 名字来源判定。**关键约束**：场景 JSON 的名字可能是上一轮 ident 自己写进去的
        # （T3b 读 ident → 写 scene JSON → 本轮 ident 又读回来），所以不能无条件把场景名当
        # `landmark-file` 权威值，否则一次错误的绑定会永久留在产物里、而且所有名字都会被
        # 标成 landmark-file（来源信息全丢）。
        #
        # 场景名只在三种情况下可信（否则判为陈旧回声，丢弃并计入 `stats.staleSceneNames`）：
        #   a) 这块体块本来就有 OSM 匹配（名字至少与一栋真实建筑对得上）；
        #   b) 体块 id 本身就是 OSM 要素（`way/…`：地标/补充建筑，rings 直接来自 OSM）；
        #   c) 人工表也认这个名字。
        # T6 的 `overrides/landmarks.json` 属于**渲染层**（写进 scene JSON / overrides），不经过
        # ident 往返；ident 只负责"OSM 能证明的名字"，这是有意的分层。
        scene_name = scene_names.get(building_id)
        osm_name = name_of(osm.tags) if osm is not None else None
        manual_entry = manual_by_osm.get(osm.osm_id) if osm is not None else None
        manual_name = (manual_entry or {}).get('name')
        scene_name_trusted = bool(scene_name) and (
            osm is not None or '/' in building_id
            or (manual_name is not None and manual_name == scene_name))

        def add_alt(value):
            if value and value != record.get('name'):
                record.setdefault('altNames', [])
                if value not in record['altNames']:
                    record['altNames'].append(value)

        if scene_name and not scene_name_trusted:
            stale_scene_names.append(building_id)
            scene_name = None
        if scene_name and scene_name not in (osm_name, manual_name):
            record['name'] = scene_name
            record['nameSource'] = 'landmark-file'
            add_alt(osm_name)
            # 参考图清单用的是组名（「深圳湾体育中心（春茧）」），场景名是单馆名：组名进 altNames，
            # 下游按名字找图才找得到。
            add_alt(manual_name)
            if manual_entry:
                attach_reference(record, manual_entry)
        elif osm_name and manual_name in (None, osm_name):
            record['name'] = osm_name
            record['nameSource'] = 'osm'
            if manual_entry:
                attach_reference(record, manual_entry)
        elif manual_name:
            record['name'] = manual_name
            record['nameSource'] = 'manual'
            if manual_entry.get('nameEn') and not record.get('nameEn'):
                record['nameEn'] = manual_entry['nameEn']
            add_alt(osm_name)
            attach_reference(record, manual_entry)
        record['centroid'] = [round(block.centroid.x, 2), round(block.centroid.y, 2)]
        record['area'] = round(block.area, 1)
        if building_id in podium_ids:
            # 裙房/碎片：名字（name/nameEn/kind）保留，但**不继承塔高**——去掉 height/levels，
            # 让下游 ident_fields 不写高度，体块保持 GloBFP 自身估算值。标 podium 便于复核。
            record.pop('height', None)
            record.pop('levels', None)
            record['podium'] = True
        output[building_id] = record

    # 锚点绑定：OSM 有这栋楼、但场景裁片里没有它的轮廓（裁片时点早于 OSM 编辑），或场景里只有
    # 交通站点名。按锚点最近的体块命名，绝不改几何；目标体块已经有别的名字时不覆盖（记 conflict）。
    #
    # `match` 保持 `none`：契约只允许 exact/contained/partial/nearest/none，五档全部是**OSM 几何
    # 关系**；锚点不是 OSM 轮廓匹配，硬塞进 nearest 会让"质心距"字段失去意义（实测量级 50m，
    # 远超 nearest 的 15m 上限）。名字来自人工表，靠 `matchBasis: "anchor"` + `anchor` 区分。
    manual_report = {}

    def report_entry(entry, **fields):
        record = manual_report.setdefault(entry['id'], {'id': entry['id'], 'name': entry['name']})
        record.update(fields)

    anchored_named = 0
    for entry in anchors:
        if entry.get('anchorLocal'):
            x, z = (float(value) for value in entry['anchorLocal'])
        else:
            lon, lat = entry['anchor']
            x, z = to_local(lon, lat)
        nearest = None
        for building_id in ids:
            block = blocked[building_id]
            centroid = block.centroid
            distance = ((centroid.x - x) ** 2 + (centroid.y - z) ** 2) ** 0.5
            record = output[building_id]
            # 优先未命名体块：锚点附近常常已经有一栋被 OSM 正确命名的楼（能源大厦在裁片里缺失、
            # 旁边 40m 是 OSM 的「北塔」），这时候覆盖名字才是错的。已有同名的视作已绑定。
            occupied = bool(record.get('name')) and record.get('name') != entry['name']
            key = (1 if occupied else 0, distance, building_id)
            if nearest is None or key < nearest[0]:
                nearest = (key, distance, building_id, occupied)
        radius = float(entry.get('anchorRadius') or 80.0)
        if nearest is None:
            report_entry(entry, status='anchorMiss', distance=None)
            continue
        _, distance, building_id, occupied = nearest
        if occupied or distance > radius:
            report_entry(entry, status='anchorMiss' if distance > radius else 'anchorConflict',
                         buildingId=building_id, distance=round(distance, 2),
                         existingName=output[building_id].get('name'))
            continue
        record = output[building_id]
        record['name'] = entry['name']
        record['nameSource'] = 'manual'
        record['nameBasis'] = 'anchor'
        if entry.get('nameEn') and not record.get('nameEn'):
            record['nameEn'] = entry['nameEn']
        record['anchor'] = {'distance': round(distance, 2),
                            'note': entry.get('anchorNote')
                            or 'nearest GloBFP block to an OSM anchor point'}
        attach_reference(record, entry)
        anchored_named += 1
        report_entry(entry, status='bound', via='anchor', buildingId=building_id,
                     distance=round(distance, 2))

    for entry in scene_manual:
        status = entry.get('status') or 'bound'
        if status != 'bound':
            # out-of-scene / unresolved 不生成体块记录，但要出现在 stats 里，否则"21 栋里几栋没
            # 落地"只能靠人去数。
            report_entry(entry, status=status, center=entry.get('center'), note=entry.get('note'))
            continue
        inherited = [building_id for building_id, record in output.items()
                     if record.get('name')
                     and (record.get('osmId') in (entry.get('osmIds') or [])
                          or record.get('name') == entry['name'])]
        if inherited:
            # nameSource 可能是 landmark-file（场景 JSON 自带同名地标，如平安金融中心），
            # 那条也算落地：名字已经在输出里了，不是只有 manual 才算。
            report_entry(entry, status='bound', via='osmId',
                         nameSources=sorted({output[bid].get('nameSource') for bid in inherited}),
                         distinct=len({output[bid].get('osmId') for bid in inherited}),
                         buildings=len(inherited))
        elif entry['id'] not in manual_report:
            # 锚点也没落地（或压根没写锚点）：记成 unbound，别让"bound 但没落点"静默通过。
            present = [osm_id for osm_id in entry.get('osmIds') or [] if osm_id in by_id]
            report_entry(entry, status='unbound', osmIdPresent=bool(present))

    manual_entries = [manual_report[entry['id']] for entry in scene_manual
                      if entry['id'] in manual_report]

    named = sum(1 for record in output.values() if record.get('name'))
    name_sources = {'osm': 0, 'manual': 0, 'landmark-file': 0}
    for record in output.values():
        if record.get('name'):
            name_sources[record['nameSource']] += 1
            if record.get('shared'):
                # 同一 OSM 建筑的其他碎片：名字保留，但标出来源是继承，别让统计把 20 个碎片当成
                # 20 栋独立建筑。
                record['nameInherited'] = True
    # `named` 会被"一 OSM 多碎片"放大（联合广场 20 栋共享一个名字）。三个口径都报：
    #   named        含继承的名字数（渲染时每栋都能显示名字）
    #   namedPrimary 只有 shared=false 的主碎片
    #   namedDistinct 主碎片里不同的名字数（≈ 真正被认出来的建筑数）
    primary_named = [record for record in output.values()
                     if record.get('name') and not record.get('shared')]
    named_distinct = len({record['name'] for record in primary_named})
    matched_osm = {record['osmId'] for record in output.values() if record.get('osmId')}
    named_osm_all = {item.osm_id for item in osm_local if name_of(item.tags)}
    # 覆盖率分母只算**与场景 bounds 相交**的具名建筑：福田用外扩 300m 的裁片后，文件里有 492 个
    # 具名建筑，但其中 263 个整栋在 bounds 外（没有任何体块可匹配）。用文件总数当分母会把 78%
    # 算成 36%，那是分母错，不是覆盖率掉。
    bounds_box = box(*city_meta['bounds'])
    named_osm = {item.osm_id for item in osm_local
                 if name_of(item.tags) and item.geometry.intersects(bounds_box)}
    distinct_named_matched = len(matched_osm & named_osm)
    payload = {
        'version': 1,
        'scene': scene,
        'generatedBy': 'world/tools/build-city/identify/identify.py',
        'inputs': {
            'osm': rel(osm_path),
            'osmSha256': sha256_file(osm_path),
            'osmFormat': osm_meta['format'],
            'osmBuildings': len(osm_local),
            'osmNamed': len(named_osm_all),
            'osmNamedInScene': len(named_osm),
            # 不记 `citySha256`：ident 的上游是 OSM 轮廓，场景 JSON 反过来又要读 ident 里的名字
            # （T3b），两者互为上游，记对方的 sha 只会永远 WARN。场景数据的版本由 build_city 自己
            # 的产物负责；ident 只声明"我是用哪份 OSM 快照算的"。
            'osmSnapshot': osm_meta.get('snapshot'),
            'city': city_meta['path'],
            'origin': [round(float(value), 6) for value in origin],
            'bbox': [round(float(value), 6) for value in bc.SCENES[scene]['bbox']],
            'bounds': [round(float(value), 2) for value in city_meta['bounds']],
        },
        'stats': {
            'buildings': len(output),
            'named': named,
            'namedRatio': round(named / len(output), 4) if output else 0.0,
            'namedPrimary': len(primary_named),
            'namedDistinct': named_distinct,
            'namedInherited': sum(1 for record in output.values()
                                  if record.get('nameInherited')),
            'exact': counters['exact'],
            'contained': counters['contained'],
            'partial': counters['partial'],
            'nearest': counters['nearest'],
            'none': counters['none'],
            'shared': sum(1 for record in output.values() if record.get('shared')),
            'namedOsmMatched': distinct_named_matched,
            'namedOsmRatio': round(distinct_named_matched / len(named_osm), 4) if named_osm else 0.0,
            'namedCeiling': named_ceiling,
            'anchoredNamed': anchored_named,
            'staleSceneNames': {'count': len(stale_scene_names),
                                'sample': sorted(stale_scene_names)[:10]},
            'nameSource': name_sources,
            'manual': {
                'bound': sum(1 for item in manual_entries if item['status'] == 'bound'),
                'outOfScene': sum(1 for item in manual_entries
                                  if item['status'] == 'out-of-scene'),
                'unresolved': sum(1 for item in manual_entries
                                  if item['status'] == 'unresolved'),
                'entries': manual_entries,
            },
            'invalidBlocks': invalid,
            'skippedOsm': osm_meta['skipped'],
            'excludedOsm': osm_meta['excluded'],
        },
        'buildings': output,
    }
    landmarks = city_meta.get('landmarks') or []
    if landmarks:
        # 场景级地标（福田「大鹏展翅」大屋顶、南山春茧壳体/腾讯连廊）不是 buildings 里的体块，
        # 但下游（T3/T6）需要知道它们的名字与 id，否则会去 ident 里找一栋不存在的楼。
        payload['sceneLandmarks'] = [
            {'id': item.get('id'), 'name': item.get('name'), 'kind': item.get('kind') or 'taper',
             'height': item.get('height')}
            for item in landmarks]
    if manual_meta:
        payload['inputs']['manual'] = manual_meta['path']
        payload['inputs']['manualSha256'] = manual_meta['sha256']
        payload['inputs']['manualEntries'] = manual_meta['entries']
    if limit:
        payload['preview'] = {'limit': limit}
    return payload


def write_scene(payload):
    IDENT.mkdir(parents=True, exist_ok=True)
    path = IDENT / f"{payload['scene']}.json"
    text = json.dumps(payload, ensure_ascii=False, sort_keys=False, separators=(',', ':')) + '\n'
    # newline='\n'：Windows 下 Path.write_text 会把 \n 翻成 \r\n，那样"打印的 sha256"和
    # Get-FileHash/sha256sum 的值对不上，跨平台复现也变成两个文件。
    with path.open('w', encoding='utf-8', newline='\n') as handle:
        handle.write(text)
    return path, sha256_text(text)


def summary_line(payload):
    stats = payload['stats']
    return (f"{payload['scene']:13s} buildings={stats['buildings']:6d} named={stats['named']:6d} "
            f"primary={stats['namedPrimary']:6d} distinct={stats['namedDistinct']:5d} "
            f"({stats['namedRatio'] * 100:5.1f}%) exact={stats['exact']:5d} "
            f"contained={stats['contained']:5d} partial={stats['partial']:5d} "
            f"nearest={stats['nearest']:5d} none={stats['none']:5d} "
            f"namedOsm={stats['namedOsmMatched']}/{payload['inputs']['osmNamed']}")


def top_unnamed_landmarks(payload, limit=20):
    """OSM 具名建筑里，没有任何体块继承到名字的那些（按 OSM 面积降序）。

    这比"哪些 OSM 具名建筑没被匹配"更严格：如果一栋楼被匹配上了但名字被同组另一块抢走，
    这里不会报——覆盖率指标关心的是"输出里有没有这个名字"。
    """
    inherited = set()
    for record in payload['buildings'].values():
        if record.get('osmId'):
            inherited.add(record['osmId'])
    named_osm = payload.get('_namedOsm')
    if named_osm is None:
        return []
    missing = [item for item in named_osm if item.osm_id not in inherited]
    missing.sort(key=lambda item: (-item.geometry.area, item.osm_id))
    return [{'name': name_of(item.tags) or item.osm_id, 'osmId': item.osm_id,
             'area': item.geometry.area} for item in missing[:limit]]


def attach_named_osm(payload, scene):
    """`top_unnamed_landmarks` 需要 OSM 侧的面积/名字，build 阶段没把它们塞进 payload（会撑大文件），
    所以报告阶段重读一遍。"""
    origin = bc.SCENES[scene]['origin']
    to_local = bc.frame(origin)
    osm_path = SOURCE / SCENE_INPUTS[scene]['osm']
    buildings, _ = load_osm_buildings(osm_path)
    named = []
    for item in buildings:
        if not name_of(item.tags):
            continue
        geometry = transform(to_local, item.geometry)
        named.append(OsmBuilding(item.osm_id, item.tags, geometry))
    payload['_namedOsm'] = named
    return payload


def main(argv=None):
    parser = argparse.ArgumentParser(description='GloBFP 体块 → OSM 真实建筑识别')
    parser.add_argument('--scene', choices=sorted(SCENE_INPUTS))
    parser.add_argument('--all', action='store_true', help='三个场景全跑')
    parser.add_argument('--check', action='store_true', help='跑自检（不写文件）')
    parser.add_argument('--report', action='store_true', help='打印覆盖率表')
    parser.add_argument('--limit', type=int, help='只处理前 N 栋（预览字段用；payload 会标 preview）')
    parser.add_argument('--quiet', action='store_true')
    args = parser.parse_args(argv)

    scenes = sorted(SCENE_INPUTS) if (args.all or args.report) else ([args.scene] if args.scene else [])
    if not scenes:
        parser.error('至少给一个 --scene，或 --all / --report')

    if args.check:
        import test_identify
        return test_identify.run(scenes)

    if args.report:
        header = ('场景覆盖率（ident/identify.py --report）。named = 输出里带名字的体块数；'
                  'namedOsm = 被命中的具名 OSM 建筑数 / 该场景 OSM 具名建筑总数。')
        print(header)
        print('=' * 122)
        for scene in scenes:
            payload = build_scene(scene)
            attach_named_osm(payload, scene)
            print(summary_line(payload))
            stats = payload['stats']
            sources = stats['nameSource']
            print(f"  nameSource: landmark-file={sources['landmark-file']} manual={sources['manual']} "
                  f"osm={sources['osm']}  shared={stats['shared']} "
                  f"inherited={stats['namedInherited']}  "
                  f"namedOsm={stats['namedOsmMatched']}/{payload['inputs']['osmNamed']} "
                  f"({stats['namedOsmRatio'] * 100:.1f}%)  ceiling={stats['namedCeiling']} "
                  f"invalid={stats['invalidBlocks']} skippedOsm={stats['skippedOsm']} "
                  f"excludedOsm={stats['excludedOsm']}")
            if payload.get('sceneLandmarks'):
                print('  场景级地标（不在 buildings 里）：')
                for item in payload['sceneLandmarks']:
                    print(f"    - {item['id']} {item['name']} kind={item['kind']} h={item['height']}")
            manual = stats['manual']
            print(f"  参考建筑绑定: bound={manual['bound']} outOfScene={manual['outOfScene']} "
                  f"unresolved={manual['unresolved']}")
            for entry in manual['entries']:
                status = entry['status']
                extra = ''
                if 'buildingId' in entry:
                    extra = f" → {entry['buildingId']} ({entry.get('distance')}m)"
                elif entry.get('center'):
                    extra = f" center={entry['center']}"
                elif entry.get('existingName'):
                    extra = f" 已被 {entry['existingName']} 占用"
                print(f"    - [{status}] {entry['name']}{extra}")
            missing = top_unnamed_landmarks(payload, limit=20)
            if missing:
                print(f'  Top{len(missing)} 未被任何体块继承名字的具名 OSM 建筑：')
                for item in missing:
                    print(f"    - {item['name']} ({item['osmId']}, {item['area']:.0f}m²)")
        print('=' * 122)
        return 0

    for scene in scenes:
        payload = build_scene(scene, limit=args.limit)
        path, digest = write_scene(payload)
        print(summary_line(payload))
        if not args.quiet:
            print(f'  → {rel(path)} sha256={digest}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
