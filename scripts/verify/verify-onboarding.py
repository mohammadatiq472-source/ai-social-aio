"""开局引导验收（2026-11-25）。用真实按键走完 4 步。

判据：`__onboardingDebug.read()` / DOM
 1. 自动化浏览器默认不弹（不干扰其它验收）；`?onboarding=1` 从第 1 步显示，卡片在顶部居中；
 2. 走动 >3m → 进第 2 步（V）；按 V → 第 3 步（Tab）；Tab 打开地图、点地图设航点 → 第 4 步（P）；
    P 打开设置 → 完成、卡片收起；
 3. 刷新后（无 onboarding=1）不再出现，进度 done=true 已存；
 4. 设置 App「重新播放新手引导」→ 手机收起、引导回到第 1 步；「跳过」→ 收起且 done；
 5. 零 pageerror。
"""

import argparse
import json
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

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def st(page):
    return page.evaluate('__onboardingDebug.read()')


def wait_step(page, want, timeout=6):
    end = time.time() + timeout
    while time.time() < end:
        s = st(page)
        if s['id'] == want or (want is None and s['done']):
            return s
        page.wait_for_timeout(150)
    return st(page)


def ready(page, q=''):
    page.goto(f'{args.url}?scene=futian&time=day{q}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__onboardingDebug && window.__phoneDebug && __phoneDebug.read().map', timeout=120000)
    page.wait_for_timeout(1200)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    ready(page)
    page.evaluate("localStorage.removeItem('aio.onboarding.v1')")
    ready(page)
    check('自动化浏览器默认不弹引导', st(page)['visible'] is False, st(page))

    ready(page, '&onboarding=1')
    s = st(page)
    box = page.locator('#aio-onboarding').bounding_box()
    check('?onboarding=1 从第 1 步（走动）显示在顶部居中',
          s['visible'] and s['id'] == 'move' and box['y'] < 60 and abs(box['x'] + box['width'] / 2 - 640) < 3,
          {'state': s, 'box': {k: round(v) for k, v in box.items()}})

    page.keyboard.down('w')
    page.wait_for_timeout(2200)
    page.keyboard.up('w')
    s = wait_step(page, 'phone')
    check('走动 >3m → 第 2 步（V 拿出手机）', s['id'] == 'phone', s)

    page.keyboard.press('v')
    s = wait_step(page, 'waypoint')
    check('按 V → 第 3 步（Tab 选目的地）', s['id'] == 'waypoint', s)
    page.keyboard.press('v')
    page.wait_for_timeout(600)

    page.keyboard.press('Tab')
    page.wait_for_timeout(700)
    rect = page.locator('#aio-phone .mapwrap canvas').bounding_box()
    page.mouse.click(rect['x'] + rect['width'] * 0.7, rect['y'] + rect['height'] * 0.35)
    s = wait_step(page, 'settings')
    check('Tab 打开地图并点地图设航点 → 第 4 步（P 设置）', s['id'] == 'settings', s)
    page.keyboard.press('Tab')
    page.wait_for_timeout(600)

    page.keyboard.press('p')
    s = wait_step(page, None)
    page.wait_for_timeout(500)
    check('P 打开设置 → 引导完成并收起', s['done'] and st(page)['visible'] is False, st(page))
    page.keyboard.press('p')
    page.wait_for_timeout(500)

    ready(page)
    stored = page.evaluate("localStorage.getItem('aio.onboarding.v1')")
    check('刷新后不再出现、进度已存', st(page)['visible'] is False and json.loads(stored)['done'] is True, stored)

    page.evaluate("__phoneDebug.openApp('settings')")
    page.wait_for_timeout(600)
    page.click('#aio-phone .setreplay')
    page.wait_for_timeout(600)
    s = st(page)
    check('设置里「重新播放新手引导」→ 手机收起、回到第 1 步',
          s['visible'] and s['id'] == 'move' and page.evaluate('__phoneDebug.read().open') is False, s)
    page.click('#aio-onboarding .ob-skip')
    page.wait_for_timeout(400)
    s = st(page)
    check('「跳过」→ 收起且标记完成', s['visible'] is False and s['done'], s)
    page.evaluate("localStorage.removeItem('aio.onboarding.v1')")
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
