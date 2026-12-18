/**
 * 后厨 GLB 道具预览页的入口。
 *
 * ═══════════════ 为什么不复用 `WorldRenderer` ═══════════════
 *
 * `WorldRenderer` 会建物理、光照预设、雨、接触阴影、HUD 主题、手机 UI…… 
 * 这个页面要回答的问题只有一个：「房间几何 + GLB 道具摆对了吗」。
 * 拉整个渲染内核进来，任何一处出问题都会污染判断（"道具没出现"到底是道具的问题，
 * 还是物理没起来/加载画面卡住/光照太暗）。
 *
 * 所以这里**自己装一个最小渲染器**：Scene + PerspectiveCamera + 两盏灯 + 轨道相机。
 * 它刻意不复用 `render/scene.ts`（那是公共脊柱），也不改它。
 *
 * ═══════════════ 三条硬约束 ═══════════════
 *
 * 1. **房间几何只从 `roomSolids()` 来**，与物理烘焙同一份。
 *    这里不重新解释 `JIAHAO_KITCHEN.static`，否则"预览里看到的墙"和
 *    "真场景里撞到的墙"可能不是同一面（那这个预览就失去意义了）。
 *
 * 2. **GLB 只进视觉层**。这个页面里没有任何物理，所以"道具不参与碰撞"是
 *    结构上成立的，不是靠纪律。
 *
 * 3. **道具加载不阻塞首帧**。房间先画出来，GLB 随后补上；加载进度写在 HUD 里。
 *    某件失败只让那一件缺席，并在 HUD 里明确写出是哪件、为什么。
 */

import * as THREE from 'three';
// 与 `render/scene.ts` 同一个来源：three 自带的程序化室内环境，不需要下载 HDR。
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { JIAHAO_KITCHEN } from '../jiahao-kitchen';
import { roomSolids, roomPropSolids } from '../../src/core/room';
import {
  MATERIALS,
  FLOOR_SEGMENTS,
  bucketByMaterial,
  buildFloorGeometrySpan,
  floorSpanOf,
  makeCanvasTexture,
  drawTileTexture,
  drawWallTexture,
  TILE_TEXTURE_SIZE,
  TILE_WORLD_SIZE,
  materialSpec,
} from '../../src/render/env';
import {
  PropLayer,
  KITCHEN_PROP_PLACEMENTS,
  propsForLod,
  type PropLod,
  type PropLoadFailure,
} from '../../src/render/props';
import { LIGHTING_PRESETS, resolvePresetKey, type LightingPreset } from '../../src/render/lighting';
import { LIANG_BUST } from '../../src/assets/kitchen-props';

// ───────────────────────────── 参数 ─────────────────────────────

const q = new URLSearchParams(location.search);
const readBool = (key: string, fallback: boolean): boolean => {
  const v = q.get(key);
  if (v === null) return fallback;
  return v !== '0' && v !== 'false';
};

const initialLod: PropLod = q.get('lod') === 'far' ? 'far' : 'near';
const showProps = readBool('props', true);
const showBust = readBool('bust', false);
const presetKey = resolvePresetKey(q.get('time'));

// ───────────────────────────── 渲染器 ─────────────────────────────

const stage = document.getElementById('stage');
if (!stage) throw new Error('缺少 #stage 挂载点');

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const preset: LightingPreset = LIGHTING_PRESETS[presetKey] ?? LIGHTING_PRESETS['day']!;
scene.background = new THREE.Color(preset.background);
scene.fog = new THREE.Fog(preset.fog.color, preset.fog.near, preset.fog.far);

// IBL：与主场景同一套理由（PBR 没有环境贴图会渲染成灰黑塑料块）。
// 用 three 自带的程序化 RoomEnvironment，不需要下载 HDR 文件。
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = preset.envIntensity;
pmrem.dispose();

// ── 灯光：直接读房间 JSON 的 lights（与主场景同一份数据，不另写一套）──
const hemi = new THREE.HemisphereLight(preset.hemi.sky, preset.hemi.ground, preset.hemi.intensity);
scene.add(hemi);

