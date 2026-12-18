/**
 * 公交站 3D 摆放（T-122 步骤 2）：把 `assets/city/metro/bus-stops-<scene>.json` 的
 * 真实站点吸附到人行道边、朝向车行道，并标出放不下的点。
 *
 * 为什么是纯函数：站点坐标来自 OSM（`world/assets/city/metro/bus-stops-futian.json`，已提交），
 * 吸附/朝向/跳过规则只依赖「道路 + 建筑轮廓 + 铺装面高度」这些数据；场景里怎么实例化
 * （kit GLB `st2_bus_stop#v1..v6`、广告灯箱、碰撞）由 runtime/kit 接线，**不在本模块**。
 *
 * 口径：
 * - **吸附**：找最近 `walkway===true` 道路（人行道/步行街），沿法向把站吸到「路缘内侧」
 *   `width/2 - inset`（默认 inset=2.0m）。两侧都落进楼轮廓 → 跳过。
 * - **跳过**：① 站本来就在车行道面内（离车行道中线 ≤ width/2 + 0.5m）→ `on-driveway`；
 *   ② 吸附点落进任何楼轮廓 → 换另一侧，仍不行 → `inside-building`；③ 30m 内没有人行道 → `no-walkway`。
 * - **朝向**：面向车行道中线（`yaw` 用本仓约定 `0 = +x`、`normal = (cos yaw, sin yaw)`）。
 * - **变体**：`st2_bus_stop#v1..v6`（registry 实有 6 个候车亭 GLB）；按 `shelter` 与 id 哈希稳定选择。
 * - **确定性**：输出按 `id` 排序；同输入逐字段一致。
 */
import type { CityBuilding, CityData, CityRoad, Point2 } from '../data';

/** `metro/bus-stops-<scene>.json` 的一条记录。 */
export interface BusStopSource {
  id: string;
  name: string;
  x: number;
  z: number;
  shelter?: boolean;
  local_ref?: string;
}

export interface BusStopOptions {
  /** 吸到「路缘内侧」的距离（米，从路中线起算 `width/2 - inset`）。 */
  inset?: number;
  /** 30m 内没人行道就跳过。 */
  maxSnap?: number;
  /** 站离车行道中线 ≤ width/2 + 该值 ⇒ 判定为压在车道里。 */
  driveMargin?: number;
  /** 铺装面高度（缺省读 `data.street.paving.height`，再缺省 0.12）。 */
  pavingHeight?: number;
  /** 候车亭变体上限（registry 里 `st2_bus_stop` 有 v1..v6）。 */
  variants?: number;
}

export interface BusStopPlacement {
  id: string;
  name: string;
  /** 世界坐标。 */
  x: number;
  y: number;
  z: number;
  /** 面向车行道的 yaw（0 = +x）。 */
  yaw: number;
  /** 面向车道法向的误差（度，给校验用）。 */
  yawErrorDeg: number;
  /** `st2_bus_stop#vN`。 */
  variant: string;
  /** `st2_bus_stop`。 */
  moduleId: string;
  ref: string;
  shelter: boolean;
  /** 吸附到人行道边的水平距离（米；跳过时是原点到最近人行道的距离）。 */
  snapDistance: number;
  skip: boolean;
  reason: string | null;
}

export interface ResolvedBusStopOptions {
  inset: number;
  maxSnap: number;
  driveMargin: number;
  pavingHeight: number;
  variants: number;
}

const DEFAULTS = { inset: 2.0, maxSnap: 30, driveMargin: 0.5, pavingHeight: 0.12, variants: 6 } as const;

/** 点到折线最近点（返回最近点与在该点的单位方向）。 */
export function nearestOnPolyline(
  points: readonly Point2[],
  x: number,
  z: number,
): { distance: number; px: number; pz: number; dx: number; dz: number } | null {
  if (points.length < 2) return null;
  let best: { distance: number; px: number; pz: number; dx: number; dz: number } | null = null;
  for (let index = 0; index + 1 < points.length; index++) {
    const [ax, az] = points[index]!;
    const [bx, bz] = points[index + 1]!;
    const dx = bx - ax;
    const dz = bz - az;
    const lengthSq = dx * dx + dz * dz;
    const t = lengthSq <= 1e-9 ? 0 : Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / lengthSq));
    const px = ax + dx * t;
    const pz = az + dz * t;
    const distance = Math.hypot(x - px, z - pz);
    if (!best || distance < best.distance) {
      const length = Math.hypot(dx, dz) || 1;
      best = { distance, px, pz, dx: dx / length, dz: dz / length };
    }
  }
  return best;
}

