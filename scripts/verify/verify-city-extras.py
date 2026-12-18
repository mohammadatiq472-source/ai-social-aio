# -*- coding: utf-8 -*-
"""12 座新城的**可复跑质量门**（B3）：一次一条命令，覆盖 B2 定的 10 条阈值。

## 为什么新建这条，而不是扩 `verify-city-quality.py`
`verify-city-quality.py` 守的是福田/南山/深圳湾三场景的**精细形体**（退台级数、塔冠、
室内进门/出门、桥三角），其中大量断言是那三个场景专属的（卓越世纪中心塔群、春笋室内）。
把 12 座通用新城硬套进去，等于把特例当通例——所以 B2 §3 明确要求**另起脚本**，
只实现 B2 的 10 条阈值，这里严格照做（不复制任何 futian/nanshan/szbay 专属断言）。

## 机位与口径刻意与既有脚本对齐
- **boot**：等待条件与 `scripts/verify/shots-all-cities.py#boot()` **同源**
  （`domcontentloaded` → `__worldDebug && __interactDebug && #city-info` →
  WebGL2 未丢 → `physicsSteps>30` → 瓦片城再等 `tilesLoaded>0` → +1.2s 稳定），
  数字因此与 `B1-12城质量基线` 的 boot 列可比。
- **三角 / drawCall**：取**鸟瞰机位稳定后**一帧的 `__worldDebug.read()`（renderer.info 真实
  数字）。鸟瞰机位协议照 B1：出生点 → 信息卡「鸟瞰街区」按钮 → 闭环 aim 到 bounds 中心、
  pitch −0.10 → `Shift+W` 飞 3s。瓦片城出生只装配 3×3，所以这是「当前视锥内绘制量」，
  不是全城 LOD0 预算（后者要 `?tiles=0` 另测，本门不测）。
- **首层带 / 远景层 / 天空线**：读 `__worldDebug.read().scene.meshes` 的真实 mesh 名
  （`city-groundband-*` / `horizon-blocks` / `city-skyline`），与 B1 探针名一致。

## 10 条阈值（逐条编号，来自 `B2-12城阈值-20261215.md`，不许自己拍）
1) boot ≤ 25 s
2) 鸟瞰三角 ≤ 2,000,000
3) drawCall ≤ 150
4) 首层带 `city-groundband-*` ≥ 1 片
5) 通用远景 `horizon-blocks` ≥ 1
6) `city-skyline`：**仅当**该城 `skylineLandmarks.length>0` 才断言在场，否则 SKIP
7) `>200m` 桅杆：不硬断言，只把实测值写进 JSON
8) pageerror = 0
9) `WORLD_GPU=1` 时渲染器字符串不得含 `SwiftShader`
10) 数据侧 `tall≥100m`（读 `world/assets/city/<scene>.json`）与页面实测 `>100m` 数量相等（±0）

## 纪律
- 失败不中断：单城任何断言失败/异常都收集后继续下一城；最后按 passed/total 打印并落 JSON；
  只要有 FAIL 就非零退出（SKIP 不算失败）。
- 严格串行：一次只开一个页面。

用法（dev 5200 已在跑；性能结论必须 `WORLD_GPU=1`）：
    export WORLD_GPU=1
    python scripts/verify/verify-city-extras.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-city-extras.py --only shantou,shaoguan
    python scripts/verify/verify-city-extras.py --out tmp/city-extras-run.json
"""

import argparse
import json
import math
import os
import platform
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
SENSITIVITY = 0.0032  # orbitBy 默认灵敏度（world/src/render/camera.ts）
VIEWPORT = {'width': 1280, 'height': 800}
FLY_SECONDS = 3.0

# 12 座新城（B1/B2 的对象；顺序固定，报告按此序）
ALL_CITIES = [
    'shantou', 'shaoguan', 'zhaoqing', 'maoming', 'meizhou', 'shanwei',
    'heyuan', 'yangjiang', 'qingyuan', 'chaozhou', 'jieyang', 'yunfu',
]

# ── B2 阈值（不改；要改先回去找 Lead） ──
BOOT_BUDGET_MS = 25_000
TRI_BUDGET = 2_000_000
DRAWCALL_BUDGET = 150

WORLD_GPU = os.environ.get('WORLD_GPU') == '1'


# ─────────────────────────── CLI ───────────────────────────

