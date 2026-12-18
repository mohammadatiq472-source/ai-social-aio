"""把 OSM PBF 提取包按 bbox 转成 Overpass `out geom` 兼容的 JSON（本仓库 build-city 的唯一 OSM 消费格式）。

为什么需要这个工具（2026-12-07）：`fetch_region.py` 走 Overpass API，而
overpass-api.de / kumi.systems / private.coffee 三个镜像同时返回 500 或超时，
省域级（每城 15×15km × 十几个城）也远超 Overpass 的礼貌用量。
PBF 提取包（osm.fr / Geofabrik）是同一份 OSM 数据的离线镜像，转成本地 JSON 后
`crop_inputs.py` 与 `build_city.py` 一行都不用改。

输出与 `fetch_region.py#flatten_relations` 的口径**逐字段一致**，所以两个来源可以互换：
  {"version": 0.6, "generator": "pbf_to_osm", "elements": [
      {"type": "way", "id": <int>, "geometry": [{"lat":..,"lon":..}], "tags": {...}}, ...]}

三个必须与 Overpass 对齐的行为：
1. **relation 摊平成 way**：multipolygon（深圳湾、水库）的坐标在下游看来必须挂在 way 上。
   摊平后写 `aio:relation` / `aio:role`，inner 环保留 role 供消费方挖洞
   （与 fetch_region.py 同一套 tag 名）。
2. **只保留 fetch_region.py 同一批要素**：highway / natural=coastline / natural=water /
   waterway=riverbank / landuse，以及 natural=water|riverbank 的 relation。
   多收会把 PBF 变成几十倍的 JSON。
3. **bbox 过滤用要素几何**：way 的节点全在框外就丢；relation 的任一成员相交就留
   （与 crop_inputs.crop_overpass 的"任一成员相交"同义），避免把跨框的大水面切丢。

**为什么要两遍扫描**：pyosmium 的 `SimpleHandler` 里 `RelationMember` 只有
type/ref/role，**没有 `.geometry()`**（那是 `osmium.area` 的成员对象才有的 API）。
所以第一遍先记下"哪些水面 relation 引用了哪些 way"，第二遍由 way 自己带坐标输出，
再按 relation 的 role 摊平。两遍都只读同一个 PBF，不做网络请求。

用法（仓库根目录）：
    python world/tools/build-city/pbf_to_osm.py --pbf tmp/province-raw/guangdong.osm.pbf \
        --bbox 113.72 22.98 113.79 23.05 --out tmp/dongguan-raw/dongguan-osm.json
    # 多个 bbox 一次跑完（省域建多个城时省掉重复解析 PBF）
    python world/tools/build-city/pbf_to_osm.py --pbf <pbf> --cities cities.json --out-dir tmp/province-osm

cities.json 形状：{"dongguan": [west, south, east, north], ...}
"""

import argparse
import json
import sys
from pathlib import Path

import osmium

KEEP_NATURAL = {'coastline', 'water'}
KEEP_WATERWAY = {'riverbank'}


def wanted(tags):
    """这个要素是否属于 build_city 会消费的那几类。

    `building` 是 2026-12-08 补的：广东 PBF 里有 547,457 个建筑 way，其中
    109,613 个带 `name`、97,260 个带 `building:levels`、15,437 个带 `height`。
    第一版漏了这一类，后果是 9 个省域城全部变成"无名灰盒子"——GloBFP 只给轮廓与
    模型估高，没有名字/层数/用途。而 `build_city.py` 的消费端本来就已经支持
    这三个标签（`osm_buildings` / `osm_tall_buildings` 都会读），
    所以缺口只在转换这一层。

    注意：这里收的是**全部** building，不只是高楼。城中村/住宅/厂房的底图
    同样需要（否则只剩 GloBFP 的体量，没有真实高度标签可用）。
    """
    if 'highway' in tags:
        return True
    if tags.get('natural') in KEEP_NATURAL:
        return True
    if tags.get('waterway') in KEEP_WATERWAY:
        return True
    if 'landuse' in tags:
        return True
    # `building=no` 是"这里不是建筑"的显式否定标签，收进来只会制造噪音。
    if tags.get('building') not in (None, 'no'):
        return True
    return False


def bbox_hit(coords, bbox):
    """任一坐标落在 bbox 内即算相交。

    刻意不做精确线段-矩形求交：调用方随后会用 crop_inputs.py / build_city.py 精确裁，
    这里只负责"别把可能相交的要素丢掉"。bbox 是 (west, south, east, north)。
    """
    west, south, east, north = bbox
    for lon, lat in coords:
        if west <= lon <= east and south <= lat <= north:
            return True
    return False


