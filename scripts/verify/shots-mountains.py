# -*- coding: utf-8 -*-
"""7 座山地场景固定机位截图：每座山 2 张（aerial 俯瞰全景 + peak 登顶视角）。

## 为什么新建，而不是改 `probes/shoot-mountain.mjs`
`scripts/verify/probes/shoot-mountain.mjs` 是**探针不是门禁**：只拍 foot/peak，
输出到 gitignore 掉的 `tmp/world-shots/`，无断言、无失败退出码、无 manifest。
城市侧已经把这件事固化成 `scripts/verify/shots-all-cities.py`（aerial+street，
输出 `docs/shots/city-audit-20261212/` + manifest）。本脚本按同一套写法把山地
截图也固化成**正式脚本**：`docs/shots/mountain-audit-20261214/<scene>-{aerial,peak}.png`
+ `manifest.json`，每张图前都带断言。

## 机位只用 runtime 自己的手段（不写 camera hack）
1. **aerial（俯瞰全景）**：点信息卡里的「鸟瞰街区」进入 runtime 的飞行视角，
   闭环 aim 到场景 `bounds` 中心方向、pitch -0.20，再 `Shift+W` 沿视线飞固定秒数；
2. **peak（登顶视角）**：退出飞行回步行 → 传送到 DEM 最高格（**传两次**：
   第一次那片还没加载，`terrainHeightAt` 返回 null，会掉进山体，见 WORLD.md §3.5）→
   再点「鸟瞰街区」把相机升到峰顶上方 → 闭环 aim 朝山体中心、pitch -0.60（俯看，
   避开纯天空）→ `Shift+W` 飞 1.5s → 拍。
   为什么峰顶用鸟瞰机位而不是第一人称：本世界是第三人称环绕相机（距离 6m），
   站在光秃的峰顶帽上平视时，角色几乎占满画面、四周只剩天空（实测第一版就是这样）。
   升到峰顶上方俯看才能拍到山体轮廓与步道网络——这才是"登顶后看到的东西"。
   转向是**闭环**的：读 `__worldDebug.read().camera.yaw` 与目标方位角差，按灵敏度换算
   像素再拖，最多迭代 6 次，不依赖"拖 500px 大概转 90°"这种脆弱假设。

## 每张图前断言（任一失败就不写文件，删掉临时图，记 FAIL 继续下一个）
- WebGL2 上下文没有丢失（`isContextLost() === false`）；
- `physicsSteps` 拍完再读一次，必须真的在涨；
- **地形 mesh 存在**：`__cityThreeScene` 里 `tile-<r>_<c>-terrain` 节点数 > 0
  （真实节点名用 `tmp/b2-probe-debug.py` 探到，前缀 `tile-`、后缀 `-terrain`）；
- 机位朝向合理：相机 yaw 与目标 yaw 差 ≤ 0.15、pitch 与目标差 ≤ 0.12；
- peak 额外断言：角色确实落在峰顶附近（水平距峰 ≤ 60m 且 |y − DEM 峰高| ≤ 30m）；
- 文件 ≥ 20KB（否则画面大概空/黑）。

## 单场景守护
- boot 超过 60s → `FAIL(boot timeout)`；同一页面累计 2 次 `pageerror` → `FAIL(pageerror)`；
- 断言失败 / 超时都继续下一个场景，不卡死。

用法（先在 world 下起 dev，端口 5200；Playwright 需在 PATH 的 python 里）：
    cd world && npm run dev -- --port 5200
    python scripts/verify/shots-mountains.py
    python scripts/verify/shots-mountains.py --only wutongshan,baiyunshan   # 只补拍几座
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

# 7 座山（顺序与 verify-mountain-*.mjs 的默认名单一致，方便对照）。
ALL_SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
              'danxiashan', 'xiqueshan', 'fenghuangshan']

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--software', action='store_true', help='SwiftShader 仅用于功能验证，不能代表 GPU 性能')
parser.add_argument('--out', type=Path, default=ROOT / 'docs/shots/mountain-audit-20261214')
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


def terrain_mesh_count(page):
    """真实地形节点名：`tile-<r>_<c>-terrain`（探针实测，见 tmp/b2-probe-debug.py）。"""
    return page.evaluate('''() => {
      const scene = window.__cityThreeScene;
      let count = 0;
      scene?.traverse?.(object => {
        if (object.name && object.name.includes('terrain') && object.geometry) count++;
      });
      return count;
    }''')


def collapse_panel(page):
    page.evaluate('document.querySelector("#city-info")?.setAttribute("data-collapsed","true")')
    page.wait_for_timeout(300)


def hide_chrome(page):
    """隐藏 dev HUD / 场景导航 / 飞行提示 / 游戏 HUD，让画面只剩世界本身。"""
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
    """读场景 bounds / spawn / elevation（7 座山都是 tileOnly，读 index.json）。"""
    data = json.loads((WORLD / 'assets/city' / scene / 'index.json').read_text(encoding='utf-8'))
    return {'bounds': data['bounds'], 'spawn': data.get('spawn'),
            'elevation': data.get('elevation'), 'name': data.get('name')}


def peak_of(scene):
    """从瓦片里找 DEM 最高顶点格（坐标与高度），用作登顶传送与落点断言。"""
    index = json.loads((WORLD / 'assets/city' / scene / 'index.json').read_text(encoding='utf-8'))
    best = {'h': -float('inf'), 'x': index['spawn'][0], 'z': index['spawn'][2]}
    for tile in index['tiles']:
        payload = json.loads((WORLD / 'assets/city' / scene / tile['file']).read_text(encoding='utf-8'))
        terrain = payload.get('terrain')
        if not terrain:
            continue
        steps, grid_m, ox, oz, heights = (terrain['steps'], terrain['gridM'],
                                          terrain['originX'], terrain['originZ'], terrain['heights'])
        for row in range(steps):
            for col in range(steps):
                value = heights[row * steps + col]
                if value > best['h']:
                    best = {'h': value, 'x': ox + col * grid_m, 'z': oz + row * grid_m}
    return best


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
        # 等出生 3×3 瓦片进来，并至少有一片地形 mesh（山地判据：出生预取片里有 terrain）。
        page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=60000)
        page.wait_for_function('''() => {
          const scene = window.__cityThreeScene;
          let count = 0;
          scene?.traverse?.(o => { if (o.name && o.name.includes('terrain') && o.geometry) count++; });
          return count > 0;
        }''', timeout=60000)
        page.wait_for_timeout(1500)
    except Exception as error:  # noqa: BLE001
        if len(errors) >= 2:
            raise PageErrors('; '.join(errors[-2:]))
        raise BootTimeout(str(error).splitlines()[0])
    boot_ms = int((time.time() - started) * 1000)
    if boot_ms > BOOT_BUDGET_S * 1000:
        raise BootTimeout(f'{boot_ms / 1000:.0f}s > {BOOT_BUDGET_S:.0f}s')
    if len(errors) >= 2:
        raise PageErrors('; '.join(errors[-2:]))
    return boot_ms


def capture(page, scene, view, expect_yaw, expect_pitch, peak=None):
    """拍一张：断言全过才保留文件；任一断言失败删掉已拍图并抛 AssertionFail。

    peak 不为 None 时，额外断言"角色确实落在峰顶附近"。
    """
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

    state = eval_retry(page, '''() => {
      const scene = window.__cityThreeScene;
      let terrainMeshes = 0;
      scene?.traverse?.(o => { if (o.name && o.name.includes('terrain') && o.geometry) terrainMeshes++; });
      return {
        camera: __worldDebug.read().camera,
        physicsSteps: __worldDebug.read().physicsSteps,
        drawCalls: __worldDebug.read().drawCalls,
        triangles: __worldDebug.read().triangles,
        tilesLoaded: __worldDebug.read().tilesLoaded ?? 0,
        terrainMeshes,
        panelCollapsed: document.querySelector('#city-info')?.dataset.collapsed ?? null,
        webglLost: document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() ?? null,
        heroPos: __interactDebug.read().heroPos,
      };
    }''')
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
    if state['terrainMeshes'] <= 0:
        fail(f'没有地形 mesh（tile-*-terrain 节点数 {state["terrainMeshes"]}）')
    if state['panelCollapsed'] != 'true':
        fail(f'#city-info 没折叠（data-collapsed={state["panelCollapsed"]}）')
    if abs(norm_yaw(state['camera']['yaw'] - expect_yaw)) > 0.15:
        fail(f'机位 yaw 没对准：实际 {state["camera"]["yaw"]}, 期望 {expect_yaw:.2f}')
    if abs(state['camera']['pitch'] - expect_pitch) > 0.12:
        fail(f'机位 pitch 不合理：实际 {state["camera"]["pitch"]}, 期望 {expect_pitch:.2f}')
    if peak is not None:
        hp = state['heroPos']
        horiz = math.hypot(hp[0] - peak['x'], hp[2] - peak['z'])
        dy = hp[1] - peak['h']
        if horiz > 60.0 or abs(dy) > 30.0:
            fail(f'没落在峰顶附近：水平距 {horiz:.0f}m、高差 {dy:+.1f}m（DEM 峰高 {peak["h"]:.0f}m）')

    print(f'  shot {path.name}  {size // 1024}KB  yaw={state["camera"]["yaw"]} '
          f'pitch={state["camera"]["pitch"]} terrainMeshes={state["terrainMeshes"]} '
          f'tris={state["triangles"]} draw={state["drawCalls"]}', flush=True)
    return {'file': str(path.relative_to(ROOT)),
            'bytes': size,
            'camera': state['camera'],
            'heroPos': [round(v, 2) for v in state['heroPos']],
            'terrainMeshes': state['terrainMeshes'],
            'triangles': state['triangles'],
            'drawCalls': state['drawCalls'],
            'tilesLoaded': state['tilesLoaded']}


def teleport_to_peak(page, peak):
    """传送到峰顶并**确认真的落地**（WORLD.md §3.5：必须传两次 + 等碰撞 bake）。

    为什么不能只"传一次 + 死等固定秒数"：峰顶那片地形/碰撞是流式加载 + 帧循环里 bake 的，
    拉长固定等待在不同山上表现不同——2026-12-14 实测 luofushan/baiyunshan 首次就是这样
    掉进了山体（角色 y 比 DEM 峰高低 700m，因为碰撞还没 bake，一直往下掉）。
    这里改成**按落地结果轮询**：每 1.2s 重传一次，直到 `__terrainProbe(峰)` 非 null 且
    `heroPos.y` 连续两次都落在峰高 ±25m 内，才算落地。最多试 40 次（约 48s）。
    """
    tolerance = 25.0
    for _ in range(40):
        page.evaluate('([x, z]) => window.__cityTeleport?.(x, z)', [peak['x'], peak['z']])
        page.wait_for_timeout(1200)
        probe = page.evaluate('([x, z]) => window.__terrainProbe?.(x, z) ?? null', [peak['x'], peak['z']])
        hp = page.evaluate('__interactDebug.read().heroPos')
        if probe is not None and hp is not None and abs(hp[1] - peak['h']) <= tolerance:
            page.wait_for_timeout(1200)
            hp2 = page.evaluate('__interactDebug.read().heroPos')
            if hp2 is not None and abs(hp2[1] - peak['h']) <= tolerance:
                return
    # 兜底：再传一次，让 capture 的落点断言去判（不在这里假装成功）
    page.evaluate('([x, z]) => window.__cityTeleport?.(x, z)', [peak['x'], peak['z']])
    page.wait_for_timeout(2000)


def shoot_scene(page, scene, errors):
    """一座山：aerial + peak 两张。"""
    boot_ms = boot(page, scene, errors)
    meta = read_scene_meta(scene)
    peak = peak_of(scene)
    cx, cz = bounds_center(meta['bounds'])
    print(f'  boot {boot_ms / 1000:.1f}s  bounds_center=({cx:.0f}, {cz:.0f})  '
          f'peak=({peak["x"]:.0f}, {peak["z"]:.0f}, {peak["h"]:.0f}m)', flush=True)

    # ── aerial：进入鸟瞰 → 闭环 aim 到 bounds 中心方向、pitch -0.20 → Shift+W 飞固定秒数
    toggle_overview(page, True)
    pos = camera_position(page)
    aerial_yaw = math.atan2(-(cx - pos[0]), -(cz - pos[2]))
    aerial_pitch = -0.20
    aim(page, yaw=aerial_yaw, pitch=aerial_pitch)
    fly_forward(page, args.fly_seconds)
    aerial = capture(page, scene, 'aerial', expect_yaw=aerial_yaw, expect_pitch=aerial_pitch)

    # ── peak：退出飞行回步行 → 传送到峰顶（传两次）→ 升到峰顶上方俯看山体与步道 → 拍
    toggle_overview(page, False)
    teleport_to_peak(page, peak)
    toggle_overview(page, True)
    peak_pos = camera_position(page)
    peak_yaw = math.atan2(-(cx - peak_pos[0]), -(cz - peak_pos[2]))
    peak_pitch = -0.60
    aim(page, yaw=peak_yaw, pitch=peak_pitch)
    fly_forward(page, 1.5)
    peak_shot = capture(page, scene, 'peak', expect_yaw=peak_yaw, expect_pitch=peak_pitch, peak=peak)

    return {'bootMs': boot_ms, 'meta': {'name': meta['name']}, 'aerial': aerial, 'peak': peak_shot}


def main():
    launch = json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ], cwd=WORLD, text=True))
    print(f"# shots-mountains  url={args.url}  out={args.out.relative_to(ROOT).as_posix()}  "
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
                        'name': result['meta']['name'],
                        'aerial': result['aerial']['file'],
                        'peak': result['peak']['file'],
                        'ok': True,
                        'bootMs': result['bootMs'],
                        'triangles': result['aerial']['triangles'],
                        'drawCall': result['aerial']['drawCalls'],
                    })
                    print(f'  OK {scene}  aerial+peak  2 张', flush=True)
                finally:
                    page.close()
        finally:
            browser.close()

    out_path = args.out / 'manifest.json'
    # 与既有清单**合并**（按 scene 覆盖）：`--only wutongshan` 补拍不该抹掉其它 6 座。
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
        'script': 'scripts/verify/shots-mountains.py',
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
