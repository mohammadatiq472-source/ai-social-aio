"""用户第 7 条验收：人物移动时是否真的在播骨骼行走动画（而不是滑行）。

判据来自页面（`__worldDebug.heroAnim()`，main.ts 里新加的钩子）：
1. avatar !== 'placeholder'（化身加载成功，不是胶囊）；
2. 静止时 state === 'idle'；
3. 按住 W 前进时 state ∈ {'walk','run'}（骨骼动画在播）；
4. 位移速度 > 0.5 m/s（确实在动，不是原地播动画）。

用法：python scripts/verify/verify-hero-anim.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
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


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f"{args.url}?scene={args.scene}", wait_until='networkidle', timeout=90000)
    ready_deadline = time.monotonic() + 60
    for expression in (
        'typeof window.__worldDebug?.heroAnim === "function"',
        'window.__worldDebug.heroAnim().avatar !== "placeholder"',
        'typeof window.__interactDebug === "object"',
    ):
        remaining_ms = max(1, int((ready_deadline - time.monotonic()) * 1000))
        page.wait_for_function(expression, timeout=remaining_ms)

    idle = page.evaluate('__worldDebug.heroAnim()')
    check('化身已加载（不是占位胶囊）', idle['avatar'] != 'placeholder', idle)
    check('静止时播 idle', idle['state'] == 'idle', idle)

    # 软渲染下帧率会在 0.3–5fps 抖：单次采样可能正好落在"物理步之间"（speed=0、state=idle），
    # 而位移一直在推进。所以按住 W 至少 1.2s，并采到 walk/run 与 speed > 0.5 后再松键验证 idle。
    # A/B 对照（f93b0f4 与本轮改动）抖动模式一致，不是动画/合并回归。
    before = page.evaluate('__interactDebug.read().heroPos')
    page.keyboard.down('w')
    samples = []
    motion_started = time.monotonic()
    motion_deadline = motion_started + 20
    while time.monotonic() < motion_deadline:
        page.wait_for_timeout(200)
        samples.append(page.evaluate('__worldDebug.heroAnim()'))
        movement_observed = (any(sample['state'] in ('walk', 'run') for sample in samples)
                             and max(sample['speed'] for sample in samples) > 0.5)
        if len(samples) >= 6 and time.monotonic() - motion_started >= 1.2 and movement_observed:
            break
    after = page.evaluate('__interactDebug.read().heroPos')
    page.keyboard.up('w')
    stopped = page.evaluate('__worldDebug.heroAnim()')
    stop_deadline = time.monotonic() + 15
    while stopped['state'] != 'idle' and time.monotonic() < stop_deadline:
        page.wait_for_timeout(200)
        stopped = page.evaluate('__worldDebug.heroAnim()')

    states = [s['state'] for s in samples]
    speed = max(s['speed'] for s in samples)
    distance = ((after[0] - before[0]) ** 2 + (after[2] - before[2]) ** 2) ** 0.5
    moving_sample = next((sample for sample in samples if sample['state'] in ('walk', 'run')), samples[-1])
    check('前进时播 walk/run（骨骼动画）', any(s in ('walk', 'run') for s in states),
          {'states': states, 'sample': moving_sample})
    check('位移速度 >0.5 m/s', speed > 0.5, {'speed': speed, 'distance': round(distance, 2)})
    check('松键后回到 idle', stopped['state'] == 'idle', stopped)
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(1 for r in results if r), 'total': len(results)}, ensure_ascii=False))
