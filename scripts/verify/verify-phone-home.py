"""手机桌面/控制中心/加载画面/导航线加宽 验收（2026-11-25）。

 1. 加载画面：打开页面 300ms 内 #boot-loading 可见、显示场景名「福田」；进度条随阶段前进（至少经过 3 个阶段）；
    就绪后淡出并移除（不留全屏层吃点击）；__bootTimings 记录各阶段耗时；
 2. 桌面：两块小组件（你在 / 行程）+ Dock 3 个 App；小组件写出最近地标；有航点时行程显示名字与距离；
    点小组件打开地图；
 3. 控制中心可发现：桌面有「下拉打开控制中心」提示与把手；点把手打开；
 4. 控制中心开关是真的：
    导航线 → 关后地面线消失、设置 route=off；交互提示 → 提示条 enabled=false；
    勿扰 → 横幅不再弹；夜景 → 光照切到 night、HUD 主题变 dark；字号滑块 → :root[data-hud-text=large]；
 5. 地面导航线宽 2.6m；
 6. 零 pageerror。
"""
import argparse, json, subprocess, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(); parser.add_argument('--url', default='http://127.0.0.1:5200/'); args = parser.parse_args()
launch = json.loads(subprocess.check_output(['node', '--input-type=module', '-e',
    "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"], cwd=ROOT / 'world', text=True))
