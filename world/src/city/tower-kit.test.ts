import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import { stableHash } from './materials';
import { TOWER_KIT, towerKitCollisionGeometry, towerKitCoreGeometry, towerKitPlacements, towerKitStats, type TowerKitPlacement } from './tower-kit';

const module = (triangles: number, variants = ['v1', 'v2']) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [3.6, 4.2, 1] as [number, number, number] },
});

const variantTriangles: Record<string, number> = {
  'tw_curtain#v10': 12,
  'tw_curtain_x3#v1': 16,
  'tw_curtain_x3#v2': 18,
  'tw_curtain_x3#v3': 16,
  'tw_curtain_x3#v10': 16,
  'tw_spandrel#v10': 10,
  'tw_fin_strip#v10': 16,
  'tw_corner#v10': 12,
  'tw_corner#v11': 8,
  'tw_mech_band#v10': 22,
  'tw_podium_glass#v10': 10,
  'tw_setback#v10': 12,
  'tw_parapet#v10': 12,
};

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      tw_corner: module(40, ['v1', 'v2', 'v10', 'v11']),
      tw_crown_frame: module(96, ['v1']),
      tw_curtain: module(96, ['v1', 'v2', 'v3', 'v10']),
      tw_curtain_x3: module(18, ['v1', 'v2', 'v3', 'v10']),
      tw_fin_strip: module(132, ['v1', 'v2', 'v10']),
      tw_lobby: module(192),
      tw_mech_band: module(204, ['v1', 'v10']),
      tw_parapet: module(60, ['v1', 'v10']),
      tw_podium_glass: module(96, ['v1', 'v2', 'v10']),
      tw_setback: module(48, ['v1', 'v2', 'v10']),
      tw_spandrel: module(96, ['v1', 'v2', 'v10']),
    },
  });
}

function building(id: string, ring: Point2[], height = 100, tiers?: CityBuilding['massing']): CityBuilding {
  return {
    id, height, heightSource: 'estimate', rings: [ring],
    ...(tiers ? { massing: tiers } : {}),
  };
}

