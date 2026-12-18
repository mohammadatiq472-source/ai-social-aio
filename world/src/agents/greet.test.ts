import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CityRoad } from '../city/data';
import { greetBench } from './greet-bench';
import {
  GREETERS, GREET_REACH, GreetSystem, LEAVE_RESET, MUTUAL_COOLDOWN_MS,
  SIT_CHAT_DELAY_MS, SIT_CHAT_GAP_MS, greetLayout, yawFromQuat,
} from './greet';

const spawn: [number, number, number] = [0, 0.12, 0];
const seats = [
  { id: 'seat-far', pos: [900, 0.12, -200] as [number, number, number], rot: 1.1 },
  { id: 'seat-near', pos: [-30, 0.12, 40] as [number, number, number], rot: 0.4 },
  { id: 'seat-mid', pos: [-200, 0.12, 500] as [number, number, number], rot: 2.0 },
];
const roads: CityRoad[] = [
  { id: 'road-east', width: 14, walkway: false, points: [[100, -100], [100, 100]] },
];
const paving: [number, number][][][] = [[[[-50, -50], [50, -50], [50, 50], [-50, 50]]]];
const bench = greetBench(spawn, roads, paving)!;
const layoutResult = greetLayout(spawn, seats, bench.seats);
const layout = layoutResult.items;

function positionsOf(items: typeof layout) {
  return new Map(items.map(item => [item.def.id, [item.base[0], item.base[2]] as [number, number]]));
}

function distanceFromSpawn(point: readonly [number, number, number]) {
  return Math.hypot(point[0] - spawn[0], point[2] - spawn[2]);
}

function distanceToSegment(point: readonly [number, number], a: readonly [number, number], b: readonly [number, number]) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz));
}

describe('出生点专用长椅（T-046）', () => {
  it('放在出生点 15–25m 的铺装面上，不在车道上', () => {
    expect(bench).not.toBeNull();
    expect(distanceFromSpawn([bench.placement.x, spawn[1], bench.placement.z])).toBeGreaterThanOrEqual(15);
    expect(distanceFromSpawn([bench.placement.x, spawn[1], bench.placement.z])).toBeLessThanOrEqual(25);
    expect(bench.placement.x).toBeCloseTo(20, 9);
    expect(bench.placement.z).toBeCloseTo(0, 9);
  });

  it('复用 T-043 几何换算，生成两个独立座位', () => {
    expect(bench.seats).toHaveLength(2);
    expect(new Set(bench.seats.map(seat => seat.id)).size).toBe(2);
    expect(bench.seats.map(seat => seat.id)).toEqual(['greet-bench-l', 'greet-bench-r']);
    expect(bench.seats.every(seat => seat.pos[1] === spawn[1])).toBe(true);
    expect(bench.seats[0]!.rot).toBe(bench.placement.yaw);
    expect(bench.seats[1]!.rot).toBe(bench.placement.yaw);
  });

  it('真实福田：出生点 15–25m 内能放下且不压路', () => {
    const data = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as {
      spawn: [number, number, number]; roads: CityRoad[]; street: { paving: [number, number][][][] };
      buildings: { rings: [number, number][][] }[];
    };
    const plan = greetBench(data.spawn, data.roads, data.street.paving, data.buildings.map(building => building.rings));
    expect(plan).not.toBeNull();
    const radius = Math.hypot(plan!.placement.x - data.spawn[0], plan!.placement.z - data.spawn[2]);
    expect(radius).toBeGreaterThanOrEqual(15);
    expect(radius).toBeLessThanOrEqual(25);
    expect(plan!.seats).toHaveLength(2);
  });
});

