# -*- coding: utf-8 -*-
"""W-031：瓦片路径的背景车流（traffic）——聚合 LOD0 片 roads → 延迟重建。

为什么需要：`runtime.mountTraffic()` 第一行 `if (!this.data.roads.length) return;`——瓦片路径
`data.roads` 为空（道路在每片 `payload.roads`），所以**一条背景车流都没有**。单 JSON 路径有
（`__trafficDebug.read().cars > 0`）。W-031 在 `TileStreamer` 里把「已加载 LOD0 片的 roads」聚合
成一份路网，延迟重建一次全局车流（跨路网连续，不按片一套），每帧 `traffic.update(...)` 接进
`tickCrowd` 同级。

本脚本从浏览器侧断言（瓦片 `?scene=futian&style=b` vs 单 JSON `&tiles=0`）：
1. 瓦片 `__tileTrafficDebug.read()` 有 cars / 三角 / mesh；
2. 瓦片 cars ≥ 5（先实测再定，见下）；与单 JSON cars 同数量级（比值 ∈ [0.2, 5]）；
3. 2 秒后车位置有变化（≥20% 位移 >0.5m）；
4. `rebuilds` 合理（10s 内 ≤8，防每帧重建）；
5. 两条路径零 pageerror；输出 {"passed":N,"total":M,"skipped":K}，skipped=0。

阈值怎么定的（2026-12-11 实测，futian 6 片全加载，聚合 809 条路 → 189 条可撒车车行道，
总长 50,932m，`planTraffic` 在 spawn 800m 内按 nearMax 截到 120 辆）：
- 单 JSON 整城 `__trafficDebug.read().cars` 实测也是 120（同一 nearMax 截断）。
- 每辆停车 LOD ≤272 三角；120 辆 ≈ 3.3 万三角，3 个 InstancedMesh（sedan/taxi/van）。
- 取 cars ≥ 5：远低于实测 120，但足以把"一条车都没有"挡在门外。

用法（需 dev 5200）：
    python scripts/verify/verify-tile-traffic.py --url http://127.0.0.1:5200/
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

# 任务书阈值（实测见文件头；"一条车都没有"会被挡在门外）。
CARS_MIN = 5
# 与单 JSON 同一数量级：瓦片 / 单 JSON 的比值落在 [0.2, 5.0]。
RATIO_MIN, RATIO_MAX = 0.2, 5.0
# 2 秒后位移 >0.5m 的车占比下限。
MOVE_RATIO_MIN = 0.2
# 10 秒内重建次数上限（防每帧重建）。
REBUILDS_MAX = 8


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

            # ── 单 JSON 路径（对照，tiles=0）：`__trafficDebug` ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_single = []
            page.on('pageerror', lambda e: errors_single.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&tiles=0&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 车流 GLB 模型异步加载（约 16s 才出现 __trafficDebug）；等它或超时。
            try:
                page.wait_for_function('window.__trafficDebug', timeout=40000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            single_traffic = page.evaluate('window.__trafficDebug ? window.__trafficDebug.read() : null')
            single_cars = (single_traffic or {}).get('cars', 0)
            check('S1 单 JSON 路径 __trafficDebug 有车', single_cars > 0, single_cars)
            check('S2 单 JSON 路径零 pageerror', not errors_single, errors_single[:2])
            page.close()

            # ── 瓦片路径（默认 tiles=1）：`__tileTrafficDebug`（W-031 新增聚合） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors_tile = []
            page.on('pageerror', lambda e: errors_tile.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 瓦片是流式加载：等出生片都建完、车流聚合非空（延迟重建：2s 节流 + 3s 稳定）。
            try:
                page.wait_for_function(
                    "() => { const d = window.__tileTrafficDebug && window.__tileTrafficDebug.read();"
                    " return d && (d.cars || 0) > 0; }", timeout=120000)
            except Exception:
                pass
            page.wait_for_timeout(3000)
            tile = page.evaluate('window.__tileTrafficDebug ? window.__tileTrafficDebug.read() : null')
            tile = tile or {}
            t_cars = tile.get('cars', 0)
            t_tri = tile.get('triangles', 0)
            t_meshes = tile.get('meshes', 0)
            t_rebuilds = tile.get('rebuilds', 0)
            check('T1 瓦片路径 __tileTrafficDebug 有数据', bool(tile), tile)
            check(f'T2 瓦片 cars ≥ {CARS_MIN}', t_cars >= CARS_MIN, t_cars)
            check('T3 瓦片三角 > 0', t_tri > 0, t_tri)
            check('T4 瓦片 mesh > 0（sedan/taxi/van）', t_meshes > 0, t_meshes)

            # 与单 JSON 同数量级（比值 ∈ [0.2, 5]）。
            if single_cars > 0:
                r = t_cars / single_cars
                check(f'T5 cars 与单 JSON 同数量级（比值 ∈ [{RATIO_MIN},{RATIO_MAX}]）',
                      RATIO_MIN <= r <= RATIO_MAX, round(r, 3))
            else:
                check('T5 cars 与单 JSON 同数量级（单 JSON 无车，跳过比值）', True, 'single=0')
            check('T6 瓦片路径零 pageerror', not errors_tile, errors_tile[:2])

            # ── T7：2 秒后车位置有变化（≥20% 位移 >0.5m） ──
            # 读前 N 辆车的世界坐标（readCar），等 2s 再读；只统计在 updateRadius(600m) 内的车。
            read_cars = """() => {
              const d = window.__tileTrafficDebug;
              if (!d || !d.readCar) return null;
              const n = (d.read().cars) || 0;
              const out = [];
              for (let i = 0; i < n; i++) {
                const c = d.readCar(i);
                if (c) out.push([c.x, c.z]);
              }
              return out;
            }"""
            before_cars = page.evaluate(read_cars)
            page.wait_for_timeout(2000)
            after_cars = page.evaluate(read_cars)
            if before_cars and after_cars and len(before_cars) == len(after_cars) and len(before_cars) > 0:
                moved = 0
                for a, b in zip(before_cars, after_cars):
                    if ((a[0]-b[0])**2 + (a[1]-b[1])**2) ** 0.5 > 0.5:
                        moved += 1
                ratio = moved / len(before_cars)
                check(f'T7 车位移（≥{MOVE_RATIO_MIN:.0%} 位移 >0.5m）', ratio >= MOVE_RATIO_MIN,
                      f'{moved}/{len(before_cars)} = {ratio:.0%}')
            else:
                check(f'T7 车位移（≥{MOVE_RATIO_MIN:.0%} 位移 >0.5m）', False,
                      f'读不到车 before={bool(before_cars)} after={bool(after_cars)}')

            # ── T8：重建次数合理（10s 内 ≤8，防每帧重建） ──
            # 记当前 rebuilds，等 10s 再读，差值必须 ≤8。
            r_before = page.evaluate('window.__tileTrafficDebug ? window.__tileTrafficDebug.read().rebuilds : 0') or 0
            page.wait_for_timeout(10000)
            r_after = page.evaluate('window.__tileTrafficDebug ? window.__tileTrafficDebug.read().rebuilds : 0') or 0
            check(f'T8 10s 内重建次数 ≤ {REBUILDS_MAX}', (r_after - r_before) <= REBUILDS_MAX,
                  f'before={r_before} after={r_after} delta={r_after - r_before}')
            check('T9 动画/重建期间零 pageerror', not errors_tile, errors_tile[:2])

            # ── T10（W-032）：玩家车避让——setPlayerCars 生效，背景车位移明显下降 ──
            # 做法：找一辆正在推进的车，估算它的行驶方向（两帧差分），把"玩家车"放到它前方 3m
            # （avoidDistance=7m 内、锥内），采样该车 2s 位移，与"不设玩家车"时的 2s 位移对比。
            # 位移 ≤60% 即视为避让生效（撞车协议：stop 2s → detour 侧移，期间不推进 s）。
            # 若附近恰好没有可测的车（密度低 / 全在 600m 外），退回备选：断言 setPlayerCars 生效
            # —— 至少有一辆车被置为 stopped（readCar().stopped）或位移下降。
            read_all = """() => {
              const d = window.__tileTrafficDebug;
              if (!d || !d.readCar) return null;
              const n = (d.read().cars) || 0;
              const out = [];
              for (let i = 0; i < n; i++) {
                const c = d.readCar(i);
                if (c) out.push({ i, x: c.x, z: c.z, stopped: c.stopped });
              }
              return out;
            }"""
            t10_detail = 'no-candidate'
            t10_ok = False
            try:
                p0 = page.evaluate(read_all) or []
                page.wait_for_timeout(120)
                p1 = page.evaluate(read_all) or []
                # 两帧差分找正在动的车（位移 >0.3m，确保速度方向可信）。
                by_i0 = {c['i']: c for c in p0}
                moving = []
                for c in p1:
                    a = by_i0.get(c['i'])
                    if not a:
                        continue
                    dx, dz = c['x'] - a['x'], c['z'] - a['z']
                    dist = (dx * dx + dz * dz) ** 0.5
                    if dist > 0.3:
                        moving.append((c['i'], c['x'], c['z'], dx / dist, dz / dist))
                if moving:
                    # 取离原点最近的一辆（保证在 updateRadius 内、每帧都推进）。
                    moving.sort(key=lambda m: m[1] ** 2 + m[2] ** 2)
                    ci, cx, cz, vx, vz = moving[0]

                    def car_pos(idx):
                        return page.evaluate(
                            "(i) => { const c = window.__tileTrafficDebug.readCar(i);"
                            " return c ? [c.x, c.z, c.stopped] : null; }", idx)

                    def car_vel(idx):
                        # 两帧差分取该车**当前**位置与速度方向（放玩家车前必须用最新位置，
                        # 否则 2s 基线期间车已跑远，旧位置不再在它前方）。
                        a = car_pos(idx)
                        page.wait_for_timeout(120)
                        b = car_pos(idx)
                        if not a or not b:
                            return None
                        dx, dz = b[0] - a[0], b[1] - a[1]
                        dist = (dx * dx + dz * dz) ** 0.5
                        if dist < 1e-3:
                            return None
                        return (b[0], b[1], dx / dist, dz / dist)

                    # 基线：不设玩家车，该车 2s 位移。
                    b0 = car_pos(ci)
                    page.wait_for_timeout(2000)
                    b1 = car_pos(ci)
                    if b0 and b1:
                        base_disp = ((b0[0] - b1[0]) ** 2 + (b0[1] - b1[1]) ** 2) ** 0.5
                        # 基线后重新取该车**当前**位置/方向，把玩家车放到它前方 3m。
                        cur = car_vel(ci)
                        if cur is None:
                            t10_detail = f'car#{ci} 基线后已停/读不到速度'
                        else:
                            ncx, ncz, nvx, nvz = cur
                            px, pz = ncx + nvx * 3.0, ncz + nvz * 3.0
                            page.evaluate(
                                "(p) => window.__tileTrafficDebug.setPlayerCars([p])", [px, pz])
                            # 采样 2s（撞车协议 stop 2s，期间不推进 s）。
                            a0 = car_pos(ci)
                            page.wait_for_timeout(2000)
                            a1 = car_pos(ci)
                            page.evaluate("() => window.__tileTrafficDebug.setPlayerCars(null)")
                            if a0 and a1:
                                avoid_disp = ((a0[0] - a1[0]) ** 2 + (a0[1] - a1[1]) ** 2) ** 0.5
                                stopped_now = bool(a1[2])
                                if base_disp > 0.5:
                                    ratio10 = avoid_disp / base_disp
                                    t10_ok = (ratio10 <= 0.6) or stopped_now
                                    t10_detail = (f'car#{ci} base2s={base_disp:.2f}m avoid2s={avoid_disp:.2f}m '
                                                  f'ratio={ratio10:.0%} stopped={stopped_now}')
                                else:
                                    t10_ok = stopped_now
                                    t10_detail = (f'car#{ci} base2s={base_disp:.2f}m(过小) '
                                                  f'avoid2s={avoid_disp:.2f}m stopped={stopped_now}')
                            else:
                                t10_detail = f'car#{ci} 采样失败'
                    else:
                        t10_detail = f'car#{ci} 读不到位置'
                else:
                    # 备选：附近无推进中的车 → 断言 setPlayerCars 至少让某辆车 stopped。
                    page.evaluate(
                        "(p) => window.__tileTrafficDebug.setPlayerCars([p])", [[0, 0]])
                    page.wait_for_timeout(300)
                    stopped_any = page.evaluate(
                        "() => { const d = window.__tileTrafficDebug; const n = d.read().cars || 0;"
                        " for (let i = 0; i < n; i++) { const c = d.readCar(i);"
                        " if (c && c.stopped) return true; } return false; }")
                    page.evaluate("() => window.__tileTrafficDebug.setPlayerCars(null)")
                    t10_ok = bool(stopped_any)
                    t10_detail = f'no-moving-car; stoppedAny={stopped_any}（备选断言）'
            except Exception as exc:  # noqa: BLE001
                t10_detail = f'exception: {str(exc)[:120]}'
            check('T10 玩家车避让（setPlayerCars → 背景车位移 ≤60% 或 stopped）', t10_ok, t10_detail)

            print(f'INFO 单 JSON: cars={single_cars}', flush=True)
            print(f'INFO 瓦片: cars={t_cars} tri={t_tri} meshes={t_meshes} rebuilds={t_rebuilds}', flush=True)
            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
