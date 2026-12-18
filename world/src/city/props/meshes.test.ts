import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { KitRegistry } from '../kit-registry';
import { PROP_TRIANGLE_BUDGET, type PropMeshKind } from './meshes';

const registry = JSON.parse(readFileSync(
  new URL('../../../assets/city/kit/registry.json', import.meta.url), 'utf-8')) as KitRegistry;

const KINDS: PropMeshKind[] = ['lamp', 'pole', 'bin', 'hydrant', 'bench'];

describe('street 组件预算合同（代码几何已迁 Blender，2026-11-26 T-034）', () => {
  it('注册表里五个 street 模块都存在且目录/类别正确', () => {
    for (const kind of KINDS) {
      const module = registry.modules[kind]!;
      expect(module, kind).toBeTruthy();
      expect(module.category, kind).toBe('street');
      expect(Object.keys(module.file).length, kind).toBeGreaterThan(0);
      for (const file of Object.values(module.file)) expect(file.startsWith(`street/${kind}/`), file).toBe(true);
    }
  });

  it('每个变体的三角数不超过预算（120/160/120/100/80）', () => {
    for (const kind of KINDS) {
      expect(registry.modules[kind]!.triangles, kind).toBeLessThanOrEqual(PROP_TRIANGLE_BUDGET[kind]);
    }
    expect(PROP_TRIANGLE_BUDGET).toEqual({ lamp: 120, pole: 160, bin: 120, hydrant: 100, bench: 80 });
  });

  it('垃圾桶保留 4 个变体（蓝/灰两色 × 两种排布），其它种类单变体', () => {
    expect(Object.keys(registry.modules['bin']!.file).sort()).toEqual(['v1', 'v2', 'v3', 'v4']);
    for (const kind of ['lamp', 'pole', 'hydrant', 'bench'] as const) {
      expect(Object.keys(registry.modules[kind]!.file), kind).toEqual(['v1']);
    }
  });
});