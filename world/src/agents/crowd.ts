/**
 * 街上行人（T-124）：低面数体块人，一条街的热闹感。
 *
 * 硬取舍（验收要求 drawCall 只多 1）：
 * - **一个 InstancedMesh + 一个单位方块几何**，每个行人 4 个部件实例（头 / 身 / 左右腿）：
 *   部件独立矩阵让腿能前后摆，整层仍只有 1 次 drawCall（实例色 = 皮肤/上衣/裤子）。
 *   三角：单位方块 12 × 4 = 48/人（≤ 200）。
 * - 无物理胶囊（T-046 教训：胶囊会推车）；玩家直接穿过。
 * - 只更新玩家 300m 内的人；更远的人停在最后位置。夜里只留约一半、下雨走快。
 *
 * 三段式 API（同 T-084 拼楼器的做法，runtime 接线时顺序可控）：
 *   prepareCrowdWorld(data) —— 道路折线 + 两侧人行道偏移 + 片区密度（空间格，一次 O(路+楼)）
 *   planCrowd(world, opts) —— 确定性行人表（不含死坐标，按 road+s+offset 推导）
 *   buildCrowdLayer(world, plan) —— 一个 InstancedMesh + update/dispose
 */
import * as THREE from 'three';
import type { CityBuilding, CityData, CityRoad, Point2 } from '../city/data';
import { categoryOf } from '../city/facade-grammar';
import { buildingBounds } from '../city/landmark';
import { stableHash } from '../city/materials';

export const CROWD = {
  parts: 4,
  updateRadius: 300,
  spawnRadius: 500,
  maxNearSpawn: 300,
  nightKeepPercent: 50,
  rainSpeed: 1.35,
  speed: [1.1, 1.6] as const,
  density: {
    tower: 1.0, office: 1.0, civic: 0.7, urban_village: 0.9,
    residential: 0.55, industrial: 0.15, generic: 0.35, landmark: 0.5,
  } as Readonly<Record<string, number>>,
  basePerHundred: 2.4,
  junctionRadius: 15,
  sidewalkOffset: 1.6,
  /** 密度取样的建筑格（米）。 */
  densityCell: 100,
} as const;

export interface CrowdPerson {
  id: number;
  road: number;
  /** 沿路里程（米）。 */
  s: number;
  dir: 1 | -1;
  /** 相对行进方向的横向偏移（米，正=左）。 */
  offset: number;
  speed: number;
  /** 上衣色索引（0–4）。 */
  shirt: number;
  phase: number;
  nightActive: boolean;
}

export interface RoadSampler {
  road: CityRoad;
  points: Point2[];
  cumulative: number[];
  length: number;
  /** 可行走横向偏移：walkway 道为中线抖动，车行道为两侧人行道。 */
  offsets: number[];
  /** 每 100m 的人数权重（片区密度）。 */
  weight: number;
}

export interface CrowdWorld {
  roads: RoadSampler[];
  spawn: Point2;
}

export interface CrowdPlan {
  persons: CrowdPerson[];
  stats: {
    persons: number;
    nearSpawn: number;
    roads: number;
    nightActive: number;
    densityMean: number;
    drawCalls: number;
    trianglesPerPerson: number;
  };
}

