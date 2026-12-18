"""在 DEM 里扫出 6 座广东山脉的实测最高点，并核对公开海拔。

为什么先跑这个：场景中心必须对准**实测峰位**，而不是公开坐标。
梧桐山那轮（2026-12-08）就是按公开坐标取点，罗浮山测出 234m（实际 1296m），
整座山被切偏了。这里先把峰位定下来，`build_mountain.py` 直接用结果。

用法：python world/tools/terrain/probe_peaks.py [--json tmp/terrain-peaks.json]
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dem import Dem, metres_per_deg_lon  # noqa: E402
from mountains import DEM_ZOOM, MOUNTAINS  # noqa: E402


def main() -> int:
    out_path = Path('tmp/terrain-peaks.json')
    if '--json' in sys.argv:
        out_path = Path(sys.argv[sys.argv.index('--json') + 1])

    dem = Dem(DEM_ZOOM)
    print('DEM zoom=%d，约 %.1f m/像素（底层 SRTM 30m）' % (
        DEM_ZOOM, 156543.03392 * math.cos(math.radians(22.6)) / (2 ** DEM_ZOOM)))
    print()
    print('%-14s %-8s %10s %10s %8s %10s' % ('场景', '山峰', 'DEM 实测', '公开海拔', '偏差', '峰位偏移'))
    print('-' * 78)

    results: dict[str, dict] = {}
    for key, spec in MOUNTAINS.items():
        lon, lat, peak = dem.scan_peak(spec['lon'], spec['lat'], spec['search_deg'])
        dx_m = (lon - spec['lon']) * metres_per_deg_lon(lat)
        dz_m = (lat - spec['lat']) * 110574.0
        offset_m = (dx_m ** 2 + dz_m ** 2) ** 0.5
        delta = peak - spec['official_m']
        results[key] = {
            'name': spec['name'],
            'search': [spec['lon'], spec['lat']],
            'peak': [round(lon, 5), round(lat, 5)],
            'demMax': round(peak, 1),
            'official': spec['official_m'],
            'delta': round(delta, 1),
            'offsetM': round(offset_m, 1),
        }
        print('%-14s %-8s %8.0fm %8.0fm %+8.0fm %8.0fm' % (
            key, spec['name'], peak, spec['official_m'], delta, offset_m))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    print()
    print('已写出:', out_path)
    print('下载 %d 片、%.1f KB（其余来自 tmp/dem-cache）' % (
        dem.tiles_fetched, dem.bytes_downloaded / 1024))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
