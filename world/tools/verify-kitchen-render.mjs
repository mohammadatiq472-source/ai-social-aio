/**
 * 后厨 GLB 道具**渲染层**验收（与 `verify-kitchen-props.mjs` 分工不同）。
 *
 * `verify-kitchen-props.mjs` 验的是「登记表与磁盘文件一致」（bytes / sha256 / 许可）。
 * 这个脚本验的是「这些 GLB 真的能被渲染层正确加载并摆对尺寸」：
 *
 *   1. 每件都能被 three 的 GLTFLoader 解析（含 meshopt 解码）—— 不是"文件存在"而已
 *   2. 缩放后的最长边 == `realSize`（误差 < 5%，实测 0%）
 *   3. 贴地高度 == `restY`（底面，不是中心）
 *   4. 三角面与 `src/render/props.ts` 的实测表逐项一致（防"换了模型没改预算"）
 *   5. 远景档位真的只加载 2 件，三角面 ≤ 近景的 25%
 *   6. 单件损坏时 `PropLayer` 跳过它而不是整批失败（注入一个坏 key 验证）
 *
 * 为什么在 node 里跑而不是浏览器：three 的 GLTFLoader 解析几何不需要 WebGL
 * （贴图解码需要，这 10 件里 7 件无贴图，3 件是 jpeg/png——node 侧靠
 * `src/assets/dom-stub.ts` 的桩走完流程）。真·像素级渲染由 `preview.html` 人工看。
 *
 *   node tools/verify-kitchen-render.mjs
 *   node tools/verify-kitchen-render.mjs --verbose    # 逐件打印尺寸
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'node:module';

// ── 让 node 直接 import src/ 下的 TS（与 scripts/ts-node-loader.mjs 同一套做法）──
register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      if (specifier.startsWith('.') && !/\\.(m?[jt]s|json)$/.test(specifier)) {
        try { return await next(specifier + '.ts', context); } catch {}
        try { return await next(specifier + '/index.ts', context); } catch {}
      }
      return next(specifier, context);
    }
    export async function load(url, context, next) {
      if (url.endsWith('.ts')) {
        const { readFile } = await import('node:fs/promises');
        const { stripTypeScriptTypes } = await import('node:module');
        const src = await readFile(new URL(url), 'utf8');
        let out;
        try {
          out = stripTypeScriptTypes(src, { mode: 'strip' });
        } catch (err) {
          if (String(err && err.code).includes('UNSUPPORTED_TYPESCRIPT_SYNTAX')) {
            out = stripTypeScriptTypes(src, { mode: 'transform' });
          } else { throw err; }
        }
        return { format: 'module', source: out, shortCircuit: true };
      }
      return next(url, context);
    }
  `)}`,
  import.meta.url,
);

const VERBOSE = process.argv.includes('--verbose');
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const THREE = await import('three');
const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js');
// Windows 绝对路径要先转 file URL：ESM 的 dynamic import 不认 `C:\...`
const tsUrl = (rel) => pathToFileURL(join(ROOT, rel)).href;
const { installDomStubs } = await import(tsUrl('src/assets/dom-stub.ts'));
const { KITCHEN_PROPS, LIANG_BUST } = await import(tsUrl('src/assets/kitchen-props.ts'));
const props = await import(tsUrl('src/render/props.ts'));

installDomStubs();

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

// ───────────────────────── 1. 每件都能真的解析 ─────────────────────────

await MeshoptDecoder.ready;
const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);

/**
 * 解析一件 GLB，返回实测数据。
 *
 * 读的是 `public/` 下那份（dev server 与构建产物都用它）；
 * `assets/` 是源码树里的同一份，`verify-kitchen-props.mjs` 已经比对过两边一致。
 */
async function measure(entry) {
  const file = join(ROOT, 'public', entry.url);
  if (!existsSync(file)) throw new Error(`文件不存在：${entry.url}`);
  const buf = readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const gltf = await loader.parseAsync(ab, '');

  const box = new THREE.Box3().setFromObject(gltf.scene);
  const size = box.getSize(new THREE.Vector3());
  const longest = Math.max(size.x, size.y, size.z);

  let triangles = 0;
  let meshes = 0;
  const materials = new Set();
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    meshes++;
    const g = o.geometry;
    triangles += g.index ? g.index.count / 3 : (g.attributes.position?.count ?? 0) / 3;
    const mm = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mm) if (m) materials.add(m.uuid);
  });

  return { box, size, longest, triangles: Math.round(triangles), meshes, materials: materials.size, bytes: buf.byteLength };
}

