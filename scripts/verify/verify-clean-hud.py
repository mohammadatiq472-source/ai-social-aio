"""画面去杂 + 地图/设置移进手机 验收（2026-11-25，用户拍板"都移进手机"）。

判据来自 DOM 计算样式 / `__phoneDebug` / `__navDebug` / `__promptDebug`：
默认画面（无 ?debug=1）
 1. 场景切换、城市导航、说明卡、点楼卡、鸟瞰提示、雷达圆盘、调试面板都不可见；全屏地图/设置浮层不存在；
 2. 带 ?debug=1 时这些开发浮层回来（雷达圆盘可见）；
手机
 3. 机身比例 9:19.5（宽/高 0.45–0.47；旧版 0.48），高度 ≤ 视口 88%；
 4. 桌面 3 个 App：地图 / AIO / 设置；
 5. Tab → 直接打开手机地图（跳过锁屏）；再按 Tab 收起；P → 直接打开设置 App；再按 P 收起；
 6. 地图 App 铺满：状态栏、屏幕底、地图区底色一致；屏幕四角像素与地图纸面同色（不再露出深色壁纸）；
 7. 地图搜索：输入「平安」→ 结果 ≥1 → 点第一条 → 航点 = 该地标；搜索框里打字 W 不移动角色；
 8. 设置 App：「交互提示=关」→ 提示条 enabled=false；「字号=大」→ :root[data-hud-text=large]；刷新后仍在；恢复默认；
 9. 打开手机时主动退出鼠标锁定（模拟锁定 → 按 V → pointerLockElement 为空）；
10. 零 pageerror。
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


DEV = ['#world-scenes', '#city-nav', '#city-info', '#city-info-reopen', '#city-pick', '#fly-hint', '#aio-nav', '#aio-debug-panel']
VISIBLE = """(sels) => Object.fromEntries(sels.map(s => { const e = document.querySelector(s);
  if (!e) return [s, 'absent']; const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
  return [s, cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 ? 'visible' : 'hidden']; }))"""


def ready(page, q=''):
    page.goto(f'{args.url}?scene=futian&time=day{q}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && window.__promptDebug && window.__interactDebug',
                           timeout=120000)
    page.wait_for_timeout(1500)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    ready(page)
    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    ready(page)

    vis = page.evaluate(VISIBLE, DEV)
    overlays = page.evaluate("[!!document.querySelector('#aio-bigmap'), !!document.querySelector('#aio-settings')]")
    check('默认画面：开发浮层全部不可见，旧全屏地图/设置浮层不存在',
          all(v != 'visible' for v in vis.values()) and overlays == [False, False], {'dev': vis, 'bigmap/settings': overlays})

    # 手机比例
    page.keyboard.press('v')
    page.wait_for_timeout(700)
    box = page.locator('#aio-phone .device').bounding_box()
    ratio = box['width'] / box['height']
    check('机身比例 9:19.5（宽/高 0.45–0.47）且高 ≤ 88% 视口', 0.45 <= ratio <= 0.47 and box['height'] <= 860 * 0.88 + 1,
          {'w': round(box['width']), 'h': round(box['height']), 'ratio': round(ratio, 3)})
    page.keyboard.press('Enter')
    page.wait_for_timeout(600)
    apps = page.evaluate("[...document.querySelectorAll('#aio-phone .apps .app-icon')].map(n => n.dataset.app)")
    # 旧 → 新：T-129 用户定第 4 个 App（外卖），原期望 3 个 App
    check('桌面 4 个 App：地图 / AIO / 设置 / 外卖', apps == ['map', 'aio', 'settings', 'delivery'], apps)
    page.keyboard.press('v')
    page.wait_for_timeout(700)

    # Tab → 手机地图；再按 Tab 收起
    page.evaluate('document.body.focus()')
    page.keyboard.press('Tab')
    page.wait_for_timeout(700)
    st = page.evaluate('__phoneDebug.read()')
    check('Tab 直接打开手机地图（跳过锁屏）', st['open'] and st['view'] == 'map', {'open': st['open'], 'view': st['view']})

    # 地图铺满：四角像素与纸面同色
    paper = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--hud-paper').trim()")
    want = tuple(int(paper[i:i + 2], 16) for i in (1, 3, 5))
    sb = page.locator('#aio-phone .screen').bounding_box()
    page.screenshot(path=str(ROOT / 'tmp' / 'clean-map.png'))
    from PIL import Image  # noqa: E402
    img = Image.open(ROOT / 'tmp' / 'clean-map.png').convert('RGB')
    inset = 30
    corners = {
        'statusBar': img.getpixel((int(sb['x'] + inset), int(sb['y'] + 8))),
        'viewportTL': img.getpixel((int(sb['x'] + 6), int(sb['y'] + 64))),
        'viewportTR': img.getpixel((int(sb['x'] + sb['width'] - 6), int(sb['y'] + 64))),
        'bottomLeftEdge': img.getpixel((int(sb['x'] + 4), int(sb['y'] + sb['height'] - 40))),  # 卡片左侧 10px 留白里
    }
    bad = {k: v for k, v in corners.items() if any(abs(a - b) > 18 for a, b in zip(v, want))}
    status_bg = page.evaluate("getComputedStyle(document.querySelector('#aio-phone .status')).backgroundColor")
    check('地图 App 铺满无异色边（四处采样 ≈ 纸面色）', not bad, {'paper': paper, 'status': status_bg, 'off': bad})

    # 搜索
    hero0 = page.evaluate('__interactDebug.read().heroPos')
    page.click('#aio-phone .search')
    page.keyboard.type('平安')
    page.keyboard.press('w')
    page.keyboard.press('a')
    page.wait_for_timeout(300)
    hero1 = page.evaluate('__interactDebug.read().heroPos')
    search = page.evaluate('__phoneDebug.read().search')
    page.fill('#aio-phone .search', '平安')
    page.wait_for_timeout(200)
    search = page.evaluate('__phoneDebug.read().search')
    first = page.evaluate("document.querySelector('#aio-phone .results button b')?.textContent ?? ''")
    page.click('#aio-phone .results button')
    page.wait_for_timeout(400)
    wp = page.evaluate('__navDebug.read().waypoint')
    moved = math.dist([hero0[0], hero0[2]], [hero1[0], hero1[2]])
    check('地图搜索：输入→结果→点选=设航点；打字不移动角色',
          search['results'] >= 1 and wp and wp['label'] == first and moved < 0.2,
          {'results': search['results'], 'first': first, 'waypoint': wp and wp['label'], 'moved': round(moved, 2)})
    page.evaluate('document.activeElement?.blur()')
    page.keyboard.press('Tab')
    page.wait_for_timeout(700)
    check('地图里再按 Tab 收起手机', page.evaluate('__phoneDebug.read().open') is False)

    # P → 设置 App
    page.keyboard.press('p')
    page.wait_for_timeout(700)
    st = page.evaluate('__phoneDebug.read()')
    check('P 直接打开手机设置 App', st['open'] and st['view'] == 'settings', {'view': st['view']})
    page.click("#aio-phone [data-key=prompts][data-value=off]")
    page.click("#aio-phone [data-key=textSize][data-value=large]")
    page.wait_for_timeout(200)
    applied = page.evaluate("({ prompts: __promptDebug.read().enabled, text: document.documentElement.dataset.hudText, values: __phoneDebug.read().settings })")
    check('设置 App 改动立即生效', applied['prompts'] is False and applied['text'] == 'large', applied)
    page.keyboard.press('p')
    page.wait_for_timeout(700)
    check('设置里再按 P 收起', page.evaluate('__phoneDebug.read().open') is False)
    ready(page)
    after = page.evaluate("({ values: __phoneDebug.read().settings, prompts: __promptDebug.read().enabled, text: document.documentElement.dataset.hudText })")
    check('刷新后设置仍在', after['values'] == {'prompts': 'off', 'route': 'on', 'textSize': 'large'} and after['prompts'] is False and after['text'] == 'large', after)
    page.evaluate("__phoneDebug.openApp('settings')")
    page.wait_for_timeout(600)
    page.click('#aio-phone .setreset')
    page.wait_for_timeout(200)
    check('恢复默认', page.evaluate('__phoneDebug.read().settings') == {'prompts': 'on', 'route': 'on', 'textSize': 'normal'}
          and page.evaluate('__promptDebug.read().enabled') is True)
    page.evaluate('__phoneDebug.close()')
    page.wait_for_timeout(600)

    # 鼠标锁定：模拟"已锁定"，按 V 后必须 exitPointerLock
    exited = page.evaluate("""() => { let called = 0; const el = document.querySelector('canvas');
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => (called ? null : el) });
      const orig = document.exitPointerLock; document.exitPointerLock = () => { called++; };
      window.__restoreLock = () => { delete document.pointerLockElement; document.exitPointerLock = orig; };
      return true; }""")
    page.keyboard.press('v')
    page.wait_for_timeout(300)
    lock = page.evaluate("(() => { const r = document.pointerLockElement === null; window.__restoreLock(); return r; })()")
    check('打开手机时主动退出鼠标锁定（不用再按 Win 键找指针）', exited and lock, {'released': lock})
    page.evaluate('__phoneDebug.close()')
    check('零 pageerror', not errors, errors[:2])
    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    page.close()

    # ?debug=1：开发浮层回来
    page = ctx.new_page()
    ready(page, '&debug=1')
    vis = page.evaluate(VISIBLE, ['#world-scenes', '#city-nav', '#aio-nav'])
    check('?debug=1 时开发浮层可见（场景切换/城市导航/雷达）', all(v == 'visible' for v in vis.values()), vis)
    page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
