/**
 * 城市瓦片流式加载（1km compact-JSON 瓦片 / LOD0·LOD1 / 碰撞环 / 动态地面）。
 *
 * 契约（字段与语义）在 `docs/world/瓦片格式-v2.md` 的 v3 修订：默认瓦片是
 * **compact JSON + 运行时建几何**，不是烘焙 `.bin`。
 *
 * 为什么 v3 换掉 baked `.bin`（Lead 2026-11-21 实测）：
 * 5×5（12,194 栋）烘焙 LOD0 总 56.1MB（单片 median 1.78MB / max 3.8MB），
 * 同数据 compact JSON 只有 3.24MB（median 113KB / max 251KB）。按这个比例
 * 20 万栋 baked 会到 ~900MB、compact 约 54MB —— 只有 compact 能扩到全深圳。
 * 代价是每片要现建几何（~3k 栋/片），所以仍然保留"每帧 1–2 片 / ≤8ms"的预算。
 *
 * 两条硬规则（越界会出事，别为了"看起来对"绕过）：
 * 1. 渲染与碰撞同源：碰撞直接复用 LOD0 `BufferGeometry` 的 position/index（`colliderArrays`）。
 * 2. 地面碰撞块 **≤128m**：不给全城铺地面，只维护跟随玩家的 5×5 个 128m 块
 *    （`DynamicGround`）；2km 宽的薄地板会让角色脚底下沉（见 city/README §物理硬约束）。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type RAPIER_NS from '@dimforge/rapier3d-compat';
import type { Rapier } from '../physics/bake';
import { interactionGroups } from '../physics/layers';
import {
  parseCityData, validateCityElevated, validateCityLandmark, type CityBuilding, type CityData, type CityElevated, type CityGreen, type CityInterior, type CityLandmark, type CityNavLandmark, type CityRoad, type CitySkylineLandmark,
  type CitySeaBridge, type CityStreet, type CityWater, type Point2,
} from './data';
import { greenGeometry, greenTreeGeometry, greenTreePlacements } from './greens';
import {
  buildTerrainGeometry, sampleTerrainHeight, terrainMaterial,
} from './terrain';
import { buildFacilityGeometry, facilityMaterial, type Facilities } from './mountain-facilities';
import type { KitRegistry } from './kit-registry';
import type { KitAssetMap } from './kit-gltf';
import { facadeKitGeometry } from './facade-kit';
import { roofKitGeometry } from './roof-kit';
import { streetfrontGeometry } from './streetfront';
import { CAR_COUNT, colliderArrays, carGeometryFromPlacements, carPlacements, emptyGeometry, facadeChunks, groundBandGeometry, landmarkProfiles, roadGeometry, roofGeometry, sidewalkGeometry, type CarPlacement } from './geometry';
// T-086：瓦片路径的城中村拼楼器（B 风格桌面档，`kits` 由 runtime 传入；不传时逐字节不变）。
import { villageKitBuilder, type KitBuilderPlacement } from './kit-builders';
import { placementOwners } from './kit-budget';
import { villageKitCollisionGeometry, villageKitCoreGeometry } from './village-kit';
import { towerKitCollisionGeometry, towerKitCoreGeometry, towerKitLayout } from './tower-kit';
// W-024：临街面板件（cs_*）在瓦片路径的挂载。单 JSON 路径由 runtime.mountAuthoredStreetKit() 挂；
// 瓦片路径 data.buildings 只有本片楼，必须按片规划、随片卸载（不能走单 JSON 那条整城一次的路径）。
import { streetKitPlacements } from './street-kit-builder';
import { civicFacadeLayout } from './street-kit-builder';
import { TILE_TINT_RGB, facadeTint, type FacadeStyle, type FacadeTint } from './materials';
// W-028：瓦片路径街道设施（lamp/pole/bin/hydrant/bench）按片从 tile roads 生成。
// 单 JSON 路径由 runtime.mountStreetLayers() 用整城 data.roads 摆；瓦片路径 data.roads 为空
// （道路在每片 payload.roads），所以必须按片生成、随片卸载。复用同一套摆放/实例化规则，
// 保证两条路径的设施密度同一量级（不重烘、不改数据）。
import { placeStreetProps, onDrivewayOf, type PropPlacement } from './props/placement';
import { buildPropLayer } from './props/instances';
// W-035：瓦片路径的长椅 → 座位。单 JSON 路径在 runtime.mountStreetLayers() 里把座位 push 进
// 场景级 `room.seats`；瓦片路径按片生成，必须经 `seats` 出口把本片座位加进/移出同一个数组
// （`PlayerController`/交互探针持有该数组引用，push 即生效）。座位对象由本片生成，
// 回收按**对象引用**（indexOf/splice），不按坐标（片间坐标会重合）。
import { seatsFromBenches, type CitySeat } from './props/seats';
// W-029：瓦片路径的三层街景（标线 / 路边停车 / 行人）按片从 tile roads 生成。
// 单 JSON 路径由 runtime.mountStreetLayers() 用整城 data.roads 摆；瓦片路径 data.roads 为空
// （道路在每片 payload.roads），所以必须按片生成、随片卸载。三层都复用单 JSON 的同一套生成器，
// 保证两条路径密度同一量级（不重烘、不改数据、不改 runtime）。
import { roadMarkings } from './props/markings';
import { prepareCrowdWorld, planCrowd, buildCrowdLayer, type CrowdLayer, type CrowdState } from '../agents/crowd';
// W-031：瓦片路径的背景车流。单 JSON 路径由 runtime.mountTraffic() 用整城 data.roads 撒车；
// 瓦片路径 data.roads 为空 → 以前一条车都没有。车流必须**跨路网连续**（不能每片一套，否则车在
// 片边界凭空消失/掉头），所以这里把「已加载 LOD0 片的 roads」聚合起来，延迟重建一次全局车流。
import {
  prepareTrafficWorld, planTraffic, buildTrafficLayer,
  type TrafficLayer, type TrafficState, type TrafficKind, type TrafficWorld,
} from '../vehicles/traffic';
import { mergeByMaterial } from '../vehicles/parked';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// ───────────────────────────── 预算与阈值 ─────────────────────────────

/** 瓦片边长（米）。密集区将来可切 500m 子片，本版固定 1km。 */
export const TILE_SIZE = 1000;
/** LOD0 全立面半径。 */
export const LOD0_DISTANCE = 600;
/** LOD1 盒子半径；600–1500 用盒子。 */
export const LOD1_DISTANCE = 1500;
/** 超过这个距离立即卸载（1500–2000 只保留已加载的片，不再新加载）。 */
export const UNLOAD_DISTANCE = 2000;
/** 只有这个半径内的瓦片才 bakeTrimesh（渲染距离仍是 600m）。 */
export const COLLISION_DISTANCE = 250;
/** 每渲染帧最多推进几片（load/upgrade/downgrade/collide 各算一片）。 */
export const MAX_OPS_PER_FRAME = 2;
/** 每帧瓦片操作的同步预算（毫秒）。 */
export const FRAME_BUDGET_MS = 8;
/** W-020：加载期帧时间护栏。渲染帧超过这个值就暂停新片进 LOD0（有 2s 宽限期保证不饿死）。 */
export const OVERLOAD_FRAME_MS = 120;
/** 超过护栏时至少每隔这么久放一个 op，避免"永远不加载"（futian 等正常场景根本不会触发）。 */
export const OVERLOAD_GRACE_MS = 2000;

/** 动态地面块边长（米）——物理硬规则：地面碰撞块最大 128m。 */
export const GROUND_BLOCK_SIZE = 128;
/** 5×5 = 半径 2。 */
export const GROUND_RADIUS = 2;

/** 三个立面样式，顺序固定。 */
export const FACADE_STYLES: readonly FacadeStyle[] = ['glass', 'office', 'stone'];

/**
 * 瓦片模式静态车：每片候选几辆、全城最终最多几辆。
 *
 * 每片 1–2 辆只是"候选"，因为 600m 内通常同时有 4–9 片 LOD0；合并时按片 id 排序
 * 取到 `CAR_COUNT`（10）为止，和单 JSON 路径的总量一致。**只建一个 `city-cars` mesh**。
 */
export const TILE_CARS_PER_TILE = 2;

// ───────────────────────────── index.json（v3） ─────────────────────────────

export interface CityTileCounts {
  buildings: number;
  roads: number;
  /** 旧索引没有；写了就必须与 payload.greens 条数一致。 */
  greens?: number;
}

export interface CityTileDef {
  id: string;
  bounds: [number, number, number, number];
  /** 相对 `index.json` 所在目录，例如 `tiles/0_0.json`。 */
  file: string;
  counts?: CityTileCounts;
  /**
   * 世界偏移（整数米，[x, z]）；只有合并世界索引（`assets/city/world/index.json`）才写。
   *
   * 为什么放在瓦片上而不是让每片重建坐标：各场景的顶点本来就是"片本地"坐标，
   * 平移只发生在 Group 的 position 与 collider 的 translation 上，顶点一个字节都不动
   * （见 `docs/agents/reports/seamless-design.md` §1）。40km 处 f32 世界矩阵误差 4.8mm，
   * 渲染与碰撞同源同帧，肉眼与碰撞都无感。
   *
   * 单场景索引不写这个字段 → `undefined` → 偏移为 0，行为与合并前逐字节一致。
   */
  offset?: [number, number];
}

/** `landmarks[]` / `landmark` 条目；`rings` 是真实轮廓（给 main.ts 算出生朝向）。 */
export interface CityIndexLandmark extends CityLandmark {
  rings?: Point2[][];
}

export interface CityTileIndex {
  version: 3;
  scene: string;
  tileSize: number;
  bounds: [number, number, number, number];
  origin: Point2;
  spawn: [number, number, number];
  name: string;
  note?: string;
  attribution: { label: string; url: string }[];
  landmark?: CityIndexLandmark;
  landmarks?: CityIndexLandmark[];
  /** 口袋房间（v3.2）：全局一份，与瓦片无关；漏透传 = 瓦片路径没有室内。 */
  interiors?: CityInterior[];
  /** 导航清单（v3.3）：具名 + 高的前 80 栋，供左上角导航面板一键前往；漏透传 = 只剩 landmark 级条目。 */
  navLandmarks?: CityNavLandmark[];
  /** 出界远景层（赛格/深业上城等）：全局纯视觉层，与 water/landmarks 同理进索引；
   *  漏透传 = 瓦片路径没有 city-skyline（W-037：远景塔整块消失）。 */
  skylineLandmarks?: CitySkylineLandmark[];
  water?: CityWater;
  /** 跨海大桥：全局视觉层，与 water 同一个理由进索引（不属于任何一片建筑）。 */
  seaBridge?: CitySeaBridge;
  /** 高架/隧道：整城一份的视觉结构（不在任何一片里），索引透传给 `tileCityData()`。 */
  elevated?: CityElevated[];
  street?: CityStreet;
  counts?: CityTileCounts;
  tiles: CityTileDef[];
}

/** 单片 JSON 的内容：只放**按片**的数据；street/water/landmarks 在 index 里全局一份。 */
export interface CityTilePayload {
  buildings: CityBuilding[];
  roads: CityRoad[];
  /** 本片绿地（按外环质心归片）；旧瓦片没有。 */
  greens?: CityGreen[];
  /** 本片地形（DEM 高程网格）；旧瓦片没有。 */
  terrain?: TileTerrain;
  /**
   * 本片登山步道/石阶（景区设施，2026-12-08 起）。
   *
   * 为什么单独一个字段而不是通用的 `extras`：
   * 只有一个消费者（步道），通用 hook 是过度设计；而且具名字段能在
   * `parseCityTile` 里做 schema 校验，通用 `extras` 会让脏数据静默通过。
   * 以后加亭子/牌子时各加具名字段，每个都有自己的校验。
   *
   * 坐标约定：`points` 是**世界坐标**（x, z），`y` 由渲染时按 `terrain.heights`
   * 采样决定——数据里不写 y，因为同一段路的地形可能被重新生成。
   */
  facilities?: Facilities;
}

/**
 * 地形高程网格（梧桐山验证起）。
 *
 * 为什么单独一层而不是塞进 `CityData`：地形只有少数场景有（山地），
 * 城市是平的；放进 CityData 会让 21 个城市场景全部背上一个用不到的字段，
 * 而且 CityData 是单 JSON 契约，地形必须跟瓦片一起流式加载。
 *
 * 坐标系：`heights` 按行主序（row-major）排，`steps x steps` 个顶点，
 * 第 0 行在 `z = originZ`，第 0 列在 `x = originX`，相邻顶点间距 `gridM`。
 * 高度是**世界 y**（不是相对地面的偏移）——山脚 0m、主峰 920m。
 */
export interface TileTerrain {
  steps: number;
  gridM: number;
  originX: number;
  originZ: number;
  heights: number[];
}

// ───────────────────────────── 校验 ─────────────────────────────

function fail(field: string): never {
  throw new Error(`瓦片索引不合法：${field}`);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function vector(value: unknown, size: number, limit = 1e6): value is number[] {
  return Array.isArray(value) && value.length === size && value.every(v => finite(v) && Math.abs(v) <= limit);
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/** 瓦片文件只允许 `tiles/<name>.json`，挡住 `../` / 绝对路径 / 协议。 */
function validTileFile(file: unknown): file is string {
  // 允许 `../<scene>/tiles/<id>.json`：合并世界索引（`assets/city/world/`）
  // 直接引用各场景（`assets/city/<scene>/`）的片，不复制文件
  // （否则 228 片会变成两份数据、迟早漂移）。
  //
  // 只允许**开头一层** `../` 且后面必须紧跟场景名：`new URL(file, baseUrl)` 从
  // `assets/city/world/index.json` 出发，`../futian/tiles/0_0.json` 正好落在
  // `assets/city/futian/tiles/0_0.json`。多写一层就会越出 `assets/city`。
  // 正则已经锁死"`..` 只能出现在最前面且只出现一次"，所以不需要再查 `..`——
  // 之前那版多查了一次 `split('/').includes('..')`，把合法的 `../` 也拒了（浏览器实测踩到）。
  if (typeof file !== 'string' || file.includes('\\')) return false;
  return /^(?:\.\.\/[A-Za-z0-9_.-]+\/)?tiles\/[A-Za-z0-9_.-]+\.json$/.test(file);
}

function validateLandmark(value: unknown, field: string, maxCoord = 5000): asserts value is CityIndexLandmark {
  // 地标词表（含 `kind: 'shell'` 的壳体）只维护一份：单 JSON 与瓦片索引共用 data.ts 的校验，
  // 否则"单 JSON 能过、瓦片索引不认"这种漂移只会在浏览器里以 404/空壳的形式出现。
  try {
    validateCityLandmark(value, field, maxCoord);
  } catch (error) {
    fail(error instanceof Error ? error.message : field);
  }
  if ((value as CityIndexLandmark).rings !== undefined) {
    const rings = (value as CityIndexLandmark).rings as unknown;
    if (!Array.isArray(rings) || rings.length === 0 || rings.length > 100) fail(`${field} rings`);
    for (const ring of rings) {
      if (!Array.isArray(ring) || ring.length < 3 || !ring.every(point => vector(point, 2, 1e6))) fail(`${field} ring`);
    }
  }
}

/**
 * 解析并校验 `assets/city/<scene>/index.json`（v3：compact JSON 瓦片）。
 *
 * 故意不复用 `parseCityData`：索引没有逐楼清单（那正是瓦片存在的原因），
 * 但有 `tiles[]` 与 `counts`。共用校验只会逼着索引塞一份假 buildings。
 */
/**
 * 索引允许的平面坐标上限（米）。
 *
 * 单场景的 bounds 都在 ±4500m 内 → 返回 5000，与改造前完全一致。
 * 合并世界（原点=福田，宝安 −17384 / 龙岗 +20676）的 bounds 更大 →
 * 上限随之放大到"索引自己声明过的范围 + 1000m 余量"。
 *
 * 为什么按数据推导而不是全局放开到 1e6：越界坐标仍要报错（那是真 bug），
 * 只是"边界在哪"应该由这份数据自己说，而不是写死一个只对深圳单区成立的常数。
 */
export function indexCoordLimit(index: Pick<CityTileIndex, 'bounds'>): number {
  // 余量 4000m 而不是 1000：水面/远景层可以合法地铺到 bounds 之外
  // （南山 wide 的 8×8 水环实测延伸到 bounds 外约 4.4km，深海远景要铺到雾外）。
  // 仍是"由数据自己声明尺度"，不是全局放开：越界 4km 以上照样报错。
  return Math.max(5000, Math.ceil(Math.max(...index.bounds.map(value => Math.abs(value))) + 4000));
}

export function parseCityIndex(raw: unknown): CityTileIndex {
  if (!object(raw)) fail('root');
  if (raw.version !== 3) fail('version 必须为 3（compact JSON 瓦片）');
  if (typeof raw.scene !== 'string' || raw.scene.length === 0 || raw.scene.length > 40) fail('scene');
  if (!finite(raw.tileSize) || raw.tileSize <= 0 || raw.tileSize > 5000) fail('tileSize');
  if (!vector(raw.bounds, 4)) fail('bounds');
  if (raw.bounds[0]! >= raw.bounds[2]! || raw.bounds[1]! >= raw.bounds[3]!) fail('bounds order');
  // 坐标上限从索引自身的 bounds 推导（+1000m 余量），而不是写死 5000。
  // 单场景 bounds 都在 ±4500m 内 → 上限仍是 5000 量级，行为不变；
  // 合并世界（原点=福田，宝安 −17384 / 龙岗 +20676）需要更大的上限，
  // 否则它自己的地标/水面/街具会被判成越界。这比"全局放宽到 1e6"更紧：
  // 越界坐标仍然报错，只是边界由数据自己声明。
  const coordLimit = indexCoordLimit({ bounds: raw.bounds as [number, number, number, number] });
  if (!vector(raw.origin, 2, 180)) fail('origin');
  // spawn 的 y 上限从 5m 放宽到 9000m：山地场景的出生点在山腰，不是平地。
  // 梧桐山验证（2026-12-08）实测山脚就有 16m，卡 5m 会让整片地形索引被拒。
  // 上限 9000 与 terrain.heights 的校验一致（珠峰 8848），不是无限制。
  if (!vector(raw.spawn, 3) || raw.spawn[1]! < 0 || raw.spawn[1]! > 9000) fail('spawn');
  if (raw.spawn[0]! <= raw.bounds[0]! || raw.spawn[0]! >= raw.bounds[2]! ||
    raw.spawn[2]! <= raw.bounds[1]! || raw.spawn[2]! >= raw.bounds[3]!) fail('spawn bounds');
  if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 80) fail('name');
  if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 200)) fail('note');
  if (!Array.isArray(raw.attribution) || raw.attribution.length === 0) fail('attribution');
  for (const entry of raw.attribution) {
    if (!object(entry) || typeof entry.label !== 'string' || typeof entry.url !== 'string') fail('attribution entry');
    const url = new URL(entry.url);
    if (url.protocol !== 'https:' || url.username || url.password) fail('attribution URL');
  }
  if (raw.landmark !== undefined) validateLandmark(raw.landmark, 'landmark', coordLimit);
  if (raw.landmarks !== undefined) {
    // 上限放宽到 200（原 20）：合并世界把多个场景的地标并在一起。
    // 仍是有限值（挡住"把每栋楼都当地标"），只是不再假设"一个场景最多 20 座核验塔"。
    if (!Array.isArray(raw.landmarks) || raw.landmarks.length === 0 || raw.landmarks.length > 200) fail('landmarks');
    for (const landmark of raw.landmarks) validateLandmark(landmark, 'landmarks entry', coordLimit);
  }
  if (raw.water !== undefined) {
    // 上限放宽到 400（原 20）：每个场景自带水面环（深圳湾/前海/茅洲河），
    // 合并世界实测 64 环；20 会让世界索引直接校验失败。
    if (!object(raw.water) || !Array.isArray(raw.water.rings) || raw.water.rings.length === 0 || raw.water.rings.length > 400) fail('water');
    for (const ring of raw.water.rings) {
      if (!Array.isArray(ring) || ring.length < 3 || !ring.every(point => vector(point, 2, 1e6))) fail('water ring');
    }
    if (raw.water.level !== undefined && (!finite(raw.water.level) || raw.water.level < -5 || raw.water.level > 5)) fail('water level');
  }
  if (raw.street !== undefined) {
    const street = raw.street;
    if (!object(street) || !finite(street.pavingHeight) || street.pavingHeight <= 0 || street.pavingHeight > 0.3) fail('street');
    if (!Array.isArray(street.paving) || street.paving.length > 100) fail('street paving');
    for (const polygon of street.paving) {
      if (!Array.isArray(polygon) || polygon.length === 0) fail('paving polygon');
      for (const ring of polygon) {
        if (!Array.isArray(ring) || ring.length < 3 || !ring.every(point => vector(point, 2, 1e6))) fail('paving ring');
      }
    }
    // 上限放宽到 6000（原 500）：每个场景约 160 件街具，合并世界实测 1608 件。
    // 上限只是挡住"把每个窗台都塞进来"这类错误，不是性能闸（街具本来就被合并成少数 mesh）。
    if (!Array.isArray(street.placements) || street.placements.length > 6000) fail('street placements');
    for (const placement of street.placements) {
      if (!object(placement) || !['tree', 'lamp', 'bench', 'sign'].includes(String(placement.kind)) ||
        !vector([placement.x, placement.z, placement.yaw], 3) || placement.yaw !== 0) fail('street placement');
    }
  }
  if (raw.seaBridge !== undefined) {
    // 复用 data.ts 的校验：索引里的桥与单 JSON 的桥必须是同一套契约，
    // 否则"单 JSON 能过、瓦片索引不认"只会在浏览器里以"没有桥"的形式出现。
    const bridge = raw.seaBridge;
    if (!object(bridge) || typeof bridge.id !== 'string' || typeof bridge.name !== 'string' ||
      !Array.isArray(bridge.axis) || bridge.axis.length < 2 ||
      !bridge.axis.every(point => vector(point, 2)) ||
      !finite(bridge.deckHeight) || !finite(bridge.deckWidth)) fail('seaBridge');
    if (bridge.spans !== undefined && (!Array.isArray(bridge.spans) ||
      !bridge.spans.every(span => finite(span) && span >= 20 && span <= 2000))) fail('seaBridge spans');
  }
  if (raw.elevated !== undefined) {
    // 与单 JSON 共用 data.ts 的契约；漏校验只会以"瓦片场景没有高架"的形式静默出现。
    try { validateCityElevated(raw.elevated, 'elevated', coordLimit); } catch (error) { fail(`elevated（${(error as Error).message}）`); }
  }
  if (raw.counts !== undefined) {
    if (!object(raw.counts) || !nonNegativeInteger(raw.counts.buildings) || !nonNegativeInteger(raw.counts.roads) ||
      (raw.counts.greens !== undefined && !nonNegativeInteger(raw.counts.greens))) fail('counts');
  }
  if (!Array.isArray(raw.tiles) || raw.tiles.length === 0 || raw.tiles.length > 20000) fail('tiles');
  const ids = new Set<string>();
  for (const tile of raw.tiles) {
    // 瓦片 id 允许负数：合并世界索引用的是**全局格** id（`-18_-2`），
    // 因为世界原点是福田、宝安/南山都在原点西侧/南侧。单场景仍是 `0_0` 起的非负格。
    if (!object(tile) || typeof tile.id !== 'string' || !/^-?\d+_-?\d+$/.test(tile.id)) fail('tile id');
    if (ids.has(tile.id)) fail(`重复瓦片 ${tile.id}`);
    ids.add(tile.id);
    if (!vector(tile.bounds, 4)) fail(`tile ${tile.id} bounds`);
    if (tile.bounds[0]! >= tile.bounds[2]! || tile.bounds[1]! >= tile.bounds[3]!) fail(`tile ${tile.id} bounds order`);
    if (!validTileFile(tile.file)) fail(`tile ${tile.id} file`);
    // 合并世界索引的偏移：必须是整数米（±1e6 足够覆盖全省 792×586km）。
    // 非整数会让相邻片出现亚米级缝，且同一格不同场景算出的格 id 会漂移。
    if (tile.offset !== undefined) {
      if (!vector(tile.offset, 2, 1e6) || !tile.offset.every(value => Number.isInteger(value))) {
        fail(`tile ${tile.id} offset`);
      }
    }
    if (tile.counts !== undefined) {
      if (!object(tile.counts) || !nonNegativeInteger(tile.counts.buildings) || !nonNegativeInteger(tile.counts.roads) ||
        (tile.counts.greens !== undefined && !nonNegativeInteger(tile.counts.greens))) {
        fail(`tile ${tile.id} counts`);
      }
    }
  }
  return raw as unknown as CityTileIndex;
}

