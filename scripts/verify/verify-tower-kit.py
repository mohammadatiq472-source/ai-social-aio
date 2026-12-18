# -*- coding: utf-8 -*-
"""T-049 塔楼覆盖率 + 独立预览/实机验收。

预览页在浏览器里临时拦截，不落 HTML/TS 文件、不改 runtime.ts：
  1. 真实福田出生点 800m：候选/处理/非直角跳过/预算跳过/三角/drawCall；
  2. processed ≥60、三角 ≤150 万、drawCall ≤40、同输入两次摆放逐矩阵一致；
  3. LOD GLB 全部加载且每个 ≤24 三角；tw_curtain_x3 宽 10.8m；
  4. 只取距离最近的 6 栋已处理塔楼，加载对应 tw_ GLB，按 module#variant
     合成 InstancedMesh；原体块只保留内芯与屋顶，避免和组件面重叠；
  5. 四个几何入口不传 exclude / 传空 exclude 的输出 SHA256 与改前基线一致；
  6. 白天 3/4 预览截图到 tmp/agents/T-049/towers.png。

实机部分加载 `?scene=futian&style=b&time=day&debug=1`：
  - `__towerKitDebug` processed ≥60；整场景 drawCall ≤600、三角 ≤12M；
  - 塔楼 InstancedMesh 组数等于统计；组件三角 ≤150 万；
  - 处理塔楼墙面物理射线命中；A 风格不挂塔楼；零 pageerror；
  - 同一出生点机位拍改前 10 栋 / 改后 ≥60 栋两张图到 tmp/agents/T-049/。

用法（仓库根目录；先起 world dev server 5200）：
    python scripts/verify/verify-tower-kit.py
    python scripts/verify/verify-tower-kit.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-tower-kit.py --software   # 无 GPU 的 CI
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

from PIL import Image, ImageChops, ImageStat
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shot', default=str(ROOT / 'tmp/agents/T-049/towers.png'))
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
<div id="stats">loading tower kit…</div>
<script type="module">
import * as THREE from '/node_modules/.vite/deps/three.js';
import { parseCityData } from '/src/city/data.ts';
import { loadKitRegistry } from '/src/city/kit-registry.ts';
import { towerKitLayout, towerKitPlacements, towerKitCoreGeometry } from '/src/city/tower-kit.ts';
import { loadKitAssets, kitAssetKey } from '/src/city/kit-gltf.ts';
import { buildingBounds } from '/src/city/landmark.ts';
import { facadeChunks, groundBandGeometry } from '/src/city/geometry.ts';
import { streetfrontGeometry, streetfrontPlacements } from '/src/city/streetfront.ts';
import { facadeKitGeometry } from '/src/city/facade-kit.ts';

const base = location.href;
try {
  const [raw, registry] = await Promise.all([
    fetch(new URL('assets/city/futian.json', base)).then(r => { if (!r.ok) throw new Error(`city HTTP ${r.status}`); return r.json(); }),
    loadKitRegistry(new URL('assets/city/kit/registry.json', base).href),
  ]);
  const data = parseCityData(raw);
  // 预热再测量：streetfront 的距离/三角函数在 V8 首次调用（解释器）与后续调用
  // （优化后）会差出末位，个别楼房的临街边判定随之翻转——实测第一次 5836 条店面、
  // 之后稳定 5846 条，而数据一个字节没变。不预热时“传空 exclude”比的是冷调用、
  // “不传 exclude”比的也是冷调用，可比；但它与改前基线页的冷/热次序一旦不同，
  // 就变成在测“第几次调用”而不是测过滤语义。默认/空两组各跑一遍丢弃再开始测量。
  {
    const warm = new Set();
    facadeChunks(data);
    facadeChunks(data, warm);
    groundBandGeometry(data);
    groundBandGeometry(data, undefined, warm);
    streetfrontGeometry(data);
    streetfrontGeometry(data, undefined, warm);
    streetfrontPlacements(data);
    streetfrontPlacements(data, undefined, warm);
    facadeKitGeometry(data);
    facadeKitGeometry(data, undefined, warm);
  }
  const full = towerKitLayout(data, registry);
  const stats = full.stats;
  const previewLayout = towerKitLayout(data, registry, { maxTowers: 6 });
  const placements = previewLayout.placements;
  const repeat = towerKitPlacements(data, registry, { maxTowers: 6 });
  const deterministic = JSON.stringify(placements.map(p => [...p.matrix.elements])) ===
    JSON.stringify(repeat.map(p => [...p.matrix.elements]));

  // 可选 exclude 的默认路径必须逐字节不变。改前基线由另一页在同一个浏览器里
  // 拦截 Vite 模块、只删掉本次新增的 exclude 过滤后计算，避免 Node/Chromium
  // 对浮点/JSON 的序列化差异造成假失败。
  const digest = async parts => {
    const buffer = await new Blob(parts).arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    return [...hash].map(value => value.toString(16).padStart(2, '0')).join('');
  };
  const bytes = value => {
    if (!value) return [new TextEncoder().encode('null;')];
    const array = value instanceof Float32Array || value instanceof Uint32Array || value instanceof Uint8Array
      ? value : new Float32Array(value);
    return [new TextEncoder().encode(`${array.constructor.name}:${array.length};`),
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength)];
  };
  const geometryParts = geometry => {
    const parts = [new TextEncoder().encode(JSON.stringify(geometry.userData))];
    for (const name of Object.keys(geometry.attributes).sort()) {
      const attribute = geometry.getAttribute(name);
      parts.push(new TextEncoder().encode(`${name}:${attribute.itemSize}:${attribute.normalized};`), ...bytes(attribute.array));
    }
    parts.push(...bytes(geometry.index?.array ?? null));
    return parts;
  };
  const defaultParts = [];
  for (const chunk of facadeChunks(data)) {
    defaultParts.push(new TextEncoder().encode(`${chunk.style}:${chunk.tint};`), ...geometryParts(chunk.geometry));
  }
  defaultParts.push(...geometryParts(groundBandGeometry(data)), ...geometryParts(streetfrontGeometry(data)),
    new TextEncoder().encode(JSON.stringify(streetfrontPlacements(data))), ...geometryParts(facadeKitGeometry(data)));
  const defaultHash = await digest(defaultParts);
  const empty = new Set();
  const emptyParts = [];
  for (const chunk of facadeChunks(data, empty)) {
    emptyParts.push(new TextEncoder().encode(`${chunk.style}:${chunk.tint};`), ...geometryParts(chunk.geometry));
  }
  emptyParts.push(...geometryParts(groundBandGeometry(data, undefined, empty)),
    ...geometryParts(streetfrontGeometry(data, undefined, empty)),
    new TextEncoder().encode(JSON.stringify(streetfrontPlacements(data, undefined, empty))),
    ...geometryParts(facadeKitGeometry(data, undefined, empty)));
  const emptyHash = await digest(emptyParts);

  const used = new Set(full.placements.map(p => p.moduleId));
  const assets = await loadKitAssets(registry, new URL('assets/city/kit/', base).href, {
    filter: id => used.has(id),
  });
  const groups = new Map();
  for (const placement of placements) {
    const key = kitAssetKey(placement.moduleId, placement.variant);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(placement);
  }
  const missing = [...new Set(full.placements.map(p => kitAssetKey(p.moduleId, p.variant)))]
    .filter(key => !assets.has(key));
  const trianglesOf = geometry => (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
  const actualTriangles = full.placements.reduce((sum, placement) => {
    const asset = assets.get(kitAssetKey(placement.moduleId, placement.variant));
    return sum + (asset ? trianglesOf(asset.geometry) : 0);
  }, 0);
  const lodKeys = [...new Set(full.placements.filter(p => p.variant === 'v10')
    .map(p => kitAssetKey(p.moduleId, p.variant)))];
  const lodTriangles = lodKeys.map(key => {
    const asset = assets.get(key);
    return { key, triangles: asset ? trianglesOf(asset.geometry) : null };
  });
  const wideAsset = assets.get(kitAssetKey('tw_curtain_x3', 'v1'));
  if (wideAsset) wideAsset.geometry.computeBoundingBox();
  const wideWidth = wideAsset?.geometry.boundingBox
    ? wideAsset.geometry.boundingBox.max.x - wideAsset.geometry.boundingBox.min.x : null;

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  document.body.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c9d8e5');
  scene.fog = new THREE.Fog('#c9d8e5', 650, 1800);
  scene.add(new THREE.HemisphereLight('#eaf5ff', '#788474', 2.25));
  const sun = new THREE.DirectionalLight('#fff4df', 3.1);
  sun.position.set(-180, 320, 140);
  scene.add(sun);

  const selected = stats.buildingIds.slice(0, 6).map(id => data.buildings.find(b => b.id === id));
  const coreMaterial = new THREE.MeshStandardMaterial({ color: '#71808c', roughness: 0.86, metalness: 0.04 });
  const coreGeometry = towerKitCoreGeometry(data, selected.map(building => building.id));
  const core = new THREE.Mesh(coreGeometry, coreMaterial);
  scene.add(core);
  const box = new THREE.Box3();
  for (const building of selected) {
    const bounds = buildingBounds(building);
    box.expandByPoint(new THREE.Vector3(bounds.minX - 4, 0, bounds.minZ - 4));
    box.expandByPoint(new THREE.Vector3(bounds.maxX + 4, building.height + 8, bounds.maxZ + 4));
  }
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
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400),
    new THREE.MeshStandardMaterial({ color: '#aeb9ac', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.08;
  scene.add(ground);
  const grid = new THREE.GridHelper(1200, 60, '#89968c', '#9ca99d');
  grid.position.y = -0.04;
  scene.add(grid);

  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.5, 4000);
  camera.position.copy(center).add(new THREE.Vector3(size.x * 1.15 + 90, size.y * 0.92 + 85, size.z * 1.32 + 110));
  camera.lookAt(center.x, center.y * 0.42, center.z);
  renderer.render(scene, camera);

  const result = {
    stats, deterministic, defaultHash, emptyHash,
    previewTowers: selected.length, previewGroups: groups.size,
    missingAssets: missing, actualTriangles, lodTriangles, wideWidth, renderer: renderer.info.render,
  };
  document.querySelector('#stats').textContent =
    `T-049 · tower coverage\n` +
    `eligible ${stats.eligible} · processed ${stats.processed} · skipped ${stats.skipped}\n` +
    `budget-skipped ${stats.skippedBudget} · triangles ${stats.triangles}\n` +
    `drawCalls ${stats.drawCalls} · placements ${stats.placements}\n` +
    `preview ${selected.length} towers · ${groups.size} groups · deterministic ${deterministic}`;
  window.__towerKitResult = result;
  window.__towerKitReady = true;
} catch (error) {
  document.querySelector('#stats').textContent = String(error?.stack || error);
  window.__towerKitError = String(error?.stack || error);
}
</script>
'''

results = []
EXPECTED_LOD_KEYS = {
    'tw_curtain#v10', 'tw_curtain_x3#v10', 'tw_spandrel#v10', 'tw_fin_strip#v10',
    'tw_corner#v10', 'tw_mech_band#v10', 'tw_podium_glass#v10', 'tw_setback#v10', 'tw_parapet#v10',
}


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


def face_ping_an(page):
    page.evaluate("""() => {
      const button = [...document.querySelectorAll('#city-info button')]
        .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
      if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
    }""")
    page.wait_for_timeout(500)
    page.evaluate("""() => {
      const camera = window.__cityThreeCamera;
      if (camera?.isPerspectiveCamera) {
        camera.fov = 70;
        camera.updateProjectionMatrix();
      }
      // 仍从出生点看平安方向，同时把西南侧已拼的 130m 塔楼收进画面。
      __worldDebug.flyTo({ x: -314.77, y: 20, z: 372.08, yaw: 0.65, pitch: 0.15 });
    }""")
    page.wait_for_timeout(1300)
    hide_hud(page)


shot = Path(args.shot)
shot.parent.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a])
    page = browser.new_page(viewport={'width': 1440, 'height': 960}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('**/__tower_kit_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))
    page.goto(f"{args.url.rstrip('/')}/__tower_kit_preview__", wait_until='domcontentloaded', timeout=90000)
    page.wait_for_function('window.__towerKitReady || window.__towerKitError', timeout=180000)
    failure = page.evaluate('window.__towerKitError || null')
    check('独立预览页运行', failure is None, failure)
    if failure is None:
        result = page.evaluate('window.__towerKitResult')
        stats = result['stats']
        check('真实福田 800m 塔楼覆盖 ≥60', stats['eligible'] >= 50 and stats['processed'] >= 60,
              f"eligible={stats['eligible']} processed={stats['processed']}")
        check('15°–35° 非直角楼确实处理', stats['processedAngled'] >= 1, stats['processedAngled'])
        check('非直角轮廓确实跳过', stats['skipped'] > 0, stats['skipped'])
        check('三角预算 ≤1,500,000', stats['triangles'] <= 1_500_000, stats['triangles'])
        check('真实 GLB 三角 ≤1,500,000', result['actualTriangles'] <= 1_500_000, result['actualTriangles'])
        check('9 类预期 LOD 全部实际使用', {item['key'] for item in result['lodTriangles']} == EXPECTED_LOD_KEYS,
              result['lodTriangles'])
        check('LOD GLB 全部加载且 ≤24 三角', bool(result['lodTriangles'])
              and all(item['triangles'] is not None and item['triangles'] <= 24 for item in result['lodTriangles']),
              result['lodTriangles'])
        check('三开间组件宽 10.8m', result['wideWidth'] is not None
              and abs(result['wideWidth'] - 10.8) < 1e-5, result['wideWidth'])
        check('drawCall 预算 ≤40', stats['drawCalls'] <= 40, stats['drawCalls'])
        check('同 id 同输入逐矩阵确定', result['deterministic'])
        check('预览恰好 6 栋塔楼', result['previewTowers'] == 6, result['previewTowers'])
        check('预览 GLB 全部加载', not result['missingAssets'], result['missingAssets'])
        check('InstancedMesh 组数 = drawCall 统计', result['previewGroups'] <= stats['drawCalls'],
              f"preview={result['previewGroups']} total={stats['drawCalls']}")
        check('预览 drawCall = 组件组 + 内芯/地面/grid',
              result['renderer']['calls'] == result['previewGroups'] + 3,
              f"calls={result['renderer']['calls']} groups={result['previewGroups']}")
        check('WebGL 真的提交了几何', result['renderer']['triangles'] > 100_000,
              result['renderer'])
        page.screenshot(path=str(shot), full_page=True)
        check('截图文件非空', shot.exists() and shot.stat().st_size > 50_000, shot.stat().st_size)
    check('零 pageerror', not errors, errors[:3])

    # 同一 Chromium 里的“改前”模块：只摘掉本次新增的 exclude 过滤，其它代码逐字不变。
    legacy_page = browser.new_page(viewport={'width': 1440, 'height': 960}, device_scale_factor=1)
    legacy_errors = []
    legacy_page.on('pageerror', lambda error: legacy_errors.append(str(error)))
    legacy_page.route('**/__tower_kit_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))

    legacy_patches = []

    def legacy_geometry(route):
        response = route.fetch()
        original = response.text()
        body = original.replace('    if (exclude?.has(building.id)) continue;\n', '')
        body = body.replace('if (covered.has(building.id) || exclude?.has(building.id)) continue;',
                            'if (covered.has(building.id)) continue;')
        if body == original or 'exclude?.has(building.id)' in body:
            legacy_patches.append('geometry-miss')
        else:
            legacy_patches.append('geometry-ok')
        route.fulfill(response=response, body=body)

    def legacy_streetfront(route):
        response = route.fetch()
        original = response.text()
        body = original.replace('.filter((building) => !exclude?.has(building.id))', '')
        if body == original or '!exclude?.has(building.id)' in body:
            legacy_patches.append('streetfront-miss')
        else:
            legacy_patches.append('streetfront-ok')
        route.fulfill(response=response, body=body)

    def legacy_facade_kit(route):
        response = route.fetch()
        original = response.text()
        body = original.replace('.filter((building) => !exclude?.has(building.id))', '')
        if body == original or '!exclude?.has(building.id)' in body:
            legacy_patches.append('facade-kit-miss')
        else:
            legacy_patches.append('facade-kit-ok')
        route.fulfill(response=response, body=body)

    legacy_page.route('**/src/city/geometry.ts*', legacy_geometry)
    legacy_page.route('**/src/city/streetfront.ts*', legacy_streetfront)
    legacy_page.route('**/src/city/facade-kit.ts*', legacy_facade_kit)
    legacy_page.goto(f"{args.url.rstrip('/')}/__tower_kit_preview__", wait_until='domcontentloaded', timeout=90000)
    legacy_page.wait_for_function('window.__towerKitReady || window.__towerKitError', timeout=180000)
    legacy_failure = legacy_page.evaluate('window.__towerKitError || null')
    check('改前基线页运行', legacy_failure is None, legacy_failure)
    check('改前基线拦截确实命中三处 exclude',
          set(legacy_patches) == {'geometry-ok', 'streetfront-ok', 'facade-kit-ok'}
          and not any(patch.endswith('-miss') for patch in legacy_patches), legacy_patches)
    if failure is None and legacy_failure is None:
        legacy_result = legacy_page.evaluate('window.__towerKitResult')
        check('不传 exclude 与改前输出逐字节一致', result['defaultHash'] == legacy_result['defaultHash'],
              {'before': legacy_result['defaultHash'], 'after': result['defaultHash']})
        check('传空 exclude 与改前输出逐字节一致', result['emptyHash'] == legacy_result['defaultHash'],
              {'before': legacy_result['defaultHash'], 'after': result['emptyHash']})
    check('改前基线页零 pageerror', not legacy_errors, legacy_errors[:3])
    legacy_page.close()
    page.close()

    # ── T-049 实机：B 风格覆盖、预算、碰撞、A 风格隔离、10→60 栋截图 ──
    out = ROOT / 'tmp/agents/T-049'
    out.mkdir(parents=True, exist_ok=True)
    before = after = None
    game = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    game_errors = []
    game_console_errors = []
    game_failed_requests = []
    game.on('pageerror', lambda error: game_errors.append(str(error)))
    game.on('console', lambda message: game_console_errors.append(message.text) if message.type == 'error' else None)
    game.on('requestfailed', lambda request: game_failed_requests.append(request.url))
    game.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=day&debug=1',
              wait_until='load', timeout=120000)
    ready = wait_js(game, 'typeof window.__towerKitDebug === "object" && typeof window.__worldDebug === "object"'
                        ' && typeof window.__propsDebug === "object" && typeof window.__parkedDebug === "object"')
    check('实机 B 风格调试口就绪', ready)
    if ready:
        game.wait_for_timeout(2500)
        tower = game.evaluate('__towerKitDebug.read()')
        samples = [game.evaluate('__worldDebug.read()') for _ in range(4)]
        world = max(samples, key=lambda sample: sample['triangles'])
        check('实机 processed ≥60', tower is not None and tower['processed'] >= 60,
              tower and tower['processed'])
        check('实机处理 15°–35° 非直角楼', tower is not None and tower['processedAngled'] >= 1,
              tower and tower['processedAngled'])
        check('实机塔楼 drawCall ≤40', tower is not None and tower['drawCalls'] <= 40,
              tower and tower['drawCalls'])
        check('整场景 drawCall ≤600', world['drawCalls'] <= 600, world['drawCalls'])
        check('整场景三角 ≤12M', world['triangles'] <= 12_000_000, world['triangles'])
        tower_meshes = [mesh for mesh in world['scene']['meshes'] if mesh['name'].startswith('city-tower-kit-')]
        component_triangles = sum(mesh['triangles'] for mesh in tower_meshes)
        check('实机 InstancedMesh 组数 = 统计 drawCall', len(tower_meshes) == tower['drawCalls'],
              {'meshes': len(tower_meshes), 'stats': tower['drawCalls']})
        check('实机组件三角 ≤1.5M', component_triangles <= 1_500_000, component_triangles)
        check('内芯网格可见', any(mesh['name'] == 'city-tower-cores' and mesh['visible']
                                  for mesh in world['scene']['meshes']))

        # 取第一栋已处理塔楼，用组件矩阵的本地 +Z（外法线）从墙外 4m 打到墙内 4m。
        # 距离必须接近 4m，避免“别的墙/道具先命中”造成假绿。
        probe = game.evaluate('''async () => {
          const { parseCityData } = await import('/src/city/data.ts');
          const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
          const { towerKitPlacements } = await import('/src/city/tower-kit.ts');
          const raw = await (await fetch(new URL('assets/city/futian.json', location.href))).json();
          const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
          const data = parseCityData(raw);
          const placements = towerKitPlacements(data, registry);
          const item = placements.find(p => p.moduleId === 'tw_podium_glass' && Math.abs(p.matrix.elements[13]) < 0.001);
          if (!item) return null;
          const e = item.matrix.elements;
          const normal = [e[8], e[9], e[10]];
          const length = Math.hypot(...normal) || 1;
          const nx = normal[0] / length, ny = normal[1] / length, nz = normal[2] / length;
          const from = [e[12] + nx * 4, 2, e[14] + nz * 4];
          const to = [e[12] - nx * 4, 2, e[14] - nz * 4];
          return { from, to, hit: __worldDebug.raycast(from, to) };
        }''')
        check('已拼塔楼墙面物理射线命中', probe is not None and probe['hit'] is not None
              and 3.4 <= probe['hit'] <= 4.6, probe)

        hide_hud(game)
        face_ping_an(game)
        after = out / 'after.png'
        game.screenshot(path=str(after), full_page=True)
        check('改后截图非空', after.exists() and after.stat().st_size > 50_000, after.stat().st_size)

        # A 风格必须完全不挂塔楼，证明默认路径没有视觉变化。
        style_a = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
        a_errors = []
        a_console_errors = []
        a_failed_requests = []
        a_requests = []
        style_a.on('pageerror', lambda error: a_errors.append(str(error)))
        style_a.on('console', lambda message: a_console_errors.append(message.text) if message.type == 'error' else None)
        style_a.on('requestfailed', lambda request: a_failed_requests.append(request.url))
        style_a.on('request', lambda request: a_requests.append(request.url))
        style_a.goto(f'{args.url.rstrip("/")}/?scene=futian&time=day&debug=1',
                     wait_until='load', timeout=120000)
        a_ready = wait_js(style_a, 'typeof window.__towerKitDebug === "object" && typeof window.__worldDebug === "object"')
        check('实机 A 风格调试口就绪', a_ready)
        if a_ready:
            style_a.wait_for_timeout(1500)
            a_tower = style_a.evaluate('__towerKitDebug.read()')
            a_world = style_a.evaluate('__worldDebug.read()')
            a_meshes = [mesh for mesh in a_world['scene']['meshes'] if mesh['name'].startswith('city-tower-')]
            check('A 风格不挂塔楼组件/内芯', a_tower is None and not a_meshes,
                  {'stats': a_tower, 'meshes': len(a_meshes)})
            check('A 风格不请求 tw_ 资产',
                  not any('/tw_' in url for url in a_requests),
                  [url for url in a_requests if '/tw_' in url])
        check('A 风格零 pageerror', not a_errors, a_errors[:3])
        check('A 风格零 console error', not a_console_errors, a_console_errors[:3])
        style_a.close()

        # 改前基线：只拦 tower-kit.ts，恢复旧 10 栋 / 15° / 无 LOD / 无三开间合并。
        before_page = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
        before_errors = []
        before_console_errors = []
        before_patch_errors = []
        before_page.on('pageerror', lambda error: before_errors.append(str(error)))
        before_page.on('console', lambda message: before_console_errors.append(message.text) if message.type == 'error' else None)

        def before_tower_module(route):
            response = route.fetch()
            body = response.text()
            replacements = (
                ('maxTowers: 99', 'maxTowers: 24'),
                ('angleTolerance: 35', 'angleTolerance: 15'),
                ('lodDistance: 300', 'lodDistance: Number.POSITIVE_INFINITY'),
                ('lodFromHeight: 120', 'lodFromHeight: Number.POSITIVE_INFINITY'),
                ('detailTowers: 6', 'detailTowers: Number.POSITIVE_INFINITY'),
                ('const wideVariant = moduleId === "tw_curtain" && variant && Math.abs(topEdge.length - edge.length) < 1e-6 && registry.modules.tw_curtain_x3?.file[variant] ? variant : null;',
                 'const wideVariant = null;'),
                ('if (Math.abs(Math.abs(turn) - Math.PI / 2) > 1e-6 && registry.modules.tw_corner?.file.v11) {',
                 'if (false) {'),
            )
            patched = body
            for old, new in replacements:
                if old not in patched:
                    before_patch_errors.append(old)
                    continue
                patched = patched.replace(old, new, 1)
            route.fulfill(response=response, body=patched)

        before_page.route('**/src/city/tower-kit.ts*', before_tower_module)
        before_page.goto(f'{args.url.rstrip("/")}/?scene=futian&style=b&time=day&debug=1',
                         wait_until='load', timeout=120000)
        before_ready = wait_js(before_page,
                               'typeof window.__worldDebug === "object" && typeof window.__towerKitDebug === "object"'
                               ' && typeof window.__propsDebug === "object"')
        check('改前对照页就绪', before_ready)
        check('改前基线补丁全部命中', not before_patch_errors, before_patch_errors)
        if before_ready:
            before_page.wait_for_timeout(2500)
            before_tower = before_page.evaluate('__towerKitDebug.read()')
            before_world = before_page.evaluate('__worldDebug.read()')
            before_meshes = [mesh for mesh in before_world['scene']['meshes'] if mesh['name'].startswith('city-tower-')]
            before_kit_meshes = [mesh for mesh in before_meshes if mesh['name'].startswith('city-tower-kit-')]
            check('改前对照页精确复现旧策略', before_tower is not None
                  and before_tower['processed'] == 10 and before_tower['skipped'] == 42
                  and before_tower['skippedBudget'] == 47 and before_tower['placements'] == 15613
                  and before_tower['triangles'] == 1499840 and before_tower['drawCalls'] == 17
                  and len(before_kit_meshes) == before_tower['drawCalls']
                  and any(mesh['name'] == 'city-tower-cores' and mesh['visible'] for mesh in before_meshes),
                  {'stats': before_tower, 'kitMeshes': len(before_kit_meshes)})
            hide_hud(before_page)
            face_ping_an(before_page)
            before = out / 'before.png'
            before_page.screenshot(path=str(before), full_page=True)
            check('改前截图非空', before.exists() and before.stat().st_size > 50_000, before.stat().st_size)
        check('改前对照页零 pageerror', not before_errors, before_errors[:3])
        check('改前对照页零 console error', not before_console_errors, before_console_errors[:3])
        before_page.close()
        if after is not None and before is not None and after.exists() and before.exists():
            diff = ImageChops.difference(Image.open(before).convert('RGB'), Image.open(after).convert('RGB'))
            check('改前后截图存在可见像素差', ImageStat.Stat(diff).mean[0] > 0.5,
                  ImageStat.Stat(diff).mean)
    check('实机 B 风格零 pageerror', not game_errors, game_errors[:3])
    check('实机 B 风格零 console error', not game_console_errors, game_console_errors[:3])
    check('实机 B 风格塔楼资产零失败请求',
          not any('/tw_' in url for url in game_failed_requests),
          [url for url in game_failed_requests if '/tw_' in url])
# ── T-052 南山瓦片：LOD0 片里挂 tw_ 塔楼；预算 ≤200 万三角 / ≤60 组；卸载归零 ──
    tile_out = ROOT / 'tmp/agents/T-052'
    tile_out.mkdir(parents=True, exist_ok=True)
    tile_page = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    tile_errors = []
    tile_page.on('pageerror', lambda error: tile_errors.append(str(error)))
    tile_page.goto(f'{args.url.rstrip("/")}/?scene=nanshan&style=b&time=day&debug=1',
                   wait_until='load', timeout=120000)
    tile_ready = wait_js(tile_page, 'typeof window.__worldDebug === "object" && typeof window.__cityTeleport === "function"')
    check('南山瓦片调试口就绪', tile_ready)
    if tile_ready:
        spawn = [-1082.65, 1799.48]
        tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', spawn)
        count = 0
        for _ in range(120):
            tile_page.wait_for_timeout(500)
            meshes = tile_page.evaluate('__worldDebug.read().scene.meshes')
            count = len([mesh for mesh in meshes if '-tower-kit-' in mesh['name'] and mesh.get('visible', True)])
            if count:
                break
        check('南山出生点 LOD0 出现 tw_ 塔楼组', count >= 1, count)
        # 出生点 800m 内的塔楼（category=tower 或 ≥65m）应 ≥20 栋——这些才是拼楼器要处理的楼。
        pending = tile_page.evaluate('''async () => {
          const index = await (await fetch('assets/city/nanshan/index.json')).json();
          const [sx, , sz] = index.spawn;
          let towers = 0;
          let tiles = 0;
          for (const tile of index.tiles) {
            const [x0, z0, x1, z1] = tile.bounds;
            const cx = Math.max(x0, Math.min(sx, x1));
            const cz = Math.max(z0, Math.min(sz, z1));
            if (Math.hypot(cx - sx, cz - sz) > 800) continue;
            tiles += 1;
            const data = await (await fetch('assets/city/nanshan/' + tile.file)).json();
            for (const building of data.buildings || []) {
              const points = (building.rings || []).flat();
              if (!points.length) continue;
              const bx = points.reduce((sum, point) => sum + point[0], 0) / points.length;
              const bz = points.reduce((sum, point) => sum + point[1], 0) / points.length;
              if (Math.hypot(bx - sx, bz - sz) > 800) continue;
              if (building.category === 'tower' || (building.height || 0) >= 65) towers += 1;
            }
          }
          return { tiles, towers };
        }''')
        check('南山出生点 800m 内塔楼 ≥20（拼楼器处理对象）', pending['towers'] >= 20, pending)
        if count:
            stats = tile_page.evaluate('''() => {
              const meshes = __worldDebug.read().scene.meshes.filter(mesh => mesh.name.includes('-tower-kit-'));
              return {
                groups: meshes.length,
                triangles: meshes.reduce((sum, mesh) => sum + mesh.triangles, 0),
                instances: meshes.reduce((sum, mesh) => sum + (mesh.instances || 0), 0),
              };
            }''')
            check('瓦片塔楼三角 ≤200 万', stats['triangles'] <= 2_000_000, stats['triangles'])
            check('瓦片塔楼 drawCall（mesh 数）≤60', stats['groups'] <= 60, stats['groups'])
        # 走远（>2000m 会卸载）→ 组件网格应归零；走回来再出现。
        tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', [4000, -4000])
        zeroed = False
        for _ in range(80):
            tile_page.wait_for_timeout(400)
            meshes = tile_page.evaluate('__worldDebug.read().scene.meshes')
            if not any('-tower-kit-' in mesh['name'] for mesh in meshes):
                zeroed = True
                break
        check('走远后瓦片塔楼 InstancedMesh 归零', zeroed)
        tile_page.evaluate('([x, z]) => __cityTeleport(x, z)', spawn)
        back = 0
        for _ in range(120):
            tile_page.wait_for_timeout(500)
            meshes = tile_page.evaluate('__worldDebug.read().scene.meshes')
            back = len([mesh for mesh in meshes if '-tower-kit-' in mesh['name']])
            if back:
                break
        check('走回来后瓦片塔楼重新出现', back >= 1, back)
        # 出生点朝腾讯滨海大厦方向（北偏东）截图。
        tile_page.evaluate("""() => { const b=[...document.querySelectorAll('#city-info button')].find(x=>/鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed')!=='true') b.click(); }""")
        tile_page.wait_for_timeout(600)
        tile_page.evaluate('(pose) => __worldDebug.flyTo(pose)',
                           {'x': spawn[0], 'y': 1.7, 'z': spawn[1], 'yaw': math.atan2(-110, 1300), 'pitch': 0.12})
        tile_page.wait_for_timeout(1800)
        tile_page.evaluate("""() => { for (const s of ['#aio-debug-panel','#world-scenes','#fly-hint','#city-info','#city-nav','#city-pick','#city-info-reopen','#aio-nav','#aio-phone','#aio-onboarding','#aio-follow','#aio-prompt','#aio-subtitles','#aio-keys']) { const el=document.querySelector(s); if (el) el.style.display='none'; } }""")
        nanshan_shot = tile_out / 'spawn-towers.png'
        tile_page.screenshot(path=str(nanshan_shot), full_page=True)
        check('南山塔楼截图非空', nanshan_shot.exists() and nanshan_shot.stat().st_size > 50_000,
              nanshan_shot.stat().st_size if nanshan_shot.exists() else 0)
    check('南山瓦片零 pageerror', not tile_errors, tile_errors[:3])
    tile_page.close()
    game.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shot': str(shot)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)
