import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityMassing } from './data';
import {
  MASSING,
  buildingKind,
  buildMassingContext,
  footprintScale,
  massingPlan,
  massingTiers,
  podiumScaleFor,
  roofPlan,
} from './massing';
import { buildingGeometry, colliderArrays, facadeChunks, roofGeometry, landmarkProfiles } from './geometry';

/**
 * 形体语法（massing grammar）的契约测试。
 *
 * 这里锁的是**用户判定标准**（「每栋超高层都要独特」）与三条硬约束：
 * 1. 确定性：同一 id 两次生成逐项相同（刷新城市不能变样，验收要可复现）；
 * 2. 分层：>100m 至少 2 级退台 + 塔冠，顶部比例不低于 `MASSING.minTopScale`（不自交/不针尖）；
 * 3. 碰撞同源 + 三角预算（福田 ≤45 万、南山 5×5 ≤200 万，LOD0 全量口径）。
 */

const SQUARE: [number, number][] = [[0, 0], [40, 0], [40, 40], [0, 40]];

function tower(overrides: Partial<CityBuilding> & { height: number; id: string }): CityBuilding {
  return {
    heightSource: 'estimate',
    rings: [SQUARE.map(([x, z]) => [x, z] as [number, number])],
    ...overrides,
  } as CityBuilding;
}

function rawScene(name: 'futian' | 'nanshan') {
  return JSON.parse(readFileSync(new URL(`../../assets/city/${name}.json`, import.meta.url), 'utf8'));
}

/** 顶点在某一高度区间内的水平跨度（判断收分/退台真的发生了）。 */
function xSpan(geometry: THREE.BufferGeometry, minY: number, maxY: number): number {
  const position = geometry.getAttribute('position');
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < position.count; i++) {
    const y = position.getY(i);
    if (y < minY || y > maxY) continue;
    const x = position.getX(i);
    if (x < min) min = x;
    if (x > max) max = x;
  }
  return max - min;
}

function boundsY(geometry: THREE.BufferGeometry): number {
  geometry.computeBoundingBox();
  return geometry.boundingBox!.max.y;
}

function triangleCount(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  return index ? index.count / 3 : geometry.getAttribute('position').count / 3;
}

describe('形体语法：确定性', () => {
  it('同一 id 两次 massingTiers()/massingPlan() 逐项相同（不用 Math.random）', () => {
    const building = tower({ id: 'globfp:1:2:0', height: 168, kind: 'office' });
    const first = massingTiers(building);
    const second = massingTiers({ ...building });
    expect(first).toEqual(second);
    const planA = massingPlan(building), planB = massingPlan({ ...building });
    expect(planA.rings).toEqual(planB.rings);
    expect(planA.crown).toEqual(planB.crown);
    // 几何也逐字节一致：同 id 两次建几何，顶点数组必须相等。
    const a = buildingGeometry(building), b = buildingGeometry(building);
    expect([...a.getAttribute('position').array]).toEqual([...b.getAttribute('position').array]);
    a.dispose(); b.dispose();
  });

  it('不同 id 的退台/塔冠组合不全部相同（每栋超高层都要独特）', () => {
    const shapes = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const building = tower({ id: `way/${i}`, height: 120 + i * 4, kind: i % 2 ? 'office' : 'hotel' });
      const plan = massingPlan(building);
      shapes.add(`${plan.tiers.length}|${plan.tiers.map(tier => tier.scale.toFixed(2)).join('/')}|${plan.crown?.form ?? '-'}|${plan.crown?.scale.toFixed(2) ?? '-'}`);
    }
    expect(shapes.size).toBeGreaterThanOrEqual(10);
  });
});

