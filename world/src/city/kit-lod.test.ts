import { describe, expect, it } from 'vitest';
import {
  lodLevelForDistance, LOD_VARIANTS, parseKitRegistry, pickKitVariant, pickLodVariant,
} from './kit-registry';

/** 三档 LOD 模块样本（圈椅 2000/798/500）。 */
const lodModule = {
  category: 'ground' as const,
  fits: [] as never[],
  budget: 2000,
  file: {
    v1: 'interior/zsml_chair_round/v1.glb',
    v2: 'interior/zsml_chair_round/v2.glb',
    v3: 'interior/zsml_chair_round/v3.glb',
  },
  triangles: 2000,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [0.66, 0.9, 0.69] as [number, number, number] },
  lod: { v1: 2000, v2: 798, v3: 500 },
};

function registryWith(module: Record<string, unknown>) {
  return parseKitRegistry({ version: 2, modules: { zsml_chair_round: module } });
}

describe('LOD 档位选择（2026-12-09）', () => {
  it('距离阈值：≤12m 近档、≤24m 中档、>24m 远档（按中山纪念图书馆实测定）', () => {
    // 阈值依据：房间 75×146m，62 件家具离进门落点 18.4–21.0m（中位 19.8m）。
    // 原来的 3/9m 会让全部家具落进远档，H3.5 高模白做。
    expect(lodLevelForDistance(0)).toBe(0);
    expect(lodLevelForDistance(12)).toBe(0);
    expect(lodLevelForDistance(12.01)).toBe(1);
    expect(lodLevelForDistance(19.8)).toBe(1);   // 进门默认落在中档
    expect(lodLevelForDistance(24)).toBe(1);
    expect(lodLevelForDistance(24.01)).toBe(2);
    expect(lodLevelForDistance(100)).toBe(2);
  });

  it('三个档各自选到对应变体与面数', () => {
    const reg = registryWith(lodModule);
    const module = reg.modules.zsml_chair_round!;
    expect(pickLodVariant(module, 0, 0)).toEqual({
      variant: 'v1', file: 'interior/zsml_chair_round/v1.glb', triangles: 2000,
    });
    expect(pickLodVariant(module, 1, 0)).toEqual({
      variant: 'v2', file: 'interior/zsml_chair_round/v2.glb', triangles: 798,
    });
    expect(pickLodVariant(module, 2, 0)).toEqual({
      variant: 'v3', file: 'interior/zsml_chair_round/v3.glb', triangles: 500,
    });
  });

  it('非 LOD 模块回退到 hash 选变体，行为与改动前一致', () => {
    const plain = registryWith({
      category: 'ground',
      fits: [],
      budget: 600,
      file: { v1: 'ground/a/v1.glb', v2: 'ground/a/v2.glb' },
      triangles: 240,
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    });
    const module = plain.modules.zsml_chair_round!;
    expect(module.lod).toBeUndefined();
    const byHash = pickKitVariant(module, 7);
    const byLod = pickLodVariant(module, 0, 7);
    expect(byLod.variant).toBe(byHash.variant);
    expect(byLod.file).toBe(byHash.file);
    expect(byLod.triangles).toBe(240);
  });

  it('缺档时向下找（只有 v1+v3 时，中档取 v3）', () => {
    const sparse = registryWith({
      ...lodModule,
      file: { v1: 'interior/a/v1.glb', v3: 'interior/a/v3.glb' },
      lod: { v1: 2000, v3: 500 },
    });
    const module = sparse.modules.zsml_chair_round!;
    expect(pickLodVariant(module, 1, 0).variant).toBe('v3');
    expect(pickLodVariant(module, 1, 0).triangles).toBe(500);
  });

  it('lod 字段被解析器保留；非法值被丢弃', () => {
    const reg = registryWith(lodModule);
    expect(reg.modules.zsml_chair_round!.lod).toEqual({ v1: 2000, v2: 798, v3: 500 });

    const bad = registryWith({ ...lodModule, lod: { v1: -5, v2: 'x', v3: 500 } });
    expect(bad.modules.zsml_chair_round!.lod).toEqual({ v3: 500 });
  });

  it('LOD_VARIANTS 顺序是 近→远', () => {
    expect([...LOD_VARIANTS]).toEqual(['v1', 'v2', 'v3']);
  });
});
