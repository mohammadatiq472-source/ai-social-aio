import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import { stableHash } from './materials';
import {
  VILLAGE_KIT, villageKitCollisionGeometry, villageKitCoreGeometry, villageKitPlacements, villageKitStats,
  type VillageKitPlacement,
} from './village-kit';

const module = (triangles: number, variants: string[], width = 3, height = 3) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [width, height, 1] as [number, number, number] },
});

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      uv_balcony: module(144, ['v1', 'v2']),
      uv_blank: module(80, ['v1', 'v2']),
      uv_roof_shed: module(132, ['v1', 'v2']),
      uv_roof_tank: module(132, ['v1']),
      uv_shop: module(180, ['v1', 'v2', 'v3']),
      uv_stair_door: module(108, ['v1']),
      uv_window: module(180, ['v1', 'v2', 'v3']),
      uv_window_ac: module(216, ['v1', 'v2']),
      uv_wire: module(192, ['v1'], 3, 1),
    },
  });
}

/** 城中村楼：category 写在原始 JSON 里（parseCityData 原样透传，categoryOf 读它）。 */
function building(id: string, ring: Point2[], height: number): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category: 'urban_village' } as CityBuilding;
}

function square(id: string, size = 9, height = 12, at: [number, number] = [0, 0]): CityBuilding {
  const [x, z] = at;
  return building(id, [[x, z], [x + size, z], [x + size, z + size], [x, z + size]], height);
}

