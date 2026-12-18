/**
 * 送外卖 D3（T-130）：真实商家取餐点 + 送达点。
 *
 * 只做数据/点，不碰 DOM / three：
 * - 商家点来自 `streetfrontPlacements()`（T-130 给 ShopPlacement 补了可选 buildingId），
 *   首版只用用户确认的 3 个真实宿主楼；选一间真实街面店，不编店名；
 * - 送达点在楼体外轮廓上找“离车行道最近的那条边”，中点外偏 1m；点必须不压车道、
 *   不进任何楼（数据不合法就跳过，后续任务只从合法点里选单）；
 * - 互动点复用 T-070：kind=merchant/address，priority=10，半径 3m / 4m。
 */
import type { CityData } from '../city/data';
import { streetfrontPlacements, type ShopPlacement } from '../city/streetfront';
import { INTERACT_PRIORITY, type InteractContext, type InteractPoint } from '../interact/points';
import type { AddressKind } from './delivery';

export interface MerchantHost {
  id: string;
  name: string;
  buildingId: string;
}

/** 用户/设计确认的首批 3 家真实宿主楼（店名只写宿主 OSM 名 + 1F 底商）。 */
export const FUTIAN_MERCHANT_HOSTS: readonly MerchantHost[] = [
  // 设计里的 92252 / 92413 在街面模块里没有临街开间（被中庭/广场包住）；取同名宿主里
  // 真正有 shopfront 的一栋（92249 / 95379），不编店名、也不绕过 streetfrontPlacements。
  { id: 'merchant/pafc-mall', name: 'PAFC Mall · 1F 底商', buildingId: 'globfp:2265:92249:0' },
  { id: 'merchant/excellence', name: '卓越时代广场 · 1F 底商', buildingId: 'globfp:2265:92589:0' },
  { id: 'merchant/huangting', name: '皇庭广场 · 1F 底商', buildingId: 'globfp:2265:95379:0' },
];

/** 三类地址的核验样本（设计与数据都已核实）。 */
export const FUTIAN_ADDRESS_SAMPLES = {
  office: 'way/535860513',
  residential: 'globfp:2265:92209:0',
  village: 'globfp:2265:95398:0',
} as const;

export const MERCHANT_REACH = 3;
export const ADDRESS_REACH = 4;

export interface DeliveryPoint {
  id: string;
  kind: 'merchant' | 'address';
  label: string;
  buildingId: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** 触发半径（米）。 */
  radius: number;
  /** 一行提示。 */
  prompt: string;
  priority: number;
  /** 只对地址点有意义。 */
  addressKind?: AddressKind;
}

type Pt = readonly [number, number];

function distanceToSegment(point: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz));
}

