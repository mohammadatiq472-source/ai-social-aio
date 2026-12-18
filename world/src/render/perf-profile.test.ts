import { describe, expect, it } from 'vitest';
import { DESKTOP_BUDGET, MOBILE_BUDGET, budgetFor } from './perf-profile';

describe('性能档位预算', () => {
  it('桌面档是移动档的 20 倍以上（不再按手机安全值做资产）', () => {
    expect(DESKTOP_BUDGET.buildingTriangles).toBeGreaterThanOrEqual(MOBILE_BUDGET.buildingTriangles * 20);
    expect(DESKTOP_BUDGET.sceneTriangles).toBeGreaterThanOrEqual(MOBILE_BUDGET.sceneTriangles * 20);
  });

  it('档位可查，且桌面阴影贴图 ≥ 移动档 4 倍', () => {
    expect(budgetFor('desktop')).toBe(DESKTOP_BUDGET);
    expect(budgetFor('mobile')).toBe(MOBILE_BUDGET);
    expect(DESKTOP_BUDGET.shadowMapSize).toBeGreaterThanOrEqual(MOBILE_BUDGET.shadowMapSize * 4);
  });

  it('数值关系自洽：单栋 ≤ 街块 ≤ 场景；drawCall 桌面 ≥ 移动 4 倍', () => {
    for (const budget of [DESKTOP_BUDGET, MOBILE_BUDGET]) {
      expect(budget.buildingTriangles).toBeLessThanOrEqual(budget.blockTriangles);
      expect(budget.blockTriangles).toBeLessThanOrEqual(budget.sceneTriangles);
      expect(budget.heroTriangles).toBeGreaterThanOrEqual(budget.buildingTriangles);
    }
    expect(DESKTOP_BUDGET.drawCalls).toBeGreaterThanOrEqual(MOBILE_BUDGET.drawCalls * 4);
  });
});