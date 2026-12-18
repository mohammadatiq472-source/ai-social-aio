"""把真实步道/石阶叠加到地形俯视图上，肉眼验证"路是不是真在山上"。

为什么需要这个：`facilities.json` 里的坐标对不对，纯数字看不出来。
叠到高程图上，一眼就能判断三件事：
1. 路是不是顺着山脊/山谷走（如果横切山体直上直下，说明坐标轴搞反了）
2. 石阶（红）是不是集中在陡坡上（OSM 的 `highway=steps` 本来就该在陡处）
3. 有没有"一条路从这座山拉到另一座山"（裁剪失效的特征）

用法：python world/tools/terrain/render_trails.py [scene]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from mountains import MOUNTAINS

TERRAIN_DIR = Path('tmp/terrain')
OUT_DIR = Path('tmp/terrain')
SCALE = 8

# 梧桐山是已有场景，地形源在 Lead 的目录下
TERRAIN_SOURCES = {
    'wutongshan': Path('tmp/terrain-wutong/wutongshan-terrain.json'),
}


def terrain_source(key: str) -> Path:
    return TERRAIN_SOURCES.get(key, TERRAIN_DIR / ('%s-terrain.json' % key))

# 设施配色
COLORS = {
    'steps': (240, 90, 80),        # 石阶：红
    'path': (250, 210, 90),        # 山路：黄
    'footway': (120, 220, 255),    # 步道：青
    'track': (180, 140, 240),      # 土路：紫
}
FACILITY_COLORS = {
    'peak': (255, 60, 60),
    'viewpoint': (90, 240, 140),
    'shelter': (255, 160, 60),
    'guidepost': (200, 200, 255),
    'tower': (255, 90, 255),
    'attraction': (150, 255, 150),
}


def color_for(t: float) -> tuple[int, int, int]:
    if t < 0.10:
        return (34, 74, 46)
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
    return (238, 238, 242)


def render(key: str) -> dict:
    terrain = json.loads(terrain_source(key).read_text(encoding='utf-8'))
    facilities_path = Path('world/assets/city') / key / 'facilities.json'
    facilities = json.loads(facilities_path.read_text(encoding='utf-8'))

    steps = terrain['steps']
    grid = terrain['gridM']
    heights = np.asarray(terrain['heights'], dtype=np.float32).reshape(steps, steps)
    low, high = float(heights.min()), float(heights.max())

    # 背景：高程色阶（低处压暗，让亮色路更醒目）
    t = (heights - low) / max(1.0, high - low)
    lut = np.array([color_for(i / 255.0) for i in range(256)], dtype=np.uint8)
    base = lut[np.clip((t * 255).astype(np.int32), 0, 255)]
    # 压暗 45%：路要跳出来
    base = (base.astype(np.float32) * 0.55).astype(np.uint8)
    image = Image.fromarray(np.kron(base, np.ones((SCALE, SCALE, 1), dtype=np.uint8)))
    draw = ImageDraw.Draw(image)

    # 世界坐标 → 像素
    import math
    m_lon = 111320.0 * math.cos(math.radians(22.540))
    center_lon, center_lat = terrain['center']
    origin_x = (center_lon - 114.054) * m_lon - terrain['spanM'] / 2.0
    origin_z = -(center_lat - 22.540) * 110574.0 - terrain['spanM'] / 2.0

    def px(x: float, z: float) -> tuple[float, float]:
        return ((x - origin_x) / grid * SCALE, (z - origin_z) / grid * SCALE)

    # 先画细的（步道），后画粗的（石阶），最后设施点压在最上面
    order = ['track', 'path', 'footway', 'steps']
    trails = facilities['trails']
    for kind in order:
        for trail in trails:
            if trail['kind'] != kind:
                continue
            color = COLORS.get(kind, (200, 200, 200))
            width = 3 if kind == 'steps' else 2
            points = [px(p[0], p[2]) for p in trail['points']]
            if len(points) >= 2:
                draw.line(points, fill=color, width=width)

    # 设施点
    drawn = {'peak': 0, 'viewpoint': 0, 'shelter': 0, 'guidepost': 0, 'tower': 0, 'attraction': 0}
    for bucket in drawn:
        items = facilities.get(bucket + 's') or facilities.get(bucket, [])
        for item in items:
            x, y = px(item['x'], item['z'])
            color = FACILITY_COLORS[bucket]
            r = 7 if bucket == 'peak' else 5
            draw.ellipse([x - r, y - r, x + r, y + r], outline=color, width=2)
            drawn[bucket] += 1
    # 峰名标在前 3 个
    for item in facilities['peaks'][:3]:
        if not item['name']:
            continue
        x, y = px(item['x'], item['z'])
        draw.text((x + 9, y - 6), item['name'], fill=(255, 220, 220))

    draw.text((10, 10), '%s  trails %d / steps %d / peaks %d' % (
        MOUNTAINS[key]['name'] if key in MOUNTAINS else '梧桐山', len(trails),
        facilities['counts']['steps'], facilities['counts']['peaks']), fill=(255, 255, 255))
    out = OUT_DIR / ('%s-trails.png' % key)
    image.save(out)
    return {'scene': key, 'out': str(out), 'drawn': drawn,
            'trails': len(trails), 'steps': facilities['counts']['steps']}


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    for key in [*MOUNTAINS, 'wutongshan']:
        if only and key != only:
            continue
        info = render(key)
        print('%-14s 步道 %4d（石阶 %3d）设施点 %s  ->  %s' % (
            key, info['trails'], info['steps'],
            ' '.join('%s%d' % (k, v) for k, v in info['drawn'].items()), info['out']))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
