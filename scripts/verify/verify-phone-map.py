"""游戏内 iPhone + 地图 App + AIO 嵌入 验收（v3.6）。

判据全部来自页面（`__phoneDebug` / `__navDebug` / DOM）：
1. 桌面档挂载 #aio-phone（初始隐藏），地图数据与雷达共用（roads > 100）；
2. V 打开 → 锁屏（开机动画）；点锁屏 → 桌面；桌面只有「地图」「AIO」两个图标；
3. 点地图图标 → map 视图（从图标放大），画布有尺寸；状态栏切浅色（data-light=true）；
4. 点地图设航点 → 沿路路线（点数 >2、长度 > 直线）+ 同步雷达 + 卡片显示驾车时间；
5. 地图静止不重画（mapDraw.draws 不增长）；拖动地图不误设航点；缩放按钮改变比例；homebar 回桌面；Esc 逐级（map→home→locked→收起）；
6. AIO：点图标后要么 iframe 指向 /aio/（后端在），要么回退卡「暂时连不上 AIO」（后端没起；不出现开发命令）；
   两种都算通过——这个环境不一定跑着 8787；
7. 手机打开时按 W 角色不动；
8. 宝安（有 CityHud）不挂手机；mobile 不挂；零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-phone-map.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import math
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scenes', default='futian,nanshan')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def state(page):
    return page.evaluate('__phoneDebug.read()')


def drag(page, x1, y1, x2, y2, steps=10):
    page.mouse.move(x1, y1)
    page.mouse.down()
    page.mouse.move(x2, y2, steps=steps)
    page.mouse.up()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    for scene in [s.strip() for s in args.scenes.split(',') if s.strip()]:
        print(f'\n[{scene}]')
        page = browser.new_page(viewport={'width': 1280, 'height': 900})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(f'{args.url}?scene={scene}', wait_until='networkidle', timeout=120000)
        page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                               timeout=90000)
        page.wait_for_timeout(600)

        initial = state(page)
        check(f'{scene}: 手机挂载且隐藏', page.evaluate("!!document.querySelector('#aio-phone')") and initial['open'] is False,
              {'map': initial['map'], 'apps': initial['apps']})
        # 旧 → 新：T-129 用户定第 4 个 App（外卖），原期望 3 个 App
        check(f'{scene}: 桌面 4 个 App（地图/AIO/设置/外卖）', initial['apps'] == ['map', 'aio', 'settings', 'delivery'], initial['apps'])

        page.keyboard.press('v')
        page.wait_for_timeout(150)
        booted = page.evaluate("document.querySelector('#aio-phone').dataset.boot")
        page.wait_for_timeout(850)
        locked = state(page)
        check(f'{scene}: V 打开进入锁屏（开机动画）', locked['open'] and locked['view'] == 'locked' and booted == 'true',
              {'view': locked['view'], 'boot': booted})

        # 上滑解锁（第二轮 Apple 化）：在锁屏上从下往上拖 120px。
        lock_box = page.evaluate("(() => { const r = document.querySelector('#aio-phone .lock').getBoundingClientRect();"
                                 " return { x: r.x, y: r.y, w: r.width, h: r.height }; })()")
        drag(page, lock_box['x'] + lock_box['w'] / 2, lock_box['y'] + lock_box['h'] * 0.7,
             lock_box['x'] + lock_box['w'] / 2, lock_box['y'] + lock_box['h'] * 0.3)
        page.wait_for_timeout(500)
        home = state(page)
        icons = page.evaluate("document.querySelectorAll('#aio-phone .apps .app-icon').length")
        labels = page.evaluate("[...document.querySelectorAll('#aio-phone .apps .app-icon span:last-child')]"
                               ".map(n => n.textContent)")
        # 旧 → 新：T-129 用户定第 4 个 App（外卖），原期望 icons == 3 与 3 个标签
        check(f'{scene}: 上滑解锁到桌面，四个图标', home['view'] == 'home' and icons == 4 and labels == ['地图', 'AIO', '设置', '外卖'],
              {'icons': icons, 'labels': labels, 'view': home['view']})

        # 控制中心：从桌面顶部右侧下拉 80px；Esc 收起。
        screen = page.evaluate("(() => { const r = document.querySelector('#aio-phone .screen').getBoundingClientRect();"
                               " return { x: r.x, y: r.y, w: r.width, h: r.height }; })()")
        drag(page, screen['x'] + screen['w'] - 60, screen['y'] + 80,
             screen['x'] + screen['w'] - 60, screen['y'] + 210)
        page.wait_for_timeout(400)
        cc_open = state(page)['controlCenter']
        toggles = page.evaluate("document.querySelectorAll('#aio-phone .cc .tile').length")
        check(f'{scene}: 下拉控制中心（4 个开关）', cc_open and toggles == 4, {'controlCenter': cc_open, 'tiles': toggles})
        page.keyboard.press('Escape')
        page.wait_for_timeout(250)
        check(f'{scene}: Esc 收起控制中心', state(page)['controlCenter'] is False)

        page.evaluate("() => document.querySelector('#aio-phone [data-app=map]').click()")
        page.wait_for_timeout(600)
        map_view = state(page)
        rect = page.evaluate("(() => { const r = document.querySelector('#aio-phone .mapwrap canvas').getBoundingClientRect();"
                             " return { x: r.x, y: r.y, w: r.width, h: r.height }; })()")
        light = page.evaluate("document.querySelector('#aio-phone').dataset.light")
        check(f'{scene}: 地图 App 打开并切浅色状态栏',
              map_view['view'] == 'map' and rect['w'] > 200 and light == 'true',
              {'rect': rect, 'light': light})

        hero = page.evaluate('__interactDebug.read().heroPos')
        page.mouse.click(rect['x'] + rect['w'] * 0.78, rect['y'] + rect['h'] * 0.3)
        page.wait_for_timeout(700)
        after_click = state(page)
        waypoint = after_click['waypoint']
        route = after_click['route']
        straight = math.hypot(waypoint['x'] - hero[0], waypoint['z'] - hero[2]) if waypoint else 0
        check(f'{scene}: 点地图设航点', bool(waypoint), waypoint)
        check(f'{scene}: 路线沿道路（点数 >2 且长度 > 直线）',
              bool(route) and route['points'] > 2 and route['length'] > straight + 5,
              {'route': route, 'straight': round(straight, 1)})
        radar = page.evaluate('__navDebug.read()')
        check(f'{scene}: 航点同步到雷达',
              bool(radar['waypoint']) and abs(radar['waypoint']['x'] - waypoint['x']) < 1)
        card = page.evaluate("document.querySelector('#aio-phone .mapcard')?.textContent ?? ''")
        check(f'{scene}: 卡片显示驾车时间与距离', '驾车' in card and ('km' in card or 'm' in card), card)

        # 点卡片展开：出现三种出行方式 + 开始按钮；切到公交后路线颜色/文案更新。
        page.evaluate("() => document.querySelector('#aio-phone .mapcard').click()")
        page.wait_for_timeout(300)
        expanded = state(page)['sheet']
        modes = page.evaluate("document.querySelectorAll('#aio-phone .mapcard .mode').length")
        check(f'{scene}: 卡片展开（3 种出行方式）', expanded and modes == 3, {'sheet': expanded, 'modes': modes})
        page.evaluate("() => document.querySelector('#aio-phone .mapcard .mode[data-mode=transit]').click()")
        page.wait_for_timeout(250)
        after_mode = state(page)
        transit_card = page.evaluate("document.querySelector('#aio-phone .mapcard')?.textContent ?? ''")
        check(f'{scene}: 切换公交出行方式', after_mode['routeMode'] == 'transit' and '公交' in transit_card,
              {'mode': after_mode['routeMode'], 'card': transit_card[:60]})

        # P0-2：静止时不重画（玩家/航点/视口都没变），有变化时照常重画。
        draws0 = state(page)['mapDraw']['draws']
        page.wait_for_timeout(1500)
        draws1 = state(page)['mapDraw']['draws']
        page.evaluate("() => document.querySelectorAll('#aio-phone .mapctl button')[2].click()")
        page.wait_for_timeout(250)
        draws2 = state(page)['mapDraw']['draws']
        check(f'{scene}: 地图静止 1.5s 不重画，操作后重画', draws1 == draws0 and draws2 > draws1,
              {'idle': draws1 - draws0, 'afterLocate': draws2 - draws1})

        before_drag = state(page)['waypoint']
        page.mouse.move(rect['x'] + rect['w'] * 0.5, rect['y'] + rect['h'] * 0.5)
        page.mouse.down()
        page.mouse.move(rect['x'] + rect['w'] * 0.35, rect['y'] + rect['h'] * 0.62, steps=10)
        page.mouse.up()
        page.wait_for_timeout(300)
        after_drag = state(page)['waypoint']
        check(f'{scene}: 拖动地图不误设航点',
              bool(after_drag and before_drag) and abs(after_drag['x'] - before_drag['x']) < 0.5)

        before_scale = state(page)['scale']
        page.evaluate("() => document.querySelectorAll('#aio-phone .mapctl button')[0].click()")
        page.wait_for_timeout(250)
        after_scale = state(page)['scale']
        check(f'{scene}: 缩放按钮改变比例', after_scale > before_scale * 1.1,
              {'before': round(before_scale, 3), 'after': round(after_scale, 3)})

        # homebar 上滑 = 关闭 App（回缩动画）。
        bar = page.evaluate("(() => { const r = document.querySelector('#aio-phone .homebar').getBoundingClientRect();"
                            " return { x: r.x, y: r.y, w: r.width, h: r.height }; })()")
        drag(page, bar['x'] + bar['w'] / 2, bar['y'] + 2, bar['x'] + bar['w'] / 2, bar['y'] - 60)
        page.wait_for_timeout(800)
        check(f'{scene}: homebar 上滑回桌面', state(page)['view'] == 'home')
        page.keyboard.press('Escape')
        page.wait_for_timeout(400)
        check(f'{scene}: Esc 桌面 → 锁屏', state(page)['view'] == 'locked')
        page.keyboard.press('Escape')
        page.wait_for_timeout(450)
        check(f'{scene}: Esc 锁屏 → 收起手机', state(page)['open'] is False)

        # AIO：真客户端 iframe 或回退卡，二选一都算通过（本机不一定跑着 8787）。
        page.keyboard.press('v')
        page.wait_for_timeout(800)
        page.evaluate("() => document.querySelector('#aio-phone .lock').click()")
        page.wait_for_timeout(400)
        page.evaluate("() => document.querySelector('#aio-phone [data-app=aio]').click()")
        deadline = time.time() + 10
        aio = state(page)['aio']
        while aio['state'] in ('idle', 'loading') and time.time() < deadline:
            page.wait_for_timeout(400)
            aio = state(page)['aio']
        if aio['state'] == 'fallback':
            text = page.evaluate("document.querySelector('#aio-phone .aioload')?.textContent ?? ''")
            check(f'{scene}: AIO 后端未起时给回退卡', '连不上 AIO' in text and 'npm' not in text, {'aio': aio})
        else:
            frame_src = page.evaluate("document.querySelector('#aio-phone .aiowrap iframe')?.getAttribute('src') ?? ''")
            check(f'{scene}: AIO 嵌真客户端（同源 /aio/）',
                  aio['state'] == 'ready' and '/aio/' in frame_src, {'aio': aio, 'src': frame_src})

        page.evaluate("() => document.querySelector('#aio-phone .homebar').click()")
        page.wait_for_timeout(300)
        page.evaluate("() => __phoneDebug.view('home')")
        page.wait_for_timeout(200)
        phone_state = state(page)
        check(f'{scene}: W 测试前手机处于桌面', phone_state['open'] and phone_state['view'] == 'home',
              {'open': phone_state['open'], 'view': phone_state['view']})
        before = page.evaluate('__interactDebug.read().heroPos')
        page.keyboard.down('w')
        page.wait_for_timeout(1200)
        page.keyboard.up('w')
        page.wait_for_timeout(300)
        after = page.evaluate('__interactDebug.read().heroPos')
        moved = math.dist([before[0], before[2]], [after[0], after[2]])
        check(f'{scene}: 手机打开时 W 不移动角色', moved < 0.5, {'moved': round(moved, 2)})
        page.evaluate('__phoneDebug.close()')
        page.wait_for_timeout(200)
        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()

    print('\n[guards]')
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.goto(f'{args.url}?scene=baoan-pilot', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__worldDebug && __worldDebug.read().physicsSteps > 30', timeout=120000)
    page.wait_for_timeout(2000)
    check('baoan-pilot: 有 CityHud 且不挂手机',
          page.evaluate("!!document.querySelector('#ba-hud')") and page.evaluate("!document.querySelector('#aio-phone')"))
    page.close()

    mobile = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True,
                              device_scale_factor=2)
    mobile.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=180000)
    mobile.wait_for_function('window.__worldDebug?.read', timeout=180000)
    mobile.wait_for_timeout(4000)
    check('mobile: 不挂手机', mobile.evaluate("!document.querySelector('#aio-phone')"))
    mobile.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))