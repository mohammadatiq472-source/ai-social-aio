import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILDING_CATEGORIES } from './facade-grammar';
import {
  KIT_BUDGET, KIT_CATEGORIES, KIT_TRIANGLES, kitBudgetViolations, kitCategory, kitRegistryViolations,
  parseKitRegistry, pickKitVariant,
} from './kit-registry';

const module = {
  file: { v1: 'shopfront_a/v1.glb', v2: 'shopfront_a/v2.glb' },
  triangles: 420,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [3, 4, 1] as [number, number, number] },
};

describe('kit 注册表', () => {
  it('空表是合法状态（程序化 kit 继续工作）', () => {
    expect(parseKitRegistry({ version: 1, modules: {} })).toEqual({ version: 1, modules: {} });
  });

  it('模块校验：变体路径/三角/包围盒', () => {
    const registry = parseKitRegistry({ version: 1, modules: { shopfront_a: module } });
    expect(registry.modules.shopfront_a!.triangles).toBe(420);
    expect(() => parseKitRegistry({ version: 1, modules: { bad: { ...module, file: {} } } })).toThrow();
    expect(() => parseKitRegistry({ version: 1, modules: { bad: { ...module, file: { v1: 'a\\b.glb' } } } })).toThrow();
    expect(() => parseKitRegistry({ version: 1, modules: { bad: { ...module, bounds: { min: [0, 0], max: [1, 1, 1] } } } })).toThrow();
  });

  it('变体选择确定且落在变体集合里', () => {
    const registry = parseKitRegistry({ version: 1, modules: { shopfront_a: module } });
    const first = pickKitVariant(registry.modules.shopfront_a!, 12345);
    const again = pickKitVariant(registry.modules.shopfront_a!, 12345);
    expect(again).toEqual(first);
    expect(['v1', 'v2']).toContain(first.variant);
    expect(first.file).toContain(first.variant);
  });

  it('类别推断与预算检查', () => {
    expect(kitCategory('shopfront_a')).toBe('streetfront');
    expect(kitCategory('tower_crown_pafc')).toBe('hero');
    expect(kitCategory('roof_tank')).toBe('roof');
    expect(kitCategory('misc_bench')).toBe('prop');
    const over = parseKitRegistry({ version: 1, modules: { shopfront_a: { ...module, triangles: KIT_TRIANGLES.streetfront + 1 } } });
    expect(kitBudgetViolations(over).length).toBe(1);
    const fine = parseKitRegistry({ version: 1, modules: { shopfront_a: module } });
    expect(kitBudgetViolations(fine)).toEqual([]);
  });
});
/** v2 模块样本。 */
const v2module = {
  category: 'facade' as const,
  fits: ['tower', 'office'] as const,
  budget: 1_200,
  preview: 'catalog/facade_fin.png',
  file: { v1: 'facade/facade_fin/v1.glb' },
  triangles: 96,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [3, 4, 1] as [number, number, number] },
};

