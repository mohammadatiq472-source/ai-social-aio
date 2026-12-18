# -*- coding: utf-8 -*-
"""T-088 工业楼拼楼器验收（独立预览页，宝安北边工业区）。

预览页在浏览器里临时拦截，不落 HTML/TS 文件、不改 runtime：
  1. 取宝安北部 300m 内工业楼最密的格子（(2258.4, -1680.1)，67 栋），以它为圆心取 450m 子集；
  2. 在页面里跑 `industrialKitLayout`：processed / skipped / skippedBudget / triangles / drawCalls；
  3. 只加载用到的 in_ GLB，按 module#variant 合成 InstancedMesh + 72% 内芯；
  4. 断言：processed ≥40、三角 ≤90 万、drawCall ≤30 且与组数一致、GLB 三角与统计一致（±5%）、
     两次布局逐矩阵一致、无缺件、零 pageerror；
  5. 两张截图：俯视 45°（top.png）与街面平视（ground.png），`tmp/agents/T-088/`。

用法（仓库根目录；先起 world dev server 5200）：
    python scripts/verify/verify-industrial-kit.py
    python scripts/verify/verify-industrial-kit.py --shots tmp/agents/T-088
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
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-088'))
args = parser.parse_args()
shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)
top_shot = shots / 'top.png'
ground_shot = shots / 'ground.png'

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
  #stats{position:fixed;left:18px;top:18px;padding:14px;background:var(--hud-surface-solid);color:var(--hud-ink);
    border:1px solid var(--hud-edge);border-radius:14px;font:500 13px/1.55 -apple-system,"SF Pro Text","PingFang SC","Noto Sans SC",system-ui,sans-serif;
    white-space:pre;pointer-events:none;z-index:6}
</style>
<div id="stats">loading industrial kit…</div>
<script type="module">
import * as THREE from '/node_modules/.vite/deps/three.js';
import { loadKitRegistry } from '/src/city/kit-registry.ts';
import { loadKitAssets, kitAssetKey } from '/src/city/kit-gltf.ts';
import { industrialKitLayout, industrialKitCoreGeometry } from '/src/city/industrial-kit.ts';

const base = location.href;
const params = new URLSearchParams(location.search);
const cx = Number(params.get('cx') ?? 2258.4);
const cz = Number(params.get('cz') ?? -1680.1);
const radius = Number(params.get('r') ?? 450);
try {
  const [raw, registry] = await Promise.all([
    fetch(new URL('assets/city/baoan.json', base)).then(r => { if (!r.ok) throw new Error(`city HTTP ${r.status}`); return r.json(); }),
    loadKitRegistry(new URL('assets/city/kit/registry.json', base).href),
  ]);
  const subset = raw.buildings.filter(building => {
    if (building.category !== 'industrial') return false;
    const ring = building.rings[0];
    const x = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
    const z = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
    return Math.hypot(x - cx, z - cz) <= radius;
  });
  const data = { ...raw, buildings: subset, spawn: [cx, 0.12, cz] };
  const layout = industrialKitLayout(data, registry);
  const again = industrialKitLayout(data, registry);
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
  const missingAssets = [...new Set(layout.placements.map(p => kitAssetKey(p.moduleId, p.variant)))]
    .filter(key => !assets.has(key));
  const trianglesOf = geometry => (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
  const actualTriangles = layout.placements.reduce((sum, placement) => {
    const asset = assets.get(kitAssetKey(placement.moduleId, placement.variant));
    return sum + (asset ? trianglesOf(asset.geometry) : 0);
  }, 0);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  document.body.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c9d8e5');
  scene.fog = new THREE.Fog('#c9d8e5', 500, 2600);
  scene.add(new THREE.HemisphereLight('#eaf5ff', '#788474', 2.2));
  const sun = new THREE.DirectionalLight('#fff4df', 3.0);
  sun.position.set(-200, 340, 160);
  scene.add(sun);

  const byId = new Map(subset.map(building => [building.id, building]));
  const selected = stats.buildingIds.map(id => byId.get(id)).filter(Boolean);
  const core = new THREE.Mesh(industrialKitCoreGeometry(data, selected.map(building => building.id)),
    new THREE.MeshStandardMaterial({ color: '#9aa0a3', roughness: 0.9, metalness: 0.03 }));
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
  const center = box.getCenter(new THREE.Vector3());
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1400, 1400),
    new THREE.MeshStandardMaterial({ color: '#9aa88f', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(center.x, -0.08, center.z);
  scene.add(ground);

  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 4000);
  window.__setCamera = (mode) => {
    if (mode === 'ground') {
      camera.position.set(center.x - 55, 1.7, center.z + 55);
      camera.lookAt(center.x + 15, 6, center.z - 30);
    } else {
      const size = box.getSize(new THREE.Vector3());
      camera.position.set(center.x + size.x * 0.55 + 45, Math.max(70, size.z * 0.35), center.z + size.z * 0.55 + 45);
      camera.lookAt(center);
    }
    renderer.render(scene, camera);
  };
  window.__setCamera('top');
  renderer.setAnimationLoop(() => renderer.render(scene, camera));
  document.getElementById('stats').textContent =
    `工业楼拼楼器（宝安北边）\n候选 ${stats.eligible} · 处理 ${stats.processed} · 跳过 ${stats.skipped} · 预算外 ${stats.skippedBudget}\n三角 ${stats.triangles} · drawCall ${stats.drawCalls}`;
  window.__industrialKitResult = {
    stats, groups: groups.size, missingAssets, actualTriangles, deterministic,
    subset: subset.length, center: [center.x, center.y, center.z],
  };
  window.__industrialKitReady = true;
} catch (error) {
  console.error(error);
  window.__industrialKitError = String(error && error.stack || error);
}
</script>
'''

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[item for item in launch['args'] if 'swiftshader' not in item])
    page = browser.new_page(viewport={'width': 1440, 'height': 960}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('**/__industrial_kit_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))
    page.goto(f"{args.url.rstrip('/')}/__industrial_kit_preview__", wait_until='domcontentloaded', timeout=90000)
    page.wait_for_function('window.__industrialKitReady || window.__industrialKitError', timeout=240000)
    failure = page.evaluate('window.__industrialKitError || null')
    check('独立预览页运行', failure is None, failure)
    if failure is None:
        result = page.evaluate('window.__industrialKitResult')
        stats = result['stats']
        check('宝安北边 450m 子集 ≥50 栋工业楼', result['subset'] >= 50, result['subset'])
        check('processed ≥40', stats['processed'] >= 40, stats['processed'])
        check('组件三角 ≤900,000', stats['triangles'] <= 900_000, stats['triangles'])
        check('真实 GLB 三角与统计一致（±5%）',
              abs(result['actualTriangles'] - stats['triangles']) <= max(1, stats['triangles'] * 0.05),
              {'glb': result['actualTriangles'], 'stats': stats['triangles']})
        check('drawCall ≤30 且与组数一致', stats['drawCalls'] <= 30 and result['groups'] == stats['drawCalls'],
              {'drawCalls': stats['drawCalls'], 'groups': result['groups']})
        check('同输入两次逐矩阵一致', result['deterministic'])
        check('in_ GLB 全部加载', not result['missingAssets'], result['missingAssets'])
        page.evaluate('window.__setCamera("top")')
        page.wait_for_timeout(400)
        page.screenshot(path=str(top_shot), full_page=True)
        check('俯视 45° 截图非空', top_shot.exists() and top_shot.stat().st_size > 50_000,
              top_shot.stat().st_size if top_shot.exists() else 0)
        page.evaluate('window.__setCamera("ground")')
        page.wait_for_timeout(400)
        page.screenshot(path=str(ground_shot), full_page=True)
        check('街面平视截图非空', ground_shot.exists() and ground_shot.stat().st_size > 50_000,
              ground_shot.stat().st_size if ground_shot.exists() else 0)
    check('零 pageerror', not errors, errors[:3])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)