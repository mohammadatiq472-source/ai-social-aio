# -*- coding: utf-8 -*-
"""W-009 验收：中山纪念图书馆整栋拼装（高度修正 + zsml-recipe.json 配方）。

用法：python scripts/verify/verify-zsml-building.py
输出最后一行 {"passed": N, "total": N}。

断言：
  1. zhongshan.json：way/639608108 height == 31.5、heightSource == 'official'；
     楼总数 63,620；目标名/唯一；足迹包围盒 87.0 × 157.6 m；
  2. 配方 world/assets/city/zhongshan/zsml-recipe.json 存在、可解析、kind=slab、CRLF=0；
  3. 配方 shell 引用的每个 module 都在 kit/registry.json（22 件 zsml_*）里，variant 真实存在；
  4. 总高由配方推算：podiumTop + bands × bandPitch == roofTop == 31.5（不是 10m）；
  5. 实例数由配方参数 + registry 原生尺寸**独立重算**，与配方声明逐一相符：
     基座 80、百叶 3,080（20 道 × 每道 154）、转角 16（4 角 × 4 叠原生 6m 弧段）、
     屋顶花园 405、广场 225、入口 3、指示牌 3；
  6. 三角合计 = Σ(实例数 × registry.triangles) == 声明值，≤ 500,000，≤ perf 预算 12M 的 5%；
  7. drawCall = 模块种类数（InstancedMesh），== 声明 7，与实例数 3,812 无关；
  8. registry.json CRLF == 0；zhongshan.json CRLF == 0。

口径说明（Lead 2026-12-09 更正后）：
  - 百叶是 1.2m 密带：上部 23.96m → 20 道（任务书初稿「每层一道 × 1,134」已被更正取代）；
  - 基座单件原生 7.54m 整高、四面内缩 1.5m → 80 件（任务书初稿「≥100」按内缩设计自然取 80）；
  - 屋顶花园 6m 件平铺 405 件（备选「放大单件 40 件」记在配方 recommendation，由 Lead 决定）。
"""
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCENE = ROOT / 'world' / 'assets' / 'city' / 'zhongshan.json'
RECIPE = ROOT / 'world' / 'assets' / 'city' / 'zhongshan' / 'zsml-recipe.json'
REGISTRY = ROOT / 'world' / 'assets' / 'city' / 'kit' / 'registry.json'

TARGET_ID = 'way/639608108'
TARGET_NAME = '中山纪念图书馆'
EXPECT_HEIGHT = 31.5
EXPECT_BBOX_X = 87.0   # 东西向（短边）
EXPECT_BBOX_Z = 157.6  # 南北向（长边）
EXPECT_BUILDINGS = 63620
MAX_TOTAL_TRI = 500_000
PERF_BUDGET = 12_000_000
TOL = 1e-3

results = []


def check(name, ok, detail=''):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


# ── 1) 场景数据 ──────────────────────────────────────────────────────
scene_ok = True
try:
    scene_bytes = SCENE.read_bytes()
    scene = json.loads(scene_bytes.decode('utf-8'))
except Exception as error:  # noqa: BLE001
    scene_ok = False
    print(f'FAIL zhongshan.json 读取/解析: {error}')
    scene = {'buildings': []}

buildings = scene.get('buildings', []) if scene_ok else []
check('zhongshan.json 可解析且楼总数 63,620', scene_ok and len(buildings) == EXPECT_BUILDINGS,
      f'{len(buildings)} 栋')
targets = [b for b in buildings if b.get('id') == TARGET_ID]
check('目标楼唯一存在', len(targets) == 1, f'{len(targets)} 个')
t = targets[0] if targets else {}
check('目标 height == 31.5', t.get('height') == EXPECT_HEIGHT, f"height={t.get('height')}")
check("目标 heightSource == 'official'", t.get('heightSource') == 'official',
      f"heightSource={t.get('heightSource')!r}")
check('目标名唯一（中山纪念图书馆）',
      sum(1 for b in buildings if b.get('name') == TARGET_NAME) == 1, 'ok')
ring = (t.get('rings') or [[[]]])[0] if t else []
if ring:
    xs = [p[0] for p in ring]
    zs = [p[1] for p in ring]
    span_x, span_z = max(xs) - min(xs), max(zs) - min(zs)
    check('足迹包围盒 87.0 × 157.6 m', abs(span_x - EXPECT_BBOX_X) < 0.05
          and abs(span_z - EXPECT_BBOX_Z) < 0.05,
          f'X={span_x:.1f} Z={span_z:.1f}')