/**
 * 单片 payload → 带全局字段的 `CityData`。
 *
 * 为什么要包一层：`facadeChunks` / `roadGeometry` / 地标收分都吃 `CityData`，
 * 而 data.ts 的 `parseCityData` 就是"瓦片里每栋楼/每段路合法不合法"的既有校验器。
 * 用它而不是再写一份 building/road 校验，能保证单 JSON 与瓦片两条路径的边界一致。
 */
export function tileCityData(index: CityTileIndex, tile: CityTileDef, payload: CityTilePayload): CityData {
  const [x0, z0, x1, z1] = tile.bounds;
  const inside = (value: number, min: number, max: number): number => Math.min(Math.max(value, min + 0.01), max - 0.01);
  const street: CityStreet = index.street ?? { pavingHeight: 0.12, paving: [], placements: [] };
  return {
    version: 1,
    name: index.name,
    origin: index.origin,
    bounds: [x0, z0, x1, z1],
    spawn: [inside(index.spawn[0], x0, x1), 0, inside(index.spawn[2], z0, z1)],
    buildings: payload.buildings,
    roads: payload.roads,
    ...(payload.greens ? { greens: payload.greens } : {}),
    street,
    attribution: index.attribution,
    ...(index.landmark ? { landmark: shallowLandmark(index.landmark) } : {}),
    ...(index.landmarks ? { landmarks: index.landmarks.map(shallowLandmark) } : {}),
    ...(index.water ? { water: index.water } : {}),
    ...(index.elevated ? { elevated: index.elevated } : {}),
    ...(index.note ? { note: index.note } : {}),
  };
}

/** 空瓦片校验占位（不参与渲染/统计）；见 `parseCityTile`。 */
function emptyTileMarker(tile: CityTileDef): CityBuilding {
  const [x0, z0] = tile.bounds;
  return {
    id: `__empty_tile__${tile.id}`, height: 1, heightSource: 'estimate',
    rings: [[[x0, z0], [x0 + 1, z0], [x0 + 1, z0 + 1], [x0, z0 + 1]]],
  };
}

function shallowLandmark(landmark: CityIndexLandmark): CityLandmark {
  return {
    id: landmark.id, name: landmark.name, height: landmark.height,
    // 壳体地标没有 profile、但必须把 kind/shell 带到 `CityData`：瓦片路径靠它建 city-shell，
    // 也靠它算出"壳内体量"（LOD0 不重复画两馆的方盒）。
    // `kind: 'towers'` 同理：靠 `bridges` 建 city-bridges，漏掉就等于瓦片模式没有连廊。
    ...(landmark.profile ? { profile: landmark.profile } : {}),
    ...(landmark.kind ? { kind: landmark.kind } : {}),
    ...(landmark.shell ? { shell: landmark.shell } : {}),
    ...(landmark.bridges ? { bridges: landmark.bridges } : {}),
    ...(landmark.ends ? { ends: landmark.ends } : {}),
    // `kind: 'roofWave'`（市民中心大屋顶）同理：只带 kind 不带 roofWave，
    // 下游 `validateCityLandmark` 会判"roofWave 缺失"直接抛错——瓦片场景只要
    // 有这类地标就整片加载失败。这个字段以前漏了，合并世界（福田有市民中心）才暴露出来。
    ...(landmark.roofWave ? { roofWave: landmark.roofWave } : {}),
  };
}

/**
 * 校验单片 JSON 并返回 payload。
 *
 * `counts` 是烘焙器的自检：索引说这片有 N 栋，payload 就必须正好 N 栋 ——
 * 少/多都说明切瓦片时丢楼或重复归属，直接报错比"画面少几栋"更容易定位。
 */
/**
 * 校验地形网格。
 *
 * 上限按真实场景定：梧桐山 6km / 64m = 94 步（8,836 顶点）。
 * 给到 512 步（26 万顶点）已经很宽——再高就该分片，而不是单片塞进来，
 * 否则一次 JSON 解析就会卡住主线程（这是"参数写错一位"的保护）。
 */
function validateTileTerrain(raw: unknown, file: string): TileTerrain {
  if (!object(raw)) throw new Error(`瓦片内容不合法：${file}（terrain 必须是对象）`);
  const steps = raw.steps;
  if (!finite(steps) || !Number.isInteger(steps) || steps < 2 || steps > 512) {
    throw new Error(`瓦片内容不合法：${file}（terrain.steps 必须是 2..512 的整数）`);
  }
  if (!finite(raw.gridM) || raw.gridM <= 0 || raw.gridM > 5000) {
    throw new Error(`瓦片内容不合法：${file}（terrain.gridM 必须是 0..5000 的米数）`);
  }
  if (!finite(raw.originX) || !finite(raw.originZ)) {
    throw new Error(`瓦片内容不合法：${file}（terrain 缺少 originX/originZ）`);
  }
  if (!Array.isArray(raw.heights) || raw.heights.length !== steps * steps) {
    throw new Error(`瓦片内容不合法：${file}（terrain.heights 必须是 ${steps * steps} 个数）`);
  }
  // 高程上限 9000m（珠峰 8848）——超过说明是编码错误，不是地形。
  const heights = raw.heights as number[];
  for (let index = 0; index < heights.length; index++) {
    const value = heights[index]!;
    if (!finite(value) || value < -500 || value > 9000) {
      throw new Error(`瓦片内容不合法：${file}（terrain.heights[${index}] = ${String(value)} 超出 -500..9000）`);
    }
  }
  return {
    steps, gridM: raw.gridM, originX: raw.originX, originZ: raw.originZ,
    heights,
  };
}

export function parseCityTile(raw: unknown, index: CityTileIndex, tile: CityTileDef): CityTilePayload {  if (!object(raw) || !Array.isArray(raw.buildings) || !Array.isArray(raw.roads)) {
    throw new Error(`瓦片内容不合法：${tile.file}（需要 buildings[] / roads[]）`);
  }
  if (raw.greens !== undefined && !Array.isArray(raw.greens)) throw new Error(`瓦片内容不合法：${tile.file}（greens 必须是数组）`);
  const terrain = raw.terrain === undefined ? undefined : validateTileTerrain(raw.terrain, tile.file);
  // facilities 的 schema 由 `mountain-facilities.ts` 自己保证（生成端自检过）；
  // 这里只做类型透传，不重复校验——两份校验必然漂移。
  const facilities = raw.facilities === undefined ? undefined : raw.facilities as Facilities;
  const payload: CityTilePayload = {
    buildings: raw.buildings as CityBuilding[], roads: raw.roads as CityRoad[],
    ...(raw.greens !== undefined ? { greens: raw.greens as CityGreen[] } : {}),
    ...(terrain ? { terrain } : {}),
    ...(facilities ? { facilities } : {}),
  };
  try {
    const data = tileCityData(index, tile, payload);
    // 海面/空地瓦片可以 0 栋楼；但 data.ts 的 schema 要求 buildings 非空。
    // 校验时塞一个 1m 占位块（只用于校验，不进 payload/不进渲染）。
    if (!data.buildings.length) data.buildings = [emptyTileMarker(tile)];
    // 上限按**索引**尺度推导，不是片的 bounds：合并世界的 `street`/`water`/地标
    // 是世界坐标，而单片 bounds 只是场景本地范围（±2.5km）。
    // 用片的 bounds 算会得到 5000，世界坐标的街具照样被判越界。
    parseCityData(data, indexCoordLimit(index));
  } catch (error) {
    throw new Error(`瓦片内容不合法：${tile.file}`, { cause: error });
  }
  if (tile.counts) {
    if (tile.counts.greens !== undefined && (payload.greens?.length ?? 0) !== tile.counts.greens) {
      throw new Error(`瓦片数量与索引不符：${tile.id} 期望 ${tile.counts.greens} 块绿地，收到 ${payload.greens?.length ?? 0}`);
    }
    if (payload.buildings.length !== tile.counts.buildings || payload.roads.length !== tile.counts.roads) {
      throw new Error(
        `瓦片数量与索引不符：${tile.id} 期望 ${tile.counts.buildings} 栋/${tile.counts.roads} 路，` +
        `收到 ${payload.buildings.length} 栋/${payload.roads.length} 路`,
      );
    }
  }
  return payload;
}

// ───────────────────────────── 加载器（index → 预取） ─────────────────────────────

export interface TileLoadSource {
  /** 取 JSON（浏览器里是 fetch().json()，测试里可以是内存表/文件）。 */
  loadJson(url: string): Promise<unknown>;
  /** `index.json` 的完整 URL（tile.file 以它为基准）。 */
  baseUrl: string;
}

/**
 * W-020：瓦片加载/构建立的分段计时。
 *
 * 为什么在 loader 层：hongkong 单城 >12 分钟，页面级轮询（`__worldDebug.read()`）在该场景慢到不可用，
 * 只能在这里打点。开销可忽略（每次 push 一条），数组上限 2,000 条防止长跑吃内存。
 */
export type TileTimingPhase = 'net' | 'json' | 'build' | 'collide';
export interface TileTimingEntry { phase: TileTimingPhase; id: string; ms: number }

const TILE_TIMINGS: TileTimingEntry[] = [];

const TILE_TIMING_LOG = typeof location !== 'undefined' && /(?:^|[?&])tiletimings=1/.test(location.search);

export function recordTileTiming(phase: TileTimingPhase, id: string, ms: number): void {
  TILE_TIMINGS.push({ phase, id, ms });
  // 主线程饱和时 evaluate 读不到内存里的统计，所以可选地打 console（CDP 事件不会被主线程阻塞）。
  if (TILE_TIMING_LOG) console.log(`[tile-timing] ${phase} ${id} ${ms.toFixed(0)}`);
  if (TILE_TIMINGS.length > 2000) TILE_TIMINGS.splice(0, TILE_TIMINGS.length - 2000);
}

let lastFrameLogAt = 0;

/**
 * W-020：把 streamer 的「一帧花了多久、做了几个 op」也打到 console（500ms 节流）。
 * 为什么需要：hongkong 的 fetch await 要等主线程续体，帧时间塌才把 20ms 的活拖成 20s；
 * 没有帧时间分布就只能猜。页面 evaluate 在主线程饱和时读不到，console 走 CDP 没这问题。
 */
export function logTileFrame(ms: number, ops: number): void {
  if (!TILE_TIMING_LOG) return;
  const now = performance.now();
  if (now - lastFrameLogAt < 500) return;
  lastFrameLogAt = now;
  console.log(`[tile-frame] ms=${ms.toFixed(0)} ops=${ops}`);
}

if (TILE_TIMING_LOG && typeof requestAnimationFrame !== 'undefined') {
  // W-020：rAF 帧间隔（真实渲染帧时间）。streamer 的 [tile-frame] 只覆盖"一帧 budget 循环"，
  // 而 fetch/json 的 await 续体要排在渲染帧之后——只有 rAF 间隔能证明主线程被谁占住。
  let lastTick = performance.now();
  let sum = 0;
  let count = 0;
  const tick = (now: number): void => {
    const delta = now - lastTick;
    lastTick = now;
    sum += delta;
    count += 1;
    if (count >= 30) {
      console.log(`[raf] avg=${(sum / count).toFixed(0)}ms n=${count}`);
      sum = 0;
      count = 0;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function percentile(values: number[], ratio: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))]!);
}

/** 控制台/验收读这份：每阶段 count / sum / p50 / p95 / max + 最慢 5 条。 */
/** `?tiletimings=1` 时返回 true（给 runtime 打帧计数用）。 */
export function tileTimingLogEnabled(): boolean {
  return TILE_TIMING_LOG;
}

export function tileTimingStats(): {
  total: number;
  phases: Record<TileTimingPhase, { count: number; sum: number; p50: number; p95: number; max: number }>;
  slowest: TileTimingEntry[];
} {
  const phases: Record<TileTimingPhase, { count: number; sum: number; p50: number; p95: number; max: number }> =
    { net: { count: 0, sum: 0, p50: 0, p95: 0, max: 0 },
      json: { count: 0, sum: 0, p50: 0, p95: 0, max: 0 },
      build: { count: 0, sum: 0, p50: 0, p95: 0, max: 0 },
      collide: { count: 0, sum: 0, p50: 0, p95: 0, max: 0 } };
  for (const phase of ['net', 'json', 'build', 'collide'] as const) {
    const values = TILE_TIMINGS.filter(entry => entry.phase === phase).map(entry => entry.ms);
    phases[phase] = {
      count: values.length,
      sum: Math.round(values.reduce((sum, value) => sum + value, 0)),
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
      max: Math.round(values.length ? Math.max(...values) : 0),
    };
  }
  return {
    total: TILE_TIMINGS.length,
    phases,
    slowest: [...TILE_TIMINGS].sort((a, b) => b.ms - a.ms).slice(0, 5)
      .map(entry => ({ ...entry, ms: Math.round(entry.ms) })),
  };
}

if (typeof window !== 'undefined') {
  (window as unknown as { __tileTimings?: unknown }).__tileTimings = { read: tileTimingStats };
}

/** 供 `loadCity` 使用：fetch 一个 JSON，非 2xx 带 URL 抛错。 */
export async function fetchTileJson(url: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  // W-020：net 与 json 分开计时 —— "fetch 20s" 必须分清是网络/服务器慢，还是主线程把 json 解析拖后。
  const id = url.split('/').slice(-2).join('/');
  const started = performance.now();
  const response = await fetchImpl(url);
  const afterFetch = performance.now();
  if (!response.ok) throw new Error(`瓦片数据加载失败（HTTP ${response.status}）：${url}`);
  const raw = await response.json();
  const afterJson = performance.now();
  recordTileTiming('net', id, afterFetch - started);
  recordTileTiming('json', id, afterJson - afterFetch);
  return raw;
}

/** 出生前同步预取 3×3 片（JSON + 校验）；mount 里 `warmup()` 再同步建几何。 */
export async function prefetchSpawnTiles(index: CityTileIndex, source: TileLoadSource): Promise<Map<string, CityTilePayload>> {
  const entries = await Promise.all(spawnTileIds(index).map(async id => {
    const def = index.tiles.find(tile => tile.id === id)!;
    try {
      const raw = await source.loadJson(new URL(def.file, source.baseUrl).href);
      return [id, parseCityTile(raw, index, def)] as const;
    } catch (error) {
      throw new Error(`出生瓦片加载失败（${index.scene}/${id}）`, { cause: error });
    }
  }));
  return new Map(entries);
}

// ───────────────────────────── 纯决策函数 ─────────────────────────────

/** 玩家到瓦片 AABB 的最近距离（米）；在片内为 0。 */
export function tileDistanceTo(px: number, pz: number, bounds: readonly [number, number, number, number],
  offset?: readonly [number, number]): number {
  // 合并世界索引的片要按"世界位置"算距离：玩家坐标是世界坐标，
  // 片 bounds 是场景本地坐标。少了这一步，所有合并片的距离都会错开 offset，
  // LOD/碰撞环/卸载会在错误的地方触发（远处片被当成贴脸、贴脸片被卸载）。
  const ox = offset ? offset[0] : 0;
  const oz = offset ? offset[1] : 0;
  const dx = Math.max(bounds[0] + ox - px, 0, px - (bounds[2] + ox));
  const dz = Math.max(bounds[1] + oz - pz, 0, pz - (bounds[3] + oz));
  return Math.hypot(dx, dz);
}

/** 瓦片在世界坐标里的 AABB（合并世界索引用；单场景等于自身 bounds）。 */
export function tileWorldBounds(def: CityTileDef): [number, number, number, number] {
  const ox = def.offset ? def.offset[0] : 0;
  const oz = def.offset ? def.offset[1] : 0;
  return [def.bounds[0] + ox, def.bounds[1] + oz, def.bounds[2] + ox, def.bounds[3] + oz];
}

/** 距离 → 目标 LOD；`keep` = 只保留已加载的片，不再新加载。 */
export type TileTarget = 'lod0' | 'lod1' | 'keep' | 'unload';

export function targetLod(
  distance: number,
  lod0 = LOD0_DISTANCE,
  lod1 = LOD1_DISTANCE,
  unload = UNLOAD_DISTANCE,
  current: 'lod0' | 'lod1' | null = null,
): TileTarget {
  /**
   * 迟滞（2026-11-22 修）：飞行时 128m/s 穿过 600m 边界，LOD0↔LOD1 每帧来回切，
   * 表现就是"楼/屋顶一闪一闪刷新又消失"。升级阈值比降级阈值低 160m，
   * 卸载比加载远 300m；不在边界来回抖动。
   */
  const hysteresis = 160;
  if (current === 'lod0') {
    if (distance > unload + 300) return 'unload';
    if (distance <= lod0 + hysteresis) return 'lod0';
    if (distance <= lod1) return 'lod1';
    return 'keep';
  }
  if (current === 'lod1') {
    if (distance > unload + 300) return 'unload';
    if (distance <= Math.max(0, lod0 - hysteresis)) return 'lod0';
    if (distance <= lod1 + hysteresis) return 'lod1';
    return 'keep';
  }
  if (distance > unload) return 'unload';
  if (distance <= lod0) return 'lod0';
  if (distance <= lod1) return 'lod1';
  return 'keep';
}

export function tileIdFor(ix: number, iz: number): string {
  return `${ix}_${iz}`;
}

/** 某点所在瓦片 id；点不在 `bounds` 内或没有该片时返回 null。 */
export function tileIdAt(index: CityTileIndex, x: number, z: number): string | null {
  if (x < index.bounds[0] || x > index.bounds[2] || z < index.bounds[1] || z > index.bounds[3]) return null;
  const id = tileIdFor(
    Math.floor((x - index.bounds[0]) / index.tileSize),
    Math.floor((z - index.bounds[1]) / index.tileSize),
  );
  return index.tiles.some(tile => tile.id === id) ? id : null;
}