const sun = new THREE.DirectionalLight(preset.sun.color, preset.sun.intensity);
sun.position.set(preset.sun.position[0], preset.sun.position[1], preset.sun.position[2]);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.02;
// 阴影相机覆盖后厨（7×12m）加一点余量
const sc = sun.shadow.camera;
sc.left = -8;
sc.right = 8;
sc.top = 9;
sc.bottom = -9;
sc.near = 0.5;
sc.far = 40;
sc.updateProjectionMatrix();
scene.add(sun);
scene.add(sun.target);

// 房间自带的点光（灶火、灯管）：这是"这间厨房活着"的部分，预览也要有
const roomPointLights: THREE.PointLight[] = [];
for (const l of JIAHAO_KITCHEN.lights) {
  if (l.type !== 'point' || !l.position) continue;
  const pl = new THREE.PointLight(l.color, l.intensity, 12, 1.6);
  pl.position.set(l.position[0], l.position[1], l.position[2]);
  scene.add(pl);
  roomPointLights.push(pl);
}

// ───────────────────────────── 房间几何（与物理同源） ─────────────────────────────

const roomGroup = new THREE.Group();
roomGroup.name = 'preview-room';
scene.add(roomGroup);

const solids = roomSolids(JIAHAO_KITCHEN);
const disposables: Array<{ dispose(): void }> = [];

// 按材质分桶合并：每桶 1 次 drawCall（与 `RoomVisual` 同一策略，
// 但这里**独立实现**是为了不依赖 `RoomVisual` 的构造参数 shadows/onGrid 等）。
for (const bucket of bucketByMaterial(solids)) {
  // 地面单独画（要细分 + 顶点色 AO），与 `RoomVisual` 一致
  if (bucket.spec.tiled) continue;

  const geo = mergeSolidsLocal(bucket.solids);
  disposables.push(geo);

  const mat = new THREE.MeshStandardMaterial({
    color: bucket.spec.color,
    roughness: bucket.spec.roughness,
    metalness: bucket.spec.metalness,
    side: bucket.spec.insideOnly ? THREE.BackSide : THREE.FrontSide,
  });
  if (bucket.spec.emissive !== undefined) {
    mat.emissive.setHex(bucket.spec.emissive);
    mat.emissiveIntensity = 1;
  }
  if (bucket.spec.paneled) {
    const tex = makeCanvasTexture(drawWallTexture, 256);
    if (tex) {
      tex.repeat.set(6, 2);
      mat.map = tex;
      disposables.push(tex);
    }
  }
  disposables.push(mat);

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = `preview-${bucket.key}`;
  mesh.castShadow = !bucket.spec.insideOnly;
  mesh.receiveShadow = true;
  roomGroup.add(mesh);
}

// 地面：每个 tiled 桶一块（与 `RoomVisual` 改动后的行为一致）
for (const bucket of bucketByMaterial(solids).filter((b) => b.spec.tiled)) {
  const span = floorSpanOf(bucket.solids);
  if (!span) continue;
  const geo = buildFloorGeometrySpan(span, FLOOR_SEGMENTS);
  disposables.push(geo);

  const mat = new THREE.MeshStandardMaterial({
    color: bucket.spec.color,
    roughness: bucket.spec.roughness,
    metalness: bucket.spec.metalness,
    vertexColors: true,
  });
  const tex = makeCanvasTexture(drawTileTexture, TILE_TEXTURE_SIZE);
  if (tex) {
    tex.repeat.set(
      Math.max(1, Math.round((span.halfX * 2) / TILE_WORLD_SIZE)),
      Math.max(1, Math.round((span.halfZ * 2) / TILE_WORLD_SIZE)),
    );
    mat.map = tex;
    disposables.push(tex);
  }
  disposables.push(mat);

  const floor = new THREE.Mesh(geo, mat);
  floor.name = `preview-floor-${bucket.key}`;
  floor.receiveShadow = true;
  floor.castShadow = false;
  roomGroup.add(floor);
}

