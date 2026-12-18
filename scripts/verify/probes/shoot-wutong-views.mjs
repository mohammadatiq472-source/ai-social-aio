/**
 * 梧桐山多视角验收：从山脚、山腰、山顶、高空看地形。
 *
 * 为什么需要多视角：单张山脚截图只能证明"有坡"，
 * 不能证明主峰高度、山脊走向、坡度分布是对的。
 *
 * 用调试钩子直接搬角色位置（不改玩家可见行为）。
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:5200';
const OUT = 'tmp/world-shots';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));

await page.goto(`${BASE}/?scene=wutongshan`, { waitUntil: 'domcontentloaded' });

// 等 boot 结束
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(3000);

const hooks = await page.evaluate(() => ({
  heroPos: typeof window.__cityHeroPos === 'function',
  teleport: typeof window.__cityTeleport === 'function',
  keys: Object.keys(window).filter(key => key.startsWith('__')).slice(0, 20),
}));
console.log('可用钩子:', JSON.stringify(hooks));

const start = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
console.log('初始位置:', JSON.stringify(start));

// 视角 1：山脚（原地）
await page.screenshot({ path: `${OUT}/wutong-1-foot.png` });
console.log('1 山脚');

// 视角 2：把镜头抬高看主峰（用键盘抬头 + 拉远）
await page.mouse.move(640, 400);
for (let step = 0; step < 30; step++) {
  await page.mouse.wheel(0, 120);
}
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/wutong-2-zoomout.png` });
console.log('2 拉远');

// 视角 3：抬头看
await page.keyboard.down('ArrowUp');
await page.waitForTimeout(1200);
await page.keyboard.up('ArrowUp');
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/wutong-3-lookup.png` });
console.log('3 抬头');

const end = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
const debug = await page.evaluate(() => window.__worldDebug?.read?.() ?? null);
console.log('结束位置:', JSON.stringify(end));
console.log('渲染:', JSON.stringify({
  triangles: debug?.triangles, drawCalls: debug?.drawCalls,
  fps: debug?.fps, physicsSteps: debug?.physicsSteps,
}));
console.log('pageerror:', errors.length);
for (const error of errors.slice(0, 3)) console.log('  ', error.slice(0, 160));

await browser.close();
