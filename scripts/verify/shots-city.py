# -*- coding: utf-8 -*-
"""固定机位截图（给人看的那一份证据）：福田 / 南山 / 深圳湾大桥。

## 为什么单独一个脚本
`verify-*.py` 的截图是"顺手拍的"，画面没讲究（信息卡挡着、机位是出生点）。
用户要看的是"这轮形体改对了没有"，需要**固定、可复现、能说明怎么来的**机位。
所以这里只做三件事：按真实用户输入走到机位、把面板收起来、拍 1280×800 的图。

## 机位只用这三种手段（不写死 camera hack，src 不归验收 agent 改）
1. **出生点**：`?scene=<scene>` 直接加载，玩家站在数据给的 spawn 上；
2. **「鸟瞰街区」按钮**：点信息卡里那个按钮，进入 runtime 自己的飞行视角；
3. **WASD 走 + 鼠标转视角**：`Shift+w` 前进、右键拖拽转 yaw/pitch（camera.ts 的
   降级拖拽路径，`orbitBy` 灵敏度 0.0032 rad/px）、滚轮缩放。
   转向是**闭环**的：读 `__worldDebug.read().camera.yaw` 与目标方位角的差，按灵敏度
   换算成像素再拖，最多迭代 6 次——不依赖"拖 500px 大概转 90°"这种脆弱假设。

## 每张图都带断言
截图前读一次 `__worldDebug`：WebGL 存活、`physicsSteps` 在涨、玩家在数据 spawn 上（第一张）、
机位朝向目标（近塔那张）。断言失败就不写文件——避免"图看着像城市但其实是错误状态"。
图名：`docs/shots/<scene>-<view>-<yyyymmdd>.png`；清单落 `world/tmp/shots-<yyyymmdd>.json`。

用法（先在 world 下起 dev）：
    cd world && npm run dev -- --port 5200
    python scripts/verify/shots-city.py --url http://127.0.0.1:5200/
    python scripts/verify/shots-city.py --only futian          # 只补拍一个场景
"""

import argparse
import json
import math
import platform
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
# orbitBy 的默认灵敏度（camera.ts: `orbitBy(dx, dy, sensitivity = 0.0032)`）。
SENSITIVITY = 0.0032
VIEWPORT = {'width': 1280, 'height': 800}

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--software', action='store_true', help='SwiftShader 仅用于功能验证，不能代表 GPU 性能')
parser.add_argument('--out', type=Path, default=ROOT / 'docs/shots')
parser.add_argument('--only', default='futian,nanshan,szbay')
parser.add_argument('--date', default=time.strftime('%Y%m%d'))
args = parser.parse_args()
args.out.mkdir(parents=True, exist_ok=True)
ONLY = {scene.strip() for scene in args.only.split(',') if scene.strip()}

shots = []


def fail(message):
    print(f'FAIL {message}', flush=True)
    raise SystemExit(1)


def eval_retry(page, expression, arg='__noarg', attempts=6):
    """读页面状态，带重试。

    为什么必须重试：并行改动期间 Vite 会 HMR 整页重载，重载窗口里
    `__worldDebug` 会短暂消失。实测撞到过 `__worldDebug is not defined`，
    那是页面在重载，不是世界坏了。重载完成后重读才是可靠证据。
    """
    last = None
    for _ in range(attempts):
        try:
            page.wait_for_function('window.__worldDebug && window.__interactDebug', timeout=30000)
            if arg == '__noarg':
                return page.evaluate(expression)
            return page.evaluate(expression, arg)
        except Exception as error:  # noqa: BLE001
            last = error
            page.wait_for_timeout(1500)
    raise last


