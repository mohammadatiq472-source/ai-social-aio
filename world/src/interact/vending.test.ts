import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { INTERACT_PRIORITY } from './points';
import {
  FUTIAN_VENDING_SITES, VENDING_LINE, VENDING_MAX_RECORDS, VENDING_PRICE,
  VENDING_PROMPT, VENDING_REACH, VendingSystem, buildVendingVisual,
} from './vending';

const SPAWN: [number, number, number] = [-314.77, 0.12, 372.08];
const HOST_IDS = ['globfp:2265:92252:0', 'globfp:2265:92589:0', 'globfp:2265:91944:0'];

function distanceToSegment(point: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz));
}

function inside(point: [number, number], ring: [number, number][]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

const data = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as {
  roads: { width: number; points: [number, number][] }[];
  buildings: { id: string; name?: string; rings: [number, number][][] }[];
};

describe('售货机点位（T-071）', () => {
  it('福田出生点 300m 内 3 台，贴着三栋塔楼首层', () => {
    expect(FUTIAN_VENDING_SITES).toHaveLength(3);
    for (const site of FUTIAN_VENDING_SITES) {
      expect(Math.hypot(site.pos[0] - SPAWN[0], site.pos[2] - SPAWN[2])).toBeLessThanOrEqual(300);
      const host = data.buildings.find(building => building.id === HOST_IDS[FUTIAN_VENDING_SITES.indexOf(site)])!;
      const ring = host.rings[0]!;
      expect(site.host).toBe(host.name);
      const edge = Math.min(...ring.map((point, i) =>
        distanceToSegment([site.pos[0], site.pos[2]], point, ring[(i + 1) % ring.length]!)));
      expect(edge).toBeLessThanOrEqual(1.5);
      expect(inside([site.pos[0], site.pos[2]], ring)).toBe(false);
    }
  });

  it('不压车道：离每条道路中心都大于半宽 + 0.3m', () => {
    for (const site of FUTIAN_VENDING_SITES) {
      for (const road of data.roads) {
        for (let i = 1; i < road.points.length; i++) {
          const distance = distanceToSegment([site.pos[0], site.pos[2]], road.points[i - 1]!, road.points[i]!);
          expect(distance).toBeGreaterThan(road.width / 2 + 0.3);
        }
      }
    }
  });

  it('提示优先级低于座位/上车，只高于普通其它点', () => {
    expect(INTERACT_PRIORITY.other).toBeLessThan(INTERACT_PRIORITY.greet);
    expect(INTERACT_PRIORITY.greet).toBeLessThan(INTERACT_PRIORITY.seat);
    expect(INTERACT_PRIORITY.seat).toBeLessThan(INTERACT_PRIORITY.vehicle);
  });
});

describe('购买流程（T-071）', () => {
  const site = FUTIAN_VENDING_SITES[0]!;
  const player: [number, number, number] = [site.pos[0] + 0.8, 1.7, site.pos[2]];
  const context = (pos = player) => ({ point: null as never, pos, source: 'keyboard' as const, now: 1234 });

  it('3m 内出现「买水」，radius 1.8m', () => {
    const system = new VendingSystem();
    expect(system.size).toBe(3);
    const selected = system.nearest(player)!;
    expect(selected).not.toBeNull();
    expect(selected.prompt).toBe(VENDING_PROMPT);
    expect(selected.priority).toBe(INTERACT_PRIORITY.other);
    expect(selected.radius).toBe(VENDING_REACH);
    expect(system.nearest([site.pos[0] + 2, 1.7, site.pos[2]])).toBeNull();
  });

  it('按 E 返回「买了一瓶水」，流水与回调各记一条', () => {
    const onBought = vi.fn();
    const system = new VendingSystem(FUTIAN_VENDING_SITES, onBought);
    const buy = system.buy(site.id, context())!;
    expect(buy.line).toBe(VENDING_LINE);
    expect(buy.price).toBe(VENDING_PRICE);
    expect(system.records).toHaveLength(1);
    expect(system.records[0]!.machineId).toBe(site.id);
    expect(onBought).toHaveBeenCalledWith(buy);
  });

  it('走 T-070 注册表 onUse 与直接 buy 等价', () => {
    const onBought = vi.fn();
    const system = new VendingSystem(FUTIAN_VENDING_SITES, onBought);
    const selected = system.nearest(player)!;
    selected.onUse({ point: selected, pos: player, source: 'keyboard', now: 99 });
    expect(system.records).toHaveLength(1);
    expect(system.records[0]!.at).toBe(99);
    expect(onBought).toHaveBeenCalledTimes(1);
  });

  it('超出触发半径直接买失败，不记流水', () => {
    const system = new VendingSystem();
    expect(system.buy(site.id, context([site.pos[0] + 3, 1.7, site.pos[2]]))).toBeNull();
    expect(system.records).toHaveLength(0);
  });

  it('流水只保留最近 20 条', () => {
    const system = new VendingSystem();
    for (let i = 0; i < VENDING_MAX_RECORDS + 5; i++) system.buy(site.id, context());
    expect(system.records).toHaveLength(VENDING_MAX_RECORDS);
    expect(system.records[0]!.at).toBe(1234);
  });
});

describe('售货机体块（T-071）', () => {
  it('3 台合成 1 个 mesh、顶点色、三角预算 <300', () => {
    const visual = buildVendingVisual();
    expect(visual.group.name).toBe('vending');
    expect(visual.group.children).toHaveLength(1);
    const mesh = visual.group.children[0] as import('three').Mesh;
    expect(mesh.name).toBe('vending-machines');
    const material = mesh.material as import('three').MeshStandardMaterial;
    expect(material.vertexColors).toBe(true);
    expect(mesh.geometry.getAttribute('color')).toBeDefined();
    expect(visual.triangles).toBeGreaterThan(0);
    expect(visual.triangles).toBeLessThan(300);
    visual.dispose();
  });
});