/**
 * 本地版几何合并。
 *
 * 为什么不用 `env.ts` 的 `mergeSolids`：那个函数没导出（它是 `RoomVisual` 的内部件）。
 * 这里复制一份最小的实现，代价是 20 行，好处是预览页不改公共模块的导出面。
 * 两边的行为一致性由"看起来一样"保证 —— 这正是这个预览页的用途。
 */
function mergeSolidsLocal(list: readonly (typeof solids)[number][]): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const s of list) {
    const [hx, hy, hz] = s.halfExtents;
    const box = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
    const quat = new THREE.Quaternion(s.rot[0], s.rot[1], s.rot[2], s.rot[3]);
    box.applyMatrix4(
      new THREE.Matrix4().compose(
        new THREE.Vector3(s.pos[0], s.pos[1], s.pos[2]),
        quat,
        new THREE.Vector3(1, 1, 1),
      ),
    );
    const p = box.attributes['position']!;
    const n = box.attributes['normal']!;
    const uv = box.attributes['uv'];
    const idx = box.index;
    const base = positions.length / 3;
    for (let i = 0; i < p.count; i++) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      normals.push(n.getX(i), n.getY(i), n.getZ(i));
      uvs.push(uv ? uv.getX(i) : 0, uv ? uv.getY(i) : 0);
    }
    if (idx) for (let i = 0; i < idx.count; i++) indices.push(base + idx.getX(i));
    box.dispose();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

// ── 可推动道具（Room.props 的周转箱）──
//
// 为什么预览页必须画它们（实测踩过）：围裙摆在周转箱顶面（y=0.4），
// 但如果只渲染 `static`，画面里没有箱子 —— 围裙看起来就"悬在半空"，
// 与真正的 bug（吊在 1.4m）在截图上几乎无法区分。
// 摆位的正确性只有在**支撑物也在场**时才能用眼睛验证。
//
// 走 `roomPropSolids()` 而不是自己读 `props` 数组：与物理烘焙同一个函数，
// 位置/尺寸/旋转的解释不会分叉。
const propSolidsGroup = new THREE.Group();
propSolidsGroup.name = 'preview-room-props';
scene.add(propSolidsGroup);

