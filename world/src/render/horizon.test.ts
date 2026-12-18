import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { CityData, Point2 } from '../city/data';
import { buildHorizon, heightP60, horizonFog, horizonHeightCap, HORIZON, inWater, suggestSpawn } from './horizon';

const load = (key: string) =>
  JSON.parse(readFileSync(new URL(`../../assets/city/${key}.json`, import.meta.url), 'utf-8')) as CityData;

describe('buildHorizon：预算与确定性', () => {
  for (const key of ['futian', 'nanshan', 'shenzhen-central', 'szbay']) {
    it(`${key}：drawCall ≤3、三角 ≤8 万`, () => {
      const layer = buildHorizon(load(key));
      expect(layer.drawCalls).toBeLessThanOrEqual(HORIZON.drawCallBudget);
      expect(layer.triangles).toBeLessThanOrEqual(HORIZON.triangleBudget);
      console.log(`[T-042] ${key} horizon triangles=${layer.triangles} drawCalls=${layer.drawCalls} blocks=${layer.blockCentroids.length}`);
      layer.dispose();
    });
  }

  it('确定性：两次构建的三角数与体块中心完全一致', () => {
    const a = buildHorizon(load('futian'));
    const b = buildHorizon(load('futian'));
    expect(a.triangles).toBe(b.triangles);
    expect(a.blockCentroids).toEqual(b.blockCentroids);
    a.dispose(); b.dispose();
  });

  it('远景体块不落进水面：szbay（整片海）没有体块', () => {
    const layer = buildHorizon(load('szbay'));
    const water = (load('szbay').water?.rings ?? []) as [number, number][][];
    for (const [x, z] of layer.blockCentroids) expect(inWater(x, z, water)).toBe(false);
    layer.dispose();
  });

  it('合成场景：水右侧半区不撒块，左侧有块', () => {
    const city = {
      bounds: [-800, -800, 800, 800] as [number, number, number, number],
      buildings: [{ rings: [[[0, 0], [40, 0], [40, 40], [0, 40]]], height: 60 }],
      water: { rings: [[[200, -3000], [3000, -3000], [3000, 3000], [200, 3000]]], level: 0 },
    } as unknown as Pick<CityData, 'bounds' | 'buildings' | 'water'>;
    const layer = buildHorizon(city as CityData);
    const water = [[[200, -3000], [3000, -3000], [3000, 3000], [200, 3000]]] as [number, number][][];
    const inSea = layer.blockCentroids.filter(([x, z]) => inWater(x, z, water));
    expect(inSea.length).toBe(0);
    expect(layer.blockCentroids.some(([x]) => x < 0)).toBe(true);
    layer.dispose();
  });
});

describe('T-050：远景体块贴地与高度上限', () => {
  const rectDist = (x: number, z: number, b: number[]) =>
    Math.hypot(Math.max(b[0]! - x, 0, x - b[2]!), Math.max(b[1]! - z, 0, z - b[3]!));

  for (const key of ['futian', 'nanshan', 'shenzhen-central']) {
    it(`${key}：每个体块底面都贴地（y = -0.15）`, () => {
      const layer = buildHorizon(load(key));
      const pos = layer.group.getObjectByName('horizon-blocks') as unknown as { geometry: { getAttribute(n: string): { array: ArrayLike<number> } } };
      const arr = pos.geometry.getAttribute('position').array;
      let minY = Infinity;
      for (let i = 1; i < arr.length; i += 3) minY = Math.min(minY, arr[i]!);
      expect(minY).toBeCloseTo(-0.15, 6);
      layer.dispose();
    });

    it(`${key}：体块顶不超过 距离上限（400m 处 = 楼高 p60，2500m 处 = 180m）`, () => {
      const data = load(key);
      const sorted = data.buildings.map((b) => b.height).sort((a, b) => a - b);
      const p60 = heightP60(sorted);
      const layer = buildHorizon(data);
      const blocks = layer.group.getObjectByName('horizon-blocks') as unknown as { geometry: { getAttribute(n: string): { array: ArrayLike<number> } } };
      const arr = blocks.geometry.getAttribute('position').array;
      // 每个盒子 36 个顶点，按顺序对应 blockCentroids
      for (let k = 0; k < layer.blockCentroids.length; k++) {
        let top = -Infinity;
        for (let v = k * 36; v < k * 36 + 36; v++) top = Math.max(top, arr[v * 3 + 1]!);
        const [cx, cz] = layer.blockCentroids[k]!;
        const dist = rectDist(cx, cz, data.bounds);
        const cap = horizonHeightCap(dist, p60);
        expect(top).toBeLessThanOrEqual(cap + 1e-6);
      }
      layer.dispose();
    });
  }
});

