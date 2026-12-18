/**
 * 纪念厨房的浏览器验收：**真的进这间屋子，看它成立不成立**。
 *
 * 与 `memorial.test.ts` / `memorial-ui.test.ts` 的分工：
 * 那两个跑纯逻辑（判定、文案分寸），不需要浏览器，跑在 CI 里。
 * 这个脚本跑它们**证明不了**的东西：
 *
 *   1. `?room=jiahao` 真的进这间厨房（不是静默回退到默认房间）
 *   2. 角色站在地面上、相机在屋里（不在天花板上、不在地板下）
 *   3. 走近七件东西，每一句都会出现；走开就消失
 *   4. 到场说明真的会自己消失（14 秒）
 *   5. 灶火点光在场景里，且强度在变
 *   6. 零 pageerror
 *
 * ═══════════════ 为什么用传送而不是键盘走位 ═══════════════
 *
 * 软件渲染（SwiftShader，无 GPU 的 CI/本机兜底）下这间屋子只有 3–10fps：
 * 一帧 100–300ms，物理一帧只推进 1/60 秒。按 2 秒 W 实际只走几十厘米，
 * 验收会变成"测键盘"而不是"测触发"。用 `__memorialDebug.teleport()` 跳过走位，
 * 测的仍是同一套 `nearestFact` + `setFact` 路径。
 *
 * 有真 GPU 的机器上可以加 `--walk` 走真键盘路径（慢，但更接近真实）。
 *
 *   node tools/verify-kitchen-memorial.mjs
 *   node tools/verify-kitchen-memorial.mjs --shots tmp/shots-memorial
 *   node tools/verify-kitchen-memorial.mjs --walk     # 额外验证键盘走位
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const BASE = process.env.BASE ?? 'http://127.0.0.1:5200';
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg >= 0 ? process.argv[shotsArg + 1] : null;
const DO_WALK = process.argv.includes('--walk');
if (SHOTS) mkdirSync(join(ROOT, SHOTS), { recursive: true });

let pass = 0;
let fail = 0;
const ok = (label, detail = '') => { pass++; console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`); };
const bad = (label, detail = '') => { fail++; console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`); };

/**
 * 找本机已安装的 chromium。
 *
 * 为什么显式找：本机 `ms-playwright` 里的版本（chromium-1217）比当前 playwright
 * 期望的（1255）旧，默认 headless shell 与 `channel:'chromium'` 都会去找不存在的目录。
 * `CHROME_PATH` 可覆盖（别的机器/CI 目录不同）。
 */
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
 * 是否强制软件渲染（SwiftShader）。
 *
 * ═══ 为什么默认**不**强制（这是一个实测过的判断，别改回去）═══
 *
 * 早期版本为了"任何机器都能跑"固定加 `--use-angle=swiftshader`。
 * 结果是**假失败**：这间后厨有 89 万三角面道具 + 6 盏点光 + 阴影，
 * SwiftShader 跑到道具加载完就**彻底停帧**（实测 frame 冻结在 61，之后
 * physicsSteps 一动不动），于是"走近出现一句话"全部报 FAIL ——
 * 而同一份代码在真实 GPU 上 144fps、全部 PASS。
 *
 * 也就是说：强制软件渲染测的不是这个场景，是 SwiftShader 的极限。
 * 那不该算进"这间屋子成立不成立"。
 *
 * 所以默认用机器真实的 GPU（`--enable-gpu`），
 * 只有显式 `--software` 时才退回 SwiftShader（给没有 GPU 的 CI 用，
 * 那种环境下这个脚本应当被跳过而不是报红）。
 */
const SOFTWARE = process.argv.includes('--software');
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: SOFTWARE
    ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    : ['--enable-gpu', '--ignore-gpu-blocklist'],
});
// 视口压到 960×600：SwiftShader 是填充率瓶颈，1280×800 下只有 3fps，
// 960×600 约 6–8fps，够跑完所有断言。断言不看像素，只看状态。
// 视口：软件渲染下压到 480×320（填充率瓶颈），真实 GPU 下用 1280×800 出图。
const page = await browser.newPage({
  viewport: SOFTWARE ? { width: 480, height: 320 } : { width: 1280, height: 800 },
});

const consoleErrors = [];
const pageErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => pageErrors.push(err.message));

/** 截图（失败不影响断言：SwiftShader 下截图很慢）。 */
const shot = async (name) => {
  if (!SHOTS) return;
  try {
    await page.screenshot({ path: join(ROOT, SHOTS, `${name}.png`), animations: 'disabled', timeout: 120_000 });
    console.log(`      [shot] ${name}.png`);
  } catch (err) {
    console.log(`      [shot] ${name} 失败（不影响断言）`);
  }
};

