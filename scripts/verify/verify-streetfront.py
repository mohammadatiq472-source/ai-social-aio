"""街面 kit 验收（组件化第一步）：每一栋临街楼都要有店面模块。

判据（页面内动态 import 同一份模块实例，保证量的是运行时那份代码）：
1. 覆盖率 ≥ 98%（frontage = 临街且够大的楼；buildings = 至少一条边出了店面）；
2. 整城 derive 的街面三角在 `STREETFRONT.triangleBudget` 内；
3. `__worldDebug.read().scene.meshes` 里真的挂了 `city-streetfront*`（单 JSON 一个 / 瓦片每片一个）；
4. 零 pageerror。

用法（dev 5200）：
    python scripts/verify/verify-streetfront.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-streetfront.py --scenes futian,nanshan,shenzhen-central,baoan-pilot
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
parser.add_argument('--scenes', default='futian,nanshan,nanshan-wide,shenzhen-central,baoan-pilot')
parser.add_argument('--coverage', type=float, default=0.98)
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
    for scene in [item.strip() for item in args.scenes.split(',') if item.strip()]:
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'{args.url}?scene={scene}', wait_until='networkidle', timeout=180000)
        page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
        page.wait_for_timeout(8000)
        # 瓦片场景的街面 mesh 随片流式挂载：最多再等 30s（central 42 片/wide 类场景更慢）。
        try:
            page.wait_for_function(
                '(__worldDebug.read().scene?.meshes ?? []).some(mesh => mesh.name.includes("city-streetfront")) && '
                '(__worldDebug.read().scene?.meshes ?? []).some(mesh => mesh.name.includes("city-facade-kit")) && '
                '(__worldDebug.read().scene?.meshes ?? []).some(mesh => mesh.name.includes("city-roof-kit"))',
                timeout=30000)
        except Exception:  # noqa: BLE001 —— 没有 frontage 的场景本来就该没有
            pass
        stats = page.evaluate('''async (scene) => {
          const mod = await import('/src/city/streetfront.ts');
          const facade = await import('/src/city/facade-kit.ts');
          const roofKit = await import('/src/city/roof-kit.ts');
          const perf = await import('/src/render/perf-profile.ts');
          const data = await (await fetch(`/assets/city/${scene}.json`)).json();
          const stats = mod.streetfrontStats(data);
          const facadeStats = facade.facadeKitStats(data);
          const roofStats = roofKit.roofKitStats(data);
          const read = __worldDebug.read();
          const meshes = (read.scene?.meshes ?? []).filter(mesh => mesh.name.includes('city-streetfront'));
          const facadeMeshes = (read.scene?.meshes ?? []).filter(mesh => mesh.name.includes('city-facade-kit'));
          const roofMeshes = (read.scene?.meshes ?? []).filter(mesh => mesh.name.includes('city-roof-kit'));
          const elevatedMeshes = (read.scene?.meshes ?? []).filter(mesh => mesh.name.includes('city-elevated'));
          const elevatedData = data.elevated ?? [];
          return { frontage: stats.frontage, buildings: stats.buildings, coverage: stats.coverage,
                   triangles: stats.triangles, budget: mod.STREETFRONT.triangleBudget,
                   meshes: meshes.map(mesh => ({ name: mesh.name, visible: mesh.visible, triangles: mesh.triangles })),
                   facade: { frontage: facadeStats.frontage, buildings: facadeStats.buildings,
                             coverage: facadeStats.frontage ? facadeStats.buildings / facadeStats.frontage : 0,
                             triangles: facadeStats.triangles, budget: facade.FACADE_KIT.triangleBudget,
                             meshes: facadeMeshes.map(mesh => ({ name: mesh.name, visible: mesh.visible, triangles: mesh.triangles })) },
                   perf: { drawCalls: read.drawCalls, triangles: read.triangles, budget: perf.DESKTOP_BUDGET },
                   elevated: { data: elevatedData.length,
                               meshes: elevatedMeshes.map(mesh => ({ name: mesh.name, visible: mesh.visible, triangles: mesh.triangles })) },
                   roof: { eligible: roofStats.eligible, buildings: roofStats.buildings,
                           coverage: roofStats.eligible ? roofStats.buildings / roofStats.eligible : 0,
                           modules: roofStats.modules, triangles: roofStats.triangles,
                           budget: roofKit.ROOF_KIT.triangleBudget,
                           meshes: roofMeshes.map(mesh => ({ name: mesh.name, visible: mesh.visible, triangles: mesh.triangles })) } };
        }''', scene)
        check(f'{scene}: 临街楼覆盖率 ≥ {int(args.coverage * 100)}%',
              stats['coverage'] >= args.coverage,
              {'frontage': stats['frontage'], 'buildings': stats['buildings'], 'coverage': round(stats['coverage'], 3)})
        mesh_triangles = sum(mesh['triangles'] for mesh in stats['meshes'])
        # 预算是**按楼**检查的软上限：最后那栋楼一旦开工就会做完整（否则会留半条街），
        # 所以估算值允许超出 2%；真正挂到场景里的 mesh 仍必须严格在预算内。
        check(f'{scene}: 街面三角 ≤ 预算', stats['triangles'] <= stats['budget'] * 1.02 and mesh_triangles <= stats['budget'],
              {'estimate': stats['triangles'], 'mesh': mesh_triangles, 'budget': stats['budget']})
        check(f'{scene}: 场景里挂了 city-streetfront', bool(stats['meshes']) and all(m['visible'] for m in stats['meshes']),
              stats['meshes'][:3])
        facade = stats['facade']
        check(f'{scene}: 立面 kit 覆盖率 ≥ {int(args.coverage * 100)}%', facade['coverage'] >= args.coverage,
              {'frontage': facade['frontage'], 'buildings': facade['buildings'], 'coverage': round(facade['coverage'], 3)})
        facadeMeshTriangles = sum(mesh['triangles'] for mesh in facade['meshes'])
        check(f'{scene}: 立面 kit 三角 ≤ 预算', facade['triangles'] <= facade['budget'] and facadeMeshTriangles <= facade['budget'],
              {'estimate': facade['triangles'], 'mesh': facadeMeshTriangles, 'budget': facade['budget']})
        check(f'{scene}: 场景里挂了 city-facade-kit', bool(facade['meshes']) and all(m['visible'] for m in facade['meshes']),
              facade['meshes'][:3])
        roof = stats['roof']
        check(f'{scene}: 屋顶 kit 覆盖率 ≥ {int(args.coverage * 100)}%', roof['coverage'] >= args.coverage,
              {'eligible': roof['eligible'], 'buildings': roof['buildings'], 'coverage': round(roof['coverage'], 3),
               'modules': roof['modules']})
        roofMeshTriangles = sum(mesh['triangles'] for mesh in roof['meshes'])
        check(f'{scene}: 屋顶 kit 三角 ≤ 预算', roof['triangles'] <= roof['budget'] and roofMeshTriangles <= roof['budget'],
              {'estimate': roof['triangles'], 'mesh': roofMeshTriangles, 'budget': roof['budget']})
        check(f'{scene}: 场景里挂了 city-roof-kit', bool(roof['meshes']) and all(m['visible'] for m in roof['meshes']),
              roof['meshes'][:3])
        elevated = stats['elevated']
        if elevated['data']:
            check(f'{scene}: 高架/隧道数据 → city-elevated mesh 在位',
                  bool(elevated['meshes']) and all(m['visible'] for m in elevated['meshes']),
                  {'data': elevated['data'], 'meshes': elevated['meshes'][:2]})
            check(f'{scene}: 高架三角 ≤ 6 万预算',
                  sum(m['triangles'] for m in elevated['meshes']) <= 60000,
                  {'triangles': sum(m['triangles'] for m in elevated['meshes'])})
        else:
            check(f'{scene}: 无 elevated 数据 → 不建 city-elevated', not elevated['meshes'], elevated['meshes'][:2])
        perf = stats['perf']
        check(f'{scene}: drawCall ≤ 桌面预算', perf['drawCalls'] <= perf['budget']['drawCalls'],
              {'drawCalls': perf['drawCalls'], 'budget': perf['budget']['drawCalls']})
        check(f'{scene}: 三角 ≤ 桌面预算', perf['triangles'] <= perf['budget']['sceneTriangles'],
              {'triangles': perf['triangles'], 'budget': perf['budget']['sceneTriangles']})
        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()
    # 移动档回退：粗指针 + 短边 → tier=mobile，三层 kit 都不建（回到旧预算）。
    mobile = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True,
                              device_scale_factor=2)
    mobile.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=180000)
    mobile.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
    mobile.wait_for_timeout(8000)
    mobileInfo = mobile.evaluate('''() => {
      const read = __worldDebug.read();
      const names = (read.scene?.meshes ?? []).map(mesh => mesh.name);
      return { kits: read.kits, tier: read.tier,
               kitMeshes: names.filter(name => /city-(streetfront|facade-kit|roof-kit)/.test(name)) };
    }''')
    check('mobile: tier=mobile 且 kits=false', mobileInfo['tier'] == 'mobile' and mobileInfo['kits'] is False, mobileInfo)
    check('mobile: 不建三层 kit mesh', not mobileInfo['kitMeshes'], mobileInfo['kitMeshes'][:3])
    mobile.close()
    browser.close()

print(json.dumps({'passed': sum(1 for r in results if r), 'total': len(results)}, ensure_ascii=False))