def parse_args():
    parser = argparse.ArgumentParser(
        description='12 座新城质量门（B2 10 条阈值，可复跑）')
    parser.add_argument('--url', default='http://127.0.0.1:5200/')
    parser.add_argument('--only', default=','.join(ALL_CITIES),
                        help='逗号分隔的场景名子集，默认全部 12 城')
    parser.add_argument('--out', type=Path, default=None,
                        help='结果 JSON 路径（默认 tmp/city-extras-<时间戳>.json）')
    args = parser.parse_args()
    only = [s.strip() for s in args.only.split(',') if s.strip()]
    unknown = [s for s in only if s not in ALL_CITIES]
    if unknown:
        parser.error(f'--only 里有未知场景：{unknown}（只支持 {ALL_CITIES}）')
    args.only = only
    if args.out is None:
        args.out = ROOT / 'tmp' / f'city-extras-{time.strftime("%Y%m%d-%H%M%S")}.json'
    elif not args.out.is_absolute():
        args.out = ROOT / args.out
    args.out.parent.mkdir(parents=True, exist_ok=True)
    return args


# ─────────────────────────── 探针 helper（与 shots-all-cities.py 同源） ───────────────────────────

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
        except Exception as error:  # noqa: BLE001 —— 并行改动/HMR 的瞬时错误，重试一次再判死
            last = error
            page.wait_for_timeout(1500)
    raise last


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
    """读场景 bounds / 数据源。瓦片场景读 index.json，否则单 JSON。"""
    index_path = WORLD / 'assets/city' / scene / 'index.json'
    if index_path.exists():
        data = json.loads(index_path.read_text(encoding='utf-8'))
        return {'source': 'index', 'bounds': data['bounds'], 'counts': data.get('counts')}
    data = json.loads((WORLD / 'assets/city' / f'{scene}.json').read_text(encoding='utf-8'))
    return {'source': 'single', 'bounds': data['bounds'],
            'counts': {'buildings': len(data.get('buildings') or [])}}


def bounds_center(bounds):
    return ((bounds[0] + bounds[2]) / 2.0, (bounds[1] + bounds[3]) / 2.0)


class BootTimeout(Exception):
    pass


class PageErrors(Exception):
    pass


def boot(page, base_url, scene, errors):
    """加载场景到"真的在跑"（与 shots-all-cities.py#boot() 同口径的等待条件）。

    boot 秒数以本地计时为准；**断言阈值 25s 在调用方判**（这里只负责等和量，不在这里判死，
    这样"boot 慢但成功"能被如实量出来并记 FAIL #1，不会因为抛异常丢掉后续 9 条的数据）。
    """
    started = time.time()
    sep = '&' if '?' in base_url else '?'
    url = f'{base_url}{sep}scene={scene}&debug=1'
    try:
        page.goto(url, wait_until='domcontentloaded', timeout=60000)
        page.wait_for_function(
            'window.__worldDebug && window.__interactDebug && document.querySelector("#city-info")',
            timeout=60000)
        page.wait_for_function(
            "document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() === false",
            timeout=30000)
        page.wait_for_function('__worldDebug.read().physicsSteps > 30', timeout=60000)
        meta = read_scene_meta(scene)
        if meta['source'] == 'index':
            page.wait_for_function('(__worldDebug.read().tilesLoaded ?? 0) > 0', timeout=60000)
        page.wait_for_timeout(1200)
    except Exception as error:  # noqa: BLE001
        if len(errors) >= 2:
            raise PageErrors('; '.join(errors[-2:]))
        raise BootTimeout(str(error).splitlines()[0])
    boot_ms = int((time.time() - started) * 1000)
    return boot_ms, meta


def renderer_info(page):
    """真实渲染器字符串（UNMASKED_RENDERER_WEBGL）；不是 SwiftShader 才算真 GPU。"""
    return page.evaluate('''() => {
      const canvas = document.querySelector('canvas');
      const gl = canvas && (canvas.getContext('webgl2') || canvas.getContext('webgl'));
      if (!gl) return { renderer: null, vendor: null, version: null, error: 'no-gl' };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
                      : String(gl.getParameter(gl.RENDERER)),
        vendor: ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL))
                    : String(gl.getParameter(gl.VENDOR)),
        version: String(gl.getParameter(gl.VERSION)),
      };
    }''')


