import { describe, expect, it } from 'vitest';
import { BUILDING_KINDS, parseCityData, validateCityMassing } from './data';

/**
 * `data.ts` v2（2026-11-23）的 schema 单测。
 *
 * 两条硬约束：
 * 1. **旧数据必须逐字通过**：`nameEn`/`kind`/`levels`/`massing` 一个都不写时，
 *    校验器行为与改造前完全一致（这条挂了就说明破坏了向后兼容）。
 * 2. 新字段写错要**拒绝**：枚举之外的值、层数不是整数、`tiers` 有缝/盖不住楼高
 *    都必须抛错，否则生成器把脏数据写进 27k 栋的场景 JSON 时没人拦得住。
 *
 * 刻意不读 `assets/city/*.json`：产物在重生成过程中，单测要能独立跑。
 */

function building(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'fixture',
    height: 60,
    heightSource: 'estimate',
    rings: [[[0, 0], [10, 0], [10, 10], [0, 10]]],
    ...patch,
  };
}

function raw(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    name: 'fixture',
    origin: [114, 22.5],
    bounds: [-100, -100, 100, 100],
    spawn: [0, 0, 0],
    buildings: [building()],
    roads: [],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture', url: 'https://example.com/' }],
    ...patch,
  };
}

/** overrides v2 的一条真实形状（平安金融中心样例：塔身到 573.1m，塔冠 26m，总高 599.1m）。 */
const MASSING = {
  source: 'photo',
  tiers: [
    { bottom: 0, top: 52, scale: 1.42, rotate: 0 },
    { bottom: 52, top: 330, scale: 1.02 },
    { bottom: 330, top: 573.1, scale: 0.86, rotate: 0 },
  ],
  crown: { form: 'slope', height: 26, scale: 0.62 },
  spire: { height: 60, radius: 1.1 },
  twist: { totalDeg: 45, fromTier: 1 },
  fin: { count: 8, depth: 2.5 },
  notes: '塔楼三段收分，塔冠斜坡，顶部桅杆',
};

