"""手机桌面小组件文案验收（2026-11-25，T-010）。

模块：`world/src/city/ui/widgets.ts` 的 `tripText` / `whereText`（纯函数）。

判据：
 1. 纯函数几组输入（页面里直接 import 调）：
    tripText：null → 还没有目的地；<12m → 已到达；正好 12m → 距离；949/950m → m/km 分界；
    whereText：最近地标、半径严格小于 260、无地标 → 街上、半径可传小。
 2. T-036：桌面没有小组件 / Dock 背板，只有一行 3 个 App。
 3. 行程信息挪到地图 App 卡片（航点名 + 距离，与 tripText 同口径）。
 4. 零 pageerror。

用法：python scripts/verify/verify-widgets.py [--url http://127.0.0.1:5200/]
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

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=150000, step_ms=300):
    """稀疏采样地等页面条件（理由见 verify-control-center.py：连帧读大对象会拖慢物理初始化）。"""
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


def widgets(page):
    return page.evaluate("[...document.querySelectorAll('#aio-phone .widget b')].map(n => n.textContent)")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=day', wait_until='load', timeout=120000)
    ready = (
        wait_js(page, 'typeof window.__interactDebug === "object"'
                     ' && typeof window.__cityTeleport === "function"'
                     ' && typeof window.__navDebug === "object"'
                     ' && typeof window.__phoneDebug === "object"')
        and wait_js(page, '(() => { const p = window.__interactDebug.read().heroPos;'
                          ' return Number.isFinite(p[0]) && Number.isFinite(p[2])'
                          ' && Math.hypot(p[0], p[2]) > 50; })()')
        and wait_js(page, '(() => { try { return !!window.__phoneDebug.read().map; }'
                          ' catch (e) { return false; } })()')
    )
    check('世界就绪（物理探针 + 主角落点 + 导航地图）', ready)
    if not ready:
        print(json.dumps({'passed': sum(results), 'total': len(results)}), flush=True)
        browser.close()
        raise SystemExit(1)

    # 1. 纯函数
    pure = page.evaluate("""async () => {
      const m = await import('/src/city/ui/widgets.ts');
      return {
        none: m.tripText(null, { x: 0, z: 0 }),
        arrive: m.tripText({ x: 0, z: 0, label: '平安金融中心' }, { x: 11.9, z: 0 }),
        edge: m.tripText({ x: 0, z: 0, label: '目的地' }, { x: 12, z: 0 }),
        m949: m.tripText({ x: 0, z: 0, label: '远处' }, { x: 949, z: 0 }),
        km950: m.tripText({ x: 0, z: 0, label: '远处' }, { x: 950, z: 0 }),
        whereIn: m.whereText([{ name: 'A', x: 0, z: 0 }], { x: 0, z: 259 }),
        whereEdge: m.whereText([{ name: 'A', x: 0, z: 0 }], { x: 0, z: 260 }),
        whereNone: m.whereText([], { x: 0, z: 0 }),
        whereNear: m.whereText([{ name: '远', x: 0, z: 0 }, { name: '近', x: 100, z: 0 }], { x: 200, z: 0 }),
      };
    }""")
    check('tripText：null / 已到达 / 12m 边界 / 949m→950m 换单位',
          pure['none'] == '还没有目的地' and pure['arrive'] == '已到达 平安金融中心'
          and pure['edge'] == '目的地 · 12 m' and pure['m949'] == '远处 · 949 m'
          and pure['km950'] == '远处 · 0.9 km', pure)
    check('whereText：最近地标 / 半径严格 260 / 无地标→街上 / 取最近',
          pure['whereIn'] == 'A' and pure['whereEdge'] == '街上' and pure['whereNone'] == '街上'
          and pure['whereNear'] == '近', pure)

    # 2. T-036：桌面回到极简——没有小组件与 Dock 背板；行程信息改在地图 App 卡片里。
    hero = page.evaluate('__interactDebug.read().heroPos')
    page.evaluate('__phoneDebug.open()')
    page.wait_for_timeout(700)
    if page.evaluate('__phoneDebug.read().view') != 'home':
        page.keyboard.press('Enter')
        page.wait_for_timeout(700)
    page.evaluate("__navDebug.setWaypoint(%s, %s, '测试终点')" % (hero[0] + 220, hero[2] + 20))
    page.evaluate("__phoneDebug.view('home')")
    page.wait_for_timeout(600)
    absent = page.evaluate('''() => ({
      widgets: document.querySelectorAll('#aio-phone .widgets, #aio-phone .widget').length,
      dockBacking: !!document.querySelector('#aio-phone .apps.dock'),
      apps: [...document.querySelectorAll('#aio-phone .view.home .app-icon')].map(n => n.dataset.app),
    })''')
    check('桌面没有小组件 / Dock 背板，只有一行 3 个 App',
          absent['widgets'] == 0 and absent['dockBacking'] is False
          and absent['apps'] == ['map', 'aio', 'settings'], absent)

    # 3. 同样的信息在地图 App 的卡片里（行程 = 航点 + 距离，文案口径仍是 tripText）。
    page.keyboard.press('KeyM')
    page.wait_for_timeout(600)
    card = page.evaluate('''() => {
      const b = document.querySelector('#aio-phone .mapcard b');
      const meta = document.querySelector('#aio-phone .mapcard .grow span');
      return { title: b?.textContent ?? '', meta: meta?.textContent ?? '' };
    }''')
    expected_trip = page.evaluate('''async () => {
      const m = await import('/src/city/ui/widgets.ts');
      const p = window.__interactDebug.read().heroPos;
      return m.tripText(window.__navDebug.read().waypoint, { x: p[0], z: p[2] });
    }''')
    # 卡片显示「航点名」+「直线距离」；与 tripText 的「名字 · 距离」同一份口径。
    check('地图卡片显示航点与距离（与 tripText 同口径）',
          card['title'] == '测试终点' and ('m' in card['meta'] or 'km' in card['meta'])
          and expected_trip.startswith('测试终点 · '), {'card': card, 'tripText': expected_trip})
    page.keyboard.press('Escape')
    page.wait_for_timeout(400)

    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    check('零 pageerror', len(errors) == 0, errors[:3])
    browser.close()

passed = sum(results)
total = len(results)
print(json.dumps({'passed': passed, 'total': total}), flush=True)
raise SystemExit(0 if passed == total else 1)