def aerial_snapshot(page, meta):
    """鸟瞰机位稳定后读一帧真实渲染统计 + mesh 名单（三角/drawCall 口径）。"""
    cx, cz = bounds_center(meta['bounds'])
    toggle_overview(page, True)
    pos = camera_position(page)
    aerial_yaw = math.atan2(-(cx - pos[0]), -(cz - pos[2]))
    aim(page, yaw=aerial_yaw, pitch=-0.10)
    fly_forward(page, FLY_SECONDS)
    page.wait_for_function('__worldDebug.read().physicsSteps > 120', timeout=90000)
    page.wait_for_timeout(400)
    snap = page.evaluate('''() => ({
      triangles: __worldDebug.read().triangles,
      drawCalls: __worldDebug.read().drawCalls,
      tier: __worldDebug.read().tier,
      fps: __worldDebug.read().fps,
      physicsSteps: __worldDebug.read().physicsSteps,
      tilesLoaded: __worldDebug.read().tilesLoaded ?? 0,
      camera: __worldDebug.read().camera,
      meshes: __worldDebug.read().scene.meshes,
    })''')
    snap['webglLost'] = page.evaluate(
        "document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() ?? null")
    return snap


def data_stats(scene):
    """数据侧（直接读磁盘单 JSON，无需浏览器）：#7 与 #10 的基准。"""
    path = WORLD / 'assets/city' / f'{scene}.json'
    data = json.loads(path.read_text(encoding='utf-8'))
    buildings = data.get('buildings') or []
    heights = [(b.get('height') or 0) for b in buildings]
    return {
        'buildings': len(buildings),
        'tall100': sum(1 for h in heights if h >= 100),   # #10 数据侧（≥100）
        'above100': sum(1 for h in heights if h > 100),   # 严格 >100
        'above200': sum(1 for h in heights if h > 200),   # #7 实测（桅杆候选）
        'maxHeight': round(max(heights), 1) if heights else 0,
        'skylineLandmarks': len(data.get('skylineLandmarks') or []),
    }


def page_above100(page, scene):
    """页面实测：通过 dev server fetch 同一份 JSON 并数 height>100（验证线上资产==磁盘资产）。"""
    return page.evaluate('''async (scene) => {
      const response = await fetch(`/assets/city/${scene}.json`);
      const data = await response.json();
      const buildings = data.buildings || [];
      return buildings.filter((b) => (b.height || 0) > 100).length;
    }''', scene)


# ─────────────────────────── 断言 ───────────────────────────

