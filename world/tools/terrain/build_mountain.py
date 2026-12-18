"""广东山脉地形构建：DEM → 地形 JSON（参数化，替代写死梧桐山的旧脚本）。

与 `build_wutongshan.py` 的差别，只有三处，都是**修 bug**不是改设计：

1. **网格间距 62.5m 而不是 64m**。瓦片是 1km 一格，64 不能整除 1000：
   `col1 = round(1000/64) = 16` → 每片实际宽 1024m，却按 1000m 步进 →
   相邻片重叠 24m，梧桐山那轮因此产生 16 对重叠瓦片（z-fighting + 碰撞打架）。
   62.5 = 1000/16，每片正好 16 格 1000m，边界严格对齐。
2. **场景中心对准实测峰位**，不用公开坐标。公开坐标偏差可达 3.4km
   （罗浮山实测峰位偏离公开坐标 3395m），按公开坐标切会把主峰切到画面外。
3. **出生点按坡度挑**，不按固定比例。梧桐山那版写死 `steps*0.75`，
   换一座山可能正好落在悬崖上。这里在场景外环里找最平的点。

数据源：AWS Terrain Tiles (Mapzen terrarium)，免费无 key，底层 SRTM 30m。
"""
from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dem import Dem, metres_per_deg_lon  # noqa: E402
from mountains import (DEM_ZOOM, GRID_M, MOUNTAINS, ORIGIN_LAT, ORIGIN_LON,  # noqa: E402
                       SPAN_M)

OUT_DIR = Path('tmp/terrain')


def pick_spawn(heights: np.ndarray, steps: int, grid_m: float) -> tuple[int, int]:
    """在场景外环里找**最平且不在水里**的一格当出生点。

    为什么不是固定比例：梧桐山那版写死 `steps*0.75`（东南山脚），
    换一座山可能正好是悬崖或水面。

    为什么要有"海拔下限"：七娘山/西樵山/凤凰山都靠海，第一版只按"邻域高差最小"
    挑，结果三座山的出生点全落在 **y=0 的海面**上（玩家出生在水里）。
    这里要求 ≥3m 且不高于主峰的 35%（要的是山脚，不是山腰）。
    """
    ring_lo = int(steps * 0.10)
    ring_hi = int(steps * 0.90)
    peak = float(heights.max())
    floor = max(3.0, peak * 0.005)
    ceiling = peak * 0.35
    best = (1e9, -1, -1)
    fallback = (1e9, -1, -1)
    for row in range(1, steps - 1):
        for col in range(1, steps - 1):
            in_ring = not (ring_lo <= row < ring_hi and ring_lo <= col < ring_hi)
            if not in_ring:
                continue
            here = float(heights[row, col])
            drop = max(
                abs(here - float(heights[row - 1, col])),
                abs(here - float(heights[row + 1, col])),
                abs(here - float(heights[row, col - 1])),
                abs(here - float(heights[row, col + 1])),
            )
            score = drop
            if score < fallback[0]:
                fallback = (score, row, col)
            if here < floor or here > ceiling:
                continue
            # 缓坡优先；同坡度下偏好更低的地方（玩家从山脚出发）
            score = drop + here * 0.01
            if score < best[0]:
                best = (score, row, col)
    if best[1] >= 0:
        return best[1], best[2]
    if fallback[1] >= 0:
        return fallback[1], fallback[2]
    raise SystemExit('找不到可用出生点（网格全在水里？）')


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    dem = Dem(DEM_ZOOM)
    m_lon_origin = metres_per_deg_lon(ORIGIN_LAT)

    summary = []
    for key, spec in MOUNTAINS.items():
        if only and key != only:
            continue
        started = time.time()

        # 1. 在检索中心附近扫出实测最高点（公开坐标经常偏几百米到几公里）
        peak_lon, peak_lat, peak_h = dem.scan_peak(spec['lon'], spec['lat'], spec['search_deg'])
        offset_m = math.hypot(
            (peak_lon - spec['lon']) * metres_per_deg_lon(peak_lat),
            (peak_lat - spec['lat']) * 110574.0,
        )

        # 2. 采样 97 x 97 网格
        heights, steps = dem.sample_grid(peak_lon, peak_lat, SPAN_M, GRID_M)
        heights = np.maximum(0.0, heights)          # 海里截到 0（山体场景不要负高程）
        heights = np.round(heights, 1).astype(np.float32)

        grid_max = float(heights.max())
        lowest = float(heights.min())

        # 3. 出生点
        spawn_row, spawn_col = pick_spawn(heights, steps, GRID_M)
        spawn_h = float(heights[spawn_row, spawn_col])

        payload = {
            'version': 1,
            'kind': 'terrain',
            'scene': key,
            'name': '%s（真实 DEM）' % spec['name'],
            'center': [round(peak_lon, 6), round(peak_lat, 6)],
            'searchCenter': [spec['lon'], spec['lat']],
            'peakOffsetM': round(offset_m, 1),
            'spanM': SPAN_M,
            'gridM': GRID_M,
            'steps': steps,
            'elevation': {'min': round(lowest, 1), 'max': round(grid_max, 1),
                          'official': spec['official_m'],
                          'delta': round(grid_max - spec['official_m'], 1)},
            'spawnCell': [spawn_row, spawn_col],
            'attribution': 'Elevation: Mapzen/Amazon Terrain Tiles (SRTM 30m, public domain)',
            'note': ('%s：DEM 实测最高 %.0fm，公开 %.0fm（偏差 %+.0fm）。'
                     '网格 %dx%d、间距 %.1fm，未做人工塑形。' % (
                         spec['note'], grid_max, spec['official_m'],
                         grid_max - spec['official_m'], steps, steps, GRID_M)),
            'heights': [round(float(v), 1) for v in heights.ravel()],
        }
        target = OUT_DIR / ('%s-terrain.json' % key)
        target.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')

        # 坡度统计（判断能不能走）
        gy, gx = np.gradient(heights, GRID_M)
        slope = np.degrees(np.arctan(np.hypot(gx, gy)))
        steep = float((slope > 40).mean() * 100)

        summary.append({
            'key': key, 'name': spec['name'], 'demMax': round(grid_max, 1),
            'official': spec['official_m'], 'delta': round(grid_max - spec['official_m'], 1),
            'peakOffsetM': round(offset_m, 1),
            'spawn': [round(spawn_h, 1), round(float(slope[spawn_row, spawn_col]), 1)],
            'slopeMedian': round(float(np.median(slope)), 1),
            'slope95': round(float(np.percentile(slope, 95)), 1),
            'steepPct': round(steep, 2),
            'bytes': target.stat().st_size,
            'seconds': round(time.time() - started, 1),
        })
        print('%-14s 峰 %.0fm（公开 %.0f，%+.0f） 峰位偏移 %.0fm  网格 %dx%d  %.1f KB  %.1fs' % (
            key, grid_max, spec['official_m'], grid_max - spec['official_m'], offset_m,
            steps, steps, target.stat().st_size / 1024, time.time() - started), flush=True)

    if summary:
        out = Path('tmp/terrain-summary.json')
        out.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
        print()
        print('汇总:', out)
        print('DEM 下载 %d 片 / %.1f KB，命中缓存 %d 片' % (
            dem.tiles_fetched, dem.bytes_downloaded / 1024, dem.tiles_cached))
        if dem.failures:
            print('!! 取数失败 %d 片: %s' % (len(dem.failures), dem.failures[:8]))
            return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
