import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CityData } from '../city/data';
import { onDrivewayOf, placeStreetProps } from '../city/props/placement';
import { seatsFromBenches } from '../city/props/seats';
import { greetBench } from './greet-bench';
import { GREETERS } from './greet';
import {
  EVENING_WALK_MS, MAINLINE_HOURS_PER_SECOND, MORNING_WALK_MS, PHASES, SCHEDULE_LINES, VEHICLE_CLEARANCE,
  buildSchedule, eveningSpots, phaseAtHour, phaseAtWorldTime, sampleRoute, scheduleAt, sidewalkRoute,
  towerEntrance, ScheduleRunner, type ScheduleBuilding, type ScheduleRoad,
} from './schedule';

const futian = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as CityData;
const spawn = futian.spawn;
// 直接赋给日程的类型、不加强转：接线补丁里 `city.data.buildings/roads` 也就能直接传进来。
const roads: readonly ScheduleRoad[] = futian.roads;
const buildings: readonly ScheduleBuilding[] = futian.buildings;
const bench = greetBench(spawn, futian.roads, futian.street.paving, futian.buildings.map(building => building.rings))!;
// 座位必须与生产同一路径：`city/runtime.ts#mountStreetLayers` 用 placeStreetProps +
// seatsFromBenches(onDrivewayOf) 往 room.seats 里 push，再由 mountGreetBench 追加长椅。
// 这里少一个参数，测试绿了但 main 接线时 buildSchedule 可能因为「午饭点不够」抛错。
const placements = placeStreetProps({
  roads: futian.roads,
  buildings: futian.buildings,
  greens: futian.greens,
  landmark: futian.landmark,
  landmarks: futian.landmarks,
}, undefined, 1);
const streetSeats = seatsFromBenches(placements, {
  pavingHeight: futian.street.pavingHeight,
  blocked: (x, z) => onDrivewayOf([x, z], futian.roads),
});
const allSeats = [...streetSeats, ...bench.seats];
const cars = ([[2.6, 1.2], [7.5, 3.5], [-5.5, 4.5]] as const).map(([ox, oz]) =>
  [spawn[0] + ox, spawn[2] + oz] as [number, number]);
const layout = buildSchedule({ spawn, buildings, roads, seats: allSeats, vehicles: cars });

