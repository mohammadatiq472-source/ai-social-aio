"""控制中心（手机桌面右上角下拉）验收（2026-11-25，T-009）。

判据：
 1. 桌面点右上角把手 `.cc-grab` → 控制中心打开（`.cc[data-on=true]`，`__phoneDebug.read().controlCenter`）；
 2. 「当前位置」卡片 `.cc-where` 文字非空；`__cityTeleport` 挪到另一个地标旁再打开 → 文字变成新地标；
 3. 点空白处（`elementFromPoint` 扫到 `.cc` 本身的像素）收起；再开按 Esc 收起；
 4. 四个开关各点两次：`aria-pressed` 与 `__phoneDebug.read().settings.route|prompts` / `dnd` 一致；
 5. 夜景开关：开 → `documentElement.dataset.hudTheme === 'dark'`，关 → `light`；
 6. 字号滑块 1 → `:root[data-hud-text=large]`，0 → `normal`；
 7. 控制中心打开时与 `#aio-onboarding` / `#aio-follow`（在场的）矩形不相交；
 8. 日/夜截图；结束删除 `localStorage['aio.hud.v1']`；零 pageerror。

用法：python scripts/verify/verify-control-center.py [--url http://127.0.0.1:5200/]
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
OUT = ROOT / 'tmp' / 'agents' / 'T-009'
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def read(page):
    return page.evaluate('__phoneDebug.read()')


def wait_js(page, expr, timeout_ms=150000, step_ms=300):
    """稀疏采样地等一个页面条件。

    不用 `page.wait_for_function`：它按 rAF 连帧求值，而这个脚本要读的表达式会调
    `__phoneDebug.read()` / `__interactDebug.read()` 这类返回大对象的接口；在多代理
    共用一台慢机器时（shader 编译同时进行），连帧读取把物理初始化拖慢到 hero 位置
    变成 NaN（实测 boot 卡在 avatar 阶段 6s）。250–300ms 一次足够可靠。
    """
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


def open_phone_home(page):
    """开手机 → Enter 解锁 → 桌面（已开就补解锁）。"""
    page.evaluate('__phoneDebug.open()')
    page.wait_for_timeout(700)
    if page.evaluate('__phoneDebug.read().view') != 'home':
        page.keyboard.press('Enter')
        page.wait_for_timeout(700)


def open_cc(page):
    page.click('#aio-phone .cc-grab')
    page.wait_for_timeout(500)


def pressed(page, key):
    return page.evaluate(
        f"document.querySelector('#aio-phone .tile[data-toggle={key}]')?.getAttribute('aria-pressed')")


def tile(page, key):
    page.click(f'#aio-phone .cc .tile[data-toggle={key}]')
    page.wait_for_timeout(350)


def cc_on(page):
    return page.evaluate("document.querySelector('#aio-phone .cc')?.dataset.on === 'true'")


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
                     ' && typeof window.__onboardingDebug === "object"'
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
    hero0 = page.evaluate('__interactDebug.read().heroPos')

    # 1. 打开控制中心
    open_phone_home(page)
    open_cc(page)
    st = read(page)
    check('桌面点右上角把手 → 控制中心打开', st['controlCenter'] is True and cc_on(page),
          {'controlCenter': st['controlCenter'], 'dataOn': cc_on(page), 'view': st['view']})

    # 2. 当前位置卡片：有字；换地方后字变了
    where_a = page.evaluate("document.querySelector('#aio-phone .cc-where')?.textContent ?? ''")
    check('「当前位置」卡片文字非空（不是占位 —）', bool(where_a.strip()) and where_a.strip() != '—',
          {'Where': where_a, 'hero': hero0})
    page.screenshot(path=str(OUT / 'day.png'))

    # 3. 点空白处收起：扫一个 elementFromPoint 正好是 .cc 自己的像素（真空白）
    blank = page.evaluate("""() => {
      const cc = document.querySelector('#aio-phone .cc');
      if (!cc) return null;
      const r = cc.getBoundingClientRect();
      for (let gy = 6; gy < r.height - 6; gy += 12) {
        for (let gx = 6; gx < r.width - 6; gx += 12) {
          const x = r.left + gx, y = r.top + gy;
          if (document.elementFromPoint(x, y) === cc) return { x, y };
        }
      }
      return null;
    }""")
    if blank:
        page.mouse.click(blank['x'], blank['y'])
    page.wait_for_timeout(500)
    check('点空白处 → 控制中心收起（手机还在）', blank is not None and cc_on(page) is False
          and read(page)['controlCenter'] is False and read(page)['open'] is True,
          {'blank': blank, 'dataOn': cc_on(page), 'phoneOpen': read(page)['open']})

    # 4. 传送到另一个地标旁再打开 → 文字变化
    # (-535.5, -167.0) 是「投资大厦」旁边 19m 的街道点（nav/futian.json 的 road 顶点）：
    # 直接传地标中心会落在建筑里，teleportHero 会拒绝（返回 false）。
    # 物理还没就绪时主角位置可能是 NaN，所以重试直到落点有限且成功。
    teleported, hero_after = False, None
    for _ in range(10):
        try:
            teleported = bool(page.evaluate('__cityTeleport(-535.5, -167.0)'))
        except Exception:
            teleported = False
        page.wait_for_timeout(700)
        hero_after = page.evaluate('window.__interactDebug?.read?.().heroPos ?? null')
        finite = (hero_after is not None and math.isfinite(hero_after[0]) and math.isfinite(hero_after[2]))
        if teleported and finite:
            break
    open_cc(page)
    where_b = page.evaluate("document.querySelector('#aio-phone .cc-where')?.textContent ?? ''")
    check('传送后重开：卡片写出新地标（不再是原来那个）',
          teleported and where_b.strip() != where_a.strip() and '投资大厦' in where_b,
          {'before': where_a, 'after': where_b, 'teleported': teleported, 'hero': hero_after})

    # 5. Esc 收起
    page.keyboard.press('Escape')
    page.wait_for_timeout(500)
    check('Esc → 控制中心收起', cc_on(page) is False and read(page)['controlCenter'] is False,
          {'dataOn': cc_on(page), 'controlCenter': read(page)['controlCenter']})

    # 6. 四个开关各点两次，aria-pressed 与状态一致
    open_cc(page)
    page.wait_for_timeout(200)
    pairs = []
    for key in ('route', 'prompts', 'dnd'):
        states = []
        for _ in range(2):
            tile(page, key)
            st = read(page)
            value = st['dnd'] if key == 'dnd' else st['settings'][key] != 'off'
            states.append({'pressed': pressed(page, key), 'value': value})
        flipped = states[0]['pressed'] != states[1]['pressed']
        consistent = all((s['pressed'] == 'true') == s['value'] for s in states)
        pairs.append({'key': key, 'states': states, 'flipped': flipped, 'consistent': consistent})
    check('导航线/交互提示/勿扰：各点两次来回切且与状态一致',
          all(x['flipped'] and x['consistent'] for x in pairs), pairs)

    # 7. 夜景：开 → dark；关 → light
    before_theme = page.evaluate("document.documentElement.dataset.hudTheme ?? null")
    tile(page, 'night')
    page.wait_for_timeout(1100)
    dark = page.evaluate("document.documentElement.dataset.hudTheme ?? null")
    pressed_night = pressed(page, 'night')
    page.screenshot(path=str(OUT / 'night.png'))
    tile(page, 'night')
    page.wait_for_timeout(1100)
    light = page.evaluate("document.documentElement.dataset.hudTheme ?? null")
    check('夜景开关：开 → dark（aria-pressed=true），关 → light',
          dark == 'dark' and pressed_night == 'true' and light == 'light',
          {'before': before_theme, 'on': dark, 'pressed': pressed_night, 'off': light})

    # 8. 字号滑块 0↔1 与 :root[data-hud-text] 一致
    def set_slider(v):
        page.evaluate("""(v) => {
          const r = document.querySelector('#aio-phone .cc input[type=range]');
          r.value = v; r.dispatchEvent(new Event('input', { bubbles: true }));
        }""", v)
        page.wait_for_timeout(250)
        return page.evaluate("({ text: document.documentElement.dataset.hudText ?? null, size: __phoneDebug.read().settings.textSize })")

    big = set_slider('1')
    small = set_slider('0')
    check('字号滑块：1 → large，0 → normal（与设置一致）',
          big['text'] == 'large' and big['size'] == 'large' and small['text'] == 'normal' and small['size'] == 'normal',
          {'1': big, '0': small})

    # 9. 与引导卡片不相交（手机开着时引导挪到左上 18px，仍在场）
    page.evaluate('__onboardingDebug.restart()')
    page.wait_for_timeout(700)
    overlap = page.evaluate("""() => {
      const cc = document.querySelector('#aio-phone .cc')?.getBoundingClientRect();
      const ob = document.querySelector('#aio-onboarding');
      const obr = ob && ob.dataset.on === 'true' ? ob.getBoundingClientRect() : null;
      if (!cc || !obr) return { cc: !!cc, onboarding: !!obr };
      const hit = !(cc.right <= obr.left || cc.left >= obr.right || cc.bottom <= obr.top || cc.top >= obr.bottom);
      return { cc: true, onboarding: true, hit,
               ccRect: [cc.left, cc.top, cc.right, cc.bottom], obRect: [obr.left, obr.top, obr.right, obr.bottom] };
    }""")
    ob_ok = overlap['onboarding'] is False or overlap.get('hit') is False
    check('控制中心与 #aio-onboarding 矩形不相交（在场时）', cc_on(page) and ob_ok, overlap)
    page.evaluate('__onboardingDebug.finish()')
    page.wait_for_timeout(400)

    # 10. 与导航跟随条不相交（手机开着时它按 blocked() 隐藏，隐藏即不算在场）
    follow = page.evaluate("""() => {
      const f = document.querySelector('#aio-follow');
      if (!f) return { present: false };
      if (f.dataset.on !== 'true') return { present: true, shown: false };
      const a = f.getBoundingClientRect();
      const cc = document.querySelector('#aio-phone .cc')?.getBoundingClientRect();
      const hit = cc ? !(a.right <= cc.left || a.left >= cc.right || a.bottom <= cc.top || a.top >= cc.bottom) : false;
      return { present: true, shown: true, hit };
    }""")
    check('控制中心与 #aio-follow 矩形不相交（在场时）',
          follow['present'] is False or follow.get('shown') is False or follow.get('hit') is False, follow)

    # 收尾：关手机、清设置缓存
    page.evaluate('__phoneDebug.close()')
    page.wait_for_timeout(500)
    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    check('结束已还原（手机关闭、设置缓存清掉）',
          read(page)['open'] is False and page.evaluate("localStorage.getItem('aio.hud.v1')") is None)

    check('零 pageerror', len(errors) == 0, errors[:3])
    browser.close()

passed = sum(results)
total = len(results)
print(json.dumps({'passed': passed, 'total': total}), flush=True)
raise SystemExit(0 if passed == total else 1)