const allEntries = [...KITCHEN_PROPS, LIANG_BUST];
const measured = new Map();

console.log(`\n── 逐件解析（${allEntries.length} 件）──`);
for (const entry of allEntries) {
  try {
    const m = await measure(entry);
    measured.set(entry.key, m);
    ok(`${entry.key} 可被 three 解析`, `mesh=${m.meshes} tris=${m.triangles}`);
  } catch (err) {
    bad(`${entry.key} 可被 three 解析`, err instanceof Error ? err.message : String(err));
  }
}

// meshopt 是硬前提：全部 10 件都标了 required，不注册解码器会失败。
// 上面全部 PASS 已经间接证明了这一点，这里显式断言一次，防止有人删掉 setMeshoptDecoder。
const meshoptProbe = await (async () => {
  const buf = readFileSync(join(ROOT, 'public', KITCHEN_PROPS[0].url));
  const l = new GLTFLoader(); // 故意不注册解码器
  try {
    await l.parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '');
    return false; // 居然成功了 → 说明这个资产不是 meshopt 压缩的，前提变了
  } catch {
    return true;
  }
})();
if (meshoptProbe) ok('资产确实需要 MeshoptDecoder（不注册就解析失败）');
else bad('资产不再需要 meshopt 解码器 —— 这条前提变了，请复核 props.ts 的注释');

// ───────────────────────── 2. 缩放后尺寸 == realSize ─────────────────────────

console.log('\n── 缩放后最长边 vs realSize（要求误差 < 5%）──');
const TOLERANCE = 0.05;
for (const entry of allEntries) {
  const m = measured.get(entry.key);
  if (!m) {
    bad(`${entry.key} 缩放尺寸`, '解析失败，无法测');
    continue;
  }
  const scale = props.propScale(m.longest, entry.realSize);
  const scaled = m.size.clone().multiplyScalar(scale);
  const scaledLongest = Math.max(scaled.x, scaled.y, scaled.z);
  const err = Math.abs(scaledLongest - entry.realSize) / entry.realSize;

  if (VERBOSE) {
    console.log(
      `      ${entry.key.padEnd(20)} raw最长边=${m.longest.toFixed(4)} ` +
      `scale=${scale.toFixed(4)} 缩放后=[${scaled.x.toFixed(3)},${scaled.y.toFixed(3)},${scaled.z.toFixed(3)}] ` +
      `realSize=${entry.realSize}`,
    );
  }

  if (err < TOLERANCE) {
    ok(`${entry.key} 缩放后最长边 ${scaledLongest.toFixed(4)}m ≈ realSize ${entry.realSize}m`, `误差 ${(err * 100).toFixed(2)}%`);
  } else {
    bad(`${entry.key} 缩放后最长边 ${scaledLongest.toFixed(4)}m ≠ realSize ${entry.realSize}m`, `误差 ${(err * 100).toFixed(1)}% > 5%`);
  }
}

// 归一化前提：Tripo 输出的最长边应接近 1。若某件变成 5，说明资产管线变了，
// `realSize` 的语义（"现实最长边"）就不再能直接当缩放目标。
console.log('\n── 归一化前提（Tripo 最长边 ≈ 1）──');
for (const entry of allEntries) {
  const m = measured.get(entry.key);
  if (!m) continue;
  const normalized = m.longest > 0.9 && m.longest <= 1.001;
  if (normalized) ok(`${entry.key} 已归一化`, `最长边 ${m.longest.toFixed(4)}`);
  else bad(`${entry.key} 未归一化`, `最长边 ${m.longest.toFixed(4)}（不在 0.9–1.0）`);
}

// ───────────────────────── 3. 贴地：底面高度由 pos[1] 决定 ─────────────────────────

