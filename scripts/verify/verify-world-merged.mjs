// 合并世界验收：真实 Chromium 打开 ?scene=world，断言"能进、能走、碰撞对、无报错"。
//
// 为什么这些断言是必要的（不是"截个图看看"）：
// 1. 出生点：世界坐标必须是福田出生点（−314, 372），不是 (0,0)——偏移没生效时角色会
//    掉到世界里某个空处或原点，肉眼像"卡住了"。
// 2. 走动：按 W 两秒后位移必须 > 1m。如果碰撞被偏移搞错（渲染在 x+offset、
//    collider 在 x），角色会撞到"看不见的墙"原地不动——这正是 offset 最容易出的错。
// 3. 瓦片：LOD0 片数必须 ≥4，tilesLoaded > 0，collisionTiles > 0。
//    **瓦片统计不在 `__tileDebug` 里**（那个全局不存在），而是并进
//    `__worldDebug.read()`（见 runtime.ts#attachTileDebug）。
// 4. 零 pageerror：瓦片 URL 拼错（../scene/tiles/...）只会在浏览器里 404，
//    Node 侧契约测试发现不了——这个坑本轮真实踩到过两次。
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:5200/?scene=world';
const outDir = resolve('tmp/world-verify');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(String(error)));
page.on('console', message => {
  if (message.type() === 'error') errors.push(`console: ${message.text()}`);
});
page.on('response', response => {
  if (response.status() >= 400) errors.push(`HTTP ${response.status()}: ${response.url().slice(-80)}`);
});

const read = () => page.evaluate(() => {
  const debug = window.__worldDebug;
  let metrics = null;
  if (debug?.read) {
    try { metrics = debug.read(); } catch (error) { metrics = { error: String(error) }; }
  }
  let hero = null;
  try { hero = window.__cityHeroPos?.() ?? null; } catch (error) { hero = null; }
  return {
    tilesLoaded: metrics?.tilesLoaded ?? null,
    lod0: metrics?.lod0 ?? null,
    lod1: metrics?.lod1 ?? null,
    collisionTiles: metrics?.collisionTiles ?? null,
    drawCalls: metrics?.drawCalls ?? null,
    triangles: metrics?.triangles ?? null,
    fps: metrics?.fps ?? null,
    hero,
  };
});

console.log('打开', url);
const started = Date.now();
await page.goto(url, { waitUntil: 'load', timeout: 180_000 });

// 等瓦片装配（LOD0 ≥ 4 或 240s 超时）。
// 为什么给到 240s：世界装配（228 片索引 + 出生 3×3 + 着色器预热）在 headless
// SwiftShader 软件渲染下实测 26–95s，慢机器更久；给足时间才分得清
// "还没装完"和"装失败了"。
const deadline = Date.now() + 240_000;
let state = await read();
while (Date.now() < deadline) {
  state = await read();
  if ((state.lod0 ?? 0) >= 4) break;
  await page.waitForTimeout(3000);
}
const bootMs = Date.now() - started;
console.log('装配耗时', bootMs, 'ms');
console.log('状态:', JSON.stringify(state));

const before = state.hero;
await page.screenshot({ path: resolve(outDir, 'world-boot.png') });

// 走一段距离：按**物理步数**等，不按墙钟时间。
// 为什么：物理是固定步长（1/60）+ maxSteps 追赶，headless SwiftShader 下 fps 只有
// 3–4，2.2 秒墙钟只跑 ~8 帧、物理只推进几步，位移自然只有 0.1m——那是测试环境慢，
// 不是角色被卡住。改成"等到物理步数增加 ≥ 120 步（≈2 秒模拟时间）"，
// 快慢机器上的结论就一致了。
const stepsOf = () => page.evaluate(() => window.__worldDebug?.read?.()?.physicsSteps ?? 0);
const startSteps = await stepsOf();
await page.keyboard.down('KeyW');
const walkDeadline = Date.now() + 90_000;
while (Date.now() < walkDeadline) {
  if ((await stepsOf()) - startSteps >= 120) break;
  await page.waitForTimeout(500);
}
await page.keyboard.up('KeyW');
await page.waitForTimeout(600);
const afterState = await read();
const after = afterState.hero;
const moved = before && after ? Math.hypot(after.x - before.x, after.z - before.z) : 0;
console.log('物理步数', startSteps, '->', await stepsOf(), '；走动后:', JSON.stringify(after), '位移', moved.toFixed(2), 'm');
await page.screenshot({ path: resolve(outDir, 'world-walk.png') });

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(ok ? '  PASS' : '  FAIL', name, detail ?? '');
};

check('瓦片索引加载', (state.tilesLoaded ?? 0) > 0, `tilesLoaded=${state.tilesLoaded}`);
check('LOD0 ≥ 4 片', (state.lod0 ?? 0) >= 4, `lod0=${state.lod0}`);
check('碰撞片 > 0', (state.collisionTiles ?? 0) > 0, `collisionTiles=${state.collisionTiles}`);
check('出生点在世界坐标（非原点）',
  Boolean(before) && Math.hypot(before.x, before.z) > 100,
  before ? `x=${before.x.toFixed(0)} z=${before.z.toFixed(0)}` : '无位置（__cityHeroPos 缺失）');
check('角色走动 > 1m', moved > 1, `${moved.toFixed(2)}m`);
check('零 pageerror', errors.length === 0, `${errors.length} 个`);

writeFileSync(resolve(outDir, 'report.json'), JSON.stringify({
  url, bootMs, state, before, after, moved, errors, checks,
}, null, 2), 'utf8');

if (errors.length) console.log(errors.slice(0, 8).join('\n'));
await browser.close();
const failed = checks.filter(entry => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
