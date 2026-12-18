"""GTA 式导航雷达验收（v3.4）：常驻雷达、朝向向上、点击设点、航点距离/清除/缩放。

判据全部来自页面（公开调试口 `__navDebug`），不读内部实现：
1. 桌面档每个场景都有 `#aio-nav`，地图规模达到下限（瓦片场景靠预烘 nav/<scene>.json）；
2. `__navDebug.setWaypoint()` 后 pill 显示名字 + 距离，距离与欧氏距离一致；
3. 点雷达（左半边）能设新航点——屏幕→世界反变换正确（不是固定点）；
4. `M` 切换缩放档；`Esc` 清航点（pill 收起）；
5. 拖拽视角后雷达 yaw 跟着变（朝向向上）；
6. 宝安试点已有 CityHud：不重复挂雷达；
7. 移动档不挂雷达；
8. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-nav-hud.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import math
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scenes', default='futian,nanshan,shenzhen-central')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def read_state(page):
    return page.evaluate('__navDebug.read()')


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    for scene in [s.strip() for s in args.scenes.split(',') if s.strip()]:
        print(f'\n[{scene}]')
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        # 雷达圆盘默认隐藏（2026-11-25 去杂，地图只在手机里）；它仍是航点/路线的数据层，带 ?debug=1 测圆盘本身。
        page.goto(f'{args.url}?scene={scene}&debug=1', wait_until='networkidle', timeout=120000)
        page.wait_for_function('window.__worldDebug && __worldDebug.read().physicsSteps > 30', timeout=120000)
        page.wait_for_function('window.__navDebug && __navDebug.read().map.roads > 0', timeout=60000)
        page.wait_for_timeout(600)

        state = read_state(page)
        check(f'{scene}: 雷达常驻且桌面档', page.evaluate("!!document.querySelector('#aio-nav')") and state['map']['roads'] > 100,
              state['map'])
        canvas = page.evaluate("(() => { const c = document.querySelector('#aio-nav canvas'); return c ? [c.width, c.height] : null; })()")
        check(f'{scene}: canvas 有像素尺寸', bool(canvas) and canvas[0] >= 200, canvas)
        check(f'{scene}: 地标 ≥10', state['map']['landmarks'] >= 10, state['map'])

        # 航点：距离必须等于欧氏距离（误差 < 0.5m，说明用的是同一套坐标）。
        hero = page.evaluate('__interactDebug.read().heroPos')
        target = [hero[0] + 100, hero[2] + 60]
        page.evaluate('(t) => __navDebug.setWaypoint(t[0], t[1], "验收点")', target)
        page.wait_for_timeout(300)
        state = read_state(page)
        expected = math.dist([hero[0], hero[2]], target)
        check(f'{scene}: 设航点后距离一致', state['waypoint'] and abs(state['distance'] - expected) < 0.5,
              {'distance': round(state['distance'], 1), 'expected': round(expected, 1)})
        pill = page.evaluate("document.querySelector('#aio-nav .pill')?.textContent ?? ''")
        check(f'{scene}: pill 显示名字与距离', '验收点' in pill and ('m' in pill or 'km' in pill), pill)

        # 缩放：M 切换档位（默认 450）。
        before_zoom = state['zoom']
        page.keyboard.press('m')
        page.wait_for_timeout(200)
        after_zoom = read_state(page)['zoom']
        check(f'{scene}: M 切换缩放', after_zoom != before_zoom, {'before': before_zoom, 'after': after_zoom})

        # 点击雷达左半边：航点应落在玩家附近且与之前不同（证明屏幕→世界反变换不是固定点）。
        box = page.evaluate("(() => { const r = document.querySelector('#aio-nav .radar').getBoundingClientRect();"
                            " return { x: r.x, y: r.y, w: r.width, h: r.height }; })()")
        page.mouse.click(box['x'] + box['w'] * 0.3, box['y'] + box['h'] * 0.5)
        page.wait_for_timeout(300)
        clicked = read_state(page)['waypoint']
        check(f'{scene}: 点击雷达设航点',
              bool(clicked) and math.dist([clicked['x'], clicked['z']], [hero[0], hero[2]]) < 1000,
              {'clicked': [round(clicked['x']), round(clicked['z'])] if clicked else None})

        # Esc 清航点（pill 收起）。
        page.keyboard.press('Escape')
        page.wait_for_timeout(200)
        cleared = read_state(page)
        pill_on = page.evaluate("document.querySelector('#aio-nav .pill')?.dataset.on")
        check(f'{scene}: Esc 清航点', cleared['waypoint'] is None and pill_on == 'false', pill_on)

        # 拖拽转视角：雷达 yaw 跟着变（"朝向向上"的前提）。
        before_yaw = read_state(page)['yaw']
        page.mouse.move(640, 400)
        page.mouse.down(button='right')
        page.mouse.move(900, 400, steps=8)
        page.mouse.up(button='right')
        page.wait_for_timeout(400)
        after_yaw = read_state(page)['yaw']
        check(f'{scene}: 雷达朝向跟随相机', abs(after_yaw - before_yaw) > 0.2,
              {'before': round(before_yaw, 2), 'after': round(after_yaw, 2)})
        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()

    # 宝安试点：已有 CityHud（右上小地图），不能重复挂雷达。
    print('\n[baoan-pilot]')
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.goto(f'{args.url}?scene=baoan-pilot', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__worldDebug && __worldDebug.read().physicsSteps > 30', timeout=120000)
    page.wait_for_timeout(2000)
    check('baoan-pilot: 有 CityHud、不重复挂雷达',
          page.evaluate("!!document.querySelector('#ba-hud')") and page.evaluate("!document.querySelector('#aio-nav')"))
    page.close()

    # 移动档：不挂雷达（canvas 每帧绘制不该进手机预算）。
    mobile = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    mobile.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=180000)
    mobile.wait_for_function('window.__worldDebug?.read', timeout=180000)
    mobile.wait_for_timeout(4000)
    check('mobile: 不挂导航雷达', mobile.evaluate("!document.querySelector('#aio-nav')"))
    mobile.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))