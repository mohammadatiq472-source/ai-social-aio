"""片区数据校验（T-037 步骤 1–2）。

跑法：`python world/tools/build-city/test_zones.py`（仓库根目录或任意位置都行）。

检查四件事：
1. `assets/city/zones/<scene>.json` 的格式与合法性：type 都在常量里、多边形不自交、id 不重复、
   confidence ∈ [0,1]、source 合法；
2. **归属规则**（每栋楼最多归一个分区）：用与 `zones.py#assign_buildings()` 相同的口径独立复算，
   断言落盘的归属与"人工/自动锚点优先、同级面积小优先"完全一致；
3. **楼型规则**（T-037 返工）：`category_for()` 四条分支 + CBD 道路围合不含住宅小区；
4. 规则单测：同级小块盖大块时小块胜；人工锚点面积大也优先于 OSM 面。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from shapely.geometry import Point, Polygon

HERE = Path(__file__).resolve().parent
WORLD = HERE.parent.parent
sys.path.insert(0, str(HERE))

import zones as Z  # noqa: E402

SCENES = ['futian', 'nanshan']
# T-037 的福田分区是对外已确认的数据；T-055 加了南山锚点后它必须一个字节都不动。
# 固定成常量而不是每次重算：重算要 Overpass 缓存，常量才防得住"顺手改了福田"。
# 2026-12-01 跨平台复现：分区基线改为按 LF 归一化哈希（Windows CRLF 与 CI LF 必须一致）。
FUTIAN_ZONES_SHA256 = '9e46c6dff996c16add5c8bfcca9a5ffa91a5d2b6b05c2742f158b1a36f7feb11'
failures: list[str] = []
checks = 0


def check(name: str, ok: bool, detail=None):
    global checks
    checks += 1
    if not ok:
        failures.append(f'{name}: {detail}')
        print(f'FAIL {name}: {detail}')
    else:
        print(f'PASS {name}')


def polygon_of(ring, holes=None):
    return Polygon([(x, z) for x, z in ring],
                   [[(x, z) for x, z in hole] for hole in (holes or [])])


def validate_scene(scene: str):
    path = WORLD / 'assets' / 'city' / 'zones' / f'{scene}.json'
    check(f'{scene}: 文件存在', path.exists(), path)
    if not path.exists():
        return
    data = json.loads(path.read_text(encoding='utf-8'))
    check(f'{scene}: version/scene 字段', data.get('version') == 1 and data.get('scene') == scene, data.get('version'))
    zones = data.get('zones') or []
    check(f'{scene}: 至少一块分区', len(zones) > 0, len(zones))

    ids = [zone.get('id') for zone in zones]
    check(f'{scene}: id 不重复', len(ids) == len(set(ids)), [item for item in ids if ids.count(item) > 1][:3])

    bad_type = [zone.get('id') for zone in zones if zone.get('type') not in Z.ZONE_TYPES]
    check(f'{scene}: type 都在常量里', not bad_type, bad_type[:3])

    bad_source = [zone.get('id') for zone in zones if zone.get('source') not in ('manual', 'osm-landuse', 'auto-cluster')]
    check(f'{scene}: source 合法', not bad_source, bad_source[:3])

    bad_conf = [zone.get('id') for zone in zones if not (isinstance(zone.get('confidence'), (int, float)) and 0 <= zone['confidence'] <= 1)]
    check(f'{scene}: confidence ∈ [0,1]', not bad_conf, bad_conf[:3])

    bad_poly, self_intersect, tiny = [], [], []
    for zone in zones:
        ring = zone.get('polygon')
        ok_shape = isinstance(ring, list) and len(ring) >= 3 and all(
            isinstance(point, (list, tuple)) and len(point) == 2 and all(isinstance(v, (int, float)) for v in point)
            for point in ring)
        if not ok_shape:
            bad_poly.append(zone.get('id'))
            continue
        polygon = polygon_of(ring, zone.get('holes'))
        if not polygon.is_valid or polygon.area <= 0:
            self_intersect.append(zone.get('id'))
        for hole in zone.get('holes', []) or []:
            if not (isinstance(hole, list) and len(hole) >= 3):
                bad_poly.append(zone.get('id'))
        if polygon.area < 100:
            tiny.append(zone.get('id'))
    check(f'{scene}: polygon 结构合法（≥3 个数字点）', not bad_poly, bad_poly[:3])
    check(f'{scene}: 多边形不自交（shapely valid）', not self_intersect, self_intersect[:3])
    check(f'{scene}: 没有 <100m² 的碎片分区', not tiny, tiny[:3])

    # 归属唯一性 + 规则一致：独立复算
    scene_data = json.loads((WORLD / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8'))
    assignment = Z.assign_buildings(scene_data, zones)
    check(f'{scene}: 每栋楼最多一个分区（dict 键唯一）', len(assignment) == len(set(assignment)), len(assignment))

    prepared = []
    for zone in zones:
        priority = Z.ZONE_SOURCE_PRIORITY.get(zone['source'], 2)
        polygon = Z.to_shapely(zone)
        prepared.append(((priority, polygon.area), zone['id'], polygon))
    prepared.sort(key=lambda item: item[0])
    mismatches = []
    for index, building in enumerate(scene_data['buildings']):
        rings = building.get('rings') or []
        if not rings:
            continue
        point = polygon_of(rings[0]).representative_point()
        expected = None
        for _, zone_id, polygon in prepared:
            if polygon.contains(point):
                expected = zone_id
                break
        if assignment.get(index) != expected:
            mismatches.append(index)
    check(f'{scene}: 归属与「锚点优先、同级面积小优先」完全一致', not mismatches, mismatches[:5])


def test_categories():
    cf = Z.category_for
    # ① cbd/commercial ≥65 → tower
    check('楼型：CBD 100m → tower', cf('cbd_tower', 100) == 'tower', cf('cbd_tower', 100))
    check('楼型：商业街 65m → tower（边界含）', cf('commercial_street', 65) == 'tower', cf('commercial_street', 65))
    # ② <65 → office（24–65 与 <24 都是办公/商业底商）
    check('楼型：CBD 60m → office', cf('cbd_tower', 60) == 'office', cf('cbd_tower', 60))
    check('楼型：商业街 20m → office', cf('commercial_street', 20) == 'office', cf('commercial_street', 20))
    # ③ 住宅分区不论多高都住宅
    check('楼型：新住宅 120m → residential', cf('new_residential', 120) == 'residential', cf('new_residential', 120))
    check('楼型：老住宅 10m → residential', cf('old_residential', 10) == 'residential', cf('old_residential', 10))
    # 其它分区
    check('楼型：城中村 → urban_village', cf('urban_village', 200) == 'urban_village', cf('urban_village', 200))
    check('楼型：工业 → industrial', cf('industrial', 30) == 'industrial', cf('industrial', 30))
    check('楼型：政务 → civic', cf('civic', 80) == 'civic', cf('civic', 80))
    # ④ 没分区 → None，由高度推断
    check('楼型：无分区 → None（调用方按高度）', cf(None, 100) is None, cf(None, 100))
    check('楼型：无分区 100m 最终 tower', Z.building_category(None, 100) == 'tower', Z.building_category(None, 100))
    check('楼型：无分区 10m 最终 generic', Z.building_category(None, 10) == 'generic', Z.building_category(None, 10))
    # 常量
    check('常量：ZONE_TO_CATEGORY 值都在 BUILDING_CATEGORIES', set(Z.ZONE_TO_CATEGORY.values()) <= set(Z.BUILDING_CATEGORIES))
    check('常量：OSM residential 映射到 new_residential', Z.LANDUSE_MAP.get('residential') == 'new_residential')


def test_cbd(scene='futian'):
    path = WORLD / 'assets' / 'city' / 'zones' / f'{scene}.json'
    data = json.loads(path.read_text(encoding='utf-8'))
    cbd = next((zone for zone in data['zones'] if zone['id'] == 'futian-cbd'), None)
    check('CBD：存在 futian-cbd 且 type=cbd_tower', cbd is not None and cbd['type'] == 'cbd_tower', cbd and cbd['type'])
    if not cbd:
        return
    polygon = Z.to_shapely(cbd)
    check('CBD：多边形有效', polygon.is_valid, polygon.is_valid)
    area_km2 = polygon.area / 1e6
    check('CBD：面积在 0.3–3.5 km²（道路围合，不是全域）', 0.3 <= area_km2 <= 3.5, round(area_km2, 2))
    pafc = Z.landmark_rings(json.loads((WORLD / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8')), '平安金融中心')
    if pafc:
        anchor = Z.unary_union(pafc).centroid
        check('CBD：包含平安金融中心', polygon.contains(anchor), (round(anchor.x), round(anchor.y)))

    # 关键：住宅分区里的楼不能归到 CBD
    scene_data = json.loads((WORLD / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8'))
    zones = data['zones']
    assignment = Z.assign_buildings(scene_data, zones)
    residential_zone_ids = {zone['id'] for zone in zones if zone['type'] in ('new_residential', 'old_residential')}
    leaked = [zone['id'] for zone in zones if zone['id'] in residential_zone_ids
              and sum(1 for value in assignment.values() if value == zone['id']) == 0
              and any(zone['name'] and name in zone['name'] for name in ['中海华庭', '城中雅苑', '发展兴苑', '星河国际花园'])]
    check('CBD：住宅小区（中海华庭/城中雅苑/发展兴苑/星河国际）没被吞进 CBD', not leaked, leaked)
    # 这些小区名对应的楼应归住宅区
    for name in ['中海华庭', '城中雅苑', '发展兴苑']:
        zone = next((item for item in zones if name in (item['name'] or '')), None)
        if not zone:
            continue
        inside = 0
        inside_cbd = 0
        for index, building in enumerate(scene_data['buildings']):
            rings = building.get('rings') or []
            if not rings:
                continue
            if polygon_of(zone['polygon']).contains(polygon_of(rings[0]).representative_point()):
                inside += 1
                if assignment.get(index) == 'futian-cbd':
                    inside_cbd += 1
        check(f'CBD：{name} 内的楼不归 CBD（{inside} 栋）', inside == 0 or inside_cbd == 0, {'inside': inside, 'inCbd': inside_cbd})


def test_rules():
    # 同级：小块在大块里面 → 小块胜
    big = {'id': 'big', 'type': 'commercial_street', 'source': 'osm-landuse',
           'polygon': [[-100, -100], [100, -100], [100, 100], [-100, 100]]}
    small = {'id': 'small', 'type': 'park', 'source': 'osm-landuse',
             'polygon': [[-10, -10], [10, -10], [10, 10], [-10, 10]]}
    scene = {'buildings': [{'height': 30, 'rings': [[[0, 0], [2, 0], [2, 2], [0, 2]]]}]}
    assignment = Z.assign_buildings(scene, [big, small])
    check('规则：同级小块盖大块时小块胜', assignment.get(0) == 'small', assignment)

    # 跨来源：人工锚点面积远大于 OSM 面也优先
    manual = {'id': 'cbd', 'type': 'cbd_tower', 'source': 'manual',
              'polygon': [[-500, -500], [500, -500], [500, 500], [-500, 500]]}
    osm = {'id': 'osm-shop', 'type': 'commercial_street', 'source': 'osm-landuse',
           'polygon': [[-20, -20], [20, -20], [20, 20], [-20, 20]]}
    assignment = Z.assign_buildings(scene, [manual, osm])
    check('规则：人工锚点优先于更小的 OSM 面', assignment.get(0) == 'cbd', assignment)

    # 常量自检：映射出的类型都在 ZONE_TYPES 里
    mapped = {value for value in Z.LANDUSE_MAP.values() if value} | {value for value in Z.AMENITY_MAP.values() if value}
    check('常量：landuse/amenity 映射值都在 ZONE_TYPES 里', mapped <= set(Z.ZONE_TYPES), mapped - set(Z.ZONE_TYPES))


def test_futian_bytes():
    import hashlib
    path = WORLD / 'assets' / 'city' / 'zones' / 'futian.json'
    digest = hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest()  # LF 归一化：CRLF/LF 两种检出得到同一哈希
    check('福田分区：逐字节不变（T-037 基线）', digest == FUTIAN_ZONES_SHA256, digest)


def test_nanshan_cbd():
    path = WORLD / 'assets' / 'city' / 'zones' / 'nanshan.json'
    if not path.exists():
        check('南山：分区文件存在（先跑 zones.py nanshan）', False, path)
        return
    data = json.loads(path.read_text(encoding='utf-8'))
    cbd = next((zone for zone in data['zones'] if zone['id'] == 'houhai-cbd'), None)
    check('南山 CBD：存在 houhai-cbd 且 type=cbd_tower', cbd is not None and cbd['type'] == 'cbd_tower', cbd and cbd['type'])
    if not cbd:
        return
    polygon = Z.to_shapely(cbd)
    check('南山 CBD：多边形有效', polygon.is_valid, polygon.is_valid)
    area_km2 = polygon.area / 1e6
    check('南山 CBD：面积在 0.5–8 km²（道路围合，不是全域）', 0.5 <= area_km2 <= 8.0, round(area_km2, 2))
    chunsun = Z.landmark_rings(json.loads((WORLD / 'assets' / 'city' / 'nanshan.json').read_text(encoding='utf-8')), '春笋')
    if chunsun:
        anchor = Z.unary_union(chunsun).centroid
        check('南山 CBD：包含春笋（中国华润大厦）', polygon.contains(anchor), (round(anchor.x), round(anchor.y)))
    # 城中村锚点：白石洲 / 南头古城 必须画出来（有 OSM 具名面）
    ids = {zone['id'] for zone in data['zones']}
    check('南山：白石洲锚点存在', 'village-白石洲' in ids, sorted(item for item in ids if '白石洲' in item))
    check('南山：南头古城锚点存在', 'village-南头古城' in ids, sorted(item for item in ids if '南头' in item))
    check('南山：大冲（华润城）锚点存在', 'dachong-huarent' in ids, sorted(item for item in ids if 'dachong' in item))


def main():
    test_rules()
    test_categories()
    test_cbd()
    test_futian_bytes()
    test_nanshan_cbd()
    for scene in SCENES:
        validate_scene(scene)
    print(json.dumps({'passed': checks - len(failures), 'total': checks, 'failures': failures}, ensure_ascii=False))
    sys.exit(0 if not failures else 1)


if __name__ == '__main__':
    main()