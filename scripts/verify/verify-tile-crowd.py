# -*- coding: utf-8 -*-
"""W-029：瓦片路径三层街景（道路标线 / 路边停车 / 街上行人）按片从 tile roads 生成。

为什么需要：W-028 让瓦片路径有灯/椅/桶，但**行人(crowd)=0、路边停车=0、道路标线=0**——
这三层都在 runtime 用场景级 `data.roads`（`runtime.mountStreetLayers()`），而瓦片路径
`data.roads` 为空（道路在每片 `payload.roads`）。W-029 在 `TileStreamer` 里按片用
`payload.roads` 调同一套生成器（`roadMarkings` / `carPlacements` / `prepareCrowdWorld`+
`planCrowd`+`buildCrowdLayer`），随片销毁、加全局预算。

本脚本从浏览器侧断言（瓦片 `?scene=futian&style=b` vs 单 JSON `&tiles=0`）：
1. 瓦片路径 `__tileCrowdDebug.read()` 有 markings 三角 / parked 车数 / persons；
2. 瓦片 persons ≥ 50、parked cars ≥ 10、markings 三角 > 0（任务书阈值，先实测再定，见下）；
3. 与单 JSON 同数量级：persons / markings 三角的比值 ∈ [0.2, 5]；parked 与单 JSON
   `carPlacements`（`city-cars`，CAR_COUNT=10 辆）同系统，比值 ∈ [0.2, 5]；
4. 两条路径零 pageerror；输出 {"passed":N,"total":M,"skipped":K}，skipped=0。

W-033 追加 T11（夜间/雨天状态透传，瓦片路径以前 `crowdState` 一直是 undefined）：
- `?time=night` 打开后 `lightingState().current === 'night'`；
- 夜间**可见**行人数 ≤ 白天 60%。注意 `__tileCrowdDebug.read().persons` 是建层时的人数
  （`planCrowd` 的总数），夜间减半不是重建、而是每帧 `CrowdLayer.update(state)` 里的
  `applyNight` 把人 `nightActive=false` 的 4 个部件矩阵缩到 0——所以这里读实例矩阵原始数据
  （`scene.traverse` 找 `city-crowd` 的 `instanceMatrix.array`，按每 4 实例一组数非零缩放组）；
- 夜间 `__tileTrafficDebug.read().cars > 0`、零 pageerror。
  2026-12-11 实测：白天 2170/2177 可见，夜间 1034/2177（48%），夜间 cars=365。

阈值怎么定的（2026-12-11 实测，futian 6 片，逐片跑生成器）：
- 瓦片聚合（6 片全加载）：markings 24,650 三角 / parked 156 候选（预算 40 辆）/ persons 2,236；
- 单 JSON：markings 27,210 三角 / parked `__parkedDebug` 1,105 辆（GLB 层，不同系统）/
  persons 2,066；单 JSON `carPlacements`（`city-cars`）= 10 辆。
- 比值：markings 24650/27210=0.91、persons 2236/2066=1.08、parked 40/10=4.0，均 ∈ [0.2,5]。
- 取 persons≥50 / parked≥10 / markings>0：远低于实测值，但足以把"三层全 0"挡在门外。

用法（需 dev 5200）：
    python scripts/verify/verify-tile-crowd.py --url http://127.0.0.1:5200/
    WORLD_GPU=1 ...   # 可选；默认按 chromium.mjs 走软件渲染
输出最后一行 {"passed": N, "total": M, "skipped": K}。
"""
import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
results = []

# 任务书阈值（实测见文件头；三层全 0 会被挡在门外）。
PERSONS_MIN = 50
PARKED_MIN = 10
# 与单 JSON 同一数量级：瓦片 / 单 JSON 的比值落在 [0.2, 5.0]。
RATIO_MIN, RATIO_MAX = 0.2, 5.0

# 单 JSON `city-cars` 的辆数 = `carPlacements(data, CAR_COUNT)` 的 CAR_COUNT（geometry.ts）。
# 瓦片 parked 用的是同一套 `carPlacements` 低模盒车，所以按它做同系统对照。
SINGLE_CAR_COUNT = 10

# W-033：夜间可见行人数 ≤ 白天的 60%（`CROWD.nightKeepPercent=50` → 理论 50%，
# `planCrowd` 用哈希分 nightActive，单片±2% 波动；60% 是任务书给的上限）。
NIGHT_PERSONS_RATIO_MAX = 0.6


def check(label, ok, detail=None):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + label + (f': {detail}' if detail is not None else ''), flush=True)


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

reachable = False
try:
    with urllib.request.urlopen(args.url, timeout=5) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

skipped = 0
if not reachable:
    print(f'SKIP {args.url} 不可达', flush=True)
    skipped += 1
else:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print('SKIP 本机没有 playwright', flush=True)
        sync_playwright = None
        skipped += 1
    if sync_playwright is not None:
        launch = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
            cwd=WORLD, text=True))
        launch = {('executable_path' if k == 'executablePath' else k): v for k, v in launch.items()}
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch)

            # ── 单 JSON 路径（对照，tiles=0）：`__crowdDebug` / `__markingsDebug` / `__parkedDebug` ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_single = []
            page.on('pageerror', lambda e: errors_single.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&tiles=0&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # parked GLB 层异步加载（实测约 16s 才出现 __parkedDebug）；等它或超时。
            try:
                page.wait_for_function('window.__parkedDebug', timeout=40000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            single_crowd = page.evaluate('window.__crowdDebug ? window.__crowdDebug.read() : null')
            single_marks = page.evaluate('window.__markingsDebug ? window.__markingsDebug.read() : null')
            single_parked = page.evaluate('window.__parkedDebug ? window.__parkedDebug.read() : null')
            single_persons = (single_crowd or {}).get('persons', 0)
            single_mark_tri = (single_marks or {}).get('triangles', 0)
            single_parked_cars = sum(((single_parked or {}).get('counts') or {}).values())
            check('S1 单 JSON 路径 __crowdDebug 有人', single_persons > 0, single_persons)
            check('S2 单 JSON 路径 __markingsDebug 有标线', single_mark_tri > 0, single_mark_tri)
            check('S3 单 JSON 路径零 pageerror', not errors_single, errors_single[:2])
            page.close()

            # ── 瓦片路径（默认 tiles=1）：`__tileCrowdDebug`（W-029 新增聚合） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_tile = []
            page.on('pageerror', lambda e: errors_tile.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 瓦片是流式加载：等出生片都建完、三层聚合非空。
            try:
                page.wait_for_function(
                    "() => { const d = window.__tileCrowdDebug && window.__tileCrowdDebug.read();"
                    " return d && (d.persons || 0) > 0 && (d.markingsTriangles || 0) > 0; }", timeout=120000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            tile = page.evaluate('window.__tileCrowdDebug ? window.__tileCrowdDebug.read() : null')
            tile = tile or {}
            t_persons = tile.get('persons', 0)
            t_mark_tri = tile.get('markingsTriangles', 0)
            t_parked = tile.get('parked', 0)
            check('T1 瓦片路径 __tileCrowdDebug 有数据', bool(tile), tile)
            check(f'T2 瓦片 persons ≥ {PERSONS_MIN}', t_persons >= PERSONS_MIN, t_persons)
            check(f'T3 瓦片 parked cars ≥ {PARKED_MIN}', t_parked >= PARKED_MIN, t_parked)
            check('T4 瓦片 markings 三角 > 0', t_mark_tri > 0, t_mark_tri)

            # 与单 JSON 同数量级（比值 ∈ [0.2, 5]）。
            def ratio_ok(t, s):
                if s <= 0:
                    return None
                r = t / s
                return (RATIO_MIN <= r <= RATIO_MAX), round(r, 3)

            persons_ratio = ratio_ok(t_persons, single_persons)
            marks_ratio = ratio_ok(t_mark_tri, single_mark_tri)
            parked_ratio = ratio_ok(t_parked, SINGLE_CAR_COUNT)
            check(f'T5 persons 与单 JSON 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                  bool(persons_ratio and persons_ratio[0]), persons_ratio)
            check(f'T6 markings 三角与单 JSON 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                  bool(marks_ratio and marks_ratio[0]), marks_ratio)
            check(f'T7 parked 与单 JSON carPlacements 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                  bool(parked_ratio and parked_ratio[0]), parked_ratio)
            check('T8 瓦片路径零 pageerror', not errors_tile, errors_tile[:2])

            # ── T9（W-030）：行人步行动画——实例矩阵真的在动 ──
            # 记 50 个实例矩阵 → 等 2s → 再读；断言 ≥10% 位移 >0.05m，且 crowd update 耗时
            # 没有明显恶化（≤ 改前 1.5 倍；改前静态=0ms，这里用 crowdUpdateMs 实测）。
            # 取矩阵走 __worldDebug.scene() 里第一个 city-crowd 的 instanceMatrix。
            read_matrices = """() => {
              const dbg = window.__worldDebug;
              const scene = dbg && dbg.scene ? dbg.scene() : null;
              if (!scene) return null;
              let mesh = null;
              scene.traverse(o => { if (!mesh && o.isInstancedMesh && o.name === 'city-crowd') mesh = o; });
              if (!mesh) return null;
              const arr = mesh.instanceMatrix.array;
              const n = Math.min(50, mesh.count);
              const out = [];
              for (let i = 0; i < n; i++) out.push([arr[i*16+12], arr[i*16+13], arr[i*16+14]]);
              return out;
            }"""
            before_m = page.evaluate(read_matrices)
            crowd_ms_before = (tile.get('crowdUpdateMs') or 0)
            page.wait_for_timeout(2000)
            after_m = page.evaluate(read_matrices)
            tile_after = page.evaluate('window.__tileCrowdDebug ? window.__tileCrowdDebug.read() : null') or {}
            crowd_ms_after = tile_after.get('crowdUpdateMs') or 0
            if before_m and after_m and len(before_m) == len(after_m):
                moved = 0
                for a, b in zip(before_m, after_m):
                    if ((a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2) ** 0.5 > 0.05:
                        moved += 1
                ratio = moved / len(before_m)
                check('T9a 行人实例有位移（≥10% 位移 >0.05m）', ratio >= 0.1,
                      f'{moved}/{len(before_m)} = {ratio:.0%}')
            else:
                check('T9a 行人实例有位移（≥10% 位移 >0.05m）', False,
                      f'读不到矩阵 before={bool(before_m)} after={bool(after_m)}')
            # crowd update 耗时：改前静态 0ms；改后应 ≤2ms/帧（任务书预算）。
            check('T9b crowd update ≤2ms/帧', crowd_ms_after <= 2.0,
                  f'before={crowd_ms_before}ms after={crowd_ms_after}ms')
            check('T9c 动画期间零 pageerror', not errors_tile, errors_tile[:2])
            print(f'INFO W-030: crowdUpdateMs before={crowd_ms_before} after={crowd_ms_after}', flush=True)

            # ── T11（W-033）：夜间状态真的传到瓦片 crowd/traffic ──
            # 为什么查"可见人数"而不是 `__tileCrowdDebug.read().persons`：persons 是**建层时**的
            # 计划人数（`planCrowd` 的总数），夜间减半不是重建、而是 `CrowdLayer.update(state)`
            # 里的 `applyNight` 把 `nightActive=false` 的人 4 个部件矩阵缩到 0（每人数 4 个实例）。
            # 读原始矩阵（不是实例矩阵的副本）数"有非零缩放的组"= 真正站着的人。
            read_visible = """() => {
              const dbg = window.__worldDebug;
              const scene = dbg && dbg.scene ? dbg.scene() : null;
              if (!scene) return null;
              let groups = 0, planned = 0, meshes = 0;
              scene.traverse(o => {
                if (!o.isInstancedMesh || o.name !== 'city-crowd') return;
                meshes++;
                const arr = o.instanceMatrix.array;
                const persons = Math.floor(o.count / 4);
                planned += persons;
                for (let p = 0; p < persons; p++) {
                  const i = p * 4 * 16;  // 每行 16 个数；每人数 4 个部件，看第 1 个部件矩阵的缩放
                  if (Math.abs(arr[i]) + Math.abs(arr[i + 1]) + Math.abs(arr[i + 4]) > 1e-6) groups++;
                }
              });
              return { groups, planned, meshes };
            }"""
            day_visible = page.evaluate(read_visible) or {}
            day_groups = day_visible.get('groups', 0)

            page_n = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_night = []
            page_n.on('pageerror', lambda e: errors_night.append(str(e)[:160]))
            page_n.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=night',
                        wait_until='networkidle', timeout=180000)
            page_n.wait_for_function('window.__worldDebug', timeout=120000)
            try:
                page_n.wait_for_function(
                    "() => { const d = window.__tileCrowdDebug && window.__tileCrowdDebug.read();"
                    " return d && (d.persons || 0) > 0; }", timeout=120000)
            except Exception:
                pass
            # night 是 `setLightingImmediate`（加载前就生效），state 每帧都在传；等几何流式稳定即可。
            page_n.wait_for_timeout(8000)
            night_lighting = page_n.evaluate('window.__worldDebug.lightingState()')
            night_visible = page_n.evaluate(read_visible) or {}
            night_groups = night_visible.get('groups', 0)
            night_planned = night_visible.get('planned', 0)
            night_traffic = page_n.evaluate('window.__tileTrafficDebug ? window.__tileTrafficDebug.read() : null') or {}
            night_cars = night_traffic.get('cars', 0)
            check('T11a 夜间光照状态真的生效（current=night）',
                  (night_lighting or {}).get('current') == 'night', night_lighting)
            night_ratio = (night_groups / day_groups) if day_groups > 0 else None
            check('T11b 夜间可见行人 ≤ 白天 60%（nightActive 约半数）',
                  night_ratio is not None and night_ratio <= NIGHT_PERSONS_RATIO_MAX,
                  f'day={day_groups}/{day_visible.get("planned")} night={night_groups}/{night_planned} '
                  f'ratio={"n/a" if night_ratio is None else f"{night_ratio:.0%}"}')
            check('T11c 夜间瓦片 traffic cars > 0', night_cars > 0, night_cars)
            check('T11d 夜间零 pageerror', not errors_night, errors_night[:2])
            print(f'INFO W-033 夜间: groups={night_groups}/{night_planned} cars={night_cars} '
                  f'day_groups={day_groups}', flush=True)
            page_n.close()

            print(f'INFO 单 JSON: persons={single_persons} markingsTri={single_mark_tri} '
                  f'parkedGLB={single_parked_cars} carPlacements={SINGLE_CAR_COUNT}', flush=True)
            print(f'INFO 瓦片: persons={t_persons} markingsTri={t_mark_tri} parked={t_parked} (meshes={tile.get("crowdMeshes")})', flush=True)
            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