describe('建筑 v2 字段（data.ts）', () => {
  it('旧数据（无 v2 字段）逐字通过，且不凭空补默认值', () => {
    const parsed = parseCityData(raw());
    expect(parsed.buildings[0]).toEqual(building());
    expect('kind' in parsed.buildings[0]!).toBe(false);
    expect('levels' in parsed.buildings[0]!).toBe(false);
    expect('massing' in parsed.buildings[0]!).toBe(false);
  });

  it('v2 字段齐全时全部保留', () => {
    const tower = building({
      id: 'way/535860513',
      name: '平安金融中心',
      nameEn: 'Ping An Finance Center',
      kind: 'office',
      levels: 115,
      height: 599.1,
      heightSource: 'ctbuh',
      massing: MASSING,
    });
    const parsed = parseCityData(raw({ buildings: [tower] }));
    expect(parsed.buildings[0]).toEqual(tower);
  });

  it('heightSource 接受 estimate/ctbuh/osm/override/official，拒绝别的值', () => {
    for (const source of ['estimate', 'ctbuh', 'osm', 'override', 'official']) {
      expect(() => parseCityData(raw({ buildings: [building({ heightSource: source })] }))).not.toThrow();
    }
    expect(() => parseCityData(raw({ buildings: [building({ heightSource: 'survey' })] }))).toThrow();
  });

  it('kind 只认枚举值', () => {
    for (const kind of BUILDING_KINDS) {
      expect(() => parseCityData(raw({ buildings: [building({ kind })] }))).not.toThrow();
    }
    expect(BUILDING_KINDS).toContain('other');
    expect(() => parseCityData(raw({ buildings: [building({ kind: 'temple' })] }))).toThrow();
  });

  it('levels 合法值保留，非法值降级为 undefined（不再整片拒载）', () => {
    for (const levels of [1, 115, 200]) {
      const parsed = parseCityData(raw({ buildings: [building({ levels })] }));
      expect(parsed.buildings![0]!.levels).toBe(levels);
    }
    // 2026-12-09：`-1` 是生成器给"OSM 没写楼层"的哨兵。整片拒载的代价是 500 栋楼一起消失，
    // 所以非法值一律当"没有"，由 geometry 回退到 height / 4.9 推层数。
    for (const levels of [0, -3, 201, 12.5, '38']) {
      const parsed = parseCityData(raw({ buildings: [building({ levels })] }));
      expect(parsed.buildings![0]!.levels).toBeUndefined();
    }
  });

  it('nameEn 非空且不超过 120 字', () => {
    expect(() => parseCityData(raw({ buildings: [building({ nameEn: 'Ping An Finance Center' })] }))).not.toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ nameEn: '' })] }))).toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ nameEn: 'x'.repeat(121) })] }))).toThrow();
  });

  it('massing：overrides v2 的完整形状通过', () => {
    expect(() => validateCityMassing(MASSING, 599.1, 'm')).not.toThrow();
    expect(() => validateCityMassing({}, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 1 }] }, 60, 'm')).not.toThrow();
  });

  it('塔冠计在总高内：末段 + crown.height = height 通过', () => {
    // 塔身 [0,34]，塔冠 26m，总高 60m。
    const ok = { tiers: [{ bottom: 0, top: 34, scale: 1 }], crown: { form: 'slope', height: 26, scale: 0.6 } };
    expect(() => validateCityMassing(ok, 60, 'm')).not.toThrow();
    // 无塔冠时仍是塔身覆盖到楼高。
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 1 }] }, 60, 'm')).not.toThrow();
  });

  it('塔冠计在总高内：末段 + crown.height ≠ height 拒绝，且错误信息带三个数', () => {
    // 塔身只到 40m + 塔冠 26m = 66m ≠ 楼高 60m。
    const bad = { tiers: [{ bottom: 0, top: 40, scale: 1 }], crown: { form: 'slope', height: 26, scale: 0.6 } };
    expect(() => validateCityMassing(bad, 60, 'm')).toThrow(/末段 40m \/ 楼高 60m \/ crown 26m/);
    // 塔身吞掉了塔冠（末段 60m + crown 26m = 86m）。
    const overlap = { tiers: [{ bottom: 0, top: 60, scale: 1 }], crown: { form: 'slope', height: 26, scale: 0.6 } };
    expect(() => validateCityMassing(overlap, 60, 'm')).toThrow(/crown 26m/);
  });

  it('massing：tiers 有缝/倒退/盖不住楼高/scale 越界都拒绝', () => {
    const tiers = (patch: Record<string, unknown>) => ({ tiers: [{ bottom: 0, top: 30, scale: 1 }, patch] });
    // 段间留 10m 缝
    expect(() => validateCityMassing(tiers({ bottom: 40, top: 60, scale: 1 }), 60, 'm')).toThrow();
    // 段间重叠
    expect(() => validateCityMassing(tiers({ bottom: 20, top: 60, scale: 1 }), 60, 'm')).toThrow();
    // 末段只到 50m，楼高 60m
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 50, scale: 1 }] }, 60, 'm')).toThrow();
    // 首段不从地面起
    expect(() => validateCityMassing({ tiers: [{ bottom: 5, top: 60, scale: 1 }] }, 60, 'm')).toThrow();
    // 段内 top <= bottom
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 0, scale: 1 }] }, 60, 'm')).toThrow();
    // scale 越界 / 非数字 / rotate 越界
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 0.2 }] }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 2.1 }] }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 'x' }] }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ tiers: [{ bottom: 0, top: 60, scale: 1, rotate: 400 }] }, 60, 'm')).toThrow();
    // tiers 必须是数组
    expect(() => validateCityMassing({ tiers: {} }, 60, 'm')).toThrow();
  });

  it('massing：crown/spire/twist/fin/notes 的边界（0 = 没有该构件）', () => {
    expect(() => validateCityMassing({ crown: { form: 'slope', height: 26, scale: 0.62 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ crown: { form: 'flat', height: 0, scale: 1 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ crown: { form: '', height: 26, scale: 0.62 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ crown: { form: 'slope', height: -1, scale: 0.62 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ crown: { form: 'slope', height: 26, scale: 0 } }, 60, 'm')).toThrow();

    expect(() => validateCityMassing({ spire: { height: 60, radius: 1.1 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ spire: { height: 0, radius: 1.1 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ spire: { height: -1, radius: 1.1 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ spire: { height: 60, radius: 0 } }, 60, 'm')).toThrow();

    expect(() => validateCityMassing({ twist: { totalDeg: 45, fromTier: 1 } }, 60, 'm')).not.toThrow();
    // totalDeg: 0 的数据不写 fromTier（照片分析的写法）。
    expect(() => validateCityMassing({ twist: { totalDeg: 0 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ twist: { totalDeg: 400, fromTier: 1 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ twist: { totalDeg: 45, fromTier: 1.5 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ twist: { totalDeg: 45, fromTier: -1 } }, 60, 'm')).toThrow();

    expect(() => validateCityMassing({ fin: { count: 8, depth: 2.5 } }, 60, 'm')).not.toThrow();
    // count: 0 = 没有翼片（此时 depth 也写 0）。
    expect(() => validateCityMassing({ fin: { count: 0, depth: 0 } }, 60, 'm')).not.toThrow();
    expect(() => validateCityMassing({ fin: { count: -1, depth: 2.5 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ fin: { count: 8, depth: 0 } }, 60, 'm')).toThrow();
    expect(() => validateCityMassing({ fin: { count: 8.5, depth: 2.5 } }, 60, 'm')).toThrow();

    expect(() => validateCityMassing({ notes: 'x'.repeat(1001) }, 60, 'm')).toThrow();
    expect(() => validateCityMassing('x', 60, 'm')).toThrow();
  });

  it('massing 挂在建筑上时同样走校验（用建筑高度判 coverage）', () => {
    // 建筑 60m，tiers 只到 50m：数据没对齐，必须拒绝。
    expect(() => parseCityData(raw({
      buildings: [building({ massing: { tiers: [{ bottom: 0, top: 50, scale: 1 }] } })],
    }))).toThrow();
    expect(() => parseCityData(raw({
      buildings: [building({ heightSource: 'override', massing: { tiers: [{ bottom: 0, top: 60, scale: 1 }] } })],
    }))).not.toThrow();
  });
});

describe('立面参数 facade（v3.1）', () => {
  const facade = (patch: Record<string, unknown> = {}) => ({
    palette: [0.22, 0.35, 0.48], bay: 3.6, fins: 4, groundband: 4.5, entranceYaw: 1.57,
    ...patch,
  });

  it('旧数据没有 facade，逐字通过', () => {
    const parsed = parseCityData(raw());
    expect('facade' in parsed.buildings[0]!).toBe(false);
  });

  it('合法 facade 全部保留', () => {
    const tower = building({ facade: facade() });
    expect(parseCityData(raw({ buildings: [tower] })).buildings[0]).toEqual(tower);
  });

  it('palette 必须是 0–1 的三元组', () => {
    for (const palette of [[0, 0, 0], [1, 1, 1], [0.2, 0.5, 0.9]]) {
      expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ palette }) })] }))).not.toThrow();
    }
    for (const palette of [[0, 0], [0, 0, 0, 0], [0, 0, 1.2], [0, -0.1, 0], ['x', 0, 0]]) {
      expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ palette }) })] }))).toThrow();
    }
  });

  it('bay / fins / groundband / entranceYaw 的边界', () => {
    for (const bay of [0.8, 3.6, 12]) {
      expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ bay }) })] }))).not.toThrow();
    }
    for (const bay of [0.7, 12.1, '3.6']) {
      expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ bay }) })] }))).toThrow();
    }
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ fins: 12 }) })] }))).not.toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ fins: 13 }) })] }))).toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ fins: 1.5 }) })] }))).toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ groundband: 0 }) })] }))).not.toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ groundband: 12 }) })] }))).not.toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ groundband: 12.1 }) })] }))).toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ entranceYaw: Math.PI }) })] }))).not.toThrow();
    expect(() => parseCityData(raw({ buildings: [building({ facade: facade({ entranceYaw: 3.2 }) })] }))).toThrow();
  });
});

