/**
 * 地标入口前区（civic approach，T-civic）：给「政务/文化类地标」的可进入门洞补
 * **入口广场铺装 + 路缘 + 过街斑马线 + 门前净空**，并给路边停车一个「正门不占位」的禁停矩形。
 *
 * 为什么需要它：福田数据只给 spawn 附近一小块 `street.paving`（T-014 只管出生点一带），
 * 市民中心这类地标的门口是**裸地面**——没有铺装台面、没有路缘、跨门前服务道没有斑马线，
 * 路边停车还会停在正门轴线上挡住入口。这里用数据现算（interiors 门位 + roads 最近车行道），
 * 不改 futian.json，也不改 runtime/main。
 *
 * 口径：
 * - 只处理 `data.interiors` 里、其建筑 `kind ∈ kinds`（默认 `civic`）且楼高 ≥ `minBuildingHeight`
 *   （默认 45m）的门 —— 即"市民中心"这一档政务地标，其他场景/普通大堂零影响；
 * - 门的法向按 `data.ts` 约定：`yaw 0 = +x`，法向 `(cos yaw, sin yaw)`；
 * - 沿法向打一条射线找**最近的车行道**（`walkway=false`、`width ≥ 3`），
 *   广场深度 = 射线交点到路缘（减 0.2m），最浅 6m；过街斑马线铺在**这条路**上；
 * - 跨过车道后再补一段 `sidewalkDepth`（默认 12m）的人行道，把入口接到对面街区；
 * - 全部是纯函数，不 import three；几何由 `kit.ts`（铺装/门前柱）与 `props/markings.ts`（斑马线）
 *   消费，仍走原来那些渲染/碰撞路径。
 */
import type { BuildingKind, CityBuilding, CityData, Point2 } from '../data';

export interface CivicEntranceOptions {
  /** 哪些建筑用途算"需要入口前区的地标"。默认 `['civic']`。 */
  kinds?: readonly BuildingKind[];
  /** 楼高下限（米），挡住小型 civic 配套房。默认 45。 */
  minBuildingHeight?: number;
  /** 广场宽度（沿门前横向，米）。默认 22。 */
  width?: number;
  /** 车行道在门前法向多少米内算"这条街"。默认 60。 */
  maxRoadDistance?: number;
  /** 跨过车道后的人行道进深（米）；0 = 不做。默认 12。 */
  sidewalkDepth?: number;
  /** 斑马线横向宽度（米）。默认 13（比门洞略窄，两侧留护柱）。 */
  crossingWidth?: number;
  /** 禁停区从楼南立面外扩的深度（米），只用于 `civicFrontageKeepClear`。默认 55。 */
  keepClearDepth?: number;
}

export interface Bollard {
  x: number;
  z: number;
}

export interface EntranceCrossing {
  /** 车队中心线上的一点（斑马线中心）。 */
  center: Point2;
  /** 行人过街方向（门法向）。 */
  dir: Point2;
  /** 沿行人方向允许的半长（= 路宽/2 − 0.6，别压到路缘）。 */
  halfAlong: number;
  /** 横向半宽（= crossingWidth/2）。 */
  halfAcross: number;
  roadId: string;
  roadWidth: number;
}

export interface CivicEntrancePlaza {
  buildingId: string;
  buildingName: string;
  portal: Point2;
  normal: Point2;
  /** 广场铺装环（外环；可直接塞进 `street.paving`）。 */
  rings: Point2[][];
  /** 跨过车道后的人行道环；`sidewalkDepth > 0` 才有。 */
  sidewalk: Point2[][] | null;
  crossing: EntranceCrossing;
  /** 门前护柱（左右各 2 根；落铺装面上）。 */
  bollards: Bollard[];
  /** 花池（左右各 1 个；落铺装面上）。 */
  planters: Bollard[];
  /** 正门禁停矩形 [minX, minZ, maxX, maxZ]（世界米制）。 */
  keepClear: [number, number, number, number];
}

export interface CivicFrontageRect {
  buildingId: string;
  /** [minX, minZ, maxX, maxZ]；z 是"更南"的那一侧向外扩。 */
  rect: [number, number, number, number];
}

const DEFAULTS = {
  kinds: ['civic'] as readonly BuildingKind[],
  minBuildingHeight: 45,
  width: 22,
  maxRoadDistance: 60,
  sidewalkDepth: 12,
  crossingWidth: 13,
  keepClearDepth: 55,
} as const;