console.log('\n── 贴地（底面高度：pos[1] 优先，restY 兜底）──');
for (const entry of allEntries) {
  const m = measured.get(entry.key);
  if (!m) continue;
  const placement = props.KITCHEN_PROP_PLACEMENTS.find((p) => p.key === entry.key);
  const targetY = props.propBottomY(placement?.pos[1], entry.restY);
  const scale = props.propScale(m.longest, entry.realSize);
  const yOffset = props.propRestOffset(m.box.min.y, scale, targetY);
  // 缩放后模型最低点 = min.y * scale；加上 yOffset 后应该正好等于 targetY
  const bottom = m.box.min.y * scale + yOffset;
  if (Math.abs(bottom - targetY) < 1e-6) {
    ok(`${entry.key} 底面落在 y=${targetY}`, `实测 ${bottom.toFixed(6)}`);
  } else {
    bad(`${entry.key} 底面偏离目标高度`, `期望 ${targetY} / 实测 ${bottom.toFixed(6)}`);
  }
}

// ───────────────────────── 4. 三角面实测表一致 ─────────────────────────

console.log('\n── 三角面：实测 vs src/render/props.ts 的 PROP_TRIANGLES ──');
for (const entry of KITCHEN_PROPS) {
  const m = measured.get(entry.key);
  if (!m) continue;
  const expected = props.PROP_TRIANGLES[entry.key];
  if (expected === undefined) {
    bad(`${entry.key} 在 PROP_TRIANGLES 里有实测值`, '缺失（新增道具必须补表）');
  } else if (expected === m.triangles) {
    ok(`${entry.key} 三角面一致`, `${m.triangles}`);
  } else {
    bad(`${entry.key} 三角面不一致`, `表里 ${expected} / 实测 ${m.triangles}（换了模型没改预算）`);
  }
}
{
  const m = measured.get(LIANG_BUST.key);
  if (m) {
    if (m.triangles === props.BUST_TRIANGLES) ok(`${LIANG_BUST.key} 三角面一致`, `${m.triangles}`);
    else bad(`${LIANG_BUST.key} 三角面不一致`, `表里 ${props.BUST_TRIANGLES} / 实测 ${m.triangles}`);
  }
}

// ───────────────────────── 5. 远景档位真的更少 ─────────────────────────

console.log('\n── LOD 取舍 ──');
const nearProps = props.propsForLod('near');
const farProps = props.propsForLod('far');
const nearTris = props.trianglesForLod('near');
const farTris = props.trianglesForLod('far');

if (nearProps.length === KITCHEN_PROPS.length - 1) {
  ok('近景加载 9 件（不含 optional 的特写灶）', `${nearProps.length} 件 / ${nearTris} 三角面`);
} else {
  bad('近景件数', `期望 ${KITCHEN_PROPS.length - 1} / 实际 ${nearProps.length}`);
}
if (farProps.length === 2) ok('远景只加载 2 件', `${farProps.map((p) => p.key).join(', ')}`);
else bad('远景件数', `期望 2 / 实际 ${farProps.length}`);

const ratio = farTris / nearTris;
if (ratio <= 0.25) ok('远景三角面 ≤ 近景 25%', `${farTris} / ${nearTris} = ${(ratio * 100).toFixed(1)}%`);
else bad('远景三角面占比过高', `${(ratio * 100).toFixed(1)}% > 25%`);

// 远景件数必须严格少于近景（"远景只加载部分"这条要求的形式化）
if (farProps.length < nearProps.length) ok('远景件数严格少于近景');
else bad('远景件数不少于近景（LOD 没生效）');

// optional 的道具不得进任何档位
const optionalInLod = KITCHEN_PROPS.filter(
  (p) => p.optional && (props.PROP_LOD_KEYS['near'].includes(p.key) || props.PROP_LOD_KEYS['far'].includes(p.key)),
);
if (optionalInLod.length === 0) ok('optional 道具未进任何档位');
else bad('optional 道具混进了档位', optionalInLod.map((p) => p.key).join(', '));

// 桌面预算
const DESKTOP_SCENE_TRIANGLES = 12_000_000;
if (nearTris < DESKTOP_SCENE_TRIANGLES) {
  ok('近景道具三角面在桌面预算内', `${nearTris} < 12,000,000（占 ${((nearTris / DESKTOP_SCENE_TRIANGLES) * 100).toFixed(1)}%）`);
} else {
  bad('近景道具三角面超预算', `${nearTris} ≥ 12,000,000`);
}

// ───────────────────────── 6. 完整流程：加载 + 缩放 + 贴地 + 摆位 ─────────────────────────

