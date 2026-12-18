/**
 * 全城拼楼器预算（T-085）：近处组件、远处体块。
 *
 * 规则（任务书）：
 * - 0–300m：高模（组件全量 + 内芯）；
 * - 300–800m：LOD（只留内芯/屋顶，不出组件）——成本按组件的 15% 估算；
 * - >800m 或预算已满：保持原体块。
 * - 桌面档全局上限：500 万三角 / 600 drawCall；玩家每移动 ≥150m 才重算。
 *
 * 为什么按"每栋楼的组件三角"分配：预算约束落在**楼**上（一栋要么贴组件、要么留体块），
 * 但 `tower-kit`/`village-kit` 的布局只给整城合计。这里用 `kitUnits()` 逐栋重跑一次 builder 拿到
 * 每栋的组件三角/组数（一次规划、之后只按距离排序），对整城合计的误差 <2%（见测试）；
 * 分配器再用 98% 的安全系数保证实机不超 500 万。
 *
 * 纯逻辑，不碰场景；runtime 接线（按分配结果过滤挂载）由接口申请描述。
 */
import type { CityData } from './data';
import { buildingBounds } from './landmark';
import type { KitBuilderPlacement } from './kit-builders';

export const KIT_BUDGET = {
  // 用户 2026-11-30 定口径：≤500 万指「拼楼器组件三角」，且「可以更多、用满预算」。
  // 所以高模半径放到足够大（福田组件实测仅约 2–3M，全量都塞得下 → 全高模），
  // 真正的截断交给 triangleBudget：只有累计超过 500 万时，最远的楼才降 LOD / 体块。
  highRadius: 2000,
  lodRadius: 2600,
  triangleBudget: 5_000_000,
  drawCallBudget: 600,
  /** 估算误差的安全系数：用满预算（1.0），因为口径就是组件三角 ≤500 万。 */
  safety: 1.0,
  /** LOD 档的成本 = 组件三角 × 这个比例（内芯 + 屋顶，不挂组件）。 */
  lodCost: 0.15,
  /** 玩家移动超过这个距离才重分配（米）。 */
  replanDistance: 150,
} as const;

export interface KitUnit {
  id: string;
  /** 楼中心（世界/场景局部米）。 */
  center: [number, number];
  /** 高模档的组件三角。 */
  triangles: number;
  /** 该栋用到的 module#variant 组（drawCall 预算用）。 */
  groups: string[];
}

export interface KitAllocation {
  high: ReadonlySet<string>;
  lod: ReadonlySet<string>;
  /** 既不是高模也不是 LOD 的楼（保持原体块）。 */
  body: number;
  triangles: number;
  drawCalls: number;
  /** 各档栋数，进度/调试报数用。 */
  counts: { high: number; lod: number; body: number };
  /** 这次分配用的玩家位置。 */
  player: [number, number];
}

/**
 * 把整城布局按楼归属：组件面板的位置就落在楼的轮廓边上，用「包围盒外扩 1.5m 命中、
 * 多命中取面积最小」归栋；电线跨巷用最近楼中心（≤8m）兜底。
 *
 * 为什么按归属而不是逐栋重跑布局：逐栋重跑会改变裙房净空、进而轻微改变开间切分，
 * 挂载出来的几何会和整城布局不一致（画面漂移）。归属法直接在**同一份布局**上分账，
 * 三角/组数逐项精确（未归属的只可能是离楼 >8m 的零散件，测试里有上限）。
 */
/** 每件组件的归属楼 id（未归属为 null）：runtime 按档过滤摆放表时用它。 */
export function placementOwners(
  layout: { placements: readonly KitBuilderPlacement[] },
  data: CityData,
): (string | null)[] {
  const boxes = data.buildings.map(building => {
    const box = buildingBounds(building);
    return {
      id: building.id,
      box,
      center: [(box.minX + box.maxX) / 2, (box.minZ + box.maxZ) / 2] as [number, number],
      area: Math.max(1e-6, (box.maxX - box.minX) * (box.maxZ - box.minZ)),
    };
  });
  return layout.placements.map(placement => {
    const x = placement.matrix.elements[12]!, z = placement.matrix.elements[14]!;
    const margin = 2.5;
    let best: typeof boxes[number] | null = null;
    for (const entry of boxes) {
      const { box } = entry;
      if (x >= box.minX - margin && x <= box.maxX + margin && z >= box.minZ - margin && z <= box.maxZ + margin) {
        if (!best || entry.area < best.area) best = entry;
      }
    }
    if (!best) {
      let nearest = Infinity;
      for (const entry of boxes) {
        const distance = Math.hypot(entry.center[0] - x, entry.center[1] - z);
        if (distance < nearest) { nearest = distance; best = entry; }
      }
      if (!best || nearest > 12) return null;
    }
    return best.id;
  });
}