function resolve(options: CivicEntranceOptions = {}): Required<CivicEntranceOptions> {
  return {
    kinds: options.kinds ?? DEFAULTS.kinds,
    minBuildingHeight: options.minBuildingHeight ?? DEFAULTS.minBuildingHeight,
    width: options.width ?? DEFAULTS.width,
    maxRoadDistance: options.maxRoadDistance ?? DEFAULTS.maxRoadDistance,
    sidewalkDepth: options.sidewalkDepth ?? DEFAULTS.sidewalkDepth,
    crossingWidth: options.crossingWidth ?? DEFAULTS.crossingWidth,
    keepClearDepth: options.keepClearDepth ?? DEFAULTS.keepClearDepth,
  };
}

/** 射线（起点 + 单位方向）与线段求交，返回沿射线的距离（只取 t > 0）。 */
function rayVsSegment(
  origin: Point2, dir: Point2,
  a: Point2, b: Point2,
): number | null {
  const ex = b[0] - a[0];
  const ez = b[1] - a[1];
  const denom = dir[0] * ez - dir[1] * ex;
  if (Math.abs(denom) < 1e-9) return null;
  const ox = a[0] - origin[0];
  const oz = a[1] - origin[1];
  // origin + s*dir = a + u*(b-a)
  const s = (ox * ez - oz * ex) / denom;
  const u = (ox * dir[1] - oz * dir[0]) / denom;
  if (s <= 0 || u < 0 || u > 1) return null;
  return s;
}

/** 沿门法向的走廊环：从 `from` 到 `to` 米、横向 `width` 米。 */
function corridorRing(
  portal: Point2, normal: Point2,
  from: number, to: number, width: number,
): Point2[] {
  const side: Point2 = [-normal[1], normal[0]];
  const hw = width / 2;
  const ax = portal[0] + normal[0] * from, az = portal[1] + normal[1] * from;
  const bx = portal[0] + normal[0] * to, bz = portal[1] + normal[1] * to;
  return [
    [ax + side[0] * hw, az + side[1] * hw],
    [bx + side[0] * hw, bz + side[1] * hw],
    [bx - side[0] * hw, bz - side[1] * hw],
    [ax - side[0] * hw, az - side[1] * hw],
  ];
}

function ringBox(rings: readonly Point2[][]): [number, number, number, number] {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const ring of rings) {
    for (const p of ring) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minZ) minZ = p[1];
      if (p[1] > maxZ) maxZ = p[1];
    }
  }
  return [minX, minZ, maxX, maxZ];
}

/** 建筑轮廓包围盒（只用外环）。 */
function buildingBox(building: Pick<CityBuilding, 'rings'>): [number, number, number, number] {
  return ringBox([building.rings[0] ?? []]);
}

/**
 * 计算所有「政务/文化地标入口前区」。确定性：结果按 buildingId 字典序。
 *
 * 输入只读 `interiors`（门位/Yaw）、`roads`（找最近车行道）、`buildings`（用途/楼高）、
 * `landmarks`（可选，不参与计算）。缺 `interiors` 的旧数据返回空数组。
 */
