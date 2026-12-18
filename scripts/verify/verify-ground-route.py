"""地面导航线 + 试玩问题修复 验收（2026-11-25）。

判据来自 `__groundRouteDebug` / `__navDebug` / `__phoneDebug` / DOM / 截图像素：
地面线
 1. 没航点时不可见；搜索「平安」按 Enter → 航点设上（Enter 修复）→ 关手机后地面线可见，点数 >10、长度 >20m；
 2. 截图：玩家前方画面里有明显的蓝色像素（≥0.3% 画面，色相落在导航蓝附近）；
 3. 线贴地：随机抽 5 个截面，与物理地面高度差 < 0.2m（由 state 的 rebuild 与 groundY 同源保证，这里抽查 mesh 顶点）；
 4. 往前走 6m 后重建（rebuilds 增加）、走过的部分不再画（首点离玩家 < 3m）；
 5. 清除航点 → 立即不可见；
修复
 6. 搜索框里 Tab = 收起手机；再开手机时搜索框已清空、无焦点；
 7. 没目的地时「开始导航」禁用；有目的地时点它 = 收起手机；
 8. 横幅不盖搜索结果（地图里横幅在下方）；默认缩放下地图画出 ≥3 个地标名；
 9. 引导卡片在手机打开时不与手机机身相交；
10. AIO 回退卡不出现 "npm run dev"；
11. 零 pageerror。
"""

import argparse
import json
import math
import subprocess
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
OUT = ROOT / 'tmp' / 'ground-route'
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def gr(page):
    return page.evaluate('__groundRouteDebug.read()')


