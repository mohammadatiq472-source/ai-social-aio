// 单城冒烟：逐个打开 ?scene=<city>，断言"能进、LOD0 装配、零 pageerror"。
//
// 为什么需要：合并世界（?scene=world）只证明"整体能进"，
// 但每个城市也要能单独进去看（用户会想直接跳到广州/香港）。
// 单城路径与 world 路径共用 tiles.ts，但索引/瓦片是不同目录，URL 拼错只会在浏览器里 404。
import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const argv = process.argv.slice(2);
// --style b：验证 lm_ 地标（只在 B 风格 + 桌面档挂）。
const styleIndex = argv.indexOf('--style');
const style = styleIndex >= 0 ? argv[styleIndex + 1] : null;
// 没有 --style 时 styleIndex=-1，绝不能用 styleIndex+1 当过滤下标（会把第一个城市参数吃掉，
// 2026-12-10 实测：erify-city-boot.mjs hongkong 跑成了默认 6 城）。
const cities = styleIndex >= 0
  ? argv.filter((_, i) => i !== styleIndex && i !== styleIndex + 1)
  : argv.slice();
// zhongshan 进默认列表：中山纪念图书馆的整栋拼装（W-009/W-018）只在瓦片路径挂，
// 2026-12-10 就是因为瓦片路径漏调 mountZsmlBuildings，游戏里一直是原体块。
// hongkong 不进默认：2026-12-10 实测单城 >12 分钟（221 瓦片 + SwiftShader），
// 会把冒烟拖成小时级；需要时显式给 `hongkong`。
const targets = cities.length
  ? cities
  : ['futian', 'zhongshan', 'guangzhou', 'zhuhai', 'zhanjiang'];

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
let failed = 0;

for (const city of targets) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error).slice(0, 160)));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 160)}`);
  });
  page.on('response', response => {
    if (response.status() >= 400) errors.push(`HTTP ${response.status()}: ${response.url().slice(-70)}`);
  });

  const started = Date.now();
  await page.goto(`http://127.0.0.1:5200/?scene=${city}${style ? `&style=${style}` : ''}`, { waitUntil: 'load', timeout: 180_000 });

  // 等加载画面结束（bootDone）或超时
  const deadline = Date.now() + 300_000;
  let done = false;
  let metrics = null;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const loading = document.getElementById('boot-loading');
      const finished = !loading || loading.dataset.on === 'false'
        || getComputedStyle(loading).opacity === '0';
      const read = window.__worldDebug?.read?.() ?? null;
      return { finished, lod0: read?.lod0 ?? null, tilesLoaded: read?.tilesLoaded ?? null };
    });
    if (state.finished) { done = true; metrics = state; break; }
    await page.waitForTimeout(2000);
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  // 2026-12-10：别只验"能进"——整栋拼装/lm_ 地标挂没挂才是真问题（配方数学全绿也发现不了）。
  const mount = await page.evaluate(() => {
    const meshes = window.__worldDebug?.read?.().scene?.meshes ?? [];
    const count = prefix => meshes.filter(m => String(m.name || '').startsWith(prefix)).length;
    return { zsml: count('city-zsml-'), landmark: count('city-landmark-') };
  });
  const expectZsml = city === 'zhongshan' ? mount.zsml >= 7 : true;
  // B 风格下 futian 的 lm_ 地标（平安金融中心）必须挂上：2026-12-10 之前瓦片路径同样漏挂。
  const expectLandmark = style === 'b' && city === 'futian' ? mount.landmark >= 1 : true;
  // `szbay` 是**纯桥场景**：0 栋建筑 → `lod0` 恒为 0，用 lod0>0 当门是口径错，不是加载失败
  // （2026-12-14 全域 33 城巡检实测：它 28s 内 bootDone、零 pageerror，两次复现）。
  // 桥场景的门改成"桥体 mesh 真的在"，ablation 仍比"只验能进"强。
  const bridgeOk = city === 'szbay'
    ? await page.evaluate(() => (window.__worldDebug?.read?.().scene?.meshes ?? [])
      .some(m => String(m.name || '').startsWith('city-sea-bridge')))
    : true;
  const ok = done && ((metrics?.lod0 ?? 0) > 0 || bridgeOk) && errors.length === 0
    && expectZsml && expectLandmark;
  if (!ok) failed += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${city.padEnd(12)} ${String(seconds).padStart(3)}s`
    + ` lod0=${metrics?.lod0 ?? '-'} tiles=${metrics?.tilesLoaded ?? '-'}`
    + ` zsml=${mount.zsml} lm=${mount.landmark}`
    + (city === 'szbay' ? ` bridge=${bridgeOk}` : '')
    + (errors.length ? ` errors=${errors.length}: ${errors[0]}` : ''),
  );
  await page.close();
}

await browser.close();
console.log(`\n${targets.length - failed}/${targets.length} 通过`);
process.exit(failed === 0 ? 0 : 1);
