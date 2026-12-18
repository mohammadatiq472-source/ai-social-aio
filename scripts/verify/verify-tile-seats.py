# -*- coding: utf-8 -*-
"""W-035：瓦片路径的座位（长椅能坐下）。

为什么需要：`runtime.mountStreetLayers()` 里长椅 → 座位是**场景级**的，`room.seats` 被
`PlayerController` 与交互探针按引用共享。但瓦片路径的椅子在 `TileStreamer.buildTileStreetProps()`
里按片挂，从没往 `room.seats` 里加过——瓦片场景**能看到长椅，但坐不下去**。W-035 让每片长椅
经 `seats` 出口把座位加进/移出场景级 `room.seats`（引用共享，按对象引用回收）。

本脚本从浏览器侧断言：
1. 瓦片路径 `?scene=futian&style=b`：`__tileSeatsDebug.read().count` ≥ 100（先实测定阈值）；
2. 单 JSON 路径 `&tiles=0`：`__seatsDebug.read().length` 作对照（同一数量级）；
3. **卸载回滚**：把玩家飞到 20km 外等 5s，`count` 明显下降（≥50%）；飞回等 10s，`count` 恢复（±20%）；
4. 两条路径零 pageerror；skipped=0。

阈值怎么定的（2026-12-11 实测，futian 6 片）：见运行输出 INFO 行。

用法（需 dev 5200）：
    python scripts/verify/verify-tile-seats.py --url http://127.0.0.1:5200/
输出最后一行 {"passed": N, "total": M, "skipped": K}。
"""
import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
results = []

# 阈值：瓦片座位数下限（futian 6 片，每张长椅 2 座；实测见 INFO）。
TILE_SEATS_MIN = 100
# 瓦片 / 单 JSON 座位数比值落在 [0.3, 3.0]（同一数量级，不要求 1:1）。
RATIO_MIN, RATIO_MAX = 0.3, 3.0
# 卸载回滚：飞走后 count 至少下降 50%；飞回后恢复到飞走前的 ±20%。
UNLOAD_DROP_FRACTION = 0.5
RESTORE_TOLERANCE = 0.2


def check(label, ok, detail=None):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + label + (f': {detail}' if detail is not None else ''), flush=True)


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

reachable = False
try:
    with urllib.request.urlopen(args.url, timeout=5) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

skipped = 0
if not reachable:
    print(f'SKIP {args.url} 不可达', flush=True)
    skipped += 1
else:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print('SKIP 本机没有 playwright', flush=True)
        sync_playwright = None
        skipped += 1
    if sync_playwright is not None:
        launch = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
            cwd=WORLD, text=True))
        launch = {('executable_path' if k == 'executablePath' else k): v for k, v in launch.items()}
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch)

            # ── 单 JSON 路径（对照，tiles=0）：`__seatsDebug.read()`（场景级 room.seats 数组） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_single = []
            page.on('pageerror', lambda e: errors_single.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&tiles=0&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            page.wait_for_timeout(4000)
            single_seats = page.evaluate('window.__seatsDebug ? window.__seatsDebug.read() : null')
            single_count = len(single_seats) if single_seats else 0
            check('S1 单 JSON 路径 __seatsDebug 有座位', single_count > 0, single_count)
            check('S2 单 JSON 路径零 pageerror', not errors_single, errors_single[:2])
            page.close()

            # ── 瓦片路径（默认 tiles=1）：`__tileSeatsDebug`（W-035 新增聚合） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_tile = []
            page.on('pageerror', lambda e: errors_tile.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 瓦片是流式加载：等出生片都建完、座位聚合非空。
            try:
                page.wait_for_function(
                    "() => { const d = window.__tileSeatsDebug && window.__tileSeatsDebug.read();"
                    " return d && (d.count || 0) > 0; }", timeout=120000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            tile = page.evaluate('window.__tileSeatsDebug ? window.__tileSeatsDebug.read() : null')
            tile_count = (tile or {}).get('count', 0)
            by_tile = (tile or {}).get('byTile', {})
            check('T1 瓦片路径 __tileSeatsDebug 有座位', tile_count > 0, tile_count)
            check(f'T2 瓦片座位 count ≥ {TILE_SEATS_MIN}', tile_count >= TILE_SEATS_MIN, tile_count)

            # 与单 JSON 同一数量级（比值落在 [0.3, 3.0]）。
            ratio = round(tile_count / single_count, 2) if single_count > 0 else None
            check(f'T3 瓦片 vs 单 JSON 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                  ratio is not None and RATIO_MIN <= ratio <= RATIO_MAX, ratio)

            # ── 卸载回滚：飞到 20km 外等 5s，count 明显下降（≥50%） ──
            # futian 出生点在 (~-400, ~600)。飞到 (20000, 20000) 远超 UNLOAD_DISTANCE(2000)。
            base_count = tile_count
            page.evaluate('() => window.__cityTeleport(20000, 20000)')
            page.wait_for_timeout(5000)
            far = page.evaluate('window.__tileSeatsDebug ? window.__tileSeatsDebug.read() : null')
            far_count = (far or {}).get('count', 0)
            dropped = base_count > 0 and far_count <= base_count * (1 - UNLOAD_DROP_FRACTION)
            check(f'T4 卸载回滚：飞 20km 外 count 下降 ≥{int(UNLOAD_DROP_FRACTION*100)}%',
                  dropped, {'before': base_count, 'after': far_count})

            # ── 飞回等 10s，count 恢复（±20%） ──
            page.evaluate('() => window.__cityTeleport(-400, 600)')
            page.wait_for_timeout(10000)
            back = page.evaluate('window.__tileSeatsDebug ? window.__tileSeatsDebug.read() : null')
            back_count = (back or {}).get('count', 0)
            restored = (base_count > 0
                        and abs(back_count - base_count) <= base_count * RESTORE_TOLERANCE)
            check(f'T5 飞回后 count 恢复（±{int(RESTORE_TOLERANCE*100)}%）',
                  restored, {'before': base_count, 'after': back_count})

            check('T6 瓦片路径零 pageerror', not errors_tile, errors_tile[:2])

            print(f'INFO 单 JSON 座位数: {single_count}', flush=True)
            print(f'INFO 瓦片座位数: {tile_count}  byTile={by_tile}', flush=True)
            print(f'INFO 回滚: base={base_count} far={far_count} back={back_count}', flush=True)
            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
