import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  landmarkAnchorFor, landmarkLayout, landmarkRecipeIds, landmarkRecipeViolations, parseLandmarkRecipe,
} from './landmark-recipe';
import { parseKitRegistry } from './kit-registry';
import type { CityData } from './data';

const KIT_ROOT = fileURLToPath(new URL('../../assets/city/kit/', import.meta.url));
const readJson = (path: string): unknown => JSON.parse(readFileSync(`${KIT_ROOT}${path}`, 'utf8'));

const recipe = parseLandmarkRecipe(readJson('landmark/pafc/recipe.json'));
const registry = parseKitRegistry(readJson('registry.json'));

/** 摆放表归一成可比较的数组（矩阵只取平移与绕 Y 的转角）。 */
function normalized(placements: ReturnType<typeof landmarkLayout>['placements']) {
  return placements.map(({ moduleId, variant, matrix }) => {
    const elements = matrix.elements;
    const yaw = Math.round(Math.atan2(elements[8]!, elements[10]!) * 1e6) / 1e6;
    return [moduleId, variant, Math.round(elements[12]! * 1e3) / 1e3,
      Math.round(elements[13]! * 1e3) / 1e3, Math.round(elements[14]! * 1e3) / 1e3,
      Math.round(elements[0]! * 1e6) / 1e6, yaw].join('|');
  });
}

