# -*- coding: utf-8 -*-
"""T-095 生产包首屏测量（可复跑）：福田冷启动，3 次取中位数。

冷启动的定义：**每次一个新浏览器上下文**（磁盘缓存/内存缓存都是空的），
从 `goto` 起到 `#boot-loading[data-on="false"]`（加载画面退场）为止的墙钟时间。
用系统 Chrome（chromiumLaunchOptions），不打 CDP 限速——目标是本机生产包的真实首屏。

用法（仓库根目录；先 `cd world && npx vite build`，再起 `npx vite preview --port 5300`）：
    python scripts/verify/verify-prod-boot.py
    python scripts/verify/verify-prod-boot.py --url http://127.0.0.1:5300/ --runs 3 --budget 8000
"""
import argparse
import json
import statistics
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5300/')
parser.add_argument('--runs', type=int, default=3)
parser.add_argument('--budget', type=int, default=8000, help='首屏预算（毫秒），任务目标 ≤8000')
parser.add_argument('--scene', default='futian')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def one_run(browser, url):
    context = browser.new_context(viewport={'width': 1280, 'height': 800})
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    started = time.perf_counter()
    page.goto(url, wait_until='domcontentloaded', timeout=180000)
    ready_ms = None
    for _ in range(1200):
        try:
            state = page.evaluate(
                "() => { const b = document.getElementById('boot-loading'); return b ? b.dataset.on : null; }")
            if state == 'false':
                ready_ms = (time.perf_counter() - started) * 1000
                break
        except Exception:
            pass
        page.wait_for_timeout(50)
    # 生产包资源体积（encodedBodySize 之和，按扩展名分组）。
    resources = page.evaluate("""() => performance.getEntriesByType('resource').map(entry => ({
      name: entry.name, bytes: entry.encodedBodySize || entry.transferSize || 0 }))""")
    context.close()
    return {'ready_ms': ready_ms, 'errors': errors, 'resources': resources}


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    runs = []
    for index in range(args.runs):
        result = one_run(browser, f'{args.url.rstrip("/")}/?scene={args.scene}&style=b&time=day&debug=1')
        runs.append(result)
        print(f"run {index + 1}: ready {None if result['ready_ms'] is None else round(result['ready_ms'])} ms"
              f" · pageerrors {len(result['errors'])}", flush=True)
    browser.close()

ready = [run['ready_ms'] for run in runs if run['ready_ms'] is not None]
median = statistics.median(ready) if ready else None
errors = [error for run in runs for error in run['errors']]
resources = max(runs, key=lambda run: len(run['resources']))['resources'] if runs else []
by_group = {}
for entry in resources:
    path = entry['name'].split('?')[0]
    if path.endswith('.js'):
        key = 'js'
    elif path.endswith(('.glb', '.gltf', '.bin')):
        key = 'glb'
    elif path.endswith('.json'):
        key = 'json'
    elif path.endswith(('.png', '.jpg', '.webp', '.ktx2', '.webp')):
        key = 'image'
    else:
        key = 'other'
    by_group[key] = by_group.get(key, 0) + entry['bytes']
check('3 次都完成首屏', len(ready) == args.runs, ready)
check(f'首屏中位数 ≤ {args.budget}ms', median is not None and median <= args.budget,
      None if median is None else round(median))
check('零 pageerror', not errors, errors[:3])
# T-141：同一个 glb 在一次冷启动里只能请求一次（whalegirl 曾被 main 与 agent-avatars 各下一次 2MB）。
glb_counts = {}
for entry in resources:
    path = entry['name'].split('?')[0]
    if path.endswith('.glb') or path.endswith('.gltf'):
        glb_counts[path] = glb_counts.get(path, 0) + 1
check('每个 glb 只请求一次', all(count == 1 for count in glb_counts.values()),
      {path.split('/')[-1]: count for path, count in glb_counts.items()})
print(json.dumps({
    'passed': sum(results), 'total': len(results),
    'runs_ms': [None if value is None else round(value) for value in ready],
    'median_ms': None if median is None else round(median),
    'budget_ms': args.budget,
    'bytes_by_group': {key: round(value / 1024) for key, value in sorted(by_group.items())},
    'glb_requests': {path.split('/')[-1]: count for path, count in glb_counts.items()},
    'largest_resources': sorted(
        [{'name': entry['name'].split('/')[-1].split('?')[0], 'kb': round(entry['bytes'] / 1024)}
         for entry in resources], key=lambda item: -item['kb'])[:8],
}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)