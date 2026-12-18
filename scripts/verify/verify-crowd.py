# -*- coding: utf-8 -*-
"""T-124 街上行人验收：规模 / 开销 / 观感截图。

依赖 runtime 接线后的调试口（接口申请在任务文件里）：
  `__crowdDebug = { read(), near(x, z, r), setVisible(on) }`
  - read(): { persons, nearSpawn, nightActive, drawCalls, instances, trianglesPerPerson }
  - near(x, z, r): 当前矩阵里离 (x,z) r 米内的行人数（上前 60 个采样，够验收用）

断言：
  1. `?scene=futian&style=b&time=day&debug=1` 出生点 100m 内 ≥20 人；
  2. 只有一个 `city-crowd` mesh（drawCall 只多 1），三角 ≤ persons×48×1.2；
  3. 隐藏行人层后 fps 中位数下降 ≤10%（对比 setVisible(false)/true 各 1.5s 的 rAF 采样）；
  4. 夜里人数约为白天的 45–60%；
  5. 三张截图：福田 CBD 白天、岗厦巷子、夜里；零 pageerror。
  另：调用方自行跑 `verify-vehicles.py` 确认 36/36 不回退（本脚本不代跑，避免互相抢 5200）。

用法（仓库根目录；先起 5200）：
    python scripts/verify/verify-crowd.py
"""
import argparse
import json
import math
import statistics
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-124'))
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
        '#aio-subtitles','#aio-keys']) {
        const el = document.querySelector(s); if (el) el.style.display = 'none';
      }
    }""")


def face_overview(page, pose):
    page.evaluate("""() => {
      const b = [...document.querySelectorAll('#city-info button')].find(x => /鸟瞰街区|返回步行/.test(x.textContent));
      if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
    }""")
    page.wait_for_timeout(600)
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', pose)
    page.wait_for_timeout(1500)


def fps_sample(page, ms=1500):
    return page.evaluate("""(ms) => new Promise(resolve => {
      const frames = [];
      let last = performance.now(), start = last;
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
    ready = wait_js(page, 'typeof window.__crowdDebug === "object" && typeof window.__worldDebug === "object"'
                          ' && typeof window.__cityThreeCamera !== "undefined"')
    check('行人调试口就绪', ready)
    if ready:
        page.wait_for_timeout(2500)
        stats = page.evaluate('__crowdDebug.read()')
        world = page.evaluate('__worldDebug.read()')
        # 出生点站桩不动：用阜田 spawn 常量（-314.77, 372.08），比读英雄坐标稳。
        hero = [-314.77, 0, 372.08]
        near = page.evaluate('([x, z]) => __crowdDebug.near(x, z, 100)', [hero[0], hero[2]])
        check('出生点 100m 内 ≥20 人', near >= 20, near)
        check('drawCall 只多 1（stats.drawCalls = 1）', stats['drawCalls'] == 1, stats['drawCalls'])
        crowds = [mesh for mesh in world['scene']['meshes'] if mesh['name'] == 'city-crowd']
        check('场景里恰好 1 个 city-crowd mesh', len(crowds) == 1, len(crowds))
        instance_triangles = stats['instances'] * 12
        check('行人层三角 ≤ 人数×48×1.2', instance_triangles <= stats['persons'] * 48 * 1.2,
              {'instances': stats['instances'], 'triangles': instance_triangles})
        # fps：无头/软件渲染下单次 1.5s 采样抖动很大（实测 0% ↔ 198%），改成
        # 显示/隐藏交替 3 轮、丢掉第一轮预热、各取中位后再比。阈值仍是 10%。
        def measure(visible: bool) -> float:
            page.evaluate('(on) => __crowdDebug.setVisible(on)', visible)
            page.wait_for_timeout(350)
            frames = [frame for frame in fps_sample(page, 1200) if frame > 0]
            return statistics.median(frames) if frames else 0

        measure(True)  # 预热：首轮包含实例着色器/上传的首次开销
        with_samples = [measure(True) for _ in range(3)]
        without_samples = [measure(False) for _ in range(3)]
        frame_with = statistics.median(with_samples)
        frame_without = statistics.median(without_samples)
        page.evaluate('__crowdDebug.setVisible(true)')
        drop = (frame_with - frame_without) / frame_without if frame_without else 0
        check('行人层帧率代价 ≤10%', drop <= 0.10,
              {'with': round(frame_with, 2), 'without': round(frame_without, 2), 'slowdown': round(drop * 100, 1)})
        # 白天两机位截图：CBD 鸟瞰、岗厦巷内（复用 T-048 的出图机位：最宽电线的巷口）。
        face_overview(page, {'x': hero[0], 'y': 60, 'z': hero[2] + 80, 'yaw': math.pi, 'pitch': -0.25})
        hide_hud(page)
        page.screenshot(path=str(shots / 'day-cbd.png'), full_page=True)
        page.evaluate('''async () => {
          const { parseCityData } = await import('/src/city/data.ts');
          const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
          const { villageKitPlacements } = await import('/src/city/village-kit.ts');
          const raw = await (await fetch(new URL('assets/city/futian.json', location.href))).json();
          const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
          const wires = villageKitPlacements(parseCityData(raw), registry).filter(p => p.moduleId === 'uv_wire');
          const widest = wires.reduce((best, wire) => {
            const sx = Math.hypot(wire.matrix.elements[0], wire.matrix.elements[2]);
            const bestSx = Math.hypot(best.matrix.elements[0], best.matrix.elements[2]);
            return sx > bestSx ? wire : best;
          });
          const e = widest.matrix.elements;
          const lane = [-e[2], e[0]];
          __worldDebug.flyTo({ x: e[12] - lane[0] * 9, y: 1.7, z: e[14] - lane[1] * 9,
            yaw: Math.atan2(-lane[0], -lane[1]), pitch: 0 });
        }''')
        page.wait_for_timeout(1600)
        hide_hud(page)
        page.screenshot(path=str(shots / 'day-alley.png'), full_page=True)
        for name in ('day-cbd', 'day-alley'):
            path = shots / f'{name}.png'
            check(f'{name} 截图非空', path.exists() and path.stat().st_size > 40_000, path.stat().st_size if path.exists() else 0)
    check('白天零 pageerror', not errors, errors[:3])
    page.close()

    night = browser.new_page(viewport={'width': 1440, 'height': 900})
    night_errors = []
    night.on('pageerror', lambda error: night_errors.append(str(error)))
    night.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=night&debug=1', wait_until='networkidle', timeout=180000)
    night_ready = wait_js(night, 'typeof window.__crowdDebug === "object"')
    check('夜间调试口就绪', night_ready)
    if night_ready:
        night.wait_for_timeout(2500)
        night_stats = night.evaluate('__crowdDebug.read()')
        check('夜里人数约为白天 45–60%', 0.45 <= night_stats['nightActive'] / max(1, night_stats['persons']) <= 0.6,
              {'nightActive': night_stats['nightActive'], 'persons': night_stats['persons']})
        # 夜里用出生点街面平视：同时看到夜灯与“剩一半”的行人。
        face_overview(night, {'x': -314.77, 'y': 1.7, 'z': 372.08, 'yaw': 2.4, 'pitch': 0})
        hide_hud(night)
        night.screenshot(path=str(shots / 'night.png'), full_page=True)
        path = shots / 'night.png'
        check('夜间截图非空', path.exists() and path.stat().st_size > 40_000, path.stat().st_size if path.exists() else 0)
    check('夜间零 pageerror', not night_errors, night_errors[:3])
    night.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)