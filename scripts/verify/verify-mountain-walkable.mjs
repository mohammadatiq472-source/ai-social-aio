/**
 * 地形可行走性验收（6 座广东山脉，通用脚本）。
 *
 * 断言：把角色传送到若干个 (x, z)，落地后的 y 必须**接近该点的地形高度**。
 * 这是"渲染与碰撞同源"的唯一可信证据：
 * - 若 y 恒为 0 → 碰撞没接上，玩家会陷进山里
 * - 若 y 与地形高度差很多 → 碰撞体与渲染错位（最危险的情况）
 *
 * 为什么不用从顶点数组找最近邻当期望值：瓦片边界会取到隔壁片的点，
 * 造成"偏差大"的假失败（2026-12-08 梧桐山踩过）。
 * 这里用页面里**真实的**双线性采样器 `window.__terrainProbe`，
 * 与传送逻辑（`teleportHero` → `terrainAt`）是同一份数据。
 *
 * 采样点按场景配置生成，覆盖：山脚（出生点）/ 山腰 / 主峰 / 山谷。
 * 坐标从 `world/assets/city/<scene>/index.json` 与源地形 JSON 读，
 * 不在这里写死任何数字（否则改了网格就得改脚本）。
 *
 * 用法：node scripts/verify/verify-mountain-walkable.mjs [scene] [base]
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5200';
const TOLERANCE = 3.0;

/** 场景 → 探针点。坐标全部从产物 JSON 推导，脚本里没有魔法数字。 */
function probesFor(scene) {
  const index = JSON.parse(
    readFileSync(`world/assets/city/${scene}/index.json`, 'utf8'));
  const [x0, z0, x1, z1] = index.bounds;
  const w = x1 - x0;
  const h = z1 - z0;
  const [spawnX, , spawnZ] = index.spawn;

  // 从瓦片里找主峰格（最高顶点）与最低谷（外环内最低）
  let peak = { h: -Infinity, x: 0, z: 0 };
  let valley = { h: Infinity, x: 0, z: 0 };
  for (const tile of index.tiles) {
    const payload = JSON.parse(
      readFileSync(`world/assets/city/${scene}/${tile.file}`, 'utf8'));
    const terrain = payload.terrain;
    if (!terrain) continue;
    const { steps, gridM, originX, originZ, heights } = terrain;
    for (let row = 0; row < steps; row++) {
      for (let col = 0; col < steps; col++) {
        const value = heights[row * steps + col];
        const x = originX + col * gridM;
        const z = originZ + row * gridM;
        if (value > peak.h) peak = { h: value, x, z };
        // 山谷只在场景内环里找（外环靠海，最低点没有意义）
        const inCore = x > x0 + w * 0.2 && x < x1 - w * 0.2
          && z > z0 + h * 0.2 && z < z1 - h * 0.2;
        if (inCore && value < valley.h) valley = { h: value, x, z };
      }
    }
  }

  // 山腰：主峰到出生点的 55% 处（真实坡面，不是随便一个点）
  const midX = peak.x + (spawnX - peak.x) * 0.55;
  const midZ = peak.z + (spawnZ - peak.z) * 0.55;

  return {
    index,
    points: [
      ['山脚（出生点）', spawnX, spawnZ],
      ['山腰（主峰→山脚 55%）', midX, midZ],
      ['主峰', peak.x, peak.z],
      ['山谷（内环最低）', valley.x, valley.z],
    ],
  };
}

/**
 * 轮询“角色已真的站到地形上”这个**真实条件**，而不是死等固定秒数。
 *
 * 为什么不能“传送一次 + 死等几秒 + 单次重试”：
 * 1. `__terrainProbe`（双线性采样）非 null 只说明“该片地形**数据**已加载”，不代表
 *    碰撞体已能站人；而且目标片是**流式加载**的——冷页首次传送到远处点时，那一瞬间
 *    probe 可能还是 null（用出生点 y 兜底），需要等片进来后**再传一次**才落得准。
 *    实测主峰：首传 probe=null、角色在 y=15 掉；1.2s 后片进来、重传即落在 923.5m。
 * 2. 传送用固定 +0.95 的余量；在 wutongshan 62.5m 粗网格的陡坡上，这个余量可能小于
 *    “双线性采样 vs 碰撞三角面”的差值（实测 tile 3_4 双线性 240.94m、三角面 242.14m，
 *    差 1.2m）。这会让胶囊一出生就在碰撞面**之下**而掉穿——**这不是“bake 没跑完”**，
 *    等再久也没用（暂停物理、原地站 12s 该片 collT 仍是 1）。
 * 3. 一旦某点掉穿，character controller 的向下速度**不会**因 `__cityTeleport` 复位，
 *    会污染后续点（主峰 −608m、山谷 −980m 都是这么被带出来的假失败）。
 *
 * 所以这里改成**按落地结果轮询**（对照 `shots-mountains.py` 的 `teleport_to_peak` 口径）：
 * 每 1s 重传一次，直到 `__terrainProbe` 非 null 且连续两次 `|落地y − 地形| ≤ 3m`（无向下漂移）
 * 才算落地。每点上限 30 轮（≈30s）。`runScene` 在每点之后把角色送回出生点站定，清零
 * 掉穿带来的向下速度，避免污染下一点。断言 |落地 y − 地形| ≤ 3m **不放宽**。
 */