def way_coords(way):
    coords = []
    try:
        for node in way.nodes:
            if node.location.valid():
                coords.append((node.location.lon, node.location.lat))
    except osmium.InvalidLocationError:
        # 缺节点坐标（提取包边界上的截断 way）：跳过而不是炸掉整趟。
        return []
    return coords


class RelationScan(osmium.SimpleHandler):
    """第一遍：只收集水面类 relation 的成员 way id 与 role。"""

    def __init__(self):
        super().__init__()
        self.relations = []  # [{id, tags, parts: [(role, ref)]}]
        self.stats = {'relation': 0}

    def relation(self, relation):
        tags = dict(relation.tags)
        natural = tags.get('natural')
        waterway = tags.get('waterway')
        if natural != 'water' and waterway not in KEEP_WATERWAY:
            return
        parts = [(member.role, member.ref) for member in relation.members
                 if member.type == 'w' and member.role]
        if not parts:
            return
        self.stats['relation'] += 1
        self.relations.append({'id': relation.id, 'tags': tags, 'parts': parts})


class WayScan(osmium.SimpleHandler):
    """第二遍：输出 way 几何；水面 relation 的成员 way 按 role 摊平输出。"""

    def __init__(self, boxes, relations):
        super().__init__()
        self.boxes = boxes
        self.buckets = {name: [] for name in boxes}
        # way id -> [(relation_id, relation_tags, role)]
        self.membership = {}
        for relation in relations:
            for role, ref in relation['parts']:
                self.membership.setdefault(ref, []).append((relation['id'], relation['tags'], role))
        self.stats = {'way': 0, 'relation_way': 0, 'kept': {name: 0 for name in boxes}}

    def way(self, way):
        tags = dict(way.tags)
        is_relation_member = way.id in self.membership
        if not is_relation_member and not wanted(tags):
            return
        self.stats['way'] += 1
        coords = way_coords(way)
        if len(coords) < 2:
            return
        payload = [{
            'type': 'way',
            'id': way.id,
            'geometry': [{'lat': lat, 'lon': lon} for lon, lat in coords],
            'tags': dict(tags),
        }]
        if is_relation_member:
            self.stats['relation_way'] += 1
            payload = []
            for relation_id, relation_tags, role in self.membership[way.id]:
                flat = dict(relation_tags)
                # 成员 way 自己的 tag 覆盖 relation 的（与 fetch_region.flatten_relations 同序）
                flat.update(tags)
                flat['aio:relation'] = str(relation_id)
                flat['aio:role'] = role
                payload.append({
                    'type': 'way',
                    'id': way.id,
                    'geometry': [{'lat': lat, 'lon': lon} for lon, lat in coords],
                    'tags': flat,
                })
        for name, bbox in self.boxes.items():
            if not bbox_hit(coords, bbox):
                continue
            self.buckets[name].extend(payload)
            self.stats['kept'][name] += len(payload)


def _has_poi_tags(tags):
    if tags.get('barrier') == 'gate':
        return True
    for key in ('shop', 'amenity', 'historic', 'addr:housenumber', 'entrance', 'tourism', 'office'):
        if key in tags:
            return True
    return False


def _way_center(coords):
    pts = coords[:-1] if len(coords) >= 4 and coords[0] == coords[-1] else coords
    if not pts:
        return None
    n = len(pts)
    return sum(p[0] for p in pts) / n, sum(p[1] for p in pts) / n


class PoiWayScan(WayScan):
    """仅在传入 --poi-out 时启用：在保留原 way 输出的同时收集 node/way POI。"""

    def __init__(self, boxes, relations, extract_fn, snapshot=None):
        super().__init__(boxes, relations)
        self.extract_fn = extract_fn
        self.snapshot = snapshot
        self.poi_buckets = {name: [] for name in boxes}
        self.stats['poi_node'] = 0
        self.stats['poi_way'] = 0

    def node(self, node):
        if not node.location.valid():
            return
        tags = dict(node.tags)
        if not _has_poi_tags(tags):
            return
        lon, lat = node.location.lon, node.location.lat
        rec = self.extract_fn('node', node.id, lon, lat, tags, snapshot=self.snapshot)
        if rec is None:
            return
        matched = False
        for name, bbox in self.boxes.items():
            if bbox_hit([(lon, lat)], bbox):
                self.poi_buckets[name].append(rec)
                matched = True
        if matched:
            self.stats['poi_node'] += 1

    def way(self, way):
        super().way(way)
        tags = dict(way.tags)
        if not _has_poi_tags(tags):
            return
        coords = way_coords(way)
        if len(coords) < 2:
            return
        center = _way_center(coords)
        if center is None:
            return
        lon, lat = center
        rec = self.extract_fn('way', way.id, lon, lat, tags, snapshot=self.snapshot)
        if rec is None:
            return
        matched = False
        for name, bbox in self.boxes.items():
            if bbox_hit(coords, bbox):
                self.poi_buckets[name].append(rec)
                matched = True
        if matched:
            self.stats['poi_way'] += 1


