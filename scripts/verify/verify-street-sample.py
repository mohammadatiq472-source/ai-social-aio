"""B 风格街道样板验收（T-018，2026-11-25）。

对象：福田样板（Lead 在 runtime 接的设施层 / 标线 / 停车）。

判据：
 1. `__propsDebug.read().counts` 五种（lamp/pole/bin/hydrant/bench）落在 T-022 重定区间内；tree/parked 在本层为 0；
 2. 设施层 drawCalls ≤ 12、三角 ≤ 250k；整场景 `__worldDebug.read()` drawCalls ≤ 600、三角 ≤ 12M；
 3. `__propsDebug.sample(50)` 抽 50 个实例，逐个物理射线贴地：地面高度与 0 差 < 0.3m（不悬空、不埋地）；
 4. 福田出生点静止 5 秒，`__worldDebug.read().fps` 中位数 ≥ 30（headless d3d11）；
 5. 日 / 黄昏 / 夜三张截图（固定机位 __worldDebug.flyTo），落 `tmp/agents/T-018/`；
 6. `__markingsDebug.read()` 存在且三角 < 120k；
 7. 零 pageerror。

接线前（调试口不存在）：脚本打印 SKIP 行说明原因并退出 0，不报错。

用法：python scripts/verify/verify-street-sample.py [--url http://127.0.0.1:5200/]
"""

import argparse
import json
import statistics
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
OUT = ROOT / 'tmp' / 'agents' / 'T-018'
OUT.mkdir(parents=True, exist_ok=True)

results = []

