# -*- coding: utf-8 -*-
"""非瓦片（单 JSON）场景巡检：`?scene=<X>&tiles=0` 逐场景断言 + 截图。

## 为什么要有这一条
现在所有城市默认走**瓦片路径**（每城有 `assets/city/<scene>/index.json`），
`?tiles=0` 是 runtime 文档化的**单 JSON 回退口**（`loadCity()`：`tiles=0` 不发索引请求、
直接拉 `<scene>.json`）。但过去十几张验收卡（W-028~W-040）几乎只测瓦片路径，
单 JSON 这条更老、更少人走的路径**几乎没有脚本覆盖**。逻辑同源不等于结果同源：
单 JSON 是 `mountSingle()` 一次性把整城建出来（props/crowd/traffic/seats/markings/屋顶…），
任何 per-scene 数据缺口（没有单 JSON、建筑超 schema 上限、`roads` 为空导致街道层不挂、
车流 GLB 缺、座位为 0）在瓦片路径上看不出来。

本脚本对一批规模不同的场景串行跑 `?scene=<X>&tiles=0&style=b`，逐场景断言：

  1. **能 boot**：`#city-info` 可见 且 `__worldDebug` 就绪（≤ `--boot-timeout` 秒，默认 60）；
  2. **没有 tile group 在流式加载**：`__worldDebug.read().tilesLoaded === 0`、
     `window.__tileTimings` 未定义、且场景里没有 `tile-` 前缀的 mesh（三条一起，防"看起来像单 JSON
     其实偷偷在拉瓦片"）；
  3. **三角数在预算内**：口径同 `verify-city-quality.py#building_triangles`
     （`city-buildings-*` + `-lod0-` + `-roofs`），打印实际值 + 预算（见下方 `BUDGET`）；
  4. **零 pageerror**；
  5. **各层计数 >0**（props 的 lamp/bin/bench/tree、crowd persons、traffic cars、seats 座位数）。
     取不到对应 `__*Debug` 钩子 → 记 SKIP 并让整条门失败（**不许假绿**）；
  6. **截图一张** `docs/shots/city-audit-20261212/<scene>-single.png`（复用 shots-all-cities.py 的
     collapse/hide helper；截图前断言 WebGL 未丢失、physicsSteps 在涨、文件 ≥20KB）。

## 为什么 URL 一定要带 `&style=b`
`mountStreetLayers()` 只在 `mountStyleB()` 里被调用（`runtime.ts:758` 门控 `styleFromUrl==='b'`），
而 props / crowd / traffic / markings / seats 这些层全部在 `mountStreetLayers()` 里挂。
不带 `style=b` 时这些 `__*Debug` 钩子**根本不存在**——那不是"数据缺口"，是"你没走 B 风格"。
瓦片侧同口径（`verify-tile-scenes.py` / `verify-tile-props.py` 都用 `style=b`）。

## 三角预算怎么定（**不是拍脑袋，也不是凑绿**）
- `futian` 150k / `nanshan` 900k 直接沿用 `verify-city-quality.py` 的现行口径（v3.1 §3）；
- 其余单 JSON 城首轮实测后取 **约 1.5× headroom** 的整数上限，写死在 `BUDGET`（注释里给出实测值）。
  这是"越界要报出来"的上界，不是"刚好卡在实测值"——真回归（三角暴涨）会撞线 FAIL。
- **超预算判 FAIL**（不像 city-quality 那样只 WARN）：本脚本是体检，不是并行开发期的软门，
  预算破了就是要报的缺口。
- `szbay` 是**纯桥场景**（0 栋楼）：断言桥三角 ∈ [14000,16000]（同 `verify-city-quality.py`）+
  无建筑批次，代替"建筑三角预算"。

## 已知会硬失败的城市（这正是本脚本要暴露的"缺口"，不修断言）
`TILE_ONLY_SCENES`（`runtime.ts:154`）显式拒绝 `?tiles=0`：即使 `<scene>.json` 在磁盘上存在，
`loadCity()` 也会抛 `街区 <x> 只有瓦片索引，没有单 JSON fallback`，页面显示 `#boot-error`。
本批 10 城里 `baoan / longgang / shenzhen-central / zhongshan / guangzhou` 在这个名单里。
脚本照跑、记 FAIL（boot 失败 + 其余 SKIP），把真实报错文本写进报告，**不改白名单、不改断言**。

用法（需 dev 5200；串行、单页面跑完关一个再开下一个；约 3GB 内存）：
    $env:PYTHONPATH="$env:LOCALAPPDATA\\Packages\\PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0\\LocalCache\\local-packages\\Python313\\site-packages"
    $env:WORLD_GPU="1"
    python scripts/verify/verify-single-scenes.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-single-scenes.py --scenes futian,nanshan --out docs/shots/city-audit-20261212
输出：终端 PASS/FAIL/SKIP + 每场景一行摘要；最后一行 JSON
`{"passed":N,"total":M,"skipped":K,"failed":F,"perScene":{...}}`。
退出码：全 PASS 且无 SKIP 才 0，否则 1。
"""
import argparse
import json
import platform
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'

