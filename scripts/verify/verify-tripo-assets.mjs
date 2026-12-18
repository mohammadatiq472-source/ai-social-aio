/**
 * Tripo 资产入库验收（静态 + 浏览器）。
 *
 * 验收对象（三个真实消耗过 Tripo 积分的资产）：
 *   landmark/chunsun/v1.glb  春笋地标塔    预算 20,000 三角 / 500 KB
 *   ground/qilou/v1.glb      广州骑楼      预算 15,000 三角 / 350 KB
 *   vehicles/sedan-tripo.glb 轿车          预算 12,000 三角 / 250 KB
 *
 * 静态断言（不需要 dev server）：
 *   1. GLB 容器合法（magic/version/长度/chunk 对齐），JSON 能解析；
 *   2. 三角数、材质数、贴图张数与尺寸在预算内；
 *   3. 文件大小在预算内；
 *   4. registry.json 的条目与磁盘文件互相自洽（路径、三角、bounds、budget）。
 *
 * 浏览器断言（dev 5200 可达时才跑）：
 *   5. 用**真实** GLTFLoader 路径加载三个 GLB，三角数/材质数与静态一致；
 *   6. `EXT_meshopt_compression` 是否被 kit 运行时支持 —— 这是本任务发现的阻塞项：
 *      `world/src/city/kit-gltf.ts` 的 defaultLoad 不注册 MeshoptDecoder，
 *      而 Tripo 的 GLB 把 meshopt 标成 required。所以这里**分别**用裸加载器和
 *      注册了解码器的加载器各跑一遍，把事实记下来（而不是让它静默失败）。
 *
 * 用法：
 *     node scripts/verify/verify-tripo-assets.mjs
 *     node scripts/verify/verify-tripo-assets.mjs --url http://127.0.0.1:5200
 *     node scripts/verify/verify-tripo-assets.mjs --no-browser
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KIT_ROOT = join(ROOT, 'world/assets/city/kit');
const VEHICLES_ROOT = join(ROOT, 'world/assets/vehicles');

const args = process.argv.slice(2);
const urlArg = args.indexOf('--url');
const BASE = urlArg >= 0 ? args[urlArg + 1] : 'http://127.0.0.1:5200';
const SKIP_BROWSER = args.includes('--no-browser');
/** 把"kit 运行时缺 MeshoptDecoder"从记录升级为硬断言（Lead 补上注册后用）。 */
const strictLoadable = args.includes('--strict-loadable');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark} ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

// ---------------------------------------------------------------- GLB 解析

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/** 解析 GLB 容器。返回 { json, bin, declaredLength, chunks }；结构不合法直接抛。 */
function parseGlb(buffer, label) {
  if (buffer.length < 12) throw new Error(`${label}: 不足 12 字节`);
  const magic = buffer.readUInt32LE(0);
  const version = buffer.readUInt32LE(4);
  const declaredLength = buffer.readUInt32LE(8);
  if (magic !== GLB_MAGIC) throw new Error(`${label}: magic 不是 glTF（0x${magic.toString(16)}）`);
  if (version !== 2) throw new Error(`${label}: 只支持 glTF 2.0，读到 ${version}`);
  if (declaredLength !== buffer.length) {
    throw new Error(`${label}: 头部声明 ${declaredLength} 字节，实际 ${buffer.length}`);
  }
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    if (offset + 8 + length > buffer.length) {
      throw new Error(`${label}: chunk 越界（type=0x${type.toString(16)} len=${length}）`);
    }
    chunks.push({ type, offset: offset + 8, length });
    offset += 8 + length;
  }
  const jsonChunk = chunks.find(chunk => chunk.type === CHUNK_JSON);
  if (!jsonChunk) throw new Error(`${label}: 没有 JSON chunk`);
  const binChunk = chunks.find(chunk => chunk.type === CHUNK_BIN);
  return {
    json: JSON.parse(buffer.subarray(jsonChunk.offset, jsonChunk.offset + jsonChunk.length).toString('utf8')),
    bin: binChunk ? buffer.subarray(binChunk.offset, binChunk.offset + binChunk.length) : null,
    declaredLength,
    chunks,
    jsonLength: jsonChunk.length,
  };
}

