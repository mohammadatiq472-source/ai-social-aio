"""拉某个场景 bbox 的 OSM 建筑轮廓（Overpass），原样落盘到 `source/{scene}-buildings-osm.json`。

为什么需要它：`source/` 里南山两份 `*-osm.json` 只有 `highway`（5774 / 10549 条道路，具名的
1125 / 2220 是**路名**），`building` 标签数为 0。南山全域的 OSM 建筑轮廓在仓库里从未落地过，
唯一一份是 `tmp/city-recon-20261121/osm-nanshan-footprints.geojson`（2×2km 抽样 427 栋）。
没有建筑轮廓，`assets/city/ident/nanshan.json` 的 `named` 只能到 5（春笋 + 春茧两馆 + 腾讯双塔），
计划 §2.1 的具名覆盖率指标不可达。

**这份是原始响应，不做归一化**：`identify.py` 已经有 Overpass 解析器（福田那份 GeoJSON 之外的
第二种输入形态），在这里再归一化一份会让同一份数据有两套字段口径。原始响应的 ODbL 许可与
`timestamp_osm_base` 也留在文件里，便于审计。

用法（仓库根目录）：
    python world/tools/build-city/identify/fetch_osm_buildings.py --scene nanshan-wide --named-only
    python world/tools/build-city/identify/fetch_osm_buildings.py --scene nanshan --query-only

已存在的文件默认不覆盖（`--force` 才覆盖）：5×5 那份由 Lead 抓取并落盘，重抓会静默改变
sha256，让 ident 产物的可复现性断掉。

数据许可：OpenStreetMap 贡献者 · ODbL 1.0。
"""

import argparse
import hashlib
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

from shapely.geometry import Polygon

HERE = Path(__file__).resolve().parent
BC = HERE.parent
SOURCE = BC / 'source'
sys.path.insert(0, str(BC))

import build_city as bc  # noqa: E402

# 多个公共实例：8×8 全区一次查询返回 5–10MB，主实例会用 chunked 编码中途断开（实测
# IncompleteRead），备选实例往往能一次过；都不行再按象限拆块（见 fetch_bbox）。
OVERPASS_ENDPOINTS = (
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
)
USER_AGENT = ('aio-world-ident/1.0 (+https://github.com/mohammadatiq472-source/ai-social-aio-dev; '
              'building identification pipeline)')