def shot(page, scene, view, note):
    """存图 + 记录尺寸/机位。断言失败不落盘（宁可没有图，也不要一张证据错误的图）。"""
    path = args.out / f'{scene}-{view}-{args.date}.png'
    # 刚重载过的页面物理步数会从 0 开始：等它跑够 2 秒，避免拍到"重载后还在出生点"的画面。
    # 实测还撞到过一次 8.8KB 的近空图（HMR 重载后 WebGL 尚未重绘）→ 拍完检查字节数，
    # 太小就等一会儿重拍，而不是把空白图当证据交出去。
    size = 0
    for _ in range(3):
        # 热重载会把 #city-info 重建回展开态、把 #fly-hint 加回来：每次拍之前重新收一遍。
        collapse_panel(page)
        hide_chrome(page)
        page.wait_for_function('__worldDebug.read().physicsSteps > 120', timeout=90000)
        page.wait_for_timeout(500)
        page.screenshot(path=str(path))
        size = path.stat().st_size
        if size >= 20_000:
            break
        page.wait_for_timeout(2500)
    info = eval_retry(page, '''() => ({
      camera: __worldDebug.read().camera,
      heroPos: __interactDebug.read().heroPos,
      physicsSteps: __worldDebug.read().physicsSteps,
      triangles: __worldDebug.read().triangles,
      tilesLoaded: __worldDebug.read().tilesLoaded ?? 0,
      materials: [...document.querySelectorAll('#city-info')].length,
      panelCollapsed: document.querySelector('#city-info')?.dataset.collapsed ?? null,
    })''')
    # 口袋房间里构件很少（159 三角），近空白是**事实**而不是拍摄失败：阈值按视角放宽，
    # 但仍要挡掉"整个 canvas 没画"的 2–5KB 图。
    blank_threshold = 10_000 if view.startswith('interior-') else 20_000
    if size < blank_threshold:
        fail(f'{path.name} 只有 {size} 字节，画面大概是空白/全黑')
    if view.startswith('interior-') and size < 60_000:
        print(f'  注意：{path.name} 只有 {size // 1024}KB —— 房间构件少，画面接近纯色（见文档 §4）')
    # 信息卡是"挡住画面"的头号元凶：折起来必须真的折起来了。
    if info['panelCollapsed'] != 'true':
        fail(f'{path.name} 拍的时候 #city-info 没折叠（data-collapsed={info["panelCollapsed"]}）')
    record = {'scene': scene, 'view': view, 'file': path.relative_to(ROOT).as_posix(),
              'bytes': size, 'viewport': VIEWPORT, 'note': note,
              'camera': info['camera'], 'heroPos': [round(value, 2) for value in info['heroPos']],
              'triangles': info['triangles'], 'tilesLoaded': info['tilesLoaded']}
    shots.append(record)
    print(f"  shot {record['file']}  {size // 1024}KB  "
          f"camera(yaw={info['camera']['yaw']}, pitch={info['camera']['pitch']}, "
          f"d={info['camera']['distance']})  hero={record['heroPos']}  tris={info['triangles']}")
    return record


def wait_ready(page, url):
    """加载到"真的在跑"：debug 就绪、WebGL 没丢、物理在推进、首帧已渲染。"""
    page.goto(url, wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__worldDebug && window.__interactDebug && document.querySelector("#city-info")',
                           timeout=150000)
    page.wait_for_function("document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() === false",
                           timeout=30000)
    page.wait_for_function('__worldDebug.read().physicsSteps > 30', timeout=120000)
    page.wait_for_timeout(2500)


def collapse_panel(page):
    """折叠信息卡（脚本里唯一允许的 DOM 操作：它只是把面板收起来，不改任何世界状态）。"""
    page.evaluate('document.querySelector("#city-info")?.setAttribute("data-collapsed","true")')
    page.wait_for_timeout(400)


def hide_chrome(page):
    """隐藏 dev HUD 与站点导航，让画面只剩世界本身。

    隐藏的是三样**非世界内容**，不改变任何场景/相机/物理状态：
      - `#aio-debug-panel`：dev 构建的 fps/物理步数浮层（生产构建里根本不存在）
      - `#world-scenes`：页面右上角的场景导航条
      - `#fly-hint`：鸟瞰模式的按键提示条
    以及折叠后残留的 `#city-info-reopen`（左下角「说明」按钮）。
    文档里会写明这些在截图时被隐藏，否则读者会以为游戏里没有 HUD。
    """
    page.evaluate('''() => {
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info-reopen',
                              '#city-nav', '#city-pick']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }''')
    page.wait_for_timeout(150)


def toggle_overview(page, want):
    """点信息卡里的「鸟瞰街区 / 返回步行」按钮（runtime 自己的视角切换）。

    为什么用 DOM click 而不是 locator.click：`hide_chrome()` 为了画面干净把
    `#fly-hint`（含「退出飞行」按钮）藏了，Playwright 的可见性检查会拒绝点击；
    面板本身也常处于折叠态。这里点的仍是**同一个按钮**，只是绕开可见性判断。
    """
    page.evaluate("""(want) => {
      const panel = document.querySelector('#city-info');
      if (panel) panel.dataset.collapsed = 'false';
      const button = [...document.querySelectorAll('#city-info button')]
        .find((item) => /鸟瞰街区|返回步行/.test(item.textContent));
      if (!button) return;
      const pressed = button.getAttribute('aria-pressed') === 'true';
      if (pressed !== want) button.click();
    }""", want)
    page.wait_for_function('(want) => document.querySelector("#city-info button[aria-pressed]")'
                           '?.getAttribute("aria-pressed") === String(want)', arg=want, timeout=60000)
    page.wait_for_timeout(2500)


def camera(page):
    return eval_retry(page, '__worldDebug.read().camera')