describe('T-050：暗像素基线（改前/改后 内圈 400–500m 块数）', () => {
  for (const key of ['shenzhen-central', 'nanshan-wide', 'qianhai', 'baoan']) {
    it(`${key}：内圈 400–500m 块数相对改前变化 ≤5%`, () => {
      const data = load(key);
      const band = (layer: { blockCentroids: Point2[] }) => {
        const [bx0, bz0, bx1, bz1] = data.bounds;
        return layer.blockCentroids.filter(([x, z]) => {
          const dx = Math.max(bx0 - x, 0, x - bx1), dz = Math.max(bz0 - z, 0, z - bz1);
          const d = Math.hypot(dx, dz);
          return d >= HORIZON.ringInner && d <= HORIZON.ringInner + 100;
        }).length;
      };
      const oldFormula = buildHorizon(data, 1, [HORIZON.blockMaxHeight]);
      const current = buildHorizon(data);
      const before = band(oldFormula);
      const after = band(current);
      const change = before === 0 ? 0 : Math.abs(after - before) / before;
      console.log(`[T-050] ${key} 内圈400-500m块数 改前=${before} 改后=${after} 变化=${(change * 100).toFixed(2)}%`);
      expect(change).toBeLessThanOrEqual(0.05);
      oldFormula.dispose();
      current.dispose();
    });
  }
});

describe('horizonFog：按对角线', () => {
  it('near = 0.35·对角线，far = 1.05·对角线', () => {
    const fog = horizonFog([-1000, -500, 1000, 500]);
    const diagonal = Math.hypot(2000, 1000);
    expect(fog.near).toBeCloseTo(diagonal * 0.35, 6);
    expect(fog.far).toBeCloseTo(diagonal * 1.05, 6);
  });
});

describe('suggestSpawn：在路口里选 500m 内楼最多的', () => {
  const roads = [
    { id: 'h', width: 14, walkway: false, points: [[-400, 0], [0, 0], [400, 0]] },
    { id: 'v', width: 14, walkway: false, points: [[0, -400], [0, 0], [0, 400]] },
  ];
  const dense = (x: number, z: number) => ({
    rings: [[[x - 10, z - 10], [x + 10, z - 10], [x + 10, z + 10], [x - 10, z + 10]]], height: 80,
  });
  const buildings = [] as ReturnType<typeof dense>[];
  for (let i = 0; i < 12; i++) buildings.push(dense(200 + (i % 4) * 12, (Math.floor(i / 4)) * 12));
  const city = { roads, buildings, spawn: [-380, 0, 0] } as unknown as Pick<CityData, 'roads' | 'buildings' | 'spawn'>;

  it('选中的点 500m 内楼数不少于其它候选，且确定性', () => {
    const pick = suggestSpawn(city as CityData);
    const again = suggestSpawn(city as CityData);
    expect(pick).toEqual(again);
    // 密集区在 (200..240, 0..24)，选中的点必须落在能覆盖它的路口顶点附近（x≈0 或 ±400 不行 -> 距离 200m 内可覆盖）
    const near = Math.hypot(pick.x - 220, pick.z - 12);
    expect(near).toBeLessThanOrEqual(500);
    expect(pick.buildings).toBeGreaterThanOrEqual(12);
  });
});

