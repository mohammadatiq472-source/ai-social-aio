/**
 * 拼楼器统一入口（T-084）：塔楼 / 城中村（以及之后的住宅、办公）共用一套
 * **规划 → 碰撞 → 挂载** 流程，避免每加一类楼就复制一份挂载/预算/销毁代码。
 *
 * 为什么拆成三段而不是一个 `mountKitBuilders()` 全干：
 * 原 `runtime.ts#mountSingle()` 里两套拼楼器的执行顺序是「先算排除表 → 建体块/道路 → 烘焙碰撞 →
 * …… → 视觉挂载」，验收要求**画面与预算逐字节不变**，所以 API 按原顺序三段调用，
 * 只把每段里重复的循环收进本文件；调用点与相对顺序都不动。
 *
 * 行为合同（重构前后必须逐字一致）：
 * - 资产门：任何一个用到的 module#variant 缺资产 → 整体回退原体块，并打同一条 `[label] 资产不完整，…` 警告；
 * - 网格命名 `<meshPrefix><module#variant>`、`receiveShadow = true`、`castShadow` 由 builder 声明；
 * - 内芯几何先挂（`hasVertices` 为空则 dispose）、再按 module#variant 合成 InstancedMesh；
 * - 材质去重范围与原来一致（**每个 builder 内部一个 Set**，不跨 builder 合并）。
 */
import * as THREE from 'three';
import type { CityData } from './data';
import type { KitAsset, KitAssetMap } from './kit-gltf';
import { kitAssetKey } from './kit-gltf';
import type { KitRegistry } from './kit-registry';
import type { TowerKitStats } from './tower-kit';
import { towerKitCoreGeometry, towerKitCollisionGeometry, towerKitLayout } from './tower-kit';
import type { VillageKitStats } from './village-kit';
import { villageKitCoreGeometry, villageKitCollisionGeometry, villageKitLayout } from './village-kit';

/**
 * 单件组件三角：**按变体**取——优先用已加载资产的真实几何（塔楼 v10 低模比 registry 的
 * 模块级数字小几十倍），没有资产时退回 registry 的模块级三角（只用于预算估算）。
 */
export function placementTriangles(
  registry: KitRegistry,
  assets?: KitAssetMap,
): (placement: KitBuilderPlacement) => number {
  return placement => {
    const asset = assets?.get(kitAssetKey(placement.moduleId, placement.variant));
    if (asset) {
      const index = asset.geometry.index;
      return Math.round((index?.count ?? asset.geometry.getAttribute('position').count) / 3);
    }
    return registry.modules[placement.moduleId]?.triangles ?? 0;
  };
}

export interface KitBuilderPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface KitBuilderStats {
  buildingIds: string[];
  triangles: number;
  drawCalls: number;
}

export interface KitBuilderLayout<S extends KitBuilderStats> {
  placements: KitBuilderPlacement[];
  stats: S;
}

export interface KitBuilder<S extends KitBuilderStats = KitBuilderStats> {
  /** 泳道内的分类名（tower / urban_village），日志与后续统计用。 */
  category: string;
  /** 资产不全时的警告 `[<label>] 资产不完整，<assetFallback>` —— 保持与原实现可检索的同一句。 */
  label: string;
  assetFallback: string;
  meshPrefix: string;
  coreMeshName: string;
  castShadow(moduleKey: string): boolean;
  layout(data: CityData, registry: KitRegistry): KitBuilderLayout<S>;
  coreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry;
  collisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry;
}

export interface PlannedKit<S extends KitBuilderStats> {
  builder: KitBuilder<S>;
  /** 资产齐全时的布局；不齐全时为 null（保留原体块）。 */
  layout: KitBuilderLayout<S> | null;
  stats: S | null;
  /** 被组件接管的楼；调用方把这些楼 id 交给 facadeChunks/streetfront/roofGeometry 的排除表。 */
  ids: ReadonlySet<string>;
}

export interface PlanContext {
  data: CityData;
  registry: KitRegistry;
  assets: KitAssetMap;
  /** false（A 风格 / 移动档）时一个拼楼器都不规划，供调用方跳过整段。 */
  enabled: boolean;
}

/** 规划阶段：布局 + 资产门 + 统计。与挂载/碰撞解耦，调用方可以先把排除表算出来。 */
export function planKitBuilders<A extends KitBuilderStats, B extends KitBuilderStats>(
  builders: readonly [KitBuilder<A>, KitBuilder<B>],
  context: PlanContext,
): [PlannedKit<A>, PlannedKit<B>];
export function planKitBuilders<A extends KitBuilderStats>(
  builders: readonly [KitBuilder<A>],
  context: PlanContext,
): [PlannedKit<A>];
export function planKitBuilders(
  builders: readonly KitBuilder<KitBuilderStats>[],
  context: PlanContext,
): PlannedKit<KitBuilderStats>[];
export function planKitBuilders(
  builders: readonly KitBuilder<KitBuilderStats>[],
  context: PlanContext,
): PlannedKit<KitBuilderStats>[] {
  return builders.map(builder => {
    if (!context.enabled) return { builder, layout: null, stats: null, ids: new Set<string>() };
    const layout = builder.layout(context.data, context.registry);
    const complete = layout.placements.every(placement =>
      context.assets.has(kitAssetKey(placement.moduleId, placement.variant)));
    if (!complete) {
      console.warn(`[${builder.label}] 资产不完整，${builder.assetFallback}`);
      return { builder, layout: null, stats: null, ids: new Set<string>() };
    }
    return { builder, layout, stats: layout.stats, ids: new Set(layout.stats.buildingIds) };
  });
}

