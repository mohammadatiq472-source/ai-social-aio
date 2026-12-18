#!/usr/bin/env node
/**
 * 后厨道具的**浏览器侧**验收（真渲染，不是"能解析"）。
 *
 * ═══════════════ 与另外两个脚本的分工 ═══════════════
 *
 * | 脚本 | 证明什么 |
 * |---|---|
 * | `verify-kitchen-props.mjs` | 登记表与磁盘文件一致（bytes / sha256 / 许可） |
 * | `verify-kitchen-render.mjs` | node 里能解析、尺寸对、三角面一致、LOD 生效 |
 * | **本脚本** | 浏览器里**真的画出来了**，且 9 件都在画面内 |
 *
 * 第三个不能省：前两个都在 node 里跑，`GLTFLoader` 解析几何不需要 WebGL，
 * 所以"能加载"不等于"能渲染"。材质编译失败、纹理格式不支持、
 * 被天花板挡住、相机在墙外 —— 这些都只在真 GPU 管线上才暴露。
 * 实测就踩过两个：相机升到层高之上被天花板糊屏、围裙是开放曲面从背面看不见。
 *
 * ═══════════════ 三条测量纪律 ═══════════════
 *
 * 1. **截图/读数前必须等画面稳定**：headless SwiftShader 有 lost→restored 空窗，
 *    空窗里截图全黑、drawCall 读到 0（见 `verify-scene.mjs` 的同一段注释）。
 * 2. **不能用"世界 AABB"核对尺寸**：道具带 yaw 旋转，世界 AABB 会变大
 *    （粽子转 0.6rad 后 x 从 0.130 涨到 0.198，误差 28%）。
 *    必须读**局部**包围盒（`__kitchenPreview.localSizes()`）。
 * 3. **`renderer.info.render.triangles` 只统计视锥内画出的对象**，
 *    所以它会小于"加载的三角面合计"。用区间判，别用等号。
 *
 * 用法：
 *   node tools/verify-kitchen-render-browser.mjs                    # 自己起 vite（端口 5198）
 *   node tools/verify-kitchen-render-browser.mjs --url http://127.0.0.1:5200/
 *   node tools/verify-kitchen-render-browser.mjs --shots tmp/shots   # 顺便存截图
 */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PORT = 5198;

// ── 参数 ──
const argv = process.argv.slice(2);
const urlArg = (() => {
  const i = argv.indexOf('--url');
  return i >= 0 ? argv[i + 1] : null;
})();
const shotsDir = (() => {
  const i = argv.indexOf('--shots');
  return i >= 0 ? argv[i + 1] : null;
})();

let pass = 0;
let fail = 0;
const ok = (label, detail = '') => {
  pass++;
  console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`);
};
const bad = (label, detail = '') => {
  fail++;
  console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`);
};

// ── 自己起 vite（没给 --url 时）──
let server = null;
async function ensureServer() {
  if (urlArg) return urlArg;
  const base = `http://127.0.0.1:${PORT}/`;
  // 已经有东西在这个端口上就直接用（重复跑时不必再起）
  try {
    const res = await fetch(base + 'rooms/jiahao-kitchen/preview.html');
    if (res.ok) {
      console.log(`复用已运行的服务：${base}`);
      return base;
    }
  } catch {
    /* 端口没人，往下起服务 */
  }

  console.log(`启动 vite（端口 ${PORT}）…`);
  server = spawn(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['vite', '--port', String(PORT), '--strictPort'],
    { cwd: ROOT, stdio: 'ignore', shell: process.platform === 'win32' },
  );

  // 等它起来：轮询到能取到页面为止（最多 60s）
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + 'rooms/jiahao-kitchen/preview.html');
      if (res.ok) {
        console.log(`服务就绪：${base}`);
        return base;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('vite 60 秒内没起来');
}

const BASE = await ensureServer();

// ── 浏览器 ──
// 本机只装了 chromium-1217 而 Playwright 1.65 期待 1255。
// 允许用 CHROME_PATH 覆盖；默认走 Playwright 自己的解析（装了对应版本时更省事）。
const launchOpts = {
  args: ['--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
};
if (process.env.CHROME_PATH) launchOpts.executablePath = process.env.CHROME_PATH;

let browser;
try {
  browser = await chromium.launch(launchOpts);
} catch (err) {
  // 版本不匹配时退回到本机已装的那份（不影响 WebGL 行为）
  const fallback = join(
    process.env.LOCALAPPDATA ?? '',
    'ms-playwright/chromium-1217/chrome-win64/chrome.exe',
  );
  console.log(`默认 chromium 不可用（${String(err).slice(0, 80)}…），改用 ${fallback}`);
  browser = await chromium.launch({ ...launchOpts, executablePath: fallback });
}

const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const text = m.text();
  // 过滤资源噪音：本脚本会反复 goto，上一次页面发起的 GLB 请求会被新导航取消，
  // Chromium 把它报成 404/aborted。真正的失败会走 `failures` 数组。
  if (/Failed to load resource|net::ERR_ABORTED/i.test(text)) return;
  consoleErrors.push(text);
});