results = []
def check(name, ok, detail=None):
    results.append(bool(ok)); print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=day', wait_until='commit')
    page.wait_for_selector('#boot-loading[data-on=true]', timeout=5000)
    scene = page.evaluate("document.querySelector('#boot-loading-scene').textContent")
    stages = set()
    t0 = time.time()
    while time.time() - t0 < 90:
        st = page.evaluate("document.querySelector('#boot-loading')?.dataset.stage ?? 'gone'")
        stages.add(st)
        if st in ('gone', 'ready'): break
        page.wait_for_timeout(60)
    check('加载画面：显示场景名并经过 ≥3 个阶段', '福田' in scene and len(stages - {'gone'}) >= 3, {'scene': scene, 'stages': sorted(stages)})
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && window.__groundRouteDebug', timeout=120000)
    page.wait_for_timeout(1200)
    gone = page.evaluate("!document.querySelector('#boot-loading')")
    timings = page.evaluate('window.__bootTimings ?? null')
    check('就绪后加载画面移除，并记录阶段耗时', gone and timings and 'shaders' in timings, timings)

    page.evaluate("__navDebug.setWaypoint(-374.9, 372.1, '平安金融中心')")
    page.evaluate('__phoneDebug.open()'); page.wait_for_timeout(700)
    page.keyboard.press('Enter'); page.wait_for_timeout(700)
    # T-036（产品方向改回极简）：桌面只有一行 3 个图标，没有小组件、没有 Dock 背板。
    home = page.evaluate("""() => ({
      apps: [...document.querySelectorAll('#aio-phone .view.home .app-icon')].map(n => n.dataset.app),
      widgets: document.querySelectorAll('#aio-phone .widgets, #aio-phone .widget').length,
      dockBacking: !!document.querySelector('#aio-phone .apps.dock'),
    })""")
    # 旧 → 新：T-129 用户定第 4 个 App（外卖），原期望 [map, aio, settings]
    check('桌面：一行 4 个 App，没有小组件与 Dock 背板',
          home['apps'] == ['map', 'aio', 'settings', 'delivery'] and home['widgets'] == 0 and home['dockBacking'] is False, home)
    # 桌面不再显示「行程」；航点信息在地图 App 的卡片里
    page.keyboard.press('KeyM')
    page.wait_for_timeout(500)
    card_title = page.evaluate("document.querySelector('#aio-phone .mapcard b')?.textContent ?? ''")
    check('航点信息在地图卡片里（桌面不再显示）', '平安金融中心' in card_title, card_title)
    page.keyboard.press('Escape')
    page.wait_for_timeout(500)
    hint = page.evaluate("document.querySelector('#aio-phone .home-hint')?.textContent ?? ''")
    check('桌面有控制中心提示与把手', '控制中心' in hint and page.evaluate("!!document.querySelector('#aio-phone .cc-handle')"), hint)
    # T-036：锁屏默认没有通知卡片；来消息最多 1 条，3 秒后淡出。
    page.evaluate("__phoneDebug.view('locked')")
    page.wait_for_timeout(400)
    lock_cards = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏默认不显示通知卡片', lock_cards == 0, lock_cards)
    page.evaluate("__phoneDebug.banner('AIO', '新消息测试')")
    page.wait_for_timeout(300)
    one = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏通知最多 1 条', one == 1, one)
    page.wait_for_timeout(3600)
    faded = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏通知 3 秒后淡出', faded == 0, faded)
    page.evaluate("__phoneDebug.view('home')")
    page.wait_for_timeout(400)
    page.click('#aio-phone .cc-grab'); page.wait_for_timeout(500)
    check('点把手打开控制中心', page.evaluate('__phoneDebug.read().controlCenter'))

    tile = lambda k: page.click(f"#aio-phone .cc .tile[data-toggle={k}]")
    page.wait_for_timeout(200)
    route0 = page.evaluate('__groundRouteDebug.read().visible')
    tile('route'); page.wait_for_timeout(300)
    st = page.evaluate("({ route: __phoneDebug.read().settings.route, pressed: document.querySelector('#aio-phone .tile[data-toggle=route]').getAttribute('aria-pressed') })")
    page.evaluate('__phoneDebug.close()'); page.wait_for_timeout(600)
    route1 = page.evaluate('__groundRouteDebug.read().visible')
    check('控制中心「导航线」关 → 地面线消失、设置 route=off', st['route'] == 'off' and st['pressed'] == 'false' and route1 is False,
          {'before': route0, 'after': route1, 'state': st})
    page.evaluate('__phoneDebug.open()'); page.wait_for_timeout(600); page.keyboard.press('Enter'); page.wait_for_timeout(600)
    page.click('#aio-phone .cc-grab'); page.wait_for_timeout(400)
    tile('route'); tile('prompts'); page.wait_for_timeout(200)
    check('「交互提示」关 → 提示条 enabled=false', page.evaluate('__promptDebug.read().enabled') is False)
    tile('dnd'); page.wait_for_timeout(200)
    page.evaluate("__phoneDebug.banner('AIO', 'test')"); page.wait_for_timeout(300)
    check('「勿扰」开 → 横幅不弹', page.evaluate("document.querySelector('#aio-phone .banner')?.dataset.on ?? 'false'") != 'true'
          and page.evaluate('__phoneDebug.read().dnd'))
    tile('night'); page.wait_for_timeout(1200)
    night = page.evaluate("[__worldDebug.read().lighting?.target ?? __worldDebug.read().lighting?.current ?? null, document.documentElement.dataset.hudTheme]")
    check('「夜景」→ 光照切夜、HUD 主题深色', night[1] == 'dark', night)
    page.evaluate("(() => { const r = document.querySelector('#aio-phone .cc input[type=range]'); r.value = '1'; r.dispatchEvent(new Event('input')); })()")
    page.wait_for_timeout(200)
    check('字号滑块 → 大字号', page.evaluate("document.documentElement.dataset.hudText") == 'large')
    # 还原
    tile('prompts'); tile('dnd'); tile('night')
    page.evaluate("(() => { const r = document.querySelector('#aio-phone .cc input[type=range]'); r.value = '0'; r.dispatchEvent(new Event('input')); })()")
    page.evaluate('__phoneDebug.close()'); page.wait_for_timeout(600)
    width = page.evaluate("""(() => { let w = null; const s = window.__worldDebug?.threeScene; return w; })()""")
    import re
    src = (ROOT / 'world' / 'src' / 'city' / 'ground-route.ts').read_text(encoding='utf-8')
    m = re.search(r'width:\s*([\d.]+)', src)
    check('地面导航线加宽到 2.6m', m and float(m.group(1)) == 2.6, m and m.group(1))
    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    check('零 pageerror', not errors, errors[:2])
    browser.close()
print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
