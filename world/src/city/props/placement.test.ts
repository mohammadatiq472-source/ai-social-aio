import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CityBuilding, CityRoad, Point2 } from '../data';
import {
  DEFAULT_RULES, distToPolyline, drivewayIntersections, hitsBuilding, mulberry32, onDrivewayOf,
  placeStreetProps, pointAlong, pointInRing, polylineLength,
} from './placement';

/** 一条东西向的主路（宽 14，车行道）与一条南北向的支路（宽 8）交于原点。 */
const MAIN: CityRoad = { id: 'main', width: 14, walkway: false, points: [[-300, 0], [300, 0]] };
const SIDE: CityRoad = { id: 'side', width: 8, walkway: false, points: [[0, -300], [0, 300]] };
const WALK: CityRoad = { id: 'walk', width: 4, walkway: true, points: [[-300, 12], [300, 12]] };

/** 一栋离路很远的楼（不压任何路）。 */
const FAR_BUILDING: CityBuilding = {
  id: 'far', height: 60, heightSource: 'estimate',
  rings: [[[100, 100], [140, 100], [140, 140], [100, 140]]],
};

const SCENE = { roads: [MAIN, SIDE, WALK], buildings: [FAR_BUILDING] };

describe('几何原语', () => {
  it('pointInRing：正方形内外判定', () => {
    const sq: Point2[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
    expect(pointInRing([5, 5], sq)).toBe(true);
    expect(pointInRing([15, 5], sq)).toBe(false);
  });

  it('distToPolyline：点到折线的最短距离', () => {
    expect(distToPolyline([0, 5], [[-10, 0], [10, 0]])).toBeCloseTo(5, 6);
    expect(distToPolyline([20, 0], [[-10, 0], [10, 0]])).toBeCloseTo(10, 6);
  });

  it('pointAlong：沿弧长取点，超出按端点夹住', () => {
    const r = pointAlong([[0, 0], [10, 0], [10, 10]], 15);
    expect(r.p[0]).toBeCloseTo(10, 6);
    expect(r.p[1]).toBeCloseTo(5, 6);
    expect(pointAlong([[0, 0], [10, 0]], 999).p).toEqual([10, 0]);
  });

  it('polylineLength：折线总长', () => {
    expect(polylineLength([[0, 0], [10, 0], [10, 10]])).toBeCloseTo(20, 6);
  });

  it('mulberry32：同 seed 同序列，值域 [0,1)', () => {
    const a = mulberry32(42), b = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('drivewayIntersections：十字路口交点在原点', () => {
    const hits = drivewayIntersections([MAIN, SIDE]);
    expect(hits.length).toBe(1);
    expect(Math.hypot(hits[0]![0], hits[0]![1])).toBeLessThan(1e-6);
  });

  it('onDrivewayOf：车行道内算在车道上，步行道不算', () => {
    expect(onDrivewayOf([0, 3], [MAIN])).toBe(true);
    expect(onDrivewayOf([0, 12], [WALK])).toBe(false);
  });

  it('hitsBuilding：外环内或离外环不足 clearance 都算压楼', () => {
    expect(hitsBuilding([120, 120], [FAR_BUILDING], 0.8)).toBe(true);
    expect(hitsBuilding([141, 120], [FAR_BUILDING], 0.8)).toBe(false);
    expect(hitsBuilding([140.5, 120], [FAR_BUILDING], 0.8)).toBe(true);
  });
});

describe('placeStreetProps（规则）', () => {
  const out = placeStreetProps(SCENE, {}, 7);
  const of = (k: string) => out.filter(p => p.kind === k);

  it('seed 固定时结果完全相同（不用 Math.random）', () => {
    expect(placeStreetProps(SCENE, {}, 7)).toEqual(out);
    expect(placeStreetProps(SCENE, {}, 8)).not.toEqual(out);
  });

  it('路灯：主路两侧交错放，支路单侧', () => {
    const main = of('lamp').filter(p => Math.abs(p.z) < 10 && Math.abs(p.x) < 300);
    expect(main.length).toBeGreaterThan(5);
    expect(main.some(p => p.z > 0)).toBe(true);
    expect(main.some(p => p.z < 0)).toBe(true);
  });

  it('电线杆：只出现在支路（width<12）且非步行道', () => {
    const poles = of('pole');
    expect(poles.length).toBeGreaterThan(0);
    for (const p of poles) {
      expect(Math.abs(p.x)).toBeLessThan(10); // 只在支路 x≈0 附近
    }
  });

  it('长椅：只在步行道，朝向道路（沿法向）', () => {
    const benches = of('bench');
    expect(benches.length).toBeGreaterThan(0);
    // 步行道宽 4 → 半宽 2，长椅离道路 1.0 → 中心线外偏 3（精确值，不用宽松阈值）。
    for (const b of benches) {
      expect(Math.abs(Math.abs(b.z - 12) - (WALK.width / 2 + DEFAULT_RULES.benchCurbOffset))).toBeLessThan(1e-6);
    }
  });

  it('停车：只在支路（8 ≤ width < 14）且与道路平行', () => {
    const parked = of('parked');
    expect(parked.length).toBeGreaterThan(0);
    for (const p of parked) {
      expect(Math.abs(p.x)).toBeLessThan(10); // 支路 x≈0
      // 支路平行于 z 轴：yaw ≈ ±π/2
      expect(Math.abs(Math.abs(p.yaw) - Math.PI / 2)).toBeLessThan(1e-6);
    }
  });

  it('停车：车中心在车道内、贴路缘（T-026）', () => {
    const parked = of('parked');
    expect(parked.length).toBeGreaterThan(0);
    // 支路宽 8 → 到中心线距离应在 [4−1.5, 4−0.9] = [2.5, 3.1]
    for (const p of parked) {
      const d = distToPolyline([p.x, p.z], SIDE.points);
      expect(d).toBeGreaterThanOrEqual(SIDE.width / 2 - 1.5 - 1e-6);
      expect(d).toBeLessThanOrEqual(SIDE.width / 2 - 0.9 + 1e-6);
      // 仍在车行道半宽之内（没压人行道）
      expect(d).toBeLessThan(SIDE.width / 2);
    }
  });

  it('不压楼：所有点都在楼外且离外环 ≥ 0.8m', () => {
    for (const p of out) {
      expect(hitsBuilding([p.x, p.z], [FAR_BUILDING], DEFAULT_RULES.buildingClearance)).toBe(false);
    }
  });

  it('不在车行道上（parked 除外）', () => {
    for (const p of out) {
      if (p.kind === 'parked') continue;
      expect(onDrivewayOf([p.x, p.z], [MAIN, SIDE])).toBe(false);
    }
  });

  it('路口 12m 内不放 tree / bench / parked', () => {
    const junction: Point2 = [0, 0];
    for (const p of out) {
      if (p.kind !== 'tree' && p.kind !== 'bench' && p.kind !== 'parked') continue;
      expect(Math.hypot(p.x - junction[0], p.z - junction[1])).toBeGreaterThanOrEqual(DEFAULT_RULES.intersectionRadius);
    }
  });

  it('同类物件两两距离 ≥ 间距 × 0.6', () => {
    const spacing: Record<string, number> = {
      lamp: DEFAULT_RULES.lampSpacingSide,
      pole: DEFAULT_RULES.poleSpacing,
      bench: DEFAULT_RULES.benchSpacing,
      parked: DEFAULT_RULES.parkedSpacing,
    };
    for (const kind of Object.keys(spacing)) {
      const pts = of(kind);
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const d = Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.z - pts[j]!.z);
          // 路灯主路间距更大，下限用对应的 0.6 倍；这里取较小者作为保守下限
          expect(d).toBeGreaterThanOrEqual(spacing[kind]! * 0.6 - 1e-6);
        }
      }
    }
  });

  it('路口 binIntersectionReach 内必有一个垃圾桶', () => {
    const bins = of('bin');
    const d = Math.min(...bins.map(b => Math.hypot(b.x, b.z)));
    expect(d).toBeLessThanOrEqual(DEFAULT_RULES.binIntersectionReach + 5);
  });

  it('kind 与 variant 合法', () => {
    const kinds = new Set(['lamp', 'pole', 'bin', 'hydrant', 'bench', 'tree', 'parked']);
    for (const p of out) {
      expect(kinds.has(p.kind)).toBe(true);
      expect(p.variant).toBeGreaterThanOrEqual(0);
      expect(p.variant).toBeLessThan(4);
    }
  });

  it('可以覆盖规则（rules 参数生效）', () => {
    const wide = placeStreetProps(SCENE, { treeSpacingSide: 40, treeJitter: 0 }, 7);
    expect(wide.filter(p => p.kind === 'tree').length).toBeLessThan(of('tree').length);
  });
});

