import type { BuildingKind, CityBuilding, CityMassing, CityRoad, Point2 } from './data';
import { stableHash } from './materials';

/**
 * 形体语法（massing grammar）：把"一栋楼的轮廓 + 高度"变成一组**可 loft 的环**。
 *
 * 为什么单独一个文件：`geometry.ts` 已经 1,700 行，形体规则还要被屋顶细节
 * （`roofGeometry`）、测试和未来的 LOD 复用。这里只做**纯数据推导**（不 import three），
 * 所以可以脱离 WebGL 单测；`geometry.ts` 只负责把环变成三角形。
 *
 * 两条派生路径，优先级从高到低：
 * 1. **数据驱动**（`building.massing.tiers`）：地标按参考图/图纸写死的分段，可带
 *    `rotate`（扭转）、`crown`（六种塔冠）、`spire`（桅杆）、`fin`（竖鳍）。
 *    **它压过 `landmark.profile` 的收分曲线**——照片分析比旧的单轴收分更可信。
 * 2. **hash 兜底**（`massingTiers()`）：没有 `massing` 的楼按 `stableHash(id)` + `kind`
 *    生成退台/塔冠/裙房。12,194 栋靠这条，所以它必须**便宜且确定**。
 *
 * 确定性是硬约束（用户要求「每栋超高层都要独特」同时「刷新不变」）：
 * 这里没有 `Math.random`，所有差异都来自 `stableHash` 与数据字段。
 */

/** 形体分层参数。改这些数要同时跑三角预算（`massing.test.ts`）与视觉验收。 */
export const MASSING = {
  /** 低于这个高度不做任何形体增强（低层建筑加细节反而假）。 */
  minHeight: 24,
  /** 起算退台的高度。 */
  setbackFrom: 50,
  /** 塔冠起算高度。 */
  crownFrom: 100,
  /** >这个高度的楼给桅杆/擦窗机（视觉件，见 `roofPlan().mast`）。 */
  spireFrom: 200,
  /** 50m 以下按"裙房 + 主体"处理。 */
  podiumTo: 50,
  /**
   * hash 路径的裙房外扩上限。**1.06**（Lead 2026-11-23 裁决）：福田实测楼间距只有 2–4m，
   * 1.18× 的裙房会把楼连成一片。显式 `massing.tiers` 的地标不走这里（照片是依据，
   * 允许 1.0–1.5），只有 12k 栋 hash 楼受这条约束。
   */
  podiumScaleHash: 1.06,
  /**
   * 显式 tiers 的裙房外扩上限（数据校验器的 scale 上界也是 2，这里只是渲染侧护栏）。
   * 实际值由 `landmark-shape` 按参考图写，1.42（平安裙楼）这类是正常的。
   */
  podiumScale: 1.12,
  /** 裙房顶最高 24m：真实裙房很少更高，再高就不是裙房而是塔身了。 */
  podiumMaxTop: 24,
  /** 裙房顶最低 4m：低于这个高度不算一个可读的裙房。 */
  podiumMinTop: 4,
  /** 与邻居的最小净空（米）。外扩后仍然要留出这么多空，否则不外扩。 */
  podiumClearance: 2.5,
  /** 24–50m 的楼：裙房占楼高的比例区间。 */
  podiumRatio: [0.22, 0.38] as const,
  /** 更高的楼：裙房占比更小（10–18%）。 */
  podiumRatioTall: [0.10, 0.18] as const,
  /** 每级退台的水平收缩比例区间（0.84–0.94 = 收进 6%–16%）。 */
  setbackScale: [0.84, 0.94] as const,
  /** 塔冠高度占楼高的比例区间。 */
  crownRatio: [0.04, 0.09] as const,
  /** 50–100m 的"顶帽"高度占楼高的比例区间。 */
  capRatio: [0.03, 0.06] as const,
  /** 退台级数上限（>200m 的 3 级 + 用途加成后不超过 4）。 */
  maxSetbackLevels: 4,
  /**
   * 任何形体顶部不得小于这个比例。
   * 为什么：`0.84^n` 连乘到 4 级只剩 0.498，再乘塔冠 0.62 就是 0.31——
   * 顶部体积过小会出现自交/针尖，视觉上像一根竿子（用户明确否掉了"方盒/针"）。
   */
  minTopScale: 0.34,
  /** 单段最小高度（米）：太薄的段在远景里会闪，也没有形体意义。 */
  minTierHeight: 3,
  /** 圆顶用的中间环数。 */
  smoothRings: 3,
} as const;

/** 一栋楼的形体分段：`[bottom, top]` 高度区间内按 `scale` 缩放（可带 `rotate`）。 */
export interface MassingTier {
  bottom: number;
  top: number;
  scale: number;
  /** 该段相对原始轮廓的 yaw（度）；缺省 0。 */
  rotate?: number;
}

/**
 * loft 环：`y` 高度上按 `scale` 缩放、`rotate` 旋转后的轮廓。
 *
 * **相邻两环同 `y` 不同 `scale` = 水平退台平台**，这是"阶梯"的几何来源；
 * 同 `y` 且同 `scale` 会被合并掉（退化环不产生三角形）。
 */
export interface MassingRing {
  y: number;
  scale: number;
  /** 度。 */
  rotate: number;
}

export type CrownForm = 'flat' | 'step' | 'slope' | 'spire' | 'dome' | 'pyramid' | 'none';

/** 塔冠规格（归一化后）。`bottom`–`top` 必须落在 `[0, building.height]` 内。 */
export interface CrownSpec {
  form: CrownForm;
  bottom: number;
  top: number;
  /** 塔冠顶部相对**本段塔身**的水平比例（会再乘塔身 scale）。 */
  scale: number;
}

/** 屋顶设备/桅杆（纯视觉层，由 `roofGeometry()` 消费，不进碰撞）。 */
export interface RoofPlan {
  /** 设备盒数量（0 = 不放）。 */
  gearCount: number;
  /** 设备盒尺寸倍率（商场/工业要更大的机组）。 */
  gearScale: number;
  /** 锯齿顶齿数（工业）；0 = 无。 */
  sawtoothTeeth: number;
  /** 擦窗机/桅杆（>200m 超高层）。 */
  mast: boolean;
  /** 屋顶水箱/冷却塔之类的高瘦件（住宅多）。 */
  tanks: boolean;
}

/** 一栋楼的完整形体计划：环 + 附加件。 */
export interface MassingPlan {
  /** 从下到上的环，首环 `y≈0`、末环 `y≈height`。 */
  rings: MassingRing[];
  kind: BuildingKind;
  source: 'data' | 'hash';
  /** 诊断/测试用：未经 loft 展开的分段（不含塔冠）。 */
  tiers: MassingTier[];
  crown: CrownSpec | null;
  /** 桅杆规格（视觉件，不改变楼体几何）。 */
  spire: { height: number; radius: number } | null;
  /** 竖鳍：沿塔身外皮的薄板。 */
  fins: { count: number; depth: number; from: number; to: number } | null;
  /** 顶部大屋顶（市政/文化/交通）：一圈外挑薄板，已经写进 `rings`。 */
  eave: { scale: number; thickness: number } | null;
  roof: RoofPlan;
  /** 顶部水平比例（屋顶女儿墙/设备要对齐它，否则会悬在退台外面）。 */
  topScale: number;
}