def overpass_query(bbox, named_only=False, relations=False):
    """bbox=(lon_min, lat_min, lon_max, lat_max) → 只含建筑的 Overpass QL。

    `out geom` 让 way 自带坐标：`source/*-osm.json` 里那份道路数据也是这种形态，下游解析器不用
    再拿节点表拼坐标。`["building"!="no"]` 排除 OSM 的显式"这里没有建筑"标记，否则会把拆除/
    不存在的地块当成建筑匹配上去。`named_only` 给 8×8 全区用（只关心具名建筑，省一半体积）。

    `relations=True` 必须打开，否则会丢**多面体建筑**：福田的 `relation/10837975`（市民中心，
    `building=civic`）和 `relation/15525717`（岗厦北站）就是 relation，只查 way 的裁片里没有它们
    ——换用新裁片会静默少掉市民中心这栋楼。
    """
    west, south, east, north = bbox
    area = f'({south},{west},{north},{east})'
    filters = '["building"]["building"!="no"]'
    if named_only:
        filters += '["name"]'
    parts = [f'way{filters}{area}']
    if relations:
        parts.append(f'relation{filters}{area}')
    return f'[out:json][timeout:600];({";".join(parts)};);out tags geom;'


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def post(endpoint, query, timeout):
    """发一次 Overpass 请求并返回解析后的 payload（失败抛异常，由调用方决定重试/拆块）。"""
    body = urllib.parse.urlencode({'data': query}).encode()
    request = urllib.request.Request(endpoint, data=body, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
    payload = json.loads(raw)
    if payload.get('remark'):
        raise RuntimeError(f'Overpass remark: {payload["remark"]}')
    return payload


def fetch_bbox(bbox, named_only, timeout, attempts=2):
    """按端点 × 重试拿齐一个 bbox 的 elements；整块拿不到就拆成四个象限分别取。

    拆块是必要的兜底：8×8 全区在 OR 主实例上一次 5–10MB 响应会被中途掐断，而每个象限都能一次过。
    拆块后按 (type, id) 去重——`way(bbox)` 的语义是"顶点落框内"，跨块的道路/建筑可能被两个象限
    各返回一次，重复计数会让 ident 的 stats 偏大。
    """
    errors = []
    for endpoint in OVERPASS_ENDPOINTS:
        for _ in range(attempts):
            try:
                return post(endpoint, overpass_query(bbox, named_only), timeout)
            except Exception as error:  # noqa: BLE001 —— 网络层错误类型太多，统一重试
                errors.append(f'{endpoint}: {type(error).__name__}: {error}')
                time.sleep(3)
    west, south, east, north = bbox
    mid_lon, mid_lat = (west + east) / 2, (south + north) / 2
    quadrants = [(west, south, mid_lon, mid_lat), (mid_lon, south, east, mid_lat),
                 (west, mid_lat, mid_lon, north), (mid_lon, mid_lat, east, north)]
    merged, seen = [], set()
    for quadrant in quadrants:
        payload = fetch_bbox(quadrant, named_only, timeout, attempts=1)
        for element in payload.get('elements', []):
            key = (element.get('type'), element.get('id'))
            if key in seen:
                continue
            seen.add(key)
            merged.append(element)
    meta = {'version': 0.6, 'generator': 'overpass (quadrant merge)', 'elements': merged,
            'aio:errors': errors, 'aio:quadrants': [list(q) for q in quadrants]}
    return meta


def expand_bbox(bbox, metres):
    """bbox 外扩若干米。为什么需要：按场景 bbox 精确裁的建筑轮廓会把边缘的楼裁成半个
    （例如 `way/776897369` 深圳能源大厦离福田东沿只有几米，裁片时点早于它的编辑 → 干脆没有它），
    外扩后再交给下游按需裁，才不会丢整栋楼。"""
    west, south, east, north = bbox
    lat = math.radians((south + north) / 2)
    dlat = metres / 111320.0
    dlon = metres / (111320.0 * math.cos(lat))
    return (west - dlon, south - dlat, east + dlon, north + dlat)


def assemble_rings(members):
    """relation 的 outer 折线 → 闭合环。建筑 multipolygon 的 outer 常被拆成几条共享端点的 way，
    按端点贪心拼接；拼不成闭环就丢弃（由调用方计入 skipped），不当成"没有这栋楼"。"""
    segments = []
    for member in members:
        geometry = member.get('geometry') or []
        if len(geometry) < 2:
            continue
        segments.append([(float(point['lon']), float(point['lat'])) for point in geometry])
    rings = []
    while segments:
        ring = list(segments.pop(0))
        grew = True
        while grew and not (len(ring) >= 4 and ring[0] == ring[-1]):
            grew = False
            head, tail = ring[0], ring[-1]
            for index, other in enumerate(segments):
                if tail == other[0]:
                    ring.extend(other[1:])
                elif tail == other[-1]:
                    ring.extend(list(reversed(other))[:-1])
                elif head == other[-1]:
                    ring = other[:-1] + ring
                elif head == other[0]:
                    ring = list(reversed(other))[:-1] + ring
                else:
                    continue
                segments.pop(index)
                grew = True
                break
        if len(ring) >= 4 and ring[0] == ring[-1]:
            rings.append(ring)
    return rings


def to_geojson(elements):
    """Overpass elements（way/relation + geometry）→ 与 `source/futian-osm.geojson` 同构的
    FeatureCollection。

    按 id 排序（way 与 relation 各自数字序，relation 在前）：同样的响应体产出逐字节相同的文件，
    便于"重抓后与原裁片比对"。非闭合 way 直接跳过（建筑轮廓必须是闭合环）。

    relation 只取 outer 环里面积最大的一个当外轮廓，**内院洞丢弃**：洞是院落/中庭，
    对"这栋楼在哪"没有影响，而正确拼装多环多洞的 multipolygon 是另一个量级的工作。
    """
    features = []
    stats = {'ways': 0, 'relations': 0, 'relationsAssembled': 0, 'relationsSkipped': 0,
             'waysSkipped': 0}
    for element in elements:
        kind = element.get('type')
        if kind == 'way':
            geometry = element.get('geometry') or []
            if len(geometry) < 4:
                stats['waysSkipped'] += 1
                continue
            ring = [[float(point['lon']), float(point['lat'])] for point in geometry]
            if ring[0] != ring[-1]:
                ring.append(ring[0])
            coordinates = [ring]
            stats['ways'] += 1
        elif kind == 'relation':
            stats['relations'] += 1
            members = [member for member in element.get('members') or []
                       if member.get('type') == 'way' and (member.get('role') or 'outer') == 'outer']
            rings = assemble_rings(members)
            if not rings:
                stats['relationsSkipped'] += 1
                continue
            coordinates = [max(rings, key=lambda item: Polygon(item).area)]
            stats['relationsAssembled'] += 1
        else:
            continue
        properties = dict(element.get('tags') or {})
        properties['osm_type'] = kind
        properties['osm_id'] = int(element['id'])
        features.append({'type': 'Feature', 'id': f"{kind}/{element['id']}",
                         'geometry': {'type': 'Polygon', 'coordinates': coordinates},
                         'properties': properties})
    features.sort(key=lambda feature: (feature['id'].split('/')[0],
                                       int(feature['id'].split('/')[1])))
    return {'type': 'FeatureCollection', 'features': features}, stats


def carry_relations(document, reference_path):
    """把另一份裁片里的 relation 要素并进来（只并 relation，不并 way）。

    为什么需要这个兜底：2026-11-23 重抓福田外扩裁片时，Overpass 对
    `relation["building"](bbox)` 返回 0 条（way 1,238 条正常），而 OSM 官方 API 当时连不上，
    无法独立复核 `relation/10837975`（市民中心，`building=civic`）是否被删改。旧裁片
    （`futian-osm.geojson`，2026-11-21 侦察）里有它，且同批 404 条共有 way 的质心位移实测 0.000m
    —— 说明两次抓取之间这一带的建筑几何没变，沿用旧 relation 是**有证据的**，不是猜。
    每个并入的要素打 `aio:carriedFrom` 标记，下游能看出它不是这次抓的。
    """
    reference = json.loads(Path(reference_path).read_text(encoding='utf-8'))
    existing = {feature['id'] for feature in document['features']}
    carried = []
    for feature in reference.get('features') or []:
        if not str(feature.get('id', '')).startswith('relation/'):
            continue
        if feature['id'] in existing:
            continue
        properties = dict(feature.get('properties') or {})
        properties['aio:carriedFrom'] = Path(reference_path).name
        properties['aio:carriedReason'] = ('Overpass relation query returned 0 relations on '
                                          '2026-11-23; OSM API unreachable')
        carried.append({'type': 'Feature', 'id': feature['id'],
                        'geometry': feature['geometry'], 'properties': properties})
    document['features'].extend(carried)
    document['features'].sort(key=lambda feature: (feature['id'].split('/')[0],
                                                   int(feature['id'].split('/')[1])))
    return [feature['id'] for feature in carried]


def verify_against(document, reference_path):
    """与另一份裁片比对：同名 way 的质心位移、只在一边出现的 id。

    "质心不变"是判断"重抓没有改变同一栋楼的几何"的硬条件：如果同一个 way 在两次抓取里
    质心漂了几十米，说明不是同一版数据（或 OSM 被编辑过），下游的坐标断言会莫名其妙地红。
    """
    reference = json.loads(Path(reference_path).read_text(encoding='utf-8'))
    reference_features = {feature['id']: feature for feature in reference.get('features') or []}
    fresh = {feature['id']: feature for feature in document['features']}
    shared = sorted(set(reference_features) & set(fresh), key=lambda item: int(item.split('/')[1]))
    worst = (0.0, None)
    for feature_id in shared:
        first = Polygon(reference_features[feature_id]['geometry']['coordinates'][0]).centroid
        second = Polygon(fresh[feature_id]['geometry']['coordinates'][0]).centroid
        latitude = math.radians(first.y)
        dx = (second.x - first.x) * 111320.0 * math.cos(latitude)
        dz = (second.y - first.y) * 111320.0
        distance = math.hypot(dx, dz)
        if distance > worst[0]:
            worst = (distance, feature_id)
    only_reference = sorted(set(reference_features) - set(fresh),
                            key=lambda item: int(item.split('/')[1]))
    only_fresh = sorted(set(fresh) - set(reference_features),
                        key=lambda item: int(item.split('/')[1]))
    print(json.dumps({'verifyAgainst': str(reference_path), 'shared': len(shared),
                      'maxCentroidShiftMetres': round(worst[0], 3), 'maxShiftId': worst[1],
                      'onlyInReference': len(only_reference), 'onlyInFresh': len(only_fresh),
                      'onlyInFreshSample': only_fresh[:8]}, ensure_ascii=False))
    return worst[0] > 0.5


def main(argv=None):
    parser = argparse.ArgumentParser(description='拉场景 bbox 的 OSM 建筑轮廓（Overpass → source/）')
    parser.add_argument('--scene', required=True,
                        choices=sorted(s for s in bc.SCENES if not bc.SCENES[s].get('bridgeOnly')))
    parser.add_argument('--out', type=Path, help='默认 source/{scene}-buildings-osm.json')
    parser.add_argument('--named-only', action='store_true', help='只取带 name 的建筑')
    parser.add_argument('--relations', action='store_true',
                        help='同时取 building multipolygon relation（缺了会丢市民中心这类楼）')
    parser.add_argument('--margin', type=float, default=0.0,
                        help='bbox 外扩米数（给"补裁片"用：默认 bbox 边缘的楼会被裁掉一半）')
    parser.add_argument('--format', choices=('overpass', 'geojson'), default='overpass',
                        help='overpass=原始响应（identify 直接读）；geojson=与 futian-osm.geojson 同构')
    parser.add_argument('--require', action='append', default=[],
                        help='必须出现在产物里的 OSM id（如 way/776897369）；缺失即失败')
    parser.add_argument('--carry-relations-from', type=Path,
                        help='把另一份裁片里的 relation 要素并进来（Overpass 不返回 relation 时的兜底）')
    parser.add_argument('--no-fetch', action='store_true',
                        help='不联网：读 --out 已有文件，只做 --carry-relations-from / 校验')
    parser.add_argument('--verify-against', type=Path,
                        help='与另一份裁片比对：同名 way 的质心位移（米）与新增/缺失统计')
    parser.add_argument('--force', action='store_true', help='覆盖已有文件')
    parser.add_argument('--query-only', action='store_true', help='只打印 Overpass QL，不联网')
    parser.add_argument('--timeout', type=int, default=900, help='HTTP 超时秒数（默认 900）')
    args = parser.parse_args(argv)

    config = bc.SCENES[args.scene]
    bbox = tuple(config['bbox'])
    if args.margin:
        bbox = expand_bbox(bbox, args.margin)
    query = overpass_query(bbox, args.named_only, args.relations)
    out = args.out or (SOURCE / f'{args.scene}-buildings-osm.json')
    print(f'scene={args.scene} bbox={tuple(round(v, 6) for v in bbox)} '
          f'margin={args.margin:g}m named_only={args.named_only} format={args.format} → {out}')
    print(query)
    if args.query_only:
        return 0
    if out.exists() and not args.force and not args.no_fetch:
        print(f'已存在，跳过（--force 覆盖）：{out} sha256={sha256(out)}')
        return 0

    started = time.time()
    if args.no_fetch:
        if not out.exists():
            raise SystemExit(f'--no-fetch 需要 --out 已存在：{out}')
        document = json.loads(out.read_text(encoding='utf-8'))
        shape_stats = {'mode': 'no-fetch'}
        report = {'output': str(out), 'mode': 'no-fetch'}
    else:
        payload = fetch_bbox(bbox, args.named_only, args.timeout)
        if payload.get('aio:errors'):
            print('主实例失败后拆象限成功；错误留档在 payload 的 aio:errors 里：', file=sys.stderr)
            for line in payload['aio:errors'][:6]:
                print('  ' + line, file=sys.stderr)
        elements = payload.get('elements', [])
        document, shape_stats = to_geojson(elements)
        report = {'output': str(out), 'elements': len(elements),
                  'named': sum(1 for e in elements if (e.get('tags') or {}).get('name')),
                  'seconds': round(time.time() - started, 1),
                  'osmTimestamp': (payload.get('osm3s') or {}).get('timestamp_osm_base')}

    if args.carry_relations_from:
        carried = carry_relations(document, args.carry_relations_from)
        report['carriedRelations'] = carried
        print(f'carry-relations: 并入 {len(carried)} 条 relation：{carried}')

    out.parent.mkdir(parents=True, exist_ok=True)
    if args.format == 'geojson':
        # 与 source/futian-osm.geojson 同构：FeatureCollection，feature.id = 'way/N' / 'relation/N'，
        # properties = 原始标签 + osm_type/osm_id。下游（identify / crop_inputs）两套解析器都能读。
        out.write_text(json.dumps(document, ensure_ascii=False, separators=(',', ':')) + '\n',
                       encoding='utf-8')
    else:
        # 原样写回（同一个 json 编解码往返，ensure_ascii=False 保持中文可读），不重排 elements：
        # 顺序属于响应内容，重排会让"同一次抓取的两次运行"看起来像两个数据源。
        out.write_text(json.dumps(payload, ensure_ascii=False) + '\n', encoding='utf-8')
    report['sha256'] = sha256(out)
    if args.format == 'geojson':
        report['features'] = len(document['features'])
        report['namedFeatures'] = sum(1 for feature in document['features']
                                      if (feature.get('properties') or {}).get('name'))
        report['shape'] = shape_stats
    print(json.dumps(report, ensure_ascii=False))

    failed = False
    if args.require:
        present = {feature['id'] for feature in document['features']} if args.format == 'geojson' \
            else {f"way/{element['id']}" for element in elements}
        missing = [item for item in args.require if item not in present]
        print(f'require: {len(args.require) - len(missing)}/{len(args.require)} 命中'
              + (f'，缺失 {missing}' if missing else ''))
        failed = failed or bool(missing)
    if args.verify_against and args.format == 'geojson':
        failed = verify_against(document, args.verify_against) or failed
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