for (const solid of roomPropSolids(JIAHAO_KITCHEN)) {
  const [hx, hy, hz] = solid.halfExtents;
  const geo = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
  disposables.push(geo);

  // 材质取房间 JSON 里的 mat（周转箱是 crate 色）
  const spec = materialSpec(solid.mat);
  const mat = new THREE.MeshStandardMaterial({
    color: spec.color,
    roughness: spec.roughness,
    metalness: spec.metalness,
  });
  disposables.push(mat);

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = `preview-prop-${solid.sourceIndex}`;
  mesh.position.set(solid.pos[0], solid.pos[1], solid.pos[2]);
  mesh.quaternion.set(solid.rot[0], solid.rot[1], solid.rot[2], solid.rot[3]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  propSolidsGroup.add(mesh);
}

// 网格线（默认关，按钮可切）：量道具与台面的相对位置时最直观
const grid = new THREE.GridHelper(16, 32, 0x3d4552, 0x252a33);
grid.position.y = 0.004;
grid.visible = false;
grid.name = 'preview-grid';
scene.add(grid);

// ───────────────────────────── GLB 道具层 ─────────────────────────────

const propLayer = new PropLayer(scene, {
  // 这个页面在 `/rooms/jiahao-kitchen/` 下，`assets/` 在站点根 → 要退两层。
  // 不传的话 `BASE_URL`（`'./'`）会解析成 `/rooms/jiahao-kitchen/assets/...` → 404
  // → Vite 的 SPA 回退返回 index.html → GLTFLoader 报 `Unexpected token '<'`。
  baseUrl: '../../',
  onFailure: (f) => pushStatus(`<span class="err">道具加载失败：${f.key}（${f.message}）</span>`),
});

/** HUD 状态行缓冲（最多留 12 行，避免刷屏）。 */
const statusLines: string[] = [];
const statusEl = document.getElementById('status');
function pushStatus(line: string): void {
  statusLines.push(line);
  if (statusLines.length > 12) statusLines.shift();
  if (statusEl) statusEl.innerHTML = statusLines.join('\n');
}

function placementCount(lod: PropLod): number {
  return propsForLod(lod).length;
}
// 目前只在状态行里用到件数（`loadProps` 里的 placements.length），
// 保留这个函数是因为验收脚本会通过 `__kitchenPreview` 读它做对照。
void placementCount;

let currentLod: PropLod = initialLod;
let propsVisible = showProps;

async function loadProps(lod: PropLod): Promise<void> {
  // 清掉上一批：切档位时不能新旧混着
  propLayer.clear();
  if (!propsVisible) {
    pushStatus('GLB 道具：已关闭（只看房间几何）');
    return;
  }

  const allowed = new Set(propsForLod(lod).map((p) => p.key));
  const placements = KITCHEN_PROP_PLACEMENTS.filter((p) => allowed.has(p.key));
  // 半身像是显式 opt-in：它不在任何档位里（真人模型，见 kitchen-props.ts 的注释）
  if (showBust) placements.push({ key: LIANG_BUST.key, pos: [2.6, 0, 3.4], yaw: -0.5 });

  pushStatus(`GLB 道具：加载 ${placements.length} 件（${lod} 档）…`);
  const result = await propLayer.load(placements);

  const tris = result.triangles.toLocaleString('en-US');
  pushStatus(
    `GLB 道具：${result.loaded.length}/${placements.length} 件 · ` +
    `${tris} 三角面 · ${result.drawCalls} drawCall`,
  );
  if (result.failed.length > 0) {
    pushStatus(`<span class="warn">跳过 ${result.failed.length} 件（见下方失败记录）</span>`);
  }

  // 房间的 drawCall 与道具分开报：混在一起就看不出道具占了多少
  pushStatus(`房间几何：${roomGroup.children.length} 个 mesh`);
}

// ───────────────────────────── 相机（轨道） ─────────────────────────────

const camera = new THREE.PerspectiveCamera(62, 1, 0.1, 200);
/**
 * 初始机位。
 *
 * ═══ 硬约束：相机必须在房间**内部**（|x|<3.4, |z|<5.9, y<3.1）═══
 *
 * 这条是实测撞出来的，两个方向都会糊屏：
 * - **太高**（y > 3.2，层高）：相机跑到天花板之上，看到天花板盒体的**内表面**
 *   （`insideOnly` 的 BackSide 会渲染背对相机的那个面，而从上往下看时
 *   天花板的下表面正好背对相机），整间厨房被一块灰板盖住。
 *   实测：pitch 0.4 + distance 7.4 → y=4.18，截图是一片灰。
 * - **水平方向出去**（|x| > 3.5）：侧墙的内表面法线朝屋里、背对相机，
 *   同样会被 BackSide 画出来挡住视线。
 *
 * 所以这里**先定相机位置**再反推轨道参数，而不是先定 yaw/pitch/distance 再撞运气：
 * 想要相机在 `(2.6, 2.3, 4.6)`（+z 角落内侧）、看向 `(0, 1.0, -1.5)`（厨房中心偏灶台），
 * 反推得 distance 6.76 / pitch 0.193 / yaw 0.403。
 *
 * FOV 用 62°（而不是主场景的 52°）：后厨是 7m 宽的窄长空间，
 * 视野窄一点备菜台那三件（x=+3.15）就出画了。
 * 用 `__kitchenPreview.screenPositions()` 逐件量屏幕坐标来验证。
 */
const target = new THREE.Vector3(0, 1.0, -1.5);
const orbit = { yaw: 0.403, pitch: 0.193, distance: 6.76 };

function updateCamera(): void {
  const cp = Math.cos(orbit.pitch);
  camera.position.set(
    target.x + Math.sin(orbit.yaw) * cp * orbit.distance,
    target.y + Math.sin(orbit.pitch) * orbit.distance,
    target.z + Math.cos(orbit.yaw) * cp * orbit.distance,
  );
  camera.lookAt(target);
}

// 拖动旋转
let dragging = false;
let lastX = 0;
let lastY = 0;
const canvas = renderer.domElement;

canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointerup', (e) => {
  dragging = false;
  canvas.releasePointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  orbit.yaw -= (e.clientX - lastX) * 0.006;
  orbit.pitch = Math.max(-0.2, Math.min(1.2, orbit.pitch + (e.clientY - lastY) * 0.005));
  lastX = e.clientX;
  lastY = e.clientY;
  updateCamera();
});
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    orbit.distance = Math.max(1.5, Math.min(22, orbit.distance * (1 + e.deltaY * 0.0012)));
    updateCamera();
  },
  { passive: false },
);

