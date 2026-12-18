import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FUTIAN_GAP_DEFAULTS, futianInteractGaps,
  type FutianGapLayout, type GapCityData, type LayoutPointLike,
} from './layout-futian';

/**
 * 福田真实数据（1132 栋楼 / 809 条路）。用真数据而不是合成城，才能证明
 * 「1km 内 300+ 段」这种量级下函数不崩、覆盖口径真的成立。
 */
const futian = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../assets/city/futian.json', import.meta.url)),
  'utf8',
)) as GapCityData;

const point = (x: number, z: number, id?: string): LayoutPointLike =>
  (id ? { id, pos: [x, 0.12, z] } : { pos: [x, 0.12, z] });

/** 正方形轮廓（[x,z] 环）。 */
function square(x: number, z: number, half: number): [number, number][] {
  return [
    [x - half, z - half], [x + half, z - half],
    [x + half, z + half], [x - half, z + half],
  ];
}

/**
 * 合成城：一条东西向步行道 400m，三个上下文各占一段——商场在 -150、绿地在 0、
 * 地标在 +150，中间留两段「什么都没有」。
 */
function contextCity(): GapCityData {
  return {
    spawn: [0, 0.12, 0],
    roads: [{
      id: 'way/ctx',
      width: 6,
      walkway: true,
      points: [[-200, 0], [200, 0]],
    }],
    buildings: [{
      id: 'way/mall',
      name: '测试商场',
      kind: 'mall',
      rings: [square(-150, 30, 10)],
    }],
    greens: [{
      id: 'green/test',
      kind: 'grass',
      rings: [square(0, 30, 10)],
    }],
    navLandmarks: [{ id: 'way/tower', name: '测试塔', height: 300, x: 150, z: 30 }],
    pavingHeight: 0.12,
  };
}

function byContext(layout: FutianGapLayout): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const fill of layout.fills) counts[fill.context] = (counts[fill.context] ?? 0) + 1;
  return counts;
}

