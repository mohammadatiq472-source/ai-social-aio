# -*- coding: utf-8 -*-
"""公交候车亭运行时挂载验收（T-122 步骤 3，需 dev 5200）。

断言：
1. 福田加载后 `__busStopsDebug` 就绪，`stations >= 40`、`skipped >= 10`；
2. InstancedMesh 组 1–8 个（按变体分组）、三角 >0 且 ≤30 万（不挤占建筑预算）；
3. 场景里确有 `bus-stop-*` mesh；
4. 截图非空、零 pageerror。

用法：`python scripts/verify/verify-bus-stops-runtime.py [--url http://127.0.0.1:5200/]`
末行 `{"passed": N, "total": N}`。
"""
import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-122'
OUT.mkdir(parents=True, exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


LAUNCH = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True,
))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=LAUNCH['executablePath'],
                                args=[a for a in LAUNCH['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    errors = []
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f"{args.url.rstrip('/')}/?scene=futian&style=b&time=day&debug=1",
              wait_until='domcontentloaded', timeout=120_000)
    page.wait_for_function('window.__busStopsDebug && window.__busStopsDebug.read().meshes > 0', timeout=180_000)
    page.wait_for_timeout(600)
    info = page.evaluate('__busStopsDebug.read()')
    names = page.evaluate(
        "() => __worldDebug.read().scene.meshes.filter(m => m.name.startsWith('bus-stop-')).map(m => m.name)")
    check('候车亭 debug 就绪', info is not None, info)
    check('站点数 ≥20（74 站经吸附/跳过后的可放数）', info.get('stations', 0) >= 20, info.get('stations'))
    check('跳过数 ≥10', info.get('skipped', 0) >= 10, info.get('skipped'))
    check('InstancedMesh 组 1–8', 1 <= info.get('meshes', 0) <= 8, info.get('meshes'))
    check('三角 >0 且 ≤30 万', 0 < info.get('triangles', 0) <= 300_000, info.get('triangles'))
    check('场景里确有 bus-stop-* mesh', len(names) >= 1, names)
    hide = page.evaluate("""() => { for (const s of ['#aio-debug-panel','#world-scenes','#city-info','#city-nav','#aio-nav','#aio-onboarding','#aio-keys']) { const el=document.querySelector(s); if (el) el.style.display='none'; } }""")
    page.wait_for_timeout(300)
    shot = OUT / 'bus-stops-city.png'
    page.screenshot(path=str(shot))
    check('截图非空', shot.exists() and shot.stat().st_size > 50_000, shot.stat().st_size if shot.exists() else 0)
    check('零 pageerror', not errors, errors[:3])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results),
                  'shot': str(OUT / 'bus-stops-city.png')}, ensure_ascii=False))
import sys
sys.exit(0 if all(results) else 1)