describe('地标配方：平安金融中心（T-068）', () => {
  it('配方能被解析，引用的模块都在真实注册表里（地标件在 landmark 类别）', () => {
    expect(landmarkRecipeViolations(recipe, registry)).toEqual([]);
    expect(recipe.buildingId).toBe('way/535860513');
    expect(registry.modules[recipe.corner.module]!.category).toBe('landmark');
  });

  it('总高 599m ± 5m（照片口径），且与配方声明的高度一致', () => {
    const { stats } = landmarkLayout(recipe);
    expect(Math.abs(stats.height - 599)).toBeLessThanOrEqual(5);
    expect(Math.abs(stats.height - recipe.height)).toBeLessThanOrEqual(5);
    expect(stats.floors).toBe(recipe.tiers.reduce((sum, tier) => sum + tier.floors, 0));
  });

  it('裙楼外扩：至少比塔身宽两个开间，幕墙落在塔身外', () => {
    const { placements, stats } = landmarkLayout(recipe);
    expect(stats.podiumWidth - stats.towerBaseWidth).toBeCloseTo(recipe.bay * 2, 6);
    const lobby = placements.filter(item => item.moduleId === recipe.lobby.module);
    expect(lobby.length).toBeGreaterThan(0);
    expect(lobby.every(({ matrix }) => {
      const elements = matrix.elements;
      return Math.max(Math.abs(elements[12]!), Math.abs(elements[14]!)) > stats.towerBaseWidth / 2;
    })).toBe(true);
  });

  it('裙楼只摆一行 8.4m 高模块，首层幕墙从裙楼顶开始', () => {
    const { placements } = landmarkLayout(recipe);
    const lobby = placements.filter(item => item.moduleId === recipe.lobby.module);
    const facade = placements.filter(item => item.moduleId === recipe.tiers[0]!.facade.module);
    expect(lobby.length).toBeGreaterThan(0);
    expect(lobby.every(({ matrix }) => matrix.elements[13] === 0)).toBe(true);
    expect(Math.min(...facade.map(({ matrix }) => matrix.elements[13]!))).toBeCloseTo(recipe.floor * 2, 6);
  });

  it('竖梃内面贴合幕墙外皮，不悬空', () => {
    const { placements } = landmarkLayout(recipe);
    const firstFacade = placements.find(item => item.moduleId === recipe.tiers[0]!.facade.module)!;
    const firstMullion = placements.find(item => item.moduleId === recipe.mullion.module)!;
    const radius = (matrix: typeof firstFacade.matrix) => Math.max(Math.abs(matrix.elements[12]!), Math.abs(matrix.elements[14]!));
    expect(radius(firstMullion.matrix) - radius(firstFacade.matrix)).toBeCloseTo(0.09, 6);
  });

  it('塔身段内连续收分，相邻层外皮差 ≤ 0.31m', () => {
    const { placements } = landmarkLayout(recipe);
    const widths = new Map<number, number>();
    for (const item of placements) {
      if (item.moduleId === recipe.mullion.module || item.moduleId === recipe.corner.module
        || item.moduleId === recipe.lobby.module || item.moduleId === recipe.crown.module) continue;
      const y = item.matrix.elements[13]!;
      const width = Math.max(Math.abs(item.matrix.elements[12]!), Math.abs(item.matrix.elements[14]!)) * 2;
      widths.set(y, Math.max(widths.get(y) ?? 0, width));
    }
    const levels = [...widths.entries()].sort((a, b) => a[0] - b[0]);
    expect(levels.length).toBe(recipe.tiers.reduce((sum, tier) => sum + tier.floors, 0));
    let decreases = 0;
    for (let index = 1; index < levels.length; index++) {
      expect(levels[index - 1]![1] - levels[index]![1]).toBeLessThanOrEqual(0.31);
      expect(levels[index]![1]).toBeLessThanOrEqual(levels[index - 1]![1]);
      if (levels[index]![1] < levels[index - 1]![1]) decreases++;
    }
    expect(decreases).toBe(levels.length - recipe.tiers.length);
  });

  it('塔身明显收分：顶层宽度 / 底层宽度 ≤ 0.75，高宽比 ≥ 9.5', () => {
    const { stats } = landmarkLayout(recipe);
    expect(stats.towerTopWidth / stats.towerBaseWidth).toBeLessThanOrEqual(0.75);
    expect(stats.height / stats.towerBaseWidth).toBeGreaterThanOrEqual(9.5);
  });

  it('塔冠高占比约 1/12，锁住平安金融中心的长尖顶轮廓', () => {
    const { stats } = landmarkLayout(recipe);
    expect(recipe.crown.height / stats.height).toBeGreaterThanOrEqual(1 / 14);
    expect(recipe.crown.height / stats.height).toBeLessThanOrEqual(1 / 10);
    expect(recipe.crown.baseWidth).toBeCloseTo(stats.towerTopWidth, 6);
  });

  it('四角柱连续：8 条柱线从地面堆到塔冠底，相邻段无竖向断缝', () => {
    const { placements, stats } = landmarkLayout(recipe);
    const columns = placements.filter(item => item.moduleId === recipe.corner.module);
    expect(columns.length).toBe(stats.cornerSegments);
    expect(columns.length % stats.cornerLines).toBe(0);

    const lines = new Map<string, number[]>();
    for (const { matrix } of columns) {
      const elements = matrix.elements;
      const key = `${Math.round(elements[12]! * 1e3)},${Math.round(elements[14]! * 1e3)}`;
      const list = lines.get(key);
      if (list) list.push(elements[13]!);
      else lines.set(key, [elements[13]!]);
    }
    expect(lines.size).toBe(stats.cornerLines);

    const crownBottom = stats.height - recipe.crown.height;
    for (const [key, levels] of lines) {
      levels.sort((a, b) => a - b);
      expect(levels[0], key).toBeCloseTo(0, 6);
      expect(levels[levels.length - 1]! + recipe.floor, key).toBeCloseTo(crownBottom, 6);
      for (let index = 1; index < levels.length; index++) {
        expect(levels[index]! - levels[index - 1]!, key).toBeCloseTo(recipe.floor, 6);
      }
    }
  });

  it('确定性：同一配方算两次，摆放逐条相同', () => {
    const first = normalized(landmarkLayout(recipe).placements);
    const second = normalized(landmarkLayout(recipe).placements);
    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(10_000);
  });

  it('带注册表时给出场景成本（三角 > 0、drawCall 按 module#variant 分组）', () => {
    const { stats } = landmarkLayout(recipe, registry);
    expect(stats.triangles).toBeGreaterThan(0);
    expect(stats.drawCalls).toBeGreaterThan(3);
  });

  it('坏配方被拒绝（层数/变体/段数）', () => {
    const bad = (patch: Record<string, unknown>) => () => parseLandmarkRecipe({ ...recipe, ...patch });
    expect(bad({ version: 2 })).toThrow(/version/);
    expect(bad({ tiers: [] })).toThrow(/tiers/);
    expect(bad({ tiers: [{ floors: 0, bays: 10, facade: { module: 'tw_curtain', variant: 'v1' } }] })).toThrow(/floors/);
    expect(bad({ lobby: { module: 'tw_lobby', variant: 'v2', floors: 99 } })).toThrow(/lobby/);
    expect(bad({ corner: { module: 'tw_corner', variant: 'v1' } })).toThrow(/corner/);
    expect(bad({ mullion: { module: 'lm_pafc_mullion' } })).toThrow(/mullion/);
    expect(bad({ tiers: [{ ...recipe.tiers[0], topBays: 17 }] })).toThrow(/topBays/);
    expect(bad({ tiers: recipe.tiers.map((tier, index) => index === 1 ? { ...tier, bays: 14 } : tier) })).toThrow(/接续/);
  });
});

