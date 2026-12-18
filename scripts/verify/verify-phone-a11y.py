"""游戏内 iPhone 可访问性验收（P0-4，2026-11-25）。

判据全部来自页面 DOM / `__phoneDebug`：
1. 根节点 role=dialog + aria-modal；所有可见按钮都有可读名（textContent 或 aria-label）；
2. 只用键盘走完：V 打开 → Enter 解锁 → Tab 到「地图」→ Enter 打开 → Tab 到卡片 → Enter 展开 → Esc 收起；
3. Tab 焦点陷阱：连按 Tab 30 次焦点始终在手机内；Shift+Tab 同样循环；
4. 非活动视图与收起的控制中心是 inert（不会被 Tab 到）；
5. 键盘焦点有可见焦点环（outline 宽度 >0）；
6. 关闭手机后焦点归还到打开前的元素；
7. prefers-reduced-motion：手机内所有元素 transition/animation 时长为 0，切视图仍正常；
8. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-phone-a11y.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scene', default='futian')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


FOCUS = """() => { const a = document.activeElement; if (!a) return null;
  const p = document.querySelector('#aio-phone');
  return { inside: !!p && p.contains(a), tag: a.tagName, cls: a.className || '', label: a.getAttribute('aria-label') || (a.textContent || '').trim().slice(0, 12),
           app: a.dataset ? (a.dataset.app || a.dataset.mode || '') : '' }; }"""


def wait_ready(page):
    page.goto(f'{args.url}?scene={args.scene}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                           timeout=90000)
    page.wait_for_timeout(600)


def tab_until(page, predicate_js, limit=25, shift=False):
    for _ in range(limit):
        page.keyboard.press('Shift+Tab' if shift else 'Tab')
        if page.evaluate(predicate_js):
            return True
    return False


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    wait_ready(page)

    # 打开前放一个"原焦点"，用来测归还
    page.evaluate("""() => { const b = document.createElement('button'); b.id = 'a11y-origin'; b.textContent = 'origin';
      b.style.cssText = 'position:fixed;left:0;top:0;z-index:1'; document.body.append(b); b.focus(); }""")

    page.keyboard.press('v')
    page.wait_for_timeout(1000)
    role = page.evaluate("(() => { const r = document.querySelector('#aio-phone'); return [r.getAttribute('role'), r.getAttribute('aria-modal'), r.getAttribute('aria-label')]; })()")
    check('根节点是模态对话框', role == ['dialog', 'true', '手机'], role)
    focus = page.evaluate(FOCUS)
    check('打开后焦点进入锁屏', focus and focus['inside'] and 'lock' in focus['cls'], focus)

    unnamed = page.evaluate("""() => [...document.querySelectorAll('#aio-phone button, #aio-phone [role=button], #aio-phone input')]
      .filter(n => !n.closest('[inert]'))
      .filter(n => !(n.getAttribute('aria-label') || '').trim() && !(n.textContent || '').trim())
      .map(n => n.className)""")
    check('可见控件都有可读名', unnamed == [], unnamed)

    page.keyboard.press('Enter')
    page.wait_for_timeout(500)
    check('Enter 解锁到桌面', page.evaluate('__phoneDebug.read().view') == 'home')

    inert = page.evaluate("""() => ({ lock: document.querySelector('#aio-phone .lock').inert,
      cc: document.querySelector('#aio-phone .cc').inert,
      map: document.querySelectorAll('#aio-phone .view.appview')[0].inert })""")
    check('非活动视图与收起的控制中心 inert', inert == {'lock': True, 'cc': True, 'map': True}, inert)

    found = tab_until(page, "document.activeElement?.dataset?.app === 'map'")
    check('Tab 能到「地图」图标', found, page.evaluate(FOCUS))
    ring = page.evaluate("""() => { const g = document.activeElement.querySelector('.glyph'); const cs = getComputedStyle(g);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) }; }""")
    check('键盘焦点有可见焦点环', ring['style'] != 'none' and ring['width'] > 0, ring)

    # 焦点陷阱：30 次 Tab / Shift+Tab 都不离开手机
    outside = 0
    for _ in range(30):
        page.keyboard.press('Tab')
        if not page.evaluate(FOCUS)['inside']:
            outside += 1
    for _ in range(30):
        page.keyboard.press('Shift+Tab')
        if not page.evaluate(FOCUS)['inside']:
            outside += 1
    check('Tab / Shift+Tab 60 次焦点都在手机内', outside == 0, {'outside': outside})

    tab_until(page, "document.activeElement?.dataset?.app === 'map'")
    page.keyboard.press('Enter')
    page.wait_for_timeout(700)
    check('Enter 打开地图 App', page.evaluate('__phoneDebug.read().view') == 'map')

    found = tab_until(page, "document.activeElement?.classList?.contains('mapcard')")
    check('Tab 能到路线卡片', found, page.evaluate(FOCUS))
    page.keyboard.press('Enter')
    page.wait_for_timeout(300)
    sheet = page.evaluate("[__phoneDebug.read().sheet, document.querySelector('#aio-phone .mapcard').getAttribute('aria-expanded')]")
    check('Enter 展开卡片且 aria-expanded=true', sheet == [True, 'true'], sheet)

    found = tab_until(page, "document.activeElement?.dataset?.mode === 'walk'")
    page.keyboard.press('Space')
    page.wait_for_timeout(250)
    mode = page.evaluate("[__phoneDebug.read().routeMode, document.querySelector('#aio-phone .mode[data-mode=walk]').getAttribute('aria-pressed')]")
    check('Space 在按钮上按下（步行）且 aria-pressed', found and mode == ['walk', 'true'], mode)

    page.keyboard.press('Escape')
    page.wait_for_timeout(250)
    check('Esc 收起卡片', page.evaluate('__phoneDebug.read().sheet') is False)
    page.keyboard.press('Escape')
    page.wait_for_timeout(500)
    page.keyboard.press('Escape')
    page.wait_for_timeout(500)
    page.keyboard.press('Escape')
    page.wait_for_timeout(600)
    closed = page.evaluate('__phoneDebug.read().open')
    back = page.evaluate("document.activeElement?.id")
    check('Esc 逐级关闭后焦点归还原处', closed is False and back == 'a11y-origin', {'open': closed, 'focus': back})
    check('零 pageerror', not errors, errors[:2])
    page.close()

    # 减少动效
    page = browser.new_page(viewport={'width': 1280, 'height': 900}, reduced_motion='reduce')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    wait_ready(page)
    page.evaluate('__phoneDebug.open()')
    page.evaluate("__phoneDebug.view('home')")
    page.wait_for_timeout(200)
    moving = page.evaluate("""() => [...document.querySelectorAll('#aio-phone, #aio-phone *')].filter(n => {
        const cs = getComputedStyle(n);
        const dur = s => s.split(',').some(v => parseFloat(v) > 0);
        return dur(cs.transitionDuration) || (cs.animationName !== 'none' && dur(cs.animationDuration));
      }).map(n => n.className).slice(0, 5)""")
    check('reduced-motion：手机内没有非零时长的过渡/动画', moving == [], moving)
    page.evaluate("document.querySelector('#aio-phone [data-app=map]').click()")
    page.wait_for_timeout(150)
    device = page.evaluate("getComputedStyle(document.querySelector('#aio-phone .device')).opacity")
    check('reduced-motion：切到地图立即生效', page.evaluate('__phoneDebug.read().view') == 'map' and device == '1',
          {'opacity': device})
    check('reduced-motion：零 pageerror', not errors, errors[:2])
    page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
