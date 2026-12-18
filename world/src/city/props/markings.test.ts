import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { CityData, CityRoad } from '../data';
import { MARKING_COLORS, markingQuads, roadMarkings } from './markings';

function road(id: string, points: [number, number][], width: number, walkway = false): CityRoad {
  return { id, width, walkway, points };
}
const data = (roads: CityRoad[]): Pick<CityData, 'roads'> => ({ roads });

/** 四边形沿某方向（dir 单位向量）的跨度。 */
function extent(corners: [number, number][], dir: [number, number]): number {
  const proj = corners.map(([x, z]) => x * dir[0] + z * dir[1]);
  return Math.max(...proj) - Math.min(...proj);
}

describe('markingQuads：中线', () => {
  it('12–20m 车行道画白色虚线：段 4m、隔 6m、宽 0.15m', () => {
    const q = markingQuads(data([road('a', [[0, 0], [200, 0]], 14)])).filter(x => x.role === 'center');
    expect(q.length).toBe(20); // at = 0,10,…,190
    expect(q.every(x => x.color === 'white')).toBe(true);
    for (const quad of q) {
      expect(extent(quad.corners, [1, 0])).toBeCloseTo(4, 3);   // 段长 4
      expect(extent(quad.corners, [0, 1])).toBeCloseTo(0.15, 3); // 线宽 0.15
    }
    // 相邻两段起点间距 10（段 4 + 隔 6）
    const starts = q.map(quad => Math.min(...quad.corners.map(([x]) => x))).sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeCloseTo(10, 3);
  });

  it('width ≥ 20 画双黄实线：两条 0.15、间距 0.3', () => {
    const q = markingQuads(data([road('a', [[0, 0], [50, 0]], 20)])).filter(x => x.role === 'center');
    expect(q.length).toBe(2);
    expect(q.every(x => x.color === 'yellow')).toBe(true);
    const centersZ = q.map(quad => {
      const zs = quad.corners.map(([, z]) => z);
      return (Math.min(...zs) + Math.max(...zs)) / 2;
    }).sort((a, b) => a - b);
    expect(centersZ[0]).toBeCloseTo(-0.225, 3);
    expect(centersZ[1]).toBeCloseTo(0.225, 3);
    expect(centersZ[1]! - centersZ[0]!).toBeCloseTo(0.45, 3); // 中心距 0.45 = 两条半宽 0.15 + 间距 0.3
  });

  it('width < 12 不画中线；walkway 什么都不画', () => {
    expect(markingQuads(data([road('a', [[0, 0], [100, 0]], 10)])).length).toBe(0);
    expect(markingQuads(data([road('w', [[0, 0], [100, 0]], 14, true)])).length).toBe(0);
  });
});

describe('markingQuads：斑马线与停止线', () => {
  // 十字：两条 14m 车行道在原点相交。
  const cross = data([
    road('a', [[-60, 0], [60, 0]], 14),
    road('b', [[0, -60], [0, 60]], 14),
  ]);

  it('斑马线条数 = floor((width − 1) / 1.05)，每条道路两侧各一组', () => {
    const perBand = Math.floor((14 - 1) / 1.05); // 12
    const q = markingQuads(cross);
    const crossing = q.filter(x => x.role === 'crossing');
    expect(crossing.length).toBe(perBand * 4); // 2 条路 × 2 侧
    // 每条纹长 = 路宽 − 1 = 13
    for (const quad of crossing) expect(extent(quad.corners, quad.corners[1]![0] === quad.corners[0]![0] ? [1, 0] : [0, 1])).toBeGreaterThan(0);
    expect(Math.max(...crossing.map(quad => Math.max(extent(quad.corners, [1, 0]), extent(quad.corners, [0, 1]))))).toBeCloseTo(13, 3);
  });

  it('停止线只画半幅（宽约 roadWidth/2 − 0.3），且数量 = 每侧一条', () => {
    const stop = markingQuads(cross).filter(x => x.role === 'stop');
    expect(stop.length).toBe(4); // 2 条路 × 2 侧
    for (const quad of stop) {
      // 半幅：跨向尺寸 = halfW - 0.15 - 0.15 = 7 - 0.3 = 6.7（而不是整幅 13）
      const across = Math.max(extent(quad.corners, [1, 0]), extent(quad.corners, [0, 1]));
      expect(across).toBeCloseTo(14 / 2 - 0.3, 2);
      // 同一条停止线的四个角都在道路中心线的同一侧（右半幅）
      const zs = quad.corners.map(([, z]) => z);
      const xs = quad.corners.map(([x]) => x);
      const oneSided = (Math.min(...zs) >= -0.01) || (Math.max(...zs) <= 0.01)
        || (Math.min(...xs) >= -0.01) || (Math.max(...xs) <= 0.01);
      expect(oneSided).toBe(true);
    }
  });

  it('walkway 与车行道相交也不在 walkway 上画斑马线', () => {
    const q = markingQuads(data([
      road('a', [[-60, 0], [60, 0]], 14),
      road('w', [[0, -60], [0, 60]], 6, true),
    ]));
    // 只剩 A 自己的中线，没有任何 crossing/stop
    expect(q.filter(x => x.role !== 'center').length).toBe(0);
  });
});

