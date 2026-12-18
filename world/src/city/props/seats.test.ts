import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { placeStreetProps, type PropPlacement } from './placement';
import { DEFAULT_PAVING_HEIGHT, ENTERABLE_CANDIDATES, SEAT_SPACING, seatsFromBenches } from './seats';

const bench = (x: number, z: number, yaw: number): PropPlacement => ({ kind: 'bench', x, z, yaw, variant: 0 });

/** 点到线段距离（与 placement.ts 同公式，测试里自查用）。 */
function distToSegmentPre(px: number, pz: number, a: number[], b: number[]): number {
  const dx = b[0]! - a[0]!, dz = b[1]! - a[1]!;
  const length2 = dx * dx + dz * dz;
  const t = length2 > 0 ? Math.max(0, Math.min(1, ((px - a[0]!) * dx + (pz - a[1]!) * dz) / length2)) : 0;
  return Math.hypot(px - (a[0]! + dx * t), pz - (a[1]! + dz * t));
}

describe('长椅 → 座位（T-043）', () => {
  it('每张长椅 2 个座位，朝向与长椅一致', () => {
    const seats = seatsFromBenches([bench(10, 20, 0.7), bench(-5, 3, -1.2)]);
    expect(seats).toHaveLength(4);
    expect(seats.map(seat => seat.rot)).toEqual([0.7, 0.7, -1.2, -1.2]);
    // id 唯一
    expect(new Set(seats.map(seat => seat.id)).size).toBe(4);
  });

  it('座位沿椅面长度方向各偏半个间距，且不沿朝向前后偏', () => {
    const yaw = 0.9;
    const [left, right] = seatsFromBenches([bench(100, 50, yaw)]);
    const lx = Math.cos(yaw), lz = -Math.sin(yaw);        // 椅面长度方向
    const fx = Math.sin(yaw), fz = Math.cos(yaw);         // 朝向
    for (const seat of [left!, right!]) {
      const dx = seat.pos[0] - 100, dz = seat.pos[2] - 50;
      // 沿长度方向的投影 = ±0.45
      expect(Math.abs(dx * lx + dz * lz)).toBeCloseTo(SEAT_SPACING / 2, 6);
      // 沿朝向的投影 = 0（不前后错）
      expect(dx * fx + dz * fz).toBeCloseTo(0, 6);
      // 水平距离 = SEAT_SPACING/2
      expect(Math.hypot(dx, dz)).toBeCloseTo(SEAT_SPACING / 2, 6);
    }
    // 两个座位在椅面两侧
    const side = (s: { pos: [number, number, number] }) => Math.sign((s.pos[0] - 100) * lx + (s.pos[2] - 50) * lz);
    expect(side(left!)).toBe(-side(right!));
  });

  it('座位高度 = 铺装面（可覆盖）', () => {
    const seats = seatsFromBenches([bench(0, 0, 0)]);
    expect(seats.every(seat => seat.pos[1] === DEFAULT_PAVING_HEIGHT)).toBe(true);
    expect(seatsFromBenches([bench(0, 0, 0)], { pavingHeight: 0.2 })[0]!.pos[1]).toBe(0.2);
  });

  it('混入其它设施时只取 bench', () => {
    const mixed: PropPlacement[] = [bench(0, 0, 0), { kind: 'lamp', x: 9, z: 9, yaw: 0, variant: 0 }, { kind: 'tree', x: 5, z: 5, yaw: 0, variant: 0 }];
    expect(seatsFromBenches(mixed)).toHaveLength(2);
  });

  it('福田真实长椅：座位都在人行道上、不在任何车行道内', () => {
    const data = JSON.parse(readFileSync(fileURLToPath(new URL('../../../assets/city/futian.json', import.meta.url)), 'utf8'));
    const placements = placeStreetProps({
      roads: data.roads, buildings: data.buildings,
      greens: data.greens, landmark: data.landmark, landmarks: data.landmarks,
    }, {}, 1);
    const benches = placements.filter(item => item.kind === 'bench');
    expect(benches.length).toBeGreaterThan(50);
    const driveways = data.roads.filter((road: { walkway: boolean }) => !road.walkway);
    const blocked = (x: number, z: number) => driveways.some((road: { width: number; points: number[][] }) => {
      for (let i = 0; i + 1 < road.points.length; i++) if (distToSegmentPre(x, z, road.points[i]!, road.points[i + 1]!) < road.width / 2) return true;
      return false;
    });
    const seats = seatsFromBenches(placements, { pavingHeight: data.street.pavingHeight, blocked });
    expect(seats.length).toBe(benches.length * 2);

    let onRoad = 0;
    for (const seat of seats) {
      for (const road of driveways) {
        const points = road.points as number[][];
        for (let i = 0; i + 1 < points.length; i++) {
          if (distToSegmentPre(seat.pos[0], seat.pos[2], points[i]!, points[i + 1]!) < road.width / 2) onRoad += 1;
        }
      }
    }
    expect(onRoad).toBe(0);
  }, 120000);

  it('可进入候选：3 个、id 唯一、带理由、坐标是有限数', () => {
    expect(ENTERABLE_CANDIDATES).toHaveLength(3);
    expect(new Set(ENTERABLE_CANDIDATES.map(item => item.id)).size).toBe(3);
    for (const candidate of ENTERABLE_CANDIDATES) {
      expect(candidate.reason.length).toBeGreaterThan(5);
      expect(candidate.pos.every(Number.isFinite)).toBe(true);
    }
    // 至少两个在出生点 300m 内（lobby / COCO Park；市民中心点名但 1.2km）
    const spawn = [-314.77, 372.08];
    const near = ENTERABLE_CANDIDATES.filter(item => Math.hypot(item.pos[0] - spawn[0]!, item.pos[2] - spawn[1]!) <= 300);
    expect(near.length).toBeGreaterThanOrEqual(2);
  });
});
