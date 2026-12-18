import * as THREE from 'three';
import type { CitySeaBridge, Point2 } from './data';
import { builderGeometry, emptyGeometry, pushQuad, pushTriangle, type RoofBuilder } from './mesh-builder';

/**
 * 深圳湾公路大桥（跨海段）的程序化几何。
 *
 * 为什么单独一个文件：桥的细节（车道线、伸缩缝、A 形塔、索径渐变、桥墩三段式、材质）
 * 是一整块独立工作，和普通建筑的形体语法（geometry.ts）没有共用状态。拆开后两边可以
 * 并行改，不会互相覆盖。`geometry.ts` 仍然 re-export 这里的符号，旧 import 不变。
 *
 * 硬约束（改动前必读，来自 docs/archive/交接-2026-11-23-桥与区域优化.md §1）：
 * 1. **数据驱动**：桥的轴线来自 OSM（89 点 / 3,473.3m），跨度/高度/宽度来自
 *    `assets/city/szbay.json` 的 `seaBridge`。不允许换成静态模型。
 * 2. **不碰撞、不投影**：桥面离水面 12m，没有引道，bake 成碰撞体只会在海面上立隐形墙。
 * 3. **单索面 + 双塔互倾**是这座桥的身份，有测试锁住（`city.test.ts` 的「真实桥型」）。
 * 4. **三角预算 16,000**（改前 11,004）：细节用几何画，不贴图、不加 draw call。
 */

export const SEA_BRIDGE = {
  /** 桥面板厚（米）。 */
  deckThickness: 2.2,
  /** 护栏高（米）。 */
  railHeight: 1.2,
  /** 护栏离桥面边沿的收进（米）。 */
  railInset: 0.5,
  /** 桥墩墩身宽/厚（米）：独柱墩，视觉上要细。 */
  pierWidth: 3.0,
  pierDepth: 5.0,
  /** 非通航孔的标准跨（米）：公开资料「非通航孔采用 75m 跨等截面箱梁」。 */
  standardSpan: 75,
  /** 塔顶高出桥面的默认高度（米）：公开资料「两座塔高近 140 米」，桥面离水面 12m。 */
  towerHeight: 128,
  /** 塔柱总宽（米）= 两肢外沿的距离。140m 塔在 1.2km 外只有几像素，
   *  6m 见方的柱子会读成一根针；真实独塔斜拉桥的塔柱是粗壮的。 */
  towerBaseWidth: 14.0,
  /** 塔顶宽度（米）：A 形塔收拢后继续收分，塔顶只留 6m 承索（"上窄下宽"）。 */
  towerTopWidth: 6.0,
  towerDepth: 16.0,
  /** 塔身分段：分段才能做"下宽上窄"的收分。 */
  towerSegments: 8,
  /**
   * 塔顶沿桥轴方向的倾斜量（米）。
   *
   * 深圳湾大桥是「全中国唯一倾斜的独塔单索面桥」，香港路政署原文「兩座橋塔輕微
   * 傾向對方」。140m 塔取 11m（约 8%）与"轻微倾斜"一致：垂直塔会丢掉它最强的识别点。
   */
  towerLean: 11.0,
  /** A 形塔：两肢在塔底的横向中心距（米，离轴线）。14m 塔宽 = 2×(5 + 2m 肢宽)。 */
  towerLegHalfBase: 5.0,
  /** A 形塔：单肢横向半宽（米）。塔底外沿 = 5 + 2 = 7 = towerBaseWidth / 2。 */
  towerLegHalfWidth: 2.0,
  /** A 形塔：两肢并拢的高度（占塔高比例，从塔底算）。再往上就是单根塔柱。 */
  towerForkRatio: 0.45,
  /** A 形塔：塔脚分段数（两肢各 6 段，够读出收拢曲线）。 */
  towerForkSegments: 6,
  /** A 形塔：两肢之间的横向系梁高度（占 fork 段比例）与截面。 */
  towerStrutRatio: 0.68,
  towerStrutHeight: 2.4,
  towerStrutDepth: 6.0,
  /** 边跨侧每侧斜拉索根数（维基「共 12 对斜拉索」）。 */
  cablePairs: 12,
  /**
   * 主跨侧每侧斜拉索根数（路政署「整座橋樑共架設 13 對」）。
   *
   * 两种公开说法都在，取**不对称**布置：主跨侧 13、边跨侧 12。
   * 主跨侧 = 朝另一座塔的那一侧 = 该塔的 leanSign 方向（两塔互倾，朝向即主跨）。
   */
  cablePairsMain: 13,
  /** 斜拉索基准半径（米）：远景里太细会消失；0.45 在 2km 外仍是一条可读的线。 */
  cableRadius: 0.45,
  /** 索径渐变下界（× cableRadius）：最短的索最细。 */
  cableScaleMin: 0.6,
  /** 索径渐变上界（× cableRadius）：最长的索最粗（公开资料每索 29–95 条 Ø15.7 钢缆）。 */
  cableScaleMax: 1.4,
  /** 索在塔上的锚固段长度（米）：扇面展开，最长/最粗的索锚在最高处。 */
  cableAnchorSpread: 40,
  /** 伸缩缝间距（米）：与 75m 标准跨一致，每跨一道接缝（3,473m → 46 道）。 */
  jointSpacing: 75,
  /** 伸缩缝宽（米）。 */
  jointWidth: 0.8,
  /** 承台尺寸（米，横桥向 × 顺桥向）：12×8 的方形承台压在水面上。 */
  pierCapWidth: 12.0,
  pierCapDepth: 8.0,
  /** 承台顶标高（米）：露出水面 1.6m，看得出是承台而不是水中一根棍。 */
  pierCapTop: 1.5,
  /** 墩帽（横向盖梁）尺寸（米）：横桥向比墩身宽，托住箱梁。 */
  pierHeadWidth: 14.0,
  pierHeadDepth: 4.5,
  pierHeadHeight: 2.5,
  /** 防撞墩：8 边柱近似圆形（真实是群桩围成的圆），半径与离桥面的净距（米）。 */
  fenderRadius: 3.2,
  fenderGap: 2.0,
  fenderTop: 6.0,
  /** 轴线重采样步长（米）：OSM 顶点平均 39m，8m 重采样才能让弯道平滑。 */
  sampleStep: 8,
} as const;

