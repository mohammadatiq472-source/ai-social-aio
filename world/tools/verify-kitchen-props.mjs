/**
 * 校验后厨道具资产注册与实际文件一致。
 *
 * 为什么需要它：`kitchen-props.ts` 里的 `bytes`/`sha256` 是**手写**的实测值。
 * 只要有人替换了 GLB 却没同步改注册表，渲染层就会静默加载错的模型
 * （或者更糟：尺寸/面数变了但预算检查还按旧值算）。这个脚本逐字节比对，
 * 对不上就非零退出。
 *
 *   node tools/verify-kitchen-props.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PUBLIC = join(ROOT, 'public');

/**
 * 从 TS 源里抽资产表。不 import 那个文件：它是 TS，node 直接跑不了，
 * 而这里要的是"注册表写了什么"的原始事实，解析文本比转译更贴近。
 */
const SRC = readFileSync(join(ROOT, 'src', 'assets', 'kitchen-props.ts'), 'utf8');

const entries = [];
// 条目里可能有注释行（比如 optional 的说明），所以 sha256 后面不锚定字段顺序，
// 只要求四个字段按 key→url→bytes→sha256 的相对顺序出现，中间允许注释。
const re = /key:\s*'([^']+)',[\s\S]{0,600}?url:\s*'([^']+)',[\s\S]{0,200}?bytes:\s*(\d+),[\s\S]{0,200}?sha256:\s*'([0-9a-f]{64})',/g;
for (const m of SRC.matchAll(re)) {
  entries.push({ key: m[1], url: m[2], bytes: Number(m[3]), sha256: m[4] });
}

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

ok('注册表解析', `${entries.length} 条`);

if (entries.length === 0) {
  bad('至少应解析出 1 条资产');
}

for (const e of entries) {
  // `url` 是相对 base 的路径；构建产物在 public/ 下，源码树里同一路径也可读
  const candidates = [join(PUBLIC, e.url), join(ROOT, e.url)];
  const file = candidates.find((p) => existsSync(p));
  if (!file) {
    bad(`${e.key} 文件存在`, e.url);
    continue;
  }
  ok(`${e.key} 文件存在`, e.url);

  const stat = statSync(file);
  if (stat.size === e.bytes) ok(`${e.key} 字节数`, `${stat.size}`);
  else bad(`${e.key} 字节数`, `注册 ${e.bytes} / 实际 ${stat.size}`);

  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (sha === e.sha256) ok(`${e.key} sha256`, sha.slice(0, 16));
  else bad(`${e.key} sha256`, `注册 ${e.sha256.slice(0, 16)} / 实际 ${sha.slice(0, 16)}`);
}

// 预算：与 registry.ts 的 env 上限一致
const ENV_LIMIT = 8 * 1024 * 1024;
for (const e of entries) {
  if (e.bytes > ENV_LIMIT) bad(`${e.key} 在 env 预算内`, `${(e.bytes / 1024 / 1024).toFixed(2)}MB > 8MB`);
}
if (entries.every((e) => e.bytes <= ENV_LIMIT)) ok('全部在 env 8MB 预算内');

// 半身像必须有额外的许可说明（真人模型，不能与普通道具混同）
if (/LIANG_BUST[\s\S]*?license:\s*'[^']*非商业[^']*'/.test(SRC)) ok('半身像许可注明非商业');
else bad('半身像许可应注明非商业与家属告知');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