describe('三个人物的布局（T-046）', () => {
  it('三人齐全、模式为 坐/站/巡逻', () => {
    expect(layout.map(item => item.def.id)).toEqual(['greet-ayan', 'greet-xiaoman', 'greet-linche']);
    expect(layout.map(item => item.def.mode)).toEqual(['sit', 'stand', 'patrol']);
  });

  it('坐者使用专用长椅座位，额外座位清单原样输出', () => {
    const ayan = layout.find(item => item.def.id === 'greet-ayan')!;
    expect(ayan.seatId).toBe('greet-bench-l');
    expect(ayan.base).toEqual(bench.seats[0]!.pos);
    expect(layoutResult.extraSeats).toEqual(bench.seats);
  });

  it('坐者固定使用左侧座位，右侧留给玩家', () => {
    const left = { id: 'greet-bench-l', pos: [25, 0.12, 0] as [number, number, number], rot: 0 };
    const right = { id: 'greet-bench-r', pos: [15, 0.12, 0] as [number, number, number], rot: 0 };
    const result = greetLayout(spawn, seats, [left, right]);
    expect(result.items.find(item => item.def.mode === 'sit')?.seatId).toBe('greet-bench-l');
  });

  it('三人都在出生点 15–30m 内', () => {
    for (const item of layout) {
      expect(distanceFromSpawn(item.base)).toBeGreaterThanOrEqual(15);
      expect(distanceFromSpawn(item.base)).toBeLessThanOrEqual(30);
    }
  });

  it('巡逻路线全部在 20–40m，并经过坐者与小满 3m 内', () => {
    const linche = layout.find(item => item.def.mode === 'patrol')!;
    const ayan = layout.find(item => item.def.mode === 'sit')!;
    const xiaoman = layout.find(item => item.def.mode === 'stand')!;
    const radii = linche.patrol.map(distanceFromSpawn);
    expect(Math.min(...radii)).toBeGreaterThanOrEqual(20);
    expect(Math.max(...radii)).toBeLessThanOrEqual(40);
    for (const target of [ayan, xiaoman]) {
      const nearest = Math.min(...linche.patrol.map(point =>
        Math.hypot(point[0] - target.base[0], point[2] - target.base[2])));
      expect(nearest).toBeLessThanOrEqual(3);
    }
  });

  it('三人站位与巡逻路线离三辆车至少 6m', () => {
    const vehicles: [number, number][] = [[2.6, 1.2], [7.5, 3.5], [-5.5, 4.5]];
    for (const item of layout) {
      const route = item.def.mode === 'patrol' ? [...item.patrol, item.patrol[0]!] : [item.base];
      for (const vehicle of vehicles) {
        const nearest = Math.min(...route.flatMap((point, index) => {
          const a: [number, number] = [point[0], point[2]];
          if (index === 0) return [distanceToSegment(vehicle, a, a)];
          const previous = route[index - 1]!;
          const b: [number, number] = [previous[0], previous[2]];
          return [distanceToSegment(vehicle, a, b)];
        }));
        expect(nearest).toBeGreaterThanOrEqual(6);
      }
    }
  });

  it('台词：每人 3 句、不重复、都是非空中文短句', () => {
    for (const greeter of GREETERS) {
      expect(greeter.lines).toHaveLength(3);
      expect(new Set(greeter.lines).size).toBe(3);
      for (const line of greeter.lines) {
        expect(line.length).toBeGreaterThan(4);
        expect(line.length).toBeLessThanOrEqual(28);
      }
    }
  });
});