/** 三处几何入口共用的排除表：所有已规划拼楼器接管的楼并集。 */
export function plannedBuildingIds(kits: readonly PlannedKit<KitBuilderStats>[]): Set<string> {
  const ids = new Set<string>();
  for (const kit of kits) for (const id of kit.ids) ids.add(id);
  return ids;
}

export interface CollisionContext {
  data: CityData;
  /** runtime 侧：hasVertices → colliderArrays + bakeTrimesh + 记录 collider，再 dispose。 */
  bake(geometry: THREE.BufferGeometry): void;
}

/** 碰撞阶段：按 builder 声明顺序烘焙，与原实现里「先塔楼、再城中村」一致。 */
export function bakeKitCollisions(kits: readonly PlannedKit<KitBuilderStats>[], context: CollisionContext): void {
  for (const kit of kits) {
    if (!kit.layout || kit.ids.size === 0) continue;
    const geometry = kit.builder.collisionGeometry(context.data, [...kit.ids]);
    context.bake(geometry);
  }
}

export interface VisualContext {
  data: CityData;
  assets: KitAssetMap;
  /** runtime 侧：hasVertices 则 addVisualLayer(name, core, …)，否则 dispose。 */
  addCore(name: string, geometry: THREE.BufferGeometry): void;
  /** runtime 侧：group.add + 台账（kitMeshes / geometries）登记。 */
  addInstance(mesh: THREE.InstancedMesh, asset: KitAsset): void;
  /** runtime 侧：把该 builder 去重后的材质追加进 materials 台账。 */
  pushMaterials(materials: ReadonlySet<THREE.Material>): void;
}

/** 视觉阶段：先内芯、再按 module#variant 合成 InstancedMesh；顺序与原实现逐字一致。 */
export function mountKitVisuals(kits: readonly PlannedKit<KitBuilderStats>[], context: VisualContext): void {
  for (const kit of kits) {
    if (!kit.layout || kit.ids.size === 0) continue;
    const { builder, layout } = kit;
    const core = builder.coreGeometry(context.data, [...kit.ids]);
    context.addCore(builder.coreMeshName, core);
    const groups = new Map<string, KitBuilderPlacement[]>();
    for (const placement of layout.placements) {
      const key = kitAssetKey(placement.moduleId, placement.variant);
      const list = groups.get(key);
      if (list) list.push(placement);
      else groups.set(key, [placement]);
    }
    const materials = new Set<THREE.Material>();
    for (const [key, list] of groups) {
      const asset = context.assets.get(key);
      if (!asset) continue;
      // W-021：多材质资产（几何带 groups）必须传材质数组，否则框/玻璃件被首材质覆盖。
      const material = asset.materials.length > 1 ? asset.materials : asset.material;
      const mesh = new THREE.InstancedMesh(asset.geometry, material, list.length);
      mesh.name = `${builder.meshPrefix}${key}`;
      list.forEach((placement, index) => mesh.setMatrixAt(index, placement.matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = builder.castShadow(key);
      mesh.receiveShadow = true;
      context.addInstance(mesh, asset);
      for (const entry of asset.materials) materials.add(entry);
    }
    context.pushMaterials(materials);
  }
}

/** 塔楼：`tw_` 组件；整组不投影（与原实现一致），`city-tower-kit-<module#variant>`。 */
export const towerKitBuilder: KitBuilder<TowerKitStats> = {
  category: 'tower',
  label: 'tower-kit',
  assetFallback: '保留原塔楼体块',
  meshPrefix: 'city-tower-kit-',
  coreMeshName: 'city-tower-cores',
  castShadow: () => false,
  layout: (data, registry) => towerKitLayout(data, registry),
  coreGeometry: towerKitCoreGeometry,
  collisionGeometry: towerKitCollisionGeometry,
};

/** 城中村：`uv_` 组件；只有屋顶件投影（与原实现一致），`city-village-kit-<module#variant>`。 */
export const villageKitBuilder: KitBuilder<VillageKitStats> = {
  category: 'urban_village',
  label: 'village-kit',
  assetFallback: '保留原城中村体块',
  meshPrefix: 'city-village-kit-',
  coreMeshName: 'city-village-cores',
  castShadow: moduleKey => moduleKey.startsWith('uv_roof_'),
  layout: (data, registry) => villageKitLayout(data, registry),
  coreGeometry: villageKitCoreGeometry,
  collisionGeometry: villageKitCollisionGeometry,
};