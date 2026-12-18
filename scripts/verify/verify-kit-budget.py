"""全城预算分配验收（T-085）：近处组件、远处 LOD 体块。

判据：
1. `__kitBudgetDebug` 就绪：高模 + LOD 的三角 ≤ 500 万、drawCall ≤ 600；高模 InstancedMesh 组数 = 统计 drawCalls；
2. 玩家移动 300m（>150m）→ 重分配一次（replans +1、allocation.player 变化、玩家坐标差 ≥150m）；
3. 重分配后预算仍 ≤ 500 万、drawCall ≤ 600，帧率 ≥30；
4. 两张截图（分配前/后）、零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-kit-budget.py --url http://127.0.0.1:5200/
末行 {"passed": N, "total": N}
"""

import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-085'
OUT.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


LAUNCH = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True,
))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=LAUNCH['executablePath'],
                                args=[a for a in LAUNCH['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    errors = []
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian&style=b&time=day&debug=1', wait_until='domcontentloaded', timeout=120_000)
    page.wait_for_function('window.__kitBudgetDebug && window.__kitBudgetDebug.read().ready', timeout=180_000)
    page.wait_for_function('!!window.__interactDebug', timeout=60_000)
    page.wait_for_timeout(800)

    first = page.evaluate('__kitBudgetDebug.read()')
    check('预算就绪：三角 ≤500 万', first['triangles'] <= 5_000_000, first['triangles'])
    check('预算就绪：drawCall ≤600', first['drawCalls'] <= 600, first['drawCalls'])
    # 口径（用户 2026-11-30）：≤500 万指拼楼器组件三角、用满预算、城中村并入。预算够时全高模，
    # 所以 lod/body 允许为 0；真正要求是 high>0、单元规划完整、三角不超。
    check('按距离填满预算：高模覆盖 + 规划单元完整（lod/body 允许 0）',
          first['counts']['high'] > 0 and first.get('units', 0) > 100
          and first['counts']['high'] + first['counts']['lod'] + first['counts']['body'] == first.get('units', 0),
          {'counts': first['counts'], 'units': first.get('units')})
    check('降档时 LOD/体块 mesh 存在（不出现洞）；无降档时不强制',
          (first['counts']['lod'] + first['counts']['body'] == 0) or first['lodMesh'] is True,
          {'massing': first.get('massing'), 'lod': first['lodMesh'], 'counts': first['counts']})
    check('高模 InstancedMesh 组数 = 统计 drawCalls',
          first['highMeshes'] == first['drawCalls'],
          {'meshes': first['highMeshes'], 'drawCalls': first['drawCalls']})
    page.screenshot(path=str(OUT / 'budget-spawn.png'))

    spawn = page.evaluate('__interactDebug.read().heroPos')
    target = [spawn[0] - 300, spawn[2] - 120]
    page.evaluate('([x, z]) => __cityTeleport(x, z)', target)
    page.wait_for_timeout(1400)
    after = page.evaluate('__kitBudgetDebug.read()')
    moved = math.hypot(after['player'][0] - first['player'][0], after['player'][1] - first['player'][1])
    check('移动 300m 触发一次重分配（replans 1→2）',
          after['replans'] == first['replans'] + 1 and moved >= 150, {'replans': after['replans'], 'moved': round(moved, 1)})
    check('重分配后三角仍 ≤500 万、drawCall ≤600',
          after['triangles'] <= 5_000_000 and after['drawCalls'] <= 600,
          {'triangles': after['triangles'], 'drawCalls': after['drawCalls']})
    check('重分配后仍有高模（预算仍生效）',
          after['counts']['high'] > 0 and after['triangles'] <= 5_000_000,
          {'before': first['counts'], 'after': after['counts']})

    fps = page.evaluate("""() => new Promise(resolve => {
      let frames = 0;
      const start = performance.now();
      const tick = () => {
        frames += 1;
        if (performance.now() - start < 1000) requestAnimationFrame(tick);
        else resolve(Math.round(frames * 1000 / (performance.now() - start)));
      };
      requestAnimationFrame(tick);
    })""")
    check('帧率 ≥30', fps >= 30, fps)
    page.screenshot(path=str(OUT / 'budget-moved.png'))
    check('零 pageerror', not errors, errors[:3])
    browser.close()

passed = sum(1 for ok in results if ok)
print(json.dumps({'passed': passed, 'total': len(results)}, ensure_ascii=False))
sys.exit(0 if passed == len(results) else 1)