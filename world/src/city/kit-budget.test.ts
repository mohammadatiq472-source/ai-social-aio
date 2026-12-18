import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCityData } from './data';
import { parseKitRegistry } from './kit-registry';
import { placementTriangles, towerKitBuilder, villageKitBuilder } from './kit-builders';
import {
  allocateKitBudget, KIT_BUDGET, KitBudgetPlanner, kitUnitsFromLayout, placementOwners, type KitUnit,
} from './kit-budget';

const unit = (id: string, x: number, z: number, triangles = 1000, groups = [`g${id}#v1`]): KitUnit =>
  ({ id, center: [x, z], triangles, groups });

describe('全城预算分配 kit-budget', () => {
  it('按距离升序贪心、用满三角预算、超额降 LOD 再降体块', () => {
    const units = [
      unit('near', 10, 0, 3000),
      unit('mid', 0, 500, 1000),
      unit('far', 0, 900, 1000),
      unit('edge', 0, 300, 500),
    ];
    // 预算压到 3650：near+edge 用掉 3500，mid 走 LOD（150），far 体块 —— 用预算而非半径来分档。
    const allocation = allocateKitBudget(units, [0, 0], { triangleBudget: 3650 });
    expect([...allocation.high].sort()).toEqual(['edge', 'near']);
    expect([...allocation.lod]).toEqual(['mid']);
    expect(allocation.counts.body).toBe(1);
    expect(allocation.triangles).toBe(3650);
    expect(allocation.drawCalls).toBe(2);
    expect(allocateKitBudget(units, [0, 0], { triangleBudget: 3650 })).toEqual(allocation);
  });

  it('预算/组数用满后落回体块；组数上限生效', () => {
    const heavy = Array.from({ length: 15 }, (_, index) => unit(`h${index}`, index * 10, 0, 400_000, [`m${index}#v1`]));
    const allocation = allocateKitBudget(heavy, [0, 0]);
    expect(allocation.triangles).toBeLessThanOrEqual(KIT_BUDGET.triangleBudget * KIT_BUDGET.safety);
    // 用满预算后，超出的楼降 LOD 或体块（highRadius 放开后先降 LOD，仍不够再落体块）。
    expect(allocation.counts.lod + allocation.counts.body).toBeGreaterThan(0);
    const grouped = Array.from({ length: 5 }, (_, index) => unit(`g${index}`, index, 0, 10, Array.from({ length: 200 }, (_, k) => `m${index}_${k}#v1`)));
    const capped = allocateKitBudget(grouped, [0, 0], { drawCallBudget: 400 });
    expect(capped.drawCalls).toBeLessThanOrEqual(400);
  });

  it('玩家移动 ≥150m 才重分配', () => {
    const planner = new KitBudgetPlanner([unit('a', 0, 0), unit('b', 0, 900)]);
    expect(planner.update([0, 0])).not.toBeNull();
    expect(planner.update([100, 0])).toBeNull();
    expect(planner.update([160, 0])).not.toBeNull();
  });

  it('真实福田：归属法逐项等于整城布局三角；出生点按距离填满预算 ≤500 万、城中村并入高模', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const registry = parseKitRegistry(JSON.parse(readFileSync(
      new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8')));
    const tower = towerKitBuilder.layout(data, registry);
    const village = villageKitBuilder.layout(data, registry);
    // 测试里没有 GLB 资产 → 用 registry 的模块级成本（塔楼 v10 低模的真实成本要接线时传 assets）。
    const cost = placementTriangles(registry);
    const towerUnits = kitUnitsFromLayout(tower, data, cost);
    const villageUnits = kitUnitsFromLayout(village, data, cost);
    const sum = (units: readonly KitUnit[]) => units.reduce((total, item) => total + item.triangles, 0);
    const placementSum = (layout: { placements: readonly { moduleId: string; variant: string }[] }) =>
      layout.placements.reduce((total, placement) => total + cost(placement as never), 0);
    console.log('[kit-budget/futian]', JSON.stringify({
      tower: { units: towerUnits.length, attributed: sum(towerUnits), placements: placementSum(tower), layoutStats: tower.stats.triangles },
      village: { units: villageUnits.length, attributed: sum(villageUnits), placements: placementSum(village), layoutStats: village.stats.triangles },
    }));
    // 归属完备：每件组件都落到某栋楼上（允许 ≤0.5% 的零散件落空），runtime 按档过滤摆放表就用 owner。
    for (const layout of [tower, village]) {
      const owners = placementOwners(layout, data);
      expect(owners).toHaveLength(layout.placements.length);
      const loose = owners.filter(owner => owner === null).length;
      expect(loose).toBeLessThanOrEqual(layout.placements.length * 0.005);
    }
    expect(sum(towerUnits)).toBeGreaterThanOrEqual(placementSum(tower) * 0.995);
    expect(sum(villageUnits)).toBeGreaterThanOrEqual(placementSum(village) * 0.995);

    const sx = data.spawn[0], sz = data.spawn[2];
    const spawn = [sx, sz] as const;
    const allocation = allocateKitBudget([...towerUnits, ...villageUnits], spawn);
    expect(allocation.triangles).toBeLessThanOrEqual(KIT_BUDGET.triangleBudget * KIT_BUDGET.safety);
    expect(allocation.counts.high).toBeGreaterThan(0);
    for (const id of allocation.high) {
      const match = [...towerUnits, ...villageUnits].find(item => item.id === id)!;
      expect(Math.hypot(match.center[0] - spawn[0], match.center[1] - spawn[1])).toBeLessThanOrEqual(KIT_BUDGET.highRadius);
    }
    // 用户 2026-11-30：城中村并入预算（不再一刀切体块）——预算够时岗厦村也应进高模。
    expect([...allocation.high].some(id => villageUnits.some(item => item.id === id))).toBe(true);
    expect(allocation.triangles).toBeLessThanOrEqual(KIT_BUDGET.triangleBudget);
    const planner = new KitBudgetPlanner([...towerUnits, ...villageUnits]);
    expect(planner.update(spawn)).not.toBeNull();
    expect(planner.update([sx + 120, sz])).toBeNull();
    expect(planner.update([sx + 200, sz])).not.toBeNull();
  });
});