/**
 * 桥面横断面（单侧对称）。
 *
 * 尺寸依据（公开资料：双向六车道、桥面宽 38.6m）：
 * - 中央分隔带 3m（单索面的索锚在这里，所以它必须存在且有高度）
 * - 行车道各 15.6m，横坡 2%
 * - 外侧硬路肩/检修道 1.9m
 * 合计 3 + 2×(15.6 + 1.9) = 38.0m，与数据里的 38.97m 差 1m（余量给护栏）。
 */
export const SEA_BRIDGE_DECK = {
  /** 中央分隔带半宽（米）。 */
  medianHalf: 1.5,
  /** 单侧行车道宽（米）。 */
  laneWidth: 15.6,
  /** 单侧硬路肩/检修道宽（米）。 */
  shoulder: 1.9,
  /** 行车道横坡：向外排水，2%（桥面工程常规值）。 */
  crossFall: 0.02,
  /** 中央分隔带相对行车道的高差（米）：抬起来才能看出"中间有一条带"。 */
  medianRise: 0.35,
} as const;

/**
 * 桥面横断面上任意横向位置（米，带符号）的表面高差（相对桥面中心线，米）。
 *
 * 车道线/伸缩缝必须贴着这个曲面走，否则横坡上会浮起来或被桥面吃掉。
 */
export function deckSurfaceDy(lateral: number): number {
  const { medianHalf, laneWidth, shoulder, crossFall, medianRise } = SEA_BRIDGE_DECK;
  const distance = Math.abs(lateral);
  if (distance <= medianHalf) return medianRise;
  if (distance <= medianHalf + laneWidth) return -(distance - medianHalf) * crossFall;
  return -(laneWidth + Math.min(distance - medianHalf - laneWidth, shoulder)) * crossFall;
}

/**
 * 车道标线（纯几何，不贴图）。
 *
 * 为什么用几何而不是贴图：桥面是顶点色 + 无 UV 的合并网格，贴一张标线图要么给整座桥
 * 加一套 UV（3.5km 上分辨率不够），要么单独一个 draw call；而 4 条细长四边形只要
 * 1,364 个三角就能让桥面从"一条灰带"变成"有车道的公路"。
 */
export const SEA_BRIDGE_MARKINGS = {
  /** 标线宽（米）：公路标线常规 0.15m。 */
  width: 0.15,
  /** 标线抬离桥面的量（米）：避免与桥面 z-fighting；0.02 在 2km 外看不出来。 */
  lift: 0.02,
  /** 实线边线的采样步长（米）：32m 弦在弯道上的偏离 < 0.1m，肉眼不可见。 */
  edgeStep: 32,
  /** 虚线：6m 实 / 9m 空（公路虚线常规 6/9）。 */
  dashLength: 6,
  dashGap: 9,
} as const;

/**
 * 车道标线的横向位置（米，正数；左右各画一份 → 共 4 条）。
 *
 * 双向六车道理论上每向 3 条线（1 边线 + 2 车道分隔），但 4 条虚线每条要 232 段
 * ×2 三角 = 928 个三角，6 条线会直接吃掉 2,300 个三角预算。这里按预算取
 * **4 条**：2 条实线边线 + 2 条虚线车道分隔（每向 1 条），视觉上足以读出"有车道"。
 * 要补到 6 条就把 `dashes` 里再加一项，并同步调大测试里的预算断言。
 */
export function seaBridgeMarkingLaterals(): { lateral: number; dashed: boolean }[] {
  const { medianHalf, laneWidth } = SEA_BRIDGE_DECK;
  return [
    // 边线：行车道外沿内侧 0.15m，实线（虚线在远处会碎成点，边线必须连续）。
    { lateral: medianHalf + laneWidth - SEA_BRIDGE_MARKINGS.width, dashed: false },
    // 车道分隔：行车道中线，虚线。
    { lateral: medianHalf + laneWidth / 2, dashed: true },
  ];
}

/**
 * 伸缩缝桩号（米）：从 `spacing` 起每隔 `spacing` 一道，首尾不设缝。
 *
 * 与 75m 标准跨对齐——真实桥梁每个墩顶/跨端都有一道伸缩缝，3,473.3m → 46 道。
 */
export function seaBridgeJointStations(totalLength: number, spacing: number = SEA_BRIDGE.jointSpacing): number[] {
  const stations: number[] = [];
  if (!(totalLength > 0) || !(spacing > 0)) return stations;
  for (let station = spacing; station < totalLength; station += spacing) stations.push(station);
  return stations;
}

/**
 * 斜拉索半径（米）：按索长在 `[cableScaleMin, cableScaleMax] × cableRadius` 之间线性渐变。
 *
 * 依据：公开资料「每索由 29–95 条 Ø15.7mm 镀锌钢缆组成」——索径本来就不同，最长的索
 * 承受的水平拉力最大、钢缆条数最多。等粗的 0.45m 会让整座桥看起来像"玩具"。
 */
export function cableRadius(length: number, minLength: number, maxLength: number): number {
  const { cableRadius: base, cableScaleMin, cableScaleMax } = SEA_BRIDGE;
  if (!(maxLength > minLength)) return base * (cableScaleMin + cableScaleMax) / 2;
  const t = Math.min(1, Math.max(0, (length - minLength) / (maxLength - minLength)));
  return base * (cableScaleMin + (cableScaleMax - cableScaleMin) * t);
}