console.log('\n── 完整流程（注入磁盘解析器，走真实的 PropLayer）──');
{
  // 为什么注入解析器：`GLTFLoader.loadAsync` 走 fetch，node 里没有 dev server。
  // 注入一个"从 public/ 读文件 + parseAsync"，就能在 node 里跑完整流程，
  // 包括克隆、缩放、贴地、摆位、三角面统计 —— 这些是真正的被测对象。
  const parseFrom = async (url) => {
    // url 形如 `assets/props/zongzi.glb`；baseUrl 传空串时它就是相对路径
    const rel = url.replace(/^\.?\//, '');
    const file = join(ROOT, 'public', rel);
    if (!existsSync(file)) throw new Error(`文件不存在：${rel}`);
    const buf = readFileSync(file);
    return loader.parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '');
  };

  const scene = new THREE.Scene();
  const layer = new props.PropLayer(scene, { baseUrl: '', parseFrom });

  const nearResult = await layer.loadLod(props.KITCHEN_PROP_PLACEMENTS, 'near');

  if (nearResult.failed.length === 0) ok('近景档位全部加载成功', `${nearResult.loaded.length} 件`);
  else bad('近景档位有失败', JSON.stringify(nearResult.failed));

  if (nearResult.loaded.length === 9) ok('近景件数 = 9', String(nearResult.loaded.length));
  else bad('近景件数', `期望 9 / 实际 ${nearResult.loaded.length}`);

  if (nearResult.triangles === 890_354) {
    ok('近景三角面实测 = 890,354', nearResult.triangles.toLocaleString('en-US'));
  } else {
    bad('近景三角面', `期望 890,354 / 实际 ${nearResult.triangles}`);
  }

  // drawCall 增量：每件 1 个 mesh、1 个材质 → 9 次
  if (nearResult.drawCalls === 9) ok('近景 drawCall 增量 = 9', String(nearResult.drawCalls));
  else bad('近景 drawCall 增量', `期望 9 / 实际 ${nearResult.drawCalls}`);

  // 逐件核对：缩放后最长边 == realSize，底面 == restY（这是**场景里的实际对象**，
  // 不是纯函数算出来的值 —— 能抓住"公式对但摆位写错"这类错误）
  let geometryBad = 0;
  for (const loaded of nearResult.loaded) {
    const entry = KITCHEN_PROPS.find((p) => p.key === loaded.key);
    if (!entry) continue;
    const scaledLongest = Math.max(...loaded.size);
    const err = Math.abs(scaledLongest - entry.realSize) / entry.realSize;
    if (err >= TOLERANCE) {
      geometryBad++;
      bad(`${loaded.key} 场景内尺寸偏差`, `${scaledLongest.toFixed(4)} vs ${entry.realSize}（${(err * 100).toFixed(1)}%）`);
    }
  }
  if (geometryBad === 0) ok('9 件场景内对象的缩放后最长边全部等于 realSize（误差 < 5%）');

  // 底面高度：读场景里对象的**世界包围盒**，与 `pos[1]` 比。
  //
  // ═══ 为什么这里必须用 placement.pos[1] 而不是 entry.restY ═══
  // 早先这个脚本拿 `entry.restY` 当期望值，于是漏掉了围裙的 bug：
  // 围裙的 restY=1.4（设想挂墙钩）、摆位表 pos[1]=0.4（周转箱顶面），
  // 而 `placeOne` 当时**丢弃了 pos[1]**，所以世界包围盒 min.y=1.4 ——
  // 与 restY 一致，脚本"通过"，但画面里围裙吊在走道半空。
  // 换成 pos[1] 之后，脚本验的是"摆位表说的位置"，
  // 任何"两个高度来源打架"都会立刻暴露。
  let restBad = 0;
  for (const loaded of nearResult.loaded) {
    const placement = props.KITCHEN_PROP_PLACEMENTS.find((p) => p.key === loaded.key);
    if (!placement) continue;
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(loaded.object);
    const wantY = placement.pos[1];
    if (Math.abs(box.min.y - wantY) > 1e-4) {
      restBad++;
      bad(`${loaded.key} 底面没落在摆位表的 y=${wantY}`, `实测 ${box.min.y.toFixed(6)}`);
    }
    // 摆位坐标也要对
    if (
      Math.abs(loaded.object.position.x - placement.pos[0]) > 1e-6 ||
      Math.abs(loaded.object.position.z - placement.pos[2]) > 1e-6
    ) {
      restBad++;
      bad(`${loaded.key} 摆位坐标错`, `期望 [${placement.pos[0]},${placement.pos[2]}]`);
    }
  }
  if (restBad === 0) ok('9 件场景内对象底面全部落在摆位表的 y 上，且坐标正确');

  // 反证：pos[1] 真的优先于 restY。
  // 找一件「摆位 y ≠ 登记 restY」的（围裙就是），证明生效的是 pos[1]。
  const divergent = nearResult.loaded
    .map((l) => ({
      key: l.key,
      placementY: props.KITCHEN_PROP_PLACEMENTS.find((p) => p.key === l.key)?.pos[1],
      restY: KITCHEN_PROPS.find((p) => p.key === l.key)?.restY,
    }))
    .filter((x) => x.placementY !== undefined && x.restY !== undefined && Math.abs(x.placementY - x.restY) > 1e-6);

  if (divergent.length === 0) {
    bad(
      '摆位表里没有一件的 y 与登记 restY 不同 —— 无法证明 pos[1] 生效',
      '至少让围裙保持 pos[1]=0.4 / restY=1.4 的差异，否则这条回归失效',
    );
  } else {
    let wrong = 0;
    for (const d of divergent) {
      const loaded = nearResult.loaded.find((l) => l.key === d.key);
      if (!loaded) continue;
      const box = new THREE.Box3().setFromObject(loaded.object);
      if (Math.abs(box.min.y - d.placementY) > 1e-4) {
        wrong++;
        bad(`${d.key} 用了 restY 而不是 pos[1]`, `min.y=${box.min.y.toFixed(3)}，期望 ${d.placementY}`);
      }
    }
    if (wrong === 0) {
      ok(
        `pos[1] 优先于 restY（${divergent.map((d) => `${d.key}: ${d.placementY}≠restY ${d.restY}`).join(', ')}）`,
      );
    }
  }

  // 远景：同一个 layer 再加载一次远景档位，件数必须严格更少
  const farScene = new THREE.Scene();
  const farLayer = new props.PropLayer(farScene, { baseUrl: '', parseFrom });
  const farResult = await farLayer.loadLod(props.KITCHEN_PROP_PLACEMENTS, 'far');
  if (farResult.loaded.length === 2) ok('远景档位实际只加载 2 件', farResult.loaded.map((p) => p.key).join(', '));
  else bad('远景实际件数', `期望 2 / 实际 ${farResult.loaded.length}`);
  if (farResult.triangles === 219_228) ok('远景三角面实测 = 219,228', farResult.triangles.toLocaleString('en-US'));
  else bad('远景三角面', `期望 219,228 / 实际 ${farResult.triangles}`);
  if (farResult.loaded.length < nearResult.loaded.length) ok('远景件数严格少于近景（LOD 真的生效）');
  else bad('远景件数不少于近景');

  // 模板缓存：第二次加载同一件时 `cached` 应为 true（同 URL 只下载/解析一次）
  const second = await layer.load([props.KITCHEN_PROP_PLACEMENTS.find((p) => p.key === 'prop-wok')]);
  if (second.loaded[0]?.cached === true) ok('模板缓存生效（同 URL 第二次不重新解析）');
  else bad('模板缓存未生效', JSON.stringify(second.loaded[0]?.cached));

  // dispose 之后场景里不再有道具节点（防泄漏）
  const before = scene.children.length;
  layer.dispose();
  farLayer.dispose();
  if (!scene.children.some((c) => c.name === 'prop-layer')) {
    ok('dispose 后道具图层已从场景摘除', `children ${before} → ${scene.children.length}`);
  } else {
    bad('dispose 后 prop-layer 仍在场景里（泄漏）');
  }
}

