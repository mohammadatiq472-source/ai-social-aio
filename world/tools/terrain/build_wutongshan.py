"""梧桐山地形验证：DEM → 地形瓦片 JSON。

目标（最小可用，不求完善）：
- 梧桐山真实海拔（944m）
- 山体网格 + 可行走的碰撞
- 能进现有瓦片管线

范围与分辨率：
梧桐山主体约 6km x 6km（主峰 944m，山脚约 20m）。
用 128m 网格 → 47 x 47 顶点，太粗（山脊会成锯齿）。
用 64m → 94 x 94，约 8,836 顶点、17,672 三角，合适。
用 32m → 188 x 188，约 35,344 顶点，细节好但碰撞负担大。

先做 64m：一个 6km 场景约 1.8 万三角，比现在单城 5 万栋楼轻得多。

数据源：AWS Terrain Tiles (Mapzen terrarium)，免费无 key，底层 SRTM 30m。
"""
from __future__ import annotations

import io
import json
import math
import time
import urllib.request
from pathlib import Path

from PIL import Image

TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
OUT = Path('tmp/terrain-wutong')
ZOOM = 13  # 约 17.6m/像素 @ 22.6°N，足够 64m 网格

# 梧桐山：主峰 114.217E, 22.578N，海拔 943.7m
# 场景框 6km x 6km（以主峰为中心）
CENTER_LON = 114.217
CENTER_LAT = 22.578
SPAN_M = 6000.0
GRID_M = 64.0

_cache: dict[tuple[int, int], Image.Image | None] = {}


def lonlat_to_frac(lon: float, lat: float, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    return fx, fy


def fetch(zoom: int, x: int, y: int, retries: int = 4) -> Image.Image | None:
    if (x, y) in _cache:
        return _cache[(x, y)]
    result = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(TILE.format(z=zoom, x=x, y=y))
            req.add_header('User-Agent', 'Mozilla/5.0')
            with urllib.request.urlopen(req, timeout=45) as response:
                result = Image.open(io.BytesIO(response.read())).convert('RGB')
            break
        except Exception:  # noqa: BLE001
            time.sleep(1.2 * (attempt + 1))
    _cache[(x, y)] = result
    return result


def elevation_at(lon: float, lat: float) -> float | None:
    """双线性插值取高程（比最近邻平滑，山形不会有台阶）。"""
    fx, fy = lonlat_to_frac(lon, lat, ZOOM)
    tx, ty = int(fx), int(fy)
    picture = fetch(ZOOM, tx, ty)
    if picture is None:
        return None
    px = (fx - tx) * 256.0 - 0.5
    py = (fy - ty) * 256.0 - 0.5
    x0, y0 = int(math.floor(px)), int(math.floor(py))
    dx, dy = px - x0, py - y0

    def value(ix: int, iy: int) -> float:
        ix = max(0, min(255, ix))
        iy = max(0, min(255, iy))
        r, g, b = picture.getpixel((ix, iy))
        return (r * 256.0 + g + b / 256.0) - 32768.0

    top = value(x0, y0) * (1 - dx) + value(x0 + 1, y0) * dx
    bottom = value(x0, y0 + 1) * (1 - dx) + value(x0 + 1, y0 + 1) * dx
    return top * (1 - dy) + bottom * dy


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)

    # 每度纬度约 110,574m；经度按 cos(lat) 收缩
    metres_per_deg_lat = 110574.0
    metres_per_deg_lon = 111320.0 * math.cos(math.radians(CENTER_LAT))

    half = SPAN_M / 2.0
    steps = int(SPAN_M / GRID_M) + 1  # 顶点数
    print('网格 %d x %d（%d 顶点，%.0f m 间距）' % (steps, steps, steps * steps, GRID_M))

    heights: list[float] = []
    lowest, highest = 1e9, -1e9
    started = time.time()
    for row in range(steps):
        # z 向南为正（与现有世界坐标一致：z 越大越南）
        dz = -half + row * GRID_M
        lat = CENTER_LAT - dz / metres_per_deg_lat
        for col in range(steps):
            dx = -half + col * GRID_M
            lon = CENTER_LON + dx / metres_per_deg_lon
            value = elevation_at(lon, lat)
            if value is None:
                value = 0.0
            # 负高程（海里）截到 0：山体场景不需要海平面以下
            value = max(0.0, value)
            heights.append(round(value, 1))
            lowest = min(lowest, value)
            highest = max(highest, value)
        if row % 10 == 0:
            print('  行 %d/%d  已用 %.0fs' % (row, steps, time.time() - started), flush=True)

    print('高程范围: %.0f – %.0f m（公开主峰 943.7m）' % (lowest, highest))

    payload = {
        'version': 1,
        'kind': 'terrain',
        'scene': 'wutongshan',
        'name': '梧桐山（地形验证）',
        'center': [CENTER_LON, CENTER_LAT],
        'spanM': SPAN_M,
        'gridM': GRID_M,
        'steps': steps,
        'elevation': {'min': round(lowest, 1), 'max': round(highest, 1)},
        'attribution': 'Elevation: Mapzen/Amazon Terrain Tiles (SRTM 30m, public domain)',
        'note': ('梧桐山主峰实测 %.0fm（公开 943.7m）。地形由 DEM 直接采样，'
                 '未做任何人工塑形或平滑修饰。' % highest),
        'heights': heights,
    }
    target = OUT / 'wutongshan-terrain.json'
    target.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    print('已写出:', target, '%.1f KB' % (target.stat().st_size / 1024))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
