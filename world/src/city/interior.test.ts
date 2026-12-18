import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { parseCityData, type CityData, type CityInterior } from './data';
import {
  INTERIOR,
  INTERIOR_SHELL_MODULES,
  entrancePortalGeometry,
  enterRadius,
  interiorProximity,
  exitPadDistance,
  exitPadPoint,
  interiorGlowGeometry,
  interiorRoomGeometry,
  interiorShellPlacements,
  portalExitPoint,
  roomSpawnPoint,
  roomWorldPoint,
  teleportKinematicNear,
} from './interior';
import { PhysicsWorld } from '../physics/engine';
import { CharacterController } from '../physics/character';
import { parseRoom } from '../core/room';

/**
 * v3.2 口袋房间（试点：春笋首层大堂）的契约。
 *
 * 锁四件事：
 * 1. **坐标**：房间在 `y = -600` 的口袋坐标里，局部→世界只有 `roomWorldPoint()` 一条路；
 * 2. **进/出**：门口半径内自动进、踩出口地垫自动出；退出落点是门口外 **2m**；
 * 3. **几何**：单间 ≤3000 三角、两次生成逐字节一致、地板/天花/柱/前台/电梯门都在；
 * 4. **零影响**：没有 `interiors[]` 的数据不建任何东西（旧场景照旧）。
 */

beforeAll(async () => { await RAPIER.init(); });

/** 春笋（中国华润大厦）首层大堂 fixture：40m 见方、8m 净高、东侧开门。 */
const SPRING: CityInterior = {
  buildingId: 'way/529272473',
  portal: { center: [100, 50], radius: 3, yaw: 0 },
  room: {
    rings: [[[-20, -20], [20, -20], [20, 20], [-20, 20]]],
    height: 8,
    style: 'lobby',
  },
  spawn: [0, 14],
};

function cityWith(interiors: CityInterior[]): CityData {
  return parseCityData({
    version: 1, name: 'interior-fixture', origin: [113.945, 22.532], bounds: [-500, -500, 500, 500],
    spawn: [0, 0.12, 0],
    buildings: [{ id: 'way/529272473', height: 392.5, heightSource: 'ctbuh', rings: [[[-20, -20], [20, -20], [20, 20], [-20, 20]]] }],
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    ...(interiors.length ? { interiors } : {}),
  });
}

function triangles(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  return index ? index.count / 3 : geometry.getAttribute('position').count / 3;
}

describe('口袋房间：坐标', () => {
  it('房间在 y=-600，局部→世界只有一条换算路径', () => {
    const [x, y, z] = roomWorldPoint(SPRING, SPRING.spawn, 0);
    expect(x).toBeCloseTo(SPRING.portal.center[0] + SPRING.spawn[0], 6);
    expect(z).toBeCloseTo(SPRING.portal.center[1] + SPRING.spawn[1], 6);
    expect(y).toBe(INTERIOR.pocketY);
    // 房间高度不在地面层：任何房间坐标都必须 ≤ -600。
    expect(roomWorldPoint(SPRING, [0, 0], 8)[1]).toBeCloseTo(-592, 6);
  });

  it('退出落点 = 门口沿法向 2m 外，地面高度', () => {
    const [x, y, z] = portalExitPoint(SPRING);
    expect(x).toBeCloseTo(SPRING.portal.center[0] + INTERIOR.exitOffset, 6);
    expect(z).toBeCloseTo(SPRING.portal.center[1], 6);
    expect(y).toBeCloseTo(0.12, 6);
    // 转 90° 的门：落点沿 +z。
    const turned = portalExitPoint({ ...SPRING, portal: { ...SPRING.portal, yaw: Math.PI / 2 } });
    expect(turned[0]).toBeCloseTo(SPRING.portal.center[0], 6);
    expect(Math.abs(turned[2] - (SPRING.portal.center[1] + 2))).toBeLessThan(1e-6);
  });

  it('进入半径夹在 [1.6, 4]：数据给 0.5 或 50 都不会变成瞬间进/进不去', () => {
    expect(enterRadius(SPRING)).toBe(3);
    expect(enterRadius({ ...SPRING, portal: { ...SPRING.portal, radius: 0.5 } })).toBe(INTERIOR.enterRadius[0]);
    expect(enterRadius({ ...SPRING, portal: { ...SPRING.portal, radius: 50 } })).toBe(INTERIOR.enterRadius[1]);
  });
});

