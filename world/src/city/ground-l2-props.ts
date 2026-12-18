/**
 * 广东特色地面 L2 Tripo P2.0 实例化道具摆放层（2026-12-18）。
 *
 * 资产清单（位于 `world/assets/city/kit/`，已压缩到 512² PBR + meshopt）：
 *   1. `gd_qilou_front`    — 岭南骑楼双层连廊门面（`ground/gd_qilou_front/v1.glb`）
 *   2. `gd_teahouse_front` — 广府茶楼/传统商铺木雕门头（`ground/gd_teahouse_front/v1.glb`）
 *   3. `gd_night_stall`    — 广东大排档/宵夜档摊（`street/gd_night_stall/v1.glb`）
 *   4. `gd_banyan_tree`    — 华南街角大榕树石砌花池（`street/gd_banyan_tree/v1.glb`）
 *
 * 设计纪律：
 *   - 零网络/零额外文件请求：直接消费已随 `loadGroundL2` 载入的 `GroundL2Data`（适用全部 32 城 + 6 城开源）。
 *   - 每个模块合并为 1 个 `THREE.InstancedMesh`（全城最多 +4 drawCalls），不进碰撞体以免挡住步行动线。
 *   - `ground-l2-props.ts` 保持纯数据规划可单测，`InstancedMesh` 在浏览器挂载时才构造。
 */

import * as THREE from 'three';
import type { GroundL2Data } from './ground-l2';
import { kitAssetKey, type KitAssetMap } from './kit-gltf';
import { LQ_KIT_MODULES, type LqKitModuleId } from './lingnan-qilou-kit';

export const GD_PROP_MODULES = [
  'gd_qilou_front',
  'gd_teahouse_front',
  'gd_night_stall',
  'gd_banyan_tree',
] as const;

export type GdPropModuleId = (typeof GD_PROP_MODULES)[number];
export type GdKitModuleId = GdPropModuleId | LqKitModuleId;

const ALL_GD_KIT_MODULES: readonly GdKitModuleId[] = [...GD_PROP_MODULES, ...LQ_KIT_MODULES];

const GD_PROP_SET: ReadonlySet<string> = new Set(GD_PROP_MODULES);

export function isGuangdongPropModule(id: string): id is GdPropModuleId {
  return GD_PROP_SET.has(id);
}

export interface GdPropPlacement {
  moduleId: GdKitModuleId;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: [number, number, number];
  /** 可选地面接触阴影缩放 `[widthX, depthZ]`（未指定时回退到 `[scale[0], scale[2]]`）。 */
  aoScale?: [number, number];
  sourceId: string;
  /** 所属建筑 id（可选；街道路口类资产不归属特定建筑时可缺省）。 */
  buildingId?: string;
}

export interface GdPropModuleSpec {
  /** 模块自身前向相对 +Z 的 yaw 补偿（弧度）：Tripo 店铺宽轴多在 Z、正面朝 +X → -π/2。 */
  yawOffset: number;
  /** 沿立面外法线 `(nx, nz)` 前推距离（米）。 */
  normalOffset: number;
  /** 目标世界缩放 `[sx, sy, sz]`（对应 GLB ~1m 归一化包围盒）。 */
  scale: [number, number, number];
  /** 同类最小间距（米）。 */
  minSpacing: number;
  /** 全城最多实例数。 */
  maxCount: number;
}

export const GD_PROP_SPECS: Readonly<Record<GdPropModuleId, GdPropModuleSpec>> = {
  gd_qilou_front: {
    yawOffset: -Math.PI / 2,
    normalOffset: 1.1,
    scale: [2.9, 6.2, 4.6],
    minSpacing: 12,
    maxCount: 140,
  },
  gd_teahouse_front: {
    yawOffset: -Math.PI / 2,
    normalOffset: 0.42,
    scale: [1.45, 2.78, 3.85],
    minSpacing: 10,
    maxCount: 140,
  },
  gd_night_stall: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.6,
    scale: [3.2, 3.4, 3.2],
    minSpacing: 22,
    maxCount: 80,
  },
  gd_banyan_tree: {
    yawOffset: 0,
    normalOffset: 3.8,
    scale: [6.4, 6.4, 6.4],
    minSpacing: 28,
    maxCount: 120,
  },
};

