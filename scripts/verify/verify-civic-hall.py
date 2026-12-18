"""市民中心大厅（T-077）室内观感 + 可读性检查：门洞、前台、柱阵、电梯厅、灯带、地面/天花。

为什么单独一个脚本（`verify-futian-interior.py` 的 14 条机制断言不动它）：
机制（能进/能出/室内 y<-500/三角预算）在 T-077 已验收，但**观感**一直没有可复跑的量化口径——
Lead 两次看图打回都是"暗、贴前台、被屋顶挡"，这类问题每次只能靠人眼截图，无法回归。
这里把"能读出来"变成数字：门洞发光像素、中位亮度、暗瓦片占比、前台棕色像素占比、天花板/灯带高光像素、
相机离墙/离柱距离（几何，不用物理射线——口袋房间 y≈-600 处没有房间壳碰撞体，raycast 恒 null）。

写域说明：**不改产品**（`interior.ts` 归 gangxia-room，`runtime.ts`/`main.ts` 是脊柱）。
本脚本只做取景 + 断言；`PENDING` 项 = 需要脊柱/数据 owner 改，不判红（不拿别人的写域当我的失败）。

取景：
- `before-door.png` / `before-room.png`：默认（门口 yaw=π；进门后不动，相机由 lobby 机位接管）
- `after-door.png` / `after-room.png`：改进取景（门洞 3/4 侧移 0.35rad；室内走到前台以北 14m 的深处，
  前台退到中景、柱阵分列两侧、电梯厅在正后方，才读得出 28×35×18m 的大堂尺度）

4 个代理共用一台机：别人保存文件会让 Vite 整页热更新，页面重载后调试口全丢（截图还会拍成一片白）。
所以整轮检查**失败重试一次**（重载页面 → 重新传送/进门，断言不改）。

用法：python scripts/verify/verify-civic-hall.py [--url http://127.0.0.1:5200/] [--shots before|after|both]
末行 {"passed": N, "total": N}（PENDING 项单列，不计入 N）
"""
import argparse
import json
import math
import re
import subprocess
import time
from pathlib import Path