/* ───────────────────────── 邻居净空（裙房外扩的护栏） ───────────────────────── */

/**
 * 邻居净空查询。`facadeChunks()` 用整份场景数据建一次，逐楼问"最近一栋楼离我多远"。
 *
 * 为什么必须按净空收缩：福田 CBD 的楼间距常常只有 2–4m（GloBFP 轮廓本身就是贴着的），
 * 无脑 1.18× 外扩会把裙房压进隔壁楼体，甚至压到马路上——那是可见的穿模，
 * 比"少一个裙房"严重得多。
 */
export interface MassingContext {
  /** 与本楼包围盒最近的其他楼包围盒的间隙（米，0 = 贴住/重叠；无邻居 = Infinity）。 */
  clearance(building: CityBuilding): number;
  /** 楼与道路的关系（首层带/入口靠它判定"临街"）。没有道路数据时一律不算临街。 */
  street(building: CityBuilding): StreetPlan;
}

type Box = { minX: number; maxX: number; minZ: number; maxZ: number };

function buildingBox(building: CityBuilding): Box {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const loop of building.rings) {
    for (const [x, z] of loop) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return { minX, maxX, minZ, maxZ };
}

function boxGap(a: Box, b: Box): number {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dz = Math.max(0, Math.max(a.minZ - b.maxZ, b.minZ - a.maxZ));
  return Math.hypot(dx, dz);
}

/**
 * 用均匀网格建净空 + 临街索引。12,194 栋 × 邻域 5×5 格 ≈ 十几万次包围盒距离，几毫秒。
 *
 * 已知近似（写进注释而不是假装精确）：
 * - 用**包围盒**而不是多边形：凹轮廓/内院会把净空算小 → 更保守（宁可少外扩）。
 * - 瓦片路径每片只看到本片建筑，片边缘的楼可能看不到跨片邻居；所以外扩量
 *   另有 `podiumScaleHash` 的 1.06 硬上限，最坏情况只多出几米。
 * - **临街用道路采样点**（每 ~10m 一个点）而不是点到线段：距道路 30m 的判定里
 *   5m 的采样误差可以接受，换来的是"12k 栋 × 4.5k 条路"能在几毫秒内跑完。
 */
export function buildMassingContext(
  buildings: readonly CityBuilding[],
  roads?: readonly CityRoad[],
  cellSize = 48,
): MassingContext {
  const boxes = new Map<string, Box>();
  const grid = new Map<string, number[]>();
  const key = (cx: number, cz: number) => `${cx}:${cz}`;
  const list: Box[] = [];
  buildings.forEach((building, index) => {
    const box = buildingBox(building);
    list[index] = box;
    if (!Number.isFinite(box.minX)) return;
    boxes.set(building.id, box);
    const cx = Math.floor((box.minX + box.maxX) / 2 / cellSize);
    const cz = Math.floor((box.minZ + box.maxZ) / 2 / cellSize);
    const bucket = grid.get(key(cx, cz));
    if (bucket) bucket.push(index);
    else grid.set(key(cx, cz), [index]);
  });

  // 道路点网格：cellSize 与建筑同一套尺寸 + 3×3 邻域 = 最远 144m，
  // 足以覆盖 30m 的临街判定（点采样误差 ≤10m）。
  // **必须按 ≤10m 重采样**：OSM 里一条直路常常只有首尾两个节点（甚至 300m 一个），
  // 直接拿节点建索引会让"楼就在路边"判成"离路 300m"——测试与真实数据都会中招。
  const ROAD_SAMPLE = 10;
  const roadGrid = new Map<string, Point2[]>();
  for (const road of roads ?? []) {
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1]!, b = road.points[i]!;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(length / ROAD_SAMPLE));
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
        const k = key(Math.floor(x / cellSize), Math.floor(z / cellSize));
        const bucket = roadGrid.get(k);
        if (bucket) bucket.push([x, z]);
        else roadGrid.set(k, [[x, z]]);
      }
    }
  }
  const hasRoads = roadGrid.size > 0;

  return {
    clearance(building: CityBuilding): number {
      const box = boxes.get(building.id) ?? buildingBox(building);
      const cx = Math.floor((box.minX + box.maxX) / 2 / cellSize);
      const cz = Math.floor((box.minZ + box.maxZ) / 2 / cellSize);
      // 只扫 5×5 圈：cellSize 48m 远大于任何合理的裙房外扩（≤6m）。
      let best = Infinity;
      for (let ix = cx - 2; ix <= cx + 2; ix++) {
        for (let iz = cz - 2; iz <= cz + 2; iz++) {
          const bucket = grid.get(key(ix, iz));
          if (!bucket) continue;
          for (const index of bucket) {
            const other = list[index];
            if (!other || other === box) continue;
            const gap = boxGap(box, other);
            if (gap < best) best = gap;
          }
        }
      }
      return best;
    },
    street(building: CityBuilding): StreetPlan {
      const loop = building.rings[0];
      if (!hasRoads || !loop || loop.length < 3) return { facing: false, edge: -1, distance: Infinity };
      const box = boxes.get(building.id) ?? buildingBox(building);
      const cx = Math.floor((box.minX + box.maxX) / 2 / cellSize);
      const cz = Math.floor((box.minZ + box.maxZ) / 2 / cellSize);
      let best = Infinity;
      let nearest: Point2 | null = null;
      for (let ix = cx - 1; ix <= cx + 1; ix++) {
        for (let iz = cz - 1; iz <= cz + 1; iz++) {
          const bucket = roadGrid.get(key(ix, iz));
          if (!bucket) continue;
          for (const point of bucket) {
            const distance = Math.hypot(point[0] - box.minX - (box.maxX - box.minX) / 2, point[1] - box.minZ - (box.maxZ - box.minZ) / 2);
            if (distance < best) { best = distance; nearest = point; }
          }
        }
      }
      if (!nearest) return { facing: false, edge: -1, distance: Infinity };
      const boxDistance = Math.max(0, best - Math.max(box.maxX - box.minX, box.maxZ - box.minZ) / 2);
      // 朝向最近道路的那条边：按"边中点到道路点"的距离取最小。
      let edge = 0, edgeBest = Infinity;
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
        const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
        const distance = Math.hypot(nearest[0] - mx, nearest[1] - mz);
        if (distance < edgeBest) { edgeBest = distance; edge = i; }
      }
      return { facing: boxDistance <= GROUND.streetRange, edge, distance: boxDistance };
    },
  };
}

/* ───────────────────────── 用途（kind） ───────────────────────── */