describe('T-022 稀疏化规则', () => {
  it('行道树：主路两侧、支路只有一侧（行车方向右侧）', () => {
    const out = placeStreetProps(SCENE, {}, 7);
    const trees = out.filter(p => p.kind === 'tree');
    // 主路（z≈0 两侧）：两侧都有
    const main = trees.filter(p => Math.abs(p.z) < 10 && Math.abs(p.x) < 300 && Math.abs(p.z) > 0);
    expect(main.some(p => p.z > 0)).toBe(true);
    expect(main.some(p => p.z < 0)).toBe(true);
    // 支路从 z=-300 画到 +300（朝南）；面朝南时右手边是西（-x），所以树只在 -x 一侧
    const side = trees.filter(p => Math.abs(p.x) < 12 && Math.abs(p.z) > 10);
    expect(side.length).toBeGreaterThan(0);
    expect(side.every(p => p.x < 0)).toBe(true);
  });

  it('行道树：人行道上不种（walkway 上没有任何树）', () => {
    const out = placeStreetProps(SCENE, {}, 7);
    const onWalk = out.filter(p => p.kind === 'tree' && Math.abs(p.z - 12) < 3);
    expect(onWalk.length).toBe(0);
  });

  it('长椅：没有绿地/地标 → 沿人行道兜底 80m 一张', () => {
    const out = placeStreetProps(SCENE, {}, 7);
    const benches = out.filter(p => p.kind === 'bench');
    expect(benches.length).toBeGreaterThan(0);
    // 600m 人行道、80m 一张 → 不超过 8 张
    expect(benches.length).toBeLessThanOrEqual(8);
  });

  it('长椅：有绿地 → 只放在离绿地 ≤30m 的人行道上', () => {
    const green = {
      id: 'g1', kind: 'grass' as const,
      rings: [[[-100, 40], [-60, 40], [-60, 60], [-100, 60]] as Point2[]],
    };
    const out = placeStreetProps({ ...SCENE, greens: [green] }, {}, 7);
    const benches = out.filter(p => p.kind === 'bench');
    expect(benches.length).toBeGreaterThan(0);
    for (const b of benches) {
      // 离绿环最近距离 ≤ 30（人行道在 z=12，绿地 z∈[40,60] → 至少 z 方向 28m）
      expect(b.z).toBeGreaterThan(0);
      expect(b.z - 40).toBeLessThanOrEqual(30);
    }
  });

  it('停车：路口 20m 净空（比树的 12m 更严）', () => {
    const out = placeStreetProps(SCENE, {}, 7);
    const parked = out.filter(p => p.kind === 'parked');
    expect(parked.length).toBeGreaterThan(0);
    for (const p of parked) {
      expect(Math.hypot(p.x, p.z)).toBeGreaterThanOrEqual(DEFAULT_RULES.parkedJunctionRadius);
    }
  });

  it('停车：默认空缺 0.6（同样长度的路上接受率明显低于全满）', () => {
    expect(DEFAULT_RULES.parkedGapChance).toBe(0.6);
    expect(DEFAULT_RULES.parkedJunctionRadius).toBe(20);
  });
});