describe('kit 注册表 v2（M0）', () => {
  it('v2：category / fits / budget / preview 原样保留，文件路径带类别子目录', () => {
    const registry = parseKitRegistry({ version: 2, modules: { facade_fin: v2module } });
    expect(registry.version).toBe(2);
    const module = registry.modules.facade_fin!;
    expect(module.category).toBe('facade');
    expect(module.fits).toEqual(['tower', 'office']);
    expect(module.budget).toBe(1_200);
    expect(module.preview).toBe('catalog/facade_fin.png');
    expect(module.file.v1).toBe('facade/facade_fin/v1.glb');
  });

  it('v2：类别 / fits / budget 不合法都拒绝', () => {
    expect(() => parseKitRegistry({ version: 2, modules: { x: { ...v2module, category: 'misc' } } })).toThrow(/category/);
    expect(() => parseKitRegistry({ version: 2, modules: { x: { ...v2module, fits: ['villa'] } } })).toThrow(/fits/);
    expect(() => parseKitRegistry({ version: 2, modules: { x: { ...v2module, budget: 0 } } })).toThrow(/budget/);
  });

  it('v1 兼容：category 按 id 推断、budget 按目录表、fits 为空', () => {
    const registry = parseKitRegistry({ version: 1, modules: { shopfront_a: { ...v2module, category: undefined, fits: undefined, budget: undefined, preview: undefined, file: { v1: 'shopfront_a/v1.glb' } } } });
    expect(registry.version).toBe(1);
    const module = registry.modules.shopfront_a!;
    expect(module.category).toBe('ground');
    expect(module.budget).toBe(KIT_BUDGET.ground);
    expect(module.fits).toEqual([]);
    expect(module.preview).toBeUndefined();
  });

  it('文件缺失：kitRegistryViolations 报出来', () => {
    const registry = parseKitRegistry({ version: 2, modules: { facade_fin: v2module } });
    expect(kitRegistryViolations(registry, () => true)).toEqual([]);
    const problems = kitRegistryViolations(registry, () => false);
    expect(problems.length).toBe(1);
    expect(problems[0]).toContain('facade/facade_fin/v1.glb');
  });

  it('超预算：用模块自己的 budget（v2 可覆盖目录默认值）', () => {
    const custom = parseKitRegistry({ version: 2, modules: { facade_fin: { ...v2module, budget: 50 } } });
    expect(kitBudgetViolations(custom)[0]).toContain('50');
    // 默认按类别查表
    const over = parseKitRegistry({ version: 2, modules: { roof_solar: { ...v2module, category: 'roof', budget: KIT_BUDGET.roof, triangles: KIT_BUDGET.roof + 1 } } });
    expect(kitBudgetViolations(over).length).toBe(1);
  });

  it('真实 registry.json：v2、类别合法、fits 合法、文件都在、全部在预算内', () => {
    const kitRoot = fileURLToPath(new URL('../../assets/city/kit/', import.meta.url));
    const registry = parseKitRegistry(JSON.parse(readFileSync(`${kitRoot}registry.json`, 'utf8')));
    expect(registry.version).toBe(2);
    const ids = Object.keys(registry.modules);
    expect(ids.length).toBeGreaterThanOrEqual(7);
    for (const [id, module] of Object.entries(registry.modules)) {
      expect(KIT_CATEGORIES, id).toContain(module.category);
      for (const fit of module.fits ?? []) expect(BUILDING_CATEGORIES, id).toContain(fit);
      expect(module.triangles, id).toBeLessThanOrEqual(module.budget!);
      for (const file of Object.values(module.file)) {
        expect(existsSync(`${kitRoot}${file}`), `${id}: ${file}`).toBe(true);
        // 2026-11-28 T-139：室内家具 of_ 按任务写域放在 interior/ 目录，类别仍记 ground（运行时按前缀选件）。
        // 旧 → 新：所有模块都在 <category>/ 下 → of_ 额外允许 interior/。
        // 2026-12-09 W-004：中山纪念图书馆内部件 zsml_ 同一约定（同为室内家具、类别记 ground、文件在 interior/）。
        // 运行时选件只看 id 前缀（runtime.ts 的 of_ 过滤），目录不参与选件，所以这里放宽不改变任何行为。
        // 2026-12-18 Batch 3：三类可走室内 rm_*（22 件）同为室内家具/壳体、类别记 ground、文件在 interior/。
        const interiorFurniture = id.startsWith('of_') || id.startsWith('zsml_') || id.startsWith('rm_');
        expect(file.startsWith(`${module.category}/`) || (interiorFurniture && file.startsWith('interior/')),
          `${id}: 路径应在 ${module.category}/ 下`).toBe(true);
      }
    }
    expect(kitRegistryViolations(registry, path => existsSync(`${kitRoot}${path}`))).toEqual([]);
  });
});