def write_bucket(path, elements):
    payload = {'version': 0.6, 'generator': 'pbf_to_osm', 'elements': elements}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    return path.stat().st_size


def parse_bbox(text):
    parts = [float(v) for v in text.replace(',', ' ').split()]
    if len(parts) != 4:
        raise SystemExit('--bbox 需要 4 个数：west south east north')
    west, south, east, north = parts
    if not (west < east and south < north):
        raise SystemExit('--bbox 顺序必须是 west south east north')
    return (west, south, east, north)


def main(argv=None):
    parser = argparse.ArgumentParser(description='OSM PBF → Overpass 兼容 JSON（按 bbox 过滤）')
    parser.add_argument('--pbf', type=Path, required=True)
    parser.add_argument('--bbox', type=parse_bbox, help='west south east north（单城）')
    parser.add_argument('--out', type=Path, help='单城输出文件')
    parser.add_argument('--cities', type=Path, help='多城 bbox 表 JSON')
    parser.add_argument('--out-dir', type=Path, help='多城输出目录')
    parser.add_argument('--poi-out', type=Path, help='可选：同时导出标准化 L2 POI JSON（单城为文件路径，多城为目录）')
    parser.add_argument('--scene', help='可选：--poi-out 的场景名（默认取输出文件名去 -osm）')
    args = parser.parse_args(argv)

    if args.bbox and args.out:
        boxes = {args.out.stem: args.bbox}
        out_dir = args.out.parent
        single = args.out
    elif args.cities and args.out_dir:
        table = json.loads(args.cities.read_text(encoding='utf-8'))
        boxes = {name: tuple(value) for name, value in table.items() if not name.startswith('_')}
        out_dir = args.out_dir
        single = None
    else:
        raise SystemExit('需要 --bbox + --out，或 --cities + --out-dir')

    if not args.pbf.exists():
        raise SystemExit(f'PBF 不存在：{args.pbf}')

    print(f'第一遍：扫描水面 relation …', file=sys.stderr)
    scan = RelationScan()
    scan.apply_file(str(args.pbf), locations=True)
    print(f'  水面 relation {scan.stats["relation"]} 个', file=sys.stderr)

    print(f'第二遍：扫描 way 并输出 …', file=sys.stderr)
    if args.poi_out is not None:
        here = str(Path(__file__).resolve().parent)
        if here not in sys.path:
            sys.path.insert(0, here)
        from poi.schema import build_l2_document, extract_osm_poi_record
        ways = PoiWayScan(boxes, scan.relations, extract_osm_poi_record)
    else:
        ways = WayScan(boxes, scan.relations)
    ways.apply_file(str(args.pbf), locations=True)
    print(f'  way {ways.stats["way"]}（其中 relation 成员 {ways.stats["relation_way"]}）', file=sys.stderr)

    total = 0
    for name in boxes:
        elements = ways.buckets[name]
        path = single if single is not None else (out_dir / f'{name}-osm.json')
        size = write_bucket(path, elements)
        total += size
        print(f'{name}: {len(elements)} 元素 → {path} ({size / 1024:.1f} KB)', file=sys.stderr)
    if args.poi_out is not None:
        for name in boxes:
            scene_name = args.scene if (single is not None and args.scene) else name.removesuffix('-osm')
            poi_path = args.poi_out if single is not None else (args.poi_out / f'{scene_name}-osm-poi.json')
            poi_doc = build_l2_document(
                scene=scene_name,
                source='osm',
                license_name='ODbL',
                records=ways.poi_buckets[name],
            )
            poi_path.parent.mkdir(parents=True, exist_ok=True)
            poi_path.write_text(json.dumps(poi_doc, ensure_ascii=False, indent=2), encoding='utf-8')
            print(f'{scene_name} POI: {len(poi_doc["records"])} 条 → {poi_path}', file=sys.stderr)
    print(f'合计 {total / 1024 / 1024:.2f} MB', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
