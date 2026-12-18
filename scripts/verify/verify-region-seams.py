# -*- coding: utf-8 -*-
"""T-119 跨区衔接检查（纯数据，默认不需要 dev 服务 / 浏览器）。

为什么是纯数据：接缝问题的根源在**产物**里（各场景 bounds、楼轮廓、道路端点、id 命名空间、
分区 zones），不是渲染。先把数字量出来，T-092（跨区无缝流式）才知道要补多宽的洞、补哪几条路。

做法（与 `world/tools/build-city/build_city.py#frame` 同一套投影，不引入任何新依赖）：
  1. 每个场景的本地米坐标 (x 东, z 南) 按它自己的 `origin` 反算到经纬度，再投到**统一世界系**
     （世界原点 = 福田 origin 114.054/22.540，与 docs/agents/reports/seamless-design.md §1 一致）。
     这样不同场景的几何可以放在同一张米制图上比较，而不需要改任何产物。
  2. 逐场景：bounds/spawn 合法、瓦片封面完整（文件存在、瓦片面积 = 场景面积、计数 = 索引计数）、
     楼轮廓不越界（产物是干净裁剪的）、楼型 category 覆盖率、场景内 id 唯一。
  3. 逐相邻区对：接缝空隙（bbox 距离）/ 重叠面积、同 id 重复楼（及同 id 但几何偏移 > 阈值）、
     跨 id 命名空间的“隐形重复楼”、跨区道路端点能否接上（同 OSM way 两半的端点距离）、
     跨区断头路（贴着自己边界、对面 `gap+25 m` 内没有任何道路顶点且同 way 不在对面）、
     贴边界被切断的楼是否被对面续上、接缝带里的楼型占比差（配 zones 的分区类型占比作参考）。

断言口径（都可用参数改）：
  --seam-must 60       “必须接上”的区对接缝空隙上限（米）
  --seam-doc 1300      “已知要补的洞”的接缝空隙上限（米）
  --join 25            跨区道路端点可接距离（米）
  --dup-offset 5       同一个 id 在两侧的形心偏移上限（米）
  --hidden-dup 6       不同 id 但形心 ≤ 该距离 ⇒ 隐形重复楼（米）
  --cut-continue 0.9   贴边被切断的楼被对面续上的最低比例
  --cat-diff 0.5       接缝带楼型占比最大差值上限
  --deadend-max 3      每对区“跨区断头路”的绝对上限（同时要求占比 ≤ 5%）

用法（仓库根目录，无需 dev 服务）：
  python scripts/verify/verify-region-seams.py
  python scripts/verify/verify-region-seams.py --detail          # 打每对区的明细与 Top 问题
  python scripts/verify/verify-region-seams.py --only qianhai~nanshan
  python scripts/verify/verify-region-seams.py --json tmp/seams.json

末行固定输出 {"passed":N,"total":N}；有失败退出码 1，数据缺失只记 SKIP（不冒充通过）。
"""
import argparse
import collections
import json
import math
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CITY = ROOT / 'world/assets/city'

# 与 world/tools/build-city/build_city.py 顶部常量一致（WGS84）。
SEMI_MAJOR = 6378137.0
E2 = 6.69437999014e-3
# 世界原点取福田 origin：中心五区最大的一簇在它西南 10–18 km，龙岗最远 28.7 km。
WORLD_ORIGIN = [114.054, 22.540]

DEFAULTS = dict(
    seam_must=60.0,
    seam_doc=1300.0,
    join=25.0,
    dup_offset=5.0,
    hidden_dup=6.0,
    cut_continue=0.9,
    cat_diff=0.5,
    deadend_max=3,
    deadend_ratio=0.05,
    band=60.0,          # 接缝带：贴边界多少米内算“面朝对面”
    edge_tol=1.0,       # 道路端点/楼顶点距自己边界多近算“贴边”
    cell=50.0,          # 空间网格边长
)

# 场景对。第 3 列是判定口径：
#   must   = 数据已经相接/重叠，必须无缝（空隙 ≤ --seam-must）
#   gap    = 已知的洞，T-092 要补（空隙 ≤ --seam-doc，几何检查照跑以便量出洞的两侧对不对齐）
#   card   = 任务卡点名但产物本身断开，只记录空隙并 SKIP 几何检查（不许编数）
#   future = P4 以后的事，整对 SKIP
PAIRS = [
    ('futian', 'shenzhen-central', 'must', '福田 ↔ 中央走廊'),
    ('qianhai', 'nanshan', 'must', '前海 ↔ 南山'),
    ('qianhai', 'baoan', 'must', '前海 ↔ 宝安'),
    ('nanshan', 'nanshan-wide', 'must', '南山 ↔ 南山全区'),
    ('baoan', 'baoan-pilot', 'must', '宝安 ↔ 宝安试点'),
    ('qianhai', 'nanshan-wide', 'must', '前海 ↔ 南山全区'),
    ('baoan', 'nanshan-wide', 'must', '宝安 ↔ 南山全区'),
    ('nanshan', 'baoan', 'gap', '南山 ↔ 宝安'),
    ('shenzhen-central', 'nanshan', 'gap', '中央走廊 ↔ 南山'),
    ('futian', 'nanshan', 'card', '福田 ↔ 南山'),
    ('futian', 'luohu', 'card', '福田 ↔ 罗湖'),
    ('longhua', 'shenzhen-central', 'future', '龙华 ↔ 中央走廊'),
]