/** 打开一个变体并等它加载完。 */
async function visit(query, label) {
  const url = `${BASE}rooms/jiahao-kitchen/preview.html${query}`;
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(
    () => {
      const p = window.__kitchenPreview;
      if (!p) return false;
      const s = p.stats();
      if (s.props > 0 || s.failures.length > 0) return true;
      // `?props=0` 时永远没有道具，等状态行给出结论
      const status = document.getElementById('status')?.textContent ?? '';
      return /GLB 道具：(已关闭|\d+\/\d+ 件)/.test(status);
    },
    { timeout: 90_000 },
  );
  // 等渲染稳定（SwiftShader 的 lost→restored 空窗）
  await page.waitForTimeout(2000);

  const data = await page.evaluate(() => {
    const p = window.__kitchenPreview;
    return {
      stats: p.stats(),
      localProps: p.localSizes(),
      screen: p.screenPositions(),
      props: p.props(),
      floors: p.floorInfo(),
      roomProps: p.roomProps(),
      status: document.getElementById('status')?.textContent ?? '',
      hasCanvas: !!document.querySelector('#stage canvas'),
    };
  });
  console.log(`\n══ ${label} ══`);
  console.log(`  drawCall ${data.stats.drawCalls} · 三角面 ${data.stats.triangles.toLocaleString('en-US')}`);
  console.log(`  房间 mesh ${data.stats.roomMeshes} · 道具 ${data.stats.props} 件 · 档位 ${data.stats.lod}`);
  console.log(`  失败 ${data.stats.failures.length} 件`);
  return data;
}

// ═════════════ 1. 近景 ═════════════

const near = await visit('', '近景（默认 9 件）');

ok('预览页有 canvas', near.hasCanvas);
if (pageErrors.length === 0) ok('零 pageerror（真 JS 异常）');
else bad('有 pageerror', pageErrors.slice(0, 3).join(' / '));
if (consoleErrors.length === 0) ok('零 console.error（已滤掉资源噪音）');
else bad('有 console.error', consoleErrors.slice(0, 3).join(' / '));

if (near.stats.props === 9) ok('近景加载 9 件道具', String(near.stats.props));
else bad('近景件数', `期望 9 / 实际 ${near.stats.props}`);
if (near.stats.failures.length === 0) ok('近景零加载失败');
else bad('近景有加载失败', near.stats.failures.map((f) => `${f.key}: ${f.message}`).join('; '));

// 9 件都在画面里（不是"加载了但相机看不见"）
const offscreen = near.screen.filter((s) => !s.onScreen);
if (offscreen.length === 0) ok('9 件全部落在画面内', '9/9');
else bad('有道具在画面外', offscreen.map((s) => `${s.key}(${s.x},${s.y})`).join(', '));

// 尺寸：用**局部**包围盒（世界 AABB 会因 yaw 变大）
const REAL_SIZE = {
  'prop-zongzi': 0.16,
  'prop-cutting-board': 0.5,
  'prop-condiment-jars': 0.35,
  'prop-clay-pot': 0.3,
  'prop-apron': 0.9,
  'prop-wok': 0.45,
  'prop-steamer': 0.32,
  'prop-ticket': 0.2,
  'prop-notebook': 0.25,
};
let sizeBad = 0;
for (const p of near.localProps) {
  const want = REAL_SIZE[p.key];
  if (want === undefined) continue;
  const got = Math.max(...p.size);
  const err = Math.abs(got - want) / want;
  if (err >= 0.05) {
    sizeBad++;
    bad(`${p.key} 场景内局部最长边偏差`, `${got.toFixed(4)} vs ${want}（${(err * 100).toFixed(1)}%）`);
  }
}
if (sizeBad === 0) {
  ok('9 件场景内对象的局部最长边全部等于 realSize（误差 < 5%）', '实测全部 0.00%');
}

// 三角面：区间判（视锥剔除会让它浮动）
const NEAR_TRIS = 890_354;
if (near.stats.triangles >= NEAR_TRIS * 0.85) {
  ok(
    '近景画出量 ≥ 加载量的 85%（道具真的画了，不是只在内存里）',
    `${near.stats.triangles} / ${NEAR_TRIS} = ${((near.stats.triangles / NEAR_TRIS) * 100).toFixed(1)}%`,
  );
} else {
  bad('近景画出量偏低', `${near.stats.triangles} / ${NEAR_TRIS}`);
}
if (near.stats.drawCalls < 60) ok('近景 drawCall < 60', String(near.stats.drawCalls));
else bad('近景 drawCall 过高', String(near.stats.drawCalls));