describe('形体语法：分层与自交护栏', () => {
  it('>100m 的楼至少 2 级退台 + 有塔冠；>200m 至少 3 级', () => {
    for (let i = 0; i < 60; i++) {
      const height = 100 + i * 3;
      const building = tower({ id: `way/tall-${i}`, height, kind: i % 3 === 0 ? 'office' : 'other' });
      const plan = massingPlan(building);
      expect(plan.tiers.length).toBeGreaterThanOrEqual(2);
      expect(plan.crown).not.toBeNull();
      if (height > 200) expect(plan.tiers.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('50–100m 有 1–2 级退台 + 顶帽；24–50m 只有裙房；<24m 单段不动', () => {
    const mid = massingPlan(tower({ id: 'way/mid', height: 80, kind: 'residential' }));
    // 50–100m：至少一级退台（比例 <1）+ 顶帽（末段微收），但没有塔冠。
    expect(mid.tiers.length).toBeGreaterThanOrEqual(2);
    expect(mid.tiers.some(tier => tier.scale < 1)).toBe(true);
    expect(mid.crown).toBeNull();
    const low = massingPlan(tower({ id: 'way/low', height: 30, kind: 'mall' }));
    expect(low.tiers).toHaveLength(2);
    expect(low.tiers[0]!.scale).toBeGreaterThan(1);
    expect(low.tiers[1]!.scale).toBe(1);
    expect(low.crown).toBeNull();
    const tiny = massingPlan(tower({ id: 'way/tiny', height: 18, kind: 'industrial' }));
    expect(tiny.rings).toHaveLength(2);
    expect(tiny.tiers).toHaveLength(1);
    expect(tiny.tiers[0]).toMatchObject({ bottom: 0, top: 18, scale: 1 });
  });

  it('极端收分被 minTopScale 卡住：任何环的比例都不小于它（塔冠以外）', () => {
    // 0.84^4 ≈ 0.5；再乘塔冠的 0.62 会到 0.31 —— 必须被夹住，否则顶部体积过小/自交。
    for (let i = 0; i < 80; i++) {
      const plan = massingPlan(tower({ id: `way/extreme-${i}`, height: 240 + i * 4, kind: 'office' }));
      for (const ring of plan.rings) expect(ring.scale).toBeGreaterThan(0.05);
      const top = plan.rings[plan.rings.length - 1]!;
      expect(top.scale).toBeGreaterThanOrEqual(0.05);
      // 塔身（塔冠以下）不得小于硬下限。
      const body = plan.rings.filter(ring => !plan.crown || ring.y <= plan.crown.bottom + 1e-6);
      for (const ring of body) expect(ring.scale).toBeGreaterThanOrEqual(MASSING.minTopScale - 1e-9);
    }
  });

  it('环从下到上连续覆盖 [0, height]，没有空洞/重叠/倒序', () => {
    for (const height of [24, 30, 55, 90, 120, 260, 599]) {
      const plan = massingPlan(tower({ id: `way/cover-${height}`, height, kind: 'office' }));
      expect(plan.rings[0]!.y).toBeCloseTo(0, 6);
      expect(plan.rings[plan.rings.length - 1]!.y).toBeCloseTo(height, 6);
      for (let i = 1; i < plan.rings.length; i++) {
        expect(plan.rings[i]!.y).toBeGreaterThanOrEqual(plan.rings[i - 1]!.y - 1e-6);
      }
    }
  });
});

describe('形体语法：用途（kind）', () => {
  it('同一高度下用途不同 → 形体语言不同（办公更挺拔、商场裙房更重、工业无裙房）', () => {
    const height = 130;
    const office = massingPlan(tower({ id: 'way/kind', height, kind: 'office' }));
    const residential = massingPlan(tower({ id: 'way/kind', height, kind: 'residential' }));
    const industrial = massingPlan(tower({ id: 'way/kind', height, kind: 'industrial' }));
    expect(office.tiers.length).toBeGreaterThanOrEqual(residential.tiers.length);
    expect(industrial.tiers[0]!.scale).toBe(1);
    expect(office.kind).toBe('office');
    // 商场裙房外扩比住宅重（同一条 clearance 下）。
    const mall = podiumScaleFor(tower({ id: 'way/kind', height: 40, kind: 'mall' }));
    const housing = podiumScaleFor(tower({ id: 'way/kind', height: 40, kind: 'residential' }));
    expect(mall).toBeGreaterThan(housing);
    expect(mall).toBeLessThanOrEqual(1.15);
    // 屋顶语言也不同：住宅有水箱、工业有锯齿顶（都只到显式 kind 为止）。
    expect(roofPlan(tower({ id: 'way/r', height: 80, kind: 'residential' })).tanks).toBe(true);
    expect(roofPlan(tower({ id: 'way/i', height: 30, kind: 'industrial' })).sawtoothTeeth).toBeGreaterThan(0);
  });

  it('数据里没有 kind 时按高度 + hash 兜底，且同一 id 永远同一个用途', () => {
    const building = tower({ id: 'globfp:9:9:0', height: 60 });
    expect(buildingKind(building)).toBe(buildingKind({ ...building }));
    const kinds = new Set<string>();
    for (let i = 0; i < 50; i++) kinds.add(buildingKind(tower({ id: `way/${i}`, height: 30 })));
    expect(kinds.size).toBeGreaterThan(1);
  });
});

describe('形体语法：裙房外扩的净空护栏', () => {
  it('没有净空上下文时外扩不超过 1.15；密集街区不外扩', () => {
    const a = tower({ id: 'way/a', height: 40, kind: 'mall' });
    expect(podiumScaleFor(a)).toBeLessThanOrEqual(1.15);
    // 两栋贴在一起（间隙 1m）：不允许外扩压进邻居。
    const b = tower({ id: 'way/b', height: 40, kind: 'mall', rings: [[[42, 0], [82, 0], [82, 40], [42, 40]]] });
    const context = buildMassingContext([a, b]);
    expect(context.clearance(a)).toBeCloseTo(2, 5);
    expect(podiumScaleFor(a, 'mall', context)).toBe(1);
    // 孤立楼（间隙 30m）：可以用满 hash 路径上限 1.06（Lead 裁决：密集街区不许外扩）。
    const lone = tower({ id: 'way/lone', height: 40, kind: 'mall', rings: [[[300, 300], [340, 300], [340, 340], [300, 340]]] });
    const loneContext = buildMassingContext([a, lone]);
    expect(podiumScaleFor(lone, 'mall', loneContext)).toBeGreaterThan(1.05);
  });
});

describe('形体语法：数据驱动（building.massing）', () => {
  const pingAnMassing: CityMassing = {
    source: 'photo',
    tiers: [
      { bottom: 0, top: 52, scale: 1.42 },
      { bottom: 52, top: 300, scale: 1 },
      { bottom: 300, top: 573.1, scale: 0.94, rotate: 90 },
    ],
    crown: { form: 'slope', height: 26, scale: 0.62 },
    spire: { height: 40, radius: 1.1 },
    fin: { count: 8, depth: 2.5 },
    notes: 'unit-test fixture',
  };

  it('tiers 覆盖塔身、crown 占楼高以内的顶部一段、桅杆不额外加高', () => {
    const building = tower({ id: 'way/landmark', height: 599.1, kind: 'office', massing: pingAnMassing });
    const plan = massingPlan(building);
    expect(plan.source).toBe('data');
    // 桅杆 40m 先从顶部让出来，塔冠落在 [559.1 − 26, 559.1]。
    expect(plan.crown?.top).toBeCloseTo(559.1, 2);
    expect(plan.crown?.bottom).toBeCloseTo(533.1, 2);
    expect(plan.rings[0]!.y).toBeCloseTo(0, 6);
    expect(plan.rings[plan.rings.length - 1]!.y).toBeCloseTo(599.1, 3);
    const geometry = buildingGeometry(building);
    expect(boundsY(geometry)).toBeCloseTo(599.1, 3);
    // 裙房真的外扩了：底段比塔身宽。
    expect(xSpan(geometry, 0, 2)).toBeGreaterThan(xSpan(geometry, 200, 202));
    // 桅杆是细杆：顶部一段远窄于塔冠底。
    expect(xSpan(geometry, 598, 599.1)).toBeLessThan(xSpan(geometry, 533, 534) * 0.5);
    geometry.dispose();
  });

  it('rotate 真的生效（扭转塔）：段间旋转会改变几何顶点', () => {
    const straight = massingPlan(tower({
      id: 'way/twist', height: 400, kind: 'office',
      massing: { tiers: [{ bottom: 0, top: 400, scale: 1 }] },
    }));
    const twisted = massingPlan(tower({
      id: 'way/twist', height: 400, kind: 'office',
      massing: { tiers: [{ bottom: 0, top: 200, scale: 1 }, { bottom: 200, top: 400, scale: 1, rotate: 45 }] },
    }));
    expect(straight.rings.some(ring => ring.rotate !== 0)).toBe(false);
    expect(twisted.rings.some(ring => Math.abs(ring.rotate - 45) < 1e-6)).toBe(true);
    const a = buildingGeometry(tower({
      id: 'way/twist', height: 400, kind: 'office',
      massing: { tiers: [{ bottom: 0, top: 400, scale: 1 }] },
    }));
    const b = buildingGeometry(tower({
      id: 'way/twist', height: 400, kind: 'office',
      massing: { tiers: [{ bottom: 0, top: 200, scale: 1 }, { bottom: 200, top: 400, scale: 1, rotate: 45 }] },
    }));
    expect([...a.getAttribute('position').array]).not.toEqual([...b.getAttribute('position').array]);
    a.dispose(); b.dispose();
  });

  it('twist 从 fromTier 起按段累加，且落在 ±180° 内', () => {
    const plan = massingPlan(tower({
      id: 'way/qianhai', height: 300, kind: 'office',
      massing: {
        tiers: [
          { bottom: 0, top: 100, scale: 1 },
          { bottom: 100, top: 200, scale: 1 },
          { bottom: 200, top: 300, scale: 1 },
        ],
        twist: { totalDeg: 45, fromTier: 1 },
      },
    }));
    const rotates = plan.rings.map(ring => ring.rotate);
    expect(rotates.every(rotate => Math.abs(rotate) <= 180)).toBe(true);
    expect(Math.max(...rotates)).toBeGreaterThan(20);
  });

  it('显式 massing 压过旧的 profile 收分（照片分析优先）', () => {
    const building = tower({ id: 'way/both', height: 200, kind: 'office', massing: { tiers: [{ bottom: 0, top: 200, scale: 1 }] } });
    const profile: [number, number][] = [[0, 1], [200, 0.2]];
    const geometry = buildingGeometry(building, profile);
    // profile 会把顶部收到 0.2×40=8m；显式 tiers 是直筒 → 顶部仍是 40m。
    expect(xSpan(geometry, 199, 200)).toBeGreaterThan(30);
    geometry.dispose();
  });

  it('碰撞顶点逐项等于渲染顶点（loft 之后仍然同源）', () => {
    const building = tower({ id: 'way/landmark', height: 599.1, kind: 'office', massing: pingAnMassing });
    const geometry = buildingGeometry(building);
    const arrays = colliderArrays(geometry);
    expect(arrays.vertices).toEqual(geometry.getAttribute('position').array);
    expect(arrays.indices.length % 3).toBe(0);
    geometry.dispose();
  });

  it('墙面法线朝外（loft 绕序正确；否则从街上看是镂空的）', () => {
    const building = tower({ id: 'way/normals', height: 168, kind: 'office' });
    const geometry = buildingGeometry(building);
    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');
    let walls = 0;
    for (let triangle = 0; triangle < position.count / 3; triangle++) {
      const cx = (position.getX(triangle * 3) + position.getX(triangle * 3 + 1) + position.getX(triangle * 3 + 2)) / 3;
      const cz = (position.getZ(triangle * 3) + position.getZ(triangle * 3 + 1) + position.getZ(triangle * 3 + 2)) / 3;
      const ny = normal.getY(triangle * 3);
      // 水平法线（墙面）：必须与"从轮廓中心指向三角形"同向。
      if (Math.abs(ny) > 0.5) continue;
      walls++;
      const nx = normal.getX(triangle * 3), nz = normal.getZ(triangle * 3);
      const outward = (cx - 20) * nx + (cz - 20) * nz;
      expect(outward).toBeGreaterThan(0);
    }
    expect(walls).toBeGreaterThan(8);
    geometry.dispose();
  });
});

describe('形体语法：真实场景的三角预算', () => {
  it('福田 ≤45 万三角、南山 5×5 ≤200 万（LOD0 立面 + 屋顶）', () => {
    const futian = parseCityData(rawScene('futian'));
    const futianChunks = facadeChunks(futian);
    const futianFacade = futianChunks.reduce((sum, chunk) => sum + triangleCount(chunk.geometry), 0);
    const futianRoof = triangleCount(roofGeometry(futian.buildings, landmarkProfiles(futian)));
    futianChunks.forEach(chunk => chunk.geometry.dispose());
    console.info('futian triangles', { facade: futianFacade, roof: futianRoof, total: futianFacade + futianRoof });
    expect(futianFacade + futianRoof).toBeLessThanOrEqual(450_000);

    const nanshan = parseCityData(rawScene('nanshan'));
    const chunks = facadeChunks(nanshan);
    const facade = chunks.reduce((sum, chunk) => sum + triangleCount(chunk.geometry), 0);
    const roof = triangleCount(roofGeometry(nanshan.buildings, landmarkProfiles(nanshan)));
    chunks.forEach(chunk => chunk.geometry.dispose());
    console.info('nanshan triangles', { facade, roof, total: facade + roof });
    expect(facade + roof).toBeLessThanOrEqual(2_000_000);
  });

  it('福田 >100m 的楼形体互不相同（≥ 一半是独特组合）', () => {
    const futian = parseCityData(rawScene('futian'));
    const tall = futian.buildings.filter(building => building.height >= 100);
    expect(tall.length).toBeGreaterThan(30);
    const shapes = new Set(tall.map(building => {
      const plan = massingPlan(building);
      return `${plan.tiers.map(tier => tier.scale.toFixed(2)).join('/')}|${plan.crown?.form ?? '-'}|${plan.crown?.scale.toFixed(2) ?? '-'}`;
    }));
    expect(shapes.size).toBeGreaterThanOrEqual(Math.ceil(tall.length * 0.5));
  });

  it('福田楼体没有被整体缩小（上一版负零 bug 的回归守卫）', () => {
    const futian = parseCityData(rawScene('futian'));
    // 抽一栋 24m 以上的普通楼：底段水平跨度必须 ≈ 原始轮廓（外扩/收缩都在形体规则内）。
    const sample = futian.buildings.find(building => building.height > 60 && building.height < 120 && !building.massing)!;
    const geometry = buildingGeometry(sample);
    const span = xSpan(geometry, 0, 1);
    const footprint = footprintScale(sample);
    const xs = sample.rings[0]!.map(point => point[0]);
    const width = (Math.max(...xs) - Math.min(...xs)) * footprint;
    // 底段可以因裙房外扩而更宽（≤1.15 倍），但绝不能被缩到 0.4 倍。
    expect(span).toBeGreaterThan(width * 0.95);
    expect(span).toBeLessThan(width * 1.16);
    geometry.dispose();
  });
});

describe('无 tiers 的显式 massing（收分地标的附加件开关）', () => {
  const spring: CityBuilding = {
    id: 'way/529272473', name: '春笋', height: 392.5, heightSource: 'ctbuh',
    kind: 'office', rings: [[[0, 0], [40, 0], [40, 40], [0, 40]]],
  };
  const explicit: CityBuilding = {
    ...spring,
    massing: {
      source: 'photo',
      crown: { form: 'none', height: 0, scale: 1 },
      spire: { height: 0, radius: 1 },
      fin: { count: 0, depth: 0 },
      roofMast: false,
    },
  };

  it('hash 兜底会给锥形塔补冠/桅杆/竖鳍', () => {
    const plan = massingPlan(spring);
    expect(plan.source).toBe('hash');
    expect(plan.fins).not.toBeNull();
    expect(plan.spire).not.toBeNull();
  });

  it('显式写 0 后三件附加件都被压掉（楼体仍走 profile 收分）', () => {
    const plan = massingPlan(explicit);
    expect(plan.fins).toBeNull();
    expect(plan.spire).toBeNull();
    expect(plan.crown).toBeNull();
    // 楼体环列没有变：显式 massing 只覆盖附加件，不替换收分/退台。
    expect(plan.tiers.map(tier => tier.top)).toEqual(massingPlan(spring).tiers.map(tier => tier.top));
  });

  it('roofMast:false 真的少画桅杆（屋顶几何三角更少）', () => {
    const withMast = triangleCount(roofGeometry([spring], landmarkProfiles({ interiors: [] } as never)));
    const noMast = triangleCount(roofGeometry([explicit], landmarkProfiles({ interiors: [] } as never)));
    expect(noMast).toBeLessThan(withMast);
  });
});
