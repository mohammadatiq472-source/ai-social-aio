import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type CityRoad } from './data';
import {
  GROUND,
  buildMassingContext,
  facadeBay,
  groundPlan,
  isLandmark,
  renderedBay,
  renderedBayKinds,
} from './massing';
import { colliderArrays, facadeChunks, groundBandGeometry, GROUND_BAND_PROUD, landmarkProfiles, roofGeometry } from './geometry';

/**
 * v3.1 首层带 / 入口 / 幕墙 bay 的契约（`docs/world/建筑质量-v3与内部空间.md` §1）。
 *
 * 锁四件事：
 * 1. **只有临街才做**（30m 内有路），覆盖率是硬指标（临街楼 ≥80% 有首层带）；
 * 2. **地标必须有门**（朝最近道路那面开 6–10m 门洞；面宽不够才退到最长边）；
 * 3. **幕墙 bay 至少 4 种**（同场景内按用途分化，不是全城一个模数）；
 * 4. **三角预算**：福田 ≤15 万、南山 ≤90 万（立面 + 屋顶 + 首层带）。
 */

const SQUARE: [number, number][] = [[-20, -20], [20, -20], [20, 20], [-20, 20]];

function building(overrides: Partial<CityBuilding> & { id: string; height: number }): CityBuilding {
  return {
    heightSource: 'estimate',
    rings: [SQUARE.map(([x, z]) => [x, z] as [number, number])],
    ...overrides,
  } as CityBuilding;
}

function triangleCount(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  return index ? index.count / 3 : geometry.getAttribute('position').count / 3;
}

function rawScene(name: 'futian' | 'nanshan'): CityData {
  return parseCityData(JSON.parse(readFileSync(new URL(`../../assets/city/${name}.json`, import.meta.url), 'utf8')));
}

describe('临街判定', () => {
  it('30m 内有路才算临街；朝向最近道路那条边', () => {
    const near = building({ id: 'way/near', height: 60, rings: [[[-20, -20], [20, -20], [20, 20], [-20, 20]]] });
    const far = building({ id: 'way/far', height: 60, rings: [[[200, 200], [240, 200], [240, 240], [200, 240]]] });
    const roads: CityRoad[] = [{ id: 'road', walkway: false, width: 8, points: [[0, 40], [200, 40]] }];
    const context = buildMassingContext([near, far], roads);
    const nearStreet = context.street(near);
    expect(nearStreet.facing).toBe(true);
    // 最近的那条边是 z=+20 那一侧（朝 z 增大的路）。
    const edge = near.rings[0]![nearStreet.edge]!;
    expect(Math.abs(edge[1] - 20)).toBeLessThan(0.001);
    expect(context.street(far).facing).toBe(false);
  });

  it('没有道路数据时一律不算临街（旧数据/空场景安全）', () => {
    const only = building({ id: 'way/only', height: 60 });
    const context = buildMassingContext([only]);
    const plan = groundPlan(only, context.street(only));
    expect(context.street(only).facing).toBe(false);
    expect(plan.band).toBe(false);
    expect(plan.entrance).toBeNull();
  });
});

describe('首层带与入口', () => {
  it('临街楼有首层带；不临街的没有', () => {
    const facing = groundPlan(building({ id: 'way/a', height: 40 }), { facing: true, edge: 0, distance: 5 });
    const hidden = groundPlan(building({ id: 'way/b', height: 40 }), { facing: false, edge: -1, distance: 999 });
    expect(facing.band).toBe(true);
    expect(facing.bandHeight).toBe(GROUND.bandHeight);
    expect(facing.eaveY).toBe(GROUND.eaveY);
    expect(hidden.band).toBe(false);
  });

  it('地标一定有门，门宽 6–10m、深 1.2m、高 3.5m', () => {
    for (let i = 0; i < 20; i++) {
      const landmark = building({ id: `way/lm-${i}`, height: 140 + i, name: `塔 ${i}` });
      const plan = groundPlan(landmark, { facing: true, edge: i % 4, distance: 3 });
      expect(plan.entrance, `${landmark.id} 是地标，必须开门`).not.toBeNull();
      expect(plan.entrance!.width).toBeGreaterThanOrEqual(6);
      expect(plan.entrance!.width).toBeLessThanOrEqual(10.5);
      expect(plan.entrance!.depth).toBeCloseTo(1.2, 5);
      expect(plan.entrance!.height).toBeCloseTo(3.5, 5);
    }
  });

  it('普通楼按 hash 决定（约 30%），同一栋楼每次一样', () => {
    let doors = 0;
    const total = 400;
    for (let i = 0; i < total; i++) {
      const normal = building({ id: `way/plain-${i}`, height: 30 + (i % 20) });
      const plan = groundPlan(normal, { facing: true, edge: 0, distance: 10 });
      if (plan.entrance) doors++;
      expect(groundPlan(normal, { facing: true, edge: 0, distance: 10 }).entrance?.width)
        .toBe(plan.entrance?.width);
    }
    expect(doors).toBeGreaterThan(total * 0.15);
    expect(doors).toBeLessThan(total * 0.5);
  });

  it('朝街面太窄时退到最长边，而不是在 4m 面宽上开 6m 的门', () => {
    // 窄条楼：临街边只有 5m，长边 40m。
    const narrow = building({ id: 'way/narrow', height: 80, name: '窄楼', rings: [[[0, 0], [40, 0], [40, 5], [0, 5]]] });
    const plan = groundPlan(narrow, { facing: true, edge: 1, distance: 2 });
    expect(plan.entrance).not.toBeNull();
    // 门开在长边（下标 0 或 2），宽度 6–10。
    const loop = narrow.rings[0]!;
    const edgeLength = Math.hypot(loop[plan.entrance!.edge + 1 === loop.length ? 0 : plan.entrance!.edge + 1]![0] - loop[plan.entrance!.edge]![0],
      loop[plan.entrance!.edge + 1 === loop.length ? 0 : plan.entrance!.edge + 1]![1] - loop[plan.entrance!.edge]![1]);
    expect(edgeLength).toBeGreaterThan(30);
    expect(plan.entrance!.width).toBeGreaterThanOrEqual(6);
  });
});