export interface CrowdState {
  night?: boolean;
  rain?: boolean;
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

/** 建筑密度索引：100m 格里按类别计数（一次建好，查路时只看沿线 ±1 格）。 */
function densityIndex(buildings: readonly CityBuilding[]): {
  cells: Map<string, Map<string, number>>;
  at: (x: number, z: number) => number;
} {
  const cells = new Map<string, Map<string, number>>();
  const key = (x: number, z: number): string => `${Math.floor(x / CROWD.densityCell)}_${Math.floor(z / CROWD.densityCell)}`;
  for (const building of buildings) {
    const box = buildingBounds(building);
    const cx = Math.round((box.minX + box.maxX) / 2), cz = Math.round((box.minZ + box.maxZ) / 2);
    const cell = key(cx, cz);
    const counts = cells.get(cell) ?? new Map<string, number>();
    const category = categoryOf(building);
    counts.set(category, (counts.get(category) ?? 0) + 1);
    cells.set(cell, counts);
  }
  const at = (x: number, z: number): number => {
    const gx = Math.floor(x / CROWD.densityCell), gz = Math.floor(z / CROWD.densityCell);
    const counts = new Map<string, number>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const found = cells.get(`${gx + dx}_${gz + dz}`);
        if (!found) continue;
        for (const [category, count] of found) counts.set(category, (counts.get(category) ?? 0) + count);
      }
    }
    if (!counts.size) return CROWD.density.generic ?? 0.35;
    // 按「权重总和」定主类：8 栋塔楼(1.0) 与 8 栋厂房(0.15) 平票时，热闹度该跟塔楼走。
    const [best] = [...counts.entries()].sort((a, b) =>
      (b[1] * (CROWD.density[b[0]] ?? 0.35)) - (a[1] * (CROWD.density[a[0]] ?? 0.35)) || a[0].localeCompare(b[0]));
    return CROWD.density[best![0]] ?? 0.35;
  };
  return { cells, at };
}

