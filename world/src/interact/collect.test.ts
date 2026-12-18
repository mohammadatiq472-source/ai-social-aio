import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { INTERACT_PRIORITY } from './points';
import {
  COLLECT_PROMPT, COLLECT_REACH, COLLECT_STORAGE_KEY, CollectSystem,
  buildCollectVisual, loadCollected, parseCards, saveCollected, type StorageLike,
} from './collect';

const raw = JSON.parse(readFileSync(new URL('../../assets/city/collect/futian.json', import.meta.url), 'utf8')) as {
  version: number; scene: string; cards: unknown[];
};
const cards = parseCards(raw);
const city = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as {
  bounds: [number, number, number, number];
  buildings: { rings: [number, number][][] }[];
  roads: { width: number; points: [number, number][] }[];
};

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

function memoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => { map.set(key, value); } };
}

describe('收集卡数据（T-074）', () => {
  it('福田 10 张、id 唯一、文案 2–3 句', () => {
    expect(raw.scene).toBe('futian');
    expect(cards).toHaveLength(10);
    expect(new Set(cards.map(card => card.id)).size).toBe(10);
    for (const card of cards) {
      expect(card.title.length).toBeGreaterThan(1);
      const sentences = card.text.split('。').map(part => part.trim()).filter(Boolean);
      expect(sentences.length, card.id).toBeGreaterThanOrEqual(2);
      expect(sentences.length, card.id).toBeLessThanOrEqual(3);
    }
  });

  it('10 张不重叠、在场景内、楼外、不在车道上', () => {
    const [xmin, zmin, xmax, zmax] = city.bounds;
    for (const card of cards) {
      const [x, , z] = card.pos;
      expect(x).toBeGreaterThan(xmin);
      expect(x).toBeLessThan(xmax);
      expect(z).toBeGreaterThan(zmin);
      expect(z).toBeLessThan(zmax);
      for (const building of city.buildings) {
        expect(inside([x, z], building.rings[0]!), card.id).toBe(false);
      }
      for (const road of city.roads) {
        for (let i = 1; i < road.points.length; i++) {
          expect(distanceToSegment([x, z], road.points[i - 1]!, road.points[i]!), card.id)
            .toBeGreaterThan(road.width / 2 + 0.3);
        }
      }
    }
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        expect(Math.hypot(cards[i]!.pos[0] - cards[j]!.pos[0], cards[i]!.pos[2] - cards[j]!.pos[2]))
          .toBeGreaterThan(8);
      }
    }
  });

  it('坏 payload、重复 id 被拒绝；坏存储按空进度', () => {
    expect(() => parseCards({ version: 2, scene: 'futian', cards: [] })).toThrow();
    expect(() => parseCards({ version: 1, scene: 'futian', cards: [cards[0], cards[0]] })).toThrow();
    const storage = memoryStorage();
    storage.setItem(COLLECT_STORAGE_KEY, '{bad json');
    expect(loadCollected(storage).size).toBe(0);
  });
});

describe('收集进度（T-074）', () => {
  const card = cards[0]!;
  const player: [number, number, number] = [card.pos[0] + 0.7, 1.7, card.pos[2]];
  const context = (pos = player) => ({ point: null as never, pos, source: 'keyboard' as const, now: 1 });

  it('2.2m 提示「收集」，优先级低于打招呼/坐下/上车', () => {
    const system = new CollectSystem(cards, memoryStorage());
    const selected = system.nearest(player)!;
    expect(selected.prompt).toBe(COLLECT_PROMPT);
    expect(selected.radius).toBe(COLLECT_REACH);
    expect(selected.priority).toBe(INTERACT_PRIORITY.other);
    expect(selected.priority).toBeLessThan(INTERACT_PRIORITY.greet);
    expect(system.nearest([card.pos[0] + 2.3, 1.7, card.pos[2]])).toBeNull();
  });

  it('按 E 收集 +1、写 localStorage，刷新后仍在且不再出现', () => {
    const storage = memoryStorage();
    const onCollected = vi.fn();
    const system = new CollectSystem(cards, storage, onCollected);
    const selected = system.nearest(player)!;
    selected.onUse({ point: selected, pos: player, source: 'keyboard', now: 1 });
    expect(system.count).toBe(1);
    expect(system.has(card.id)).toBe(true);
    expect(system.nearest(player)).toBeNull();
    expect(onCollected).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.getItem(COLLECT_STORAGE_KEY)!)).toEqual([card.id]);

    const reloaded = new CollectSystem(cards, storage);
    expect(reloaded.count).toBe(1);
    expect(reloaded.has(card.id)).toBe(true);
    expect(reloaded.remaining()).toHaveLength(9);
    expect(reloaded.nearest(player)).toBeNull();
  });

  it('超出 2.2m 不收集；重复收集返回 null', () => {
    const system = new CollectSystem(cards, memoryStorage());
    expect(system.collect(card.id, context([card.pos[0] + 3, 1.7, card.pos[2]]))).toBeNull();
    expect(system.collect(card.id, context())).not.toBeNull();
    expect(system.collect(card.id, context())).toBeNull();
    expect(system.count).toBe(1);
  });

  it('purge 已经收集的 id 再存盘', () => {
    const storage = memoryStorage();
    saveCollected(storage, new Set([cards[1]!.id, cards[0]!.id]));
    expect(loadCollected(storage)).toEqual(new Set([cards[0]!.id, cards[1]!.id]));
  });
});

describe('收集体块（T-074）', () => {
  it('10 张合并 1 个 mesh、材质自发光、三角 <300', () => {
    const visual = buildCollectVisual(cards);
    expect(visual.group.name).toBe('collectibles');
    expect(visual.group.children).toHaveLength(1);
    const mesh = visual.group.children[0] as import('three').Mesh;
    expect(mesh.name).toBe('collect-cards');
    const material = mesh.material as import('three').MeshStandardMaterial;
    expect(material.vertexColors).toBe(true);
    expect(material.emissiveIntensity).toBeGreaterThan(0);
    expect(visual.triangles).toBeGreaterThan(0);
    expect(visual.triangles).toBeLessThan(300);
    visual.dispose();
  });
});