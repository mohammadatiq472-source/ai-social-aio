/**
 * GLB kit 资产加载（Blender 导出 → three.js，2026-11-24）。
 *
 * 为什么单独一层：`kit-registry.ts` 只管"有哪些模块/预算"，`kit-instances.ts` 只管
 * "摆放表 → InstancedMesh"；这一层把 registry 里的文件路径变成可渲染的几何 + 材质。
 * 三者合起来才是完整通道：Blender 集合 → GLB → registry.json → InstancedMesh。
 *
 * 纪律：
 * - 一个 GLB 里可能有多个 mesh（作者把模块拆件建模），这里按**世界矩阵压平后合并**
 *   成一份几何，运行时才可能是"一个变体 1 个 drawCall"。
 * - 带 COLOR_0 的 GLB 用 `vertexColors: true` 的共享材质；否则用 GLB 自带材质克隆。
 * - 任何文件失败只跳过该模块（城市照常加载），不抛到启动路径上。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { KitModule, KitRegistry } from './kit-registry';

export interface KitAsset {
  geometry: THREE.BufferGeometry;
  /**
   * 主材质（= `materials[0]`）。向后兼容：所有只接单材质的调用方（props/street-kit/旧拼楼器）
   * 继续用它，行为逐字节不变。
   */
  material: THREE.Material;
  /**
   * 该资产的全部材质（W-021）。多材质 GLB（如 `cs_shutter` 的卷帘+框/槛/楣、
   * `crt_facade_block` 的石材+玻璃）合并后几何带 groups，材质按 primitive 顺序排列。
   * 单材质资产时长度 1、与 `material` 同一引用。
   */
  materials: THREE.Material[];
  /**
   * 是否要求反射（W-021）：Blender 在 mesh 上打的 `kit_reflection` 自定义属性
   * （导出为 glTF node extras → GLTFLoader 落到 `userData.kit_reflection`）。
   * 以前没人读、是死属性；这里读出来挂到资产上，供反射探针消费。
   */
  reflection: boolean;
}

export type KitAssetMap = Map<string, KitAsset>;

export const kitAssetKey = (moduleId: string, variant: string): string => `${moduleId}#${variant}`;

type LoadGlb = (url: string) => Promise<THREE.Object3D>;

/**
 * 默认 GLB 加载器。
 *
 * **必须注册 MeshoptDecoder**（2026-12-08 实测）：
 * Tripo 导出的 GLB 把 `EXT_meshopt_compression` 标成 **required**。
 * 裸 `GLTFLoader` 会抛 "setMeshoptDecoder must be called before loading
 * compressed files"，而这个错误被 `loadKitAssets` 的 catch 吞掉 →
 * 模块静默缺失（城市照常显示，只是少了那个地标，极难发现）。
 *
 * 与 `src/assets/loader.ts`（角色那条线）同一套做法，那边早就注册了。
 */
const defaultLoad: LoadGlb = async (url) => {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync(url);
  return gltf.scene;
};

function materialFor(geometry: THREE.BufferGeometry, sources: THREE.Material[]): THREE.Material | THREE.Material[] {
  const hasColor = geometry.getAttribute('color') !== undefined;
  if (hasColor) {
    // 顶点色模块统一用同一份标准材质：不同模块共享，drawCall 只由变体数决定。
    return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.05 });
  }
  // 逐材质克隆（多材质 GLB 的框/玻璃件各用各的材质，不再被"取第一个"吞掉）。
  // 单材质时返回单值，保持旧调用方 `asset.material` 的语义。
  const cloned = sources.length ? sources.map(material => material.clone()) : [];
  if (cloned.length === 1) return cloned[0]!;
  if (cloned.length === 0) return new THREE.MeshStandardMaterial({ color: 0x8a8f96, roughness: 0.7 });
  return cloned;
}

/**
 * 把 GLB 场景里的 mesh 压平成一份几何（W-021：多 mesh / 多材质要正确合并）。
 *
 * 旧实现的两个坑（实测）：
 * 1. 直接 `mergeGeometries(parts, false)`：贴图件带 `uv`、框/玻璃件不带 `uv`，
 *    属性集不一致 → merge 返回 null → `flatten` 返回 null → 整件资产被 `loadKitAssets` 丢弃。
 * 2. `material ??= 第一份`：多材质 GLB 只剩第一个材质，框/玻璃被贴上卷帘/石材贴图。
 *
 * 现在：先按 union 补齐属性（缺 `uv` 补零、缺 `color` 补白），`useGroups=true` 保留材质分组，
 * 并收集**全部**材质（按引用去重，保持 primitive 顺序）。
 */
