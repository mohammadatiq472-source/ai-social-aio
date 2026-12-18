# -*- coding: utf-8 -*-
"""W-049 构建等价性验收：同一场景两次构建产物（优化前 vs 优化后）逐字段对比。

为什么需要：W-049 的提速只许改"怎么算"，不许改"算什么"。本脚本把"语义等价"变成
可复跑断言，而不是靠肉眼看 JSON 大小：

  1. `buildings` / `roads` 条数完全一致；
  2. 每栋楼按**顺序**逐条比对 `id` / `height` / `heightSource`（以及其余非 rings 标量字段）
     完全相等，前 5 条差异打印出来；
  3. 每栋楼 rings 的环数一致、面积相对差 ≤ `--area-rel`（默认 1e-6）、
     三角估算（每个环 len-2 的扇形三角数）总和不变；
  4. `greens` / `water` / `street`（铺装）的条数一致，面积相对差 ≤ 1e-6；
  5. 道路条数与每条 `id` / `width` / `walkway` / 点数完全一致。

面积用鞋带公式算（不依赖 shapely）：外环取绝对值，内环按洞扣减。

用法（仓库根目录；`--pair` 可重复，每个是"标签 基线 候选"三个参数）：

    python scripts/verify/verify-build-equivalence.py \
        --pair futian tmp/w049/baseline-futian.json tmp/w049/futian.json \
        --pair macau  tmp/w049/baseline-macau.json  tmp/w049/macau.json

退出码 0 = 全部通过；1 = 有失败项（每个失败项带定位信息）。
"""

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def ring_area(ring):
    """鞋带公式：|Σ (x_i·y_{i+1} - x_{i+1}·y_i)| / 2。

    数据里的环是**开放环**（`ring()` 去掉了重复的末点），所以必须显式闭合最后一条边；
    漏掉它在大坐标（局部米制 ±7500）下会被 (x_last·y_first - x_first·y_last) 淹没。
    """
    total = 0.0
    count = len(ring)
    for index in range(count):
        x1, y1 = ring[index][0], ring[index][1]
        x2, y2 = ring[(index + 1) % count][0], ring[(index + 1) % count][1]
        total += x1 * y2 - x2 * y1
    return abs(total) / 2.0


def rings_area(rings):
    """外环减内环（与渲染/碰撞同口径：第一个环是壳，其余是洞）。"""
    if not rings:
        return 0.0
    return ring_area(rings[0]) - sum(ring_area(inner) for inner in rings[1:])


def rings_tris(rings):
    """扇形三角估算：一个 n 点环最多 n-2 个三角形（与渲染侧三角化同量级）。"""
    return sum(max(0, len(ring) - 2) for ring in rings)


def rel_diff(a, b):
    scale = max(abs(a), abs(b))
    if scale == 0:
        return 0.0
    return abs(a - b) / scale


class Report:
    def __init__(self, label):
        self.label = label
        self.failures = []
        self.checks = 0
        self.notes = []

    def check(self, ok, message):
        self.checks += 1
        if not ok:
            self.failures.append(message)

    def note(self, message):
        self.notes.append(message)


def compare_scalars(report, where, base, cand, keys):
    for key in keys:
        if base.get(key) != cand.get(key):
            report.check(False, f'{where}.{key}: 基线={base.get(key)!r} 候选={cand.get(key)!r}')


def compare_rings(report, where, base_rings, cand_rings, area_rel):
    report.check(len(base_rings) == len(cand_rings),
                 f'{where}: 环数 {len(base_rings)} -> {len(cand_rings)}')
    base_area = rings_area(base_rings)
    cand_area = rings_area(cand_rings)
    delta = rel_diff(base_area, cand_area)
    report.check(delta <= area_rel,
                 f'{where}: 面积相对差 {delta:.3e} > {area_rel:g}（{base_area:.6f} -> {cand_area:.6f}）')
    return delta, rings_tris(base_rings), rings_tris(cand_rings)