describe('T-045：南山新出生点净空', () => {
  const nanshan = load('nanshan');
  const [sx, sy, sz] = nanshan.spawn;

  it('出生点与 index.json 一致，且 y 是地面高度', () => {
    const index = JSON.parse(readFileSync(new URL('../../assets/city/nanshan/index.json', import.meta.url), 'utf-8'));
    expect(index.spawn[0]).toBeCloseTo(sx, 1);
    expect(index.spawn[2]).toBeCloseTo(sz, 1);
    expect(sy).toBe(0);
  });

  it('50m 内没有楼（楼底多边形与出生点的最近距离 > 50m）', () => {
    let best = Infinity;
    for (const b of nanshan.buildings) {
      const ring = (b.rings ?? [])[0];
      if (!ring || ring.length < 3) continue;
      for (const [x, z] of ring) best = Math.min(best, Math.hypot(x - sx, z - sz));
    }
    expect(best).toBeGreaterThan(50);
  });

  it('50m 内没有水面', () => {
    expect(inWater(sx, sz, waterRingsOf(nanshan))).toBe(false);
    // 再采样一圈确认（不只看中心点）
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      expect(inWater(sx + Math.cos(a) * 50, sz + Math.sin(a) * 50, waterRingsOf(nanshan))).toBe(false);
    }
  });
});

function waterRingsOf(city: CityData): [number, number][][] {
  return ((city.water?.rings ?? []) as [number, number][][]).filter((ring) => ring.length >= 3);
}

describe('buildHorizon：granite PBR 地坪选项', () => {
  const synthCity = {
    bounds: [-500, -500, 500, 500] as [number, number, number, number],
    buildings: [{ rings: [[[0, 0], [40, 0], [40, 40], [0, 40]]], height: 60 }],
    water: { rings: [], level: 0 },
  } as unknown as Pick<CityData, 'bounds' | 'buildings' | 'water'>;

  function makeGranite() {
    const mk = () => {
      const t = new THREE.Texture();
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(0.5, 0.5);
      return t;
    };
    return { color: mk(), normal: mk(), arm: mk() };
  }

  it('未传 granite 时保持 MeshBasicMaterial 回退且不接收阴影', () => {
    const layer = buildHorizon(synthCity);
    const ground = layer.group.getObjectByName('horizon-ground') as THREE.Mesh;
    expect(ground.material).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(ground.receiveShadow).toBe(false);
    expect(ground.position.y).toBeCloseTo(-0.15, 6);
    layer.dispose();
  });

  it('传入 granite 时用 MeshStandardMaterial 复用共享贴图，按 ~2.5m 缩放 UV 且 dispose 不释放共享贴图', () => {
    const granite = makeGranite();
    let disposedCount = 0;
    for (const tex of [granite.color, granite.normal, granite.arm]) {
      tex.addEventListener('dispose', () => { disposedCount += 1; });
    }
    const layer = buildHorizon(synthCity, { granite });
    const ground = layer.group.getObjectByName('horizon-ground') as THREE.Mesh;
    const mat = ground.material as THREE.MeshStandardMaterial;
    expect(mat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(mat.map).toBe(granite.color);
    expect(mat.normalMap).toBe(granite.normal);
    expect(mat.roughnessMap).toBe(granite.arm);
    expect(mat.aoMap).toBe(granite.arm);
    expect(mat.color.getHex()).toBe(0xaba69d);
    expect(mat.roughness).toBe(1);
    expect(mat.metalness).toBe(0);
    expect(mat.normalScale.x).toBeCloseTo(0.45, 6);
    expect(mat.normalScale.y).toBeCloseTo(0.45, 6);
    expect(mat.envMapIntensity).toBeCloseTo(0.22, 6);
    expect(ground.receiveShadow).toBe(true);
    expect(ground.position.y).toBeCloseTo(-0.15, 6);

    // 7000m 宽平面，纹理 repeat=0.5 → max UV * repeat = 7000 / 2.5 = 2800
    const uv = ground.geometry.getAttribute('uv');
    let maxU = -Infinity;
    for (let i = 0; i < uv.count; i++) maxU = Math.max(maxU, uv.getX(i));
    expect(maxU * granite.color.repeat.x).toBeCloseTo(7000 / 2.5, 4);

    // 确认未篡改共享纹理的 repeat
    expect(granite.color.repeat.x).toBe(0.5);
    expect(granite.color.repeat.y).toBe(0.5);

    layer.dispose();
    expect(disposedCount).toBe(0);

    // 6 参数兼容调用同样生效
    const layer6 = buildHorizon(synthCity, 1, undefined, -0.15, 1, { granite });
    expect((layer6.group.getObjectByName('horizon-ground') as THREE.Mesh).material).toBeInstanceOf(THREE.MeshStandardMaterial);
    layer6.dispose();
    expect(disposedCount).toBe(0);

    granite.color.dispose();
    granite.normal.dispose();
    granite.arm.dispose();
  });
});
