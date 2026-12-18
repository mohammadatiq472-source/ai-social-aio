"""可骑电单车验收（v1）：上车/加速/转向/刹车/下车/按键隔离/预算。

判据全部来自页面（`__bikeDebug` + DOM），不读内部实现：
1. 出生：车在玩家附近，提示条出现（E 骑上电单车）；
2. 按 E 上车（键盘捕获路径）→ riding=true；
3. 按住 W 1.6s：速度>4m/s，位移>4m；
4. A+W 0.8s：yaw 改变>0.4rad（能转弯，且不原地甩头）；
5. 空格刹车 1s：速度<1；
6. 再按 E 下车：riding=false，玩家在车旁 3.5m 内，提示恢复；
7. 手机打开时按键被拦截：V 开手机后按 E 不上车；
8. drawCall/三角在桌面预算内、零 pageerror。

用法（仓库根目录，dev 5200）：
    python scripts/verify/verify-vehicles.py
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
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/vehicles')
args = parser.parse_args()
args.shots.mkdir(parents=True, exist_ok=True)
# T-035：方向验收图按任务要求单独落盘（W / A+W / D+W / S）。
t035 = ROOT / 'tmp/agents/T-035'
t035.mkdir(parents=True, exist_ok=True)

# 判例 5：方向断言按**玩家在屏幕上看到的方向**。这里把车辆位置和任意世界点
# 用真实相机矩阵投影成屏幕坐标，并读出相机与车的相对关系。
SNAP_JS = """
() => {
  const b = __bikeDebug.read();
  const cam = __worldDebug.threeCamera;
  const out = { yaw: b.yaw, pos: b.position, speed: b.speed, camPos: null, camFwd: null, cameraYaw: null,
    hero: (typeof __interactDebug === 'object' && __interactDebug) ? __interactDebug.read().heroPos : null };
  if (!cam) return out;
  const w = cam.matrixWorld.elements;
  out.camPos = [w[12], w[13], w[14]];
  const fx = -w[8], fz = -w[10], len = Math.hypot(fx, fz) || 1;
  out.camFwd = [fx / len, fz / len];
  // ThirdPersonCamera.getForward() = (-sin yaw, -cos yaw)；反解出相机 yaw。
  out.cameraYaw = Math.atan2(-fx, -fz);
  return out;
}
"""
PROJECT_JS = """
([x, y, z]) => {
  const cam = __worldDebug.threeCamera;
  const e = cam.matrixWorldInverse.elements, p = cam.projectionMatrix.elements;
  const t = [0, 1, 2, 3].map(r => e[r] * x + e[4 + r] * y + e[8 + r] * z + e[12 + r]);
  const c = [0, 1, 2, 3].map(r => p[r] * t[0] + p[4 + r] * t[1] + p[8 + r] * t[2] + p[12 + r] * t[3]);
  return [(c[0] / c[3] + 1) / 2, (c[1] / c[3] + 1) / 2];
}
"""

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def bike(page):
    return page.evaluate('__bikeDebug.read()')


def snap(page):
    try:
        return page.evaluate(SNAP_JS)
    except Exception:
        # 共用工作区里别人保存文件会触发 Vite 热更新，调试口在重载瞬间不存在。
        page.wait_for_function('window.__bikeDebug && __worldDebug.read().physicsSteps > 60', timeout=120000)
        page.wait_for_timeout(500)
        return page.evaluate(SNAP_JS)


def settle_camera(page):
    """等相机弹簧追上（上车/换车后目标点可能瞬移 20m+）。"""
    last = camera_gap(snap(page))
    for _ in range(30):
        page.wait_for_timeout(200)
        gap = camera_gap(snap(page))
        if abs(gap - last) < 0.05:
            return gap
        last = gap
    return last


def project_x(page, point):
    return page.evaluate(PROJECT_JS, point)[0]


def camera_gap(state):
    return math.dist(state['camPos'], state['pos'])


def hero_gap(state):
    """车与角色的水平距离：骑行中角色应被写到车座（≈0），否则镜头跟的是旧位置。"""
    hero = state.get('hero')
    if not hero:
        return None
    return math.dist([state['pos'][0], state['pos'][2]], [hero[0], hero[2]])


def wait_camera_behind(page, max_gap=12.0, timeout_ms=8000):
    """T-127：换车后等镜头真的跟到新车后面。

    `settle_camera` 只看"间距不再变化"；镜头若还停在上一辆车的落点，
    间距会**稳定在上一段距离**（Lead 实测厢式车 38m），于是被误判成"已稳定"。
    所以先等间距落进 `max_gap`，再交给 `settle_camera` 收尾。
    返回 (是否到位, 最后间距)。
    """
    gap = camera_gap(snap(page))
    trace = [round(gap, 2)]
    for _ in range(max(1, timeout_ms // 200)):
        if gap <= max_gap:
            return True, gap
        page.wait_for_timeout(200)
        gap = camera_gap(snap(page))
        trace.append(round(gap, 2))
    print(f'WARN 换车后 {timeout_ms}ms 镜头仍在 {gap:.1f}m（上限 {max_gap}m）：{trace}', flush=True)
    return False, gap


def marker_ahead(state, distance=20.0):
    return [state['pos'][0] + state['camFwd'][0] * distance,
            state['pos'][1] + 2.0,
            state['pos'][2] + state['camFwd'][1] * distance]


def yaw_gap(a, b):
    return abs((a - b + math.pi) % (2 * math.pi) - math.pi)


def direction_checks(page, label, stop_wait=1600):
    """T-035 方向契约：W 远离镜头、A 屏幕左、D 屏幕右、S 速度转负。

    `label` 进入截图文件名（只对电单车落 4 张图）。
    """
    reached, _ = wait_camera_behind(page)
    settle_camera(page)
    rest = snap(page)
    if not reached:
        # 不是"等得不够"：镜头 8s 都没跟到车后，直接给出车与角色位置差便于定位。
        print(f'WARN {label} 相机未到位：heroGap={hero_gap(rest)} cam={[round(v, 1) for v in rest["camPos"]]} '
              f'car={[round(v, 1) for v in rest["pos"]]}', flush=True)
    shot = label != 'ebike'
    page.keyboard.down('w')
    page.wait_for_timeout(900)
    moving = snap(page)
    gap_before, gap_after = camera_gap(rest), camera_gap(moving)
    check(f'{label} W 1s 车远离镜头（距离变大）', gap_after - gap_before > 0.5,
          {'before': round(gap_before, 2), 'after': round(gap_after, 2),
           'heroGap': None if hero_gap(rest) is None else round(hero_gap(rest), 2)})
    if not shot:
        page.screenshot(path=str(t035 / 'ebike-w.jpg'), type='jpeg', quality=90)
    page.keyboard.up('w')
    page.wait_for_timeout(stop_wait)

    stop = snap(page)
    page.keyboard.down('s')
    page.wait_for_timeout(1200)
    reversing = snap(page)
    if not shot:
        page.screenshot(path=str(t035 / 'ebike-s.jpg'), type='jpeg', quality=90)
    page.keyboard.up('s')
    check(f'{label} S 1.2s 速度转负并倒车', reversing['speed'] < -0.5 and camera_gap(reversing) < camera_gap(stop),
          {'speed': reversing['speed'], 'gap': (round(camera_gap(stop), 2), round(camera_gap(reversing), 2))})

    page.keyboard.down('w')
    page.wait_for_timeout(450)
    before_turn = snap(page)
    marker = marker_ahead(before_turn)
    turn_x = project_x(page, marker)
    page.keyboard.down('a')
    page.wait_for_timeout(250)
    after_a = snap(page)
    left_x = project_x(page, marker)
    if not shot:
        page.screenshot(path=str(t035 / 'ebike-a-w.jpg'), type='jpeg', quality=90)
    page.keyboard.up('a')
    # 相机在车后时车恒居中：左转的屏幕证据是**世界向右滑**（旧车头标记 x 变大）；
    # 同时车头相对旧视角向左（forward·right_old < 0）。
    heading_right = (math.sin(after_a['yaw']) * before_turn['camFwd'][1]
                     - math.cos(after_a['yaw']) * before_turn['camFwd'][0])
    check(f'{label} A+W 左转（车头偏旧视角左、世界标记右移）',
          left_x > turn_x + 0.02 and after_a['yaw'] > before_turn['yaw'] and heading_right < 0,
          {'x': (round(turn_x, 3), round(left_x, 3)), 'yaw': (round(before_turn['yaw'], 3), round(after_a['yaw'], 3)),
           'right': round(heading_right, 3)})

    page.wait_for_timeout(250)
    before_turn = snap(page)
    marker = marker_ahead(before_turn)
    turn_x = project_x(page, marker)
    page.keyboard.down('d')
    page.wait_for_timeout(250)
    after_d = snap(page)
    right_x = project_x(page, marker)
    if not shot:
        page.screenshot(path=str(t035 / 'ebike-d-w.jpg'), type='jpeg', quality=90)
    page.keyboard.up('d')
    page.keyboard.up('w')
    heading_right = (math.sin(after_d['yaw']) * before_turn['camFwd'][1]
                     - math.cos(after_d['yaw']) * before_turn['camFwd'][0])
    check(f'{label} D+W 右转（车头偏旧视角右、世界标记左移）',
          right_x < turn_x - 0.02 and after_d['yaw'] < before_turn['yaw'] and heading_right > 0,
          {'x': (round(turn_x, 3), round(right_x, 3)), 'yaw': (round(before_turn['yaw'], 3), round(after_d['yaw'], 3)),
           'right': round(heading_right, 3)})
    check(f'{label} 骑乘时相机在车后方（yaw 对齐）', yaw_gap(after_d['cameraYaw'], after_d['yaw']) < 0.05,
          {'camera': round(after_d['cameraYaw'], 3), 'car': round(after_d['yaw'], 3)})
    page.wait_for_timeout(700)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1600, 'height': 1000})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__bikeDebug && __worldDebug.read().physicsSteps > 60', timeout=120000)
    page.wait_for_function('__bikeDebug.read().models.ready === true', timeout=120000)
    page.wait_for_timeout(1200)
    models = bike(page)['models']
    check('Blender GLB 三种车型已加载', sorted(models['kinds']) == ['ebike', 'taxi', 'van'], models)

    initial = bike(page)
    kinds = [item['kind'] for item in initial['vehicles']]
    check('三种车辆都在场景里', sorted(kinds) == ['ebike', 'taxi', 'van'], kinds)
    hero = page.evaluate('__interactDebug.read().heroPos')
    ebike = next((item for item in initial['vehicles'] if item['kind'] == 'ebike'), None)
    distance = math.dist([ebike['position'][0], ebike['position'][2]], [hero[0], hero[2]]) if ebike else 999
    check('电单车出生在玩家附近', distance < 5 and not initial['riding'], {'distance': round(distance, 1), 'bike': initial})
    prompt = page.evaluate("document.querySelector('#aio-vehicle-prompt')?.dataset.on ?? 'missing'")
    check('附近提示 [E] 骑上电单车', prompt == 'true', prompt)
    page.screenshot(path=str(args.shots / 'bike-parked.jpg'), type='jpeg', quality=90)

    page.keyboard.press('e')
    page.wait_for_timeout(500)
    riding = bike(page)
    check('按 E 上车（最近的是电单车）', riding['riding'] is True and riding['kind'] == 'ebike', riding)

    start = riding['position']
    page.keyboard.down('w')
    page.wait_for_timeout(1600)
    page.keyboard.up('w')
    page.wait_for_timeout(200)
    driven = bike(page)
    moved = math.dist([driven['position'][0], driven['position'][2]], [start[0], start[2]])
    check('按住 W 1.6s：速度>4m/s、位移>4m', driven['speed'] > 4 and moved > 4,
          {'speed': driven['speed'], 'moved': round(moved, 1)})

    before_yaw = driven['yaw']
    page.keyboard.down('w')
    page.keyboard.down('a')
    page.wait_for_timeout(800)
    page.keyboard.up('a')
    page.keyboard.up('w')
    page.wait_for_timeout(200)
    turned = bike(page)
    check('A+W 0.8s 能转向（yaw 变化>0.4rad）', abs(turned['yaw'] - before_yaw) > 0.4,
          {'before': round(before_yaw, 2), 'after': round(turned['yaw'], 2)})
    page.screenshot(path=str(args.shots / 'bike-riding.jpg'), type='jpeg', quality=90)

    page.keyboard.down('Space')
    page.wait_for_timeout(1000)
    page.keyboard.up('Space')
    page.wait_for_timeout(200)
    braked = bike(page)
    check('空格刹车 1s：速度<1', braked['speed'] < 1, {'speed': braked['speed']})

    last_bike = bike(page)['position']
    page.keyboard.press('e')
    page.wait_for_timeout(500)
    exited = bike(page)
    hero = page.evaluate('__interactDebug.read().heroPos')
    gap = math.dist([last_bike[0], last_bike[2]], [hero[0], hero[2]])
    check('按 E 下车：玩家在车旁 3.5m 内', exited['riding'] is False and gap < 3.5,
          {'gap': round(gap, 2)})
    page.wait_for_timeout(400)
    prompt_again = page.evaluate("document.querySelector('#aio-vehicle-prompt')?.dataset.on ?? 'missing'")
    check('下车后提示恢复', prompt_again == 'true', prompt_again)

    # 手机打开时 E 不应上车。
    page.keyboard.press('v')
    page.wait_for_timeout(900)
    page.keyboard.press('e')
    page.wait_for_timeout(300)
    check('手机打开时 E 不上车', bike(page)['riding'] is False, bike(page))
    page.evaluate("() => __phoneDebug && __phoneDebug.close()")
    page.wait_for_timeout(300)

    # ── T-035 方向（判例 5）：原有速度/刹车断言跑完后，再逐车验屏幕方向 ──
    page.evaluate("() => __bikeDebug.enter('ebike')")
    page.wait_for_timeout(400)
    check('能重新上电单车（方向复验）', bike(page)['riding'] is True and bike(page)['kind'] == 'ebike', bike(page))
    direction_checks(page, 'ebike')
    page.keyboard.down('Space')
    page.wait_for_timeout(1500)
    page.keyboard.up('Space')
    page.keyboard.press('e')
    page.wait_for_timeout(500)
    check('电单车方向复验后能下车', bike(page)['riding'] is False)

    # ── 厢式车：三种车方向一致 ──
    # T-127：必须排在出租车之前。出租车段会把车开进停车区，实测能把厢式车顶到楼下
    # 9.5m 处；此时镜头的理想机位落在楼体 footprint 内，`groundHeight` 向下打射线命中楼顶，
    # 机位被抬到 38m，等多久都不会回到车后（不是 settle_camera 等得不够）。
    page.evaluate("() => __bikeDebug.enter('van')")
    page.wait_for_timeout(500)
    check('能上厢式车', bike(page)['riding'] is True and bike(page)['kind'] == 'van', bike(page))
    direction_checks(page, 'van', stop_wait=1800)
    page.keyboard.press('e')
    page.wait_for_timeout(500)
    check('厢式车能下车', bike(page)['riding'] is False)

    # ── 出租车：debug 直接上指定车（远距离不用走过去）──
    page.evaluate("() => __bikeDebug.enter('taxi')")
    page.wait_for_timeout(500)
    taxi = bike(page)
    check('能上出租车', taxi['riding'] is True and taxi['kind'] == 'taxi', taxi)
    direction_checks(page, 'taxi', stop_wait=2000)
    page.keyboard.down('Space')
    page.wait_for_timeout(1500)
    page.keyboard.up('Space')
    page.wait_for_timeout(300)
    page.keyboard.down('w')
    page.wait_for_timeout(2000)
    page.keyboard.up('w')
    page.wait_for_timeout(200)
    taxi_driven = bike(page)
    check('出租车 2s 加速 >8m/s', taxi_driven['speed'] > 8, {'speed': taxi_driven['speed']})
    page.screenshot(path=str(args.shots / 'taxi-driving.jpg'), type='jpeg', quality=90)
    page.keyboard.press('e')
    page.wait_for_timeout(500)
    check('出租车能下车', bike(page)['riding'] is False)

    stats = page.evaluate('__worldDebug.read()')
    check('drawCall 在桌面预算内', stats['drawCalls'] <= 600, stats['drawCalls'])
    check('三角在桌面预算内', stats['triangles'] <= 12_000_000, stats['triangles'])
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))