describe('W-042 bin 与 bench 最小净距', () => {
  // 人行道 z=0 宽 4 → bench 中心 z = 0 + 2 + benchCurbOffset(1.0) = 3.0。
  // 车行道在 z=driveZ 宽 4 → 下侧 bin 中心 z = driveZ − 2 − binCurbOffset(1.2) = driveZ − 3.2。
  // 两者 x 相同 → 中心距 = (driveZ − 3.2) − 3.0 = driveZ − 6.2。
  // gap 1.0 → driveZ=7.2（bin 候选点离 bench 1.0m）；gap 3.0 → driveZ=9.2。
  // binSpacing 调小，让车行道上下两侧的 bin 互不排斥（farEnough 阈值 = binSpacing×0.6）。
  const sceneAt = (driveZ: number) => ({
    roads: [
      { id: 'walk', width: 4, walkway: true, points: [[-150, 0], [150, 0]] } as CityRoad,
      { id: 'drive', width: 4, walkway: false, points: [[-150, driveZ], [150, driveZ]] } as CityRoad,
    ],
    buildings: [] as CityBuilding[],
  });
  const rules = { binSpacing: 8, binJitter: 0 };
  const nearCount = (out: ReturnType<typeof placeStreetProps>) => {
    const benches = out.filter(p => p.kind === 'bench');
    const bins = out.filter(p => p.kind === 'bin');
    return bins.filter(b => benches.some(s => Math.hypot(b.x - s.x, b.z - s.z) < 2.0)).length;
  };

  it('bin 候选点离 bench 1.0m → 被丢弃（规则关时存在，规则开时消失）', () => {
    const off = placeStreetProps(sceneAt(7.2), { ...rules, binBenchClearance: 0 }, 11);
    const on = placeStreetProps(sceneAt(7.2), { ...rules, binBenchClearance: 2.0 }, 11);
    // 规则关：确实有 bin 落在 bench 2.0m 内（证明候选点存在）
    expect(nearCount(off)).toBeGreaterThan(0);
    // 规则开：2.0m 内一个 bin 都不剩
    expect(nearCount(on)).toBe(0);
    // 且 bin 总数下降（被丢弃，而不是挪位置）
    expect(on.filter(p => p.kind === 'bin').length).toBeLessThan(off.filter(p => p.kind === 'bin').length);
  });

  it('bin 候选点离 bench 3.0m → 保留（规则开关结果一致）', () => {
    const off = placeStreetProps(sceneAt(9.2), { ...rules, binBenchClearance: 0 }, 11);
    const on = placeStreetProps(sceneAt(9.2), { ...rules, binBenchClearance: 2.0 }, 11);
    const binsOn = on.filter(p => p.kind === 'bin');
    expect(binsOn.length).toBeGreaterThan(0);
    // 3.0m > 2.0m 净距，规则不丢任何一个 bin
    expect(binsOn.length).toBe(off.filter(p => p.kind === 'bin').length);
    // 且确实存在离 bench 约 3.0m 的 bin（保留下来）
    const benches = on.filter(p => p.kind === 'bench');
    const minD = Math.min(...binsOn.flatMap(b => benches.map(s => Math.hypot(b.x - s.x, b.z - s.z))));
    expect(minD).toBeGreaterThan(2.0);
    expect(minD).toBeLessThan(4.0);
  });
});