describe('口袋房间：几何', () => {
  it('大堂 ≤3000 三角，且两次生成逐字节一致（确定性）', () => {
    const geometry = interiorRoomGeometry(SPRING);
    const count = triangles(geometry);
    console.info('lobby triangles', count);
    expect(count).toBeGreaterThan(40);
    expect(count).toBeLessThanOrEqual(INTERIOR.triangleBudget);
    const again = interiorRoomGeometry(SPRING);
    expect([...again.getAttribute('position').array]).toEqual([...geometry.getAttribute('position').array]);
    expect([...again.getAttribute('color').array]).toEqual([...geometry.getAttribute('color').array]);
    geometry.dispose(); again.dispose();
  });

  it('有地板/天花/墙/柱/前台/电梯门：几何高度覆盖 0 与净高，且不是空壳', () => {
    const geometry = interiorRoomGeometry(SPRING);
    geometry.computeBoundingBox();
    expect(geometry.boundingBox!.min.y).toBeCloseTo(0, 3);
    expect(geometry.boundingBox!.max.y).toBeCloseTo(8, 3);
    // 40×40 的房间：几何包围盒必须覆盖到轮廓（±20）。
    expect(geometry.boundingBox!.min.x).toBeCloseTo(-20, 3);
    expect(geometry.boundingBox!.max.x).toBeCloseTo(20, 3);
    // 柱/前台/电梯门都是 box：顶点数远超"只有地板+天花+4 面墙"的最小量。
    const minimumShellVertices = (4 + 4) * 3 + 4 * 6; // 地板/天花各 2 三角 + 4 面墙
    expect(geometry.getAttribute('position').count).toBeGreaterThan(minimumShellVertices * 2);
    geometry.dispose();
  });

  it('顶点色是 0–1（Uint8 normalized）：不会被当成 0–255 的 float 而整屏纯白', () => {
    // 回归：`mesh-builder` 的 pushTriangle/pushQuad 写的是 0–255 字节；室内三份几何一度用
    // Float32 读同一批数字，墙/柱/家具的顶点色变成 59 这类值 → 着色器钳到 1.0 → 房间纯白。
    for (const geometry of [interiorRoomGeometry(SPRING), interiorGlowGeometry(SPRING), entrancePortalGeometry(SPRING)]) {
      const color = geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(color.array instanceof Uint8Array).toBe(true);
      expect(color.normalized).toBe(true);
      for (let i = 0; i < color.count; i++) {
        expect(color.getX(i)).toBeLessThanOrEqual(1);
        expect(color.getY(i)).toBeLessThanOrEqual(1);
        expect(color.getZ(i)).toBeLessThanOrEqual(1);
      }
      geometry.dispose();
    }
  });

  it('别的风格先只做壳（reading/gallery TODO，不抛错）', () => {
    for (const style of ['reading', 'gallery', 'hall'] as const) {
      const geometry = interiorRoomGeometry({ ...SPRING, room: { ...SPRING.room, style } });
      expect(triangles(geometry)).toBeGreaterThan(4);
      expect(triangles(geometry)).toBeLessThanOrEqual(INTERIOR.triangleBudget);
      geometry.dispose();
    }
  });

  it('门口标识：门框 + 地面箭头，落在世界门口附近，可被玩家看见', () => {
    const geometry = entrancePortalGeometry(SPRING);
    expect(triangles(geometry)).toBeGreaterThan(4);
    geometry.computeBoundingBox();
    // 门框中心就在 portal.center（±4m），高度 0–4m。
    expect(geometry.boundingBox!.max.x).toBeGreaterThan(SPRING.portal.center[0] - 4);
    expect(geometry.boundingBox!.min.x).toBeLessThan(SPRING.portal.center[0] + 4);
    expect(geometry.boundingBox!.min.y).toBeGreaterThanOrEqual(0);
    expect(geometry.boundingBox!.max.y).toBeGreaterThan(3);
    expect(geometry.boundingBox!.max.y).toBeLessThan(5);
    geometry.dispose();
  });
});