else:
    check('足迹包围盒 87.0 × 157.6 m', False, 'rings 缺失')
check('zhongshan.json 行尾 CRLF = 0', scene_bytes.count(b'\r\n') == 0,
      f"CRLF {scene_bytes.count(b'\\r\\n')} 处")

# ── 2) 配方文件 ──────────────────────────────────────────────────────
check('配方文件存在', RECIPE.exists(), str(RECIPE.relative_to(ROOT)))
recipe_bytes = RECIPE.read_bytes() if RECIPE.exists() else b''
recipe = {}
try:
    recipe = json.loads(recipe_bytes.decode('utf-8'))
    recipe_ok = True
except Exception as error:  # noqa: BLE001
    recipe_ok = False
    print(f'FAIL 配方解析: {error}')
check('配方可解析', recipe_ok and recipe.get('version') == 1,
      f"version={recipe.get('version')} kind={recipe.get('kind')}")
check('配方 kind = slab（板楼，非塔楼配方）', recipe.get('kind') == 'slab', f"kind={recipe.get('kind')!r}")
check('配方目标指向 way/639608108',
      recipe.get('target', {}).get('buildingId') == TARGET_ID
      and recipe.get('target', {}).get('scene') == 'zhongshan',
      'ok')
check('配方行尾 CRLF = 0', recipe_bytes.count(b'\r\n') == 0, 'ok')

# ── 3) registry 交叉 ────────────────────────────────────────────────
registry = json.loads(REGISTRY.read_text(encoding='utf-8'))
modules = registry.get('modules', {})
shell = recipe.get('shell', []) if recipe_ok else []
missing = [g.get('module') for g in shell if g.get('module') not in modules]
check('配方 shell 引用的 module 全部在 registry', not missing, missing or f'{len(shell)} 组')
variant_bad = []
for g in shell:
    entry = modules.get(g.get('module') or '')
    if entry and g.get('variant') not in (entry.get('file') or {}):
        variant_bad.append(f"{g.get('module')}.{g.get('variant')}")
check('配方引用的 variant 真实存在', not variant_bad, variant_bad or 'ok')
check('registry.json 行尾 CRLF = 0（W-004 起的纪律）',
      REGISTRY.read_bytes().count(b'\r\n') == 0, 'ok')

# ── 4) 总高推算 ─────────────────────────────────────────────────────
lv = recipe.get('levels', {}) if recipe_ok else {}
podium_top = lv.get('podiumTop')
roof_top = lv.get('roofTop')
bands = lv.get('louverBands')
pitch = lv.get('louverBandPitch')
height_ok = (podium_top is not None and bands and pitch
             and abs(podium_top + bands * pitch - EXPECT_HEIGHT) < 0.01
             and abs(roof_top - EXPECT_HEIGHT) < 0.01)
check('总高推算 podiumTop + bands × pitch == 31.5', height_ok,
      f'{podium_top} + {bands} × {pitch} = '
      f'{(podium_top or 0) + (bands or 0) * (pitch or 0):.2f}' if height_ok else '不一致')
check('推算总高 == 场景 height == 31.5（不是 10m）',
      height_ok and abs((t.get('height') or 0) - EXPECT_HEIGHT) < 1e-9, 'ok')
check('百叶道距 = 原生 1.2m × scaleY（道间不裂缝不重叠）',
      abs(pitch - 1.2 * next((x.get('scaleY', 0) for x in shell if x.get('step') == 'louver'),
                             0)) < TOL,
      f"pitch={pitch}")
check('百叶区 23.96 / 1.2 → 20 道',
      bands == round((EXPECT_HEIGHT - podium_top) / 1.2), f'{bands} 道')

# ── 5) 实例数独立重算 ───────────────────────────────────────────────
def module_width(module_id):
    b = (modules.get(module_id) or {}).get('bounds') or {}
    lo, hi = b.get('min') or [0, 0, 0], b.get('max') or [0, 0, 0]
    return hi[0] - lo[0]