DEFAULT_SCENES = ['futian', 'nanshan', 'baoan', 'longgang', 'luohu', 'qianhai',
                  'shenzhen-central', 'zhongshan', 'guangzhou', 'szbay']

# 纯桥场景：没有建筑/街道，单独口径（同 verify-city-quality.py#run_bridge）。
BRIDGE_SCENES = {'szbay'}
BRIDGE_RANGE = (14_000, 16_000)

# 建筑三角预算（见文件头"三角预算怎么定"）。首轮实测值写进注释，上界取约 1.5× headroom。
BUDGET = {
    'futian': 150_000,     # city-quality 现口径；2026-12-12 实测 80,679（style=b 单 JSON）
    'nanshan': 900_000,    # city-quality 现口径；实测 641,619
    'luohu': 1_000_000,    # 实测 671,158，取 ~1.5× headroom
    'qianhai': 600_000,    # 实测 377,374，取 ~1.6× headroom
    # 下面几城被 TILE_ONLY_SCENES 拦下、`?tiles=0` 根本进不去，预算暂留占位；
    # 将来若解禁，先实测再收紧（不要凭空写一个数）。
    'shenzhen-central': 1_500_000,
    'baoan': 4_000_000,
    'longgang': 5_000_000,
    'zhongshan': 12_000_000,
    'guangzhou': 24_000_000,
}

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scenes', default=','.join(DEFAULT_SCENES))
parser.add_argument('--out', type=Path, default=ROOT / 'docs/shots/city-audit-20261212')
parser.add_argument('--boot-timeout', type=float, default=60.0)
parser.add_argument('--software', action='store_true',
                    help='SwiftShader 纯功能验证（不代表 GPU 性能）；默认用 d3d11')
args = parser.parse_args()
args.out = args.out.resolve()  # 绝对化：shot() 里 path.relative_to(ROOT) 需要绝对路径
args.out.mkdir(parents=True, exist_ok=True)
SCENES = [s.strip() for s in args.scenes.split(',') if s.strip()]

results = []   # 每条 {'scene','name','status':PASS/FAIL/SKIP/NA,'detail'}
per_scene = {}


def record(scene, name, status, detail=None):
    ok = status == 'PASS'
    results.append({'scene': scene, 'name': name, 'status': status, 'detail': detail})
    tag = {'PASS': 'PASS', 'FAIL': 'FAIL', 'SKIP': 'SKIP', 'NA': 'N/A '}[status]
    print(f'{tag} {scene} {name}' + (f': {detail}' if detail is not None else ''), flush=True)
    return ok


def na(scene, name, detail=None):
    """不适用（如纯桥场景的街道层）：打印 N/A、记录但不计入门（既非绿也非失败）。"""
    return record(scene, name, 'NA', detail)


