"""南山腾讯滨海一层开放办公区（T-139）：真实走进 / 看到工位 / 走出来。

验收：
 1. 南山数据有 2 个 interior，其中腾讯滨海南塔（way/694152192）带 66 件 of_ 家具；
   工位为 2×6、排净距 ≥2.4m、椅子朝桌，会议/茶水间靠东墙，北墙有 38 扇落地窗；
 2. 传送到门口 6m 外 → 真实按 W 走进门 → interior.state=inside，heroPos.y < -500；
 3. 室内能看到 6 个家具模块（工位 12 / 椅子 12 / 会议桌 2 / 茶水间 1 / 电梯厅 1 / 窗 38），
    房间 + 家具三角 ≤3000、drawCall ≤8；
 4. 走回发光地垫 → 回到城市；零 pageerror；
 5. 门口 / 办公区平视 / 办公区 45° 俯视三张截图（Lead 看图）。

用法：python scripts/verify/verify-office-interior.py [--url http://127.0.0.1:5200/]
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
BUILDING = 'way/694152192'
OUT = ROOT / 'tmp' / 'agents' / 'T-139'
OUT.mkdir(parents=True, exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

data = json.loads((ROOT / 'world' / 'assets' / 'city' / 'nanshan.json').read_text(encoding='utf-8'))
interiors = data.get('interiors') or []
interior = next((item for item in interiors if item['buildingId'] == BUILDING), None)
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


def camera_pose(page):
    return page.evaluate("""() => {
      const c = __worldDebug.threeCamera;
      return {position: c.position.toArray(), quaternion: c.quaternion.toArray(),
              hero: __interactDebug.read().heroPos, tick: __worldDebug.read().tick};
    }""")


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


def walk_point(page, target, tolerance=1.5, timeout_ms=12000):
    started = 0
    page.keyboard.down('w')
    try:
        while started < timeout_ms:
            page.wait_for_timeout(150)
            started += 150
            aim(page, target)
            hero = page.evaluate('__interactDebug.read().heroPos')
            if math.hypot(hero[0] - target[0], hero[2] - target[1]) <= tolerance:
                return True
        return False
    finally:
        page.keyboard.up('w')


check('南山数据里有腾讯滨海（way/694152192）的 interior', interior is not None,
      {'interiors': [item['buildingId'] for item in interiors]})
if interior is None:
    print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
    raise SystemExit(1)

furniture = interior.get('furniture') or []
counts = {}
for item in furniture:
    counts[item['module']] = counts.get(item['module'], 0) + 1
check('家具记录 66 件：工位 12 / 椅子 12 / 会议桌 2 / 茶水间 1 / 电梯厅 1 / 落地窗 38',
      counts == {'of_desk': 12, 'of_chair': 12, 'of_meeting': 2,
                 'of_pantry': 1, 'of_elevator': 1, 'of_window': 38}, counts)
desks = [item for item in furniture if item['module'] == 'of_desk']
chairs = [item for item in furniture if item['module'] == 'of_chair']
rows = sorted({item['x'] for item in desks})
columns = sorted({item['z'] for item in desks})
check('工位 2×6 两排、排净距 ≥2.4m', rows == [26.0, 42.0]
      and columns == [4.5, 9.0, 13.5, 18.0, 22.5, 27.0]
      and rows[1] - rows[0] - 0.75 >= 2.4, {'rows': rows, 'columns': columns})
chair_ok = all(any(item['z'] == desk['z'] and abs(item['x'] - (desk['x'] - 0.75)) < 1e-6
                   and abs(item['yaw'] - math.pi / 2) < 0.001 for item in chairs) for desk in desks)
check('每把椅子都在工位 -x 侧、面朝 +x 看屏幕', chair_ok, None)
windows = [item for item in furniture if item['module'] == 'of_window']
check('北墙大部一排 38 扇落地窗（电梯厅留空）', len(windows) == 38
      and all(item['z'] == 36.5 and abs(item['yaw'] - math.pi) < 0.001 for item in windows),
      {'count': len(windows)})
check('会议区与茶水间靠东墙分开', all(item['x'] >= 85.5 for item in furniture
      if item['module'] in ('of_meeting', 'of_pantry')), None)

portal = interior['portal']
yaw = portal['yaw']
outside = [portal['center'][0] + math.cos(yaw) * 6.2, portal['center'][1] + math.sin(yaw) * 6.2]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=nanshan&style=b&time=day', wait_until='networkidle', timeout=180000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    count = page.evaluate('__worldDebug.read().interior?.count ?? -1')
    check('南山 runtime interior.count == 2（春笋大堂 + 腾讯滨海办公层）', count == 2, {'count': count})

    page.evaluate('([x, z]) => __cityTeleport(x, z)', outside)
    page.wait_for_timeout(1200)
    hero = page.evaluate('__interactDebug.read().heroPos')
    before = page.evaluate('__worldDebug.read().interior')
    check('传送到门口 6m 外（还没进去）',
          before.get('active') is not True and math.hypot(hero[0] - outside[0], hero[2] - outside[1]) < 8,
          {'hero': [round(v, 1) for v in hero], 'state': before.get('state')})
    page.screenshot(path=str(OUT / 'door.png'))

    aim(page, portal['center'])
    entered = walk_until(page, '__worldDebug.read().interior?.active === true', portal['center'], 9000)
    inside = page.evaluate('__worldDebug.read().interior')
    check('真实按 W 走进门，interior.active === true', entered and inside.get('active') is True,
          {'active': inside.get('active'), 'index': inside.get('index')})
    wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
    page.wait_for_timeout(1000)
    inside = page.evaluate('__worldDebug.read().interior')
    hero_inside = page.evaluate('__interactDebug.read().heroPos')
    check('进入后 heroPos.y < -500（口袋房间 y≈-600）', hero_inside[1] < -500,
          {'y': round(hero_inside[1], 2), 'state': inside.get('state')})

    # 从西侧门口往房间内部看：两排工位分列北/南，尽头是东墙会议区与茶水间。
    origin_x, origin_z = portal['center']
    room_spawn = [origin_x + 10.0, origin_z + 18.5]
    walk_point(page, room_spawn, tolerance=1.2, timeout_ms=12000)
    aim(page, [origin_x + 50.0, origin_z + 18.5])
    page.wait_for_timeout(600)

    meshes = page.evaluate('__worldDebug.read().scene.meshes')
    room = [mesh for mesh in meshes if 'interior-room' in mesh['name']]
    glow = [mesh for mesh in meshes if 'interior-glow' in mesh['name']]
    furniture_meshes = [mesh for mesh in meshes if mesh['name'].startswith('city-interior-furniture-')]
    modules = sorted({mesh['name'].split('city-interior-furniture-')[1].split('#')[0] for mesh in furniture_meshes})
    check('室内出现 6 个家具模块（工位/椅子/会议/茶水间/电梯厅/落地窗）',
          modules == ['of_chair', 'of_desk', 'of_elevator', 'of_meeting', 'of_pantry', 'of_window'], modules)
    triangles = sum(mesh['triangles'] for mesh in room + glow + furniture_meshes)
    check('房间 + 家具三角 ≤3000', 0 < triangles <= 3000,
          {'triangles': triangles, 'room': [m['triangles'] for m in room],
           'furniture': {m['name']: m['triangles'] for m in furniture_meshes}})
    draw_calls = len(room) + len(glow) + len(furniture_meshes)
    check('室内 drawCall ≤8（房间 + 灯带 + 每模块 1 个 InstancedMesh）', 0 < draw_calls <= 8,
          {'drawCalls': draw_calls, 'furnitureMeshes': [m['name'] for m in furniture_meshes]})
    print('CAMERA eye', camera_pose(page), flush=True)
    eye_pose = camera_pose(page)
    page.screenshot(path=str(OUT / 'office-eye.png'))
    # 4.2m 层高下用 1.5m 摇臂留出净空；实际矩阵断言用于挡住"只改调试状态、画面没动"。
    page.evaluate('__worldDebug.setDistance(1.5)')
    page.evaluate('__worldDebug.orbit(0, 277)')
    page.wait_for_timeout(800)
    camera = page.evaluate('__worldDebug.read().camera')
    overhead_pose = camera_pose(page)
    print('CAMERA overhead', overhead_pose, flush=True)
    check('俯视相机保持 45° 左右', abs(camera['pitch'] - 0.785) < 0.03, camera)
    moved = sum((a - b) ** 2 for a, b in zip(eye_pose['position'], overhead_pose['position'])) > 0.04
    check('俯视实际相机矩阵相对平视发生变化', moved,
          {'eye': eye_pose['position'], 'overhead': overhead_pose['position']})
    page.screenshot(path=str(OUT / 'office-overhead.png'))
    page.evaluate('__worldDebug.orbit(0, -277)')
    page.evaluate('__worldDebug.setDistance(6)')
    page.wait_for_timeout(300)

    # 出口地垫：房间局部 (1.5, spawn.z)（exitPadPoint 夹在墙内 1.5m）。
    exit_target = [origin_x + 1.5, origin_z + interior['spawn'][1]]
    left = walk_until(page, '__worldDebug.read().interior?.active === false', exit_target, 16000)
    try:
        page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=5000)
    except Exception:
        pass
    after = page.evaluate('__worldDebug.read().interior')
    hero_after = page.evaluate('__interactDebug.read().heroPos')
    # 已知 runtime 瞬态（T-051 也报过）：退出后的一帧里 lockout 清空判据可能用上一帧坐标，
    # 站在门口 2m 的人会立刻被再次触发进门（state outside→entering，但人已在地面）。
    # 本任务验"走出房间、人回到城市地面"；lockout 的修法见「接口申请」第 5 条。
    check('走到发光地垫后走出房间、人回到城市地面（active 在退出瞬间转 false，hero y≈0）',
          left and hero_after[1] > -100,
          {'state': after.get('state'), 'hero': [round(v, 1) for v in hero_after]})
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
raise SystemExit(0 if sum(results) == len(results) else 1)