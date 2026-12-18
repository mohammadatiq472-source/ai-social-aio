import { CityHud, parseHudData } from './ui/hud';
import { yawFromDirection } from './ui/minimap';
import * as THREE from 'three';
import type RAPIER_NS from '@dimforge/rapier3d-compat';
import type { Room } from '../core/room';
import type { PhysicsWorld } from '../physics/engine';
import { bakeTrimesh, type Rapier } from '../physics/bake';
import { detectQualityTier, type WorldRenderer } from '../render/scene';
import {
  parseCityData, type CityBuilding, type CityData, type CityInterior, type CityLandmark, type CityRoofWave, type CityShell,
} from './data';
import {
  buildingGeometry,
  facadeChunks, colliderArrays, landmarkProfiles, roadGeometry, ridgeGeometry, roofGeometry,
  waterGeometry, shoreGeometry, sidewalkGeometry, carGeometry, shellGeometry, shellSpecs,
  bridgeGeometryAll, bridgeSpans, seaBridgeGeometry, roofWaveGeometry, groundBandGeometry, emptyGeometry, type BridgeSpan,
} from './geometry';
import {
  CITY_LIGHTING, FACADE_TINT_KEYS, facadeMaterial, pavingMaterial, asphaltMaterial, streetKitMaterial,
  waterMaterial, shoreMaterial, greenMaterial, roofMaterial, ridgeMaterial, skylineMaterial, sidewalkMaterial, carMaterial,
  shellPanelMaterial, shellRibMaterial, bridgeMaterial, seaBridgeMaterial, roofWaveMaterial, groundBandMaterial,
  interiorRoomMaterial, interiorPortalMaterial, interiorGlowMaterial,
  windowEmissiveIntensity, NIGHT_WINDOW_EMISSIVE, LOD1_NIGHT_GLOW, loadSurfaceAssets, windowMaskTexture, waterNormalOffset, type SurfaceAssets,
  type FacadeStyle, type FacadeTint,
} from './materials';
import { skylineGeometry } from './skyline';
import { LIGHTING_PRESETS } from '../render/lighting';
import { buildCrowdLayer, planCrowd, prepareCrowdWorld, type CrowdLayer } from '../agents/crowd';
import { mountExplorer } from './explorer';
import {
  INTERIOR,
  entrancePortalGeometry,
  enterRadius,
  exitPadDistance,
  interiorGlowGeometry,
  interiorProximity,
  interiorRoomGeometry, roomHeight, roomSpawnPoint,
  interiorFurniturePlacements,
  interiorShellPlacements,
  isInteriorFurniture,
  portalExitPoint,
  roomWorldPoint,
  teleportKinematicNear,
} from './interior';
import {
  parseZsmlRecipe, zsmlLayout, zsmlRecipeViolations,
  type ZsmlLayoutStats, type ZsmlRecipe,
} from './zsml-recipe';
import { renderedBayKinds } from './massing';
import { buildStreetKit, streetSign, type StreetKitGeometry } from './kit';
import { civicFacadeLayout, streetKitPlacements, streetKitStats } from './street-kit-builder';
import { loadPbrRegistry, disposePbrRegistry, type PbrRegistry } from './pbr';
import { greenLayerParts } from './greens';
import { elevatedGeometry } from './elevated';
import { streetfrontGeometry } from './streetfront';
import { nameplateLayer } from './nameplates';
import { GROUND_L2_SCENES, LOCAL_POI_SCENES, groundL2Layers, parseGroundL2, type GroundL2Data } from './ground-l2';
import {
  createGuangdongPropsController,
  isGuangdongPropModule,
  planGuangdongProps,
  type GuangdongPropsController,
} from './ground-l2-props';
import { GdPropColliderRing } from './ground-l2-colliders';
import { CityDestructionStore, type DestructionSnapshot } from './destruction-hooks';
import { isLingnanQilouModule, planLingnanQilouStreet } from './lingnan-qilou-kit';
import { pilotRmInteriorsForScene } from './interior-rm-templates';
import { facadeKitGeometry } from './facade-kit';
import { loadKitRegistry, lodLevelForDistance, type KitRegistry } from './kit-registry';
import { NavRadar, navMapFromData, navMapLength } from './ui/nav';
import { MaterialFx } from './shader-fx';
import { PhoneUi } from './ui/phone';
import type { HudSettings } from './ui/settings';
import { Onboarding } from '../render/onboarding';
import { GroundRoute } from './ground-route';
import { FollowBar } from './ui/follow';
import { StyleB, styleFromUrl } from './style-b';
import { placeStreetProps, onDrivewayOf, type PropPlacement } from './props/placement';
import { seatsFromBenches } from './props/seats';
import { buildHorizon, type HorizonLayer } from '../render/horizon';
import { buildPropLayer, INSTANCED_KINDS, type PropLayer } from './props/instances';
import { greetBench, type GreetBenchPlan } from '../agents/greet-bench';
import { roadMarkings } from './props/markings';
import { buildParkedLayer, mergeByMaterial, type ParkedKind, type ParkedLayer } from '../vehicles/parked';
// [TRAFFIC-ADAPTER] T-125 背景车流：沿用停车 LOD 模型，无物理，撞车走停 2s→侧移→回正。
import {
  TRAFFIC_KINDS, buildTrafficLayer, planTraffic, prepareTrafficWorld, type TrafficLayer,
} from '../vehicles/traffic';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { kitAssetKey, loadKitAssets, type KitAssetMap } from './kit-gltf';
import { buildKitInstances } from './kit-instances';
import { streetfrontPlacements } from './streetfront';
import { roofKitPlacements } from './roof-kit';
import { roofKitGeometry } from './roof-kit';
import {
  bakeKitCollisions, mountKitVisuals, planKitBuilders, plannedBuildingIds, placementTriangles,
  towerKitBuilder, villageKitBuilder, type KitBuilder, type KitBuilderStats, type PlannedKit,
} from './kit-builders';
import {
  KitBudgetPlanner, kitUnitsFromLayout, placementOwners, type KitAllocation,
} from './kit-budget';
import type { TowerKitStats } from './tower-kit';
import type { VillageKitStats } from './village-kit';
import {
  residentialKitCollisionGeometry, residentialKitCoreGeometry, residentialKitLayout,
  type ResidentialKitStats,
} from './residential-kit';
import {
  officeKitCollisionGeometry, officeKitCoreGeometry, officeKitLayout,
  type OfficeKitStats,
} from './office-kit';
import {
  landmarkAnchorFor, landmarkLayout, landmarkRecipeIds, parseLandmarkRecipe,
  type LandmarkAnchor, type LandmarkLayout, type LandmarkRecipe,
} from './landmark-recipe';
import {
  DynamicGround, TileStreamer, fetchTileJson, parseCityIndex, prefetchSpawnTiles, spawnTileIds, tileIdAt,
  tileTimingLogEnabled,
  type CityIndexLandmark, type CityTileIndex, type CityTilePayload, type TileStats,
} from './tiles';

/**
 * 运行时可加载的街区白名单（**唯一事实来源**）。
 *
 * 新增街区只改这一个数组：
 * - 类型 `CitySceneKey` 从它派生，写错名字会编译失败；
 * - `main.ts` 的 `?scene=` 白名单用它判断，不会再出现"网址带 scene 却静默进空房间"；
 * - `TILE_ONLY_SCENES` 仍然单独维护（那是"有没有单 JSON 回退"，不是"能不能加载"）。
 *
 * 为什么从类型改成数组：以前 `CitySceneKey` 是联合类型、`main.ts` 又硬编码一份字符串表，
 * 每加一个区要同步改两处，漏一次就是静默回退。数组 + 派生类型只有一处会漂移。
 */
export const CITY_SCENE_KEYS = [
  'futian', 'nanshan', 'nanshan-wide', 'baoan-pilot', 'szbay', 'shenzhen-central',
  'luohu', 'baoan', 'qianhai', 'longhua', 'longgang',
  // 省域 15×15km 样区（2026-12-07）：东莞中心城区、惠州惠城、广州天河—越秀—海珠。
  'dongguan', 'huizhou', 'guangzhou',
  // 珠江口西岸三城 + 湛江（2026-12-07）：中山、江门、佛山、湛江。
  'zhongshan', 'jiangmen', 'foshan', 'zhanjiang',
  // 港澳珠三城（2026-12-07）：同属 GloBFP 分块 2269，15×15km，三面是海。
  'zhuhai', 'hongkong', 'macau',
  // 合并世界（2026-12-07）：上面各场景按世界原点（福田）平移进一个连续世界。
  'world',
  // 梧桐山地形验证（2026-12-08）：第一块真实 DEM 地形，只有地形没有楼。
  'wutongshan',
  // 广东主要山脉（2026-12-08）：同一套 DEM 管线，6km 场景 / 62.5m 网格 / 零重叠瓦片。
  'luofushan', 'baiyunshan', 'qiniangshan', 'danxiashan', 'xiqueshan', 'fenghuangshan',
  // A 批 1（2026-12-14）：汕头、韶关（GloBFP 30,163 / 21,573 栋，均为瓦片场景）。
  'shantou', 'shaoguan',
  // A 批 2（2026-12-14）：肇庆、茂名（GloBFP 29,471 / 45,776 栋，均为瓦片场景）。
  'zhaoqing', 'maoming',
  // A 批 3（2026-12-14）：梅州、汕尾（GloBFP 40,402 / 18,898 栋，均为瓦片场景）。
  'meizhou', 'shanwei',
  // A 批 4（2026-12-14）：河源、阳江（GloBFP 36,080 / 53,094 栋，均为瓦片场景）。
  'heyuan', 'yangjiang',
  // A 批 5（2026-12-14）：清远、潮州（GloBFP 21,969 / 57,802 栋，均为瓦片场景）。
  'qingyuan', 'chaozhou',
  // A 批 6（2026-12-14）：揭阳、云浮（GloBFP 44,113 / 14,071 栋，均为瓦片场景；广东收官）。
  'jieyang', 'yunfu',
] as const;

/** 可加载的街区。新增街区 = 往 `CITY_SCENE_KEYS` 加一个字符串 + 一份 `assets/city/<key>/index.json`。 */
export type CitySceneKey = typeof CITY_SCENE_KEYS[number];

/** 运行时判断：这个字符串是不是可加载的街区 key。 */
export function isCitySceneKey(value: string): value is CitySceneKey {
  return (CITY_SCENE_KEYS as readonly string[]).includes(value);
}

/**
 * 只有瓦片、没有单 JSON fallback 的街区。
 *
 * `nanshan-wide` 是 27,303 栋（全南山区），超过 `data.ts` 的 20,000 栋上限；
 * 它的 `<scene>.json` 只是切分输入，不能作为 `?tiles=0` 的运行时回退。
 * 显式报错比"拉 7MB 再被 schema 拒绝"清楚。
 *
 * `shenzhen-central` **不在这里**：shenzhen-central 3,958 栋 / bounds ±3806m / 1.94MB，
 * 满足 parseCityData 的 20k 栋 / ±5km 契约，保留单 JSON 排障口（2026-12-12 W-043）。
 * 以前它被误列，`?scene=shenzhen-central&tiles=0` 会直接抛错、白丢一条排障路径。
 */
const TILE_ONLY_SCENES: ReadonlySet<CitySceneKey> = new Set<CitySceneKey>(['nanshan-wide', 'baoan', 'longhua', 'longgang', 'dongguan', 'huizhou', 'guangzhou', 'zhongshan', 'jiangmen', 'foshan', 'zhanjiang', 'zhuhai', 'hongkong', 'macau', 'world', 'wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan', 'danxiashan', 'xiqueshan', 'fenghuangshan', 'shantou', 'shaoguan', 'zhaoqing', 'maoming', 'meizhou', 'shanwei', 'heyuan', 'yangjiang', 'qingyuan', 'chaozhou', 'jieyang', 'yunfu']);

/**
 * 室内家具换 LOD 档的最小间隔（毫秒）。
 *
 * 换档要重建 InstancedMesh（新的 GPU buffer + 旧的 dispose），代价不小。
 * 玩家在阈值附近来回走会抖，所以加冷却：0.5s 内最多换一次。
 */
const INTERIOR_LOD_COOLDOWN_MS = 500;

/**
 * 带 HUD（片区名 / 小地图 / 互动点）的街区：数据在 `assets/city/<scene>/hud.json`。
 * 为什么是白名单而不是"试着 fetch"：没有这份文件的街区会多一次 404，
 * 浏览器验收把控制台 404 当错误；白名单让既有街区一个请求都不多。
 */
const HUD_SCENES: ReadonlySet<CitySceneKey> = new Set<CitySceneKey>(['baoan-pilot']);

/** 没有 `data.note` 时的通用说明；不写死任何具体建筑/高度。 */
export const GENERIC_CITY_NOTE = '地标与街道设施为简化示意，非实景复刻。';

export interface CityInfoText {
  title: string;
  summary: string;
  note: string;
}

/** 瓦片路径没有逐楼清单：总建筑/道路数由 `index.json#counts` 提供。 */
export interface CityInfoCounts {
  buildings: number;
  roads: number;
}

/**
 * 信息卡文案（纯函数，便于在 node 里断言）。
 *
 * 规则：标题用 `data.name`；**地标说明只在数据声明了地标时写**（单个 `landmark` 与
 * `landmarks[]` 合并、同 id 去重），不能把某条街区的名字/高度挂到别的街区；
 * note 用 `data.note ?? 通用文案`。瓦片路径传 `counts`——索引里没有 buildings[]，
 * 直接读 `data.buildings.length` 会把 12,194 栋说成 0。
 */
export function cityInfoText(data: CityData, counts?: CityInfoCounts): CityInfoText {
  const declared = new Map<string, { name: string; height: number }>();
  if (data.landmark) declared.set(data.landmark.id, data.landmark);
  for (const landmark of data.landmarks ?? []) if (!declared.has(landmark.id)) declared.set(landmark.id, landmark);
  const landmarkText = declared.size
    ? `地标 ${[...declared.values()].map(item => `${item.name} ${item.height}m`).join('、')} 为识别型简化，其余高度为模型估算。`
    : '建筑高度均为模型估算。';
  return {
    title: data.name,
    summary: `${(counts?.buildings ?? data.buildings.length).toLocaleString()} 个建筑轮廓 · WASD 移动 / Shift 奔跑 / 空格跳跃`,
    note: `${landmarkText}${data.note ?? GENERIC_CITY_NOTE}`,
  };
}

/** 几何是否有顶点。空几何（无铺装/无零件/零长度道路）不该建 mesh，也不该烘焙碰撞。 */
export function hasVertices(geometry: THREE.BufferGeometry): boolean {
  const position = geometry.getAttribute('position');
  return position !== undefined && position.count > 0;
}

export type StreetKitPartName = 'city-paving' | 'city-street-kit' | 'city-lamp-glow';

export interface StreetKitPart {
  name: StreetKitPartName;
  geometry: THREE.BufferGeometry;
  collision: boolean;
}

/**
 * 街道零件里**真的有顶点**的那几个。`mount` 只遍历这个清单，
 * 因此空 street（没有铺装/没有零件）既不建空 mesh，也不给空几何调 `bakeTrimesh`。
 */
export function streetKitParts(kit: StreetKitGeometry): StreetKitPart[] {
  const parts: StreetKitPart[] = [
    { name: 'city-paving', geometry: kit.paving, collision: true },
    { name: 'city-street-kit', geometry: kit.solids, collision: true },
    { name: 'city-lamp-glow', geometry: kit.lamps, collision: false },
  ];
  return parts.filter(part => hasVertices(part.geometry));
}

/** 只在视觉层出现的静态图层：水面 / 岸线 / 人行道 / 低模车。**都不进碰撞**。 */
export type CityLayerName = 'city-water' | 'city-shore' | 'city-sidewalks' | 'city-cars';

export interface CityLayerPart {
  name: CityLayerName;
  geometry: THREE.BufferGeometry;
}

/**
 * 水面 + 岸线亮带（两个全局图层；瓦片模式只用这两个，人行道/车按片走）。
 *
 * 没有 `data.water` 就两层都不建（南山以外的街区可能没有海）。
 */
export function waterLayerParts(data: CityData): { name: 'city-water' | 'city-shore'; geometry: THREE.BufferGeometry }[] {
  const parts: { name: 'city-water' | 'city-shore'; geometry: THREE.BufferGeometry }[] = [];
  const push = (name: 'city-water' | 'city-shore', geometry: THREE.BufferGeometry): void => {
    if (hasVertices(geometry)) parts.push({ name, geometry });
    else geometry.dispose();
  };
  if (!data.water) return parts;
  const level = data.water.level ?? -0.1;
  push('city-water', waterGeometry(data.water.rings, level));
  push('city-shore', shoreGeometry(data.water.rings, level));
  return parts;
}

/**
 * 水面 / 岸线 / 人行道 / 车这些层都是纯视觉：不 bakeTrimesh、不加 collider。
 *
 * 为什么单独抽成纯函数：`mount()` 需要 DOM/WebGL，node 里跑不了；
 * 把"建哪些层、有没有顶点"放在这里，测试就能断言
 * 「water 存在且 collision=false」「空 water/空道路不建 mesh」而不用假的渲染器。
 */
export function cityLayerParts(data: CityData): CityLayerPart[] {
  const parts: CityLayerPart[] = [...waterLayerParts(data)];
  const push = (name: CityLayerName, geometry: THREE.BufferGeometry): void => {
    if (hasVertices(geometry)) parts.push({ name, geometry });
    else geometry.dispose();
  };
  push('city-sidewalks', sidewalkGeometry(data.roads));
  push('city-cars', carGeometry(data));
  return parts;
}

/** 壳体视觉层：半透明面板 + 白色肋条。**永不进碰撞**，整城只有一份（不随瓦片重建）。 */
export type ShellLayerName = 'city-shell-panels' | 'city-shell-ribs';

export interface ShellLayerPart {
  name: ShellLayerName;
  geometry: THREE.BufferGeometry;
  /** 这份几何属于哪个壳体（瓦片路径按它的平面中心决定 LOD0 才显示）。 */
  spec: CityShell;
}

/**
 * 数据声明了 `kind: 'shell'` 的地标 → 面板/肋条两层几何。
 *
 * 与 `cityLayerParts()` 分开：壳是**地标**（带参数），不是"有路/有水就建"的通用层；
 * 而且它必须能按壳体中心查瓦片 LOD（600m 外不加载壳），所以要把 spec 一起带出来。
 */
export function shellLayerParts(data: CityData): ShellLayerPart[] {
  const parts: ShellLayerPart[] = [];
  for (const spec of shellSpecs(data)) {
    const shell = shellGeometry(spec);
    const push = (name: ShellLayerName, geometry: THREE.BufferGeometry): void => {
      if (hasVertices(geometry)) parts.push({ name, geometry, spec });
      else geometry.dispose();
    };
    push('city-shell-panels', shell.panels);
    push('city-shell-ribs', shell.ribs);
  }
  return parts;
}

/**
 * 数据声明了 `kind: 'roofWave'` 的地标 → 大屋顶几何（市民中心「大鹏展翅」）。
 *
 * 与 `shellLayerParts()` 分开：壳是椭球上半壳，大屋顶是**沿长轴的两片拱**，
 * 几何完全不同，混在一起会让两边都长出 if 分支。
 */
export function roofWaveParts(data: CityData): { geometry: THREE.BufferGeometry; spec: CityRoofWave }[] {
  const parts: { geometry: THREE.BufferGeometry; spec: CityRoofWave }[] = [];
  const seen = new Set<string>();
  const declared = [...(data.landmark ? [data.landmark] : []), ...(data.landmarks ?? [])];
  for (const landmark of declared) {
    if (seen.has(landmark.id)) continue;
    seen.add(landmark.id);
    if (landmark.kind !== 'roofWave' || !landmark.roofWave) continue;
    const geometry = roofWaveGeometry(landmark.roofWave);
    if (hasVertices(geometry)) parts.push({ geometry, spec: landmark.roofWave });
    else geometry.dispose();
  }
  return parts;
}

/** 瓦片模式需要的索引与出生预取（由 `loadCity` 准备；mount 只是同步装配）。 */
export interface TiledCity {
  index: CityTileIndex;
  /** 出生 3×3 的 compact JSON 片（`loadCity` 已取回并校验）。 */
  preloaded: ReadonlyMap<string, CityTilePayload>;
}

/** `single` = 一次性整城（旧路径/回退）；`tiles` = 1km 瓦片流式。 */
export type CitySceneMode = 'single' | 'tiles';

/** T-065：办公拼楼器（同上，single JSON 路径）。 */
const officeKitBuilder: KitBuilder<OfficeKitStats> = {
  category: 'office',
  label: 'office-kit',
  assetFallback: '保留原办公体块',
  meshPrefix: 'city-office-kit-',
  coreMeshName: 'city-office-cores',
  castShadow: () => false,
  layout: (data, registry) => officeKitLayout(data, registry),
  coreGeometry: officeKitCoreGeometry,
  collisionGeometry: officeKitCollisionGeometry,
};

/** T-064：住宅拼楼器（只有 single JSON 路径用；瓦片路径留给后续任务）。 */
const residentialKitBuilder: KitBuilder<ResidentialKitStats> = {
  category: 'residential',
  label: 'residential-kit',
  assetFallback: '保留原住宅体块',
  meshPrefix: 'city-residential-kit-',
  coreMeshName: 'city-residential-cores',
  castShadow: () => false,
  layout: (data, registry) => residentialKitLayout(data, registry),
  coreGeometry: residentialKitCoreGeometry,
  collisionGeometry: residentialKitCollisionGeometry,
};

/** T-090：一条已解析的地标配方 + 它在当前街区里的锚点与摆放表。 */
interface LandmarkPlan {
  recipe: LandmarkRecipe;
  anchor: LandmarkAnchor;
  layout: LandmarkLayout;
}

interface LandmarkMountStats {
  id: string;
  name: string;
  buildingId: string;
  height: number;
  placements: number;
  triangles: number;
  drawCalls: number;
}

/**
 * 读注册表里出现过的所有地标配方（路径约定 `landmark/<id>/`），只保留楼在本街区的那几条。
 * 配方坏掉/404 只警告，不阻断整城加载。
 */
/**
 * 2026-12-09 W-009：加载 zsml 整栋拼装配方。
 *
 * 配方路径约定：`assets/city/<scene>/zsml-recipe.json`（一场景一份，目前只有 zhongshan）。
 * 加载失败只 warn 不抛——楼退化成原体块，不影响其它资产。
 */
async function loadZsmlPlans(
  registry: KitRegistry,
  scene: string,
  fetchImpl: typeof fetch,
  baseURI: string,
): Promise<{ recipe: ZsmlRecipe; layout: ZsmlLayoutStats }[]> {
  const plans: { recipe: ZsmlRecipe; layout: ZsmlLayoutStats }[] = [];
  try {
    const url = new URL(`assets/city/${scene}/zsml-recipe.json`, baseURI).href;
    const response = await fetchImpl(url);
    if (!response.ok) return plans;
    const recipe = parseZsmlRecipe(await response.json());
    plans.push({ recipe, layout: zsmlLayout(recipe, registry) });
  } catch (error) {
    console.warn('[zsml] 配方无效或加载失败', scene, error);
  }
  return plans;
}

async function loadLandmarkPlans(
  registry: KitRegistry,
  data: CityData,
  fetchImpl: typeof fetch,
  baseURI: string,
): Promise<LandmarkPlan[]> {
  const plans: LandmarkPlan[] = [];
  for (const id of landmarkRecipeIds(registry)) {
    try {
      const response = await fetchImpl(new URL(`assets/city/kit/landmark/${id}/recipe.json`, baseURI).href);
      if (!response.ok) continue;
      const recipe = parseLandmarkRecipe(await response.json());
      const anchor = landmarkAnchorFor(data, recipe);
      if (!anchor) continue;
      plans.push({ recipe, anchor, layout: landmarkLayout(recipe, registry, anchor) });
    } catch (error) {
      console.warn('[landmark] 配方无效或加载失败', id, error);
    }
  }
  return plans;
}

/**
 * W-022：瓦片路径的街道设施兜底。瓦片 `CityData` 的 `roads` 是空的（道路在每片 JSON），
 * 而索引里有 `street.placements`（tree/lamp/bench/sign）。这里只保留设施层认识的种类，
 * variant 固定 0（索引没有变体信息）。**不生成** bin/pole/hydrant —— 它们是沿线推导出来的，
 * 没有 roads 就没有可信位置（要补密度得走 W-022 方案 A：索引里直接带设施点位）。
 */
export function tileStreetPlacements(data: CityData): PropPlacement[] {
  const list = data.street?.placements ?? [];
  const out: PropPlacement[] = [];
  for (const placement of list) {
    if (!(INSTANCED_KINDS as readonly string[]).includes(placement.kind)) continue;
    out.push({
      kind: placement.kind as PropPlacement['kind'],
      x: placement.x,
      z: placement.z,
      yaw: placement.yaw ?? 0,
      variant: 0,
    });
  }
  return out;
}

/**
 * W-020：`?lod0=250` 覆盖 LOD0 半径。只用于排查/AB；不给普通玩家用。
 * 默认 null = 沿用 LOD0_DISTANCE(600m)。
 */
function lod0DistanceOverride(): number | undefined {
  if (typeof location === 'undefined') return undefined;
  const raw = new URLSearchParams(location.search).get('lod0');
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 80 && value <= 3000 ? value : undefined;
}