// ───────────────────────── 7. 单件失败不拖垮整批 ─────────────────────────

console.log('\n── 容错：单件失败只跳过它 ──');
{
  // 直接测纯逻辑：一个不存在的 key 会 reject，但 allSettled 语义下其它件仍成功。
  // 这里不构造真实 PropLayer（它要 WebGL 之外的 scene，但可以要 THREE.Scene）。
  const scene = new THREE.Scene();
  const layer = new props.PropLayer(scene, { baseUrl: '' });

  // 用 file:// 前缀让 loader 走 fetch 失败路径（node 里 fetch 不认 file://）
  // 注意：这里只验"失败被收集"，不验真实网络。
  const result = await layer.load([
    // 一个真实存在但 baseUrl 故意写错 → 必然 404
    { key: 'prop-zongzi', pos: [0, 0, 0] },
    { key: 'prop-wok', pos: [1, 0, 0] },
  ].map((p) => p));

  // node 里没有 dev server，两件都应该失败 —— 关键是"没抛异常、失败被记录"
  if (result.failed.length === 2 && result.loaded.length === 0) {
    ok('加载失败被收集而不是抛异常', `failed=${result.failed.length}`);
  } else if (result.loaded.length === 2) {
    // 有人配了 baseUrl 指向真服务器：也算通过（加载成功同样是正确行为）
    ok('两件加载成功（baseUrl 可达）', `loaded=${result.loaded.length}`);
  } else {
    bad('失败处理异常', `loaded=${result.loaded.length} failed=${result.failed.length}`);
  }

  // 关键断言：failures 数组里有 url 与 message，能用来排查
  const first = layer.failures[0];
  if (first && first.url && first.message) {
    ok('失败记录带 url 与原因', `${first.key}: ${first.message.slice(0, 40)}`);
  } else if (layer.failures.length === 0) {
    ok('无失败（baseUrl 可达）');
  } else {
    bad('失败记录缺字段', JSON.stringify(first));
  }

  layer.dispose();
}

