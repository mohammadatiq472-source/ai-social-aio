"""地形目视验证：俯视高程图 + 过峰剖面 + 坡度统计，输出 PNG。

为什么必须肉眼确认：数值对不代表山形对。DEM 坐标系搞反、经度符号写错、
行主序/列主序弄混，都会让"最高点 = 1268m"仍然成立，但山体镜像或旋转了。
俯视图能一眼看出来（山脊走向、山谷位置、海岸线朝向）。

用法：
  python world/tools/terrain/preview.py            # 全部 6 座
  python world/tools/terrain/preview.py luofushan  # 单座
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from mountains import MOUNTAINS

SRC_DIR = Path('tmp/terrain')
OUT_DIR = Path('tmp/terrain')


def color_for(t: float) -> tuple[int, int, int]:
    """高程色阶：低=绿，中=黄褐，高=灰白。"""
    if t < 0.10:
        return (34, 74, 46)       # 水面/低地（深绿）
    if t < 0.22:
        return (46, 92, 52)
    if t < 0.40:
        return (74, 122, 66)
    if t < 0.58:
        return (126, 148, 82)
    if t < 0.74:
        return (166, 152, 104)
    if t < 0.88:
        return (188, 180, 160)
    return (238, 238, 242)        # 近峰灰白


def render(key: str) -> dict:
    spec = MOUNTAINS[key]
    data = json.loads((SRC_DIR / ('%s-terrain.json' % key)).read_text(encoding='utf-8'))
    steps = data['steps']
    grid = data['gridM']
    heights = np.asarray(data['heights'], dtype=np.float32).reshape(steps, steps)
    low, high = float(heights.min()), float(heights.max())

    # ── 俯视图 ────────────────────────────────────────────────
    scale = 8
    size = steps * scale
    t = (heights - low) / max(1.0, high - low)
    # 分带查表（避免逐像素 Python 分支）
    lut = np.array([color_for(i / 255.0) for i in range(256)], dtype=np.uint8)
    indexed = lut[np.clip((t * 255).astype(np.int32), 0, 255)]
    image = Image.fromarray(np.kron(indexed, np.ones((scale, scale, 1), dtype=np.uint8)))
    draw = ImageDraw.Draw(image)

    peak_index = int(np.argmax(heights))
    peak_row, peak_col = divmod(peak_index, steps)
    cx, cy = peak_col * scale + scale // 2, peak_row * scale + scale // 2
    draw.ellipse([cx - 10, cy - 10, cx + 10, cy + 10], outline=(255, 60, 60), width=3)
    draw.text((cx + 14, cy - 6), '%.0fm' % high, fill=(255, 80, 80))

    # 出生点
    spawn_row, spawn_col = data['spawnCell']
    sx, sy = spawn_col * scale + scale // 2, spawn_row * scale + scale // 2
    draw.ellipse([sx - 8, sy - 8, sx + 8, sy + 8], outline=(90, 200, 255), width=3)
    draw.text((sx + 12, sy - 6), 'spawn %.0fm' % heights[spawn_row, spawn_col], fill=(90, 200, 255))

    # 剖切线（过主峰的水平线）
    draw.line([(0, cy), (size, cy)], fill=(255, 220, 90), width=2)
    draw.text((10, 10), '%s  %dx%d  %.0f-%.0fm  grid %.1fm' % (
        spec['name'], steps, steps, low, high, grid), fill=(255, 255, 255))
    top_path = OUT_DIR / ('%s-top.png' % key)
    image.save(top_path)

    # ── 过峰剖面 ──────────────────────────────────────────────
    profile_w, profile_h = 1400, 420
    profile = Image.new('RGB', (profile_w, profile_h), (22, 26, 32))
    pdraw = ImageDraw.Draw(profile)
    margin = 50
    line = heights[peak_row]
    points = []
    for col in range(steps):
        x = margin + col * (profile_w - 2 * margin) / (steps - 1)
        y = profile_h - margin - (line[col] - low) / max(1.0, high - low) * (profile_h - 2 * margin)
        points.append((x, y))
    for i in range(1, len(points)):
        pdraw.line([points[i - 1], points[i]], fill=(130, 210, 150), width=3)
    pdraw.line([(margin, profile_h - margin), (profile_w - margin, profile_h - margin)],
               fill=(80, 88, 100), width=1)
    pdraw.text((margin, 14), '%s  ridge profile (row %d)  %.0f-%.0fm' % (
        spec['name'], peak_row, low, high), fill=(210, 220, 230))
    pdraw.text((margin, 34), 'peak %.0fm / official %.0fm / delta %+.0fm' % (
        high, spec['official_m'], high - spec['official_m']), fill=(170, 190, 210))
    profile_path = OUT_DIR / ('%s-profile.png' % key)
    profile.save(profile_path)

    # ── 坡度统计 ──────────────────────────────────────────────
    gy, gx = np.gradient(heights, grid)
    slope = np.degrees(np.arctan(np.hypot(gx, gy)))
    return {
        'key': key, 'name': spec['name'], 'steps': steps, 'gridM': grid,
        'low': round(low, 1), 'high': round(high, 1),
        'official': spec['official_m'], 'delta': round(high - spec['official_m'], 1),
        'slopeMedian': round(float(np.median(slope)), 1),
        'slope95': round(float(np.percentile(slope, 95)), 1),
        'slopeMax': round(float(slope.max()), 1),
        'steepPct': round(float((slope > 40).mean() * 100), 2),
        'top': str(top_path), 'profile': str(profile_path),
    }


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    rows = []
    print('%-14s %8s %8s %8s %8s %8s %8s' % ('场景', 'DEM最高', '公开', '偏差', '坡度中位', '95分位', '>40°占比'))
    print('-' * 70)
    for key in MOUNTAINS:
        if only and key != only:
            continue
        info = render(key)
        rows.append(info)
        print('%-14s %7.0fm %7.0fm %+7.0fm %7.1f° %7.1f° %7.2f%%' % (
            info['key'], info['high'], info['official'], info['delta'],
            info['slopeMedian'], info['slope95'], info['steepPct']))
    if rows:
        out = OUT_DIR / 'preview-summary.json'
        out.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding='utf-8')
        print()
        print('PNG:', OUT_DIR / '<scene>-top.png / <scene>-profile.png')
        print('汇总:', out)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
