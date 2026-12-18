"""福田第一个可进入室内（T-051）：平安金融中心大堂。

验收：
 1. 福田数据里有 1 个 interior（buildingId=平安金融中心）；
 2. 从出生点传送到门口 6m 外，真实按 W 走进门 → interior.active，heroPos 落入口袋房间 y≈-600；
 3. 室内房间三角 ≤3000；
 4. 再走回门口 → active=false、state=outside、heroPos 回到城市；
 5. 门口 / 大堂两张截图，零 pageerror。

用法：python scripts/verify/verify-futian-interior.py [--url http://127.0.0.1:5200/]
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
OUT = ROOT / 'tmp' / 'agents' / 'T-051'
OUT.mkdir(parents=True, exist_ok=True)
OUT76 = ROOT / 'tmp' / 'agents' / 'T-076'
OUT76.mkdir(parents=True, exist_ok=True)
OUT77 = ROOT / 'tmp' / 'agents' / 'T-077'
OUT77.mkdir(parents=True, exist_ok=True)
data = json.loads((ROOT / 'world' / 'assets' / 'city' / 'futian.json').read_text(encoding='utf-8'))
interior = data['interiors'][0]
portal = interior['portal']
coco = next(item for item in data['interiors']
            if item['buildingId'] == 'globfp:2265:92254:0')
coco_portal = coco['portal']
civic = next(item for item in data['interiors']
             if item['buildingId'] == 'globfp:2265:100315:0')
civic_portal = civic['portal']
yaw = portal['yaw']
# data.ts 口径：yaw 0=+x，π=-x；门外的 6m 点沿法向外移。
outside = [portal['center'][0] + math.cos(yaw) * 6.2, portal['center'][1] + math.sin(yaw) * 6.2]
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


def aim(page, target):
    hero = page.evaluate('__interactDebug.read().heroPos')
    page.evaluate('(yaw) => __worldDebug.setYaw(yaw)',
                  math.atan2(-(target[0] - hero[0]), -(target[1] - hero[2])))


def walk_until(page, predicate, target, timeout_ms=10000):
    started = 0
    page.keyboard.down('w')
    while started < timeout_ms:
        page.wait_for_timeout(200)
        started += 200
        aim(page, target)
        try:
            if page.evaluate(predicate):
                page.keyboard.up('w')
                return True
        except Exception:
            pass
    page.keyboard.up('w')
    return False


def calibrate_forward(page):
    """进室内后实测 W 的世界方向：室内相机 lookAt 不保证和 main 的 yaw 同向。"""
    for _ in range(3):
        before = page.evaluate('__interactDebug.read().heroPos')
        page.keyboard.down('w')
        page.wait_for_timeout(300)
        page.keyboard.up('w')
        page.wait_for_timeout(150)
        after = page.evaluate('__interactDebug.read().heroPos')
        dx, dz = after[0] - before[0], after[2] - before[2]
        length = math.hypot(dx, dz)
        if length > 0.1:
            return (dx / length, dz / length)
    return (0.0, -1.0)


def walk_world(page, target, forward=(0.0, -1.0), tolerance=1.2, timeout_ms=8000, stop_on_exit=False):
    """按实测 forward 映射 W/A/S/D，逐 150ms 反馈剩余位移；比固定时长抗碰撞/抖动。"""
    fx, fz = forward
    rx, rz = -fz, fx
    held = set()
    started = 0
    try:
        while started < timeout_ms:
            if stop_on_exit and page.evaluate('__worldDebug.read().interior?.active === false'):
                return True
            hero = page.evaluate('__interactDebug.read().heroPos')
            dx = target[0] - hero[0]
            dz = target[1] - hero[2]
            if math.hypot(dx, dz) <= tolerance:
                return True
            along = dx * fx + dz * fz
            side = dx * rx + dz * rz
            want = set()
            if along > 0.2: want.add('w')
            elif along < -0.2: want.add('s')
            if side > 0.2: want.add('d')
            elif side < -0.2: want.add('a')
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
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    count = page.evaluate('__worldDebug.read().interior?.count ?? -1')
    check(f'福田 runtime interior.count == {len(data["interiors"])}', count == len(data['interiors']), {'count': count})

    state_before = page.evaluate('__worldDebug.read().interior')
    page.evaluate('([x, z]) => __cityTeleport(x, z)', outside)
    page.wait_for_timeout(1200)
    hero = page.evaluate('__interactDebug.read().heroPos')
    check('传送到门口 6m 外（还没进去）',
          state_before.get('active') is not True
          and math.hypot(hero[0] - outside[0], hero[2] - outside[1]) < 8,
          {'hero': [round(v, 1) for v in hero], 'outside': [round(v, 1) for v in outside],
           'state': state_before})
    page.screenshot(path=str(OUT / 'door.png'))

    aim(page, portal['center'])
    entered = walk_until(page, '__worldDebug.read().interior?.active === true', portal['center'], 9000)
    inside = page.evaluate('__worldDebug.read().interior')
    check('真实按 W 走进门，interior.active === true', entered and inside.get('active') is True,
          {'active': inside})
    # 进入有 1 秒淡入/传送：等状态落到 inside 再量 y，否则读到的是 entering 的城市坐标。
    wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
    page.wait_for_timeout(1000)
    inside = page.evaluate('__worldDebug.read().interior')
    hero_inside = page.evaluate('__interactDebug.read().heroPos')
    check('进入后 heroPos.y < -500（口袋房间 y≈-600）', hero_inside[1] < -500,
          {'y': round(hero_inside[1], 2), 'state': inside.get('state')})

    meshes = page.evaluate('__worldDebug.read().scene.meshes')
    room = [mesh for mesh in meshes if 'interior-room' in mesh['name']]
    triangles = sum(mesh['triangles'] for mesh in room)
    check('室内房间三角 ≤3000', 0 < triangles <= 3000,
          {'triangles': triangles, 'meshes': [mesh['name'] for mesh in room]})
    page.screenshot(path=str(OUT / 'lobby.png'))

    # 走回门口：室内相机 lookAt 与 main 的 yaw 不一定同向，先实测 W 的世界方向，
    # 再按 forward/right 映射按键；绕前台/柱走南 → 西 → 东 → 北。
    forward = calibrate_forward(page)
    origin_x, origin_z = portal['center']
    for waypoint in (
        [origin_x + 12, origin_z + 29.5],
        [origin_x + 1.2, origin_z + 29.5],
        [origin_x + 4.5, origin_z + 29.5],
        [origin_x + 4.5, origin_z + 32.5],
    ):
        if page.evaluate('__worldDebug.read().interior?.active !== true'):
            break
        walk_world(page, waypoint, forward=forward, tolerance=1.2, timeout_ms=9000)
    exit_target = [origin_x + 0.8, origin_z + 32.5]
    left = walk_world(page, exit_target, forward=forward, tolerance=0.6, timeout_ms=14000, stop_on_exit=True)
    try:
        page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
    except Exception:
        pass
    # 退出落点就在门口 2m，此时不要再按键：再走会被“进入半径”吸回去。
    page.wait_for_timeout(800)
    after = page.evaluate('__worldDebug.read().interior')
    hero_after = page.evaluate('__interactDebug.read().heroPos')
    check('走回门口后回到城市（active=false / state=outside）',
          left and after.get('active') is not True and after.get('state') == 'outside'
          and hero_after[1] > -100,
          {'state': after, 'hero': [round(v, 1) for v in hero_after]})

    # ── T-076：COCO Park 进 / 出 ──
    coco_out = [coco_portal['center'][0] + math.cos(coco_portal['yaw']) * 8.0,
                coco_portal['center'][1] + math.sin(coco_portal['yaw']) * 8.0]
    page.evaluate('([x, z]) => __cityTeleport(x, z)', coco_out)
    page.wait_for_timeout(1500)
    check('COCO Park 门口（还没进去）',
          page.evaluate('__worldDebug.read().interior?.active') is not True,
          page.evaluate('__worldDebug.read().interior'))
    page.evaluate('__worldDebug.setYaw(Math.PI / 2)')
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT76 / 'door.png'))
    aim(page, coco_portal['center'])
    page.keyboard.down('w')
    coco_entered = False
    for _ in range(50):
        page.wait_for_timeout(200)
        if page.evaluate('__worldDebug.read().interior?.active === true'):
            coco_entered = True
            break
    page.keyboard.up('w')
    wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
    page.wait_for_timeout(1000)
    coco_inside = page.evaluate('__worldDebug.read().interior')
    coco_hero = page.evaluate('__interactDebug.read().heroPos')
    check('COCO Park 真实进门', coco_entered and coco_inside.get('state') == 'inside'
          and coco_hero[1] < -500,
          {'state': coco_inside.get('state'), 'hero': [round(v, 1) for v in coco_hero]})
    page.screenshot(path=str(OUT76 / 'room.png'))

    coco_forward = calibrate_forward(page)
    coco_x, coco_z = coco_portal['center']
    # lobby 的柱子堵住 z=9 的直线（列中心 z=8/10，半径 0.85）；先绕到南侧 z=16，
    # 让 exitArmed 成立，再回东侧出口地垫。
    coco_arm1 = walk_world(page, [coco_x + 11.5, coco_z + 16.0], forward=coco_forward,
                           tolerance=0.7, timeout_ms=9000)
    coco_arm2 = walk_world(page, [coco_x + 9.3, coco_z + 16.0], forward=coco_forward,
                           tolerance=0.7, timeout_ms=9000)
    coco_left = walk_world(page, [coco_x + 9.3, coco_z + 9.0], forward=coco_forward,
                           tolerance=0.5, timeout_ms=12000, stop_on_exit=True)
    try:
        page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
    except Exception:
        pass
    page.wait_for_timeout(700)
    coco_after = page.evaluate('__worldDebug.read().interior')
    coco_after_hero = page.evaluate('__interactDebug.read().heroPos')
    check('COCO Park 走出门回到街面',
          coco_arm1 and coco_arm2 and coco_left and coco_after.get('active') is not True
          and coco_after.get('state') == 'outside' and coco_after_hero[1] > -100,
          {'state': coco_after, 'hero': [round(v, 1) for v in coco_after_hero]})


    # ── T-077：市民中心大厅进 / 出 ──
    civic_out = [civic_portal['center'][0] + math.cos(civic_portal['yaw']) * 6.2,
                 civic_portal['center'][1] + math.sin(civic_portal['yaw']) * 6.2]
    page.evaluate('([x, z]) => __cityTeleport(x, z)', civic_out)
    page.wait_for_timeout(1500)
    check('市民中心门口（还没进去）',
          page.evaluate('__worldDebug.read().interior?.active') is not True,
          page.evaluate('__worldDebug.read().interior'))
    page.evaluate('__worldDebug.setYaw(Math.PI)')
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT77 / 'door.png'))
    # T-077 复检（2026-11-30）：正交取景里门洞发光框正压角色，看不出"这是入口"。
    # 这里**只加一张 3/4 取景图**（yaw −0.35，仅截图、不改机制、不改 door.png），
    # 让门洞落在画面侧边、同时带出两侧柜台与屋顶结构；断言口径完全不动。
    page.evaluate('__worldDebug.setYaw(Math.PI - 0.35)')
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT77 / 'door-3q.png'))
    page.evaluate('__worldDebug.setYaw(Math.PI)')
    page.wait_for_timeout(300)
    aim(page, civic_portal['center'])
    page.keyboard.down('w')
    civic_entered = False
    for _ in range(50):
        page.wait_for_timeout(200)
        if page.evaluate('__worldDebug.read().interior?.active === true'):
            civic_entered = True
            break
    page.keyboard.up('w')
    wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
    page.wait_for_timeout(1000)
    civic_inside = page.evaluate('__worldDebug.read().interior')
    civic_hero = page.evaluate('__interactDebug.read().heroPos')
    check('市民中心真实进门', civic_entered and civic_inside.get('state') == 'inside'
          and civic_hero[1] < -500,
          {'state': civic_inside.get('state'), 'hero': [round(v, 1) for v in civic_hero]})
    page.screenshot(path=str(OUT77 / 'room.png'))

    civic_forward = calibrate_forward(page)
    civic_x, civic_z = civic_portal['center']
    # 出口地垫与 spawn 重叠在房间局部 [14,1.5]；直线南下会在 z≈8.4 被沙发挡住。
    # 先走到房间深处武装出口，再沿东侧绕过前台/沙发，最后向西踩上地垫。
    civic_arm = walk_world(page, [civic_x + 14.0, civic_z + 20.0], forward=civic_forward,
                           tolerance=0.8, timeout_ms=12000)
    civic_east = walk_world(page, [civic_x + 23.0, civic_z + 20.0], forward=civic_forward,
                            tolerance=0.8, timeout_ms=12000)
    civic_south = walk_world(page, [civic_x + 23.0, civic_z + 2.0], forward=civic_forward,
                             tolerance=0.8, timeout_ms=14000)
    civic_left = walk_world(page, [civic_x + 14.0, civic_z + 2.0], forward=civic_forward,
                            tolerance=0.6, timeout_ms=14000, stop_on_exit=True)
    try:
        page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
    except Exception:
        pass
    page.wait_for_timeout(700)
    civic_after = page.evaluate('__worldDebug.read().interior')
    civic_after_hero = page.evaluate('__interactDebug.read().heroPos')
    check('市民中心走出门回到大屋顶下街面',
          civic_arm and civic_east and civic_south and civic_left
          and civic_after.get('active') is not True
          and civic_after.get('state') == 'outside' and civic_after_hero[1] > -100,
          {'state': civic_after, 'hero': [round(v, 1) for v in civic_after_hero],
           'waypoints': [civic_arm, civic_east, civic_south, civic_left]})

    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
raise SystemExit(0 if sum(results) == len(results) else 1)