const HISTORIC_LINGNAN_SCENES: ReadonlySet<string> = new Set([
  'chaozhou',
  'guangzhou',
  'foshan',
  'zhaoqing',
  'jiangmen',
  'macau',
  'shantou',
  'jieyang',
  'zhongshan',
  'meizhou',
  'shaoguan',
  'yangjiang',
  'maoming',
  'zhanjiang',
  'qingyuan',
  'heyuan',
  'shanwei',
  'yunfu',
]);

const NIGHT_STALL_PATTERN =
  /摊|档|夜宵|宵夜|烧烤|大排档|烤串|粉面|粿条|肠粉|粥|卤|小吃|砂锅|便利店|convenience|fast_food|street_vendor|kiosk|snack|bbq/i;

const TEAHOUSE_PATTERN =
  /茶|酒楼|茶楼|茶室|餐厅|饭店|美食|粤菜|饮食|冰室|糖水|甜品|烘焙|面包|糕点|咖啡|奶茶|饮品|bakery|cafe|restaurant|tea|dining|beverage|food/i;

function normalize2D(nx: number, nz: number): [number, number] | null {
  const len = Math.hypot(nx, nz);
  if (!Number.isFinite(len) || len < 1e-4) return null;
  return [nx / len, nz / len];
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function isFarFromAll(
  x: number,
  z: number,
  points: readonly { x: number; z: number }[],
  minDist: number,
): boolean {
  const minDistSq = minDist * minDist;
  for (const pt of points) {
    const dx = x - pt.x;
    const dz = z - pt.z;
    if (dx * dx + dz * dz < minDistSq) return false;
  }
  return true;
}

/** 从 `GroundL2Data` 规划广东四件套 Tripo 资产的世界摆放表（确定性、无 DOM 依赖）。 */
export function planGuangdongProps(data: GroundL2Data): GdPropPlacement[] {
  const placements: GdPropPlacement[] = [];
  const placed: Record<GdPropModuleId, GdPropPlacement[]> = {
    gd_qilou_front: [],
    gd_teahouse_front: [],
    gd_night_stall: [],
    gd_banyan_tree: [],
  };

  const historicLingnan = HISTORIC_LINGNAN_SCENES.has(data.scene);
  const qilouSpacing = historicLingnan ? GD_PROP_SPECS.gd_qilou_front.minSpacing : 24;
  const qilouCap = historicLingnan ? GD_PROP_SPECS.gd_qilou_front.maxCount : 60;
  const facadeOccupied: Array<{ x: number; z: number }> = [];
  let qilouEligibleIdx = 0;

  for (const shop of data.groundShops) {
    const unitNormal = normalize2D(shop.normal[0], shop.normal[1]);
    if (!unitNormal) continue;
    const [nx, nz] = unitNormal;
    const baseYaw = Math.atan2(nx, nz);
    const label = `${shop.name} ${shop.rawCategory} ${shop.kind}`;

    if (
      NIGHT_STALL_PATTERN.test(label)
      && placed.gd_night_stall.length < GD_PROP_SPECS.gd_night_stall.maxCount
    ) {
      const spec = GD_PROP_SPECS.gd_night_stall;
      const px = shop.x + nx * spec.normalOffset;
      const pz = shop.z + nz * spec.normalOffset;
      if (isFarFromAll(px, pz, placed.gd_night_stall, spec.minSpacing)) {
        const item: GdPropPlacement = {
          moduleId: 'gd_night_stall',
          x: px,
          y: 0,
          z: pz,
          yaw: baseYaw + spec.yawOffset,
          scale: spec.scale,
          sourceId: shop.id,
          buildingId: shop.buildingId,
        };
        placed.gd_night_stall.push(item);
        placements.push(item);
        facadeOccupied.push({ x: shop.x, z: shop.z });
        continue;
      }
    }

    if (
      TEAHOUSE_PATTERN.test(label)
      && placed.gd_teahouse_front.length < GD_PROP_SPECS.gd_teahouse_front.maxCount
    ) {
      const spec = GD_PROP_SPECS.gd_teahouse_front;
      const px = shop.x + nx * spec.normalOffset;
      const pz = shop.z + nz * spec.normalOffset;
      if (
        isFarFromAll(px, pz, placed.gd_teahouse_front, spec.minSpacing)
        && isFarFromAll(shop.x, shop.z, facadeOccupied, 4.5)
      ) {
        const item: GdPropPlacement = {
          moduleId: 'gd_teahouse_front',
          x: px,
          y: 0,
          z: pz,
          yaw: baseYaw + spec.yawOffset,
          scale: spec.scale,
          sourceId: shop.id,
          buildingId: shop.buildingId,
        };
        placed.gd_teahouse_front.push(item);
        placements.push(item);
        facadeOccupied.push({ x: shop.x, z: shop.z });
        continue;
      }
    }

    if (placed.gd_qilou_front.length < qilouCap) {
      const slot = qilouEligibleIdx;
      qilouEligibleIdx += 1;
      // 每 3 间非茶楼/宵夜店面留 2 间给 Batch 2B 连续可穿行 `lq_*` 骑楼套件（零重影覆盖）。
      if (slot % 3 !== 0) continue;
      const spec = GD_PROP_SPECS.gd_qilou_front;
      const px = shop.x + nx * spec.normalOffset;
      const pz = shop.z + nz * spec.normalOffset;
      if (
        isFarFromAll(px, pz, placed.gd_qilou_front, qilouSpacing)
        && isFarFromAll(shop.x, shop.z, facadeOccupied, 5.2)
      ) {
        const item: GdPropPlacement = {
          moduleId: 'gd_qilou_front',
          x: px,
          y: 0,
          z: pz,
          yaw: baseYaw + spec.yawOffset,
          scale: spec.scale,
          sourceId: shop.id,
          buildingId: shop.buildingId,
        };
        placed.gd_qilou_front.push(item);
        placements.push(item);
        facadeOccupied.push({ x: shop.x, z: shop.z });
      }
    }
  }

  // 街角大榕树：优先沿沿街店铺外法线人行道边摆放（避开斑马线/车行道，以及宵夜摊档与骑楼柱脚）。
  const treeSpec = GD_PROP_SPECS.gd_banyan_tree;
  for (const shop of data.groundShops) {
    if (placed.gd_banyan_tree.length >= treeSpec.maxCount) break;
    const unitNormal = normalize2D(shop.normal[0], shop.normal[1]);
    if (!unitNormal) continue;
    const [nx, nz] = unitNormal;
    // 沿人行道切线侧移 4.8m，落于相邻开间之间的树池位，既不挡住茶楼/骑楼正门，也不退回到路口斑马线。
    const tx = shop.x + nx * treeSpec.normalOffset - nz * 4.8;
    const tz = shop.z + nz * treeSpec.normalOffset + nx * 4.8;
    if (
      isFarFromAll(tx, tz, placed.gd_banyan_tree, treeSpec.minSpacing)
      && isFarFromAll(tx, tz, placed.gd_night_stall, 8.5)
      && isFarFromAll(tx, tz, placed.gd_teahouse_front, 4.2)
      && isFarFromAll(tx, tz, placed.gd_qilou_front, 4.2)
    ) {
      const yaw = ((stableHash(shop.id) % 360) * Math.PI) / 180;
      const item: GdPropPlacement = {
        moduleId: 'gd_banyan_tree',
        x: tx,
        y: 0,
        z: tz,
        yaw,
        scale: treeSpec.scale,
        sourceId: shop.id,
        buildingId: shop.buildingId,
      };
      placed.gd_banyan_tree.push(item);
      placements.push(item);
    }
  }

  if (placed.gd_banyan_tree.length === 0) {
    for (const sign of data.streetSigns) {
      if (placed.gd_banyan_tree.length >= treeSpec.maxCount) break;
      const d1 = normalize2D(sign.primaryDir[0], sign.primaryDir[1]);
      const d2 = normalize2D(sign.secondaryDir[0], sign.secondaryDir[1]);
      const bisect = d1 && d2 ? normalize2D(-d1[0] - d2[0], -d1[1] - d2[1]) : d1 ?? d2;
      const [bx, bz] = bisect ?? [1, 0];
      const tx = sign.x + bx * 3.8;
      const tz = sign.z + bz * 3.8;
      if (
        isFarFromAll(tx, tz, placed.gd_banyan_tree, treeSpec.minSpacing)
        && isFarFromAll(tx, tz, placed.gd_night_stall, 8)
        && isFarFromAll(tx, tz, facadeOccupied, 3.2)
      ) {
        const yaw = ((stableHash(sign.id || `${sign.x},${sign.z}`) % 360) * Math.PI) / 180;
        const item: GdPropPlacement = {
          moduleId: 'gd_banyan_tree',
          x: tx,
          y: 0,
          z: tz,
          yaw,
          scale: treeSpec.scale,
          sourceId: sign.id || `sign:${tx.toFixed(1)},${tz.toFixed(1)}`,
        };
        placed.gd_banyan_tree.push(item);
        placements.push(item);
      }
    }
  }

  return placements;
}

export interface GdPropLayerOutput {
  meshes: THREE.InstancedMesh[];
  textures: THREE.Texture[];
}

function collectMaterialTextures(material: THREE.Material | THREE.Material[]): THREE.Texture[] {
  const list = Array.isArray(material) ? material : [material];
  const seen = new Set<THREE.Texture>();
  const out: THREE.Texture[] = [];
  for (const mat of list) {
    const std = mat as THREE.MeshStandardMaterial;
    for (const tex of [std.map, std.normalMap, std.roughnessMap, std.metalnessMap, std.aoMap]) {
      if (tex && !seen.has(tex)) {
        seen.add(tex);
        out.push(tex);
      }
    }
  }
  return out;
}

export type GdPropVariant = 'v1' | 'v2' | 'v3';

export const GD_PROP_VARIANTS: readonly GdPropVariant[] = ['v1', 'v2', 'v3'] as const;

/**
 * 室外街景道具实时距离 LOD 阈值（米）：
 *   - `<= nearDistance` (55m)：`v1` 近景高模（大榕树 9,420 三角 + 1024² PBR）
 *   - `<= midDistance` (140m)：`v2` 中景（3,799 三角 + 512² PBR）
 *   - `<= cullDistance` (600m)：`v3` 远景（1,200 三角 + 512² PBR）；单档模块保持 `v1`
 *   - `> cullDistance` (600m)：裁剪隐藏（0 三角）
 */
export const GD_PROP_LOD = {
  nearDistance: 55,
  midDistance: 140,
  cullDistance: 600,
  moveThreshold: 6,
} as const;

/** 根据距离（米）和该模块已加载的变体列表选择当前渲染档位；超出 `cullDistance` 返回 `null`（整批裁剪）。 */
export function gdPropLodVariant(
  distance: number,
  availableVariants: readonly GdPropVariant[],
): GdPropVariant | null {
  if (!Number.isFinite(distance) || distance > GD_PROP_LOD.cullDistance) return null;
  if (availableVariants.length === 0) return null;
  if (availableVariants.length === 1) return availableVariants[0]!;

  const desiredIdx = distance <= GD_PROP_LOD.nearDistance ? 0 : distance <= GD_PROP_LOD.midDistance ? 1 : 2;
  for (let i = desiredIdx; i < GD_PROP_VARIANTS.length; i += 1) {
    const candidate = GD_PROP_VARIANTS[i]!;
    if (availableVariants.includes(candidate)) return candidate;
  }
  for (let i = desiredIdx - 1; i >= 0; i -= 1) {
    const candidate = GD_PROP_VARIANTS[i]!;
    if (availableVariants.includes(candidate)) return candidate;
  }
  return availableVariants[0]!;
}

export type GdPropBucketKind = 'near' | 'far' | 'lod';

export interface GdPropMeshMeta {
  moduleId: GdKitModuleId;
  variant: GdPropVariant;
  bucket: GdPropBucketKind;
  count: number;
  totalPlanned: number;
  trianglesPerInstance: number;
  totalTriangles: number;
}

export interface GdPropDebugState {
  viewer: [number, number];
  thresholds: typeof GD_PROP_LOD;
  placementsByModule: Record<string, Array<{ x: number; y: number; z: number; sourceId: string; buildingId?: string }>>;
  activeByMesh: Record<string, GdPropMeshMeta & { culled: number }>;
}

interface PreparedPlacement {
  placement: GdPropPlacement;
  matrix: THREE.Matrix4;
  aoMatrix: THREE.Matrix4 | null;
}

interface BucketEntry {
  variant: GdPropVariant;
  bucket: GdPropBucketKind;
  mesh: THREE.InstancedMesh;
  triPerInstance: number;
}

interface ModuleLodBuckets {
  moduleId: GdKitModuleId;
  items: PreparedPlacement[];
  availableVariants: GdPropVariant[];
  multiTier: boolean;
  buckets: Map<string, BucketEntry>;
  culledCount: number;
}

/**
 * 统一柔化 Tripo P2.0 室外资产的 PBR 材质，避免阳光下过曝发白或塑料感：
 * - `envMapIntensity = 0.55`
 * - 非金属（`metalness < 0.2`）强制 `roughness >= 0.72`
 * - `color` 乘以 `0.92`
 * 使用 `material.userData.__gdHarmonized` 防重入，确保多档 LOD 共享同一材质实例时只压暗一次。
 */
function harmonizeTripoMaterial(material: THREE.Material | THREE.Material[]): void {
  const list = Array.isArray(material) ? material : [material];
  for (const mat of list) {
    if (!mat || mat.userData.__gdHarmonized) continue;
    mat.userData.__gdHarmonized = true;
    const std = mat as THREE.MeshStandardMaterial;
    if ('envMapIntensity' in std && typeof std.envMapIntensity === 'number') {
      std.envMapIntensity = 0.55;
    }
    const metalness = typeof std.metalness === 'number' ? std.metalness : 0;
    if (metalness < 0.2 && typeof std.roughness === 'number') {
      std.roughness = Math.max(std.roughness, 0.72);
    }
    if (std.color && typeof std.color.multiplyScalar === 'function') {
      std.color.multiplyScalar(0.92);
    }
  }
}

/** 生成 64×64 径向柔边接触阴影贴图；在无 DOM 的 Node 单测环境下返回 `null`。 */
function createContactAoTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
  grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.55)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/** 实时距离 LOD + 远距裁剪控制器：构造时按模块上限预分配 GPU `InstancedMesh`，行走切档零 buffer 重建。 */