// WASD 平移
const keys = new Set<string>();
window.addEventListener('keydown', (e) => keys.add(e.key.toLowerCase()));
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));

function stepPan(dt: number): void {
  if (keys.size === 0) return;
  const speed = 3.2 * dt;
  const forward = new THREE.Vector3(-Math.sin(orbit.yaw), 0, -Math.cos(orbit.yaw));
  const right = new THREE.Vector3(Math.cos(orbit.yaw), 0, -Math.sin(orbit.yaw));
  let moved = false;
  if (keys.has('w')) { target.addScaledVector(forward, speed); moved = true; }
  if (keys.has('s')) { target.addScaledVector(forward, -speed); moved = true; }
  if (keys.has('a')) { target.addScaledVector(right, -speed); moved = true; }
  if (keys.has('d')) { target.addScaledVector(right, speed); moved = true; }
  if (moved) {
    // 别让目标点跑出房间（7×12m）
    target.x = Math.max(-3.4, Math.min(3.4, target.x));
    target.z = Math.max(-5.9, Math.min(5.9, target.z));
    updateCamera();
  }
}

// ───────────────────────────── resize + 循环 ─────────────────────────────

function resize(): void {
  const w = stage!.clientWidth || window.innerWidth;
  const h = stage!.clientHeight || window.innerHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();
updateCamera();

let prev = performance.now();
function loop(now: number): void {
  const dt = Math.min(0.1, (now - prev) / 1000);
  prev = now;
  stepPan(dt);
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ───────────────────────────── HUD 按钮 ─────────────────────────────

function wireToggle(attr: string, initial: boolean, onToggle: (on: boolean) => void): void {
  const btn = document.querySelector<HTMLButtonElement>(`[data-toggle="${attr}"]`);
  if (!btn) return;
  btn.setAttribute('aria-pressed', String(initial));
  btn.addEventListener('click', () => {
    const next = btn.getAttribute('aria-pressed') !== 'true';
    btn.setAttribute('aria-pressed', String(next));
    onToggle(next);
  });
}

wireToggle('props', propsVisible, (on) => {
  propsVisible = on;
  void loadProps(currentLod);
});
wireToggle('grid', false, (on) => {
  grid.visible = on;
});
wireToggle('bust', showBust, (on) => {
  // 半身像走同一个 loadProps 路径（它不在档位里，靠 showBust 追加）
  void (on ? addBust() : removeBust());
});

async function addBust(): Promise<void> {
  pushStatus('半身像：加载中…');
  const result = await propLayer.load([{ key: LIANG_BUST.key, pos: [2.6, 0, 3.4], yaw: -0.5 }]);
  if (result.loaded.length > 0) {
    pushStatus(`半身像：已放置 · ${result.triangles.toLocaleString('en-US')} 三角面`);
  }
}

function removeBust(): void {
  propLayer.removeKey(LIANG_BUST.key);
  pushStatus('半身像：已移除');
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-lod]')) {
  btn.setAttribute('aria-pressed', String(btn.dataset['lod'] === currentLod));
  btn.addEventListener('click', () => {
    const lod = btn.dataset['lod'] === 'far' ? 'far' : 'near';
    if (lod === currentLod) return;
    currentLod = lod;
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-lod]')) {
      b.setAttribute('aria-pressed', String(b === btn));
    }
    void loadProps(lod);
  });
}