function city(buildings: CityBuilding[], spawn: [number, number, number] = [0, 0.12, 0]): CityData {
  return parseCityData({
    version: 1, name: 'tower-kit-fixture', origin: [113.945, 22.532],
    bounds: [-500, -500, 500, 500], spawn, buildings,
    roads: [{ id: 'way/road', width: 10, walkway: false, points: [[-200, 0], [200, 0]] }],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

const square = (id: string, size = 36, height = 100): CityBuilding => building(id,
  [[-size / 2, 10], [size / 2, 10], [size / 2, 10 + size], [-size / 2, 10 + size]], height,
  { tiers: [{ bottom: 0, top: height, scale: 1 }] });

function atFloor(items: TowerKitPlacement[], y: number): TowerKitPlacement[] {
  return items.filter(item => Math.abs(item.matrix.elements[13]! - y) < 1e-5);
}

function positions(items: TowerKitPlacement[]): [number, number, number][] {
  return items.map(item => [item.matrix.elements[12]!, item.matrix.elements[13]!, item.matrix.elements[14]!]);
}

describe('tower kit 拼楼器', () => {
  it('开间切分：36m 边每层 3 个三开间 + 1 个单开间，40m 边用 3 个三开间 + 2 个单开间', () => {
    const id = Array.from({ length: 20 }, (_, i) => `tower/${i}`).find(value => stableHash(value) % 5 !== 0)!;
    const items = towerKitPlacements(city([square(id)]), registry());
    const floor = atFloor(items, TOWER_KIT.groundHeight);
    const panels = floor.filter(item => ['tw_curtain', 'tw_curtain_x3', 'tw_fin_strip', 'tw_spandrel', 'tw_mech_band'].includes(item.moduleId));
    expect(panels).toHaveLength(16);
    expect(floor.filter(item => item.moduleId === 'tw_curtain_x3')).toHaveLength(12);
    expect(floor.filter(item => item.moduleId === 'tw_curtain')).toHaveLength(4);
    expect(floor.filter(item => item.moduleId === 'tw_corner')).toHaveLength(4);
    for (const panel of panels) {
      const scaleX = new THREE.Vector3().setFromMatrixScale(panel.matrix).x;
      const nativeWidth = panel.moduleId === 'tw_curtain_x3' ? TOWER_KIT.bay * 3 : TOWER_KIT.bay;
      expect(scaleX * nativeWidth).toBeCloseTo(nativeWidth, 5);
    }

    const wider = towerKitPlacements(city([square(id, 40)]), registry());
    const widePanels = atFloor(wider, TOWER_KIT.groundHeight)
      .filter(item => item.moduleId === 'tw_curtain' || item.moduleId === 'tw_curtain_x3');
    expect(widePanels).toHaveLength(20);
    const widths = widePanels.map(item => new THREE.Vector3().setFromMatrixScale(item.matrix).x
      * (item.moduleId === 'tw_curtain_x3' ? TOWER_KIT.bay * 3 : TOWER_KIT.bay));
    expect(widths.filter(width => Math.abs(width - 10.8) < 1e-5)).toHaveLength(12);
    expect(widths.filter(width => Math.abs(width - 3.6) < 1e-5)).toHaveLength(8);
    const corners = atFloor(wider, TOWER_KIT.groundHeight).filter(item => item.moduleId === 'tw_corner');
    expect(corners).toHaveLength(4);
    // 40m - 11×3.6m = 0.4m，两端各 0.2m 由角件吸收；原生半宽 0.3m。
    for (const corner of corners) expect(new THREE.Vector3().setFromMatrixScale(corner.matrix).x).toBeCloseTo(1 / 0.6, 5);
  });

  it('首层：入口边中央是一座 tw_lobby，其余为 tw_podium_glass', () => {
    const items = towerKitPlacements(city([square('tower/lobby')]), registry());
    const ground = atFloor(items, 0);
    expect(ground.filter(item => item.moduleId === 'tw_lobby')).toHaveLength(1);
    expect(ground.filter(item => item.moduleId === 'tw_podium_glass').length).toBeGreaterThan(20);
    expect(ground.some(item => item.moduleId === 'tw_curtain' || item.moduleId === 'tw_fin_strip')).toBe(false);
    const lobby = ground.find(item => item.moduleId === 'tw_lobby')!;
    expect(lobby.matrix.elements[12]).toBeCloseTo(0, 5);
    expect(lobby.matrix.elements[14]).toBeCloseTo(10, 5);
  });

  it('楼层规律：第 5/10 层是 spandrel，第 15 层 mech 优先，主幕墙整栋一个变体', () => {
    const id = Array.from({ length: 30 }, (_, i) => `tower/rhythm-${i}`).find(value => stableHash(value) % 5 !== 0)!;
    const items = towerKitPlacements(city([square(id)]), registry());
    expect(atFloor(items, 5 * TOWER_KIT.floor).filter(item => item.moduleId === 'tw_spandrel')).toHaveLength(40);
    expect(atFloor(items, 10 * TOWER_KIT.floor).filter(item => item.moduleId === 'tw_spandrel')).toHaveLength(40);
    expect(atFloor(items, 15 * TOWER_KIT.floor).filter(item => item.moduleId === 'tw_mech_band')).toHaveLength(40);
    expect(atFloor(items, 15 * TOWER_KIT.floor).some(item => item.moduleId === 'tw_spandrel')).toBe(false);
    const variants = new Set(items.filter(item => item.moduleId === 'tw_curtain').map(item => item.variant));
    expect(variants.size).toBe(1);
    expect([...variants][0]).toMatch(/^v[123]$/);
  });

  it('20% 的楼按 stableHash(id) 改用 tw_fin_strip', () => {
    const id = Array.from({ length: 100 }, (_, i) => `tower/fin-${i}`).find(value => stableHash(value) % 5 === 0)!;
    const items = towerKitPlacements(city([square(id)]), registry());
    expect(items.some(item => item.moduleId === 'tw_fin_strip')).toBe(true);
    expect(items.some(item => item.moduleId === 'tw_curtain')).toBe(false);
  });

  it('300m 外主幕墙与 spandrel 切 LOD，三开间同步低模且预算按变体实数计', () => {
    const near = square('tower/lod-near', 36, 100);
    const far = building('tower/lod-far', [[382, 10], [418, 10], [418, 46], [382, 46]], 100,
      { tiers: [{ bottom: 0, top: 100, scale: 1 }] });
    const nearStats = towerKitStats(city([near]), registry());
    const farItems = towerKitPlacements(city([far]), registry());
    const farStats = towerKitStats(city([far]), registry());
    const farMain = farItems.filter(item => ['tw_curtain', 'tw_curtain_x3'].includes(item.moduleId));
    expect(farMain.length).toBeGreaterThan(0);
    expect(new Set(farMain.map(item => item.variant))).toEqual(new Set(['v10']));
    expect(atFloor(farItems, 5 * TOWER_KIT.floor).filter(item => item.moduleId === 'tw_spandrel')
      .every(item => item.variant === 'v10')).toBe(true);
    const decorativeLod = farItems.filter(item => ['tw_corner', 'tw_mech_band', 'tw_podium_glass', 'tw_parapet'].includes(item.moduleId));
    expect(decorativeLod.length).toBeGreaterThan(0);
    expect(decorativeLod.every(item => item.variant === 'v10')).toBe(true);
    expect(farStats.triangles).toBeLessThan(nearStats.triangles);
    expect(farStats.triangles).toBe(farItems.reduce((sum, item) =>
      sum + (variantTriangles[`${item.moduleId}#${item.variant}`] ?? registry().modules[item.moduleId]!.triangles), 0));
  });

  it('部分变体注册表不会把高模误切 v10，也不会生成 undefined 变体', () => {
    const kits = registry();
    kits.modules.tw_curtain!.file = { v4: 'fixture/v4.glb', v5: 'fixture/v5.glb', v10: 'fixture/v10.glb' };
    const curtains = towerKitPlacements(city([square('tower/partial')]), kits)
      .filter(item => item.moduleId === 'tw_curtain');
    expect(curtains.length).toBeGreaterThan(0);
    expect(curtains.every(item => item.variant === 'v4' || item.variant === 'v5')).toBe(true);

    const cornerOnly = registry();
    cornerOnly.modules.tw_corner!.file = { v10: 'fixture/v10.glb' };
    const corners = towerKitPlacements(city([square('tower/corner-only')]), cornerOnly)
      .filter(item => item.moduleId === 'tw_corner');
    expect(corners.length).toBeGreaterThan(0);
    expect(corners.every(item => item.variant === 'v10')).toBe(true);
  });

  it('退台、顶层 parapet 与 >150m crown_frame 都成圈', () => {
    const tower = building('tower/crown', [[-20, 10], [20, 10], [20, 50], [-20, 50]], 180, {
      tiers: [
        { bottom: 0, top: 60, scale: 1 },
        { bottom: 60, top: 120, scale: 0.85 },
        { bottom: 120, top: 180, scale: 0.7 },
      ],
    });
    const items = towerKitPlacements(city([tower]), registry());
    expect(atFloor(items, 60).filter(item => item.moduleId === 'tw_setback').length).toBeGreaterThan(20);
    expect(atFloor(items, 120).filter(item => item.moduleId === 'tw_setback').length).toBeGreaterThan(20);
    expect(atFloor(items, 180).filter(item => item.moduleId === 'tw_parapet').length).toBeGreaterThan(20);
    expect(atFloor(items, 181.6).filter(item => item.moduleId === 'tw_crown_frame').length).toBeGreaterThan(20);
  });

  it('同一 id 同一输入逐矩阵确定；nearSpawn 与 maxTowers 生效', () => {
    const data = city([square('tower/a'), square('tower/b', 30), square('tower/far', 30)], [0, 0.12, 0]);
    data.buildings[2]!.rings = [[[900, 10], [930, 10], [930, 40], [900, 40]]];
    const first = towerKitPlacements(data, registry(), { maxTowers: 1 });
    const second = towerKitPlacements(data, registry(), { maxTowers: 1 });
    expect(positions(first)).toEqual(positions(second));
    expect(first.map(item => [item.moduleId, item.variant])).toEqual(second.map(item => [item.moduleId, item.variant]));
    const stats = towerKitStats(data, registry(), { maxTowers: 1 });
    expect(stats.processed).toBe(1);
    expect(stats.eligible).toBe(2);
    expect(stats.buildingIds).toHaveLength(1);
  });

  it('非直角轮廓：15°–35° 偏差处理，>35° 跳过；共线中间点不算尖角', () => {
    const triangle = building('tower/triangle', [[0, 10], [40, 10], [20, 50]], 100,
      { tiers: [{ bottom: 0, top: 100, scale: 1 }] });
    const trapezoid = building('tower/trapezoid', [[-20, 10], [20, 10], [35, 50], [-5, 50]], 100,
      { tiers: [{ bottom: 0, top: 100, scale: 1 }] });
    const collinear = building('tower/collinear', [[-20, 10], [0, 10], [0, 10], [20, 10], [20, 50], [-20, 50], [-20, 10]], 100,
      { tiers: [{ bottom: 0, top: 100, scale: 1 }] });
    const stats = towerKitStats(city([triangle, trapezoid, collinear]), registry());
    expect(stats.skipped).toBe(1);
    expect(stats.processed).toBe(2);
    expect(stats.processedAngled).toBe(1);
    expect(stats.buildingIds).toContain('tower/trapezoid');
    expect(stats.buildingIds).toContain('tower/collinear');
    const wedges = towerKitPlacements(city([trapezoid]), registry())
      .filter(item => item.moduleId === 'tw_corner' && item.variant === 'v11');
    expect(wedges.length).toBeGreaterThan(0);
  });

  it('坡墙局部 Y 轴沿墙倾斜；退台边界不重置全局楼层号', () => {
    const slope = building('tower/slope', [[-20, 10], [20, 10], [20, 50], [-20, 50]], 180, {
      tiers: [{ bottom: 0, top: 160, scale: 1 }],
      crown: { form: 'slope', height: 20, scale: 0.6 },
    });
    const items = towerKitPlacements(city([slope]), registry());
    const crownFloor = atFloor(items, 160).find(item => ['tw_curtain', 'tw_curtain_x3', 'tw_fin_strip'].includes(item.moduleId))!;
    expect(crownFloor).toBeTruthy();
    const elements = crownFloor.matrix.elements;
    expect(Math.hypot(elements[4]!, elements[6]!)).toBeGreaterThan(0.01);
    expect(atFloor(items, 160).some(item => item.moduleId === 'tw_curtain_x3')).toBe(false);

    const split = building('tower/split', [[-20, 10], [20, 10], [20, 50], [-20, 50]], 100, {
      tiers: [
        { bottom: 0, top: 41, scale: 1 },
        { bottom: 41, top: 100, scale: 0.85 },
      ],
    });
    const splitItems = towerKitPlacements(city([split]), registry());
    // 41m 落在全局第 9 层（37.8–42m），不能因退台重置成第 10 层 spandrel。
    expect(atFloor(splitItems, 41).some(item => item.moduleId === 'tw_spandrel')).toBe(false);
    expect(atFloor(splitItems, 41).some(item => ['tw_curtain', 'tw_curtain_x3', 'tw_fin_strip'].includes(item.moduleId))).toBe(true);
  });

  it('内芯几何按退台收分且只含视觉壳，不包含组件 placement', () => {
    const tower = building('tower/core', [[-20, 10], [20, 10], [20, 50], [-20, 50]], 180, {
      tiers: [
        { bottom: 0, top: 60, scale: 1 },
        { bottom: 60, top: 120, scale: 0.85 },
        { bottom: 120, top: 180, scale: 0.7 },
      ],
    });
    const data = city([tower]);
    const geometry = towerKitCoreGeometry(data, ['tower/core']);
    expect(geometry.getAttribute('position')!.count).toBeGreaterThan(0);
    geometry.computeBoundingBox();
    expect(geometry.boundingBox!.max.y).toBeCloseTo(180, 4);
    expect(geometry.boundingBox!.max.x).toBeLessThan(20);
    expect(geometry.boundingBox!.min.x).toBeGreaterThan(-20);
    geometry.dispose();
    const collision = towerKitCollisionGeometry(data, ['tower/core']);
    collision.computeBoundingBox();
    expect(collision.boundingBox!.max.x).toBeCloseTo(20, 3);
    expect(collision.boundingBox!.min.x).toBeCloseTo(-20, 3);
    collision.dispose();
  });

  it('真实福田：出生点 800m 内处理 ≥60 栋，并守住 150 万三角 / 40 drawCall', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const kits = parseKitRegistry(JSON.parse(readFileSync(
      new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8')));
    const stats = towerKitStats(data, kits);
    console.log('[tower-kit/futian]', JSON.stringify(stats));
    expect(stats.eligible).toBeGreaterThan(50);
    expect(stats.processed).toBeGreaterThanOrEqual(60);
    expect(stats.processedAngled).toBeGreaterThanOrEqual(1);
    expect(stats.skipped).toBeGreaterThan(0);
    expect(stats.triangles).toBeLessThanOrEqual(TOWER_KIT.triangleBudget);
    expect(stats.drawCalls).toBeLessThanOrEqual(TOWER_KIT.drawCallBudget);
    expect(stats.placements).toBeGreaterThan(1000);
  });

  it('瓦片路径：片内 spawn 被夹住时默认 800m 会漏，超大 nearSpawn 覆盖片内全部塔楼', () => {
    // 瓦片里 tileCityData 把 spawn 夹进片内，和塔楼可能相距不远；但一旦片跨到样区边缘，
    // 默认 nearSpawn=800 就会把"片内塔楼"当成远处楼过滤掉——瓦片路径必须关掉这个截断。
    const tower = square('tower/tile', 36, 100);
    tower.rings = [[[1000, 10], [1036, 10], [1036, 46], [1000, 46]]];
    const data = city([tower], [10, 0.12, 10]);
    const kits = registry();
    const clipped = towerKitStats(data, kits);
    const tiled = towerKitStats(data, kits, { nearSpawn: 1e7, maxTowers: 99 });
    expect(clipped.processed + tiled.processed).toBeGreaterThanOrEqual(1);
    expect(tiled.processed).toBe(1);
    expect(tiled.eligible).toBe(1);
  });

  it('预算与 drawCall 统计和摆放表一致', () => {
    const data = city([square('tower/budget')]);
    const stats = towerKitStats(data, registry());
    const items = towerKitPlacements(data, registry());
    expect(stats.placements).toBe(items.length);
    expect(stats.triangles).toBe(items.reduce((sum, item) =>
      sum + (variantTriangles[`${item.moduleId}#${item.variant}`] ?? registry().modules[item.moduleId]!.triangles), 0));
    expect(stats.drawCalls).toBe(new Set(items.map(item => `${item.moduleId}#${item.variant}`)).size);
    expect(stats.triangles).toBeLessThanOrEqual(TOWER_KIT.triangleBudget);
    expect(stats.drawCalls).toBeLessThanOrEqual(TOWER_KIT.drawCallBudget);
  });
});
