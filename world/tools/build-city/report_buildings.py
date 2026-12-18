# -*- coding: utf-8 -*-
"""量化建筑质量：高度分布、形体单一程度、地标数量。

用途：回答"高楼够不够用"这类判断时，用数字而不是感觉。
在加退台/塔冠/补地标之前和之后各跑一次，就知道改动的实际效果。

用法（仓库根目录）：
    python world/tools/build-city/report_buildings.py

输出（福田 / 南山各一份）：
- 高度分档计数（0-24 / 24-50 / 50-100 / 100-200 / 200-600）
- 轮廓点数分布（4 点 = 纯矩形方盒）
- 具名建筑数量
"""
import json
from collections import Counter
from pathlib import Path

# 本文件在 world/tools/build-city/，仓库根是 parents[3]
ROOT = Path(__file__).resolve().parents[3]
ASSETS = ROOT / 'world' / 'assets' / 'city'

for scene in ('futian', 'nanshan'):
    data = json.loads((ASSETS / f'{scene}.json').read_text(encoding='utf-8'))
    buildings = data['buildings']
    heights = sorted(b['height'] for b in buildings)
    total = len(buildings)

    print(f'=== {scene}（{total} 栋）===')
    print(f'  高度: min {heights[0]:.0f} / 中位 {heights[total // 2]:.0f} / max {heights[-1]:.0f}')
    bands = [(0, 24), (24, 50), (50, 100), (100, 200), (200, 600)]
    for low, high in bands:
        count = sum(1 for h in heights if low <= h < high)
        pct = count / total * 100
        bar = '#' * int(pct / 2)
        print(f'  {low:>3}-{high:<3}m: {count:5d} ({pct:5.1f}%) {bar}')

    # 轮廓点数：4 点 = 矩形方盒；>4 = 有凹凸
    ring_sizes = Counter(len(b['rings'][0]) for b in buildings)
    simple = sum(count for size, count in ring_sizes.items() if size <= 4)
    print(f'  轮廓: 4 点以内的矩形方盒 {simple} 栋（{simple / total * 100:.1f}%），最多点数的轮廓 {max(ring_sizes)}')
    print(f'  轮廓点分布（前 5）: {ring_sizes.most_common(5)}')

    # 有名字的楼
    named = [b for b in buildings if b.get('name')]
    print(f'  具名建筑: {len(named)} 栋 {[b.get("name") for b in named][:6]}')

    # heightSource
    sources = Counter(b['heightSource'] for b in buildings)
    print(f'  高度来源: {dict(sources)}')
    print()