describe('可进入室内 interiors（v3.2，只 schema）', () => {
  const interior = (patch: Record<string, unknown> = {}) => ({
    buildingId: 'fixture',
    portal: { center: [0, 0], radius: 2.5, yaw: 0 },
    room: { rings: [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], height: 6, style: 'lobby' },
    spawn: [0, 2],
    ...patch,
  });

  it('旧数据没有 interiors，逐字通过', () => {
    expect('interiors' in parseCityData(raw())).toBe(false);
  });

  it('合法室内全部保留', () => {
    const parsed = parseCityData(raw({ interiors: [interior()] }));
    expect(parsed.interiors).toEqual([interior()]);
  });

  it('buildingId 必须指向本场景存在的楼', () => {
    expect(() => parseCityData(raw({ interiors: [interior({ buildingId: 'not-here' })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ buildingId: '' })] }))).toThrow();
  });

  it('portal / spawn / rings 的形状', () => {
    expect(() => parseCityData(raw({ interiors: [interior({ portal: { center: [0, 0], radius: 0, yaw: 0 } })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ portal: { center: [0, 0], radius: 2, yaw: 4 } })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ spawn: [0, 0, 0] })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ room: { rings: [], height: 6, style: 'lobby' } })] }))).toThrow();
  });

  it('spawn 必须落在房间里', () => {
    // 房间是 [0,10]²，spawn [100,100] 在房外 → 拒绝；贴边外侧也要拒。
    expect(() => parseCityData(raw({ interiors: [interior({ spawn: [100, 100] })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ spawn: [-20, 0] })] }))).toThrow();
    expect(() => parseCityData(raw({ interiors: [interior({ spawn: [9.5, 9.5] })] }))).not.toThrow();
  });

  it('房间高度 3–40m，style 只认四种', () => {
    for (const height of [3, 6, 40]) {
      expect(() => parseCityData(raw({ interiors: [interior({ room: { rings: [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], height, style: 'hall' } })] }))).not.toThrow();
    }
    for (const height of [2.9, 41, -1]) {
      expect(() => parseCityData(raw({ interiors: [interior({ room: { rings: [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], height, style: 'hall' } })] }))).toThrow();
    }
    for (const style of ['lobby', 'hall', 'reading', 'gallery']) {
      expect(() => parseCityData(raw({ interiors: [interior({ room: { rings: [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], height: 6, style } })] }))).not.toThrow();
    }
    expect(() => parseCityData(raw({ interiors: [interior({ room: { rings: [[[-10, -10], [10, -10], [10, 10], [-10, 10]]], height: 6, style: 'office' } })] }))).toThrow();
  });
});

