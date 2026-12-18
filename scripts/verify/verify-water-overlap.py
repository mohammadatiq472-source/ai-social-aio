#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify-water-overlap.py — 建筑是否泡在水里（W-044）。

口径（与 docs/world/体检/macau-20261212.md §9 完全一致）：
  - 水面 = `water.rings` 逐环 `Polygon(...)` 的并集。环可能是"钥匙孔"写法
    （外环 + 零宽缝隙 + 孔，见 build_city.keyhole_ring），`Polygon(ring)` 因此可能
    invalid；invalid 时 `buffer(0)` 还原成"面减去孔"（合法环是空操作）。
  - 泡水楼 = **质心**落在水面里的建筑（不是"与水面相交"，相交会把贴岸的楼也算上）。
  - 重叠面积占比 = 泡水楼面积和 / 全部楼面积和。

阈值：
  - macau ≤ 2%：W-044 的验收线（改动前 23.9%，见 docs/world/体检/macau-20261212.md §9）。
  - 其它场景 ≤ 改动前的基线（BASELINES，2026-12-12 在本仓库实测，精确保留）；
    W-044 只修 macau，其它城一个字节都不许变，所以基线就是"不许回归"。
    基线偏高的城（huizhou 7.86、guangzhou 5.42、foshan 2.40）与 macau 同类问题
    （海岸线闭合/水面 relation 的口径差异），不在本任务修，别拿它们凑 macau 的阈值。

反向验证（`--reverse-check`，W-044 要求）：把 macau 的海面环换回"只取外环"
（= 改动前的写法，孔洞被填成海），必须**变红**；原数据必须**变绿**。
全程只读，不写任何文件。

用法：
  python scripts/verify/verify-water-overlap.py              # 全部场景
  python scripts/verify/verify-water-overlap.py macau        # 只跑指定场景
  python scripts/verify/verify-water-overlap.py --reverse-check
  python scripts/verify/verify-water-overlap.py --print-baselines   # 重算基线常量