CATEGORIES = {'tower', 'office', 'generic', 'residential', 'urban_village', 'civic', 'industrial'}
META_DIRS = {'ads', 'collect', 'ident', 'kit', 'materials', 'metro', 'nav', 'plaques', 'reference', 'zones', 'tiles'}
META_FILES = {'facade-palette.json'}


# ---------------------------------------------------------------------------
# 投影 / 几何
# ---------------------------------------------------------------------------
def frame(origin):
    """(lon, lat) → (x 东, z 南) 的米制比例尺；与 build_city.frame 同源。"""
    lat = math.radians(origin[1])
    ellipsoid = 1 - E2 * math.sin(lat) ** 2
    sx = SEMI_MAJOR / math.sqrt(ellipsoid) * math.cos(lat) * math.pi / 180
    sz = SEMI_MAJOR * (1 - E2) / ellipsoid ** 1.5 * math.pi / 180
    return sx, sz


WSX, WSZ = frame(WORLD_ORIGIN)


def to_world(lon, lat):
    return (lon - WORLD_ORIGIN[0]) * WSX, -(lat - WORLD_ORIGIN[1]) * WSZ


def scene_to_world(origin):
    """返回 (x, z) 场景本地米 → 世界米 的函数。"""
    sx, sz = frame(origin)

    def f(x, z):
        lon = origin[0] + x / sx
        lat = origin[1] - z / sz
        wl, wb = to_world(lon, lat)
        return wl, wb

    return f


def bbox_of_scene(origin, bounds):
    sx, sz = frame(origin)
    lon_w = origin[0] + bounds[0] / sx
    lon_e = origin[0] + bounds[2] / sx
    lat_n = origin[1] - bounds[1] / sz
    lat_s = origin[1] - bounds[3] / sz
    x0, z0 = to_world(lon_w, lat_n)
    x1, z1 = to_world(lon_e, lat_s)
    return [min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1)]


def point_bbox_dist(bb, x, z):
    dx = max(0.0, bb[0] - x, x - bb[2])
    dz = max(0.0, bb[1] - z, z - bb[3])
    return math.hypot(dx, dz)


def point_bbox_edge_dist(bb, x, z):
    if bb[0] <= x <= bb[2] and bb[1] <= z <= bb[3]:
        return min(x - bb[0], bb[2] - x, z - bb[1], bb[3] - z)
    return point_bbox_dist(bb, x, z)


def bbox_relation(a, b):
    gx = max(0.0, max(a[0], b[0]) - min(a[2], b[2]))
    gz = max(0.0, max(a[1], b[1]) - min(a[3], b[3]))
    ox = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    oz = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return dict(gap=math.hypot(gx, gz), gap_x=gx, gap_z=gz,
                overlap_m2=ox * oz, overlap_x=ox, overlap_z=oz)


def ring_centroid(rings):
    """面积加权形心（取最大环）；楼轮廓可能是多多边形，取主要那面。"""
    best = None
    best_area = 0.0
    for ring in rings:
        n = len(ring)
        if n < 3:
            continue
        area = cx = cz = 0.0
        for i in range(n):
            x1, z1 = ring[i]
            x2, z2 = ring[(i + 1) % n]
            cross = x1 * z2 - x2 * z1
            area += cross
            cx += (x1 + x2) * cross
            cz += (z1 + z2) * cross
        if abs(area) > best_area:
            best_area = abs(area)
            best = (cx / (3 * area), cz / (3 * area)) if area else (ring[0][0], ring[0][1])
    if best is None and rings and rings[0]:
        best = (rings[0][0][0], rings[0][0][1])
    return best


