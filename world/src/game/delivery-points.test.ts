import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CityData } from '../city/data';
import { streetfrontGeometry, streetfrontPlacements } from '../city/streetfront';
import { INTERACT_PRIORITY } from '../interact/points';
import {
  ADDRESS_REACH, FUTIAN_ADDRESS_SAMPLES, FUTIAN_MERCHANT_HOSTS, MERCHANT_REACH,
  addressDoorPoint, addressPoints, deliveryPoints, merchantPoints, roadEdgeClearance, toInteractPoint,
} from './delivery-points';

const futian = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as CityData;
const placements = streetfrontPlacements(futian);

function inside(point: readonly [number, number], ring: readonly (readonly [number, number])[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

function inAnyBuilding(point: readonly [number, number]): boolean {
  return futian.buildings.some(building => building.rings.some(ring => inside(point, ring)));
}

describe('街面 buildingId（T-130）', () => {
  it('只多一个可选字段：其它键与几何逐字节不变', () => {
    for (const placement of placements) {
      const stripped = { ...placement };
      delete stripped.buildingId;
      expect(Object.keys(stripped).sort()).toEqual(['hash', 'width', 'x', 'y', 'yaw', 'z']);
      expect(typeof placement.buildingId).toBe('string');
    }
    const geometry = streetfrontGeometry(futian);
    const positions = geometry.getAttribute('position').array as Float32Array;
    const digest = createHash('sha256')
      .update(Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength))
      .digest('hex');
    geometry.dispose();
    // 2026-12-14：W-036（12-11）重烘 futian 改了 95407/51602 的 rings（458.4→541.8 / 357.8→371.7），
    // 街面几何的顶点字节随之变化；当时只跑了 itest src/city（642），这条在 src/game 里没被跑到，
    // 所以旧 hash 一直留着。这里按实测更新，**判据（逐字节不变）不变**：
    // 709f15d1… → 5789ba4b…（同机两次复跑一致）。
    // 2026-12-15 D2（档B）：streetfront.ts 把招牌/檐口/店间壁柱/踢脚/卷帘/门框/雨棚垂板的中心高度
    // 从误传的 0 修到正确层（整城街面 y<0 顶点 428,850 → 0），街面几何顶点字节随之变化；
    // **判据（逐字节不变）不变**：5789ba4b… → 3fd50bf4…（同机两次复跑一致）。
    expect(digest).toBe('3fd50bf486e2fec03230681b513c0b4a5b1514b1f030769d8a085bf82657c506');
  });
});

describe('商家取餐点（T-130）', () => {
  const points = merchantPoints(futian, placements, futian.spawn);

  it('3 个宿主 id 真实存在且有真实街面店', () => {
    expect(points.map(point => point.buildingId)).toEqual(FUTIAN_MERCHANT_HOSTS.map(host => host.buildingId));
    for (const point of points) {
      const candidates = placements.filter(placement => placement.buildingId === point.buildingId);
      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates.some(placement => placement.x === point.x && placement.z === point.z)).toBe(true);
    }
  });

  it('取餐点离车行道 ≥1m、不在楼里，半径/提示/优先级对齐 T-070', () => {
    for (const point of points) {
      expect(point.kind).toBe('merchant');
      expect(point.radius).toBe(MERCHANT_REACH);
      expect(point.prompt).toBe('取餐');
      expect(point.priority).toBe(INTERACT_PRIORITY.other);
      expect(roadEdgeClearance(futian, [point.x, point.z])).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('送达点（T-130）', () => {
  const doors = Object.fromEntries(
    Object.entries(FUTIAN_ADDRESS_SAMPLES).map(([kind, id]) => [kind, addressDoorPoint(futian, id)]),
  ) as Record<keyof typeof FUTIAN_ADDRESS_SAMPLES, ReturnType<typeof addressDoorPoint>>;

  it('三类真实样本都有门点：外偏 1m、离车行道 ≥1m、不进楼', () => {
    for (const [kind, id] of Object.entries(FUTIAN_ADDRESS_SAMPLES)) {
      const door = doors[kind as keyof typeof FUTIAN_ADDRESS_SAMPLES]!;
      expect(door, id).not.toBeNull();
      expect(roadEdgeClearance(futian, [door!.x, door!.z]), id).toBeGreaterThanOrEqual(1);
      expect(inAnyBuilding([door!.x, door!.z]), id).toBe(false);
    }
  });

  it('addressPoints 三类都出现，样本 id 在列表里', () => {
    const points = addressPoints(futian);
    expect(new Set(points.map(point => point.addressKind))).toEqual(new Set(['office', 'residential', 'village']));
    for (const point of points) {
      expect(roadEdgeClearance(futian, [point.x, point.z]), point.id).toBeGreaterThanOrEqual(1);
      expect(inAnyBuilding([point.x, point.z]), point.id).toBe(false);
    }
    for (const [kind, id] of Object.entries(FUTIAN_ADDRESS_SAMPLES)) {
      const point = points.find(item => item.buildingId === id);
      expect(point, id).toBeDefined();
      expect(point!.addressKind).toBe(kind);
      expect(point!.radius).toBe(ADDRESS_REACH);
      expect(point!.prompt).toBe('送达');
      expect(point!.priority).toBe(INTERACT_PRIORITY.other);
      expect(roadEdgeClearance(futian, [point!.x, point!.z])).toBeGreaterThanOrEqual(1);
      expect(inAnyBuilding([point!.x, point!.z])).toBe(false);
    }
  });

  it('deliveryPoints 一次返回 3 商家 + 全部合法地址', () => {
    const all = deliveryPoints(futian, futian.spawn, placements);
    expect(all.merchants).toHaveLength(3);
    expect(all.addresses.length).toBeGreaterThan(100);
    expect(all.addresses.every(point => point.kind === 'address')).toBe(true);
  });
});

describe('InteractPoint 转换（T-130）', () => {
  it('kind/priority/半径/onUse 都转过去', () => {
    const point = addressPoints(futian).find(item => item.buildingId === FUTIAN_ADDRESS_SAMPLES.office)!;
    let used = false;
    const interact = toInteractPoint(point, () => { used = true; });
    expect(interact.id).toBe(point.id);
    expect(interact.kind).toBe('address');
    expect(interact.priority).toBe(INTERACT_PRIORITY.other);
    expect(interact.radius).toBe(ADDRESS_REACH);
    expect(interact.pos).toEqual([point.x, point.y, point.z]);
    interact.onUse({ point: interact, pos: [point.x, point.y, point.z], source: 'script', now: 0 });
    expect(used).toBe(true);
  });
});