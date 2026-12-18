/**
 * 路上车流（T-125）：不可驾驶的背景车。
 *
 * 设计要点：
 * - 用停车 LOD 模型（parked-sedan/taxi/van，单车 ≤272 三角），**每种车一个 InstancedMesh**；
 *   不做物理——玩家的车靠近时背景车停 2 秒、向一侧挪 1.6m 绕开（不推不翻）。
 * - 走车行道中心线的**右侧车道**（中国右侧通行）：横向偏移 = dir × 右法线 × width/4。
 * - 出生点 800m 内 60–120 辆；只推进 600m 内的车；夜里密度降到约 40%、下雨限速。
 * - 三角/开启位置都按片区密度（楼类空间格）与「离出生点远近」分配，确定性只依赖数据。
 *
 * 三段式 API（同 T-124 行人）：prepareTrafficWorld → planTraffic → buildTrafficLayer。
 * 挂载与每帧 update 需要 runtime 接线（接口申请）。
 */
import * as THREE from 'three';
import type { CityBuilding, CityData, CityRoad, Point2 } from '../city/data';
import { categoryOf } from '../city/facade-grammar';
import { buildingBounds } from '../city/landmark';
import { stableHash } from '../city/materials';

export const TRAFFIC = {
  /** 车身相对路面抬升（停车 LOD 的包围盒底在 0）。 */
  rideHeight: 0.02,
  spawnRadius: 800,
  nearMin: 60,
  nearMax: 120,
  /** 只推进玩家这么远的车（米）。 */
  updateRadius: 600,
  speedKmh: [30, 50] as const,
  /** 车道偏移 = 半幅 × 这个系数（右侧车道中心）。 */
  laneFactor: 0.25,
  junctionRadius: 18,
  /** 玩家车在前面这么近就停（米）。 */
  avoidDistance: 7,
  avoidConeDot: 0.35,
  stopSeconds: 2,
  detourMeters: 1.6,
  detourSeconds: 3,
  nightKeepPercent: 40,
  rainSpeed: 0.8,
  /** 每 100m 的基准车数（再乘片区权重）。 */
  basePerHundred: 0.9,
  densityCell: 100,
  density: {
    tower: 1.0, office: 1.0, civic: 0.7, urban_village: 0.7,
    residential: 0.6, industrial: 0.3, generic: 0.45, landmark: 0.5,
  } as Readonly<Record<string, number>>,
} as const;

export type TrafficKind = 'sedan' | 'taxi' | 'van';
export const TRAFFIC_KINDS: readonly TrafficKind[] = ['sedan', 'taxi', 'van'];

export interface TrafficCar {
  id: number;
  route: number;
  s: number;
  dir: 1 | -1;
  /** 行驶速度（m/s）。 */
  speed: number;
  kind: number;
  nightActive: boolean;
}

export interface TrafficRoute {
  road: CityRoad;
  points: Point2[];
  cumulative: number[];
  length: number;
  /** 右侧车道中心离中线的距离（米）。 */
  laneOffset: number;
  weight: number;
}

export interface TrafficWorld {
  routes: TrafficRoute[];
  spawn: Point2;
}

export interface TrafficPlan {
  cars: TrafficCar[];
  stats: {
    cars: number;
    nearSpawn: number;
    routes: number;
    nightActive: number;
    byKind: Record<TrafficKind, number>;
    drawCalls: number;
  };
}

export interface TrafficState {
  night?: boolean;
  rain?: boolean;
  /** 玩家的可驾驶车位置（通常是 1 辆，调试可传多辆）。 */
  playerCars?: readonly (readonly [number, number])[];
}