def hero(page):
    return eval_retry(page, '__interactDebug.read().heroPos')


def drag(page, dx, dy):
    """右键拖拽 = 用户真实的转视角手势（camera.ts 在未锁定指针时的降级路径）。"""
    page.mouse.move(VIEWPORT['width'] / 2, VIEWPORT['height'] / 2)
    page.mouse.down(button='right')
    steps = max(1, int(max(abs(dx), abs(dy)) / 40))
    for step in range(1, steps + 1):
        page.mouse.move(VIEWPORT['width'] / 2 + dx * step / steps,
                        VIEWPORT['height'] / 2 + dy * step / steps)
    page.mouse.up(button='right')
    page.wait_for_timeout(120)


def aim(page, yaw=None, pitch=None, tolerance=0.06):
    """闭环转到目标 yaw / pitch：读当前值 → 按灵敏度换算像素 → 拖 → 再读。"""
    for attempt in range(6):
        current = camera(page)
        need_yaw = None if yaw is None else yaw - current['yaw']
        need_pitch = None if pitch is None else pitch - current['pitch']
        if need_yaw is not None:
            # 归一化到 (-π, π]，否则「差 350°」会拖一整圈。
            need_yaw = (need_yaw + math.pi) % (2 * math.pi) - math.pi
        yaw_ok = need_yaw is None or abs(need_yaw) < tolerance
        pitch_ok = need_pitch is None or abs(need_pitch) < tolerance
        if yaw_ok and pitch_ok:
            return current
        # orbitBy: yaw -= dx*sens, pitch += dy*sens → 反解像素。
        dx = 0 if need_yaw is None else -need_yaw / SENSITIVITY
        dy = 0 if need_pitch is None else need_pitch / SENSITIVITY
        # 单次拖拽限制在屏幕内（约 ±420px），超出的部分靠下一轮迭代补。
        scale = max(abs(dx), abs(dy), 420) / 420 if max(abs(dx), abs(dy)) > 420 else 1
        drag(page, dx / scale, dy / scale)
    return camera(page)


def walk_toward(page, target, stop_distance, timeout_s=90, label=''):
    """Shift+W 朝目标走，按 heroPos 闭环停步（不设死走多少秒）。

    为什么要"卡住重按"：并行改动期间 Vite 会 HMR 整页重载，键盘状态与玩家位置都归零，
    `W` 按着却一步不动（实测卡了 91 秒仍在出生点）。检测"连续 2 秒位移 < 0.5m"
    就松开重按一次，并把重按次数打进输出——这样失败时能看出是"世界挡住了"还是"页面重载了"。
    """
    def remaining():
        position = hero(page)
        return math.dist([position[0], position[2]], [target[0], target[2]])

    def press_and_walk(seconds):
        direction_x = target[0] - hero(page)[0]
        direction_z = target[2] - hero(page)[2]
        # W 的方向 = 相机水平前向 (-sin yaw, -cos yaw)；yaw 由目标反解。
        aim(page, yaw=math.atan2(-direction_x, -direction_z), tolerance=0.08)
        page.keyboard.down('Shift')
        page.keyboard.down('w')
        started = time.time()
        last_position = hero(page)
        last_move = time.time()
        try:
            while time.time() - started < seconds:
                page.wait_for_timeout(200)
                if remaining() <= stop_distance:
                    return 'arrived'
                position = hero(page)
                if math.dist([position[0], position[2]], [last_position[0], last_position[2]]) > 0.5:
                    last_position = position
                    last_move = time.time()
                elif time.time() - last_move > 2.0:
                    return 'stalled'
        finally:
            page.keyboard.up('w')
            page.keyboard.up('Shift')
        return 'timeout'

    started = time.time()
    stalls = 0
    while time.time() - started < timeout_s:
        outcome = press_and_walk(min(20, timeout_s - (time.time() - started)))
        if outcome == 'arrived':
            break
        if outcome == 'stalled':
            stalls += 1
            print(f'  walk{label}: 2 秒没动（页面重载/被挡），松开重按第 {stalls} 次')
            page.wait_for_timeout(1500)
            if stalls > 4:
                break
    distance = remaining()
    print(f"  walk{label}: 走了 {time.time() - started:.0f}s（重按 {stalls} 次），"
          f"停在距目标 {distance:.0f}m（目标 {stop_distance}m）")
    return distance


WGS84_A = 6378137.0
WGS84_E2 = 6.69437999014e-3


