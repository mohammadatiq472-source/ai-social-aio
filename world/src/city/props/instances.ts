/**
 * 街道设施实例化（T-016 初版，T-034 改为读注册表 GLB，2026-11-26）。
 *
 * 为什么实例化：福田全部设施有几千个，逐个 Mesh 会产生同等量级 drawCall。
 * 按 (kind, variant) 分组后，每种外观 1 个 drawCall、几何只上传一次。
 *
 * T-034 起几何来源换成**注册表的 street 组件 GLB**（`world/assets/city/kit/street/<id>/vN.glb`，
 * 经 `kit-gltf.ts` 加载）。代码版 `meshes.ts` 的几何已删除，只留三角预算表做门禁。
 *
 * 规则：
 * - 本层接 lamp / pole / bin / hydrant / bench / tree；`parked` 由别的层接（counts 记 0）；
 * - 材质直接用 kit 资产自带的（带顶点色的共享 MeshStandardMaterial），不再自造颜色；
 * - 阴影：lamp / pole / bench / tree 投，bin / hydrant 不投（太小）；receiveShadow 全关；
 * - **GLB 缺失 = 整层不挂**：任何一个要用的 street 模块没加载到就 console.warn 并返回空层，不退回代码几何；
 * - 预算：福田 ≤ 16 drawCall、≤ 1.6M 三角（W-034 起，见 `PROP_BUDGET` 注释）；
 * - 资产所有权归 `kitAssets`（场景卸载时由 disposeKitAssets 统一释放）：本层的 dispose 只移除实例，不 dispose 共享几何/材质。
 */

import * as THREE from 'three';
import type { KitAssetMap } from '../kit-gltf';
import { kitAssetKey } from '../kit-gltf';
import type { KitRegistry } from '../kit-registry';
import type { PropKind, PropPlacement } from './placement';

/**
 * 本任务实例化的种类（= registry 里的 street 模块 id）。
 *
 * **顺序有意义（W-034）**：`tree` 放**最后**。瓦片路径 `buildTileStreetProps` 逐 mesh 过预算、
 * 超了就 `break`，而 mesh 按 kind 名字典序挂（`props-bench#…`、`props-bin#…`… 最后 `props-tree#…`）。
 * 把 tree 排最后 = 预算触顶时**先砍树**，不挤掉 lamp/bin/bench/hydrant——这是可解释的取舍：
 * 树是街景主体但数量最大（futian 4163 棵），砍几棵比砍路灯/垃圾桶观感损失小。
 */
export const INSTANCED_KINDS = ['lamp', 'pole', 'bin', 'hydrant', 'bench', 'tree'] as const;
export type InstancedPropKind = typeof INSTANCED_KINDS[number];

/** 本任务跳过、由别的层接的种类（counts 里记 0）。W-034 起 tree 已接，只剩 parked。 */
export const SKIPPED_KINDS: readonly PropKind[] = ['parked'];

/** 哪些种类投影（任务给定：垃圾桶 / 消防栓太小，不投）。 */
export const PROP_SHADOW_CAST: Record<InstancedPropKind, boolean> = {
  lamp: true, pole: true, bench: true, bin: false, hydrant: false, tree: true,
};

/**
 * 福田样板预算（W-034 校准，不许自己放宽）。
 *
 * 为什么是 1.6M / 16（2026-12-11 实测，futian 单 JSON 全城 `placeStreetProps`）：
 * - 树 4163 棵 × 320 三角/棵 = **1,332,160 三角**；其它五类合计约 6 万三角；
 * - 合计约 1.39M，取 1.6M 留 ~15% 余量（树是街景主体，真实行道树密度，不能砍）；
 * - drawCall：tree 有 3 个外观变体（v1/v2/v3）+ 其它约 8 个 = 约 11，取 16 留余量；
 * - **registry 无 lod 变体**：`tree` 模块 v1/v2/v3 是 3 个外观变体、**都是 320 三角**，
 *   没有更低模可退，所以只能提预算（方案 A）。旧值 250k 会被树撑爆 5.3×。
 */
export const PROP_BUDGET = { drawCalls: 16, triangles: 1_600_000 } as const;

export interface PropLayer {
  group: THREE.Group;
  /** 每种设施实际放下的数量；parked 恒为 0（tree 已接，W-034）。 */
  counts: Record<string, number>;
  triangles: number;
  drawCalls: number;
  /** 均匀抽 n 个已放下实例的位置（给 T-018 抽查贴地）。 */
  sample(n: number): { kind: string; x: number; z: number }[];
  dispose(): void;
}

export interface PropLayerOptions {
  maxPerKind?: number;
  /** kit 资产表（键 `moduleId#variant`）。缺省 = 没有资产 → 空层 + warn。 */
  assets?: KitAssetMap;
  /** kit 注册表（提供变体数量与三角预算）。缺省时用默认 1 变体。 */
  registry?: KitRegistry;
}