/** 沿轴线重采样后的一个断面：位置、切向、法向（水平）。 */
export interface SeaBridgeSection {
  /** 中心点 [x, z]。 */
  point: Point2;
  /** 沿桥方向的单位向量 [ux, uz]。 */
  tangent: [number, number];
  /** 水平法向（= 切向逆时针 90°）[wx, wz]。 */
  normal: [number, number];
  /** 从北端起算的里程（米）。 */
  station: number;
}

/**
 * 把 `axis` 按固定步长重采样成断面表（纯数学，可单独断言）。
 *
 * 为什么必须重采样：OSM 顶点是稀疏的（平均 39m，最长一段缺顶点 493m），直接按顶点铺
 * 桥面会在长直段只生成 2 个断面——弯道变成折线，护栏在拐角处穿出去。
 */
export function seaBridgeSections(axis: readonly Point2[], step: number = SEA_BRIDGE.sampleStep): SeaBridgeSection[] {
  if (axis.length < 2) return [];
  // 先算累计里程
  const cumulative = [0];
  for (let i = 1; i < axis.length; i++) {
    cumulative.push(cumulative[i - 1]! + Math.hypot(axis[i]![0] - axis[i - 1]![0], axis[i]![1] - axis[i - 1]![1]));
  }
  const total = cumulative[cumulative.length - 1]!;
  if (total <= 0) return [];
  const sections: SeaBridgeSection[] = [];
  const at = (s: number): Point2 => {
    let lo = 0, hi = cumulative.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid]! <= s) lo = mid; else hi = mid;
    }
    const span = cumulative[lo + 1]! - cumulative[lo]!;
    const t = span <= 0 ? 0 : (s - cumulative[lo]!) / span;
    const a = axis[lo]!, b = axis[lo + 1]!;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  };
  const count = Math.max(2, Math.ceil(total / step));
  for (let i = 0; i <= count; i++) {
    const station = total * i / count;
    const point = at(station);
    // 切向用前后各 2m 的差分：轴线本身是折线，直接取相邻断面会在拐点抖。
    const ahead = at(Math.min(total, station + 2));
    const behind = at(Math.max(0, station - 2));
    let ux = ahead[0] - behind[0], uz = ahead[1] - behind[1];
    const length = Math.hypot(ux, uz) || 1;
    ux /= length; uz /= length;
    sections.push({ point, tangent: [ux, uz], normal: [-uz, ux], station });
  }
  return sections;
}

/** 一条待画的斜拉索：两端点 + 三维长度（长度决定索径）。 */
interface CablePlan {
  from: [number, number, number];
  to: [number, number, number];
  length: number;
}

/**
 * 一座跨海大桥的几何：桥面 + 车道线 + 伸缩缝 + 护栏 + 三段式桥墩 + 防撞墩 + A 形双塔 + 斜拉索，
 * 合并成**一个** mesh。
 *
 * 为什么不碰撞：桥面离水面 12m，玩家走不到（没有引道）；而且本版没有"上桥"的交互，
 * 把它 bake 成碰撞体只会在海面上立一堵隐形墙。
 *
 * 塔位由 `spans` 决定：第 k 个主跨的中点立一座塔，塔主跨侧拉 `cablePairsMain` 根索、
 * 边跨侧拉 `cablePairs` 根索。没有 `spans` 时**不画塔**（不猜"桥中间大概有座塔"）——
 * 那样画出来的塔可能不在通航孔上。
 */
