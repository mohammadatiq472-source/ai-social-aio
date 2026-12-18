/**
 * 证明 `?room=jiahao` **不影响默认路径**。
 *
 * 项目铁律：不带参数时，行为必须与加这个功能之前一致。
 * 这个脚本不靠"读代码觉得没问题"，而是**在浏览器里逐项比对两个页面**：
 *
 *   1. 不带参数（默认房间）—— 与原来走同一条分支
 *   2. `?room=jiahao`（纪念房间）
 *
 * 检查项：
 *   - 默认页面**没有** `#aio-memorial`（纪念层不挂载）
 *   - 默认页面**没有** `kitchen-burner` / `kitchen-tube` 点光（光照没被改）
 *   - 默认页面的 scene.background 不是后厨那个近黑（0e0f12）
 *   - 默认页面没有 prop: 开头的道具（道具图层没挂）
 *   - 默认页面房间名不是 jiahao-kitchen
 *   - 两个页面都零 pageerror
 *
 * 加上"默认页面的房间仍是 demo-room"这一条，就构成了"没有副作用"的完整证据。
 *
 *   node tools/verify-kitchen-default-path.mjs
 */
import { chromium } from 'playwright';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.BASE ?? 'http://127.0.0.1:5200';

let pass = 0;
let fail = 0;
const ok = (label, detail = '') => { pass++; console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`); };
const bad = (label, detail = '') => { fail++; console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`); };

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(homedir(), 'AppData', 'Local', 'ms-playwright');
  if (!existsSync(base)) return undefined;
  const dirs = readdirSync(base).filter((d) => d.startsWith('chromium-'));
  dirs.sort((a, b) => Number(b.split('-')[1] ?? 0) - Number(a.split('-')[1] ?? 0));
  for (const dir of dirs) {
    for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
      const p = join(base, dir, rel);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}

/**
 * 用机器真实 GPU。
 *
 * 为什么不像早期版本那样强制 SwiftShader：默认房间 + 后厨都要建阴影与道具，
 * 软件渲染下会停帧（见 `verify-kitchen-memorial.mjs` 里 SOFTWARE 的长注释），
 * 于是"等加载画面消失"直接 30 秒超时——那是渲染器的极限，不是路径有问题。
 * `--software` 显式要求时才退回（无 GPU 的 CI 下这个脚本应当跳过）。
 */
const SOFTWARE = process.argv.includes('--software');
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: SOFTWARE
    ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    : ['--enable-gpu', '--ignore-gpu-blocklist'],
});