function countTriangles(gltf) {
  let total = 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      if ((primitive.mode ?? 4) !== 4 || primitive.indices === undefined) continue;
      total += Math.floor(gltf.accessors[primitive.indices].count / 3);
    }
  }
  return total;
}

/** 从 JPEG 字节里读 SOF 尺寸（不依赖图像库）。 */
function jpegSize(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i += 1; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    const segment = bytes.readUInt16BE(i + 2);
    if (segment <= 0) break;
    i += 2 + segment;
  }
  return null;
}

/** 贴图清单：每张图的字节数与像素尺寸。 */
function inspectImages(gltf, bin, label) {
  const images = [];
  for (const [index, image] of (gltf.images ?? []).entries()) {
    if (image.bufferView === undefined) {
      images.push({ index, name: image.name ?? `image${index}`, external: true, uri: image.uri });
      continue;
    }
    const view = gltf.bufferViews[image.bufferView];
    const start = view.byteOffset ?? 0;
    const bytes = bin.subarray(start, start + view.byteLength);
    images.push({
      index,
      name: image.name ?? `image${index}`,
      mimeType: image.mimeType,
      bytes: view.byteLength,
      size: image.mimeType === 'image/jpeg' ? jpegSize(bytes) : null,
    });
  }
  return images;
}

/** bufferView 的 byteOffset + byteLength 必须落在 BIN 内，且 buffer 0 的 byteLength 对得上。 */
function containerProblems(gltf, bin, label) {
  const problems = [];
  if (!bin) return problems;
  if (gltf.buffers?.[0]?.byteLength !== undefined && gltf.buffers[0].byteLength > bin.length) {
    problems.push(`${label}: buffers[0].byteLength ${gltf.buffers[0].byteLength} > BIN ${bin.length}`);
  }
  for (const [index, view] of (gltf.bufferViews ?? []).entries()) {
    if ((view.buffer ?? 0) !== 0) continue;
    const start = view.byteOffset ?? 0;
    if (start + view.byteLength > bin.length) {
      problems.push(`${label}: bufferView[${index}] 越界（${start}+${view.byteLength} > ${bin.length}）`);
    }
    if (start % 4 !== 0) problems.push(`${label}: bufferView[${index}] byteOffset ${start} 未 4 对齐`);
    const extension = view.extensions?.EXT_meshopt_compression;
    if (extension && (extension.buffer ?? 0) === 0) {
      const offset = extension.byteOffset ?? 0;
      if (offset + extension.byteLength > bin.length) {
        problems.push(`${label}: meshopt[${index}] 越界（${offset}+${extension.byteLength} > ${bin.length}）`);
      }
    }
  }
  return problems;
}

// ------------------------------------------------------------- 资产清单

const ASSETS = [
  {
    key: 'chunsun',
    label: '地标 春笋',
    path: join(KIT_ROOT, 'landmark/chunsun/v1.glb'),
    rel: 'landmark/chunsun/v1.glb',
    registry: 'kit',
    moduleId: 'lm_chunsun',
    budget: { triangles: 20000, bytes: 500 * 1024 },
    texture: 1024,
    expectTriangles: 15213,
  },
  {
    key: 'qilou',
    label: '街景 骑楼',
    path: join(KIT_ROOT, 'ground/qilou/v1.glb'),
    rel: 'ground/qilou/v1.glb',
    registry: 'kit',
    moduleId: 'qilou',
    budget: { triangles: 15000, bytes: 350 * 1024 },
    texture: 1024,
    expectTriangles: 11202,
  },
  {
    key: 'sedan-tripo',
    label: '车辆 轿车',
    path: join(VEHICLES_ROOT, 'sedan-tripo.glb'),
    rel: 'sedan-tripo.glb',
    registry: 'vehicles',
    moduleId: 'sedan-tripo',
    budget: { triangles: 12000, bytes: 250 * 1024 },
    texture: 512,
    expectTriangles: 9836,
  },
];

// ------------------------------------------------------------- 静态验收