// ───────────────────────── 8. 部分失败：坏一件，其余照常 ─────────────────────────

console.log('\n── 部分失败：3 件里 1 件坏掉，另外 2 件必须照常出现 ──');
{
  const parseFrom = async (url) => {
    const rel = url.replace(/^\.?\//, '');
    // 故意让 wok 抛错（模拟"这个 GLB 被换成损坏文件"）
    if (rel.includes('wok')) throw new Error('注入的损坏资产');
    const file = join(ROOT, 'public', rel);
    const buf = readFileSync(file);
    return loader.parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '');
  };

  const scene = new THREE.Scene();
  const layer = new props.PropLayer(scene, { baseUrl: '', parseFrom });
  const result = await layer.load([
    { key: 'prop-zongzi', pos: [0, 0, 0] },
    { key: 'prop-wok', pos: [1, 0, 0] },
    { key: 'prop-steamer', pos: [2, 0, 0] },
  ]);

  if (result.loaded.length === 2 && result.failed.length === 1) {
    ok('坏一件后另外两件照常加载', `loaded=${result.loaded.length} failed=${result.failed.length}`);
  } else {
    bad('部分失败处理不对', `loaded=${result.loaded.length} failed=${result.failed.length}`);
  }
  if (result.failed[0]?.key === 'prop-wok' && /注入的损坏资产/.test(result.failed[0].message)) {
    ok('失败记录指出了具体是哪一件、什么原因', `${result.failed[0].key}: ${result.failed[0].message}`);
  } else {
    bad('失败记录不对', JSON.stringify(result.failed));
  }
  if (layer.count === 2) ok('场景里实际只摆了 2 件（坏的那件没塞进去）', String(layer.count));
  else bad('场景里的件数不对', String(layer.count));

  layer.dispose();
}

// ───────────────────────── 9. 未登记的 key 有明确错误 ─────────────────────────

console.log('\n── 未登记的 key ──');
{
  const scene = new THREE.Scene();
  const layer = new props.PropLayer(scene, { baseUrl: '' });
  const result = await layer.load([{ key: 'prop-does-not-exist', pos: [0, 0, 0] }]);
  if (result.failed.length === 1 && /未在 kitchen-props 登记/.test(result.failed[0].message)) {
    ok('未登记的 key 给出明确错误', result.failed[0].message);
  } else {
    bad('未登记 key 的错误不明确', JSON.stringify(result.failed));
  }
  layer.dispose();
}

// ───────────────────────── 8. 摆位表落在后厨内 + 每件都有东西托着 ─────────────────────────

