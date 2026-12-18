// 世界画面取证：等世界真正渲染出来（不是加载画面）再截图。
//
// 为什么要单独这个脚本：`verify-world-merged.mjs` 在 LOD0 ≥ 4 时就截图，
// 那一刻装配刚结束、加载遮罩还没退，截到的是"网上深圳 · 正在进入"。
// 画面证据必须等遮罩消失 + 有实际 draw call 才有意义。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:5200/?scene=world';
const label = process.argv[3] ?? 'world';
const outDir = resolve('tmp/world-shots');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(String(error)));

await page.goto(url, { waitUntil: 'load', timeout: 180_000 });

// 等加载画面**真正结束**。
// 判据必须是 `bootDone()` 的结果（遮罩 data-on="false"），不能只看 LOD0≥4：
// 加载阶段顺序是 fetch → physics → city → shaders → avatar → ready，
// LOD0 在 city 阶段就 ≥4 了，那时画面还停在"请出主角"（90%）。
// 上一版就因为用 lod0 当判据，截到的全是加载画面。
const deadline = Date.now() + 400_000;
let ready = false;
while (Date.now() < deadline) {
  ready = await page.evaluate(() => {
    const loading = document.getElementById('boot-loading');
    if (!loading) return true;
    // bootDone() 把 data-on 置为 'false' 并淡出；两者任一成立即算完成。
    return loading.dataset.on === 'false' || getComputedStyle(loading).opacity === '0';
  });
  if (ready) break;
  await page.waitForTimeout(3000);
}
const elapsed = Math.round((Date.now() - (deadline - 300_000)) / 1000);
console.log('加载完成:', ready, `（${elapsed}s）`);

// 再等几帧让画面稳定（软件渲染很慢）
await page.waitForTimeout(12_000);

// 白天截图。注意：这里**不**再 page.evaluate 读状态——上一版在同一页读了
// 世界状态后立刻 page.goto 到夜景，goto 把执行上下文销毁，evaluate 抛
// "Execution context was destroyed"（截图其实已经成功）。所以先截完、再导航。
await page.screenshot({ path: resolve(outDir, `${label}-day.png`) });
console.log('已截图 day');

// 夜景：重新导航（会重建上下文，所以不能复用旧页的 evaluate 结果）
try {
  await page.goto(url + (url.includes('?') ? '&' : '?') + 'time=night', { waitUntil: 'load', timeout: 180_000 });
  await page.waitForTimeout(60_000);
  await page.screenshot({ path: resolve(outDir, `${label}-night.png`) });
  console.log('已截图 night');
} catch (error) {
  console.log('夜景截图失败（不影响白天结果）:', String(error).slice(0, 120));
}
console.log('pageerror:', errors.length);
await browser.close();