/** 出生点 3×3 的瓦片 id（中心片优先，其余按到出生点距离排序）。 */
export function spawnTileIds(index: CityTileIndex): string[] {
  const [x, , z] = index.spawn;
  // 单场景（没有片带 offset）：沿用原来的格算法——`(坐标 - bounds 左下) / tileSize`。
  // 这条路径必须逐字节保持不变，`tiles.test.ts` 与真实南山/宝安数据都锁着它。
  //
  // 合并世界（片带 offset）：瓦片 id 是**全局格**（`-20_-6`），bounds 是场景本地坐标，
  // 两者相减得不到全局格。这时改用"世界位置落在哪个片的 AABB 里"定位中心片。
  const merged = index.tiles.some(tile => tile.offset);
  const present = new Map(index.tiles.map(tile => [tile.id, tile]));
  let ids: string[] = [];

  if (!merged) {
    const centerX = Math.floor((x - index.bounds[0]) / index.tileSize);
    const centerZ = Math.floor((z - index.bounds[1]) / index.tileSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const id = tileIdFor(centerX + dx, centerZ + dz);
        if (present.has(id)) ids.push(id);
      }
    }
  } else {
    const centerTile = index.tiles.find(tile => {
      const [x0, z0, x1, z1] = tileWorldBounds(tile);
      return x >= x0 && x <= x1 && z >= z0 && z <= z1;
    });
    if (!centerTile) {
      // 出生点不在任何片的框内（合并世界的片是稀疏的）：取离出生点最近的 9 片。
      return [...index.tiles]
        .sort((a, b) => centerDistance(x, z, a) - centerDistance(x, z, b))
        .slice(0, 9)
        .map(tile => tile.id);
    }
    const [cx0, cz0] = tileWorldBounds(centerTile);
    const centerX = Math.round(cx0 / index.tileSize);
    const centerZ = Math.round(cz0 / index.tileSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const id = tileIdFor(centerX + dx, centerZ + dz);
        if (present.has(id)) ids.push(id);
      }
    }
  }
  return ids.sort((a, b) => centerDistance(x, z, present.get(a)!) - centerDistance(x, z, present.get(b)!));
}

/** 点到片中心的距离（用世界 AABB，对单场景与合并世界都成立）。 */
function centerDistance(x: number, z: number, tile: CityTileDef): number {
  const [x0, z0, x1, z1] = tileWorldBounds(tile);
  return Math.hypot((x0 + x1) / 2 - x, (z0 + z1) / 2 - z);
}

// ───────────────────────────── LOD1 盒子 ─────────────────────────────

/**
 * LOD1 顶盖色：比侧墙暗一档，鸟瞰时楼顶读作"屋顶"而不是和侧墙一样的一块亮板。
 *
 * 为什么只改颜色、不加几何：每栋楼必须保持 **12 三角**（`tiles.test.ts` 与瓦片契约
 * §5 都锁着这个数）；600–1500m 外再给顶盖加一圈女儿墙既看不见又白付三角形。
 */
export const LOD1_CAP_COLOR = [0.09, 0.105, 0.12] as const;

/**
 * LOD1 侧墙的竖向明暗（乘在 tint 上，只写顶点色，不加几何/贴图）：墙脚压暗、墙顶提亮，
 * 远看有"体块感"而不是一块平板。两端均值 ≈ 1，所以整栋平均色仍对齐近景立面。
 */
export const LOD1_WALL_GRADIENT = { bottom: 0.82, top: 1.16 } as const;

/** 每栋楼一个盒子的 LOD1（12 三角形/栋），顶点色写 tint，不采样立面 atlas。 */
export function lod1Geometry(buildings: readonly CityBuilding[]): THREE.BufferGeometry {
  if (!buildings.length) return emptyGeometry();
  const parts: THREE.BufferGeometry[] = [];
  for (const building of buildings) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const ring of building.rings) {
      for (const [x, z] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minZ)) continue;
    const width = Math.max(0.6, maxX - minX), depth = Math.max(0.6, maxZ - minZ);
    const geometry = new THREE.BoxGeometry(width, building.height, depth);
    geometry.translate((minX + maxX) / 2, building.height / 2, (minZ + maxZ) / 2);
    const tint = TILE_TINT_RGB[facadeTint(building.id)];
    const count = geometry.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    const position = geometry.getAttribute('position');
    for (let i = 0; i < count; i++) {
      const k = position.getY(i) > building.height / 2 ? LOD1_WALL_GRADIENT.top : LOD1_WALL_GRADIENT.bottom;
      colors.set([tint[0] * k, tint[1] * k, tint[2] * k], i * 3);
    }
    // BoxGeometry 的顶点顺序固定：px, nx, py, ny, pz, nz 各 4 个；py（顶面）是 8..11。
    for (let i = 8; i < 12; i++) colors.set(LOD1_CAP_COLOR, i * 3);
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    // 不采样 atlas：删掉 uv，既是"远景纯色盒"的证据，也省下 24×2 floats/栋。
    geometry.deleteAttribute('uv');
    parts.push(geometry);
  }
  if (!parts.length) return emptyGeometry();
  const merged = mergeGeometries(parts, false);
  parts.forEach(part => part.dispose());
  if (!merged) return emptyGeometry();
  merged.computeBoundingSphere();
  return merged;
}

function hasVertices(geometry: THREE.BufferGeometry): boolean {
  const position = geometry.getAttribute('position');
  return position !== undefined && position.count > 0;
}

// ───────────────────────────── 流式加载器 ─────────────────────────────

/** 流式加载需要的材质（由 `CityScene` 按 surfaces 建好并登记到销毁路径）。 */
export interface TileMaterialSet {
  /** 立面按 样式 × 色调 复用单 JSON 路径的同一批材质（9 个）。 */
  facade: Record<FacadeStyle, Record<FacadeTint, THREE.Material>>;
  lod1: THREE.Material;
  roads: THREE.Material;
  walkways: THREE.Material;
  sidewalks: THREE.Material;
  /**
   * 瓦片模式的静态低模车材质（顶点色、金属漆）。**可选**：没有就不建 `city-cars`。
   *
   * 注意它不是每片一个：`TileStreamer` 把已加载 LOD0 片的车候选合并成**一个**
   * `city-cars` mesh，否则 9 片 × 14 批 = 126 会破 draw call 预算。
   */
  cars?: THREE.Material;
  /**
   * LOD0 屋顶细节（女儿墙 + 设备盒），跨片共享一个材质。
   *
   * **只有 LOD0 片会用它**：LOD1 是 600m 外的盒子，加屋顶只是浪费三角形。
   * 这个材质/几何都不进 `colliderArrays()`——屋顶细节不参与碰撞。
   */
  roofs: THREE.Material;
/**
   * 首层带材质（底商/大堂的玻璃 + 门洞），**全局共享一份**。
   *
   * 每片 new 一个材质 = 32 片 32 个材质 + 32 次 shader 编译；
   * 缺省退回 `roofs`，只为让旧 fixture/旧调用方不崩（生产路径一定传）。
   */
  groundBand?: THREE.Material;
  /** 绿地地块材质（跨片共享）。**可选**：没有就不建绿地（旧调用方/测试不受影响）。 */
  greens?: THREE.Material;
  /**
   * 景区步道/石阶材质（跨片共享）。**可选**：没有就不建步道。
   *
   * 缺省退回 `facilityMaterial()` 的单例——设施材质参数是景区设施线的
   * 领域知识，放在 `./mountain-facilities` 里维护，这里不重复定义。
   */
  trails?: THREE.Material;
  /** 绿地里的树（街树材质，跨片共享）；只有 LOD0 片建。 */
  greenTrees?: THREE.Material;
  /** 街面 kit 材质（店面模块，顶点色）；**可选**：没有就不建。 */
  streetfront?: THREE.Material;
  /** 立面 kit 材质（层间线/竖鳍/转角柱，顶点色）；**可选**。 */
  facadeKit?: THREE.Material;
  /** 屋顶 kit 材质（水箱/楼梯间/空调/广告牌/太阳能，顶点色）；**可选**。 */
  roofKit?: THREE.Material;
}

/** 碰撞适配器：生产环境是 Rapier，测试里可以是记录器。 */
export interface TileCollisionAdapter {
  /**
   * 烘焙一片的碰撞。
   *
   * `offset` 是合并世界索引的整数米平移；单场景为 `undefined`。
   * 为什么要在这里传：顶点保持片本地坐标（与渲染同一份），平移必须落在 collider 上，
   * 否则渲染在 (x+offset) 而碰撞在 x，玩家会撞到"看不见的墙"、又能穿过眼前真实的楼。
   * 用 collider 的 translation 而不是改顶点，是为了让渲染与碰撞继续共用同一份顶点数据。
   */
  bake(vertices: Float32Array, indices: Uint32Array, offset?: readonly [number, number]): unknown;
  remove(handle: unknown): void;
}

export interface TileStreamerOptions {
  index: CityTileIndex;
  group: THREE.Group;
  materials: TileMaterialSet;
  /** 按完整 URL 取 JSON。 */
  loadJson(url: string): Promise<unknown>;
  /** `index.json` 的完整 URL。 */
  baseUrl: string;
  collision?: TileCollisionAdapter;
  preloaded?: ReadonlyMap<string, CityTilePayload>;
  now?: () => number;
  maxOpsPerFrame?: number;
  budgetMs?: number;
  lod0Distance?: number;
  lod1Distance?: number;
  unloadDistance?: number;
  collisionDistance?: number;
  /**
   * T-086：瓦片路径的拼楼器输入（只在 B 风格桌面档由 runtime 传入）。
   * 不传时瓦片装配逐字节不变。Lead 只加了这个类型字段，用法由 T-086 在 buildLod0 里实现。
   */
  kits?: { registry: KitRegistry; assets: KitAssetMap };
  /**
   * W-035：瓦片路径的座位出口（runtime 传入，指向场景级 `room.seats`）。
   * 不传时瓦片路径不产生座位（行为与接线前一致）。`remove` 按对象引用回收本片生成的座位。
   */
  seats?: { add(list: CitySeat[]): void; remove(list: CitySeat[]): void };
}

export interface TileStats {
  tilesLoaded: number;
  lod0: number;
  lod1: number;
  collisionTiles: number;
  loadsLastFrame: number;
  msLastFrame: number;
  /** W-025：已挂临街面板的全局三角合计（跨片，用于日志/测试断言 ≤ TILE_STREET_BUDGET）。 */
  streetTriangleTotal?: number;
  /** W-025：已挂临街面板的全局 drawCall 合计。 */
  streetDrawCalls?: number;
  /** W-026：已挂 civic 立面块的全局三角合计（跨片，用于日志/测试断言 ≤ TILE_CIVIC_BUDGET）。 */
  civicTriangleTotal?: number;
  /** W-026：已挂 civic 立面块 InstancedMesh 总数。 */
  civicMeshCount?: number;
  /** W-028：已挂街道设施（lamp/pole/bin/hydrant/bench）的全局三角合计（跨片，用于断言 ≤ TILE_PROP_BUDGET）。 */
  propTriangleTotal?: number;
  /** W-028：已挂街道设施 InstancedMesh 总数（= drawCall）。 */
  propDrawCalls?: number;
  /** W-028：已挂街道设施逐种数量合计（跨片聚合）。 */
  propCounts?: Record<string, number>;
  /** W-029：已挂道路标线的全局三角合计（跨片，用于断言 ≤ TILE_MARKINGS_BUDGET）。 */
  markingsTriangleTotal?: number;
  /** W-029：已挂道路标线的 mesh 数（每片 1 个）。 */
  markingsMeshCount?: number;
  /** W-029：已挂路边停车（低模盒车）的全局辆数（跨片，用于断言 ≤ TILE_PARKED_BUDGET）。 */
  parkedCarTotal?: number;
  /** W-029：已挂路边停车的 mesh 数（每片 1 个）。 */
  parkedMeshCount?: number;
  /** W-029：已挂街上行人的全局人数（跨片，用于断言 ≤ TILE_CROWD_BUDGET）。 */
  crowdPersonTotal?: number;
  /** W-029：已挂行人层 mesh 数（每片 1 个）。 */
  crowdMeshCount?: number;
  /** W-030：上一次 tickCrowd 推进全部瓦片 crowd 的耗时（毫秒，T9 断言 ≤2ms/帧）。 */
  crowdUpdateMs?: number;
  /** W-031：当前背景车流的车辆数（聚合路网 planTraffic 出车，跨片一份）。 */
  trafficCars?: number;
  /** W-031：背景车流 InstancedMesh 数（sedan/taxi/van 各 1，最多 3 drawCall）。 */
  trafficMeshes?: number;
  /** W-031：背景车流累计重建次数（延迟重建；验收断言 10s 内 ≤8）。 */
  trafficRebuilds?: number;
}

export type TileOperationKind = 'collide' | 'load' | 'upgrade' | 'downgrade';

export interface TileOperation {
  kind: TileOperationKind;
  id: string;
  /** load 时的目标 LOD；其它操作为当前/目标推断值。 */
  lod: 'lod0' | 'lod1';
  /** 越小越先做：已加载片补碰撞 → 视锥内 → 距离近 → 降级。 */
  priority: number;
  visible: boolean;
}

interface TileRecord {
  def: CityTileDef;
  distance: number;
  lod: 'lod0' | 'lod1' | null;
  /** 已加载的原始 JSON：升降 LOD 不重新下载（compact 片最大 251KB）。 */
  payload: CityTilePayload | null;
  group: THREE.Group | null;
  /** 地形（梧桐山验证起）：山地片有，城市片为 null。 */
  terrainMesh: THREE.Mesh | null;
  /** 景区设施 mesh（2026-12-08 起）：按类别分多个；无设施的片为空数组。 */
  trailMeshes: THREE.Mesh[];
  terrainData: TileTerrain | null;
  /** 地形的 heightfield 碰撞体（与 trimesh 碰撞分开，因为拆除方式不同）。 */
  terrainCollider: RAPIER_NS.Collider | null;
  lod0Geometries: THREE.BufferGeometry[];
  lod0Meshes: THREE.Mesh[];
  /** LOD0 屋顶细节（不碰撞、不 bake）；降级到 LOD1 时一起删。 */
  roofGeometry: THREE.BufferGeometry | null;
  roofMesh: THREE.Mesh | null;
  /** 首层带（本片临街楼的底商/大堂 + 门洞）；LOD0 独有，降级一起拆。 */
  groundBandGeometry: THREE.BufferGeometry | null;
  groundBandMesh: THREE.Mesh | null;
  /** 街面 kit（LOD0 独有）：店面/雨棚/招牌/转角柱。 */
  streetfrontGeometry: THREE.BufferGeometry | null;
  streetfrontMesh: THREE.Mesh | null;
  /** 立面 kit（LOD0 独有）：层间线/竖鳍/转角柱。 */
  facadeKitGeometry: THREE.BufferGeometry | null;
  facadeKitMesh: THREE.Mesh | null;
  /** 屋顶 kit（LOD0 独有）。 */
  roofKitGeometry: THREE.BufferGeometry | null;
  roofKitMesh: THREE.Mesh | null;
  /** 绿地地块（随 LOD 保留，同道路）；树只在 LOD0。都不碰撞。 */
  greenGeometry: THREE.BufferGeometry | null;
  greenMesh: THREE.Mesh | null;
  greenTreeGeometry: THREE.BufferGeometry | null;
  greenTreeMesh: THREE.Mesh | null;
  /** LOD1 盒子几何（远景）；与 LOD0 互斥。 */
  lod1Geometry: THREE.BufferGeometry | null;
  lod1Mesh: THREE.Mesh | null;
  /** 本片 LOD0 的静态车候选（建 LOD0 时算一次；降级/卸载即清空）。 */
  cars: CarPlacement[];
  roads: THREE.BufferGeometry[];
  roadMeshes: THREE.Mesh[];
  allGeometries: THREE.BufferGeometry[];
  /** T-086/T-052：瓦片里拼楼器组件的 InstancedMesh（几何/材质是共享资产，卸载只 dispose 网格本身）。 */
  kitMeshes: THREE.InstancedMesh[];
  /** T-052：本片塔楼占用的预算（卸载/降级时从全局减回去）。 */
  towerTriangles: number;
  towerGroups: string[];
  /**
   * W-024/W-025：本片临街面板件（cs_*）实际挂上的三角/drawCall。
   * 只记**真正挂上**的部分（超预算被 break 掉的不算），卸载/降级时按它从全局减回去。
   */
  streetPanelTriangles: number;
  streetPanelDrawCalls: number;
  /** W-026：本片 civic 立面块（crt_/pol_）实际挂上的三角/mesh 数。卸载/降级时按它回滚全局预算。 */
  civicFacadeTriangles: number;
  civicFacadeMeshes: number;
  /**
   * W-028：本片街道设施（lamp/pole/bin/hydrant/bench）实际挂上的三角/drawCall 与逐种数量。
   * 只记**真正挂上**的部分（超预算被 break 掉的不算），卸载/降级时按它回滚全局预算与聚合计数。
   */
  propTriangles: number;
  propDrawCalls: number;
  propCounts: Record<string, number>;
  /**
   * W-035：本片长椅生成的座位（每张 2 个）。已通过 `seats.add()` 加进场景级 `room.seats`；
   * 卸载/降级时 `seats.remove(record.seats)` 按对象引用移出并清空（只减一次）。
   */
  seats: CitySeat[];
  /**
   * W-029：本片道路标线 mesh（1 个，随片销毁）。材质是每片 new 的 `MeshBasicMaterial`
   * （与 runtime 那条同参数），所以卸载时要连材质一起 dispose（记在 `markingsMaterial`）。
   */
  markingsMesh: THREE.Mesh | null;
  markingsGeometry: THREE.BufferGeometry | null;
  markingsMaterial: THREE.Material | null;
  /** W-029：本片标线实际挂上的三角（卸载时从全局预算减回去）。 */
  markingsTriangles: number;
  /**
   * W-029：本片路边停车（低模盒车）mesh（1 个，随片销毁）。几何是 `carGeometryFromPlacements`
   * 合并出来的（每片一份，随片 dispose），材质是场景级共享的 `materials.cars`（不 dispose）。
   */
  parkedMesh: THREE.Mesh | null;
  parkedGeometry: THREE.BufferGeometry | null;
  /** W-029：本片实际摆了几辆路边停车（卸载时从全局预算减回去）。 */
  parkedCars: number;
  /**
   * W-029：本片街上的行人层（1 个 InstancedMesh，随片销毁）。几何/材质由 `buildCrowdLayer`
   * 内部 new（`CrowdLayer.dispose()` 会一起 dispose），所以这里只存 layer 引用。
   */
  crowdLayer: CrowdLayer | null;
  /** W-029：本片实际挂上的行人数（卸载时从全局预算减回去）。 */
  crowdPersons: number;
  /**
   * W-031：本片 LOD0 贡献给全局车流的 roads（聚合用）。卸载/降级时清空并标记聚合脏，
   * 由 `maybeRebuildTraffic` 延迟重建一次全局车流。**车流 mesh 不按片挂**（跨路网连续），
   * 所以这里只存 roads 引用，不存 mesh。
   */
  trafficRoads: CityRoad[] | null;
  /** T-086：城中村的"只碰撞不渲染"外皮（原立面被排除后玩家仍要撞墙）。 */
  collisionOnlyGeometries: THREE.BufferGeometry[];
  colliders: unknown[];
  busy: boolean;
  failures: number;
  disabled: boolean;
}

/** 视锥内的片优先这么多米：保证"先加载眼前能看见的"不被身后更近的片挤掉。 */
const FRUSTUM_PRIORITY_BONUS = 2000;
/** 连续失败几次后停用该片，避免坏文件每帧重试。 */
const MAX_TILE_FAILURES = 3;

/** T-052：已挂的全部瓦片塔楼组件合计预算（任务书：≤200 万三角、≤60 drawCall 组）。 */
const TILE_TOWER_BUDGET = { triangles: 2_000_000, groups: 60 } as const;

/**
 * W-025：已挂的**全部瓦片**临街面板件（cs_*）合计预算。
 *
 * 为什么需要：W-024 让面板按片挂，但每片只按自己的 `STREET_KIT.triangleBudget`（90 万）截，
 * 没有跨片上限——出生 3×3 实测已 41 mesh / 9,373 实例 / ~82 万三角，密集片区会继续涨，
 * "越流式越慢"。这里给一个全局封顶，超了就**少挂**（不改 GLB、不降模）。
 *
 * 值怎么定的（2026-12-11 实测，`WORLD_GPU=1`）：
 * - 出生 3×3 实测 ~82 万三角 / 41 mesh。若写 40 万会把出生片也截掉（出生观感直接变差）。
 * - 取 **100 万三角 / 80 mesh**：出生 3×3（82 万）**不触顶**（留 ~18 万 = 约 2 片稀疏片的余量），
 *   但密集片区再多挂 1~2 片就封顶，避免"越流式越慢"。面板三角密度（~9 万/片）远高于塔楼，
 *   所以比塔楼 200 万更紧；仍覆盖出生片不截。
 * - 出生片**不豁免**：100 万 > 82 万，出生 3×3 天然不触顶；无需特例，逻辑更简单。
 */
const TILE_STREET_BUDGET = { triangles: 1_000_000, groups: 80 } as const;

/**
 * W-026：已挂的**全部瓦片** civic 立面块（crt_/pol_）合计预算。
 *
 * 照 `TILE_STREET_BUDGET` 的写法：civic 立面块每块 ~630 三角，每栋 1–4 块，每片命中楼通常 0–3 栋，
 * 所以单片三角量很小（~几千）。这里给一个宽松但存在的全局封顶，防止极端片区（政府大院密集）
 * 越流式越涨。取 **20 万三角 / 60 mesh**：远高于实测单片量，但能兜住异常。
 */
const TILE_CIVIC_BUDGET = { triangles: 200_000, meshes: 60 } as const;