export class GuangdongPropsController {
  readonly meshes: THREE.InstancedMesh[];
  readonly textures: THREE.Texture[];
  private readonly modules: ModuleLodBuckets[];
  private readonly contactAoMesh: THREE.InstancedMesh | null;
  private lastViewerX = Number.NaN;
  private lastViewerZ = Number.NaN;
  private hiddenProps: ReadonlySet<string> = new Set();
  private hiddenBuildings: ReadonlySet<string> = new Set();

  constructor(
    meshes: THREE.InstancedMesh[],
    textures: THREE.Texture[],
    modules: ModuleLodBuckets[],
    contactAoMesh: THREE.InstancedMesh | null = null,
  ) {
    this.meshes = meshes;
    this.textures = textures;
    this.modules = modules;
    this.contactAoMesh = contactAoMesh;
  }

  /** 设置隐藏表皮/建筑集合；变更后如已激活视点则立刻刷新实例表。 */
  setHiddenFilter(hiddenProps: ReadonlySet<string>, hiddenBuildings: ReadonlySet<string>): void {
    this.hiddenProps = hiddenProps;
    this.hiddenBuildings = hiddenBuildings;
    if (Number.isFinite(this.lastViewerX) && Number.isFinite(this.lastViewerZ)) {
      this.update(this.lastViewerX, this.lastViewerZ, true);
    }
  }