export function prepareCrowdWorld(data: CityData): CrowdWorld {
  const index = densityIndex(data.buildings);
  const roads: RoadSampler[] = [];
  for (const road of data.roads) {
    const line = polyline(road.points as unknown as Point2[]);
    if (line.length < 20 || line.points.length < 2) continue;
    // 密度：沿线每 40m 采样一次取平均（别逐顶点扫全城楼）。
    let weight = 0;
    let samples = 0;
    for (let s = 0; s <= line.length; s += 40) {
      const [x, z] = pointAt(line, s);
      weight += index.at(x, z);
      samples++;
    }
    const offset = road.width / 2 + CROWD.sidewalkOffset;
    roads.push({
      road, ...line,
      offsets: road.walkway ? [0, -0.6, 0.6] : [offset, -offset],
      weight: samples ? weight / samples : (CROWD.density.generic ?? 0.35),
    });
  }
  return { roads, spawn: [data.spawn[0], data.spawn[2]] };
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

/** 行进位置与世界朝向：行进方向 = dir × 路段方向；横向偏移沿左法线（-dz, dx）。 */
export function worldOfPerson(world: CrowdWorld, person: CrowdPerson): [number, number, number] {
  const sampler = world.roads[person.road]!;
  const [x, z, dx, dz] = pointAt(sampler, person.s);
  // 左法线 = (dz? ) —— 行进方向 (dx,dz) 的左法线是 (-dz, dx)? 在 x 右 z 下：左 = 前进方向逆时针 90° = (dz, -dx)。
  const nx = dz, nz = -dx;
  const side = person.offset;
  return [x + nx * side, z + nz * side, Math.atan2(dx * person.dir, dz * person.dir)];
}

function junctionsAt(world: CrowdWorld, road: number, atEnd: boolean): number[] {
  const self = world.roads[road]!;
  const anchor = atEnd ? self.points[self.points.length - 1]! : self.points[0]!;
  const found: { index: number; distance: number }[] = [];
  for (let index = 0; index < world.roads.length; index++) {
    if (index === road) continue;
    const other = world.roads[index]!;
    const distance = Math.min(
      Math.hypot(other.points[0]![0] - anchor[0], other.points[0]![1] - anchor[1]),
      Math.hypot(other.points[other.points.length - 1]![0] - anchor[0], other.points[other.points.length - 1]![1] - anchor[1]),
    );
    if (distance <= CROWD.junctionRadius) found.push({ index, distance });
  }
  return found.sort((a, b) => a.distance - b.distance || a.index - b.index).map(item => item.index);
}

export function planCrowd(world: CrowdWorld, options: { maxNearSpawn?: number } = {}): CrowdPlan {
  const persons: CrowdPerson[] = [];
  const maxNear = options.maxNearSpawn ?? CROWD.maxNearSpawn;
  let nearSpawn = 0, weightSum = 0;
  // 出生点加权：离 spawn ≤150m 的路先排、人数 ×3 —— 验收要求出生点 100m 内 ≥20 人，
  // 纯按道路长度分（实测只有 9 个）不够热闹；排序也保证"近处的名额不会被远处的路先吃满"。
  const spawnDistance = world.roads.map(sampler => {
    let best = Infinity;
    for (let s = 0; s <= sampler.length; s += 50) {
      const [x, z] = pointAt(sampler, s);
      best = Math.min(best, Math.hypot(x - world.spawn[0], z - world.spawn[1]));
    }
    return best;
  });
  const order = world.roads.map((_, index) => index).sort((a, b) => spawnDistance[a]! - spawnDistance[b]! || a - b);
  for (const road of order) {
    const sampler = world.roads[road]!;
    weightSum += sampler.weight;
    const boost = spawnDistance[road]! <= 150 ? 3 : 1;
    const wanted = Math.max(0, Math.round((sampler.length / 100) * CROWD.basePerHundred * sampler.weight * boost));
    for (let index = 0; index < wanted; index++) {
      const hash = stableHash(`${road}|${index}`);
      const s = ((index + 0.5) / wanted) * sampler.length;
      const [px, pz] = pointAt(sampler, s);
      const near = Math.hypot(px - world.spawn[0], pz - world.spawn[1]) <= CROWD.spawnRadius;
      if (near && nearSpawn >= maxNear) continue;
      if (near) nearSpawn++;
      const offsets = sampler.offsets;
      const offset = offsets[hash % offsets.length]! * (hash % 2 === 0 ? 1 : -1);
      const speed = CROWD.speed[0] + ((hash >>> 3) % 100) / 100 * (CROWD.speed[1] - CROWD.speed[0]);
      persons.push({
        id: persons.length, road, s,
        dir: (hash & 1) === 1 ? -1 : 1,
        offset, speed,
        shirt: (hash >>> 5) % 5,
        phase: ((hash >>> 7) % 628) / 100,
        nightActive: (hash >>> 11) % 100 < CROWD.nightKeepPercent,
      });
    }
  }
  return {
    persons,
    stats: {
      persons: persons.length, nearSpawn,
      roads: world.roads.length,
      nightActive: persons.filter(person => person.nightActive).length,
      densityMean: world.roads.length ? Math.round((weightSum / world.roads.length) * 100) / 100 : 0,
      drawCalls: 1,
      trianglesPerPerson: CROWD.parts * 12,
    },
  };
}

const CLOTHES = {
  skin: 0xe8c39e,
  pants: 0x4a5568,
  shirts: [0xe9e6de, 0x5b7fb5, 0x8d949c, 0xf2c14e, 0x3f6fb0] as const,
};

export interface CrowdLayer {
  mesh: THREE.InstancedMesh;
  stats: CrowdPlan['stats'];
  update(playerX: number, playerZ: number, dt: number, state?: CrowdState): void;
  dispose(): void;
  positionOf(index: number): [number, number, number] | null;
}

export function buildCrowdLayer(world: CrowdWorld, plan: CrowdPlan): CrowdLayer {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0 });
  const mesh = new THREE.InstancedMesh(geometry, material, plan.persons.length * CROWD.parts);
  mesh.name = 'city-crowd';
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;

  const color = new THREE.Color();
  for (let index = 0; index < plan.persons.length; index++) {
    const person = plan.persons[index]!;
    const shirt = CLOTHES.shirts[person.shirt % CLOTHES.shirts.length]!;
    const parts = [CLOTHES.skin, shirt, CLOTHES.pants, CLOTHES.pants];
    for (let part = 0; part < CROWD.parts; part++) {
      color.setHex(parts[part]!);
      mesh.setColorAt(index * CROWD.parts + part, color);
    }
  }
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  const positions = plan.persons.map(person => worldOfPerson(world, person));
  const dummy = new THREE.Object3D();
  const pivot = new THREE.Matrix4().makeTranslation(0, -0.4, 0);

  const writePerson = (index: number): void => {
    const person = plan.persons[index]!;
    const [px, pz, yaw] = positions[index]!;
    const bob = Math.sin(person.phase * 2) * 0.03;
    const swing = Math.sin(person.phase) * 0.5;
    const base = index * CROWD.parts;
    dummy.rotation.set(0, yaw, 0);
    dummy.position.set(px, 1.56 + bob, pz);
    dummy.scale.set(0.22, 0.22, 0.22);
    dummy.updateMatrix();
    mesh.setMatrixAt(base, dummy.matrix);
    dummy.position.set(px, 1.11 + bob, pz);
    dummy.scale.set(0.4, 0.62, 0.26);
    dummy.updateMatrix();
    mesh.setMatrixAt(base + 1, dummy.matrix);
    for (let leg = 0; leg < 2; leg++) {
      const lateral = leg === 0 ? -0.11 : 0.11;
      const offsetX = Math.cos(yaw) * lateral, offsetZ = -Math.sin(yaw) * lateral;
      dummy.position.set(px + offsetX, 0.8 + bob, pz + offsetZ);
      dummy.rotation.set(leg === 0 ? swing : -swing, yaw, 0, 'YXZ');
      dummy.scale.set(0.18, 0.8, 0.2);
      dummy.updateMatrix();
      mesh.setMatrixAt(base + 2 + leg, dummy.matrix.multiply(pivot));
    }
  };

  const hideMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  let night = false;
  const applyNight = (on: boolean): void => {
    if (on === night) return;
    night = on;
    for (let index = 0; index < plan.persons.length; index++) {
      const person = plan.persons[index]!;
      if (person.nightActive) continue;
      if (on) {
        for (let part = 0; part < CROWD.parts; part++) mesh.setMatrixAt(index * CROWD.parts + part, hideMatrix);
      } else {
        writePerson(index);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
  };

  for (let index = 0; index < plan.persons.length; index++) writePerson(index);
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();

  let matrixAccum = 0;
  return {
    mesh,
    stats: plan.stats,
    update(playerX, playerZ, dt, state = {}) {
      applyNight(state.night === true);
      // 矩阵重传节流到 ~20Hz：InstancedMesh 每次 needsUpdate 会上传整块 530KB+ 的实例矩阵，
      // 每帧都传在主线程/带宽上是肉眼可见的帧率代价（实测 2×），20Hz 的步态抽样看不出来。
      matrixAccum += dt;
      const writeMatrices = matrixAccum >= 0.05;
      if (writeMatrices) matrixAccum = 0;
      const factor = state.rain ? CROWD.rainSpeed : 1;
      for (let index = 0; index < plan.persons.length; index++) {
        const person = plan.persons[index]!;
        if (night && !person.nightActive) continue; // 夜里隐藏的人不推进、也不重写矩阵
        const [x, z] = positions[index]!;
        if (Math.hypot(x - playerX, z - playerZ) > CROWD.updateRadius) continue;
        const sampler = world.roads[person.road]!;
        person.s += person.dir * person.speed * factor * dt;
        person.phase += dt * person.speed * 6;
        if (person.s <= 0 || person.s >= sampler.length) {
          const atEnd = person.s >= sampler.length;
          const options = junctionsAt(world, person.road, atEnd);
          const pick = options.length
            ? options[stableHash(`${person.id}|${Math.round(person.s)}|${Math.round(person.phase)}`) % options.length]!
            : -1;
          if (pick >= 0) {
            const next = world.roads[pick]!;
            person.road = pick;
            person.s = atEnd ? 0 : next.length;
            person.dir = atEnd ? 1 : -1;
          } else {
            person.s = atEnd ? sampler.length : 0;
            person.dir = (person.dir * -1) as 1 | -1;
          }
        }
        positions[index] = worldOfPerson(world, person);
        if (writeMatrices) writePerson(index);
      }
      if (writeMatrices) mesh.instanceMatrix.needsUpdate = true;
    },
    dispose() {
      mesh.removeFromParent();
      mesh.dispose();
      geometry.dispose();
      material.dispose();
    },
    positionOf(index) {
      const position = positions[index];
      return position ? [position[0], 1, position[1]] : null;
    },
  };
}