"""

import argparse
import json
import sys
from pathlib import Path

from shapely.geometry import Polygon
from shapely.ops import unary_union
from shapely.prepared import prep

ROOT = Path(__file__).resolve().parents[2]
CITY_DIR = ROOT / 'world' / 'assets' / 'city'

MACAU_LIMIT = 2.0
# 2026-12-12 实测（脚本 --print-baselines，单位 %）：W-044 只动 macau，其它场景是回归基线。
# 2026-12-14：A 批 12 座新城（chaozhou…yunfu）原先没有基线 → 脚本在第三个场景就
# TypeError（`limit_of` 返回 None）；这里按重烘后的仓库实测补齐，语义仍是"不许回归"。
# shantou/shanwei 是补 coastline 水面后的实测（shanwei 由 19.227 降到 0.182：原来的
# 品清湖是逐 way 补首尾的弦面，把 4,595 栋楼圈进了水；这次按 aio:relation 拼回岸线）。
BASELINES = {
    'baoan': 0.07043006490680113,
    'baoan-pilot': 0.462657627599681,
    'chaozhou': 1.2576215934884327,
    'dongguan': 0.01819358953179753,
    'foshan': 2.398018250121715,
    'guangzhou': 5.4182622367335975,
    'heyuan': 14.004689403602704,
    'hongkong': 0.7228791428572744,
    'huizhou': 7.859663599132887,
    'jiangmen': 0.028404807905859183,
    'jieyang': 0.039564012832162126,
    'longgang': 0.0,
    'luohu': 0.0,
    'maoming': 0.008022199426970003,
    'meizhou': 0.014885421647724287,
    'nanshan': 0.0,
    'nanshan-wide': 0.0,
    'qianhai': 0.0013520608351876705,
    'qingyuan': 0.08673260676956702,
    'shantou': 1.0066901807572697,
    'shanwei': 0.18202303612730125,
    'shaoguan': 0.02502442071451879,
    'szbay': 0.0,
    'yangjiang': 4.002671760263989,
    'yunfu': 0.035991127238417395,
    'zhanjiang': 0.0821919834420432,
    'zhaoqing': 0.26283150628116536,
    'zhongshan': 0.1408783790785981,
    'zhuhai': 0.6328312811233755,
}


def load(name):
    return json.loads((CITY_DIR / f'{name}.json').read_text(encoding='utf-8'))


def water_polygon(rings):
    """rings → 并集。钥匙孔环 invalid，buffer(0) 把它还原成"面减去孔"。"""
    shapes = []
    for ring in rings:
        polygon = Polygon(ring)
        if not polygon.is_valid:
            polygon = polygon.buffer(0)
        if not polygon.is_empty:
            shapes.append(polygon)
    return unary_union(shapes)


def measure(data):
    """返回 (重叠面积占比 %, 泡水栋数, 总栋数)。"""
    water = prep(water_polygon(data['water']['rings']))
    total = overlap = 0.0
    count = 0
    for building in data['buildings']:
        polygon = Polygon(building['rings'][0], building['rings'][1:])
        area = abs(polygon.area)
        total += area
        if water.contains(polygon.centroid):
            count += 1
            overlap += area
    return (overlap / total * 100) if total else 0.0, count, len(data['buildings'])


def limit_of(name):
    if name == 'macau':
        return MACAU_LIMIT
    return BASELINES.get(name)


def main(argv=None):
    parser = argparse.ArgumentParser(description='建筑与水面重叠（W-044）')
    parser.add_argument('scenes', nargs='*', help='只跑这些场景（默认全部 city JSON）')
    parser.add_argument('--reverse-check', action='store_true',
                        help='macau 反向验证：孔洞填回去必须变红，原数据必须变绿')
    parser.add_argument('--print-baselines', action='store_true',
                        help='按当前仓库实测打印基线常量（填回 BASELINES）')
    args = parser.parse_args(argv)

    names = args.scenes or sorted(
        path.stem for path in CITY_DIR.glob('*.json')
        if path.stem not in ('facade-palette',))
    if args.print_baselines:
        for name in names:
            data = load(name)
            if 'buildings' not in data or 'water' not in data:
                continue
            pct, _, _ = measure(data)
            print(f"    '{name}': {pct!r},")
        return 0

    if args.reverse_check:
        data = load('macau')
        pct, count, total = measure(data)
        green = pct <= MACAU_LIMIT
        print(f'{"PASS" if green else "FAIL"}  macau（原数据，必须 GREEN）'
              f'{count:5d}/{total} 栋  {pct:6.3f}%  ≤ {MACAU_LIMIT:.3f}%')
        # 反向：海面只取外环（孔洞被填回海里）= 改动前的写法。
        rings = [list(Polygon(data['water']['rings'][0]).buffer(0).exterior.coords)[:-1]]
        rings += data['water']['rings'][1:]
        broken = dict(data, water=dict(data['water'], rings=[[list(p) for p in ring] for ring in rings]))
        pct2, count2, total2 = measure(broken)
        red = pct2 > MACAU_LIMIT
        print(f'{"PASS" if red else "FAIL"}  macau（孔洞填回，必须 RED）'
              f'{count2:5d}/{total2} 栋  {pct2:6.3f}%  > {MACAU_LIMIT:.3f}%')
        print(json.dumps({'reverseCheck': {'original': round(pct, 3), 'holesFilled': round(pct2, 3),
                                           'red': red, 'green': green}}))
        return 0 if (red and green) else 1

    failed = 0
    checked = 0
    for name in names:
        data = load(name)
        if 'buildings' not in data or 'water' not in data:
            continue
        checked += 1
        limit = limit_of(name)
        pct, count, total = measure(data)
        ok = limit is not None and pct <= limit
        failed += 0 if ok else 1
        print(f'{"PASS" if ok else "FAIL"}  {name:14s} {count:5d}/{total} 栋  {pct:6.3f}%  '
              f'≤ {limit:.3f}%  rings={len(data["water"]["rings"])}')
    print(json.dumps({'scenes': checked, 'failed': failed}))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