  /** 若观察点移动不足 `moveThreshold`（且 `force !== true`）则跳过重算；返回本帧是否实际刷新了实例表。 */
  update(viewerX: number, viewerZ: number, force = false): boolean {
    if (!Number.isFinite(viewerX) || !Number.isFinite(viewerZ)) return false;
    if (!force && Number.isFinite(this.lastViewerX) && Number.isFinite(this.lastViewerZ)) {
      const dx = viewerX - this.lastViewerX;
      const dz = viewerZ - this.lastViewerZ;
      if (dx * dx + dz * dz < GD_PROP_LOD.moveThreshold * GD_PROP_LOD.moveThreshold) {
        return false;
      }
    }
    this.lastViewerX = viewerX;
    this.lastViewerZ = viewerZ;

    const counters = new Map<string, number>();
    let aoCount = 0;

    for (const mod of this.modules) {
      counters.clear();
      for (const key of mod.buckets.keys()) counters.set(key, 0);
      let culled = 0;

      for (const entry of mod.items) {
        if (
          this.hiddenProps.has(entry.placement.sourceId)
          || (entry.placement.buildingId !== undefined && this.hiddenBuildings.has(entry.placement.buildingId))
        ) {
          culled += 1;
          continue;
        }
        const dist = Math.hypot(entry.placement.x - viewerX, entry.placement.z - viewerZ);
        let bucketKey: string | null = null;
        if (mod.multiTier) {
          bucketKey = gdPropLodVariant(dist, mod.availableVariants);
        } else if (Number.isFinite(dist) && dist <= GD_PROP_LOD.cullDistance) {
          bucketKey = dist <= GD_PROP_LOD.nearDistance ? 'near' : 'far';
        }

        if (!bucketKey) {
          culled += 1;
          continue;
        }
        const bucket = mod.buckets.get(bucketKey);
        if (!bucket) {
          culled += 1;
          continue;
        }
        const slot = counters.get(bucketKey) ?? 0;
        bucket.mesh.setMatrixAt(slot, entry.matrix);
        counters.set(bucketKey, slot + 1);

        if (this.contactAoMesh && entry.aoMatrix) {
          this.contactAoMesh.setMatrixAt(aoCount, entry.aoMatrix);
          aoCount += 1;
        }
      }

      mod.culledCount = culled;
      for (const [key, bucket] of mod.buckets) {
        const count = counters.get(key) ?? 0;
        bucket.mesh.count = count;
        bucket.mesh.visible = count > 0;
        if (count > 0) bucket.mesh.instanceMatrix.needsUpdate = true;
        const meta: GdPropMeshMeta = {
          moduleId: mod.moduleId,
          variant: bucket.variant,
          bucket: bucket.bucket,
          count,
          totalPlanned: mod.items.length,
          trianglesPerInstance: bucket.triPerInstance,
          totalTriangles: bucket.triPerInstance * count,
        };
        bucket.mesh.userData.groundL2GdProps = meta;
        bucket.mesh.geometry.userData.groundL2GdProps = meta;
      }
    }

    if (this.contactAoMesh) {
      this.contactAoMesh.count = aoCount;
      this.contactAoMesh.visible = aoCount > 0;
      if (aoCount > 0) this.contactAoMesh.instanceMatrix.needsUpdate = true;
    }

    return true;
  }