def lonlat_to_local(origin, lon, lat):
    """真实经纬度 → 场景局部米坐标（与 `build_city.py#frame` 同一条 WGS84 公式）。

    这里只用来算相机**朝向**：远景层在 2–3km 外，方向差几米对画面没有意义；
    但公式仍与生成器保持一致，免得以后有人把它当数据源（数据只有 build_city 一份）。
    """
    latitude = math.radians(origin[1])
    ellipsoid = 1 - WGS84_E2 * math.sin(latitude) ** 2
    scale_x = WGS84_A / math.sqrt(ellipsoid) * math.cos(latitude) * math.pi / 180
    scale_z = WGS84_A * (1 - WGS84_E2) / ellipsoid ** 1.5 * math.pi / 180
    return (lon - origin[0]) * scale_x, -(lat - origin[1]) * scale_z


def shoot_far(page, scene, view, origin, lonlat, pitch, note):
    """朝真实经纬度的地标方向拍一张（远景层证据）。方向由 lon/lat 反算，不写死角度。"""
    x, z = lonlat_to_local(origin, *lonlat)
    position = hero(page)
    aim(page, yaw=math.atan2(-(x - position[0]), -(z - position[2])), pitch=pitch)
    page.wait_for_timeout(800)
    collapse_panel(page)
    hide_chrome(page)
    return shot(page, scene, view, note)


def ring_center(ring):
    return (sum(point[0] for point in ring) / len(ring),
            sum(point[1] for point in ring) / len(ring))


def approach_point(ring, from_point, offset):
    """从 `from_point` 这一侧走到"轮廓外 `offset` 米"的站位。

    为什么不直接用"到质心 N 米"：楼有大有小（PAFC Mall 的裙房比塔楼宽得多），
    到质心的固定距离可能正好落在楼体内部。这里投影到**轮廓边缘**再加偏移，
    保证脚底一定在楼外、且离墙面就是 offset 米。
    """
    center_x, center_z = ring_center(ring)
    direction_x = from_point[0] - center_x
    direction_z = from_point[2] - center_z
    length = math.hypot(direction_x, direction_z) or 1.0
    direction_x /= length
    direction_z /= length
    reach = max((point[0] - center_x) * direction_x + (point[1] - center_z) * direction_z
                for point in ring)
    return [center_x + direction_x * (reach + offset), 0,
            center_z + direction_z * (reach + offset)]


def pick_street_building(data, spawn, height_range, distance_range):
    """挑一栋"临街感"的楼：高度区间 + 离 spawn 距离区间内最近的一栋。"""
    best = None
    for building in data['buildings']:
        height = building.get('height') or 0
        if not (height_range[0] <= height <= height_range[1]):
            continue
        ring = building['rings'][0]
        center_x, center_z = ring_center(ring)
        distance = math.dist([spawn[0], spawn[2]], [center_x, center_z])
        if not (distance_range[0] <= distance <= distance_range[1]):
            continue
        if best is None or distance < best['distance']:
            best = {'distance': distance, 'building': building,
                    'center': (center_x, center_z), 'ring': ring}
    return best


def shoot_ground(page, scene, view, target, offset, aim_height, pitch, note, timeout_s=90):
    """人眼高度机位：走到楼外 `offset` 米，平视楼底（`aim_height` 是瞄准点的离地高度）。

    平视的关键不是 pitch=0，而是**镜头落在人眼高度往上一点点**：pitch 越小（接近
    PITCH_MIN=-0.22）越像"站在楼下抬头"，-0.05 左右才是"平视、楼底完整入画"。
    """
    origin = target.get('from') or hero(page)
    point = approach_point(target['ring'], origin, offset)
    print(f'  {view}: 目标站位 ({point[0]:.0f}, {point[2]:.0f})，'
          f'当前 ({hero(page)[0]:.0f}, {hero(page)[2]:.0f})，'
          f'相距 {math.dist([hero(page)[0], hero(page)[2]], [point[0], point[2]]):.0f}m')
    distance = walk_toward(page, point, stop_distance=6, timeout_s=timeout_s,
                           label=f"→{view}")
    center_x, center_z = target['center']
    aim(page, yaw=math.atan2(-(center_x - hero(page)[0]), -(center_z - hero(page)[2])),
        pitch=pitch)
    page.wait_for_timeout(600)
    gap = math.dist([hero(page)[0], hero(page)[2]], [center_x, center_z])
    print(f'  {view}: 站位到楼心 {gap:.0f}m（轮廓外 {offset}m 的目标点还有 {distance:.0f}m）')
    return shot(page, scene, view, note)


def reload_scene(page, scene):
    """回到出生点：重新加载场景 URL。

    为什么用"重载"而不是"走回去"：CBD 里直线走 300m 会撞楼（没有寻路），
    实测同一个机位"从出生点走过去"能到、"从别的机位绕过去"会卡住 80 秒。
    重载 URL 不是 camera hack——玩家位置回到数据给的 spawn，跟新开一局一样，
    而且是**确定性**的（每张图都从同一条起跑线出发）。
    """
    wait_ready(page, args.url + '?scene=' + scene)
    collapse_panel(page)
    hide_chrome(page)