function polyline(points: readonly Point2[]): { points: Point2[]; cumulative: number[]; length: number } {
  const clean: Point2[] = [];
  for (const [x, z] of points) {
    const previous = clean[clean.length - 1];
    if (previous && Math.hypot(x - previous[0], z - previous[1]) < 1e-3) continue;
    clean.push([x, z]);
  }
  const cumulative = [0];
  for (let index = 1; index < clean.length; index++) {
    cumulative.push(cumulative[index - 1]! + Math.hypot(clean[index]![0] - clean[index - 1]![0], clean[index]![1] - clean[index - 1]![1]));
  }
  return { points: clean, cumulative, length: cumulative[cumulative.length - 1] ?? 0 };
}

function pointAt(line: { points: readonly Point2[]; cumulative: readonly number[]; length: number }, s: number): [number, number, number, number] {
  const clamped = Math.max(0, Math.min(line.length, s));
  let segment = 1;
  while (segment < line.cumulative.length - 1 && line.cumulative[segment]! < clamped) segment++;
  const from = line.points[segment - 1]!, to = line.points[segment]!;
  const segLength = line.cumulative[segment]! - line.cumulative[segment - 1]! || 1;
  const t = Math.min(1, Math.max(0, (clamped - line.cumulative[segment - 1]!) / segLength));
  const dx = (to[0] - from[0]) / segLength, dz = (to[1] - from[1]) / segLength;
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, dx, dz];
}

function densityIndex(buildings: readonly CityBuilding[]): (x: number, z: number) => number {
  const cells = new Map<string, Map<string, number>>();
  for (const building of buildings) {
    const box = buildingBounds(building);
    const cell = `${Math.floor((box.minX + box.maxX) / 2 / TRAFFIC.densityCell)}_${Math.floor((box.minZ + box.maxZ) / 2 / TRAFFIC.densityCell)}`;
    const counts = cells.get(cell) ?? new Map<string, number>();
    const category = categoryOf(building);
    counts.set(category, (counts.get(category) ?? 0) + 1);
    cells.set(cell, counts);
  }
  return (x, z) => {
    const gx = Math.floor(x / TRAFFIC.densityCell), gz = Math.floor(z / TRAFFIC.densityCell);
    const counts = new Map<string, number>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const found = cells.get(`${gx + dx}_${gz + dz}`);
        if (!found) continue;
        for (const [category, count] of found) counts.set(category, (counts.get(category) ?? 0) + count);
      }
    }
    if (!counts.size) return TRAFFIC.density.generic ?? 0.45;
    const [best] = [...counts.entries()].sort((a, b) =>
      (b[1] * (TRAFFIC.density[b[0]] ?? 0.45)) - (a[1] * (TRAFFIC.density[a[0]] ?? 0.45)) || a[0].localeCompare(b[0]));
    return TRAFFIC.density[best![0]] ?? 0.45;
  };
}

export function prepareTrafficWorld(data: CityData): TrafficWorld {
  const density = densityIndex(data.buildings);
  const routes: TrafficRoute[] = [];
  for (const road of data.roads) {
    // 只给能走双车道的车行道撒车：walkway 是人行道，<8m 的小巷会车会穿模。
    if (road.walkway || road.width < 8) continue;
    const line = polyline(road.points as unknown as Point2[]);
    if (line.length < 40 || line.points.length < 2) continue;
    let weight = 0, samples = 0;
    for (let s = 0; s <= line.length; s += 50) {
      const [x, z] = pointAt(line, s);
      weight += density(x, z);
      samples++;
    }
    routes.push({
      road, ...line,
      laneOffset: road.width * TRAFFIC.laneFactor,
      weight: samples ? weight / samples : (TRAFFIC.density.generic ?? 0.45),
    });
  }
  return { routes, spawn: [data.spawn[0], data.spawn[2]] };
}