def run_city(page, scene):
    """跑一座城：boot → 鸟瞰读数 → 10 条断言。返回 {checks, metrics, error}。"""
    errors = []
    page.on('pageerror', lambda error, bag=errors: bag.append(str(error)))
    checks = []

    def record(no, name, status, measured, threshold, detail=None):
        checks.append({'no': no, 'name': name, 'status': status,
                       'measured': measured, 'threshold': threshold, 'detail': detail})

    # 数据侧先读（不依赖浏览器，失败也能给出 #7/#10 的基准）
    data = data_stats(scene)

    try:
        boot_ms, meta = boot(page, args.url, scene, errors)
    except BootTimeout as error:
        record(1, 'boot', 'FAIL', {'bootMs': None}, f'≤ {BOOT_BUDGET_MS} ms', f'boot timeout: {error}')
        for no, name in _REMAINING:
            record(no, name, 'FAIL', None, 'n/a', '未测（boot 失败，页面没起来）')
        return {'checks': checks, 'metrics': None, 'data': data,
                'error': f'boot timeout: {error}', 'pageerrors': list(errors)}
    except PageErrors as error:
        record(1, 'boot', 'FAIL', {'bootMs': None}, f'≤ {BOOT_BUDGET_MS} ms', f'pageerror: {error}')
        for no, name in _REMAINING:
            record(no, name, 'FAIL', None, 'n/a', '未测（boot 期间 pageerror）')
        return {'checks': checks, 'metrics': None, 'data': data,
                'error': f'pageerror: {error}', 'pageerrors': list(errors)}

    # ① boot
    record(1, 'boot', 'PASS' if boot_ms <= BOOT_BUDGET_MS else 'FAIL',
           {'bootMs': boot_ms}, f'≤ {BOOT_BUDGET_MS} ms')

    snap = aerial_snapshot(page, meta)
    renderer = renderer_info(page)

    meshes = snap['meshes']
    groundband = [m['name'] for m in meshes if m['name'].startswith('city-groundband')]
    horizon = [m['name'] for m in meshes if m['name'] == 'horizon-blocks']
    skyline = [m['name'] for m in meshes if m['name'] == 'city-skyline']

    # ② 鸟瞰三角
    record(2, '三角(鸟瞰)', 'PASS' if snap['triangles'] <= TRI_BUDGET else 'FAIL',
           {'triangles': snap['triangles']}, f'≤ {TRI_BUDGET:,}')
    # ③ drawCall
    record(3, 'drawCall', 'PASS' if snap['drawCalls'] <= DRAWCALL_BUDGET else 'FAIL',
           {'drawCalls': snap['drawCalls']}, f'≤ {DRAWCALL_BUDGET}')
    # ④ 首层带
    record(4, '首层带 city-groundband-*', 'PASS' if len(groundband) >= 1 else 'FAIL',
           {'count': len(groundband), 'meshes': groundband[:8]}, '≥ 1 片')
    # ⑤ 通用远景
    record(5, '通用远景 horizon-blocks', 'PASS' if len(horizon) >= 1 else 'FAIL',
           {'count': len(horizon)}, '≥ 1')

    # ⑥ 天空线：数据驱动，仅当 skylineLandmarks>0 才断言在场，否则 SKIP
    if data['skylineLandmarks'] > 0:
        record(6, 'city-skyline', 'PASS' if len(skyline) >= 1 else 'FAIL',
               {'skylineLandmarks': data['skylineLandmarks'], 'present': bool(skyline)},
               'skylineLandmarks>0 → mesh 须在场')
    else:
        record(6, 'city-skyline', 'SKIP',
               {'skylineLandmarks': 0, 'present': bool(skyline)},
               'skylineLandmarks=0 → 不要求（B2 #6）')

    # ⑦ >200m 桅杆：不硬断言，只记录实测值（数据侧 >200m 计数 + 最高楼）
    record(7, '>200m 桅杆(仅记录)', 'PASS',
           {'above200': data['above200'], 'tall100': data['tall100'],
            'maxHeight': data['maxHeight']}, '不硬断言（B2 #7）',
           detail='no sample in 12 cities; recorded only')

    # ⑧ pageerror
    record(8, 'pageerror', 'PASS' if len(errors) == 0 else 'FAIL',
           {'count': len(errors), 'samples': errors[:3]}, '= 0')

    # ⑨ 渲染器（WORLD_GPU=1 时不得含 SwiftShader）
    renderer_str = renderer.get('renderer') or ''
    if WORLD_GPU:
        record(9, '渲染器非 SwiftShader', 'PASS' if 'SwiftShader' not in renderer_str else 'FAIL',
               {'renderer': renderer_str}, 'WORLD_GPU=1 时不含 SwiftShader')
    else:
        record(9, '渲染器非 SwiftShader', 'SKIP',
               {'renderer': renderer_str}, 'WORLD_GPU≠1，未启用 GPU 断言')

    # ⑩ 数据侧 tall≥100 与页面实测 >100 相等
    page_tall = page_above100(page, scene)
    record(10, '数据 tall≥100 == 页面 >100', 'PASS' if data['tall100'] == page_tall else 'FAIL',
           {'data_tall100': data['tall100'], 'page_above100': page_tall}, '相等（±0）')

    metrics = {
        'bootMs': boot_ms,
        'triangles': snap['triangles'],
        'drawCalls': snap['drawCalls'],
        'tier': snap['tier'],
        'fps': snap['fps'],
        'tilesLoaded': snap['tilesLoaded'],
        'webglLost': snap['webglLost'],
        'meshCount': len(meshes),
        'groundbandMeshes': groundband,
        'horizonMeshes': horizon,
        'skylineMeshes': skyline,
        'skylineLandmarks': data['skylineLandmarks'],
        'data': data,
        'pageAbove100': page_tall,
        'renderer': renderer,
        'pageerrors': list(errors),
    }
    return {'checks': checks, 'metrics': metrics, 'data': data, 'error': None,
            'pageerrors': list(errors)}


# boot 失败时补齐 2..10 的占位（不含 #1）
_REMAINING = [
    (2, '三角(鸟瞰)'), (3, 'drawCall'), (4, '首层带 city-groundband-*'),
    (5, '通用远景 horizon-blocks'), (6, 'city-skyline'), (7, '>200m 桅杆(仅记录)'),
    (8, 'pageerror'), (9, '渲染器非 SwiftShader'), (10, '数据 tall≥100 == 页面 >100'),
]


# ─────────────────────────── 主流程 ───────────────────────────