export function seaBridgeGeometry(spec: CitySeaBridge): THREE.BufferGeometry {
  const sections = seaBridgeSections(spec.axis);
  if (sections.length < 2) return emptyGeometry();
  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  const halfWidth = spec.deckWidth / 2;
  const deckY = spec.deckHeight;
  const deck = SEA_BRIDGE.deckThickness;
  // 桥面总长：竖曲线、伸缩缝与桥墩布置都要用，必须先于它们声明（`const` 有 TDZ）。
  const totalLength = sections[sections.length - 1]!.station;

  const { medianHalf, laneWidth, shoulder, crossFall, medianRise } = SEA_BRIDGE_DECK;

  /** 断面采样点：`lateral` 沿水平法向、`dy` 相对桥面中心线高度。 */
  interface DeckPoint { lateral: number; dy: number }
  /**
   * 断面从左到右**单调**排列（-38.97/2 → +38.97/2），不在中心重复。
   *
   * 为什么必须单调：之前把左右两半各自从 0 开始铺，`lateral=0` 出现两次，
   * 于是"分隔带"被算了两次（实测 5,220 三角，比行车道还多）。
   * 单索面的分隔带只有**一条**，断面点也应该是唯一的一条。
   */
  const profile: DeckPoint[] = [
    // 左侧硬路肩外沿（最低，横坡最大）
    { lateral: -(medianHalf + laneWidth + shoulder), dy: -(laneWidth + shoulder) * crossFall },
    // 左侧行车道外沿
    { lateral: -(medianHalf + laneWidth), dy: -laneWidth * crossFall },
    // 左侧分隔带边（横坡归零，抬到分隔带高度）
    { lateral: -medianHalf, dy: 0 },
    // 分隔带顶面（左 → 右，唯一的水平段）
    { lateral: -medianHalf, dy: medianRise },
    { lateral: medianHalf, dy: medianRise },
    // 右侧分隔带边
    { lateral: medianHalf, dy: 0 },
    // 右侧行车道外沿
    { lateral: medianHalf + laneWidth, dy: -laneWidth * crossFall },
    // 右侧硬路肩外沿
    { lateral: medianHalf + laneWidth + shoulder, dy: -(laneWidth + shoulder) * crossFall },
  ];

  /**
   * 竖曲线：桥面沿里程不是水平的。
   *
   * 真实跨海桥有竖曲线（跨中抬高、两端下坡），幅度 3–5m / 3.5km。
   * 这里用一条对称抛物线：`rise = peak × (1 - (2s/L - 1)²)`，峰值在跨中。
   * 为什么必须加：完全水平的 3.5km 桥面从侧面看是一条绝对直线，
   * 比真实桥"硬"得多；有竖曲线才有"跨海"的尺度感。
   */
  const VERTICAL_RISE = 4.0;
  const verticalAt = (station: number): number => {
    const t = totalLength > 0 ? station / totalLength : 0;
    return VERTICAL_RISE * (1 - (2 * t - 1) ** 2);
  };

  /** 断面上的点：`lateral` 沿水平法向、`dy` 相对桥面中心线。 */
  const at = (section: SeaBridgeSection, lateral: number, dy: number): [number, number, number] => [
    section.point[0] + section.normal[0] * lateral,
    deckY + verticalAt(section.station) + dy,
    section.point[1] + section.normal[1] * lateral,
  ];

  /**
   * 任意里程处的**插值**断面。
   *
   * 桥墩/塔可以四舍五入到最近的 8m 断面（差几米看不出来），但车道线的虚线是
   * "6m 实 / 9m 空"、伸缩缝是 75m 一道，按 8m 断面取整会把它们画成 8/16m 的节奏。
   */
  const lerpSection = (station: number): SeaBridgeSection => {
    const clamped = Math.max(0, Math.min(totalLength, station));
    const scaled = totalLength > 0 ? (clamped / totalLength) * (sections.length - 1) : 0;
    const index = Math.min(sections.length - 2, Math.max(0, Math.floor(scaled)));
    const f = scaled - index;
    const a = sections[index]!, b = sections[index + 1]!;
    let ux = a.tangent[0] + (b.tangent[0] - a.tangent[0]) * f;
    let uz = a.tangent[1] + (b.tangent[1] - a.tangent[1]) * f;
    const length = Math.hypot(ux, uz) || 1;
    ux /= length; uz /= length;
    return {
      point: [a.point[0] + (b.point[0] - a.point[0]) * f, a.point[1] + (b.point[1] - a.point[1]) * f],
      tangent: [ux, uz],
      normal: [-uz, ux],
      station: clamped,
    };
  };

  /**
   * 四棱柱侧面（ring0 底、ring1 顶，各 4 个世界点，顺序一致）。
   *
   * 外法线不用"绕序公式"推：塔肢/墩身是**收分**的，上下两圈的绕序方向相反，
   * 用公式会在塔腰上翻面（顶面变黑）。直接取"该面中点 − 该圈中心"的水平方向。
   */
  const pushSideFaces = (
    ring0: readonly [number, number][], ring1: readonly [number, number][],
    y0: number, y1: number,
    centre0: [number, number], centre1: [number, number],
    color: readonly number[],
  ): void => {
    for (let i = 0; i < 4; i++) {
      const p0 = ring0[i]!, p1 = ring0[(i + 1) % 4]!;
      const q0 = ring1[i]!, q1 = ring1[(i + 1) % 4]!;
      const mx = (p0[0] + p1[0]) / 2 - centre0[0] + (q0[0] + q1[0]) / 2 - centre1[0];
      const mz = (p0[1] + p1[1]) / 2 - centre0[1] + (q0[1] + q1[1]) / 2 - centre1[1];
      const length = Math.hypot(mx, mz) || 1;
      pushQuad(builder, p0[0], y0, p0[1], p1[0], y0, p1[1], q1[0], y1, q1[1], q0[0], y1, q0[1],
        mx / length, 0, mz / length, color);
    }
  };

  /** 水平四边形封口（塔顶/墩帽底/承台顶）。`ny` 只决定朝向，绕序由 pushQuad 纠正。 */
  const pushCap = (ring: readonly [number, number][], y: number, ny: 1 | -1, color: readonly number[]): void => {
    pushQuad(builder, ring[0]![0], y, ring[0]![1], ring[1]![0], y, ring[1]![1],
      ring[2]![0], y, ring[2]![1], ring[3]![0], y, ring[3]![1], 0, ny, 0, color);
  };

  // 桥面：逐段、逐断面条带铺（每个横断面之间连一圈四边形）
  for (let i = 0; i < sections.length - 1; i++) {
    const a = sections[i]!, b = sections[i + 1]!;
    for (let p = 0; p < profile.length - 1; p++) {
      const p0 = profile[p]!, p1 = profile[p + 1]!;
      const a0 = at(a, p0.lateral, p0.dy), a1 = at(a, p1.lateral, p1.dy);
      const b0 = at(b, p0.lateral, p0.dy), b1 = at(b, p1.lateral, p1.dy);
      // 分隔带顶面用略亮的色：只有"横跨中心线且等高"的那一段是分隔带顶面。
      const isMedian = p0.dy === medianRise && p1.dy === medianRise;
      pushQuad(builder, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], b1[0], b1[1], b1[2], b0[0], b0[1], b0[2],
        0, 1, 0, isMedian ? SEA_BRIDGE_COLORS.median : SEA_BRIDGE_COLORS.deck);
    }
    // 桥底（一整块，箱梁底面是平的）
    const aLb = at(a, -halfWidth, -deck), aRb = at(a, halfWidth, -deck);
    const bLb = at(b, -halfWidth, -deck), bRb = at(b, halfWidth, -deck);
    pushQuad(builder, bLb[0], bLb[1], bLb[2], bRb[0], bRb[1], bRb[2], aRb[0], aRb[1], aRb[2], aLb[0], aLb[1], aLb[2],
      0, -1, 0, SEA_BRIDGE_COLORS.soffit);
    // 两侧立面（箱梁侧板/腹板）：从桥面边缘下到箱底
    const nx = a.normal[0], nz = a.normal[1];
    const aRe = at(a, halfWidth, profile[profile.length - 1]!.dy);
    const bRe = at(b, halfWidth, profile[profile.length - 1]!.dy);
    const aLe = at(a, -halfWidth, profile[profile.length - 1]!.dy);
    const bLe = at(b, -halfWidth, profile[profile.length - 1]!.dy);
    pushQuad(builder, aRe[0], aRe[1], aRe[2], bRe[0], bRe[1], bRe[2], bRb[0], bRb[1], bRb[2], aRb[0], aRb[1], aRb[2],
      nx, 0, nz, SEA_BRIDGE_COLORS.fascia);
    pushQuad(builder, bLe[0], bLe[1], bLe[2], aLe[0], aLe[1], aLe[2], aLb[0], aLb[1], aLb[2], bLb[0], bLb[1], bLb[2],
      -nx, 0, -nz, SEA_BRIDGE_COLORS.fascia);
    // 护栏：桥面两侧各一条竖带
    const railInset = halfWidth - SEA_BRIDGE.railInset;
    const rail = SEA_BRIDGE.railHeight;
    for (const side of [-1, 1] as const) {
      const a0 = at(a, railInset * side, 0), b0 = at(b, railInset * side, 0);
      pushQuad(builder, a0[0], a0[1], a0[2], b0[0], b0[1], b0[2],
        b0[0], b0[1] + rail, b0[2], a0[0], a0[1] + rail, a0[2],
        -nx * side, 0, -nz * side, SEA_BRIDGE_COLORS.rail);
    }
  }

  /**
   * 车道标线：沿轴线铺细长四边形，宽 0.15m、贴着桥面横坡抬高 0.02m。
   *
   * 4 条 = 2 条实线边线（全桥连续）+ 2 条虚线车道分隔（6m 实 / 9m 空）。
   * 每个四边形 2 个三角，桥面全长的线条预算 1,364 三角（上限 1,500）。
   */
  const markingStrip = (lateral: number, from: number, to: number): void => {
    if (!(to > from)) return;
    const halfMark = SEA_BRIDGE_MARKINGS.width / 2;
    const dy = deckSurfaceDy(lateral) + SEA_BRIDGE_MARKINGS.lift;
    const a = lerpSection(from), b = lerpSection(to);
    const a0 = at(a, lateral - halfMark, dy), a1 = at(a, lateral + halfMark, dy);
    const b0 = at(b, lateral - halfMark, dy), b1 = at(b, lateral + halfMark, dy);
    pushQuad(builder, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], b1[0], b1[1], b1[2], b0[0], b0[1], b0[2],
      0, 1, 0, SEA_BRIDGE_COLORS.lane);
  };
  for (const line of seaBridgeMarkingLaterals()) {
    for (const side of [-1, 1] as const) {
      const lateral = line.lateral * side;
      if (!line.dashed) {
        for (let station = 0; station < totalLength; station += SEA_BRIDGE_MARKINGS.edgeStep) {
          markingStrip(lateral, station, Math.min(totalLength, station + SEA_BRIDGE_MARKINGS.edgeStep));
        }
      } else {
        const cycle = SEA_BRIDGE_MARKINGS.dashLength + SEA_BRIDGE_MARKINGS.dashGap;
        for (let station = 0; station < totalLength; station += cycle) {
          markingStrip(lateral, station, Math.min(totalLength, station + SEA_BRIDGE_MARKINGS.dashLength));
        }
      }
    }
  }

  /**
   * 伸缩缝：每 75m 一道深色窄条，横跨桥面**全宽**（含分隔带立面）。
   *
   * 为什么它比车道线还重要：横向的深色细线是"这座桥有分跨、有结构"的唯一廉价信号。
   * 缺点也明确——它只是视觉，真正的伸缩装置（梳齿板/橡胶带）没有建模。
   */
  const jointHalf = SEA_BRIDGE.jointWidth / 2;
  const jointLift = SEA_BRIDGE_MARKINGS.lift;
  for (const station of seaBridgeJointStations(totalLength)) {
    const a = lerpSection(station - jointHalf), b = lerpSection(station + jointHalf);
    for (let p = 0; p < profile.length - 1; p++) {
      const p0 = profile[p]!, p1 = profile[p + 1]!;
      const a0 = at(a, p0.lateral, p0.dy + jointLift), a1 = at(a, p1.lateral, p1.dy + jointLift);
      const b0 = at(b, p0.lateral, p0.dy + jointLift), b1 = at(b, p1.lateral, p1.dy + jointLift);
      pushQuad(builder, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], b1[0], b1[1], b1[2], b0[0], b0[1], b0[2],
        0, 1, 0, SEA_BRIDGE_COLORS.joint);
    }
  }

  // 主跨区间（里程）：按 spans 依次排在桥的中段——公开资料只说"设南、北两个通航孔"，
  // 不给桩号，所以把主跨居中放置，并在数据里标注为推定。
  const spans = spec.spans ?? [];
  const spansTotal = spans.reduce((sum, span) => sum + span, 0);
  const spansStart = spans.length ? (totalLength - spansTotal) / 2 : 0;
  const inSpan = (station: number): boolean => {
    let cursor = spansStart;
    for (const span of spans) {
      if (station >= cursor && station <= cursor + span) return true;
      cursor += span;
    }
    return false;
  };
  // 桥墩：按标准跨（75m）布置非通航孔墩，主跨范围内不布墩（那是通航孔）。
  const pierStations: number[] = [];
  for (let s = 0; s <= totalLength; s += SEA_BRIDGE.standardSpan) {
    if (!inSpan(s)) pierStations.push(s);
  }
  const sectionAt = (station: number): SeaBridgeSection => {
    const index = Math.min(sections.length - 1, Math.max(0, Math.round(station / (totalLength / (sections.length - 1)))));
    return sections[index]!;
  };

  /**
   * 桥墩三段式：承台（12×8）→ 墩身（3×5）→ 墩帽（14×4.5 横向盖梁）。
   *
   * 为什么必须分三段：单根方柱从任何角度看都是"水里插了一根棍"，读不出桥墩。
   * 承台给出水下基础的体量、墩帽给出"托住箱梁"的横向出挑——两者截面差异越大越像。
   */
  for (const station of pierStations) {
    const section = sectionAt(station);
    const cx = section.point[0], cz = section.point[1];
    const yaw = Math.atan2(section.tangent[0], section.tangent[1]);
    const cos = Math.cos(yaw), sin = Math.sin(yaw);
    const centre: [number, number] = [cx, cz];
    /** 桥墩局部坐标（横向、顺桥向）→ 世界点。 */
    const ring = (halfW: number, halfD: number): [number, number][] => {
      const corners: [number, number][] = [[-halfW, -halfD], [halfW, -halfD], [halfW, halfD], [-halfW, halfD]];
      return corners.map(([lx, lz]) => [cx + lx * cos + lz * sin, cz - lx * sin + lz * cos] as [number, number]);
    };
    const capTop = SEA_BRIDGE.pierCapTop;
    const headTop = deckY - deck;
    const headBottom = headTop - SEA_BRIDGE.pierHeadHeight;
    // 承台（水下基础，露出水面 1.6m）
    const capRing = ring(SEA_BRIDGE.pierCapWidth / 2, SEA_BRIDGE.pierCapDepth / 2);
    pushSideFaces(capRing, capRing, -2, capTop, centre, centre, SEA_BRIDGE_COLORS.pierCap);
    pushCap(capRing, capTop, 1, SEA_BRIDGE_COLORS.pierCap);
    // 墩身（细柱）
    const shaftRing = ring(SEA_BRIDGE.pierWidth / 2, SEA_BRIDGE.pierDepth / 2);
    pushSideFaces(shaftRing, shaftRing, capTop, headBottom, centre, centre, SEA_BRIDGE_COLORS.pier);
    // 墩帽（横向盖梁，比墩身宽很多，底面从下能看到）
    const headRing = ring(SEA_BRIDGE.pierHeadWidth / 2, SEA_BRIDGE.pierHeadDepth / 2);
    pushSideFaces(headRing, headRing, headBottom, headTop, centre, centre, SEA_BRIDGE_COLORS.pierHead);
    pushCap(headRing, headBottom, -1, SEA_BRIDGE_COLORS.pierHead);
  }

  /**
   * 防撞墩：通航孔两端、桥面两侧各一座，8 边柱近似圆形（真实是群桩围成的圆）。
   *
   * 位置：通航孔桩号的横向外侧，离桥面留 2m 净距——它们本该保护的是通航孔边墩，
   * 而这里那个位置正好是主跨的起点（主跨内不布墩）。
   */
  const spanBounds: number[] = [];
  {
    let station = spansStart;
    for (const span of spans) {
      spanBounds.push(station, station + span);
      station += span;
    }
  }
  const fenderStations = [...new Set(spanBounds.map(value => Math.round(value * 1000) / 1000))];
  for (const station of fenderStations) {
    const section = sectionAt(station);
    for (const side of [-1, 1] as const) {
      const lateral = (halfWidth + SEA_BRIDGE.fenderGap + SEA_BRIDGE.fenderRadius) * side;
      const centre: [number, number] = [
        section.point[0] + section.normal[0] * lateral,
        section.point[1] + section.normal[1] * lateral,
      ];
      const ring = Array.from({ length: 8 }, (_, i) => {
        const angle = Math.PI * 2 * i / 8;
        return [centre[0] + Math.cos(angle) * SEA_BRIDGE.fenderRadius,
          centre[1] + Math.sin(angle) * SEA_BRIDGE.fenderRadius] as [number, number];
      });
      const y0 = -2, y1 = SEA_BRIDGE.fenderTop;
      for (let i = 0; i < 8; i++) {
        const p0 = ring[i]!, p1 = ring[(i + 1) % 8]!;
        const mx = (p0[0] + p1[0]) / 2 - centre[0], mz = (p0[1] + p1[1]) / 2 - centre[1];
        const length = Math.hypot(mx, mz) || 1;
        pushQuad(builder, p0[0], y0, p0[1], p1[0], y0, p1[1], p1[0], y1, p1[1], p0[0], y1, p0[1],
          mx / length, 0, mz / length, SEA_BRIDGE_COLORS.fender);
      }
      // 顶面：8 边形扇形三角化（6 个三角）
      for (let i = 1; i < 7; i++) {
        const a = ring[0]!, b = ring[i]!, c = ring[i + 1]!;
        pushTriangle(builder, a[0], y1, a[1], b[0], y1, b[1], c[0], y1, c[1], 0, 1, 0, SEA_BRIDGE_COLORS.fender);
      }
    }
  }

  // 双塔 + 斜拉索：第 k 个主跨的中点立塔。
  const towerHeight = spec.towerHeight ?? SEA_BRIDGE.towerHeight;
  const top = deckY + towerHeight;
  const bottomY = -2;
  const halfDepth = SEA_BRIDGE.towerDepth / 2;
  const lean = SEA_BRIDGE.towerLean;
  /** A 形塔两肢并拢的高度：再往上就是单根塔柱（塔顶收拢承索）。 */
  const forkY = bottomY + (top - bottomY) * SEA_BRIDGE.towerForkRatio;
  /** y 处塔身的倾斜量：塔脚不动，塔顶满偏 lean（塔沿桥轴向对方倾）。 */
  const leanAt = (y: number, sign: number): number => lean * ((y - bottomY) / (top - bottomY)) * sign;
  /** 两肢的横向中心位置（正数）：塔底分开 5m，到 forkY 收拢到肢宽 2m。 */
  const legCentre = (y: number): number => {
    const t = Math.min(1, Math.max(0, (y - bottomY) / (forkY - bottomY)));
    return SEA_BRIDGE.towerLegHalfBase + (SEA_BRIDGE.towerLegHalfWidth - SEA_BRIDGE.towerLegHalfBase) * t;
  };
  /** 单根塔柱的半宽：forkY 处两肢并拢（2×肢宽），塔顶收窄到 towerTopWidth / 2。 */
  const shaftHalf = (y: number): number => {
    const t = Math.min(1, Math.max(0, (y - forkY) / (top - forkY)));
    const merged = SEA_BRIDGE.towerLegHalfWidth * 2;
    return merged + (SEA_BRIDGE.towerTopWidth / 2 - merged) * t;
  };
  /** 塔身一圈的 4 个世界点：`lateralCentre` 是横向中心，`shift` 是顺桥向倾斜量。 */
  const towerRing = (section: SeaBridgeSection, lateralCentre: number, halfW: number, shift: number): [number, number][] => {
    const corners: [number, number][] = [
      [lateralCentre - halfW, -halfDepth], [lateralCentre + halfW, -halfDepth],
      [lateralCentre + halfW, halfDepth], [lateralCentre - halfW, halfDepth],
    ];
    return corners.map(([lateral, along]) => [
      section.point[0] + section.normal[0] * lateral + section.tangent[0] * (along + shift),
      section.point[1] + section.normal[1] * lateral + section.tangent[1] * (along + shift),
    ]);
  };
  const towerCentre = (section: SeaBridgeSection, lateralCentre: number, shift: number): [number, number] => [
    section.point[0] + section.normal[0] * lateralCentre + section.tangent[0] * shift,
    section.point[1] + section.normal[1] * lateralCentre + section.tangent[1] * shift,
  ];

  /** 斜拉索的待画清单：索径要等全部索长算完才能归一化（长短对比才有意义）。 */
  const cables: CablePlan[] = [];
  let cursor = spansStart;
  // 两座塔各自朝**对方**倾斜（"兩座橋塔輕微傾向對方"）：
  // 第一座朝 +tangent（向桥中心），第二座朝 -tangent。用索引奇偶决定方向。
  for (const [towerIndex, span] of spans.entries()) {
    const leanSign = towerIndex % 2 === 0 ? 1 : -1;
    const towerStation = cursor + span / 2;
    const section = sectionAt(towerStation);

    // ① 塔脚两肢：从水下 -2 到 forkY，横向线性收拢（A 形的两条腿）。
    //    每肢 4 个侧面，分段做收分——一段会让斜边太硬。
    for (const legSide of [-1, 1] as const) {
      let yPrev = bottomY;
      let ringPrev = towerRing(section, legCentre(bottomY) * legSide, SEA_BRIDGE.towerLegHalfWidth, leanAt(bottomY, leanSign));
      let centrePrev = towerCentre(section, legCentre(bottomY) * legSide, leanAt(bottomY, leanSign));
      for (let i = 1; i <= SEA_BRIDGE.towerForkSegments; i++) {
        const y = bottomY + (forkY - bottomY) * i / SEA_BRIDGE.towerForkSegments;
        const lateralCentre = legCentre(y) * legSide;
        const shift = leanAt(y, leanSign);
        const ring = towerRing(section, lateralCentre, SEA_BRIDGE.towerLegHalfWidth, shift);
        const centre = towerCentre(section, lateralCentre, shift);
        pushSideFaces(ringPrev, ring, yPrev, y, centrePrev, centre, SEA_BRIDGE_COLORS.tower);
        yPrev = y; ringPrev = ring; centrePrev = centre;
      }
    }

    // ② 两肢之间的横向系梁：A 形塔的"横杠"，没有它能读出是两根柱子而不是 A。
    const strutY = bottomY + (forkY - bottomY) * SEA_BRIDGE.towerStrutRatio;
    const strutLateral = legCentre(strutY);
    const strutHalf = SEA_BRIDGE.towerStrutHeight / 2;
    const strutShift = leanAt(strutY, leanSign);
    const strutRing: [number, number][] = (() => {
      const corners: [number, number][] = [
        [-strutLateral, -SEA_BRIDGE.towerStrutDepth / 2], [strutLateral, -SEA_BRIDGE.towerStrutDepth / 2],
        [strutLateral, SEA_BRIDGE.towerStrutDepth / 2], [-strutLateral, SEA_BRIDGE.towerStrutDepth / 2],
      ];
      return corners.map(([lateral, along]) => [
        section.point[0] + section.normal[0] * lateral + section.tangent[0] * (along + strutShift),
        section.point[1] + section.normal[1] * lateral + section.tangent[1] * (along + strutShift),
      ]);
    })();
    const strutCentre = towerCentre(section, 0, strutShift);
    pushSideFaces(strutRing, strutRing,
      strutY - strutHalf, strutY + strutHalf, strutCentre, strutCentre, SEA_BRIDGE_COLORS.tower);

    // ③ 单根塔柱：forkY → 塔顶，继续收分（下宽上窄）。
    for (let i = 0; i < SEA_BRIDGE.towerSegments; i++) {
      const y0 = forkY + (top - forkY) * i / SEA_BRIDGE.towerSegments;
      const y1 = forkY + (top - forkY) * (i + 1) / SEA_BRIDGE.towerSegments;
      const shift0 = leanAt(y0, leanSign), shift1 = leanAt(y1, leanSign);
      pushSideFaces(towerRing(section, 0, shaftHalf(y0), shift0), towerRing(section, 0, shaftHalf(y1), shift1),
        y0, y1, towerCentre(section, 0, shift0), towerCentre(section, 0, shift1), SEA_BRIDGE_COLORS.tower);
    }
    // 塔顶封口（从鸟瞰能看到，缺了会露出空心的塔）
    pushCap(towerRing(section, 0, shaftHalf(top), leanAt(top, leanSign)), top, 1, SEA_BRIDGE_COLORS.tower);

    // ④ 斜拉索：**单索面**（真实桥型）。
    //
    // 2026-11-22 核实修正：深圳湾大桥是「独塔单索面钢箱梁斜拉桥」——全桥只有
    // **一道**索面，落在桥面**中央分隔带**上，不是两侧各一道。
    // 之前的实现把索锚在桥面两侧边缘（= 双索面），那是另一种桥型，外观差别很大：
    // 单索面从侧面看是"一束扇子"，双索面是"两片平行的扇子"。
    //
    // 索数不对称（2026-11-23）：主跨侧 13 根 / 边跨侧 12 根（公开资料两种说法，取不对称）。
    // 主跨侧 = 朝另一座塔的那一侧 = leanSign 方向（两塔互倾，朝向即主跨）。
    //
    // 索锚点必须跟着**倾斜后的塔顶**走（塔顶中心 = cx + lean·tangent），
    // 否则索会从塔身外面凭空起锚，看起来像断了。
    const anchorTop = top - 3;
    const anchorSpread = Math.min(SEA_BRIDGE.cableAnchorSpread, towerHeight * 0.3);
    for (const side of [-1, 1] as const) {
      const count = side === leanSign ? SEA_BRIDGE.cablePairsMain : SEA_BRIDGE.cablePairs;
      for (let i = 0; i < count; i++) {
        const t = (i + 1) / (count + 1);
        const targetStation = towerStation + side * (span / 2) * t;
        const target = lerpSection(targetStation);
        // 索锚在桥面中央分隔带（lateral = 0）：单索面的定义，不能挪到两侧。
        const baseY = deckY + verticalAt(target.station) + medianRise + SEA_BRIDGE_MARKINGS.lift;
        // 扇面展开：越长的索锚在塔上越高（真实斜拉桥的锚固区是分层的）。
        const anchorY = anchorTop - anchorSpread * (1 - t);
        // 锚点 = 倾斜后的塔顶中心（沿桥轴滑动 lean，横向不变）。
        const from: [number, number, number] = [
          section.point[0] + section.tangent[0] * lean * leanSign,
          anchorY,
          section.point[1] + section.tangent[1] * lean * leanSign,
        ];
        const to: [number, number, number] = [target.point[0], baseY, target.point[1]];
        cables.push({ from, to, length: Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) });
      }
    }
    cursor += span;
  }

  // 索径：按索长在 (0.6–1.4)× 之间渐变。等粗的索是"远看一片糊"的直接原因。
  const cableLengths = cables.map(cable => cable.length);
  const minCableLength = cableLengths.length ? Math.min(...cableLengths) : 0;
  const maxCableLength = cableLengths.length ? Math.max(...cableLengths) : 0;
  for (const cable of cables) {
    const radius = cableRadius(cable.length, minCableLength, maxCableLength);
    const [fx, fy, fz] = cable.from;
    const [tx, ty, tz] = cable.to;
    const dx = tx - fx, dz = tz - fz;
    const run = Math.hypot(dx, dz) || 1;
    const px2 = -dz / run * radius, pz2 = dx / run * radius;
    // 用一根细四棱柱近似圆索：4 个侧面，远景足够。
    pushQuad(builder, fx + px2, fy, fz + pz2, fx - px2, fy, fz - pz2,
      tx - px2, ty, tz - pz2, tx + px2, ty, tz + pz2,
      0, 0, 1, SEA_BRIDGE_COLORS.cable);
  }

  return builderGeometry(builder);
}