const parsed = new Map();
for (const asset of ASSETS) {
  const exists = existsSync(asset.path);
  check(`${asset.label}：文件存在`, exists, asset.rel);
  if (!exists) continue;
  const buffer = readFileSync(asset.path);
  let info;
  try {
    info = parseGlb(buffer, asset.rel);
  } catch (error) {
    check(`${asset.label}：GLB 容器合法`, false, error.message);
    continue;
  }
  parsed.set(asset.key, info);
  const triangles = countTriangles(info.json);
  const materials = (info.json.materials ?? []).length;
  const images = inspectImages(info.json, info.bin, asset.rel);
  const problems = containerProblems(info.json, info.bin, asset.rel);

  check(`${asset.label}：GLB 容器合法`, problems.length === 0,
    problems.length ? problems : `${info.chunks.length} chunks, JSON ${info.jsonLength}B`);
  check(`${asset.label}：三角数 ≤ ${asset.budget.triangles}`, triangles <= asset.budget.triangles,
    `${triangles}`);
  check(`${asset.label}：三角数与入库时一致`, triangles === asset.expectTriangles,
    `${triangles} vs ${asset.expectTriangles}`);
  check(`${asset.label}：单材质（1 个 drawCall）`, materials === 1, materials);
  check(`${asset.label}：只有 1 张内嵌贴图`, images.length === 1 && !images[0]?.external,
    images.map(image => ({ mime: image.mimeType, bytes: image.bytes, size: image.size })));
  const texture = images[0];
  check(`${asset.label}：贴图长边 = ${asset.texture}`, texture?.size?.width === asset.texture
    && texture?.size?.height === asset.texture, texture?.size);
  const bytes = statSync(asset.path).size;
  check(`${asset.label}：文件 ≤ ${Math.round(asset.budget.bytes / 1024)} KB`, bytes <= asset.budget.bytes,
    `${bytes} B = ${(bytes / 1024).toFixed(1)} KB`);

  // 贴图占比（这是"压贴图"策略的依据，回归时能立刻看出退化）
  const textureBytes = images.reduce((sum, image) => sum + (image.bytes ?? 0), 0);
  check(`${asset.label}：贴图占比 < 85%`, textureBytes / bytes < 0.85,
    `${((textureBytes / bytes) * 100).toFixed(1)}%`);

  asset._measured = { triangles, materials, bytes, images, textureBytes, gltf: info.json };
}

// --------------------------------------------------------- registry 验收

const kitRegistryPath = join(KIT_ROOT, 'registry.json');
const vehiclesRegistryPath = join(VEHICLES_ROOT, 'registry.json');
const kitRegistry = JSON.parse(readFileSync(kitRegistryPath, 'utf8'));
const vehiclesRegistry = JSON.parse(readFileSync(vehiclesRegistryPath, 'utf8'));

check('kit registry 是 v2', kitRegistry.version === 2, kitRegistry.version);
check('kit registry 模块数 ≥ 105（新增后应更多）', Object.keys(kitRegistry.modules).length >= 107,
  Object.keys(kitRegistry.modules).length);

for (const asset of ASSETS.filter(item => item.registry === 'kit')) {
  const entry = kitRegistry.modules[asset.moduleId];
  check(`registry：${asset.moduleId} 存在`, Boolean(entry), asset.moduleId);
  if (!entry) continue;
  check(`registry：${asset.moduleId} 文件路径`, entry.file?.v1 === asset.rel, entry.file);
  check(`registry：${asset.moduleId} 路径在 category 目录下`,
    entry.file.v1.startsWith(`${entry.category}/`), `${entry.category} vs ${entry.file.v1}`);
  check(`registry：${asset.moduleId} 三角数与 GLB 一致`,
    entry.triangles === asset._measured?.triangles, `${entry.triangles} vs ${asset._measured?.triangles}`);
  check(`registry：${asset.moduleId} triangles ≤ budget`,
    entry.triangles <= entry.budget, `${entry.triangles} ≤ ${entry.budget}`);
  check(`registry：${asset.moduleId} budget ≤ 任务预算`,
    entry.budget <= asset.budget.triangles, `${entry.budget} ≤ ${asset.budget.triangles}`);
  // bounds 是 Blender Z-up 口径：min[1] 应是 GLB 的 Z，min[2] 应是 GLB 的 Y（高度）
  const bounds = entry.bounds;
  const glbHeight = asset._measured ? null : null;
  check(`registry：${asset.moduleId} bounds 三元组合法`,
    Array.isArray(bounds?.min) && Array.isArray(bounds?.max)
      && bounds.min.length === 3 && bounds.max.length === 3
      && bounds.min.every((value, index) => Number.isFinite(value) && value <= bounds.max[index]),
    bounds);
  check(`registry：${asset.moduleId} bounds 高度在 Z-up 的第 3 位（不是第 2 位）`,
    bounds && bounds.max[2] > bounds.max[1],
    { max: bounds?.max, hint: 'Blender Z-up：height 应在 index 2' });
  check(`registry：${asset.moduleId} 材质名与 GLB 一致`,
    JSON.stringify(entry.materials ?? []) === JSON.stringify(
      (asset._measured?.gltf.materials ?? []).map(material => material.name)),
    { registry: entry.materials, glb: (asset._measured?.gltf.materials ?? []).map(m => m.name) });
}