def fail(scene, name, detail=None):
    return record(scene, name, 'FAIL', detail)


def skip(scene, name, detail=None):
    return record(scene, name, 'SKIP', detail)


def check(scene, name, ok, detail=None):
    return record(scene, name, 'PASS' if ok else 'FAIL', detail)


def building_triangles(meshes):
    """建筑三角口径（同 verify-city-quality.py）：`city-buildings-*` + `-lod0-` + `-roofs`。"""
    detail = {}
    for mesh in meshes:
        name = mesh['name']
        if name.startswith('city-buildings-') or '-lod0-' in name or name.endswith('-roofs'):
            detail[name] = mesh['triangles']
    return sum(detail.values()), detail


def hide_chrome(page):
    """隐藏 dev/HUD 浮层，让截图只剩世界本身（复用 shots-all-cities.py 的选择器）。"""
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


def collapse_panel(page):
    page.evaluate('document.querySelector("#city-info")?.setAttribute("data-collapsed","true")')
    page.wait_for_timeout(300)


def shot(page, scene):
    """截图 <scene>-single.png；断言 WebGL 未丢、physicsSteps 在涨、文件 ≥20KB。"""
    path = args.out / f'{scene}-single.png'
    size = 0
    for _ in range(3):
        collapse_panel(page)
        hide_chrome(page)
        page.wait_for_timeout(400)
        page.screenshot(path=str(path))
        size = path.stat().st_size
        if size >= 20000:
            break
        page.wait_for_timeout(2500)
    snap = page.evaluate('''() => ({
      webglLost: document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() ?? null,
      physicsSteps: __worldDebug.read().physicsSteps,
      triangles: __worldDebug.read().triangles,
      drawCalls: __worldDebug.read().drawCalls,
    })''')
    time.sleep(0.5)
    after = page.evaluate('__worldDebug.read().physicsSteps')
    if snap['webglLost'] is not False:
        return False, f'WebGL2 丢失 isContextLost={snap["webglLost"]}'
    if after <= snap['physicsSteps']:
        return False, f'physicsSteps 不涨 {snap["physicsSteps"]}→{after}'
    if size < 20000:
        return False, f'文件 {size}B <20KB（空白/全黑）'
    print(f'  shot {path.name}  {size // 1024}KB  tris={snap["triangles"]} draw={snap["drawCalls"]}',
          flush=True)
    return True, {'file': path.relative_to(ROOT).as_posix(), 'bytes': size,
                  'triangles': snap['triangles'], 'drawCalls': snap['drawCalls']}


def boot(page, scene):
    """加载单 JSON 场景。返回 (ok, seconds, error_text, world)。失败时把 #boot-error 文本带出。"""
    url = args.url.rstrip('/') + f'/?scene={scene}&tiles=0&style=b&time=day&debug=1'
    started = time.time()
    try:
        page.goto(url, wait_until='domcontentloaded', timeout=(args.boot_timeout + 30) * 1000)
        # 等"要么就绪、要么明确报错"，blocked 城市几秒内就能拿到 #boot-error，不用干等 60s。
        page.wait_for_function(
            "() => (window.__worldDebug && document.querySelector('#city-info'))"
            " || document.querySelector('#boot-error')?.getAttribute('data-visible') === 'true'",
            timeout=args.boot_timeout * 1000)
    except Exception as error:  # noqa: BLE001
        seconds = time.time() - started
        err = page.evaluate(
            "() => (document.querySelector('#boot-error-msg')?.textContent || '').trim()")
        return False, seconds, (err or str(error).splitlines()[0]), None
    seconds = time.time() - started
    boot_error = page.evaluate(
        "() => document.querySelector('#boot-error')?.getAttribute('data-visible') === 'true'")
    if boot_error:
        err = page.evaluate(
            "() => (document.querySelector('#boot-error-msg')?.textContent || '').trim()")
        return False, seconds, err or '#boot-error 可见', None
    if seconds > args.boot_timeout:
        return False, seconds, f'boot {seconds:.1f}s > {args.boot_timeout:.0f}s', None
    # 真跑起来：等 WebGL 存活 + 物理步进（与 city-quality/shots 同口径）。
    try:
        page.wait_for_function(
            "document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() === false",
            timeout=30000)
        page.wait_for_function('__worldDebug.read().physicsSteps > 20', timeout=60000)
    except Exception as error:  # noqa: BLE001
        return False, time.time() - started, f'physics/webgl 未就绪: {str(error).splitlines()[0]}', None
    page.wait_for_timeout(800)
    return True, seconds, None, page.evaluate('__worldDebug.read()')