export function planTraffic(world: TrafficWorld, options: { maxNear?: number } = {}): TrafficPlan {
  const maxNear = options.maxNear ?? TRAFFIC.nearMax;
  const cars: TrafficCar[] = [];
  const spawnDistance = world.routes.map(route => {
    let best = Infinity;
    for (let s = 0; s <= route.length; s += 50) {
      const [x, z] = pointAt(route, s);
      best = Math.min(best, Math.hypot(x - world.spawn[0], z - world.spawn[1]));
    }
    return best;
  });
  // 近处先排（和行人同一条理由：远处的路不能先吃满出生点名额）。
  const order = world.routes.map((_, index) => index).sort((a, b) => spawnDistance[a]! - spawnDistance[b]! || a - b);
  let nearSpawn = 0;
  for (const route of order) {
    const sampler = world.routes[route]!;
    const wanted = Math.max(0, Math.round((sampler.length / 100) * TRAFFIC.basePerHundred * sampler.weight));
    for (let index = 0; index < wanted; index++) {
      const hash = stableHash(`${route}|${index}`);
      const s = ((index + 0.5) / wanted) * sampler.length;
      const [px, pz] = pointAt(sampler, s);
      const near = Math.hypot(px - world.spawn[0], pz - world.spawn[1]) <= TRAFFIC.spawnRadius;
      if (near && nearSpawn >= maxNear) continue;
      if (near) nearSpawn++;
      cars.push({
        id: cars.length, route, s,
        dir: (hash & 1) === 1 ? -1 : 1,
        speed: (TRAFFIC.speedKmh[0] + ((hash >>> 3) % 100) / 100 * (TRAFFIC.speedKmh[1] - TRAFFIC.speedKmh[0])) / 3.6,
        kind: (hash >>> 5) % TRAFFIC_KINDS.length,
        nightActive: (hash >>> 11) % 100 < TRAFFIC.nightKeepPercent,
      });
    }
  }
  const byKind: Record<TrafficKind, number> = { sedan: 0, taxi: 0, van: 0 };
  for (const car of cars) byKind[TRAFFIC_KINDS[car.kind]!]!++;
  return {
    cars,
    stats: {
      cars: cars.length, nearSpawn, routes: world.routes.length,
      nightActive: cars.filter(car => car.nightActive).length,
      byKind,
      drawCalls: TRAFFIC_KINDS.filter(kind => byKind[kind] > 0).length,
    },
  };
}

/**
 * 车辆位置与朝向：右侧车道。
 * 行进向量 = dir × 路段方向；右侧 = 行进向量顺时针 90° = (vz, -vx)。
 */
export function carPose(world: TrafficWorld, car: TrafficCar, detour = 0): [number, number, number] {
  const route = world.routes[car.route]!;
  const [x, z, dx, dz] = pointAt(route, car.s);
  const vx = dx * car.dir, vz = dz * car.dir;
  const rx = vz, rz = -vx;
  const lateral = route.laneOffset + detour;
  return [x + rx * lateral, z + rz * lateral, Math.atan2(vx, vz)];
}

function junctionsAt(world: TrafficWorld, route: number, atEnd: boolean): number[] {
  const self = world.routes[route]!;
  const anchor = atEnd ? self.points[self.points.length - 1]! : self.points[0]!;
  const found: { index: number; distance: number }[] = [];
  for (let index = 0; index < world.routes.length; index++) {
    if (index === route) continue;
    const other = world.routes[index]!;
    const distance = Math.min(
      Math.hypot(other.points[0]![0] - anchor[0], other.points[0]![1] - anchor[1]),
      Math.hypot(other.points[other.points.length - 1]![0] - anchor[0], other.points[other.points.length - 1]![1] - anchor[1]),
    );
    if (distance <= TRAFFIC.junctionRadius) found.push({ index, distance });
  }
  return found.sort((a, b) => a.distance - b.distance || a.index - b.index).map(item => item.index);
}

export interface TrafficLayer {
  /** 每个 kind 一个 InstancedMesh（有的 kind 没车就不建）。 */
  meshes: THREE.InstancedMesh[];
  stats: TrafficPlan['stats'];
  update(playerX: number, playerZ: number, dt: number, state?: TrafficState): void;
  near(playerX: number, playerZ: number, radius: number): number;
  /** 验收用：某辆车的世界位置/速度（撞车断言读它）。 */
  readCar(index: number): { x: number; z: number; speed: number; kind: TrafficKind; stopped: boolean } | null;
  dispose(): void;
}