describe('打招呼交互（T-046）', () => {
  const positions = positionsOf(layout);
  const ayanPos = positions.get('greet-ayan')!;

  it('3m 内出提示 [E] 打招呼，3m 外没有', () => {
    const system = new GreetSystem(layout);
    const near = system.tick([ayanPos[0] + 1, ayanPos[1]], positions, 0);
    expect(near.prompt).toEqual({ source: 'greet', key: 'E', text: '打招呼', priority: 15 });
    expect(near.target).toBe('greet-ayan');
    expect(near.prompt!.priority).toBeLessThan(20);
    const far = system.tick([ayanPos[0] + GREET_REACH + 1, ayanPos[1]], positions, 0);
    expect(far.prompt).toBeNull();
    expect(far.target).toBeNull();
  });

  it('按 E 三句轮换，第四句回到第一句；角色转向玩家', () => {
    const system = new GreetSystem(layout);
    const player: [number, number] = [ayanPos[0] + 2, ayanPos[1]];
    const first = system.greet('greet-ayan', player, ayanPos)!;
    const second = system.greet('greet-ayan', player, ayanPos)!;
    const third = system.greet('greet-ayan', player, ayanPos)!;
    const fourth = system.greet('greet-ayan', player, ayanPos)!;
    expect(first.text).toBe(GREETERS[0]!.lines[0]);
    expect(second.text).toBe(GREETERS[0]!.lines[1]);
    expect(third.text).toBe(GREETERS[0]!.lines[2]);
    expect(fourth.text).toBe(GREETERS[0]!.lines[0]);
    expect(first.yaw).toBeCloseTo(Math.PI / 2, 6);
  });

  it('超过 3m 直接 greet 返回 null，且不消耗台词', () => {
    const system = new GreetSystem(layout);
    const result = system.greet('greet-ayan', [ayanPos[0] + GREET_REACH + 0.01, ayanPos[1]], ayanPos);
    expect(result).toBeNull();
    expect(system.debug().characters.find(character => character.id === 'greet-ayan')!.lineIndex).toBe(0);
    expect(system.debug().lastLine).toBeNull();
  });

  it('走开 6m 后复位：下次从第一句开始', () => {
    const system = new GreetSystem(layout);
    const player: [number, number] = [ayanPos[0] + 2, ayanPos[1]];
    system.greet('greet-ayan', player, ayanPos);
    system.greet('greet-ayan', player, ayanPos);
    expect(system.debug().characters.find(character => character.id === 'greet-ayan')!.lineIndex).toBe(2);
    system.tick([ayanPos[0] + LEAVE_RESET + 1, ayanPos[1]], positions, 1000);
    expect(system.debug().characters.find(character => character.id === 'greet-ayan')!.lineIndex).toBe(0);
  });

  it('互打招呼：巡逻者靠近另一人 3m 内触发一次，10 分钟内同一对不再触发', () => {
    const system = new GreetSystem(layout);
    const xiaomanPos = positions.get('greet-xiaoman')!;
    const moved = new Map(positions);
    moved.set('greet-linche', [xiaomanPos[0] + 1, xiaomanPos[1] + 1]);
    const first = system.tick([9999, 9999], moved, 0);
    const mutual = first.events.filter(event => event.kind === 'mutual');
    expect(mutual).toHaveLength(1);
    expect(mutual[0]!.id).toBe('greet-linche');
    expect(mutual[0]!.text).toBe(GREETERS[2]!.reply);
    const again = system.tick([9999, 9999], moved, 60_000);
    expect(again.events.filter(event => event.kind === 'mutual')).toHaveLength(0);
    const later = system.tick([9999, 9999], moved, MUTUAL_COOLDOWN_MS + 1);
    expect(later.events.filter(event => event.kind === 'mutual')).toHaveLength(1);
  });

  it('互打招呼不打扰玩家提示：玩家在别人旁边时 target 仍是那个人', () => {
    const system = new GreetSystem(layout);
    const xiaomanPos = positions.get('greet-xiaoman')!;
    const moved = new Map(positions);
    moved.set('greet-linche', [xiaomanPos[0] + 1, xiaomanPos[1] + 1]);
    const result = system.tick([xiaomanPos[0] + 1, xiaomanPos[1]], moved, 0);
    expect(result.target).toBe('greet-xiaoman');
    expect(result.prompt).not.toBeNull();
  });
});