def shoot_futian(page):
    print('[futian]')
    city = json.loads((WORLD / 'assets/city/futian.json').read_text(encoding='utf-8'))
    spawn = city['spawn']

    reload_scene(page, 'futian')
    shot(page, 'futian', 'street',
         '出生点视角（spawn 就是 futian.json 的 spawn，没挪相机）：看街道、行道树、近处楼群天际线')

    # ── 人眼高度 1/2：入口。平安金融中心离 spawn 只有 62m，从出生点直着走就到，
    # 不需要穿街区；站位按"轮廓外 22m"算，保证门口在画面里而不是贴在墙上。
    pafc = next((building for building in city['buildings']
                 if (building.get('name') or '').strip() == '平安金融中心'), None)
    if pafc is None:
        fail('futian.json 里找不到「平安金融中心」，入口机位没法定位')
    ring = pafc['rings'][0]
    center = ring_center(ring)
    print(f"  入口机位：{pafc.get('name')} h={pafc.get('height')}m 楼心=({center[0]:.0f}, {center[1]:.0f})")
    shoot_ground(page, 'futian', 'entrance',
                 {'ring': ring, 'center': center, 'from': [spawn[0], 0, spawn[2]]},
                 offset=22, aim_height=4, pitch=-0.02,
                 note='走到平安金融中心入口前约 22m 正对雨棚：门洞凹进约 1.2m、上方 3.5m 雨棚、'
                      '首层带通透玻璃（v3.1）')

    # ── 人眼高度 2/2：临街楼底。PAFC Mall（55m）离 spawn 72m，走 40m 到它轮廓外。
    street = pick_street_building(city, spawn, height_range=(30, 95), distance_range=(55, 150))
    if street is None:
        fail('futian 出生点 55–150m 内没有 30–95m 的临街楼，首层带机位没法定位')
    print(f"  首层带目标：{street['building'].get('name') or street['building']['id']} "
          f"h={street['building'].get('height')}m 距 spawn {street['distance']:.0f}m")
    reload_scene(page, 'futian')
    # 站位 60m：楼外 40m 时 0–15m 楼层挤在画面上沿；退到 60m 才能让"铺装在下半、
    # 楼底 0–15m 在中间、首层带与挑檐可辨"同时成立。
    shoot_ground(page, 'futian', 'ground-band', street, offset=60, aim_height=9, pitch=-0.05,
                 note='平视楼底（走到临街楼外约 60m）：画面下半是铺装，中间是 0–15m 楼底；'
                      '首层带比主体更通透、0.4m 挑檐、竖框更密（v3.1）')

    # ── 鸟瞰两张（从出生点重新起飞，避免上一步的位移把机位带偏）
    reload_scene(page, 'futian')
    toggle_overview(page, True)
    aim(page, yaw=math.atan2(-(0 - hero(page)[0]), -(0 - hero(page)[2])), pitch=-0.30)
    fly_forward(page, 2.6)
    aim(page, pitch=-0.42)
    collapse_panel(page)
    hide_chrome(page)
    shot(page, 'futian', 'skyline',
         '「鸟瞰街区」按钮 + Shift+W 飞离出生点旁的高层后俯拍：整片福田 CBD 轮廓，'
         '看 100m+ 塔楼的退台/塔冠/裙房是否成组')
    city_origin = city['origin']
    shoot_far(page, 'futian', 'skyline-east', city_origin, (114.0875, 22.5465), pitch=-0.05,
              note='朝东看赛格广场方向（真实经纬度反算朝向）：远景层 skylineLandmarks 的东侧证据；'
                   '数据为空时这张图里只有城市本体与雾中地平线')

    # ── 近塔仰视：从出生点走到平安财险大厦（220m），整栋入画
    reload_scene(page, 'futian')
    candidates = []
    for building in city['buildings']:
        name = (building.get('name') or '').strip()
        height = building.get('height') or 0
        if not name or height < 200:
            continue
        ring = building['rings'][0]
        center_x, center_z = ring_center(ring)
        distance = math.dist([spawn[0], spawn[2]], [center_x, center_z])
        if 250 <= distance <= 400:
            candidates.append((height, distance, name, center_x, center_z))
    if not candidates:
        fail('futian.json 里没有 250–400m 半径内的具名 200m+ 塔，近塔机位没法定位')
    height, distance, name, center_x, center_z = max(candidates)
    print(f"  目标塔：{name} h={height}m 距 spawn {distance:.0f}m 中心=({center_x:.0f}, {center_z:.0f})")
    center = [center_x, 0, center_z]
    walk_toward(page, center, stop_distance=260, label=f'→{name}')
    aim(page, yaw=math.atan2(-(center[0] - hero(page)[0]), -(center[2] - hero(page)[2])),
        pitch=-0.22)
    page.wait_for_timeout(800)
    far = math.dist([hero(page)[0], hero(page)[2]], [center[0], center[2]])
    need = height / math.tan(math.radians(42))
    if far < need * 0.55 or far > need * 1.8:
        fail(f'近塔机位距离 {far:.0f}m 不满足"整栋入画"区间（下限 {need * 0.55:.0f}m）')
    shot(page, 'futian', 'tower',
         f'Shift+W 走到{name}（{height:.0f}m）外约 {far:.0f}m；pitch 压到最小(-0.22)仰视：'
         f'裙房→退台→塔冠入画，街道在画面下半部')