describe('markingQuads：路口禁区（Lead 批注 1/2）', () => {
  it('十字路口中心 ±(halfW + 2) 内没有任何中线四边形', () => {
    const cross = data([
      road('a', [[-60, 0], [60, 0]], 14),
      road('b', [[0, -60], [0, 60]], 14),
    ]);
    const center = markingQuads(cross).filter(x => x.role === 'center');
    expect(center.length).toBeGreaterThan(0);
    const guard = 14 / 2 + 2; // 9m
    // A 的虚线段沿 x 展开（x 跨度 4），B 的沿 z 展开；按长边判断属于哪条路，再查中心附近。
    for (const quad of center) {
      const alongX = extent(quad.corners, [1, 0]) > extent(quad.corners, [0, 1]);
      const axis = alongX ? 0 : 1; // A 沿 x，B 沿 z
      for (const corner of quad.corners) {
        expect(Math.abs(corner[axis]!)).toBeGreaterThanOrEqual(guard - 1e-6);
      }
    }
    // 双黄线也要被切开：把两条路都加宽到 20 再测一次
    const thick = data([
      road('a', [[-60, 0], [60, 0]], 20),
      road('b', [[0, -60], [0, 60]], 20),
    ]);
    for (const quad of markingQuads(thick).filter(x => x.role === 'center')) {
      const alongX = extent(quad.corners, [1, 0]) > extent(quad.corners, [0, 1]);
      const axis = alongX ? 0 : 1;
      for (const corner of quad.corners) expect(Math.abs(corner[axis]!)).toBeGreaterThan(9 - 1e-6);
    }
  });

  it('T 形路口（支路端点顶到主路）：端点那侧整组不画', () => {
    const t = data([
      road('a', [[-60, 0], [60, 0]], 14), // 主路
      road('b', [[0, -60], [0, 0]], 14),  // 支路，终点在 (0,0)
    ]);
    const quads = markingQuads(t);
    const crossing = quads.filter(x => x.role === 'crossing');
    // A 两侧各一组、B 只有远离端点的一侧 → 3 组 × 12 条
    expect(crossing.length).toBe(12 * 3);
    expect(quads.filter(x => x.role === 'stop').length).toBe(3);
    // B 的条纹长边沿 x（跨度 13），全都落在 z < 0 一侧（端点那侧 z>0 不画）
    const bStripes = crossing.filter(q => extent(q.corners, [1, 0]) > 10);
    expect(bStripes.length).toBe(12);
    for (const quad of bStripes) {
      const zs = quad.corners.map(([, z]) => z);
      expect(Math.max(...zs)).toBeLessThan(0.01);
    }
  });
});

describe('roadMarkings：几何输出', () => {
  it('三角形 = 四边形 × 2，counts 与四边形数一致，法线 +Y，y 默认 0.02', () => {
    const d = data([road('a', [[-60, 0], [60, 0]], 20), road('b', [[0, -60], [0, 60]], 14)]);
    const quads = markingQuads(d);
    const out = roadMarkings(d);
    expect(out.triangles).toBe(quads.length * 2);
    expect(out.geometry.getAttribute('position').count).toBe(quads.length * 6);
    expect(out.counts.center).toBe(quads.filter(x => x.role === 'center').length);
    expect(out.counts.crossing).toBe(quads.filter(x => x.role === 'crossing').length);
    expect(out.counts.stop).toBe(quads.filter(x => x.role === 'stop').length);
    const ys = out.geometry.getAttribute('position');
    for (let i = 0; i < ys.count; i++) expect(ys.getY(i)).toBeCloseTo(0.02, 5);
    const normal = out.geometry.getAttribute('normal');
    for (let i = 0; i < normal.count; i++) expect(normal.getY(i)).toBe(1);
  });

  it('颜色顶点与白/黄一致', () => {
    const out = roadMarkings(data([road('a', [[0, 0], [50, 0]], 20)])); // 双黄
    const colors = out.geometry.getAttribute('color');
    const expected = [((MARKING_COLORS.yellow >> 16) & 0xff) / 255];
    expect(colors.getX(0)).toBeCloseTo(expected[0]!, 5);
  });

  it('opts.y 可覆盖贴地高度', () => {
    const out = roadMarkings(data([road('a', [[0, 0], [50, 0]], 20)]), { y: 0.05 });
    const pos = out.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i++) expect(pos.getY(i)).toBeCloseTo(0.05, 5);
  });
});

describe('roadMarkings：福田全量', () => {
  it('三角数 < 120k，且中线 / 斑马线 / 停止线都非空', () => {
    const futian = JSON.parse(readFileSync(new URL('../../../assets/city/futian.json', import.meta.url), 'utf-8')) as CityData;
    const out = roadMarkings({ roads: futian.roads });
    expect(out.triangles).toBeLessThan(120000);
    expect(out.counts.center).toBeGreaterThan(0);
    expect(out.counts.crossing).toBeGreaterThan(0);
    expect(out.counts.stop).toBeGreaterThan(0);
    // 把实测数字打出来，进度里引用（vitest 默认会显示 console.log）
    console.log('[T-017] 福田 counts =', JSON.stringify(out.counts), 'triangles =', out.triangles);
  });
});