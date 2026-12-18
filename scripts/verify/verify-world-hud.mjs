// 世界模式 HUD 冒烟：地图/雷达/手机在 2362 片的世界里是否还工作。
//
// 为什么单独测：`?scene=world` 的 bounds 是 434×223km，而地图渲染
// （`map-render.ts#mapOriginOf`）按 `bounds` 自适应算 mPerPx。
// 世界尺度下 mPerPx 会到 270m/px（1600px 画 434km），
// 如果哪里写死了"3m/px"的假设，地图会只剩一个像素点或整块空白。
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(String(error).slice(0, 140)));
page.on('console', message => {
  if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 140)}`);
});

await page.goto('http://127.0.0.1:5200/?scene=world', { waitUntil: 'load', timeout: 180_000 });

// 等加载完成
const deadline = Date.now() + 180_000;
while (Date.now() < deadline) {
  const done = await page.evaluate(() => {
    const loading = document.getElementById('boot-loading');
    return !loading || loading.dataset.on === 'false' || getComputedStyle(loading).opacity === '0';
  });
  if (done) break;
  await page.waitForTimeout(3000);
}

// 按 M 切雷达/地图（nav.ts 的 KeyM：临时显示 5s 或切缩放）。
// 不是 Tab——Tab 是"地图"这个提示标签里的缩放键，真正绑定的是 KeyM。
await page.keyboard.press('KeyM');
await page.waitForTimeout(2500);

const hud = await page.evaluate(() => {
  const canvases = [...document.querySelectorAll('canvas')].map(canvas => ({
    width: canvas.width,
    height: canvas.height,
    // 只看非零像素：全黑 canvas 说明地图没画出来
    visible: canvas.offsetParent !== null,
  }));
  // 雷达的真实 DOM 是 `#aio-nav > .radar > canvas`（见 nav.ts:192/194/197）。
  // 之前查 `#aio-map` / `#nav-radar` / `canvas.aio-map` 全都不存在，
  // 所以 mapFound 恒为 false——那不是"地图坏了"，是选择器写错。
  const mapCanvas = document.querySelector('#aio-nav .radar canvas, #aio-nav canvas');
  let nonBlank = null;
  if (mapCanvas && mapCanvas.width > 0) {
    try {
      const context = mapCanvas.getContext('2d');
      if (context) {
        const data = context.getImageData(0, 0, mapCanvas.width, mapCanvas.height).data;
        let lit = 0;
        for (let i = 3; i < data.length; i += 4 * 97) if (data[i] > 8) lit += 1;
        nonBlank = lit;
      }
    } catch { nonBlank = 'tainted'; }
  }
  return {
    navRoot: Boolean(document.querySelector('#aio-nav')),
    tier: window.__worldDebug?.read?.()?.tier ?? null,
    navDebug: (() => { try { return window.__navDebug?.read?.() ?? null; } catch { return null; } })(),
    canvases,
    mapFound: Boolean(mapCanvas),
    mapSize: mapCanvas ? [mapCanvas.width, mapCanvas.height] : null,
    nonBlankSamples: nonBlank,
    hasPhone: Boolean(document.querySelector('#aio-phone')),
    hudVisible: Boolean(document.querySelector('#aio-hud, #city-info, [class*="hud"]')),
  };
});

console.log('HUD:', JSON.stringify(hud, null, 2));
await page.screenshot({ path: 'tmp/world-shots/world-map.png' });
console.log('pageerror:', errors.length, errors.slice(0, 3).join(' | '));
await browser.close();
process.exit(errors.length === 0 ? 0 : 1);