describe('出界远景地标 skylineLandmarks（纯视觉、不碰撞）', () => {
  const skyline = (patch: Record<string, unknown> = {}) => ({
    id: 'sky/segal', name: '赛格广场', height: 355.8,
    center: [5200, -4300],
    rings: [[[5190, -4310], [5210, -4310], [5210, -4290], [5190, -4290]]],
    ...patch,
  });

  it('缺省表示没有这一层：旧数据逐字通过', () => {
    const parsed = parseCityData(raw());
    expect('skylineLandmarks' in parsed).toBe(false);
  });

  it('坐标允许越出 5000m 到 ±8000m（这正是它存在的理由）', () => {
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline()] }))).not.toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ center: [8000, 8000] })] }))).not.toThrow();
    // 大疆天空之城在南山西丽：离 8×8 外框中心约 6.7km，所以上限是 8000 而不是 6000。
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ center: [6700, -6700] })] }))).not.toThrow();
    // 超过 8000m 仍然拒绝：远景层不是"随便填"。
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ center: [8001, 0] })] }))).toThrow();
    expect(() => parseCityData(raw({
      skylineLandmarks: [skyline({ rings: [[[8500, 0], [8510, 0], [8510, 10], [8500, 10]]] })],
    }))).toThrow();
  });

  it('放宽只作用于远景层：普通建筑 still ±5000m', () => {
    expect(() => parseCityData(raw({
      buildings: [building({ rings: [[[5500, 0], [5510, 0], [5510, 10], [5500, 10]]] })],
    }))).toThrow();
  });

  it('必填字段与唯一 id', () => {
    expect(() => parseCityData(raw({ skylineLandmarks: [] }))).toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ name: '' })] }))).toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ height: 0 })] }))).toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ rings: [] })] }))).toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline(), skyline()] }))).toThrow();
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline(), skyline({ id: 'sky/other' })] }))).not.toThrow();
  });

  it('massing 用远景地标自己的 height 判 coverage（塔冠计在总高内）', () => {
    // 塔身到 349.8m + 塔冠 6m = 355.8m。
    const massing = { tiers: [{ bottom: 0, top: 349.8, scale: 1 }], crown: { form: 'flat', height: 6, scale: 1 } };
    expect(() => parseCityData(raw({ skylineLandmarks: [skyline({ massing })] }))).not.toThrow();
    expect(() => parseCityData(raw({
      skylineLandmarks: [skyline({ massing: { tiers: [{ bottom: 0, top: 300, scale: 1 }] } })],
    }))).toThrow();
  });
});
