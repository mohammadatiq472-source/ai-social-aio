"""街面近景断言（D2 档B）：futian 出生点 200m 内的店面密度 + "无地下顶点"回归守卫。

背景（2026-12-15 D2）：
- 整城街面几何此前把招牌/檐口/店间壁柱/踢脚/卷帘/门框/雨棚垂板的中心高度误传成 0，
  导致 ~28% 顶点落到 y<0（招牌埋在地面下，近景看不到店招）。已在 streetfront.ts 修正。
- `verify-streetfront.py` 只守整城覆盖率/三角/预算，不守"近景密度"也不守"顶点是否在地下"。
  本脚本补这两条，作为 D2 的可复跑断言。

判据（页面内 import 同一份 `streetfront.ts`，量运行时那份代码）：
1. 出生点 200m 内（按楼轮廓质心）有临街店面的楼数 ≥ --min-buildings；
2. 200m 内街面 `signs` 块数 ≥ --min-signs；
3. 整城街面几何**没有** y<0 的顶点（minY ≥ -0.05）——招牌/檐口回到 3.x m 层，
   这一条在"中心高度传 0"的旧实现下会红。
阈值用实测 + ~13% 余量（实测 2026-12-15：39 栋 / 196 块 / minY=0）。

反向验证（阈值提到现状达不到 → 红；还原 → 绿）：
    python scripts/verify/verify-streetfront-near.py --url http://127.0.0.1:5200/        # PASS
    python scripts/verify/verify-streetfront-near.py --min-buildings 60 --min-signs 400    # FAIL
    python scripts/verify/verify-streetfront-near.py --url http://127.0.0.1:5200/        # PASS

用法（需 dev 5200 + WORLD_GPU=1）：
    python scripts/verify/verify-streetfront-near.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scene', default='futian')
parser.add_argument('--radius', type=float, default=200.0)
parser.add_argument('--min-buildings', type=int, default=34)   # 实测 39 → 余量 ~13%
parser.add_argument('--min-signs', type=int, default=170)      # 实测 196 → 余量 ~13%
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene={args.scene}', wait_until='networkidle', timeout=180000)
    page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
    page.wait_for_timeout(6000)
    stats = page.evaluate('''async ({scene, radius}) => {
      const mod = await import('/src/city/streetfront.ts');
      const data = await (await fetch(`/assets/city/${scene}.json`)).json();
      const spawn = data.spawn;
      function centroidXZ(b){ let cx=0,cz=0; const r=b.rings[0]; for(const [x,z] of r){cx+=x;cz+=z;} return [cx/r.length, cz/r.length]; }
      const within = data.buildings.filter(b => { const [cx,cz]=centroidXZ(b); return Math.hypot(cx-spawn[0], cz-spawn[2]) <= radius; });
      // 近景子集：保留全部 roads，只过滤 buildings —— 与全城逐楼结果一致（街面判定按 30m 邻路，不需要邻楼）
      const near = mod.streetfrontStats({ ...data, buildings: within });
      // 整城街面几何的竖向分布（回归守卫：不许有地下顶点）
      const geom = mod.streetfrontGeometry(data);
      const pos = geom.getAttribute('position').array;
      let minY = Infinity, below = 0, verts = 0;
      for (let i = 1; i < pos.length; i += 3) { const y = pos[i]; if (y < minY) minY = y; if (y < 0) below++; verts++; }
      geom.dispose();
      return { withinCount: within.length, nearBuildings: near.buildings, nearSigns: near.signs,
               nearCoverage: near.coverage, minY: +minY.toFixed(3), below, verts };
    }''', {'scene': args.scene, 'radius': args.radius})
    check(f'{args.scene}: 出生点 {int(args.radius)}m 内有临街店面的楼 ≥ {args.min_buildings}',
          stats['nearBuildings'] >= args.min_buildings,
          {'nearBuildings': stats['nearBuildings'], 'within200m': stats['withinCount'], 'coverage': round(stats['nearCoverage'], 3)})
    check(f'{args.scene}: 出生点 {int(args.radius)}m 内 signs ≥ {args.min_signs}',
          stats['nearSigns'] >= args.min_signs, {'nearSigns': stats['nearSigns']})
    check(f'{args.scene}: 街面几何无地下顶点（minY ≥ -0.05，招牌/檐口在 3.x m 层）',
          stats['minY'] >= -0.05, {'minY': stats['minY'], 'belowZero': stats['below'], 'verts': stats['verts']})
    check(f'{args.scene}: 零 pageerror', not errors, errors[:2])
    page.close()
    browser.close()

total = len(results)
passed = sum(1 for r in results if r)
print(json.dumps({'passed': passed, 'total': total}, ensure_ascii=False))
raise SystemExit(0 if passed == total else 1)
