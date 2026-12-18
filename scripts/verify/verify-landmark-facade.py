# -*- coding: utf-8 -*-
"""地标立面覆盖率断言（D2 档 A）：futian 的 ≥150m 且具名高楼里，`massing`/`facade` 非空占比。

## 守的是什么
D2 档 A 的做法是给地标级高楼写**数据字段**（`massing` 退台/冠/桅杆、`facade` 幕墙节奏/取色），
而不是逐栋手工建模。运行时 `massing.ts#massingPlan()` / `geometry.ts#buildingGeometry()`
读这两个字段生成几何；没有字段的楼走 `stableHash(id)` 的 hash 兜底。所以“配方有没有落地”
最直接、最便宜的机读证据，就是 `assets/city/futian.json` 里这些楼是否真的带了字段。

## 口径（重要，避免把碎片重复计数）
GloBFP 常把一栋楼切成几片同名“碎片”。一条 tower 按**名字分组、取面积最大的主片**算一座塔
（与 build_city.apply_tower_recipes / apply_overrides 的同一取舍）。分母 = 去重后的塔数。
同时打印“逐碎片（原始）”占比做对照，但门槛断言用去重口径（否则同名碎片拉低/拉高都失真）。

## 阈值（实测取值，见 docs/world/体检/D2档A-futian-十栋配方化-20261215.md）
- 去重塔 massing 覆盖：实测 12/29 = 41.4% → 门槛 35%（留 6 个百分点余量）。
- 去重塔 facade 覆盖：实测 14/29 = 48.3% → 门槛 40%（留 8 个百分点余量）。
- 另硬断言“前十栋”每一栋都同时有 massing 与 facade（10/10）——这是本档试点的直接交付。
基线（改前）：去重塔 massing 6/29 = 20.7%、facade 10/29 = 34.5%，所以 35/40 明确高于基线。

## 反向验证方法（task 要求，必须能红）
把门槛临时提到现状达不到的值即可让脚本红、还原即绿：
    python scripts/verify/verify-landmark-facade.py --min-massing 100 --min-facade 100   # 必须 exit 1
    python scripts/verify/verify-landmark-facade.py                                      # 必须 exit 0
（`--min-massing/--min-facade` 是唯一闸门杠杆；报告里贴这两次输出。）

用法：
    python scripts/verify/verify-landmark-facade.py
    python scripts/verify/verify-landmark-facade.py --scene futian --min-massing 35 --min-facade 40
"""

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / 'world' / 'assets' / 'city'


def footprint_area(building):
    ring = building['rings'][0]
    total = 0.0
    for index in range(len(ring)):
        x1, z1 = ring[index]
        x2, z2 = ring[(index + 1) % len(ring)]
        total += x1 * z2 - x2 * z1
    return abs(total) / 2.0


def dedupe_towers(buildings):
    """named & height>=min_height 的楼按名字分组，取面积最大的主片，按高度降序。"""
    groups = {}
    for building in buildings:
        name = building.get('name')
        if not isinstance(name, str) or not name.strip():
            continue
        if (building.get('height') or 0) < 150:
            continue
        groups.setdefault(name, []).append(building)
    towers = []
    for name, items in groups.items():
        primary = max(items, key=lambda b: (footprint_area(b), b['id']))
        towers.append(primary)
    towers.sort(key=lambda b: (-b['height'], b.get('name') or ''))
    return towers


def ratio(numerator, denominator):
    return numerator / denominator if denominator else 0.0


def main(argv=None):
    parser = argparse.ArgumentParser(description='D2 档 A 地标立面覆盖率断言（futian）')
    parser.add_argument('--scene', default='futian')
    parser.add_argument('--data', type=Path, help='覆盖数据文件（默认 assets/city/<scene>.json）')
    parser.add_argument('--min-massing', type=float, default=35.0,
                        help='去重塔 massing 覆盖率门槛（%%）；反向验证把它提到 100 即必红')
    parser.add_argument('--min-facade', type=float, default=40.0,
                        help='去重塔 facade 覆盖率门槛（%%）；反向验证把它提到 100 即必红')
    parser.add_argument('--top', type=int, default=10, help='“前十栋”检查数量（默认 10）')
    args = parser.parse_args(argv)

    path = args.data or (ASSETS / f'{args.scene}.json')
    if not path.is_file():
        print(f'FAIL 数据文件不存在：{path}')
        return 1
    data = json.loads(path.read_text(encoding='utf-8'))
    buildings = data.get('buildings') or []
    if not buildings:
        print(f'FAIL {path.name} 没有 buildings（futian 应是单 JSON，不是纯瓦片索引）')
        return 1

    towers = dedupe_towers(buildings)
    raw = [b for b in buildings if b.get('name') and (b.get('height') or 0) >= 150]

    tower_massing = sum(1 for b in towers if b.get('massing'))
    tower_facade = sum(1 for b in towers if b.get('facade'))
    raw_massing = sum(1 for b in raw if b.get('massing'))
    raw_facade = sum(1 for b in raw if b.get('facade'))
    tower_mass_pct = ratio(tower_massing, len(towers)) * 100
    tower_fac_pct = ratio(tower_facade, len(towers)) * 100

    print(f'# verify-landmark-facade  scene={args.scene}  file={path.relative_to(ROOT).as_posix()}')
    print(f'  buildings={len(buildings)}  named&>=150 raw={len(raw)}  deduped towers={len(towers)}')
    print(f'  去重塔: massing {tower_massing}/{len(towers)} = {tower_mass_pct:.1f}%  '
          f'facade {tower_facade}/{len(towers)} = {tower_fac_pct:.1f}%')
    print(f'  逐碎片: massing {raw_massing}/{len(raw)} = {ratio(raw_massing, len(raw)) * 100:.1f}%  '
          f'facade {raw_facade}/{len(raw)} = {ratio(raw_facade, len(raw)) * 100:.1f}%')

    top = towers[:args.top]
    top_ok = [b for b in top if b.get('massing') and b.get('facade')]
    print(f'  前 {len(top)} 栋同时有 massing+facade：{len(top_ok)}/{len(top)}')
    for index, building in enumerate(top, 1):
        mark = 'Y' if (building.get('massing') and building.get('facade')) else 'N'
        print(f'    {index:2d}. [{mark}] h={building["height"]:6.1f} '
              f'm={"Y" if building.get("massing") else "-"} '
              f'f={"Y" if building.get("facade") else "-"}  {building.get("name")}')

    failures = []
    if tower_mass_pct < args.min_massing:
        failures.append(f'去重塔 massing 覆盖 {tower_mass_pct:.1f}% < {args.min_massing:.1f}%')
    if tower_fac_pct < args.min_facade:
        failures.append(f'去重塔 facade 覆盖 {tower_fac_pct:.1f}% < {args.min_facade:.1f}%')
    if len(top_ok) < len(top):
        failures.append(f'前 {len(top)} 栋里只有 {len(top_ok)} 栋同时有 massing+facade（要求 {len(top)}）')

    if failures:
        for failure in failures:
            print(f'FAIL {failure}')
        return 1
    print(f'ok  （thresholds: massing ≥{args.min_massing:.1f}%  facade ≥{args.min_facade:.1f}%  '
          f'top{len(top)} 全命中）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
