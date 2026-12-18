# -*- coding: utf-8 -*-
"""T-108 车辆第二批验收：12m 公交（bus）+ 第二款私家 SUV（sedan2）的停车 LOD。

独立预览页（不落 HTML/TS、不改 runtime），在浏览器里用**真实消费路径**验证：
  1. 临时拦截 `/__vehicles2_preview__` 注入预览页，模块直接从 dev server 取
     `/src/vehicles/parked.ts`（就是停车层本身）与 `/assets/vehicles/parked-*.glb`；
  2. **车轮落地**：按顶点×世界矩阵算精确包围盒（不用 `Box3.setFromObject`，
     它对旋转圆柱是保守放大，正是 T-108 前三次误判的同一个坑），断言
     `minY ≈ 0`、且**最低的件是轮胎**（不是车壳被下移到地）；
  3. 三角数与 registry 对齐、车长合理（公交 12m 级、SUV 4.8m）；
  4. `buildParkedLayer` 打开 `mix.bus / mix.sedan2`：占比 ±5%、drawCall = 各车型材质数之和、
     两次同 seed 逐实例矩阵一致、默认 `PARKED_MIX` 下 1000 个点位**不出现**新车型（不回退既有画面）；
  5. 着色：SUV 车漆吃实例色（instanceColor 非空），公交绿烘在顶点色里（无 instanceColor）；
  6. 两张截图：俯视与街面平视（`tmp/agents/T-108/`），零 pageerror。

用法（仓库根目录；先复用 Lead 的 dev 5200，不要自己启动）：
    python scripts/verify/verify-vehicles2.py
    python scripts/verify/verify-vehicles2.py --url http://127.0.0.1:5200/ --shots tmp/agents/T-108
退出码：0 全绿 / 1 失败 / 2 dev 不可达（SKIP，不自动起服务 —— 5200 由 Lead 管）。
"""
import argparse
import json
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-108'))
args = parser.parse_args()
# 共用 dev 由 Lead 管：这里只探测，不启动/重启/换端口（RULES §6.5(6)）。
try:
    with urllib.request.urlopen(args.url, timeout=5) as response:
        response.read(1)
except (urllib.error.URLError, OSError) as error:
    print(json.dumps({'skipped': True, 'url': args.url, 'reason': f'dev 不可达: {error}'}, ensure_ascii=False))
    raise SystemExit(2)
shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)
top_shot = shots / 'vehicles2-top.png'
street_shot = shots / 'vehicles2-street.png'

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
<div id="stats">loading vehicles2…</div>
<script type="module">
import * as THREE from '/node_modules/.vite/deps/three.js';
import { GLTFLoader } from '/node_modules/.vite/deps/three_addons_loaders_GLTFLoader__js.js';
import { buildParkedLayer, PARKED_MIX, PARKED_KINDS } from '/src/vehicles/parked.ts';

const base = location.href.replace(/[^/]*$/, '');
const loader = new GLTFLoader();
const load = async file => {
  const url = new URL('assets/vehicles/' + file, base).href;
  const gltf = await loader.loadAsync(url);
  return gltf.scene;
};

