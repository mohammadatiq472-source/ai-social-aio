import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityData, type CitySkylineLandmark } from './data';
import { skylineGeometry, SKYLINE } from './skyline';
import { colliderArrays } from './geometry';
import { cityLayerParts } from './runtime';
import { skylineMaterial } from './materials';

/**
 * 出界天际线远景层（赛格广场 / 深业上城 / 大疆天空之城 / 前海世茂）。
 *
 * 锁的是这一层的三条边界：**空数据不建**、**纯视觉不进碰撞**、**三角预算内且确定性**。
 * 另外锁一个数据陷阱：`rings` 既可能是世界坐标也可能是局部坐标（见 `skyline.ts#resolveRings`）。
 */

const SQUARE: [number, number][] = [[-20, -20], [20, -20], [20, 20], [-20, 20]];

function landmark(overrides: Partial<CitySkylineLandmark> & { id: string; center: [number, number] }): CitySkylineLandmark {
  return {
    name: overrides.id,
    height: 300,
    rings: [SQUARE.map(([x, z]) => [x, z] as [number, number])],
    ...overrides,
  } as CitySkylineLandmark;
}

function data(buildings: CitySkylineLandmark[]): CityData {
  // 只造这一层需要的最小数据：没有建筑/道路/街道（远景层不该依赖它们）。
  const raw = {
    version: 1, name: 'skyline-test', origin: [114.054, 22.54],
    bounds: [-500, -500, 500, 500], spawn: [0, 0, 0],
    buildings: [], roads: [],
    street: { placements: [], paving: [], pavingHeight: 0.12 },
    attribution: [{ label: 'fixture 数据 · CC0', url: 'https://example.com/fixture' }],
    // 校验器要求"有字段就 ≥1 栋"；空数组 = 不写字段（旧数据逐字通过）。
    ...(buildings.length ? { skylineLandmarks: buildings } : {}),
  };
  return parseCityData(raw);
}

function triangles(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  return index ? index.count / 3 : geometry.getAttribute('position').count / 3;
}

describe('出界天际线远景层', () => {
  it('没有 skylineLandmarks 就不建几何（旧数据逐字通过）', () => {
    expect(data([]).skylineLandmarks).toBeUndefined();
    const geometry = skylineGeometry(data([]));
    // `emptyGeometry()` 给的是"有 position 属性但 0 个顶点"——`hasVertices()` 判 count>0，
    // 所以 `mountSkyline()` 不会建 mesh（这条和 water/roof 的空数据路径一致）。
    expect(geometry.getAttribute('position')?.count ?? 0).toBe(0);
    geometry.dispose();
  });

  it('4 栋真实量级的地标 < 2 万三角，且合并成一个几何', () => {
    const specs = [
      landmark({ id: 'segal', center: [1700, 0], height: 355.8 }),
      landmark({ id: 'shenye', center: [200, -1200], height: 388.1 }),
      landmark({ id: 'dji', center: [400, -1200], height: 213 }),
      landmark({ id: 'qianhai', center: [-1500, 300], height: 300 }),
    ];
    const geometry = skylineGeometry(data(specs));
    expect(triangles(geometry)).toBeLessThan(20_000);
    expect(triangles(geometry)).toBeGreaterThan(0);
    // 一个几何、一个 draw call（不是每栋一份）。
    expect(geometry.groups).toHaveLength(0);
    // 顶点色是这一层唯一的"材质信息"。
    expect(geometry.getAttribute('color')).toBeDefined();
    // 坐标保留在样区外（没有为了装进 bounds 而把楼挪进来）。
    geometry.computeBoundingBox();
    expect(geometry.boundingBox!.max.x).toBeGreaterThan(500);
    expect(geometry.boundingBox!.min.x).toBeLessThan(-500);
    geometry.dispose();
  });

  it('同一份数据两次生成逐字节一致（确定性，不用 Math.random）', () => {
    const specs = [
      landmark({ id: 'segal', center: [1700, 0], height: 355.8 }),
      landmark({
        id: 'shenye', center: [200, -1200], height: 388.1,
        massing: {
          // tiers 覆盖塔身 [0, height − crown.height]，crown 占顶部 22m（数据校验器按这个断言）。
          tiers: [
            { bottom: 0, top: 300, scale: 1 },
            { bottom: 300, top: 344, scale: 0.86 },
            { bottom: 344, top: 366.1, scale: 0.7 },
          ],
          crown: { form: 'step', height: 22, scale: 0.7 },
        },
      }),
    ];
    const first = skylineGeometry(data(specs));
    const second = skylineGeometry(data(specs));
    expect([...first.getAttribute('position').array]).toEqual([...second.getAttribute('position').array]);
    expect([...first.getAttribute('color').array]).toEqual([...second.getAttribute('color').array]);
    first.dispose(); second.dispose();
  });

  it('纯视觉：不进碰撞、不进 cityLayerParts（不 bake、不挡玩家）', () => {
    const specs = [landmark({ id: 'segal', center: [1700, 0], height: 355.8 })];
    const city = data(specs);
    const geometry = skylineGeometry(city);
    // 没有直接的"bake"入口，但可以确认它不是立面批次的一部分：
    // `cityLayerParts()`（水/岸线/人行道/车）里也不该混进远景楼。
    expect(cityLayerParts(city).map(layer => layer.name)).not.toContain('city-skyline');
    // 几何本身可以被 colliderArrays 读（纯工具），但装配路径没有调用它——
    // 这里断言的是"顶点只有位置/法线/颜色，没有为碰撞加的结构"。
    expect(colliderArrays(geometry).vertices).toEqual(geometry.getAttribute('position').array);
    geometry.dispose();
  });

  it('局部坐标的 rings 会按 center 平移；世界坐标的不会被动', () => {
    // 允许 ±2m：形体语法会给 300m 的楼加一个略外扩的裙房（1.0–1.06），
    // 所以包围盒比原始轮廓宽一点是**设计行为**，不是坐标错。
    const local = skylineGeometry(data([landmark({ id: 'local', center: [1700, 0], height: 300 })]));
    local.computeBoundingBox();
    expect(Math.abs(local.boundingBox!.max.x - 1720)).toBeLessThan(2);
    expect(Math.abs(local.boundingBox!.min.x - 1680)).toBeLessThan(2);
    local.dispose();
    const world = skylineGeometry(data([
      landmark({ id: 'world', center: [1700, 0], height: 300, rings: [[[1680, -20], [1720, -20], [1720, 20], [1680, 20]]] }),
    ]));
    world.computeBoundingBox();
    expect(Math.abs(world.boundingBox!.max.x - 1720)).toBeLessThan(2);
    world.dispose();
  });

  it('远景层材质：顶点色 + 关雾（保剪影）+ 不投影（Basic 材质不吃光）', () => {
    const material = skylineMaterial();
    expect(material.vertexColors).toBe(true);
    // `fog:false`：远景层在 1.2–3.5km，吃雾会被压成"白纸板"（futian-skyline-east 实测）。
    // 它该读成雾里的深色剪影，所以关雾、由顶点色定调。改这条要同时看那张截图。
    expect(material.fog).toBe(false);
    expect(material.name).toBe('city-skyline');
    material.dispose();
    expect(SKYLINE.base[2]).toBeGreaterThan(SKYLINE.roof[2]);
  });
});
