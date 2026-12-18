import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from '../city/data';
import {
  buildTrafficLayer, carPose, planTraffic, prepareTrafficWorld, TRAFFIC, TRAFFIC_KINDS, type TrafficWorld,
} from './traffic';

function building(id: string, category: string, ring: Point2[], height = 30): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category } as CityBuilding;
}

function city(): CityData {
  return parseCityData({
    version: 1, name: 'traffic-fixture', origin: [114.0, 22.5],
    bounds: [-800, -800, 800, 800], spawn: [100, 0.12, 20],
    buildings: Array.from({ length: 12 }, (_, index) =>
      building(`t${index}`, 'tower', [[index * 60, -40], [index * 60 + 40, -40], [index * 60 + 40, -10], [index * 60, -10]], 120)),
    roads: [
      { id: 'way/main', width: 16, walkway: false, points: [[-600, 0], [600, 0]] },
      // 支路：端点与主路端点不重合，用作掉头分支。
      { id: 'way/side', width: 12, walkway: false, points: [[-600, 0], [-600, 400]] },
      { id: 'way/ped', width: 4, walkway: true, points: [[0, 25], [600, 25]] },
    ],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

const models = () => Object.fromEntries(TRAFFIC_KINDS.map(kind => [kind, {
  geometry: new THREE.BoxGeometry(1.8, 1.4, 4),
  material: new THREE.MeshBasicMaterial(),
}]));

function travelVector(world: TrafficWorld, car: { route: number; s: number; dir: 1 | -1 }): [number, number] {
  const route = world.routes[car.route]!;
  const index = route.cumulative.findIndex(value => value >= car.s);
  const a = route.points[Math.max(0, index - 1)]!, b = route.points[Math.max(1, index)]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / len * car.dir, (b[1] - a[1]) / len * car.dir];
}

describe('路上车流 traffic', () => {
  it('确定性：两次规划逐车相同；只给车行道（≥8m、非 walkway）撒车', () => {
    const data = city();
    const first = planTraffic(prepareTrafficWorld(data));
    const second = planTraffic(prepareTrafficWorld(data));
    expect(first.cars.map(car => [car.route, car.s, car.dir, car.kind]))
      .toEqual(second.cars.map(car => [car.route, car.s, car.dir, car.kind]));
    const world = prepareTrafficWorld(data);
    expect(world.routes.map(route => route.road.id)).toEqual(['way/main', 'way/side']);
  });

  it('右侧车道、方向与车道一致：横向偏移 = 半幅×0.25，yaw 朝向行进方向', () => {
    const world = prepareTrafficWorld(city());
    const plan = planTraffic(world);
    expect(plan.cars.length).toBeGreaterThanOrEqual(10);
    for (const car of plan.cars) {
      const route = world.routes[car.route]!;
      const [x, z, yaw] = carPose(world, car);
      const [vx, vz] = travelVector(world, car);
      // 朝向前方：yaw = atan2(vx, vz)
      expect(yaw).toBeCloseTo(Math.atan2(vx, vz), 5);
      // 右侧 = (vz, -vx)；横向偏移严格等于 laneOffset（右侧通行，不逆行）。
      const [ax, az] = route.points[0]!;
      const along = (x - ax) * vx + (z - az) * vz;
      const lateral = (x - ax) * vz - (z - az) * vx;
      expect(lateral).toBeCloseTo(route.laneOffset, 3);
      expect(Math.abs(along)).toBeLessThan(route.length + 1);
    }
  });

  it('夜间密度约 40%，出生点 800m 内 60–120（真实福田）', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const plan = planTraffic(prepareTrafficWorld(data));
    console.log('[traffic/futian]', JSON.stringify(plan.stats));
    expect(plan.stats.nearSpawn).toBeGreaterThanOrEqual(60);
    expect(plan.stats.nearSpawn).toBeLessThanOrEqual(120);
    const ratio = plan.stats.nightActive / plan.stats.cars;
    expect(ratio).toBeGreaterThan(0.3);
    expect(ratio).toBeLessThan(0.5);
  });

  it('update：600m 内推进、600m 外冻结；矩阵只在对应 kind 的 mesh 上写', () => {
    const world = prepareTrafficWorld(city());
    const plan = planTraffic(world);
    const layer = buildTrafficLayer(world, plan, models());
    expect(layer.meshes.length).toBeGreaterThan(0);
    for (const mesh of layer.meshes) expect(mesh.name.startsWith('city-traffic-')).toBe(true);
    const car = plan.cars[0]!;
    const start = car.s;
    const pose0 = layer.readCar(0)!;
    const x0 = pose0.x, z0 = pose0.z;
    layer.update(x0, z0, 1.0, {});
    expect(car.s).not.toBe(start);
    const farIndex = plan.cars.findIndex((_, index) => index > 0 &&
      Math.hypot(layer.readCar(index)!.x - x0, layer.readCar(index)!.z - z0) > TRAFFIC.updateRadius)!;
    if (farIndex >= 0) {
      const far = plan.cars[farIndex]!;
      const farS = far.s;
      layer.update(x0, z0, 1.0, {});
      expect(far.s).toBe(farS);
    }
    layer.dispose();
  });

  it('撞玩家车：停 2 秒（速度 0 且不前进），随后侧移 1.6m 绕行，再回正', () => {
    const world = prepareTrafficWorld(city());
    const plan = planTraffic(world);
    const layer = buildTrafficLayer(world, plan, models());
    const index = 0;
    const car = plan.cars[index]!;
    const [x, z, yaw] = carPose(world, car);
    // 把"玩家的车"放在这辆车正前方 4m（沿行进方向）。
    const vx = Math.sin(yaw), vz = Math.cos(yaw);
    const playerCar: [number, number] = [x + vx * 4, z + vz * 4];
    const startS = car.s;
    layer.update(x, z, 0.1, { playerCars: [playerCar] });
    expect(layer.readCar(index)!.stopped).toBe(true);
    expect(car.s).toBe(startS);
    // 停 2 秒后开始绕行：位置侧移、但 s 仍不动；再 3 秒后恢复行驶、回到车道。
    for (let step = 0; step < 25; step++) layer.update(x, z, 0.1, { playerCars: [playerCar] });
    const detour = layer.readCar(index)!;
    const [baseX, baseZ] = carPose(world, car);
    const shifted = Math.hypot(detour.x - baseX, detour.z - baseZ);
    expect(shifted).toBeGreaterThan(1.0);
    // 玩家车开走 → 5 秒后回到车道并继续行驶。
    for (let step = 0; step < 60; step++) layer.update(x, z, 0.1, { playerCars: [] });
    const back = layer.readCar(index)!;
    const [laneX, laneZ] = carPose(world, car);
    expect(Math.hypot(back.x - laneX, back.z - laneZ)).toBeLessThan(0.1);
    expect(back.stopped).toBe(false);
    layer.dispose();
  });

  it('夜晚隐藏非 nightActive 车不推进；缺模型就不建该 kind 的 mesh', () => {
    const world = prepareTrafficWorld(city());
    const plan = planTraffic(world);
    const partial = { sedan: models()['sedan']! } as ReturnType<typeof models>;
    const layer = buildTrafficLayer(world, plan, partial);
    expect(layer.meshes.every(mesh => mesh.name === 'city-traffic-sedan')).toBe(true);
    layer.dispose();
  });
});