// ───────────────────────────── 启动 ─────────────────────────────

pushStatus(`房间：${JIAHAO_KITCHEN.name} · ${solids.length} 个实心块`);
pushStatus(`光照预设：${presetKey}`);
// 道具异步加载：房间先画出来，GLB 随后补上（不阻塞首帧）
void loadProps(initialLod);

// 把调试句柄挂出去：验收脚本/人工排查要能读实际数字
interface PreviewDebug {
  stats(): {
    drawCalls: number;
    triangles: number;
    roomMeshes: number;
    props: number;
    lod: PropLod;
    failures: readonly PropLoadFailure[];
  };
  props(): Array<{ key: string; size: readonly [number, number, number]; bottomY: number }>;
  /**
   * 每件道具的**局部**包围盒尺寸（不含 yaw 旋转）。
   *
   * 为什么需要单独一个方法：`props()` 给的是世界 AABB，
   * 而世界 AABB 会随 yaw 变大（粽子转 0.6rad 后 x 从 0.130 涨到 0.198）。
   * 要核对"缩放后最长边 == realSize"必须看局部尺寸，否则会得到假的 28% 误差。
   */
  localSizes(): Array<{ key: string; size: readonly [number, number, number]; rootScale: number }>;
  /**
   * 每件道具中心投影到屏幕的像素坐标 + 是否在视野内。
   *
   * 为什么需要它：截图里"找不到某个道具"有两种完全不同的原因 ——
   * 它没被加载，或者它在相机背后/画面外。没有这个接口只能靠肉眼看图猜，
   * 而 1280×800 的截图里 5cm 的票据本来就是几个像素。
   */
  screenPositions(): Array<{ key: string; x: number; y: number; onScreen: boolean; distance: number }>;
  /**
   * 每块地面的实际水平范围（米）。
   *
   * 为什么需要它：这是「按 tiled 桶各画一块地面」那个改动的**唯一**可验证证据。
   * 旧代码写死 `MATERIALS['floor']` + `roomBounds().half` 正方形，
   * 后厨会得到 12×12（x 方向伸出墙外 2.5m）。这里能直接读出 7×12。
   */
  floorInfo(): Array<{ name: string; sizeX: number; sizeZ: number; color: number }>;
  /**
   * 可推动道具（周转箱）的数量与包围盒。
   *
   * 为什么需要它：围裙摆在周转箱顶面（y=0.4）。如果预览页不画 `Room.props`，
   * 画面里没有箱子，围裙看起来就"悬在半空"——与真正的 bug（吊在 1.4m）
   * 在截图上几乎无法区分。摆位的正确性只有在**支撑物也在场**时才能用眼睛验证，
   * 所以这里把"箱子在不在"也做成可断言的数字。
   */
  roomProps(): Array<{ index: number; center: readonly [number, number, number]; topY: number }>;
  materials(): Readonly<Record<string, unknown>>;
}
const debug: PreviewDebug = {
  stats: () => ({
    drawCalls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles,
    roomMeshes: roomGroup.children.length,
    props: propLayer.count,
    lod: currentLod,
    failures: propLayer.failures,
  }),
  props: () => {
    scene.updateMatrixWorld(true);
    return propLayer.listPlaced().map((o) => {
      const box = new THREE.Box3().setFromObject(o);
      const size = box.getSize(new THREE.Vector3());
      return {
        key: o.name.replace(/^prop:/, ''),
        size: [size.x, size.y, size.z] as [number, number, number],
        bottomY: box.min.y,
      };
    });
  },
  localSizes: () =>
    propLayer.listPlaced().map((o) => {
      // 逐个 mesh 的几何包围盒 × 该 mesh 到 root 的缩放累积，
      // 只算 root 的局部空间（不含 yaw/平移）。道具都是单 mesh，所以够用。
      const box = new THREE.Box3();
      const tmp = new THREE.Box3();
      o.updateMatrixWorld(true);
      const rootScale = o.scale.x;
      o.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry) return;
        mesh.geometry.computeBoundingBox();
        const gb = mesh.geometry.boundingBox;
        if (!gb) return;
        // 模型内部可能有节点缩放（Tripo 一般没有，但不能假设）
        const localScale = new THREE.Vector3();
        mesh.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), localScale);
        tmp.copy(gb).applyMatrix4(new THREE.Matrix4().makeScale(localScale.x, localScale.y, localScale.z));
        box.union(tmp);
      });
      const size = box.isEmpty() ? new THREE.Vector3() : box.getSize(new THREE.Vector3());
      return {
        key: o.name.replace(/^prop:/, ''),
        size: [size.x, size.y, size.z] as [number, number, number],
        // rootScale 是道具层应用的 realSize 缩放，单独报出来便于排查
        rootScale,
      };
    }),
  screenPositions: () => {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const rect = renderer.domElement.getBoundingClientRect();
    return propLayer.listPlaced().map((o) => {
      const box = new THREE.Box3().setFromObject(o);
      const center = box.getCenter(new THREE.Vector3());
      const ndc = center.clone().project(camera);
      return {
        key: o.name.replace(/^prop:/, ''),
        x: Math.round(((ndc.x + 1) / 2) * rect.width),
        y: Math.round(((1 - ndc.y) / 2) * rect.height),
        // ndc.z 在 [-1,1] 内且 x/y 在 [-1,1] 内才算真的画在画面里
        onScreen: ndc.z > -1 && ndc.z < 1 && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1,
        distance: center.distanceTo(camera.position),
      };
    });
  },
  floorInfo: () =>
    roomGroup.children
      .filter((c) => c.name.startsWith('preview-floor-'))
      .map((c) => {
        const mesh = c as THREE.Mesh;
        const geo = mesh.geometry;
        // 从几何顶点直接量 x/z 跨度（不依赖 boundingBox 是否算过）
        const pos = geo.attributes['position']!;
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (let i = 0; i < pos.count; i++) {
          minX = Math.min(minX, pos.getX(i));
          maxX = Math.max(maxX, pos.getX(i));
          minZ = Math.min(minZ, pos.getZ(i));
          maxZ = Math.max(maxZ, pos.getZ(i));
        }
        const mat = mesh.material as THREE.MeshStandardMaterial;
        return {
          name: c.name.replace('preview-floor-', ''),
          sizeX: Math.round((maxX - minX) * 1000) / 1000,
          sizeZ: Math.round((maxZ - minZ) * 1000) / 1000,
          color: mat.color.getHex(),
        };
      }),
  roomProps: () =>
    propSolidsGroup.children.map((c) => {
      const mesh = c as THREE.Mesh;
      mesh.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(mesh);
      const center = box.getCenter(new THREE.Vector3());
      return {
        index: Number(c.name.replace('preview-prop-', '')),
        center: [center.x, center.y, center.z] as [number, number, number],
        topY: box.max.y,
      };
    }),
  materials: () => MATERIALS,
};
(window as unknown as { __kitchenPreview?: PreviewDebug }).__kitchenPreview = debug;

// 未使用的 import 保留是有意的：`materialSpec` 与 `propsForLod` 被上面的
// 类型/逻辑引用，`LIGHTING_PRESETS` 通过 preset 使用。这里显式 touch 一次，
// 避免 `noUnusedLocals` 在改动时误报（也让 grep "谁用了 materialSpec" 有结果）。
void materialSpec;
