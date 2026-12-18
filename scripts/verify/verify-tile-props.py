# -*- coding: utf-8 -*-
"""W-028：瓦片路径街道设施密度（按片从 tile roads 生成，不重烘、不改数据）。

为什么需要：W-022 方案 C 只让瓦片路径 `lamp 7 / bench 2`（索引里 28 个点位），
单 JSON 是 `lamp 1826 / pole 387 / bin 842 / hydrant 275 / bench 189`——差两个数量级。
W-028 让 `TileStreamer.buildTileStreetProps()` 按片用 `payload.roads` 调同一套
`placeStreetProps` + `buildPropLayer`，密度回到同一量级。

本脚本从浏览器侧断言：
1. 瓦片路径 `__tilePropsDebug.read().counts` 的 bench ≥ 100、lamp+bin+hydrant+pole ≥ 300；
2. 与单 JSON 的 `__propsDebug.read().counts` 同一数量级（不是 1:1，允许 0.3×~3×）；
3. 两条路径零 pageerror。
4. **W-034（tree 接进设施层）**：单 JSON 与瓦片的 `tree` 都 >0、比值 ∈ [0.5,2]（T6）；
   其它五类 counts 不下降（对比 W-028 基线，下降 >5% 即 FAIL，防"树把别的挤掉"，T7）。

阈值怎么定的（2026-12-11 实测，futian 6 片，`placeStreetProps` 逐片跑）：
- 瓦片聚合：lamp 1874 / pole 419 / bin 888 / hydrant 315 / bench 219（6 片全加载）；
- 单 JSON：lamp 1826 / pole 387 / bin 842 / hydrant 275 / bench 189。
- 出生 3×3 会加载全部 6 片（futian 只有 6 片），所以 bench≈219、lamp+bin+hydrant+pole≈3496。
- 取 bench ≥ 100、lamp+bin+hydrant+pole ≥ 300：远低于实测值，但足以把"方案 C 的 7/2"
  挡在门外（旧值 bench 2 / lamp 7 会直接 FAIL）。

用法（需 dev 5200）：
    python scripts/verify/verify-tile-props.py --url http://127.0.0.1:5200/
    WORLD_GPU=1 ...   # 可选；默认按 chromium.mjs 走软件渲染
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

# 阈值（实测见文件头；方案 C 的 bench 2 / lamp 7 会被挡在门外）。
BENCH_MIN = 100
OTHERS_MIN = 300  # lamp + bin + hydrant + pole
# 与单 JSON 同一数量级：瓦片 / 单 JSON 的比值落在 [0.3, 3.0]。
RATIO_MIN, RATIO_MAX = 0.3, 3.0

# W-034：tree 接进设施层后的断言。
# - 瓦片与单 JSON 的 tree 都 >0，比值 ∈ [0.5, 2]（同源规则，应接近 1:1）。
TREE_RATIO_MIN, TREE_RATIO_MAX = 0.5, 2.0
# - 其它五类 counts 不下降（防"树把别的挤掉"）：对比 W-028 收尾实测基线，下降 >5% 即 FAIL。
W028_BASELINE = {'lamp': 1814, 'pole': 394, 'bin': 847, 'hydrant': 298, 'bench': 217}
COUNT_DROP_TOLERANCE = 0.95  # 瓦片该类 count 必须 ≥ 基线 × 0.95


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

            # ── 单 JSON 路径（对照，tiles=0）：`__propsDebug` ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_single = []
            page.on('pageerror', lambda e: errors_single.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&tiles=0&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            page.wait_for_timeout(4000)
            single = page.evaluate('window.__propsDebug ? window.__propsDebug.read() : null')
            single_counts = (single or {}).get('counts') or {}
            check('S1 单 JSON 路径 __propsDebug 有设施', bool(single_counts), single_counts)
            check('S2 单 JSON 路径零 pageerror', not errors_single, errors_single[:2])
            page.close()

            # ── 瓦片路径（默认 tiles=1）：`__tilePropsDebug`（W-028 新增聚合） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_tile = []
            page.on('pageerror', lambda e: errors_tile.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 瓦片是流式加载：等出生片都建完、设施聚合非空。
            try:
                page.wait_for_function(
                    "() => { const d = window.__tilePropsDebug && window.__tilePropsDebug.read();"
                    " return d && (d.counts?.lamp || 0) > 0; }", timeout=120000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            tile = page.evaluate('window.__tilePropsDebug ? window.__tilePropsDebug.read() : null')
            tile_counts = (tile or {}).get('counts') or {}
            bench = tile_counts.get('bench', 0)
            others = sum(tile_counts.get(k, 0) for k in ('lamp', 'bin', 'hydrant', 'pole'))
            check('T1 瓦片路径 __tilePropsDebug 有设施', bool(tile_counts), tile_counts)
            check(f'T2 瓦片 bench ≥ {BENCH_MIN}', bench >= BENCH_MIN, bench)
            check(f'T3 瓦片 lamp+bin+hydrant+pole ≥ {OTHERS_MIN}', others >= OTHERS_MIN, others)

            # 与单 JSON 同一数量级（逐种比值落在 [0.3, 3.0]；单 JSON 为 0 的种类跳过）。
            ratios = {}
            same_order = True
            for kind in ('lamp', 'pole', 'bin', 'hydrant', 'bench'):
                s = single_counts.get(kind, 0)
                t = tile_counts.get(kind, 0)
                if s <= 0:
                    continue
                ratio = t / s
                ratios[kind] = round(ratio, 2)
                if not (RATIO_MIN <= ratio <= RATIO_MAX):
                    same_order = False
            check(f'T4 瓦片 vs 单 JSON 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                  same_order and bool(ratios), ratios)
            check('T5 瓦片路径零 pageerror', not errors_tile, errors_tile[:2])

            # ── W-034：tree 接进设施层 ──
            single_tree = single_counts.get('tree', 0)
            tile_tree = tile_counts.get('tree', 0)
            tree_ratio = round(tile_tree / single_tree, 2) if single_tree > 0 else None
            check('T6a 单 JSON tree > 0', single_tree > 0, single_tree)
            check('T6b 瓦片 tree > 0', tile_tree > 0, tile_tree)
            check(f'T6c 瓦片/单 JSON tree 比值 ∈ [{TREE_RATIO_MIN},{TREE_RATIO_MAX}]',
                  tree_ratio is not None and TREE_RATIO_MIN <= tree_ratio <= TREE_RATIO_MAX,
                  tree_ratio)

            # T7：其它五类 counts 不下降（对比 W-028 基线，防"树把别的挤掉"）。
            drops = {}
            no_drop = True
            for kind, base in W028_BASELINE.items():
                got = tile_counts.get(kind, 0)
                floor = base * COUNT_DROP_TOLERANCE
                drops[kind] = {'got': got, 'base': base, 'floor': round(floor, 1)}
                if got < floor:
                    no_drop = False
            check('T7 其它五类 counts 不下降（≥ W-028 基线 × 0.95，防树挤掉）', no_drop, drops)

            print(f'INFO 单 JSON counts: {single_counts}', flush=True)
            print(f'INFO 瓦片 counts: {tile_counts}', flush=True)
            print(f'INFO W-034 tree: 单 JSON={single_tree} 瓦片={tile_tree} 比值={tree_ratio}', flush=True)
            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