describe('口袋房间：进/出判定', () => {
  it('出口"武装"：刚进房间时站在/贴近地垫也不会被立刻送出去', () => {
    const pad = exitPadPoint(SPRING);
    const padWorld = roomWorldPoint(SPRING, pad, 0);
    const standing = { x: padWorld[0], z: padWorld[2] };
    // 未武装：踩在地垫上也不出。
    expect(interiorProximity([SPRING], standing, 'inside', 0, false)).toBeNull();
    // 已武装：同一个位置就出。
    expect(interiorProximity([SPRING], standing, 'inside', 0, true)).toEqual({ kind: 'exit', index: 0 });
    // 武装判据用的距离函数：离开地垫 > radius+1 就该武装。
    const spawnWorld = roomWorldPoint(SPRING, SPRING.spawn, 0);
    expect(exitPadDistance(SPRING, { x: spawnWorld[0], z: spawnWorld[2] })).toBeGreaterThan(INTERIOR.exitRadius);
  });

  it('走到门口半径内 → 进；半径外 → 不进；房间里踩出口地垫 → 出', () => {
    const insidePortal = { x: SPRING.portal.center[0] + 1, z: SPRING.portal.center[1] + 1 };
    const outside = { x: SPRING.portal.center[0] + 20, z: SPRING.portal.center[1] };
    expect(interiorProximity([SPRING], insidePortal, 'outside', -1)).toEqual({ kind: 'enter', index: 0 });
    expect(interiorProximity([SPRING], outside, 'outside', -1)).toBeNull();
    // 出口地垫**不在出生点上**：一进来不会被立刻送出去（这条曾经是"进不去的门"）。
    const spawnWorld = roomWorldPoint(SPRING, SPRING.spawn, 0);
    expect(interiorProximity([SPRING], { x: spawnWorld[0], z: spawnWorld[2] }, 'inside', 0)).toBeNull();
    const pad = exitPadPoint(SPRING);
    expect(Math.hypot(pad[0] - SPRING.spawn[0], pad[1] - SPRING.spawn[1])).toBeGreaterThan(2);
    const exit = roomWorldPoint(SPRING, pad, 0);
    expect(interiorProximity([SPRING], { x: exit[0], z: exit[2] }, 'inside', 0)).toEqual({ kind: 'exit', index: 0 });
    // 房间另一头不触发退出。
    expect(interiorProximity([SPRING], { x: exit[0], z: exit[2] - 12 }, 'inside', 0)).toBeNull();
    // 没有数据：什么都不发生。
    expect(interiorProximity([], insidePortal, 'outside', -1)).toBeNull();
  });
});

describe('口袋房间：真实物理（进入后 hero 在离地 0.9m 的房间出生点）', () => {
  it('传送到房间出生点 ±0.1m；退出回到门口外 2m ±0.5m', async () => {
    const data = cityWith([SPRING]);
    expect(data.interiors).toHaveLength(1);
    const physics = await PhysicsWorld.create(RAPIER, parseRoom({
      name: 'interior-test', spawn: [[SPRING.portal.center[0], 0.12, SPRING.portal.center[1]]],
      lights: [], props: [], seats: [], static: [{ type: 'box', pos: [0, -0.1, 0], size: [400, 0.2, 400] }],
    }), { propPoolSize: 0 });
    // 与生产路径同一具刚体：`CharacterController` 创建 kinematicPositionBased 胶囊。
    const hero = new CharacterController(RAPIER, physics, SPRING.portal.center[0], 0.9, SPRING.portal.center[1]);

    // 进：房间落点（数据 spawn 再往大堂里走 8m）+ 胶囊半高 0.9。
    const spawnPoint = roomSpawnPoint(SPRING);
    expect(Math.hypot(spawnPoint[0] - SPRING.spawn[0], spawnPoint[1] - SPRING.spawn[1])).toBeGreaterThan(4);
    const spawn = roomWorldPoint(SPRING, spawnPoint, 0.9);
    expect(interiorProximity([SPRING], { x: SPRING.portal.center[0], z: SPRING.portal.center[1] }, 'outside', -1))
      .toEqual({ kind: 'enter', index: 0 });
    expect(teleportTo(physics, hero, spawn)).toBe(true);
    physics.step();
    hero.writeTransform(transform => {
      expect(Math.abs(transform.p[0] - spawn[0])).toBeLessThan(0.1);
      expect(Math.abs(transform.p[1] - spawn[1])).toBeLessThan(0.1);
      expect(Math.abs(transform.p[2] - spawn[2])).toBeLessThan(0.1);
    });

    // 出：门口外 2m（±0.5m）。
    const exit = portalExitPoint(SPRING);
    const pad = exitPadPoint(SPRING);
    const padWorld = roomWorldPoint(SPRING, pad, 0);
    expect(interiorProximity([SPRING], { x: padWorld[0], z: padWorld[2] }, 'inside', 0)).toEqual({ kind: 'exit', index: 0 });
    expect(teleportTo(physics, hero, [exit[0], exit[1] + 0.9, exit[2]])).toBe(true);
    physics.step();
    hero.writeTransform(transform => {
      expect(Math.abs(transform.p[0] - exit[0])).toBeLessThan(0.5);
      expect(Math.abs(transform.p[2] - exit[2])).toBeLessThan(0.5);
    });
    hero.dispose();
    physics.dispose();
  });
});

