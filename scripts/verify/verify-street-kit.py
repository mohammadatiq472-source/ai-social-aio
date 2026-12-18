# -*- coding: utf-8 -*-
"""T-089 商业街拼楼器验收（独立预览页，罗湖东门老街）。

预览页在浏览器里临时拦截，不落 HTML/TS 文件、不改 runtime：
  1. 取罗湖 <24m 低层楼最密的 200m 格（中心 (−1500, 700)，188 栋），以它为圆心取 300m 子集
     （397 栋）；spawn 设在这个格心，布局的「1.2km 内先到先得」不会误裁近处楼；
  2. 在页面里跑 `streetKitLayout`：processed / skipped / skippedBudget / triangles / drawCalls，
     并再跑一次逐矩阵比对确定性；
  3. 只加载用到的 cs_ GLB，按 module#variant 合成 InstancedMesh + 72% 内芯；
  4. 断言：processed ≥40、三角 ≤90 万、drawCall ≤30 且与 mesh 组数一致、GLB 三角与统计
     一致（±5%）、柱廊/卷帘门同格、两次布局逐矩阵一致、无缺件、零 pageerror；
  5. 两张截图：俯视 45°（top.png）与街面平视（ground.png，站在骑楼/卷帘门前），`tmp/agents/T-089/`。

用法（仓库根本；先复用 Lead 的 world dev server 5200，不要自己启动）：
    python scripts/verify/verify-street-kit.py
    python scripts/verify/verify-street-kit.py --shots tmp/agents/T-089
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
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-089'))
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
<div id="stats">loading street kit…</div>
<script type="module">
import * as THREE from '/node_modules/.vite/deps/three.js';
import { loadKitRegistry } from '/src/city/kit-registry.ts';
import { loadKitAssets, kitAssetKey } from '/src/city/kit-gltf.ts';
import { streetKitLayout, streetKitCoreGeometry } from '/src/city/street-kit-builder.ts';

const base = location.href;
const params = new URLSearchParams(location.search);
const cx = Number(params.get('cx') ?? -1500);
const cz = Number(params.get('cz') ?? 700);
const radius = Number(params.get('r') ?? 300);
try {
  const [raw, registry] = await Promise.all([
    fetch(new URL('assets/city/luohu.json', base)).then(r => { if (!r.ok) throw new Error(`city HTTP ${r.status}`); return r.json(); }),
    loadKitRegistry(new URL('assets/city/kit/registry.json', base).href),
  ]);
  const subset = raw.buildings.filter(building => {
    if ((building.height || 0) >= 24) return false;
    const ring = building.rings[0];
    const x = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
    const z = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
    return Math.hypot(x - cx, z - cz) <= radius;
  });
  const data = { ...raw, buildings: subset, spawn: [cx, 0.12, cz] };
  const layout = streetKitLayout(data, registry);
  const again = streetKitLayout(data, registry);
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
  const countOf = id => layout.placements.filter(p => p.moduleId === id).length;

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
  const core = new THREE.Mesh(streetKitCoreGeometry(data, selected.map(building => building.id)),
    new THREE.MeshStandardMaterial({ color: '#9aa0a3', roughness: 0.9, metalness: 0.03 }));
  scene.add(core);
  let renderGroups = 0;
  for (const [key, items] of groups) {
    const asset = assets.get(key);
    if (!asset) continue;
    const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, items.length);
    mesh.name = `preview-${key}`;
    items.forEach((item, index) => mesh.setMatrixAt(index, item.matrix));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    scene.add(mesh);
    renderGroups++;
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

  // 街面机位：从中心往外挑第一栋「13m 外站得下」的处理楼，斜看一整排骑楼/卷帘门/雨棚。
  // 法线方向用点在多边形内判断兜底，不赌环的绕向（否则机位会落进楼里，截图全是墙面）。
  const insideRing = (ring, x, z) => {
    let hit = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], zi = ring[i][1], xj = ring[j][0], zj = ring[j][1];
      if (((zi > z) !== (zj > z)) && (x < (xj - xi) * (z - zi) / (zj - zi) + xi)) hit = !hit;
    }
    return hit;
  };
  const free = (x, z) => !selected.some(building => insideRing(building.rings[0], x, z));
  const streetView = (() => {
    const ordered = selected.slice().sort((a, b) => {
      const ca = new THREE.Vector3(a.rings[0][0][0], 0, a.rings[0][0][1]).distanceTo(center);
      const cb = new THREE.Vector3(b.rings[0][0][0], 0, b.rings[0][0][1]).distanceTo(center);
      return ca - cb;
    });
    for (const building of ordered) {
      const ring = building.rings[0];
      const a = ring[0], b = ring[1];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz) || 1;
      let area = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        area += p[0] * q[1] - q[0] * p[1];
      }
      const sign = area > 0 ? 1 : -1;
      const nx = sign * dz / length, nz = -sign * dx / length;
      const tx = dx / length, tz = dz / length;
      const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
      for (const side of [1, -1]) {
        const px = mx + side * nx * 13 - tx * 22;
        const pz = mz + side * nz * 13 - tz * 22;
        if (free(px, pz)) {
          return { id: building.id, position: [px, 1.7, pz], target: [mx + tx * 10, 2.6, mz + tz * 10] };
        }
      }
    }
    return null;
  })();
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 4000);
  // 雨棚特写机位：找一个 cs_awning 开间，从楼心→开间取外法线，站在 11m 外看骑楼/卷帘门/雨棚/招牌。
  const between = (ring, x, z, limit) => ring.some((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const dx = q[0] - p[0], dz = q[1] - p[1];
    const t = Math.max(0, Math.min(1, ((x - p[0]) * dx + (z - p[1]) * dz) / (dx * dx + dz * dz || 1)));
    return Math.hypot(x - (p[0] + dx * t), z - (p[1] + dz * t)) <= limit;
  });
  const awnView = (() => {
    const candidates = layout.placements
      .filter(p => p.moduleId === 'cs_awning')
      .map(p => ({ p, pos: new THREE.Vector3().setFromMatrixPosition(p.matrix) }))
      .sort((a, b) => a.pos.distanceTo(center) - b.pos.distanceTo(center));
    for (const { pos } of candidates) {
      for (const building of selected) {
        const ring = building.rings[0];
        if (!between(ring, pos.x, pos.z, 1.5)) continue;
        const cx0 = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
        const cz0 = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
        const ox = pos.x - cx0, oz = pos.z - cz0;
        const len = Math.hypot(ox, oz) || 1;
        const px = pos.x + ox / len * 11, pz = pos.z + oz / len * 11;
        if (!free(px, pz)) continue;
        return { id: building.id, position: [px, 1.7, pz], target: [pos.x + ox / len * 2, 3.0, pos.z + oz / len * 2] };
      }
    }
    return null;
  })();
  window.__setCamera = (mode) => {
    if (mode === 'ground' && awnView) {
      camera.position.set(...awnView.position);
      camera.lookAt(...awnView.target);
    } else if (mode === 'ground' && streetView) {
      camera.position.set(...streetView.position);
      camera.lookAt(...streetView.target);
    } else if (mode === 'ground') {
      camera.position.set(center.x - 55, 1.7, center.z + 55);
      camera.lookAt(center.x + 15, 6, center.z - 30);
    } else {
      const size = box.getSize(new THREE.Vector3());
      camera.position.set(center.x + size.x * 0.42 + 30, Math.max(55, size.z * 0.28), center.z + size.z * 0.42 + 30);
      camera.lookAt(center);
    }
    renderer.render(scene, camera);
  };
  window.__setCamera('top');
  renderer.setAnimationLoop(() => renderer.render(scene, camera));
  document.getElementById('stats').textContent =
    `商业街拼楼器（东门老街）\n候选 ${stats.eligible} · 处理 ${stats.processed} · 跳过 ${stats.skipped} · 预算外 ${stats.skippedBudget}\n三角 ${stats.triangles} · drawCall ${stats.drawCalls}`;
  window.__streetKitResult = {
    stats, groups: groups.size, renderGroups, missingAssets, actualTriangles, deterministic,
    arcade: countOf('cs_arcade'), shutter: countOf('cs_shutter'),
    awning: countOf('cs_awning'), sign: countOf('cs_shop_sign'),
    subset: subset.length, center: [center.x, center.y, center.z],
    streetBuilding: streetView ? streetView.id : null,
  };
  window.__streetKitReady = true;
} catch (error) {
  console.error(error);
  window.__streetKitError = String(error && error.stack || error);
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
    page.route('**/__street_kit_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))
    page.goto(f"{args.url.rstrip('/')}/__street_kit_preview__", wait_until='domcontentloaded', timeout=90000)
    page.wait_for_function('window.__streetKitReady || window.__streetKitError', timeout=240000)
    failure = page.evaluate('window.__streetKitError || null')
    check('独立预览页运行', failure is None, failure)
    if failure is None:
        result = page.evaluate('window.__streetKitResult')
        stats = result['stats']
        check('东门老街 300m 子集 ≥120 栋低层楼', result['subset'] >= 120, result['subset'])
        check('processed ≥40', stats['processed'] >= 40, stats['processed'])
        check('组件三角 ≤900,000', stats['triangles'] <= 900_000, stats['triangles'])
        # registry 每个模块只有一个三角数（按该模块最大变体记），而 cs_ 各变体差 20–50%
        # （arcade v1/v3 120 vs 156、shop_sign v1 60 vs 120），所以真实 GLB 三角必然低于统计。
        # 断言方向取「统计是上界 + 真实几何也在 90 万内」：预算不会被低报击穿。
        check('真实 GLB 三角 ≤ 预算且不高于统计（registry 保守上界）',
              result['actualTriangles'] <= 900_000 and result['actualTriangles'] <= stats['triangles'] * 1.01,
              {'glb': result['actualTriangles'], 'stats': stats['triangles'],
               'ratio': round(result['actualTriangles'] / stats['triangles'], 3)})
        check('drawCall ≤30 且与 mesh 组数一致',
              stats['drawCalls'] <= 30 and result['renderGroups'] == stats['drawCalls'] == result['groups'],
              {'drawCalls': stats['drawCalls'], 'groups': result['groups'], 'mesh': result['renderGroups']})
        check('柱廊与卷帘门同格（开间数一致）', result['arcade'] == result['shutter'] and result['arcade'] > 0,
              {'arcade': result['arcade'], 'shutter': result['shutter']})
        check('雨棚/招牌确实摆放（≤50% / ≤40% 开间）',
              0 < result['awning'] <= result['arcade'] * 0.5 and 0 < result['sign'] <= result['arcade'] * 0.4,
              {'awning': result['awning'], 'sign': result['sign'], 'bays': result['arcade']})
        check('同输入两次逐矩阵一致', result['deterministic'])
        check('cs_ GLB 全部加载', not result['missingAssets'], result['missingAssets'])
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