function flatten(scene: THREE.Object3D): {
  geometry: THREE.BufferGeometry;
  materials: THREE.Material[];
  reflection: boolean;
} | null {
  const parts: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  let reflection = false;
  scene.updateMatrixWorld(true);
  scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!(mesh as unknown as { isMesh?: boolean }).isMesh || !mesh.geometry) return;
    if ((mesh.userData as { kit_reflection?: unknown } | undefined)?.kit_reflection) reflection = true;
    const geometry = mesh.geometry.clone();
    geometry.applyMatrix4(mesh.matrixWorld);
    // mergeGeometries 要求属性集合一致：统一只留 position/normal/color/uv 里实际存在的。
    for (const name of Object.keys(geometry.attributes)) {
      if (!['position', 'normal', 'color', 'uv'].includes(name)) geometry.deleteAttribute(name);
    }
    parts.push(geometry);
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of list) {
      if (material && !materials.includes(material)) materials.push(material);
    }
  });
  if (!parts.length) return null;

  // 按 union 补齐属性：不同子 mesh 的 uv/color 有无不一致会让 mergeGeometries 直接失败。
  const names = new Set<string>();
  for (const part of parts) for (const name of Object.keys(part.attributes)) names.add(name);
  const itemSizeOf: Record<string, number> = { position: 3, normal: 3, color: 3, uv: 2 };
  const fillOf: Record<string, number> = { color: 1, uv: 0 }; // 缺 color 补白(1)，缺 uv 补零(0)
  for (const part of parts) {
    const count = part.getAttribute('position').count;
    for (const name of names) {
      if (part.getAttribute(name)) continue;
      const itemSize = itemSizeOf[name] ?? 3;
      const fill = fillOf[name] ?? 0;
      const array = new Float32Array(count * itemSize).fill(fill);
      part.setAttribute(name, new THREE.BufferAttribute(array, itemSize));
    }
  }

  // useGroups 只在真有多材质时开：单材质多零件（zsml 外壳、street kit）若也建 groups，
  // 渲染器会按组各画一次，drawCall 会成倍涨（W-021 Lead 复核补）。
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, materials.length > 1);
  if (!merged) {
    for (const part of parts) part.dispose();
    return null;
  }
  for (const part of parts) if (part !== merged) part.dispose();
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return { geometry: merged, materials, reflection };
}

/**
 * 读 registry → 逐个变体下载 GLB → 合并几何。
 *
 * `moduleFilter` 让调用方只加载要用的模块（例如瓦片场景先只接屋顶件），
 * 没加载的模块不会产生网络请求。
 */
export async function loadKitAssets(
  registry: KitRegistry,
  baseUrl: string,
  options: { filter?: (id: string, module: KitModule) => boolean; load?: LoadGlb } = {},
): Promise<KitAssetMap> {
  const assets: KitAssetMap = new Map();
  const load = options.load ?? defaultLoad;
  const jobs: Promise<void>[] = [];
  for (const [moduleId, module] of Object.entries(registry.modules)) {
    if (options.filter && !options.filter(moduleId, module)) continue;
    for (const [variant, file] of Object.entries(module.file)) {
      const baseURI = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
      const url = new URL(`${baseUrl.replace(/\/$/, '')}/${file}`, baseURI).href;
      jobs.push(load(url).then((scene) => {
        const flat = flatten(scene);
        if (!flat) return;
        const made = materialFor(flat.geometry, flat.materials);
        const materials = Array.isArray(made) ? made : [made];
        assets.set(kitAssetKey(moduleId, variant), {
          geometry: flat.geometry,
          material: materials[0]!,
          materials,
          reflection: flat.reflection,
        });
      }).catch((error: unknown) => {
        // 单个 GLB 坏/404 不拖垮城市：记账到控制台即可（生产环境看不到也不影响画面）。
        console.warn(`[kit] 跳过 ${moduleId}.${variant}:`, error);
      }));
    }
  }
  await Promise.all(jobs);
  return assets;
}

/** 释放加载出来的几何/材质（场景切换时调用）。 */
export function disposeKitAssets(assets: KitAssetMap): void {
  const released = new Set<THREE.BufferGeometry>();
  const releasedMaterials = new Set<THREE.Material>();
  for (const asset of assets.values()) {
    if (!released.has(asset.geometry)) {
      released.add(asset.geometry);
      asset.geometry.dispose();
    }
    for (const material of asset.materials) {
      if (releasedMaterials.has(material)) continue;
      releasedMaterials.add(material);
      material.dispose();
    }
  }
  assets.clear();
}