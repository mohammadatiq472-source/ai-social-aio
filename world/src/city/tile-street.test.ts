import { describe, expect, it } from 'vitest';
import type { CityData } from './data';
import { tileStreetPlacements } from './runtime';

/**
 * W-022 兜底的最小契约：瓦片路径没有 roads 时，用 index.street.placements 当设施点位。
 * 只保留 props 层认识的种类（lamp/bench/tree/…）；sign 跳过，variant 固定 0。
 *
 * **契约变更（W-034）**：tree 从"跳过"改为"保留"——tree 已是设施种类（`INSTANCED_KINDS`），
 * 兜底路径也应带上它；sign 仍跳过。
 */
describe('tileStreetPlacements（W-022 瓦片路径兜底）', () => {
  it('只保留设施层认识的种类，保留坐标与 yaw，variant=0', () => {
    const data = {
      street: {
        placements: [
          { kind: 'lamp', x: 1, z: 2, yaw: 0.5 },
          { kind: 'bench', x: 3, z: 4, yaw: 1.5 },
          { kind: 'tree', x: 5, z: 6, yaw: 0 },
          { kind: 'sign', x: 7, z: 8, yaw: 0 },
        ],
      },
    } as unknown as CityData;
    const out = tileStreetPlacements(data);
    expect(out).toEqual([
      { kind: 'lamp', x: 1, z: 2, yaw: 0.5, variant: 0 },
      { kind: 'bench', x: 3, z: 4, yaw: 1.5, variant: 0 },
      { kind: 'tree', x: 5, z: 6, yaw: 0, variant: 0 },
    ]);
  });

  it('没有 placements 时返回空数组（不抛）', () => {
    const data = { street: {} } as unknown as CityData;
    expect(tileStreetPlacements(data)).toEqual([]);
  });
});