async function waitLanded(page, x, z) {
  const read = () => page.evaluate(([px, pz]) => ({
    probe: window.__terrainProbe?.(px, pz) ?? null,
    y: window.__cityHeroPos?.()?.y ?? null,
  }), [x, z]);

  let expected = null;
  let lastY = null;
  let good = 0;
  const MAX_ATTEMPTS = 30;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // 重传：既触发目标片流式加载（冷页首传 probe 可能仍 null），也在片就绪后重新落到地面。
    await page.evaluate(([px, pz]) => window.__cityTeleport?.(px, pz), [x, z]);
    await page.waitForTimeout(1000);
    const s = await read();
    if (s.probe !== null) expected = s.probe;
    if (s.probe !== null && s.y !== null && Math.abs(s.y - s.probe) <= TOLERANCE) {
      const still = lastY !== null && Math.abs(s.y - lastY) <= 0.8;
      good = still ? good + 1 : 1;
      if (good >= 2) return { expected: s.probe, landed: s.y, attempts: attempt, method: 'poll' };
    } else {
      good = 0;
    }
    lastY = s.y;
  }
  const fin = await read();
  return { expected: fin.probe ?? expected, landed: fin.y, attempts: MAX_ATTEMPTS, method: 'none' };
}

/** 打开一个场景页并等它“真的在跑”（boot → 地形网格进场景 → 物理步进）。 */
async function openScenePage(browser, scene, errors) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${BASE}/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const boot = document.querySelector('#boot-loading');
    return !boot || boot.dataset.on === 'false';
  }, undefined, { timeout: 240000 });
  // 轮询“地形网格已进场景 / 物理已跑起来”这两个真实条件（各上限 60s），不再死等 3s。
  await page.waitForFunction(() => {
    const scene = window.__cityThreeScene;
    let count = 0;
    scene?.traverse?.(object => {
      if (object.name && object.name.includes('terrain') && object.geometry) count++;
    });
    return count > 0;
  }, undefined, { timeout: 60000 }).catch(() => {});
  await page.waitForFunction(
    () => (window.__worldDebug?.read?.()?.physicsSteps ?? 0) > 30,
    undefined, { timeout: 60000 }).catch(() => {});
  return page;
}

async function runScene(browser, scene) {
  const { index, points } = probesFor(scene);
  const errors = [];
  let page = await openScenePage(browser, scene, errors);

  const meshCount = await page.evaluate(() => {
    const scene = window.__cityThreeScene;
    let count = 0;
    scene?.traverse?.(object => {
      if (object.name && object.name.includes('terrain') && object.geometry) count++;
    });
    return count;
  });

  console.log(`\n=== ${scene}（${index.name}）===`);
  console.log(`地形网格已加载: ${meshCount} 片`);
  console.log('位置'.padEnd(26) + '地形高度'.padStart(10) + '落地y'.padStart(10) + '偏差'.padStart(10));
  console.log('-'.repeat(60));

  let failures = 0;
  for (const [label, x, z] of points) {
    // 轮询“已真的落到地形上”这个真实条件（重传触发流式加载 → 连续落稳），
    // 不再“传送一次 + 死等 2.5s + 单次重试等 5s”。详见 waitLanded 注释。
    const res = await waitLanded(page, x, z);
    const expected = res.expected;
    const landed = res.landed;
    const delta = (expected === null || landed === null || Number.isNaN(landed)) ? NaN : landed - expected;
    const ok = expected !== null && landed !== null && !Number.isNaN(landed) && Math.abs(delta) <= TOLERANCE;
    if (!ok) failures++;
    console.log(
      label.padEnd(26) +
      (expected === null ? '  (无地形)' : `${expected.toFixed(1)}m`).padStart(12) +
      (landed === null ? '    null' : `${landed.toFixed(1)}m`).padStart(10) +
      (Number.isNaN(delta) ? '   —' : `${delta.toFixed(1)}m`.padStart(10)) +
      (ok ? '  OK' : '  偏差大') +
      `  （${res.method}，${res.attempts} 轮）`);

    // 某点掉穿后向下速度不会被重传复位，会污染下一点（实测能把后续点也带成假失败）。
    // 掉穿时重开页面（全新物理世界，向下速度归零），保证后面的点独立评估、互不污染。
    if (!ok) {
      await page.close();
      page = await openScenePage(browser, scene, errors);
    }
  }

  const pageErrors = errors.length;
  await page.close();
  console.log(`结果: ${points.length - failures}/${points.length} 通过，pageerror ${pageErrors}`);
  for (const error of errors.slice(0, 3)) console.log('  ', error.slice(0, 160));
  return { scene, failures, total: points.length, meshCount, pageErrors };
}

const scenes = process.argv[2]
  ? [process.argv[2]]
  : ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan', 'danxiashan', 'xiqueshan', 'fenghuangshan'];

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const results = [];
for (const scene of scenes) results.push(await runScene(browser, scene));
await browser.close();

console.log('\n' + '='.repeat(60));
let bad = 0;
for (const result of results) {
  const ok = result.failures === 0;
  if (!ok) bad++;
  console.log(`${result.scene.padEnd(16)} ${result.total - result.failures}/${result.total}  ${ok ? 'PASS' : 'FAIL'}`);
}
console.log(bad === 0 ? '\n全部通过' : `\n${bad} 个场景失败`);
process.exit(bad === 0 ? 0 : 1);