function inside(point: readonly [number, number], ring: readonly (readonly [number, number])[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

function carClearance(point: readonly [number, number]): number {
  return Math.min(...cars.map(car => Math.hypot(point[0] - car[0], point[1] - car[1])));
}

function inAnyBuilding(point: readonly [number, number]): boolean {
  return buildings.some(building => building.rings.some(ring => inside(point, ring)));
}

describe('游戏内时间 → 四个时段（T-067）', () => {
  it('phaseAtHour 边界与跨 24 回绕（6/11/15/19 点分界）', () => {
    expect(phaseAtHour(5.9)).toBe('night');
    expect(phaseAtHour(6)).toBe('morning');
    expect(phaseAtHour(10.99)).toBe('morning');
    expect(phaseAtHour(11)).toBe('noon');
    expect(phaseAtHour(14.99)).toBe('noon');
    expect(phaseAtHour(15)).toBe('evening');
    expect(phaseAtHour(18.99)).toBe('evening');
    expect(phaseAtHour(19)).toBe('night');
    expect(phaseAtHour(23.9)).toBe('night');
    expect(phaseAtHour(24)).toBe('night'); // 24 → 0 点
    expect(phaseAtHour(25)).toBe('night');
    expect(phaseAtHour(30)).toBe('morning'); // 30 → 6 点
    expect(phaseAtHour(-1)).toBe('night'); // 23 点
    expect(phaseAtHour(Number.NaN)).toBe('morning');
  });

  it('08:00 开局：上午/中午/傍晚/夜里按 4 段循环，跨 24h 回绕', () => {
    expect(phaseAtWorldTime(0)).toBe('morning');
    expect(phaseAtWorldTime(60 * 2.9)).toBe('morning');
    expect(phaseAtWorldTime(60 * 3)).toBe('noon');
    expect(phaseAtWorldTime(60 * 6.9)).toBe('noon');
    expect(phaseAtWorldTime(60 * 7)).toBe('evening');
    expect(phaseAtWorldTime(60 * 10.9)).toBe('evening');
    expect(phaseAtWorldTime(60 * 11)).toBe('night');
    expect(phaseAtWorldTime(60 * 24)).toBe('morning');
    expect(phaseAtWorldTime(-60)).toBe('morning');
  });

  it('每个角色四个时段各 2 句，非空且不重复', () => {
    expect(SCHEDULE_LINES).toHaveLength(GREETERS.length);
    for (const lines of SCHEDULE_LINES) {
      for (const phase of ['morning', 'noon', 'evening', 'night'] as const) {
        expect(lines[phase]).toHaveLength(2);
        expect(new Set(lines[phase]).size).toBe(2);
        for (const line of lines[phase]) {
          expect(line.length).toBeGreaterThan(2);
          expect(line.length).toBeLessThanOrEqual(24);
        }
      }
    }
  });
});

describe('日程目标点（T-067）', () => {
  it('最近塔楼 ≥65m，门在楼外、离车行道最近、离三辆车 ≥6m', () => {
    const entrance = towerEntrance(spawn, buildings, roads)!;
    const building = buildings.find(item => item.id === entrance.buildingId)!;
    expect(building.height).toBeGreaterThanOrEqual(65);
    expect(inside([entrance.x, entrance.z], building.rings[0]!)).toBe(false);
    expect(carClearance([entrance.x, entrance.z])).toBeGreaterThanOrEqual(VEHICLE_CLEARANCE);
    expect(Math.hypot(entrance.x - spawn[0], entrance.z - spawn[2])).toBeGreaterThan(10);
    expect(layout.tower.buildingId).toBe(entrance.buildingId);
  });

  it('午饭 3 个座位不压楼、离车 ≥6m，夜里用最靠出生点的那个', () => {
    expect(layout.lunch).toHaveLength(3);
    expect(new Set(layout.lunch.map(spot => spot.seatId)).size).toBe(3);
    for (const spot of layout.lunch) {
      expect(inAnyBuilding([spot.pos[0], spot.pos[2]])).toBe(false);
      expect(carClearance([spot.pos[0], spot.pos[2]])).toBeGreaterThanOrEqual(VEHICLE_CLEARANCE);
    }
    expect(layout.night.seatId).toBe(layout.lunch[0]!.seatId);
  });

  it('傍晚/上班起点 3 个，在出生点 15–30m、避楼/避车道/离车 ≥6m', () => {
    expect(layout.evening).toHaveLength(3);
    for (const spot of layout.evening) {
      const radius = Math.hypot(spot.pos[0] - spawn[0], spot.pos[2] - spawn[2]);
      expect(radius).toBeGreaterThanOrEqual(15);
      expect(radius).toBeLessThanOrEqual(30);
      expect(inAnyBuilding([spot.pos[0], spot.pos[2]])).toBe(false);
      expect(carClearance([spot.pos[0], spot.pos[2]])).toBeGreaterThanOrEqual(VEHICLE_CLEARANCE);
    }
    expect(eveningSpots(spawn, buildings, roads, cars, 3)).toHaveLength(3);
  });

  it('早/晚路线沿路网偏移到人行道：不进楼、离车 ≥6m、首尾对得上', () => {
    expect(layout.morningRoutes).toHaveLength(3);
    expect(layout.eveningRoutes).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const morning = layout.morningRoutes[i]!;
      const evening = layout.eveningRoutes[i]!;
      expect(morning.length).toBeGreaterThan(2);
      expect(evening.length).toBeGreaterThan(2);
      expect(sampleRoute(morning, 0).x).toBeCloseTo(layout.morningStarts[i]!.pos[0], 3);
      expect(sampleRoute(morning, 1).x).toBeCloseTo(layout.tower.x + Math.cos(layout.tower.yaw) * [-1.6, 0, 1.6][i]!, 3);
      for (const point of [...morning, ...evening]) {
        expect(inAnyBuilding([point.x, point.z])).toBe(false);
        expect(carClearance([point.x, point.z])).toBeGreaterThanOrEqual(VEHICLE_CLEARANCE);
      }
    }
  });

  it('sidewalkRoute 把中线挪到一侧且不动首尾', () => {
    const route = [{ x: spawn[0], z: spawn[2] }, { x: spawn[0] + 20, z: spawn[2] + 20 }, { x: spawn[0] + 40, z: spawn[2] }];
    const shifted = sidewalkRoute(route, roads, buildings, cars);
    expect(shifted[0]).toEqual(route[0]);
    expect(shifted[2]).toEqual(route[2]);
    expect(shifted[1]).not.toEqual(route[1]);
  });
});

describe('四个时段的状态（T-067）', () => {
  it('上午沿路线走，到门口后隐藏；中午/傍晚/夜里位置对得上', () => {
    const start = scheduleAt(layout, 'morning', 0);
    expect(start.map(state => state.visible)).toEqual([true, true, true]);
    expect(start[0]!.line).toBe(SCHEDULE_LINES[0]!.morning[0]);
    const middle = scheduleAt(layout, 'morning', MORNING_WALK_MS / 2);
    expect(middle[0]!.pos[0]).not.toBeCloseTo(start[0]!.pos[0], 1);
    const arrived = scheduleAt(layout, 'morning', MORNING_WALK_MS);
    expect(arrived.every(state => state.visible === false && state.line === null)).toBe(true);

    const noon = scheduleAt(layout, 'noon', 0);
    expect(noon.map(state => state.visible)).toEqual([true, true, true]);
    expect(noon.map(state => state.seatId)).toEqual(layout.lunch.map(spot => spot.seatId));
    expect(noon[1]!.line).toBe(SCHEDULE_LINES[1]!.noon[0]);

    const evening = scheduleAt(layout, 'evening', 0);
    expect(evening.map(state => state.visible)).toEqual([true, true, true]);
    const eveningEnd = scheduleAt(layout, 'evening', EVENING_WALK_MS);
    expect(eveningEnd[0]!.pos[0]).toBeCloseTo(layout.evening[0]!.pos[0], 2);
    expect(eveningEnd[2]!.line).toBe(SCHEDULE_LINES[2]!.evening[1]);

    const night = scheduleAt(layout, 'night', 0);
    expect(night[0]!.visible).toBe(true);
    expect(night[0]!.seatId).toBe(layout.night.seatId);
    expect(night[0]!.line).toBe(SCHEDULE_LINES[0]!.night[0]);
    expect(night.slice(1).every(state => state.visible === false && state.line === null)).toBe(true);
  });

  it('上午离玩家 >90m 时隐藏，回到 90m 内又出现', () => {
    const near = scheduleAt(layout, 'morning', 0, [layout.morningStarts[0]!.pos[0], layout.morningStarts[0]!.pos[2]]);
    expect(near[0]!.visible).toBe(true);
    const far = scheduleAt(layout, 'morning', 0, [layout.morningStarts[0]!.pos[0] + 200, layout.morningStarts[0]!.pos[2]]);
    expect(far[0]!.visible).toBe(false);
  });
});

describe('ScheduleRunner：世界时钟驱动（T-067 接线准备）', () => {
  it('生产座位源（runtime 同 path）建得出日程：3 个午饭点、不抛', () => {
    expect(streetSeats.length).toBeGreaterThanOrEqual(3);
    expect(() => buildSchedule({ spawn, buildings, roads, seats: [...streetSeats, ...bench.seats] })).not.toThrow();
    expect(new Set(layout.lunch.map(spot => spot.seatId)).size).toBe(3);
  });

  it('开局 08:00 从上午起步，阶段内时间用世界秒算', () => {
    const runner = new ScheduleRunner(layout);
    const start = runner.tick(0);
    expect(runner.phase).toBe('morning');
    expect(runner.elapsedMs).toBe(0);
    expect(start.map(state => state.visible)).toEqual([true, true, true]);

    runner.tick(15);
    expect(runner.phase).toBe('morning');
    expect(runner.elapsedMs).toBe(15_000);
    const walked = runner.current[0]!;
    expect(walked.progress).toBeCloseTo(15_000 / MORNING_WALK_MS, 5);
    expect(Math.hypot(walked.pos[0] - start[0]!.pos[0], walked.pos[2] - start[0]!.pos[2])).toBeGreaterThan(1);

    // 走到门口 → 进楼隐藏（30 秒走完，11:00 才切中午）。
    const arrived = runner.tick(30);
    expect(arrived.every(state => state.visible === false)).toBe(true);
  });

  it('自然阶段切换按世界时钟重算阶段内时间（180s → 中午 0ms 起）', () => {
    const runner = new ScheduleRunner(layout);
    runner.tick(0);
    const noon = runner.tick(180);
    expect(runner.phase).toBe('noon');
    expect(runner.elapsedMs).toBe(0);
    expect(noon.map(state => state.seatId)).toEqual(layout.lunch.map(spot => spot.seatId));
    // 中午是 11:00–15:00（240 世界秒）；432s 是 15:00 → 傍晚。
    runner.tick(180 + 60);
    expect(runner.phase).toBe('noon');
    expect(runner.elapsedMs).toBe(60_000);
    runner.tick(180 + 240);
    expect(runner.phase).toBe('evening');
    expect(runner.elapsedMs).toBe(0);
    // 19:00（180+240+240=660s）→ 夜里，只有阿岩坐着。
    const night = runner.tick(660);
    expect(runner.phase).toBe('night');
    expect(night[0]!.visible).toBe(true);
    expect(night.slice(1).every(state => state.visible === false)).toBe(true);
  });

  it('对齐现有游戏时钟：hoursPerSecond=MAINLINE 时与 mainline.hour 同步（16 分钟一天）', () => {
    const runner = new ScheduleRunner(layout, { hoursPerSecond: MAINLINE_HOURS_PER_SECOND });
    // mainline 开局 08:00（game/mainline.ts#MAINLINE_DAY_START_HOUR），24/960 = 0.025 小时/现实秒。
    expect(MAINLINE_HOURS_PER_SECOND).toBeCloseTo(0.025, 9);
    expect(runner.hourAt(0)).toBeCloseTo(8, 9);
    expect(runner.hourAt(120)).toBeCloseTo(11, 9); // 11:00 → 中午
    expect(runner.hourAt(280)).toBeCloseTo(15, 9); // 15:00 → 傍晚
    expect(runner.hourAt(440)).toBeCloseTo(19, 9); // 19:00 → 夜里
    runner.tick(0);
    expect(runner.phase).toBe('morning');
    runner.tick(120);
    expect(runner.phase).toBe('noon');
    runner.tick(280);
    expect(runner.phase).toBe('evening');
    runner.tick(440);
    expect(runner.phase).toBe('night');
    // 阶段内经过时间仍是现实毫秒：走到门口要 30 现实秒，与日长无关。
    const fresh = new ScheduleRunner(layout, { hoursPerSecond: MAINLINE_HOURS_PER_SECOND });
    fresh.tick(0);
    const walked = fresh.tick(MORNING_WALK_MS / 1000 / 2);
    expect(fresh.elapsedMs).toBeCloseTo(MORNING_WALK_MS / 2, 3);
    expect(walked[0]!.progress).toBeCloseTo(0.5, 4);
    expect(fresh.debug(0).hour).toBeCloseTo(8, 9);
  });

  it('setPhase 覆盖阶段但不改 worldPhase；clearPhase 回到自然时钟', () => {
    const runner = new ScheduleRunner(layout);
    runner.tick(0);
    expect(runner.setPhase('night', 0)).toBe(true);
    const forced = runner.debug(0);
    expect(forced.phase).toBe('night');
    expect(forced.worldPhase).toBe('morning');
    expect(forced.characters[0]!.visible).toBe(true);
    expect(forced.characters.slice(1).every(c => c.visible === false && c.line === null)).toBe(true);

    expect(runner.setPhase('dusk' as never)).toBe(false);
    runner.clearPhase(180);
    const back = runner.tick(180);
    expect(runner.phase).toBe('noon');
    expect(back.every(state => state.visible === true)).toBe(true);
  });

  it('台词每句只说一次：drainLines 首帧 3 句、同帧重取为空', () => {
    const runner = new ScheduleRunner(layout);
    runner.tick(0);
    const first = runner.drainLines();
    expect(first).toHaveLength(3);
    expect(first[0]!.text).toBe(SCHEDULE_LINES[0]!.morning[0]);
    expect(runner.drainLines()).toEqual([]);
    // 8 秒后换第二句（同一个人下一句不同）。
    runner.tick(8);
    const second = runner.drainLines();
    expect(second).toHaveLength(3);
    expect(second[0]!.text).toBe(SCHEDULE_LINES[0]!.morning[1]);
    // 隐藏的人不排队。
    runner.setPhase('night');
    const nightLines = runner.drainLines();
    expect(nightLines.map(line => line.id)).toEqual([GREETERS[0]!.id]);
  });

  it('isVisible：夜里隐藏的两人不参与交互（E 打招呼不能对着空气）', () => {
    const runner = new ScheduleRunner(layout);
    runner.tick(0);
    expect(runner.isVisible(GREETERS[0]!.id)).toBe(true);
    runner.setPhase('night');
    runner.tick(0);
    expect(runner.isVisible(GREETERS[0]!.id)).toBe(true);
    expect(runner.isVisible(GREETERS[1]!.id)).toBe(false);
    expect(runner.isVisible('nobody')).toBeUndefined();
  });

  it('debug() 是 verify-schedule.py 的字段契约（读的每个键都在）', () => {
    const runner = new ScheduleRunner(layout);
    runner.tick(0);
    const snapshot = runner.debug(0);
    expect(Object.keys(snapshot).sort()).toEqual(['characters', 'elapsedMs', 'hour', 'layout', 'phase', 'worldPhase']);
    const { tower, lunch, evening, night, morningRouteLengths, eveningRouteLengths } = snapshot.layout;
    expect(tower.buildingId).toBe(layout.tower.buildingId);
    expect(typeof tower.x).toBe('number');
    expect(typeof tower.z).toBe('number');
    expect(lunch).toHaveLength(3);
    expect(lunch.every(spot => typeof spot.seatId === 'string' && spot.pos.length === 3)).toBe(true);
    expect(evening).toHaveLength(3);
    expect(typeof night.seatId).toBe('string');
    expect(morningRouteLengths).toHaveLength(3);
    expect(eveningRouteLengths).toHaveLength(3);

    expect(snapshot.characters).toHaveLength(3);
    for (const character of snapshot.characters) {
      expect(Object.keys(character).sort()).toEqual(
        ['id', 'line', 'name', 'phase', 'progress', 'seatId', 'visible', 'x', 'y', 'yaw', 'z'],
      );
      expect(typeof character.visible).toBe('boolean');
      expect(['morning', 'noon', 'evening', 'night']).toContain(character.phase);
      expect(Number.isFinite(character.x) && Number.isFinite(character.z)).toBe(true);
    }
    // 字段必须是 JSON 安全的（Python 侧 getattr/[] 读；undefined 会消失）。
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(PHASES).toEqual(['morning', 'noon', 'evening', 'night']);
  });
});