def ceil_div(value, unit):
    return int(-(-value // unit))


count_bad = []
declared_counts = {}
g_by_step = {g.get('step'): g for g in shell}

# 基座：内缩环按面重算
g = g_by_step.get('podium', {})
inset = recipe.get('massing', {}).get('podiumInset', 0)
pod_w = module_width('zsml_podium_stone')
long_len = EXPECT_BBOX_Z - 2 * inset   # 东西两面（沿 Z）
short_len = EXPECT_BBOX_X - 2 * inset  # 南北两面（沿 X）
pod_long, pod_short = ceil_div(long_len, pod_w), ceil_div(short_len, pod_w)
declared_sides = g.get('sides', [])
side_longs = [s for s in declared_sides if abs(s['length'] - long_len) < 0.05]
side_shorts = [s for s in declared_sides if abs(s['length'] - short_len) < 0.05]
pod_recomputed = 2 * pod_long + 2 * pod_short
if not (len(side_longs) == 2 and len(side_shorts) == 2
        and all(s['count'] == pod_long for s in side_longs)
        and all(s['count'] == pod_short for s in side_shorts)
        and g.get('count') == pod_recomputed):
    count_bad.append(f"podium: 声明 {g.get('count')} vs 重算 {pod_recomputed} "
                     f'（长边 {pod_long} 短边 {pod_short}）')
declared_counts['zsml_podium_stone'] = g.get('count')

# 百叶：直线段 × 道数（W-018 起为贴图平面 zsml_facade_louver_panel，单件 2 三角）
g = g_by_step.get('louver', {})
lv_w = module_width('zsml_facade_louver_panel')
skip = g.get('skipCorners', 0)
lv_long = ceil_div(EXPECT_BBOX_Z - 2 * skip, lv_w)
lv_short = ceil_div(EXPECT_BBOX_X - 2 * skip, lv_w)
lv_sides = g.get('sides', [])
lv_longs = [s for s in lv_sides if abs(s['length'] - (EXPECT_BBOX_Z - 2 * skip)) < 0.05]
lv_shorts = [s for s in lv_sides if abs(s['length'] - (EXPECT_BBOX_X - 2 * skip)) < 0.05]
per_band = 2 * lv_long + 2 * lv_short
lv_recomputed = per_band * bands
if not (len(lv_longs) == 2 and len(lv_shorts) == 2
        and all(s['count'] == lv_long for s in lv_longs)
        and all(s['count'] == lv_short for s in lv_shorts)
        and g.get('perBand') == per_band and g.get('count') == lv_recomputed):
    count_bad.append(f"louver: 声明 count={g.get('count')} perBand={g.get('perBand')} vs "
                     f'重算 perBand={per_band} 总数={lv_recomputed}（长边 {lv_long} 短边 {lv_short}）')
declared_counts['zsml_facade_louver_panel'] = g.get('count')
check('百叶实例 ≥ 1000（InstancedMesh 密带方案）',
      bool(g.get('count')) and g.get('count', 0) >= 1000, f"{g.get('count')} 件")

# 转角：Lead 2026-12-09 复核后方案 (b)——每角竖向叠 4 件原生 6m 弧段，不整体竖拉
g = g_by_step.get('corner', {})
corner_h = (modules.get('zsml_corner_curve') or {}).get('bounds', {}).get('max', [0, 0, 0])[1]
zone = EXPECT_HEIGHT - podium_top
stack_pitch = g.get('stackPitch') or 0
expect_scale_y = stack_pitch / corner_h if corner_h else None
if not (g.get('perCorner') == 4 and g.get('count') == 16 and corner_h
        and abs(stack_pitch * 4 - zone) < 0.05
        and expect_scale_y and abs(g.get('scaleY', 0) - expect_scale_y) < 0.01):
    count_bad.append(f"corner: count={g.get('count')}/perCorner={g.get('perCorner')} "
                     f"stackPitch={stack_pitch} scaleY={g.get('scaleY')} vs "
                     f'重算 16 件（4 角 × 4 叠）、{zone:.2f}m、scaleY={expect_scale_y}')
declared_counts['zsml_corner_curve'] = g.get('count')

# 屋顶花园：整铺网格
g = g_by_step.get('roof', {})
tile = g.get('tile', 6.0)
grid = g.get('grid', {})
rz, rx = ceil_div(EXPECT_BBOX_Z, tile), ceil_div(EXPECT_BBOX_X, tile)
if not (grid.get('alongZ') == rz and grid.get('alongX') == rx
        and g.get('count') == rz * rx):
    count_bad.append(f"roof: 声明 count={g.get('count')} grid={grid.get('alongZ')}×{grid.get('alongX')}"
                     f' vs 重算 {rz}×{rx}={rz * rx}')
declared_counts['zsml_roof_garden'] = g.get('count')
check('屋顶花园 ≥ 300 件', bool(g.get('count')) and g.get('count', 0) >= 300, f"{g.get('count')} 件")

# 广场：裙边剔除算法重算
g = g_by_step.get('plaza', {})
ptile = g.get('tile', 6.0)
pmargin = g.get('margin', 0)
outer_z, outer_x = EXPECT_BBOX_Z + 2 * pmargin, EXPECT_BBOX_X + 2 * pmargin
pnz, pnx = ceil_div(outer_z, ptile), ceil_div(outer_x, ptile)
plaza = 0
for ix in range(pnx):
    cx = -outer_x / 2 + ptile / 2 + ix * ptile
    for iz in range(pnz):
        cz = -outer_z / 2 + ptile / 2 + iz * ptile
        if abs(cx) < EXPECT_BBOX_X / 2 - 0.05 and abs(cz) < EXPECT_BBOX_Z / 2 - 0.05:
            continue
        plaza += 1
grid_ok = (g.get('grid', {}).get('alongZ') == pnz and g.get('grid', {}).get('alongX') == pnx)
if not (g.get('count') == plaza and grid_ok):
    count_bad.append(f'plaza: 声明 count={g.get("count")} vs 重算 {plaza}（网格 {pnz}×{pnx}）')
declared_counts['zsml_plaza_paving'] = g.get('count')

# 入口 / 指示牌
for step, lo, hi in (('entrance', 2, 3), ('sign', 2, 3)):
    g = g_by_step.get(step, {})
    if not (lo <= g.get('count', 0) <= hi and len(g.get('positions', [])) == g.get('count')):
        count_bad.append(f'{step}: count={g.get("count")} positions={len(g.get("positions", []))} '
                         f'应在 [{lo},{hi}] 且与 positions 等长')
    declared_counts[f'zsml_{step}'] = g.get('count')
MODULE_OF = {'entrance': 'zsml_entrance', 'sign': 'zsml_sign_corten', 'podium': 'zsml_podium_stone',
             'louver': 'zsml_facade_louver_panel', 'corner': 'zsml_corner_curve',
             'roof': 'zsml_roof_garden', 'plaza': 'zsml_plaza_paving'}

check('配方声明的实例数与独立重算一致（逐组）', not count_bad, count_bad or 'ok')
check('转角 16 件 = 4 角 × 4 叠原生 6m 弧段（不用 4 倍竖拉）',
      g_by_step.get('corner', {}).get('count') == 16
      and g_by_step.get('corner', {}).get('perCorner') == 4, 'Lead 2026-12-09 方案 (b)')
total_instances = sum(g.get('count', 0) for g in shell)
check('外壳实例合计 = 3,812', total_instances == 3812, f'{total_instances} 件')

# ── 6) 三角与 drawCall ──────────────────────────────────────────────
budget = recipe.get('budget', {}) if recipe_ok else {}
per_module = budget.get('perModule', {})
tri_bad = []
total_tri = 0
for step, g in g_by_step.items():
    module_id = MODULE_OF.get(step)
    entry = modules.get(module_id) or {}
    unit = entry.get('triangles')
    expect = g.get('count', 0) * unit
    decl = per_module.get(module_id, {})
    total_tri += expect
    if not (decl.get('count') == g.get('count') and decl.get('unit') == unit
            and decl.get('triangles') == expect):
        tri_bad.append(f'{module_id}: 声明 {decl} vs 重算 count={g.get("count")} unit={unit} tri={expect}')
check('分模块三角 = 实例数 × registry.triangles（逐组）', not tri_bad, tri_bad or 'ok')
check('三角合计 == 声明 187,426（W-018 百叶贴图面板化后）', budget.get('totalTriangles') == total_tri,
      f'{total_tri} vs 声明 {budget.get("totalTriangles")}')
check(f'三角合计 ≤ {MAX_TOTAL_TRI:,}', total_tri <= MAX_TOTAL_TRI,
      f'{total_tri:,}（perf {PERF_BUDGET:,} 的 {total_tri / PERF_BUDGET * 100:.2f}%）')
check('三角合计 ≤ perf 预算 12M 的 5%', total_tri <= PERF_BUDGET * 0.05,
      f'{total_tri / PERF_BUDGET * 100:.2f}%')
draw_calls = len({g.get('module') for g in shell})
check('drawCall = 模块种类数（InstancedMesh）== 声明 7',
      draw_calls == budget.get('drawCalls') == 7, f'{draw_calls}')
check('基座 = 80 件（内缩 1.5m 设计下 477.2m ÷ 6.12m 逐面取整）',
      declared_counts.get('zsml_podium_stone') == 80,
      f"{declared_counts.get('zsml_podium_stone')}（任务书初稿 ≥100 被 Lead 2026-12-09 更正取代）")

# ══════════════ 浏览器段（可选 --url；不可达/无 playwright → skipped）══════════════
# 2026-12-10 补：以前这个脚本只算配方数学，30/30 全绿，但 `?scene=zhongshan` 走**瓦片路径**，
# 那条路径压根没加载 zsml 外壳资产、也没调 mountZsmlBuildings —— 楼在游戏里是原体块，
# 3,812 实例没上屏。下面这几条就是"挂没挂上"，缺了它们配方再对也没意义。
skipped = 0
argv = sys.argv[1:]
url = argv[argv.index('--url') + 1] if '--url' in argv else None
if url:
    import subprocess
    import urllib.error
    import urllib.request

    reachable = False
    try:
        with urllib.request.urlopen(url, timeout=3) as resp:
            reachable = resp.status == 200
    except (urllib.error.URLError, OSError, ValueError):
        reachable = False
    if not reachable:
        print(f'SKIP 浏览器段：{url} 不可达', flush=True)
        skipped += 1
    else:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError:
            print('SKIP 浏览器段：本机没有 playwright', flush=True)
            sync_playwright = None
            skipped += 1
        if sync_playwright is not None:
            launch = json.loads(subprocess.check_output(
                ['node', '--input-type=module', '-e',
                 "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
                cwd=ROOT / 'world', text=True))
            launch = {('executable_path' if k == 'executablePath' else k): v for k, v in launch.items()}
            with sync_playwright() as pw:
                browser = pw.chromium.launch(**launch)
                page = browser.new_page(viewport={'width': 1280, 'height': 800})
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)[:160]))
                page.goto(url.rstrip('/') + '/?scene=zhongshan&time=day', wait_until='networkidle', timeout=180000)
                page.wait_for_function('window.__worldDebug', timeout=120000)
                page.wait_for_timeout(3000)
                scene_meshes = page.evaluate('__worldDebug.read().scene.meshes') or []
                zsml = [m for m in scene_meshes if str(m.get('name', '')).startswith('city-zsml-')]
                louver = next((m for m in zsml if 'louver' in m['name']), None)
                louver_map = page.evaluate(
                    """(name) => {
                      const o = name && __cityThreeScene.getObjectByName(name);
                      const m = o && o.material;
                      return {map: !!(m && m.map), img: !!(m && m.map && m.map.image)};
                    }""", louver['name'] if louver else '')
                instanced = sum(int(m.get('instanced') or 1) for m in zsml)
                triangles = sum(float(m.get('triangles') or 0) for m in zsml)
                check('B1 瓦片路径挂上 zsml 整栋（7 个 InstancedMesh）',
                      len(zsml) == 7, [m['name'].split('-zsml-')[-1] for m in zsml])
                # 配方声明 3,812 实例 / 187,426 三角；运行时 `zsmlLayout` 会剔除**与楼体重叠的 41 块广场铺装**
                # （88 三角/块），所以挂载面是 3,771 / 183,818。这两个数必须自洽：
                # 3,812 − 41 = 3,771；187,426 − 41×88 = 183,818。
                PLAZA_DROPPED = 41
                PLAZA_UNIT = 88
                check('B2 挂载实例合计 == 3,771（配方 3,812 − 广场剔除 41）',
                      instanced == 3812 - PLAZA_DROPPED, {'instanced': instanced})
                check('B3 挂载三角合计 == 183,818（187,426 − 41×88）',
                      abs(triangles - (187426 - PLAZA_DROPPED * PLAZA_UNIT)) <= 1, {'triangles': triangles})
                check('B4 百叶面板贴图真的加载（material.map + image）',
                      bool(louver) and louver_map.get('map') and louver_map.get('img'),
                      {'louver': louver and louver['name'], 'map': louver_map})
                check('B5 零 pageerror', not errors, errors[:2])
                browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