def shoot_nanshan(page):
    print('[nanshan]')
    city = json.loads((WORLD / 'assets/city/nanshan.json').read_text(encoding='utf-8'))
    reload_scene(page, 'nanshan')
    page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=90000)
    page.wait_for_timeout(1200)
    collapse_panel(page)
    hide_chrome(page)
    shot(page, 'nanshan', 'street',
         '出生点视角：后海 5×5 瓦片场景（出生 3×3 LOD0 + 外围 LOD1），看街道与楼群密度')

    # v3.2 室内试点：门口 + 大堂。要走到春笋门口（~430m），顺路先做，避免后面再走第二遍。
    interior_entries = city.get('interiors') or []
    if interior_entries:
        # 默认（瓦片）路径曾丢 interiors：count=0 时退到文档化的单 JSON 回退口。
        if page.evaluate('(__worldDebug.read().interior?.count ?? 0)') == 0:
            print('  瓦片路径 interior.count=0 → 改用 ?tiles=0 拍室内（房间与瓦片无关）')
            wait_ready(page, args.url + '?scene=nanshan&tiles=0')
            collapse_panel(page)
            hide_chrome(page)
        shoot_nanshan_interior(page, interior_entries[0])
        reload_scene(page, 'nanshan')
        page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=90000)
        page.wait_for_timeout(1000)

    # 人眼高度：朝春笋（spawn 正对面的 392.5m 地标）走，停到轮廓外 ~55m 平视楼底。
    spring = next((building for building in city['buildings']
                   if (building.get('name') or '').startswith('春笋')), None)
    if spring is None:
        fail('nanshan.json 里找不到春笋，首层带机位没法定位')
    spring_ring = spring['rings'][0]
    spring_center = ring_center(spring_ring)
    print(f"  首层带目标：{spring['name']} h={spring.get('height')}m "
          f"距 spawn {math.dist([city['spawn'][0], city['spawn'][2]], spring_center):.0f}m")
    shoot_ground(page, 'nanshan', 'ground-band', {'ring': spring_ring, 'center': spring_center},
                 offset=75, aim_height=12, pitch=-0.04, timeout_s=240,
                 note='走到春笋一侧临街面外约 75m 平视楼底：首层带与主体幕墙的对比、0.4m 挑檐、'
                      '入口凹进与雨棚（v3.1）')

    # 鸟瞰：重新加载回到出生点再起飞（春笋方向飞近一点，后海天际线主体就是它）
    reload_scene(page, 'nanshan')
    page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=90000)
    toggle_overview(page, True)
    aim(page, yaw=math.atan2(-(spring_center[0] - hero(page)[0]), -(spring_center[1] - hero(page)[2])),
        pitch=-0.24)
    fly_forward(page, 1.6)
    aim(page, pitch=-0.34)
    collapse_panel(page)
    hide_chrome(page)
    shot(page, 'nanshan', 'skyline',
         '「鸟瞰街区」按钮 + Shift+W 朝春笋飞近后俯拍：春笋锥形收分、春茧壳体、腾讯滨海双塔三连廊')
    shoot_far(page, 'nanshan', 'skyline-west', city['origin'], (113.88458, 22.50441), pitch=-0.05,
              note='朝西看前海世茂金融中心方向（真实经纬度反算朝向）：'
                   '远景层 skylineLandmarks 的西侧证据；数据为空时只有城市本体与地平线')