/**
 * W-028：已挂的**全部瓦片**街道设施（lamp/pole/bin/hydrant/bench）合计预算。
 *
 * 为什么需要：W-022 方案 C 只让瓦片路径 `lamp 7 / bench 2`（索引里 28 个点位），
 * 单 JSON 是 `lamp 1826 / pole 387 / bin 842 / hydrant 275 / bench 189`。W-028 按片从
 * `payload.roads` 生成后，密度回到同一量级，但必须给跨片封顶，否则密集片区越流式越慢。
 *
 * 值怎么定的（2026-12-11 实测，futian 6 片，`placeStreetProps` 逐片跑）：
 * - 单片三角：0_0 52,766 / 0_1 66,438 / 1_0 47,708 / 1_1 46,684 / 2_0 4,950 / 2_1 4,200；
 *   全 6 片合计 **222,746 三角**；每片 5 个 drawCall（5 种 × 1 变体各 1 个 InstancedMesh）。
 * - 出生 3×3 通常 3 片密集片 ≈ 16.6 万三角，**不触顶**（留 ~43 万 = 约 6 片密集片余量）。
 * - 取 **60 万三角 / 60 drawCall**：出生片与全 6 片都不触顶；密集片区再多挂 6~7 片封顶，
 *   避免"越流式越慢"。设施三角密度（~5 万/片）远低于临街面板（~9 万/片），所以比 100 万更宽松。
 * - 出生片**不豁免**：60 万 > 16.6 万，出生 3×3 天然不触顶；无需特例。
 *
 * **W-034 接树后重定（2026-12-11 实测，futian 6 片含 tree）**：
 * - 树 4366 棵 × 320 三角/棵 = **1,397,120 三角**；其它五类合计约 22 万三角；全 6 片合计约 1.62M。
 * - 树是街景主体、registry 无 lod 变体（v1/v2/v3 都是 320 三角），只能提预算（方案 A）。
 * - 取 **1.6M 三角 / 64 drawCall**：全 6 片（出生 3×3 会加载全部 6 片）不触顶，留 ~15% 余量。
 * - tree 在 `INSTANCED_KINDS` 里排**最后**：触顶时先砍树，不挤掉 lamp/bin/bench/hydrant。
 */
const TILE_PROP_BUDGET = { triangles: 1_600_000, drawCalls: 64 } as const;

/**
 * W-029：已挂的**全部瓦片**道路标线合计预算。
 *
 * 为什么需要：标线是"一层薄漆"（每片 1 个 mesh、1 drawCall），单片三角很小，但密集片区
 * 多片叠加仍要封顶，避免越流式越慢。
 *
 * 值怎么定的（2026-12-11 实测，futian 6 片，`roadMarkings({...data, roads: payload.roads})` 逐片跑）：
 * - 单片三角：0_0 5,376 / 0_1 6,964 / 1_0 5,620 / 1_1 6,256 / 2_0 134 / 2_1 300；
 *   全 6 片合计 **24,650 三角**（单 JSON 整城 27,210 三角，比值 0.91）。
 * - 出生 3×3 通常 3 片密集片 ≈ 1.8 万三角，**不触顶**（留 ~8 万 = 约 12 片密集片余量）。
 * - 取 **10 万三角**：出生片与全 6 片都不触顶；密集片区再多挂十几片封顶。
 * - 标线 drawCall 每片 1 个，不单独设上限（三角封顶已足够）。
 */
const TILE_MARKINGS_BUDGET = { triangles: 100_000 } as const;

/**
 * W-029：已挂的**全部瓦片**路边停车合计预算（辆）。
 *
 * 为什么需要：`carPlacements` 每片候选数随片内车行道数量变化（futian 单片 2–45 辆候选），
 * 不封顶的话密集片区会越流式越多。按距离排序取近的，超了少撒。
 *
 * 值怎么定的（2026-12-11 实测，futian 6 片，`carPlacements({...data, roads: payload.roads}, 9999)`）：
 * - 单片候选：0_0 34 / 0_1 45 / 1_0 38 / 1_1 35 / 2_0 2 / 2_1 2；全 6 片合计 **156 辆候选**。
 * - 取 **40 辆**：`carPlacements` 与单 JSON `city-cars` 是同一套低模盒车系统（单 JSON 取
 *   `CAR_COUNT=10` 辆），40 辆是它的 4 倍——出生 3×3 取最近 40 辆（覆盖 3 片密集片约 117 辆候选的
 *   三分之一），"路边有车"成立且不拖慢（40 × 24 三角 = 960 三角、1 drawCall）。
 * - 为什么不是任务书建议的 60：60 辆相对单 JSON `carPlacements`（10 辆）是 6 倍，超出"同数量级"；
 *   40 辆 = 4 倍，落在 [0.2,5] 内，验收脚本据此断言。任务书原话"先实测一片的候选数再定"，这是实测后的值。
 * - 与单 JSON 的 **GLB 停车层**（`__parkedDebug`，1,105 辆）不是同一系统（那是 `buildParkedLayer`
 *   + GLB 模型），所以不按 1:1 对齐；本层是"低模盒车"（同 `city-cars` 系统）。
 */
const TILE_PARKED_BUDGET = { cars: 40 } as const;

/**
 * W-029：已挂的**全部瓦片**街上行人合计预算（人）。
 *
 * 为什么需要：`planCrowd` 每片按片内道路长度 × 片区密度出人（futian 单片 25–579 人），
 * 不封顶的话密集片区会越流式越多（每片一个 InstancedMesh，矩阵上传是主线程代价）。
 *
 * 值怎么定的（2026-12-11 实测，futian 6 片，`prepareCrowdWorld({...data, roads: payload.roads})` + `planCrowd`）：
 * - 单片人数：0_0 577 / 0_1 544 / 1_0 477 / 1_1 579 / 2_0 25 / 2_1 34；全 6 片合计 **2,236 人**。
 * - 单 JSON 整城 **2,066 人**（比值 1.08）——按片生成与整城几乎一致（每片 nearSpawn 上限 300 是分片算的，
 *   所以略多）。
 * - 取 **4,000 人**：出生 3×3（futian 只有 6 片，全部加载 = 2,236）**不触顶**（留 ~1,764 = 约 3 片密集片余量），
 *   但密集片区再多挂 3~4 片就封顶，避免"越流式越慢"。超了 `break`（已加的不回滚）。
 */
const TILE_CROWD_BUDGET = { persons: 4_000 } as const;

/** W-029：每片路边停车候选上限（先按本片全部候选生成，再由全局预算按距离截）。 */
const TILE_PARKED_PER_TILE = 64;

/**
 * W-031：瓦片路径背景车流的总量预算（辆）。
 *
 * 为什么需要：车流是**跨路网连续**的，不能每片一套（车在片边界会凭空消失/掉头）。所以这里
 * 把「已加载 LOD0 片的 roads」聚合成一份路网，`prepareTrafficWorld → planTraffic` 一次出车。
 * 但流式过程中路网会随片增删，重建 = 重新 plan + 换 mesh，必须封顶，避免密集片区越流式越多。
 *
 * 值怎么定的（2026-12-11 实测，futian 6 片全加载，聚合 809 条路 → 189 条可撒车车行道，
 * 总长 50,932m，`planTraffic` 在 spawn 800m 内按 nearMax 截到 **120 辆**）：
 * - 单 JSON 整城 `__trafficDebug.read().cars` 实测也是 120（同一 nearMax 截断）。
 * - 每辆停车 LOD ≤272 三角；120 辆 ≈ 3.3 万三角，3 个 InstancedMesh（sedan/taxi/van 各 1 drawCall）。
 * - 取 **160 辆**：futian 全 6 片（120 辆）不触顶，留余量给其它场景更密的路网；超了 `planTraffic`
 *   的 `maxNear` 参数截断（近处先排，远处少吃名额），不会把出生点车流截空。
 */
const TILE_TRAFFIC_BUDGET = { cars: 160 } as const;

/**
 * W-031：聚合路网变化后，隔多久才重建车流（毫秒）。
 *
 * 为什么需要：流式加载时每片加载/卸载都会改聚合路网；若每变一次就重建，等于每片一次
 * `prepareTrafficWorld + planTraffic + 换 mesh`，主线程抖动。这里做**延迟重建**：
 * - 距上次重建 < `TRAFFIC_REBUILD_MIN_MS`（2s）不重建（节流下限）；
 * - 且要求「稳定」：距最后一次路网变化 ≥ `TRAFFIC_REBUILD_SETTLE_MS`（3s）才重建（等流式停下来）。
 * 两个条件都满足才重建，所以 10s 内最多约 3~4 次（验收要求 ≤8）。
 */
const TRAFFIC_REBUILD_MIN_MS = 2_000;
const TRAFFIC_REBUILD_SETTLE_MS = 3_000;
/** 瓦片内不做 nearSpawn 截断（近处片才被加载，截断交给流式本身）。 */
const TILE_TOWER_LAYOUT = { nearSpawn: 1e7, maxTowers: 99 } as const;

function emptyRecord(def: CityTileDef, distance: number): TileRecord {
  return {
    def, distance, lod: null, payload: null, group: null,
    terrainMesh: null, terrainCollider: null, trailMeshes: [], terrainData: null,
    lod0Geometries: [], lod0Meshes: [], roofGeometry: null, roofMesh: null,
    groundBandGeometry: null, groundBandMesh: null,
    streetfrontGeometry: null, streetfrontMesh: null,
    facadeKitGeometry: null, facadeKitMesh: null,
    roofKitGeometry: null, roofKitMesh: null,
    kitMeshes: [], collisionOnlyGeometries: [], towerTriangles: 0, towerGroups: [],
    streetPanelTriangles: 0, streetPanelDrawCalls: 0,
    civicFacadeTriangles: 0, civicFacadeMeshes: 0,
    propTriangles: 0, propDrawCalls: 0, propCounts: {}, seats: [],
    markingsMesh: null, markingsGeometry: null, markingsMaterial: null, markingsTriangles: 0,
    parkedMesh: null, parkedGeometry: null, parkedCars: 0,
    crowdLayer: null, crowdPersons: 0, trafficRoads: null,
    greenGeometry: null, greenMesh: null, greenTreeGeometry: null, greenTreeMesh: null,
    lod1Geometry: null, lod1Mesh: null,
    cars: [], roads: [], roadMeshes: [], allGeometries: [], colliders: [], busy: false, failures: 0, disabled: false,
  };
}

export class TileStreamer {
  readonly index: CityTileIndex;
  private readonly group: THREE.Group;
  private readonly materials: TileMaterialSet;
  private readonly loadJson: (url: string) => Promise<unknown>;
  private readonly baseUrl: string;
  private readonly collision: TileCollisionAdapter | undefined;
  private readonly preloaded: ReadonlyMap<string, CityTilePayload>;
  private readonly now: () => number;
  private readonly maxOpsPerFrame: number;
  private readonly budgetMs: number;
  /** W-020：由 CityScene.update 每帧喂入的实测渲染帧时间（毫秒）。 */
  private frameCostMs = 16;
  /** ?frameguard=0 关闭 W-020 帧时间护栏（A/B 对比用，不写进验收）。 */
  private readonly frameGuardEnabled =
    !(typeof location !== 'undefined' && /(?:^|[?&])frameguard=0/.test(location.search));
  /** 上一次真正 apply 了 op 的时间；配合护栏做"至少每 2s 放一个"。 */
  private lastProgressAt = 0;
  private readonly lod0Distance: number;
  private readonly lod1Distance: number;
  private readonly unloadDistance: number;
  private readonly collisionDistance: number;
  /** T-086：城中村拼楼器的注册表与资产（runtime 在 B 风格桌面档传入）。 */
  private readonly kits: { registry: KitRegistry; assets: KitAssetMap } | undefined;
  /** W-035：座位出口（runtime 传入，指向场景级 `room.seats`）；不传则瓦片路径不产生座位。 */
  private readonly seats: { add(list: CitySeat[]): void; remove(list: CitySeat[]): void } | undefined;
  /**
   * 整场景地形最高点（色带归一化用）。
   *
   * 为什么缓存在实例上：每片各自归一化会让相邻片的同一海拔算出不同颜色，
   * 山腰出现一条条色带接缝。第一次建地形时从**全部**瓦片数据算一次。
   */
  private terrainSceneMax = 0;
  /** 资产不全只警告一次（每片都 warn 会刷屏）。 */
  private villageWarned = false;
  private towerWarned = false;
  /** T-052：全局塔楼预算计数（跨已加载的所有 LOD0 片）。 */
  private towerTriangleTotal = 0;
  /** 已挂塔楼 InstancedMesh 总数（= drawCall；跨片同 module#variant 未合并，所以按 mesh 个数算）。 */
  private towerDrawCalls = 0;
  /** W-025：全局临街面板预算计数（跨已加载的所有 LOD0 片）。 */
  private streetTriangleTotal = 0;
  /** W-025：已挂临街面板 InstancedMesh 总数（= drawCall）。 */
  private streetDrawCalls = 0;
  /** W-026：全局 civic 立面块预算计数（跨已加载的所有 LOD0 片）。 */
  private civicTriangleTotal = 0;
  /** W-026：已挂 civic 立面块 InstancedMesh 总数。 */
  private civicMeshCount = 0;
  /** W-028：全局街道设施预算计数（跨已加载的所有 LOD0 片）。 */
  private propTriangleTotal = 0;
  /** W-028：已挂街道设施 InstancedMesh 总数（= drawCall）。 */
  private propDrawCalls = 0;
  /** W-028：已挂街道设施逐种数量合计（跨片聚合，供 `__tilePropsDebug` 断言）。 */
  private propCountTotal: Record<string, number> = {};
  /** W-029：全局道路标线三角合计（跨已加载的所有 LOD0 片）。 */
  private markingsTriangleTotal = 0;
  /** W-029：已挂标线 mesh 数。 */
  private markingsMeshCount = 0;
  /** W-029：全局路边停车辆数合计（跨已加载的所有 LOD0 片）。 */
  private parkedCarTotal = 0;
  /** W-029：已挂路边停车 mesh 数。 */
  private parkedMeshCount = 0;
  /** W-029：全局街上行人数合计（跨已加载的所有 LOD0 片）。 */
  private crowdPersonTotal = 0;
  /** W-029：已挂行人层 mesh 数。 */
  private crowdMeshCount = 0;
  /** W-030：上一次 `tickCrowd` 推进全部瓦片 crowd 的耗时（毫秒，供 T9 断言 ≤2ms/帧）。 */
  private crowdUpdateMs = 0;
  /** W-031：当前全局背景车流层（跨片一份；聚合路网延迟重建）。null = 还没建/已销毁。 */
  private trafficLayer: TrafficLayer | null = null;
  /** W-031：车流模型几何/材质（`parked-*.glb`），**只加载一次**，重建时复用（不重复 loadAsync）。 */
  private trafficModels: Partial<Record<TrafficKind, { geometry: THREE.BufferGeometry; material: THREE.Material }>> | null = null;
  /** W-031：模型加载中的 Promise（避免并发重复加载）。 */
  private trafficModelsLoading: Promise<void> | null = null;
  /** W-031：聚合路网是否脏（片加载/卸载改了 roads，待延迟重建）。 */
  private trafficDirty = false;
  /** W-031：最后一次路网变化的时间（now()），用于「3s 稳定」判定。 */
  private trafficChangedAt = 0;
  /** W-031：上一次重建车流的时间（now()），用于「2s 节流」判定。 */
  private trafficRebuiltAt = -Infinity;
  /** W-031：累计重建次数（验收断言 10s 内 ≤8）。 */
  private trafficRebuilds = 0;
  /** W-031：当前车流的车/三角/mesh 数（聚合后 planTraffic 出车，供 `__tileTrafficDebug` 断言）。 */
  private trafficCars = 0;
  private trafficTriangles = 0;
  private trafficMeshCount = 0;
  /** W-032：调试用玩家车覆盖（`__tileTrafficDebug.setPlayerCars`）；null = 用 update() 传入的 playerCars。 */
  private trafficDebugPlayerCars: readonly (readonly [number, number])[] | null = null;

  private readonly byId = new Map<string, CityTileDef>();
  private readonly records = new Map<string, TileRecord>();
  private readonly boxes = new Map<string, THREE.Box3>();
  private readonly frustum = new THREE.Frustum();
  private readonly viewMatrix = new THREE.Matrix4();
  /** 全局唯一的 `city-cars`（已加载 LOD0 片的车合并成一个 mesh）。 */
  private carsMesh: THREE.Mesh | null = null;
  private carsGeometry: THREE.BufferGeometry | null = null;
  /** LOD0 集合变了才重建；合并 10 辆车是恒定小开销，但不是每帧都做。 */
  private carsDirty = false;
  private playerX = 0;
  private playerZ = 0;
  private hasFrustum = false;
  private runningPromise: Promise<void> | null = null;
  private dirty = false;
  private loadsLastFrame = 0;
  private msLastFrame = 0;
  private disposed = false;

  constructor(options: TileStreamerOptions) {
    this.index = options.index;
    this.group = options.group;
    this.materials = options.materials;
    this.loadJson = options.loadJson;
    this.baseUrl = options.baseUrl;
    this.collision = options.collision;
    this.preloaded = options.preloaded ?? new Map();
    this.now = options.now ?? (() => performance.now());
    this.maxOpsPerFrame = options.maxOpsPerFrame ?? MAX_OPS_PER_FRAME;
    this.budgetMs = options.budgetMs ?? FRAME_BUDGET_MS;
    this.lod0Distance = options.lod0Distance ?? LOD0_DISTANCE;
    this.lod1Distance = options.lod1Distance ?? LOD1_DISTANCE;
    this.unloadDistance = options.unloadDistance ?? UNLOAD_DISTANCE;
    this.collisionDistance = options.collisionDistance ?? COLLISION_DISTANCE;
    this.kits = options.kits;
    this.seats = options.seats;
    for (const tile of options.index.tiles) this.byId.set(tile.id, tile);
    this.playerX = options.index.spawn[0];
    this.playerZ = options.index.spawn[2];
    // W-028：把瓦片街道设施的跨片聚合暴露给验收脚本（`verify-tile-props.py`）。
    // 单 JSON 路径的 `__propsDebug` 是整城一份；瓦片路径必须自己聚合，否则脚本只能
    // 遍历场景数 mesh（拿不到逐种 counts）。dispose 时删除，避免切场景读到旧值。
    if (typeof window !== 'undefined') {
      (window as unknown as { __tilePropsDebug?: unknown }).__tilePropsDebug = {
        read: () => ({
          counts: { ...this.propCountTotal },
          triangles: this.propTriangleTotal,
          drawCalls: this.propDrawCalls,
        }),
      };
      // W-029：三层街景（标线 / 路边停车 / 行人）的跨片聚合，供 `verify-tile-crowd.py` 断言。
      // 单 JSON 路径是 `__markingsDebug` / `__parkedDebug` / `__crowdDebug` 各一份；
      // 瓦片路径必须自己聚合（每片一个 mesh，脚本数不清），所以这里统一暴露。
      (window as unknown as { __tileCrowdDebug?: unknown }).__tileCrowdDebug = {
        read: () => ({
          markingsTriangles: this.markingsTriangleTotal,
          markingsMeshes: this.markingsMeshCount,
          parked: this.parkedCarTotal,
          parkedMeshes: this.parkedMeshCount,
          persons: this.crowdPersonTotal,
          crowdMeshes: this.crowdMeshCount,
          crowdUpdateMs: Math.round(this.crowdUpdateMs * 1000) / 1000,
        }),
      };
      // W-031：背景车流的跨片聚合（车流是全局一份，不是每片一套），供 `verify-tile-traffic.py` 断言。
      // 单 JSON 路径是 `__trafficDebug`；瓦片路径必须自己暴露 cars / 三角 / mesh / rebuilds。
      (window as unknown as { __tileTrafficDebug?: unknown }).__tileTrafficDebug = {
        read: () => ({
          cars: this.trafficCars,
          triangles: this.trafficTriangles,
          meshes: this.trafficMeshCount,
          rebuilds: this.trafficRebuilds,
        }),
        readCar: (index: number) => this.trafficLayer?.readCar(index) ?? null,
        // W-032：调试注入玩家车坐标（[[x,z]]），让背景车避让；传 null 清除。
        setPlayerCars: (cars: readonly (readonly [number, number])[] | null) => {
          this.trafficDebugPlayerCars = cars;
        },
      };
      // W-035：瓦片路径座位的跨片聚合，供 `verify-tile-seats.py` 断言。
      // 单 JSON 路径是 `__seatsDebug.read()`（返回场景级 room.seats 数组）；瓦片路径座位分散在
      // 各片 record 里，这里按片聚合出 {count, byTile}，并暴露场景级 room.seats 的实时长度对照。
      (window as unknown as { __tileSeatsDebug?: unknown }).__tileSeatsDebug = {
        read: () => {
          const byTile: Record<string, number> = {};
          let count = 0;
          for (const [id, record] of this.records) {
            if (record.seats.length) { byTile[id] = record.seats.length; count += record.seats.length; }
          }
          return { count, byTile };
        },
      };
    }
  }

  /** 出生装配：把 `loadCity` 预取好的 3×3 LOD0 同步挂上（LOD0 几何在这里建）。 */
  warmup(ids: readonly string[] = spawnTileIds(this.index)): number {
    let loaded = 0;
    for (const id of ids) {
      const def = this.byId.get(id);
      const payload = this.preloaded.get(id);
      if (!def || !payload || this.records.has(id)) continue;
      const record = this.ensureRecord(def);
      record.payload = payload;
      try {
        this.buildLod0(record, payload);
        loaded += 1;
      } catch (error) {
        console.error('[tiles] 出生瓦片装配失败', id, error);
        this.unload(id);
        continue;
      }
      record.distance = tileDistanceTo(this.playerX, this.playerZ, def.bounds, def.offset);
      if (record.distance <= this.collisionDistance) this.bakeCollision(record);
    }
    // 出生 3×3 的车候选在 buildLod0 里已算好：这里同步合并成一个 city-cars。
    if (this.carsDirty) this.rebuildCars();
    return loaded;
  }

