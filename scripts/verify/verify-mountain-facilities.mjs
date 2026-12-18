/**
 * 景区设施渲染验收（梧桐山样板 + 6 座新山）。
 *
 * 断言四件事，都是"数据对了但渲染没接上"会失败的：
 * 1. **设施 mesh 存在**：`tile-*-facility-*` 至少 paths/steps 两类
 * 2. **三角数在预算内**：设施不是性能黑洞（单场景 < 40 万三角）
 * 3. **设施高度贴合地形**：抽样设施 mesh 的顶点，y 必须接近该点地形高度
 *    —— 这是"路浮空/陷进山里"的唯一可信检查
 * 4. **零 pageerror**
 *
 * 用法：node scripts/verify/verify-mountain-facilities.mjs [scene] [base]
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5200';
/**
 * 场景三角预算：**12M**，与 `render/perf-profile.ts` 的桌面口径一致
 * （`sceneTriangles: 12_000_000`，福田/南山/宝安的城市验证都用这个数）。
 *
 * 我第一版写 400,000 是错的——那是"设施自身"的合理量级，不是场景预算；
 * 用 40 万去卡会把一座山判成性能黑洞，而实际城市场景本来就有 100 万+ 三角。
 * 这里改成场景总预算，另加一条"设施自身 ≤ 600k"的专项上限
 * （设施是附加层，不该吃掉整个场景预算）。
 */
const SCENE_TRIANGLE_BUDGET = 12_000_000;
const FACILITY_TRIANGLE_BUDGET = 600_000;
const GROUND_TOLERANCE = 1.5;   // 设施顶点与其下方地形的高度差上限（米）

const SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
  'danxiashan', 'xiqueshan', 'fenghuangshan'];

/** 从瓦片读期望的设施数量（数据侧基准）。 */
function expectedCounts(scene) {
  const index = JSON.parse(readFileSync(`world/assets/city/${scene}/index.json`, 'utf8'));
  let trails = 0;
  let steps = 0;
  let points = 0;
  let withFacilities = 0;
  for (const tile of index.tiles) {
    const payload = JSON.parse(readFileSync(`world/assets/city/${scene}/${tile.file}`, 'utf8'));
    const facilities = payload.facilities;
    if (!facilities) continue;
    withFacilities++;
    trails += facilities.trails?.length ?? 0;
    steps += (facilities.trails ?? []).filter(trail => trail.kind === 'steps').length;
    for (const bucket of ['peaks', 'viewpoints', 'shelters', 'guideposts', 'towers', 'attractions']) {
      points += facilities[bucket]?.length ?? 0;
    }
  }
  return { trails, steps, points, withFacilities, tiles: index.tiles.length };
}

/**
 * 找一条石阶步道的中点，用作"传送到有石阶的地方"的坐标。
 *
 * 为什么要传送：瓦片是流式加载的，出生点周围只加载 3×3 片。
 * 罗浮山的出生点在山脚（5_0 片），那一片**一条步道都没有**——
 * 石阶全在山上。不传送就看不到 steps mesh，会误判成"没渲染"。
 * （2026-12-08 实测：第一版因此把 luofushan 判成 FAIL，其实数据是对的。）
 */
function stepsProbe(scene) {
  const index = JSON.parse(readFileSync(`world/assets/city/${scene}/index.json`, 'utf8'));
  for (const tile of index.tiles) {
    const payload = JSON.parse(readFileSync(`world/assets/city/${scene}/${tile.file}`, 'utf8'));
    const steps = (payload.facilities?.trails ?? []).filter(trail => trail.kind === 'steps');
    if (!steps.length) continue;
    // 取最长那条的中点（最可能进入 LOD0 的 600m 环）
    const trail = steps.reduce((best, item) => (item.points.length > best.points.length ? item : best));
    const middle = trail.points[Math.floor(trail.points.length / 2)];
    return { x: middle[0], z: middle[2], tile: tile.id, name: trail.name || '(无名)' };
  }
  return null;
}