export class CityScene {
  readonly room: Room;
  readonly greetBenchPlan: GreetBenchPlan | null;
  readonly lightingPresets = CITY_LIGHTING;
  readonly group = new THREE.Group();
  readonly mode: CitySceneMode;

  /** 鸟瞰/自由飞行模式是否开启（main.ts 据此切换相机控制器）。 */
  get isOverview(): boolean {
    return this.overview;
  }
  private renderer: WorldRenderer | null = null;
  private physics: PhysicsWorld | null = null;
  private colliders: RAPIER_NS.Collider[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private panel: HTMLElement | null = null;
  private panelReopen: HTMLButtonElement | null = null;
  private panelTimer: number | null = null;
  /** 城市导航面板的销毁句柄（v3.3；`mountExplorerUi()` 返回）。 */
  private explorerDispose: (() => void) | null = null;
  /** 鸟瞰按钮（导航面板切飞行时同步文案）。 */
  private viewButton: HTMLButtonElement | null = null;
  private flyHint: HTMLElement | null = null;
  private overview = false;
  private environmentTarget: THREE.WebGLRenderTarget | null = null;
  private previousEnvironment: THREE.Texture | null = null;
  private environmentPreset = '';
  private reflectionMaterials: THREE.MeshStandardMaterial[] = [];
  /** 湿地面 / 玻璃菲涅尔的共享 uniform（`__materialFx` 可 A/B）。 */
  private materialFx = new MaterialFx();
  /** 作者化 kit 的 InstancedMesh（销毁时连同几何/材质一起释放）。 */
  private kitMeshes: THREE.InstancedMesh[] = [];
  /* ───── T-085 全城预算：塔楼/城中村按距离分配高模 / LOD 体块 ───── */
  private kitPlanner: KitBudgetPlanner | null = null;
  private kitAllocation: KitAllocation | null = null;
  private kitReplans = 0;
  /** 预算涉及的 kit（塔楼+城中村）与其每件组件的归属楼（重分配时只过滤、不重算布局）。 */
  private kitBudgetKits: { kit: PlannedKit<KitBuilderStats>; owners: (string | null)[] }[] = [];
  private kitBudgetSpawn: [number, number] = [0, 0];
  private kitBudgetUnitCount = 0;
  /** 重分配要单独释放的挂载物（共享 GLB 几何不在其中）。 */
  private kitDynamicMeshes: THREE.InstancedMesh[] = [];
  private kitDynamicCores: THREE.Mesh[] = [];
  private kitDynamicLod: THREE.Mesh | null = null;
  private kitDynamicColliders: unknown[] = [];
  /** LOD 体块：按楼缓存建筑形体，重分配时只 clone+merge。 */
  private kitMassingCache = new Map<string, THREE.BufferGeometry>();
  /** T-139 室内家具：进房时建、出房 / 整城销毁时 dispose（几何 / 材质归 kit 资产，不在这里释放）。 */
  private interiorFurniture: THREE.InstancedMesh[] = [];
  private crowd: CrowdLayer | null = null;
  /** T-044：桌面 + B 风格的塔楼组件统计；A 风格/瓦片路径保持 null。 */
  private towerKitStats: TowerKitStats | null = null;
  /** T-048：桌面 + B 风格的城中村组件统计；A 风格/瓦片路径保持 null。 */
  private villageKitStats: VillageKitStats | null = null;
  /** T-064：桌面 + B 风格的住宅组件统计；A 风格/瓦片路径保持 null。 */
  private residentialKitStats: ResidentialKitStats | null = null;
  /** T-065：桌面 + B 风格的办公组件统计；A 风格/瓦片路径保持 null。 */
  private officeKitStats: OfficeKitStats | null = null;
  /** T-090：单 JSON 路径的地标配方（当前只有 pafc；配方楼不在本街区的不进表）。 */
  landmarkPlans: LandmarkPlan[] = [];
  private landmarkStats: LandmarkMountStats[] = [];
  /**
   * 2026-12-09 W-009：zsml 整栋拼装配方（中山纪念图书馆）。
   * 与 `landmarkPlans` 分开：那套是塔楼型（裙楼+收分+塔冠），这套是板楼（等截面+悬挑）。
   */
  zsmlPlans: { recipe: ZsmlRecipe; layout: ZsmlLayoutStats }[] = [];
  private zsmlMeshes: THREE.InstancedMesh[] = [];
  /** 室内家具 LOD：进门时的观察点（世界坐标），实时切档时更新。 */
  private interiorLodViewer: [number, number, number] | null = null;
  /** 当前家具 LOD 档（-1 = 还没算过）。 */
  private interiorLodLevel = -1;
  /** 家具几何中心（世界坐标），实时切档按它算距离。 */
  private interiorFurnitureCenter: [number, number, number] | null = null;
  /** 上次换档时间（防抖）。 */
  private interiorLodLastSwap = 0;
  /** 立面材质（9 个或更少）：夜间亮窗逐帧调 `emissiveIntensity` 用。 */
  private facadeMaterials: THREE.MeshPhysicalMaterial[] = [];
  /** 瓦片模式的远景 LOD1 材质：夜里跟着窗灯一起亮一层暖色（`LOD1_NIGHT_GLOW`）。 */
  private lod1Material: THREE.MeshStandardMaterial | null = null;
  /** 水面 mesh：法线 offset 由 `update()` 按时间推进（纹理只生成一次）。 */
  private waterMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial> | null = null;
  private streamer: TileStreamer | null = null;
  private ground: DynamicGround | null = null;
  private debugRestore: (() => void) | null = null;
  /** 程序化壳体（春茧）：一个 group、两个 mesh（面板 + 肋条）；瓦片路径按 LOD0 显隐。 */
  private shellGroup: THREE.Group | null = null;
  /** 壳体所在的瓦片 id（瓦片路径）；空表 = 单 JSON 路径常显，或壳在 bounds 之外。 */
  private shellTileIds: string[] = [];
  /** 双塔连廊（腾讯滨海）：一个 mesh（全部连廊合并）；与壳体同一套 LOD 显隐规则。 */
  private bridgeMesh: THREE.Mesh | null = null;
  /** 连廊所跨的瓦片 id：任一端所在片不是 LOD0 就整组关掉（否则桥会悬在降级的盒子上）。 */
  private bridgeTileIds: string[] = [];
  /** 跨海大桥（`?scene=szbay`）：整城一份，不随瓦片重建。 */
  private seaBridgeMesh: THREE.Mesh | null = null;
  /** 桌面档才启用的 kit 层（街面/立面/屋顶）：移动档回退到旧预算。 */
  private kitsEnabled = true;
  /** Blender 导出的 kit 资产注册表（空表 = 还没有 GLB，程序化 kit 照旧）。 */
  kitRegistry: KitRegistry = { version: 1, modules: {} };
  /** GTA 式导航雷达（桌面档；宝安已有 CityHud 时不挂）。 */
  private nav: NavRadar | null = null;
  /** 游戏内手机（桌面档、有雷达地图时挂）；只在按键 V 时显示。 */
  private phone: PhoneUi | null = null;
  /** 开局引导（第一次进城市；手机设置里可重看）。 */
  private onboarding: Onboarding | null = null;
  /** 地面蓝色导航线（有航点时沿路线铺在玩家前方）。 */
  private groundRoute: GroundRoute | null = null;
  /** 设置/控制中心「地面导航线」开关。 */
  private routeEnabled = true;
  /** T-125：背景车流层（桌面档、有路才挂）；撞车由 main 每帧写入玩家车坐标。 */
  private traffic: TrafficLayer | null = null;
  private trafficPlayerCar: [number, number] | null = null;
  private trafficOverride: readonly (readonly [number, number])[] | null = null;

  /** T-125：main 每帧调；下车传 null。 */
  setTrafficPlayerCar(x: number | null, z?: number): void {
    this.trafficPlayerCar = x === null ? null : [x, z ?? 0];
  }
  /** 导航跟随条（顶部「前方 N 米右转 · 剩余 X 米」；子代理 B）。 */
  private follow: FollowBar | null = null;
  /** 美术方向 B（?style=b）：装配后按网格名换哑光统一配色；瓦片流式加载的新网格在 update 里补。 */
  private styleB: StyleB | null = null;
  private propLayer: PropLayer | null = null;
  private gdPropsController: GuangdongPropsController | null = null;
  private gdPropColliders: GdPropColliderRing | null = null;
  private greetBenchLayer: PropLayer | null = null;
  private markings: THREE.Mesh | null = null;
  private parked: ParkedLayer | null = null;
  private horizon: HorizonLayer | null = null;
  private fogBefore: THREE.Fog | THREE.FogExp2 | null = null;
  private styleBAt = 0;
  private heroX = 0;
  private heroZ = 0;
  private heroYaw = 0;
  /** Blender 导出的 GLB 资产（键 `moduleId#variant`）；为空时走程序化 kit。 */
  kitAssets: KitAssetMap = new Map();
  /* ───── 室内（v3.2 口袋房间）：只有 `data.interiors[]` 非空才有东西 ───── */
  private interiors: CityInterior[] = [];
  private portalMeshes: THREE.Mesh[] = [];
  private interiorState: 'outside' | 'entering' | 'inside' | 'exiting' = 'outside';
  private interiorIndex = -1;
  private interiorRoom: THREE.Mesh | null = null;
  private interiorGlow: THREE.Mesh | null = null;
  /** 进房前的相机 boom（房间小，6m 会顶到墙；退出时还原）。 */
  private exteriorBoom: number | null = null;
  /** 房间补光（本轮不用点光：Basic 材质 + 预烘明暗更稳更快，见 `interiorRoomMaterial()`）。 */
  private interiorLights: THREE.PointLight[] = [];
  private interiorRoomGeometry: THREE.BufferGeometry | null = null;
  private interiorCollider: RAPIER_NS.Collider | null = null;
  private transition: { phase: 'in' | 'out'; started: number; index: number } | null = null;
  private fadeEl: HTMLElement | null = null;
  private rapierRef: Rapier | null = null;
  /** 出口是否已"武装"：进房后必须先离开地垫一次（防止出生点与地垫重叠时立刻被送出）。 */
  private interiorExitArmed = false;
  /** 进入时"等角色刚体就绪"的起点（页面刚加载时 main.ts 的角色可能晚一两帧）。 */
  private pendingEnterSince: number | null = null;
  /** 最近一次成功传送的落点（室内相机按它找玩家胶囊；也进 `read().interior` 便于排查）。 */
  private lastTeleport: { ok: boolean; target: [number, number, number]; body: [number, number, number] | null } | null = null;
  /** 退出传送没成功时的重试队列（房间先不拆，避免玩家掉进虚空）。 */
  private pendingExit: { at: { x: number; y: number; z: number }; since: number } | null = null;
  /** 诊断：室内相机最后写入的位置 + 房间包围盒（判定"相机是否在房间里"）。 */
  private interiorCameraAt: [number, number, number] | null = null;
  private interiorBoard: [number, number, number, number, number, number] | null = null;
  /**
   * 退出后的"再进入锁"：出口落点就在门口 2m，仍在 `portal.radius`（数据给 6m）之内，
   * 不锁就会"出去→立刻又被吸进来"死循环（实测 state 卡在 entering、人还在房间里）。
   * 解除条件：走出所有门口半径 +1.5m。
   */
  private interiorLockout = false;
  /** 落锁时刻：退出传送后至少锁 500ms（见 updateInterior 的 lockout 分支）。 */
  private interiorLockoutAt = 0;
  /** 城市 HUD（只有 `HUD_SCENES` 里的街区有）；`loadCity` 挂上，mount/update/dispose 跟随场景。 */
  hud: CityHud | null = null;
  /** 地面 L2（沿街真实招牌 / 水牌 / 岭南牌坊，只有 `GROUND_L2_SCENES` 里的街区按需加载）。 */
  groundL2: GroundL2Data | null = null;
  /** 城市侧建筑/表皮隐藏状态（方案 A：零战斗耦合，供外部玩法或联机同步调用）。 */
  readonly destruction = new CityDestructionStore();
  private destructionUnsub: (() => void) | null = null;
  private readonly hudDirection = new THREE.Vector3();

  constructor(
    readonly data: CityData,
    private readonly surfaces?: SurfaceAssets,
    readonly sceneKey: CitySceneKey = 'futian',
    readonly tiled?: TiledCity,
    /** 外部贴图（Tripo 手工贴图）；缺哪个就回退到程序化材质，空对象是合法状态。 */
    private readonly pbr: PbrRegistry = {},
  ) {
    this.greetBenchPlan = sceneKey === 'futian'
      ? greetBench(data.spawn, data.roads, data.street.paving, data.buildings.map(b => b.rings))
      : null;
    this.mode = tiled ? 'tiles' : 'single';
    const half = Math.ceil(Math.max(...data.bounds.map(Math.abs)) / 100) * 100 + 20;
    // Kilometre-wide thin cuboids lose contact precision; small coplanar slabs keep feet grounded.
    const ground: Room['static'] = [];
    // 瓦片模式不铺整城地面：`DynamicGround` 维护跟随玩家的 5×5×128m 块（契约 §4）。
    // 单 JSON 回退保持旧行为（整城小块），既有测试与浏览器验收据此不动。
    if (!tiled) {
      for (let x = -half; x < half; x += 128) {
        for (let z = -half; z < half; z += 128) {
          const width = Math.min(128, half - x), depth = Math.min(128, half - z);
          ground.push({ type: 'box', pos: [x + width / 2, -0.1, z + depth / 2], size: [width, 0.2, depth], mat: 'floor' });
        }
      }
    }
    this.room = {
      name: data.name, spawn: [data.spawn], lights: [], props: [], seats: [],
      static: [
        ...ground,
        ...([-1, 1] as const).flatMap(sign => [
          { type: 'box' as const, pos: [sign * half, 0.7, 0] as [number, number, number], size: [0.4, 1.4, half * 2] as [number, number, number], mat: 'stair' },
          { type: 'box' as const, pos: [0, 0.7, sign * half] as [number, number, number], size: [half * 2, 1.4, 0.4] as [number, number, number], mat: 'stair' },
        ]),
      ],
    };
  }

  mount(renderer: WorldRenderer, physics: PhysicsWorld, rapier: Rapier): void {
    this.renderer = renderer;
    this.physics = physics;
    this.rapierRef = rapier;
    // 桌面档（RTX 30 系 / ≥8GB）才上 kit 三层；移动档保持原预算（perf-profile.ts）。
    this.kitsEnabled = renderer.tier.kind === 'desktop';
    this.hud?.mount();
    const surfaces = this.surfaces;
    if (!surfaces) throw new Error('街区PBR材质尚未准备好');
    for (const maps of Object.values(surfaces)) this.textures.push(maps.color, maps.normal, maps.arm);
    this.group.name = `${this.sceneKey}-city`;
    this.group.userData = { buildings: this.data.buildings.length, roads: this.data.roads.length };
    renderer.scene.add(this.group);
    const floor = renderer.scene.getObjectByName('room-floor') as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
    // 隐藏默认房间（地板/楼梯/墙）。
    //
    // 为什么（2026-12-08 实测）：`RoomVisual` 是"原房间"场景的几何，
    // 它的地板在 y=0 铺了 **106,840m**（约 107km）——比整个合并世界（434km）
    // 只小一个数量级。进城市/山地场景时它从不被隐藏，后果：
    // - 城市：被地面盖住，看不出来（所以这个 bug 一直没暴露）
    // - 山地：站在 858m 山顶往下看，这层 y=0 的 107km 灰板盖住整片山谷
    //   （实测截图"画面下半部一片均匀灰"就是它）
    //
    // 房间几何仍然保留（`rebuildRoomVisual()` 还要用），只是不参与渲染。
    //
    // **必须逐个 mesh 设 visible，不能只设 group.visible**（2026-12-08 实测）：
    // 设 `group.visible = false` 之后诊断仍读到 `room-floor.visible === true`——
    // `rebuildRoomVisual()` 会重建整个 RoomVisual（新 group、新 mesh），
    // 把 visible 重置回 true。逐个 mesh 设 + 记下名字，重建后再设一次。
    const hideRoomMeshes = (): void => {
      const roomVisual = renderer.scene.getObjectByName('room-visual');
      if (!roomVisual) return;
      roomVisual.visible = false;
      roomVisual.traverse(object => { object.visible = false; });
    };
    hideRoomMeshes();
    floor.material.color.setHex(0x949a95);
    const shadow = renderer.lights.sun.shadow.camera;
    shadow.left = shadow.bottom = -45;
    shadow.right = shadow.top = 45;
    shadow.far = 1800;
    shadow.updateProjectionMatrix();
    floor.material.map = null;
    floor.material.vertexColors = false;
    floor.material.needsUpdate = true;
    try {
      if (this.tiled) this.mountTiles(surfaces, physics, rapier);
      else this.mountSingle(surfaces, physics, rapier);
      this.mountGreetBench();
      // 反射探针（captureEnvironment）挪到 warmup()：它的第一次渲染会触发几乎全部材质的
      // 着色器编译（实测 3–6s 的长任务）。main.ts 在 mount 与 warmup 之间让出一帧，加载画面才刷得出来。
      this.mountInfoPanel();
      this.mountExplorerUi();
      this.mountNavRadar();
      (window as unknown as { __materialFx?: unknown }).__materialFx = {
        read: () => this.materialFx.state,
        set: (patch: { wet?: boolean; glass?: boolean; signs?: boolean; grid?: boolean }) => this.materialFx.set(patch),
      };
      this.attachTileDebug();
      if (typeof window !== 'undefined') {
        (window as unknown as { __towerKitDebug?: { read(): TowerKitStats | null } }).__towerKitDebug = {
          read: () => this.towerKitStats,
        };
        (window as unknown as { __villageKitDebug?: { read(): VillageKitStats | null } }).__villageKitDebug = {
          read: () => this.villageKitStats,
        };
        (window as unknown as { __residentialKitDebug?: { read(): ResidentialKitStats | null } }).__residentialKitDebug = {
          read: () => this.residentialKitStats,
        };
        (window as unknown as { __officeKitDebug?: { read(): OfficeKitStats | null } }).__officeKitDebug = {
          read: () => this.officeKitStats,
        };
        (window as unknown as { __landmarkDebug?: { read(): LandmarkMountStats[] } }).__landmarkDebug = {
          read: () => this.landmarkStats,
        };
      }
      // mount 发生在 `setLightingImmediate(?time=night)` 之后：进来就按当前预设点亮窗户，
      // 不能等第一帧 update（首帧会闪一下黑楼）。
      this.applyWindowEmissive();
      if (typeof location !== 'undefined' && styleFromUrl(location.search) === 'b') this.mountStyleB();
      this.destructionUnsub?.();
      this.destructionUnsub = this.destruction.onChange(() => this.syncDestructionState());
      this.syncDestructionState();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private mountGreetBench(): void {
    const plan = this.greetBenchPlan;
    if (!plan) return;
    this.room.seats.push(...plan.seats);
    this.greetBenchLayer = buildPropLayer([plan.placement], { assets: this.kitAssets, registry: this.kitRegistry });
    if (this.greetBenchLayer.group.children.length > 0) this.group.add(this.greetBenchLayer.group);
  }

  private mountStyleB(): void {
    const style = new StyleB((material, slot) => {
      if (slot === 'buildings' && (material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
        this.materialFx.facadeGrid(material);
      }
    });
    style.apply(this.group);
    this.styleB = style;
    // 玻璃噪点与湿地面是材质线的 shader：用它们已有的开关关掉，不改它们的代码。
    (window as unknown as { __materialFx?: { set(p: Record<string, boolean>): unknown } }).__materialFx?.set({ wet: false, glass: false, grid: true });
    (window as unknown as { __styleDebug?: unknown }).__styleDebug = {
      read: () => style.state,
      off: () => style.restore(),
      on: () => style.apply(this.group),
    };
    this.mountStreetLayers();
    // W-024：临街面板件（cs_arcade/shutter/awning/shop_sign/upper_window）。
    // 以前 `streetKitPlacements()` 没有任何调用方 —— 这些件贴了图也没人挂。
    this.mountAuthoredStreetKit();
    // W-026：civic 立面块（crt_facade_block 法院 / pol_facade_block 警察局）。
    // 同样以前没有调用方；这里只做可见层（不排除原程序化立面，允许轻微重叠）。
    this.mountAuthoredCivicFacade();
  }

  /**
   * W-024：把临街面板件按 `streetKitPlacements()` 挂成 InstancedMesh。
   *
   * 只做**可见层**（不做碰撞/核心墙）：核心墙 `streetKitCoreGeometry()` 留到下一批，
   * 因为要接现有 streetfront 的遮挡关系。当前目的是让贴图件在游戏里真的出现。
   */
  private mountAuthoredStreetKit(): void {
    if (!this.kitsEnabled) return;
    const placements = streetKitPlacements(this.data, this.kitRegistry);
    if (!placements.length) return;
    const groups = new Map<string, THREE.Matrix4[]>();
    for (const placement of placements) {
      const key = kitAssetKey(placement.moduleId, placement.variant);
      const asset = this.kitAssets.get(key);
      if (!asset) continue;
      const list = groups.get(key);
      if (list) list.push(placement.matrix);
      else groups.set(key, [placement.matrix]);
    }
    const meshes: THREE.InstancedMesh[] = [];
    for (const [key, matrices] of groups) {
      const asset = this.kitAssets.get(key);
      if (!asset) continue;
      const material = asset.materials.length > 1 ? asset.materials : asset.material;
      const mesh = new THREE.InstancedMesh(asset.geometry, material, matrices.length);
      mesh.name = `city-street-panels-${key}`;
      matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      meshes.push(mesh);
    }
    const stats = streetKitStats(this.data, this.kitRegistry);
    (window as unknown as { __streetKitDebug?: unknown }).__streetKitDebug = {
      read: () => ({ ...stats, meshes: meshes.map(mesh => ({ name: mesh.name, count: mesh.count })) }),
    };
  }

  /**
   * W-026：civic 立面块（crt_facade_block / pol_facade_block）的可见层挂载。
   *
   * 只做**可见层**：把 kit 立面块贴在命中「法院/警察局」的 civic 楼外环最长边上，
   * 不排除原程序化立面（允许轻微重叠），不做核心墙/碰撞（那是方案 A 的活）。
   * 每场景 ≤20 栋 / ≤200 mesh，由 `civicFacadeLayout()` 内部封顶。
   *
   * 生命周期：mesh 进 `this.group`，随场景销毁（几何/材质是场景级共享资产 `kitAssets`）。
   * 单 JSON 路径整城挂一次；瓦片路径见 `TileStreamer.buildTileCivicFacade()`。
   */
  private mountAuthoredCivicFacade(): void {
    if (!this.kitsEnabled) return;
    const layout = civicFacadeLayout(this.data, this.kitRegistry);
    const placements = layout.placements;
    if (!placements.length) return;
    const groups = new Map<string, THREE.Matrix4[]>();
    for (const placement of placements) {
      const key = kitAssetKey(placement.moduleId, placement.variant);
      const asset = this.kitAssets.get(key);
      if (!asset) continue;
      const list = groups.get(key);
      if (list) list.push(placement.matrix);
      else groups.set(key, [placement.matrix]);
    }
    const meshes: THREE.InstancedMesh[] = [];
    for (const [key, matrices] of groups) {
      const asset = this.kitAssets.get(key);
      if (!asset) continue;
      const material = asset.materials.length > 1 ? asset.materials : asset.material;
      const mesh = new THREE.InstancedMesh(asset.geometry, material, matrices.length);
      mesh.name = `city-civic-facade-${key}`;
      matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      meshes.push(mesh);
    }
    (window as unknown as { __civicFacadeDebug?: unknown }).__civicFacadeDebug = {
      read: () => ({ ...layout.stats, meshes: meshes.map(mesh => ({ name: mesh.name, count: mesh.count })) }),
    };
  }

  /**
   * B 风格街道样板：设施（T-016）+ 标线（T-017）+ 路边停车（T-023）。
   * 摆放只算一次（福田约 1.3s 纯计算），三层共用；固定 seed，截图/验收才对得上。
   * 挂在 style.apply 之后：组名 props / city-road-markings / city-parked 都不在 bSlot 里，不会被换材质。
   */
  private mountStreetLayers(): void {
    if (this.renderer?.tier.kind !== 'desktop') return;
    // 2026-12-11 W-022：瓦片路径的 CityData 没有 roads（道路在每片 JSON），以前这里直接 return，
    // 街道设施/标线/停车/车流整层都不挂。没有 roads 时用 `index.street.placements` 兜底
    // （点位稀疏，但比"一张长椅都没有"强）；有 roads 时行为逐字节不变。
    const hasRoads = this.data.roads.length > 0;
    const placements = hasRoads
      ? placeStreetProps({
        roads: this.data.roads, buildings: this.data.buildings,
        greens: this.data.greens, landmark: this.data.landmark, landmarks: this.data.landmarks,
      }, undefined, 1)
      : tileStreetPlacements(this.data);
    // 长椅 → 座位（T-043，每张 2 个）：PlayerController 和交互探针持有同一个 room.seats 数组引用，push 即生效。
    this.room.seats.push(...seatsFromBenches(placements, {
      pavingHeight: this.data.street.pavingHeight,
      blocked: (x, z) => onDrivewayOf([x, z], this.data.roads),
    }));
    (window as unknown as { __seatsDebug?: unknown }).__seatsDebug = { read: () => this.room.seats };
    this.propLayer = buildPropLayer(placements, { assets: this.kitAssets, registry: this.kitRegistry });
    if (this.propLayer.group.children.length === 0) {
      // T-034：GLB 缺失时整层不挂（具体缺哪个模块由 props/instances.ts console.warn）。
      console.warn('[city] 街道设施 kit 层为空，本层不挂');
    } else {
      this.group.add(this.propLayer.group);
    }
    const layer = this.propLayer;
    (window as unknown as { __propsDebug?: unknown }).__propsDebug = {
      read: () => ({ counts: layer.counts, triangles: layer.triangles, drawCalls: layer.drawCalls }),
      sample: (n: number) => layer.sample(n),
    };
    if (hasRoads) {
      const marks = roadMarkings(this.data);
      const markMaterial = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      this.markings = new THREE.Mesh(marks.geometry, markMaterial);
      this.markings.name = 'city-road-markings';
      this.geometries.push(marks.geometry);
      this.materials.push(markMaterial);
      this.group.add(this.markings);
      (window as unknown as { __markingsDebug?: unknown }).__markingsDebug = {
        read: () => ({ counts: marks.counts, triangles: marks.triangles }),
      };
    }
    // 街上行人（T-124）：一个 InstancedMesh、无物理，不挡玩家也不推车。
    const crowdWorld = prepareCrowdWorld(this.data);
    const crowd = buildCrowdLayer(crowdWorld, planCrowd(crowdWorld));
    this.crowd = crowd;
    this.group.add(crowd.mesh);
    (window as unknown as { __crowdDebug?: unknown }).__crowdDebug = {
      read: () => ({ ...crowd.stats, instances: crowd.mesh.count }),
      near: (x: number, z: number, r: number) => {
        let count = 0;
        for (let index = 0; index < crowd.stats.persons; index++) {
          const at = crowd.positionOf(index);
          if (at && Math.hypot(at[0] - x, at[2] - z) <= r) count++;
        }
        return count;
      },
      setVisible: (on: boolean) => { crowd.mesh.visible = on; },
    };
    if (hasRoads) {
      void this.mountParked(placements);
      void this.mountTraffic();
    }
  }

  /**
   * T-125 背景车流：模型复用 `assets/vehicles/parked-*.glb`（缺了退回可驾驶车模型），
   * 只在桌面档挂；加载失败只警告，不影响世界。
   */
  private async mountTraffic(): Promise<void> {
    if (this.renderer?.tier.kind !== 'desktop' || !this.data.roads.length) return;
    try {
      const trafficWorld = prepareTrafficWorld(this.data);
      const trafficPlan = planTraffic(trafficWorld);
      const base = new URL('assets/vehicles/', document.baseURI);
      const loader = new GLTFLoader();
      const models: Partial<Record<'sedan' | 'taxi' | 'van', { geometry: THREE.BufferGeometry; material: THREE.Material }>> = {};
      for (const kind of TRAFFIC_KINDS) {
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
      const traffic = buildTrafficLayer(trafficWorld, trafficPlan, models);
      this.traffic = traffic;
      for (const mesh of traffic.meshes) this.group.add(mesh);
      (window as unknown as { __trafficDebug?: unknown }).__trafficDebug = {
        read: () => ({ ...traffic.stats, meshCount: traffic.meshes.length }),
        near: (x: number, z: number, r: number) => traffic.near(x, z, r),
        readCar: (index: number) => traffic.readCar(index),
        setPlayerCars: (cars: readonly (readonly [number, number])[] | null) => { this.trafficOverride = cars; },
        setVisible: (on: boolean) => { for (const mesh of traffic.meshes) mesh.visible = on; },
        stats: () => ({ cars: trafficPlan.cars.length, meshes: traffic.meshes.length }),
      };
    } catch (error) {
      console.warn('[traffic] 车流挂载失败，跳过', error);
    }
  }

  private async mountParked(placements: readonly PropPlacement[]): Promise<void> {
    try {
      const base = new URL('assets/vehicles/', document.baseURI);
      const loader = new GLTFLoader();
      // 静态停车用低面数 LOD（单辆 ≤272 三角）；LOD 缺失时退回可驾驶车的完整模型。
      const load = async (file: string) => (await loader.loadAsync(new URL(file, base).href)).scene;
      const entries = await Promise.all((['sedan', 'taxi', 'van'] as const).map(async kind =>
        [kind, await load(`parked-${kind}.glb`).catch(() => load(`${kind}.glb`))] as const));
      if (!this.styleB) return;
      // T-108：registry 的 parkedModels 声明了第二批（公交/第二款私家车）；加载得到就一起进停车层，
      // 缺文件只跳过该车型。比例用显式 mix：sedan2 10%，公交 0（等 T-122 站台筛选）。
      const extras: { kind: ParkedKind; file: string }[] = [];
      try {
        const registry = await fetch(new URL('registry.json', base).href).then(response => (response.ok ? response.json() : null));
        const parkedModels = (registry as { parkedModels?: Record<string, { file?: unknown }> } | null)?.parkedModels;
        for (const kind of ['bus', 'sedan2'] as const) {
          const file = parkedModels?.[kind]?.file;
          if (typeof file === 'string' && file.length > 0) extras.push({ kind, file });
        }
      } catch { /* registry 缺失：只跑第一批车 */ }
      const extraEntries = await Promise.all(extras.map(async extra =>
        [extra.kind, await load(extra.file).catch(() => null)] as const));
      const allEntries = [...entries, ...extraEntries.filter(([, model]) => model !== null)] as unknown as
        [ParkedKind, THREE.Object3D][];
      const models = Object.fromEntries(allEntries) as Partial<Record<ParkedKind, THREE.Object3D>>;
      const layer = buildParkedLayer(placements, models, {
        seed: 1,
        mix: { sedan: 0.6, taxi: 0.2, van: 0.1, sedan2: 0.1, bus: 0 },
      });
      for (const [, model] of allEntries) {
        model.traverse(object => { const mesh = object as THREE.Mesh; if (mesh.isMesh) mesh.geometry.dispose(); });
      }
      this.parked = layer;
      this.group.add(layer.group);
      (window as unknown as { __parkedDebug?: unknown }).__parkedDebug = {
        read: () => ({ counts: layer.counts, triangles: layer.triangles, drawCalls: layer.drawCalls }),
      };
    } catch (error) {
      console.warn('[parked] 跳过路边停车层：', error);
    }
  }

  /**
   * 视觉层挂载：几何/材质进同一本销毁台账，**不 bakeTrimesh**。
   *
   * 只在视觉层使用（水面/岸线/远山/屋顶/车）：这些几何一旦进了 `colliderArrays()`，
   * 玩家就会撞到"楼顶的女儿墙""山脚"，而它们本来只是远景。
   */
  private addVisualLayer(name: string, geometry: THREE.BufferGeometry, material: THREE.Material,
    castShadow = false, receiveShadow = false): THREE.Mesh {
    this.geometries.push(geometry);
    this.materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    this.group.add(mesh);
    return mesh;
  }

  /**
   * 作者化店面（GLB）：registry 里出现 `shopfront_a` 且资产已挂载时，用 InstancedMesh 摆放。
   *
   * 几何单位是**米**、正面 -Z、原点在底面中心（`export_kit.py` 约定）；这里只做
   * 「按开间宽度拉宽 X 轴 + 绕 Y 转到外法线」，不再改模块本身。
   * 返回 false（没模块/没资产/太大）时调用方继续走程序化合并 mesh。
   */
  /**
   * T-085：按当前 `kitAllocation` 挂塔楼/城中村的高模组件 + LOD 体块 + 碰撞。
   *
   * 高模：组件实例 + builder 内芯；LOD：整栋 `buildingGeometry` 合并成一个 mesh（远处仍是一栋楼，
   * 不是 0.72 内芯的"小盒子"）。碰撞都进 `kitDynamicColliders`，重分配前先移除。
   * 住宅/办公不在这里（它们不参与预算，保持 T-064/T-065 的挂法）。
   */
  private mountBudgetKits(
    rapier: Rapier,
    physics: PhysicsWorld,
  ): void {
    this.releaseBudgetKits();
    const allocation = this.kitAllocation;
    if (!allocation || !this.kitBudgetKits.length) return;
    const hidden = this.destruction.hiddenBuildings();
    const high = new Set([...allocation.high].filter(id => !hidden.has(id)));
    const lod = [...allocation.lod].filter(id => !hidden.has(id));
    const dynamicKits: PlannedKit<KitBuilderStats>[] = [];
    for (const { kit, owners } of this.kitBudgetKits) {
      if (!kit.layout) continue;
      const highIds = new Set([...kit.ids].filter(id => high.has(id)));
      if (!highIds.size) continue;
      const placements = kit.layout.placements.filter((_, index) => {
        const owner = owners[index];
        return owner !== null && owner !== undefined && high.has(owner);
      });
      dynamicKits.push({
        builder: kit.builder,
        stats: kit.stats,
        ids: highIds,
        layout: { ...kit.layout, placements },
      });
    }
    mountKitVisuals(dynamicKits, {
      data: this.data,
      assets: this.kitAssets,
      addCore: (name, geometry) => {
        if (!hasVertices(geometry)) { geometry.dispose(); return; }
        const mesh = this.addVisualLayer(name, geometry, roofMaterial(), false, true);
        this.kitDynamicCores.push(mesh);
      },
      addInstance: (mesh, asset) => {
        this.group.add(mesh);
        this.kitMeshes.push(mesh);
        this.kitDynamicMeshes.push(mesh);
        this.geometries.push(asset.geometry);
      },
      pushMaterials: materials => { for (const material of materials) this.materials.push(material); },
    });
    // 碰撞：高模用组件外皮（与 T-084 同口径）。
    bakeKitCollisions(dynamicKits, {
      data: this.data,
      bake: geometry => {
        if (hasVertices(geometry)) {
          const arrays = colliderArrays(geometry);
          this.kitDynamicColliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
        }
        geometry.dispose();
      },
    });
    // LOD + 体块：>800m 或预算外的楼在立面排除表里（和 T-084 一样），不给体块就会变成洞。
    // 两者都用整栋 buildingGeometry 合并（远处看仍是一栋楼），高模才贴组件。
    const massingIds = new Set<string>(lod);
    for (const entry of this.kitBudgetKits) {
      for (const id of entry.kit.ids) if (!high.has(id) && !hidden.has(id)) massingIds.add(id);
    }
    // 安全网：planner 的 high 里若有不在任何 kit.ids 的 id（挂不上组件），也必须补体块，避免留洞。
    const allKitIds = new Set<string>(this.kitBudgetKits.flatMap(entry => [...entry.kit.ids]));
    for (const id of high) if (!allKitIds.has(id) && !hidden.has(id)) massingIds.add(id);
    const lodGeometries: THREE.BufferGeometry[] = [];
    for (const id of massingIds) {
      const building = this.data.buildings.find(item => item.id === id);
      if (!building) continue;
      const cached = this.kitMassingCache.get(id);
      if (cached) {
        lodGeometries.push(cached.clone());
        continue;
      }
      const geometry = buildingGeometry(building, landmarkProfiles(this.data).get(id));
      if (!hasVertices(geometry)) { geometry.dispose(); continue; }
      this.kitMassingCache.set(id, geometry.clone());
      lodGeometries.push(geometry);
    }
    if (lodGeometries.length) {
      const merged = mergeGeometries(lodGeometries, false);
      for (const geometry of lodGeometries) geometry.dispose();
      if (merged && hasVertices(merged)) {
        const mesh = this.addVisualLayer('city-kit-lod', merged, roofMaterial(), false, true);
        this.kitDynamicLod = mesh;
        const arrays = colliderArrays(merged);
        this.kitDynamicColliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
      } else {
        merged?.dispose();
      }
    }
    // 注意：**不要**把 towerKitStats/villageKitStats 覆盖成"高模档"数字——那两个统计是全量规划口径
    // （verify-tower-kit / verify-village-kit 与"改前对照页"都读它）；预算档位只走 __kitBudgetDebug。
    this.installKitBudgetDebug();
  }

  /** 释放上一次分配挂的高模实例/内芯/LOD 体块/碰撞（共享 GLB 几何不动）。 */
  private releaseBudgetKits(): void {
    for (const mesh of this.kitDynamicMeshes) mesh.removeFromParent();
    this.kitDynamicMeshes = [];
    for (const mesh of this.kitDynamicCores) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    this.kitDynamicCores = [];
    if (this.kitDynamicLod) {
      this.kitDynamicLod.removeFromParent();
      this.kitDynamicLod.geometry.dispose();
      this.kitDynamicLod = null;
    }
    for (const collider of this.kitDynamicColliders) {
      (this.physics?.world as unknown as { removeCollider?: (collider: unknown, wakeUp: boolean) => void })
        ?.removeCollider?.(collider, false);
    }
    this.kitDynamicColliders = [];
  }

  /** 验收口：预算分配结果 + 已重分配次数（玩家移动 ≥150m 才会涨）。 */
  private installKitBudgetDebug(): void {
    const allocation = this.kitAllocation;
    (window as unknown as { __kitBudgetDebug?: unknown }).__kitBudgetDebug = {
      read: () => ({
        ready: Boolean(allocation),
        counts: allocation?.counts ?? { high: 0, lod: 0, body: 0 },
        triangles: allocation?.triangles ?? 0,
        drawCalls: allocation?.drawCalls ?? 0,
        player: allocation?.player ?? null,
        replans: this.kitReplans,
        lodMesh: Boolean(this.kitDynamicLod),
        highMeshes: this.kitDynamicMeshes.length,
        units: this.kitBudgetUnitCount,
        massing: this.kitDynamicLod ? 'lod+body' : 'none',
        budget: { triangle: 5_000_000, drawCall: 600, replanDistance: 150 },
      }),
    };
  }

  /**
   * 2026-12-09 W-009：把 zsml 配方（中山纪念图书馆）挂成 InstancedMesh。
   *
   * 与 `mountLandmarks()` 同口径：**缺一件资产就整条回退**（原体块保留），
   * 避免"只拼出一半的楼"。每个模块一个 InstancedMesh（drawCall = 模块种类数）。
   */
  private mountZsmlBuildings(): void {
    this.zsmlMeshes = [];
    if (!this.zsmlPlans.length || !this.kitsEnabled) return;
    for (const plan of this.zsmlPlans) {
      const missing = zsmlRecipeViolations(plan.recipe, this.kitRegistry);
      if (missing.length) {
        console.warn(`[zsml] ${plan.recipe.id} 资产不完整，保留原体块`, missing);
        continue;
      }
      const groups = new Map<string, { geometry: THREE.BufferGeometry; material: THREE.Material; matrices: THREE.Matrix4[] }>();
      for (const placement of plan.layout.placements) {
        const key = kitAssetKey(placement.moduleId, placement.variant);
        const asset = this.kitAssets.get(key);
        if (!asset) continue;
        const entry = groups.get(key);
        if (entry) entry.matrices.push(placement.matrix);
        else groups.set(key, { geometry: asset.geometry, material: asset.material, matrices: [placement.matrix] });
      }
      for (const [key, { geometry, material, matrices }] of groups) {
        const mesh = new THREE.InstancedMesh(geometry, material, matrices.length);
        mesh.name = `city-zsml-${plan.recipe.id}-${key}`;
        matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.zsmlMeshes.push(mesh);
      }
    }
  }

  /** T-090：配方摆放挂成 InstancedMesh + 原体块内芯；缺一件资产就整条回退（原体块保留）。 */
  private mountLandmarks(): void {
    this.landmarkStats = [];
    if (!this.landmarkPlans.length || !this.kitsEnabled) return;
    const profiles = landmarkProfiles(this.data);
    for (const plan of this.landmarkPlans) {
      const complete = plan.layout.placements.every(placement =>
        this.kitAssets.has(kitAssetKey(placement.moduleId, placement.variant)));
      if (!complete) {
        console.warn(`[landmark] ${plan.recipe.id} 资产不完整，保留原体块`);
        continue;
      }
      const groups = new Map<string, { asset: NonNullable<ReturnType<KitAssetMap['get']>>; matrices: THREE.Matrix4[] }>();
      for (const placement of plan.layout.placements) {
        const key = kitAssetKey(placement.moduleId, placement.variant);
        const asset = this.kitAssets.get(key);
        if (!asset) continue;
        const entry = groups.get(key);
        if (entry) entry.matrices.push(placement.matrix);
        else groups.set(key, { asset, matrices: [placement.matrix] });
      }
      for (const [key, { asset, matrices }] of groups) {
        const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, matrices.length);
        mesh.name = `city-landmark-${plan.recipe.id}-${key}`;
        matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.kitMeshes.push(mesh);
        this.geometries.push(asset.geometry);
        if (!this.materials.includes(asset.material)) this.materials.push(asset.material);
      }
      const building = this.data.buildings.find(item => item.id === plan.recipe.buildingId);
      if (building) {
        const ring = building.rings[0] ?? [];
        const cx = ring.reduce((sum, point) => sum + point[0], 0) / Math.max(1, ring.length);
        const cz = ring.reduce((sum, point) => sum + point[1], 0) / Math.max(1, ring.length);
        const core = buildingGeometry(building, profiles.get(building.id));
        core.translate(-cx, 0, -cz);
        core.scale(0.96, 1, 0.96);
        core.translate(cx, 0, cz);
        if (hasVertices(core)) this.addVisualLayer(`city-landmark-${plan.recipe.id}-core`, core, roofMaterial(), false, true);
        else core.dispose();
      }
      const stats = plan.layout.stats;
      this.landmarkStats.push({
        id: plan.recipe.id,
        name: plan.recipe.name,
        buildingId: plan.recipe.buildingId,
        height: stats.height,
        placements: stats.placements,
        triangles: stats.triangles,
        drawCalls: stats.drawCalls,
      });
    }
  }

  private mountAuthoredShops(exclude?: ReadonlySet<string>): boolean {
    const module = this.kitRegistry.modules['shopfront_a'];
    if (!module || !this.kitAssets.size) return false;
    const geometries = new Map<string, THREE.BufferGeometry>();
    const materials = new Map<string, THREE.Material>();
    for (const [key, asset] of this.kitAssets) {
      // tw_ 由塔楼层自己管理材质；其它资产保持 T-034 原有 signs/销毁口径。
      if (key.startsWith('tw_#')) continue;
      geometries.set(key, asset.geometry);
      materials.set(key, asset.material);
    }
    const placements = streetfrontPlacements(this.data, undefined, exclude).map(placement => ({
      moduleId: 'shopfront_a',
      x: placement.x,
      y: placement.y,
      z: placement.z,
      // GLB 实测正面朝 +Z（Blender 5.2 导出器把深度轴当 up，见 build_kit_demo.py
      // 的 to_gltf 注释）；摆放表的 yaw 是按"正面 -Z"算的，这里补 π。
      yaw: placement.yaw + Math.PI,
      hash: placement.hash,
      scale: [placement.width / 4.2, 1, 1] as [number, number, number],
    }));
    const sets = buildKitInstances(geometries, { shopfront_a: module }, placements, materials);
    if (!sets.length) return false;
    for (const set of sets) {
      set.mesh.name = `city-streetfront-${set.moduleId}#${set.variant}`;
      set.mesh.receiveShadow = true;
      this.group.add(set.mesh);
      this.kitMeshes.push(set.mesh);
      this.geometries.push(set.mesh.geometry);
    }
    for (const material of new Set(materials.values())) this.materialFx.signs(material);
    for (const material of new Set(materials.values())) this.materials.push(material);
    return true;
  }

  /** T-139：把 `interior.furniture[]` 摆成口袋房间里的 InstancedMesh。不加碰撞（与临街件同口径）。 */
  private mountInteriorFurniture(interior: CityInterior): void {
    // LOD（2026-12-09）：以**进门落点**为观察点算距离档 —— 玩家进房就在那儿。
    // 阈值见 `lodLevelForDistance`（12/24m，按本房间实测 18–21m 定的）。
    const [sx, sy, sz] = roomWorldPoint(interior, roomSpawnPoint(interior), 0.9);
    this.mountInteriorFurnitureAt(interior, [sx, sy, sz]);
    this.interiorLodViewer = [sx, sy, sz];
    this.interiorLodLevel = -1;
  }

  /** 按指定观察点重建家具实例（LOD 切档时也走这里）。 */
  private mountInteriorFurnitureAt(
    interior: CityInterior,
    viewer: readonly [number, number, number],
  ): void {
    this.disposeInteriorFurniture();
    const placements = interiorFurniturePlacements(interior, viewer);
    // 壳体（地板/天花/幕墙）与家具同一套 kit 资产，但单独命名、单独预算（见 interior.ts）。
    const shellPlacements = interiorShellPlacements(interior);
    if ((!placements.length && !shellPlacements.length) || !this.kitAssets.size) return;
    const modules: Record<string, import('./kit-registry').KitModule> = {};
    for (const [id, module] of Object.entries(this.kitRegistry.modules)) {
      if (isInteriorFurniture(id)) modules[id] = module;
    }
    const geometries = new Map<string, THREE.BufferGeometry>();
    const materials = new Map<string, THREE.Material>();
    for (const [key, asset] of this.kitAssets) {
      if (!isInteriorFurniture(key)) continue;
      geometries.set(key, asset.geometry);
      materials.set(key, asset.material);
    }
    const known = placements.filter(placement => modules[placement.moduleId]);
    for (const set of buildKitInstances(geometries, modules, known, materials)) {
      set.mesh.name = `city-interior-furniture-${set.moduleId}#${set.variant}`;
      this.group.add(set.mesh);
      this.interiorFurniture.push(set.mesh);
    }
    // 壳体件：同一批资产/模块，名字换成 city-interior-shell-*，验收脚本按名字分开统计。
    const shellKnown = shellPlacements.filter(placement => modules[placement.moduleId]);
    for (const set of buildKitInstances(geometries, modules, shellKnown, materials)) {
      set.mesh.name = `city-interior-shell-${set.moduleId}#${set.variant}`;
      this.group.add(set.mesh);
      this.interiorFurniture.push(set.mesh);
    }
    // 家具几何中心（世界坐标）：实时 LOD 切档按它算距离。
    // 用摆放表的平均位置，不用 InstancedMesh 的 boundingSphere（后者含几何半径，偏大）。
    if (known.length) {
      let cx = 0; let cy = 0; let cz = 0;
      for (const placement of known) { cx += placement.x; cy += placement.y; cz += placement.z; }
      this.interiorFurnitureCenter = [cx / known.length, cy / known.length, cz / known.length];
    } else {
      this.interiorFurnitureCenter = null;
    }
  }

  /**
   * 实时 LOD 切档（2026-12-09）：玩家在房间里走动时，按到家具的平均距离换档。
   *
   * **为什么用"到家具中心"而不是"到每件家具"**：一个房间 62 件家具，逐件换档要拆成
   * 62 个 InstancedMesh 且每帧比距离；按房间整体档位只需一次判断、一次重建。
   * 房间里家具本来就聚在一起（实测 3m×0.4m 一块），整体切档视觉上等价。
   *
   * **防抖**：换档要重建 InstancedMesh（GPU buffer），玩家在阈值附近来回走会抖。
   * 所以只在档位真的变了才重建，且距上次重建至少 `INTERIOR_LOD_COOLDOWN_MS`。
   */
  private updateInteriorLod(heroPos: THREE.Vector3): void {
    if (!this.interiorFurniture.length || !this.interiorLodViewer) return;
    const center = this.interiorFurnitureCenter;
    if (!center) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.interiorLodLastSwap < INTERIOR_LOD_COOLDOWN_MS) return;
    const distance = Math.hypot(heroPos.x - center[0], heroPos.y - center[1], heroPos.z - center[2]);
    const level = lodLevelForDistance(distance);
    if (level === this.interiorLodLevel) return;
    const interior = this.interiors[this.interiorIndex];
    if (!interior) return;
    this.interiorLodLevel = level;
    this.interiorLodLastSwap = now;
    this.mountInteriorFurnitureAt(interior, [heroPos.x, heroPos.y, heroPos.z]);
  }

  private disposeInteriorFurniture(): void {
    for (const mesh of this.interiorFurniture) {
      mesh.removeFromParent();
      // InstancedMesh 的 instanceMatrix 是独立 GPU buffer，不 dispose 会泄漏。
      mesh.dispose();
    }
    this.interiorFurniture = [];
  }

  /** 作者化屋顶件（GLB）：五件各自一个模块，按 `roofKitPlacements()` 的摆放表实例化。 */
  private mountAuthoredRoof(data: CityData = this.data): boolean {
    if (!this.kitAssets.size) return false;
    const modules: Record<string, import('./kit-registry').KitModule> = {};
    for (const [id, module] of Object.entries(this.kitRegistry.modules)) {
      if (id.startsWith('roof_')) modules[id] = module;
    }
    if (!Object.keys(modules).length) return false;
    const geometries = new Map<string, THREE.BufferGeometry>();
    const materials = new Map<string, THREE.Material>();
    for (const [key, asset] of this.kitAssets) {
      if (!key.startsWith('roof_')) continue;
      geometries.set(key, asset.geometry);
      materials.set(key, asset.material);
    }
    const placements = roofKitPlacements(data).filter(placement => modules[placement.moduleId]);
    const sets = buildKitInstances(geometries, modules, placements, materials);
    if (!sets.length) return false;
    for (const set of sets) {
      set.mesh.name = `city-roof-kit-${set.moduleId}#${set.variant}`;
      set.mesh.receiveShadow = false;
      this.group.add(set.mesh);
      this.kitMeshes.push(set.mesh);
      this.geometries.push(set.mesh.geometry);
    }
    for (const material of new Set(materials.values())) this.materials.push(material);
    return true;
  }

  /**
   * GTA 式导航雷达（v3.4）：桌面档、且该场景没有 `CityHud`（宝安已有右上小地图）时挂载。
   *
   * 地图不阻塞启动：先 mount（空雷达），`assets/city/nav/<scene>.json` 到了再烘位图；
   * 瓦片场景的 index 没有 roads，所以必须走预烘文件，404 时才退回 `data.roads`。
   * 调试口 `__navDebug` 只读 + `setWaypoint`（验收脚本用），生产构建会被摇掉。
   */
  private mountNavRadar(): void {
    if (this.hud || typeof document === 'undefined' || this.renderer?.tier.kind !== 'desktop') return;
    const nav = new NavRadar(this.sceneKey);
    nav.mount();
    this.nav = nav;
    void nav.loadMap(() => (this.data.roads.length ? navMapFromData(this.data) : null)).then(() => {
      // 空地图（例如只有桥的 szbay）不占屏幕：挂载时先隐藏，拿到有效地图再显示。
      const map = nav.mapData;
      if (!map || navMapLength(map) < 3) {
        nav.dispose();
        if (this.nav === nav) this.nav = null;
        return;
      }
      // 雷达圆盘默认不显示（index.html 的 dev-ui 规则；?debug=1 才出现），但 NavRadar 仍是
      // 航点/路线/地图数据的唯一持有者——手机地图 App 通过它设航点。常驻显示改为 always，
      // 不再做情境淡入淡出（看不见的东西没必要算显隐）。
      nav.mode = 'always';
      this.mountPhone(nav);
      this.mountOnboarding();
      this.mountGroundRoute(nav);
    });
    const holder = window as unknown as { __navDebug?: unknown };
    holder.__navDebug = {
      read: () => nav.state,
      setWaypoint: (x: number, z: number, label?: string) => nav.setWaypoint(x, z, label),
      clear: () => nav.clearWaypoint(),
    };
  }

  /**
   * 地面导航线：航点/路线来自 NavRadar（与手机地图同一条），高度用物理射线贴地。
   * 不进碰撞、不投影，一个 draw call。
   */
  private mountGroundRoute(nav: NavRadar): void {
    if (this.groundRoute) return;
    const physics = this.physics;
    const route = new GroundRoute({
      route: () => {
        if (!this.routeEnabled) return null;
        const target = nav.state.waypoint;
        const points = nav.routePoints;
        return target && points && points.length > 1 ? { points, target } : null;
      },
      groundY: (x, z) => physics?.groundHeightAt(x, z, 80, 160)?.y ?? null,
      fallbackY: this.data.street?.pavingHeight ?? this.data.spawn[1],
    });
    this.group.add(route.mesh);
    this.groundRoute = route;
    (window as unknown as { __groundRouteDebug?: unknown }).__groundRouteDebug = { read: () => route.state };
    const follow = new FollowBar({
      player: () => ({ x: this.heroX, z: this.heroZ }),
      route: () => {
        if (!this.routeEnabled) return null;
        const target = nav.state.waypoint;
        const points = nav.routePoints;
        return target && points && points.length > 1 ? { points, target } : null;
      },
    });
    follow.mount();
    this.follow = follow;
    (window as unknown as { __followDebug?: unknown }).__followDebug = { read: () => follow.state };
  }

  private lastUpdateAt = 0;
  /** W-020：未经 clamp 的上一帧时间戳（frameDt 把 dt 夹到 0.1s，喂护栏会永远打不到 120ms）。 */
  private lastFrameTimeAt = 0;
  /** W-020：首次加载是否已稳定；稳定前冻结阴影（加载完解冻一次）。 */
  private initialLoadDone = false;
  /** W-020：帧计数打点（renderer.info.render.frame 增量，headless 下不被节流）。 */
  private lastRenderFrame = 0;
  private lastRenderLogAt = 0;
  /** 两次 update 之间的秒数（夹在 0–0.1，切后台回来不跳一大步）。 */
  private frameDt(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = this.lastUpdateAt ? (now - this.lastUpdateAt) / 1000 : 0;
    this.lastUpdateAt = now;
    return Math.min(0.1, Math.max(0, dt));
  }

  /** 开局引导：只在有手机的城市场景挂（引导的步骤都依赖手机）。`?onboarding=1` 强制从头显示。 */
  private mountOnboarding(): void {
    if (this.onboarding || !this.phone || typeof document === 'undefined') return;
    const onboarding = new Onboarding({ player: () => ({ x: this.heroX, z: this.heroZ }) });
    onboarding.mount(/[?&]onboarding=1(?:&|$)/.test(location.search));
    this.onboarding = onboarding;
    (window as unknown as { __onboardingDebug?: unknown }).__onboardingDebug = {
      read: () => onboarding.state,
      restart: () => onboarding.restart(),
      finish: () => onboarding.finish(),
    };
  }

  /**
   * 游戏内手机（v3.5）：桌面档、雷达地图有效时挂。按键 V 打开；地图/短信两个 App 先用，
   * 其它图标点击给"还在做"提示。手机与雷达共享同一个航点（`nav.setWaypoint`）。
   */
  /** T-133：送外卖接线在 main.ts，需要手机（DeliveryAppModel / 刷新 / 航点）的公开口。 */
  get phoneUi(): PhoneUi | null {
    return this.phone;
  }

  private mountPhone(nav: NavRadar): void {
    if (this.phone || typeof document === 'undefined') return;
    const phone = new PhoneUi({
      player: () => ({ x: this.heroX, z: this.heroZ, yaw: this.heroYaw }),
      waypoint: () => nav.state.waypoint,
      setWaypoint: (x, z, label) => nav.setWaypoint(x, z, label),
      clearWaypoint: () => nav.clearWaypoint(),
      applySettings: (values: HudSettings) => {
        const prompts = (window as unknown as { __prompts?: { enabled: boolean } }).__prompts;
        if (prompts) prompts.enabled = values.prompts !== 'off';
        this.routeEnabled = values.route !== 'off';
      },
      isNight: () => {
        const lighting = this.renderer?.getLightingState();
        const key = lighting?.target ?? lighting?.current;
        return key === 'night' || key === 'dusk';
      },
      setNight: (on: boolean) => { this.renderer?.setLighting(on ? 'night' : 'day'); },
    });
    phone.mount();
    const map = nav.mapData;
    if (map) phone.setMap(map);
    // T-074：手机收集册（数据同 collect 体块；坏数据/404 只跳过，不影响手机）。
    if (this.sceneKey === 'futian') {
      void fetch('assets/city/collect/futian.json')
        .then(response => (response.ok ? response.json() : null))
        .then((raw: { cards?: unknown } | null) => {
          const list = Array.isArray(raw?.cards) ? raw!.cards : [];
          phone.setCollect(list
            .filter((card: { id?: unknown; title?: unknown; text?: unknown }) =>
              typeof card?.id === 'string' && typeof card?.title === 'string' && typeof card?.text === 'string')
            .map((card: { id: string; title: string; text: string }) => ({ id: card.id, title: card.title, text: card.text })));
        })
        .catch(() => { /* 收集数据缺失不是手机故障 */ });
    }
    this.phone = phone;
    const holder = window as unknown as { __phoneDebug?: unknown };
    holder.__phoneDebug = {
      read: () => phone.state,
      open: () => phone.open(),
      close: () => phone.close(),
      view: (name: 'locked' | 'home' | 'map' | 'aio' | 'settings') => phone.showView(name),
      // 地图与设置都在手机里：旧的 __settingsDebug 语义并到这里（验收脚本用）。
      openApp: (app: 'map' | 'settings') => phone.open(app),
      setSetting: (key: 'prompts' | 'textSize', value: string) => phone.setSetting(key, value),
      banner: (title: string, text: string) => phone.debugBanner(title, text),
    };
  }

  /**
   * 首层带 + 入口（v3.1）：临街楼 0–4.5m 的底商/大堂段 + 4.2m 挑檐 + 门洞。
   *
   * 四条边界：
   * 1. **1 个 mesh / 1 个 draw call**：全城临街楼合并成一份几何（`groundBandGeometry`）；
   * 2. **不进 `facadeChunks()` 的 9 批**：首层要的是另一种材质（通透玻璃），塞进去会让桶变 12+；
   * 3. **单 JSON 路径也 bake 进碰撞**：这份几何与立面同一套 trimesh 规则，
   *    首层带外扩 0.12m 是"店面框"，玩家撞到的是它（没有看不见的墙）。
   *    瓦片路径为 250m 碰撞环的预算**不 bake**：12k 栋的首层带做成一个全局 trimesh
   *    会把内存顶上去，而立面墙就在它后面 12cm，玩家实际撞到的位置差不到一个胶囊半径；
   * 4. 材质必须显式绑反射图（玻璃），否则会变成一块深灰板。
   */
  private mountGroundBand(rapier?: Rapier, physics?: PhysicsWorld, exclude?: ReadonlySet<string>): void {
    const geometry = groundBandGeometry(this.data, undefined, exclude);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const material = groundBandMaterial();
    this.reflectionMaterials.push(material);
    const mesh = this.addVisualLayer('city-groundband', geometry, material);
    mesh.receiveShadow = true;
    // 碰撞：与立面同样走 `colliderArrays()` → `bakeTrimesh()`（同源）。
    if (rapier && physics) {
      const arrays = colliderArrays(geometry);
      this.colliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
    }
  }

  /**
   * 出界天际线远景层（赛格广场 / 深业上城 / 大疆天空之城 / 前海世茂）。
   *
   * 四条边界：
   * 1. **不碰撞、不 bake**：最近的也在 1.2km 外，玩家走不到；
   * 2. **不投影**（`castShadow=false`）：远景楼投阴影只会白烧 shadow map，还会把近景压暗；
   * 3. **一个 mesh / 一个 draw call**：4 栋合并，材质是顶点色 Basic + fog，与 `city-ridges` 同一套读法；
   * 4. **空数据不建**：`skylineGeometry()` 返回空几何时直接 dispose，不往场景里挂空 mesh。
   *
   * 坐标**允许越出 `data.bounds`**（最远约 +1700m）：它就该浮在雾里/山脊后，
   * 不是地面的一部分，所以也不参与 `DynamicGround`/瓦片。
   */
  private mountSkyline(): void {
    // 防重复挂载（W-037）：单 JSON 与瓦片路径互斥（mountSingle/mountTiles 二选一），
    // 但若将来有入口重复调用，这里兜底——远景层整城一份，多挂一块就是两块重叠的塔。
    if (this.group.getObjectByName('city-skyline')) return;
    const geometry = skylineGeometry(this.data);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const mesh = this.addVisualLayer('city-skyline', geometry, skylineMaterial(), false, false);
    // 远景层不投影也不接收阴影（Basic 材质本身不吃光，阴影贴图也不该为它开）。
    mesh.castShadow = false;
    mesh.receiveShadow = false;
  }

  /** 地面 L2（沿街 3D 发光店面 / 真实招牌 / 水牌 / 岭南牌坊与匾额 / 路口路名牌与门牌号 + 广东 Tripo 道具与碰撞环）：视觉层，纹理登记进 this.textures 台账。 */
  private mountGroundL2(rapier?: Rapier, physics?: PhysicsWorld): void {
    if (!this.groundL2) return;
    if (
      this.group.getObjectByName('city-l2-storefronts')
      || this.group.getObjectByName('city-l2-signs')
      || this.group.getObjectByName('city-l2-archways')
      || this.group.getObjectByName('city-l2-street-poles')
    ) return;
    const layers = groundL2Layers(this.groundL2, { enabled: this.kitsEnabled });
    if (layers.storefronts) {
      this.addVisualLayer('city-l2-storefronts', layers.storefronts.geometry, layers.storefronts.material, false, true);
    }
    if (layers.signs) {
      this.addVisualLayer('city-l2-signs', layers.signs.geometry, layers.signs.material);
      if (layers.signs.texture) this.textures.push(layers.signs.texture);
    }
    if (layers.archways) {
      this.addVisualLayer('city-l2-archways', layers.archways.geometry, layers.archways.material, false, true);
    }
    if (layers.plaques) {
      this.addVisualLayer('city-l2-archway-plaques', layers.plaques.geometry, layers.plaques.material);
      if (layers.plaques.texture) this.textures.push(layers.plaques.texture);
    }
    if (layers.streetPoles) {
      this.addVisualLayer('city-l2-street-poles', layers.streetPoles.geometry, layers.streetPoles.material, false, true);
    }
    if (layers.civicPlates) {
      this.addVisualLayer('city-l2-civic-plates', layers.civicPlates.geometry, layers.civicPlates.material);
      if (layers.civicPlates.texture) this.textures.push(layers.civicPlates.texture);
    }
    if (this.kitsEnabled && this.kitAssets.size > 0) {
      const gdPlacements = planGuangdongProps(this.groundL2);
      const lqPlacements = planLingnanQilouStreet(this.groundL2, gdPlacements);
      const propPlacements = [...gdPlacements, ...lqPlacements];
      const controller = createGuangdongPropsController(propPlacements, this.kitAssets);
      const [sx, , sz] = this.data.spawn;
      controller.setHiddenFilter(this.destruction.hiddenProps(), this.destruction.hiddenBuildings());
      controller.update(sx, sz, true);
      for (const mesh of controller.meshes) {
        if (this.group.getObjectByName(mesh.name)) {
          mesh.dispose();
          continue;
        }
        this.group.add(mesh);
        this.kitMeshes.push(mesh);
        this.geometries.push(mesh.geometry);
        const matList = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of matList) this.materials.push(mat);
      }
      for (const tex of controller.textures) this.textures.push(tex);
      this.gdPropsController = controller;
      if (propPlacements.length > 0 && rapier && physics) {
        this.gdPropColliders?.dispose();
        this.gdPropColliders = new GdPropColliderRing(propPlacements, rapier, physics.world);
        this.gdPropColliders.setHiddenFilter(this.destruction.hiddenProps(), this.destruction.hiddenBuildings());
        this.gdPropColliders.update(sx, sz, true);
      }
      if (typeof window !== 'undefined') {
        (window as unknown as { __gdPropsDebug?: unknown }).__gdPropsDebug = () => {
          const base = this.gdPropsController?.debugState();
          return base ? { ...base, colliders: this.gdPropColliders?.stats() ?? null } : null;
        };
      }
    }
  }

  /**
   * 程序化壳体（春茧）：面板 + 肋条两个 mesh，挂在 `city-shell` 组里。
   *
   * 三条边界（和屋顶细节同一套纪律）：
   * 1. **不碰撞、不 bake**：壳是识别型视觉层，玩家能走进壳里（本版没有室内）；
   * 2. **不投影**：半透明膜投阴影会把壳内压成黑箱，白色肋条也会被自己的影吃掉；
   * 3. 几何/材质进同一本销毁台账（`dispose()` 逐项释放），不额外建纹理。
   *
   * 面板 `renderOrder=2`：透明物件在最后画，避免先画膜再画壳内的楼导致排序错。
   */
  private mountShell(parts: readonly ShellLayerPart[]): void {
    if (!parts.length) return;
    const group = new THREE.Group();
    group.name = 'city-shell';
    for (const part of parts) {
      const material = part.name === 'city-shell-panels' ? shellPanelMaterial(this.pbr) : shellRibMaterial();
      this.geometries.push(part.geometry);
      this.materials.push(material);
      const mesh = new THREE.Mesh(part.geometry, material);
      mesh.name = part.name;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      if (part.name === 'city-shell-panels') mesh.renderOrder = 2;
      group.add(mesh);
    }
    this.group.add(group);
    this.shellGroup = group;
  }

  /**
   * 瓦片路径的壳体显隐：**只在壳体所在瓦片是 LOD0 时显示**。
   *
   * 为什么按瓦片而不是按距离：两馆的方盒在 LOD1 里照旧画（那时不加载壳），
   * 而它们在 LOD0 被壳替代（`shellCoveredBuildingIds`）。如果按"玩家到壳心距离"
   * 判断，会出现"壳内体量与壳同时消失"的一帧——按瓦片 LOD 判断与两者严格同源。
   */
  private applyShellVisibility(): void {
    if (!this.shellGroup) return;
    if (!this.streamer || !this.shellTileIds.length) {
      this.shellGroup.visible = true;
      return;
    }
    this.shellGroup.visible = this.shellTileIds.every(id => this.streamer!.lodOf(id) === 'lod0');
  }

  /**
   * 跨海大桥（`?scene=szbay`）：桥面 + 桥墩 + 双塔 + 斜拉索合成**一个 mesh**。
   *
   * 三条边界：不碰撞（桥面离水面 12m，本版没有上桥交互，bake 成碰撞体只会立一堵隐形墙）、
   * 不投影（3km 长的桥投下的影会把整片海压黑）、不随瓦片重建（整城一份）。
   */
  /**
   * 大屋顶（市民中心）的挂载：全部屋顶合并成**一个 mesh、一个材质**。
   *
   * 三条边界与壳体/连廊一致：不碰撞、不 bake、不投影（60m 高的曲面屋顶投下的影
   * 会把整个市民广场压黑，而它本身只是识别型视觉层）。
   */
  private mountRoofWaves(parts: readonly { geometry: THREE.BufferGeometry; spec: CityRoofWave }[]): void {
    if (!parts.length) return;
    for (const part of parts) {
      const material = roofWaveMaterial();
      this.geometries.push(part.geometry);
      this.materials.push(material);
      const mesh = new THREE.Mesh(part.geometry, material);
      mesh.name = 'city-roof-wave';
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
  }

  private mountSeaBridge(): void {
    const spec = this.data.seaBridge;
    if (!spec) return;
    const geometry = seaBridgeGeometry(spec);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const material = seaBridgeMaterial(this.pbr);
    this.geometries.push(geometry);
    this.materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'city-sea-bridge';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.group.add(mesh);
    this.seaBridgeMesh = mesh;
  }

  /**
   * 高架桥（P1，2026-11-24）：整城一份、纯视觉、不碰撞。
   * 数据只在场景配置了 `elevated` 时产出，其它街区零影响。
   */
  private mountElevated(): void {
    const structures = this.data.elevated;
    if (!structures?.length) return;
    const geometry = elevatedGeometry(structures);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const material = bridgeMaterial();
    this.geometries.push(geometry);
    this.materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'city-elevated';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.group.add(mesh);
  }

  /**
   * 双塔连廊的挂载：全部连廊合并成**一个 mesh、一个材质**（1 draw call）。
   *
   * 三条边界与壳体一致：不碰撞、不 bake、不投影（悬空桥投下的影会把两塔之间的地面压黑，
   * 而它本身只是识别型视觉层）。几何/材质进同一本销毁台账。
   */
  private mountBridges(spans: readonly BridgeSpan[]): void {
    if (!spans.length) return;
    const geometry = bridgeGeometryAll(spans);
    if (!hasVertices(geometry)) { geometry.dispose(); return; }
    const material = bridgeMaterial();
    this.geometries.push(geometry);
    this.materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'city-bridges';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.group.add(mesh);
    this.bridgeMesh = mesh;
  }

  /**
   * 连廊显隐：**跨接的两端所在瓦片都是 LOD0 才显示**。
   *
   * 为什么不是"按距离"或"按桥中心"：桥只有 40m 长，两端可能分属两片；只要有一端降级成
   * LOD1 方盒，桥就会连到一个已经不存在的墙面上。与壳体一样按瓦片 LOD 判断，严格同源。
   */
  private applyBridgeVisibility(): void {
    if (!this.bridgeMesh) return;
    if (!this.streamer || !this.bridgeTileIds.length) {
      this.bridgeMesh.visible = true;
      return;
    }
    this.bridgeMesh.visible = this.bridgeTileIds.every(id => this.streamer!.lodOf(id) === 'lod0');
  }

  /** 单 JSON 回退路径：几何全部在这里一次性建好（瓦片化之前的旧行为不变）。 */
  private mountSingle(surfaces: SurfaceAssets, physics: PhysicsWorld, rapier: Rapier): void {      const facades = new Map<string, THREE.MeshPhysicalMaterial>();
      // 每种样式一张 512² 窗洞 mask（与颜色 atlas 同 repeat/对齐），跨色调共享。
      const masks = new Map<FacadeStyle, THREE.Texture>();
      // T-084：统一入口。规划阶段（布局 + 资产门 + 统计）只算一次，排除表给三处几何入口共用。
      const plannedKits = this.kitsEnabled && typeof location !== 'undefined'
        && styleFromUrl(location.search) === 'b'
        ? planKitBuilders(
            [towerKitBuilder, villageKitBuilder, residentialKitBuilder, officeKitBuilder] as readonly KitBuilder<KitBuilderStats>[],
            { data: this.data, registry: this.kitRegistry, assets: this.kitAssets, enabled: true },
          )
        : [];
      const [towerKit, villageKit, residentialKit, officeKit] = plannedKits;
      this.towerKitStats = (towerKit?.stats as TowerKitStats | undefined) ?? null;
      this.villageKitStats = (villageKit?.stats as VillageKitStats | undefined) ?? null;
      this.residentialKitStats = (residentialKit?.stats as ResidentialKitStats | undefined) ?? null;
      this.officeKitStats = (officeKit?.stats as OfficeKitStats | undefined) ?? null;
      const towerIds = new Set(towerKit?.ids ?? []);
      const villageIds = new Set(villageKit?.ids ?? []);
      void towerIds; void villageIds;
      // T-085：只给塔楼 + 城中村算全城预算（住宅/办公保持现状，不改变已验收任务）。
      const spawn0 = this.data.spawn;
      const perPlacementCost = placementTriangles(this.kitRegistry, this.kitAssets);
      this.kitBudgetKits = [];
      if (towerKit?.layout) this.kitBudgetKits.push({ kit: towerKit, owners: placementOwners(towerKit.layout, this.data) });
      if (villageKit?.layout) this.kitBudgetKits.push({ kit: villageKit, owners: placementOwners(villageKit.layout, this.data) });
      const budgetUnits = this.kitBudgetKits.flatMap(entry =>
        kitUnitsFromLayout(entry.kit.layout!, this.data, perPlacementCost));
      this.kitPlanner = budgetUnits.length ? new KitBudgetPlanner(budgetUnits) : null;
      this.kitBudgetUnitCount = budgetUnits.length;
      this.kitBudgetSpawn = [spawn0[0], spawn0[2]];
      this.kitAllocation = this.kitPlanner ? this.kitPlanner.update(this.kitBudgetSpawn) : null;
      this.kitReplans = this.kitAllocation ? 1 : 0;
      const budgetMounted = this.kitBudgetKits.length > 0;
      const staticKits = budgetMounted
        ? plannedKits.filter(plan => plan !== towerKit && plan !== villageKit)
        : plannedKits;
      // 立面/街面/立面 kit/屋顶由组件接管：三处入口共用一份排除表（塔楼 + 城中村）。
      const replaced = plannedBuildingIds(plannedKits);
      // T-090：地标配方楼的外皮也交给组件（原体块只画内芯）；资产不全的配方不排除，保留原体块。
      for (const plan of this.landmarkPlans) {
        const complete = plan.layout.placements.every(placement =>
          this.kitAssets.has(kitAssetKey(placement.moduleId, placement.variant)));
        if (complete && this.data.buildings.some(building => building.id === plan.recipe.buildingId)) {
          replaced.add(plan.recipe.buildingId);
        }
      }
      const chunks = facadeChunks(this.data, replaced);
      this.geometries.push(...chunks.map(chunk => chunk.geometry));
      for (const [index, { geometry, style, tint }] of chunks.entries()) {
        const key = `${style}:${tint}`;
        let material = facades.get(key);
        if (!material) {
          let mask = masks.get(style);
          if (!mask) {
            mask = windowMaskTexture(style);
            masks.set(style, mask);
            this.textures.push(mask);
          }
          const base = facadeMaterial(style, surfaces.granite.color.image as CanvasImageSource, tint, mask, this.pbr);
          material = style === 'glass' ? this.materialFx.glass(base) : base;
          facades.set(key, material);
          this.reflectionMaterials.push(material);
          this.facadeMaterials.push(material);
          this.materials.push(material);
          this.textures.push(material.map!, material.normalMap!, material.roughnessMap!, material.metalnessMap!);
        }
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = `city-buildings-${style}-${tint}-${index}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        const { vertices, indices } = colliderArrays(geometry);
        this.colliders.push(bakeTrimesh(rapier, physics.world, vertices, indices));
      }
      // 原立面已从视觉 chunks 排除；碰撞仍用完整外皮，不能跟着视觉缩成内芯（按 builder 顺序烘焙）。
      bakeKitCollisions(staticKits, {
        data: this.data,
        bake: geometry => {
          if (hasVertices(geometry)) {
            const arrays = colliderArrays(geometry);
            this.colliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
          }
          geometry.dispose();
        },
      });
      if (budgetMounted) this.mountBudgetKits(rapier, physics);
      for (const walkway of [false, true]) {
        const roads = this.data.roads.filter(road => road.walkway === walkway);
        if (!roads.length) continue;
        const geometry = roadGeometry(roads);
        // 全是重复点/零长段时顶点为 0：不建 mesh，也不把空几何塞进销毁清单。
        if (!hasVertices(geometry)) { geometry.dispose(); continue; }
        const material = this.materialFx.wet(walkway ? pavingMaterial(surfaces.granite) : asphaltMaterial(surfaces.asphalt));
        this.geometries.push(geometry);
        this.materials.push(material);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = walkway ? 'city-walkways' : 'city-roads';
        mesh.receiveShadow = true;
        this.group.add(mesh);
      }
      const kit = buildStreetKit(this.data);
      const streetParts = streetKitParts(kit);
      for (const part of streetParts) {
        const material = part.name === 'city-paving' ? this.materialFx.wet(pavingMaterial(surfaces.granite))
          : part.name === 'city-street-kit' ? streetKitMaterial()
            : new THREE.MeshBasicMaterial({ vertexColors: true });
        this.geometries.push(part.geometry);
        this.materials.push(material);
        if (part.name === 'city-street-kit') this.reflectionMaterials.push(material as THREE.MeshStandardMaterial);
        const mesh = new THREE.Mesh(part.geometry, material);
        mesh.name = part.name;
        mesh.castShadow = part.name === 'city-street-kit';
        mesh.receiveShadow = true;
        this.group.add(mesh);
        if (part.collision) {
          const arrays = colliderArrays(part.geometry);
          this.colliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
        }
      }
      // 没进清单的空几何（没有铺装/没有街道零件）在这里统一释放，避免留着没人管的空对象。
      const usedStreetGeometry = new Set(streetParts.map(part => part.geometry));
      for (const geometry of [kit.paving, kit.solids, kit.lamps]) {
        if (!usedStreetGeometry.has(geometry)) geometry.dispose();
      }
      // 视觉层：水面 / 岸线 / 人行道 / 低模车。**不 bakeTrimesh、不建 collider**：
      // 水是远景、岸线只是水边一条亮带、人行道只是贴地条带、车是静态装饰，都不该挡住玩家。
      const layers = cityLayerParts(this.data);
      for (const layer of layers) {
        const material = layer.name === 'city-water' ? waterMaterial()
          : layer.name === 'city-shore' ? shoreMaterial()
            : layer.name === 'city-sidewalks' ? this.materialFx.wet(sidewalkMaterial(surfaces.granite))
              : carMaterial();
        // 水和车是金属/低粗糙度材质：必须显式绑定反射图，否则会变成灰板。
        // 岸线/人行道是粗糙面，绑了反射反而像一条发亮的马路牙子。
        if (layer.name === 'city-water' || layer.name === 'city-cars') {
          this.reflectionMaterials.push(material as THREE.MeshStandardMaterial);
        }
        const mesh = this.addVisualLayer(layer.name, layer.geometry, material,
          layer.name === 'city-cars', layer.name !== 'city-water' && layer.name !== 'city-shore');
        // 水面不接收阴影（海面没有可投影的遮挡）。
        if (layer.name === 'city-water') {
          mesh.receiveShadow = false;
          this.waterMesh = mesh as unknown as THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>;
          const normalMap = (material as THREE.MeshPhysicalMaterial).normalMap;
          if (normalMap) this.textures.push(normalMap);
        }
      }
      // 绿地（只有数据带 greens 才建）：地块 + 零星树，都是纯视觉。
      if (this.data.greens?.length) {
        const parts = greenLayerParts(this.data.greens, this.data.roads);
        const material = greenMaterial();
        this.textures.push(material.map!);
        this.addVisualLayer('city-greens', parts.ground, material, false, true);
        if (parts.treeCount) {
          const trees = streetKitMaterial();
          this.reflectionMaterials.push(trees);
          this.addVisualLayer('city-green-trees', parts.trees, trees, true, true);
        } else parts.trees.dispose();
      }
      // 屋顶细节：单独 mesh、不碰撞、不 bake（`roofGeometry` 的返回值绝不进 facadeChunks）。
      // T-048：城中村换 uv_ 屋顶件；默认屋顶细节与 roof-kit 都要排除这几栋，避免双水塔/双楼梯间。
      const roofData = villageIds.size
        ? { ...this.data, buildings: this.data.buildings.filter(building => !villageIds.has(building.id)) }
        : this.data;
      const roofs = roofGeometry(roofData.buildings, landmarkProfiles(this.data),
        villageIds.size ? villageIds : undefined);
      if (hasVertices(roofs)) this.addVisualLayer('city-roofs', roofs, roofMaterial(), false, true);
      else roofs.dispose();
      // T-084：统一入口的挂载阶段——按 builder 顺序先内芯、再每组 InstancedMesh（塔楼→城中村，顺序同前）。
      mountKitVisuals(staticKits, {
        data: this.data,
        assets: this.kitAssets,
        addCore: (name, geometry) => {
          if (hasVertices(geometry)) this.addVisualLayer(name, geometry, roofMaterial(), false, true);
          else geometry.dispose();
        },
        addInstance: (mesh, asset) => {
          this.group.add(mesh);
          this.kitMeshes.push(mesh);
          this.geometries.push(asset.geometry);
        },
        pushMaterials: materials => { for (const material of materials) this.materials.push(material); },
      });
      this.mountLandmarks();
    this.mountZsmlBuildings();
      // 街面 kit（组件化 1/2）：有 Blender GLB 模块时走 InstancedMesh；否则走程序化合并 mesh。
      const authoredShop = this.kitsEnabled && this.mountAuthoredShops(replaced);
      if (!authoredShop) {
        const streetfront = this.kitsEnabled ? streetfrontGeometry(this.data, undefined, replaced) : emptyGeometry();
        if (hasVertices(streetfront)) this.addVisualLayer('city-streetfront', streetfront, this.materialFx.signs(roofMaterial()), false, true);
        else streetfront.dispose();
      }
      // D2 档 C：具名楼名字牌（futian 先行；1 张图集 + 1 个合并 mesh = +1 drawCall，见 nameplates.ts）。
      const nameplates = nameplateLayer(this.data, { scene: this.sceneKey, enabled: this.kitsEnabled });
      if (nameplates) {
        this.addVisualLayer('city-nameplates', nameplates.geometry, nameplates.material);
        const map = (nameplates.material as THREE.MeshBasicMaterial).map;
        if (map) this.textures.push(map);
      }
      this.mountGroundL2(rapier, physics);
      // 立面 kit（组件化 2/2）：层间线/竖鳍/转角柱，整城 1 mesh；不碰撞。
      const facadeKit = this.kitsEnabled ? facadeKitGeometry(this.data, undefined, replaced) : emptyGeometry();
      if (hasVertices(facadeKit)) this.addVisualLayer('city-facade-kit', facadeKit, roofMaterial(), false, true);
      else facadeKit.dispose();
      // 屋顶 kit（组件化 3/3）：GLB 五件（水箱/楼梯/空调/广告牌/太阳能）优先；否则程序化。
      const authoredRoof = this.kitsEnabled && this.mountAuthoredRoof(roofData);
      if (!authoredRoof) {
        const roofKit = this.kitsEnabled ? roofKitGeometry(roofData) : emptyGeometry();
        if (hasVertices(roofKit)) this.addVisualLayer('city-roof-kit', roofKit, roofMaterial(), false, true);
        else roofKit.dispose();
      }
      // 远山：城市外一圈（南/西/北/东），靠雾收尾，不碰撞也不参与阴影。
      const ridges = ridgeGeometry(this.data.bounds);
      if (hasVertices(ridges)) this.addVisualLayer('city-ridges', ridges, ridgeMaterial());
      else ridges.dispose();
      // 出界天际线（赛格/深业上城/大疆/前海世茂）：真实坐标、纯视觉、不碰撞不投影。
      this.mountSkyline();
      // 收边（T-042）：大地面 + 远景体块 + 雾，走到场景边上不再是虚空。只接单 JSON 场景，瓦片场景后续再接。
      this.horizon = buildHorizon(this.data, { granite: surfaces.granite });
      this.group.add(this.horizon.group);
      if (this.renderer) {
        this.fogBefore = this.renderer.scene.fog;
        this.renderer.scene.fog = new THREE.Fog(this.horizon.fog.color, this.horizon.fog.near, this.horizon.fog.far);
      }
      // 首层带 + 入口：单 JSON 路径连碰撞一起 bake（同源）。
      this.mountGroundBand(rapier, physics, towerIds);
      // 室内门口标识（v3.2）：没有 `interiors[]` 就不建任何东西。
      this.mountInteriors(rapier, physics);
      // 程序化壳体（春茧）：单 JSON 路径常显（整城都是 LOD0）。
      const shells = shellLayerParts(this.data);
      this.mountShell(shells);
      // 双塔连廊（腾讯滨海）：单 JSON 路径常显，与壳体同一套"视觉层"纪律。
      const bridges = bridgeSpans(this.data);
      this.mountBridges(bridges);
      // 跨海大桥（深圳湾）：整城一份，单 JSON 路径常显。
      this.mountSeaBridge();
      this.mountElevated();
      this.mountRoofWaves(roofWaveParts(this.data));
      this.group.userData = {
        buildings: this.data.buildings.length, roads: this.data.roads.length,
        // 渲染用幕墙 bay 的种类（qa 的"bay 种类 ≥4"读这里，不读数据字段）。
        bayKinds: renderedBayKinds(this.data.buildings),
        layers: [...layers.map(layer => layer.name), 'city-roofs',
          ...(towerIds.size ? ['city-tower-cores'] : []), 'city-ridges',
          ...(this.data.skylineLandmarks?.length ? ['city-skyline'] : []),
          'city-groundband',
          ...(shells.length ? ['city-shell'] : []), ...(bridges.length ? ['city-bridges'] : []),
          ...(this.seaBridgeMesh ? ['city-sea-bridge'] : [])],
      };
      for (const label of kit.labels) {
        const mesh = streetSign(label.text, label.width);
        mesh.position.set(label.x, label.y, label.z);
        mesh.rotation.y = label.yaw;
        mesh.name = 'city-sign';
        this.geometries.push(mesh.geometry);
        this.materials.push(mesh.material);
        this.textures.push(mesh.material.map!);
        this.group.add(mesh);
      }
  }

  /**
   * 瓦片路径：全局图层（水/街道零件/地标构件）在这里一次装配，
   * 建筑/道路/人行道按片由 `TileStreamer` 加载；碰撞只给 250m 内的 LOD0。
   */
  private mountTiles(surfaces: SurfaceAssets, physics: PhysicsWorld, rapier: Rapier): void {
    const tiled = this.tiled!;
    // 复用单 JSON 路径的 9 个立面材质（样式 × 色调）并在瓦片间共享：
    // compact JSON 瓦片走 `facadeChunks()`，每片最多 9 批，但材质/atlas 只建一次。
    const facade = {} as Record<FacadeStyle, Record<FacadeTint, THREE.Material>>;
    // 样式 → 512² 窗洞 mask：9 个材质共享 3 张 mask，瓦片间也共享（不按片建）。
    for (const style of ['glass', 'office', 'stone'] as const) {
      const mask = windowMaskTexture(style);
      this.textures.push(mask);
      const tints = {} as Record<FacadeTint, THREE.Material>;
      for (const tint of FACADE_TINT_KEYS) {
        const base = facadeMaterial(style, surfaces.granite.color.image as CanvasImageSource, tint, mask, this.pbr);
        const material = style === 'glass' ? this.materialFx.glass(base) : base;
        tints[tint] = material;
        this.facadeMaterials.push(material);
        this.materials.push(material);
        this.reflectionMaterials.push(material);
        this.textures.push(material.map!, material.normalMap!, material.roughnessMap!, material.metalnessMap!);
      }
      facade[style] = tints;
    }
    const lod1 = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.02 });
    lod1.name = 'city-tile-lod1';
    lod1.emissive.setHex(NIGHT_WINDOW_EMISSIVE);
    lod1.emissiveIntensity = 0;
    this.lod1Material = lod1;
    const roads = this.materialFx.wet(asphaltMaterial(surfaces.asphalt));
    const walkways = this.materialFx.wet(pavingMaterial(surfaces.granite));
    const sidewalks = this.materialFx.wet(sidewalkMaterial(surfaces.granite));
    // 屋顶细节材质跨片共享（每片一个 mesh、一个材质）：LOD1 不建屋顶，所以只有 LOD0 片有。
    const roofs = roofMaterial();
    // 街面 kit：与屋顶同为顶点色标准材质，跨片共享一份。
    const streetfront = this.materialFx.signs(roofMaterial());
    const facadeKit = roofMaterial();
    const roofKit = roofMaterial();
    // 绿地：地块一个共享材质（程序草皮）；树复用街树材质（要绑反射图，同 street-kit）。
    const greens = greenMaterial();
    const greenTrees = streetKitMaterial();
    this.reflectionMaterials.push(greenTrees);
    this.materials.push(greens, greenTrees, streetfront, facadeKit, roofKit);
    this.textures.push(greens.map!);
    // 瓦片模式的车由 TileStreamer 合并成全局一个 city-cars（不是每片一批）。
    const cars = carMaterial();
    this.reflectionMaterials.push(cars as THREE.MeshStandardMaterial);
    this.materials.push(lod1, roads, walkways, sidewalks, roofs, cars);

    // 全局街道零件（树/灯/雨棚/铺装）来自 `index.street`，不按片重复。
    const kit = buildStreetKit(this.data);
    const streetParts = streetKitParts(kit);
    for (const part of streetParts) {
      const material = part.name === 'city-paving' ? this.materialFx.wet(pavingMaterial(surfaces.granite))
        : part.name === 'city-street-kit' ? streetKitMaterial()
          : new THREE.MeshBasicMaterial({ vertexColors: true });
      this.geometries.push(part.geometry);
      this.materials.push(material);
      if (part.name === 'city-street-kit') this.reflectionMaterials.push(material as THREE.MeshStandardMaterial);
      const mesh = new THREE.Mesh(part.geometry, material);
      mesh.name = part.name;
      mesh.castShadow = part.name === 'city-street-kit';
      mesh.receiveShadow = true;
      this.group.add(mesh);
      if (part.collision) {
        const arrays = colliderArrays(part.geometry);
        this.colliders.push(bakeTrimesh(rapier, physics.world, arrays.vertices, arrays.indices));
      }
    }
    const usedStreetGeometry = new Set(streetParts.map(part => part.geometry));
    for (const geometry of [kit.paving, kit.solids, kit.lamps]) {
      if (!usedStreetGeometry.has(geometry)) geometry.dispose();
    }
    for (const label of kit.labels) {
      const mesh = streetSign(label.text, label.width);
      mesh.position.set(label.x, label.y, label.z);
      mesh.rotation.y = label.yaw;
      mesh.name = 'city-sign';
      this.geometries.push(mesh.geometry);
      this.materials.push(mesh.material);
      this.textures.push(mesh.material.map!);
      this.group.add(mesh);
    }

    // 水面 + 岸线是全局远景：各 1 个 mesh、不碰撞、不参与瓦片（契约 §4）。
    for (const layer of waterLayerParts(this.data)) {
      const material = layer.name === 'city-water' ? waterMaterial() : shoreMaterial();
      if (layer.name === 'city-water') this.reflectionMaterials.push(material as THREE.MeshStandardMaterial);
      const mesh = this.addVisualLayer(layer.name, layer.geometry, material);
      mesh.receiveShadow = false;
      if (layer.name === 'city-water') {
        this.waterMesh = mesh as unknown as THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>;
        const normalMap = (material as THREE.MeshPhysicalMaterial).normalMap;
        if (normalMap) this.textures.push(normalMap);
      }
    }
    // 本场景是不是山地（决定地面/远景/剪影/碰撞的整套分支）。
    // 判据用「出生预取片里有没有 terrain」而不是场景名：以后任何带地形的场景
    // 都自动适用，不需要再改一次这里。
    const hasTerrain = spawnTileIds(tiled.index)
      .some(id => tiled.preloaded.get(id)?.terrain !== undefined);

    // 远山剪影是全局的（不按片重复），在瓦片模式下也照样挂一次。
    //
    // **地形场景不挂**（2026-12-08 实测）：`ridgeGeometry` 是一圈假的山脊剪影
    // （y −2..239），给平地城市补"远处有山"的错觉。山地场景里山是真实几何，
    // 这圈 239m 高的假剪影会插进真山体里——从 858m 山顶往下看，
    // 它变成横在山腰的两块深蓝斜板（实测截图可见）。
    const ridges = ridgeGeometry(this.data.bounds);
    if (hasTerrain) ridges.dispose();
    else if (hasVertices(ridges)) this.addVisualLayer('city-ridges', ridges, ridgeMaterial());
    else ridges.dispose();
    // 合并世界不额外补"空隙地面"：瓦片路径的 `buildHorizon()`（见本文件
    // `mountHorizonForTiles`）已经按 `tiled.index.bounds` 铺了一层外扩 3km 的
    // `horizon-ground`，世界索引的 bounds 是 128×78km，那层地面自然盖住城市之间的空隙。
    // 曾经想在这里再补一层 `city-gap-ground`，实测是重复面片（z-fighting），已撤掉。
    // 出界天际线：同样整城一份（1 draw call），瓦片模式也常显——它在 1.2km 外，
    // 与瓦片 LOD0/LOD1 无关，降级/卸载都不该让它消失。
    this.mountSkyline();
    // D2 档 C：名字牌整城一份（不按片）；近景具名楼从 spawn 预取片的楼里捞，其余来自 navLandmarks。
    const nameplates = nameplateLayer(this.data, { scene: this.sceneKey, enabled: this.kitsEnabled, buildings: [...tiled.preloaded.values()].flatMap(payload => payload.buildings) });
    if (nameplates) {
      this.addVisualLayer('city-nameplates', nameplates.geometry, nameplates.material);
      const map = (nameplates.material as THREE.MeshBasicMaterial).map;
      if (map) this.textures.push(map);
    }
    this.mountGroundL2(rapier, physics);
    // 首层带 + 入口在瓦片路径**按片走**（`TileStreamer.buildGroundBand()`）：
    // 南山 20 万三角不能像 skyline 那样整城一份（既不跟 LOD 显隐，也没法随片卸载）。
    // 这里只建**一份**材质，交给流式器共享（32 片不能各自 new 一个）。
    const groundBand = groundBandMaterial();
    this.materials.push(groundBand);
    this.reflectionMaterials.push(groundBand);
    // 室内门口标识：瓦片路径同样按 `data.interiors[]` 建（与 LOD/瓦片无关）。
    this.mountInteriors(rapier, physics);
    // 壳体也是全局的（整城一份）：显隐在 `update()` 里按"壳体所在瓦片是否 LOD0"切。
    // 这就是"LOD1 不加载壳"——600m 外那片降级成盒子时，壳一起关掉。
    const shells = shellLayerParts(this.data);
    this.mountShell(shells);
    this.shellTileIds = shells.length
      ? [...new Set(shells.map(part => tileIdAt(tiled.index, part.spec.center[0], part.spec.center[1])))]
        .filter((id): id is string => id !== null)
      : [];
    // 双塔连廊：同样整城一份；显隐取"两端所在瓦片"，任一端降级就整组关掉。
    const bridges = bridgeSpans(this.data);
    this.mountBridges(bridges);
    this.bridgeTileIds = bridges.length
      ? [...new Set(bridges.flatMap(span => [
        tileIdAt(tiled.index, span.start[0], span.start[2]),
        tileIdAt(tiled.index, span.end[0], span.end[2]),
      ]))].filter((id): id is string => id !== null)
      : [];
    // 跨海大桥：整城一份，瓦片模式下也常显（它不属于任何一片建筑）。
    this.mountSeaBridge();
    this.mountElevated();
    this.mountRoofWaves(roofWaveParts(this.data));

    const indexUrl = new URL(`assets/city/${this.sceneKey}/index.json`, document.baseURI);
    this.streamer = new TileStreamer({
      index: tiled.index,
      group: this.group,
      materials: { facade, lod1, roads, walkways, sidewalks, roofs, cars, groundBand, greens, greenTrees,
        ...(this.kitsEnabled ? { streetfront, facadeKit, roofKit } : {}) },
      loadJson: url => fetchTileJson(url),
      baseUrl: indexUrl.href,
      preloaded: tiled.preloaded,
      collision: {
        bake: (vertices, indices) => bakeTrimesh(rapier, physics.world, vertices, indices),
        remove: handle => physics.world.removeCollider(handle as RAPIER_NS.Collider, false),
      },
      // T-086：瓦片路径的拼楼器（先只城中村；B 风格桌面档）。其它档不传，瓦片装配不变。
      kits: this.kitsEnabled && typeof location !== 'undefined' && styleFromUrl(location.search) === 'b'
        ? { registry: this.kitRegistry, assets: this.kitAssets } : undefined,
      // W-035：瓦片路径的座位出口——本片长椅生成的座位加进/移出场景级 room.seats（引用共享）。
      // remove 按对象引用（indexOf/splice），不按坐标（片间坐标会重合）。
      seats: {
        add: (list) => { this.room.seats.push(...list); },
        remove: (list) => { for (const seat of list) { const i = this.room.seats.indexOf(seat); if (i >= 0) this.room.seats.splice(i, 1); } },
      },
      // W-020：`?lod0=250` 覆盖 LOD0 半径（A/B 用；默认仍是 LOD0_DISTANCE=600）。
      lod0Distance: lod0DistanceOverride(),
    });
    // 出生 3×3 LOD0 已在 `loadCity` 预取完，这里同步挂上（不再 fetch）。
    this.streamer.warmup(spawnTileIds(tiled.index));
    // 地形场景**不装** DynamicGround 平面。
    //
    // 为什么（2026-12-08 实测）：`DynamicGround` 在 y≈0 铺一层 128m 的平面碰撞，
    // 那是给"平地城市"兜底的。山地场景里它会把玩家托在 y=0——
    // 传送到主峰（897m）后角色立刻掉回 16.7m，看起来像"山没有碰撞"，
    // 实际是平面抢先接住了角色。
    //
    // 判据用"出生预取片里有没有 terrain"而不是场景名：以后任何带地形的场景
    // 都自动适用，不需要再改一次这里。
    if (!hasTerrain) {
      this.ground = new DynamicGround(rapier, physics.world);
      this.ground.install(this.data.spawn[0], this.data.spawn[2]);
    }
    this.group.userData = {
      buildings: tiled.index.counts?.buildings ?? 0,
      roads: tiled.index.counts?.roads ?? 0,
      tiles: tiled.index.tiles.length,
      mode: 'tiles',
      // 瓦片路径的 bay 种类按**索引里的地标**算（逐片建筑在 tiles 里，索引不带全部楼）；
      // qa 要精确数就数单 JSON 场景，瓦片场景只断言"有 ≥4 种"。
      bayKinds: renderedBayKinds((tiled.index.landmarks ?? []).map(entry => ({
        id: entry.id, height: entry.height, heightSource: 'estimate' as const, rings: entry.rings ?? [],
      }))),
      ...(this.shellGroup ? { shell: this.shellTileIds } : {}),
      ...(this.bridgeMesh ? { bridges: this.bridgeTileIds } : {}),
    };
    // 收边（T-045）：瓦片场景同样挂地面/远景/雾。bounds 取 index；楼高分布不等瓦片下完，
    // 用 index 里的地标高度 + 一条默认阶梯近似（瓦片逐栋高度在 tiles/*.json 里，流式下不预取）。
    //
    // 地形场景**不建远景体块**（2026-12-08 实测，两次修正后的结论）。
    //
    // 第一版：沿用平地的 `[24, 48, 80, 120]` → 站在 858m 山顶看出去，
    // 这些"远景楼"全在地平线以下，视觉上变成贴地的一层深绿折线（悬空的网）。
    // 第二版（错的）：改用地形高度分位数 → 生成一排 850m 高的白色假楼，
    // 比第一版更糟：山顶上凭空出现一堵楼墙。
    //
    // 正确做法：山地的"远景"就是**山体自己**。地平线上不该有楼。
    // 只保留 `horizon-ground` 把场景边界铺出去（避免走到边上看到虚空），
    // 体块传空数组。
    //
    // `horizon-ground` 的 y 要压到地形最低点之下：默认 -0.15 在山地会从山顶
    // 俯视时盖住整片山体（实测"画面下半部一片均匀灰"）。
    const groundY = hasTerrain ? Math.min(0, this.terrainMinHeight(tiled)) - 1 : undefined;
    // 山地的雾要推远 2.5 倍（2026-12-08 实测）。
    //
    // 默认 `near = 对角线 × 0.35`，6km 的山就是 2.1km——站在 924m 山顶往下看，
    // 半座山落在雾里，整片山体发白发灰，看不出轮廓（截图实测）。
    // 山地的雾应该只吃"最远的山脊"，不该吃"脚下的山坡"。
    const fogScale = hasTerrain ? 2.5 : 1;
    this.horizon = buildHorizon(
      { bounds: this.data.bounds, buildings: [], water: this.data.water },
      1,
      hasTerrain ? [] : [...(tiled.index.landmarks ?? []).map((l) => l.height), 24, 48, 80, 120],
      groundY,
      fogScale,
      { granite: surfaces.granite });
    this.group.add(this.horizon.group);
    if (this.renderer) {
      this.fogBefore = this.renderer.scene.fog;
      this.renderer.scene.fog = new THREE.Fog(this.horizon.fog.color, this.horizon.fog.near, this.horizon.fog.far);
    }
    // 2026-12-10（Lead）：瓦片路径也要挂 zsml 整栋（中山纪念图书馆）与 lm_ 地标。
    // 以前这里只挂室内家具，`?scene=zhongshan` 走瓦片路径 → 楼在游戏里是原体块，
    // 3,812 实例 / 40 万三角的拼装根本没上屏（verify-zsml-building 只算配方数学，发现不了）。
    // 依赖：loadCity 的瓦片分支已补 zsml_* 外壳资产 + loadZsmlPlans / loadLandmarkPlans。
    this.mountLandmarks();
    this.mountZsmlBuildings();
  }

  /**
   * 城市导航（v3.3）：地标/桥/远景层一键前往 + 点楼看信息。
   *
   * 为什么要它：用户实测走不到任何地标（春笋离出生点 439m、桥在 3.5km 外），
   * 也没法在画面里确认"这栋楼叫什么、几层、高度哪来的"。导航面板把"去哪"和"这是谁"
   * 收在一个入口，不改公共脊柱（飞行仍走 main.ts 的 `__worldDebug.flyTo`）。
   */
  private mountExplorerUi(): void {
    const debug = (window as unknown as { __worldDebug?: { threeCamera?: THREE.PerspectiveCamera } }).__worldDebug;
    // 验收用：把玩家放到场景坐标 (x,z) 的地面上（与导航面板「前往」同一条传送路径）。
    if (import.meta.env.DEV) {
      (window as unknown as { __cityTeleport?: (x: number, z: number) => boolean }).__cityTeleport = (x, z) => {
        const probe = (window as unknown as { __interactDebug?: { read?: () => { heroPos?: number[] } } }).__interactDebug;
        const pos = probe?.read?.().heroPos ?? this.data.spawn;
        return this.teleportHero(x, this.data.spawn[1] + 0.95, z, { x: pos[0]!, y: pos[1]!, z: pos[2]! });
      };
      // 验收用：查某点的地形高度（世界坐标）。没有地形覆盖返回 null。
      // 地形场景的验收必须用它作为"期望值"——从顶点数组找最近邻会在
      // 瓦片边界取到隔壁片的点，造成假失败。
      (window as unknown as { __terrainProbe?: (x: number, z: number) => number | null })
        .__terrainProbe = (x, z) => this.terrainHeightAt(x, z);
    }
    this.explorerDispose = mountExplorer({
      data: this.data,
      teleport: (x, z) => {
        const probe = (window as unknown as { __interactDebug?: { read?: () => { heroPos?: number[] } } }).__interactDebug;
        const pos = probe?.read?.().heroPos ?? this.data.spawn;
        return this.teleportHero(x, this.data.spawn[1] + 0.95, z, { x: pos[0]!, y: pos[1]!, z: pos[2]! });
      },
      setOverview: (on) => {
        this.overview = on;
        if (this.viewButton) {
          this.viewButton.textContent = on ? '返回步行' : '鸟瞰街区';
          this.viewButton.setAttribute('aria-pressed', String(on));
        }
      },
      camera: () => debug?.threeCamera as THREE.PerspectiveCamera,
      canvas: () => this.renderer!.canvas,
      scene: () => this.renderer!.scene,
    });
  }

  /** 信息卡（数据来源、局限、鸟瞰按钮）。单 JSON 与瓦片路径共用。 */
  private mountInfoPanel(): void {
    const info = cityInfoText(this.data, this.tiled?.index.counts);
    const panel = document.createElement('section');
    panel.id = 'city-info';
    const head = document.createElement('div');
    head.className = 'city-info-head';
    const title = document.createElement('strong');
    title.textContent = info.title;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'city-info-close';
    close.textContent = '收起';
    close.setAttribute('aria-label', '收起街区说明');
    head.append(title, close);
    const text = document.createElement('p');
    text.textContent = info.summary;
    const note = document.createElement('p');
    note.textContent = info.note;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '数据来源与局限';
    details.append(summary);
    for (const source of this.data.attribution) {
      const link = document.createElement('a');
      link.textContent = source.label;
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      details.append(link);
    }
    const limits = document.createElement('p');
    limits.textContent = this.tiled
      ? '平地近似；道路宽度推定；1km 瓦片流式加载（出生 3×3 LOD0，视距 LOD1），尚无立交/地形。'
      : '平地近似；道路宽度推定，尚无立交、地形或瓦片流式加载。';
    details.append(limits);
    const view = document.createElement('button');
    view.type = 'button';
    view.textContent = '鸟瞰街区';
    view.setAttribute('aria-pressed', 'false');
    view.addEventListener('click', () => {
      this.overview = !this.overview;
      view.textContent = this.overview ? '返回步行' : '鸟瞰街区';
      view.setAttribute('aria-pressed', String(this.overview));
      if (this.overview) {
        // 进入飞行先把说明卡收起：鸟瞰第一眼应该是城市，不是一大块文字。
        if (this.panelTimer !== null) { window.clearTimeout(this.panelTimer); this.panelTimer = null; }
        panel.dataset['collapsed'] = 'true';
        if (this.panelReopen) this.panelReopen.hidden = false;
        if (!this.flyHint) {
          const hint = document.createElement('div');
          hint.id = 'fly-hint';
          const label = document.createElement('span');
          label.textContent = 'WASD 水平飞 · 空格升 · Ctrl/C 降 · Shift 加速 · 鼠标转视角';
          const exit = document.createElement('button');
          exit.type = 'button';
          exit.id = 'fly-exit';
          exit.textContent = '退出飞行';
          exit.addEventListener('click', () => view.click());
          hint.append(label, exit);
          document.body.append(hint);
          this.flyHint = hint;
        }
      } else {
        this.flyHint?.remove();
        this.flyHint = null;
      }
    });
    this.viewButton = view;
    panel.append(head, text, note, view, details);
    document.body.append(panel);
    this.panel = panel;

    /**
     * 开场只播一次说明，随后自动收起；用户点「收起」立即收起，点「说明」再打开。
     * 为什么不是常驻：5km 城市第一眼应该看天，不是被一大块文字挡住房角；
     * 自动收起同时保留可发现性（左下角有一个矩形「说明」按钮，不是不可关闭的圆点）。
     */
    const reopen = document.createElement('button');
    reopen.type = 'button';
    reopen.id = 'city-info-reopen';
    reopen.textContent = '说明';
    reopen.hidden = true;
    document.body.append(reopen);
    this.panelReopen = reopen;

    const collapse = (): void => {
      if (this.panelTimer !== null) { window.clearTimeout(this.panelTimer); this.panelTimer = null; }
      panel.dataset['collapsed'] = 'true';
      reopen.hidden = false;
    };
    const restore = (): void => {
      if (this.panelTimer !== null) { window.clearTimeout(this.panelTimer); this.panelTimer = null; }
      panel.dataset['collapsed'] = 'false';
      reopen.hidden = true;
    };
    close.addEventListener('click', collapse);
    reopen.addEventListener('click', restore);
    this.panelTimer = window.setTimeout(collapse, 10_000);
  }

  /**
   * `__worldDebug` 的瓦片统计。单 JSON 路径返回全 0（字段始终存在，脚本不用判空）。
   *
   * 为什么由 city 模块自己挂：`main.ts` 是公共脊柱（只 L 可改），而它已经冻结
   * `__worldDebug` 的形状。这里在 mount 时**包装** `read()` 并补 6 个字段，
   * 既有 e2e（`read().fps` 等）逐字段不变；dispose 时还原。
   */
  tileStats(): TileStats {
    return this.streamer?.stats() ?? {
      tilesLoaded: 0, lod0: 0, lod1: 0, collisionTiles: 0, loadsLastFrame: 0, msLastFrame: 0,
    };
  }

  private attachTileDebug(): void {
    if (typeof window === 'undefined') return;
    const debug = (window as unknown as { __worldDebug?: { read?: () => Record<string, unknown> } }).__worldDebug;
    if (!debug || typeof debug.read !== 'function') return;
    const original = debug.read.bind(debug);
    // 室内状态（v3.2 口袋房间）也并进 `__worldDebug.read()`：验收脚本要在浏览器里断言
    // "进入后 hero 在房间坐标系（y≈-600）、退出后回到门外"，没有这个字段就只能靠截图猜。
    debug.read = (): Record<string, unknown> => ({
      ...original(),
      ...this.tileStats(),
      kits: this.kitsEnabled,
      kitModules: Object.keys(this.kitRegistry.modules).length,
      interior: {
        // 读 `data.interiors`：瓦片路径 `mountInteriors()` 在装配末尾才跑，
        // 验收脚本在页面刚加载时会读到 0（真实数据里有 1 条）。
        count: this.interiors.length || (this.data.interiors?.length ?? 0),
        state: this.interiorState,
        index: this.interiorIndex,
        active: this.interiorState === 'inside' || this.interiorState === 'entering',
        floorY: this.interiors.length ? INTERIOR.floorY : null,
        // 门口世界坐标：验收脚本用它算"退出后是否回到门外"（场景 spawn 可能在几百米外）。
        portal: this.interiors[this.interiorIndex]?.portal.center
          ?? this.interiors[0]?.portal.center ?? null,
        items: this.interiors.map(i => ({
          buildingId: i.buildingId,
          template: i.room.template ?? null,
          portal: i.portal.center,
        })),
        lockout: this.interiorLockout,
        room: this.interiorRoom ? { visible: this.interiorRoom.visible, triangles: this.interiorRoomGeometry ? Math.round(this.interiorRoomGeometry.getAttribute('position').count / 3) : 0 } : null,
        // 验收用：进入完成后必须是 0（遮罩没回落就会变成整屏纯色）。
        fadeOpacity: this.fadeEl ? Number(this.fadeEl.style.opacity || '0') : 0,
        fadeVisible: this.fadeEl ? this.fadeEl.style.display !== 'none' : false,
        lastTeleport: this.lastTeleport,
        camDebug: this.interiorCameraAt ? { cam: this.interiorCameraAt.map(Math.round), board: this.interiorBoard } : null,
      },
    });
    const keys = ['tilesLoaded', 'lod0', 'lod1', 'collisionTiles', 'loadsLastFrame', 'msLastFrame'] as const;
    for (const key of keys) {
      Object.defineProperty(debug, key, { configurable: true, get: () => this.tileStats()[key] });
    }
    const debugExt = debug as Record<string, unknown>;
    debugExt.enterInterior = (buildingId: string): boolean => this.startInsideInterior(buildingId);
    debugExt.leaveInterior = (): boolean => {
      if (this.interiorState !== 'inside' || this.interiorIndex < 0) return false;
      const current = this.interiors[this.interiorIndex];
      if (!current) return false;
      const probe = (window as unknown as { __interactDebug?: { read?: () => { heroPos?: number[] } } }).__interactDebug;
      const pos = probe?.read?.().heroPos ?? [current.portal.center[0], INTERIOR.pocketY + 0.9, current.portal.center[1]];
      this.leaveInterior(current, new THREE.Vector3(pos[0]!, pos[1]!, pos[2]!));
      return (this.interiorState as string) === 'outside';
    };
    debugExt.destruction = {
      hideBuilding: (buildingId: string) => this.destruction.hideBuilding(buildingId),
      hideProp: (propId: string) => this.destruction.hideProp(propId),
      restoreBuilding: (buildingId: string) => this.destruction.restoreBuilding(buildingId),
      restoreProp: (propId: string) => this.destruction.restoreProp(propId),
      reset: () => this.destruction.reset(),
      isBuildingHidden: (buildingId: string) => this.destruction.isBuildingHidden(buildingId),
      isPropHidden: (propId: string, buildingId?: string) => this.destruction.isPropHidden(propId, buildingId),
      snapshot: () => this.destruction.exportSnapshot(this.sceneKey),
      loadSnapshot: (snapshot: DestructionSnapshot) => this.destruction.importSnapshot(snapshot),
    };
    this.debugRestore = () => {
      debug.read = original;
      for (const key of keys) delete debugExt[key];
      delete debugExt.enterInterior;
      delete debugExt.leaveInterior;
      delete debugExt.destruction;
    };
  }

  /**
   * 第二段装配：反射探针（并顺带把街区材质的着色器全编译掉）。必须在 mount() 之后调；
   * 没调也能跑——update() 发现 environmentPreset 不对时会补一次（就是以前的行为）。
   */
  async warmup(renderer: WorldRenderer, camera?: THREE.Camera): Promise<void> {
    if (this.environmentPreset) return;
    // compileAsync：用 KHR_parallel_shader_compile 在驱动线程里并行编译，主线程不被一个 6s 长任务卡死，
    // 加载画面的进度条能继续动。不支持该扩展时 three 会退回同步编译，与以前一样。
    const gl = renderer.renderer as THREE.WebGLRenderer & { compileAsync?: (o: THREE.Object3D, c: THREE.Camera) => Promise<unknown> };
    if (camera && gl.compileAsync) {
      try { await gl.compileAsync(renderer.scene, camera); } catch { /* 编译失败交给首帧同步路径报错 */ }
    }
    this.captureEnvironment(renderer);
    // 反射材质挂上 envMap 后着色器变体变了：再异步编一次，避免首帧又卡一下。
    if (camera && gl.compileAsync) {
      try { await gl.compileAsync(renderer.scene, camera); } catch { /* 同上 */ }
    }
    this.applyWindowEmissive();
  }

  private captureEnvironment(renderer: WorldRenderer): void {
    if (!this.environmentTarget) this.previousEnvironment = renderer.scene.environment;
    const previousTarget = this.environmentTarget;
    renderer.scene.environment = this.previousEnvironment;
    for (const material of this.reflectionMaterials) material.envMap = null;
    const cube = new THREE.WebGLCubeRenderTarget(128, { type: THREE.HalfFloatType });
    const probe = new THREE.CubeCamera(1, 2500, cube);
    probe.position.set(this.data.spawn[0], 18, this.data.spawn[2]);
    const pmrem = new THREE.PMREMGenerator(renderer.renderer);
    const shadowAutoUpdate = renderer.renderer.shadowMap.autoUpdate;
    renderer.renderer.shadowMap.autoUpdate = false;
    try {
      probe.update(renderer.renderer, renderer.scene);
      this.environmentTarget = pmrem.fromCubemap(cube.texture);
      this.environmentTarget.texture.name = `${this.sceneKey}-local-reflection`;
      renderer.scene.environment = this.environmentTarget.texture;
      // three.js overrides envMapIntensity with scene intensity unless envMap is explicit.
      for (const material of this.reflectionMaterials) {
        material.envMap = this.environmentTarget.texture;
        material.needsUpdate = true;
      }
      previousTarget?.dispose();
      this.environmentPreset = renderer.getLightingState().current;
    } finally {
      renderer.renderer.shadowMap.autoUpdate = shadowAutoUpdate;
      pmrem.dispose();
      cube.dispose();
    }
  }

  update(position: THREE.Vector3, camera: THREE.PerspectiveCamera): void {
    // 一帧只取一次：frameDt() 读并推进 lastUpdateAt，连续调用后面几次会得到 ~0，
    // 车流/行人挂在第三、第四位时等于永远不推进（T-125 实测 200m 内 16 辆全静止）。
    const frameDt = this.frameDt();
    if (!this.renderer) return;
    // 鸟瞰相机由 main.ts 的自由飞行控制器驱动；这里不再硬设机位，只更新光照/水面。
    const { sun, rim } = this.renderer.lights;
    sun.position.set(position.x + 320, position.y + 700, position.z + 440);
    sun.target.position.set(position.x, 1, position.z);
    rim.position.set(position.x - 5, 6, position.z - 5);
    rim.target.position.set(position.x, 1, position.z);
    const lighting = this.renderer.getLightingState();
    if (!lighting.target && lighting.current !== this.environmentPreset) this.captureEnvironment(this.renderer);
    // 夜间暖色亮窗：跟着光照预设走（过渡中看 target），白天归 0。
    this.applyWindowEmissive();
    // 水面法线流动：只推进 offset（纹理一次性生成、几何不动），时间驱动。
    this.applyWaterNormal();
    // 流式加载跟随**玩家**（不是相机）：鸟瞰时也要保证脚下有瓦片/地面。
    // W-020：把**未 clamp** 的实测帧间隔喂给 streamer 做背压。
    // frameDt() 里 Math.min(0.1, …) 是为物理/动画稳定，直接拿它会永远 ≤100ms、护栏打不到 120ms。
    const rawNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const rawDelta = this.lastFrameTimeAt ? rawNow - this.lastFrameTimeAt : 16;
    this.lastFrameTimeAt = rawNow;
    this.streamer?.reportFrameMs(rawDelta);

    // W-020：① 首次加载期冻结阴影（每帧阴影重绘是加载期帧时间的大头）；
    // 稳定后解冻一次（只做一次，之后正常行走加载瓦片不会再冻结，避免移动时阴影闪没）。
    // `?shadowfreeze=0` 关闭（A/B 用）。
    const shadowFreezeEnabled = !(typeof location !== 'undefined' && /(?:^|[?&])shadowfreeze=0/.test(location.search));
    if (shadowFreezeEnabled && this.streamer && this.renderer) {
      const shadowMap = this.renderer.renderer.shadowMap;
      const settled = this.streamer.isSettled();
      if (!this.initialLoadDone) {
        if (!settled) {
          if (shadowMap.autoUpdate) shadowMap.autoUpdate = false;
        } else {
          shadowMap.autoUpdate = true;
          shadowMap.needsUpdate = true;
          this.initialLoadDone = true;
        }
      }
    }

    // ② 帧计数打点（每秒）：headless 下 rAF 会被节流，帧计数不会被节流。
    if (tileTimingLogEnabled() && this.renderer) {
      const frame = this.renderer.renderer.info.render.frame;
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!this.lastRenderLogAt) { this.lastRenderLogAt = nowMs; this.lastRenderFrame = frame; }
      else if (nowMs - this.lastRenderLogAt >= 1000) {
        const fps = (frame - this.lastRenderFrame) / ((nowMs - this.lastRenderLogAt) / 1000);
        const info = this.renderer.renderer.info.render;
        console.log(`[render] fps=${fps.toFixed(1)} calls=${info.calls} tris=${info.triangles} frame=${frame}`);
        this.lastRenderLogAt = nowMs;
        this.lastRenderFrame = frame;
      }
    }
    // W-032：瓦片路径车流也要避让玩家车（否则穿模）。复用单 JSON 同一份 playerCars。
    const playerCars = this.trafficOverride ?? (this.trafficPlayerCar ? [this.trafficPlayerCar] : []);
    // W-033：night/rain 每帧算一次，瓦片路径与单 JSON 共用（以前瓦片路径 crowdState 一直是 undefined）。
    const nightNow = lighting.current === 'night' || lighting.target === 'night';
    const rain = (key?: string | null) => (LIGHTING_PRESETS[(key ?? 'day') as keyof typeof LIGHTING_PRESETS]?.rain ?? 0) >= 0.5;
    const crowdState = { night: nightNow, rain: rain(lighting.current) || rain(lighting.target) };
    this.streamer?.update(position.x, position.z, camera, frameDt * 1000, crowdState, playerCars);
    this.ground?.update(position.x, position.z);
    // 壳体显隐跟着瓦片 LOD：LOD1（600m 外）不再加载壳，和"两馆的方盒替代壳"同源。
    this.applyShellVisibility();
// 连廊同理：跨接两端的瓦片都要是 LOD0，否则桥会连到已降级的盒子上。
    this.applyBridgeVisibility();
    // 室内（v3.2）：走到门口自动进、踩到出口地垫自动出；没有 `interiors[]` 时这一步直接返回。
    this.updateInterior(position);
    this.gdPropsController?.update(camera.position.x, camera.position.z);
    this.gdPropColliders?.update(position.x, position.z);
    this.applyInteriorCamera(camera, position);
    camera.getWorldDirection(this.hudDirection);
    const yaw = yawFromDirection(this.hudDirection.x, this.hudDirection.z);
    this.heroX = position.x;
    this.heroZ = position.z;
    this.heroYaw = yaw;
    if (this.hud) this.hud.update(position.x, position.z, yaw);
    this.nav?.update(position.x, position.z, yaw);
    this.phone?.update(position.x, position.z, yaw);
    this.onboarding?.tick();
    // T-085：玩家移动 ≥150m 才重分配（只重建塔楼/城中村的高模 + LOD，不动别的层）。
    if (this.kitPlanner && this.kitsEnabled && this.rapierRef && this.physics) {
      const next = this.kitPlanner.update([position.x, position.z]);
      if (next) {
        this.kitAllocation = next;
        this.kitReplans += 1;
        this.mountBudgetKits(this.rapierRef, this.physics);
      }
    }
    this.groundRoute?.update({ x: position.x, z: position.z }, frameDt);
    if (this.crowd) {
      this.crowd.update(position.x, position.z, frameDt, crowdState);
    }
    // T-125：背景车流（行人层之后）；玩家车坐标由 main 每帧写，撞上就停。
    if (this.traffic) {
      this.traffic.update(position.x, position.z, frameDt, { ...crowdState, playerCars });
    }
    this.follow?.tick();
    // 瓦片场景会流式加入新网格：B 风格每秒补一次（只处理还没换过的网格，开销很小）。
    if (this.styleB?.state.active) {
      const now = performance.now();
      if (now - this.styleBAt > 1000) { this.styleBAt = now; this.styleB.apply(this.group); }
    }
  }

  /**
   * 把立面自发光强度调到当前光照对应的值（0 / 0.6）。
   *
   * 为什么每帧比较而不是监听事件：光照状态由渲染器在 0.8s 过渡里逐帧推进，
   * 没有"切换完成"的事件可挂；比较两个数字再按需写入是零成本的。
   */
  private applyWindowEmissive(): void {
    if (!this.renderer) return;
    const lighting = this.renderer.getLightingState();
    const intensity = windowEmissiveIntensity(lighting);
    for (const material of this.facadeMaterials) {
      if (material.emissiveIntensity !== intensity) material.emissiveIntensity = intensity;
    }
    const glow = intensity * LOD1_NIGHT_GLOW;
    if (this.lod1Material && this.lod1Material.emissiveIntensity !== glow) this.lod1Material.emissiveIntensity = glow;
    // 材质 shader 跟着天气/时段走：夜里玻璃闪点收敛（让亮窗当主角），暴雨时积水更满、
    // 边缘波纹更大。用 current/target 两个状态判断，过渡期间也不会闪回。
    const active = (key?: string | null) => key ?? lighting.current;
    const nightish = lighting.current === 'night' || lighting.target === 'night';
    const stormish = (LIGHTING_PRESETS[active(lighting.current)]?.rain ?? 0) >= 0.5
      || (LIGHTING_PRESETS[active(lighting.target)]?.rain ?? 0) >= 0.5;
    const levelOf = (key?: string | null) => (key === 'night' ? 1 : key === 'dusk' ? 0.5 : 0);
    this.materialFx.setNight(nightish, Math.max(levelOf(lighting.current), levelOf(lighting.target)));
    this.materialFx.setRain(stormish);
  }

  /**
   * 水面法线流动：写 `normalMap.offset`（纹理单位），不重建几何/纹理、不发请求。
   *
   * 为什么用 `performance.now()` 而不是累加 dt：单帧掉帧时累加会漂移，
   * 绝对时间让两次采样的相位与真实时间一致；水平面是纯视觉层，不需要确定性物理时间。
   */
  private applyWaterNormal(): void {
    const material = this.waterMesh?.material;
    if (!material?.normalMap) return;
    const seconds = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    const [offsetX, offsetY] = waterNormalOffset(seconds);
    material.normalMap.offset.set(offsetX, offsetY);
  }

  /* ───────────────────── 室内（v3.2 口袋房间） ───────────────────── */

  /**
   * 门口标识（发光门框 + 地面箭头）。
   *
   * 只有 `data.interiors[]` 非空才建（其它场景/旧数据零影响）；门框是纯视觉层，
   * 不碰撞、不投影，材质是顶点色 Basic（不吃光，也没有贴图）。
   */
  private mountInteriors(rapier: Rapier, physics: PhysicsWorld): void {
    this.rapierRef = rapier;
    this.physics = physics;
    const baseInteriors = this.data.interiors ?? [];
    const existingIds = new Set(baseInteriors.map(i => i.buildingId));
    const pilotInteriors = (this.groundL2 && detectQualityTier().kind !== 'mobile')
      ? pilotRmInteriorsForScene(this.sceneKey, this.groundL2, existingIds)
      : [];
    const interiors = pilotInteriors.length ? [...baseInteriors, ...pilotInteriors] : baseInteriors;
    if (!interiors.length) return;
    this.interiors = interiors;
    const material = interiorPortalMaterial();
    this.materials.push(material);
    for (const interior of interiors) {
      const geometry = entrancePortalGeometry(interior);
      if (!hasVertices(geometry)) { geometry.dispose(); continue; }
      this.geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = 'city-interior-portal';
      mesh.userData.buildingId = interior.buildingId;
      mesh.visible = !this.destruction.isBuildingHidden(interior.buildingId);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.group.add(mesh);
      this.portalMeshes.push(mesh);
    }
  }

  /** 将 `CityDestructionStore` 同步到所有已挂城市图层的隐藏过滤与室内入口安全态。 */
  private syncDestructionState(): void {
    const hiddenProps = this.destruction.hiddenProps();
    const hiddenBuildings = this.destruction.hiddenBuildings();
    this.gdPropsController?.setHiddenFilter(hiddenProps, hiddenBuildings);
    this.gdPropColliders?.setHiddenFilter(hiddenProps, hiddenBuildings);
    for (const mesh of this.portalMeshes) {
      const buildingId = mesh.userData.buildingId as string | undefined;
      if (buildingId) mesh.visible = !this.destruction.isBuildingHidden(buildingId);
    }
    if (this.kitBudgetKits.length > 0 && this.kitAllocation && this.rapierRef && this.physics) {
      this.mountBudgetKits(this.rapierRef, this.physics);
    }
    if (this.interiorState === 'inside' && this.interiorIndex >= 0 && !this.pendingExit && !this.transition) {
      const current = this.interiors[this.interiorIndex];
      if (current && this.destruction.isBuildingHidden(current.buildingId)) {
        const probe = (window as unknown as { __interactDebug?: { read?: () => { heroPos?: number[] } } }).__interactDebug;
        const pos = probe?.read?.().heroPos ?? [current.portal.center[0], INTERIOR.pocketY + 0.9, current.portal.center[1]];
        this.leaveInterior(current, new THREE.Vector3(pos[0]!, pos[1]!, pos[2]!));
      }
    }
  }

  /**
   * 每帧检查"进/出室内"。
   *
   * 全自动（走到门口半径内就进、踩到房间里的出口地垫就出），**不新增按键映射**：
   * main.ts / index.html 是公共脊柱，本版不动。
   *
   * 状态机：
   * `outside` --(靠近 portal.radius)--> `entering` --(淡入 300ms)--> 传送 + 建房间 --> `inside`
   * `inside`  --(踩出口地垫)--------> `exiting`  --(淡出 300ms)--> 传送回门口外 2m --> `outside`
   */
  private updateInterior(position: THREE.Vector3): void {
    if (!this.interiors.length) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.transition) {
      if (now - this.transition.started < INTERIOR.fadeMs) return;
      const interior = this.interiors[this.transition.index]!;
      if (this.transition.phase === 'in') this.enterInterior(interior, position);
      else this.leaveInterior(interior, position);
      this.transition = null;
      if (this.interiorState !== 'entering') this.hideFade();
      return;
    }
    // 进入时角色刚体可能还没建好（页面刚加载）：保持黑屏、每帧重试传送，
    // 超过 5s 就放弃并回到 outside（不留下"人在街上、房间在 600m 下"的半成品）。
    if (this.interiorState === 'entering' && this.interiorIndex >= 0) {
      const since = this.pendingEnterSince ?? now;
      this.pendingEnterSince = since;
      const interior = this.interiors[this.interiorIndex]!;
      const entered = this.enterInterior(interior, position);
      if (entered) { this.pendingEnterSince = null; this.hideFade(); return; }
      if (now - since > 5000) {
        // 5s 还拿不到角色刚体：放弃这次进入，回到街上（不留下空转的房间）。
        this.pendingEnterSince = null;
        this.disposeInteriorRoom();
        this.interiorState = 'outside';
        this.interiorIndex = -1;
        this.hideFade();
      }
      return;
    }
    if (this.pendingExit) {
      const body = this.queryHeroBody(this.lastTeleport?.body ? { x: this.lastTeleport.body[0], y: this.lastTeleport.body[1], z: this.lastTeleport.body[2] } : { x: this.pendingExit.at.x, y: this.pendingExit.at.y, z: this.pendingExit.at.z });
      const moved = body ? this.teleportHero(this.pendingExit.at.x, this.pendingExit.at.y, this.pendingExit.at.z, body) : false;
      if (moved || Date.now() - this.pendingExit.since > 3000) this.finishLeaveInterior();
      return;
    }
    // 兜底：任何情况下人掉到地面以下（< -5m）就拉回门口——宁可他"闪一下"，
    // 也不能像实测那样一路掉到 -20633m（退出传送失败 + 房间碰撞已拆 = 自由落体）。
    if (this.interiorState === 'outside') {
      const body = this.queryHeroBody({ x: position.x, y: position.y, z: position.z });
      if (body && body.y < -5) {
        const interior = this.interiors[this.interiorIndex >= 0 ? this.interiorIndex : 0]!;
        const groundY = Number.isFinite(this.data.spawn?.[1]) ? this.data.spawn[1] : 0.12;
        const [gx, , gz] = portalExitPoint(interior);
        this.teleportHero(gx, groundY + 0.9, gz, body);
      }
    }
    if (this.interiorLockout) {
      // T-051（ds-1 查的根因）：退出传送后的前几帧，调用方传进来的 position 可能还是传送前的
      // 口袋房间坐标（离门口 >5.5m），会被误判成「已走远」立刻清锁，门外 2m 又在进入半径里 → 自动重进。
      // 先等 500ms 让位置追上真实门外点，再按距离清锁。
      if (now - this.interiorLockoutAt < 500) return;
      // 锁解除：走出所有门口半径 +1.5m。
      const clear = this.interiors.every(interior => {
        const dx = position.x - interior.portal.center[0];
        const dz = position.z - interior.portal.center[1];
        const radius = enterRadius(interior) + 1.5;
        return dx * dx + dz * dz > radius * radius;
      });
      if (clear) this.interiorLockout = false;
      return;
    }
    // 出口武装：进房后先走离地垫一次，之后踩上去才出（出生点与地垫重叠时不会来回弹）。
    if (this.interiorState === 'inside' && !this.interiorExitArmed && this.interiorIndex >= 0) {
      const interior = this.interiors[this.interiorIndex]!;
      if (exitPadDistance(interior, position) > INTERIOR.exitRadius + 1) this.interiorExitArmed = true;
    }
    // 实时 LOD（2026-12-09）：在房间里走动时按到家具的距离切档（走近切高模、走远切低模）。
    // 只在 inside 状态做 —— 在街上时家具已 dispose，没必要算。
    if (this.interiorState === 'inside' && this.interiorIndex >= 0) {
      this.updateInteriorLod(position);
    }
    this.updateDoorPrompt(position);
    const activeEntries = this.interiors
      .map((interior, index) => ({ interior, index }))
      .filter(entry => !this.destruction.isBuildingHidden(entry.interior.buildingId)
        || (this.interiorState === 'inside' && this.interiorIndex === entry.index));
    const currentMapped = this.interiorIndex >= 0
      ? activeEntries.findIndex(entry => entry.index === this.interiorIndex)
      : -1;
    const rawAction = interiorProximity(
      activeEntries.map(entry => entry.interior),
      position,
      this.interiorState,
      currentMapped,
      this.interiorExitArmed,
    );
    if (!rawAction) return;
    const mappedIndex = activeEntries[rawAction.index]?.index ?? -1;
    if (mappedIndex < 0) return;
    this.interiorIndex = mappedIndex;
    this.interiorState = rawAction.kind === 'enter' ? 'entering' : 'exiting';
    this.transition = { phase: rawAction.kind === 'enter' ? 'in' : 'out', started: now, index: mappedIndex };
    this.showFade();
  }

  /**
   * 门口提示（2026-11-25）：进入是"走到门口半径内自动进"，玩家不知道那里有门。
   * 在半径外 12m 内提示「走进 XX」，房间里离出口地垫 6m 内提示「走到地垫离开」。
   * 提示条由 main.ts 挂在 `window.__prompts`（城市不 import 渲染层的 DOM 模块）。
   */
  private updateDoorPrompt(position: THREE.Vector3): void {
    const prompts = (window as unknown as { __prompts?: { set(source: string, item: { text: string; priority?: number } | null): void } }).__prompts;
    if (!prompts) return;
    let item: { text: string; priority: number } | null = null;
    if (this.interiorState === 'outside' && !this.interiorLockout) {
      for (const interior of this.interiors) {
        if (this.destruction.isBuildingHidden(interior.buildingId)) continue;
        const d = Math.hypot(position.x - interior.portal.center[0], position.z - interior.portal.center[1]);
        if (d <= enterRadius(interior) + 12) {
          const name = this.data.buildings.find(building => building.id === interior.buildingId)?.name?.trim()
            || this.data.navLandmarks?.find(landmark => landmark.id === interior.buildingId)?.name || '大楼';
          item = { text: `走进 ${name}`, priority: 30 };
          break;
        }
      }
    } else if (this.interiorState === 'inside' && this.interiorIndex >= 0 && this.interiorExitArmed) {
      if (exitPadDistance(this.interiors[this.interiorIndex]!, position) <= 6) item = { text: '走到发光地垫离开', priority: 30 };
    }
    prompts.set('door', item);
  }

  /**
   * T-140：主线模式开局直接进房间（`?mode=mainline`），不播淡入。
   *
   * 角色刚体还没建好时返回 false（房间已经建好），由 main 每帧重试；
   * 只在 `outside` 才动手，绝不产生"state=inside、人还在街上"的半成品状态。
   */
  startInsideInterior(buildingId: string): boolean {
    if (this.destruction.isBuildingHidden(buildingId)) return false;
    const index = this.interiors.findIndex(interior => interior.buildingId === buildingId);
    if (index < 0) return false;
    if (this.interiorState === 'inside') return this.interiorIndex === index;
    if (this.interiorState !== 'outside') return false;
    this.interiorIndex = index;
    const probe = (window as unknown as { __interactDebug?: { read?: () => { heroPos?: number[] } } }).__interactDebug;
    const pos = probe?.read?.().heroPos ?? this.data.spawn;
    const from = new THREE.Vector3(pos[0]!, pos[1]!, pos[2]!);
    return this.enterInterior(this.interiors[index]!, from);
  }

  /** 进：建房间几何 + 独立 bake 房间碰撞 + 把角色传送进去。 */
  private enterInterior(interior: CityInterior, from: THREE.Vector3): boolean {
    if (this.interiorState === 'inside') return true;
    if (!this.interiorRoom) {
    const geometry = interiorRoomGeometry(interior);
    if (!hasVertices(geometry)) { geometry.dispose(); this.interiorState = 'outside'; return false; }
    // 房间几何是**房间局部**坐标；这里整体搬到口袋位置（门口正下方 600m），
    // 这样渲染 mesh 与 bake 出来的 trimesh 用同一批世界坐标顶点（同源），
    // 也不用给 mesh 单独设 position（省一类"几何与 mesh 各偏了一次"的坑）。
    geometry.translate(interior.portal.center[0], INTERIOR.pocketY, interior.portal.center[1]);
    const material = interiorRoomMaterial();
    this.materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'city-interior-room';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.interiorRoom = mesh;
    this.interiorRoomGeometry = geometry;

    // 自发光件（天花灯带/出口地垫/门洞箭头）：单独一份 Basic 材质几何。
    const glowGeometry = interiorGlowGeometry(interior);
    if (hasVertices(glowGeometry)) {
      const glowMaterial = interiorGlowMaterial();
      this.materials.push(glowMaterial);
      glowGeometry.translate(interior.portal.center[0], INTERIOR.pocketY, interior.portal.center[1]);
      const glow = new THREE.Mesh(glowGeometry, glowMaterial);
      glow.name = 'city-interior-glow';
      glow.castShadow = false;
      glow.receiveShadow = false;
      this.group.add(glow);
      this.interiorGlow = glow;
    } else {
      glowGeometry.dispose();
    }

    this.mountInteriorFurniture(interior);
    // 房间碰撞独立 bake：**不并进城市 trimesh**（退出时 removeCollider 单独拆）。
    if (this.rapierRef && this.physics) {
      const arrays = colliderArrays(geometry);
      this.interiorCollider = bakeTrimesh(this.rapierRef, this.physics.world, arrays.vertices, arrays.indices);
    }
    }
    const [x, y, z] = roomWorldPoint(interior, roomSpawnPoint(interior), 0.9);
    const teleported = this.teleportHero(x, y, z, from);
    if (!teleported) {
      // 角色刚体还没建好：把房间留着，下一帧重试传送（上层 5s 超时兜底回滚）。
      // 绝不能出现"state=inside、人还在街上、房间在 600m 下空转"这种半成品状态。
      return false;
    }
    this.interiorState = 'inside';
    this.interiorExitArmed = false;
    // 相机 boom：室内只有 9m 高、67m 见方，默认 6m 的第三人称吊臂会顶进墙里
    // （用户看到的就是"贴着一面模糊的墙"）。进房时收到 2.6m，退出还原。
    // 用 `__worldDebug.setDistance()`（main.ts 的公开调试口；city 模块已经在 wrap `read()`）。
    const debug = (window as unknown as { __worldDebug?: { read?: () => { camera?: { distance?: number } }; setDistance?: (d: number) => void } }).__worldDebug;
    if (this.exteriorBoom === null && debug?.read) {
      const distance = debug.read()?.camera?.distance;
      if (typeof distance === 'number') this.exteriorBoom = distance;
    }
    // 小房间（岗厦 6×7×3）装不下 2.6m 吊臂：镜头顶到天花后壁面背面剔除，只剩一块灰面。
    // 按房间最小边收吊臂（1.2–2.6m）；大堂/办公 hall 仍取 2.6。
    const loop = interior.room.rings[0] ?? [];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of loop) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const smallest = Math.min(maxX - minX, maxZ - minZ, roomHeight(interior));
    debug?.setDistance?.(Math.max(1.2, Math.min(2.6, smallest * 0.42)));
    return true;
  }

  /** 拆掉当前房间（几何/glow/灯/碰撞），供"传送失败回滚"与"退出"共用。 */
  private disposeInteriorRoom(): void {
    if (this.interiorCollider && this.physics) this.physics.world.removeCollider(this.interiorCollider, false);
    this.interiorCollider = null;
    this.interiorRoom?.removeFromParent();
    this.interiorRoom = null;
    this.interiorRoomGeometry?.dispose();
    this.interiorRoomGeometry = null;
    this.interiorGlow?.removeFromParent();
    this.interiorGlow = null;
    this.disposeInteriorFurniture();
  }

  /** 出：把角色送回门口外 2m，**传送成功之后**才拆房间（否则会在房间里掉下去）。 */
  private leaveInterior(interior: CityInterior, from: THREE.Vector3): void {
    // 出口 y 取**场景地面**（数据 spawn 的 y，或 0.12 兜底）——不能用房间坐标系的 y。
    const groundY = Number.isFinite(this.data.spawn?.[1]) ? this.data.spawn[1] : 0.12;
    const [x, , z] = portalExitPoint(interior);
    const y = groundY + 0.9;
    // 重试 3 次：角色刚体可能在退出那一帧还没回到物理世界（或刚传送过）。
    let moved = this.teleportHero(x, y, z, from);
    if (!moved) {
      // 传送失败时先别拆房间：保留地板，下一帧用"房间当前位置"再试。
      const body = this.queryHeroBody({ x, y: from.y, z: from.z })
        ?? this.queryHeroBody({ x: from.x, y: from.y, z: from.z });
      if (body) moved = this.teleportHero(x, y, z, { x: body.x, y: body.y, z: body.z } as THREE.Vector3);
    }
    this.pendingExit = moved ? null : { at: { x, y, z }, since: Date.now() };
    if (moved) this.finishLeaveInterior();
    else this.restoreCameraBoom();
  }

  /** 退出收尾：拆房间 + 落门外锁（`leaveInterior` 传送成功后才调）。 */
  private finishLeaveInterior(): void {
    this.disposeInteriorRoom();
    this.restoreCameraBoom();
    this.interiorState = 'outside';
    this.interiorIndex = -1;
    // 出口在门口 2m：先上锁，等玩家真的走开再允许再进入。
    this.interiorLockout = true;
    this.interiorLockoutAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.interiorExitArmed = false;
    this.pendingExit = null;
  }

  /**
   * 室内相机：进入后由 city 模块接管（main.ts 的第三人称吊臂在 600m 落差 + 9m 净高的房间里
   * 会顶进墙里）。main.ts 每帧先 `camera.update(heroPos)` 再 `city.update(...)`，
   * 所以这里写 camera 的位置在渲染前生效——**不需要改公共脊柱**；退出后不再写，控制器接管。
   */
  private applyInteriorCamera(camera: THREE.PerspectiveCamera | null, hero: THREE.Vector3 | null): void {
    if (!camera || this.interiorState !== 'inside') return;
    // T-139（Lead 2026-11-28）：办公 / 住宅（hall）交还给第三人称相机——这里每帧强写机位，
    // 玩家转镜头、缩放全都无效（实测 orbit 后矩阵逐值不变）。hall 房间 4.2m 净高，吊臂 2.6m +
    // boom 避障 + 室内地面射线（main.ts）已经够用；大堂（lobby）9–12m 两层通高、中间有柱阵，保留原机位。
    const current = this.interiors[this.interiorIndex];
    if (current?.room.style === 'hall') { this.interiorCameraAt = null; return; }
    const interior = this.interiors[this.interiorIndex] ?? this.interiors[0];
    if (!interior) return;
    // 2026-12-09 P0：机位必须用 `update()` 每帧传进来的**真实角色位置**。
    // 旧写法是 `lastTeleport.body → queryHeroBody(...)` 反查"离门口最近的那具 kinematic 胶囊"，
    // 但传送进房间后角色在 y=−600，反查只会命中街上最近的一具（NPC 也是 kinematic），
    // 相机就停在街面高度、只看到雾和地平线：家具/贴图/drawCall 全对，玩家什么都看不到
    // （旧 B7 只断言"截过图"，所以 20/20 一直是绿的）。
    if (!hero) return;
    const body = { x: hero.x, y: hero.y, z: hero.z };
    const ring = interior.room.rings[0] ?? [];
    let cx = 0, cz = 0;
    for (const [x, z] of ring) { cx += x; cz += z; }
    cx = interior.portal.center[0] + cx / Math.max(1, ring.length);
    cz = interior.portal.center[1] + cz / Math.max(1, ring.length);
    const doorDx = interior.portal.center[0] - cx, doorDz = interior.portal.center[1] - cz;
    const doorLength = Math.hypot(doorDx, doorDz) || 1;
    // 第一人称：相机贴在玩家胶囊上、沿门的法向侧移 6m，看向前台。
    // **不要**再把相机固定在房间中心——大厅 3×3 圆柱的正中那根就在中心点上，
    // 相机落进去就是一整屏灰墙（v3.2 的"室内全白"，见 handoff §5.1）。
    // 侧移是为了让中心柱不挡电梯厅与前台；玩家出生点在门口内侧，天然离柱 ≥4m。
    const perpX = -(doorDz / doorLength), perpZ = doorDx / doorLength;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    minX += interior.portal.center[0]; maxX += interior.portal.center[0];
    minZ += interior.portal.center[1]; maxZ += interior.portal.center[1];
    // 2026-11-30 T-077 观感：站立眼高 1.55m、侧移 4.5m、视线 1.35m。
    // 曾按 city-suite 接口①对净高≥14m 大厅抬视线到 5.2m，但与其新脚本"前台在前景"断言冲突
    // （17/19；抬视线后前台离开画面），故回退，保持 19/19；灯带/立面留作后续 art pass（见 T-077 卡）。
    const px = THREE.MathUtils.clamp(body.x + perpX * 4.5, minX + 2, maxX - 2);
    const pz = THREE.MathUtils.clamp(body.z + perpZ * 4.5, minZ + 2, maxZ - 2);
    camera.position.set(px, body.y + 1.55, pz);
    // 视线焦点：大堂/办公层看前台（房间中心偏 +16% 宽 / −12% 深），把柱阵/电梯厅/灯带带进画面。
    // 阅览厅（reading）例外：前台在 75×146 的整层平面里离书架 ~35m，按前台取景会把书架甩出画面
    // （2026-12-09 实测 NDC.x = 2.92，即书架在视锥外）。有家具的阅览厅直接看家具群质心——
    // 玩家进这间是为了看书，不是为了看空大厅。
    let deskX = cx + (maxX - minX) * 0.16;
    let deskZ = cz - (maxZ - minZ) * 0.12;
    if (current?.room.style === 'reading' || current?.room.style === 'gallery') {
      const furniture = interior.furniture ?? [];
      if (furniture.length) {
        let fx = 0, fz = 0;
        for (const item of furniture) { fx += item.x; fz += item.z; }
        deskX = interior.portal.center[0] + fx / furniture.length;
        deskZ = interior.portal.center[1] + fz / furniture.length;
      }
    }
    camera.lookAt(deskX, body.y + 1.35, deskZ);
    this.interiorCameraAt = [camera.position.x, camera.position.y, camera.position.z];
    this.interiorRoomGeometry?.computeBoundingBox();
    const box = this.interiorRoomGeometry?.boundingBox ?? null;
    this.interiorBoard = box
      ? [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z]
      : null;
  }

  /** 读离 `near` 最近的 kinematic 胶囊（玩家）。 */
  private queryHeroBody(near: { x: number; y: number; z: number }): { x: number; y: number; z: number } | null {
    const world = this.physics?.world;
    if (!world) return null;
    let found: { x: number; y: number; z: number } | null = null;
    let best = Infinity;
    (world as unknown as { forEachRigidBody?: (cb: (b: any) => void) => void }).forEachRigidBody?.((b: any) => {
      if (!b.isKinematic() || b.numColliders() < 1) return;
      const tr = b.translation();
      const distance = Math.hypot(tr.x - near.x, tr.y - near.y, tr.z - near.z);
      if (distance < best) { best = distance; found = { x: tr.x, y: tr.y, z: tr.z }; }
    });
    return found;
  }

  /** T-083：春笋夜间竖向波浪（B 亮窗）。main 每帧把相位写进来。 */
  setSpringWave(
    center: readonly [number, number], radius: number, height: number,
    phase: { active: boolean; front: number; gain: number },
  ): void {
    this.materialFx.setSpringWave(center, radius, height,
      phase.active ? phase.front : 0, phase.active ? phase.gain : 0);
  }

  /** 退出室内时把相机 boom 还原成进来之前的距离（默认 6m）。 */
  private restoreCameraBoom(): void {
    if (this.exteriorBoom === null) return;
    const debug = (window as unknown as { __worldDebug?: { setDistance?: (d: number) => void } }).__worldDebug;
    debug?.setDistance?.(this.exteriorBoom);
    this.exteriorBoom = null;
  }

  /**
   * 把角色传送到世界坐标（反查最近的 kinematic 胶囊刚体，见 `interior.ts`）。
   *
   * 为什么反查而不是拿 `CharacterController`：`main.ts` 是公共脊柱，本版不改；
   * 而角色控制器创建的是一具 `kinematicPositionBased` 刚体，`PhysicsWorld.world` 公开。
   * 反查失败就放弃进入（返回 false）——宁可走不进去，也不要把角色传到半空。
   */
  /**
   * 查某点的地形高度（世界坐标）。没有地形返回 `null`。
   *
   * 只查已加载的瓦片：未加载的片意味着玩家也不在那儿，
   * 用 `null` 让调用方回退到原行为，比返回 0 安全（0 会把玩家埋进山脚）。
   */
  private terrainHeightAt(x: number, z: number): number | null {
    const streamer = this.streamer as unknown as {
      terrainAt?: (x: number, z: number) => number | null;
    } | null;
    return streamer?.terrainAt?.(x, z) ?? null;
  }

  /**
   * 已预取地形片的最低高度。没有地形返回 0。
   *
   * 用途：把 `horizon-ground` 压到山脚之下，避免它从山顶俯视时盖住山体。
   */
  private terrainMinHeight(tiled: { preloaded: ReadonlyMap<string, { terrain?: { heights: number[] } }> }): number {
    let lowest = 0;
    for (const payload of tiled.preloaded.values()) {
      const heights = payload.terrain?.heights;
      if (!heights?.length) continue;
      for (const value of heights) {
        if (value < lowest) lowest = value;
      }
    }
    return lowest;
  }

  private teleportHero(x: number, y: number, z: number, near: { x: number; y: number; z: number }): boolean {
    const world = this.physics?.world;
    if (!world) return false;
    // 有地形时，y 必须按**目标点**的地形高度算，不能用出生点的 y。
    //
    // 为什么（2026-12-08 实测）：原来的调用方传的是 `data.spawn[1] + 0.95`（出生点高度）。
    // 平地城市没问题，但山地场景里出生点在山脚（16m）、主峰在 897m——
    // 传到主峰时角色被放进 y=17，也就是**山体内部**，于是直接穿下去掉进虚空。
    // 导航传送、室内进出、主线开局都走这条路径，所以必须在这里修，而不是改调用方。
    //
    // 2026-12-14（B 阶段走行验收）：**光靠 DEM 双线性高度还不够**。地形碰撞面是三角面插值，
    // 双线性在陡片上会比三角面低——梧桐山 tile 3_4 实测低 1.21m，超过 0.95m 余量，
    // 角色一出生就在碰撞面下 0.26m，直接掉穿（`verify-mountain-walkable` 1/4 就是这条）。
    // 所以再把"向下射线打到真实碰撞面"作为下界：取两者较高者，保证至少高 0.95m。
    // 射线用 `PhysicsWorld.groundHeightAt`（与贴地判定同一套 CHARACTER→WORLD_STATIC|PROP 过滤）。
    const bilinearY = this.terrainHeightAt(x, z);
    let targetY = bilinearY === null ? y : bilinearY + 0.95;
    const surface = this.physics?.groundHeightAt(x, z, targetY + 60, 240) ?? null;
    if (surface) targetY = Math.max(targetY, surface.y + 0.95);
    const ok = teleportKinematicNear(world, { x: near.x, y: near.y, z: near.z }, { x, y: targetY, z });
    let body: [number, number, number] | null = null;
    (world as unknown as { forEachRigidBody?: (cb: (b: any) => void) => void }).forEachRigidBody?.((b: any) => {
      if (body || !b.isKinematic()) return;
      const tr = b.translation();
      body = [tr.x, tr.y, tr.z];
    });
    this.lastTeleport = { ok, target: [x, y, z], body };
    // 传送是离散事件：镜头必须立即对齐（camera.snapTo），否则会从旧位置飞 5s，
    // 室内只有 6×7m 时那 5s 里看到的全是穿墙/天空。main 提供钩子。
    if (ok) {
      (window as unknown as { __cityCameraSnap?: (pos: { x: number; y: number; z: number }) => void })
        .__cityCameraSnap?.({ x, y, z });
    }
    return ok;
  }

  /** 黑屏淡入/淡出（0.6s 合计）。DOM 节点由这里自建，不动 index.html。 */
  private ensureFade(): HTMLElement | null {
    if (this.fadeEl) return this.fadeEl;
    if (typeof document === 'undefined') return null;
    const element = document.createElement('div');
    element.id = 'city-interior-fade';
    element.style.cssText = 'position:fixed;inset:0;background:#04070a;opacity:0;pointer-events:none;' +
      'transition:opacity 300ms ease;z-index:60';
    document.body.appendChild(element);
    this.fadeEl = element;
    return element;
  }

  private showFade(): void {
    const element = this.ensureFade();
    if (!element) return;
    element.style.display = 'block';
    element.style.opacity = '1';
  }

  private hideFade(): void {
    if (!this.fadeEl) return;
    // 先淡出，再彻底隐藏：只把 opacity 写 0 的话，元素仍在上层（pointer-events:none 不影响观感，
    // 但一旦 CSS 过渡没跑起来就是"整屏白/黑"的元凶）。`display:none` 是二保险。
    this.fadeEl.style.opacity = '0';
    this.fadeEl.style.display = 'none';
  }
  dispose(): void {
this.explorerDispose?.();
    this.explorerDispose = null;
    this.hud?.dispose();
    this.hud = null;
    this.nav?.dispose();
    this.nav = null;
    delete (window as unknown as { __navDebug?: unknown }).__navDebug;
    delete (window as unknown as { __materialFx?: unknown }).__materialFx;
    this.phone?.dispose();
    this.onboarding?.dispose();
    this.onboarding = null;
    this.groundRoute?.dispose();
    this.groundRoute = null;
    this.follow?.dispose();
    this.styleB?.restore();
    this.styleB = null;
    this.propLayer?.dispose();
    this.propLayer = null;
    this.greetBenchLayer?.dispose();
    this.greetBenchLayer = null;
    this.parked?.dispose();
    this.parked = null;
    this.markings = null;
    for (const key of ['__propsDebug', '__markingsDebug', '__parkedDebug', '__seatsDebug']) delete (window as unknown as Record<string, unknown>)[key];
    delete (window as unknown as { __towerKitDebug?: unknown }).__towerKitDebug;
    delete (window as unknown as { __residentialKitDebug?: unknown }).__residentialKitDebug;
    delete (window as unknown as { __officeKitDebug?: unknown }).__officeKitDebug;
    delete (window as unknown as { __landmarkDebug?: unknown }).__landmarkDebug;
    delete (window as unknown as { __styleDebug?: unknown }).__styleDebug;
    this.follow = null;
    delete (window as unknown as { __followDebug?: unknown }).__followDebug;
    delete (window as unknown as { __groundRouteDebug?: unknown }).__groundRouteDebug;
    delete (window as unknown as { __onboardingDebug?: unknown }).__onboardingDebug;
    if (typeof document !== 'undefined') delete document.documentElement.dataset['hudText'];
    this.phone = null;
    delete (window as unknown as { __phoneDebug?: unknown }).__phoneDebug;
    delete (window as unknown as { __cityTeleport?: unknown }).__cityTeleport;
    // 先拆流式图层：它自己持有 tile geometry 与 250m 碰撞体（不能落进台账之外）。
    this.streamer?.dispose();
    this.streamer = null;
    this.ground?.dispose();
    this.ground = null;
    this.destructionUnsub?.();
    this.destructionUnsub = null;
    this.debugRestore?.();
    this.debugRestore = null;
    if (this.physics) for (const collider of this.colliders) this.physics.world.removeCollider(collider, false);
    this.colliders = [];
    // 室内：房间几何/碰撞/门口标识/黑屏节点都要在这里清干净（进入时才建）。
    if (this.interiorCollider && this.physics) this.physics.world.removeCollider(this.interiorCollider, false);
    this.interiorCollider = null;
    this.interiorRoom?.removeFromParent();
    this.interiorRoom = null;
    this.interiorRoomGeometry?.dispose();
    this.interiorRoomGeometry = null;
    this.interiorGlow?.removeFromParent();
    this.interiorGlow = null;
    for (const light of this.interiorLights) { light.removeFromParent(); light.dispose(); }
    this.interiorLights = [];
    for (const mesh of this.portalMeshes) mesh.removeFromParent();
    this.portalMeshes = [];
    this.fadeEl?.remove();
    this.fadeEl = null;
    this.releaseBudgetKits();
    this.kitPlanner = null;
    this.kitAllocation = null;
    this.kitBudgetKits = [];
    this.kitMassingCache.clear();
    delete (window as unknown as { __kitBudgetDebug?: unknown }).__kitBudgetDebug;
    this.crowd?.dispose();
    this.crowd = null;
    this.traffic?.dispose();
    this.traffic = null;
    this.trafficPlayerCar = null;
    this.trafficOverride = null;
    delete (window as unknown as { __trafficDebug?: unknown }).__trafficDebug;
    delete (window as unknown as { __crowdDebug?: unknown }).__crowdDebug;
    delete (window as unknown as { __gdPropsDebug?: unknown }).__gdPropsDebug;
    this.gdPropsController = null;
    this.gdPropColliders?.dispose();
    this.gdPropColliders = null;
    for (const mesh of this.zsmlMeshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.zsmlMeshes = [];
    for (const mesh of this.kitMeshes) {
      mesh.removeFromParent();
      // InstancedMesh 的 instanceMatrix 是独立 GPU buffer，removeFromParent 不会释放。
      mesh.dispose();
    }
    this.kitMeshes = [];
    this.disposeInteriorFurniture();
    this.towerKitStats = null;
    this.villageKitStats = null;
    this.residentialKitStats = null;
    this.officeKitStats = null;
    this.landmarkPlans = [];
    this.landmarkStats = [];
    delete (window as unknown as { __villageKitDebug?: unknown }).__villageKitDebug;
    if (this.renderer && this.fogBefore) this.renderer.scene.fog = this.fogBefore;
    this.fogBefore = null;
    this.horizon?.dispose();
    this.horizon = null;
    this.geometries.forEach(geometry => geometry.dispose());
    this.materials.forEach(material => material.dispose());
    this.kitAssets.clear();
    if (this.renderer && this.environmentTarget) this.renderer.scene.environment = this.previousEnvironment;
    this.environmentTarget?.dispose();
    this.environmentTarget = null;
    this.previousEnvironment = null;
    this.reflectionMaterials = [];
    this.facadeMaterials = [];
    this.lod1Material = null;
    this.waterMesh = null;
    this.shellGroup = null;
    this.shellTileIds = [];
    this.bridgeMesh = null;
    this.bridgeTileIds = [];
    this.seaBridgeMesh = null;
    this.textures.forEach(texture => texture.dispose());
    this.textures = [];
    // 外部贴图单独释放：它们不在 `this.textures` 台账里（由 registry 持有）。
    disposePbrRegistry(this.pbr);
    this.geometries = [];
    this.materials = [];
    this.group.clear();
    this.group.removeFromParent();
    this.panel?.remove();
    this.panel = null;
    this.panelReopen?.remove();
    this.panelReopen = null;
    this.flyHint?.remove();
    this.flyHint = null;
    if (this.panelTimer !== null) { window.clearTimeout(this.panelTimer); this.panelTimer = null; }
    this.renderer = null;
    this.physics = null;
  }
}

export interface LoadCityOptions {
  /** 测试用：覆盖 `location.search`（默认读浏览器地址栏）。 */
  search?: string;
  /** 测试用：覆盖 `document.baseURI`；node 里默认 `http://localhost/`。 */
  baseURI?: string;
  /** 测试用：覆盖 `fetch`（合成 fixture 用内存表）。 */
  fetch?: typeof fetch;
  /** 测试用：跳过真实贴图加载（node 没有 DOM canvas / Image）。 */
  surfaces?: SurfaceAssets;
  /** 测试用：直接给外部贴图，跳过文件加载。 */
  pbr?: PbrRegistry;
}

/**
 * 瓦片索引 → `CityData`（只用于信息卡 / 出生相机朝向 / 全局图层）。
 *
 * 为什么造一份近似 `CityData`：`main.ts`（公共脊柱）读 `city.data.landmarks` 与
 * `city.data.buildings` 算出生朝向，`CityScene` 的冻结接口也以 `CityData` 为数据源。
 * 瓦片里没有逐楼清单，所以 `buildings` 只放**索引带上真实轮廓的地标**，
 * 总建筑数由 `counts` 补（`cityInfoText(data, counts)`）；`roads=[]` 由瓦片负责。
 */
export function cityDataFromIndex(index: CityTileIndex): CityData {
  const landmarks = [...(index.landmark ? [index.landmark] : []), ...(index.landmarks ?? [])];
  const buildings: CityBuilding[] = [];
  for (const landmark of landmarks) {
    if (landmark.rings?.length) {
      buildings.push({
        id: landmark.id, name: landmark.name, height: landmark.height,
        // 索引里的地标都是核验高度（OSM 轮廓 + CTBUH），与单 JSON 的标记一致。
        heightSource: 'ctbuh', rings: landmark.rings,
      });
    }
  }
  const street = index.street ?? { pavingHeight: 0.12, paving: [], placements: [] };
  return {
    version: 1,
    name: index.name,
    origin: index.origin,
    bounds: index.bounds,
    spawn: index.spawn,
    buildings,
    roads: [],
    street,
    attribution: index.attribution,
    ...(index.landmark ? { landmark: landmarkShallow(index.landmark) } : {}),
    ...(index.landmarks ? { landmarks: index.landmarks.map(landmarkShallow) } : {}),
    ...(index.water ? { water: index.water } : {}),
    // 跨海大桥是全局视觉层：漏传就等于瓦片路径没有桥（与 `bridges` 漏 `ends` 同一个坑）。
    ...(index.seaBridge ? { seaBridge: index.seaBridge } : {}),
    // 高架/隧道同样是整城一份：漏传 = 瓦片路径完全没有 city-elevated（本轮实测踩到）。
    ...(index.elevated ? { elevated: index.elevated } : {}),
    // 室内（v3.2）：漏传就等于瓦片路径没有门/没有房间，`read().interior.count` 还会是 0。
    ...(index.interiors ? { interiors: index.interiors } : {}),
    // 导航清单（v3.3）：漏传 = 瓦片场景的导航只剩 landmark 级条目（南山实测只有 2 条）。
    ...(index.navLandmarks ? { navLandmarks: index.navLandmarks } : {}),
    // 出界远景层（W-037）：漏传 = 瓦片路径没有 city-skyline（远景塔整块消失）。
    // 索引里没有就空数组——`mountSkyline()` 见空不建 mesh，与单 JSON 空数据路径一致。
    skylineLandmarks: index.skylineLandmarks ?? [],
    ...(index.note ? { note: index.note } : {}),
  };
}

/** 索引里的地标 → 冻结的 `CityLandmark`（去掉只给相机朝向用的 `rings`）。 */
function landmarkShallow(landmark: CityIndexLandmark): CityLandmark {
  return {
    id: landmark.id, name: landmark.name, height: landmark.height,
    ...(landmark.profile ? { profile: landmark.profile } : {}),
    ...(landmark.kind ? { kind: landmark.kind } : {}),
    ...(landmark.shell ? { shell: landmark.shell } : {}),
    // `kind: 'towers'`：连廊与两端轮廓都要带到 `CityData`，否则瓦片路径既没桥也没楼。
    ...(landmark.bridges ? { bridges: landmark.bridges } : {}),
    ...(landmark.ends ? { ends: landmark.ends } : {}),
  };
}

/**
 * 加载一个街区：**先探测瓦片索引**，404 或 `?tiles=0` 回退单 JSON。
 *
 * 顺序是契约的一部分：
 * 1. `?tiles=0` → 不发索引请求，直接单 JSON（排障/对照用）；
 * 2. `assets/city/<scene>/index.json` 200 **且是 JSON** → 走瓦片；404 → 单 JSON；
 *    200 但不是 JSON（Vite/SPA 把缺失文件回退成 index.html）等价于"没有瓦片"，回退单 JSON；
 *    其它非 2xx 抛错（索引在但坏了要立刻暴露，不能悄悄换成单 JSON 掩盖烘焙问题）；
 * 3. 瓦片路径在返回前 **await 出生 3×3 预取**，`mount()` 才能保持同步。
 */
export async function loadCity(scene: CitySceneKey = 'futian', options: LoadCityOptions = {}): Promise<CityScene> {
  const search = options.search ?? (typeof location !== 'undefined' ? location.search : '');
  const baseURI = options.baseURI ?? (typeof document !== 'undefined' ? document.baseURI : 'http://localhost/');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const surfacesPromise = options.surfaces ? Promise.resolve(options.surfaces) : loadSurfaceAssets();
  // 外部贴图（Tripo 手工贴图）：**并行加载、缺失即跳过**。
  // 不 await 进关键路径的失败分支——一张贴图缺失绝不能拖垮整城加载。
  const pbrPromise = options.pbr ? Promise.resolve(options.pbr) : loadPbrRegistry();
  if (new URLSearchParams(search).get('tiles') !== '0') {
    const indexUrl = new URL(`assets/city/${scene}/index.json`, baseURI);
    const response = await fetchImpl(indexUrl.href);
    if (response.ok) {
      // 开发服务器会把不存在的 assets 路径回退成 index.html（200 text/html）。
      // 这不是"瓦片索引坏了"，只是这个街区还没烘焙瓦片；必须回退单 JSON。
      const contentType = response.headers?.get?.('content-type') ?? 'application/json';
      if (contentType.includes('json')) {
        const index = parseCityIndex(await response.json());
        if (index.scene !== scene) throw new Error(`瓦片索引场景不符：期望 ${scene}，索引写的是 ${index.scene}`);
        const preloaded = await prefetchSpawnTiles(index, {
          loadJson: (url: string) => fetchTileJson(url, fetchImpl),
          baseUrl: indexUrl.href,
        });
        if (preloaded.size === 0) throw new Error(`瓦片索引缺少出生点附近的瓦片（${scene}）`);
        const city = new CityScene(cityDataFromIndex(index), await surfacesPromise, scene,
          { index, preloaded }, await pbrPromise);
        const [hud, groundL2] = await Promise.all([
          loadHud(scene, baseURI, fetchImpl),
          detectQualityTier().kind === 'mobile' ? Promise.resolve(null) : loadGroundL2(scene, baseURI, fetchImpl),
        ]);
        city.hud = hud;
        city.groundL2 = groundL2;
        city.kitRegistry = await loadKitRegistry('assets/city/kit/registry.json', fetchImpl);
        // T-034：瓦片场景在 ?style=b 下也要有街道设施——只补 street 件，不动立面/屋顶策略。
        // T-052 / T-086（Lead 2026-11-28）：瓦片路径的塔楼 / 城中村拼楼器也要资产，
        // 和单 JSON 路径同一条门：B 风格 + 桌面档才下 tw_ / uv_，其它档逐字节不变。
        const tileKitAssets = typeof location !== 'undefined' && styleFromUrl(location.search) === 'b'
          && detectQualityTier().kind === 'desktop';
        const loadGdKitAssets = city.groundL2 !== null && typeof document !== 'undefined';
        const existingTileInteriorIds = new Set((city.data.interiors ?? []).map(i => i.buildingId));
        const hasRmInteriors = detectQualityTier().kind !== 'mobile' && (
          (city.data.interiors?.some(i => Boolean(i.room.template)) ?? false)
          || (city.groundL2 !== null && pilotRmInteriorsForScene(scene, city.groundL2, existingTileInteriorIds).length > 0)
        );
        city.kitAssets = await loadKitAssets(city.kitRegistry, 'assets/city/kit/', {
          filter: id => ['lamp', 'pole', 'bin', 'hydrant', 'bench', 'tree'].includes(id)
            || (loadGdKitAssets && (isGuangdongPropModule(id) || isLingnanQilouModule(id)))
            || (tileKitAssets && (id.startsWith('tw_') || id.startsWith('uv_')))
            // T-090 地标配方件：与单 JSON 路径同一道门（B 风格 + 桌面档）。
            || (tileKitAssets && id.startsWith('lm_'))
            // W-024：临街面板件 / facade 件（与单 JSON 路径同门）。
            || (tileKitAssets && (id.startsWith('cs_') || id.startsWith('crt_') || id.startsWith('pol_')))
            // T-139：室内家具（五件共约 49KB），所有档都下——进房才实例化。
            // 2026-12-09 W-004：zsml_*（中山纪念图书馆书架+书脊）同一档位口径。
            // 2026-12-18 Batch 3：rm_* 22 件只在有 rm_ 模板房间/试点的桌面场景加载。
            || (id.startsWith('rm_') ? hasRmInteriors : isInteriorFurniture(id))
            // 2026-12-10（Lead）：瓦片路径也要 zsml 整栋外壳（W-009/W-018 的 podium/louver/
            // corner/roof/entrance/plaza）。以前这里只下室内家具，`?scene=zhongshan` 走瓦片路径，
            // 于是 3,812 个实例、40 万三角的拼装**根本没挂**，楼在游戏里退化成原体块——
            // 而 verify-zsml-building 只算配方数学，全绿也发现不了（审计 #3 说的就是这个）。
            || (id.startsWith('zsml_') && !isInteriorFurniture(id)),
        });
        // 配方同样要在瓦片路径加载：`zsmlPlans` 为空时 mountZsmlBuildings 会**静默 return**。
        city.zsmlPlans = await loadZsmlPlans(city.kitRegistry, scene, fetchImpl, baseURI);
        // 2026-12-10（Lead）：地标配方同理。以前瓦片路径没有 loadLandmarkPlans，
        // `?scene=futian` 里平安金融中心等 lm_ 地标也是原体块（与 zsml 那个坑同源）。
        city.landmarkPlans = await loadLandmarkPlans(city.kitRegistry, city.data, fetchImpl, baseURI);
        return city;
      }
    } else if (response.status !== 404) {
      // 404 = 这个街区还没烘焙瓦片（契约允许的回退）；其它状态码是故障，抛出来。
      throw new Error(`街区瓦片索引加载失败（${scene}，HTTP ${response.status}）`);
    }
  }
  if (TILE_ONLY_SCENES.has(scene)) {
    throw new Error(`街区 ${scene} 只有瓦片索引，没有单 JSON fallback（?tiles=0 不可用）`);
  }
  const response = await fetchImpl(new URL(`assets/city/${scene}.json`, baseURI).href);
  if (!response.ok) throw new Error(`街区数据加载失败（${scene}，HTTP ${response.status}）`);
  const data = parseCityData(await response.json());
  const city = new CityScene(data, await surfacesPromise, scene, undefined, await pbrPromise);
  const [hud, groundL2] = await Promise.all([
    loadHud(scene, baseURI, fetchImpl),
    detectQualityTier().kind === 'mobile' ? Promise.resolve(null) : loadGroundL2(scene, baseURI, fetchImpl),
  ]);
  city.hud = hud;
  city.groundL2 = groundL2;
  city.kitRegistry = await loadKitRegistry('assets/city/kit/registry.json', fetchImpl);
  // 作者化 kit：单 JSON 路径**装好资产再 mount**（mount 是同步的，不能边挂边等下载）。
  // 接店面 + 屋顶件 + 街道设施（T-034：props 层改用注册表 GLB）；塔楼件只在 B 风格加载。
  const towerKitAssets = typeof location !== 'undefined' && styleFromUrl(location.search) === 'b'
    && detectQualityTier().kind === 'desktop';
  const loadGdKitAssets = city.groundL2 !== null && typeof document !== 'undefined';
  const existingInteriorIds = new Set((city.data.interiors ?? []).map(i => i.buildingId));
  const hasRmInteriors = detectQualityTier().kind !== 'mobile' && (
    (city.data.interiors?.some(i => Boolean(i.room.template)) ?? false)
    || (city.groundL2 !== null && pilotRmInteriorsForScene(scene, city.groundL2, existingInteriorIds).length > 0)
  );
  city.kitAssets = await loadKitAssets(city.kitRegistry, 'assets/city/kit/', {
    filter: id => id === 'shopfront_a' || id.startsWith('roof_') || (id.startsWith('rm_') ? hasRmInteriors : isInteriorFurniture(id)) || (towerKitAssets && id.startsWith('tw_'))
      || (loadGdKitAssets && (isGuangdongPropModule(id) || isLingnanQilouModule(id)))
      || (towerKitAssets && id.startsWith('uv_'))
      // T-064：住宅拼楼器，同一条 B 风格 + 桌面档门。
      || (towerKitAssets && id.startsWith('rs_'))
      // W-024：临街面板件 cs_*（骑楼/卷帘/篷/招牌/上层窗）与 facade 件 crt_/pol_，
      // 以前**从没下载过**，所以 street-kit-builder 的 plan 结果永远挂不上（等于死代码）。
      || (towerKitAssets && (id.startsWith('cs_') || id.startsWith('crt_') || id.startsWith('pol_')))
      // T-090：地标配方件（lm_），同一条 B 风格 + 桌面档门。
      || (towerKitAssets && id.startsWith('lm_'))
      || ['lamp', 'pole', 'bin', 'hydrant', 'bench', 'tree'].includes(id),
  });
  // T-090：地标配方（从注册表的 landmark/<id>/ 路径反推），楼不在本街区的不进表。
  city.landmarkPlans = await loadLandmarkPlans(city.kitRegistry, data, fetchImpl, baseURI);
  // 2026-12-09 W-009：zsml 整栋拼装配方（中山纪念图书馆）。
  city.zsmlPlans = await loadZsmlPlans(city.kitRegistry, scene, fetchImpl, baseURI);
  return city;
}

/** `HUD_SCENES` 里的街区读 `hud.json`；其它街区直接返回 null，不发请求。 */
async function loadHud(scene: CitySceneKey, baseURI: string, fetchImpl: typeof fetch): Promise<CityHud | null> {
  if (!HUD_SCENES.has(scene) || typeof document === 'undefined') return null;
  const response = await fetchImpl(new URL(`assets/city/${scene}/hud.json`, baseURI).href);
  if (!response.ok) throw new Error(`街区 HUD 数据加载失败（${scene}，HTTP ${response.status}）`);
  return new CityHud(parseHudData(await response.json()));
}

/**
 * `GROUND_L2_SCENES` 里的街区读 `assets/city/ground-l2/<scene>.json`；
 * Vite 开发模式下若 URL 带 `?localPoi=1` 且街区在 `LOCAL_POI_SCENES` 内，优先读 `__local-poi/<scene>.json`（允许本地非分发合规审计），
 * 缺失或校验异常时回退到公开 `GROUND_L2_SCENES` 路径。
 */
export async function loadGroundL2(
  scene: CitySceneKey,
  baseURI: string,
  fetchImpl: typeof fetch,
): Promise<GroundL2Data | null> {
  const useLocalPoi =
    typeof location !== 'undefined'
    && Boolean(import.meta.env?.DEV)
    && new URLSearchParams(location.search).get('localPoi') === '1'
    && LOCAL_POI_SCENES.has(scene);

  if (useLocalPoi) {
    try {
      const response = await fetchImpl(new URL(`__local-poi/${scene}.json`, baseURI).href);
      if (response.ok) {
        const contentType = response.headers?.get?.('content-type') ?? 'application/json';
        if (contentType.includes('json')) {
          return parseGroundL2(await response.json(), { allowLocalDev: true });
        }
      }
    } catch (error) {
      console.warn(`[ground-l2] localPoi 加载失败，回退到公开数据（${scene}）：`, error);
    }
  }

  if (!GROUND_L2_SCENES.has(scene)) return null;
  try {
    const response = await fetchImpl(new URL(`assets/city/ground-l2/${scene}.json`, baseURI).href);
    if (!response.ok) {
      console.warn(`[ground-l2] 跳过加载 ${scene}（HTTP ${response.status}）`);
      return null;
    }
    const contentType = response.headers?.get?.('content-type') ?? 'application/json';
    if (!contentType.includes('json')) {
      console.warn(`[ground-l2] 跳过加载 ${scene}（非 JSON 响应：${contentType}）`);
      return null;
    }
    return parseGroundL2(await response.json());
  } catch (error) {
    console.warn(`[ground-l2] 加载或校验失败（${scene}）：`, error);
    return null;
  }
}

/**
 * @deprecated 兼容旧调用方（`?scene=futian` 时代只有这一个入口）。
 * 新代码用 `loadCity('futian')`；保留它是因为 main.ts / 验证脚本可能还按名字引用。
 */
export function loadFutian(): Promise<CityScene> {
  return loadCity('futian');
}