# T-022（Lead 重定）的期望区间；tree / parked 不在设施层里，恒为 0。
EXPECTED = {
    'lamp': (1400, 2100),
    'pole': (250, 450),
    'bin': (600, 1000),
    'hydrant': (200, 320),
    'bench': (80, 300),
}
PROP_DRAW_CALLS_MAX = 12
PROP_TRIANGLES_MAX = 250_000
WORLD_DRAW_CALLS_MAX = 600
WORLD_TRIANGLES_MAX = 12_000_000
SAMPLE_N = 50
GROUND_TOLERANCE = 0.3
FPS_MIN = 30


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def skip(name, why):
    print(f'SKIP {name}: {why}', flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
    """稀疏采样等待（别用 wait_for_function 连帧读大对象，会拖慢物理初始化）。"""
    elapsed = 0
    while elapsed < timeout_ms:
        try:
            if page.evaluate(expr):
                return True
        except Exception:
            pass
        page.wait_for_timeout(step_ms)
        elapsed += step_ms
    return False


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=day&style=b&debug=1', wait_until='load', timeout=120000)

    world_ready = wait_js(page, 'typeof window.__worldDebug === "object"'
                               ' && typeof window.__cityFlyTo === "function"')
    wired = world_ready and wait_js(
        page, 'typeof window.__propsDebug === "object" && typeof window.__markingsDebug === "object"',
        timeout_ms=90000)
    if not wired:
        skip('设施层 / 标线调试口', '__propsDebug / __markingsDebug 不存在（需要 ?style=b 且 T-016/T-017 已接线）')
        skip('数量 / 预算 / 贴地 / 帧率 / 三时段截图', '依赖上面的调试口')
        print(json.dumps({'passed': 0, 'total': 0}), flush=True)
        browser.close()
        raise SystemExit(0)

    page.wait_for_timeout(800)

    # 1. 数量
    props = page.evaluate('__propsDebug.read()')
    bad = {kind: count for kind, (lo, hi) in EXPECTED.items()
           for count in [props['counts'].get(kind, -1)] if not (lo <= count <= hi)}
    zero_ok = props['counts'].get('tree', 0) == 0 and props['counts'].get('parked', 0) == 0
    check('五种设施数量落在 T-022 区间（tree/parked 本层为 0）', not bad and zero_ok,
          {'counts': props['counts'], 'outOfRange': bad})

    # 2. 预算
    check('设施层 drawCalls ≤ 12 且三角 ≤ 250k',
          props['drawCalls'] <= PROP_DRAW_CALLS_MAX and props['triangles'] <= PROP_TRIANGLES_MAX,
          {'drawCalls': props['drawCalls'], 'triangles': props['triangles'], 'visible': props.get('visible')})

    world = page.evaluate('__worldDebug.read()')
    check('整场景 drawCalls ≤ 600 且三角 ≤ 12M',
          world['drawCalls'] <= WORLD_DRAW_CALLS_MAX and world['triangles'] <= WORLD_TRIANGLES_MAX,
          {'drawCalls': world['drawCalls'], 'triangles': world['triangles']})

    # 3. 抽 50 个实例贴地
    samples = page.evaluate(f'__propsDebug.sample({SAMPLE_N})')
    ground = page.evaluate("""(pts) => pts.map(({ x, z }) => {
      const d = window.__worldDebug.raycast([x, 6, z], [x, -1, z]);
      return d === null ? null : Math.round((6 - d) * 1000) / 1000;
    })""", samples)
    bad_ground = [{'sample': s, 'groundY': g} for s, g in zip(samples, ground)
                  if g is None or abs(g) > GROUND_TOLERANCE]
    check(f'抽 {SAMPLE_N} 个实例贴地（|地面高| < {GROUND_TOLERANCE}m）',
          len(samples) >= min(SAMPLE_N, 1) and not bad_ground,
          {'n': len(samples), 'sampleOfKinds': sorted({s["kind"] for s in samples}),
           'groundRange': [min((g for g in ground if g is not None), default=None),
                           max((g for g in ground if g is not None), default=None)],
           'bad': bad_ground[:5]})

    # 4. 帧率：静止 5 秒，fps 中位数
    fps_values = []
    for _ in range(20):
        fps_values.append(page.evaluate('__worldDebug.read().fps'))
        page.wait_for_timeout(250)
    median = statistics.median(fps_values)
    check(f'出生点静止 5 秒 fps 中位数 ≥ {FPS_MIN}', median >= FPS_MIN,
          {'median': median, 'min': min(fps_values), 'max': max(fps_values)})

    # 5. 三时段截图（固定机位；先进鸟瞰、藏起调试面板）
    page.evaluate("""(() => {
      const panel = document.querySelector('#city-info');
      if (panel) panel.dataset.collapsed = 'false';
      const button = [...document.querySelectorAll('#city-info button')]
        .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
      if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
                              '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    })()""")
    page.wait_for_function('document.querySelector("#city-info button[aria-pressed]")?.getAttribute("aria-pressed") === "true"',
                           timeout=60000)
    pose = {'x': -150, 'y': 40, 'z': 520, 'yaw': 2.7, 'pitch': -0.2}
    shots = {}
    for key, name in (('day', 'story-day.jpg'), ('dusk', 'story-dusk.jpg'), ('night', 'story-night.jpg')):
        page.evaluate('(k) => __worldDebug.setTimeImmediate(k)', key)
        page.evaluate('(pose) => __worldDebug.flyTo(pose)', pose)
        page.wait_for_timeout(1300)
        path = OUT / name
        page.screenshot(path=str(path), type='jpeg', quality=90)
        shots[key] = path.stat().st_size
    check('日/黄昏/夜三张截图已产出（>20KB）', all(size > 20_000 for size in shots.values()), shots)

    # 6. 标线
    marks = page.evaluate('__markingsDebug.read()')
    check('标线三角 < 120k 且中线/斑马线非空',
          marks['triangles'] < 120_000 and marks['counts']['center'] > 0 and marks['counts']['crossing'] > 0, marks)

    # 7. 零 pageerror
    check('零 pageerror', len(errors) == 0, errors[:3])

    browser.close()

passed = sum(results)
total = len(results)
print(json.dumps({'passed': passed, 'total': total}), flush=True)
raise SystemExit(0 if passed == total else 1)