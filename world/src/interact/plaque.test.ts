import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { INTERACT_PRIORITY } from './points';
import { PLAQUE_PROMPT, PLAQUE_REACH, PlaqueSystem, buildPlaqueVisual, parsePlaques } from './plaque';

const raw = JSON.parse(readFileSync(new URL('../../assets/city/plaques/futian.json', import.meta.url), 'utf8')) as {
  version: number; scene: string; plaques: unknown[];
};
const plaques = parsePlaques(raw);
const city = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as {
  bounds: [number, number, number, number];
  buildings: { id: string; name?: string; rings: [number, number][][] }[];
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

describe('介绍牌数据（T-072）', () => {
  it('福田 10 块，scene 与 id 唯一', () => {
    expect(raw.scene).toBe('futian');
    expect(plaques).toHaveLength(10);
    expect(new Set(plaques.map(plaque => plaque.id)).size).toBe(10);
  });

  it('每块都在对应地标 30m 内、楼外，且不压车道', () => {
    const [xmin, zmin, xmax, zmax] = city.bounds;
    for (const plaque of plaques) {
      const building = city.buildings.find(item => item.id === plaque.landmarkId);
      expect(building, plaque.id).toBeDefined();
      const ring = building!.rings[0]!;
      const edge = Math.min(...ring.map((point, i) =>
        distanceToSegment([plaque.pos[0], plaque.pos[2]], point, ring[(i + 1) % ring.length]!)));
      expect(edge, plaque.id).toBeLessThanOrEqual(30);
      expect(inside([plaque.pos[0], plaque.pos[2]], ring), plaque.id).toBe(false);
      expect(plaque.pos[0]).toBeGreaterThan(xmin);
      expect(plaque.pos[0]).toBeLessThan(xmax);
      expect(plaque.pos[2]).toBeGreaterThan(zmin);
      expect(plaque.pos[2]).toBeLessThan(zmax);
      for (const road of city.roads) {
        for (let i = 1; i < road.points.length; i++) {
          const distance = distanceToSegment([plaque.pos[0], plaque.pos[2]], road.points[i - 1]!, road.points[i]!);
          expect(distance, `${plaque.id} @ ${road.width}m`).toBeGreaterThan(road.width / 2 + 0.3);
        }
      }
    }
  });

  it('文案 2–3 句、标题与正文非空', () => {
    for (const plaque of plaques) {
      expect(plaque.title.length).toBeGreaterThan(1);
      const sentences = plaque.text.split('。').map(part => part.trim()).filter(Boolean);
      expect(sentences.length, plaque.id).toBeGreaterThanOrEqual(2);
      expect(sentences.length, plaque.id).toBeLessThanOrEqual(3);
    }
  });

  it('坏 payload 与重复 id 被拒绝', () => {
    expect(() => parsePlaques({ version: 2, scene: 'futian', plaques: [] })).toThrow();
    expect(() => parsePlaques({ version: 1, scene: 'futian', plaques: [plaques[0], plaques[0]] })).toThrow();
  });
});

describe('介绍牌互动（T-072）', () => {
  const plaque = plaques[0]!;
  const player: [number, number, number] = [plaque.pos[0] + 1, 1.7, plaque.pos[2]];

  it('3m 提示「看介绍」，优先级低于打招呼/坐下/上车', () => {
    const system = new PlaqueSystem(plaques);
    const selected = system.nearest(player)!;
    expect(selected).not.toBeNull();
    expect(selected.prompt).toBe(PLAQUE_PROMPT);
    expect(selected.radius).toBe(PLAQUE_REACH);
    expect(selected.priority).toBe(INTERACT_PRIORITY.other);
    expect(selected.priority).toBeLessThan(INTERACT_PRIORITY.greet);
    expect(system.nearest([plaque.pos[0] + 3.1, 1.7, plaque.pos[2]])).toBeNull();
  });

  it('按 E/onUse 把 plaque 交给信息卡回调', () => {
    const show = vi.fn();
    const system = new PlaqueSystem(plaques, show);
    const selected = system.nearest(player)!;
    selected.onUse({ point: selected, pos: player, source: 'keyboard', now: 1 });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]![0].id).toBe(plaque.id);
    expect(show.mock.calls[0]![0].text).toBe(plaque.text);
  });

  it('10 块牌子合成 1 个 mesh，三角预算 <300', () => {
    const visual = buildPlaqueVisual(plaques);
    expect(visual.group.name).toBe('plaques');
    expect(visual.group.children).toHaveLength(1);
    const mesh = visual.group.children[0] as import('three').Mesh;
    expect(mesh.name).toBe('plaque-boards');
    expect((mesh.material as import('three').MeshStandardMaterial).vertexColors).toBe(true);
    expect(visual.triangles).toBeGreaterThan(0);
    expect(visual.triangles).toBeLessThan(300);
    visual.dispose();
  });
});