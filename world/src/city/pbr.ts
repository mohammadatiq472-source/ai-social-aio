/**
 * 外部贴图注册表（Tripo 手工贴图的接入点）。
 *
 * 为什么单独一个文件而不是塞进 `materials.ts`：
 * `materials.ts` 管的是"程序化生成材质"（canvas 画窗格、顶点色算 tint），
 * 这里管的是"用户从 Tripo 拿回来的 PBR 贴图"。两者的生命周期不同——
 * 前者随代码走，后者随资产走（可能只有一半、可能以后替换）。
 *
 * **核心约定：缺文件不是错误，是常态。**
 * 用户按 10 个资产逐个贴图、逐个贴回来，中间会有"只有桥面没有春茧"的阶段。
 * 所以这里用 `Promise.allSettled` 逐张加载，失败就跳过，材质层拿到 undefined
 * 就回退到原来的程序化材质。**任何一张缺失都不能让整城白屏。**
 *
 * 命名约定（与 `assets/city/materials/` 现有 CC0 贴图一致）：
 *   <key>-color.webp   反照率（sRGB）
 *   <key>-normal.webp  法线
 *   <key>-arm.webp     AO / Roughness / Metalness 打包（G=R, B=M）
 *
 * 只给 color 也能用（很多 Tripo 输出只有 albedo），normal/arm 缺失时材质
 * 仍按程序化的粗糙度/金属度参数渲染，不会变糊。
 */

import * as THREE from 'three';

/** 一套 PBR 贴图；只有 `color` 是必需的。 */
export interface PbrSet {
  color: THREE.Texture;
  normal?: THREE.Texture;
  arm?: THREE.Texture;
}

/** 贴图 key → 一套 PBR。缺失的 key 不会出现在结果里。 */
export type PbrRegistry = Readonly<Record<string, PbrSet>>;

/**
 * 已登记的外部贴图 key。
 *
 * 新增一张贴图 = 在这里加一行 + 把 3 个（或 1 个）webp 放进
 * `world/assets/city/materials/`。**不要**在材质函数里写死路径，
 * 否则"哪些贴图已经就位"就没有单一事实源了。
 */
export const PBR_KEYS = [
  // 深圳湾大桥
  'seabridge-deck',
  'seabridge-pier',
  // 春茧
  'cocoon-membrane',
  // 地标幕墙
  'facade-chunsun',
  'facade-tencent',
  // 通用立面（全城复用，最省积分）
  'facade-glass-a',
  'facade-brick',
  'facade-concrete',
  // 地面（已有 CC0，留 key 便于以后替换）
  'ground-granite',
  'ground-asphalt',
] as const;

export type PbrKey = (typeof PBR_KEYS)[number];

/** 每张贴图的平铺尺寸（米）：材质层按它设 `repeat`，保证不同资产尺度一致。 */
export const PBR_TILE_METERS: Readonly<Record<PbrKey, number>> = {
  'seabridge-deck': 4,
  'seabridge-pier': 2,
  'cocoon-membrane': 6,
  'facade-chunsun': 3,
  'facade-tencent': 3.9,
  'facade-glass-a': 3,
  'facade-brick': 2,
  'facade-concrete': 3,
  'ground-granite': 2,
  'ground-asphalt': 3,
};

const BASE = '../../assets/city/materials';

function url(key: PbrKey, kind: 'color' | 'normal' | 'arm'): string {
  return new URL(`${BASE}/${key}-${kind}.webp`, import.meta.url).href;
}

/**
 * 尝试加载一张可选贴图；失败返回 null（**不抛**）。
 *
 * 用 `fetch` 先探 HEAD 而不是直接 `loadAsync`：`TextureLoader` 在 404 时
 * 会触发 console error（dev 服务器还会把缺失路径回退成 index.html，
 * 得到一个 HTML 当图片解析的噪声日志）。先探一次能保持控制台干净，
 * 也避免"贴图缺失"被误报成"渲染故障"。
 */
async function tryLoad(
  loader: THREE.TextureLoader,
  key: PbrKey,
  kind: 'color' | 'normal' | 'arm',
): Promise<THREE.Texture | null> {
  const href = url(key, kind);
  try {
    const response = await fetch(href, { method: 'HEAD' });
    if (!response.ok) return null;
    // dev 服务器对缺失资源回退 200 text/html：content-type 不是图片就当没有。
    const type = response.headers.get('content-type') ?? '';
    if (type && !type.startsWith('image/')) return null;
  } catch {
    return null;
  }
  try {
    const texture = await loader.loadAsync(href);
    texture.colorSpace = kind === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 8;
    const meters = PBR_TILE_METERS[key];
    texture.repeat.set(1 / meters, 1 / meters);
    return texture;
  } catch {
    return null;
  }
}

/**
 * 加载全部已就位的外部贴图。
 *
 * 返回的 registry 只包含**真的加载成功**的 key。调用方用 `pbr.registry['xxx']`
 * 判断有没有，没有就走程序化材质——这是"渐进式接入"的关键：
 * 用户贴一张，场景就多一张真实材质，不需要等全部到位。
 */
export async function loadPbrRegistry(): Promise<PbrRegistry> {
  const loader = new THREE.TextureLoader();
  const entries = await Promise.all(PBR_KEYS.map(async key => {
    const color = await tryLoad(loader, key, 'color');
    // 没有反照率就没有这套贴图（normal/arm 单独存在没有意义）。
    if (!color) return null;
    const [normal, arm] = await Promise.all([
      tryLoad(loader, key, 'normal'),
      tryLoad(loader, key, 'arm'),
    ]);
    const set: PbrSet = {
      color,
      ...(normal ? { normal } : {}),
      ...(arm ? { arm } : {}),
    };
    return [key, set] as const;
  }));
  const registry: Record<string, PbrSet> = {};
  for (const entry of entries) {
    if (entry) registry[entry[0]] = entry[1];
  }
  return registry;
}

/** 释放 registry 里的所有纹理（`CityScene.dispose()` 调）。 */
export function disposePbrRegistry(registry: PbrRegistry): void {
  for (const set of Object.values(registry)) {
    set.color.dispose();
    set.normal?.dispose();
    set.arm?.dispose();
  }
}
