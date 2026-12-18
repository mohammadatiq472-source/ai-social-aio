import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { INTERACT_PRIORITY } from './points';
import {
  FUTIAN_PHOTO_SPOTS, PHOTO_HIDE_CSS, PHOTO_PROMPT, PHOTO_REACH,
  PhotoSystem, photoPose, setPhotoMode,
} from './photo';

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

describe('拍照点数据（T-073）', () => {
  it('福田 5 个点，id/标题唯一', () => {
    expect(FUTIAN_PHOTO_SPOTS).toHaveLength(5);
    expect(new Set(FUTIAN_PHOTO_SPOTS.map(spot => spot.id)).size).toBe(5);
    expect(new Set(FUTIAN_PHOTO_SPOTS.map(spot => spot.title)).size).toBe(5);
  });

  it('站位在场景内、楼外、不在车道上', () => {
    const [xmin, zmin, xmax, zmax] = city.bounds;
    for (const spot of FUTIAN_PHOTO_SPOTS) {
      const [x, , z] = spot.marker;
      expect(x).toBeGreaterThan(xmin);
      expect(x).toBeLessThan(xmax);
      expect(z).toBeGreaterThan(zmin);
      expect(z).toBeLessThan(zmax);
      for (const building of city.buildings) {
        expect(inside([x, z], building.rings[0]!), spot.id).toBe(false);
      }
      for (const road of city.roads) {
        for (let i = 1; i < road.points.length; i++) {
          expect(distanceToSegment([x, z], road.points[i - 1]!, road.points[i]!), spot.id)
            .toBeGreaterThan(road.width / 2 + 0.3);
        }
      }
    }
  });

  it('机位姿态由机位→目标现算：仰拍向上、天桥向下', () => {
    for (const spot of FUTIAN_PHOTO_SPOTS) {
      const pose = photoPose(spot);
      expect(Number.isFinite(pose.yaw)).toBe(true);
      expect(Number.isFinite(pose.pitch)).toBe(true);
      expect(pose.fov).toBe(spot.fov);
    }
    const up = photoPose(FUTIAN_PHOTO_SPOTS.find(spot => spot.id === 'photo/pafc-up')!);
    const down = photoPose(FUTIAN_PHOTO_SPOTS.find(spot => spot.id === 'photo/cbd-bridge')!);
    expect(up.pitch).toBeGreaterThan(0.2);
    expect(down.pitch).toBeLessThan(0);
  });

  it('隐藏 HUD 的 CSS 只用变量，不写颜色字面量', () => {
    expect(PHOTO_HIDE_CSS).toContain('#aio-prompt');
    expect(PHOTO_HIDE_CSS).toContain('var(--hud-dur-mid)');
    expect(PHOTO_HIDE_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });

  it('setPhotoMode 切换根节点属性并注入一次样式', () => {
    const style = { id: '', textContent: '' } as HTMLStyleElement;
    let existing: HTMLStyleElement | null = null;
    const doc = {
      head: { append: vi.fn(() => { existing = style; }) },
      documentElement: { dataset: {} as Record<string, string> },
      getElementById: vi.fn(() => existing),
      createElement: vi.fn(() => style),
    } as unknown as Document;
    setPhotoMode(doc, true);
    expect(doc.documentElement.dataset['photo']).toBe('true');
    expect(doc.head.append).toHaveBeenCalledTimes(1);
    setPhotoMode(doc, false);
    expect(doc.documentElement.dataset['photo']).toBe('false');
    expect(doc.head.append).toHaveBeenCalledTimes(1);
  });
});

describe('拍照点互动（T-073）', () => {
  const spot = FUTIAN_PHOTO_SPOTS[0]!;
  const player: [number, number, number] = [spot.marker[0] + 0.6, 1.7, spot.marker[2]];

  it('2m 内出现「拍照」，优先级低于打招呼/坐下/上车', () => {
    const system = new PhotoSystem();
    const selected = system.nearest(player)!;
    expect(selected.prompt).toBe(PHOTO_PROMPT);
    expect(selected.radius).toBe(PHOTO_REACH);
    expect(selected.priority).toBe(INTERACT_PRIORITY.other);
    expect(selected.priority).toBeLessThan(INTERACT_PRIORITY.greet);
    expect(system.nearest([spot.marker[0] + 2.1, 1.7, spot.marker[2]])).toBeNull();
  });

  it('onUse 把机位交给进入回调', () => {
    const show = vi.fn();
    const system = new PhotoSystem(FUTIAN_PHOTO_SPOTS, show);
    const selected = system.nearest(player)!;
    selected.onUse({ point: selected, pos: player, source: 'keyboard', now: 1 });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]![0].id).toBe(spot.id);
  });
});