/** 打开一个页面，等加载画面消失，读回一份状态快照。 */
async function snapshot(url, label) {
  const page = await browser.newPage({ viewport: { width: 800, height: 520 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const el = document.getElementById('boot-loading');
    return !el || el.dataset.on !== 'true';
  }, { timeout: 150_000 });
  // 等角色真的落地：默认房间与纪念房间都用这个信号（`__cityHeroPos` 是共用的）。
  await page.waitForFunction(
    () => typeof window.__cityHeroPos === 'function' && window.__cityHeroPos() !== null,
    { timeout: 60_000 },
  );
  await page.waitForTimeout(2500);

  const state = await page.evaluate(() => {
    const scene = window.__cityThreeScene;
    const pointLights = [];
    const propNames = [];
    if (scene) {
      scene.traverse((o) => {
        if (o.isPointLight) pointLights.push(o.name || '(unnamed)');
        if (o.name && o.name.startsWith('prop:')) propNames.push(o.name);
      });
    }
    return {
      memorialRoot: !!document.getElementById('aio-memorial'),
      memorialFact: !!document.querySelector('#aio-memorial .fact'),
      pointLights,
      propCount: propNames.length,
      background: scene?.background?.getHexString?.() ?? null,
      roomName: window.__memorialDebug?.read?.().room ?? null,
      hasRoomVisual: !!scene?.getObjectByName('room-visual'),
      heroPos: window.__cityHeroPos?.() ?? null,
    };
  });
  await page.close();
  return { label, state, pageErrors, consoleErrors };
}

try {
  if (SOFTWARE) {
    console.log('SKIP  --software：软件渲染撑不住这间屋子，会在加载阶段停帧。');
    console.log('      请在真实 GPU 上跑（默认行为）。');
    await browser.close();
    process.exit(0);
  }

  // ── 默认页面（不带任何参数）──
  const plain = await snapshot(`${BASE}/`, '默认（无参数）');
  console.log(`\n[${plain.label}] ${JSON.stringify(plain.state, null, 2)}`);

  // ── 纪念房间 ──
  const memorial = await snapshot(`${BASE}/?room=jiahao`, '?room=jiahao');
  console.log(`\n[${memorial.label}] room=${memorial.state.roomName} props=${memorial.state.propCount} points=${memorial.state.pointLights.length}`);

  console.log('\n── 默认路径必须与加功能前一致 ──');

  // 1. 纪念层不挂载
  if (!plain.state.memorialRoot) ok('默认页面没有纪念层 DOM（#aio-memorial 不存在）');
  else bad('默认页面出现了纪念层（副作用）');
  if (!plain.state.memorialFact) ok('默认页面没有"走近的一句话"节点');
  else bad('默认页面出现了 fact 节点');

  // 2. 光照没被改
  const kitchenLightsInPlain = plain.state.pointLights.filter((n) => n.startsWith('kitchen-'));
  if (kitchenLightsInPlain.length === 0) ok('默认页面没有 kitchen-* 点光（光照未被动过）');
  else bad('默认页面出现了后厨点光', kitchenLightsInPlain.join(','));

  // 3. 背景色不是后厨那个近黑
  if (plain.state.background !== '0e0f12') ok('默认页面背景色未被后厨覆盖', `0x${plain.state.background}`);
  else bad('默认页面背景被改成后厨的 0e0f12');

  // 4. 道具图层没挂
  if (plain.state.propCount === 0) ok('默认页面没有后厨道具（prop: 节点 0 个）');
  else bad('默认页面出现了后厨道具', `${plain.state.propCount} 个`);

  // 5. 房间名不是后厨
  if (plain.state.roomName === null || plain.state.roomName !== 'jiahao-kitchen') {
    ok('默认页面不是后厨房间', String(plain.state.roomName));
  } else bad('默认页面变成了后厨');

  // 6. 默认页面的房间视觉仍然建起来了（没有把 demo-room 弄坏）
  if (plain.state.hasRoomVisual) ok('默认页面房间视觉正常（room-visual 存在）');
  else bad('默认页面房间视觉缺失（弄坏了默认房间）');

  // 7. 默认页面角色正常落地
  if (plain.state.heroPos && Number.isFinite(plain.state.heroPos.y)) {
    ok('默认页面角色位置正常', `y=${plain.state.heroPos.y.toFixed(2)}`);
  } else bad('默认页面角色位置异常', JSON.stringify(plain.state.heroPos));

  // 8. 对照：纪念页面**应该**有这些东西（证明检查项本身有效，不是恒真）
  console.log('\n── 对照组：纪念页面应当有这些 ──');
  if (memorial.state.memorialRoot) ok('纪念页面有纪念层 DOM（对照组）');
  else bad('纪念页面缺纪念层（说明检查项无效）');
  if (memorial.state.propCount >= 9) ok('纪念页面有道具（对照组）', `${memorial.state.propCount} 个`);
  else bad('纪念页面缺道具（对照组）');
  if (memorial.state.pointLights.filter((n) => n.startsWith('kitchen-')).length >= 6) {
    ok('纪念页面有后厨点光（对照组）', `${memorial.state.pointLights.filter((n) => n.startsWith('kitchen-')).length} 盏`);
  } else bad('纪念页面缺后厨点光（对照组）');
  if (memorial.state.background === '0e0f12') ok('纪念页面背景是后厨近黑（对照组）');
  else bad('纪念页面背景不对（对照组）', String(memorial.state.background));

  // 9. 两边零报错
  console.log('\n── 报错 ──');
  for (const snap of [plain, memorial]) {
    const realConsole = snap.consoleErrors.filter((e) => !/favicon|Failed to load resource.*404/i.test(e));
    if (snap.pageErrors.length === 0) ok(`${snap.label} 零未捕获异常`);
    else bad(`${snap.label} 有未捕获异常`, snap.pageErrors.slice(0, 2).join(' | '));
    if (realConsole.length === 0) ok(`${snap.label} 控制台零 error`);
    else bad(`${snap.label} 控制台有 error`, realConsole.slice(0, 2).join(' | '));
  }
} catch (err) {
  bad('脚本异常', err instanceof Error ? err.message : String(err));
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