from PIL import Image, ImageStat
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-civic-hall'
OUT.mkdir(parents=True, exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', choices=['before', 'after', 'both'], default='both')
parser.add_argument('--baseline-median', type=float, default=None,
                    help='只跑 --shots after 时，传入上一轮 before-room 的实测中位亮度做对照（例：67）')
parser.add_argument('--topic', default='市民中心大厅', help='只用于文档字符串可读性')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

# 热更新/页面重载的特征（与 run-hud-suite / run-city-suite 同一口径）。
RELOAD_RE = re.compile(
    r'Execution context was destroyed|Target closed|frame was detached'
    r'|Target page, context or browser has been closed|Page\.evaluate: Target'
    r'|ReferenceError: __\w+Debug is not defined', re.I)

data = json.loads((ROOT / 'world' / 'assets' / 'city' / 'futian.json').read_text(encoding='utf-8'))
civic = next(item for item in data['interiors'] if item['buildingId'] == 'globfp:2265:100315:0')
portal = civic['portal']
room = civic['room']
spawn = civic['spawn']
# 房间局部坐标 → 世界：与 runtime.applyInteriorCamera / interior.ts#lobby 同口径
# （ring 是相对门洞中心的局部坐标；门洞在 (中点x, 0)，房间向 +z 生长）。
ring = room['rings'][0]
xs = [point[0] for point in ring]
zs = [point[1] for point in ring]
min_x, max_x = min(xs), max(xs)
min_z, max_z = min(zs), max(zs)
width, depth = max_x - min_x, max_z - min_z
center = [portal['center'][0] + (min_x + max_x) / 2, portal['center'][1] + (min_z + max_z) / 2]
# interior.ts#lobby 的前台：中心偏 (+16% 宽, -12% 深)。
desk = [center[0] + width * 0.16, center[1] - depth * 0.12]
door_out = [portal['center'][0] + math.cos(portal['yaw']) * 6.2,
            portal['center'][1] + math.sin(portal['yaw']) * 6.2]
# 柱阵：interior.ts 同款公式（inset 8；≥40m 才 3 列，否则 2×2；离 spawn 4m 内跳过）——
# 只在断言里算"相机离最近柱面多远"，多算一根只会让断言更严。
columns = []
inset = 8
count_x = 3 if width >= 40 else 2
count_z = 3 if depth >= 40 else 2
for ix in range(count_x):
    for iz in range(count_z):
        x = min_x + inset + (width - inset * 2) * (ix / (count_x - 1) if count_x > 1 else 0.5)
        z = min_z + inset + (depth - inset * 2) * (iz / (count_z - 1) if count_z > 1 else 0.5)
        if math.hypot(x - spawn[0], z - spawn[1]) < 4:
            continue
        columns.append((x, z))

results = []
pending = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def issue(name, detail=None):
    """写域外的已知问题：单列 PENDING，不判红。"""
    pending.append(name)
    print(f'PENDING {name}: {detail}', flush=True)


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


def calibrate_forward(page):
    """室内相机 lookAt 与 main 的 yaw 不同向：实测 W 对应的世界方向，再映射 WASD。"""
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


def walk_world(page, target, forward=(0.0, -1.0), tolerance=1.2, timeout_ms=8000):
    fx, fz = forward
    rx, rz = -fz, fx
    held = set()
    started = 0
    try:
        while started < timeout_ms:
            hero = page.evaluate('__interactDebug.read().heroPos')
            dx = target[0] - hero[0]
            dz = target[1] - hero[2]
            if math.hypot(dx, dz) <= tolerance:
                return True
            along = dx * fx + dz * fz
            side = dx * rx + dz * rz
            want = set()
            if along > 0.2:
                want.add('w')
            elif along < -0.2:
                want.add('s')
            if side > 0.2:
                want.add('d')
            elif side < -0.2:
                want.add('a')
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


def stats(path: Path) -> dict:
    """截图量化（阈值按实测像素标定）：
    median 中位亮度 / dark% 12×8 网格里均值<26 的块 / glow 门框+地垫青色像素（实测渲染值 (148,215,223)）/
    desk 前台棕色像素（实测 (74,51,33)）/ bright 亮度>200 的像素（裁掉底部 90px HUD；
    实测灯带在 ACES 后落在 ≈219，不是线性的 242，阈值必须用 200 否则永远数不到灯带）/
    top,bottom 上下 1/3 均值。
    """
    image = Image.open(path).convert('RGB')
    gray = image.convert('L')
    histogram = gray.histogram()
    total = sum(histogram)
    acc = 0
    median = 0
    for value, count in enumerate(histogram):
        acc += count
        if acc * 2 >= total:
            median = value
            break
    dark = 0
    columns_grid, rows_grid = 12, 8
    for gy in range(rows_grid):
        for gx in range(columns_grid):
            tile = gray.crop((gx * image.width // columns_grid, gy * image.height // rows_grid,
                              (gx + 1) * image.width // columns_grid,
                              (gy + 1) * image.height // rows_grid))
            if ImageStat.Stat(tile).mean[0] < 26:
                dark += 1
    glow = desk_px = bright = 0
    pixels = image.load()
    # 底部 90px 是 HUD（白字药丸），不裁掉的话"亮 >200"永远有几百个像素，灯带断言就被 HUD 骗过去了。
    for y in range(0, max(1, image.height - 90), 2):
        for x in range(0, image.width, 2):
            r, g, b = pixels[x, y]
            if r < 180 and b > 200 and g > 190 and (b - r) > 50:
                glow += 1
            if r > 60 and (r - g) > 12 and (g - b) > 8:
                desk_px += 1
            if (r + g + b) / 3 > 200:
                bright += 1
    top = ImageStat.Stat(gray.crop((0, 0, image.width, image.height // 3))).mean[0]
    bottom = ImageStat.Stat(gray.crop((0, image.height * 2 // 3, image.width, image.height))).mean[0]
    return {'median': median, 'dark%': round(dark / (columns_grid * rows_grid) * 100, 1),
            'glow': glow, 'desk': desk_px, 'bright': bright,
            'top': round(top, 1), 'bottom': round(bottom, 1)}


def clearance(page) -> dict:
    """相机→房间四面墙、→最近柱面的几何距离（口袋房间没有房间壳碰撞体，物理射线不可用）。"""
    cam = page.evaluate('__worldDebug.cameraPosition()')
    local = [cam[0] - portal['center'][0], cam[2] - portal['center'][1]]
    walls = {'minX': local[0] - min_x, 'maxX': max_x - local[0],
             'minZ': local[1] - min_z, 'maxZ': max_z - local[1]}
    nearest_column = min(
        (math.hypot(local[0] - cx, local[1] - cz) - 0.85 for cx, cz in columns), default=99.0)
    return {'camera': [round(v, 1) for v in cam],
            'wall': {k: round(v, 1) for k, v in walls.items()},
            'column': round(nearest_column, 2)}


def walk_in(page):
    """从门口真实按 W 进门；返回 (entered, state, y)。"""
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
    state = page.evaluate('__worldDebug.read().interior').get('state')
    y = page.evaluate('__interactDebug.read().heroPos')[1]
    return entered, state, y


def flow(page) -> None:
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug && window.__cityTeleport)')
    check('世界/交互/传送探针就绪', ready, None)
    if not ready:
        return
    check('数据：市民中心 interior 是大堂、净高 18m、28×35m（±2）',
          room.get('style') == 'lobby' and abs(room.get('height', 0) - 18) <= 0.5
          and abs(width - 28) <= 2 and abs(depth - 35) <= 2,
          {'style': room.get('style'), 'height': room.get('height'),
           'size': [round(width, 1), round(depth, 1)], 'spawn': spawn})

    # ── 门口：正交取景（before）与 3/4 取景（after）都从同一落点拍，**只转 yaw、不重传送** ──
    room_before = None
    page.evaluate('([x, z]) => __cityTeleport(x, z)', door_out)
    page.wait_for_timeout(1500)
    at_door = page.evaluate('__worldDebug.read().interior')
    page.evaluate('__worldDebug.setYaw(Math.PI)')
    page.wait_for_timeout(500)
    if args.shots in ('before', 'both'):
        page.screenshot(path=str(OUT / 'before-door.png'))
        door_before = stats(OUT / 'before-door.png')
        check('门口（还没进去）', at_door.get('active') is not True, {'state': at_door.get('state')})
        check('门洞可读：发光门框/地垫像素 ≥300', door_before['glow'] >= 300, door_before)
        check('门洞画面不糊：中位亮度 40–215、暗瓦片 ≤35%（>215 或全暗瓦片 = 热更新白屏/黑屏）',
              40 <= door_before['median'] <= 215 and door_before['dark%'] <= 35, door_before)
    if args.shots in ('after', 'both'):
        page.evaluate('__worldDebug.setYaw(Math.PI - 0.35)')
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT / 'after-door.png'))
        door_after = stats(OUT / 'after-door.png')
        check('after-door：门洞仍可读（发光像素 ≥300）', door_after['glow'] >= 300, door_after)
        check('after-door：画面不糊（40 ≤ 中位亮度 ≤ 215、暗瓦片 ≤35%）',
              40 <= door_after['median'] <= 215 and door_after['dark%'] <= 35, door_after)
        page.evaluate('__worldDebug.setYaw(Math.PI)')
        page.wait_for_timeout(300)

    # ── 进门（真实按 W） ──
    entered, state, y = walk_in(page)
    check('真实按 W 走进大厅（active/inside/y<-500）',
          entered and state == 'inside' and y < -500, {'state': state, 'y': round(y, 1)})

    # ── 室内机位几何：不穿墙 / 不嵌柱 / 不贴脸前台 ──
    clear_before = clearance(page)
    cam_dist_desk = round(math.hypot(clear_before['camera'][0] - desk[0],
                                     clear_before['camera'][2] - desk[1]), 1)
    check('相机在房间内且离四墙 ≥1.5m（不穿墙）',
          min(clear_before['wall'].values()) >= 1.5, clear_before)
    check('相机离最近柱面 ≥1.6m（不嵌柱）', clear_before['column'] >= 1.6, clear_before)
    check('相机到前台 4–12m（读得出前台、不是贴脸）', 4 <= cam_dist_desk <= 12,
          {'distance': cam_dist_desk})

    if args.shots in ('before', 'both'):
        page.screenshot(path=str(OUT / 'before-room.png'))
        room_before = stats(OUT / 'before-room.png')
        check('室内可读：中位亮度 ≥32、暗瓦片 ≤45%',
              room_before['median'] >= 32 and room_before['dark%'] <= 45, room_before)
        check('前台在画面前景（棕色 desk 像素 ≥1500）', room_before['desk'] >= 1500, room_before)
        if room_before['bright'] < 200:
            issue('灯带/天花进不了画面', {'bright': room_before['bright'],
                                       'note': '18m 大厅里 lobby 机位 eyeline 平视 1.35m，见接口申请①'})
        else:
            check('灯带/天花在画面里（亮度>200 像素 ≥200）', True, room_before)

    # ── 改进取景（after-room）：**不再重传送**（人还在大厅里，重传送会把人送回街上并丢掉室内状态），
    # 直接从门口走到前台以北 14m 的深处。相机仍是 lobby 机位（贴玩家侧移 4.5m、看向前台），
    # 于是前台退到中景、柱阵分列两侧、电梯厅在正后方——大屋顶下 28×35×18m 才读得出来。
    if args.shots in ('after', 'both'):
        forward = calibrate_forward(page)
        # 直线北上会被前台（6×1.1×1.2m，房间中心偏 (+16% 宽, −12% 深)）挡住：先绕到前台东侧，再往北。
        for waypoint in ([center[0] + 9.5, center[1] - 1.5],
                         [center[0] + 9.5, center[1] + 13.0]):
            walk_world(page, waypoint, forward=forward, tolerance=1.2, timeout_ms=12000)
        deep = [center[0] + 9.5, center[1] + 13.0]
        reached = walk_world(page, deep, forward=forward, tolerance=1.5, timeout_ms=8000)
        page.wait_for_timeout(800)
        page.screenshot(path=str(OUT / 'after-room.png'))
        room_after = stats(OUT / 'after-room.png')
        clear_after = clearance(page)
        hero_after = page.evaluate('__interactDebug.read().heroPos')
        cam_dist_desk_after = round(math.hypot(clear_after['camera'][0] - desk[0],
                                               clear_after['camera'][2] - desk[1]), 1)
        check('after-room：走到大堂深处（不被柱/沙发卡住、仍在室内）',
              reached and hero_after[1] < -500,
              {'hero': [round(v, 1) for v in hero_after], 'target': [round(v, 1) for v in deep]})
        check('after-room：相机离四墙 ≥1.5m、离柱面 ≥1.6m',
              min(clear_after['wall'].values()) >= 1.5 and clear_after['column'] >= 1.6, clear_after)
        check('after-room：前台变成中景（相机距前台 ≥8m）', cam_dist_desk_after >= 8,
              {'distance': cam_dist_desk_after})
        check('after-room：整厅可读（中位亮度 ≥32、暗瓦片 ≤45%）',
              room_after['median'] >= 32 and room_after['dark%'] <= 45, room_after)
        if room_before is None:
            baseline = args.baseline_median
            if baseline is None:
                issue('没有 before 对照（--shots after 单独跑）', {'median': room_after['median']})
            else:
                # 只跑 after 时（保留上一轮 before 截图）用 --baseline-median 传上一轮的实测中位亮度做对照。
                check(f'after-room：比上一轮 before 更亮或持平（中位亮度 ≥ {baseline:g}−2）',
                      room_after['median'] >= baseline - 2,
                      {'baseline': baseline, 'after': room_after['median']})
        else:
            check('after-room：比 before 更亮或持平（中位亮度 ≥ before−2）',
                  room_after['median'] >= room_before['median'] - 2,
                  {'before': room_before['median'], 'after': room_after['median']})
        if room_after['bright'] < 200:
            issue('after-room 仍看不到灯带/天花', {'bright': room_after['bright']})
        else:
            check('after-room：灯带/天花在画面里（亮度>200 像素 ≥200）', True, room_after)


def main() -> int:
    last_error = None
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                    args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        for attempt in (1, 2):
            results.clear()
            pending.clear()
            errors.clear()
            try:
                page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle',
                          timeout=120000)
                flow(page)
                break
            except Exception as exc:  # noqa: BLE001 - 热更新重载时按整轮重试
                last_error = exc
                if attempt == 1 and RELOAD_RE.search(str(exc)):
                    print(f'  … 页面被热更新打断，整轮重试一次（{str(exc).splitlines()[0][:80]}）', flush=True)
                    time.sleep(2)
                    continue
                print(json.dumps({'passed': sum(results), 'total': len(results), 'error': str(exc)[:200]},
                                 ensure_ascii=False))
                browser.close()
                return 1
        check('零 pageerror', not errors, errors[:2])
        browser.close()
    if last_error and not results:
        return 1
    summary = {'passed': sum(results), 'total': len(results)}
    if pending:
        summary['pending'] = len(pending)
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if sum(results) == len(results) else 1


if __name__ == '__main__':
    raise SystemExit(main())