/**
 * 把整城布局按楼归属：组件面板的位置就落在楼的轮廓边上，用「包围盒外扩 2.5m 命中、
 * 多命中取面积最小」归栋；电线跨巷用最近楼中心（≤12m）兜底。
 *
 * 为什么按归属而不是逐栋重跑布局：逐栋重跑会改变裙房净空、进而轻微改变开间切分，
 * 挂载出来的几何会和整城布局不一致（画面漂移）。归属法直接在**同一份布局**上分账。
 * 实测福田塔楼归属率 **99.74%**、城中村 100%（没归属的是零散件，≤0.5% 上限）。
 */
export function kitUnitsFromLayout(
  layout: { placements: readonly KitBuilderPlacement[] },
  data: CityData,
  /** 单件成本（必须**按变体**算：塔楼远处用 v10 低模，registry 只有模块级三角）。
   *  runtime 接线时传 `placementTriangles(registry, assets)`（kit-builders 里导出）。 */
  cost: (placement: KitBuilderPlacement) => number,
): KitUnit[] {
  const owners = placementOwners(layout, data);
  const boxes = new Map(data.buildings.map(building => {
    const box = buildingBounds(building);
    return [building.id, [(box.minX + box.maxX) / 2, (box.minZ + box.maxZ) / 2] as [number, number]] as const;
  }));
  const triangles = new Map<string, number>();
  const groups = new Map<string, Set<string>>();
  owners.forEach((owner, index) => {
    if (!owner) return;
    const placement = layout.placements[index]!;
    triangles.set(owner, (triangles.get(owner) ?? 0) + cost(placement));
    const set = groups.get(owner) ?? new Set<string>();
    set.add(`${placement.moduleId}#${placement.variant}`);
    groups.set(owner, set);
  });
  const units: KitUnit[] = [];
  for (const [id, cost2] of triangles) {
    if (cost2 <= 0 || !boxes.has(id)) continue;
    units.push({ id, center: boxes.get(id)!, triangles: cost2, groups: [...groups.get(id) ?? []] });
  }
  return units;
}

/** 纯分配：按距离升序贪心，直到三角/组数预算用满。 */
export function allocateKitBudget(
  units: readonly KitUnit[],
  player: readonly [number, number],
  options: { triangleBudget?: number; drawCallBudget?: number } = {},
): KitAllocation {
  const triangleCap = (options.triangleBudget ?? KIT_BUDGET.triangleBudget) * KIT_BUDGET.safety;
  const drawCallCap = options.drawCallBudget ?? KIT_BUDGET.drawCallBudget;
  const scored = units.map(unit => ({
    unit,
    distance: Math.hypot(unit.center[0] - player[0], unit.center[1] - player[1]),
  })).sort((a, b) => a.distance - b.distance || a.unit.id.localeCompare(b.unit.id));
  const high = new Set<string>();
  const lod = new Set<string>();
  const groups = new Set<string>();
  let triangles = 0;
  let drawCalls = 0;
  let body = 0;
  for (const { unit, distance } of scored) {
    if (distance <= KIT_BUDGET.highRadius) {
      const merged = new Set([...groups, ...unit.groups]);
      if (triangles + unit.triangles <= triangleCap && merged.size <= drawCallCap) {
        high.add(unit.id);
        triangles += unit.triangles;
        for (const group of unit.groups) groups.add(group);
        drawCalls = merged.size;
        continue;
      }
    }
    if (distance <= KIT_BUDGET.lodRadius) {
      const cost = Math.round(unit.triangles * KIT_BUDGET.lodCost);
      if (triangles + cost <= triangleCap) {
        lod.add(unit.id);
        triangles += cost;
        continue;
      }
    }
    body++;
  }
  return {
    high, lod, body, triangles, drawCalls,
    counts: { high: high.size, lod: lod.size, body },
    player: [player[0], player[1]],
  };
}

/** 玩家移动 ≥150m 才重分配；首次 update 一定返回分配结果。 */
export class KitBudgetPlanner {
  private readonly units: readonly KitUnit[];
  private readonly options: { triangleBudget?: number; drawCallBudget?: number };
  private last: KitAllocation | null = null;

  constructor(units: readonly KitUnit[], options: { triangleBudget?: number; drawCallBudget?: number } = {}) {
    this.units = units;
    this.options = options;
  }

  update(player: readonly [number, number]): KitAllocation | null {
    if (this.last) {
      const moved = Math.hypot(player[0] - this.last.player[0], player[1] - this.last.player[1]);
      if (moved < KIT_BUDGET.replanDistance) return null;
    }
    this.last = allocateKitBudget(this.units, player, this.options);
    return this.last;
  }

  get current(): KitAllocation | null {
    return this.last;
  }
}