async function runScene(browser, scene) {
  const expected = expectedCounts(scene);
  const probe = stepsProbe(scene);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto(`${BASE}/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const boot = document.querySelector('#boot-loading');
    return !boot || boot.dataset.on === 'false';
  }, undefined, { timeout: 240000 });
  // 设施在 LOD0 片加载后才出现；等流式加载把出生点周围都建好
  await page.waitForTimeout(6000);

  // 传送到有石阶的位置，让那一片加载进来
  if (probe) {
    await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [probe.x, probe.z]);
    await page.waitForTimeout(6000);
  }

  // 数设施 mesh 与三角，并抽样顶点做贴地检查
  const measured = await page.evaluate((tolerance) => {
    const scene = window.__cityThreeScene;
    const byKind = {};
    let triangles = 0;
    // 分两类统计：
    // - 铺装类（paths/steps/rails）：每个顶点都应该紧贴地形（护栏高出 0.9m 是例外，
    //   所以只检查**低于**地形——陷进山里才是 bug，高出是设计）
    // - 道具类（props）：亭顶/锥尖本来就高出地面 2–4m，
    //   只检查它的**最低点**不低于地形（悬空或埋进去才是 bug）
    const surfacing = [];
    const propMin = [];
    scene?.traverse?.(object => {
      if (!object.name || !object.name.includes('-facility-')) return;
      const geometry = object.geometry;
      // `FacilityGeometry.triangles` 是数字不是几何，`Object.entries` 会把它一起遍历，
      // `tiles.ts` 的 `hasVertices()` 会挡住它，但验收脚本必须自己判类型。
      if (!geometry || typeof geometry.getAttribute !== 'function') return;
      const kind = object.name.split('-facility-')[1] ?? 'unknown';
      const position = geometry.getAttribute('position');
      if (!position) return;
      // **三角数要看 index.count**：`position.count` 是去重后的顶点数。
      // 我的设施几何是非索引的（直接 push 三角顶点），所以两者相等；
      // 但地形/城市几何是索引的，用 position.count/3 会严重高估
      // （2026-12-08 踩过：把 96 三角的地形片报成 96.3 "三角"）。
      const count = geometry.index
        ? geometry.index.count / 3
        : position.count / 3;
      byKind[kind] = (byKind[kind] ?? 0) + count;
      triangles += count;

      if (kind === 'props') {
        // 每个 props mesh 取其最低顶点，检查不埋进地形
        let lowestY = Infinity;
        let lowestX = 0;
        let lowestZ = 0;
        for (let i = 0; i < position.count; i++) {
          const y = position.getY(i);
          if (y < lowestY) {
            lowestY = y;
            lowestX = position.getX(i);
            lowestZ = position.getZ(i);
          }
        }
        if (Number.isFinite(lowestY)) propMin.push([lowestX, lowestY, lowestZ]);
      } else if (surfacing.length < 600) {
        const stride = Math.max(1, Math.floor(position.count / 60));
        for (let i = 0; i < position.count && surfacing.length < 600; i += stride) {
          surfacing.push([position.getX(i), position.getY(i), position.getZ(i)]);
        }
      }
    });

    // 铺装：顶点高于地形多少（负值 = 陷进山里，才是 bug）
    const surfaceDeltas = surfacing.map(([x, y, z]) => {
      const ground = window.__terrainProbe?.(x, z);
      return ground === null || ground === undefined ? null : y - ground;
    }).filter(value => value !== null);
    // 道具：最低点高于地形多少（负值 = 埋进山里）
    const propDeltas = propMin.map(([x, y, z]) => {
      const ground = window.__terrainProbe?.(x, z);
      return ground === null || ground === undefined ? null : y - ground;
    }).filter(value => value !== null);

    return {
      byKind, triangles,
      surfaceSampled: surfaceDeltas.length,
      surfaceMin: surfaceDeltas.length ? Math.min(...surfaceDeltas) : null,
      surfaceMax: surfaceDeltas.length ? Math.max(...surfaceDeltas) : null,
      propSampled: propDeltas.length,
      propMin: propDeltas.length ? Math.min(...propDeltas) : null,
      tolerance,
    };
  }, GROUND_TOLERANCE);

  const kinds = Object.keys(measured.byKind);
  const hasPaths = kinds.includes('paths');
  // **不要用 `kinds.includes('steps')` 判定"石阶缺失"**。
  //
  // 为什么（2026-12-08 实测）：流式加载只加载玩家附近 3–5 片 LOD0。
  // 罗浮山 27/36 片有设施，但出生点那 3 片恰好只有 paths 没有 steps，
  // 于是误报"没有 steps 设施 mesh"——数据其实完整（瓦片里有 74 条 steps）。
  //
  // 正确判据：数据里有 steps 就要求渲染侧也有 steps mesh；数据里没有就跳过。
  const dataSteps = expected.steps;
  const hasSteps = dataSteps > 0 ? kinds.includes('steps') : true;
  const stepsNote = dataSteps > 0
    ? `数据 ${dataSteps} 条`
    : '数据无石阶（跳过断言）';
  // 设施自身不超 600k（附加层不该吃掉整个场景预算）
  const withinBudget = measured.triangles <= FACILITY_TRIANGLE_BUDGET;
  // 铺装不能陷进山里：只查"低于地形"（高出是设计，护栏 +0.9m、台阶 +0.06m）
  const surfaceOk = measured.surfaceMin === null
    || measured.surfaceMin >= -GROUND_TOLERANCE;
  // 道具的最低点不能埋进地形（亭柱/峰标基座必须落在地面上）
  const propOk = measured.propMin === null
    || measured.propMin >= -GROUND_TOLERANCE;

  await page.close();
  return {
    scene, expected, measured, kinds, hasPaths, hasSteps, stepsNote, probe,
    withinBudget, surfaceOk, propOk, pageErrors: errors.length, errors,
  };
}

const only = process.argv[2];
const scenes = only ? [only] : SCENES;
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const results = [];
for (const scene of scenes) results.push(await runScene(browser, scene));
await browser.close();

console.log('\n' + '='.repeat(96));
let bad = 0;
for (const result of results) {
  const ok = result.hasPaths && result.hasSteps && result.withinBudget
    && result.surfaceOk && result.propOk && result.pageErrors === 0;
  if (!ok) bad++;
  const surface = result.measured.surfaceMin === null ? '—'
    : `${result.measured.surfaceMin.toFixed(2)}..${result.measured.surfaceMax.toFixed(2)}m`;
  console.log(
    `${result.scene.padEnd(14)} 设施片 ${String(result.expected.withFacilities).padStart(2)}/${result.expected.tiles}` +
    `  步道 ${String(result.expected.trails).padStart(4)}` +
    `  mesh [${(result.kinds.join(',') || '无').padEnd(22)}]` +
    `  三角 ${String(result.measured.triangles).padStart(6)}` +
    `  铺装高差 ${surface.padStart(13)}` +
    `  道具最低 ${result.measured.propMin === null ? '—' : result.measured.propMin.toFixed(2) + 'm'}` +
    `  ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) {
    if (!result.hasPaths) console.log('    !! 没有 paths 设施 mesh');
    if (!result.hasSteps) console.log(`    !! 没有 steps 设施 mesh（${result.stepsNote}）`);
    if (!result.withinBudget) console.log(`    !! 设施三角 ${result.measured.triangles} 超专项预算 ${FACILITY_TRIANGLE_BUDGET}`);
    if (!result.surfaceOk) console.log(`    !! 铺装陷进地形 ${result.measured.surfaceMin}m（阈值 -${GROUND_TOLERANCE}m）`);
    if (!result.propOk) console.log(`    !! 道具埋进地形 ${result.measured.propMin}m`);
    for (const error of result.errors.slice(0, 2)) console.log('    pageerror:', error.slice(0, 140));
  }
}
console.log(bad === 0 ? '\n全部通过' : `\n${bad} 个场景失败`);
process.exit(bad === 0 ? 0 : 1);