const vehicleEntry = vehiclesRegistry.tripoModels?.['sedan-tripo'];
check('vehicles registry：tripoModels.sedan-tripo 存在', Boolean(vehicleEntry), vehiclesRegistry.tripoModels);
if (vehicleEntry) {
  check('vehicles registry：文件路径', vehicleEntry.file === 'sedan-tripo.glb', vehicleEntry.file);
  check('vehicles registry：三角数与 GLB 一致',
    vehicleEntry.triangles === ASSETS.find(item => item.key === 'sedan-tripo')?._measured?.triangles,
    vehicleEntry.triangles);
  check('vehicles registry：triangles ≤ 12000', vehicleEntry.triangles <= 12000, vehicleEntry.triangles);
  check('vehicles registry：bounds 高度在 index 2（Z-up）',
    vehicleEntry.bounds.max[2] > vehicleEntry.bounds.max[1], vehicleEntry.bounds);
}

// 现有 105 个模块不该被我改动：抽查几个已知值
const UNTOUCHED = { shopfront_a: 240, roof_ac: 84, lamp: 56, lm_pafc_pillar: 52 };
for (const [id, triangles] of Object.entries(UNTOUCHED)) {
  const entry = kitRegistry.modules[id];
  check(`registry：既有模块 ${id} 未被改动`, entry?.triangles === triangles, entry?.triangles);
}

// --------------------------------------------------------- 浏览器验收

