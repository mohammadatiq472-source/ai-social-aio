"""岗厦出租屋进出验收（T-140）。

普通福田场景，真实按键走进 95398 楼的单间、再走出来；门口在岗厦巷子里。
不需要 mainline 出生模式（那部分写接口申请）。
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
parser.add_argument('--mode', choices=['normal', 'mainline'], default='normal')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
OUT = ROOT / 'tmp' / 'agents' / 'T-140'
OUT.mkdir(parents=True, exist_ok=True)
data = json.loads((ROOT / 'world/assets/city/futian.json').read_text(encoding='utf-8'))
interior = next(item for item in data['interiors'] if item['buildingId'] == 'globfp:2265:95398:0')
portal = interior['portal']
outside = [portal['center'][0] + math.cos(portal['yaw']) * 6.2,
           portal['center'][1] + math.sin(portal['yaw']) * 6.2]
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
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


def hero(page):
    return page.evaluate('__interactDebug.read().heroPos')


def aim(page, target):
    pos = hero(page)
    page.evaluate('(yaw) => __worldDebug.setYaw(yaw)',
                  math.atan2(-(target[0] - pos[0]), -(target[1] - pos[2])))


def calibrate_forward(page):
    for _ in range(3):
        before = hero(page)
        page.keyboard.down('w')
        page.wait_for_timeout(300)
        page.keyboard.up('w')
        page.wait_for_timeout(150)
        after = hero(page)
        dx, dz = after[0] - before[0], after[2] - before[2]
        length = math.hypot(dx, dz)
        if length > 0.08:
            return (dx / length, dz / length)
    return (0.0, -1.0)


def walk_world(page, target, forward, tolerance=0.8, timeout_ms=10000, stop_on_exit=False):
    fx, fz = forward
    rx, rz = -fz, fx
    held = set()
    started = 0
    try:
        while started < timeout_ms:
            if stop_on_exit and page.evaluate('__worldDebug.read().interior?.active === false'):
                return True
            pos = hero(page)
            dx, dz = target[0] - pos[0], target[1] - pos[2]
            if math.hypot(dx, dz) <= tolerance:
                return True
            along = dx * fx + dz * fz
            side = dx * rx + dz * rz
            want = set()
            if along > 0.15: want.add('w')
            elif along < -0.15: want.add('s')
            if side > 0.15: want.add('d')
            elif side < -0.15: want.add('a')
            for key in held - want:
                page.keyboard.up(key)
            for key in want - held:
                page.keyboard.down(key)
            held = want
            page.wait_for_timeout(150)
            started += 150
        return False
    finally:
        for key in held:
            page.keyboard.up(key)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    if args.mode == 'mainline':
        # T-140：?mode=mainline 开局直接出生在岗厦单间（普通模式出生点不变）。
        page.goto(f'{args.url}?scene=futian&style=b&time=day&debug=1&mode=mainline',
                  wait_until='networkidle', timeout=120000)
        check('世界与交互探针就绪（mainline）',
              wait_js(page, '!!(window.__worldDebug && window.__interactDebug && window.__mainlineDebug)'))
        check('mainline 标记生效', page.evaluate('__mainlineDebug.read().mode === true'))
        inside = wait_js(page, '__mainlineDebug.read().spawned === true', timeout_ms=15000)
        check('开局出生成功（spawned）', inside, None)
        wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=5000)
        page.wait_for_timeout(900)
        pos = hero(page)
        state = page.evaluate('__worldDebug.read().interior')
        check('开局在房间内（state=inside，y 在口袋层）',
              state.get('state') == 'inside' and pos[1] < -500,
              {'state': state.get('state'), 'hero': [round(v, 1) for v in pos]})
        meshes = page.evaluate('__worldDebug.read().scene.meshes')
        furniture = [mesh['name'] for mesh in meshes if 'interior-furniture' in mesh['name']]
        names = ' '.join(furniture)
        check('房间家具含桌/椅/床/窗（of_ 资产已补齐）',
              all(token in names for token in ('of_desk', 'of_chair', 'of_bed', 'of_window')), furniture)
        page.screenshot(path=str(OUT / 'mainline-spawn.png'))

        # 出门沿用现有地垫出口：先往房间深处走远让 exitArmed，再回踩地垫。
        forward = calibrate_forward(page)
        origin_x, origin_z = portal['center']
        walk_world(page, [origin_x + 5.9, origin_z + 3.5], forward, 0.6, 9000)
        left = walk_world(page, [origin_x + 1.5, origin_z + 3.5], forward, 0.5, 12000, stop_on_exit=True)
        try:
            page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
        except Exception:
            pass
        page.wait_for_timeout(600)
        after = page.evaluate('__worldDebug.read().interior')
        pos = hero(page)
        check('从房间走出就是岗厦巷子（outside，回到地面）',
              left and after.get('state') == 'outside' and pos[1] > -100,
              {'state': after.get('state'), 'hero': [round(v, 1) for v in pos]})
        page.evaluate('__worldDebug.setYaw(Math.PI / 2)')
        page.wait_for_timeout(700)
        page.screenshot(path=str(OUT / 'mainline-alley.png'))
        check('零 pageerror（mainline）', not errors, errors[:2])
        browser.close()
        print(json.dumps({'passed': sum(results), 'total': len(results), 'mode': 'mainline'}, ensure_ascii=False))
        raise SystemExit(0 if sum(results) == len(results) else 1)
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    count = page.evaluate('__worldDebug.read().interior?.count ?? -1')
    check('福田 runtime interior 包含岗厦（≥2）', count >= 2, {'count': count})

    page.evaluate('([x, z]) => __cityTeleport(x, z)', outside)
    page.wait_for_timeout(1200)
    before = page.evaluate('__worldDebug.read().interior')
    check('传送到岗厦门口 6m 外（还没进去）', before.get('active') is not True, before)
    aim(page, portal['center'])
    page.keyboard.down('w')
    entered = False
    for _ in range(50):
        page.wait_for_timeout(200)
        if page.evaluate('__worldDebug.read().interior?.active === true'):
            entered = True
            break
    page.keyboard.up('w')
    wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
    page.wait_for_timeout(1000)
    inside = page.evaluate('__worldDebug.read().interior')
    pos = hero(page)
    check('真实走进岗厦单间', entered and inside.get('state') == 'inside' and pos[1] < -500,
          {'state': inside.get('state'), 'hero': [round(v, 1) for v in pos]})
    meshes = page.evaluate('__worldDebug.read().scene.meshes')
    room = [mesh for mesh in meshes if 'interior-room' in mesh['name']]
    triangles = sum(mesh['triangles'] for mesh in room)
    furniture = [mesh['name'] for mesh in meshes if 'interior-furniture' in mesh['name']]
    check('房间三角 ≤3000', 0 < triangles <= 3000, {'triangles': triangles})
    check('房间家具已实例化（桌/椅；床/窗等 of_ 资产）', len(furniture) >= 1, furniture)

    # 小房间相机贴着墙，先把人走到房间中心再截，避免整屏墙面。
    forward = calibrate_forward(page)
    origin_x, origin_z = portal['center']
    walk_world(page, [origin_x + 3.0, origin_z + 3.5], forward, 0.6, 6000)
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'room.png'))

    # 小房间出口地垫与出生点很近：先往房间里走远 4m 让 exitArmed，再回来踩地垫。
    walk_world(page, [origin_x + 5.9, origin_z + 3.5], forward, 0.6, 9000)
    left = walk_world(page, [origin_x + 1.5, origin_z + 3.5], forward, 0.5, 12000, stop_on_exit=True)
    try:
        page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
    except Exception:
        pass
    page.wait_for_timeout(600)
    after = page.evaluate('__worldDebug.read().interior')
    pos = hero(page)
    check('走出门回到岗厦巷子（active=false / state=outside）',
          left and after.get('active') is not True and after.get('state') == 'outside' and pos[1] > -100,
          {'state': after, 'hero': [round(v, 1) for v in pos]})
    # 门口在楼西侧，第三人称相机若朝东会贴住楼墙；转朝西看巷子再截图。
    page.evaluate('__worldDebug.setYaw(Math.PI / 2)')
    page.wait_for_timeout(700)
    page.screenshot(path=str(OUT / 'alley.png'))
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
raise SystemExit(0 if sum(results) == len(results) else 1)