interface Item {
  placement: PropPlacement;
  index: number;
}

function instanced(kind: PropKind): kind is InstancedPropKind {
  return (INSTANCED_KINDS as readonly string[]).includes(kind);
}

function triangleCount(geometry: THREE.BufferGeometry): number {
  return geometry.index ? geometry.index.count / 3 : geometry.getAttribute('position').count / 3;
}

/** `sample` 用的均匀抽样：跨越整个列表等距取，不依赖随机数（同输入同输出）。 */
function evenPicks(total: number, n: number): number[] {
  if (total <= 0 || n <= 0) return [];
  const picks: number[] = [];
  if (n >= total) {
    for (let i = 0; i < total; i++) picks.push(i);
    return picks;
  }
  for (let i = 0; i < n; i++) picks.push(Math.min(total - 1, Math.round((i * (total - 1)) / (n - 1 || 1))));
  return picks;
}

/** 某模块的变体文件名键（排序后 v1…vN）；没有注册表时只有 v1。 */
function variantKeys(registry: KitRegistry | undefined, kind: InstancedPropKind): string[] {
  const module = registry?.modules[kind];
  const keys = module ? Object.keys(module.file).sort() : [];
  return keys.length ? keys : ['v1'];
}

export function buildPropLayer(placements: readonly PropPlacement[], opts: PropLayerOptions = {}): PropLayer {
  const maxPerKind = opts.maxPerKind ?? Infinity;
  const counts: Record<string, number> = { lamp: 0, pole: 0, bin: 0, hydrant: 0, bench: 0, tree: 0, parked: 0 };
  const group = new THREE.Group();
  group.name = 'props';

  const emptyLayer = (): PropLayer => ({
    group, counts, triangles: 0, drawCalls: 0,
    sample: () => [],
    dispose: () => { group.clear(); },
  });

  const assets = opts.assets;
  if (!assets || assets.size === 0) {
    console.warn('[props] kit street 资产为空（GLB 未加载），整层不挂');
    return emptyLayer();
  }
  // 先检查要用的模块都在：缺一个就整层不挂（任务要求，不退回代码几何）。
  const variantsByKind = new Map<InstancedPropKind, string[]>();
  const missing: string[] = [];
  for (const kind of INSTANCED_KINDS) {
    const keys = variantKeys(opts.registry, kind);
    if (!keys.some(key => assets.has(kitAssetKey(kind, key)))) missing.push(kind);
    variantsByKind.set(kind, keys);
  }
  if (missing.length) {
    console.warn(`[props] kit street 资产缺失：${missing.join(', ')}（GLB 下载/导出失败），整层不挂`);
    return emptyLayer();
  }

  // 按 (kind, variant) 分组：同一外观一个 InstancedMesh。
  const groups = new Map<string, Item[]>();
  const perKind = new Map<PropKind, number>();
  for (const placement of placements) {
    if (!instanced(placement.kind)) continue;
    const used = perKind.get(placement.kind) ?? 0;
    if (used >= maxPerKind) continue;
    perKind.set(placement.kind, used + 1);
    const variants = variantsByKind.get(placement.kind)!;
    const variant = variants[placement.variant % variants.length]!;
    const key = `${placement.kind}#${variant}`;
    const list = groups.get(key);
    if (list) list.push({ placement, index: used });
    else groups.set(key, [{ placement, index: used }]);
  }

  let triangles = 0;
  const all: Item[] = [];
  const axis = new THREE.Vector3(0, 1, 0);
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3(1, 1, 1);
  const matrix = new THREE.Matrix4();

  for (const [key, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const [kind] = key.split('#') as [InstancedPropKind, string];
    const asset = assets.get(key);
    if (!asset) continue;
    const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, items.length);
    mesh.name = `props-${key}`;
    items.forEach((item, i) => {
      position.set(item.placement.x, 0, item.placement.z);
      quaternion.setFromAxisAngle(axis, item.placement.yaw);
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(i, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = PROP_SHADOW_CAST[kind];
    mesh.receiveShadow = false;
    group.add(mesh);
    triangles += triangleCount(asset.geometry) * items.length;
    counts[kind] = (counts[kind] ?? 0) + items.length;
    all.push(...items);
  }

  return {
    group,
    counts,
    triangles,
    drawCalls: group.children.length,
    sample(n: number): { kind: string; x: number; z: number }[] {
      return evenPicks(all.length, n).map((i) => ({
        kind: all[i]!.placement.kind, x: all[i]!.placement.x, z: all[i]!.placement.z,
      }));
    },
    dispose(): void {
      // 几何/材质是 kitAssets 的共享资产，由 disposeKitAssets 统一释放；这里只脱离场景。
      group.clear();
    },
  };
}