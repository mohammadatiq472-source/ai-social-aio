"""名字牌验收（D2 档 C）：futian 具名楼的“楼顶名字牌”，要求 1 张图集 + 1 个合并 mesh。

判据（页面内读运行时那份代码 + three 场景，量的是真实挂载）：
1. `city-nameplates` mesh 在位且可见（≥1 个 mesh）；
2. 上榜块数 ≥ min-plates（默认 47，实测 49，留 −4% 余量）；
3. 图集纹理恰好 1 张（所有名字牌材质共用同一张 CanvasTexture）；
4. 名字牌三角 ≤ max-triangles（默认 150，实测 98）；
5. 整层 drawCall 增量 ≤ max-drawcall-delta（默认 2，实测 =1：合并 mesh）；
6. 总 drawCall ≤ 桌面预算 600；零 pageerror。

用法（dev 5200）：
    python scripts/verify/verify-nameplates.py --url http://127.0.0.1:5200/
    # 反向验证：阈值提到达不到 → 红
    python scripts/verify/verify-nameplates.py --min-plates 200     # 块数断言红
    python scripts/verify/verify-nameplates.py --max-triangles 50   # 三角断言红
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
parser.add_argument('--min-plates', type=int, default=47)
parser.add_argument('--max-triangles', type=int, default=150)
parser.add_argument('--max-drawcall-delta', type=int, default=2)
parser.add_argument('--drawcall-budget', type=int, default=600)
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
    page.wait_for_timeout(9000)
    # 瓦片场景名字牌随 spawn 预取片挂载；最多再等 30s。
    try:
        page.wait_for_function(
            '(__worldDebug.read().scene?.meshes ?? []).some(m => m.name.includes("city-nameplates"))',
            timeout=30000)
    except Exception:  # noqa: BLE001
        pass
    # 等流式稳定（drawCall/三角在加载期会抖；名字牌固定，但总场景数要等片段到齐再对拍）。
    page.wait_for_timeout(4000)

    # 量 drawCall 增量：渲染器每帧重置 info；切换名字牌可见性前后各取一帧。
    info = page.evaluate('''() => {
      const r = __worldDebug.read();
      const meshes = (r.scene?.meshes ?? []).filter(m => m.name.includes('city-nameplates'));
      const scene = window.__cityThreeScene;
      const renderer = window.__cityThreeRenderer;
      let plates = null, textures = [], mapSize = null, tris = 0;
      if (scene) scene.traverse(o => {
        if (o.name === 'city-nameplates' && o.isMesh) {
          const idx = o.geometry.getIndex();
          tris += (idx ? idx.count : o.geometry.getAttribute('position').count) / 3;
          const stats = o.geometry.userData?.nameplates;
          if (stats) plates = stats.plates;
          const map = o.material?.map;
          if (map) { textures.push(map.uuid); mapSize = { w: map.image?.width || 0, h: map.image?.height || 0 }; }
        }
      });
      return { meshCount: meshes.length,
               allVisible: meshes.every(m => m.visible),
               meshTriangles: meshes.map(m => m.triangles),
               sceneTriangles: tris, plates,
               textureCount: new Set(textures).size, mapSize,
               drawCalls: r.drawCalls, totalTriangles: r.triangles,
               hasRenderer: !!renderer };
    }''')

    # drawCall 增量：隐藏 / 显示 后用 read().drawCalls（主循环渲染后的稳定读数），各取“连续两次相等”的稳定值。
    def stable_drawcalls():
        previous = None
        for _ in range(24):
            page.wait_for_timeout(250)
            current = page.evaluate('__worldDebug.read().drawCalls')
            if current is not None and current == previous:
                return current
            previous = current
        return previous

    page.evaluate('''() => { const m = window.__cityThreeScene?.getObjectByName('city-nameplates'); if (m) m.visible = false; }''')
    hidden_calls = stable_drawcalls()
    page.evaluate('''() => { const m = window.__cityThreeScene?.getObjectByName('city-nameplates'); if (m) m.visible = true; }''')
    shown_calls = stable_drawcalls()
    delta = None if (not info['hasRenderer'] or hidden_calls is None or shown_calls is None) else int(shown_calls) - int(hidden_calls)

    check(f"{args.scene}: city-nameplates mesh 在位且可见",
          info['meshCount'] >= 1 and info['allVisible'],
          {'meshes': info['meshCount'], 'triangles': info['meshTriangles']})
    check(f"{args.scene}: 上榜块数 ≥ {args.min_plates}",
          (info['plates'] or 0) >= args.min_plates,
          {'plates': info['plates'], 'min': args.min_plates})
    check(f"{args.scene}: 图集纹理恰好 1 张（CanvasTexture）",
          info['textureCount'] == 1 and (info['mapSize'] or {}).get('w', 0) > 0,
          {'textures': info['textureCount'], 'mapSize': info['mapSize']})
    check(f"{args.scene}: 名字牌三角 ≤ {args.max_triangles}",
          info['sceneTriangles'] <= args.max_triangles,
          {'triangles': info['sceneTriangles'], 'max': args.max_triangles})
    if delta is None:
        # 没有 __cityThreeRenderer：退化成“整层只 1 个 mesh ⇒ 1 个 drawCall”。
        check(f"{args.scene}: 名字牌整层 = 1 个 mesh（drawCall 增量 ≤ {args.max_drawcall_delta}）",
              info['meshCount'] == 1, {'meshes': info['meshCount'], 'delta': 'n/a'})
    else:
        check(f"{args.scene}: drawCall 增量 ≤ {args.max_drawcall_delta}（隐藏/显示对拍，= 合并 mesh 数）",
              delta <= args.max_drawcall_delta,
              {'delta': delta, 'hidden': hidden_calls, 'shown': shown_calls, 'meshes': info['meshCount']})
    check(f"{args.scene}: 总 drawCall ≤ 桌面预算 {args.drawcall_budget}",
          info['drawCalls'] <= args.drawcall_budget,
          {'drawCalls': info['drawCalls'], 'budget': args.drawcall_budget})
    check(f"{args.scene}: 零 pageerror", not errors, errors[:2])
    page.close()
    browser.close()

passed = sum(1 for result in results if result)
print(json.dumps({'passed': passed, 'total': len(results)}, ensure_ascii=False))
raise SystemExit(0 if passed == len(results) else 1)
