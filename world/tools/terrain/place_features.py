"""把 OSM 景区设施贴到地形上，产出世界坐标 + 真实高度的设施数据。

## 为什么必须在这里贴地，而不是渲染时采样

Lead 的硬约束第 1 条：高度必须用 `sampleTerrainHeight()`，不能拿 DEM 再取一次。
这里做的是**同一件事的 Python 侧**：直接读 `build_mountain.py` 产出的
`heights` 数组做双线性插值——与 `terrain.ts#sampleTerrainHeight()` 逐行对应
（同一个公式、同一个网格、同一个 row-major 布局）。

为什么不在渲染时算：瓦片是 1km 流式加载的，一条 4km 的步道会跨 4 片；
渲染时若目标片没加载，`sampleTerrainHeight` 返回 null，路就会断成几截。
构建时一次性算完，数据自洽。

## 石阶几何

`highway=steps` 的 OSM way 只是**中心线**，没有台阶数。按 Lead 给的规格：
每级 0.15m 高、0.3m 深（即 26.6° 的陡梯）。

**关键：这两个尺寸不能同时覆盖整条路。** 一条平均坡度 15° 的 2475m 山路
爬升 542m；按 0.15m/级 是 3618 级，而 3618 级 × 0.3m 踏面 = 1085m，
只占全长的 44%。这不是 bug，是真实的登山道形态：

- **陡段铺石阶**（1085m，爬完 542m 全部落差，坡度 26.6°）
- **缓段是平路**（剩下 1390m，几乎不爬升）

所以输出里带 `stepsCoverage`（石阶占这条路的比例）与 `limitedBy`
（哪个约束先到），渲染层只给 `stepsCoverage` 那一段出踏板几何，其余铺平。
第一版只按爬升算 `stepsCount` 而不检查踏面，结果给一条 2475m 的路
标了 3618 级"覆盖全程"的台阶——物理上不可能（踏面只够 44%）。

## 输出

`world/assets/city/<scene>/facilities.json`，含：
- `trails[]`：贴地后的折线（世界坐标 + y）、类型（steps/path/footway/track）、名字
- `peaks[]`：山峰（名字 + 高程 + 是否在框内）
- `viewpoints[]` / `shelters[]` / `guideposts[]` / `towers[]`：设施点（世界坐标 + y）
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from mountains import MOUNTAINS, ORIGIN_LAT, ORIGIN_LON, SPAN_M  # noqa: E402

TERRAIN_DIR = Path('tmp/terrain')
OSM_DIR = Path('tmp/osm-features')
OUT_ROOT = Path('world/assets/city')
METRES_PER_DEG_LAT = 110574.0

# 采样步长：4m。地形网格是 62.5m，网格内表面是**双线性平面**——
# 2m 采样对 62.5m 网格是 30 倍过采样，除了让 JSON 变大没有任何视觉收益
# （白云山 1334 条步道 / 179km 用 2m 是 3.0MB，4m + 简化后降到 1.1MB）。
DENSIFY_M = 4.0
# 折线简化容差（米，只看 xz 平面）。1.2m 远小于 62.5m 网格，
# 简化掉的点落在同一条双线性平面上，肉眼不可见。
SIMPLIFY_M = 1.2
# 石阶规格（Lead 给定）
STEP_RISE_M = 0.15
STEP_TREAD_M = 0.30
# 一段路的平均坡度超过这个值才判为"石阶"（OSM 的 steps tag 优先）
STEEP_FOR_STEPS_DEG = 12.0


def metres_per_deg_lon(lat: float) -> float:
    return 111320.0 * math.cos(math.radians(lat))


class TerrainSampler:
    """与 `world/src/city/terrain.ts#sampleTerrainHeight()` 逐行对应的双线性采样。"""

    def __init__(self, heights: list[float], steps: int, grid_m: float,
                 origin_x: float, origin_z: float) -> None:
        self.h = np.asarray(heights, dtype=np.float32).reshape(steps, steps)
        self.steps = steps
        self.grid = grid_m
        self.x0 = origin_x
        self.z0 = origin_z

    def at(self, x: float, z: float) -> float | None:
        fx = (x - self.x0) / self.grid
        fz = (z - self.z0) / self.grid
        if fx < 0 or fz < 0 or fx > self.steps - 1 or fz > self.steps - 1:
            return None
        x0 = min(self.steps - 2, int(math.floor(fx)))
        z0 = min(self.steps - 2, int(math.floor(fz)))
        dx = fx - x0
        dz = fz - z0
        h = self.h
        top = h[z0, x0] * (1 - dx) + h[z0, x0 + 1] * dx
        bottom = h[z0 + 1, x0] * (1 - dx) + h[z0 + 1, x0 + 1] * dx
        return float(top * (1 - dz) + bottom * dz)


def terrain_source(key: str) -> Path:
    """地形源 JSON。

    **梧桐山 2026-12-08 已切到新管线**（gridM 64→62.5，消除 16 对重叠瓦片），
    源文件从 `tmp/terrain-wutong/` 搬到 `tmp/terrain/`，与其余 6 座同一套。

    为什么要留注释：旧路径 `tmp/terrain-wutong/wutongshan-terrain.json` 还在磁盘上
    （旧管线的 920m 版本），如果代码读它，设施会按旧高度贴地——
    实测铺装陷进地形 7.8m、道具埋 3.3m。这种"文件还在但数据过期"的坑极难发现。
    """
    return TERRAIN_DIR / ('%s-terrain.json' % key)


def build_sampler(key: str) -> tuple[TerrainSampler, dict]:
    data = json.loads(terrain_source(key).read_text(encoding='utf-8'))
    center_lon, center_lat = data['center']
    m_lon = metres_per_deg_lon(ORIGIN_LAT)
    center_x = (center_lon - ORIGIN_LON) * m_lon
    center_z = -(center_lat - ORIGIN_LAT) * METRES_PER_DEG_LAT
    origin_x = center_x - data['spanM'] / 2.0
    origin_z = center_z - data['spanM'] / 2.0
    return TerrainSampler(data['heights'], data['steps'], data['gridM'], origin_x, origin_z), data


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """Douglas–Peucker 折线简化（只看 xz；y 在简化后重新采样）。

    为什么需要：OSM 的步道顶点很密（每几米一个），一条 4km 的路加密后
    有上千点，JSON 会到几 MB。简化到 1.2m 容差能砍掉 60–70% 的点，
    而 1.2m 远小于 62.5m 地形网格，形状与贴地精度都不受影响。
    """
    if len(points) < 3:
        return list(points)
    # 迭代版 DP（递归版在几千点的长路上会爆栈）
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        if last <= first + 1:
            continue
        ax, az = points[first]
        bx, bz = points[last]
        dx, dz = bx - ax, bz - az
        norm = math.hypot(dx, dz)
        worst = -1.0
        worst_index = -1
        for i in range(first + 1, last):
            px, pz = points[i]
            if norm < 1e-9:
                dist = math.hypot(px - ax, pz - az)
            else:
                # 点到线段的垂距
                t = ((px - ax) * dx + (pz - az) * dz) / (norm * norm)
                t = max(0.0, min(1.0, t))
                dist = math.hypot(px - (ax + dx * t), pz - (az + dz * t))
            if dist > worst:
                worst = dist
                worst_index = i
        if worst > tolerance and worst_index > 0:
            keep[worst_index] = True
            stack.append((first, worst_index))
            stack.append((worst_index, last))
    return [p for p, k in zip(points, keep) if k]


def densify(points: list[list[float]], step_m: float) -> list[tuple[float, float]]:
    """折线按固定步长加密（相邻顶点间线性插值）。"""
    out: list[tuple[float, float]] = []
    for i in range(len(points) - 1):
        ax, az = points[i]
        bx, bz = points[i + 1]
        length = math.hypot(bx - ax, bz - az)
        count = max(1, int(math.ceil(length / step_m)))
        for k in range(count):
            t = k / count
            out.append((ax + (bx - ax) * t, az + (bz - az) * t))
    if points:
        out.append((points[-1][0], points[-1][1]))
    return out


def clip_to_box(points: list[tuple[float, float]], box: tuple[float, float, float, float]
                ) -> list[list[tuple[float, float]]]:
    """把折线裁到框内，返回**若干条连续段**（一条路可能穿出再穿回来）。

    为什么必须裁：`highway=path` 有的 way 长达几十公里，跨市。
    不裁就会出现"一条路从罗浮山拉到广州"（Lead 的硬约束第 3 条）。
    """
    x0, z0, x1, z1 = box
    segments: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []

    def inside(p: tuple[float, float]) -> bool:
        return x0 <= p[0] <= x1 and z0 <= p[1] <= z1

    for point in points:
        if inside(point):
            current.append(point)
        else:
            if len(current) >= 2:
                segments.append(current)
            current = []
    if len(current) >= 2:
        segments.append(current)
    return segments


def trail_payload(key: str, osm: dict, sampler: TerrainSampler,
                  box: tuple[float, float, float, float]) -> tuple[list[dict], dict]:
    """把 OSM 步道转成贴地折线 + 石阶参数。"""
    trails: list[dict] = []
    stats = {'in': 0, 'clipped_out': 0, 'dropped_short': 0, 'dropped_offterrain': 0}
    for way in osm['paths']:
        raw = [(float(p[0]), float(p[1])) for p in way['refs']]
        segments = clip_to_box(raw, box)
        if not segments:
            stats['clipped_out'] += 1
            continue
        for segment in segments:
            # 先简化原始顶点（OSM 顶点密度远高于地形网格），再按 4m 加密采样
            simplified = simplify(segment, SIMPLIFY_M)
            if len(simplified) < 2:
                stats['dropped_short'] += 1
                continue
            dense = densify([[x, z] for x, z in simplified], DENSIFY_M)
            # 贴地：逐点采样，越界（场景外/网格外）就截断
            line: list[list[float]] = []
            heights: list[float] = []
            for x, z in dense:
                y = sampler.at(x, z)
                if y is None:
                    continue
                line.append([round(x, 2), round(y, 2), round(z, 2)])
                heights.append(y)
            if len(line) < 2:
                stats['dropped_short'] += 1
                continue
            if len(line) < len(dense) * 0.6:
                # 大部分点不在网格内：这条段基本在场景外，丢掉
                stats['dropped_offterrain'] += 1
                continue
            # 水平长度与爬升 → 平均坡度 → 石阶级数
            planar = sum(
                math.hypot(line[i + 1][0] - line[i][0], line[i + 1][2] - line[i][2])
                for i in range(len(line) - 1))
            climb = abs(heights[-1] - heights[0])
            grade_deg = math.degrees(math.atan(climb / planar)) if planar > 0.5 else 0.0
            is_steps = way['kind'] == 'steps' or grade_deg >= STEEP_FOR_STEPS_DEG
            entry = {
                'id': '%s/%s' % (way['id'], len(trails)),
                'kind': 'steps' if is_steps else way['kind'],
                'osmKind': way['kind'],
                'name': way['name'],
                'lengthM': round(planar, 1),
                'climbM': round(climb, 1),
                'gradeDeg': round(grade_deg, 1),
                'points': line,
            }
            if is_steps:
                # 台阶数受**两个**约束，必须同时满足，取小值：
                #   1. 爬升：每级抬 0.15m → climb / 0.15 级
                #   2. 水平：每级踏面 0.3m → length / 0.3 级
                # 第一版只按爬升算，结果一条 2475m 的 footway 算出 3618 级
                # （3618 × 0.3 = 1085m 踏面，只覆盖这条路 44%）——物理上不可能。
                # 真正的登山道不会全程都是台阶：坡缓的地方是斜坡步道。
                # 所以台阶只铺"能铺满"的那一段，其余是普通路面。
                by_rise = climb / STEP_RISE_M
                by_tread = planar / STEP_TREAD_M
                count = int(round(min(by_rise, by_tread)))
                covered = count * STEP_TREAD_M
                entry['stepsCount'] = count
                entry['treadM'] = STEP_TREAD_M
                entry['riseM'] = STEP_RISE_M
                # 台阶段占这条路的比例：渲染层只给这一段出踏板几何，
                # 剩下的铺平（否则整条路被拉成台阶，坡缓处会变成"假楼梯"）。
                entry['stepsCoverage'] = round(min(1.0, covered / planar), 3) if planar > 0 else 0.0
                # 受水平限制时说明坡度缓于 26.6°（0.15/0.3），台阶是"点缀"而非主体
                entry['limitedBy'] = 'tread' if by_tread < by_rise else 'rise'
            trails.append(entry)
            stats['in'] += 1
    return trails, stats


def points_payload(items: list[dict], sampler: TerrainSampler, kind: str) -> list[dict]:
    """设施点：贴上地形高度，落在网格外的丢掉。"""
    out: list[dict] = []
    for item in items:
        y = sampler.at(item['x'], item['z'])
        if y is None:
            continue
        entry = {
            'id': str(item['id']),
            'kind': kind,
            'name': item.get('name', ''),
            'x': item['x'], 'y': round(y, 2), 'z': item['z'],
        }
        if 'ele' in item:
            entry['ele'] = item['ele']
        out.append(entry)
    return out


def process(key: str) -> dict:
    sampler, terrain = build_sampler(key)
    osm = json.loads((OSM_DIR / ('%s-osm.json' % key)).read_text(encoding='utf-8'))
    box = tuple(osm['bounds'])

    trails, trail_stats = trail_payload(key, osm, sampler, box)
    peaks = points_payload(osm['peaks'], sampler, 'peak')
    viewpoints = points_payload(osm['viewpoints'], sampler, 'viewpoint')
    shelters = points_payload(osm['shelters'], sampler, 'shelter')
    guideposts = points_payload(osm['guideposts'], sampler, 'guidepost')
    towers = points_payload(osm['towers'], sampler, 'tower')
    attractions = points_payload(osm['attractions'], sampler, 'attraction')

    # 峰按高程降序（主峰在前，渲染层可只给前 N 个做名字牌）
    peaks.sort(key=lambda p: -p['y'])

    payload = {
        'scene': key,
        'name': MOUNTAINS[key]['name'] if key in MOUNTAINS else '梧桐山',
        'bounds': osm['bounds'],
        'attribution': 'Facilities: OpenStreetMap contributors (ODbL 1.0)',
        'terrainMax': terrain['elevation']['max'],
        'trails': trails,
        'peaks': peaks,
        'viewpoints': viewpoints,
        'shelters': shelters,
        'guideposts': guideposts,
        'towers': towers,
        'attractions': attractions,
        'counts': {
            'trails': len(trails),
            'steps': sum(1 for t in trails if t['kind'] == 'steps'),
            'peaks': len(peaks), 'viewpoints': len(viewpoints),
            'shelters': len(shelters), 'guideposts': len(guideposts),
            'towers': len(towers), 'attractions': len(attractions),
        },
        'clipStats': trail_stats,
    }
    out_dir = OUT_ROOT / key
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / 'facilities.json'
    target.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    payload['bytes'] = target.stat().st_size
    return payload


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    rows = []
    print('%-14s %6s %6s %9s %6s %6s %6s %6s %5s %5s' % (
        '场景', '步道', '石阶', '总长km', '峰', '观景台', '亭子', '解说牌', '塔', 'KB'))
    print('-' * 84)
    for key in [*MOUNTAINS, 'wutongshan']:
        if only and key != only:
            continue
        payload = process(key)
        c = payload['counts']
        total_km = sum(t['lengthM'] for t in payload['trails']) / 1000.0
        rows.append({
            'scene': key, **c, 'totalKm': round(total_km, 1),
            'bytes': payload['bytes'], 'clipStats': payload['clipStats'],
        })
        print('%-14s %6d %6d %9.1f %6d %6d %6d %6d %5d %5.0f' % (
            key, c['trails'], c['steps'], total_km, c['peaks'], c['viewpoints'],
            c['shelters'], c['guideposts'], c['towers'], payload['bytes'] / 1024))
    if rows:
        (Path('tmp') / 'facilities-summary.json').write_text(
            json.dumps(rows, ensure_ascii=False, indent=2), encoding='utf-8')
        print()
        print('汇总: tmp/facilities-summary.json')
        print('裁剪统计（步道）：')
        for row in rows:
            s = row['clipStats']
            print('  %-14s 保留 %3d  整条在框外 %3d  太短丢弃 %3d  基本在网格外 %3d' % (
                row['scene'], s['in'], s['clipped_out'], s['dropped_short'],
                s['dropped_offterrain']))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