describe('运行时挂载锚点（T-090）', () => {
  it('从注册表反推配方 id（路径约定 landmark/<id>/），后续加配方不用改代码', () => {
    // 用"包含"而不是"完全相等"：路径约定会自动把任何 `landmark/<id>/` 目录
    // 识别成配方（Tripo 入库的 chunsun 就是这样进来的）。
    // 硬断言全等会让"加一个地标就要改一次测试"，而这条测试想守的是
    // "pafc 必须被识别出来"，不是"世界上只有一个地标"。
    const ids = landmarkRecipeIds(registry);
    expect(ids).toContain('pafc');
    // 顺序稳定（按 id 排序）也是契约：运行时按这个顺序找配方。
    expect([...ids].sort()).toEqual(ids);
  });

  it('锚点平移：每个摆放的 x/z 正好加上锚点，y 与朝向不变', () => {
    const local = landmarkLayout(recipe);
    const moved = landmarkLayout(recipe, registry, { x: 1234.5, z: -678.25 });
    expect(moved.placements).toHaveLength(local.placements.length);
    const localFirst = local.placements[0]!.matrix.elements;
    const movedFirst = moved.placements[0]!.matrix.elements;
    expect(movedFirst[12]! - localFirst[12]!).toBeCloseTo(1234.5, 4);
    expect(movedFirst[14]! - localFirst[14]!).toBeCloseTo(-678.25, 4);
    expect(movedFirst[13]!).toBeCloseTo(localFirst[13]!, 6);
    expect(movedFirst[0]!).toBeCloseTo(localFirst[0]!, 6);
    expect(movedFirst[10]!).toBeCloseTo(localFirst[10]!, 6);
  });

  it('锚点绕 Y 旋转：本地 (x,z) 按 R_y(θ) 变换（θ=90° 时 x→z、z→-x）', () => {
    const local = landmarkLayout(recipe);
    const first = local.placements.find(item => item.moduleId === recipe.corner.module)!;
    const lx = first.matrix.elements[12]!;
    const lz = first.matrix.elements[14]!;
    const turned = landmarkLayout(recipe, registry, { x: 0, z: 0, yaw: Math.PI / 2 });
    const same = turned.placements.find(item => item.moduleId === recipe.corner.module)!;
    expect(same.matrix.elements[12]!).toBeCloseTo(lz, 4);
    expect(same.matrix.elements[14]!).toBeCloseTo(-lx, 4);
  });

  it('配方对应的楼在福田数据里能拿到中心；楼不在本街区返回 null', () => {
    const futian = JSON.parse(readFileSync(`${KIT_ROOT}../futian.json`, 'utf8')) as unknown as Pick<CityData, 'buildings'>;
    const anchor = landmarkAnchorFor(futian, recipe);
    const building = futian.buildings.find(item => item.id === recipe.buildingId)!;
    const ring = building.rings[0]!;
    expect(anchor!.x).toBeCloseTo(ring.reduce((sum, point) => sum + point[0], 0) / ring.length, 6);
    expect(anchor!.z).toBeCloseTo(ring.reduce((sum, point) => sum + point[1], 0) / ring.length, 6);
    const missing = parseLandmarkRecipe({ ...recipe, buildingId: 'way/1' });
    expect(landmarkAnchorFor(futian, missing)).toBeNull();
  });
});