def wait_layers(page, timeout_s=30.0):
    """等街道各层钩子出现（traffic 是异步 GLTF，可能晚几秒）。返回最后一次快照。"""
    deadline = time.time() + timeout_s
    last = {}
    while time.time() < deadline:
        last = page.evaluate('''() => ({
          props: window.__propsDebug ? window.__propsDebug.read().counts : null,
          crowd: window.__crowdDebug ? window.__crowdDebug.read() : null,
          traffic: window.__trafficDebug ? window.__trafficDebug.read() : null,
          seats: window.__seatsDebug ? window.__seatsDebug.read() : null,
        })''') or {}
        if last.get('props') and last.get('crowd') is not None and last.get('traffic') is not None:
            # 再给 seats 一点时间（bench→seats 是同一步 push，一般已有）。
            if last.get('seats') is not None:
                return last
        page.wait_for_timeout(500)
    return last


def run_scene(page, scene, errs):
    row = {'scene': scene}
    ok_boot, seconds, err, world = boot(page, scene)
    row['boot'] = {'ok': ok_boot, 'seconds': round(seconds, 1), 'error': err}
    if not ok_boot:
        fail(scene, f'boot（#city-info + __worldDebug ≤{args.boot_timeout:.0f}s）',
             {'seconds': round(seconds, 1), 'error': err})
        for name in ['#city-info 可见', 'tiles=0 无瓦片流式加载', '三角预算', '零 pageerror',
                     'props lamp/bin/bench/tree >0', 'crowd persons >0', 'traffic cars >0',
                     'seats >0', '截图']:
            skip(scene, name, 'boot 失败，未执行')
        return row

    # 1. #city-info 可见（面板是 position:fixed，offsetParent 恒为 null，改用 bounding rect）
    info = page.evaluate('''() => {
      const el = document.querySelector('#city-info');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return { width: Math.round(rect.width), height: Math.round(rect.height),
               visible: rect.width > 0 && rect.height > 0,
               visibility: style.visibility, display: style.display,
               text: (el.innerText || '').trim().slice(0, 60) };
    }''')
    check(scene, '#city-info 可见',
          bool(info) and info['visible'] and info['display'] != 'none'
          and info['visibility'] != 'hidden' and len(info['text']) > 0,
          info)

    # 2. 无瓦片流式加载：tilesLoaded=0 + 无 tile- mesh + __tileTimings 的 total=0
    #    （`__tileTimings` 在 tiles.ts 模块加载时**无条件**挂上，单 JSON 下 read().total 应为 0；
    #     所以判据不是"钩子不存在"，而是"没记到任何瓦片计时 + 没有 tile- mesh + tilesLoaded=0"。）
    tile_probe = page.evaluate('''() => {
      const wd = __worldDebug.read();
      const meshes = ((wd.scene && wd.scene.meshes) || []).map(m => m.name);
      const timings = (window.__tileTimings && window.__tileTimings.read)
        ? window.__tileTimings.read().total : 0;
      return { tilesLoaded: wd.tilesLoaded ?? 0, tileTimingTotal: timings,
               lod0: wd.lod0 ?? 0, lod1: wd.lod1 ?? 0,
               tileMeshes: meshes.filter(n => n.indexOf('tile-') === 0) };
    }''')
    row['tiles'] = tile_probe
    check(scene, 'tiles=0 无瓦片流式加载（tilesLoaded=0、tileTimingTotal=0、无 tile- mesh）',
          tile_probe['tilesLoaded'] == 0 and tile_probe['tileTimingTotal'] == 0
          and not tile_probe['tileMeshes'], tile_probe)

    # 3. 三角：szbay 断言桥区间 + 无建筑批次；其它断言建筑三角预算
    meshes = page.evaluate('__worldDebug.read().scene.meshes')
    names = [m['name'] for m in meshes]
    if scene in BRIDGE_SCENES:
        bridge = next((m for m in meshes if m['name'] == 'city-sea-bridge'), None)
        low, high = BRIDGE_RANGE
        check(scene, f'桥三角 ∈ [{low:,},{high:,}]',
              bridge is not None and low <= bridge['triangles'] <= high,
              bridge if bridge else {'names': names[:12]})
        check(scene, '无建筑批次（整片是海）',
              not [n for n in names if n.startswith('city-buildings-')],
              [n for n in names if n.startswith('city-buildings-')][:6])
        row['triangles'] = bridge['triangles'] if bridge else None
    else:
        total, detail = building_triangles(meshes)
        budget = BUDGET.get(scene)
        row['triangles'] = total
        row['trianglesDetail'] = {k: v for k, v in sorted(detail.items(), key=lambda kv: -kv[1])[:8]}
        if budget is None:
            skip(scene, '三角预算（未设 BUDGET）', {'triangles': total})
        else:
            check(scene, f'建筑三角 ≤ {budget:,}', total <= budget,
                  {'triangles': total, 'budget': budget, 'ratio': round(total / budget, 3),
                   'batches': len(detail)})

    # 4. 零 pageerror（本场景累计；errs 是 main 传进来的活列表）
    check(scene, '零 pageerror', not errs, errs[:3])

    # 5. 各层计数
    layers = wait_layers(page)
    row['layers'] = {
        'props': layers.get('props'),
        'crowd': {'persons': (layers.get('crowd') or {}).get('persons')},
        'traffic': {'cars': (layers.get('traffic') or {}).get('cars')},
        'seats': len(layers.get('seats') or []) if layers.get('seats') is not None else None,
    }
    is_bridge = scene in BRIDGE_SCENES

    counts = layers.get('props')
    if counts is None:
        if is_bridge:
            na(scene, 'props lamp/bin/bench/tree >0', '纯桥场景无街道层（N/A）')
        else:
            skip(scene, 'props lamp/bin/bench/tree >0', '__propsDebug 缺失（style=b 未挂?）')
    else:
        four = {k: counts.get(k, 0) for k in ('lamp', 'bin', 'bench', 'tree')}
        all_pos = all(v > 0 for v in four.values())
        if is_bridge:
            na(scene, 'props lamp/bin/bench/tree >0', {'counts': four, 'note': '纯桥场景 N/A，仅记录'})
        else:
            check(scene, 'props lamp/bin/bench/tree 均 >0', all_pos, {'counts': four})

    crowd = layers.get('crowd')
    persons = (crowd or {}).get('persons')
    if crowd is None:
        skip(scene, 'crowd persons >0', '__crowdDebug 缺失')
    elif is_bridge:
        na(scene, 'crowd persons >0', {'persons': persons, 'note': '纯桥场景 N/A，仅记录'})
    else:
        check(scene, 'crowd persons >0', (persons or 0) > 0, {'persons': persons})

    traffic = layers.get('traffic')
    cars = (traffic or {}).get('cars')
    if traffic is None:
        if is_bridge:
            na(scene, 'traffic cars >0', '纯桥场景无道路/车流（N/A）')
        else:
            skip(scene, 'traffic cars >0', '__trafficDebug 缺失（GLB/tier?）')
    elif is_bridge:
        na(scene, 'traffic cars >0', {'cars': cars, 'note': '纯桥场景 N/A，仅记录'})
    else:
        check(scene, 'traffic cars >0', (cars or 0) > 0, {'cars': cars})

    seats = layers.get('seats')
    seat_n = len(seats) if seats is not None else None
    if seats is None:
        skip(scene, 'seats >0', '__seatsDebug 缺失')
    elif is_bridge:
        na(scene, 'seats >0', {'count': seat_n, 'note': '纯桥场景 N/A，仅记录'})
    else:
        check(scene, 'seats >0', (seat_n or 0) > 0, {'count': seat_n})

    # 6. 截图
    shot_ok, shot_detail = shot(page, scene)
    if shot_ok:
        check(scene, '截图', True, shot_detail)
        row['shot'] = shot_detail
    else:
        fail(scene, '截图', shot_detail)
    return row


