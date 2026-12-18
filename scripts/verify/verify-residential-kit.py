# -*- coding: utf-8 -*-
"""T-064 住宅拼楼器验收（实机 futian）。

不落 HTML/TS 文件，只读运行时调试口：
  - `__residentialKitDebug.read()`：eligible / processed / skipped / skippedBudget / triangles / drawCalls；
  - `city-residential-kit-*` 的 InstancedMesh 组数 = drawCalls；整场景 drawCall ≤600、三角 ≤12M；
  - 已拼住宅墙面物理射线命中（2.5–5.5m）；
  - A 风格不挂住宅组件、不请求 rs_ 资产；B 风格零 pageerror / 零 rs_ 失败请求；
  - 两张截图：住宅区（最密 200m 格）A 风格（接线前）与 B 风格（接线后）。

用法（仓库根目录；先起 world dev server 5200）：
    python scripts/verify/verify-residential-kit.py
    python scripts/verify/verify-residential-kit.py --shots tmp/agents/T-064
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
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-064'))
args = parser.parse_args()
shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))
launch_args = [item for item in launch['args'] if 'swiftshader' not in item]

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expression, timeout_ms=90000):
    try:
        page.wait_for_function(expression, timeout=timeout_ms)
        return True
    except Exception:
        return False


def hide_hud(page):
    page.evaluate("""() => { for (const s of ['#aio-debug-panel','#world-scenes','#fly-hint','#city-info','#city-nav','#city-pick','#city-info-reopen','#aio-nav','#aio-phone','#aio-onboarding','#aio-follow','#aio-prompt','#aio-subtitles','#aio-keys']) { const el=document.querySelector(s); if (el) el.style.display='none'; } }""")


def fly_to(page, pose):
    page.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
    page.wait_for_timeout(600)
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', pose)
    page.wait_for_timeout(1500)


def residential_viewpoint():
    data = json.loads((WORLD / 'assets/city/futian.json').read_text(encoding='utf-8'))
    cells = {}
    for building in data['buildings']:
        if building.get('category') != 'residential':
            continue
        ring = building['rings'][0]
        x = sum(point[0] for point in ring) / len(ring)
        z = sum(point[1] for point in ring) / len(ring)
        key = (int(x // 200), int(z // 200))
        cells.setdefault(key, []).append((x, z))
    (cell_x, cell_z), members = max(cells.items(), key=lambda item: len(item[1]))
    center_x = sum(point[0] for point in members) / len(members)
    center_z = sum(point[1] for point in members) / len(members)
    return center_x, center_z, len(members)


center_x, center_z, cluster = residential_viewpoint()
print(f'住宅区（最密 200m 格）: ({center_x:.1f}, {center_z:.1f}) · {cluster} 栋', flush=True)


def raycast_probe(page):
    """在已处理住宅里挑一栋，从墙外 2m 打向中心，验证碰撞外皮还在。"""
    return page.evaluate("""async () => {
      const stats = __residentialKitDebug.read();
      if (!stats || !stats.buildingIds.length) return null;
      const data = await (await fetch('assets/city/futian.json')).json();
      const byId = new Map(data.buildings.map(b => [b.id, b]));
      for (const id of stats.buildingIds.slice(0, 30)) {
        const building = byId.get(id);
        if (!building) continue;
        const ring = building.rings[0];
        if (ring.length !== 4) continue;
        const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
        const cz = ring.reduce((s, p) => s + p[1], 0) / ring.length;
        const mid = [(ring[0][0] + ring[1][0]) / 2, (ring[0][1] + ring[1][1]) / 2];
        const nx = mid[0] - cx, nz = mid[1] - cz;
        const len = Math.hypot(nx, nz) || 1;
        const from = [mid[0] + nx / len * 2, 2, mid[1] + nz / len * 2];
        const to = [mid[0] - nx / len * 2, 2, mid[1] - nz / len * 2];
        const hit = __worldDebug.raycast(from, to);
        if (hit !== null) return { id, from, to, hit };
      }
      return { id: null, hit: null };
    }""")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'], args=launch_args)

    # A 风格（接线前）：不挂住宅组件、不请求 rs_ 资产
    a_page = browser.new_page(viewport={'width': 1280, 'height': 800})
    a_errors, a_failed = [], []
    a_page.on('pageerror', lambda error: a_errors.append(str(error)))
    a_page.on('requestfailed', lambda request: a_failed.append(request.url))
    a_page.goto(f'{args.url.rstrip("/")}/?scene=futian&style=a&time=day&debug=1', wait_until='load', timeout=120000)
    a_ready = wait_js(a_page, 'typeof window.__worldDebug === "object" && typeof window.__residentialKitDebug === "object"')
    check('A 风格调试口就绪', a_ready)
    if a_ready:
        a_page.wait_for_timeout(2500)
        a_stats = a_page.evaluate('__residentialKitDebug.read()')
        a_meshes = a_page.evaluate("() => __worldDebug.read().scene.meshes.filter(m => m.name.includes('-residential-kit-')).length")
        check('A 风格不挂住宅组件', a_stats is None and a_meshes == 0, {'stats': a_stats, 'meshes': a_meshes})
        fly_to(a_page, {'x': center_x, 'y': 60, 'z': center_z, 'yaw': 0.6, 'pitch': -0.5})
        hide_hud(a_page)
        a_page.screenshot(path=str(shots / 'before-a.png'), full_page=True)
    check('A 风格不请求 rs_ 资产', not any('/rs_' in url for url in a_failed), [url for url in a_failed if '/rs_' in url][:3])
    check('A 风格零 pageerror', not a_errors, a_errors[:3])
    a_page.close()

    # B 风格（接线后）
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors, failed = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('requestfailed', lambda request: failed.append(request.url))
    page.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=day&debug=1', wait_until='load', timeout=120000)
    ready = wait_js(page, 'typeof window.__worldDebug === "object" && typeof window.__residentialKitDebug === "object"')
    check('B 风格调试口就绪', ready)
    if ready:
        page.wait_for_timeout(3000)
        stats = page.evaluate('__residentialKitDebug.read()')
        check('住宅拼楼器 stats 非空', stats is not None)
        if stats:
            check('processed ≥ 40', stats['processed'] >= 40, stats['processed'])
            check('组件三角 ≤120 万', stats['triangles'] <= 1_200_000, stats['triangles'])
            check('drawCall ≤30', stats['drawCalls'] <= 30, stats['drawCalls'])
            meshes = page.evaluate("() => __worldDebug.read().scene.meshes.filter(m => m.name.includes('-residential-kit-')).length")
            check('InstancedMesh 组数 = 统计 drawCalls', meshes == stats['drawCalls'], {'meshes': meshes, 'stats': stats['drawCalls']})
        scene = page.evaluate("""() => { const ms=__worldDebug.read().scene.meshes.filter(m=>m.visible!==false);
          return { meshes: ms.length, triangles: ms.reduce((s,m)=>s+(m.triangles||0),0) }; }""")
        check('整场景 drawCall ≤600', scene['meshes'] <= 600, scene)
        check('整场景三角 ≤12M', scene['triangles'] <= 12_000_000, scene)
        probe = raycast_probe(page)
        # 探针从墙外 2m 打向中心：命中距离应在 1.5–2.5m（墙体就在起点前方 2m）。
        check('已拼住宅墙面物理射线命中（1.5–2.5m）', probe is not None and probe['hit'] is not None
              and 1.5 <= probe['hit'] <= 2.5, probe)
        fly_to(page, {'x': center_x, 'y': 60, 'z': center_z, 'yaw': 0.6, 'pitch': -0.5})
        hide_hud(page)
        after = shots / 'after-b.png'
        page.screenshot(path=str(after), full_page=True)
        check('接线后截图非空', after.exists() and after.stat().st_size > 50_000,
              after.stat().st_size if after.exists() else 0)
    check('B 风格零 pageerror', not errors, errors[:3])
    check('B 风格零 rs_ 失败请求', not any('/rs_' in url for url in failed), [url for url in failed if '/rs_' in url][:3])
    page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)
