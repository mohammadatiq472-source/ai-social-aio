# -*- coding: utf-8 -*-
"""T-048 城中村拼楼器验收：独立预览（岗厦）+ 实机 B 风格挂载（futian）。

预览页在浏览器里临时拦截，不落 HTML/TS 文件：
  1. 真实福田：eligible 63 / processed 48 / 非直角跳过 15；组件三角 ≤90 万（电线按街道层单列）；
  2. 电线 123 根、wireTriangles = 根数 × 192、drawCall 17；同输入两次逐矩阵一致；
  3. 只加载已用 uv_ GLB，按 module#variant 合成 InstancedMesh；原体块换成 72% 内芯；
  4. 两个机位：岗厦俯视 45°（tmp/agents/T-048/top.png）、窄巷平视（alley.png，相机离最近楼墙 ≤8m）。

实机（`?scene=futian&style=b&time=day&debug=1`）：
  - `__villageKitDebug` processed=48、drawCalls=17；`city-village-kit-*` 组数 = drawCalls；
  - 整场景 drawCall ≤600、三角 ≤12M；已拼城中村墙面物理射线命中（3.4–4.6m）；
  - A 风格不挂城中村组件、不请求 uv_ 资产；B 风格零 pageerror / 零 uv_ 失败请求；
  - 村内平视再拍一张 game.png（给 Lead 看接线后的观感）。

用法（仓库根目录；先起 world dev server 5200）：
    python scripts/verify/verify-village-kit.py
    python scripts/verify/verify-village-kit.py --software   # 无 GPU 的 CI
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
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-048'))
parser.add_argument('--software', action='store_true', help='保留 Chromium 的 SwiftShader 参数（无 GPU 环境）')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

PREVIEW = r'''<!doctype html>
<meta charset="utf-8">
<style>
  :root{--hud-paper:Canvas;--hud-surface-solid:Canvas;--hud-ink:CanvasText;--hud-edge:GrayText}
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:var(--hud-paper)}
  canvas{display:block;width:100%;height:100%}
  #stats{position:fixed;left:18px;top:18px;padding:16px;background:var(--hud-surface-solid);color:var(--hud-ink);
    border:1px solid var(--hud-edge);border-radius:14px;font:500 13px/1.55 -apple-system,"SF Pro Text","PingFang SC","Noto Sans SC",system-ui,sans-serif;
    white-space:pre;pointer-events:none;z-index:6}
</style>
<div id="stats">loading village kit…</div>
<script type="module">
import * as THREE from '/node_modules/.vite/deps/three.js';
import { parseCityData } from '/src/city/data.ts';
import { loadKitRegistry } from '/src/city/kit-registry.ts';
import { villageKitLayout, villageKitCoreGeometry } from '/src/city/village-kit.ts';
import { loadKitAssets, kitAssetKey } from '/src/city/kit-gltf.ts';

const base = location.href;
try {
  const [raw, registry] = await Promise.all([
    fetch(new URL('assets/city/futian.json', base)).then(r => { if (!r.ok) throw new Error(`city HTTP ${r.status}`); return r.json(); }),
    loadKitRegistry(new URL('assets/city/kit/registry.json', base).href),
  ]);
  const data = parseCityData(raw);
  const layout = villageKitLayout(data, registry);
  const again = villageKitLayout(data, registry);
  const stats = layout.stats;
  const deterministic = JSON.stringify(layout.placements.map(p => [...p.matrix.elements])) ===
    JSON.stringify(again.placements.map(p => [...p.matrix.elements]));

  const used = new Set(layout.placements.map(p => p.moduleId));
  const assets = await loadKitAssets(registry, new URL('assets/city/kit/', base).href, { filter: id => used.has(id) });
  const groups = new Map();
  for (const placement of layout.placements) {
    const key = kitAssetKey(placement.moduleId, placement.variant);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(placement);
  }
  const missing = [...new Set(layout.placements.map(p => kitAssetKey(p.moduleId, p.variant)))]
    .filter(key => !assets.has(key));
  const trianglesOf = geometry => (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
  const actualTriangles = layout.placements.reduce((sum, placement) => {
    if (placement.moduleId === 'uv_wire') return sum;
    const asset = assets.get(kitAssetKey(placement.moduleId, placement.variant));
    return sum + (asset ? trianglesOf(asset.geometry) : 0);
  }, 0);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  document.body.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c9d8e5');
  scene.fog = new THREE.Fog('#c9d8e5', 200, 900);
  scene.add(new THREE.HemisphereLight('#eaf5ff', '#788474', 2.25));
  const sun = new THREE.DirectionalLight('#fff4df', 3.1);
  sun.position.set(-180, 320, 140);
  scene.add(sun);

  const byId = new Map(data.buildings.map(building => [building.id, building]));
  const selected = stats.buildingIds.map(id => byId.get(id)).filter(Boolean);
  const core = new THREE.Mesh(villageKitCoreGeometry(data, selected.map(building => building.id)),
    new THREE.MeshStandardMaterial({ color: '#8d857b', roughness: 0.9, metalness: 0.02 }));
  scene.add(core);
  for (const [key, items] of groups) {
    const asset = assets.get(key);
    if (!asset) continue;
    const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, items.length);
    mesh.name = `preview-${key}`;
    items.forEach((item, index) => mesh.setMatrixAt(index, item.matrix));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    scene.add(mesh);
  }
  const box = new THREE.Box3();
  for (const building of selected) {
    for (const [x, z] of building.rings[0]) box.expandByPoint(new THREE.Vector3(x, 0, z));
    box.expandByPoint(new THREE.Vector3(building.rings[0][0][0], building.height, building.rings[0][0][1]));
  }
  const villageCenter = box.getCenter(new THREE.Vector3());
  // 地面/网格必须跟着村中心（岗厦在 x≈1000，按原点摆会整片落空）。
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(900, 900),
    new THREE.MeshStandardMaterial({ color: '#aeb9ac', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(villageCenter.x, -0.08, villageCenter.z);
  scene.add(ground);
  const grid = new THREE.GridHelper(600, 60, '#89968c', '#9ca99d');
  grid.position.set(villageCenter.x, -0.04, villageCenter.z);
  scene.add(grid);

  const distanceToRing = (ring, x, z) => {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const lengthSquared = dx * dx + dz * dz;
      const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared)) : 0;
      best = Math.min(best, Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t)));
    }
    return best;
  };

  // 巷子机位：取跨度最大的那根电线（本地 X 沿巷），从巷口 10m 处 1.7m 视高看进去。
  const wires = layout.placements.filter(p => p.moduleId === 'uv_wire');
  let alley = null;
  if (wires.length) {
    const widest = wires.reduce((best, wire) => {
      const sx = Math.hypot(wire.matrix.elements[0], wire.matrix.elements[2]);
      const bestSx = Math.hypot(best.matrix.elements[0], best.matrix.elements[2]);
      return sx > bestSx ? wire : best;
    });
    const e = widest.matrix.elements;
    // 电线本地 X 横跨窄巷；巷子走向是它的平面垂线。两个方向各退 10m，取离墙更远的那侧。
    const lane = [-e[2], e[0]];
    const lanes = [[lane[0], lane[1]], [-lane[0], -lane[1]]];
    let best = { nearest: -1, dir: lanes[0] };
    for (const dir of lanes) {
      const px = e[12] - dir[0] * 10, pz = e[14] - dir[1] * 10;
      let nearest = Infinity;
      for (const building of selected) nearest = Math.min(nearest, distanceToRing(building.rings[0], px, pz));
      if (nearest > best.nearest) best = { nearest, dir };
    }
    const from = new THREE.Vector3(e[12] - best.dir[0] * 10, 1.7, e[14] - best.dir[1] * 10);
    const to = new THREE.Vector3(e[12] + best.dir[0] * 4, 2.4, e[14] + best.dir[1] * 4);
    alley = { from: [from.x, from.y, from.z], to: [to.x, to.y, to.z], nearest: best.nearest, wireY: e[13] };
  }
  window.__setCamera = (mode) => {
    const camera = new THREE.PerspectiveCamera(52, innerWidth / innerHeight, 0.1, 4000);
    if (mode === 'alley' && alley) {
      camera.position.set(...alley.from);
      camera.lookAt(...alley.to);
    } else {
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      camera.position.set(center.x + size.x * 1.6 + 70, Math.max(90, size.z * 0.5),
        center.z + size.z * 0.55 + 90);
      camera.lookAt(center.x, 10, center.z);
    }
    renderer.render(scene, camera);
    return renderer.info.render;
  };
  renderer.render(scene, new THREE.PerspectiveCamera());
  document.querySelector('#stats').textContent =
    `T-048 · village kit preview\n` +
    `eligible ${stats.eligible} · processed ${stats.processed} · skipped ${stats.skipped}\n` +
    `triangles ${stats.triangles} · wires ${stats.wires} (${stats.wireTriangles} tri)\n` +
    `drawCalls ${stats.drawCalls} · placements ${stats.placements} · deterministic ${deterministic}`;
  window.__villageKitResult = {
    stats, deterministic, actualTriangles, missingAssets: missing,
    groups: groups.size, alley,
  };
  window.__villageKitReady = true;
} catch (error) {
  document.querySelector('#stats').textContent = String(error?.stack || error);
  window.__villageKitError = String(error?.stack || error);
}
</script>
'''

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
    """稀疏采样等待，避免 wait_for_function 连帧读大对象拖慢物理初始化。"""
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
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
        '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone', '#aio-onboarding', '#aio-follow',
        '#aio-prompt', '#aio-subtitles', '#aio-keys']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }""")


shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)
top_shot = shots / 'top.png'
alley_shot = shots / 'alley.png'
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a])
    page = browser.new_page(viewport={'width': 1440, 'height': 960}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('**/__village_kit_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))
    page.goto(f"{args.url.rstrip('/')}/__village_kit_preview__", wait_until='domcontentloaded', timeout=90000)
    page.wait_for_function('window.__villageKitReady || window.__villageKitError', timeout=180000)
    failure = page.evaluate('window.__villageKitError || null')
    check('独立预览页运行', failure is None, failure)
    if failure is None:
        result = page.evaluate('window.__villageKitResult')
        stats = result['stats']
        check('福田岗厦 63 栋全部按 category 进入候选', stats['eligible'] == 63, stats['eligible'])
        check('直角容差 20°：48 栋可拼 / 15 栋跳过', stats['processed'] == 48 and stats['skipped'] == 15,
              f"processed={stats['processed']} skipped={stats['skipped']}")
        check('组件三角 ≤900,000（拍板 A/B）', stats['triangles'] <= 900_000, stats['triangles'])
        check('真实 GLB 三角与统计一致（不含电线，±5% 容差对付变体面数取整）', abs(result['actualTriangles'] - stats['triangles']) <= stats['triangles'] * 0.05,
              {'glb': result['actualTriangles'], 'stats': stats['triangles']})
        check('电线单列：根数 × 192', stats['wireTriangles'] == stats['wires'] * 192 and stats['wires'] > 100,
              {'wires': stats['wires'], 'tri': stats['wireTriangles']})
        check('drawCall ≤30 且与组数一致', stats['drawCalls'] <= 30 and result['groups'] == stats['drawCalls'],
              {'drawCalls': stats['drawCalls'], 'groups': result['groups']})
        check('同输入两次逐矩阵一致', result['deterministic'])
        check('uv_ GLB 全部加载', not result['missingAssets'], result['missingAssets'])
        check('巷子机位在两栋楼之间（离最近墙 1–8m）',
              result['alley'] is not None and 1.0 < result['alley']['nearest'] < 8.0,
              result['alley'] and result['alley']['nearest'])
        info = page.evaluate('window.__setCamera("top")')
        page.screenshot(path=str(top_shot), full_page=True)
        check('俯视 45° 截图非空', top_shot.exists() and top_shot.stat().st_size > 50_000, top_shot.stat().st_size)
        info = page.evaluate('window.__setCamera("alley")')
        page.screenshot(path=str(alley_shot), full_page=True)
        check('巷内平视截图非空', alley_shot.exists() and alley_shot.stat().st_size > 40_000, alley_shot.stat().st_size)
        # 内芯必画；地面/网格可能被巷内机位裁掉，所以只要求 ≥ 组数 + 内芯。
        check('预览渲染真的提交了几何（电线+立面）', info['triangles'] > 30_000 and info['calls'] >= result['groups'] + 1,
              {'calls': info['calls'], 'groups': result['groups'], 'triangles': info['triangles']})
    check('预览页零 pageerror', not errors, errors[:3])

    # ── 实机：B 风格挂载、预算、碰撞、A 风格隔离 ──
    game = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    game_errors = []
    game_failed = []
    game.on('pageerror', lambda error: game_errors.append(str(error)))
    game.on('requestfailed', lambda request: game_failed.append(request.url))
    game.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=day&debug=1', wait_until='load', timeout=120000)
    ready = wait_js(game, 'typeof window.__villageKitDebug === "object" && typeof window.__worldDebug === "object"')
    check('实机 B 风格调试口就绪', ready)
    if ready:
        game.wait_for_timeout(2500)
        village = game.evaluate('__villageKitDebug.read()')
        samples = [game.evaluate('__worldDebug.read()') for _ in range(4)]
        world = max(samples, key=lambda sample: sample['triangles'])
        check('实机 processed/跳过与独立预览一致', village is not None and village['processed'] == 48 and village['skipped'] == 15,
              village and {'processed': village['processed'], 'skipped': village['skipped']})
        check('实机 drawCall ≤30', village is not None and village['drawCalls'] <= 30, village and village['drawCalls'])
        check('整场景 drawCall ≤600', world['drawCalls'] <= 600, world['drawCalls'])
        check('整场景三角 ≤12M', world['triangles'] <= 12_000_000, world['triangles'])
        meshes = [mesh for mesh in world['scene']['meshes'] if mesh['name'].startswith('city-village-kit-')]
        check('实机 InstancedMesh 组数 = 统计 drawCall', len(meshes) == village['drawCalls'],
              {'meshes': len(meshes), 'stats': village['drawCalls']})
        check('内芯网格可见', any(mesh['name'] == 'city-village-cores' and mesh['visible']
                                  for mesh in world['scene']['meshes']))
        probe = game.evaluate('''async () => {
          const { parseCityData } = await import('/src/city/data.ts');
          const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
          const { villageKitPlacements } = await import('/src/city/village-kit.ts');
          const raw = await (await fetch(new URL('assets/city/futian.json', location.href))).json();
          const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
          const data = parseCityData(raw);
          const placements = villageKitPlacements(data, registry);
          const item = placements.find(p => p.moduleId === 'uv_shop' && Math.abs(p.matrix.elements[13]) < 0.001);
          if (!item) return null;
          const e = item.matrix.elements;
          const normal = [e[8], e[9], e[10]];
          const length = Math.hypot(...normal) || 1;
          const nx = normal[0] / length, nz = normal[2] / length;
          const from = [e[12] + nx * 4, 2, e[14] + nz * 4];
          const to = [e[12] - nx * 4, 2, e[14] - nz * 4];
          return { from, to, hit: __worldDebug.raycast(from, to) };
        }''')
        check('已拼城中村墙面物理射线命中（3.4–4.6m）', probe is not None and probe['hit'] is not None
              and 3.4 <= probe['hit'] <= 4.6, probe)
        # 村内平视一张（给 Lead 看接线后的观感）；机位取那根最宽电线的巷口。
        # `flyTo` 只在鸟瞰模式生效（T-040 的坑）：先点「鸟瞰街区」，否则镜头会被第三人称拉回出生点。
        game.evaluate('''() => {
          const button = [...document.querySelectorAll('#city-info button')]
            .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
          if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
        }''')
        game.wait_for_timeout(600)
        game.evaluate('''() => {
          const wires = [];
          for (const mesh of __worldDebug.read().scene.meshes) {
            if (!mesh.name.startsWith('city-village-kit-uv_wire')) continue;
            wires.push(mesh);
          }
          const hit = __villageKitDebug.read();
          return hit;
        }''')
        game.evaluate('''async () => {
          const { parseCityData } = await import('/src/city/data.ts');
          const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
          const { villageKitPlacements } = await import('/src/city/village-kit.ts');
          const raw = await (await fetch(new URL('assets/city/futian.json', location.href))).json();
          const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
          const data = parseCityData(raw);
          const wires = villageKitPlacements(data, registry).filter(p => p.moduleId === 'uv_wire');
          if (!wires.length) return;
          const widest = wires.reduce((best, wire) => {
            const sx = Math.hypot(wire.matrix.elements[0], wire.matrix.elements[2]);
            const bestSx = Math.hypot(best.matrix.elements[0], best.matrix.elements[2]);
            return sx > bestSx ? wire : best;
          });
          const e = widest.matrix.elements;
          const lane = [-e[2], e[0]];
          // 相机在三层高度沿巷子看一眼：方向取「从相机指向电线中点」，yaw = atan2(-dx, -dz)。
          __worldDebug.flyTo({ x: e[12] - lane[0] * 9, y: 1.7, z: e[14] - lane[1] * 9,
            yaw: Math.atan2(-lane[0], -lane[1]), pitch: 0 });
        }''')
        game.wait_for_timeout(1200)
        position = game.evaluate('__cityThreeCamera ? [__cityThreeCamera.position.x, __cityThreeCamera.position.z] : null')
        # 共享工作区里别人保存文件会触发 HMR 整页重载、镜头回出生点；重摆一次即可。
        if not position or position[0] < 500:
            game.evaluate('''(async () => {
              const { parseCityData } = await import('/src/city/data.ts');
              const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
              const { villageKitPlacements } = await import('/src/city/village-kit.ts');
              const raw = await (await fetch(new URL('assets/city/futian.json', location.href))).json();
              const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
              const data = parseCityData(raw);
              const wires = villageKitPlacements(data, registry).filter(p => p.moduleId === 'uv_wire');
              const widest = wires.reduce((best, wire) => {
                const sx = Math.hypot(wire.matrix.elements[0], wire.matrix.elements[2]);
                const bestSx = Math.hypot(best.matrix.elements[0], best.matrix.elements[2]);
                return sx > bestSx ? wire : best;
              });
              const e = widest.matrix.elements;
              const lane = [-e[2], e[0]];
              __worldDebug.flyTo({ x: e[12] - lane[0] * 9, y: 1.7, z: e[14] - lane[1] * 9,
                yaw: Math.atan2(-lane[0], -lane[1]), pitch: 0 });
            })()''')
            game.wait_for_timeout(1200)
        hide_hud(game)
        game_shot = shots / 'game.png'
        game.screenshot(path=str(game_shot), full_page=True)
        check('实机村内截图非空', game_shot.exists() and game_shot.stat().st_size > 50_000, game_shot.stat().st_size)
    check('实机 B 风格零 pageerror', not game_errors, game_errors[:3])
    check('实机 B 风格零 uv_ 失败请求', not any('/uv_' in url for url in game_failed),
          [url for url in game_failed if '/uv_' in url])
    game.close()

    style_a = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    a_errors = []
    a_requests = []
    style_a.on('pageerror', lambda error: a_errors.append(str(error)))
    style_a.on('request', lambda request: a_requests.append(request.url))
    style_a.goto(f'{args.url.rstrip("/")}/?scene=futian&time=day&debug=1', wait_until='load', timeout=120000)
    a_ready = wait_js(style_a, 'typeof window.__villageKitDebug === "object" && typeof window.__worldDebug === "object"')
    check('实机 A 风格调试口就绪', a_ready)
    if a_ready:
        style_a.wait_for_timeout(1500)
        a_village = style_a.evaluate('__villageKitDebug.read()')
        a_world = style_a.evaluate('__worldDebug.read()')
        a_meshes = [mesh for mesh in a_world['scene']['meshes'] if mesh['name'].startswith('city-village-kit-')]
        check('A 风格不挂城中村组件/内芯', a_village is None and not a_meshes,
              {'stats': a_village, 'meshes': len(a_meshes)})
        check('A 风格不请求 uv_ 资产', not any('/uv_' in url for url in a_requests),
              [url for url in a_requests if '/uv_' in url][:3])
    check('A 风格零 pageerror', not a_errors, a_errors[:3])
    style_a.close()

    # ── T-086 瓦片场景：南山白石洲 / 宝安西乡（城中村组件在 LOD0 瓦片里挂）──
    zones_dir = WORLD / 'assets' / 'city' / 'zones'
    for scene, label in (('nanshan', '南山最密村'), ('baoan', '西乡')):
        zone_file = zones_dir / f'{scene}.json'
        if not zone_file.exists():
            check(f'[{scene}] 分区文件存在', False, zone_file)
            continue
        # 传送点用「urban_village 楼最密的 100m 格」：最大分区形心可能落在空地/水域上。
        city_json = json.loads((WORLD / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8'))
        village_buildings = [b for b in city_json['buildings'] if b.get('category') == 'urban_village']
        if not village_buildings:
            check(f'[{scene}] 有城中村楼', False, 'none')
            continue
        cells = {}
        for b in village_buildings:
            ring = b['rings'][0]
            cx = sum(point[0] for point in ring) / len(ring)
            cz = sum(point[1] for point in ring) / len(ring)
            cells.setdefault((round(cx / 100), round(cz / 100)), []).append((cx, cz))
        best = max(cells.values(), key=len)
        center = (sum(point[0] for point in best) / len(best), sum(point[1] for point in best) / len(best))
        tile_page = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
        tile_errors = []
        tile_page.on('pageerror', lambda error: tile_errors.append(str(error)))
        tile_page.goto(f'{args.url.rstrip("/")}/?scene={scene}&style=b&time=day&debug=1',
                       wait_until='load', timeout=120000)
        tile_ready = wait_js(tile_page, 'typeof window.__worldDebug === "object" && typeof window.__cityTeleport === "function"')
        check(f'[{scene}] 瓦片调试口就绪', tile_ready)
        if tile_ready:
            tile_page.wait_for_timeout(2500)
            teleported = tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', [center[0], center[1]])
            check(f'[{scene}] 传送到{label}', bool(teleported), center)
            found = 0
            for _ in range(120):
                tile_page.wait_for_timeout(500)
                meshes = tile_page.evaluate('__worldDebug.read().scene.meshes')
                found = len([mesh for mesh in meshes if '-village-kit-' in mesh['name'] and mesh.get('visible', True)])
                if found:
                    break
            check(f'[{scene}] {label} LOD0 出现城中村组件组', found >= 1, found)
            if found:
                stats = tile_page.evaluate("""() => {
                  const all = __worldDebug.read().scene.meshes.filter(mesh => mesh.visible !== false);
                  const meshes = all.filter(mesh => mesh.name.includes('-village-kit-'));
                  return {
                    groups: meshes.length,
                    triangles: meshes.reduce((sum, mesh) => sum + mesh.triangles, 0),
                    names: meshes.slice(0, 3).map(mesh => mesh.name),
                    sceneMeshes: all.length,
                    sceneTriangles: all.reduce((sum, mesh) => sum + mesh.triangles, 0),
                  };
                }""")
                check(f'[{scene}] 组件三角 >0', stats['triangles'] > 0, stats)
                # 同一时刻对照：组件三角 ≤ 整场景三角（不同时刻量会让两个数互相矛盾，T-086 打回点）。
                check(f'[{scene}] 同一时刻组件三角 ≤ 整场景三角', stats['triangles'] <= stats['sceneTriangles'], stats)
            # 随片释放：记下当前村子的 mesh 名字，走到远处后这些 mesh 必须全部消失（新位置可能也有别的村）。
            old_names = tile_page.evaluate(
                "() => __worldDebug.read().scene.meshes.filter(m => m.name.includes('-village-kit-')).map(m => m.name)")
            bounds = tile_page.evaluate(
                f"async () => (await (await fetch('assets/city/{scene}/index.json')).json()).bounds")
            far_corners = [(bounds[0] + 60, bounds[1] + 60), (bounds[0] + 60, bounds[3] - 60),
                           (bounds[2] - 60, bounds[1] + 60), (bounds[2] - 60, bounds[3] - 60)]
            far = max(far_corners, key=lambda point: (point[0] - center[0]) ** 2 + (point[1] - center[1]) ** 2)
            tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', [far[0], far[1]])
            zeroed = False
            for _ in range(80):
                tile_page.wait_for_timeout(400)
                names = tile_page.evaluate(
                    "() => __worldDebug.read().scene.meshes.filter(m => m.name.includes('-village-kit-')).map(m => m.name)")
                if not (set(names) & set(old_names)):
                    zeroed = True
                    break
            check(f'[{scene}] 走远后原村组件已随片释放（同名 mesh 不再存在）', zeroed, len(old_names))
            tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', [center[0], center[1]])
            back = 0
            for _ in range(120):
                tile_page.wait_for_timeout(500)
                meshes = tile_page.evaluate('__worldDebug.read().scene.meshes')
                back = len([mesh for mesh in meshes if '-village-kit-' in mesh['name']])
                if back:
                    break
            check(f'[{scene}] 走回后城中村组件重新出现', back >= 1, back)
            tile_page.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
            tile_page.wait_for_timeout(600)
            view = {'x': center[0] - 12, 'y': 1.7, 'z': center[1] - 12, 'yaw': 2.36, 'pitch': 0}
            if scene == 'baoan':
                # T-086 打回：退到巷口 7.5m、平视、避开路灯杆（原机位贴着一根灯杆挡住左侧 1/3）。
                view = {'x': center[0], 'y': 1.7, 'z': center[1] + 7.5, 'yaw': math.pi, 'pitch': 0.0}
            tile_page.evaluate('(pose) => __worldDebug.flyTo(pose)', view)
            tile_page.wait_for_timeout(1800)
            hide_hud(tile_page)
            shot_path = shots / f'{scene}-village.png'
            tile_page.screenshot(path=str(shot_path), full_page=True)
            check(f'[{scene}] {label}巷子截图非空', shot_path.exists() and shot_path.stat().st_size > 40_000,
                  shot_path.stat().st_size if shot_path.exists() else 0)
        check(f'[{scene}] 零 pageerror', not tile_errors, tile_errors[:3])
        tile_page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)