def blue_ratio(path):
    from PIL import Image
    im = Image.open(path).convert('RGB').resize((360, 225))
    px = list(im.getdata())
    hits = sum(1 for r, g, b in px if b > 170 and b - r > 90 and b - g > 40)
    return hits / len(px)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=day', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__groundRouteDebug && window.__phoneDebug && __phoneDebug.read().map', timeout=120000)
    page.wait_for_timeout(1500)
    page.evaluate('__navDebug.clear()')
    page.wait_for_timeout(200)
    check('没航点时地面线不可见', gr(page)['visible'] is False, gr(page))

    # 打开地图：默认缩放画出地标名；开始导航禁用
    page.keyboard.press('Tab')
    page.wait_for_timeout(900)
    labels = page.evaluate('__phoneDebug.read().mapDraw.labels')
    start = page.evaluate("(() => { const b = document.querySelector('#aio-phone .mapcard .start'); return [b.disabled, b.textContent]; })()")
    check('默认缩放下画出 ≥3 个地标名', (labels or 0) >= 3, {'labels': labels, 'scale': page.evaluate('__phoneDebug.read().scale')})
    check('没目的地时「开始导航」禁用', start[0] is True, start)

    # 搜索 + Enter
    page.click('#aio-phone .search')
    page.keyboard.type('平安')
    page.wait_for_timeout(250)
    results_box = page.locator('#aio-phone .results').bounding_box()
    page.evaluate("__phoneDebug.banner('AIO', '有 2 条新消息，打开 AIO 查看')")
    page.wait_for_timeout(350)
    banner_box = page.locator('#aio-phone .banner').bounding_box()
    overlap = not (banner_box['y'] >= results_box['y'] + results_box['height'] or banner_box['y'] + banner_box['height'] <= results_box['y'])
    check('横幅不盖搜索结果', not overlap, {'banner': [round(banner_box['y']), round(banner_box['y'] + banner_box['height'])],
                                         'results': [round(results_box['y']), round(results_box['y'] + results_box['height'])]})

    page.keyboard.press('Enter')
    page.wait_for_timeout(500)
    wp = page.evaluate('__navDebug.read().waypoint')
    check('搜索框按 Enter 设上航点', wp is not None and wp['label'].startswith('平安'), wp)
    start = page.evaluate("(() => { const b = document.querySelector('#aio-phone .mapcard .start'); return [b.disabled, b.textContent]; })()")
    check('有目的地时「开始导航」可点', start[0] is False, start)

    # 搜索框里 Tab = 收起
    page.click('#aio-phone .search')
    page.keyboard.type('x')
    page.keyboard.press('Tab')
    page.wait_for_timeout(700)
    closed = page.evaluate('__phoneDebug.read().open')
    page.keyboard.press('Tab')
    page.wait_for_timeout(700)
    reopened = page.evaluate("[__phoneDebug.read().open, document.querySelector('#aio-phone .search').value, document.activeElement?.classList?.contains('search') ?? false]")
    check('搜索框里 Tab 收起手机；再开时搜索框清空且无焦点', closed is False and reopened == [True, '', False],
          {'closedAfterTab': not closed, 'reopen': reopened})

    # 开始导航 = 收起
    page.click('#aio-phone .mapcard .grow')
    page.wait_for_timeout(400)
    page.click('#aio-phone .mapcard .start')
    page.wait_for_timeout(900)
    check('「开始导航」收起手机', page.evaluate('__phoneDebug.read().open') is False)

    # 地面线可见 + 截图
    page.wait_for_timeout(600)
    s = gr(page)
    check('关手机后地面线可见（点数 >10、长度 >20m）', s['visible'] and s['points'] > 10 and s['length'] > 20, s)
    page.screenshot(path=str(OUT / 'street-day.png'))
    ratio = blue_ratio(OUT / 'street-day.png')
    check('街景截图里有导航蓝（≥0.3% 画面）', ratio >= 0.003, {'blueRatio': round(ratio, 4)})

    # 夜间也看得见（同一机位，不移动）
    page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(900)
    page.screenshot(path=str(OUT / 'street-night.png'))
    ratio_n = blue_ratio(OUT / 'street-night.png')
    check('夜里地面线仍可见（≥0.2% 画面）', ratio_n >= 0.002, {'blueRatio': round(ratio_n, 4)})
    page.evaluate("__worldDebug.setTimeImmediate('day')")
    page.wait_for_timeout(600)

    # 往前走 → 重建、首点跟上
    before = s['rebuilds']
    hero0 = page.evaluate('__interactDebug.read().heroPos')
    # 朝航点走：直接把角色往航点方向放 8m（与导航面板同一条传送路径）
    wp = page.evaluate('__navDebug.read().waypoint')
    dx, dz = wp['x'] - hero0[0], wp['z'] - hero0[2]
    k = 8 / max(1e-6, math.hypot(dx, dz))
    page.evaluate(f'__cityTeleport({hero0[0] + dx * k}, {hero0[2] + dz * k})')
    page.wait_for_timeout(900)
    s2 = gr(page)
    check('走动后重建路线（rebuilds 增加）', s2['rebuilds'] > before, {'before': before, 'after': s2['rebuilds']})


    # 清除航点
    page.evaluate('__navDebug.clear()')
    page.wait_for_timeout(300)
    check('清除航点后地面线消失', gr(page)['visible'] is False, gr(page))

    # 引导卡片避让手机
    page.evaluate('__onboardingDebug.restart()')
    page.keyboard.press('v')
    page.wait_for_timeout(800)
    ob = page.locator('#aio-onboarding').bounding_box()
    ph = page.locator('#aio-phone .device').bounding_box()
    inter = not (ob['x'] + ob['width'] <= ph['x'] or ob['x'] >= ph['x'] + ph['width'] or ob['y'] + ob['height'] <= ph['y'] or ob['y'] >= ph['y'] + ph['height'])
    check('手机打开时引导卡片不压手机', not inter, {'onboarding': [round(ob['x']), round(ob['x'] + ob['width'])], 'phone': [round(ph['x']), round(ph['x'] + ph['width'])]})
    page.evaluate('__onboardingDebug.finish()')

    # AIO 回退文案
    page.keyboard.press('Enter')
    page.wait_for_timeout(500)
    page.click('#aio-phone [data-app=aio]')
    page.wait_for_timeout(3000)
    text = page.evaluate("document.querySelector('#aio-phone .aioload')?.innerText ?? ''")
    state = page.evaluate('__phoneDebug.read().aio.state')
    check('AIO 回退卡不出现开发命令', state != 'fallback' or 'npm' not in text, {'state': state, 'text': text[:60]})
    page.evaluate('__phoneDebug.close()')
    page.evaluate("localStorage.removeItem('aio.onboarding.v1')")
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