def main():
    reachable = False
    try:
        with urllib.request.urlopen(args.url, timeout=5) as response:
            reachable = response.status == 200
    except (urllib.error.URLError, OSError, ValueError):
        reachable = False
    if not reachable:
        print(f'SKIP {args.url} 不可达', flush=True)
        print(json.dumps({'passed': 0, 'total': 0, 'skipped': 1, 'failed': 0, 'perScene': {}},
                         ensure_ascii=False))
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print('SKIP 本机没有 playwright', flush=True)
        print(json.dumps({'passed': 0, 'total': 0, 'skipped': 1, 'failed': 0, 'perScene': {}},
                         ensure_ascii=False))
        return 2

    launch = json.loads(subprocess.check_output(
        ['node', '--input-type=module', '-e',
         "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
        cwd=WORLD, text=True))
    launch_args = launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a]
    if not args.software and platform.system() == 'Windows':
        launch_args.append('--use-angle=d3d11')
    executable = launch.get('executablePath') or launch.get('executable_path')

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=executable, args=launch_args)
        try:
            for scene in SCENES:
                print(f'\n===== {scene} =====', flush=True)
                page = browser.new_page(viewport={'width': 1280, 'height': 800})
                errs = []
                page.on('pageerror', lambda e, bag=errs: bag.append(str(e)[:200]))
                row = {'scene': scene}
                try:
                    row = run_scene(page, scene, errs)
                except Exception as exc:  # noqa: BLE001
                    fail(scene, '脚本巡检异常', f'{type(exc).__name__}: {exc}')
                    row['error'] = f'{type(exc).__name__}: {exc}'
                finally:
                    per_scene[scene] = row
                    page.close()
        finally:
            browser.close()

    passed = sum(1 for r in results if r['status'] == 'PASS')
    skipped = sum(1 for r in results if r['status'] == 'SKIP')
    failed = sum(1 for r in results if r['status'] == 'FAIL')
    na_count = sum(1 for r in results if r['status'] == 'NA')
    total = passed + skipped + failed  # N/A 不计入门
    # 每场景一行摘要
    print('\n===== 每场景摘要 =====', flush=True)
    for scene in SCENES:
        rows = [r for r in results if r['scene'] == scene]
        p = sum(1 for r in rows if r['status'] == 'PASS')
        f = sum(1 for r in rows if r['status'] == 'FAIL')
        s = sum(1 for r in rows if r['status'] == 'SKIP')
        n = sum(1 for r in rows if r['status'] == 'NA')
        info = per_scene.get(scene, {})
        tri = info.get('triangles')
        boot = info.get('boot', {})
        print(f'{scene:>17}: {p}/{p + f + s} PASS  FAIL={f} SKIP={s} N/A={n}  '
              f'boot={boot.get("seconds")}s tris={tri}', flush=True)
    print('\n' + json.dumps(
        {'passed': passed, 'total': total, 'skipped': skipped, 'failed': failed, 'na': na_count,
         'perScene': per_scene}, ensure_ascii=False), flush=True)
    return 0 if (passed == total and skipped == 0) else 1


if __name__ == '__main__':
    sys.exit(main())