/** 读纪念层状态。 */
const readMemorial = () => page.evaluate(() => window.__memorialDebug?.read?.() ?? null);

try {
  if (SOFTWARE) {
    // 软件渲染下这个场景会停帧（见上面 SOFTWARE 的注释）。不假装通过，也不报假红。
    console.log('SKIP  --software：SwiftShader 撑不住这间屋子（89 万三角面 + 6 盏点光），');
    console.log('      停帧是渲染器的极限，不是场景的问题。请在真实 GPU 上跑（默认行为）。');
    await browser.close();
    process.exit(0);
  }

  await page.goto(`${BASE}/?room=jiahao`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const el = document.getElementById('boot-loading');
    return !el || el.dataset.on !== 'true';
  }, { timeout: 120_000 });
  await page.waitForFunction(() => window.__memorialDebug?.read?.() !== undefined, { timeout: 60_000 });
  ok('页面启动，进入的是纪念房间');

  // ─────────── 1. 房间身份 ───────────
  let state = await readMemorial();
  if (state?.room === 'jiahao-kitchen') ok('room.name = jiahao-kitchen（没有静默回退）');
  else bad('房间名不对', JSON.stringify(state?.room));

  if (state?.memorialMounted) ok('停留层已挂载');
  else bad('停留层没挂载');

  // ─────────── 2. 相机在屋里 ───────────
  // 层高 3.2m。相机 y 必须 < 3.2（不穿天花板）且 > 0.5（不埋地）。
  const camY = state?.camera?.y ?? -1;
  if (camY > 0.5 && camY < 3.2) ok('相机在屋内高度', `y=${camY.toFixed(2)}m（层高 3.2）`);
  else bad('相机不在屋内高度（会看到屋顶背面或地板）', `y=${camY.toFixed(2)}m`);

  // ─────────── 3. 角色站在地上 ───────────
  const heroPos = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
  if (heroPos && Math.abs(heroPos.y - 0.85) < 0.15) ok('角色站在地面上', `y=${heroPos.y.toFixed(3)}`);
  else bad('角色高度异常', JSON.stringify(heroPos));

  // ─────────── 4. 道具与灯 ───────────
  if ((state?.props ?? 0) >= 9) ok('道具加载', `${state.props} 件`);
  else bad('道具没加载齐', `${state?.props ?? 0} 件`);
  if ((state?.propFailures?.length ?? 0) === 0) ok('零道具加载失败');
  else bad('有道具失败', state.propFailures.join(' | '));
  if ((state?.lights ?? 0) >= 2) ok('灶火点光已建', `${state.lights} 盏`);
  else bad('灶火点光缺失', String(state?.lights));

  // ─────────── 5. 到场说明 ───────────
  if (state?.arrivalVisible) ok('到场说明已显示');
  else bad('到场说明没显示');
  const arrivalText = await page.evaluate(() => document.querySelector('#aio-memorial .arrival')?.textContent ?? '');
  for (const [label, re] of [
    ['店名', /嘉好食坊/], ['门牌号', /7218/], ['姓名', /梁杰财/], ['器官捐赠', /器官/],
  ]) {
    if (re.test(arrivalText)) ok(`说明含${label}`);
    else bad(`说明缺${label}`, arrivalText.slice(0, 50));
  }
  await shot('01-arrival');

  // ─────────── 6. 七条事实：走近出现、走开消失 ───────────
  // 直接从数据读触发点，避免在脚本里抄第二份坐标（抄了就会漂移）。
  const facts = await page.evaluate(async () => {
    const mod = await import('/src/interact/memorial.ts');
    return mod.MEMORIAL_FACTS.map((f) => ({ id: f.id, pos: f.pos, radius: f.radius, text: f.text }));
  });
  if (facts.length === 7) ok('读到 7 条事实', facts.map((f) => f.id.replace('fact/', '')).join(','));
  else bad('事实条数不对', String(facts.length));

  let factHits = 0;
  for (const fact of facts) {
    // 传送到触发点
    const moved = await page.evaluate(([x, z]) => window.__memorialDebug?.teleport(x, z) ?? false, [fact.pos[0], fact.pos[2]]);
    // 给渲染/物理一点时间：软件渲染一帧 100–300ms，连续七次传送不留间隔会把
    // 帧循环挤爆（实测 page crash）。
    await page.waitForTimeout(600);
    if (!moved) { bad(`传送到 ${fact.id} 失败`); continue; }
    // 等两帧：帧循环才把 heroPos 喂给 nearestFact。
    // `waitForFunction(fn, arg, opts)` 的 arg 作为 fn 的第一个参数传入 ——
    // 早期版本把 opts 写在第二个位置，于是 20 秒超时变成了 0，全部误报（实测踩过）。
    await page.waitForFunction(
      (id) => window.__memorialDebug?.read?.().activeFactId === id,
      fact.id,
      { timeout: 20_000, polling: 250 },
    ).then(() => {
      factHits++;
    }).catch(() => bad(`${fact.id} 走近后没触发`, `期望 activeFactId=${fact.id}`));

    // 文案必须真的写进了 DOM（不只是状态对）
    const shownText = await page.evaluate(() => {
      const el = document.querySelector('#aio-memorial .fact');
      return el ? { on: el.dataset.on === 'true', text: el.textContent ?? '' } : null;
    });
    if (shownText?.on && shownText.text === fact.text) {
      ok(`${fact.id} 显示了正确的一句话`, fact.text);
    } else {
      bad(`${fact.id} 文案不对`, JSON.stringify(shownText));
    }
  }
  if (factHits === 7) ok('七条事实全部可触发');
  await shot('02-fact');

  // 走开：传送到走道中央（出生点），那句话应当消失
  await page.evaluate(() => window.__memorialDebug?.teleport(0, 0));
  await page.waitForFunction(
    () => window.__memorialDebug?.read?.().factText === null,
    { timeout: 20_000 },
  ).then(() => ok('走开后那句话消失（无残留）'))
    .catch(() => bad('走开后那句话还在'));

  // ─────────── 7. 灶火在烧 ───────────
  const burn = await page.evaluate(() => {
    const out = [];
    window.__cityThreeScene?.traverse((o) => {
      if (o.isPointLight && o.name === 'kitchen-burner') out.push(o.intensity);
    });
    return out;
  });
  if (burn.length >= 2) {
    const i1 = await page.evaluate(() => {
      const out = []; window.__cityThreeScene?.traverse((o) => { if (o.isPointLight && o.name === 'kitchen-burner') out.push(o.intensity); }); return out;
    });
    // 采样窗口放到 3 秒：软件渲染下 1.2 秒可能只渲染 3–4 帧，
    // 而闪烁是 0.55Hz 正弦，3 秒足够跨过一个明显相位。
    await page.waitForTimeout(3000);
    const i2 = await page.evaluate(() => {
      const out = []; window.__cityThreeScene?.traverse((o) => { if (o.isPointLight && o.name === 'kitchen-burner') out.push(o.intensity); }); return out;
    });
    if (i1.some((v, i) => Math.abs(v - i2[i]) > 1e-5)) {
      ok('灶火强度在变（它在烧，不是贴图）', `${i1[0]?.toFixed(4)} → ${i2[0]?.toFixed(4)}`);
    } else bad('灶火强度没变化（闪烁没生效）', JSON.stringify(i1));
  } else bad('灶火点光不在场景里', JSON.stringify(burn));

  // ─────────── 8. 到场说明会自己走开 ───────────
  // 说明是 14 秒；从"物理就绪后"开始算。上面已经跑了不少时间，
  // 所以这里等到它变 false 即可（超时 30 秒兜底）。
  await page.waitForFunction(
    () => window.__memorialDebug?.read?.().arrivalVisible === false,
    { timeout: 30_000 },
  ).then(() => ok('到场说明自己淡出了（不需要人去找关闭按钮）'))
    .catch(() => bad('到场说明没有自动消失'));

  // 关掉之后不再出现
  await page.waitForTimeout(1500);
  state = await readMemorial();
  if (state?.arrivalVisible === false) ok('说明关掉后不再回来');
  else bad('说明又出现了');

  await shot('03-after-arrival');

  // ─────────── 9. 可选：键盘走位真的能动 ───────────
  if (DO_WALK) {
    await page.click('#app canvas', { position: { x: 480, y: 300 } });
    const before = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
    await page.keyboard.down('KeyW');
    await page.waitForTimeout(2500);
    await page.keyboard.up('KeyW');
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
    if (before && after) {
      const moved = Math.hypot(after.x - before.x, after.z - before.z);
      // 软件渲染下 2.5 秒只推进几十帧物理，位移门槛放到 0.15m
      if (moved > 0.15) ok('键盘走位真的能移动', `位移 ${moved.toFixed(2)}m`);
      else bad('键盘走位没反应', `位移 ${moved.toFixed(2)}m`);
    }
  }

  // ─────────── 10. 零报错 ───────────
  const realErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*404/i.test(e));
  if (realErrors.length === 0) ok('控制台零 error');
  else bad('控制台有 error', realErrors.slice(0, 3).join(' | '));
  if (pageErrors.length === 0) ok('零未捕获异常');
  else bad('有未捕获异常', pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  bad('脚本异常', err instanceof Error ? err.message : String(err));
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