async function browserChecks() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (error) {
    check('浏览器验收：playwright 可用', false, String(error.message ?? error));
    return;
  }
  let launchOptions;
  try {
    const helper = await import('../../world/tools/chromium.mjs');
    launchOptions = helper.chromiumLaunchOptions();
  } catch (error) {
    check('浏览器验收：找到 Chromium', false, String(error.message ?? error));
    return;
  }
  const reachable = await fetch(BASE, { signal: AbortSignal.timeout(4000) })
    .then(response => response.ok).catch(() => false);
  if (!reachable) {
    console.log(`SKIP 浏览器验收（${BASE} 不可达；用 --url 指定，或先起 dev 5200）`);
    return;
  }

  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${BASE}/?scene=futian`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  // 三个 GLB 都按 assets/ 下的真实 URL 加载（与运行时同一份字节）
  const urls = ASSETS.map(asset => asset.registry === 'kit'
    ? `assets/city/kit/${asset.rel}`
    : `assets/vehicles/${asset.rel}`);

  // 注意：page.evaluate 的第一个参数必须是**真函数**。传字符串会被当成表达式求值，
  // 得到的是一个函数对象 → 序列化成 null（踩过：探针永远读到 null）。
  const probeFn = async (paths) => {
    const out = { done: false, bare: [], meshopt: [] };
    const stat = (gltf) => {
      let meshes = 0;
      let tris = 0;
      const mats = new Set();
      gltf.scene.traverse((object) => {
        if (!object.isMesh) return;
        meshes++;
        const geometry = object.geometry;
        tris += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3;
        const material = Array.isArray(object.material) ? object.material[0] : object.material;
        if (material) mats.add(material.name || material.uuid);
      });
      return { meshes, triangles: Math.round(tris), materials: mats.size };
    };
    try {
      const { GLTFLoader } = await import('/node_modules/three/examples/jsm/loaders/GLTFLoader.js');
      const { MeshoptDecoder } = await import('/node_modules/three/examples/jsm/libs/meshopt_decoder.module.js');
      // A) 裸加载器 = world/src/city/kit-gltf.ts 的 defaultLoad（不注册解码器）
      for (const path of paths) {
        try {
          const gltf = await new GLTFLoader().loadAsync('/' + path);
          out.bare.push({ url: path, ok: true, ...stat(gltf) });
        } catch (error) {
          out.bare.push({ url: path, ok: false, error: String((error && error.message) || error) });
        }
      }
      // B) 注册 MeshoptDecoder（assets/loader.ts 的做法）
      await MeshoptDecoder.ready;
      for (const path of paths) {
        try {
          const loader = new GLTFLoader();
          loader.setMeshoptDecoder(MeshoptDecoder);
          const gltf = await loader.loadAsync('/' + path);
          out.meshopt.push({ url: path, ok: true, ...stat(gltf) });
        } catch (error) {
          out.meshopt.push({ url: path, ok: false, error: String((error && error.message) || error) });
        }
      }
    } catch (error) {
      out.importError = String((error && error.message) || error);
    }
    out.done = true;
    return out;
  };

  let probe = null;
  try {
    probe = await page.evaluate(probeFn, urls);
  } catch (error) {
    check('浏览器：探针脚本执行完成', false, String(error.message ?? error));
    await browser.close();
    return;
  }
  await browser.close();

  check('浏览器：探针脚本执行完成', Boolean(probe?.done), probe?.importError ?? 'ok');
  if (!probe?.done) return;

  for (const [index, asset] of ASSETS.entries()) {
    const url = urls[index];
    const withDecoder = probe.meshopt.find(row => row.url === url);
    check(`浏览器：${asset.label} 注册 MeshoptDecoder 后能加载`, withDecoder?.ok === true,
      withDecoder?.error ?? `${withDecoder?.triangles} 三角 / ${withDecoder?.materials} 材质`);
    if (withDecoder?.ok) {
      check(`浏览器：${asset.label} 三角数与静态一致`,
        withDecoder.triangles === asset._measured?.triangles,
        `${withDecoder.triangles} vs ${asset._measured?.triangles}`);
      check(`浏览器：${asset.label} 合并后 1 个材质`, withDecoder.materials === 1, withDecoder.materials);
    }
    const bare = probe.bare.find(row => row.url === url);
    // 这一条守的是 **kit 运行时能不能加载这些资产**。
    //
    // 历史（2026-12-08）：Tripo 的 GLB 把 `EXT_meshopt_compression` 标成 required，
    // 而 `world/src/city/kit-gltf.ts` 的 defaultLoad 曾经是裸 GLTFLoader。
    // Lead 补上 `setMeshoptDecoder(MeshoptDecoder)` 之后，裸加载器**应该**失败、
    // 注册过的应该成功——所以这里的断言是：
    //   裸加载器失败（证明这个资产真的需要解码器，不是我们多此一举）
    //   且注册后成功（证明运行时那条路径修好了）
    // 两个条件同时成立才算通过。
    const needsDecoder = bare?.ok === false
      && String(bare.error ?? '').includes('MeshoptDecoder');
    if (strictLoadable) {
      check(`浏览器：${asset.label} 需要 Meshopt 解码器（裸加载器必须失败）`,
        needsDecoder, bare?.ok ? '裸加载器竟然成功了——资产可能没用 meshopt' : (bare?.error ?? '未知'));
      check(`浏览器：${asset.label} 注册解码器后可加载`, withDecoder?.ok === true,
        withDecoder?.ok ? `${withDecoder.triangles} 三角` : (withDecoder?.error ?? '未知'));
    } else {
      console.log(`${bare?.ok ? 'INFO' : 'NEEDS-DECODER'} 浏览器：${asset.label} 裸 GLTFLoader`
        + ` — ${bare?.ok ? `${bare.triangles} 三角` : (bare?.error ?? '未知')}`);
    }
  }

  check('浏览器：页面无 pageerror', pageErrors.length === 0, pageErrors.slice(0, 3));
}

if (SKIP_BROWSER) {
  console.log('SKIP 浏览器验收（--no-browser）');
} else {
  await browserChecks();
}

// ------------------------------------------------------------------ 汇总

const failed = results.filter(item => !item.ok);
const passed = results.length - failed.length;
console.log(`\n${passed}/${results.length} 通过`);
if (failed.length) {
  console.log('失败项：');
  for (const item of failed) console.log(`  - ${item.name}`);
  process.exitCode = 1;
}