/**
 * 用途兜底推断（`building.kind` 还缺的时候）。
 *
 * 数据层 v2 会由 ident 写 `kind`；在它到位之前，用高度分层 + `stableHash` 给一个
 * **确定性**的用途分布（深圳实际构成：低层多工业/住宅，100m+ 基本是办公/酒店）。
 * 这不是"猜真实用途"，只是让 12k 栋楼的形体不要长成一个模子；`kind` 一到就覆盖它。
 */
export function buildingKind(building: CityBuilding): BuildingKind {
  if (building.kind) return building.kind;
  const hash = stableHash(`kind:${building.id}`);
  const roll = hash % 100;
  const height = building.height;
  if (height >= 200) return 'office';
  if (height >= 100) return roll < 62 ? 'office' : roll < 92 ? 'hotel' : 'residential';
  if (height >= 50) return roll < 44 ? 'office' : roll < 78 ? 'residential' : roll < 92 ? 'hotel' : 'mall';
  if (height >= 24) return roll < 40 ? 'residential' : roll < 66 ? 'office' : roll < 84 ? 'mall' : roll < 94 ? 'medical' : 'education';
  if (height >= 12) return roll < 52 ? 'residential' : roll < 72 ? 'industrial' : roll < 86 ? 'mall' : 'other';
  return roll < 44 ? 'industrial' : roll < 70 ? 'mall' : roll < 88 ? 'transport' : 'other';
}

interface KindProfile {
  /** 退台级数加成（办公更挺拔、住宅更板式）。 */
  setbackBias: number;
  /** 裙房比例倍率（商场裙房最重）。 */
  podiumWeight: number;
  /** 是否给顶部大屋顶（市政/文化/交通）。 */
  eave: boolean;
  /** 塔冠形式池：hash 在这里面挑，用途不同 → 塔冠语言不同。 */
  crowns: readonly CrownForm[];
  /** 竖鳍倾向（办公塔楼）。 */
  fins: boolean;
  roof: RoofPlan;
}