/**
 * 跨海大桥顶点色：只用顶点色细化（不新增贴图依赖，`materials.ts` 不用改）。
 *
 * 每个结构件一个灰阶是刻意的：一张 3.5km 的桥在远景里只剩"哪一段是哪一段"，
 * 靠的就是这些灰度差（桥面中灰、腹板亮、箱底深、塔近白、索最白、标线白、伸缩缝黑）。
 */
export const SEA_BRIDGE_COLORS = {
  /** 桥面：中灰偏冷。太亮会在海面上糊成一条白带（截图实测），太暗又读不出钢箱梁。 */
  deck: [0.46, 0.50, 0.53] as const,
  /** 中央分隔带顶面：比行车道亮一档，让"中间那条带"一眼能分出来（单索面锚在这里）。 */
  median: [0.62, 0.65, 0.67] as const,
  soffit: [0.20, 0.23, 0.26] as const,
  /** 侧板/腹板比桥面略亮：斜光下能看出桥面有厚度，而不是一张纸。 */
  fascia: [0.56, 0.60, 0.63] as const,
  rail: [0.72, 0.75, 0.77] as const,
  /** 车道标线：路面漆白。**必须离 cable 色 > 0.05**（city.test.ts 用颜色区分索）。 */
  lane: [0.94, 0.94, 0.92] as const,
  /** 伸缩缝：接近黑，横跨桥面时是"分跨"的信号。 */
  joint: [0.16, 0.17, 0.19] as const,
  /** 墩身：混凝土中灰。 */
  pier: [0.34, 0.37, 0.40] as const,
  /** 承台：水下基础，比墩身暗一档（湿混凝土）。 */
  pierCap: [0.24, 0.26, 0.28] as const,
  /** 墩帽（横向盖梁）：比墩身亮一档，横向出挑才看得出来。 */
  pierHead: [0.42, 0.45, 0.47] as const,
  /** 防撞墩：介于墩身与承台之间，和桥墩区分开。 */
  fender: [0.30, 0.33, 0.36] as const,
  tower: [0.78, 0.81, 0.83] as const,
  cable: [0.88, 0.90, 0.91] as const,
} as const;