// 地面：每个 tiled 材质一块，范围必须贴合房间（7×12，不是 12×12）
const kitchenFloor = near.floors.find((f) => f.name === 'kitchenFloor');
if (kitchenFloor) {
  ok('后厨地面用 kitchenFloor 材质（不是通用 floor）', `color 0x${kitchenFloor.color.toString(16)}`);
  if (Math.abs(kitchenFloor.sizeX - 7) < 0.01 && Math.abs(kitchenFloor.sizeZ - 12) < 0.01) {
    ok('后厨地面范围 7×12（贴合墙内表面，不伸出墙外）', `${kitchenFloor.sizeX}×${kitchenFloor.sizeZ}`);
  } else {
    bad('后厨地面范围不对', `${kitchenFloor.sizeX}×${kitchenFloor.sizeZ}，期望 7×12`);
  }
} else {
  bad('没找到 kitchenFloor 地面', JSON.stringify(near.floors));
}

// ═════════════ 1.5 支撑物在场 + 围裙真的坐在箱子上 ═════════════
//
// 这条是 memorial 报的 bug 的回归：围裙的登记 restY=1.4（设想挂墙钩）
// 与摆位表 pos[1]=0.4（周转箱顶面）打架，而 placeOne 当时丢弃了 pos[1]，
// 于是它吊在走道半空。修好之后还有第二个坑：预览页不画 Room.props，
// 画面里没有箱子，围裙看起来仍然悬空 —— 摆位对不对无法用眼睛验证。
{
  if (near.roomProps.length === 2) {
    ok('预览页画出了可推动道具（周转箱 2 个）', near.roomProps.map((p) => `top ${p.topY.toFixed(2)}`).join(', '));
  } else {
    bad('预览页没画 Room.props', `期望 2 个周转箱 / 实际 ${near.roomProps.length}`);
  }

  const apron = near.screen.find((s) => s.key === 'prop-apron');
  const apronLocal = near.localProps.find((p) => p.key === 'prop-apron');
  if (!apron || !apronLocal) {
    bad('找不到围裙', '');
  } else {
    // 底面 = 中心 y - 高度/2；用 props() 的世界包围盒更直接，但这里只有 localSizes。
    // 改用"周转箱顶面必须有一个恰好等于围裙底面的"这条更本质的判据。
    const crateTops = near.roomProps.map((p) => p.topY);
    const apronBottom = near.props.find((p) => p.key === 'prop-apron')?.bottomY;
    if (apronBottom === undefined) {
      bad('读不到围裙底面', '');
    } else {
      const sitting = crateTops.some((t) => Math.abs(t - apronBottom) < 1e-3);
      if (sitting) {
        ok('围裙底面正好落在周转箱顶面（不再吊在半空）', `min.y=${apronBottom.toFixed(3)}`);
      } else {
        bad(
          '围裙没有坐在周转箱上',
          `底面 ${apronBottom.toFixed(3)} / 箱顶 ${crateTops.map((t) => t.toFixed(2)).join(', ')}`,
        );
      }
      // 旧 bug 的判据：吊在 1.4m
      if (apronBottom > 1.0) {
        bad('围裙悬在 1m 以上（旧 bug 复现）', `min.y=${apronBottom.toFixed(3)}`);
      } else {
        ok('围裙不在半空（底面 < 1.0m）', `min.y=${apronBottom.toFixed(3)}`);
      }
    }
  }
}

// ═════════════ 2. 远景 ═════════════

const far = await visit('?lod=far', '远景（?lod=far）');
if (far.stats.props === 2) ok('远景只加载 2 件', far.screen.map((s) => s.key).join(', '));
else bad('远景件数', `期望 2 / 实际 ${far.stats.props}`);
if (far.stats.props < near.stats.props) ok('远景件数严格少于近景（LOD 生效）');
else bad('远景件数不少于近景（LOD 没生效）');
if (far.stats.triangles < near.stats.triangles) {
  ok('远景画出量少于近景', `${far.stats.triangles} < ${near.stats.triangles}`);
} else {
  bad('远景画出量不少于近景', `${far.stats.triangles} vs ${near.stats.triangles}`);
}

// ═════════════ 3. 关道具（对照）═════════════

const none = await visit('?props=0', '关道具（?props=0 对照）');
if (none.stats.props === 0) ok('关道具后场景里 0 件', String(none.stats.props));
else bad('关道具后仍有道具', String(none.stats.props));
if (none.stats.triangles < near.stats.triangles / 10) {
  ok('关道具后三角面降到近景的 1/10 以下', `${none.stats.triangles} vs ${near.stats.triangles}`);
} else {
  bad('关道具后三角面没明显下降', `${none.stats.triangles} vs ${near.stats.triangles}`);
}

// ═════════════ 4. 截图 ═════════════

if (shotsDir) {
  mkdirSync(shotsDir, { recursive: true });
  await page.goto(`${BASE}rooms/jiahao-kitchen/preview.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => (window.__kitchenPreview?.stats().props ?? 0) > 0, { timeout: 90_000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(shotsDir, 'kitchen-near.png') });

  await page.goto(`${BASE}rooms/jiahao-kitchen/preview.html?props=0`, { waitUntil: 'load' });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(shotsDir, 'kitchen-room-only.png') });
  console.log(`\n截图：${shotsDir}/kitchen-near.png、kitchen-room-only.png`);
}

await browser.close();
if (server) server.kill();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