function insideRing(point: Pt, ring: readonly Pt[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

function insideAnyBuilding(data: CityData, point: Pt): boolean {
  return data.buildings.some(building => building.rings.some(ring => ring.length >= 3 && insideRing(point, ring)));
}

/** 点到最近车行道**边缘**的净距（负=在马路上）。 */
export function roadEdgeClearance(data: CityData, point: Pt): number {
  let best = Infinity;
  for (const road of data.roads) {
    if (road.walkway) continue;
    for (let i = 1; i < road.points.length; i++) {
      best = Math.min(best,
        distanceToSegment(point, road.points[i - 1]!, road.points[i]!) - road.width / 2);
    }
  }
  return best;
}

function kindOfCategory(category: string | undefined): AddressKind | null {
  if (category === 'tower' || category === 'office' || category === 'civic') return 'office';
  if (category === 'residential') return 'residential';
  if (category === 'urban_village') return 'village';
  return null;
}

/** data.ts 的 Frozen schema 还没把 category 放进 CityBuilding；数据里有，这里只读不改。 */
function categoryOfBuilding(building: CityData['buildings'][number]): string | undefined {
  return (building as CityData['buildings'][number] & { category?: string }).category;
}

/** 找离车行道最近的墙边中点，外偏 1m；必须离车道 ≥1m、不进楼。 */
export function addressDoorPoint(data: CityData, buildingId: string): { x: number; z: number; yaw: number } | null {
  const building = data.buildings.find(item => item.id === buildingId);
  if (!building) return null;
  const ring = building.rings[0];
  if (!ring || ring.length < 3) return null;
  const cx = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
  const cz = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;

  let best: { x: number; z: number; yaw: number; clearance: number } | null = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    const mid: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const clearance = roadEdgeClearance(data, mid);
    if (best && clearance >= best.clearance) continue;
    let ox = mid[0] - cx, oz = mid[1] - cz;
    const length = Math.hypot(ox, oz) || 1;
    ox /= length; oz /= length;
    let x = mid[0] + ox, z = mid[1] + oz;
    if (insideAnyBuilding(data, [x, z])) {
      x = mid[0] - ox;
      z = mid[1] - oz;
    }
    if (insideAnyBuilding(data, [x, z])) continue;
    if (roadEdgeClearance(data, [x, z]) < 1) continue;
    best = { x, z, yaw: Math.atan2(ox, oz), clearance };
  }
  return best ? { x: best.x, z: best.z, yaw: best.yaw } : null;
}

/**
 * 单栋楼的送达点。给 `addressPoints` 与 main 的分帧初始化共用：
 * 全城同步算要 3s 级，main 按楼分块 + 让步，避免启动时吞按键。
 */
export function addressPointOf(
  data: CityData,
  building: CityData['buildings'][number],
): DeliveryPoint | null {
  const addressKind = kindOfCategory(categoryOfBuilding(building));
  if (!addressKind) return null;
  const door = addressDoorPoint(data, building.id);
  if (!door) return null;
  return {
    id: `address/${building.id}`,
    kind: 'address',
    label: building.name ?? `${addressKind === 'office' ? '写字楼' : addressKind === 'residential' ? '住宅' : '城中村'} · 楼${building.id.slice(-5)}`,
    buildingId: building.id,
    x: door.x,
    y: data.street.pavingHeight,
    z: door.z,
    yaw: door.yaw,
    radius: ADDRESS_REACH,
    prompt: '送达',
    priority: INTERACT_PRIORITY.other,
    addressKind,
  };
}

/** 所有可送地址点（三类都有；不合法/压车道的楼直接跳过）。 */
export function addressPoints(data: CityData): DeliveryPoint[] {
  const out: DeliveryPoint[] = [];
  for (const building of data.buildings) {
    const point = addressPointOf(data, building);
    if (point) out.push(point);
  }
  return out;
}

/** 3 家商家取餐点：宿主楼的真实街面店；同一栋多间店时取离出生点最近且不压车道的。 */
export function merchantPoints(
  data: CityData,
  placements: readonly ShopPlacement[] = streetfrontPlacements(data),
  spawn?: readonly [number, number, number],
): DeliveryPoint[] {
  return FUTIAN_MERCHANT_HOSTS.map(host => {
    const candidates = placements
      .filter(placement => placement.buildingId === host.buildingId)
      .filter(placement => roadEdgeClearance(data, [placement.x, placement.z]) >= 1)
      .sort((a, b) => {
        const da = spawn ? Math.hypot(a.x - spawn[0], a.z - spawn[2]) : Math.abs(a.hash);
        const db = spawn ? Math.hypot(b.x - spawn[0], b.z - spawn[2]) : Math.abs(b.hash);
        return da - db;
      });
    const placement = candidates[0];
    if (!placement) throw new Error(`delivery-points: ${host.buildingId} 没有合法街面店`);
    return {
      id: host.id,
      kind: 'merchant' as const,
      label: host.name,
      buildingId: host.buildingId,
      x: placement.x,
      y: placement.y,
      z: placement.z,
      yaw: placement.yaw,
      radius: MERCHANT_REACH,
      prompt: '取餐',
      priority: INTERACT_PRIORITY.other,
    };
  });
}

export function deliveryPoints(
  data: CityData,
  spawn?: readonly [number, number, number],
  placements?: readonly ShopPlacement[],
): { merchants: DeliveryPoint[]; addresses: DeliveryPoint[] } {
  return {
    merchants: merchantPoints(data, placements ?? streetfrontPlacements(data), spawn),
    addresses: addressPoints(data),
  };
}

/** 把数据点变成 T-070 的 InteractPoint；onUse 由 main/D2 提供业务。 */
export function toInteractPoint(
  point: DeliveryPoint,
  onUse: (ctx: InteractContext) => void,
): InteractPoint {
  return {
    id: point.id,
    kind: point.kind,
    pos: [point.x, point.y, point.z],
    radius: point.radius,
    prompt: point.prompt,
    priority: point.priority,
    onUse,
  };
}