console.log('\n── 摆位表 ──');
{
  const INNER_X = 3.4; // 墙内表面 3.5 - 半厚 0.1
  const INNER_Z = 5.9;
  let outside = 0;
  for (const p of props.KITCHEN_PROP_PLACEMENTS) {
    if (Math.abs(p.pos[0]) > INNER_X || Math.abs(p.pos[2]) > INNER_Z || p.pos[1] < 0) {
      outside++;
      bad(`${p.key} 摆位越界`, `[${p.pos.join(', ')}]`);
    }
  }
  if (outside === 0) ok(`全部 ${props.KITCHEN_PROP_PLACEMENTS.length} 条摆位都在后厨内部`);

  // ═══ 每件道具的 y 必须有实心盒托着 ═══
  //
  // 为什么必须有这条：`Room.seats` 只是座位定义、**不产生几何**。
  // 实测第一版把粽子摆在"板凳面"（y=0.42），画面里它直接落到地上 ——
  // 因为后厨根本没有板凳模型。同理墙上没有挂钩几何，围裙不能挂在空中。
  // 这类错误肉眼看截图才发现，所以把它变成断言。
  //
  // 注意 `static` **和** `props` 都要算：可推动的周转箱是 `Room.props`（动态刚体），
  // 不在 `static` 里。只查 static 会把"放在箱子上"误判成悬空（实测踩过）。
  const { JIAHAO_KITCHEN } = await import(tsUrl('rooms/jiahao-kitchen.ts'));
  const toBox = (pos, size, mat) => ({
    mat,
    minX: pos[0] - size[0] / 2,
    maxX: pos[0] + size[0] / 2,
    minZ: pos[2] - size[2] / 2,
    maxZ: pos[2] + size[2] / 2,
    topY: pos[1] + size[1] / 2,
  });
  const boxes = [
    ...JIAHAO_KITCHEN.static.filter((s) => s.type === 'box').map((s) => toBox(s.pos, s.size, s.mat)),
    ...JIAHAO_KITCHEN.props.map((s) => toBox(s.pos, s.size, s.mat)),
  ];

  let unsupported = 0;
  for (const p of props.KITCHEN_PROP_PLACEMENTS) {
    const [x, y, z] = p.pos;
    // 容差 6cm：台面/架板的厚度是 6cm 量级，顶面高度有浮点误差
    const support = boxes.find(
      (b) =>
        x >= b.minX - 0.02 &&
        x <= b.maxX + 0.02 &&
        z >= b.minZ - 0.02 &&
        z <= b.maxZ + 0.02 &&
        Math.abs(b.topY - y) < 0.06,
    );
    if (!support) {
      unsupported++;
      // 给出"离它最近的顶面"方便修：直接说该改成多少
      const near = boxes
        .filter((b) => x >= b.minX - 0.02 && x <= b.maxX + 0.02 && z >= b.minZ - 0.02 && z <= b.maxZ + 0.02)
        .map((b) => b.topY)
        .sort((a, b) => Math.abs(a - y) - Math.abs(b - y))[0];
      bad(
        `${p.key} 的 y=${y} 没有实心盒托着（会悬空/落地）`,
        near === undefined ? '该位置下方没有任何盒' : `该位置最近的顶面是 ${near.toFixed(2)}`,
      );
    }
  }
  if (unsupported === 0) {
    ok(`${props.KITCHEN_PROP_PLACEMENTS.length} 条摆位全部有实心盒托着（不会悬空/落地）`);
  }
}

// ───────────────────────── 汇总 ─────────────────────────

const totalTris = [...measured.values()].reduce((n, m) => n + m.triangles, 0);
const totalBytes = [...measured.values()].reduce((n, m) => n + m.bytes, 0);
const totalMeshes = [...measured.values()].reduce((n, m) => n + m.meshes, 0);

console.log('\n── 实测合计 ──');
console.log(`  解析成功      ${measured.size} / ${allEntries.length} 件`);
console.log(`  三角面合计    ${totalTris.toLocaleString('en-US')}`);
console.log(`  字节合计      ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
console.log(`  mesh 数合计   ${totalMeshes}（= drawCall 增量，每件 1 个 mesh）`);
console.log(`  近景档位      ${nearProps.length} 件 / ${nearTris.toLocaleString('en-US')} 三角面`);
console.log(`  远景档位      ${farProps.length} 件 / ${farTris.toLocaleString('en-US')} 三角面（${(ratio * 100).toFixed(1)}%）`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
