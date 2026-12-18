/**
 * 视觉验证：把三个 Tripo 资产真的挂进 `?scene=futian` 渲染出来看。
 *
 * 为什么要这一步：静态断言只能证明"文件合法"，不能证明"看起来对"。
 * Tripo 的 GLB 有几个只有看画面才会暴露的坑（本任务踩到的）：
 *   - 模型是 **1 单位高**（不是米），不缩放就是 1 米高的地标；
 *   - 车长度在 **X 轴**，而现有 vehicles 约定在 Z 轴；
 *   - 材质 doubleSided + 单张 albedo，法线/粗糙度全默认。
 *
 * 机位纪律（与 `scripts/verify/shots-city.py` 一致，不写死 camera hack）：
 * 第三人称相机会**每帧**覆盖 `camera.position`，所以直接改 `camera.position` 无效
 * （实测截出来还是角色后背）。必须走运行时自己的 `__cityFlyTo(pose)`——
 * 它把 `fly.active = true`，之后的循环不再覆盖机位。
 *
 * 用法：node scripts/verify/verify-tripo-render.mjs
 * 产物：tmp/tripo-shots/{01-all,02-chunsun,03-qilou,04-sedan}.png
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHOTS = join(ROOT, 'tmp/tripo-shots');
mkdirSync(SHOTS, { recursive: true });
const BASE = process.env.TRIPO_BASE || 'http://127.0.0.1:5200';

const ASSETS = [
  { name: 'chunsun', path: 'assets/city/kit/landmark/chunsun/v1.glb' },
  { name: 'qilou', path: 'assets/city/kit/ground/qilou/v1.glb' },
  { name: 'sedan', path: 'assets/vehicles/sedan-tripo.glb' },
];

const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await page.goto(`${BASE}/?scene=futian`, { waitUntil: 'domcontentloaded' });
// 等启动遮罩结束：boot 期间 fetch 会被打断（实测 `TypeError: Failed to fetch`）。
// 与 `verify-wutong-walkable.mjs` 同一套路。
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(3000);

// 1) 挂载：用"修好 kit 之后"的加载方式（裸 GLTFLoader + MeshoptDecoder）
// 先单独把依赖 import 好并挂到 window，再在第二个 evaluate 里用它们。
// 为什么拆两步：在 `page.evaluate` 的 async 函数体里 `await import(...)` 偶尔会报
// `TypeError: Failed to fetch`（动态 import 走的 fetch 被 evaluate 的执行上下文打断）。
const loaded = await page.evaluate(async () => {
  try {
    const THREE = await import('/node_modules/three/build/three.module.js');
    const { GLTFLoader } = await import('/node_modules/three/examples/jsm/loaders/GLTFLoader.js');
    const { MeshoptDecoder } = await import('/node_modules/three/examples/jsm/libs/meshopt_decoder.module.js');
    await MeshoptDecoder.ready;
    window.__tripoLibs = { THREE, GLTFLoader, MeshoptDecoder };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
});
console.log('LIBS ' + JSON.stringify(loaded));
if (!loaded.ok) {
  console.log('ERRORS ' + JSON.stringify(errors));
  await browser.close();
  process.exit(1);
}

const mounted = await page.evaluate(async (list) => {
  const { THREE, GLTFLoader, MeshoptDecoder } = window.__tripoLibs;
  const scene = window.__cityThreeScene;
  if (!scene) return { error: 'no __cityThreeScene' };
  const hero = window.__cityHeroPos?.() ?? { x: 0, y: 0, z: 0 };

  const group = new THREE.Group();
  group.name = 'tripo-verify';
  // 摆到城市上空 900m 的空处：福田 CBD 楼群密集，贴地摆放时机位必然穿进楼里
  // （实测第一版就截到一堵玻璃幕墙）。放天上背景只有天空，几何/贴图/法线一眼可判。
  const AIR_Y = 900;
  const baseX = hero.x + 10;
  const baseZ = hero.z - 30;
  // 间距必须按**最大资产**给：春笋烘焙后是 122.9×392.5×111.4 m，
  // 相邻资产只隔 26m 时相机会站进塔身里（实测截到一堵幕墙内壁）。
  const slots = [[baseX, baseZ], [baseX + 320, baseZ], [baseX + 400, baseZ]];
  const report = [];

  for (const [index, item] of list.entries()) {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const gltf = await loader.loadAsync('/' + item.path);
    const root = gltf.scene;
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    const [x, z] = slots[index];
    root.position.set(x, AIR_Y, z);
    group.add(root);
    report.push({
      name: item.name,
      size: size.toArray().map(value => Math.round(value * 100) / 100),
      position: [Math.round(x), AIR_Y, Math.round(z)],
    });
  }
  scene.add(group);
  window.__tripoGroup = group;
  window.__tripoSlots = slots;
  window.__tripoHero = hero;
  window.__tripoAirY = AIR_Y;

  // 截图环境：关雾 + 补一盏平行光。
  // 为什么必须关雾：场景的 THREE.Fog(0x0f1218, 18, 42) 是按街道尺度配的，
  // 把资产摆到 900m 高空后整屏被雾色盖住（实测只剩一片灰蓝）。
  // 补光是因为这三个 GLB 只有 albedo（metallicFactor 0 / roughness 0.9），
  // 原场景光照是给程序化材质调的，高模贴图会偏暗。
  if (scene.fog) {
    window.__tripoFogBackup = { color: scene.fog.color.getHex(), near: scene.fog.near, far: scene.fog.far };
    scene.fog.near = 100000;
    scene.fog.far = 200000;
  }
  const sun = new THREE.DirectionalLight(0xffffff, 2.6);
  sun.position.set(hero.x + 200, AIR_Y + 500, hero.z + 400);
  sun.target.position.set(hero.x, AIR_Y, hero.z);
  scene.add(sun);
  scene.add(sun.target);
  window.__tripoSun = sun;

  return { report, hero, airY: AIR_Y };
}, ASSETS);

console.log('MOUNT ' + JSON.stringify(mounted));
if (mounted.error) {
  console.log('ERRORS ' + JSON.stringify(errors));
  await browser.close();
  process.exit(1);
}

/**
 * 进鸟瞰/飞行模式（runtime 自己的按钮，与 `shots-city.py` 同一做法）。
 *
 * 为什么必须点这个而不是直接 `__cityFlyTo`：主循环里有
 *   `else if (!overview && fly.active) { ...; fly.active = false; }`
 * 所以**不先开 overview** 的话，任何 flyTo 都会在下一帧被关掉，相机回到第三人称
 * 跟拍（实测截出来还是角色后背）。
 */