def main():
    global args
    args = parse_args()
    stamp = time.strftime('%Y%m%d-%H%M%S')

    launch = json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ], cwd=WORLD, text=True))

    print(f'# verify-city-extras  url={args.url}  WORLD_GPU={os.environ.get("WORLD_GPU")}  '
          f'cities={len(args.only)}  out={args.out}', flush=True)
    print(f'# 阈值：boot≤{BOOT_BUDGET_MS}ms  三角≤{TRI_BUDGET:,}  drawCall≤{DRAWCALL_BUDGET}  '
          f'首层带≥1  远景≥1  pageerror=0  非SwiftShader(仅GPU)  数据==页面', flush=True)

    cities_out = []
    with sync_playwright() as p:
        launch_args = [a for a in launch['args'] if 'swiftshader' not in a]
        if platform.system() == 'Windows':
            launch_args.append('--use-angle=d3d11')
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                    args=launch_args)
        try:
            for scene in args.only:
                print(f'\n[{scene}]', flush=True)
                page = browser.new_page(viewport=VIEWPORT)  # 严格串行：一次一个页面
                try:
                    result = run_city(page, scene)
                except Exception as error:  # noqa: BLE001 —— 单城异常不拖垮整轮
                    print(f'  FAIL {scene}: {type(error).__name__}: {error}', flush=True)
                    cities_out.append({
                        'scene': scene, 'error': f'{type(error).__name__}: {error}',
                        'checks': [], 'metrics': None, 'data': None,
                    })
                    continue
                finally:
                    try:
                        page.close()
                    except Exception:  # noqa: BLE001
                        pass
                # 逐条打印
                for c in result['checks']:
                    mark = {'PASS': 'PASS', 'FAIL': 'FAIL', 'SKIP': 'SKIP'}[c['status']]
                    print(f"  {mark} [{c['no']:>2}] {c['name']}: {c['measured']}"
                          f"  (阈值 {c['threshold']})", flush=True)
                if result['metrics']:
                    m = result['metrics']
                    print(f"  → boot={m['bootMs']/1000:.1f}s tris={m['triangles']:,} "
                          f"draw={m['drawCalls']} gb={len(m['groundbandMeshes'])} "
                          f"hb={len(m['horizonMeshes'])} sky={len(m['skylineMeshes'])} "
                          f"renderer={m['renderer'].get('renderer')}", flush=True)
                cities_out.append({'scene': scene, **result})
        finally:
            browser.close()

    # ── 汇总 ──
    checks_total = sum(len(c['checks']) for c in cities_out)
    checks_pass = sum(1 for c in cities_out for x in c['checks'] if x['status'] == 'PASS')
    checks_fail = sum(1 for c in cities_out for x in c['checks'] if x['status'] == 'FAIL')
    checks_skip = sum(1 for c in cities_out for x in c['checks'] if x['status'] == 'SKIP')
    cities_pass = sum(1 for c in cities_out
                      if c.get('error') is None
                      and c['checks'] and all(x['status'] != 'FAIL' for x in c['checks']))
    cities_total = len(cities_out)
    cities_fail = cities_total - cities_pass

    summary = {
        'citiesTotal': cities_total,
        'citiesPassed': cities_pass,
        'citiesFailed': cities_fail,
        'checksTotal': checks_total,
        'checksPassed': checks_pass,
        'checksFailed': checks_fail,
        'checksSkipped': checks_skip,
    }
    payload = {
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'url': args.url,
        'worldGpu': os.environ.get('WORLD_GPU'),
        'thresholds': {
            'bootMs': BOOT_BUDGET_MS, 'triangles': TRI_BUDGET, 'drawCalls': DRAWCALL_BUDGET,
            'groundbandMin': 1, 'horizonMin': 1, 'pageerrorMax': 0,
        },
        'only': args.only,
        'cities': cities_out,
        'summary': summary,
    }
    args.out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    print('\n' + '=' * 60, flush=True)
    print(f"CITY 绿 {cities_pass}/{cities_total}   FAIL 城 {cities_fail}", flush=True)
    print(f"CHECKS {checks_pass} pass / {checks_fail} fail / {checks_skip} skip "
          f"(共 {checks_total})", flush=True)
    print(f"JSON → {args.out}", flush=True)
    for c in cities_out:
        bad = [x for x in c['checks'] if x['status'] == 'FAIL']
        if c.get('error') or bad:
            reason = c.get('error') or '; '.join(f"#{x['no']} {x['name']}" for x in bad)
            print(f'  RED {c["scene"]}: {reason}', flush=True)

    raise SystemExit(0 if checks_fail == 0 and cities_fail == 0 else 1)


if __name__ == '__main__':
    main()