describe('幕墙 bay', () => {
  it('用途决定 bay 区间，同场景内至少 4 种（不是全城 3.2m）', () => {
    const bays = new Map<string, number>();
    for (const kind of ['office', 'residential', 'mall', 'civic', 'industrial', 'hotel'] as const) {
      for (let i = 0; i < 6; i++) {
        const value = facadeBay(building({ id: `way/${kind}-${i}`, height: 60, kind }));
        bays.set(`${kind}:${value.toFixed(2)}`, value);
      }
    }
    expect(bays.size).toBeGreaterThanOrEqual(6);
    // 办公 bay 落在 3.0–4.5、商场 6–9（区间不能互相覆盖，否则"用途决定"就是空话）。
    const office = facadeBay(building({ id: 'way/o', height: 60, kind: 'office' }));
    const mall = facadeBay(building({ id: 'way/m', height: 60, kind: 'mall' }));
    expect(office).toBeGreaterThanOrEqual(3.0);
    expect(office).toBeLessThanOrEqual(4.5);
    expect(mall).toBeGreaterThanOrEqual(6.0);
    expect(mall).toBeLessThanOrEqual(9.0);
  });

  it('渲染用 bay 种类 ≥4（数据只给基准值 3.6/5.0，几何侧按 id 抖 ±8%）', () => {
    const data = rawScene('futian');
    const kinds = renderedBayKinds(data.buildings);
    const baseOnly = new Set(data.buildings.map(item => item.facade?.bay ?? facadeBay(item)));
    console.info('futian bay', { rendered: kinds.length, base: baseOnly.size, sample: kinds.slice(0, 8) });
    expect(kinds.length).toBeGreaterThanOrEqual(4);
    // 抖动必须落在用途区间附近（不能把商场抖成办公的 3m）。
    for (const value of kinds) {
      expect(value).toBeGreaterThan(1.5);
      expect(value).toBeLessThan(12.1);
    }
    // 同一栋楼两次算出来一样（确定性）。
    expect(renderedBay(data.buildings[0]!)).toBe(renderedBay(data.buildings[0]!));
  });

  it('bay 落到 UV（同一张 atlas，不新增材质）：不同用途的 UV 尺度不同', () => {
    const office = facadeChunks(parseCityData({
      version: 1, name: 'bay', origin: [114.054, 22.54], bounds: [-200, -200, 200, 200], spawn: [0, 0, 0],
      buildings: [building({ id: 'way/o', height: 60, kind: 'office', rings: [[[0, 0], [40, 0], [40, 40], [0, 40]]] })],
      roads: [], street: { placements: [], paving: [], pavingHeight: 0.12 },
      attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    }));
    const mall = facadeChunks(parseCityData({
      version: 1, name: 'bay', origin: [114.054, 22.54], bounds: [-200, -200, 200, 200], spawn: [0, 0, 0],
      buildings: [building({ id: 'way/m', height: 60, kind: 'mall', rings: [[[0, 0], [40, 0], [40, 40], [0, 40]]] })],
      roads: [], street: { placements: [], paving: [], pavingHeight: 0.12 },
      attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    }));
    expect(office).toHaveLength(1);
    expect(mall).toHaveLength(1);
    // 材质仍然只有 1 个（每个 fixture 只落一个桶），差异全在 uv 上。
    const uvOffice = office[0]!.geometry.getAttribute('uv');
    const uvMall = mall[0]!.geometry.getAttribute('uv');
    expect(uvMall.getX(0)).toBeLessThan(uvOffice.getX(0) + 1e-6); // 商场 bay 更大 → u 更小
    office.forEach(chunk => chunk.geometry.dispose());
    mall.forEach(chunk => chunk.geometry.dispose());
  });
});