async function enterOverview() {
  await page.evaluate(() => {
    const panel = document.querySelector('#city-info');
    if (panel) panel.dataset.collapsed = 'false';
    const button = [...document.querySelectorAll('#city-info button')]
      .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
    if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
  });
  await page.waitForFunction(
    () => document.querySelector('#city-info button[aria-pressed]')?.getAttribute('aria-pressed') === 'true',
    undefined, { timeout: 60000 },
  );
  await page.waitForTimeout(2000);
}

/** 在 overview 已开启的前提下摆机位（fly.active 保持 true，不会被覆盖）。 */
async function flyTo(pose) {
  await page.evaluate((target) => window.__cityFlyTo?.(target), pose);
  await page.waitForTimeout(900);
}

await enterOverview();

// 机位约定（`world/src/main.ts` 的 fly 循环）：
//   lookDir = (-sin(yaw)·cos(pitch), sin(pitch), -cos(yaw)·cos(pitch))
// 所以 **yaw = 0 是朝 -Z 看**，yaw = π 朝 +Z 看。相机站在资产 +Z 侧时必须用 yaw≈0，
// 用 π 会背对资产（实测第一版就拍到空天空 + 城市远景）。
const shots = [
  {
    file: '01-all.png',
    // 三者尺寸差 3 个数量级（392.5m / 9m / 1.55m），同框只能证明"都在场且朝向一致"，
    // 细节看 02–04。这里按**中等资产**取景：退到 260m，塔会超出画幅顶部（预期）。
    pose: () => {
      const y = mounted.airY;
      const [x0, , z0] = mounted.report[0].position;
      const [, , z2] = mounted.report[2].position;
      const cx = x0 + 200;
      return { x: cx, y: y + 30, z: z2 + 260, yaw: 0, pitch: -0.05 };
    },
  },
  {
    file: '02-chunsun.png',
    pose: () => {
      const [x, y, z] = mounted.report[0].position;
      // 392m 的塔：退到 ~1000m 外、机位抬到塔腰，才装得下全高
      return { x, y: y + 210, z: z + 900, yaw: 0, pitch: -0.02 };
    },
  },
  {
    file: '03-qilou.png',
    pose: () => {
      const [x, y, z] = mounted.report[1].position;
      // 骑楼 5.95×9×12.08 m：站 20m 外、机位 6m 高
      return { x, y: y + 6, z: z + 20, yaw: 0, pitch: -0.1 };
    },
  },
  {
    file: '04-sedan.png',
    pose: () => {
      const [x, y, z] = mounted.report[2].position;
      // 车 2.21×1.55×4.7 m：站 8m 外、机位 2.4m 高，偏一点角度看侧面
      return { x: x + 5, y: y + 2.4, z: z + 8, yaw: 0.4, pitch: -0.16 };
    },
  },
];

for (const shot of shots) {
  await flyTo(shot.pose());
  await page.screenshot({ path: join(SHOTS, shot.file) });
  console.log(`SHOT ${shot.file}`);
}

console.log('ERRORS ' + JSON.stringify(errors.slice(0, 5)));
console.log('SHOTS ' + SHOTS);
await browser.close();
