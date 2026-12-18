# -*- coding: utf-8 -*-
"""全城 21 场景固定机位截图：每个场景 2 张（aerial 全景 + street 街景）。

## 为什么新建，而不是改 `shots-city.py`
`scripts/verify/shots-city.py` 是**福田 / 南山 / 深圳湾大桥**三个场景的精细机位
（入口 / 首层带 / 近塔 / 室内门口 / 桥头），它的输出命名（`<scene>-<view>-<date>.png`）
和清单（`world/tmp/shots-<date>.json`）是给"形体对照"用的**固定契约**，已被文档引用。
本轮要的是 21 场景统一的 aerial/street 两张 + `docs/shots/city-audit-20261212/manifest.json`，
命名 / 目录 / 清单 schema 全都不同。把两套契约混进同一个脚本会互相搅乱，
所以这里**新建**一个脚本，只复用原脚本的 helper（`eval_retry` / `collapse_panel` /
`hide_chrome` / `toggle_overview` / `aim` / `fly_forward` / `wait_ready` 的等价实现）。

## 机位只用这三种手段（与 shots-city.py 同源，不写 camera hack）
1. **出生点**：`?scene=<scene>` 加载，玩家站在数据给的 spawn 上；
2. **「鸟瞰街区」按钮**：点信息卡里的按钮，进入 runtime 自己的飞行视角；
3. **闭环 aim + Shift+W**：
   - aerial：进入鸟瞰后，闭环把 yaw 转到该场景 `bounds` 中心方向、pitch 固定 -0.10，
     再 `Shift+W` 飞固定秒数（≈3s）；
   - street：退出飞行回步行，先把 yaw 转到 bounds 中心方向，再向右扫 45° 停一次，拍。
   转向是**闭环**的：读 `__worldDebug.read().camera.yaw` 与目标方位角的差，按灵敏度
   换算像素再拖，最多迭代 6 次——不依赖"拖 500px 大概转 90°"这种脆弱假设。

## 每张图都带断言
截图前读 `__worldDebug`：WebGL2 上下文没有丢失、`physicsSteps` 在增长、机位 yaw 朝向目标。
任一断言失败就不写文件（删掉已拍的临时文件），记 FAIL 继续下一个场景。

## 单场景守护
- boot 超过 60s → `FAIL(boot timeout)`；
- 同一页面累计 2 次 `pageerror` → `FAIL(pageerror)`；
断言失败 / 超时都继续下一个场景，不卡死。

用法（先在 world 下起 dev，端口 5200）：
    cd world && npm run dev -- --port 5200
    python scripts/verify/shots-all-cities.py
    python scripts/verify/shots-all-cities.py --only futian,baoan      # 只补拍几个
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
SENSITIVITY = 0.0032  # orbitBy 默认灵敏度（camera.ts: orbitBy(dx, dy, sensitivity = 0.0032)）
VIEWPORT = {'width': 1280, 'height': 800}
BOOT_BUDGET_S = 60.0
FLY_SECONDS = 3.0

# 33 个目标场景（32 个瓦片城 + 1 个单 JSON szbay）。
ALL_SCENES = [
    'futian', 'nanshan', 'nanshan-wide', 'baoan', 'baoan-pilot', 'longgang', 'longhua',
    'luohu', 'qianhai', 'shenzhen-central', 'zhongshan', 'guangzhou', 'zhuhai', 'zhanjiang',
    'foshan', 'dongguan', 'huizhou', 'jiangmen', 'hongkong', 'macau', 'shantou', 'shaoguan',
    'zhaoqing', 'maoming', 'meizhou', 'shanwei', 'heyuan', 'yangjiang', 'qingyuan', 'chaozhou',
    'jieyang', 'yunfu', 'szbay',
]

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--software', action='store_true', help='SwiftShader 仅用于功能验证，不能代表 GPU 性能')
parser.add_argument('--out', type=Path, default=ROOT / 'docs/shots/city-audit-20261212')
parser.add_argument('--only', default=','.join(ALL_SCENES))
parser.add_argument('--fly-seconds', type=float, default=FLY_SECONDS)
args = parser.parse_args()
args.out.mkdir(parents=True, exist_ok=True)
ONLY = [s.strip() for s in args.only.split(',') if s.strip()]


def norm_yaw(value):
    """归一化到 (-π, π]。"""
    return (value + math.pi) % (2 * math.pi) - math.pi


def eval_retry(page, expression, arg='__noarg', attempts=6):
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


def collapse_panel(page):
    page.evaluate('document.querySelector("#city-info")?.setAttribute("data-collapsed","true")')
    page.wait_for_timeout(300)


def hide_chrome(page):
    """隐藏 dev HUD / 场景导航 / 飞行提示 / 游戏 HUD，让画面只剩世界本身。

    比 `shots-city.py` 多藏了一批**游戏内 HUD**（本轮的审计图要干净）：
      - `#aio-keys`：左下角按键提示条（"V 手机 Tab 地图 …"）
      - `#aio-prompt`：屏幕中央的交互提示（"按 E …"）
      - `#aio-subtitles`：AI 角色对话气泡
      - `#aio-subtitle-history`：字幕历史面板（H）
      - `#aio-model-trigger` / `#aio-model-picker`：右下角"模型选择 K"入口与其面板
      - `#aio-onboarding` / `#aio-memorial` / `#aio-delivery-entry`：开场引导 / 纪念 / 外卖入口浮层
    这些全是**非世界内容**，display:none 不改任何场景/相机/物理状态。
    """
    page.evaluate('''() => {
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info-reopen',
                              '#city-nav', '#city-pick', '#aio-keys', '#aio-prompt', '#aio-vehicle-prompt',
                              '#aio-subtitles', '#aio-subtitle-history', '#aio-model-trigger',
                              '#aio-model-picker', '#aio-onboarding', '#aio-memorial',
                              '#aio-delivery-entry']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }''')
    page.wait_for_timeout(120)


def toggle_overview(page, want):
    """点信息卡里的「鸟瞰街区 / 返回步行」按钮（runtime 自己的视角切换）。"""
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
    page.wait_for_timeout(2200)


def camera(page):
    return eval_retry(page, '__worldDebug.read().camera')


def camera_position(page):
    return eval_retry(page, '__worldDebug.cameraPosition()')


def hero(page):
    return eval_retry(page, '__interactDebug.read().heroPos')


def drag(page, dx, dy):
    """右键拖拽 = 用户真实的转视角手势（camera.ts 未锁定指针时的降级路径）。"""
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
    for _ in range(6):
        current = camera(page)
        need_yaw = None if yaw is None else norm_yaw(yaw - current['yaw'])
        need_pitch = None if pitch is None else pitch - current['pitch']
        yaw_ok = need_yaw is None or abs(need_yaw) < tolerance
        pitch_ok = need_pitch is None or abs(need_pitch) < tolerance
        if yaw_ok and pitch_ok:
            return current
        dx = 0 if need_yaw is None else -need_yaw / SENSITIVITY
        dy = 0 if need_pitch is None else need_pitch / SENSITIVITY
        scale = max(abs(dx), abs(dy), 420) / 420 if max(abs(dx), abs(dy)) > 420 else 1
        drag(page, dx / scale, dy / scale)
    return camera(page)


def fly_forward(page, seconds):
    """鸟瞰模式前进：`Shift+W` 沿相机视线飞（runtime 自己的飞行控制）。"""
    page.keyboard.down('Shift')
    page.keyboard.down('w')
    page.wait_for_timeout(int(seconds * 1000))
    page.keyboard.up('w')
    page.keyboard.up('Shift')
    page.wait_for_timeout(700)


def read_scene_meta(scene):
    """读场景 bounds / spawn / 数据源。瓦片场景读 index.json，单 JSON 场景读 <scene>.json。"""
    index_path = WORLD / 'assets/city' / scene / 'index.json'
    if index_path.exists():
        try:
            data = json.loads(index_path.read_text(encoding='utf-8'))
            return {'source': 'index', 'bounds': data['bounds'], 'spawn': data.get('spawn'),
                    'counts': data.get('counts')}
        except Exception:  # noqa: BLE001 —— 索引坏了就退到单 JSON
            pass
    single_path = WORLD / 'assets/city' / f'{scene}.json'
    data = json.loads(single_path.read_text(encoding='utf-8'))
    return {'source': 'single', 'bounds': data['bounds'], 'spawn': data.get('spawn'),
            'counts': {'buildings': len(data.get('buildings') or [])}}


def bounds_center(bounds):
    return ((bounds[0] + bounds[2]) / 2.0, (bounds[1] + bounds[3]) / 2.0)


class BootTimeout(Exception):
    pass


class PageErrors(Exception):
    pass


class AssertionFail(Exception):
    pass


def boot(page, scene, errors):
    """加载场景到"真的在跑"，超过 BOOT_BUDGET_S 记 boot timeout。"""
    started = time.time()
    url = args.url + '?scene=' + scene
    try:
        page.goto(url, wait_until='domcontentloaded', timeout=60000)
        page.wait_for_function('window.__worldDebug && window.__interactDebug && document.querySelector("#city-info")',
                               timeout=60000)
        page.wait_for_function("document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() === false",
                               timeout=30000)
        page.wait_for_function('__worldDebug.read().physicsSteps > 30', timeout=60000)
        # 瓦片场景再等出生 3×3 瓦片进来（单 JSON szbay 没有 tilesLoaded，跳过）。
        meta = read_scene_meta(scene)
        if meta['source'] == 'index':
            page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=60000)
        page.wait_for_timeout(1200)
    except Exception as error:  # noqa: BLE001
        if len(errors) >= 2:
            raise PageErrors('; '.join(errors[-2:]))
        raise BootTimeout(str(error).splitlines()[0])
    boot_ms = int((time.time() - started) * 1000)
    if boot_ms > BOOT_BUDGET_S * 1000:
        raise BootTimeout(f'{boot_ms / 1000:.0f}s > {BOOT_BUDGET_S:.0f}s')
    if len(errors) >= 2:
        raise PageErrors('; '.join(errors[-2:]))
    return boot_ms, meta


def capture(page, scene, view, note, expect_yaw):
    """拍一张：断言全过才保留文件；任一断言失败删掉已拍图并抛 AssertionFail。"""
    path = args.out / f'{scene}-{view}.png'
    size = 0
    for _ in range(3):
        collapse_panel(page)
        hide_chrome(page)
        page.wait_for_function('__worldDebug.read().physicsSteps > 120', timeout=90000)
        page.wait_for_timeout(400)
        page.screenshot(path=str(path))
        size = path.stat().st_size
        if size >= 20000:
            break
        page.wait_for_timeout(2500)

    state = eval_retry(page, '''() => ({
      camera: __worldDebug.read().camera,
      physicsSteps: __worldDebug.read().physicsSteps,
      drawCalls: __worldDebug.read().drawCalls,
      triangles: __worldDebug.read().triangles,
      tilesLoaded: __worldDebug.read().tilesLoaded ?? 0,
      panelCollapsed: document.querySelector('#city-info')?.dataset.collapsed ?? null,
      webglLost: document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() ?? null,
      heroPos: __interactDebug.read().heroPos,
    })''')
    # physicsSteps 必须真的在涨（拍完再读一次）
    time.sleep(0.5)
    after = eval_retry(page, '__worldDebug.read().physicsSteps')

    def fail(reason):
        try:
            path.unlink()
        except OSError:
            pass
        raise AssertionFail(reason)

    if state['webglLost'] is not False:
        fail('WebGL2 上下文丢失（isContextLost != false）')
    if after <= state['physicsSteps']:
        fail(f'physicsSteps 没在涨（{state["physicsSteps"]} → {after}）')
    if size < 20000:
        fail(f'{path.name} 只有 {size} 字节，画面大概空白/全黑')
    if state['panelCollapsed'] != 'true':
        fail(f'#city-info 没折叠（data-collapsed={state["panelCollapsed"]}）')
    if abs(norm_yaw(state['camera']['yaw'] - expect_yaw)) > 0.15:
        fail(f'机位 yaw 没对准：实际 {state["camera"]["yaw"]}, 期望 {expect_yaw:.2f}')
    print(f'  shot {path.name}  {size // 1024}KB  yaw={state["camera"]["yaw"]} '
          f'pitch={state["camera"]["pitch"]} tris={state["triangles"]} draw={state["drawCalls"]}', flush=True)
    return {'file': str(path.relative_to(ROOT)),
            'bytes': size,
            'camera': state['camera'],
            'heroPos': [round(v, 2) for v in state['heroPos']],
            'triangles': state['triangles'],
            'drawCalls': state['drawCalls'],
            'tilesLoaded': state['tilesLoaded']}


def clear_ahead(page, hp, yaw_rad, dist=40.0):
    """从玩家眼睛高度朝 yaw 方向打一条 40m 物理射线，返回撞墙距离（米），未命中返回 None。

    用途：出生点可能正对着一面墙（例如 luohu，街道被楼体挡住只剩一片灰墙）。
    用这条射线挑一个"前方没有近墙"的朝向拍街景，避免交出一张全是墙面的废图。
    物理碰撞只覆盖出生点附近 LOD0 瓦片，足够判断脚下街道方向。
    """
    try:
        return page.evaluate('([f, t]) => __worldDebug.raycast(f, t)', [
            [hp[0], hp[1] + 1.6, hp[2]],
            [hp[0] - math.sin(yaw_rad) * dist, hp[1] + 1.6, hp[2] - math.cos(yaw_rad) * dist],
        ])
    except Exception:  # noqa: BLE001 —— 射线读不到就当作"未知"，不阻塞
        return None


def pick_street_yaw(page, hp, base_yaw):
    """街景朝向：优先"朝 bounds 中心再右扫 45°"；若正对近墙（<18m），改挑最通畅的方向。

    为什么要有兜底：任务给的通用机位是"出生点 + 扫 45°"，但个别场景出生点贴着楼
    （实测 luohu 出生点前方 ~5m 就是墙，拍出来整屏灰墙）。用物理射线在 8 个等角方向里
    挑"前方 40m 内无近墙"的那个，画面才是一张能看的街景。未受阻时与原规则完全一致。
    """
    primary = norm_yaw(base_yaw + math.radians(45))
    primary_hit = clear_ahead(page, hp, primary)
    if primary_hit is None or primary_hit >= 18.0:
        return primary, primary_hit
    best_yaw, best_score = primary, (100.0 if primary_hit is None else primary_hit)
    for offset in (0, -45, 90, -90, 135, -135, 180):
        yaw = norm_yaw(base_yaw + math.radians(offset))
        hit = clear_ahead(page, hp, yaw)
        score = 100.0 if hit is None else hit
        if score > best_score:
            best_yaw, best_score = yaw, score
    print(f'  街景主方向前方 {primary_hit:.0f}m 有墙 → 改用最通畅方向 {best_yaw:.2f}（{best_score:.0f}m）', flush=True)
    return best_yaw, best_score


def shoot_scene(page, scene, errors):
    """一个场景：aerial + street 两张。"""
    boot_ms, meta = boot(page, scene, errors)
    cx, cz = bounds_center(meta['bounds'])
    print(f'  boot {boot_ms / 1000:.1f}s  bounds_center=({cx:.0f}, {cz:.0f})  source={meta["source"]}', flush=True)

    # ── aerial：进入鸟瞰 → 闭环 aim 到 bounds 中心方向、pitch -0.10 → Shift+W 飞固定秒数
    toggle_overview(page, True)
    pos = camera_position(page)
    aerial_yaw = math.atan2(-(cx - pos[0]), -(cz - pos[2]))
    aim(page, yaw=aerial_yaw, pitch=-0.10)
    fly_forward(page, args.fly_seconds)
    aerial = capture(page, scene, 'aerial',
                     f'鸟瞰街区按钮 + Shift+W 朝 bounds 中心飞 {args.fly_seconds:.0f}s（pitch -0.10）',
                     expect_yaw=aerial_yaw)

    # ── street：退出飞行回步行 → yaw 转向 bounds 中心 → 向右扫 45°（正对墙时换通畅方向）→ 拍
    toggle_overview(page, False)
    hp = hero(page)
    base_yaw = math.atan2(-(cx - hp[0]), -(cz - hp[2]))
    street_yaw, _ = pick_street_yaw(page, hp, base_yaw)
    aim(page, yaw=street_yaw, pitch=-0.02)
    street = capture(page, scene, 'street',
                     '出生点步行视角，转向 bounds 中心后再向右扫 45°（正对墙时改用最通畅方向）',
                     expect_yaw=street_yaw)

    return {'bootMs': boot_ms, 'aerial': aerial, 'street': street}


def main():
    launch = json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ], cwd=WORLD, text=True))
    print(f"# shots-all-cities  url={args.url}  out={args.out.relative_to(ROOT).as_posix()}  "
          f"scenes={len(ONLY)}  viewport={VIEWPORT['width']}x{VIEWPORT['height']}", flush=True)

    scenes_out = []
    failed = []
    with sync_playwright() as p:
        launch_args = launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a]
        if not args.software and platform.system() == 'Windows':
            launch_args.append('--use-angle=d3d11')
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'], args=launch_args)
        try:
            for scene in ONLY:
                print(f'[{scene}]', flush=True)
                page = browser.new_page(viewport=VIEWPORT)
                errors = []
                page.on('pageerror', lambda error, bag=errors: bag.append(str(error)))
                try:
                    result = shoot_scene(page, scene, errors)
                except BootTimeout as error:
                    print(f'  FAIL(boot timeout) {scene}: {error}', flush=True)
                    failed.append({'scene': scene, 'reason': f'boot timeout: {error}'})
                except PageErrors as error:
                    print(f'  FAIL(pageerror) {scene}: {error}', flush=True)
                    failed.append({'scene': scene, 'reason': f'pageerror: {error}'})
                except AssertionFail as error:
                    print(f'  FAIL {scene}: {error}', flush=True)
                    failed.append({'scene': scene, 'reason': f'assert: {error}'})
                except Exception as error:  # noqa: BLE001 —— 任何单场景异常都不该拖垮整轮
                    print(f'  FAIL {scene}: {type(error).__name__}: {error}', flush=True)
                    failed.append({'scene': scene, 'reason': f'{type(error).__name__}: {error}'})
                else:
                    scenes_out.append({
                        'scene': scene,
                        'aerial': result['aerial']['file'],
                        'street': result['street']['file'],
                        'ok': True,
                        'bootMs': result['bootMs'],
                        'triangles': result['aerial']['triangles'],
                        'drawCall': result['aerial']['drawCalls'],
                    })
                    print(f'  OK {scene}  aerial+street  2 张', flush=True)
                finally:
                    page.close()
        finally:
            browser.close()

    out_path = args.out / 'manifest.json'
    # 与既有清单**合并**（按 scene 覆盖）：`--only luohu` 补拍一张不该把其它 20 个场景的记录抹掉。
    scenes_by_key = {}
    failed_by_key = {}
    if out_path.exists():
        try:
            old = json.loads(out_path.read_text(encoding='utf-8'))
            for entry in old.get('scenes', []):
                scenes_by_key[entry['scene']] = entry
            for entry in old.get('failed', []):
                key = entry['scene'] if isinstance(entry, dict) else str(entry).split(':')[0].strip()
                failed_by_key[key] = entry
        except Exception:  # noqa: BLE001 —— 旧清单坏了就重写，不影响本次结果
            scenes_by_key, failed_by_key = {}, {}
    for entry in scenes_out:
        scenes_by_key[entry['scene']] = entry
        failed_by_key.pop(entry['scene'], None)
    for entry in failed:
        failed_by_key[entry['scene']] = entry
        scenes_by_key.pop(entry['scene'], None)
    order = {name: index for index, name in enumerate(ALL_SCENES)}
    merged_scenes = sorted(scenes_by_key.values(), key=lambda e: order.get(e['scene'], 999))
    merged_failed = sorted(failed_by_key.values(),
                           key=lambda e: order.get(e.get('scene') if isinstance(e, dict) else str(e), 999))
    manifest = {
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'url': args.url,
        'viewport': VIEWPORT,
        'scenes': merged_scenes,
        'failed': merged_failed,
    }
    out_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'\nDONE  ok={len(merged_scenes)}  failed={len(merged_failed)}  '
          f'manifest={out_path.relative_to(ROOT).as_posix()}', flush=True)
    for entry in merged_failed:
        print(f'  FAILED {entry["scene"]}: {entry["reason"]}', flush=True)


if __name__ == '__main__':
    main()
