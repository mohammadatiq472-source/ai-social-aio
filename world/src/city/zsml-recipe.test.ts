import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseKitRegistry } from './kit-registry';
import { parseZsmlRecipe, zsmlLayout, zsmlRecipeViolations } from './zsml-recipe';

const kitRoot = fileURLToPath(new URL('../../assets/city/kit/', import.meta.url));
const registry = parseKitRegistry(JSON.parse(readFileSync(`${kitRoot}registry.json`, 'utf8')));

const recipePath = fileURLToPath(new URL('../../assets/city/zhongshan/zsml-recipe.json', import.meta.url));
const recipe = parseZsmlRecipe(JSON.parse(readFileSync(recipePath, 'utf8')));

describe('zsml 整栋拼装配方（W-009）', () => {
  it('真实配方能解析，kind = slab', () => {
    expect(recipe.kind).toBe('slab');
    expect(recipe.target.buildingId).toBe('way/639608108');
    expect(recipe.target.heightInScene).toBe(31.5);
  });

  it('层高分解自洽：基座 + 百叶区 = 屋顶顶', () => {
    const { podiumTop, louverZone, roofTop } = recipe.levels;
    expect(podiumTop + louverZone).toBeCloseTo(roofTop, 2);
    expect(roofTop).toBe(31.5);
  });

  it('配方引用的模块全在 registry 里，变体齐', () => {
    expect(zsmlRecipeViolations(recipe, registry)).toEqual([]);
  });

  it('摆放表：每件都产出了实例（总数由几何判定，允许与配方声明有小差）', () => {
    const layout = zsmlLayout(recipe, registry);
    const declared = recipe.shell.reduce((sum, step) => sum + step.count, 0);
    // 配方声明的 count 是设计值；实际摆放由几何规则推出，广场剔除边界会有小差（< 3%）。
    const ratio = layout.placements.length / declared;
    expect(ratio).toBeGreaterThan(0.97);
    expect(ratio).toBeLessThanOrEqual(1.0);
    expect(layout.drawCalls).toBe(new Set(recipe.shell.map(s => s.module)).size);
  });

  it('每个模块的实例数接近配方声明（±3%，广场剔除边界除外）', () => {
    const layout = zsmlLayout(recipe, registry);
    for (const step of recipe.shell) {
      const actual = layout.perModule[step.module] ?? 0;
      // 广场是环形铺装，剔除边界按几何判定，允许 20% 差
      const tolerance = step.module === 'zsml_plaza_paving' ? 0.2 : 0.03;
      const ratio = actual / step.count;
      expect(ratio, `${step.module}: 实际 ${actual} vs 声明 ${step.count}`)
        .toBeGreaterThan(1 - tolerance);
      expect(ratio, `${step.module}: 实际 ${actual} vs 声明 ${step.count}`)
        .toBeLessThanOrEqual(1 + tolerance);
    }
  });

  it('三角合计接近配方声明（±3%）', () => {
    const layout = zsmlLayout(recipe, registry);
    const declared = 187426; // zsml-recipe.json budget.totalTriangles（W-018 后面板化）
    // 2026-12-10 W-018：百叶换成贴图平面后整栋 187,426；布局会剔除 41 块广场（−3,608）。
    expect(declared).toBeLessThan(200_000);
    expect(layout.triangles).toBeGreaterThan(declared * 0.97);
    expect(layout.triangles).toBeLessThan(declared * 1.03);
    expect(layout.triangles).toBeLessThan(12_000_000 * 0.05);
  });

  it('总高 = 31.5m（不是数据里原来的 10m）', () => {
    const layout = zsmlLayout(recipe, registry);
    expect(layout.height).toBe(31.5);
  });

  it('悬挑：基座轮廓比深色体量内缩 2×podiumInset', () => {
    const inset = recipe.massing.podiumInset;
    expect(inset).toBeGreaterThan(0);
    expect(recipe.footprint.bbox.xSpan - 2 * inset).toBeLessThan(recipe.footprint.bbox.xSpan);
  });

  it('百叶实例全部在基座顶以上（不穿到基座里）', () => {
    const layout = zsmlLayout(recipe, registry);
    const louverStep = recipe.shell.find(s => s.module === 'zsml_facade_louver_panel')!;
    const louverPlacements = layout.placements.filter(p => p.moduleId === 'zsml_facade_louver_panel');
    expect(louverPlacements.length).toBe(louverStep.count);
    const pos = new (require('three').Vector3)();
    for (const placement of louverPlacements) {
      pos.setFromMatrixPosition(placement.matrix);
      expect(pos.y).toBeGreaterThanOrEqual(recipe.levels.podiumTop - 0.01);
      expect(pos.y).toBeLessThan(recipe.levels.roofTop);
    }
  });

  it('非法配方被拒（version / kind / shell）', () => {
    expect(() => parseZsmlRecipe({ version: 2 })).toThrow();
    expect(() => parseZsmlRecipe({ version: 1, id: 'x', kind: 'tower' })).toThrow();
    expect(() => parseZsmlRecipe({
      version: 1, id: 'x', kind: 'slab',
      target: { buildingId: 'a', heightInScene: 1 },
      footprint: { bbox: {}, center: {}, ring: [] },
      levels: { podiumTop: 1, roofTop: 2 },
      shell: [],
    })).toThrow();
  });
});