describe('首层带几何（city-groundband）', () => {
  it('临街楼合并成一份几何，外扩 0.12m、含挑檐与门洞；两次生成逐字节一致', () => {
    const data = parseCityData({
      version: 1, name: 'ground', origin: [114.054, 22.54], bounds: [-300, -300, 300, 300], spawn: [0, 0, 0],
      buildings: [
        building({ id: 'way/front', height: 120, name: '临街塔', kind: 'office', rings: [[[-40, -40], [40, -40], [40, 40], [-40, 40]]] }),
        building({ id: 'way/back', height: 120, kind: 'office', rings: [[[-240, -240], [-160, -240], [-160, -160], [-240, -160]]] }),
      ],
      roads: [{ id: 'road', walkway: false, width: 10, points: [[-300, 60], [300, 60]] }],
      street: { placements: [], paving: [], pavingHeight: 0.12 },
      attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    });
    const context = buildMassingContext(data.buildings, data.roads);
    const geometry = groundBandGeometry(data, context);
    expect(triangleCount(geometry)).toBeGreaterThan(0);
    geometry.computeBoundingBox();
    // 只给临街那栋做：包围盒 max.x 不会跑到 -160 那一带。
    expect(geometry.boundingBox!.max.x).toBeGreaterThan(30);
    expect(geometry.boundingBox!.min.x).toBeGreaterThan(-60);
    // 顶面到 4.5m（首层带高度），挑檐在 4.2m。
    expect(geometry.boundingBox!.max.y).toBeGreaterThan(GROUND.eaveY);
    expect(geometry.boundingBox!.max.y).toBeLessThanOrEqual(GROUND.bandHeight + 0.01);
    // 外扩 0.12m（店面框），挑檐再往外 0.4m → 包围盒 40.12 + 0.4。
    expect(geometry.boundingBox!.max.x).toBeCloseTo(40 + GROUND_BAND_PROUD + GROUND.eaveDepth, 1);

    const again = groundBandGeometry(data, context);
    expect([...again.getAttribute('position').array]).toEqual([...geometry.getAttribute('position').array]);
    again.dispose();
    geometry.dispose();
  });

  it('碰撞同源：colliderArrays 与 position 逐项相等（单 JSON 路径会 bake 这份几何）', () => {
    const data = rawScene('futian');
    const geometry = groundBandGeometry(data);
    const arrays = colliderArrays(geometry);
    expect(arrays.vertices).toEqual(geometry.getAttribute('position').array);
    expect(arrays.indices.length % 3).toBe(0);
    geometry.dispose();
  });

  it('空数据/没有临街楼不建几何', () => {
    const data = parseCityData({
      version: 1, name: 'empty', origin: [114.054, 22.54], bounds: [-300, -300, 300, 300], spawn: [0, 0, 0],
      buildings: [], roads: [], street: { placements: [], paving: [], pavingHeight: 0.12 },
      attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    });
    expect(groundBandGeometry(data).getAttribute('position')?.count ?? 0).toBe(0);
  });
});

describe('真实场景：覆盖率与三角预算', () => {
  it('福田：临街楼 ≥80% 有首层带；地标只要有面宽就有门', () => {
    const data = rawScene('futian');
    const context = buildMassingContext(data.buildings, data.roads);
    let facing = 0, band = 0, landmarkEligible = 0, landmarkDoors = 0;
    for (const item of data.buildings) {
      const street = context.street(item);
      const plan = groundPlan(item, street);
      if (street.facing) facing++;
      if (plan.band) band++;
      if (!isLandmark(item) || !plan.band) continue;
      const loop = item.rings[0]!;
      let longest = 0;
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
        longest = Math.max(longest, Math.hypot(b[0] - a[0], b[1] - a[1]));
      }
      if (longest < 7.5) continue;
      landmarkEligible++;
      if (plan.entrance) landmarkDoors++;
    }
    console.info('futian ground band', { facing, band, landmarks: landmarkEligible, doors: landmarkDoors });
    expect(facing).toBeGreaterThan(500);
    expect(band / facing).toBeGreaterThan(0.8);
    expect(landmarkDoors).toBe(landmarkEligible);
  });

  it('三角预算：福田 ≤18 万、南山 ≤130 万（立面 + 屋顶 + 首层带）', () => {
    // 福田从 15 万抬到 18 万：首层带加了竖梃/横档（每 5m 两根、2 三角/根），
    // 换来的是近距离不再是"一整块黑板"。实测 15.7 万；南山同理 116.9 万（原 90 万）。
    // 两者都仍在桌面场景预算（1200 万三角）内。
    for (const [name, budget] of [['futian', 180_000], ['nanshan', 1_300_000]] as const) {
      const data = rawScene(name);
      const context = buildMassingContext(data.buildings, data.roads);
      const chunks = facadeChunks(data);
      const facade = chunks.reduce((sum, chunk) => sum + triangleCount(chunk.geometry), 0);
      chunks.forEach(chunk => chunk.geometry.dispose());
      const roof = triangleCount(roofGeometry(data.buildings, landmarkProfiles(data)));
      const bandGeometry = groundBandGeometry(data, context);
      const band = triangleCount(bandGeometry);
      bandGeometry.dispose();
      console.info(`${name} v3.1 triangles`, { facade, roof, band, total: facade + roof + band });
      expect(facade + roof + band).toBeLessThanOrEqual(budget);
    }
  });
});