/** 直接走**生产函数**（不是测试里另写一遍），保证测的是真路径。 */
function teleportTo(physics: PhysicsWorld, hero: CharacterController, target: [number, number, number]): boolean {
  let written = false;
  hero.writeTransform(transform => {
    written = teleportKinematicNear(physics.world, { x: transform.p[0], y: transform.p[1], z: transform.p[2] },
      { x: target[0], y: target[1], z: target[2] });
  });
  return written;
}

describe('阅读区壳体（P1：地板/天花/幕墙 kit 件）', () => {
  /** 中山纪念图书馆阅读区实测参数（zhongshan/index.json）：75×146m、净高 9m。 */
  const READING: CityInterior = {
    ...SPRING,
    room: { rings: [[[0, 0], [75, 0], [75, 146], [0, 146]]], height: 9, style: 'reading' },
    spawn: [37.5, 4],
  };

  it('确定性：两次生成逐条一致，24 件（幕墙 6 + 地板 8 + 筒灯 10）', () => {
    const a = interiorShellPlacements(READING);
    expect(a).toEqual(interiorShellPlacements(READING));
    expect(a).toHaveLength(24);
    expect(a.filter(p => p.moduleId === INTERIOR_SHELL_MODULES.curtain)).toHaveLength(6);
    expect(a.filter(p => p.moduleId === INTERIOR_SHELL_MODULES.floor)).toHaveLength(8);
    expect(a.filter(p => p.moduleId === INTERIOR_SHELL_MODULES.ceiling)).toHaveLength(10);
  });

  it('三角 ≤ shellTriangleBudget（用 registry 实测值复算，不手算）', () => {
    const registry = JSON.parse(readFileSync(new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8'));
    const placements = interiorShellPlacements(READING);
    const count = placements.reduce((sum, p) => sum + registry.modules[p.moduleId].triangles, 0);
    console.info('shell triangles', count);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(INTERIOR.shellTriangleBudget);
  });

  it('贴地/贴顶/贴墙，且不出房间（房间局部 0 ≤ x ≤ 75、0 ≤ z ≤ 146）', () => {
    const [ox, , oz] = roomWorldPoint(READING, [0, 0], 0);
    for (const p of interiorShellPlacements(READING)) {
      const x = p.x - ox, z = p.z - oz;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(75);
      expect(z).toBeGreaterThanOrEqual(0);
      expect(z).toBeLessThanOrEqual(146);
      if (p.moduleId === INTERIOR_SHELL_MODULES.ceiling) {
        expect(p.y).toBeCloseTo(INTERIOR.pocketY + 9 - 0.06, 6);
      } else {
        expect(p.y).toBeGreaterThanOrEqual(INTERIOR.pocketY);
      }
    }
  });

  it('只对 reading 风格生效（其它风格仍是纯程序化壳）', () => {
    expect(interiorShellPlacements(SPRING)).toEqual([]);
    for (const style of ['hall', 'gallery', 'lobby'] as const) {
      expect(interiorShellPlacements({ ...READING, room: { ...READING.room, style } })).toEqual([]);
    }
  });
});

describe('零影响', () => {
  it('没有 interiors[] 的旧数据：解析后没有任何室内字段，也不建几何', () => {
    const data = cityWith([]);
    expect(data.interiors).toBeUndefined();
    // 真场景（南山）当前即使有 interiors 也只允许 ≤50 条；这里只断言"没有就不建"。
    const futian = parseCityData(JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    // 2026-11-28 T-051：福田加了第一个真实 interior（平安金融中心大堂）。旧 → 新：福田 0 条 → 锁定这 1 条的 id。
    // 2026-11-28 T-140 / T-076 / T-077：再加岗厦出租屋、COCO Park、市民中心。旧 → 新：1 条 → 4 条，顺序也锁住（平安仍是第 0 条）。
    // 「没有就不建」由上面的 cityWith([]) 继续守。
    expect((futian.interiors ?? []).map(interior => interior.buildingId))
      .toEqual([
        'way/535860513',
        'globfp:2265:95398:0',
        'globfp:2265:92254:0',
        'globfp:2265:100315:0',
      ]);
  });
});
