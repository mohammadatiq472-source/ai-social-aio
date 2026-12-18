import { describe, expect, it } from 'vitest';
import type { GroundL2Data } from './ground-l2';
import { planGuangdongProps } from './ground-l2-props';
import {
  LQ_BAY_PITCH_M,
  LQ_KIT_MODULES,
  LQ_KIT_SPECS,
  isLingnanQilouModule,
  planLingnanQilouStreet,
} from './lingnan-qilou-kit';

function makeLingnanGroundL2(scene: string): GroundL2Data {
  const groundShops: GroundL2Data['groundShops'] = [];
  for (let i = 0; i < 16; i += 1) {
    groundShops.push({
      id: `shop-${i}`,
      name: `老城骑楼商号${i}`,
      rawCategory: 'shop',
      kind: 'shop',
      buildingId: `bld-${i}`,
      x: i * 18,
      z: 0,
      normal: [0, 1],
      t: 0.5,
    });
  }
  return {
    version: 1,
    scene,
    bounds: [-100, -100, 400, 400],
    stats: {},
    licenseAudit: {
      forbidCommercial: false,
      distributable: true,
      licenses: ['ODbL'],
      hasNonDistributable: false,
      nonDistributableLicensesPresent: [],
    },
    archways: [],
    groundShops,
    directoryBoards: [],
    towerInferences: [],
    streetSigns: [
      {
        id: 'cross-a',
        x: 18,
        z: 8,
        primaryRoad: '太平路',
        primaryDir: [1, 0],
        secondaryRoad: '开元路',
        secondaryDir: [0, 1],
      },
      {
        id: 'cross-b',
        x: 160,
        z: 8,
        primaryRoad: '牌坊街',
        primaryDir: [1, 0],
        secondaryRoad: '西马路',
        secondaryDir: [0, 1],
      },
    ],
    houseNumbers: [],
  };
}

describe('lingnan-qilou-kit', () => {
  it('recognizes all 14 lq_* modules and nothing else', () => {
    expect(LQ_KIT_MODULES).toHaveLength(14);
    for (const id of LQ_KIT_MODULES) expect(isLingnanQilouModule(id)).toBe(true);
    expect(isLingnanQilouModule('gd_qilou_front')).toBe(false);
    expect(isLingnanQilouModule('in_silo')).toBe(false);
  });

  it('plans continuous multi-bay walkable Qilou colonnades deterministically with elevated plaque clearance', () => {
    const data = makeLingnanGroundL2('chaozhou');
    const gd = planGuangdongProps(data);
    const a = planLingnanQilouStreet(data, gd);
    const b = planLingnanQilouStreet(data, gd);
    expect(a).toEqual(b);

    const counts = new Map<string, number>();
    for (const p of a) {
      counts.set(p.moduleId, (counts.get(p.moduleId) ?? 0) + 1);
      expect(Number.isFinite(p.yaw)).toBe(true);
    }

    // Core continuous colonnade + wall + cornice + curb dressing all populated
    expect(counts.get('lq_bay_mid')).toBeGreaterThanOrEqual(6);
    expect(counts.get('lq_pier_end')).toBeGreaterThanOrEqual(4);
    expect((counts.get('lq_door_wood') ?? 0) + (counts.get('lq_shutter_fold') ?? 0)).toBe(
      counts.get('lq_bay_mid'),
    );
    expect(counts.get('lq_lamp_retro')).toBeGreaterThan(0);
    expect(counts.get('lq_curb_planter')).toBeGreaterThan(0);

    // Every module stays within maxCount
    for (const id of LQ_KIT_MODULES) {
      expect(counts.get(id) ?? 0).toBeLessThanOrEqual(LQ_KIT_SPECS[id].maxCount);
    }

    // Consecutive bays within a strip are pitched at 3.8m along street tangent
    const stripBays = a.filter(p => p.moduleId === 'lq_bay_mid' && p.sourceId.startsWith('shop-1#'));
    expect(stripBays.length).toBe(3);
    const xs = stripBays.map(p => p.x).sort((u, v) => u - v);
    expect(xs[1]! - xs[0]!).toBeCloseTo(LQ_BAY_PITCH_M, 4);
    expect(xs[2]! - xs[1]!).toBeCloseTo(LQ_BAY_PITCH_M, 4);

    // Elevated plaques sit strictly above L2 shopSignY (3.125m)
    for (const plaque of a.filter(p => p.moduleId === 'lq_sign_plaque')) {
      expect(plaque.y).toBeGreaterThan(3.4);
    }

    // Zero lq_bay_mid collision against gd_qilou_front / gd_teahouse_front
    const gdFacades = gd.filter(p => p.moduleId !== 'gd_banyan_tree');
    for (const lqBay of a.filter(p => p.moduleId === 'lq_bay_mid')) {
      for (const gf of gdFacades) {
        expect(Math.hypot(lqBay.x - gf.x, lqBay.z - gf.z)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps modern CBD scenes more conservative than historic Lingnan cities', () => {
    const historicData = makeLingnanGroundL2('guangzhou');
    const cbdData = makeLingnanGroundL2('futian');
    const historicLq = planLingnanQilouStreet(historicData, planGuangdongProps(historicData));
    const cbdLq = planLingnanQilouStreet(cbdData, planGuangdongProps(cbdData));
    const histBays = historicLq.filter(p => p.moduleId === 'lq_bay_mid').length;
    const cbdBays = cbdLq.filter(p => p.moduleId === 'lq_bay_mid').length;
    expect(histBays).toBeGreaterThan(cbdBays);
  });
});