/** 点是否在多边形环内（射线法，忽略 y）。 */
export function pointInRing(ring: readonly Point2[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]!;
    const [xj, zj] = ring[j]!;
    const hit = (zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function insideBuilding(buildings: readonly CityBuilding[], x: number, z: number): boolean {
  for (const building of buildings) {
    for (const ring of building.rings) {
      if (ring.length >= 3 && pointInRing(ring, x, z)) return true;
    }
  }
  return false;
}

/** × 1e9 的稳定哈希（决定候车亭变体，保证同 id 同变体）。 */
function hashOf(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

function resolve(options: BusStopOptions, data: CityData): ResolvedBusStopOptions {
  const street = (data as unknown as { street?: { paving?: { height?: number } } }).street;
  return {
    inset: options.inset ?? DEFAULTS.inset,
    maxSnap: options.maxSnap ?? DEFAULTS.maxSnap,
    driveMargin: options.driveMargin ?? DEFAULTS.driveMargin,
    pavingHeight: options.pavingHeight ?? street?.paving?.height ?? DEFAULTS.pavingHeight,
    variants: Math.max(1, options.variants ?? DEFAULTS.variants),
  };
}

/**
 * 主入口：74 站 → 摆放表（含 skip）。
 * `data` 只需 `roads` / `buildings`；`options` 可选。
 */
export function busStopPlacements(
  stops: readonly BusStopSource[],
  data: Pick<CityData, 'roads' | 'buildings'> & Partial<CityData>,
  options: BusStopOptions = {},
): BusStopPlacement[] {
  const resolved = resolve(options, data as CityData);
  const buildings = (data.buildings ?? []) as readonly CityBuilding[];
  const walkways = data.roads.filter(road => road.walkway);
  const drives = data.roads.filter(road => !road.walkway && road.width >= 3);

  const out: BusStopPlacement[] = [];
  for (const stop of [...stops].sort((a, b) => a.id.localeCompare(b.id))) {
    // ① 先判「压车行道」：离任意车行道中线 ≤ width/2 + margin。
    const onDrive = drives.some(road => {
      const nearest = nearestOnPolyline(road.points, stop.x, stop.z);
      return Boolean(nearest) && nearest!.distance <= road.width / 2 + resolved.driveMargin;
    });
    if (onDrive) {
      out.push(base(stop, stop.x, stop.z, 0, 0, resolved, true, 'on-driveway', stops));
      continue;
    }
    // ② 找最近人行道。
    let best: { distance: number; px: number; pz: number; dx: number; dz: number; road: CityRoad } | null = null;
    for (const road of walkways) {
      const nearest = nearestOnPolyline(road.points, stop.x, stop.z);
      if (!nearest) continue;
      if (!best || nearest.distance < best.distance) best = { ...nearest, road };
    }
    if (!best || best.distance > resolved.maxSnap) {
      out.push(base(stop, stop.x, stop.z, 0, Math.round(best?.distance ?? -1), resolved, true, 'no-walkway', stops));
      continue;
    }
    // ③ 沿法向吸到路缘内侧；两侧都落楼 → skip。
    const normalX = -best.dz;
    const normalZ = best.dx;
    const offset = Math.max(0.6, best.road.width / 2 - resolved.inset);
    const side = Math.sign((stop.x - best.px) * normalX + (stop.z - best.pz) * normalZ) || 1;
    let x = best.px + normalX * side * offset;
    let z = best.pz + normalZ * side * offset;
    if (insideBuilding(buildings, x, z)) {
      x = best.px - normalX * side * offset;
      z = best.pz - normalZ * side * offset;
      if (insideBuilding(buildings, x, z)) {
        out.push(base(stop, x, z, 0, Math.round(best.distance), resolved, true, 'inside-building', stops));
        continue;
      }
    }
    // ④ 朝向车行道中线。
    const towardX = best.px - x;
    const towardZ = best.pz - z;
    const yaw = Math.atan2(towardZ, towardX);
    // 误差：与「车行道法向」夹角（车道方向为 best.dx/dz，法向为 (-dz,dx)）。
    const dot = Math.abs(towardX * -best.dz + towardZ * best.dx) / (Math.hypot(towardX, towardZ) || 1);
    const yawErrorDeg = Math.round((Math.acos(Math.min(1, Math.max(0, dot))) * 180) / Math.PI);
    out.push({
      ...base(stop, x, z, yaw, Math.round(best.distance), resolved, false, null, stops),
      yawErrorDeg,
    });
  }
  return out;
}

function base(
  stop: BusStopSource,
  x: number,
  z: number,
  yaw: number,
  snapDistance: number,
  resolved: ResolvedBusStopOptions,
  skip: boolean,
  reason: string | null,
  _stops: readonly BusStopSource[],
): BusStopPlacement {
  const shelter = stop.shelter === true;
  // 有候车亭优先 v1–v3（带棚），无棚走 v4–v6；用 id 哈希保证稳定。
  const span = Math.max(1, Math.floor(resolved.variants / 2));
  const variantIndex = (hashOf(stop.id) % span) + (shelter ? 1 : Math.min(resolved.variants, span + 1));
  const clamped = variantIndex > resolved.variants ? ((variantIndex - 1) % resolved.variants) + 1 : variantIndex;
  return {
    id: stop.id,
    name: stop.name,
    x: Number(x.toFixed(3)),
    y: resolved.pavingHeight,
    z: Number(z.toFixed(3)),
    yaw: Number(yaw.toFixed(4)),
    yawErrorDeg: 0,
    variant: `st2_bus_stop#v${clamped}`,
    moduleId: 'st2_bus_stop',
    ref: stop.local_ref ?? '',
    shelter,
    snapDistance,
    skip,
    reason,
  };
}