class Grid(object):
    """均匀网格最近邻；半径按候选格数展开，够用就行（点数 ≤ 2e5）。"""

    def __init__(self, points, cell):
        self.cell = cell
        self.cells = collections.defaultdict(list)
        for i, (x, z) in enumerate(points):
            self.cells[(int(x // cell), int(z // cell))].append((x, z, i))

    def nearest(self, x, z, max_r):
        if not self.cells:
            return float('inf'), None
        cx, cz = int(x // self.cell), int(z // self.cell)
        r = int(math.ceil(max_r / self.cell)) + 1
        best, best_i = float('inf'), None
        for i in range(-r, r + 1):
            for j in range(-r, r + 1):
                for px, pz, idx in self.cells.get((cx + i, cz + j), ()):
                    d = math.hypot(x - px, z - pz)
                    if d < best:
                        best, best_i = d, idx
        return best, best_i


# ---------------------------------------------------------------------------
# 场景装载
# ---------------------------------------------------------------------------
def discover():
    """发现所有场景：单 JSON（futian.json）与瓦片场景（<scene>/index.json）。"""
    found = {}
    for path in sorted(CITY.glob('*.json')):
        if path.name in META_FILES:
            continue
        try:
            doc = json.loads(path.read_text(encoding='utf-8'))
        except Exception:
            continue
        if not isinstance(doc, dict) or 'bounds' not in doc or 'origin' not in doc:
            continue
        if not ('buildings' in doc or 'roads' in doc or 'tiles' in doc):
            continue
        found[doc.get('scene') or path.stem] = (path, doc, None, [])
    for path in sorted(CITY.iterdir()):
        if not path.is_dir() or path.name in META_DIRS:
            continue
        idx = path / 'index.json'
        if not idx.exists():
            continue
        try:
            doc = json.loads(idx.read_text(encoding='utf-8'))
        except Exception:
            found[path.name] = (idx, {}, path, ['index.json 不是合法 JSON'])
            continue
        found[doc.get('scene') or path.name] = (idx, doc, path, [])
    return found


def load_scene(key, path, doc, tile_dir, notes):
    info = dict(key=key, path=str(path.relative_to(ROOT)), doc=doc, errors=list(notes),
                buildings=[], roads=[], zones=[], tiles=[], counts={})
    origin = doc.get('origin')
    bounds = doc.get('bounds')
    if not (isinstance(origin, list) and len(origin) == 2 and isinstance(bounds, list) and len(bounds) == 4):
        info['errors'].append('缺少 origin/bounds')
        return info
    info['origin'] = [float(origin[0]), float(origin[1])]
    info['bounds'] = [float(v) for v in bounds]
    info['name'] = doc.get('name') or key
    info['version'] = doc.get('version')
    info['spawn'] = doc.get('spawn')
    info['world'] = bbox_of_scene(info['origin'], info['bounds'])
    info['to_world'] = scene_to_world(info['origin'])
    sx, sz = frame(info['origin'])
    info['scale'] = (sx, sz)

    def add_buildings(items):
        for b in items or []:
            rings = b.get('rings') or []
            c = ring_centroid(rings)
            if c is None:
                info['errors'].append('楼 %s 没有可解析轮廓' % b.get('id'))
                continue
            wx, wz = info['to_world'](c[0], c[1])
            verts = [info['to_world'](px, pz) for ring in rings for px, pz in ring]
            info['buildings'].append(dict(id=str(b.get('id')), cat=b.get('category') or 'MISSING',
                                          x=wx, z=wz, h=b.get('height') or 0.0, verts=verts))

    def add_roads(items):
        for r in items or []:
            pts = [info['to_world'](px, pz) for px, pz in (r.get('points') or [])]
            if len(pts) < 2:
                info['errors'].append('路 %s 点数 < 2' % r.get('id'))
                continue
            rid = str(r.get('id'))
            info['roads'].append(dict(id=rid, base=rid.split(':')[0], pts=pts,
                                      w=r.get('width') or 0))

    tiles = doc.get('tiles')
    if tile_dir is not None and isinstance(tiles, list):
        info['tiles'] = tiles
        declared = doc.get('counts') or {}
        got = collections.Counter()
        for t in tiles:
            rel = t.get('file')
            if not rel:
                info['errors'].append('瓦片 %s 没有 file' % t.get('id'))
                continue
            tp = tile_dir / rel
            if not tp.exists():
                info['errors'].append('瓦片文件缺失 %s' % rel)
                continue
            try:
                td = json.loads(tp.read_text(encoding='utf-8'))
            except Exception as exc:
                info['errors'].append('瓦片 %s 解析失败：%s' % (rel, exc))
                continue
            tb = t.get('bounds')
            if not (isinstance(tb, list) and len(tb) == 4):
                info['errors'].append('瓦片 %s 没有 bounds' % rel)
            else:
                tb = [float(v) for v in tb]
                if (tb[0] < info['bounds'][0] - 0.5 or tb[2] > info['bounds'][2] + 0.5 or
                        tb[1] < info['bounds'][1] - 0.5 or tb[3] > info['bounds'][3] + 0.5):
                    info['errors'].append('瓦片 %s bounds 越出场景 bounds' % rel)
                t['_area'] = (tb[2] - tb[0]) * (tb[3] - tb[1])
            add_buildings(td.get('buildings'))
            add_roads(td.get('roads'))
            got['buildings'] += len(td.get('buildings') or [])
            got['roads'] += len(td.get('roads') or [])
            tc = t.get('counts') or {}
            for k in ('buildings', 'roads', 'greens'):
                if k in tc and tc[k] != len(td.get(k) or []):
                    info['errors'].append('瓦片 %s counts.%s=%s 实际 %s' % (rel, k, tc[k], len(td.get(k) or [])))
        info['counts'] = {'declared': declared, 'actual': dict(got),
                          'tile_count_sum': dict(collections.Counter({k: sum((t.get('counts') or {}).get(k, 0) for t in tiles)
                                                                      for k in ('buildings', 'roads', 'greens')}))}
    else:
        add_buildings(doc.get('buildings'))
        add_roads(doc.get('roads'))
        info['counts'] = {'declared': dict(doc.get('counts') or {}),
                          'actual': {'buildings': len(info['buildings']), 'roads': len(info['roads'])},
                          'tile_count_sum': {}}

    zpath = CITY / 'zones' / ('%s.json' % key)
    if zpath.exists():
        try:
            zd = json.loads(zpath.read_text(encoding='utf-8'))
            for z in zd.get('zones') or []:
                poly = [info['to_world'](px, pz) for px, pz in z.get('polygon') or []]
                if len(poly) < 3:
                    info['errors'].append('zone %s 多边形点数 < 3' % z.get('id'))
                    continue
                xs = [p[0] for p in poly]
                zs = [p[1] for p in poly]
                info['zones'].append(dict(id=str(z.get('id')), type=z.get('type') or 'unknown',
                                          name=z.get('name') or '', poly=poly,
                                          bbox=[min(xs), min(zs), max(xs), max(zs)]))
        except Exception as exc:
            info['errors'].append('zones 解析失败：%s' % exc)
    return info


# ---------------------------------------------------------------------------
# 断言收集
# ---------------------------------------------------------------------------
class Report(object):
    def __init__(self, scenes, pairs, opts):
        self.scenes = scenes
        self.pairs = pairs
        self.opts = opts
        self.checks = []
        self.skips = []
        self.issues = []

    def check(self, cid, scope, ok, detail, issue=None, weight=None):
        self.checks.append(dict(id=cid, scope=scope, ok=bool(ok), detail=detail))
        if not ok:
            self.issues.append(dict(id=cid, scope=scope, detail=detail, **(issue or {})))
        return ok

    def skip(self, cid, scope, reason):
        self.skips.append(dict(id=cid, scope=scope, reason=reason))

    def counts(self):
        return sum(1 for c in self.checks if c['ok']), len(self.checks)


def scene_checks(rep, scenes):
    for key, sc in scenes.items():
        scope = 'scene:%s' % key
        errs = list(sc['errors'])
        if 'bounds' not in sc:
            rep.check('scene:%s:parse' % key, scope, False, '; '.join(errs) or '无法解析')
            continue
        b = sc['bounds']
        o = sc['origin']
        sx, sz = sc['scale']
        if not (b[2] > b[0] and b[3] > b[1]):
            errs.append('bounds 宽高 <= 0')
        if (b[2] - b[0]) / sx > 0.2 or (b[3] - b[1]) / sz > 0.2:
            errs.append('bounds 超过 22 km（口径可疑）')
        sp = sc.get('spawn')
        if isinstance(sp, list) and len(sp) == 3:
            px, pz = sp[0], sp[2]
            if not (b[0] - 1 <= px <= b[2] + 1 and b[1] - 1 <= pz <= b[3] + 1):
                errs.append('spawn 在 bounds 外 (%.0f, %.0f)' % (px, pz))
        total = len(sc['buildings']) + len(sc['roads'])
        if total == 0 and not sc['tiles']:
            rep.skip('scene:%s:parse' % key, scope, '场景没有 buildings/roads（纯桥/空场景）')
        else:
            rep.check('scene:%s:parse' % key, scope, not errs,
                      'b=%d r=%d spawn=%s %s' % (len(sc['buildings']), len(sc['roads']),
                                                 'in' if sp else '-', '; '.join(errs)))

        # 场景内 id 唯一 + 楼型覆盖
        bids = collections.Counter(x['id'] for x in sc['buildings'])
        rids = collections.Counter(x['id'] for x in sc['roads'])
        dup_b = [k for k, v in bids.items() if v > 1]
        dup_r = [k for k, v in rids.items() if v > 1]
        empty = [k for k in list(bids) + list(rids) if not k or k == 'None']
        if sc['buildings'] or sc['roads']:
            rep.check('scene:%s:ids' % key, scope, not (dup_b or dup_r or empty),
                      'dup_b=%d dup_r=%d empty=%d' % (len(dup_b), len(dup_r), len(empty)),
                      issue=dict(kind='duplicate-id', samples=(dup_b + dup_r)[:3]))
            cats = collections.Counter(x['cat'] for x in sc['buildings'])
            n = sum(cats.values()) or 1
            missing = cats.get('MISSING', 0)
            bad = sum(v for k, v in cats.items() if k not in CATEGORIES and k != 'MISSING')
            cover = 1.0 - (missing + bad) / n
            rep.check('scene:%s:categories' % key, scope, cover >= 0.95,
                      'category 覆盖 %.1f%%（MISSING %d / %d）' % (cover * 100, missing, n),
                      issue=dict(kind='category-missing', samples=['MISSING x%d' % missing] if missing else []))
        else:
            rep.skip('scene:%s:ids' % key, scope, '无楼/路数据')
            rep.skip('scene:%s:categories' % key, scope, '无楼数据')

        # 瓦片封面：面积守恒、计数守恒、无重复格
        if sc['tiles']:
            tiles = sc['tiles']
            area = sum(t.get('_area', 0.0) for t in tiles)
            bounds_area = (b[2] - b[0]) * (b[3] - b[1])
            footprint = collections.Counter(tuple(t.get('bounds') or []) for t in tiles)
            same = [k for k, v in footprint.items() if v > 1]
            ts = float(sc['doc'].get('tileSize') or 1000.0)
            oversize = [t.get('id') for t in tiles if t.get('_area', 0) > ts * ts * 1.02]
            dec = sc['counts'].get('declared') or {}
            act = sc['counts'].get('actual') or {}
            count_bad = [k for k in ('buildings', 'roads') if k in dec and dec[k] != act.get(k, 0)]
            ok = (abs(area - bounds_area) <= bounds_area * 1e-6 and not same and not oversize
                  and not count_bad and not errs)
            rep.check('scene:%s:tiles' % key, scope, ok,
                      'tiles=%d 面积守恒=%.6f 重复格=%d 超大=%d 计数不一致=%s err=%d' %
                      (len(tiles), area / bounds_area if bounds_area else 0, len(same), len(oversize),
                       count_bad or '-', len(errs)),
                      issue=dict(kind='tile-coverage', samples=(same + oversize)[:3]))
        # 楼轮廓不越界（产物应为干净裁剪；越界说明裁剪口径分叉）
        if sc['buildings']:
            out = 0
            for x in sc['buildings']:
                for vx, vz in x['verts']:
                    if (vx < sc['world'][0] - 1.0 or vx > sc['world'][2] + 1.0 or
                            vz < sc['world'][1] - 1.0 or vz > sc['world'][3] + 1.0):
                        out += 1
                        break
            rep.check('scene:%s:clip' % key, scope, out == 0,
                      '越出 bounds 的楼 %d / %d' % (out, len(sc['buildings'])),
                      issue=dict(kind='clip-outside', samples=[str(out)]))


# ---------------------------------------------------------------------------
# 区对检查
# ---------------------------------------------------------------------------
def grid_of_buildings(bs, cell):
    return Grid([(x['x'], x['z']) for x in bs], cell)


def building_vertices_grid(bs, cell):
    pts = []
    for x in bs:
        pts.extend(x['verts'])
    return Grid(pts, cell)


def road_vertex_grid(rs, cell):
    pts = []
    for r in rs:
        pts.extend(r['pts'])
    return Grid(pts, cell)


def zone_mix(zones, buildings, other_bb, band):
    """接缝带（距对面 bbox ≤ band）里，按分区多边形点落入统计类型；没有分区落点记 none。"""
    mix = collections.Counter()
    for x in buildings:
        if point_bbox_dist(other_bb, x['x'], x['z']) > band:
            continue
        hit = None
        for z in zones:
            zb = z['bbox']
            if not (zb[0] <= x['x'] <= zb[2] and zb[1] <= x['z'] <= zb[3]):
                continue
            if point_in_poly(z['poly'], x['x'], x['z']):
                hit = z['type']
                break
        mix[hit or 'none'] += 1
    n = sum(mix.values()) or 1
    return {k: round(v / n, 2) for k, v in mix.items()}, sum(mix.values())


def point_in_poly(poly, x, z):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, zi = poly[i]
        xj, zj = poly[j]
        if ((zi > z) != (zj > z)) and (x < (xj - xi) * (z - zi) / ((zj - zi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def pair_checks(rep, scenes, pair):
    a, b, kind, label = pair
    if a not in scenes or b not in scenes:
        rep.skip('pair:%s~%s' % (a, b), label, '场景缺失（%s/%s）' % (a, b))
        return None
    A, B = scenes[a], scenes[b]
    opts = rep.opts
    rel = bbox_relation(A['world'], B['world'])
    gap = rel['gap']
    scope = 'pair:%s~%s' % (a, b)
    rec = dict(pair=scope, label=label, kind=kind, gap=gap, gap_x=rel['gap_x'], gap_z=rel['gap_z'],
               overlap_km2=rel['overlap_m2'] / 1e6, overlap_x=rel['overlap_x'], overlap_z=rel['overlap_z'],
               a=a, b=b, runnable=True, notes=[])
    detail = '空隙 %.0f m（dx=%.0f dz=%.0f）/ 重叠 %.3f km²（%.0f×%.0f m）' % (
        gap, rel['gap_x'], rel['gap_z'], rec['overlap_km2'], rel['overlap_x'], rel['overlap_z'])

    if kind == 'future':
        rep.skip('pair:%s~%s:all' % (a, b), label, 'P4 才接（%s）' % detail)
        rec['runnable'] = False
        return rec
    if kind == 'card' and gap > opts['seam_doc']:
        # 卡面点名但产物根本没连上：只报空隙，几何检查全部 SKIP（不许把 8 km 外的楼当接缝）
        rep.skip('pair:%s~%s:geometry' % (a, b), label,
                 '产物断开 %.2f km，无法做接缝几何（需先补数据）%s' % (gap / 1000.0,
                                                                     '；卡面要求的相邻关系在数据里不存在'))
        rec['runnable'] = False
        rec['notes'].append('card-gap %.0f m' % gap)
        return rec
    limit = opts['seam_must'] if kind == 'must' else opts['seam_doc']
    rep.check('pair:%s~%s:gap' % (a, b), label, gap <= limit,
              '%s（阈值 %s）' % (detail, '%d m 必须接上' % limit if kind == 'must' else '%d m 已知要补' % limit),
              issue=dict(kind='seam-gap', coord='(%.0f, %.0f)' % tuple(x for x in (A['world'][2], (A['world'][1] + A['world'][3]) / 2))
                         if True else ''))

    # ---- 1. 同 id 重复楼：必须几何一致 ----
    ma = {x['id']: x for x in A['buildings']}
    mb = {x['id']: x for x in B['buildings']}
    shared = set(ma) & set(mb)
    offsets = []
    for i in shared:
        d = math.hypot(ma[i]['x'] - mb[i]['x'], ma[i]['z'] - mb[i]['z'])
        offsets.append((d, i))
    offsets.sort(reverse=True)
    moved = [o for o in offsets if o[0] > opts['dup_offset']]
    rec['dup_by_id'] = len(shared)
    rec['dup_moved'] = len(moved)
    rec['dup_moved_max'] = round(offsets[0][0], 1) if offsets else 0.0
    if A['buildings'] and B['buildings']:
        rep.check('pair:%s~%s:dup-ids' % (a, b), label, not moved,
                  '同 id 重复楼 %d 个，其中形心偏移 > %.0f m 的 %d 个（最大 %.1f m）' %
                  (len(shared), opts['dup_offset'], len(moved), rec['dup_moved_max']),
                  issue=dict(kind='dup-id-moved',
                             coord='(%.0f, %.0f)' % (ma[moved[0][1]]['x'], ma[moved[0][1]]['z']) if moved else '',
                             samples=[(i, round(d, 1)) for d, i in moved[:5]]))

        # ---- 2. 隐形重复楼：id 命名空间不同但同一位置两栋楼 ----
        grid_a = grid_of_buildings(A['buildings'], opts['cell'])
        hidden = []
        inside = 0
        for x in B['buildings']:
            if not (A['world'][0] <= x['x'] <= A['world'][2] and A['world'][1] <= x['z'] <= A['world'][3]):
                continue
            inside += 1
            d, idx = grid_a.nearest(x['x'], x['z'], opts['hidden_dup'])
            if d <= opts['hidden_dup']:
                aid = A['buildings'][idx]['id']
                if aid not in mb:
                    hidden.append((x['id'], aid, round(d, 1)))
        rec['hidden_dupes'] = len(hidden)
        rec['b_inside_a'] = inside
        rep.check('pair:%s~%s:hidden-dupes' % (a, b), label, len(hidden) <= 2,
                  'B 落在 A bbox 内的楼 %d 栋；无同 id 但 %0.0f m 内有 A 楼的 %d 栋' %
                  (inside, opts['hidden_dup'], len(hidden)),
                  issue=dict(kind='hidden-dup', samples=hidden[:5]))
    else:
        rep.skip('pair:%s~%s:dup-ids' % (a, b), label, '一侧无楼数据')

    # ---- 3. 跨区道路：同 OSM way 两半的端点距离 ----
    wa = collections.defaultdict(list)
    wb = collections.defaultdict(list)
    for r in A['roads']:
        wa[r['base']].append(r)
    for r in B['roads']:
        wb[r['base']].append(r)
    shared_ways = set(wa) & set(wb)
    tol = max(opts['join'], gap + opts['join'])
    misaligned = []
    for base in shared_ways:
        pa = [p for r in wa[base] for p in (r['pts'][0], r['pts'][-1])]
        pb = [p for r in wb[base] for p in (r['pts'][0], r['pts'][-1])]
        best = min(math.hypot(x1 - x2, z1 - z2) for x1, z1 in pa for x2, z2 in pb)
        if best > tol:
            misaligned.append((base, round(best, 1)))
    misaligned.sort(key=lambda t: -t[1])
    rec['ways_shared'] = len(shared_ways)
    rec['ways_misaligned'] = len(misaligned)
    if A['roads'] and B['roads']:
        rep.check('pair:%s~%s:ways' % (a, b), label, not misaligned,
                  '跨区同 way %d 条，端点接不上（> %.0f m）的 %d 条 最差 %.1f m' %
                  (len(shared_ways), tol, len(misaligned), misaligned[0][1] if misaligned else 0.0),
                  issue=dict(kind='way-misaligned', samples=misaligned[:5]))

        # ---- 4. 跨区断头路：贴自己边界、面朝对面、对面既无同 way 也无道路顶点 ----
        grid_b = road_vertex_grid(B['roads'], opts['cell'])
        face = 0
        dead = []
        resumes = 0
        for r in A['roads']:
            for p in (r['pts'][0], r['pts'][-1]):
                if point_bbox_edge_dist(A['world'], p[0], p[1]) > opts['edge_tol']:
                    continue
                if point_bbox_dist(B['world'], p[0], p[1]) > gap + opts['band']:
                    continue
                face += 1
                d, _ = grid_b.nearest(p[0], p[1], tol)
                if d <= opts['join']:
                    continue
                if d <= tol or r['base'] in wb:
                    resumes += 1
                    continue
                dead.append((r['id'], round(p[0]), round(p[1]), round(d, 1) if d < 1e9 else None))
        rec['face_endpoints'] = face
        rec['deadends'] = len(dead)
        ratio = len(dead) / face if face else 0.0
        rep.check('pair:%s~%s:deadends' % (a, b), label,
                  len(dead) <= opts['deadend_max'] and ratio <= opts['deadend_ratio'],
                  '面朝对面的边界道路端点 %d 个，跨区断头 %d 个（%.1f%%），跨洞可续 %d 个' %
                  (face, len(dead), ratio * 100, resumes),
                  issue=dict(kind='cross-deadend', samples=dead[:6]))

        # ---- 5. 贴边界被切断的楼：对面是否续上 ----
        cut = 0
        cont = 0
        cut_ex = []
        for x in A['buildings']:
            on = sum(1 for vx, vz in x['verts'] if point_bbox_edge_dist(A['world'], vx, vz) <= 0.7)
            if on < 2:
                continue
            if point_bbox_dist(B['world'], x['x'], x['z']) > gap + 8:
                continue
            cut += 1
            d, _ = grid_b.nearest(x['x'], x['z'], 1.0)  # 占位，下面用楼顶点网格
        if cut:
            gbv = building_vertices_grid(B['buildings'], opts['cell'])
            for x in A['buildings']:
                on = sum(1 for vx, vz in x['verts'] if point_bbox_edge_dist(A['world'], vx, vz) <= 0.7)
                if on < 2 or point_bbox_dist(B['world'], x['x'], x['z']) > gap + 8:
                    continue
                best = min((gbv.nearest(vx, vz, 4.0)[0] for vx, vz in x['verts']), default=1e18)
                if best <= 3.0:
                    cont += 1
                elif len(cut_ex) < 6:
                    cut_ex.append((x['id'], round(x['x']), round(x['z']), round(best, 1) if best < 1e9 else None))
        rec['cut_buildings'] = cut
        rec['cut_continued'] = cont
        if cut == 0:
            rep.skip('pair:%s~%s:cut' % (a, b), label, '该侧没有贴对面边界被切断的楼')
        else:
            rep.check('pair:%s~%s:cut' % (a, b), label, cont / cut >= opts['cut_continue'],
                      '贴边被切断的楼 %d 栋，对面续上 %d 栋（%.0f%%）' % (cut, cont, 100.0 * cont / cut),
                      issue=dict(kind='cut-wall', samples=cut_ex))
    else:
        rep.skip('pair:%s~%s:ways' % (a, b), label, '一侧无道路数据')
        rep.skip('pair:%s~%s:deadends' % (a, b), label, '一侧无道路数据')
        rep.skip('pair:%s~%s:cut' % (a, b), label, '一侧无楼数据')

    # ---- 6. 接缝带楼型一致性（+ zones 分区类型占比作参考，只记录） ----
    band = opts['band'] * 2
    ca = collections.Counter()
    cb = collections.Counter()
    for x in A['buildings']:
        if point_bbox_dist(B['world'], x['x'], x['z']) <= band:
            ca[x['cat']] += 1
    for x in B['buildings']:
        if point_bbox_dist(A['world'], x['x'], x['z']) <= band:
            cb[x['cat']] += 1
    na, nb = sum(ca.values()), sum(cb.values())
    sa = {k: v / na for k, v in ca.items()} if na else {}
    sb = {k: v / nb for k, v in cb.items()} if nb else {}
    keys = set(sa) | set(sb)
    worst = max(((abs(sa.get(k, 0) - sb.get(k, 0)), k) for k in keys), default=(0.0, '-'))
    rec['band_cat_a'] = {k: round(v, 2) for k, v in ca.most_common(4)}
    rec['band_cat_b'] = {k: round(v, 2) for k, v in cb.most_common(4)}
    rec['band_cat_diff'] = round(worst[0], 2)
    rec['band_cat_worst'] = worst[1]
    rec['band_n'] = (na, nb)
    if na >= 10 and nb >= 10:
        rep.check('pair:%s~%s:categories' % (a, b), label, worst[0] <= opts['cat_diff'],
                  '接缝带 %d/%d m 内楼型占比最大差 %.2f（%s）' % (band, band, worst[0], worst[1]),
                  issue=dict(kind='category-mix', samples=['%s ±%.2f' % (worst[1], worst[0])]))
    else:
        rep.skip('pair:%s~%s:categories' % (a, b), label, '接缝带样本太少（%d/%d）' % (na, nb))
    za, nza = zone_mix(A['zones'], A['buildings'], B['world'], band)
    zb, nzb = zone_mix(B['zones'], B['buildings'], A['world'], band)
    rec['band_zone_a'] = za
    rec['band_zone_b'] = zb
    rec['band_zone_n'] = (nza, nzb)
    return rec


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description='T-119 跨区衔接检查（纯数据）')
    for k, v in DEFAULTS.items():
        ap.add_argument('--%s' % k.replace('_', '-'), type=float, default=v)
    ap.add_argument('--only', default=None, help='只跑某对区，如 qianhai~nanshan')
    ap.add_argument('--detail', action='store_true', help='打每对区明细 / 断言列表 / SKIP')
    ap.add_argument('--json', default=None, help='把机器可读结果写到该路径')
    args = ap.parse_args(argv)
    opts = {k: getattr(args, k) for k in DEFAULTS}
    t0 = time.time()

    found = discover()
    scenes = {}
    for key, (path, doc, tile_dir, notes) in found.items():
        scenes[key] = load_scene(key, path, doc, tile_dir, notes)

    rep = Report(scenes, PAIRS, opts)
    scene_checks(rep, scenes)
    pair_recs = []
    for pair in PAIRS:
        if args.only and args.only not in ('%s~%s' % (pair[0], pair[1]), '%s~%s' % (pair[1], pair[0])):
            continue
        rec = pair_checks(rep, scenes, pair)
        if rec:
            pair_recs.append(rec)

    passed, total = rep.counts()
    print('T-119 跨区衔接检查（纯数据，无浏览器）')
    print('世界原点 %.3f/%.3f（= 福田 origin）；场景 %d 个；区对 %d 个；%.1fs' %
          (WORLD_ORIGIN[0], WORLD_ORIGIN[1], len(scenes), len(pair_recs), time.time() - t0))
    print('阈值：接缝 must≤%.0f m / doc≤%.0f m；路端点可接 ≤%.0f m；同 id 偏移 ≤%.0f m；'
          '隐形重复 ≤%.0f m；断头楼续接 ≥%.0f%%；楼型差 ≤%.2f' %
          (opts['seam_must'], opts['seam_doc'], opts['join'], opts['dup_offset'],
           opts['hidden_dup'], opts['cut_continue'] * 100, opts['cat_diff']))
    print('')
    print('场景：')
    for key, sc in scenes.items():
        if 'bounds' not in sc:
            print('  %-16s 解析失败' % key)
            continue
        print('  %-16s b=%6d r=%5d tiles=%2d 世界bbox x[%.0f,%.0f] z[%.0f,%.0f]' %
              (key, len(sc['buildings']), len(sc['roads']), len(sc['tiles']),
               sc['world'][0], sc['world'][2], sc['world'][1], sc['world'][3]))
    print('')
    print('区对：')
    for r in pair_recs:
        if not r['runnable']:
            print('  %-30s %-24s SKIP（%s）' % (r['label'], r['pair'], r['notes'][0] if r['notes'] else '产物断开'))
            continue
        print('  %-30s gap %6.0f m  overlap %6.3f km²  同id楼 %5d(偏%4d) 隐形%4d '
              'way %4d(错%3d) 断头%3d/%3d 断楼%3d(续%3d) 楼型差%.2f' %
              (r['label'], r['gap'], r['overlap_km2'], r.get('dup_by_id', 0), r.get('dup_moved', 0),
               r.get('hidden_dupes', 0), r.get('ways_shared', 0), r.get('ways_misaligned', 0),
               r.get('deadends', 0), r.get('face_endpoints', 0), r.get('cut_buildings', 0),
               r.get('cut_continued', 0), r.get('band_cat_diff', 0.0)))

    if rep.issues:
        print('')
        print('失败断言（%d）：' % len(rep.issues))
        for it in rep.issues:
            print('  !! %-34s %s' % (it['id'], it['detail']))
    if rep.skips:
        print('')
        print('SKIP（%d）：' % len(rep.skips))
        for it in rep.skips:
            print('  -- %-34s %s' % (it['id'], it['reason']))
    if args.detail:
        print('')
        print('断言明细：')
        for c in rep.checks:
            print('  [%s] %-34s %s' % ('ok' if c['ok'] else 'FAIL', c['id'], c['detail']))

    payload = dict(passed=passed, total=total,
                   scenes={k: dict(total_buildings=len(v['buildings']), total_roads=len(v['roads']),
                                   bounds=v.get('bounds'), origin=v.get('origin'), tiles=len(v['tiles']),
                                   world=v.get('world'), errors=v['errors'])
                           for k, v in scenes.items()},
                   pairs=pair_recs,
                   issues=rep.issues, skips=rep.skips,
                   thresholds=opts, elapsed_s=round(time.time() - t0, 2))
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
        print('')
        print('已写 %s' % args.json)
    print('')
    print(json.dumps({'passed': passed, 'total': total}, ensure_ascii=False))
    return 0 if passed == total else 1


if __name__ == '__main__':
    sys.exit(main())