describe('同坐长椅聊天（T-078）', () => {
  const chatPositions = positionsOf(layout);
  const rightSeat = bench.seats[1]!;
  const seatedPlayer: [number, number] = [rightSeat.pos[0], rightSeat.pos[2]];
  const ayanPos = chatPositions.get('greet-ayan')!;

  it('阿岩有 2 轮、每轮 2 个 1/2 选项、文案非空', () => {
    const ayan = GREETERS.find(greeter => greeter.id === 'greet-ayan')!;
    expect(ayan.benchChat).toHaveLength(2);
    for (const round of ayan.benchChat!) {
      expect(round.opener.length).toBeGreaterThan(4);
      expect(round.opener.length).toBeLessThanOrEqual(28);
      expect(round.options.map(option => option.key)).toEqual(['1', '2']);
      for (const option of round.options) {
        expect(option.text.length).toBeGreaterThan(1);
        expect(option.text.length).toBeLessThanOrEqual(20);
        expect(option.reply.length).toBeGreaterThan(4);
        expect(option.reply.length).toBeLessThanOrEqual(28);
      }
    }
    expect(GREETERS.filter(greeter => greeter.benchChat).map(greeter => greeter.id)).toEqual(['greet-ayan']);
  });

  it('坐下 600ms 后开口，两轮按 1/2 选择后角色各接一句', () => {
    const system = new GreetSystem(layout);
    const waiting = system.tickSitChat(seatedPlayer, chatPositions, 0, true);
    expect(waiting.phase).toBe('waiting');
    expect(waiting.line).toBeNull();
    expect(system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS - 1, true).line).toBeNull();

    const first = system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS, true);
    expect(first.phase).toBe('choosing');
    expect(first.round).toBe(0);
    expect(first.line?.id).toBe('greet-ayan');
    expect(first.line?.name).toBe('阿岩');
    expect(first.line?.text).toBe(GREETERS[0]!.benchChat![0]!.opener);
    expect(first.choices.map(choice => choice.key)).toEqual(['1', '2']);
    // 同一句只在进入时返回一次，下一帧不能重播
    expect(system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS + 16, true).line).toBeNull();

    const chosen1 = system.chooseSitChat('1', SIT_CHAT_DELAY_MS + 100)!;
    expect(chosen1.text).toBe(GREETERS[0]!.benchChat![0]!.options[0].reply);
    expect(chosen1.done).toBe(false);
    expect(chosen1.round).toBe(0);
    const between = system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS + 300, true);
    expect(between.phase).toBe('between');
    expect(between.choices).toEqual([]);

    const nextAt = SIT_CHAT_DELAY_MS + 100 + SIT_CHAT_GAP_MS;
    const second = system.tickSitChat(seatedPlayer, chatPositions, nextAt, true);
    expect(second.phase).toBe('choosing');
    expect(second.round).toBe(1);
    expect(second.line?.text).toBe(GREETERS[0]!.benchChat![1]!.opener);
    const chosen2 = system.chooseSitChat('2', nextAt + 100)!;
    expect(chosen2.text).toBe(GREETERS[0]!.benchChat![1]!.options[1].reply);
    expect(chosen2.done).toBe(true);
    const done = system.tickSitChat(seatedPlayer, chatPositions, nextAt + 500, true);
    expect(done.phase).toBe('done');
    expect(done.choices).toEqual([]);
  });

  it('不在选择阶段按 1/2 无效；坐得离坐者超过 1.6m 不触发', () => {
    const system = new GreetSystem(layout);
    expect(system.chooseSitChat('1', 0)).toBeNull();
    const far = system.tickSitChat([29400, 1200], chatPositions, 1000, true);
    expect(far.phase).toBe('idle');
    expect(far.line).toBeNull();
    expect(system.sitChatDebug().phase).toBe('idle');
  });

  it('起身后复位：再次坐下从第一轮重新开始', () => {
    const system = new GreetSystem(layout);
    system.tickSitChat(seatedPlayer, chatPositions, 0, true);
    system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS, true);
    system.chooseSitChat('1', SIT_CHAT_DELAY_MS + 10);
    expect(system.sitChatDebug().phase).toBe('between');
    const stood = system.tickSitChat([9999, 9999], chatPositions, SIT_CHAT_DELAY_MS + 20, false);
    expect(stood.phase).toBe('idle');
    expect(system.sitChatDebug().round).toBe(0);
    const again = system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS + 30, true);
    expect(again.phase).toBe('waiting');
    const opener = system.tickSitChat(seatedPlayer, chatPositions, SIT_CHAT_DELAY_MS + 30 + SIT_CHAT_DELAY_MS, true);
    expect(opener.line?.text).toBe(GREETERS[0]!.benchChat![0]!.opener);
    expect(ayanPos).toBeDefined();
  });
});

describe('yawFromQuat（接线读朝向）', () => {
  it('yaw=0 → identity；yaw=π/2 → 面向 +X；与 atan2(fx,fz) 一致', () => {
    expect(yawFromQuat([0, 0, 0, 1])).toBeCloseTo(0, 9);
    const half = Math.PI / 4;
    expect(yawFromQuat([0, Math.sin(half), 0, Math.cos(half)])).toBeCloseTo(Math.PI / 2, 6);
  });
});