function city(buildings: CityBuilding[]): CityData {
  return parseCityData({
    version: 1, name: 'village-kit-fixture', origin: [113.945, 22.532],
    bounds: [-500, -500, 500, 500], spawn: [0, 0.12, 0], buildings,
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

function atY(items: VillageKitPlacement[], y: number): VillageKitPlacement[] {
  return items.filter(item => Math.abs(item.matrix.elements[13]! - y) < 1e-5);
}

function matrixScale(item: VillageKitPlacement): THREE.Vector3 {
  return new THREE.Vector3().setFromMatrixScale(item.matrix);
}

const FLOOR_MODULES = ['uv_window', 'uv_window_ac', 'uv_balcony', 'uv_blank'];

describe('village kit 拼楼器', () => {
  it('开间/层高：9m 边 3 个开间、每层 12 件；层高全是 3m 模数', () => {
    const items = villageKitPlacements(city([square('village/a', 9, 12)]), registry());
    const ground = atY(items, 0).filter(item => item.moduleId === 'uv_shop' || item.moduleId === 'uv_stair_door');
    expect(ground).toHaveLength(12);
    for (const floor of [3, 6]) {
      const band = atY(items, floor).filter(item => FLOOR_MODULES.includes(item.moduleId));
      expect(band).toHaveLength(12);
    }
    for (const item of items) {
      const scale = matrixScale(item);
      if (FLOOR_MODULES.includes(item.moduleId)) expect(scale.y).toBeCloseTo(1, 5);
      if (item.moduleId === 'uv_shop' || item.moduleId === 'uv_window') expect(scale.x).toBeCloseTo(1, 5);
    }
  });

  it('首层 70/30：每栋至少 1 个楼梯门，小店+铁门 = 开间数', () => {
    const buildings = Array.from({ length: 6 }, (_, index) =>
      square(`village/ground-${index}`, 9 + (index % 2) * 3, 12, [index * 30, 0]));
    const items = villageKitPlacements(city(buildings), registry());
    for (const item of buildings) {
      const perBuilding = items.filter(placement =>
        (placement.moduleId === 'uv_shop' || placement.moduleId === 'uv_stair_door') &&
        Math.abs(placement.matrix.elements[13]!) < 1e-5 &&
        placement.matrix.elements[12]! >= item.rings[0]![0]![0]! - 0.01 &&
        placement.matrix.elements[12]! < item.rings[0]![0]![0]! + 40);
      expect(perBuilding.filter(placement => placement.moduleId === 'uv_stair_door').length).toBeGreaterThanOrEqual(1);
      expect(perBuilding.length).toBeGreaterThanOrEqual(9);
    }
    const stairs = items.filter(item => item.moduleId === 'uv_stair_door').length;
    const shops = items.filter(item => item.moduleId === 'uv_shop').length;
    expect(shops / (shops + stairs)).toBeGreaterThan(0.5);
    expect(shops / (shops + stairs)).toBeLessThan(0.85);
  });

  it('整栋一种外墙颜色：window 单一变体；ac/blank/balcony 与颜色映射一致', () => {
    const ids = ['village/wall-a', 'village/wall-b', 'village/wall-c', 'village/wall-d'];
    const items = villageKitPlacements(city(ids.map((id, index) => square(id, 12, 15, [index * 30, 0]))), registry());
    for (const id of ids) {
      const color = 1 + stableHash(`${id}#wall`) % VILLAGE_KIT.wallVariants;
      const mine = items.filter(item => Math.abs(item.matrix.elements[13]!) > 1e-5);
      const owned = mine.filter(item => {
        const x = item.matrix.elements[12]!, z = item.matrix.elements[14]!;
        const bx = ids.indexOf(id) * 30;
        return x >= bx - 0.5 && x <= bx + 12.5 && z >= -0.5 && z <= 12.5;
      });
      const windows = new Set(owned.filter(item => item.moduleId === 'uv_window').map(item => item.variant));
      expect(windows.size).toBe(1);
      expect([...windows][0]).toBe(`v${color}`);
      const tile = color === 1 || color === 3;
      const ac = owned.find(item => item.moduleId === 'uv_window_ac');
      const balcony = owned.find(item => item.moduleId === 'uv_balcony');
      const blank = owned.find(item => item.moduleId === 'uv_blank');
      if (ac) expect(ac.variant).toBe(tile ? 'v2' : 'v1');
      if (balcony) expect(balcony.variant).toBe(tile ? 'v1' : 'v2');
      if (blank) expect(blank.variant).toBe(tile ? 'v2' : 'v1');
    }
  });

  it('电线只在 <4m 的窄巷：3m 巷 2 根、6m 间距 0 根，落点在两墙中点', () => {
    const near = villageKitPlacements(city([
      square('village/near-a', 9, 18), square('village/near-b', 9, 18, [12, 0]),
    ]), registry());
    const wires = near.filter(item => item.moduleId === 'uv_wire');
    expect(wires).toHaveLength(2);
    expect(wires.map(item => item.matrix.elements[13])).toEqual([6, 12]);
    for (const wire of wires) {
      expect(wire.matrix.elements[12]).toBeCloseTo(10.5, 5);
      expect(matrixScale(wire).x).toBeCloseTo(1, 5);
    }
    const far = villageKitPlacements(city([
      square('village/far-a', 9, 18), square('village/far-b', 9, 18, [15, 0]),
    ]), registry());
    expect(far.filter(item => item.moduleId === 'uv_wire')).toHaveLength(0);
  });

  it('同一 id 同一输入逐矩阵确定；非直角（>20°）跳过并计数', () => {
    const triangle = building('village/triangle', [[0, 0], [20, 0], [10, 20]], 12);
    const data = city([square('village/det-a', 9, 12), square('village/det-b', 12, 15, [40, 0]), triangle]);
    const first = villageKitPlacements(data, registry());
    const second = villageKitPlacements(data, registry());
    const asArray = (items: VillageKitPlacement[]) => items.map(item => [item.moduleId, item.variant, ...item.matrix.elements]);
    expect(asArray(first)).toEqual(asArray(second));
    const stats = villageKitStats(data, registry());
    expect(stats.eligible).toBe(3);
    expect(stats.skipped).toBe(1);
    expect(stats.processed).toBe(2);
    expect(stats.buildingIds).toEqual(['village/det-a', 'village/det-b']);
  });

  it('统计与摆放表一致：电线不进组件三角、drawCall 含电线组', () => {
    const data = city([square('village/stats-a', 9, 18), square('village/stats-b', 9, 18, [12, 0])]);
    const kits = registry();
    const stats = villageKitStats(data, kits);
    const items = villageKitPlacements(data, kits);
    const component = items.filter(item => item.moduleId !== 'uv_wire');
    const expected = component.reduce((sum, item) => sum + kits.modules[item.moduleId]!.triangles, 0);
    expect(stats.placements).toBe(items.length);
    expect(stats.triangles).toBe(expected);
    expect(stats.wires).toBe(2);
    expect(stats.wireTriangles).toBe(2 * kits.modules.uv_wire!.triangles);
    expect(stats.drawCalls).toBe(new Set(items.map(item => `${item.moduleId}#${item.variant}`)).size);
    expect(stats.triangles).toBeLessThanOrEqual(VILLAGE_KIT.triangleBudget);
  });

  it('内芯缩到 72%、碰撞保留完整外皮', () => {
    const data = city([square('village/core', 10, 20)]);
    const core = villageKitCoreGeometry(data, ['village/core']);
    core.computeBoundingBox();
    expect(core.boundingBox!.max.y).toBeCloseTo(20, 4);
    expect(core.boundingBox!.max.x).toBeLessThan(10);
    core.dispose();
    const collision = villageKitCollisionGeometry(data, ['village/core']);
    collision.computeBoundingBox();
    expect(collision.boundingBox!.max.x).toBeCloseTo(10, 3);
    collision.dispose();
  });

  it('真实福田岗厦：63 栋里 48 栋可拼、组件 ≤90 万、电线单列、drawCall ≤30', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const kits = parseKitRegistry(JSON.parse(readFileSync(
      new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8')));
    const stats = villageKitStats(data, kits);
    console.log('[village-kit/futian]', JSON.stringify(stats));
    expect(stats.eligible).toBe(63);
    expect(stats.processed).toBe(48);
    expect(stats.skipped).toBe(15);
    expect(stats.skippedBudget).toBe(0);
    expect(stats.triangles).toBeLessThanOrEqual(VILLAGE_KIT.triangleBudget);
    expect(stats.wires).toBeGreaterThan(100);
    expect(stats.wireTriangles).toBe(stats.wires * 192);
    expect(stats.drawCalls).toBeLessThanOrEqual(VILLAGE_KIT.drawCallBudget);
    expect(stats.placements).toBeGreaterThan(3000);
    const stairsPerBuilding = new Map<string, number>();
    const placed = villageKitPlacements(data, kits);
    const byId = new Map(data.buildings.map(building => [building.id, building]));
    const distanceToRing = (ring: Point2[], x: number, z: number): number => {
      let best = Infinity;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
        const dx = b[0] - a[0], dz = b[1] - a[1];
        const lengthSquared = dx * dx + dz * dz;
        const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared)) : 0;
        best = Math.min(best, Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t)));
      }
      return best;
    };
    for (const item of placed) {
      if (item.moduleId !== 'uv_stair_door') continue;
      const x = item.matrix.elements[12]!, z = item.matrix.elements[14]!;
      // 归栋用「离哪栋轮廓最近」而不是包围盒：密集村里包围盒会互相重叠。
      let nearest: string | null = null, best = Infinity;
      for (const [id, building] of byId) {
        const distance = distanceToRing(building.rings[0]!, x, z);
        if (distance < best) { best = distance; nearest = id; }
      }
      if (nearest && best < 0.6) stairsPerBuilding.set(nearest, (stairsPerBuilding.get(nearest) ?? 0) + 1);
    }
    for (const id of stats.buildingIds) expect(stairsPerBuilding.get(id) ?? 0).toBeGreaterThanOrEqual(1);
  });
});