const KIND_MODELS = TRAFFIC_KINDS;

export function buildTrafficLayer(
  world: TrafficWorld,
  plan: TrafficPlan,
  models: Partial<Record<TrafficKind, { geometry: THREE.BufferGeometry; material: THREE.Material }>>,
): TrafficLayer {
  const geometryPerKind = new Map<TrafficKind, THREE.BufferGeometry>();
  const materialPerKind = new Map<TrafficKind, THREE.Material>();
  const meshes: THREE.InstancedMesh[] = [];
  const slots = new Map<TrafficKind, number[]>(); // kind → 该 kind 的车辆下标
  for (let index = 0; index < plan.cars.length; index++) {
    const kind = KIND_MODELS[plan.cars[index]!.kind]!;
    const list = slots.get(kind) ?? [];
    list.push(index);
    slots.set(kind, list);
  }
  for (const kind of KIND_MODELS) {
    const model = models[kind];
    const list = slots.get(kind) ?? [];
    if (!model || !list.length) continue;
    geometryPerKind.set(kind, model.geometry);
    materialPerKind.set(kind, model.material);
    const mesh = new THREE.InstancedMesh(model.geometry, model.material, list.length);
    mesh.name = `city-traffic-${kind}`;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    meshes.push(mesh);
  }

  type CarState = { phase: 'run' | 'stop' | 'detour'; t: number; side: 1 | -1; offset: number };
  const states = new Map<number, CarState>();
  let clock = 0, matrixAccum = 0, night = false;
  const dummy = new THREE.Object3D();
  const poses = plan.cars.map(car => carPose(world, car));
  const instanceIndex = new Map<number, number>();
  for (const list of slots.values()) list.forEach((carIndex, slot) => instanceIndex.set(carIndex, slot));

  const meshOf = new Map<TrafficKind, THREE.InstancedMesh>();
  for (const mesh of meshes) meshOf.set(mesh.name.replace('city-traffic-', '') as TrafficKind, mesh);

  const writeCar = (index: number): void => {
    const car = plan.cars[index]!;
    const kind = KIND_MODELS[car.kind]!;
    const mesh = meshOf.get(kind);
    const slot = instanceIndex.get(index);
    if (!mesh || slot === undefined) return;
    const state = states.get(index);
    const offset = state && state.phase === 'detour' ? state.offset : 0;
    const [x, z, yaw] = carPose(world, car, offset);
    poses[index] = [x, z, yaw];
    dummy.position.set(x, TRAFFIC.rideHeight, z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    mesh.setMatrixAt(slot, dummy.matrix);
  };

  const hideMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  const applyNight = (on: boolean): void => {
    if (on === night) return;
    night = on;
    for (let index = 0; index < plan.cars.length; index++) {
      const car = plan.cars[index]!;
      if (car.nightActive) continue;
      const mesh = meshOf.get(KIND_MODELS[car.kind]!);
      const slot = instanceIndex.get(index);
      if (!mesh || slot === undefined) continue;
      if (on) mesh.setMatrixAt(slot, hideMatrix);
      else writeCar(index);
    }
    for (const mesh of meshes) mesh.instanceMatrix.needsUpdate = true;
  };

  for (let index = 0; index < plan.cars.length; index++) writeCar(index);
  for (const mesh of meshes) { mesh.instanceMatrix.needsUpdate = true; mesh.computeBoundingSphere(); }

  return {
    meshes,
    stats: plan.stats,
    update(playerX, playerZ, dt, state = {}) {
      clock += dt;
      applyNight(state.night === true);
      matrixAccum += dt;
      const writeMatrices = matrixAccum >= 0.05;
      if (writeMatrices) matrixAccum = 0;
      const playerCars = state.playerCars ?? [];
      const factor = (state.rain ? TRAFFIC.rainSpeed : 1);
      for (let index = 0; index < plan.cars.length; index++) {
        const car = plan.cars[index]!;
        if (night && !car.nightActive) continue;
        const [x, z] = poses[index]!;
        if (Math.hypot(x - playerX, z - playerZ) > TRAFFIC.updateRadius) continue;
        const route = world.routes[car.route]!;
        const [, , dx, dz] = pointAt(route, car.s);
        const vx = dx * car.dir, vz = dz * car.dir;
        // 撞车协议（固定状态机）：run → 玩家车在前方 → stop 2s → detour 侧移 1.6m 3s（边走边挪）→ run。
        // 停/绕期间都**不推进 s**（停）或正常推进 s（绕），并忽略重复触发，不推不翻。
        let blocked = false;
        for (const [cx, cz] of playerCars) {
          const awayX = cx - x, awayZ = cz - z;
          const distance = Math.hypot(awayX, awayZ);
          if (distance > TRAFFIC.avoidDistance || distance < 1e-3) continue;
          if ((awayX * vx + awayZ * vz) / distance < TRAFFIC.avoidConeDot) continue;
          blocked = true;
          break;
        }
        let state = states.get(index);
        if (!state) {
          state = { phase: 'run', t: 0, side: (stableHash(`${car.id}|detour`) & 1) ? 1 : -1, offset: 0 };
          states.set(index, state);
        }
        if (state.phase === 'run') {
          if (blocked) {
            state.phase = 'stop'; state.t = 0;
            if (writeMatrices) writeCar(index);
            continue;
          }
        } else if (state.phase === 'stop') {
          state.t += dt;
          if (state.t >= TRAFFIC.stopSeconds) {
            state.phase = 'detour'; state.t = 0;
            state.offset = TRAFFIC.detourMeters * state.side;
          }
          if (writeMatrices) writeCar(index);
          continue;
        } else {
          state.t += dt;
          if (state.t >= TRAFFIC.detourSeconds) {
            state.phase = 'run'; state.t = 0; state.offset = 0;
          }
          // 绕行期间继续以原速行驶（s 在下面推进）。
        }
        car.s += car.dir * car.speed * factor * dt;
        if (car.s <= 0 || car.s >= route.length) {
          const atEnd = car.s >= route.length;
          const options = junctionsAt(world, car.route, atEnd);
          const pick = options.length
            ? options[stableHash(`${car.id}|${Math.round(clock * 10)}|${atEnd ? 1 : 0}`) % options.length]!
            : -1;
          if (pick >= 0) {
            const next = world.routes[pick]!;
            car.route = pick;
            car.s = atEnd ? 0 : next.length;
            car.dir = atEnd ? 1 : -1;
          } else {
            car.s = atEnd ? route.length : 0;
            car.dir = (car.dir * -1) as 1 | -1;
          }
        }
        if (writeMatrices) writeCar(index);
      }
      if (writeMatrices) for (const mesh of meshes) mesh.instanceMatrix.needsUpdate = true;
    },
    near(playerX, playerZ, radius) {
      let count = 0;
      for (const [x, z] of poses) if (Math.hypot(x - playerX, z - playerZ) <= radius) count++;
      return count;
    },
    readCar(index) {
      const car = plan.cars[index];
      const pose = poses[index];
      if (!car || !pose) return null;
      const state = states.get(index);
      return {
        x: pose[0], z: pose[1], speed: car.speed,
        kind: KIND_MODELS[car.kind]!,
        stopped: state?.phase === 'stop',
      };
    },
    dispose() {
      for (const mesh of meshes) {
        mesh.removeFromParent();
        mesh.dispose();
      }
      for (const geometry of geometryPerKind.values()) geometry.dispose();
      for (const material of materialPerKind.values()) material.dispose();
    },
  };
}