const KIND_PROFILES: Record<BuildingKind, KindProfile> = {
  office: {
    setbackBias: 1, podiumWeight: 0.6, eave: false,
    crowns: ['step', 'slope', 'pyramid', 'flat'], fins: true,
    roof: { gearCount: 2, gearScale: 1, sawtoothTeeth: 0, mast: true, tanks: false },
  },
  residential: {
    setbackBias: -1, podiumWeight: 0.4, eave: false,
    crowns: ['flat', 'step', 'flat', 'slope'], fins: false,
    roof: { gearCount: 2, gearScale: 0.7, sawtoothTeeth: 0, mast: false, tanks: true },
  },
  hotel: {
    setbackBias: 0, podiumWeight: 0.9, eave: false,
    crowns: ['step', 'slope', 'flat', 'dome'], fins: false,
    roof: { gearCount: 2, gearScale: 0.9, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  mall: {
    setbackBias: -1, podiumWeight: 1.6, eave: false,
    crowns: ['flat', 'step'], fins: false,
    roof: { gearCount: 3, gearScale: 1.5, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  civic: {
    setbackBias: -1, podiumWeight: 0.3, eave: true,
    crowns: ['flat', 'step'], fins: false,
    roof: { gearCount: 1, gearScale: 1.1, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  education: {
    setbackBias: -1, podiumWeight: 0.3, eave: true,
    crowns: ['flat'], fins: false,
    roof: { gearCount: 1, gearScale: 0.8, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  medical: {
    setbackBias: 0, podiumWeight: 0.8, eave: false,
    crowns: ['flat', 'step'], fins: false,
    roof: { gearCount: 3, gearScale: 1.2, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  industrial: {
    setbackBias: -1, podiumWeight: 0, eave: false,
    crowns: ['none', 'flat'], fins: false,
    roof: { gearCount: 1, gearScale: 1, sawtoothTeeth: 5, mast: false, tanks: false },
  },
  transport: {
    setbackBias: -1, podiumWeight: 0, eave: true,
    crowns: ['flat', 'none'], fins: false,
    roof: { gearCount: 1, gearScale: 1, sawtoothTeeth: 0, mast: false, tanks: false },
  },
  other: {
    setbackBias: 0, podiumWeight: 0.6, eave: false,
    crowns: ['flat', 'step', 'slope'], fins: false,
    roof: { gearCount: 1, gearScale: 1, sawtoothTeeth: 0, mast: false, tanks: false },
  },
};

/** 取用途画像（未知用途走 `other`，不抛错：数据是外部输入）。 */
export function kindProfile(kind: BuildingKind): Readonly<KindProfile> {
  return KIND_PROFILES[kind] ?? KIND_PROFILES.other;
}

/* ───────────────────────── 裙房外扩（净空感知） ───────────────────────── */

/**
 * 本楼允许的裙房外扩比例。
 *
 * 规则：在楼体包围盒到最近邻居的间隙里留 `podiumClearance` 米，剩下的都给外扩；
 * 再按"轮廓最远点半径"换算成 scale。**没有 context 时返回上限**
 * （`buildingGeometry(building)` 的单楼调用/测试用；真实装配一律传 context）。
 */
export function podiumScaleFor(
  building: CityBuilding,
  kind: BuildingKind = buildingKind(building),
  context?: MassingContext,
): number {
  const weight = kindProfile(kind).podiumWeight;
  if (weight <= 0) return 1;
  // hash 路径的硬上限是 `podiumScaleHash`（1.06）：用途权重只决定"能用到多少"，
  // 商场用到满、住宅约 1.015。显式 tiers 的地标根本不走这个函数。
  const cap = 1 + (MASSING.podiumScaleHash - 1) * Math.min(1, Math.max(0.25, weight / 1.6));
  if (!context) return cap;
  const gap = context.clearance(building);
  if (!Number.isFinite(gap)) return cap;
  const box = buildingBox(building);
  const radius = Math.max(box.maxX - box.minX, box.maxZ - box.minZ) / 2;
  if (!(radius > 0)) return 1;
  const allowed = Math.max(0, gap - MASSING.podiumClearance);
  return Math.min(cap, Math.max(1, 1 + allowed / radius));
}

/* ───────────────────────── hash 语法（12k 栋的兜底） ───────────────────────── */

/** 从 hash 取 `[min, max]` 区间内的确定性值。 */
function pick(hash: number, shift: number, min: number, max: number): number {
  const bits = (hash >>> shift) & 0xff;
  return min + (max - min) * (bits / 255);
}

/**
 * 按建筑 id、用途与高度算出**确定性的**形体分段（不含塔冠/大屋顶，纯塔身退台）。
 *
 * 分层依据（总计划 §2.5）：
 * - `>200m`：3 级退台（办公可到 4 级）＋塔冠＋桅杆（桅杆在 `roofPlan`）
 * - `100–200m`：2–3 级＋塔冠
 * - `50–100m`：1–2 级＋顶帽
 * - `24–50m`：裙房＋主体，不退台
 * - `<24m`：单段（保持原来的方盒行为）
 */
export function massingTiers(building: CityBuilding, context?: MassingContext): MassingTier[] {
  const height = building.height;
  if (!(height > 0)) return [{ bottom: 0, top: 0, scale: 1 }];
  if (height < MASSING.minHeight) return [{ bottom: 0, top: height, scale: 1 }];

  const kind = buildingKind(building);
  const profile = kindProfile(kind);
  const hash = stableHash(building.id);
  const tiers: MassingTier[] = [];

  // ── 裙房：24–50m 的楼占 22–38%，更高的楼占 10–18%（而且最高 24m）。
  const ratioRange = height < MASSING.podiumTo ? MASSING.podiumRatio : MASSING.podiumRatioTall;
  const weightFactor = height < MASSING.podiumTo ? 1 : Math.min(1.4, Math.max(0.6, profile.podiumWeight));
  const podiumTop = Math.min(height * pick(hash, 0, ratioRange[0], ratioRange[1]) * weightFactor, MASSING.podiumMaxTop);
  const podiumScale = podiumScaleFor(building, kind, context);
  if (podiumTop >= MASSING.podiumMinTop && podiumScale > 1.0001 && height > podiumTop + MASSING.minTierHeight) {
    tiers.push({ bottom: 0, top: podiumTop, scale: podiumScale });
  }

  const bodyBottom = tiers.length ? tiers[tiers.length - 1]!.top : 0;
  if (height < MASSING.setbackFrom) {
    tiers.push({ bottom: bodyBottom, top: height, scale: 1 });
    return tiers;
  }

  // ── 退台级数：**下限由高度决定**（T4a 契约），用途只能在"下限之上"加差异。
  // 为什么不能只靠用途：南山有 190m 的住宅（`kind=residential`），住宅 bias −1 会把
  // 100–200m 的楼压到 1 级退台，契约要求 ≥2；真实深圳 190m 住宅同样有分段/退台。
  const floor = height >= MASSING.spireFrom ? 3 : height >= MASSING.crownFrom ? 2 : 1;
  const base = height >= MASSING.spireFrom ? 3 : height >= MASSING.crownFrom ? ((hash & 1) ? 3 : 2) : ((hash & 1) ? 2 : 1);
  const levels = Math.max(floor, Math.min(MASSING.maxSetbackLevels, base + profile.setbackBias));

  // 塔冠/顶帽占掉顶部一段，塔身在它下面退台。
  const hasCrown = height >= MASSING.crownFrom;
  const capRatio = !hasCrown ? pick(hash, 8, MASSING.capRatio[0], MASSING.capRatio[1]) : 0;
  const crownRatio = hasCrown ? pick(hash, 8, MASSING.crownRatio[0], MASSING.crownRatio[1]) : capRatio;
  const crownBottom = height * (1 - crownRatio);
  const bodyHeight = Math.max(0, crownBottom - bodyBottom);
  if (bodyHeight < MASSING.minTierHeight) {
    tiers.push({ bottom: bodyBottom, top: height, scale: 1 });
    return tiers;
  }
  const levelHeight = bodyHeight / levels;
  let scale = 1;
  // 扭转：少数办公塔楼每级转一点（后海/前海有一批扭转塔），其余不动。
  const twist = kind === 'office' && height >= MASSING.crownFrom && (hash >>> 21) % 3 === 0
    ? pick(hash, 19, 4, 14)
    : 0;
  for (let level = 0; level < levels; level++) {
    const bottom = bodyBottom + levelHeight * level;
    const top = bodyBottom + levelHeight * (level + 1);
    const tier: MassingTier = { bottom, top, scale };
    if (twist) tier.rotate = twist * level;
    tiers.push(tier);
    // 每级再收一点，收进比例由 hash 决定 → 每栋楼的退台轮廓不同。
    scale = Math.max(MASSING.minTopScale, scale * pick(hash, 4 + level * 4, MASSING.setbackScale[0], MASSING.setbackScale[1]));
  }

  // 50–100m 的顶帽：最后一小段微收，读作"帽檐"（塔冠只在 100m+）。
  if (!hasCrown) {
    tiers.push({ bottom: crownBottom, top: height, scale: Math.max(MASSING.minTopScale, scale * 0.97) });
  }
  return tiers;
}

/**
 * 塔冠形式（hash 路径）：用途决定语言（办公=阶梯/斜坡，住宅=平顶，酒店=收分/圆顶）。
 *
 * 返回的 `bottom`/`top` **落在楼高以内**——桅杆/擦窗机是屋顶层视觉件（`roofPlan`），
 * 不在楼体几何之上再加高度，否则 `building.height` 就不再是"这栋楼的顶"。
 */
export function hashCrown(building: CityBuilding, tiers: readonly MassingTier[], kind: BuildingKind): CrownSpec | null {
  const height = building.height;
  if (height < MASSING.crownFrom) return null;
  const profile = kindProfile(kind);
  const hash = stableHash(`${building.id}#crown`);
  const form = profile.crowns[hash % profile.crowns.length] ?? 'flat';
  const crownRatio = pick(hash, 3, MASSING.crownRatio[0], MASSING.crownRatio[1]);
  const top = height;
  const bottom = Math.max(tiers.length ? tiers[tiers.length - 1]!.top : 0, height * (1 - crownRatio));
  if (top - bottom < 2) return null;
  if (form === 'none' || form === 'flat') return { form: 'flat', bottom, top, scale: 1 };
  return { form, bottom, top, scale: pick(hash, 11, 0.62, 0.9) };
}

/* ───────────────────────── 环的归一化 ───────────────────────── */

/** 单段的环（同参数只产生"底/顶"两环；相邻段同高度 → loft 出水平退台平台）。 */
function segmentsToRings(segments: readonly MassingTier[], height: number): MassingRing[] {
  const rings: MassingRing[] = [];
  const push = (y: number, scale: number, rotate: number) => {
    const prev = rings[rings.length - 1];
    if (prev && Math.abs(prev.y - y) < 1e-4 && Math.abs(prev.scale - scale) < 1e-6 && Math.abs(prev.rotate - rotate) < 1e-6) return;
    rings.push({ y, scale, rotate });
  };
  for (const segment of segments) {
    const top = Math.min(segment.top, height);
    const bottom = Math.max(0, Math.min(segment.bottom, top));
    if (top - bottom <= 1e-4) continue;
    push(bottom, segment.scale, segment.rotate ?? 0);
    push(top, segment.scale, segment.rotate ?? 0);
  }
  // 首环必须落在 0，末环必须落在 height（数据允许 0.5m 误差，这里对齐，避免悬空/超顶）。
  if (!rings.length) rings.push({ y: 0, scale: 1, rotate: 0 }, { y: height, scale: 1, rotate: 0 });
  if (rings[0]!.y > 1e-6) rings.unshift({ y: 0, scale: rings[0]!.scale, rotate: rings[0]!.rotate });
  const last = rings[rings.length - 1]!;
  if (last.y < height - 1e-6) rings.push({ y: height, scale: last.scale, rotate: last.rotate });
  return rings;
}

/** 塔冠的环：六种形式在这里展开成"底环 + 若干中间环 + 顶环"。 */
function crownToRings(crown: CrownSpec, baseScale: number, baseRotate: number): MassingRing[] {
  const h = crown.top - crown.bottom;
  if (h <= 0.5) return [];
  const scale = Math.max(MASSING.minTopScale, baseScale * crown.scale);
  const at = (t: number) => crown.bottom + h * t;
  switch (crown.form) {
    case 'step':
      // 两级阶梯：0.90 → 目标比例，读作"收分塔冠"。
      return [
        { y: crown.bottom, scale: baseScale, rotate: baseRotate },
        { y: at(0.32), scale: baseScale, rotate: baseRotate },
        { y: at(0.32), scale: baseScale * 0.9, rotate: baseRotate },
        { y: at(0.66), scale: baseScale * 0.9, rotate: baseRotate },
        { y: at(0.66), scale, rotate: baseRotate },
        { y: crown.top, scale, rotate: baseRotate },
      ];
    case 'slope':
      // 连续收分：多一个中间环让斜坡在远景里也读得出弧度。
      return [
        { y: crown.bottom, scale: baseScale, rotate: baseRotate },
        { y: at(0.45), scale: baseScale + (scale - baseScale) * 0.55, rotate: baseRotate },
        { y: crown.top, scale, rotate: baseRotate },
      ];
    case 'pyramid': {
      const tip = Math.max(0.08, scale * 0.35);
      return [
        { y: crown.bottom, scale: baseScale, rotate: baseRotate },
        { y: at(0.5), scale: baseScale + (tip - baseScale) * 0.55, rotate: baseRotate },
        { y: crown.top, scale: tip, rotate: baseRotate },
      ];
    }
    case 'dome': {
      // 半椭球：y = sin，scale = cos —— 顶环收到一个点附近但不为 0（避免退化三角形）。
      const rings: MassingRing[] = [{ y: crown.bottom, scale: baseScale, rotate: baseRotate }];
      const steps = MASSING.smoothRings + 1;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        rings.push({
          y: at(Math.sin(t * Math.PI / 2)),
          scale: Math.max(0.1, scale * Math.cos(t * Math.PI / 2) + 0.06),
          rotate: baseRotate,
        });
      }
      return rings;
    }
    case 'spire':
      // 尖顶：先收到 0.55，再收到细尖；桅杆由 `spire` 单独画在塔冠顶。
      return [
        { y: crown.bottom, scale: baseScale, rotate: baseRotate },
        { y: at(0.6), scale: Math.max(MASSING.minTopScale, baseScale * 0.55), rotate: baseRotate },
        { y: crown.top, scale: Math.max(0.1, scale * 0.4), rotate: baseRotate },
      ];
    case 'flat':
      return [
        { y: crown.bottom, scale: baseScale, rotate: baseRotate },
        { y: crown.top, scale, rotate: baseRotate },
      ];
    default:
      return [];
  }
}

/**
 * 丢掉退化环（同 `y` 同 `scale` 同 `rotate`）。
 *
 * 为什么需要：`flat` 塔冠的比例是 1 时，"塔冠底环"和"塔冠顶环"会算出**完全相同**的一圈，
 * 于是 loft 出一批零面积三角形——它们的法线是 0，渲染时是黑面片，还会白烧 8 个三角/栋。
 * 这是 2026-11-23 的 `墙面法线朝外` 断言抓到的（法线 0 的地方就是这么来的）。
 */
function dedupeRings(rings: readonly MassingRing[]): MassingRing[] {
  const out: MassingRing[] = [];
  for (const ring of rings) {
    const previous = out[out.length - 1];
    if (previous && Math.abs(previous.y - ring.y) < 1e-4 &&
      Math.abs(previous.scale - ring.scale) < 1e-6 && Math.abs(previous.rotate - ring.rotate) < 1e-6) continue;
    out.push(ring);
  }
  return out;
}



/** 数据里的 `rotate` 允许 ±180，这里归一化到 (-180, 180]，避免相邻段跨圈跳变。 */
function normalizeRotate(deg: number | undefined): number {
  if (!deg || !Number.isFinite(deg)) return 0;
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped > 180 ? wrapped - 360 : wrapped;
}

/**
 * 把 `building.massing` 展开成环。
 *
 * 约定（landmark-shape 写 overrides 时按这个来）：
 * - `tiers` 的 `scale`/`rotate` 都是**相对本楼原始轮廓**；
 * - `crown.height` 是**楼高以内**的顶部一段（`crown.bottom = height - crown.height`），
 *   不是额外再加高——`building.height` 永远是这栋楼的顶（CTBUH 高度含桅杆）；
 * - `twist` 从第 `fromTier` 段开始，按段线性累加（段内不扭，段间用环带扭）。
 */
function planFromData(building: CityBuilding, kind: BuildingKind, data: CityMassing): MassingPlan {
  const height = building.height;
  const profile = kindProfile(kind);
  const segments: MassingTier[] = (data.tiers ?? [])
    .filter(tier => Number.isFinite(tier.bottom) && Number.isFinite(tier.top) && tier.top > tier.bottom)
    .map(tier => ({
      bottom: Math.max(0, tier.bottom),
      top: Math.min(height, tier.top),
      scale: Math.max(0.2, Math.min(2, tier.scale)),
      rotate: normalizeRotate(tier.rotate),
    }));
  if (!segments.length) segments.push({ bottom: 0, top: height, scale: 1, rotate: 0 });

  // 扭转：从 fromTier 起按段线性累加。
  const twist = data.twist;
  if (twist && Number.isFinite(twist.totalDeg) && Math.abs(twist.totalDeg) > 0.5) {
    const from = Math.max(0, Math.min(segments.length - 1, Math.round(twist.fromTier ?? 0)));
    const count = segments.length - from;
    for (let i = from; i < segments.length; i++) {
      const t = count > 1 ? (i - from) / (count - 1) : 1;
      segments[i]!.rotate = normalizeRotate((segments[i]!.rotate ?? 0) + twist.totalDeg * t);
    }
  }

  // 桅杆：从顶部收成一根细杆，**不额外增加总高**（`building.height` 已经是含桅杆的顶）。
  // 所以先把塔冠的顶让出 `spire.height`，再在 `[mastBottom, height]` 之间加一圈细环。
  const spire = data.spire && Number.isFinite(data.spire.height) && data.spire.height > 1
    ? {
      height: Math.min(height, Math.max(1, data.spire.height)),
      radius: Math.max(0.2, Math.min(20, data.spire.radius || 1)),
    }
    : null;
  const mastBottom = spire ? Math.max(0, height - spire.height) : height;

  // 塔冠：占楼高以内的顶部 crown.height 米；有桅杆时塔冠顶让到桅杆底。
  let crown: CrownSpec | null = null;
  if (data.crown && Number.isFinite(data.crown.height) && data.crown.height > 1) {
    const crownHeight = Math.max(0, Math.min(height, data.crown.height, mastBottom));
    const bottom = Math.max(0, mastBottom - crownHeight);
    crown = {
      form: normalizeCrownForm(data.crown.form),
      bottom,
      top: mastBottom,
      scale: Number.isFinite(data.crown.scale) ? Math.max(0.05, Math.min(2, data.crown.scale)) : 1,
    };
    if (crown.top - crown.bottom < 2) crown = null;
  }

  const crownTop = crown ? crown.top : mastBottom;
  const trimmed = crown ? trimSegments(segments, crown.bottom) : (mastBottom < height ? trimSegments(segments, mastBottom) : segments);
  const rings = segmentsToRings(trimmed, crown ? crown.bottom : crownTop);
  if (crown) {
    const base = trimmed[trimmed.length - 1];
    rings.push(...crownToRings(crown, base?.scale ?? 1, base?.rotate ?? 0));
  }
  if (spire && mastBottom < height) {
    // 细杆：比例约 0.02–0.06（40m 见方的塔 → 1–2.4m 宽），落到 height 封顶。
    const last = rings[rings.length - 1]!;
    rings.push(
      { y: mastBottom, scale: last.scale, rotate: last.rotate },
      { y: mastBottom, scale: Math.max(0.02, last.scale * 0.18), rotate: last.rotate },
      { y: height, scale: Math.max(0.015, last.scale * 0.12), rotate: last.rotate },
    );
  }
  const lastRing = rings[rings.length - 1]!;
  if (lastRing.y < height - 1e-6) rings.push({ y: height, scale: lastRing.scale, rotate: lastRing.rotate });
  const finalRings = dedupeRings(rings);

  const bodyTop = crown ? crown.bottom : Math.min(height, mastBottom);
  const fins = data.fin && data.fin.count >= 1 && data.fin.depth > 0
    ? {
      count: Math.min(64, Math.round(data.fin.count)),
      depth: Math.min(20, data.fin.depth),
      from: bodyTop * 0.55,
      to: bodyTop,
    }
    : null;

  return {
    rings: finalRings,
    kind,
    source: 'data',
    tiers: trimmed,
    crown,
    spire,
    fins,
    eave: null,
    roof: profile.roof,
    topScale: finalRings[finalRings.length - 1]?.scale ?? 1,
  };
}

/** 把分段裁到 `bottom`（塔冠起点）以下：最后一段的 `top` 拉到塔冠底。 */
function trimSegments(segments: readonly MassingTier[], bottom: number): MassingTier[] {
  const out: MassingTier[] = [];
  for (const segment of segments) {
    if (segment.bottom >= bottom) break;
    out.push({ ...segment, top: Math.min(segment.top, bottom) });
  }
  if (!out.length) out.push({ bottom: 0, top: bottom, scale: 1, rotate: 0 });
  return out;
}

function normalizeCrownForm(raw: string | undefined): CrownForm {
  const form = String(raw ?? '').toLowerCase();
  if (form === 'flat' || form === 'step' || form === 'slope' || form === 'spire' || form === 'dome' || form === 'pyramid' || form === 'none') return form;
  return 'flat';
}

/* ───────────────────────── hash 路径的完整计划 ───────────────────────── */

function planFromHash(building: CityBuilding, context?: MassingContext): MassingPlan {
  const kind = buildingKind(building);
  const profile = kindProfile(kind);
  const height = building.height;
  const tiers = massingTiers(building, context);
  const crown = hashCrown(building, tiers, kind);
  const trimmed = crown ? trimSegments(tiers, crown.bottom) : tiers;
  const rings = segmentsToRings(trimmed, crown ? crown.bottom : height);
  let eave: MassingPlan['eave'] = null;
  if (crown) {
    const base = trimmed[trimmed.length - 1]!;
    rings.push(...crownToRings(crown, base.scale, base.rotate ?? 0));
  } else if (profile.eave && height >= MASSING.minHeight) {
    // 市政/文化/交通：顶部一圈外挑薄板（"大屋顶"）。外挑 1.06–1.12，
    // 乘上 body scale 也不会超过 1.15 的占地硬上限。
    const hash = stableHash(`${building.id}#eave`);
    const scale = pick(hash, 5, 1.06, 1.12);
    const thickness = Math.min(3.2, Math.max(1.2, height * 0.06));
    const base = rings[rings.length - 1]!;
    eave = { scale, thickness };
    rings.push(
      { y: Math.max(0, height - thickness), scale: base.scale, rotate: base.rotate },
      { y: Math.max(0, height - thickness), scale: base.scale * scale, rotate: base.rotate },
      { y: height, scale: base.scale * scale, rotate: base.rotate },
    );
  }
  const last = rings[rings.length - 1]!;
  if (last.y < height - 1e-6) rings.push({ y: height, scale: last.scale, rotate: last.rotate });

  // 桅杆：>200m 的办公超高层在塔冠顶上立一根细杆（视觉件，屋顶层画）。
  const spire = height >= MASSING.spireFrom && profile.roof.mast
    ? { height: Math.min(40, Math.max(12, height * 0.08)), radius: 0.9 }
    : null;
  // 竖鳍：办公塔楼沿塔身外皮。
  const fins = profile.fins && height >= MASSING.crownFrom
    ? {
      count: 4 + (stableHash(`${building.id}#fin`) % 5) * 2,
      depth: 0.8 + (stableHash(`${building.id}#fin-depth`) % 100) / 100 * 1.2,
      from: height * 0.4,
      to: crown ? crown.bottom : height,
    }
    : null;

  const finalRings = dedupeRings(rings);
  return {
    rings: finalRings,
    kind,
    source: 'hash',
    tiers: trimmed,
    crown,
    spire,
    fins,
    eave,
    roof: profile.roof,
    topScale: finalRings[finalRings.length - 1]?.scale ?? 1,
  };
}

/**
 * 一栋楼的形体计划（唯一的对外入口）。
 *
 * `building.massing.tiers` 存在 → 数据驱动（照片/图纸）；否则 hash 兜底。
 * 两条路径输出同一套环，`geometry.ts` 只写一份 loft。
 */
export function massingPlan(building: CityBuilding, context?: MassingContext): MassingPlan {
  if (building.massing?.tiers?.length) return planFromData(building, buildingKind(building), building.massing);
  const plan = planFromHash(building, context);
  const data = building.massing;
  if (!data) return plan;
  // **无 tiers 的显式 massing**：只覆盖"附加件"（塔冠/桅杆/竖鳍），楼体仍走 `profile`
  // 收分曲线（春笋这类锥形塔：写 tiers 会把平滑锥体换成阶梯体块，不能这么做）。
  // 三个字段写 0 = 明确不要，压掉 hash 兜底的同名附加件。
  const height = building.height;
  const spire = data.spire === undefined
    ? plan.spire
    : data.spire.height > 1
      ? { height: Math.min(height, data.spire.height), radius: Math.max(0.2, Math.min(20, data.spire.radius)) }
      : null;
  const mastBottom = spire ? Math.max(0, height - spire.height) : height;
  let crown: MassingPlan['crown'] = plan.crown;
  if (data.crown !== undefined) {
    crown = null;
    if (data.crown.height > 1) {
      const top = mastBottom;
      const bottom = Math.max(0, top - Math.min(data.crown.height, top));
      if (top - bottom >= 2) {
        crown = {
          form: normalizeCrownForm(data.crown.form), bottom, top,
          scale: Math.max(0.05, Math.min(2, data.crown.scale)),
        };
      }
    }
  }
  const fins = data.fin === undefined
    ? plan.fins
    : data.fin.count >= 1 && data.fin.depth > 0
      ? {
        count: Math.min(64, Math.round(data.fin.count)), depth: Math.min(20, data.fin.depth),
        from: height * 0.4, to: crown ? crown.bottom : mastBottom,
      }
      : null;
  return { ...plan, crown, spire, fins };
}

/** 数据驱动的地标（有 `massing.tiers`）：`buildingGeometry` 用它决定走不走 loft。 */
export function hasExplicitMassing(building: CityBuilding): boolean {
  return !!(building.massing?.tiers && building.massing.tiers.length);
}

/**
 * 顶部水平比例：屋顶细节（女儿墙/设备/桅杆）必须对齐它，否则会悬在退台外面。
 *
 * 收分地标（有 `profile`）按收分曲线算；其余按形体计划末环。
 */
export function topScaleOf(building: CityBuilding, taperScale?: number): number {
  // `massing.tiers` 压过收分曲线（与 `buildingGeometry()` 的优先级一致），
  // 否则地标楼体会按 tiers 走、屋顶却按 profile 收，女儿墙会悬空。
  if (taperScale !== undefined && !hasExplicitMassing(building)) return taperScale;
  return massingPlan(building).topScale;
}

/* ───────────────────────── 首层带 / 入口 / 幕墙 bay（v3.1） ───────────────────────── */

/**
 * 首层带与入口的参数（`docs/world/建筑质量-v3与内部空间.md` §1）。
 *
 * 为什么人眼高度最缺这个：立面 atlas 从 0m 铺到顶，首层和 100m 高处长得一模一样，
 * 楼"直接坐在铺装上"。首层带靠三件便宜的东西读出"底商/大堂"：
 * 1. 4.2m 处一道 **0.4m 出挑的薄檐**（一圈，单面朝下，2n 个三角）；
 * 2. 首层 0–4.5m 的顶点色更亮更冷（同一材质，靠顶点色，不加 draw call）；
 * 3. 幕墙 bay 变密（靠 UV 缩放，不加三角）。
 */
export const GROUND = {
  /** 首层带高度（米）：4.5m ≈ 底商层高。 */
  bandHeight: 4.5,
  /** 挑檐高度（米）与出挑（米）。 */
  eaveY: 4.2,
  eaveDepth: 0.4,
  /** 临街判定半径（米）：楼轮廓 30m 内有道路/广场就算临街。 */
  streetRange: 30,
  /** 只给够大的楼做首层带：低于这个高度/占地（m²）的棚屋整面墙就是"首层"。 */
  minBandHeight: 6,
  minBandArea: 40,
  /** 入口门洞：宽度区间、凹进深度、门洞高、雨棚出挑。 */
  entrance: {
    width: [6, 10] as const,
    depth: 1.2,
    height: 3.5,
    canopyDepth: 1.2,
    /** 非地标楼的入口概率（百分比）：全城都开入口会变成"每栋一条缝"，一样假。 */
    chance: 30,
  },
} as const;

/** 楼与道路的关系（`buildMassingContext()` 用道路点网格算出来的）。 */
export interface StreetPlan {
  /** 30m 内有道路。 */
  facing: boolean;
  /** 朝向最近道路的那条轮廓边（`rings[0]` 的下标；-1 = 没有）。 */
  edge: number;
  /** 到最近道路采样点的距离（米；Infinity = 没有道路数据）。 */
  distance: number;
}

/** 首层带 / 入口 / bay 的最终计划（几何层照着画，不再自己算）。 */
export interface GroundPlan {
  /** 是否做首层带（临街才做）。 */
  band: boolean;
  bandHeight: number;
  eaveY: number;
  eaveDepth: number;
  /** 入口门洞；null = 这栋楼不开门。 */
  entrance: { edge: number; width: number; depth: number; height: number; canopyDepth: number } | null;
  /** 幕墙 bay 宽（米）。 */
  bay: number;
}

/**
 * 幕墙节奏（bay）：同一张 atlas，靠 UV 缩放改重复尺度 —— **不增加材质/批次**。
 *
 * 依据（真实做法）：办公塔楼柱网 3–4.5m、住宅开间 3.6–5.4m、商场大跨 6–9m、
 * 文化/教育 4.5–6m。全城共用 3.2m 是"12k 栋窗格一样大"的根因。
 */
export const FACADE_BAY: Record<BuildingKind, readonly [number, number]> = {
  office: [3.0, 4.5],
  residential: [3.6, 5.4],
  hotel: [3.4, 4.6],
  mall: [6.0, 9.0],
  civic: [4.5, 6.0],
  education: [4.5, 6.0],
  medical: [4.0, 6.0],
  industrial: [5.0, 8.0],
  transport: [5.0, 8.0],
  other: [3.2, 4.5],
};

/** 本楼的幕墙 bay（米）：`kind` 定区间，`stableHash(id)` 定区间内的具体值。 */
export function facadeBay(building: CityBuilding): number {
  const kind = buildingKind(building);
  const [min, max] = FACADE_BAY[kind] ?? FACADE_BAY.other;
  const hash = stableHash(`${building.id}#bay`);
  return min + (max - min) * ((hash % 1000) / 1000);
}

/**
 * **渲染用**的 bay：数据给的 `facade.bay`（参考图量的基准）优先，再按 id 抖动 ±8%。
 *
 * 为什么还要抖：pipeline 目前只给到两种基准值（3.6 / 5.0），一栋一栋量不现实；
 * 但"全城只有两种幕墙节奏"和"全城只有 3.2m"在同一条街上看着是一样假。
 * 抖动是**确定性**的（stableHash），所以刷新/复跑完全一致；`renderedBayKinds()`
 * 把这件事暴露给验收脚本（qa 断言"渲染用 bay 种类 ≥4"读它，不去读数据）。
 */
export function renderedBay(building: CityBuilding): number {
  const base = Math.max(1.5, Math.min(12, building.facade?.bay ?? facadeBay(building)));
  const hash = stableHash(`${building.id}#bayjit`);
  const jitter = 0.92 + ((hash % 160) / 1000);
  return Math.max(1.5, Math.min(12, base * jitter));
}

/** 渲染用 bay 的种类（按 0.1m 归类）：验收脚本读这个，不读数据字段。 */
export function renderedBayKinds(buildings: readonly CityBuilding[]): number[] {
  const kinds = new Set<number>();
  for (const building of buildings) kinds.add(Math.round(renderedBay(building) * 10) / 10);
  return [...kinds].sort((a, b) => a - b);
}

/** 地标判定（入口是"必须做"的那一档）：显式形体、>100m、或数据给了名字。 */
export function isLandmark(building: CityBuilding): boolean {
  return hasExplicitMassing(building) || building.height >= MASSING.crownFrom || !!building.name;
}

/**
 * 首层带 / 入口计划。
 *
 * 取舍（写在这里而不是代码里）：
 * - 首层**不加几何内缩**：楼仍然坐在自己的轮廓上（底层最宽，符合"沿街面在红线"的读法），
 *   "首层带"靠挑檐 + 顶点色 + 更密的 bay 表达。这样碰撞不用改、三角只多 2n。
 * - 入口是**真的凹进**（1.2m 深、6–10m 宽、3.5m 高），并且**留在同一份几何里**：
 *   渲染与碰撞同源是硬规则（`colliderArrays()` 与 `position` 逐项相等）。
 *   1.2m 深的浅凹槽 + 无台阶无收窄，角色控制器不会卡住（比维护第二份碰撞几何安全）。
 */
export function groundPlan(building: CityBuilding, street: StreetPlan): GroundPlan {
  const bay = facadeBay(building);
  const base: GroundPlan = {
    band: false, bandHeight: GROUND.bandHeight, eaveY: GROUND.eaveY, eaveDepth: GROUND.eaveDepth,
    entrance: null, bay,
  };
  // 太矮/太小的棚屋不做首层带：整面墙只有 8m 高，"底商层"没有意义，
  // 而且南山这类小体块有几千栋——一律做会把首层带的三角推过 90 万预算。
  if (!street.facing || building.height < GROUND.minBandHeight) return base;
  const loop = building.rings[0];
  if (!loop || loop.length < 3) return base;
  let area = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(area / 2) < GROUND.minBandArea) return base;
  base.band = true;

  const minWidth = GROUND.entrance.width[0];
  const edgeLengthAt = (index: number) => {
    const from = loop[index]!, to = loop[(index + 1) % loop.length]!;
    return Math.hypot(to[0] - from[0], to[1] - from[1]);
  };
  // 朝最近道路那一面；如果它窄到放不下一个门洞，就退到**最长的临街面**
  // （真实做法：沿街面窄的楼把大堂开在山墙面/长边，不会在 4m 的面宽上开 6m 的门）。
  let edge = street.edge >= 0 ? street.edge : 0;
  if (edgeLengthAt(edge) < minWidth + 1.5) {
    let longest = -1, longestLength = 0;
    for (let i = 0; i < loop.length; i++) {
      const length = edgeLengthAt(i);
      if (length > longestLength) { longestLength = length; longest = i; }
    }
    if (longest < 0 || longestLength < minWidth + 1.5) return base;
    edge = longest;
  }
  const edgeLength = edgeLengthAt(edge);

  const hash = stableHash(`${building.id}#door`);
  const wanted = isLandmark(building) || hash % 100 < GROUND.entrance.chance;
  if (!wanted) return base;
  // 门洞宽度：6–10m，但必须留出 1.5m 的墙垛，否则等于把整面墙拆掉。
  const width = Math.min(edgeLength - 1.5, minWidth + (hash >>> 9) % 1000 / 1000 * (GROUND.entrance.width[1] - minWidth));
  if (width < minWidth) return base;
  base.entrance = {
    edge,
    width,
    depth: GROUND.entrance.depth,
    height: GROUND.entrance.height,
    canopyDepth: GROUND.entrance.canopyDepth,
  };
  return base;
}

/* ───────────────────────── 屋顶收头（v3.1） ───────────────────────── */

/** 屋顶收头计划：>200m 的擦窗机轨道、商场设备群。 */
export interface RoofTopPlan {
  /** 擦窗机轨道（沿女儿墙一圈的细长盒），>200m 才有。 */
  bmuRail: boolean;
  /** 屋顶设备群个数（商场 3–6 个）。 */
  cluster: number;
}

export function roofTopPlan(building: CityBuilding): RoofTopPlan {
  const kind = buildingKind(building);
  const hash = stableHash(`${building.id}#rooftop`);
  return {
    bmuRail: building.height >= MASSING.spireFrom,
    cluster: kind === 'mall' && building.height >= 24 ? 3 + (hash % 4) : 0,
  };
}



/**
 * 建筑形体合理性下限：GloBFP 里有"针状体块"（实测 58.7m 高、轮廓只有 2.8×3.0m）。
 *
 * 处置：**不改数据**（原始 GloBFP 保持可追溯），只在几何层把过细的轮廓按最小
 * 占地面积向外扩到合理值。判据用细长比（高 / 最大边长）。
 */
export const SLENDERNESS = {
  /** 允许的最大细长比：超过就扩轮廓。8 对应"180m 高的楼至少 22.5m 见方"。 */
  maxRatio: 8,
  /** 扩张后的最小边长（米）：低于这个值即便细长比合格也扩（避免 1m 的柱子）。 */
  minFootprint: 6,
} as const;

/** 轮廓"扩开比例"（1 = 不动）。渲染与碰撞同源（都走 `buildingGeometry()`）。 */
export function footprintScale(building: CityBuilding): number {
  const ring = building.rings[0];
  if (!ring || ring.length < 3) return 1;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of ring) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const width = maxX - minX;
  const depth = maxZ - minZ;
  const longest = Math.max(width, depth);
  if (!(longest > 0)) return 1;
  const byRatio = (building.height / SLENDERNESS.maxRatio) / longest;
  const byMinimum = SLENDERNESS.minFootprint / Math.max(1e-6, Math.min(width, depth || width));
  return Math.max(1, byRatio, byMinimum);
}

/**
 * 屋顶参数（纯视觉层）：设备盒/锯齿顶/擦窗机/水箱。用途不同 → 屋顶语言不同。
 *
 * 只在 `roofGeometry()` 里用，**不进碰撞**（屋顶是视觉层，见 README「视觉图层」）。
 */
export function roofPlan(building: CityBuilding): RoofPlan {
  const kind = buildingKind(building);
  const base = kindProfile(kind).roof;
  const height = building.height;
  return {
    ...base,
    // 只有 >60m 的楼才放设备盒（低层屋顶小，放了立刻穿模）。
    gearCount: height >= 60 ? base.gearCount : 0,
    // 锯齿顶只给**数据里明确写了 industrial** 的楼：`buildingKind()` 的推断是占位，
    // 拿它给 12k 栋低层加锯齿顶会白烧三角形，也会把"低楼只有女儿墙"的既有断言打红。
    sawtoothTeeth: building.kind === 'industrial' && height < 40 ? base.sawtoothTeeth : 0,
    mast: base.mast && height >= MASSING.spireFrom,
    tanks: base.tanks && height >= 30,
  };
}