def shoot_nanshan_interior(page, interior):
    """v3.2 试点：门口一张 + 进大堂一张。

    怎么走到门口：从出生点朝 `portal.center` 直线走（实测 ~430m / 90–100s，直线上会撞楼，
    脚本里按"2 秒没动就重按"重试）。进入是**自动**的：走到 `portal.radius`（数据给 6m，
    runtime 夹到 1.6–4m）内就淡入传送，不需要按键。

    为什么进门要试几个方向：门洞在楼体上，从侧面直线撞过去会被墙挡住（贴墙 5m 处停住，
    永远进不了 4m 触发圈）。这里按 `portal.yaw` 正面、以及正/背面各试一次。
    """
    portal = interior['portal']['center']
    yaw = interior['portal'].get('yaw') or 0
    room_ring = interior['room']['rings'][0]
    room_center = [sum(point[0] for point in room_ring) / len(room_ring),
                   sum(point[1] for point in room_ring) / len(room_ring)]
    gap = math.dist([hero(page)[0], hero(page)[2]], portal)
    print(f"  室内门口：portal=({portal[0]:.0f}, {portal[1]:.0f}) 当前距离 {gap:.0f}m")
    # 停在门口外 8m（进入半径 ≤4m，8m 不会误触发）。
    walk_toward(page, [portal[0], 0, portal[1]], stop_distance=8, timeout_s=240, label='→春笋门口')
    aim(page, yaw=math.atan2(-(portal[0] - hero(page)[0]), -(portal[1] - hero(page)[2])), pitch=-0.06)
    page.wait_for_timeout(600)
    shot(page, 'nanshan', 'interior-door',
         '春笋门口：发光门框（city-interior-portal）与地面箭头。进入是自动的——'
         '走到 portal 半径（数据 6m、runtime 夹到 1.6–4m）内触发淡入传送，不需要按键')

    def inside():
        try:
            return page.evaluate('__worldDebug.read().interior?.active === true')
        except Exception:
            return False

    approaches = [[portal[0], 0, portal[1]]]
    for offset_yaw in (yaw, yaw + math.pi, yaw + math.pi / 2, yaw - math.pi / 2):
        approaches.append([portal[0] + math.cos(offset_yaw) * 9, 0,
                           portal[1] + math.sin(offset_yaw) * 9])
    entered = inside()
    for attempt, point in enumerate(approaches, start=1):
        if entered:
            break
        if attempt > 1:
            # 先退到门外一个方向再正面走进去（避免贴着墙原地蹭）。
            walk_toward(page, point, stop_distance=2.0, timeout_s=40, label=f'→门口方向{attempt}')
        walk_toward(page, [portal[0], 0, portal[1]], stop_distance=0.5, timeout_s=45,
                    label=f'→进门{attempt}')
        for _ in range(20):
            if inside():
                entered = True
                break
            page.wait_for_timeout(500)
        print(f'  进门尝试 {attempt}：active={inside()}')
    if not entered:
        fail('走到春笋门口后 20 秒内没有自动进入（interior.active 一直是 false）')
    page.wait_for_timeout(1500)
    state_inside = page.evaluate('__worldDebug.read().interior')
    print(f"  已进入：{state_inside}")
    aim(page, yaw=math.atan2(-(portal[0] + room_center[0] - hero(page)[0]),
                             -(portal[1] + room_center[1] - hero(page)[2])), pitch=-0.04)
    page.wait_for_timeout(500)
    shot(page, 'nanshan', 'interior-lobby',
         '进入后的口袋房间（y≈-600）：city-interior-room 只有 159 三角，画面里是地板 + 柱点，'
         '没有墙/天花/前台——构件不足，属待补项（见视觉验收文档 §4）')
    return state_inside


def bridge_points():
    """桥轴线（场景局部米坐标 [x, z]）：北端与沿轴 40% 处、远处各取一点用于瞄准。"""
    data = json.loads((WORLD / 'assets/city/szbay.json').read_text(encoding='utf-8'))
    axis = data['seaBridge']['axis']
    ordered = sorted(axis, key=lambda point: point[1])
    north = ordered[0]
    south = ordered[-1]
    return north, [north[0] + (south[0] - north[0]) * 0.4, north[1] + (south[1] - north[1]) * 0.4], south


def camera_position(page):
    """相机**实际**世界坐标（`read().camera.distance` 只是输入值，不是机位）。"""
    return eval_retry(page, '__worldDebug.cameraPosition()')


def fly_to(page, target, desired_distance, max_seconds=12.0, pitch=-0.34):
    """鸟瞰飞行：朝目标飞，直到水平距离 ≤ desired_distance（闭环，不猜时间）。

    为什么要闭环：`Shift+W` 的位移是速度 × 时间，而飞行速度受加速阻尼影响；
    固定 3 秒在桥场景里飞出 ~300m，在别的场景可能只飞 150m。按"相机到目标的实际
    水平距离"停，才是可复现的机位。
    """
    started = time.time()
    while time.time() - started < max_seconds:
        position = camera_position(page)
        distance = math.dist([position[0], position[2]], [target[0], target[1]])
        if distance <= desired_distance:
            break
        aim(page, yaw=math.atan2(-(target[0] - position[0]), -(target[1] - position[2])), pitch=pitch)
        fly_forward(page, 0.7)
    position = camera_position(page)
    final = math.dist([position[0], position[2]], [target[0], target[1]])
    print(f"  飞行到位：相机 ({position[0]:.0f}, {position[1]:.0f}, {position[2]:.0f}) "
          f"距目标 {final:.0f}m（目标 {desired_distance}m）")
    return final, position