  /**
   * 每帧调用：重算距离、立即卸载 >2000m、移出碰撞环 >250m，然后按预算推进 2 片。
   *
   * 卸载与碰撞移除是**立即**的（代价小且不做会让玩家撞到已看不见的墙）；
   * 加载/建几何/升降 LOD/建碰撞才进 2 片 / 8ms 预算。
   */
  /**
   * W-020：每帧把实测渲染帧时间喂进来（毫秒）。
   *
   * 为什么需要：hongkong/guangzhou 加载期帧时间 0.5–0.8s，`fetch/json` 的 await 续体排在 15+ 帧之后，
   * 表现成"每片 20s"。这里用帧时间做背压：超护栏就暂停新 op，让渲染先喘口气；
   * 2s 宽限期保证不会完全饿死（画面仍会缓慢推进）。
   */
  reportFrameMs(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.frameCostMs = ms;
  }

  /** W-020：3s 内没有装载进度 = 认为加载已稳定（给"加载期冻结阴影"解冻用）。 */
  isSettled(): boolean {
    return this.now() - this.lastProgressAt > 3000;
  }

  update(playerX: number, playerZ: number, camera?: THREE.PerspectiveCamera | null, dtMs?: number, crowdState?: CrowdState, playerCars?: readonly (readonly [number, number])[]): void {
    if (this.disposed) return;
    this.playerX = playerX;
    this.playerZ = playerZ;
    this.hasFrustum = Boolean(camera);
    if (camera) {
      // three 的 renderer 每帧都会更新这两个矩阵；city.update 在 render 之前跑，
      // 这里自己刷一次，避免用上一帧的视图矩阵做优先级（不影响渲染结果）。
      camera.updateMatrixWorld();
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
      this.viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.viewMatrix);
    }
    for (const [id, record] of this.records) {
      const distance = tileDistanceTo(playerX, playerZ, record.def.bounds, record.def.offset);
      record.distance = distance;
      if (!record.busy && distance > this.unloadDistance) {
        this.unload(id);
        continue;
      }
      // 地形片的碰撞存在 `terrainCollider`：只看 `colliders` 会让地形碰撞
      // 永远不卸载（走出 250m 后仍留在物理世界里，越走越多）。
      const hasCollision = record.colliders.length > 0 || record.terrainCollider != null;
      if (!record.busy && record.lod === 'lod0' && hasCollision && distance > this.collisionDistance) {
        this.removeCollision(record);
      }
    }
    // 卸载/降级是同步发生的：车也同步收敛，避免"车还停在已卸载的片里"。
    // 无条件重建（不只在 carsDirty 时）：W-031 车流重建会置 carsDirty，但更稳妥的是每帧
    // 让 city-cars 与当前 LOD0 集合一致——卸载后 placements 为空时 rebuildCars 会撤掉空 mesh。
    this.rebuildCars();
    // W-030：本帧推进已挂 LOD0 片的行人（步行动画）。dt 由 CityScene.update 传入；
    // 不传（单测/无 dt 的旧调用）就跳过，保证既有调用逐字节不变。
    if (dtMs !== undefined && Number.isFinite(dtMs) && dtMs > 0) {
      this.tickCrowd(playerX, playerZ, dtMs / 1000, crowdState);
    }
    // W-031：背景车流（行人层之后）。重建是延迟的（聚合路网稳定后），每帧只推进已有车流。
    // W-032：把玩家车坐标透传给 traffic.update，让背景车避让（否则穿模）。
    this.maybeRebuildTraffic();
    if (dtMs !== undefined && Number.isFinite(dtMs) && dtMs > 0) {
      const cars = this.trafficDebugPlayerCars ?? playerCars;
      // W-033：night/rain 也从 runtime 透传过来（以前只传 playerCars，瓦片车流夜里/雨里和单 JSON 不一致）。
      // 只在有 state/车时才建对象，旧调用（两者都没有）保持传 undefined。
      const state = crowdState || cars ? { ...crowdState, ...(cars ? { playerCars: cars } : {}) } : undefined;
      this.tickTraffic(playerX, playerZ, dtMs / 1000, state);
    }
    this.dirty = true;
    void this.runFrame(this.maxOpsPerFrame, this.budgetMs);
  }

  /**
   * W-030：推进所有已挂 LOD0 片的行人（步行动画）。
   *
   * 复用单 JSON 路径同一套 `CrowdLayer.update(playerX, playerZ, dt, state)`——它已经做了
   * 300m 可见性裁剪、走到片边折返/换路、矩阵重传节流到 ~20Hz。瓦片路径只是把每片自己的
   * layer 挨个调一遍（每片一个 InstancedMesh，1 drawCall）。
   *
   * dt 单位秒（`update` 里把 dtMs/1000 传进来）。耗时记进 `crowdUpdateMs`，供 T9 断言
   * "2200 人 update ≤2ms/帧"。
   */
  private tickCrowd(playerX: number, playerZ: number, dt: number, state?: CrowdState): void {
    const started = this.now();
    for (const record of this.records.values()) {
      if (record.lod !== 'lod0' || !record.crowdLayer) continue;
      record.crowdLayer.update(playerX, playerZ, dt, state);
    }
    this.crowdUpdateMs = this.now() - started;
  }

  /**
   * W-031：把「已加载 LOD0 片的 roads」聚合成一份路网，喂给 `prepareTrafficWorld`。
   *
   * 为什么聚合而不是每片一套：车流要**跨路网连续行驶**（`planTraffic` 的出车/换路都基于
   * 整张路网的连通性），每片一套会让车在片边界凭空消失/掉头。这里按片收集 roads，
   * 用 `tileCityData` 生成一份带**全局 spawn** 的 `CityData`（buildings 用已加载片的聚合，
   * 供 `prepareTrafficWorld` 的片区密度权重用），再交给单 JSON 同一套 `prepareTrafficWorld`。
   */
  private aggregateTrafficWorld(): TrafficWorld {
    const roads: CityRoad[] = [];
    const buildings: CityBuilding[] = [];
    for (const record of this.records.values()) {
      if (record.lod !== 'lod0' || !record.trafficRoads) continue;
      for (const road of record.trafficRoads) roads.push(road);
      if (record.payload) for (const building of record.payload.buildings) buildings.push(building);
    }
    // spawn 用索引里的全局出生点（跨片一致）；buildings 用聚合（密度权重）。
    const data = {
      ...this.baseCityData(),
      buildings,
      roads,
    } as CityData;
    return prepareTrafficWorld(data);
  }

  /** 聚合路网用的最小 `CityData` 骨架（只有 spawn 与占位字段；roads/buildings 由调用方填）。 */
  private baseCityData(): CityData {
    return {
      version: 1,
      name: this.index.name,
      origin: this.index.origin,
      bounds: [0, 0, 0, 0],
      spawn: [this.index.spawn[0], 0, this.index.spawn[2]],
      buildings: [],
      roads: [],
      street: this.index.street ?? { pavingHeight: 0.12, paving: [], placements: [] },
      attribution: this.index.attribution,
    };
  }

  /**
   * W-031：延迟重建车流（节流 + 稳定）。
   *
   * 两个条件都满足才重建：
   * 1. 距上次重建 ≥ `TRAFFIC_REBUILD_MIN_MS`（2s 节流下限）；
   * 2. 距最后一次路网变化 ≥ `TRAFFIC_REBUILD_SETTLE_MS`（3s 无片变化 = 稳定）。
   * 这样流式加载时不会每片重建一次；验收要求 10s 内 `rebuilds` ≤8（实测约 3~4）。
   *
   * 模型只加载一次（`ensureTrafficModels`），重建时复用 geometry/material（不重复 loadAsync）。
   * 重建是**异步**的（首次要 loadAsync），所以用 `trafficModelsLoading` 去重。
   */
  private maybeRebuildTraffic(): void {
    if (!this.trafficDirty || this.disposed) return;
    const now = this.now();
    if (now - this.trafficRebuiltAt < TRAFFIC_REBUILD_MIN_MS) return;
    if (now - this.trafficChangedAt < TRAFFIC_REBUILD_SETTLE_MS) return;
    // 标记为「已消费」：重建期间路网若再变，会重新置脏（见 markTrafficDirty）。
    this.trafficDirty = false;
    this.trafficRebuiltAt = now;
    void this.rebuildTraffic();
  }

  /** 片加载/卸载改了 roads：置脏并记变化时间（延迟重建的「稳定」判定用）。 */
  private markTrafficDirty(): void {
    this.trafficDirty = true;
    this.trafficChangedAt = this.now();
  }

  /**
   * W-031：真正重建车流（异步，首次加载模型）。
   *
   * 1. `ensureTrafficModels`：`parked-sedan/taxi/van.glb` **只加载一次**（缺了退回可驾驶车模型）；
   * 2. 聚合路网 → `prepareTrafficWorld` → `planTraffic({ maxNear: TILE_TRAFFIC_BUDGET.cars })`；
   * 3. 销毁旧层（不 dispose 共享模型）→ `buildTrafficLayer` 复用模型建新层 → 挂进 group。
   *
   * 失败只警告（车流是可选视觉层，不影响世界）。
   */
  private async rebuildTraffic(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.ensureTrafficModels();
      if (this.disposed || !this.trafficModels) return;
      const world = this.aggregateTrafficWorld();
      if (!world.routes.length) return;
      const plan = planTraffic(world, { maxNear: TILE_TRAFFIC_BUDGET.cars });
      if (!plan.cars.length) return;
      // 销毁旧层：只拆 mesh/instanceMatrix，**不 dispose 共享模型**（模型跨重建复用）。
      this.disposeTrafficLayer();
      const layer = buildTrafficLayer(world, plan, this.trafficModels);
      this.trafficLayer = layer;
      for (const mesh of layer.meshes) this.group.add(mesh);
      this.trafficCars = plan.cars.length;
      this.trafficMeshCount = layer.meshes.length;
      this.trafficTriangles = layer.meshes.reduce((sum, mesh) => {
        const geometry = mesh.geometry as THREE.BufferGeometry;
        const index = geometry.getIndex();
        const count = index ? index.count : (geometry.getAttribute('position')?.count ?? 0);
        return sum + Math.floor(count / 3) * mesh.count;
      }, 0);
      this.trafficRebuilds += 1;
    } catch (error) {
      console.warn('[tile-traffic] 车流重建失败，跳过', error);
    }
  }

  /** W-031：加载车流模型（只一次）。缺 `parked-*.glb` 时退回可驾驶车模型（同 runtime.mountTraffic）。 */
  private async ensureTrafficModels(): Promise<void> {
    if (this.trafficModels) return;
    if (this.trafficModelsLoading) return this.trafficModelsLoading;
    this.trafficModelsLoading = (async () => {
      const base = new URL('assets/vehicles/', document.baseURI);
      const loader = new GLTFLoader();
      const models: Partial<Record<TrafficKind, { geometry: THREE.BufferGeometry; material: THREE.Material }>> = {};
      for (const kind of ['sedan', 'taxi', 'van'] as const) {
        const scene = await loader.loadAsync(new URL(`parked-${kind}.glb`, base).href).then(g => g.scene)
          .catch(async () => (await loader.loadAsync(new URL(`${kind}.glb`, base).href)).scene);
        const merged = mergeByMaterial(scene);
        const entry = [...merged.entries()][0];
        if (!entry) continue;
        const [material, geometry] = entry;
        scene.traverse(object => {
          const mesh = object as THREE.Mesh;
          if (mesh.isMesh) mesh.geometry.dispose();
        });
        models[kind] = { geometry, material: material.clone() };
      }
      this.trafficModels = models;
    })();
    try {
      await this.trafficModelsLoading;
    } finally {
      this.trafficModelsLoading = null;
    }
  }

  /** W-031：每帧推进背景车流（复用单 JSON 同一套 `TrafficLayer.update`）。 */
  private tickTraffic(playerX: number, playerZ: number, dt: number, state?: TrafficState): void {
    this.trafficLayer?.update(playerX, playerZ, dt, state);
  }

  /** W-031：销毁当前车流层（不 dispose 共享模型；模型只在 dispose() 里彻底释放）。 */
  private disposeTrafficLayer(): void {
    if (!this.trafficLayer) return;
    for (const mesh of this.trafficLayer.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.trafficLayer = null;
    this.trafficCars = 0;
    this.trafficTriangles = 0;
    this.trafficMeshCount = 0;
  }

  async stepFrame(maxOps = this.maxOpsPerFrame, budgetMs = this.budgetMs): Promise<void> {
    await this.runFrame(maxOps, budgetMs);
  }

  /** 测试/预热用：不受 2 片 / 8ms 限制，一直推进到没有待办。 */
  async settle(maxRounds = 64): Promise<void> {
    for (let round = 0; round < maxRounds; round++) {
      await this.runFrame(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      if (this.planOperations().length === 0) return;
    }
  }

  /** 只为调试：当前排序后的待办（不执行）。 */
  planOperations(): TileOperation[] {
    if (this.disposed) return [];
    const operations: TileOperation[] = [];
    for (const def of this.byId.values()) {
      const record = this.records.get(def.id);
      if (record?.busy || record?.disabled) continue;
      const distance = tileDistanceTo(this.playerX, this.playerZ, def.bounds, def.offset);
      const visible = this.isVisible(def);
      const priority = distance - (visible ? FRUSTUM_PRIORITY_BONUS : 0);
      // 没有碰撞适配器（单测/无物理模式）就不产生 collide 待办，否则会白占 2 片预算。
      // 判据必须同时看 `terrainCollider`：地形片的碰撞存在那个字段里，
      // 只看 `colliders` 会让地形片**每帧**都排一次 collide（永远"还没烘焙"），
      // 白占预算且把真正需要烘焙的建筑片挤掉。
      const baked = (record?.colliders.length ?? 0) > 0 || record?.terrainCollider != null;
      if (this.collision && record?.lod === 'lod0' && !baked && distance <= this.collisionDistance) {
        operations.push({ kind: 'collide', id: def.id, lod: 'lod0', priority, visible });
      }
      const target = targetLod(distance, this.lod0Distance, this.lod1Distance, this.unloadDistance, record?.lod ?? null);
      if (!record || !record.lod) {
        if (target === 'lod0' || target === 'lod1') {
          operations.push({ kind: 'load', id: def.id, lod: target, priority, visible });
        }
      } else if (target === 'lod0' && record.lod === 'lod1') {
        operations.push({ kind: 'upgrade', id: def.id, lod: 'lod0', priority, visible });
      } else if (target !== 'lod0' && record.lod === 'lod0') {
        operations.push({ kind: 'downgrade', id: def.id, lod: 'lod1', priority, visible });
      }
    }
    const rank = (kind: TileOperationKind): number => (kind === 'collide' ? 0 : kind === 'downgrade' ? 2 : 1);
    operations.sort((a, b) => rank(a.kind) - rank(b.kind) || a.priority - b.priority);
    return operations;
  }

  /**
   * 查世界坐标某点的地形高度。没有地形覆盖返回 `null`。
   *
   * 为什么需要：传送、导航、出生点计算都必须知道"目标点的地面在哪"。
   * 山地场景里这个值从 0m 到 920m，用固定 y 会把玩家埋进山体或抛到半空。
   *
   * 只查**已加载**的片：未加载说明玩家也不在那儿，返回 null 让调用方回退。
   */
  terrainAt(x: number, z: number): number | null {
    for (const record of this.records.values()) {
      const terrain = record.terrainData;
      if (!terrain) continue;
      const value = sampleTerrainHeight(terrain, x, z);
      if (value !== null) return value;
    }
    return null;
  }

  stats(): TileStats {
    let lod0 = 0, lod1 = 0, collisionTiles = 0;
    for (const record of this.records.values()) {
      if (record.lod === 'lod0') lod0 += 1;
      else if (record.lod === 'lod1') lod1 += 1;
      // 地形片的碰撞在 `terrainCollider` 里（没有建筑，`colliders` 恒空）：
      // 只数 `colliders` 会让统计永远少算地形，排查时误判成"没烘焙"。
      if (record.colliders.length || record.terrainCollider) collisionTiles += 1;
    }
    return {
      tilesLoaded: lod0 + lod1,
      lod0, lod1, collisionTiles,
      loadsLastFrame: this.loadsLastFrame,
      msLastFrame: Math.round(this.msLastFrame * 100) / 100,
      streetTriangleTotal: this.streetTriangleTotal,
      streetDrawCalls: this.streetDrawCalls,
      civicTriangleTotal: this.civicTriangleTotal,
      civicMeshCount: this.civicMeshCount,
      propTriangleTotal: this.propTriangleTotal,
      propDrawCalls: this.propDrawCalls,
      propCounts: { ...this.propCountTotal },
      markingsTriangleTotal: this.markingsTriangleTotal,
      markingsMeshCount: this.markingsMeshCount,
      parkedCarTotal: this.parkedCarTotal,
      parkedMeshCount: this.parkedMeshCount,
      crowdPersonTotal: this.crowdPersonTotal,
      crowdMeshCount: this.crowdMeshCount,
      crowdUpdateMs: Math.round(this.crowdUpdateMs * 1000) / 1000,
      trafficCars: this.trafficCars,
      trafficMeshes: this.trafficMeshCount,
      trafficRebuilds: this.trafficRebuilds,
    };
  }

  /** 某片当前 LOD（测试用；未加载为 null）。 */
  lodOf(id: string): 'lod0' | 'lod1' | null {
    return this.records.get(id)?.lod ?? null;
  }

  /** 当前已加载的片 id（统计/验收脚本用）。 */
  loadedTileIds(): string[] {
    return [...this.records.entries()].filter(([, record]) => record.lod !== null).map(([id]) => id);
  }

  /**
   * 诊断/测试用：某片当前 LOD0 的**渲染几何**。
   * 碰撞直接取自这些数组（`colliderArrays`），测试据此断言"渲染 == 碰撞"。
   */
  debugLod0Geometries(id: string): THREE.BufferGeometry[] {
    return this.records.get(id)?.lod0Geometries.slice() ?? [];
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.records.keys()]) this.unload(id);
    this.records.clear();
    this.carsMesh?.removeFromParent();
    this.carsMesh = null;
    this.carsGeometry?.dispose();
    this.carsGeometry = null;
    this.carsDirty = false;
    // W-031：销毁车流层 + 彻底释放共享模型（几何/材质只在场景销毁时 dispose）。
    this.disposeTrafficLayer();
    if (this.trafficModels) {
      for (const model of Object.values(this.trafficModels)) {
        model?.geometry.dispose();
        model?.material.dispose();
      }
      this.trafficModels = null;
    }
    this.trafficDirty = false;
    if (typeof window !== 'undefined') {
      delete (window as unknown as Record<string, unknown>).__tilePropsDebug;
      delete (window as unknown as Record<string, unknown>).__tileCrowdDebug;
      delete (window as unknown as Record<string, unknown>).__tileTrafficDebug;
      delete (window as unknown as Record<string, unknown>).__tileSeatsDebug;
    }
  }

  // ───────────────────────── 内部：装配 ─────────────────────────

  private ensureRecord(def: CityTileDef): TileRecord {
    const existing = this.records.get(def.id);
    if (existing) return existing;
    const record = emptyRecord(def, tileDistanceTo(this.playerX, this.playerZ, def.bounds, def.offset));
    this.records.set(def.id, record);
    return record;
  }

  private ensureGroup(record: TileRecord): THREE.Group {
    if (record.group) return record.group;
    const group = new THREE.Group();
    group.name = `tile-${record.def.id}`;
    // 合并世界索引：瓦片顶点仍是"场景本地"坐标，整体平移挂在 Group 上。
    // 单场景索引没有 offset → (0,0)，与合并前完全一致（Group 在原点）。
    const offset = record.def.offset;
    if (offset) group.position.set(offset[0], 0, offset[1]);
    record.group = group;
    this.group.add(group);
    return group;
  }

  /**
   * T-086：本片城中村规划。资产不全就整片不贴（同单 JSON「全有或全无」），
   * 返回被组件接管的楼 id（给 facadeChunks/屋顶/首层带/街面/立面 kit 的排除表）。
   */
  private planTileVillage(data: CityData): { ids: Set<string>; layout: { placements: KitBuilderPlacement[] } } | null {
    if (!this.kits) return null;
    const layout = villageKitBuilder.layout(data, this.kits.registry);
    if (!layout.placements.length) return null;
    const missing = layout.placements.some(placement =>
      !this.kits!.assets.has(`${placement.moduleId}#${placement.variant}`));
    if (missing) {
      if (!this.villageWarned) {
        console.warn('[village-kit] 瓦片路径资产不完整，本片保留原城中村体块');
        this.villageWarned = true;
      }
      return null;
    }
    return { ids: new Set(layout.stats.buildingIds), layout };
  }

  /** T-086/T-052：通用的「按 module#variant 合成 InstancedMesh + 内芯 + 只碰撞外皮」挂载。 */
  private buildTileKit(
    record: TileRecord,
    ids: ReadonlySet<string>,
    placements: readonly KitBuilderPlacement[],
    data: CityData,
    options: {
      coreName: string;
      castShadow: (key: string) => boolean;
      core: (data: CityData, ids: readonly string[]) => THREE.BufferGeometry;
      collision: (data: CityData, ids: readonly string[]) => THREE.BufferGeometry;
    },
  ): { triangles: number; groups: string[] } {
    const assets = this.kits!.assets;
    const owners = placementOwners({ placements }, data);
    const groups = new Map<string, KitBuilderPlacement[]>();
    owners.forEach((owner, index) => {
      if (!owner || !ids.has(owner)) return;
      const placement = placements[index]!;
      const key = `${placement.moduleId}#${placement.variant}`;
      const list = groups.get(key);
      if (list) list.push(placement);
      else groups.set(key, [placement]);
    });
    const group = this.ensureGroup(record);
    let triangles = 0;
    for (const [key, list] of groups) {
      const asset = assets.get(key);
      if (!asset) continue;
      const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, list.length);
      mesh.name = `tile-${record.def.id}-${options.coreName}-kit-${key}`;
      list.forEach((placement, index) => mesh.setMatrixAt(index, placement.matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = options.castShadow(key);
      mesh.receiveShadow = true;
      group.add(mesh);
      record.kitMeshes.push(mesh);
      const cost = (asset.geometry.index?.count ?? asset.geometry.getAttribute('position').count) / 3;
      triangles += cost * list.length;
    }
    const idsArray = [...ids];
    const core = options.core(data, idsArray);
    if (hasVertices(core)) {
      const mesh = new THREE.Mesh(core, this.materials.roofs);
      mesh.name = `tile-${record.def.id}-${options.coreName}-cores`;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.allGeometries.push(core);
    } else core.dispose();
    // 碰撞：视觉换内芯后玩家仍撞原外皮；这条几何只进 bake，不渲染。
    const collision = options.collision(data, idsArray);
    if (hasVertices(collision)) record.collisionOnlyGeometries.push(collision);
    else collision.dispose();
    return { triangles, groups: [...groups.keys()] };
  }

  /** T-086：挂城中村组件（uv_）。 */
  private buildTileVillage(record: TileRecord, data: CityData, ids: ReadonlySet<string>, placements: readonly KitBuilderPlacement[]): void {
    this.buildTileKit(record, ids, placements, data, {
      coreName: 'village',
      castShadow: key => key.startsWith('uv_roof_'),
      core: villageKitCoreGeometry,
      collision: villageKitCollisionGeometry,
    });
  }

  /**
   * T-052：本片塔楼规划。瓦片本来只加载近处片，所以 **不做 nearSpawn 截断**（用超大 nearSpawn），
   * 但仍要过资产门与全局预算（已挂全部瓦片合计 ≤200 万三角 / ≤60 组）。
   */
  private planTileTower(data: CityData): { ids: Set<string>; placements: KitBuilderPlacement[] } | null {
    if (!this.kits) return null;
    const layout = towerKitLayout(data, this.kits.registry, TILE_TOWER_LAYOUT);
    if (!layout.placements.length) return null;
    const missing = layout.placements.some(placement =>
      !this.kits!.assets.has(`${placement.moduleId}#${placement.variant}`));
    if (missing) {
      if (!this.towerWarned) {
        console.warn('[tower-kit] 瓦片路径资产不完整，本片保留原塔楼体块');
        this.towerWarned = true;
      }
      return null;
    }
    // 预算：先按本片将增加的三角/组估算，超了就整片不贴塔楼（体块保留）。
    const assets = this.kits.assets;
    const placementCost = (placement: KitBuilderPlacement): number => {
      const asset = assets.get(`${placement.moduleId}#${placement.variant}`);
      if (!asset) return 0;
      return (asset.geometry.index?.count ?? asset.geometry.getAttribute('position').count) / 3;
    };
    const ids = new Set(layout.stats.buildingIds);
    const owners = placementOwners(layout, data);
    let triangles = 0;
    const groups = new Set<string>();
    owners.forEach((owner, index) => {
      if (!owner || !ids.has(owner)) return;
      const placement = layout.placements[index]!;
      triangles += placementCost(placement);
      groups.add(`${placement.moduleId}#${placement.variant}`);
    });
    if (this.towerTriangleTotal + triangles > TILE_TOWER_BUDGET.triangles
        || this.towerDrawCalls + groups.size > TILE_TOWER_BUDGET.groups) {
      return null;
    }
    return { ids, placements: layout.placements };
  }

  private buildTileTower(record: TileRecord, data: CityData, ids: ReadonlySet<string>, placements: readonly KitBuilderPlacement[]): void {
    const cost = this.buildTileKit(record, ids, placements, data, {
      coreName: 'tower',
      castShadow: () => false,
      core: towerKitCoreGeometry,
      collision: towerKitCollisionGeometry,
    });
    record.towerTriangles = cost.triangles;
    record.towerGroups = cost.groups;
    this.towerTriangleTotal += cost.triangles;
    this.towerDrawCalls += cost.groups.length;
  }

  /**
   * W-024：瓦片路径的临街面板件（cs_arcade/shutter/awning/shop_sign/upper_window）。
   *
   * 为什么必须按片做：`streetKitPlacements()` 吃的是 `CityData.buildings`。单 JSON 路径的
   * `data.buildings` 是全量楼，所以 runtime 里整城挂一次就行；瓦片路径每片只有本片楼
   * （`tileCityData()` 的 `payload.buildings`），**不能**为了这个去改 `cityDataFromIndex`
   * 复制全量楼（内存爆炸）。所以按片规划、按片挂、随片卸载。
   *
   * 生命周期：mesh 进 `record.kitMeshes`，`removeLod0()`/`unload()` 会 `removeFromParent()` +
   * `mesh.dispose()`（几何/材质是场景级共享资产 `kitAssets`，只 dispose 网格自己的 instanceMatrix）。
   * 面板件**不参与碰撞**（只做可见层；核心墙 `streetKitCoreGeometry` 留到下一批）。
   */
  private buildTileStreetPanels(record: TileRecord, data: CityData): void {
    if (!this.kits) return;
    const placements = streetKitPlacements(data, this.kits.registry);
    if (!placements.length) return;
    const assets = this.kits.assets;
    const groups = new Map<string, THREE.Matrix4[]>();
    for (const placement of placements) {
      const key = `${placement.moduleId}#${placement.variant}`;
      if (!assets.has(key)) continue;
      const list = groups.get(key);
      if (list) list.push(placement.matrix);
      else groups.set(key, [placement.matrix]);
    }
    if (!groups.size) return;
    const group = this.ensureGroup(record);
    let triangles = 0;
    let drawCalls = 0;
    let skipped = 0;
    // W-025：逐 mesh 过全局预算。超了就 break（已加的不回滚），保证跨片总量有上限。
    // 注意：这里是"少挂"，不改 GLB、不降模；被跳过的 mesh 不记进 record，卸载时不参与回滚。
    for (const [key, matrices] of groups) {
      const asset = assets.get(key);
      if (!asset) continue;
      const cost = (asset.geometry.index?.count ?? asset.geometry.getAttribute('position').count) / 3;
      const meshTriangles = cost * matrices.length;
      if (this.streetTriangleTotal + triangles + meshTriangles > TILE_STREET_BUDGET.triangles
          || this.streetDrawCalls + drawCalls + 1 > TILE_STREET_BUDGET.groups) {
        skipped += 1;
        break;
      }
      const material = asset.materials.length > 1 ? asset.materials : asset.material;
      const mesh = new THREE.InstancedMesh(asset.geometry, material, matrices.length);
      mesh.name = `city-street-panels-${key}`;
      matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.kitMeshes.push(mesh);
      triangles += meshTriangles;
      drawCalls += 1;
    }
    record.streetPanelTriangles = triangles;
    record.streetPanelDrawCalls = drawCalls;
    this.streetTriangleTotal += triangles;
    this.streetDrawCalls += drawCalls;
    if (skipped > 0) {
      console.info(`[street-kit] 瓦片 ${record.def.id} 临街面板触顶全局预算，跳过 ${skipped} 个 mesh（总量 ${Math.round(this.streetTriangleTotal)}/${TILE_STREET_BUDGET.triangles} 三角）`);
    }
    console.info(`[street-kit] 瓦片 ${record.def.id} 临街面板 ${placements.length} placements / ${drawCalls} mesh / ${Math.round(triangles)} 三角`);
  }

  /**
   * W-026：瓦片路径的 civic 立面块（crt_facade_block / pol_facade_block）。
   *
   * 与 `buildTileStreetPanels` 同一套生命周期：按本片楼规划、按片挂、随片卸载/降级一起拆
   * （mesh 进 `record.kitMeshes`，`removeLod0()`/`unload()` 会移除并 dispose instanceMatrix）。
   * 只做**可见层**（不排除原程序化立面，允许轻微重叠），不做核心墙/碰撞。
   *
   * 全局预算 `TILE_CIVIC_BUDGET`：逐 mesh 过，超了就 break（少挂，不改 GLB、不降模）。
   * 被跳过的 mesh 不记进 record，卸载时不参与回滚。
   */
  private buildTileCivicFacade(record: TileRecord, data: CityData): void {
    if (!this.kits) return;
    const layout = civicFacadeLayout(data, this.kits.registry);
    const placements = layout.placements;
    if (!placements.length) return;
    const assets = this.kits.assets;
    const groups = new Map<string, THREE.Matrix4[]>();
    for (const placement of placements) {
      const key = `${placement.moduleId}#${placement.variant}`;
      if (!assets.has(key)) continue;
      const list = groups.get(key);
      if (list) list.push(placement.matrix);
      else groups.set(key, [placement.matrix]);
    }
    if (!groups.size) return;
    const group = this.ensureGroup(record);
    let triangles = 0;
    let meshes = 0;
    let skipped = 0;
    for (const [key, matrices] of groups) {
      const asset = assets.get(key);
      if (!asset) continue;
      const cost = (asset.geometry.index?.count ?? asset.geometry.getAttribute('position').count) / 3;
      const meshTriangles = cost * matrices.length;
      if (this.civicTriangleTotal + triangles + meshTriangles > TILE_CIVIC_BUDGET.triangles
          || this.civicMeshCount + meshes + 1 > TILE_CIVIC_BUDGET.meshes) {
        skipped += 1;
        break;
      }
      const material = asset.materials.length > 1 ? asset.materials : asset.material;
      const mesh = new THREE.InstancedMesh(asset.geometry, material, matrices.length);
      mesh.name = `city-civic-facade-${key}`;
      matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.kitMeshes.push(mesh);
      triangles += meshTriangles;
      meshes += 1;
    }
    record.civicFacadeTriangles = triangles;
    record.civicFacadeMeshes = meshes;
    this.civicTriangleTotal += triangles;
    this.civicMeshCount += meshes;
    if (skipped > 0) {
      console.info(`[civic-kit] 瓦片 ${record.def.id} civic 立面触顶全局预算，跳过 ${skipped} 个 mesh（总量 ${Math.round(this.civicTriangleTotal)}/${TILE_CIVIC_BUDGET.triangles} 三角）`);
    }
    console.info(`[civic-kit] 瓦片 ${record.def.id} civic 立面 ${placements.length} placements / ${meshes} mesh / ${Math.round(triangles)} 三角`);
  }

  /**
   * W-028：瓦片路径的街道设施（lamp/pole/bin/hydrant/bench）按片从 tile roads 生成。
   *
   * 为什么必须按片做：单 JSON 路径 `runtime.mountStreetLayers()` 用整城 `data.roads` 摆一次；
   * 瓦片路径 `data.roads` 是空的（道路在每片 `payload.roads`），W-022 方案 C 只能靠
   * `index.street.placements`（28 个点位）兜底 → `lamp 7 / bench 2`，比单 JSON 差两个数量级。
   * 这里用**本片 roads** 调同一套 `placeStreetProps`（与单 JSON 逐字节相同的规则），
   * 密度自然回到同一量级（futian 6 片合计 lamp 1874 / bin 888 / bench 219，对照单 JSON
   * lamp 1826 / bin 842 / bench 189）。片间天然不重复（每片只按本片道路生成）。
   *
   * 生命周期：`buildPropLayer` 返回的 InstancedMesh 进 `record.kitMeshes`，
   * `removeLod0()`/`unload()` 会 `removeFromParent()` + `mesh.dispose()`（几何/材质是场景级
   * 共享资产 `kitAssets`，只 dispose 网格自己的 instanceMatrix）。
   *
   * **座位（W-035）**：本片长椅同时生成座位，经 `seats.add()` 加进场景级 `room.seats`
   * （`PlayerController`/交互探针持有同一数组引用）；`record.seats` 存本片座位引用，
   * `removeLod0()`/`unload()` 里 `seats.remove(record.seats)` 按对象引用移出（只减一次）。
   *
   * 全局预算 `TILE_PROP_BUDGET`：逐 mesh 过，超了就 break（少挂，不改 GLB、不降模）。
   * 被跳过的 mesh 不记进 record，卸载时不参与回滚。
   */
  private buildTileStreetProps(record: TileRecord, data: CityData, payload: CityTilePayload): void {
    if (!this.kits) return;
    // 设施层实例化的种类（lamp/pole/bin/hydrant/bench/tree，W-034 起含 tree）；parked 由别的层接。
    const placements: PropPlacement[] = placeStreetProps({
      roads: payload.roads, buildings: data.buildings,
      greens: payload.greens, landmark: data.landmark, landmarks: data.landmarks,
    }, undefined, 1);
    if (!placements.length) return;
    const layer = buildPropLayer(placements, { assets: this.kits.assets, registry: this.kits.registry });
    if (!layer.group.children.length) {
      // GLB 缺失时整层不挂（buildPropLayer 已 console.warn 具体缺哪个模块）。
      layer.dispose();
      return;
    }
    const group = this.ensureGroup(record);
    let triangles = 0;
    let drawCalls = 0;
    let skipped = 0;
    const counts: Record<string, number> = {};
    // W-028：逐 mesh 过全局预算。超了就 break（已加的不回滚），保证跨片总量有上限。
    // 注意：这里是"少挂"，不改 GLB、不降模；被跳过的 mesh 不记进 record，卸载时不参与回滚。
    // **必须先快照 children**：循环里 `mesh.removeFromParent()` 会改动 `layer.group.children`
    // 这个活数组，边遍历边删会跳元素（实测漏挂 pole/hydrant）。
    for (const child of [...layer.group.children]) {
      const mesh = child as THREE.InstancedMesh;
      if (!mesh.isInstancedMesh) continue;
      const geometry = mesh.geometry;
      const cost = (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
      const meshTriangles = cost * mesh.count;
      if (this.propTriangleTotal + triangles + meshTriangles > TILE_PROP_BUDGET.triangles
          || this.propDrawCalls + drawCalls + 1 > TILE_PROP_BUDGET.drawCalls) {
        skipped += 1;
        break;
      }
      // 从 layer.group 摘下，挂进本片 group（随片销毁）。
      mesh.removeFromParent();
      group.add(mesh);
      record.kitMeshes.push(mesh);
      triangles += meshTriangles;
      drawCalls += 1;
      // mesh.name 形如 `props-<kind>#<variant>`：按 kind 前缀累加逐种数量。
      const kind = String(mesh.name).replace(/^props-/, '').split('#')[0]!;
      counts[kind] = (counts[kind] ?? 0) + mesh.count;
    }
    // 剩余没挂的 mesh（被 break 掉或非 InstancedMesh）脱离并清理。
    layer.dispose();
    record.propTriangles = triangles;
    record.propDrawCalls = drawCalls;
    record.propCounts = counts;
    this.propTriangleTotal += triangles;
    this.propDrawCalls += drawCalls;
    for (const [kind, count] of Object.entries(counts)) {
      this.propCountTotal[kind] = (this.propCountTotal[kind] ?? 0) + count;
    }
    if (skipped > 0) {
      console.info(`[tile-props] 瓦片 ${record.def.id} 街道设施触顶全局预算，跳过 ${skipped} 个 mesh（总量 ${Math.round(this.propTriangleTotal)}/${TILE_PROP_BUDGET.triangles} 三角）`);
    }
    console.info(`[tile-props] 瓦片 ${record.def.id} 街道设施 ${placements.length} placements / ${drawCalls} mesh / ${Math.round(triangles)} 三角`);

    // W-035：本片长椅 → 座位，加进场景级 `room.seats`（引用共享，push 即生效）。
    // 用本片 placements 调同一套 `seatsFromBenches`（与单 JSON 逐字节相同的规则）；
    // `blocked` 用本片 `payload.roads` 判断"落进车行道"（参照单 JSON 的 onDrivewayOf）。
    // 座位归属：本片生成、本片回收（record.seats 存引用，卸载按对象引用 splice，不按坐标）。
    // W-038：座位 id 加片前缀，保证**全局唯一**。`seatsFromBenches` 的 id 是
    // `bench-${benchIndex}-l/r`，benchIndex 每片从 0 重起 → 跨片大量重名（futian 442 座仅 170 唯一）。
    // `PlayerController.seatOf(id)` 用 `find(s => s.id === id)` 取第一个同名座位，重名会让
    // 按 E 后把人瞬移到别片那张椅子（用户可见穿帮）。加 `record.def.id:` 前缀后唯一。
    // 仍按**对象引用**回收（record.seats 存新对象、remove 按引用 splice），不受影响。
    // 不改 `props/seats.ts`：单 JSON 路径依赖它的 id 格式。
    const seats = seatsFromBenches(placements, {
      pavingHeight: data.street.pavingHeight,
      blocked: (x, z) => onDrivewayOf([x, z], payload.roads),
    }).map(seat => ({ ...seat, id: `${record.def.id}:${seat.id}` }));
    if (seats.length) {
      record.seats = seats;
      this.seats?.add(seats);
    }
  }

  /**
   * W-029：瓦片路径的道路标线（中线/斑马线/停止线），按片从 tile roads 生成。
   *
   * 为什么必须按片：单 JSON 路径 `runtime.mountStreetLayers()` 用整城 `data.roads` 调一次
   * `roadMarkings(this.data)`；瓦片路径 `data.roads` 为空（道路在每片 `payload.roads`），
   * 所以标线以前**一条都没有**（`__markingsDebug` 不存在）。这里用本片 roads 调同一个
   * `roadMarkings`，材质照 runtime 那条（`MeshBasicMaterial` + `vertexColors` + `polygonOffset`，
   * 贴地 2cm 防 z-fighting）。
   *
   * 生命周期：mesh 进 `record.markingsMesh`，几何/材质都是**本片专属**（每片 new 一个材质，
   * 因为 `polygonOffset` 参数要跟片一起销毁），`removeLod0()`/`unload()` 会一起 dispose。
   *
   * 全局预算 `TILE_MARKINGS_BUDGET`：超了就整片不挂（标线是可选视觉层，少一片不影响正确性）。
   */
  private buildTileMarkings(record: TileRecord, data: CityData, payload: CityTilePayload): void {
    const marks = roadMarkings({ ...data, roads: payload.roads });
    if (!marks.triangles || !hasVertices(marks.geometry)) { marks.geometry.dispose(); return; }
    if (this.markingsTriangleTotal + marks.triangles > TILE_MARKINGS_BUDGET.triangles) {
      marks.geometry.dispose();
      console.info(`[tile-markings] 瓦片 ${record.def.id} 标线触顶全局预算（${Math.round(this.markingsTriangleTotal)}/${TILE_MARKINGS_BUDGET.triangles} 三角），本片不挂`);
      return;
    }
    const material = new THREE.MeshBasicMaterial({
      vertexColors: true, fog: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(marks.geometry, material);
    mesh.name = `tile-${record.def.id}-road-markings`;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.ensureGroup(record).add(mesh);
    record.markingsMesh = mesh;
    record.markingsGeometry = marks.geometry;
    record.markingsMaterial = material;
    record.markingsTriangles = marks.triangles;
    this.markingsTriangleTotal += marks.triangles;
    this.markingsMeshCount += 1;
    console.info(`[tile-markings] 瓦片 ${record.def.id} 标线 ${marks.triangles} 三角（c=${marks.counts.center}/x=${marks.counts.crossing}/s=${marks.counts.stop}）`);
  }

  /**
   * W-029：瓦片路径的路边停车（低模盒车），按片从 tile roads 生成。
   *
   * 为什么用 `carPlacements` 而不是 runtime 的 GLB 停车层：`buildParkedLayer` 要异步加载
   * 5 个 GLB 模型、且按整城 `placeStreetProps` 的 1,105 个 parked 点位撒——瓦片路径按片做会
   * 每片都加载一遍 GLB（慢且重）。这里复用 `carPlacements`（与单 JSON 的 `city-cars`
   * 同一套低模盒车，每辆 24 三角、无物理），按片合并成一个 mesh，随片销毁。
   *
   * 全局预算 `TILE_PARKED_BUDGET`：候选按到出生点距离排序，取近的，超了少撒（不改数据、不降模）。
   * 被截掉的候选不记进 record，卸载时不参与回滚。
   */
  private buildTileParked(record: TileRecord, data: CityData, payload: CityTilePayload): void {
    if (!this.materials.cars) return;
    const candidates = carPlacements({ ...data, roads: payload.roads }, TILE_PARKED_PER_TILE);
    if (!candidates.length) return;
    // 按到出生点距离排序取近的：出生点附近先有车，远处片被预算截掉时观感损失最小。
    const spawnX = this.index.spawn[0], spawnZ = this.index.spawn[2];
    candidates.sort((a, b) =>
      Math.hypot(a.x - spawnX, a.z - spawnZ) - Math.hypot(b.x - spawnX, b.z - spawnZ));
    const room = Math.max(0, TILE_PARKED_BUDGET.cars - this.parkedCarTotal);
    const take = Math.min(candidates.length, room);
    if (take <= 0) {
      console.info(`[tile-parked] 瓦片 ${record.def.id} 路边停车触顶全局预算（${this.parkedCarTotal}/${TILE_PARKED_BUDGET.cars} 辆），本片不挂`);
      return;
    }
    const chosen = candidates.slice(0, take);
    const geometry = carGeometryFromPlacements(chosen);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.cars);
    mesh.name = `tile-${record.def.id}-parked`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.parkedMesh = mesh;
    record.parkedGeometry = geometry;
    record.parkedCars = take;
    this.parkedCarTotal += take;
    this.parkedMeshCount += 1;
    if (take < candidates.length) {
      console.info(`[tile-parked] 瓦片 ${record.def.id} 路边停车触顶全局预算，跳过 ${candidates.length - take} 辆（总量 ${this.parkedCarTotal}/${TILE_PARKED_BUDGET.cars} 辆）`);
    }
    console.info(`[tile-parked] 瓦片 ${record.def.id} 路边停车 ${take}/${candidates.length} 候选 / ${Math.round(take * 24)} 三角`);
  }

  /**
   * W-029：瓦片路径的街上行人，按片从 tile roads 生成。
   *
   * 为什么必须按片：单 JSON 路径 `prepareCrowdWorld(this.data)` 吃整城 roads；瓦片路径
   * `data.roads` 为空 → 以前 `__crowdDebug.read().persons === 0`（街上没人）。这里用本片
   * roads 调同一套 `prepareCrowdWorld` + `planCrowd` + `buildCrowdLayer`，每片一个
   * InstancedMesh（1 drawCall），随片销毁。**行人不参与物理/碰撞**（与单 JSON 一致）。
   *
   * 全局预算 `TILE_CROWD_BUDGET`：超了 `break`（已加的不回滚），保证跨片人数有上限。
   * 被跳过的片不记进 record，卸载时不参与回滚。
   *
   * 动画：`buildCrowdLayer` 把初始位置写进实例矩阵；瓦片路径没有每帧 update 钩子
   * （runtime 只 update 单 JSON 的 crowd），所以行人是**静态站立**的——本卡只保证"有人"，
   * 步行动画留给后续把 tile crowd 接进 CityScene.update 的卡。见报告"未做项"。
   */
  private buildTileCrowd(record: TileRecord, data: CityData, payload: CityTilePayload): void {
    if (this.crowdPersonTotal >= TILE_CROWD_BUDGET.persons) {
      console.info(`[tile-crowd] 瓦片 ${record.def.id} 行人触顶全局预算（${this.crowdPersonTotal}/${TILE_CROWD_BUDGET.persons} 人），本片不挂`);
      return;
    }
    const world = prepareCrowdWorld({ ...data, roads: payload.roads });
    // W-033 说明：夜间减半**不在建层时**——`planCrowd` 只给每人记一个确定性的 `nightActive`
    // （`CROWD.nightKeepPercent`），真正"少一半人"是运行时 `CrowdLayer.update(playerX, playerZ, dt, state)`
    // 的 `applyNight(state.night)` 把非 nightActive 的部件矩阵缩到 0（已在界面实测：夜里 1034/2177）。
    // 所以这里**不需要**、也不应该把 night 传进 `planCrowd`：建层时不知道 night，且按 ?time=night
    // 建出来的层在切回白天时还能恢复。
    const plan = planCrowd(world);
    if (!plan.persons.length) return;
    const layer = buildCrowdLayer(world, plan);
    const persons = plan.stats.persons;
    // 预算：本片人数会让总量超上限时，整片不挂（简单、可回滚；行人是可选视觉层）。
    if (this.crowdPersonTotal + persons > TILE_CROWD_BUDGET.persons) {
      layer.dispose();
      console.info(`[tile-crowd] 瓦片 ${record.def.id} 行人触顶全局预算（${this.crowdPersonTotal}+${persons}>${TILE_CROWD_BUDGET.persons}），本片不挂`);
      return;
    }
    this.ensureGroup(record).add(layer.mesh);
    record.crowdLayer = layer;
    record.crowdPersons = persons;
    this.crowdPersonTotal += persons;
    this.crowdMeshCount += 1;
    console.info(`[tile-crowd] 瓦片 ${record.def.id} 行人 ${persons} 人 / ${persons * 48} 三角`);
  }

  /** LOD0：复用单 JSON 路径的 `facadeChunks`（样式 × 色调分桶，最多 9 批）。 */
  /**
   * 地形网格（梧桐山验证起）。
   *
   * 三个必须注意的点：
   * 1. **不加 offset**。地形的高度和 xy 已经是世界坐标（生成时就算好了），
   *    再叠加 `record.def.offset` 会把山搬到海里。建筑要 offset 是因为
   *    它们的坐标是场景本地的；地形不是。
   * 2. **碰撞走 heightfield 而不是 trimesh**。8,836 顶点做成 trimesh 是 17,298 三角的
   *    三角形网格，Rapier 要为每个三角形建 BVH；heightfield 是 O(1) 查表，
   *    对地形这种"规则网格"是数量级的优势。
   * 3. **几何进 `lod0Geometries` 的同一套销毁路径**（`disposeGeometry`），
   *    否则切场景会泄漏 GPU 内存。
   */
  /**
   * 整场景地形最高点。色带归一化的基准。
   *
   * 数据来源优先级：
   * 1. `index.elevation.max`（生成端写的，最准、零成本）
   * 2. 已预取片的 heights 最大值（兜底）
   * 3. 0（无地形场景）
   *
   * **不能用本片最高点**：相邻片各自归一化会让同一海拔算出不同颜色，
   * 山腰上出现一条条色带接缝。
   */
  private sceneTerrainMax(): number {
    const declared = (this.index as unknown as { elevation?: { max?: number } }).elevation?.max;
    if (typeof declared === 'number' && declared > 0) return declared;
    let highest = 0;
    for (const payload of this.preloaded.values()) {
      const heights = payload.terrain?.heights;
      if (!heights?.length) continue;
      for (const value of heights) {
        if (value > highest) highest = value;
      }
    }
    return highest;
  }

  private buildTerrain(record: TileRecord, terrain: TileTerrain): void {
    if (this.terrainSceneMax <= 0) this.terrainSceneMax = this.sceneTerrainMax();
    const geometry = buildTerrainGeometry(terrain, this.terrainSceneMax);
    const mesh = new THREE.Mesh(geometry, terrainMaterial());
    mesh.name = `tile-${record.def.id}-terrain`;
    mesh.receiveShadow = true;
    // 地形不投影：一座 6km 的山投下的阴影会把整个场景压黑（且 shadow map 分辨率不够）。
    mesh.castShadow = false;
    const group = this.ensureGroup(record);
    group.add(mesh);
    record.terrainMesh = mesh;
    record.terrainData = terrain;
    record.lod0Geometries.push(geometry);
    record.allGeometries.push(geometry);
  }

  /**
   * 景区设施（步道/石阶/峰标/亭子/观景台/解说牌/塔），2026-12-08 起。
   *
   * 为什么几何生成在 `./mountain-facilities` 而不是这里：
   * 台阶高 0.15m、踏面 0.3m、护栏 0.9m 高每 4m 一根立柱——这些参数会反复调，
   * 属于景区设施那条线的领域知识。放在独立模块里，改它不碰 `tiles.ts` 这个共用脊柱。
   *
   * 这里只做四件事：调生成器、挂 mesh、登记进销毁路径、统计 drawCall。
   *
   * **不参与碰撞**：步道是视觉铺装，玩家踩的是地形 trimesh。
   * 给它加碰撞会让 24,960 条步道各生成一个 collider，物理步进直接崩。
   */
  private buildFacilities(record: TileRecord, facilities: Facilities): void {
    // 必须传地形采样器。
    //
    // 为什么（2026-12-08 实测）：`facilities.json` 里的 y 只是**中心线**高度，
    // 而路面有宽度（步道 1.8m、山路 2.2m），左右边缘横向偏出 ±1.1m。
    // 山路是横坡的——30° 坡上这 1.1m 内地形就抬升 1.1 × tan30° = 0.64m。
    // 不传采样器的后果：上坡侧地形从路面里穿出来、下坡侧路面浮空 0.64m
    // （验收脚本实测 -0.58m）。
    //
    // 传进去之后，边缘顶点按自己的 xz 重新采样，精确贴合横坡。
    // 没有地形的片传 `null`，模块会退回"用数据里的 y"的旧行为。
    const terrain = record.terrainData;
    const geometry = buildFacilityGeometry(
      facilities,
      terrain ? (x: number, z: number) => sampleTerrainHeight(terrain, x, z) : null,
    );
    const material = this.materials.trails ?? facilityMaterial();
    const group = this.ensureGroup(record);
    record.trailMeshes = [];
    // 按类别分开挂：不同类别将来可能有不同材质（石阶 vs 亭子），
    // 现在共用一个材质，但保留分 mesh 的结构便于后续替换。
    for (const [kind, part] of Object.entries(geometry)) {
      if (!part) continue;
      if (!hasVertices(part)) { part.dispose(); continue; }
      const mesh = new THREE.Mesh(part, material);
      mesh.name = `tile-${record.def.id}-facility-${kind}`;
      mesh.receiveShadow = true;
      // 设施不投影：山体上一条 2m 宽的铺装投下的影几乎不可见，
      // 但会让 shadow map 多一遍绘制。
      mesh.castShadow = false;
      group.add(mesh);
      record.trailMeshes.push(mesh);
      record.lod0Geometries.push(part);
      record.allGeometries.push(part);
    }
  }

  private buildLod0(record: TileRecord, payload: CityTilePayload): void {
    const buildStarted = performance.now();
    // 地形先建：它不依赖 buildings/roads，且山地场景可能**只有**地形（梧桐山）。
    // 放在 `tileCityData()` 之前，是因为后者在 buildings 为空时会塞占位块——
    // 地形场景不该为了通过 schema 校验而多出一栋假楼。
    if (payload.terrain) this.buildTerrain(record, payload.terrain);
    // 景区步道（2026-12-08 起）：**必须在 buildTerrain 之后**——它要读
    // `record.terrainData` 采样高度贴地。几何生成在 `./trails`（独立模块，
    // 由景区设施那条线维护），这里只负责"地形建好后调一次"。
    if (payload.facilities) this.buildFacilities(record, payload.facilities);
    const data = tileCityData(this.index, record.def, payload);
    const village = this.planTileVillage(data);
    const tower = this.planTileTower(data);
    // 立面被组件接管的楼：城中村在前、塔楼在后（两者不会重叠：category 不同）。
    const excludeIds = new Set<string>([...(village?.ids ?? []), ...(tower?.ids ?? [])]);
    const exclude = excludeIds.size ? excludeIds : undefined;
    // 屋顶细节只排除城中村（单 JSON 路径同口径：塔楼屋顶仍要屋顶设备）。
    const roofData = village?.ids.size
      ? { ...data, buildings: data.buildings.filter(building => !village.ids.has(building.id)) }
      : data;
    const group = this.ensureGroup(record);
    for (const [index, chunk] of facadeChunks(data, exclude).entries()) {
      if (!hasVertices(chunk.geometry)) { chunk.geometry.dispose(); continue; }
      const mesh = new THREE.Mesh(chunk.geometry, this.materials.facade[chunk.style][chunk.tint]);
      mesh.name = `tile-${record.def.id}-lod0-${chunk.style}-${chunk.tint}-${index}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.lod0Geometries.push(chunk.geometry);
      record.lod0Meshes.push(mesh);
      record.allGeometries.push(chunk.geometry);
    }
    record.lod = 'lod0';
    this.buildRoofs(record, data, exclude);
    this.buildGroundBand(record, data, exclude);
    this.buildRoads(record, payload);
    this.buildGreens(record, payload, true);
    this.buildStreetfront(record, data, exclude);
    this.buildFacadeKit(record, data, exclude);
    this.buildRoofKit(record, roofData);
    if (village) this.buildTileVillage(record, data, village.ids, village.layout.placements);
    if (tower) this.buildTileTower(record, data, tower.ids, tower.placements);
    // W-024：临街面板件（cs_*）按本片楼规划挂载，随片卸载/降级一起拆（进 record.kitMeshes）。
    this.buildTileStreetPanels(record, data);
    // W-026：civic 立面块（crt_/pol_）按本片楼规划挂载，随片卸载/降级一起拆（进 record.kitMeshes）。
    this.buildTileCivicFacade(record, data);
    // W-028：街道设施（lamp/pole/bin/hydrant/bench）按本片 roads 生成，随片卸载/降级一起拆。
    this.buildTileStreetProps(record, data, payload);
    // W-029：三层街景按本片 roads 生成，随片卸载/降级一起拆（标线 / 路边停车 / 行人）。
    this.buildTileMarkings(record, data, payload);
    this.buildTileParked(record, data, payload);
    this.buildTileCrowd(record, data, payload);
    // W-031：本片 roads 贡献给全局车流聚合（车流跨路网连续，不按片挂 mesh）。
    // 只在 LOD0 贡献（LOD1 是远景盒子，路网已由近处 LOD0 片覆盖）；置脏，延迟重建。
    record.trafficRoads = payload.roads;
    this.markTrafficDirty();
    // 车候选只在 LOD0 算（LOD1 不撒车）：每片 1–2 辆，最终由 rebuildCars 全局取 ≤10 辆。
    record.cars = carPlacements(data, TILE_CARS_PER_TILE);
    this.carsDirty = true;
    recordTileTiming('build', record.def.id, performance.now() - buildStarted);
  }

  /**
   * 每片一个 `city-roofs`：女儿墙 + 屋顶设备盒（>60m 的楼）。
   *
   * 为什么单独一个 mesh、不并进立面批次：立面几何是**碰撞源**（`bakeCollision`
   * 直接遍历 `lod0Geometries`），屋顶并进去就会让玩家在楼顶撞到 0.6m 的女儿墙；
   * 反过来，它单独挂在 `record.allGeometries` 里，卸载/降级的销毁路径照样覆盖。
   */
  private buildRoofs(record: TileRecord, data: CityData, exclude?: ReadonlySet<string>): void {
    const geometry = roofGeometry(data.buildings, landmarkProfiles(data), exclude);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.roofs);
    mesh.name = `tile-${record.def.id}-roofs`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.roofGeometry = geometry;
    record.roofMesh = mesh;
    record.allGeometries.push(geometry);
  }

  /**
   * 每片 LOD0 一个 `city-groundband-<tileId>`：本片临街楼的首层带 + 门洞 + 挑檐。
   *
   * 为什么按片而不是像 skyline 那样整城一份：南山首层带约 20 万三角，
   * 整城一份既不进 LOD 显隐、也没法跟着瓦片卸载；按片走就和 `city-roofs` 同一套纪律。
   *
   * 材质**全局共享一份**（`runtime.ts` 建好后经 `TileMaterialSet.groundBand` 传进来）：
   * 每片 new 一个材质 = 32 片 32 个材质 + 32 次 shader 编译。
   *
   * 碰撞见 `bakeCollision()`：只给 250m 碰撞环内的片 bake（与立面同一条预算线）。
   */
  private buildGroundBand(record: TileRecord, data: CityData, exclude?: ReadonlySet<string>): void {
    const geometry = groundBandGeometry(data, undefined, exclude);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.groundBand ?? this.materials.roofs);
    mesh.name = `city-groundband-${record.def.id}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.groundBandMesh = mesh;
    record.groundBandGeometry = geometry;
    record.allGeometries.push(geometry);
  }

  /** 街面 kit：只建 LOD0，随片卸载/降级一起拆（同 groundBand）。 */
  private buildStreetfront(record: TileRecord, data: CityData, exclude?: ReadonlySet<string>): void {
    if (!this.materials.streetfront) return;
    const geometry = streetfrontGeometry(data, undefined, exclude);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.streetfront);
    mesh.name = `city-streetfront-${record.def.id}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.streetfrontMesh = mesh;
    record.streetfrontGeometry = geometry;
    record.allGeometries.push(geometry);
  }

  /** 立面 kit：只建 LOD0，随片拆。 */
  private buildFacadeKit(record: TileRecord, data: CityData, exclude?: ReadonlySet<string>): void {
    if (!this.materials.facadeKit) return;
    const geometry = facadeKitGeometry(data, undefined, exclude);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.facadeKit);
    mesh.name = `city-facade-kit-${record.def.id}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.facadeKitMesh = mesh;
    record.facadeKitGeometry = geometry;
    record.allGeometries.push(geometry);
  }

  /** 屋顶 kit：只建 LOD0，随片拆。 */
  private buildRoofKit(record: TileRecord, data: CityData): void {
    if (!this.materials.roofKit) return;
    const geometry = roofKitGeometry(data);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.roofKit);
    mesh.name = `city-roof-kit-${record.def.id}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.ensureGroup(record).add(mesh);
    record.roofKitMesh = mesh;
    record.roofKitGeometry = geometry;
    record.allGeometries.push(geometry);
  }

  /** LOD1：每栋一个盒子（12 三角），不采样 atlas。 */
  private buildLod1(record: TileRecord, payload: CityTilePayload): void {
    const group = this.ensureGroup(record);
    const geometry = lod1Geometry(payload.buildings);
    if (hasVertices(geometry)) {
      const mesh = new THREE.Mesh(geometry, this.materials.lod1);
      mesh.name = `tile-${record.def.id}-lod1`;
      // LOD1 只在 600m 外出现，远到不会被 90m 的阴影相机覆盖：不投影省一遍绘制。
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.lod1Geometry = geometry;
      record.lod1Mesh = mesh;
      record.allGeometries.push(geometry);
    } else {
      geometry.dispose();
    }
    record.lod = 'lod1';
    this.buildRoads(record, payload);
    this.buildGreens(record, payload, false);
  }

  /**
   * 绿地：每片 1 个地块 mesh（LOD0/LOD1 都有，换 LOD 不重建）+ LOD0 再加 1 个树 mesh。
   * 树按绿地 id 的 hash 撒，每片封顶；不进碰撞（`lod0Geometries` 之外）。
   */
  private buildGreens(record: TileRecord, payload: CityTilePayload, withTrees: boolean): void {
    const greens = payload.greens;
    if (!greens?.length || !this.materials.greens) return;
    const group = this.ensureGroup(record);
    if (!record.greenMesh) {
      const geometry = greenGeometry(greens);
      if (hasVertices(geometry)) {
        const mesh = new THREE.Mesh(geometry, this.materials.greens);
        mesh.name = `tile-${record.def.id}-greens`;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        group.add(mesh);
        record.greenGeometry = geometry;
        record.greenMesh = mesh;
        record.allGeometries.push(geometry);
      } else {
        geometry.dispose();
      }
    }
    if (withTrees && this.materials.greenTrees && !record.greenTreeMesh) {
      const trees = greenTreePlacements(greens, payload.roads);
      const geometry = greenTreeGeometry(trees);
      if (hasVertices(geometry)) {
        const mesh = new THREE.Mesh(geometry, this.materials.greenTrees);
        mesh.name = `tile-${record.def.id}-green-trees`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);
        record.greenTreeGeometry = geometry;
        record.greenTreeMesh = mesh;
        record.allGeometries.push(geometry);
      } else {
        geometry.dispose();
      }
    }
  }

  /** 道路 / 步道 / 人行道：随 LOD 保留（换 LOD 不重下、不重建）。 */
  private buildRoads(record: TileRecord, payload: CityTilePayload): void {
    if (record.roads.length || !payload.roads.length) return;
    const group = this.ensureGroup(record);
    const roads = payload.roads.filter(road => !road.walkway);
    const walkways = payload.roads.filter(road => road.walkway);
    const add = (geometry: THREE.BufferGeometry, material: THREE.Material, name: string): void => {
      if (!hasVertices(geometry)) { geometry.dispose(); return; }
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `tile-${record.def.id}-${name}`;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      group.add(mesh);
      record.roads.push(geometry);
      record.roadMeshes.push(mesh);
      record.allGeometries.push(geometry);
    };
    add(roadGeometry(roads), this.materials.roads, 'roads');
    add(roadGeometry(walkways), this.materials.walkways, 'walkways');
    add(sidewalkGeometry(payload.roads), this.materials.sidewalks, 'sidewalks');
  }

  /**
   * 重建**全局唯一**的 `city-cars`：只吃已加载 LOD0 片的车候选。
   *
   * 为什么不是每片一个 mesh：每片 +1 批会把 9 片顶到 126（>120 预算）；
   * 合并后整个场景只多 1 批。为什么按片 id 排序：片加载顺序受视锥/距离影响，
   * 不排序的话同一位置每次进出的车会换位（看起来像车在瞬移）。
   * 车几何**不进** `lod0Geometries`，所以永远不会被 `bakeTrimesh`。
   */
  private rebuildCars(): void {
    this.carsDirty = false;
    this.carsGeometry?.dispose();
    this.carsGeometry = null;
    this.carsMesh?.removeFromParent();
    this.carsMesh = null;
    if (!this.materials.cars) return;
    const placements: CarPlacement[] = [];
    const ids = [...this.records.keys()].sort();
    for (const id of ids) {
      const record = this.records.get(id)!;
      if (record.lod !== 'lod0') continue;
      for (const placement of record.cars) {
        if (placements.length >= CAR_COUNT) break;
        placements.push(placement);
      }
      if (placements.length >= CAR_COUNT) break;
    }
    // W-031：本帧卸载/降级后可能已无 LOD0 片（placements 为空）：此时不建空 mesh，
    // 保证"全部卸载后 city-cars 立即撤掉"（旧断言）。车流（city-traffic-*）是另一份，不受影响。
    if (!placements.length) return;
    const geometry = carGeometryFromPlacements(placements);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = new THREE.Mesh(geometry, this.materials.cars);
    mesh.name = 'city-cars';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.carsGeometry = geometry;
    this.carsMesh = mesh;
  }

  private bakeCollision(record: TileRecord): void {
    // 地形片没有建筑，`colliders` 永远是空的——不能只看它，否则地形片会被
    // 判成"还没烘焙"而反复重烘（每次 createCollider 都泄漏一个 collider）。
    if (!this.collision) return;
    if (record.colliders.length || record.terrainCollider) return;
    // 地形用 trimesh（heightfield 在 rapier 0.21 里是坏的，见方法注释）。
    if (record.terrainData) this.bakeTerrainCollision(record);
    // 合并世界索引的平移：三处 bake 都必须带同一个 offset，否则立面/首层带/城中村外皮
    // 会有一层落在错误位置（表现是"撞得到看不见的墙"或"看得见却穿过去"）。
    const offset = record.def.offset;
    for (const geometry of record.lod0Geometries) {
      // 与单 JSON 路径同一个 `colliderArrays()`：位置/索引直接取自渲染 geometry。
      const { vertices, indices } = colliderArrays(geometry);
      record.colliders.push(this.collision.bake(vertices, indices, offset));
    }
    // 首层带跟着"近处片才 bake"的碰撞环走（`collisionDistance`，默认 250m）：
    // 它和立面一样是真实墙面的外挑框，玩家在街上撞到的就是它，不该只看得见撞不到。
    if (record.groundBandGeometry) {
      const { vertices, indices } = colliderArrays(record.groundBandGeometry);
      record.colliders.push(this.collision.bake(vertices, indices, offset));
    }
    // T-086：城中村的外皮只碰撞不渲染（原立面已排除，不 bake 就会穿墙）。
    for (const geometry of record.collisionOnlyGeometries) {
      const { vertices, indices } = colliderArrays(geometry);
      record.colliders.push(this.collision.bake(vertices, indices, offset));
    }
  }

  /**
   * 地形碰撞。
   *
   * **为什么用 trimesh 而不是 heightfield**（2026-12-08 实测）：
   * `rapier3d-compat` 0.21.0 的 `ColliderDesc.heightfield()` 一律 panic
   * （`RuntimeError: unreachable`），连 2x2 全 0 高度都炸；同一次测试里
   * `cuboid` 与 `trimesh` 都正常。Node 和浏览器表现一致，所以不是环境问题，
   * 是这个版本的高度场实现坏了。
   *
   * 代价：17,298 三角的 trimesh 要为每个三角形建 BVH，比 heightfield 查表重。
   * 但实测（见 `world/tools/terrain-smoke.ts`）单片烘焙在毫秒级，
   * 且只在 `collisionDistance`（250m）内才 bake，所以可接受。
   *
   * 后续若 rapier 修好 heightfield，把这里换回去即可——接口不用变。
   */
  private bakeTerrainCollision(record: TileRecord): void {
    const terrain = record.terrainData;
    if (!terrain || !this.collision) return;
    // 用与渲染**同一份**几何顶点：这是"渲染与碰撞同源"的硬要求。
    const geometry = buildTerrainGeometry(terrain);
    const { vertices, indices } = colliderArrays(geometry);
    record.terrainCollider = this.collision.bake(vertices, indices) as RAPIER_NS.Collider;
    geometry.dispose();
  }

  private removeCollision(record: TileRecord): void {
    // 地形碰撞体单独拆。
    if (record.terrainCollider) {
      this.collision?.remove(record.terrainCollider);
      // 必须置空：`bakeCollision` 的守卫是"有 terrainCollider 就跳过"，
      // 不置空会让这一片**永远**不再重建碰撞（玩家掉进虚空）。
      record.terrainCollider = null;
    }
    if (!this.collision) { record.colliders = []; return; }
    for (const handle of record.colliders) this.collision.remove(handle);
    record.colliders = [];
  }

  // ───────────────────────── 内部：预算 / 加载 / 升/降/卸 ─────────────────────────

  private async runFrame(maxOps: number, budgetMs: number): Promise<void> {
    if (this.disposed) return;
    if (this.runningPromise) { this.dirty = true; await this.runningPromise; return; }
    this.runningPromise = this.frameLoop(maxOps, budgetMs).finally(() => {
      this.runningPromise = null;
    });
    await this.runningPromise;
  }

  private async frameLoop(maxOps: number, budgetMs: number): Promise<void> {
    const started = this.now();
    let ops = 0;
    try {
      // W-020 帧时间护栏：渲染已经超预算时，本帧不接新 op（每 2s 至少放一个）。
      if (this.frameGuardEnabled && this.frameCostMs > OVERLOAD_FRAME_MS
          && started - this.lastProgressAt < OVERLOAD_GRACE_MS) {
        this.loadsLastFrame = 0;
        this.msLastFrame = 0;
        return;
      }
      do {
        this.dirty = false;
        while (ops < maxOps && !this.disposed) {
          if (this.now() - started >= budgetMs) { this.dirty = true; break; }
          const operation = this.planOperations()[0];
          if (!operation) break;
          await this.apply(operation);
          ops += 1;
          this.lastProgressAt = this.now();
        }
      } while (this.dirty && ops < maxOps && !this.disposed && this.now() - started < budgetMs);
    } finally {
      this.loadsLastFrame = ops;
      this.msLastFrame = this.now() - started;
      logTileFrame(this.msLastFrame, ops);
      // 本帧的 load/upgrade/downgrade 已改变 LOD0 集合：车在这里收敛一次（不是每帧无条件重建）。
      if (this.carsDirty && !this.disposed) this.rebuildCars();
    }
  }

  private async apply(operation: TileOperation): Promise<void> {
    const def = this.byId.get(operation.id);
    if (!def) return;
    // 必须用 ensureRecord() 落进 records：否则新片建完几何后不在表里，
    // 下一帧 plan 还会再加载同一片（表现为"每帧 2 片但永远只有出生 9 片"）。
    const record = this.ensureRecord(def);
    record.busy = true;
    try {
      if (operation.kind === 'collide') {
        const collideStarted = performance.now();
        if (record.lod === 'lod0') this.bakeCollision(record);
        recordTileTiming('collide', def.id, performance.now() - collideStarted);
        return;
      }
      let payload = record.payload;
      if (!payload) {
        const raw = await this.fetchGuarded(def, record);
        if (this.disposed || raw === null) return;
        payload = raw;
        record.payload = payload;
      }
      if (this.disposed) return;
      if (operation.kind === 'downgrade') {
        this.removeCollision(record);
        this.removeLod0(record);
        this.removeLod1(record);
        this.buildLod1(record, payload);
        return;
      }
      // load / upgrade：先拆另一个 LOD（同一条销毁路径），再建 LOD0。
      this.removeLod1(record);
      this.removeLod0(record);
      this.buildLod0(record, payload);
      record.failures = 0;
      if (record.distance <= this.collisionDistance) {
        const collideStarted = performance.now();
        this.bakeCollision(record);
        recordTileTiming('collide', def.id, performance.now() - collideStarted);
      }
    } finally {
      record.busy = false;
    }
  }

  private async fetchGuarded(def: CityTileDef, record: TileRecord): Promise<CityTilePayload | null> {
    try {
      const raw = await this.loadJson(new URL(def.file, this.baseUrl).href);
      return parseCityTile(raw, this.index, def);
    } catch (error) {
      record.failures += 1;
      if (record.failures >= MAX_TILE_FAILURES) {
        record.disabled = true;
        console.error('[tiles] 瓦片连续加载失败，已停用', def.id, error);
      } else {
        console.warn('[tiles] 瓦片加载失败，下一帧重试', def.id, error);
      }
      return null;
    }
  }

  /** T-052：把本片塔楼预算从全局减回去（卸载/降级都要调，且只减一次）。 */
  private releaseTowerBudget(record: TileRecord): void {
    if (record.towerTriangles > 0) this.towerTriangleTotal = Math.max(0, this.towerTriangleTotal - record.towerTriangles);
    this.towerDrawCalls = Math.max(0, this.towerDrawCalls - record.towerGroups.length);
    record.towerTriangles = 0;
    record.towerGroups = [];
  }

  /** W-025：把本片临街面板预算从全局减回去（卸载/降级都要调，且只减一次）。 */
  private releaseStreetBudget(record: TileRecord): void {
    if (record.streetPanelTriangles > 0) {
      this.streetTriangleTotal = Math.max(0, this.streetTriangleTotal - record.streetPanelTriangles);
    }
    this.streetDrawCalls = Math.max(0, this.streetDrawCalls - record.streetPanelDrawCalls);
    record.streetPanelTriangles = 0;
    record.streetPanelDrawCalls = 0;
  }

  /** W-026：把本片 civic 立面块预算从全局减回去（卸载/降级都要调，且只减一次）。 */
  private releaseCivicBudget(record: TileRecord): void {
    if (record.civicFacadeTriangles > 0) {
      this.civicTriangleTotal = Math.max(0, this.civicTriangleTotal - record.civicFacadeTriangles);
    }
    this.civicMeshCount = Math.max(0, this.civicMeshCount - record.civicFacadeMeshes);
    record.civicFacadeTriangles = 0;
    record.civicFacadeMeshes = 0;
  }

  /** W-028：把本片街道设施预算与聚合计数从全局减回去（卸载/降级都要调，且只减一次）。 */
  private releasePropBudget(record: TileRecord): void {
    if (record.propTriangles > 0) {
      this.propTriangleTotal = Math.max(0, this.propTriangleTotal - record.propTriangles);
    }
    this.propDrawCalls = Math.max(0, this.propDrawCalls - record.propDrawCalls);
    for (const [kind, count] of Object.entries(record.propCounts)) {
      this.propCountTotal[kind] = Math.max(0, (this.propCountTotal[kind] ?? 0) - count);
    }
    record.propTriangles = 0;
    record.propDrawCalls = 0;
    record.propCounts = {};
  }

  /**
   * W-029：把本片三层街景（标线 / 路边停车 / 行人）的预算从全局减回去，并拆掉 mesh。
   * 卸载/降级都要调，且只减一次（各 record 字段置 0 后再次调用是幂等的）。
   */
  private releaseCrowdBudget(record: TileRecord): void {
    if (record.markingsTriangles > 0) {
      this.markingsTriangleTotal = Math.max(0, this.markingsTriangleTotal - record.markingsTriangles);
      this.markingsMeshCount = Math.max(0, this.markingsMeshCount - 1);
    }
    record.markingsMesh?.removeFromParent();
    record.markingsGeometry?.dispose();
    record.markingsMaterial?.dispose();
    record.markingsMesh = null;
    record.markingsGeometry = null;
    record.markingsMaterial = null;
    record.markingsTriangles = 0;

    if (record.parkedCars > 0) {
      this.parkedCarTotal = Math.max(0, this.parkedCarTotal - record.parkedCars);
      this.parkedMeshCount = Math.max(0, this.parkedMeshCount - 1);
    }
    record.parkedMesh?.removeFromParent();
    // 停车几何是本片专属（carGeometryFromPlacements 合并出来的），要 dispose；材质是共享的 cars。
    record.parkedGeometry?.dispose();
    record.parkedMesh = null;
    record.parkedGeometry = null;
    record.parkedCars = 0;

    if (record.crowdPersons > 0) {
      this.crowdPersonTotal = Math.max(0, this.crowdPersonTotal - record.crowdPersons);
      this.crowdMeshCount = Math.max(0, this.crowdMeshCount - 1);
    }
    // CrowdLayer.dispose() 会 removeFromParent + dispose 几何/材质。
    record.crowdLayer?.dispose();
    record.crowdLayer = null;
    record.crowdPersons = 0;
  }

  private removeLod0(record: TileRecord): void {
    this.releaseTowerBudget(record);
    this.releaseStreetBudget(record);
    this.releaseCivicBudget(record);
    this.releasePropBudget(record);
    this.releaseCrowdBudget(record);
    // W-035：本片座位从场景级 room.seats 移出（按对象引用），并清空 record（只减一次）。
    if (record.seats.length) { this.seats?.remove(record.seats); record.seats = []; }
    // W-031：本片不再贡献 roads 给全局车流聚合，置脏延迟重建。
    if (record.trafficRoads) { record.trafficRoads = null; this.markTrafficDirty(); }
    for (const mesh of record.kitMeshes) {
      mesh.removeFromParent();
      // 几何/材质是场景级共享资产（kitAssets），这里只 dispose 网格自己的 instanceMatrix。
      mesh.dispose();
    }
    record.kitMeshes = [];
    for (const geometry of record.collisionOnlyGeometries) geometry.dispose();
    record.collisionOnlyGeometries = [];
    for (const mesh of record.lod0Meshes) mesh.removeFromParent();
    for (const geometry of record.lod0Geometries) this.disposeGeometry(record, geometry);
    record.lod0Meshes = [];
    record.lod0Geometries = [];
    // 车属于 LOD0 的视觉附属：降级后必须从全局 city-cars 里拿掉。
    if (record.cars.length) { record.cars = []; this.carsDirty = true; }
    // 屋顶细节是 LOD0 的一部分：降级到 LOD1 时必须一起拆（LOD1 不建屋顶）。
    record.roofMesh?.removeFromParent();
    record.roofMesh = null;
    if (record.roofGeometry) {
      this.disposeGeometry(record, record.roofGeometry);
      record.roofGeometry = null;
    }
    // 首层带同样是 LOD0 的一部分（600m 外的盒子不需要门洞/挑檐）。
    record.groundBandMesh?.removeFromParent();
    record.groundBandMesh = null;
    if (record.groundBandGeometry) {
      this.disposeGeometry(record, record.groundBandGeometry);
      record.groundBandGeometry = null;
    }
    record.streetfrontMesh?.removeFromParent();
    record.streetfrontMesh = null;
    if (record.streetfrontGeometry) {
      this.disposeGeometry(record, record.streetfrontGeometry);
      record.streetfrontGeometry = null;
    }
    record.facadeKitMesh?.removeFromParent();
    record.facadeKitMesh = null;
    if (record.facadeKitGeometry) {
      this.disposeGeometry(record, record.facadeKitGeometry);
      record.facadeKitGeometry = null;
    }
    record.roofKitMesh?.removeFromParent();
    record.roofKitMesh = null;
    if (record.roofKitGeometry) {
      this.disposeGeometry(record, record.roofKitGeometry);
      record.roofKitGeometry = null;
    }
    // 绿地里的树只属于 LOD0：降级时拆掉（地块保留）。
    record.greenTreeMesh?.removeFromParent();
    record.greenTreeMesh = null;
    if (record.greenTreeGeometry) {
      this.disposeGeometry(record, record.greenTreeGeometry);
      record.greenTreeGeometry = null;
    }
    if (record.lod === 'lod0') record.lod = null;
  }

  private removeLod1(record: TileRecord): void {
    record.lod1Mesh?.removeFromParent();
    record.lod1Mesh = null;
    if (record.lod1Geometry) {
      this.disposeGeometry(record, record.lod1Geometry);
      record.lod1Geometry = null;
    }
    if (record.lod === 'lod1') record.lod = null;
  }

  private disposeGeometry(record: TileRecord, geometry: THREE.BufferGeometry): void {
    const index = record.allGeometries.indexOf(geometry);
    if (index >= 0) record.allGeometries.splice(index, 1);
    geometry.dispose();
  }

  private unload(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    this.removeCollision(record);
    record.group?.removeFromParent();
    this.releaseTowerBudget(record);
    this.releaseStreetBudget(record);
    this.releaseCivicBudget(record);
    this.releasePropBudget(record);
    this.releaseCrowdBudget(record);
    // W-035：本片座位从场景级 room.seats 移出（按对象引用），并清空 record（只减一次）。
    if (record.seats.length) { this.seats?.remove(record.seats); record.seats = []; }
    // W-031：本片卸载 → 不再贡献 roads 给全局车流聚合，置脏延迟重建。
    if (record.trafficRoads) { record.trafficRoads = null; this.markTrafficDirty(); }
    for (const mesh of record.kitMeshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    record.kitMeshes = [];
    for (const geometry of record.collisionOnlyGeometries) geometry.dispose();
    record.collisionOnlyGeometries = [];
    for (const geometry of record.allGeometries) geometry.dispose();
    record.allGeometries = [];
    record.roadMeshes = [];
    record.greenGeometry = null;
    record.greenMesh = null;
    record.greenTreeGeometry = null;
    record.greenTreeMesh = null;
    record.lod1Geometry = null;
    record.lod1Mesh = null;
    record.lod = null;
    record.payload = null;
    record.group = null;
    this.records.delete(id);
  }

  private isVisible(def: CityTileDef): boolean {
    if (!this.hasFrustum) return true;
    let box = this.boxes.get(def.id);
    if (!box) {
      // 视锥盒必须在**世界坐标**里：合并世界索引的片顶点是本地的，
      // 用本地 bounds 建盒会让所有偏移片按"原点附近"参与裁剪（近处片被剔、远处片被误判可见）。
      const [x0, z0, x1, z1] = tileWorldBounds(def);
      box = new THREE.Box3(
        new THREE.Vector3(x0, 0, z0),
        // 地标高 392.5m；留到 500m 保证春笋这类超高层不会被误判为不可见。
        new THREE.Vector3(x1, 500, z1),
      );
      this.boxes.set(def.id, box);
    }
    return this.frustum.intersectsBox(box);
  }
}

// ───────────────────────────── 动态地面（5×5 × 128m） ─────────────────────────────

export interface GroundBlock {
  /** 块中心（米）。 */
  centerX: number;
  centerZ: number;
  /** 边长（米）；硬规则：≤128。 */
  size: number;
}

/**
 * 跟随玩家的 5×5 个 128m 碰撞地板（纯函数，便于断言"每块 ≤128m、无缝排列"）。
 *
 * 为什么不用"整城一块大地板"：2km 宽的薄 cuboid 在真实接触探针里让角色下沉约 22cm，
 * 法线修正/加厚/细分楼墙都无效（见 city/README §物理硬约束第 1 条）。
 */
export function groundBlocks(
  playerX: number,
  playerZ: number,
  size = GROUND_BLOCK_SIZE,
  radius = GROUND_RADIUS,
): GroundBlock[] {
  const cellX = Math.floor(playerX / size), cellZ = Math.floor(playerZ / size);
  const blocks: GroundBlock[] = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      blocks.push({ centerX: (cellX + dx + 0.5) * size, centerZ: (cellZ + dz + 0.5) * size, size });
    }
  }
  return blocks;
}

/**
 * 动态地面：25 个固定 cuboid，玩家跨 128m 网格时用 `setTranslation` 平移（不重建 collider）。
 *
 * 顶部 y=0 与单 JSON 路径的地面块一致（中心 -0.1、半高 0.1）。
 * 视觉地面由瓦片/全局平面负责，这里**只做碰撞**。
 */
export class DynamicGround {
  private readonly colliders: RAPIER_NS.Collider[] = [];
  private blocks: GroundBlock[] = [];
  private cellX = Number.NaN;
  private cellZ = Number.NaN;

  constructor(
    private readonly rapier: Rapier,
    private readonly world: RAPIER_NS.World,
    private readonly size = GROUND_BLOCK_SIZE,
    private readonly radius = GROUND_RADIUS,
  ) {}

  /** 首次安装（已安装则退化为 update）。 */
  install(playerX: number, playerZ: number): void {
    if (this.colliders.length) { this.update(playerX, playerZ); return; }
    this.blocks = groundBlocks(playerX, playerZ, this.size, this.radius);
    this.cellX = Math.floor(playerX / this.size);
    this.cellZ = Math.floor(playerZ / this.size);
    for (const block of this.blocks) {
      const desc = this.rapier.ColliderDesc.cuboid(block.size / 2, 0.1, block.size / 2)
        .setTranslation(block.centerX, -0.1, block.centerZ)
        .setCollisionGroups(interactionGroups('WORLD_STATIC'))
        // 与 physics/bake.ts 的静态几何同一组摩擦/弹性：地面"抓得住"但不粘脚。
        .setFriction(0.85)
        .setRestitution(0);
      this.colliders.push(this.world.createCollider(desc));
    }
  }

  /** 玩家跨 128m 网格时整体平移 25 块；未跨格返回 false（零成本）。 */
  update(playerX: number, playerZ: number): boolean {
    const cellX = Math.floor(playerX / this.size), cellZ = Math.floor(playerZ / this.size);
    if (cellX === this.cellX && cellZ === this.cellZ) return false;
    this.cellX = cellX;
    this.cellZ = cellZ;
    this.blocks = groundBlocks(playerX, playerZ, this.size, this.radius);
    for (let i = 0; i < this.colliders.length; i++) {
      const block = this.blocks[i];
      if (!block) break;
      this.colliders[i]!.setTranslation({ x: block.centerX, y: -0.1, z: block.centerZ });
    }
    return true;
  }

  /** 当前 25 块（测试断言 ≤128m / 排列无缝）。 */
  currentBlocks(): GroundBlock[] {
    return this.blocks;
  }

  get colliderCount(): number {
    return this.colliders.length;
  }

  dispose(): void {
    for (const collider of this.colliders) this.world.removeCollider(collider, false);
    this.colliders.length = 0;
    this.blocks = [];
  }
}
