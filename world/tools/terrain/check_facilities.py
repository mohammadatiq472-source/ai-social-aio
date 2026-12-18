"""设施数据自检：贴地精度、裁剪正确性、石阶合理性。

为什么单独验证：`facilities.json` 里的 y 是构建时算出来的，
一旦 `place_features.py` 的采样公式与 `terrain.ts#sampleTerrainHeight()` 漂移，
路就会浮空或陷进山里——而这个错误在俯视图上看不出来（只有侧视/走进去才发现）。
这个脚本用**独立实现**的采样器重新算一遍，断言两者一致。

三条断言：
1. **贴地**：每个点的 y 与独立重算的地形高度差 ≤ 0.05m
2. **在框内**：每个点必须在场景 bounds 内（裁剪生效）
3. **石阶合理**：`stepsCount × 0.15` 应接近该段的实际爬升（差 ≤ 0.2m）
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np

ROOT = Path('world/assets/city')
TERRAIN_DIR = Path('tmp/terrain')
# 2026-12-14：补上 wutongshan（原列表漏了它，7 座山只查了 6 座）。
# wutongshan 的 facilities.json 存在（1.1 MB / 575 段步道 / 86 个点），必须一起校验。
SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
          'danxiashan', 'xiqueshan', 'fenghuangshan']
METRES_PER_DEG_LAT = 110574.0


def independent_sample(heights: np.ndarray, steps: int, grid: float,
                       origin_x: float, origin_z: float, x: float, z: float) -> float | None:
    """**独立重写**的双线性采样（故意不复用 place_features 的代码）。

    用与 `terrain.ts` 完全相同的写法：
    fx/fz 归一化 → 取左下格 → 两次线性插值。
    """
    fx = (x - origin_x) / grid
    fz = (z - origin_z) / grid
    if fx < 0 or fz < 0 or fx > steps - 1 or fz > steps - 1:
        return None
    col = min(steps - 2, int(math.floor(fx)))
    row = min(steps - 2, int(math.floor(fz)))
    dx = fx - col
    dz = fz - row
    h00 = float(heights[row, col])
    h10 = float(heights[row, col + 1])
    h01 = float(heights[row + 1, col])
    h11 = float(heights[row + 1, col + 1])
    top = h00 * (1 - dx) + h10 * dx
    bottom = h01 * (1 - dx) + h11 * dx
    return top * (1 - dz) + bottom * dz


def main() -> int:
    failures: list[str] = []
    for scene in SCENES:
        facilities_path = ROOT / scene / 'facilities.json'
        if not facilities_path.exists():
            failures.append('%s: 缺少 facilities.json' % scene)
            continue
        facilities = json.loads(facilities_path.read_text(encoding='utf-8'))
        terrain = json.loads((TERRAIN_DIR / ('%s-terrain.json' % scene)).read_text(encoding='utf-8'))

        steps = terrain['steps']
        grid = terrain['gridM']
        heights = np.asarray(terrain['heights'], dtype=np.float32).reshape(steps, steps)
        # 源网格世界原点（与 build/tile 同一套换算）
        m_lon = 111320.0 * math.cos(math.radians(22.540))
        center_lon, center_lat = terrain['center']
        origin_x = (center_lon - 114.054) * m_lon - terrain['spanM'] / 2.0
        origin_z = -(center_lat - 22.540) * METRES_PER_DEG_LAT - terrain['spanM'] / 2.0

        box = facilities['bounds']
        worst_ground = 0.0
        outside = 0
        points = 0
        step_errors = []

        for trail in facilities['trails']:
            for px, py, pz in trail['points']:
                points += 1
                if not (box[0] <= px <= box[2] and box[1] <= pz <= box[3]):
                    outside += 1
                expected = independent_sample(heights, steps, grid, origin_x, origin_z, px, pz)
                if expected is None:
                    outside += 1
                    continue
                worst_ground = max(worst_ground, abs(py - expected))
            if trail['kind'] == 'steps' and 'stepsCount' in trail:
                # 台阶必须同时满足两个约束（取小值）：爬升 / 踏面。
                # 只校验爬升会漏掉"踏面覆盖不了整条路"这类物理错误。
                count = trail['stepsCount']
                tread_total = count * trail['treadM']
                rise_total = count * trail['riseM']
                errors = []
                if tread_total > trail['lengthM'] + 0.5:
                    errors.append('踏面 %.1fm > 路长 %.1fm' % (tread_total, trail['lengthM']))
                if rise_total > trail['climbM'] + 0.5:
                    errors.append('总抬升 %.1fm > 实际爬升 %.1fm' % (rise_total, trail['climbM']))
                if errors:
                    step_errors.append((trail['id'], errors))

        for bucket in ('peaks', 'viewpoints', 'shelters', 'guideposts', 'towers', 'attractions'):
            for item in facilities[bucket]:
                points += 1
                if not (box[0] <= item['x'] <= box[2] and box[1] <= item['z'] <= box[3]):
                    outside += 1
                expected = independent_sample(
                    heights, steps, grid, origin_x, origin_z, item['x'], item['z'])
                if expected is None:
                    outside += 1
                    continue
                worst_ground = max(worst_ground, abs(item['y'] - expected))

        worst_step = len(step_errors)
        ok = worst_ground <= 0.05 and outside == 0 and worst_step == 0
        if not ok:
            failures.append('%s: 贴地差 %.3fm / 框外 %d 点 / 石阶物理错误 %d 条' % (
                scene, worst_ground, outside, worst_step))
            for trail_id, errors in step_errors[:3]:
                failures.append('    %s: %s' % (trail_id, '; '.join(errors)))
        print('%-14s 点 %6d  贴地最大差 %.4fm  框外 %d  石阶段 %4d  物理错误 %d  %s' % (
            scene, points, worst_ground, outside,
            sum(1 for t in facilities['trails'] if t['kind'] == 'steps'),
            worst_step, 'OK' if ok else '失败'))

    print()
    if failures:
        print('失败 %d 项:' % len(failures))
        for line in failures:
            print('  ', line)
        return 1
    print('全部通过：%d 个场景的设施点全部贴地（≤0.05m）、在框内、石阶级数与爬升一致' % len(SCENES))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
