# -*- coding: utf-8 -*-
"""T-125 路上车流验收：规模 / 在动 / 撞车避让 / 夜密度 / 帧率 / 截图。

依赖 runtime 接线后的调试口（接口申请在任务文件里）：
  `__trafficDebug = { read(), near(x, z, r), readCar(i),
                      setPlayerCars(cars: [x,z][]) | null,   // null = 跟随真实驾驶车
                      setVisible(on) }`
  read(): { cars, nearSpawn, nightActive, byKind, drawCalls }
  车流 update() 的 playerCars 默认取"当前驾驶的玩家车"；verify 用 setPlayerCars 注入
  一个幽灵玩家车来测「停 2s → 侧移 1.6m → 回正」，不改产品行为。

用法（仓库根目录；先起 5200）：
    python scripts/verify/verify-traffic.py
"""
import argparse
import json
import math
import statistics
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-125'))
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=150000, step_ms=300):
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


def hide_hud(page):
    page.evaluate("""() => {
      for (const s of ['#aio-debug-panel','#world-scenes','#fly-hint','#city-info','#city-nav','#city-pick',
        '#city-info-reopen','#aio-nav','#aio-phone','#aio-onboarding','#aio-follow','#aio-prompt',
        '#aio-subtitles','#aio-keys']) { const el=document.querySelector(s); if (el) el.style.display='none'; }
    }""")


def fps_sample(page, ms=1200):
    return page.evaluate("""(ms) => new Promise(resolve => {
      const frames = []; let last = performance.now(), start = last;
      function tick(now) { frames.push(now - last); last = now; if (now - start < ms) requestAnimationFrame(tick); else resolve(frames); }
      requestAnimationFrame(tick);
    })""", ms)


shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1440, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=day&debug=1', wait_until='networkidle', timeout=180000)
    ready = wait_js(page, 'typeof window.__trafficDebug === "object" && typeof window.__worldDebug === "object"')
    check('车流调试口就绪', ready)
    if ready:
        page.wait_for_timeout(2500)
        stats = page.evaluate('__trafficDebug.read()')
        spawn = [-314.77, 372.08]
        near200 = page.evaluate('([x, z]) => __trafficDebug.near(x, z, 200)', spawn)
        check('出生点 200m 内 ≥10 辆', near200 >= 10, near200)
        check('车型组 ≤3（一个 kind 一个 mesh）', 1 <= stats['drawCalls'] <= 3, stats['drawCalls'])
        world = page.evaluate('__worldDebug.read()')
        traffic_meshes = [mesh for mesh in world['scene']['meshes'] if mesh['name'].startswith('city-traffic-')]
        check('场景里的 city-traffic-* 组数 = drawCalls', len(traffic_meshes) == stats['drawCalls'],
              {'meshes': [mesh['name'] for mesh in traffic_meshes], 'stats': stats['drawCalls']})
        # 在动：同一批车 1.2s 后的位置变化 ≥ 8 辆。
        before = page.evaluate('([x, z]) => { const out = []; for (let i = 0; i < __trafficDebug.read().cars; i++) { const car = __trafficDebug.readCar(i); if (car && Math.hypot(car.x - x, car.z - z) <= 200) out.push([i, car.x, car.z]); } return out; }', spawn)
        page.wait_for_timeout(1200)
        after = page.evaluate('([x, z]) => { const out = []; for (let i = 0; i < __trafficDebug.read().cars; i++) { const car = __trafficDebug.readCar(i); if (car && Math.hypot(car.x - x, car.z - z) <= 200) out.push([i, car.x, car.z]); } return out; }', spawn)
        moved = 0
        after_map = {item[0]: item for item in after}
        for index, x, z in before:
            item = after_map.get(index)
            if item and math.hypot(item[1] - x, item[2] - z) > 0.5:
                moved += 1
        check('200m 内 ≥8 辆在动', moved >= 8, {'moved': moved, 'near': len(before)})
        # 撞车协议：注入幽灵玩家车在这辆车正前方 4m。
        probe = page.evaluate("""() => {
          const spawn = [-314.77, 372.08];
          let best = null;
          for (let i = 0; i < __trafficDebug.read().cars; i++) {
            const car = __trafficDebug.readCar(i);
            if (!car) continue;
            const d = Math.hypot(car.x - spawn[0], car.z - spawn[1]);
            if (d < 200 && (!best || d < best.d)) best = { i, d, x: car.x, z: car.z };
          }
          return best;
        }""")
        if probe:
            index = probe['i']
            before_car = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
            # 用「朝最近方向」近似车头方向：取车在 1s 前后位移方向。
            page.wait_for_timeout(800)
            mid_car = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
            dx = mid_car['x'] - before_car['x']
            dz = mid_car['z'] - before_car['z']
            length = math.hypot(dx, dz) or 1
            ghost = [mid_car['x'] + dx / length * 4, mid_car['z'] + dz / length * 4]
            page.evaluate('(cars) => __trafficDebug.setPlayerCars(cars)', [ghost])
            stopped = False
            frozen = None
            for _ in range(20):
                page.wait_for_timeout(200)
                car = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
                if car['stopped']:
                    stopped = True
                    frozen = car
                    break
            check('玩家车在前方时背景车停下', stopped, None)
            page.wait_for_timeout(1200)
            car_later = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
            frozen_ok = frozen is not None and math.hypot(car_later['x'] - frozen['x'], car_later['z'] - frozen['z']) < 0.3
            check('停下期间位置不动（2s 窗口内）', frozen_ok,
                  frozen and {'dx': round(car_later['x'] - frozen['x'], 2), 'dz': round(car_later['z'] - frozen['z'], 2)})
            # 2s 后侧移绕行。
            page.wait_for_timeout(1500)
            detouring = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
            distance_from_frozen = math.hypot(detouring['x'] - frozen['x'], detouring['z'] - frozen['z']) if frozen else 0
            check('2s 后开始绕行（位置离开原位 ≥0.5m）', distance_from_frozen >= 0.5, round(distance_from_frozen, 2))
            page.evaluate('__trafficDebug.setPlayerCars(null)')
            page.wait_for_timeout(1200)
            resumed = page.evaluate('(i) => __trafficDebug.readCar(i)', index)
            check('玩家车离开后恢复行驶（位置继续变化）',
                  math.hypot(resumed['x'] - detouring['x'], resumed['z'] - detouring['z']) > 0.5,
                  {'stopped': resumed['stopped']})
        else:
            check('找到一辆可测的 200m 内背景车', False, probe)
        # fps：显示/隐藏交替 3 轮取中位（同 T-124 的量法）。
        def measure(visible):
            page.evaluate('(on) => __trafficDebug.setVisible(on)', visible)
            page.wait_for_timeout(350)
            frames = [frame for frame in fps_sample(page) if frame > 0]
            return statistics.median(frames) if frames else 0
        measure(True)
        with_samples = [measure(True) for _ in range(3)]
        without_samples = [measure(False) for _ in range(3)]
        page.evaluate('__trafficDebug.setVisible(true)')
        frame_with = statistics.median(with_samples)
        frame_without = statistics.median(without_samples)
        drop = (frame_with - frame_without) / frame_without if frame_without else 0
        check('车流帧率代价 ≤10%', drop <= 0.10,
              {'with': round(frame_with, 2), 'without': round(frame_without, 2), 'slowdown': round(drop * 100, 1)})
        # 截图：CBD 街面（能看到车在跑）。
        page.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
        page.wait_for_timeout(600)
        page.evaluate('__worldDebug.flyTo({x: -300, y: 1.7, z: 380, yaw: -0.2, pitch: 0})')
        page.wait_for_timeout(1800)
        hide_hud(page)
        page.screenshot(path=str(shots / 'day-cbd.png'), full_page=True)
    check('白天零 pageerror', not errors, errors[:3])
    page.close()

    night = browser.new_page(viewport={'width': 1440, 'height': 900})
    night_errors = []
    night.on('pageerror', lambda error: night_errors.append(str(error)))
    night.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=night&debug=1', wait_until='networkidle', timeout=180000)
    night_ready = wait_js(night, 'typeof window.__trafficDebug === "object"')
    check('夜间调试口就绪', night_ready)
    if night_ready:
        night.wait_for_timeout(2500)
        night_stats = night.evaluate('__trafficDebug.read()')
        ratio = night_stats['nightActive'] / max(1, night_stats['cars'])
        check('夜里车数约为 35–45%', 0.35 <= ratio <= 0.45, round(ratio, 3))
        night.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
        night.wait_for_timeout(600)
        night.evaluate('__worldDebug.flyTo({x: -300, y: 1.7, z: 380, yaw: -0.2, pitch: 0})')
        night.wait_for_timeout(1800)
        hide_hud(night)
        night.screenshot(path=str(shots / 'night.png'), full_page=True)
        for name in ('day-cbd', 'night'):
            path = shots / f'{name}.png'
            check(f'{name} 截图非空', path.exists() and path.stat().st_size > 40_000, path.stat().st_size if path.exists() else 0)
    check('夜间零 pageerror', not night_errors, night_errors[:3])
    night.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)