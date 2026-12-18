# -*- coding: utf-8 -*-
"""T-090 地标配方挂载验收（实机 futian，平安金融中心）。

读运行时调试口，不落 HTML/TS 文件：
  - `__landmarkDebug.read()`：pafc 的总高（599 ± 5m）、摆放、三角、drawCall；
  - 场景里 `city-landmark-pafc-*` 的 InstancedMesh 组数 = drawCall、内芯网格存在；
  - 已拼塔楼墙面物理射线命中（碰撞不丢）；
  - 出生点仰拍 / 楼下仰视截图 `tmp/agents/T-090/`；
  - 零 pageerror、零 lm_ 失败请求。

用法（仓库根目录；先起 world dev server 5200）：
    python scripts/verify/verify-landmark-recipe.py
    python scripts/verify/verify-landmark-recipe.py --shots tmp/agents/T-090
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-090'))
args = parser.parse_args()
shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def hide_hud(page):
    page.evaluate("""() => { for (const s of ['#aio-debug-panel','#world-scenes','#fly-hint','#city-info','#city-nav','#city-pick','#city-info-reopen','#aio-nav','#aio-phone','#aio-onboarding','#aio-follow','#aio-prompt','#aio-subtitles','#aio-keys']) { const el=document.querySelector(s); if (el) el.style.display='none'; } }""")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[item for item in launch['args'] if 'swiftshader' not in item])
    page = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    errors, failed = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('requestfailed', lambda request: failed.append(request.url))
    page.goto(f"{args.url.rstrip('/')}/?scene=futian&style=b&time=day&debug=1", wait_until='load', timeout=120000)
    ready = False
    try:
        page.wait_for_function('typeof window.__worldDebug === "object" && typeof window.__landmarkDebug === "object"'
                               ' && typeof window.__cityTeleport === "function"', timeout=120000)
        ready = True
    except Exception:
        pass
    check('调试口就绪', ready)
    if ready:
        page.wait_for_timeout(3000)
        stats = page.evaluate('__landmarkDebug.read()')
        pafc = next((item for item in (stats or []) if item['id'] == 'pafc'), None)
        check('pafc 配方已挂载', pafc is not None, stats)
        if pafc:
            check('平安金融中心总高 599 ± 5m', abs(pafc['height'] - 599) <= 5, pafc['height'])
            check('摆放 > 10,000 件', pafc['placements'] > 10_000, pafc['placements'])
            check('drawCall ≤ 40', pafc['drawCalls'] <= 40, pafc['drawCalls'])
            meshes = page.evaluate("() => __worldDebug.read().scene.meshes.filter(m => m.name.includes('city-landmark-pafc-')).length")
            check('InstancedMesh 组数 = drawCall + 内芯', meshes == pafc['drawCalls'] + 1, {'meshes': meshes, 'drawCalls': pafc['drawCalls']})
            # 在楼中心附近从墙外 2m 打向中心（取楼数据里的矩形墙），碰撞不丢。
            probe = page.evaluate("""async () => {
              const data = await (await fetch('assets/city/futian.json')).json();
              const building = data.buildings.find(b => b.id === 'way/535860513');
              if (!building) return null;
              const ring = building.rings[0];
              const cx = ring.reduce((s, pt) => s + pt[0], 0) / ring.length;
              const cz = ring.reduce((s, pt) => s + pt[1], 0) / ring.length;
              const mid = [(ring[0][0] + ring[1][0]) / 2, (ring[0][1] + ring[1][1]) / 2];
              const nx = mid[0] - cx, nz = mid[1] - cz;
              const len = Math.hypot(nx, nz) || 1;
              const from = [mid[0] + nx / len * 2, 2, mid[1] + nz / len * 2];
              const to = [mid[0] - nx / len * 2, 2, mid[1] - nz / len * 2];
              return { from, to, hit: __worldDebug.raycast(from, to), center: [cx, cz] };
            }""")
            check('地标塔楼碰撞不丢（射线命中 1.5–2.5m）', probe is not None and probe['hit'] is not None
                  and 1.5 <= probe['hit'] <= 2.5, probe)
            if probe:
                page.evaluate('([x, z]) => __cityTeleport(x, z)', probe['center'])
                page.wait_for_timeout(2500)
                page.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
                page.wait_for_timeout(600)
                page.evaluate('(pose) => __worldDebug.flyTo(pose)',
                              {'x': probe['center'][0] - 170, 'y': 1.7, 'z': probe['center'][1] + 170,
                               'yaw': math.atan2(-(-170), -170), 'pitch': 0.55})
                page.wait_for_timeout(1800)
                hide_hud(page)
                shot = shots / 'looking-up.png'
                page.screenshot(path=str(shot), full_page=True)
                check('楼下仰拍截图非空', shot.exists() and shot.stat().st_size > 40_000,
                      shot.stat().st_size if shot.exists() else 0)
    check('零 pageerror', not errors, errors[:3])
    check('零 lm_ 失败请求', not any('/lm_' in url for url in failed), [url for url in failed if '/lm_' in url][:3])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)