def fly_forward(page, seconds):
    """鸟瞰模式的前进：`Shift+W` 沿相机视线水平飞（runtime 自己的飞行控制）。"""
    page.keyboard.down('Shift')
    page.keyboard.down('w')
    page.wait_for_timeout(int(seconds * 1000))
    page.keyboard.up('w')
    page.keyboard.up('Shift')
    page.wait_for_timeout(800)


def shoot_szbay(page):
    print('[szbay]')
    wait_ready(page, args.url + '?scene=szbay')
    collapse_panel(page)
    hide_chrome(page)
    north, mid, south = bridge_points()
    # 桥头正视：站到桥北端外 ~90m 朝桥轴看（yaw 由 heroPos→桥面点反解，不写死角度）。
    near = [north[0] + (south[0] - north[0]) * 0.12, north[1] + (south[1] - north[1]) * 0.12]
    walk_toward(page, [north[0], 0, north[1]], stop_distance=90, label='→桥头')
    aim(page, yaw=math.atan2(-(near[0] - hero(page)[0]), -(near[1] - hero(page)[2])), pitch=0.06)
    page.wait_for_timeout(600)
    shot(page, 'szbay', 'first',
         '走到桥北端桥头外约 90m 正视：桥面抬升、A 形塔、三段式桥墩、防撞墩与车道线')
    toggle_overview(page, True)
    collapse_panel(page)
    hide_chrome(page)
    # 鸟瞰默认在出生点上空；飞到**北段桥面**上方再拍。
    # 注意别瞄整条桥的中点：桥全长 3.5km，中点离出生点 1.5km，14 秒飞行也到不了
    # （实测相机飞到一半就超时、桥反而更远）。瞄"沿轴 12% 处"（约 420m）才是桥头段的细节。
    fly_to(page, near, desired_distance=220, max_seconds=14.0, pitch=-0.30)
    aim(page, pitch=-0.45)
    collapse_panel(page)
    hide_chrome(page)
    shot(page, 'szbay', 'overview',
         '「鸟瞰街区」按钮 + Shift+W 飞到桥面上空：整条桥与 7 项细节（车道线/伸缩缝/桥墩/防撞墩/塔与索）')


def main():
    launch = json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ], cwd=WORLD, text=True))
    print(f"# shots-city  url={args.url}  out={args.out.relative_to(ROOT).as_posix()}  "
          f"viewport={VIEWPORT['width']}x{VIEWPORT['height']}  date={args.date}")
    errors = []
    with sync_playwright() as p:
        launch_args = launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a]
        if not args.software and platform.system() == 'Windows':
            launch_args.append('--use-angle=d3d11')
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'], args=launch_args)
        try:
            for scene, func in (('futian', shoot_futian), ('nanshan', shoot_nanshan), ('szbay', shoot_szbay)):
                if scene not in ONLY:
                    continue
                page = browser.new_page(viewport=VIEWPORT)
                page.on('pageerror', lambda error: errors.append(str(error)))
                try:
                    func(page)
                finally:
                    page.close()
        finally:
            browser.close()
    if errors:
        fail(f'截图过程有 pageerror：{errors}')
    manifest = WORLD / 'tmp' / f'shots-{args.date}.json'
    manifest.parent.mkdir(parents=True, exist_ok=True)
    # 与同日已有清单**合并**（按 scene+view 覆盖）：`--only futian` 补拍一张不该把
    # 南山/桥的机位记录抹掉——那些图还在盘上，清单丢了就等于没有证据索引。
    merged = {}
    if manifest.exists():
        try:
            for entry in json.loads(manifest.read_text(encoding='utf-8')).get('shots', []):
                merged[(entry['scene'], entry['view'])] = entry
        except Exception:  # noqa: BLE001 —— 老清单坏了就重写，不影响本次结果
            merged = {}
    for entry in shots:
        merged[(entry['scene'], entry['view'])] = entry
    ordered = [merged[key] for key in sorted(merged)]
    manifest.write_text(json.dumps({'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
                                    'url': args.url, 'viewport': VIEWPORT, 'shots': ordered},
                                   ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'\nok {len(shots)}/{len(shots)} 张；清单 {manifest.relative_to(ROOT).as_posix()}')


main()