describe('福田互动点铺满（T-075）', () => {
  it('空点位 → 1km 内每个空段都补，占比降到 0', () => {
    const layout = futianInteractGaps(futian, []);
    // 1km 内步行道约 19km，50m 一段 ⇒ 300 段以上；少于 200 说明切段/裁剪写错了。
    expect(layout.segmentCount).toBeGreaterThan(300);
    expect(layout.gapsBefore).toHaveLength(layout.segmentCount);
    expect(layout.ratioBefore).toBe(1);
    expect(layout.fills.length).toBeGreaterThan(200);
    expect(layout.fills.length).toBeLessThanOrEqual(layout.segmentCount);
    expect(layout.gapsAfter).toEqual([]);
    expect(layout.ratioAfter).toBe(0);
    expect(layout.coveredAfter).toBe(layout.segmentCount);

    // 每个补点都在自己的段上（离线 ≤ coverRadius）、在 1km 圆内、y 是铺装面。
    const segmentById = new Map(layout.segments.map(segment => [segment.id, segment]));
    for (const fill of layout.fills) {
      const segment = segmentById.get(fill.segment)!;
      expect(segment).toBeDefined();
      const [a, b] = [segment.a, segment.b];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const lengthSquared = dx * dx + dz * dz;
      const t = Math.max(0, Math.min(1,
        ((fill.pos[0] - a[0]) * dx + (fill.pos[2] - a[1]) * dz) / (lengthSquared || 1)));
      const distance = Math.hypot(fill.pos[0] - (a[0] + t * dx), fill.pos[2] - (a[1] + t * dz));
      expect(distance).toBeLessThanOrEqual(FUTIAN_GAP_DEFAULTS.coverRadius);
      expect(Math.hypot(fill.pos[0] - layout.center[0], fill.pos[2] - layout.center[1]))
        .toBeLessThanOrEqual(layout.radius + 1e-6);
      // futian.json 的铺装面在 street.pavingHeight，不在顶层；缺省 0.12 与之相同。
      expect(fill.pos[1]).toBeCloseTo(0.12, 6);
    }
    // 补点 id 唯一（每段最多一个点，id 由段 id 派生）
    expect(new Set(layout.fills.map(fill => fill.id)).size).toBe(layout.fills.length);
    // 段切得均匀：50m ± 浮点误差；不打碎成 10m 块。
    for (const segment of layout.segments) {
      expect(segment.length).toBeGreaterThan(0);
      expect(segment.length).toBeLessThanOrEqual(FUTIAN_GAP_DEFAULTS.segmentLength + 1e-6);
    }
  });

  it('已铺满 → 0 补点（每段中点放一个现有互动点）', () => {
    const empty = futianInteractGaps(futian, []);
    const existing: LayoutPointLike[] = empty.segments.map(segment => ({
      id: `existing/${segment.id}`,
      kind: 'seat',
      pos: [segment.mid[0], 0.12, segment.mid[1]],
    }));
    const layout = futianInteractGaps(futian, existing);
    expect(layout.gapsBefore).toEqual([]);
    expect(layout.ratioBefore).toBe(0);
    expect(layout.fills).toEqual([]);
    expect(layout.gapsAfter).toEqual([]);
    expect(layout.ratioAfter).toBe(0);
    expect(layout.coveredBefore).toBe(layout.segmentCount);
    // 每一段的 coveredBy 都指向一个现有互动点
    expect(layout.segments.every(segment => segment.coveredBy?.startsWith('existing/'))).toBe(true);
  });

  it('密度单调：加互动点，空段与补点只会变少', () => {
    const empty = futianInteractGaps(futian, []);
    const fills = empty.fills;
    const quarter = fills.filter((_, index) => index % 4 === 0)
      .map((fill, index) => point(fill.pos[0], fill.pos[2], `p${index}`));
    const half = fills.filter((_, index) => index % 2 === 0)
      .map((fill, index) => point(fill.pos[0], fill.pos[2], `q${index}`));
    const all = fills.map((fill, index) => point(fill.pos[0], fill.pos[2], `r${index}`));

    const layouts = [empty, futianInteractGaps(futian, quarter), futianInteractGaps(futian, half),
      futianInteractGaps(futian, all)];
    for (let index = 1; index < layouts.length; index++) {
      const previous = layouts[index - 1]!;
      const current = layouts[index]!;
      expect(current.gapsBefore.length).toBeLessThanOrEqual(previous.gapsBefore.length);
      expect(current.fills.length).toBeLessThanOrEqual(previous.fills.length);
      expect(current.ratioBefore).toBeLessThanOrEqual(previous.ratioBefore);
    }
    expect(layouts[layouts.length - 1]!.fills).toEqual([]);
    expect(layouts[layouts.length - 1]!.ratioBefore).toBe(0);
  });

  it('类型按上下文选：商场→售货机、绿地→座位、地标→介绍牌、其余→座位', () => {
    const layout = futianInteractGaps(contextCity(), []);
    // 8 段：-175/-125 靠商场，-25/25 靠绿地，125/175 靠地标，-75/75 什么都没有
    expect(layout.segmentCount).toBe(8);
    const counts = byContext(layout);
    expect(counts['commercial']).toBe(2);
    expect(counts['green']).toBe(2);
    expect(counts['landmark']).toBe(2);
    expect(counts['fallback']).toBe(2);
    const kinds = new Map(layout.fills.map(fill => [fill.segment, fill.kind]));
    const contexts = new Map(layout.fills.map(fill => [fill.segment, fill.context]));
    // 按段中点 x 分段断言（段 id 由 roadId#线段#块 派生）
    const sorted = [...layout.fills].sort((left, right) => left.pos[0] - right.pos[0]);
    expect(sorted.map(fill => fill.context)).toEqual([
      'commercial', 'commercial', 'fallback', 'green', 'green', 'fallback', 'landmark', 'landmark',
    ]);
    expect(sorted.map(fill => fill.kind)).toEqual([
      'vending', 'vending', 'seat', 'seat', 'seat', 'seat', 'plaque', 'plaque',
    ]);
    // prompt / priority 与现有模块的常量一致（接线方直接用）
    expect(layout.fills.filter(fill => fill.kind === 'seat').every(fill => fill.prompt === '坐下')).toBe(true);
    expect(layout.fills.filter(fill => fill.kind === 'vending').every(fill => fill.prompt === '买水')).toBe(true);
    expect(layout.fills.filter(fill => fill.kind === 'plaque').every(fill => fill.prompt === '看介绍')).toBe(true);
    expect(layout.fills.filter(fill => fill.kind === 'seat')[0]!.priority).toBe(20);
    expect(kinds.size).toBe(layout.fills.length);
    expect(contexts.size).toBe(layout.fills.length);
  });

  it('每个商场最多 4 台售货机，用尽后退到其它类型（覆盖不降）', () => {
    // 600m 直线，全程都在同一座商场 60m 内 ⇒ 12 段，其中最多 4 台售货机。
    const city: GapCityData = {
      spawn: [0, 0.12, 0],
      roads: [{ id: 'way/long', width: 6, walkway: true, points: [[0, -300], [0, 300]] }],
      buildings: [{ id: 'way/mall', name: '长条商场', kind: 'mall', rings: [square(0, 30, 200)] }],
    };
    const layout = futianInteractGaps(city, []);
    const vending = layout.fills.filter(fill => fill.kind === 'vending');
    expect(vending).toHaveLength(4);
    expect(layout.fills.length).toBe(layout.segmentCount);
    expect(layout.ratioAfter).toBe(0);
    // 上限用尽后是兜底座位，不是"没补"
    expect(layout.fills.filter(fill => fill.context === 'fallback').length)
      .toBe(layout.segmentCount - 4);
  });

  it('确定性：同输入两次逐字段一致，existing 顺序不影响结果', () => {
    const existing = [
      point(-310, 372, 'seat/a'),
      point(-300, 360, 'vending/b'),
      point(-320, 380, 'photo/c'),
      point(-290, 350, 'card/d'),
    ];
    const first = futianInteractGaps(futian, existing);
    const second = futianInteractGaps(futian, existing);
    expect(second).toEqual(first);
    const shuffled = futianInteractGaps(futian, [...existing].reverse());
    expect(shuffled.fills).toEqual(first.fills);
    expect(shuffled.gapsBefore).toEqual(first.gapsBefore);
    expect(shuffled.ratioBefore).toBe(first.ratioBefore);
    // 补点按 (x, z) 升序
    for (let index = 1; index < first.fills.length; index++) {
      const previous = first.fills[index - 1]!;
      const current = first.fills[index]!;
      expect(previous.pos[0] < current.pos[0] ||
        (previous.pos[0] === current.pos[0] && previous.pos[2] <= current.pos[2])).toBe(true);
    }
    // 段 id 唯一
    expect(new Set(first.segments.map(segment => segment.id)).size).toBe(first.segments.length);
  });

  it('选项可配置：coverRadius 放大后补点变少，关掉上下文后退到兜底', () => {
    const narrow = futianInteractGaps(futian, [], { coverRadius: 5 });
    const wide = futianInteractGaps(futian, [], { coverRadius: 40 });
    expect(wide.fills.length).toBeLessThanOrEqual(narrow.fills.length);
    expect(wide.ratioAfter).toBe(0);
    expect(narrow.ratioAfter).toBe(0);

    const plain = futianInteractGaps(contextCity(), [], {
      commercial: { radius: 1 },
      landmark: { radius: 1 },
      fillTypes: { fallback: 'plaque' },
    });
    expect(plain.fills.every(fill => fill.kind === 'plaque' || fill.context === 'green')).toBe(true);
    expect(plain.fills.filter(fill => fill.context === 'fallback').length).toBe(6);
  });
});