export function civicEntrancePlazas(
  data: {
    interiors?: CityData['interiors'];
    roads: CityData['roads'];
    buildings?: CityData['buildings'];
    landmarks?: CityData['landmarks'];
    landmark?: CityData['landmark'];
  },
  options: CivicEntranceOptions = {},
): CivicEntrancePlaza[] {
  const opts = resolve(options);
  const byId = new Map<string, CityBuilding>();
  for (const building of data.buildings ?? []) byId.set(building.id, building);
  const plazas: CivicEntrancePlaza[] = [];

  for (const interior of data.interiors ?? []) {
    const building = byId.get(interior.buildingId);
    if (!building) continue;
    const kind = building.kind ?? 'other';
    if (!opts.kinds.includes(kind)) continue;
    if (!(building.height >= opts.minBuildingHeight)) continue;

    const portal: Point2 = [interior.portal.center[0], interior.portal.center[1]];
    const yaw = interior.portal.yaw;
    const normal: Point2 = [Math.cos(yaw), Math.sin(yaw)];

    // 找最近的车行道（沿门法向正前方）。
    let best: { distance: number; roadId: string; width: number } | null = null;
    for (const road of data.roads ?? []) {
      if (road.walkway || road.width < 3) continue;
      for (let i = 1; i < road.points.length; i++) {
        const a = road.points[i - 1] as unknown as Point2;
        const b = road.points[i] as unknown as Point2;
        const distance = rayVsSegment(portal, normal, a, b);
        if (distance === null || distance > opts.maxRoadDistance) continue;
        if (!best || distance < best.distance ||
          (distance === best.distance && road.id < best.roadId)) {
          best = { distance, roadId: road.id, width: road.width };
        }
      }
    }
    if (!best) continue;

    const nearEdge = best.distance - best.width / 2;
    const depth = Math.max(6, nearEdge - 0.2);
    const plazaRing = corridorRing(portal, normal, 0, depth, opts.width);
    const farEdge = best.distance + best.width / 2;

    let sidewalk: Point2[][] | null = null;
    if (opts.sidewalkDepth > 0) {
      sidewalk = [corridorRing(portal, normal, farEdge + 0.6, farEdge + 0.6 + opts.sidewalkDepth, opts.width * 0.62)];
    }

    const side: Point2 = [-normal[1], normal[0]];
    const bollards: Bollard[] = [];
    for (const lateral of [-(opts.width / 2 - 2.2), (opts.width / 2 - 2.2)]) {
      for (const along of [1.2, 2.6]) {
        bollards.push({
          x: portal[0] + side[0] * lateral + normal[0] * along,
          z: portal[1] + side[1] * lateral + normal[1] * along,
        });
      }
    }
    const planters: Bollard[] = [-1, 1].map(sign => ({
      x: portal[0] + side[0] * sign * (opts.width / 2 - 1.0) + normal[0] * 3.6,
      z: portal[1] + side[1] * sign * (opts.width / 2 - 1.0) + normal[1] * 3.6,
    }));

    const crossing: EntranceCrossing = {
      center: [portal[0] + normal[0] * best.distance, portal[1] + normal[1] * best.distance],
      dir: normal,
      halfAlong: Math.max(0.4, best.width / 2 - 0.6),
      halfAcross: opts.crossingWidth / 2,
      roadId: best.roadId,
      roadWidth: best.width,
    };

    const [minX, minZ, maxX, maxZ] = ringBox([plazaRing, ...(sidewalk ?? [])]);
    plazas.push({
      buildingId: building.id,
      buildingName: building.name ?? building.id,
      portal,
      normal,
      rings: [plazaRing],
      sidewalk,
      crossing,
      bollards,
      planters,
      keepClear: [minX - 1, Math.min(minZ, portal[1] - best.distance), maxX + 1, Math.max(maxZ, portal[1])],
    });
  }
  plazas.sort((left, right) => left.buildingId < right.buildingId ? -1 : left.buildingId > right.buildingId ? 1 : 0);
  return plazas;
}

/** 铺装环扁平表（喂给 `street.paving` 的追加段）。 */
export function civicEntrancePaving(
  data: Parameters<typeof civicEntrancePlazas>[0],
  options: CivicEntranceOptions = {},
): Point2[][][] {
  const out: Point2[][][] = [];
  for (const plaza of civicEntrancePlazas(data, options)) {
    out.push(plaza.rings);
    if (plaza.sidewalk) out.push(plaza.sidewalk);
  }
  return out;
}

/**
 * 「政务地标正门禁停」矩形（给 `props/placement.ts` 用）。
 *
 * 为什么单独一个函数：`placeStreetProps` 的入参只有 roads/buildings/greens/landmarks
 * （runtime 就是这样调的），拿不到 `interiors`。所以禁停区只按**建筑**推导：
 * 取 `kind ∈ kinds` 且楼高 ≥ minBuildingHeight 的楼，从它的外环包围盒**南缘**（z 更小的一侧）
 * 向外扩 `keepClearDepth` 米，宽度就是楼宽。市民中心 bbox x[-49.5,118.5] / z南缘 -759
 * → 禁停矩形 z[-814,-759]，正好盖住正门轴线上的路边停车。
 */
export function civicFrontageKeepClear(
  data: Pick<CityData, 'buildings'>,
  options: CivicEntranceOptions = {},
): CivicFrontageRect[] {
  const opts = resolve(options);
  const out: CivicFrontageRect[] = [];
  for (const building of data.buildings ?? []) {
    const kind = building.kind ?? 'other';
    if (!opts.kinds.includes(kind)) continue;
    if (!(building.height >= opts.minBuildingHeight)) continue;
    const [minX, minZ, maxX] = buildingBox(building);
    if (!Number.isFinite(minX)) continue;
    // 「南」= z 更小（spawn 在 +z，市民中心在 -z）。从南缘继续向 -z 扩。
    out.push({
      buildingId: building.id,
      rect: [minX, minZ - opts.keepClearDepth, maxX, minZ],
    });
  }
  out.sort((left, right) => left.buildingId < right.buildingId ? -1 : left.buildingId > right.buildingId ? 1 : 0);
  return out;
}

/** 点是否在 [minX,minZ,maxX,maxZ] 内（含边界）。 */
export function inRect(x: number, z: number, rect: readonly [number, number, number, number]): boolean {
  return x >= rect[0] && x <= rect[2] && z >= rect[1] && z <= rect[3];
}
