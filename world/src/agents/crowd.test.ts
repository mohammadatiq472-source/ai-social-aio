import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from '../city/data';
import {
  buildCrowdLayer, CROWD, planCrowd, prepareCrowdWorld, worldOfPerson, type CrowdPerson,
} from './crowd';

function building(id: string, category: string, ring: Point2[], height = 30): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category } as CityBuilding;
}

function city(): CityData {
  return parseCityData({
    version: 1, name: 'crowd-fixture', origin: [114.0, 22.5],
    bounds: [-500, -500, 500, 500], spawn: [100, 0.12, 25],
    buildings: [
      // CBD：塔楼一排贴着 z=0 的主路
      ...Array.from({ length: 8 }, (_, index) => building(`t${index}`, 'tower', [[index * 70, -30], [index * 70 + 40, -30], [index * 70 + 40, -5], [index * 70, -5]], 120)),
      // 工业：厂房沿 z=50 的路
      ...Array.from({ length: 8 }, (_, index) => building(`i${index}`, 'industrial', [[index * 70, 350], [index * 70 + 40, 350], [index * 70 + 40, 380], [index * 70, 380]], 12)),
    ],
    roads: [
      { id: 'way/cbd', width: 12, walkway: false, points: [[0, 0], [900, 0]] },
      { id: 'way/industrial', width: 12, walkway: false, points: [[0, 400], [900, 400]] },
      { id: 'way/pavement', width: 4, walkway: true, points: [[0, 250], [900, 250]] },
    ],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

const serialized = (persons: readonly CrowdPerson[]) =>
  persons.map(person => [person.road, person.s.toFixed(4), person.dir, person.offset, person.speed.toFixed(4), person.shirt, person.phase.toFixed(4), person.nightActive]);

describe('街上行人 crowd', () => {
  it('确定性：同一份数据两次规划逐人相同', () => {
    const data = city();
    const first = planCrowd(prepareCrowdWorld(data));
    const second = planCrowd(prepareCrowdWorld(data));
    expect(serialized(first.persons)).toEqual(serialized(second.persons));
    expect(first.stats).toEqual(second.stats);
  });

  it('都在可走的面上：walkway 道走中线附近，车行道走两侧人行道', () => {
    const data = city();
    const world = prepareCrowdWorld(data);
    const plan = planCrowd(world);
    expect(plan.persons.length).toBeGreaterThan(20);
    for (const person of plan.persons) {
      const sampler = world.roads[person.road]!;
      const [x, z] = worldOfPerson(world, person);
      // 到本路中线的横向距离 = |offset|，且不超过「半幅 + 人行道外移」。
      const [ax, az] = sampler.points[0]!;
      const [bx, bz] = sampler.points[sampler.points.length - 1]!;
      const dx = bx - ax, dz = bz - az;
      const L2 = dx * dx + dz * dz;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2));
      const lateral = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
      expect(lateral).toBeCloseTo(Math.abs(person.offset), 3);
      const limit = sampler.road.walkway ? 0.7 : sampler.road.width / 2 + CROWD.sidewalkOffset + 0.01;
      expect(lateral).toBeLessThanOrEqual(limit);
    }
  });

  it('片区密度：CBD/商业权重 > 工业区', () => {
    const world = prepareCrowdWorld(city());
    const cbd = world.roads.find(sampler => sampler.road.id === 'way/cbd')!;
    const industrial = world.roads.find(sampler => sampler.road.id === 'way/industrial')!;
    expect(cbd.weight).toBeGreaterThan(industrial.weight);
    // 路两端的空地格会把均值拉低，所以只看区间：CBD 明显高于工业。
    expect(cbd.weight).toBeGreaterThan(0.6);
    expect(cbd.weight).toBeLessThanOrEqual(CROWD.density.tower!);
    expect(industrial.weight).toBeLessThanOrEqual(0.4);
    const plan = planCrowd(world);
    const byRoad = new Map<number, number>();
    for (const person of plan.persons) byRoad.set(person.road, (byRoad.get(person.road) ?? 0) + 1);
    const cbdIndex = world.roads.indexOf(cbd), industrialIndex = world.roads.indexOf(industrial);
    expect((byRoad.get(cbdIndex) ?? 0)).toBeGreaterThan((byRoad.get(industrialIndex) ?? 0));
  });

  it('出生点 500m 截断与夜里人数', () => {
    const plan = planCrowd(prepareCrowdWorld(city()), { maxNearSpawn: 40 });
    expect(plan.stats.nearSpawn).toBeLessThanOrEqual(40);
    const ratio = plan.stats.nightActive / plan.stats.persons;
    expect(ratio).toBeGreaterThan(0.3);
    expect(ratio).toBeLessThan(0.7);
  });

  it('层：一个 InstancedMesh、每人 4 个部件实例、drawCall 记 1', () => {
    const world = prepareCrowdWorld(city());
    const plan = planCrowd(world);
    const layer = buildCrowdLayer(world, plan);
    expect(layer.mesh.name).toBe('city-crowd');
    expect(layer.mesh.count).toBe(plan.persons.length * CROWD.parts);
    expect(layer.stats.drawCalls).toBe(1);
    expect(layer.stats.trianglesPerPerson).toBe(48);
    expect(layer.mesh.instanceColor).toBeTruthy();
    layer.dispose();
  });

  it('update：300m 内推进、300m 外不动；夜里隐藏非 nightActive 实例', () => {
    const world = prepareCrowdWorld(city());
    const plan = planCrowd(world);
    const layer = buildCrowdLayer(world, plan);
    const target = 0;
    const before = new THREE.Matrix4();
    layer.mesh.getMatrixAt(target * CROWD.parts + 1, before);
    const far = plan.persons.length - 1;
    const farBefore = new THREE.Matrix4();
    layer.mesh.getMatrixAt(far * CROWD.parts + 1, farBefore);
    const [px, pz] = layer.positionOf(target)!;
    layer.update(px, pz, 1.0, {});
    const nearAfter = new THREE.Matrix4();
    layer.mesh.getMatrixAt(target * CROWD.parts + 1, nearAfter);
    expect(nearAfter.elements[12]).not.toBe(before.elements[12]);

    const [fx, fz] = layer.positionOf(far)!;
    expect(Math.hypot(fx - px, fz - pz)).toBeGreaterThan(CROWD.updateRadius);
    layer.update(px, pz, 1.0, {});
    const farAfter = new THREE.Matrix4();
    layer.mesh.getMatrixAt(far * CROWD.parts + 1, farAfter);
    expect([...farAfter.elements]).toEqual([...farBefore.elements]);

    layer.update(px, pz, 1 / 60, { night: true });
    for (let index = 0; index < plan.persons.length; index++) {
      const person = plan.persons[index]!;
      const matrix = new THREE.Matrix4();
      layer.mesh.getMatrixAt(index * CROWD.parts + 1, matrix);
      const visible = Math.hypot(matrix.elements[0], matrix.elements[1], matrix.elements[2]) > 1e-6;
      expect(visible).toBe(person.nightActive);
    }
    layer.update(px, pz, 1 / 60, { night: false });
    const restored = new THREE.Matrix4();
    layer.mesh.getMatrixAt(target * CROWD.parts + 1, restored);
    expect(restored.elements[5]).toBeGreaterThan(0);
    layer.dispose();
  });

  it('走到端点：在路口换路或掉头，不越界', () => {
    const world = prepareCrowdWorld(city());
    const plan = planCrowd(world);
    const layer = buildCrowdLayer(world, plan);
    const person = plan.persons[0]!;
    const [px, pz] = layer.positionOf(0)!;
    const startRoad = person.road;
    const startDir = person.dir;
    // 一步 200s（≈ 260m）× 10 步，远大于 900m 的测试路长，必然越过端点。
    for (let step = 0; step < 10; step++) layer.update(px, pz, 200);
    const sampler = world.roads[person.road]!;
    expect(person.s).toBeGreaterThanOrEqual(0);
    expect(person.s).toBeLessThanOrEqual(sampler.length + 1e-6);
    expect(person.road !== startRoad || person.dir !== startDir).toBe(true);
    layer.dispose();
  });
});

describe('真实福田：行人规模与确定性', () => {
  it('出生点 500m 内有人、总数合理、夜里有约一半', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const world = prepareCrowdWorld(data);
    const plan = planCrowd(world);
    console.log('[crowd/futian]', JSON.stringify(plan.stats));
    expect(plan.stats.persons).toBeGreaterThan(500);
    expect(plan.stats.nearSpawn).toBeGreaterThanOrEqual(150);
    expect(plan.stats.nearSpawn).toBeLessThanOrEqual(300);
    // 出生点 100m 内 ≥20（verify-crowd 的同一条门槛）：出生点加权排序后必须满足。
    let near100 = 0;
    for (const person of plan.persons) {
      const [x, z] = worldOfPerson(world, person);
      if (Math.hypot(x - data.spawn[0], z - data.spawn[2]) <= 100) near100++;
    }
    console.log('[crowd/futian] near100 =', near100);
    expect(near100).toBeGreaterThanOrEqual(20);
    const ratio = plan.stats.nightActive / plan.stats.persons;
    expect(ratio).toBeGreaterThan(0.35);
    expect(ratio).toBeLessThan(0.65);
    // 规划只跑一次（挂载时复用），确定性由前面 fixture 锁住；这里只量耗时上界。
    const started = performance.now();
    const again = planCrowd(prepareCrowdWorld(data));
    const elapsed = performance.now() - started;
    expect(again.stats.persons).toBe(plan.stats.persons);
    expect(elapsed).toBeLessThan(3000);
  });
});