describe('T-022 福田全量区间（真实资产，范围由 Lead 重定）', () => {
  // 期望区间来自 T-022 任务书；超出就说明规则偏离，修规则而不是放宽区间。
  const RANGES: Record<string, [number, number]> = {
    lamp: [1400, 2100],
    pole: [250, 450],
    bin: [600, 1000],
    hydrant: [200, 320],
    bench: [80, 300],
    tree: [2500, 4500],
    // 上限 1100 → 1200：T-026 改成停在车道内侧后，T-030 剔楼又放开了一批路边位（实测 1,123）。
    parked: [500, 1200],
  };

  it('futian.json 七种设施数量都在区间内', () => {
    const file = fileURLToPath(new URL('../../../assets/city/futian.json', import.meta.url));
    const d = JSON.parse(readFileSync(file, 'utf8'));
    const out = placeStreetProps({
      roads: d.roads, buildings: d.buildings,
      greens: d.greens, landmark: d.landmark, landmarks: d.landmarks,
    }, {}, 1);
    const counts: Record<string, number> = {};
    for (const p of out) counts[p.kind] = (counts[p.kind] ?? 0) + 1;
    for (const [kind, [lo, hi]] of Object.entries(RANGES)) {
      const n = counts[kind] ?? 0;
      expect(n, `${kind}=${n} 不在 [${lo}, ${hi}]`).toBeGreaterThanOrEqual(lo);
      expect(n, `${kind}=${n} 不在 [${lo}, ${hi}]`).toBeLessThanOrEqual(hi);
    }
  }, 120000);
});