// 精确顶点包围盒（旋转圆柱用几何 bbox 会被放大，必须逐顶点乘世界矩阵）。
function vertexBox(root, filter = null) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const point = new THREE.Vector3();
  root.traverse(object => {
    const mesh = object;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (filter && !filter(mesh)) return;
    const position = mesh.geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      box.expandByPoint(point);
    }
  });
  return box;
}
const round = value => Math.round(value * 10000) / 10000;
const trianglesOf = geometry => (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
const modelTriangles = root => {
  let total = 0;
  root.traverse(object => { if (object.isMesh && object.geometry) total += trianglesOf(object.geometry); });
  return total;
};
const materialsOf = root => {
  const set = new Set();
  root.traverse(object => {
    if (!object.isMesh) return;
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    if (material) set.add(material);
  });
  return set;
};

async function inspect(kind, file) {
  const model = await load(file);
  const box = vertexBox(model);
  const tire = vertexBox(model, mesh => /tire/i.test(mesh.name));
  const body = vertexBox(model, mesh => !/tire/i.test(mesh.name));
  const parts = [];
  model.traverse(object => { if (object.isMesh) parts.push(object.name); });
  return {
    kind, file,
    triangles: modelTriangles(model),
    materials: [...materialsOf(model)].map(material => material.name),
    drawSlots: materialsOf(model).size,
    minY: round(box.min.y), maxY: round(box.max.y),
    length: round(box.max.z - box.min.z), width: round(box.max.x - box.min.x),
    tireMinY: round(tire.min.y), tireMaxY: round(tire.max.y),
    bodyMinY: round(body.min.y),
    tireCount: parts.filter(name => /tire/i.test(name)).length,
  };
}

try {
  const registry = await fetch(new URL('assets/vehicles/registry.json', base)).then(r => {
    if (!r.ok) throw new Error('registry HTTP ' + r.status);
    return r.json();
  });
  const { bus, sedan2 } = registry.parkedModels ?? {};
  if (!bus || !sedan2) throw new Error('registry.parkedModels 缺 bus/sedan2');

  const [sedan, taxi, van, busModel, suvModel] = await Promise.all([
    load('parked-sedan.glb'), load('parked-taxi.glb'), load('parked-van.glb'),
    load(bus.file), load(sedan2.file),
  ]);
  const inspected = {
    bus: await inspect('bus', bus.file),
    sedan2: await inspect('sedan2', sedan2.file),
  };

  const placements = Array.from({ length: 400 }, (_, i) =>
    ({ kind: 'parked', x: i * 7, z: 3, yaw: (i % 5) * 0.3, variant: 0 }));
  const models = { sedan, taxi, van, bus: busModel, sedan2: suvModel };
  const mix = { sedan: 0.5, taxi: 0.1, van: 0.1, bus: 0.15, sedan2: 0.15 };
  const layer = buildParkedLayer(placements, models, { seed: 21, mix });
  const again = buildParkedLayer(placements, models, { seed: 21, mix });
  const matricesOf = built => built.group.children
    .map(child => Array.from(child.instanceMatrix.array).join(',')).join('|');
  const deterministic = matricesOf(layer) === matricesOf(again);

  // 默认混合：1000 个点位里不应出现新车型（画面不回退）。
  const defaultLayer = buildParkedLayer(
    Array.from({ length: 1000 }, (_, i) => ({ kind: 'parked', x: i * 7, z: 3, yaw: 0, variant: 0 })),
    models);
  const defaultKinds = Object.keys(defaultLayer.counts).sort();

  // 着色：SUV 车漆（近白）吃实例色；公交绿烘在顶点色里。
  const hasInstanceColor = (built, prefixFilter, paintOnly) => built.group.children
    .filter(child => (paintOnly ? /PAINT/i.test(child.material.name) : true))
    .filter(child => child.name.includes(prefixFilter))
    .map(child => child.instanceColor !== null);
  const suvTint = hasInstanceColor(layer, 'city-parked-sedan2', true);
  const busTint = hasInstanceColor(layer, 'city-parked-bus', false);

  const expectedDrawCalls = [...new Set([...materialsOf(sedan), ...materialsOf(taxi), ...materialsOf(van),
    ...materialsOf(busModel), ...materialsOf(suvModel)])].length;

  // ---- 预览场景：两辆公交 + 六辆 SUV，沿路缘一字排开 ----
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  document.body.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c9d8e5');
  scene.fog = new THREE.Fog('#c9d8e5', 120, 900);
  scene.add(new THREE.HemisphereLight('#eaf5ff', '#788474', 2.2));
  const sun = new THREE.DirectionalLight('#fff4df', 3.0);
  sun.position.set(-40, 70, 40);
  scene.add(sun);

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600),
    new THREE.MeshStandardMaterial({ color: '#9aa08f', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const curb = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.14, 90),
    new THREE.MeshStandardMaterial({ color: '#b9bcc0', roughness: 0.9 }));
  curb.position.set(0, 0.07, -1.35);
  scene.add(curb);

  // 预览图要同时看到两种车：两排各自只放一种，避免随机抽到一种看不清另一种。
  // 注意 `mix` 是**覆盖** `PARKED_MIX`（sedan .7/taxi .2/van .1）而不是清空，所以必须把
  // 其它车型显式写 0；只写 `{bus:1}` 会让 70% 抽到 sedan、而 models 里没有 sedan 就被跳过。
  const busRow = buildParkedLayer(
    [{ kind: 'parked', x: -6, z: -5, yaw: 0, variant: 0 },
     { kind: 'parked', x: 8, z: -5, yaw: 0, variant: 0 }],
    { bus: busModel }, { seed: 3, mix: { sedan: 0, taxi: 0, van: 0, bus: 1 } });
  const suvRow = buildParkedLayer(
    Array.from({ length: 6 }, (_, i) => ({ kind: 'parked', x: -16 + i * 5.4, z: 2, yaw: 0, variant: 0 })),
    { sedan2: suvModel }, { seed: 4, mix: { sedan: 0, taxi: 0, van: 0, sedan2: 1 } });
  for (const built of [busRow, suvRow]) built.group.children.forEach(child => scene.add(child));

  // 取景断言用真实实例矩阵（不写死坐标，摆歪了会一起被报出来）。
  const anchors = built => {
    const mesh = built.group.children[0];
    if (!mesh) return [];
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    return Array.from({ length: mesh.count }, (_, i) => {
      mesh.getMatrixAt(i, matrix);
      position.setFromMatrixPosition(matrix);
      return [position.x, position.y + 1.0, position.z];
    });
  };
  const busAnchors = anchors(busRow);
  const suvAnchors = anchors(suvRow);

  const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 4000);
  const point = new THREE.Vector3();
  window.__setCamera = mode => {
    if (mode === 'street') {
      // 3/4 前侧机位：看得到车头、车侧与轮胎贴地，不要正对一排车头（会拍成一面墙）。
      camera.position.set(24, 5.2, 23);
      camera.lookAt(-1, 1.0, -1);
    } else {
      camera.position.set(4, 34, 20);
      camera.lookAt(0, 0, -1);
    }
    camera.updateMatrixWorld(true);
    renderer.render(scene, camera);
  };
  // 截图非空 ≠ 画面里有车：把每辆车的真实实例位置投到 NDC，断言全部落在取景框内。
  window.__vehicles2Project = mode => {
    window.__setCamera(mode);
    return [...busAnchors, ...suvAnchors]
      .map(coords => point.set(...coords).project(camera).toArray().map(value => Math.round(value * 1000) / 1000));
  };
  window.__setCamera('top');
  renderer.setAnimationLoop(() => renderer.render(scene, camera));

  document.getElementById('stats').textContent =
    `T-108 车辆第二批\n公交 ${inspected.bus.triangles} 三角 · 长 ${inspected.bus.length}m · minY ${inspected.bus.minY}\n` +
    `SUV ${inspected.sedan2.triangles} 三角 · 长 ${inspected.sedan2.length}m · minY ${inspected.sedan2.minY}\n` +
    `drawCall ${layer.drawCalls} · 三角 ${layer.triangles}`;
  window.__vehicles2Result = {
    inspected,
    registry: { bus, sedan2 },
    counts: layer.counts, triangles: layer.triangles, drawCalls: layer.drawCalls,
    expectedDrawCalls, deterministic,
    defaultKinds, mixShared: mix, defaultMix: PARKED_MIX,
    suvTint, busTint, kinds: PARKED_KINDS,
    showcaseCounts: { bus: busRow.counts, sedan2: suvRow.counts },
  };
  window.__vehicles2Ready = true;
} catch (error) {
  console.error(error);
  window.__vehicles2Error = String(error && error.stack || error);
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
    page = browser.new_page(viewport={'width': 1440, 'height': 900}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('**/__vehicles2_preview__', lambda route: route.fulfill(
        status=200, content_type='text/html; charset=utf-8', body=PREVIEW))
    page.goto(f"{args.url.rstrip('/')}/__vehicles2_preview__", wait_until='domcontentloaded', timeout=90000)
    page.wait_for_function('window.__vehicles2Ready || window.__vehicles2Error', timeout=180000)
    failure = page.evaluate('window.__vehicles2Error || null')
    check('独立预览页运行（GLB 与 parked.ts 从 dev server 真加载）', failure is None, failure)
    if failure is None:
        result = page.evaluate('window.__vehicles2Result')
        inspected = result['inspected']
        registry = result['registry']

        # ---- 车轮落地（T-108 卡点）----
        for kind, label in (('bus', '公交'), ('sedan2', 'SUV')):
            model = inspected[kind]
            check(f'{label} 整车最低点贴地 minY≈0', abs(model['minY']) <= 0.002, model['minY'])
            check(f'{label} 最低的件是轮胎（不是车壳被压到地）',
                  abs(model['tireMinY']) <= 0.002 and model['bodyMinY'] > 0.25,
                  {'tireMinY': model['tireMinY'], 'bodyMinY': model['bodyMinY'],
                   'tires': model['tireCount']})
            check(f'{label} 轮胎落在[0, 2r]区间内（轮心高度≈半径，底面平贴）',
                  model['tireMaxY'] > 0.6 and model['tireMaxY'] < 1.05,
                  {'tireMinY': model['tireMinY'], 'tireMaxY': model['tireMaxY']})

        # ---- 资产与 registry 一致 ----
        check('公交三角 = registry（280）', inspected['bus']['triangles'] == registry['bus']['triangles'],
              {'glb': inspected['bus']['triangles'], 'registry': registry['bus']['triangles']})
        check('SUV 三角 = registry（268）', inspected['sedan2']['triangles'] == registry['sedan2']['triangles'],
              {'glb': inspected['sedan2']['triangles'], 'registry': registry['sedan2']['triangles']})
        check('停车 LOD 预算 ≤300 三角/辆',
              inspected['bus']['triangles'] <= 300 and inspected['sedan2']['triangles'] <= 300,
              {'bus': inspected['bus']['triangles'], 'sedan2': inspected['sedan2']['triangles']})
        check('公交车长 12m 级 / SUV 4.8m 级',
              11.5 <= inspected['bus']['length'] <= 12.8 and 4.4 <= inspected['sedan2']['length'] <= 5.2,
              {'bus': inspected['bus']['length'], 'sedan2': inspected['sedan2']['length']})
        check('registry bounds 与实测包围盒一致（0.01m 内）',
              abs(registry['bus']['bounds']['min'][2] - inspected['bus']['minY']) <= 0.01
              and abs(registry['bus']['bounds']['max'][2] - inspected['bus']['maxY']) <= 0.01
              and abs(registry['sedan2']['bounds']['min'][2] - inspected['sedan2']['minY']) <= 0.01
              and abs(registry['sedan2']['bounds']['max'][2] - inspected['sedan2']['maxY']) <= 0.01,
              {'bus': [registry['bus']['bounds']['min'][2], registry['bus']['bounds']['max'][2]],
               'glbBus': [inspected['bus']['minY'], inspected['bus']['maxY']]})

        # ---- 停车层接入语义 ----
        counts = result['counts']
        share = {kind: counts[kind] / 400 for kind in ('bus', 'sedan2')}
        check('打开 mix：公交/SUV 占比 ±5%',
              abs(share['bus'] - 0.15) <= 0.05 and abs(share['sedan2'] - 0.15) <= 0.05, share)
        check('drawCall = 各车型材质数之和（与 mesh 组数一致）',
              result['drawCalls'] == result['expectedDrawCalls'],
              {'drawCalls': result['drawCalls'], 'expected': result['expectedDrawCalls']})
        check('同 seed 两次逐实例矩阵一致', result['deterministic'])
        check('默认 PARKED_MIX 下 1000 点位不出现新车型（画面不回退）',
              result['defaultKinds'] == ['sedan', 'taxi', 'van'] and result['defaultMix']['bus'] == 0
              and result['defaultMix']['sedan2'] == 0, result['defaultKinds'])
        check('SUV 车漆吃实例色（白/银灰/深蓝/黑）', result['suvTint'] and all(result['suvTint']),
              result['suvTint'])
        check('公交绿不染实例色（顶点色烘焙）', result['busTint'] and not any(result['busTint']),
              result['busTint'])
        check('新增车型顺序稳定（sedan/taxi/van/bus/sedan2）',
              result['kinds'] == ['sedan', 'taxi', 'van', 'bus', 'sedan2'], result['kinds'])
        check('预览场景真的摆了 2 公交 + 6 SUV（单车型 mix 必须显式清零其它权重）',
              result['showcaseCounts'] == {'bus': {'bus': 2}, 'sedan2': {'sedan2': 6}},
              result['showcaseCounts'])

        # 截图前的构图断言：两张图都必须真的把「两辆公交 + SUV」框进去。
        # （只断"文件非空"会被一张全是天空的图骗过；这里用相机投影到 NDC 判取景。）
        for mode, shot, label in (('top', top_shot, '俯视'), ('street', street_shot, '街面平视')):
            ndc = page.evaluate('mode => window.__vehicles2Project(mode)', mode)
            inside = all(abs(point[0]) <= 0.95 and abs(point[1]) <= 0.95 for point in ndc)
            check(f'{label}：8 辆车全部在取景框内', inside and len(ndc) == 8, ndc)
            page.wait_for_timeout(350)
            page.screenshot(path=str(shot), full_page=True)
            check(f'{label}截图非空', shot.exists() and shot.stat().st_size > 20_000,
                  shot.stat().st_size if shot.exists() else 0)
    check('零 pageerror', not errors, errors[:3])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)