def compare_pair(label, base_path, cand_path, area_rel):
    report = Report(label)
    base = json.loads(Path(base_path).read_text(encoding='utf-8'))
    cand = json.loads(Path(cand_path).read_text(encoding='utf-8'))

    # ── 建筑 ────────────────────────────────────────────────────────────────
    base_buildings = base.get('buildings') or []
    cand_buildings = cand.get('buildings') or []
    report.check(len(base_buildings) == len(cand_buildings),
                 f'buildings 条数 {len(base_buildings)} -> {len(cand_buildings)}')
    max_building_area = 0.0
    field_diffs = []
    tris_base = tris_cand = 0
    for index, (base_building, cand_building) in enumerate(zip(base_buildings, cand_buildings)):
        where = f"buildings[{index}] {base_building.get('id')}"
        keys = sorted((set(base_building) | set(cand_building)) - {'rings'})
        before = len(report.failures)
        compare_scalars(report, where, base_building, cand_building, keys)
        if len(report.failures) > before:
            field_diffs.append(where)
        delta, base_tris, cand_tris = compare_rings(
            report, where, base_building.get('rings') or [], cand_building.get('rings') or [], area_rel)
        max_building_area = max(max_building_area, delta)
        tris_base += base_tris
        tris_cand += cand_tris
    for diff in field_diffs[:5]:
        report.note(f'字段差异（前 5 条之一）：{diff}')
    report.check(tris_base == tris_cand,
                 f'建筑三角估算总数 {tris_base} -> {tris_cand}')
    report.note(f'建筑 {len(base_buildings)} 栋；rings 最大面积相对差 {max_building_area:.3e}；'
                f'三角估算 {tris_base} -> {tris_cand}')

    # ── 道路 ────────────────────────────────────────────────────────────────
    base_roads = base.get('roads') or []
    cand_roads = cand.get('roads') or []
    report.check(len(base_roads) == len(cand_roads),
                 f'roads 条数 {len(base_roads)} -> {len(cand_roads)}')
    for index, (base_road, cand_road) in enumerate(zip(base_roads, cand_roads)):
        where = f'roads[{index}]'
        compare_scalars(report, where, base_road, cand_road, ('id', 'width', 'walkway'))
        report.check(len(base_road.get('points') or []) == len(cand_road.get('points') or []),
                     f'{where}: 点数 {len(base_road.get("points") or [])} -> '
                     f'{len(cand_road.get("points") or [])}')
    report.note(f'道路 {len(base_roads)} 条')

    # ── greens ──────────────────────────────────────────────────────────────
    base_greens = base.get('greens') or []
    cand_greens = cand.get('greens') or []
    report.check(len(base_greens) == len(cand_greens),
                 f'greens 条数 {len(base_greens)} -> {len(cand_greens)}')
    max_green_area = 0.0
    for index, (base_green, cand_green) in enumerate(zip(base_greens, cand_greens)):
        where = f'greens[{index}] {base_green.get("id")}'
        compare_scalars(report, where, base_green, cand_green, ('id', 'kind'))
        delta, _, _ = compare_rings(report, where, base_green.get('rings') or [],
                                    cand_green.get('rings') or [], area_rel)
        max_green_area = max(max_green_area, delta)
    report.note(f'greens {len(base_greens)} 块；最大面积相对差 {max_green_area:.3e}')

    # ── water ───────────────────────────────────────────────────────────────
    base_water = base.get('water') or {}
    cand_water = cand.get('water') or {}
    base_water_rings = base_water.get('rings') or []
    cand_water_rings = cand_water.get('rings') or []
    report.check(len(base_water_rings) == len(cand_water_rings),
                 f'water rings 条数 {len(base_water_rings)} -> {len(cand_water_rings)}')
    max_water_area = 0.0
    for index, (base_ring, cand_ring) in enumerate(zip(base_water_rings, cand_water_rings)):
        delta, _, _ = compare_rings(report, f'water[{index}]', [base_ring], [cand_ring], area_rel)
        max_water_area = max(max_water_area, delta)
    report.note(f'water {len(base_water_rings)} 环；最大面积相对差 {max_water_area:.3e}')

    # ── street（铺装 + 摆放） ────────────────────────────────────────────────
    base_street = base.get('street') or {}
    cand_street = cand.get('street') or {}
    base_paving = base_street.get('paving') or []
    cand_paving = cand_street.get('paving') or []
    report.check(len(base_paving) == len(cand_paving),
                 f'street.paving 条数 {len(base_paving)} -> {len(cand_paving)}')
    max_paving_area = 0.0
    for index, (base_part, cand_part) in enumerate(zip(base_paving, cand_paving)):
        delta, _, _ = compare_rings(report, f'street.paving[{index}]', base_part, cand_part, area_rel)
        max_paving_area = max(max_paving_area, delta)
    base_placements = base_street.get('placements') or []
    cand_placements = cand_street.get('placements') or []
    report.check(len(base_placements) == len(cand_placements),
                 f'street.placements 条数 {len(base_placements)} -> {len(cand_placements)}')
    for index, (base_item, cand_item) in enumerate(zip(base_placements, cand_placements)):
        compare_scalars(report, f'street.placements[{index}]', base_item, cand_item,
                        ('id', 'kind', 'x', 'z', 'yaw'))
    report.note(f'street.paving {len(base_paving)} 块（最大面积相对差 {max_paving_area:.3e}）；'
                f'placements {len(base_placements)}')

    # ── 汇总 ────────────────────────────────────────────────────────────────
    status = 'PASS' if not report.failures else 'FAIL'
    print(f'[{status}] {label}: {report.checks} 项断言，{len(report.failures)} 项失败 '
          f'({base_path} -> {cand_path})')
    for note in report.notes:
        print(f'    · {note}')
    for failure in report.failures[:20]:
        print(f'    ✗ {failure}')
    if len(report.failures) > 20:
        print(f'    … 另有 {len(report.failures) - 20} 项失败')
    return not report.failures


def main(argv=None):
    parser = argparse.ArgumentParser(description='W-049 构建产物等价性验收')
    parser.add_argument('--pair', nargs=3, action='append', metavar=('LABEL', 'BASELINE', 'CANDIDATE'),
                        required=True, help='对比一组：标签 基线 JSON 候选 JSON（可重复）')
    parser.add_argument('--area-rel', type=float, default=1e-6,
                        help='面积相对差上限（默认 1e-6，W-049 验收线）')
    args = parser.parse_args(argv)
    ok = True
    for label, base_path, cand_path in args.pair:
        ok = compare_pair(label, Path(base_path), Path(cand_path), args.area_rel) and ok
    print('ok' if ok else 'FAILED')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