  debugState(): GdPropDebugState {
    const placementsByModule: GdPropDebugState['placementsByModule'] = {};
    const activeByMesh: GdPropDebugState['activeByMesh'] = {};
    for (const mod of this.modules) {
      placementsByModule[mod.moduleId] = mod.items.map(({ placement }) => ({
        x: placement.x,
        y: placement.y,
        z: placement.z,
        sourceId: placement.sourceId,
        ...(placement.buildingId !== undefined ? { buildingId: placement.buildingId } : {}),
      }));
      for (const bucket of mod.buckets.values()) {
        const meta = bucket.mesh.userData.groundL2GdProps as GdPropMeshMeta | undefined;
        if (meta) {
          activeByMesh[bucket.mesh.name] = { ...meta, culled: mod.culledCount };
        }
      }
    }
    return {
      viewer: [this.lastViewerX, this.lastViewerZ],
      thresholds: GD_PROP_LOD,
      placementsByModule,
      activeByMesh,
    };
  }
}

/** 创建带近距阴影分桶 + 三层距离 LOD + 接触阴影层的广东道具控制器。 */
export function createGuangdongPropsController(
  placements: readonly GdPropPlacement[],
  assets: KitAssetMap,
): GuangdongPropsController {
  const grouped = new Map<GdKitModuleId, GdPropPlacement[]>();
  for (const item of placements) {
    const list = grouped.get(item.moduleId);
    if (list) list.push(item);
    else grouped.set(item.moduleId, [item]);
  }

  const meshes: THREE.InstancedMesh[] = [];
  const texSeen = new Set<THREE.Texture>();
  const textures: THREE.Texture[] = [];
  const modules: ModuleLodBuckets[] = [];
  const allGroundAo: THREE.Matrix4[] = [];

  const quaternion = new THREE.Quaternion();
  const axisY = new THREE.Vector3(0, 1, 0);
  const position = new THREE.Vector3();
  const scaling = new THREE.Vector3();

  for (const moduleId of ALL_GD_KIT_MODULES) {
    const rawItems = grouped.get(moduleId);
    if (!rawItems || rawItems.length === 0) continue;

    const availableVariants = GD_PROP_VARIANTS.filter((v) => assets.has(kitAssetKey(moduleId, v)));
    if (availableVariants.length === 0) continue;

    const prepared: PreparedPlacement[] = rawItems.map((placement) => {
      quaternion.setFromAxisAngle(axisY, placement.yaw);
      position.set(placement.x, placement.y, placement.z);
      scaling.set(placement.scale[0], placement.scale[1], placement.scale[2]);
      const matrix = new THREE.Matrix4().compose(position, quaternion, scaling);

      let aoMatrix: THREE.Matrix4 | null = null;
      if (placement.y <= 0.1) {
        position.set(placement.x, placement.y + 0.04, placement.z);
        const aoX = placement.aoScale?.[0] ?? placement.scale[0];
        const aoZ = placement.aoScale?.[1] ?? placement.scale[2];
        scaling.set(aoX, 1, aoZ);
        aoMatrix = new THREE.Matrix4().compose(position, quaternion, scaling);
        allGroundAo.push(aoMatrix);
      }

      return { placement, matrix, aoMatrix };
    });

    const multiTier = availableVariants.length > 1;
    const buckets = new Map<string, BucketEntry>();

    if (multiTier) {
      for (const variant of availableVariants) {
        const asset = assets.get(kitAssetKey(moduleId, variant))!;
        const materialArg = asset.materials.length > 1 ? asset.materials : asset.material;
        harmonizeTripoMaterial(materialArg);

        const mesh = new THREE.InstancedMesh(asset.geometry, materialArg, prepared.length);
        mesh.name = `city-l2-gd-${moduleId}#${variant}`;
        mesh.castShadow = variant === 'v1';
        mesh.receiveShadow = true;
        // 随玩家走动更新子集矩阵时旧 boundingSphere 会失真，且已由 cullDistance=600m 在 CPU 裁剪。
        mesh.frustumCulled = false;

        const index = asset.geometry.getIndex();
        const posAttr = asset.geometry.getAttribute('position');
        const triPerInstance = Math.round((index ? index.count : posAttr.count) / 3);
        for (let i = 0; i < prepared.length; i += 1) {
          mesh.setMatrixAt(i, prepared[i]!.matrix);
        }
        mesh.count = prepared.length;
        mesh.visible = true;
        mesh.instanceMatrix.needsUpdate = true;

        const meta: GdPropMeshMeta = {
          moduleId,
          variant,
          bucket: 'lod',
          count: prepared.length,
          totalPlanned: prepared.length,
          trianglesPerInstance: triPerInstance,
          totalTriangles: triPerInstance * prepared.length,
        };
        mesh.userData.groundL2GdProps = meta;
        asset.geometry.userData.groundL2GdProps = meta;

        buckets.set(variant, { variant, bucket: 'lod', mesh, triPerInstance });
        meshes.push(mesh);

        for (const tex of collectMaterialTextures(materialArg)) {
          if (!texSeen.has(tex)) {
            texSeen.add(tex);
            textures.push(tex);
          }
        }
      }
    } else {
      const variant = availableVariants[0]!;
      const asset = assets.get(kitAssetKey(moduleId, variant))!;
      const materialArg = asset.materials.length > 1 ? asset.materials : asset.material;
      harmonizeTripoMaterial(materialArg);

      const index = asset.geometry.getIndex();
      const posAttr = asset.geometry.getAttribute('position');
      const triPerInstance = Math.round((index ? index.count : posAttr.count) / 3);

      for (const bucketKind of ['near', 'far'] as const) {
        const mesh = new THREE.InstancedMesh(asset.geometry, materialArg, prepared.length);
        mesh.name = `city-l2-gd-${moduleId}#${bucketKind}`;
        mesh.castShadow = bucketKind === 'near';
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;

        const initialCount = bucketKind === 'far' ? prepared.length : 0;
        if (initialCount > 0) {
          for (let i = 0; i < prepared.length; i += 1) {
            mesh.setMatrixAt(i, prepared[i]!.matrix);
          }
          mesh.instanceMatrix.needsUpdate = true;
        }
        mesh.count = initialCount;
        mesh.visible = initialCount > 0;

        const meta: GdPropMeshMeta = {
          moduleId,
          variant,
          bucket: bucketKind,
          count: initialCount,
          totalPlanned: prepared.length,
          trianglesPerInstance: triPerInstance,
          totalTriangles: triPerInstance * initialCount,
        };
        mesh.userData.groundL2GdProps = meta;
        if (bucketKind === 'far') {
          asset.geometry.userData.groundL2GdProps = meta;
        }

        buckets.set(bucketKind, { variant, bucket: bucketKind, mesh, triPerInstance });
        meshes.push(mesh);
      }

      for (const tex of collectMaterialTextures(materialArg)) {
        if (!texSeen.has(tex)) {
          texSeen.add(tex);
          textures.push(tex);
        }
      }
    }

    modules.push({
      moduleId,
      items: prepared,
      availableVariants,
      multiTier,
      buckets,
      culledCount: 0,
    });
  }

  let contactAoMesh: THREE.InstancedMesh | null = null;
  if (allGroundAo.length > 0) {
    const aoGeo = new THREE.PlaneGeometry(1, 1);
    aoGeo.rotateX(-Math.PI / 2);
    const aoTex = createContactAoTexture();
    if (aoTex && !texSeen.has(aoTex)) {
      texSeen.add(aoTex);
      textures.push(aoTex);
    }
    const aoMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      ...(aoTex ? { map: aoTex } : {}),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      opacity: 0.36,
    });
    contactAoMesh = new THREE.InstancedMesh(aoGeo, aoMat, allGroundAo.length);
    contactAoMesh.name = 'city-l2-gd-contact-ao';
    contactAoMesh.castShadow = false;
    contactAoMesh.receiveShadow = false;
    contactAoMesh.frustumCulled = false;
    for (let i = 0; i < allGroundAo.length; i += 1) {
      contactAoMesh.setMatrixAt(i, allGroundAo[i]!);
    }
    contactAoMesh.count = allGroundAo.length;
    contactAoMesh.visible = true;
    contactAoMesh.instanceMatrix.needsUpdate = true;
    meshes.push(contactAoMesh);
  }

  return new GuangdongPropsController(meshes, textures, modules, contactAoMesh);
}

/** 静态全量构建兼容入口（无实时距离裁剪；运行时主路径请使用 `createGuangdongPropsController`）。 */
export function buildGuangdongPropsMeshes(
  placements: readonly GdPropPlacement[],
  assets: KitAssetMap,
): GdPropLayerOutput {
  const controller = createGuangdongPropsController(placements, assets);
  return { meshes: controller.meshes, textures: controller.textures };
}
