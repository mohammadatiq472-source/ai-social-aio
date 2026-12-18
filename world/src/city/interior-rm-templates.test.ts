import { describe, expect, it } from 'vitest';
import {
  parseCityData,
  RM_INTERIOR_TEMPLATES,
  type CityInterior,
  type RmInteriorTemplate,
} from './data';
import {
  AUDITORIUM_COLORS,
  INTERIOR,
  INTERIOR_FURNITURE_PREFIXES,
  TEAHOUSE_COLORS,
  interiorFurniturePlacements,
  interiorGlowGeometry,
  interiorRoomGeometry,
  interiorShellPlacements,
  isInteriorFurniture,
  roomHeight,
} from './interior';
import {
  RM_KIT_MODULES,
  isRmInteriorModule,
  pilotRmInteriorsForScene,
  planRmInteriorFurniture,
  planRmInteriorShell,
  templateForRmModule,
} from './interior-rm-templates';
import type { GroundL2Data } from './ground-l2';

function makeRoom(
  template: RmInteriorTemplate | undefined,
  width = 24,
  depth = 30,
  height = 6.5,
  style: CityInterior['room']['style'] = 'hall',
): CityInterior {
  const halfW = width / 2;
  return {
    buildingId: 'fixture',
    portal: { center: [120, -40], radius: 3, yaw: 0 },
    room: {
      rings: [[[-halfW, 0], [halfW, 0], [halfW, depth], [-halfW, depth]]],
      height,
      style,
      ...(template !== undefined ? { template } : {}),
    },
    spawn: [0, 2.2],
  };
}

function makeCityPayload(interiorOverride: Record<string, unknown>) {
  return {
    version: 1,
    name: 'rm-template-fixture',
    origin: [114.05, 22.54],
    bounds: [-200, -200, 200, 200],
    spawn: [0, 0.12, 0],
    buildings: [
      {
        id: 'fixture',
        height: 45,
        heightSource: 'estimate',
        rings: [[[-15, -15], [15, -15], [15, 15], [-15, 15]]],
      },
    ],
    roads: [],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture', url: 'https://example.com/' }],
    interiors: [interiorOverride],
  };
}

describe('Batch 3 rm_* 22 件模块注册与前缀守卫', () => {
  it('RM_KIT_MODULES 恰好包含 22 个唯一模块（7 office + 7 auditorium + 8 teahouse）', () => {
    expect(RM_KIT_MODULES).toHaveLength(22);
    expect(new Set(RM_KIT_MODULES).size).toBe(22);

    const counts: Record<RmInteriorTemplate, number> = { office: 0, auditorium: 0, teahouse: 0 };
    for (const id of RM_KIT_MODULES) {
      expect(id.startsWith('rm_')).toBe(true);
      expect(isRmInteriorModule(id)).toBe(true);
      expect(isInteriorFurniture(id)).toBe(true);
      counts[templateForRmModule(id)] += 1;
    }
    expect(counts).toEqual({ office: 7, auditorium: 7, teahouse: 8 });
  });

  it('INTERIOR_FURNITURE_PREFIXES 同时保留 of_ / zsml_ / rm_', () => {
    expect([...INTERIOR_FURNITURE_PREFIXES]).toEqual(['of_', 'zsml_', 'rm_']);
    expect(isInteriorFurniture('of_desk')).toBe(true);
    expect(isInteriorFurniture('zsml_stack_tall')).toBe(true);
    expect(isInteriorFurniture('rm_of_reception')).toBe(true);
    expect(isRmInteriorModule('of_desk')).toBe(false);
    expect(isRmInteriorModule('zsml_stack_tall')).toBe(false);
    expect(isRmInteriorModule('rm_unknown')).toBe(false);
  });
});

describe('data.ts schema：room.template 与 rm_* 家具校验', () => {
  it('缺省 template 时不注入字段，现有 of_/zsml_ 房间向后兼容', () => {
    const parsed = parseCityData(
      makeCityPayload({
        buildingId: 'fixture',
        portal: { center: [0, 0], radius: 2.5, yaw: 0 },
        room: { rings: [[[-10, 0], [10, 0], [10, 20], [-10, 20]]], height: 6, style: 'hall' },
        spawn: [0, 2],
        furniture: [
          { module: 'of_desk', x: -3, z: 6, yaw: 0 },
          { module: 'zsml_stack_tall', x: 3, z: 8, yaw: Math.PI, y: 0 },
        ],
      }),
    );
    expect(parsed.interiors).toHaveLength(1);
    expect('template' in parsed.interiors![0]!.room).toBe(false);
    expect(parsed.interiors![0]!.room.template).toBeUndefined();
  });

  it('接受三种合法 room.template 与全部 22 个 rm_* 模块', () => {
    for (const template of RM_INTERIOR_TEMPLATES) {
      const sample = makeRoom(template);
      const furniture = planRmInteriorFurniture(sample);
      const parsed = parseCityData(
        makeCityPayload({
          ...sample,
          furniture,
        }),
      );
      expect(parsed.interiors![0]!.room.template).toBe(template);
      expect(parsed.interiors![0]!.furniture).toEqual(furniture);
    }

    const allRmFurniture = RM_KIT_MODULES.map((module, i) => ({
      module,
      x: -4 + (i % 5) * 2,
      z: 4 + Math.floor(i / 5) * 2,
      yaw: 0,
    }));
    expect(() =>
      parseCityData(
        makeCityPayload({
          ...makeRoom('office'),
          furniture: allRmFurniture,
        }),
      ),
    ).not.toThrow();
  });

  it('拒绝非法 room.template 与非法家具前缀', () => {
    for (const badTemplate of ['casino', '', 123, null]) {
      expect(() =>
        parseCityData(
          makeCityPayload({
            ...makeRoom('office'),
            room: {
              rings: [[[-10, 0], [10, 0], [10, 20], [-10, 20]]],
              height: 6,
              style: 'hall',
              template: badTemplate,
            },
          }),
        ),
      ).toThrow();
    }

    expect(() =>
      parseCityData(
        makeCityPayload({
          ...makeRoom('office'),
          furniture: [{ module: 'bad_chair', x: 2, z: 5, yaw: 0 }],
        }),
      ),
    ).toThrow();
  });
});

describe('planRmInteriorFurniture & planRmInteriorShell 确定性规划', () => {
  it.each(RM_INTERIOR_TEMPLATES)('%s 模板：确定性、<=128、出生点与中轴走廊净空、边界内缩', template => {
    const interior = makeRoom(template, 26, 32, template === 'auditorium' ? 9 : 6.5);
    const items = planRmInteriorFurniture(interior);
    expect(items).toEqual(planRmInteriorFurniture(interior));
    expect(items.length).toBeGreaterThan(5);
    expect(items.length).toBeLessThanOrEqual(128);

    const xs = interior.room.rings[0]!.map(p => p[0]);
    const zs = interior.room.rings[0]!.map(p => p[1]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minZ = Math.min(...zs);
    const maxZ = Math.max(...zs);
    const centerX = (minX + maxX) / 2;

    for (const item of items) {
      expect(item.module.startsWith('rm_')).toBe(true);
      expect(isRmInteriorModule(item.module)).toBe(true);
      if (isRmInteriorModule(item.module)) {
        expect(templateForRmModule(item.module)).toBe(template);
      }
      expect(Number.isFinite(item.x)).toBe(true);
      expect(Number.isFinite(item.z)).toBe(true);
      expect(Number.isFinite(item.yaw)).toBe(true);
      expect(Math.abs(item.yaw)).toBeLessThanOrEqual(Math.PI);

      // 房间包围盒内缩 1.2m
      expect(item.x).toBeGreaterThanOrEqual(minX + 1.2);
      expect(item.x).toBeLessThanOrEqual(maxX - 1.2);
      expect(item.z).toBeGreaterThanOrEqual(minZ + 1.2);
      expect(item.z).toBeLessThanOrEqual(maxZ - 1.2);

      // 出生点 >= 1.5m 净空
      expect(Math.hypot(item.x - interior.spawn[0], item.z - interior.spawn[1])).toBeGreaterThanOrEqual(1.5);

      // 中轴走廊 [centerX - 1.4, centerX + 1.4] 保持畅通
      expect(Math.abs(item.x - centerX)).toBeGreaterThan(1.4);
    }

    // 超大房间仍然严格不超过 128 件
    const huge = makeRoom(template, 80, 90, 10);
    expect(planRmInteriorFurniture(huge).length).toBeLessThanOrEqual(128);
  });

  it('22 个 rm_* 模块均会在对应模板的 furniture 或 shell 规划中被实际使用', () => {
    const used = new Set<string>();
    for (const template of RM_INTERIOR_TEMPLATES) {
      const room = makeRoom(template, 28, 34, 8);
      for (const f of planRmInteriorFurniture(room)) used.add(f.module);
      for (const s of planRmInteriorShell(room)) used.add(s.moduleId);
    }
    for (const id of RM_KIT_MODULES) {
      expect(used.has(id), `模块 ${id} 未在模板规划中使用`).toBe(true);
    }
  });

  it.each(RM_INTERIOR_TEMPLATES)('%s 壳体规划：映射至 INTERIOR.pocketY + localY，天花件严格低于净高', template => {
    const interior = makeRoom(template, 24, 30, 8);
    const shell = planRmInteriorShell(interior);
    expect(shell).toEqual(planRmInteriorShell(interior));
    expect(shell.length).toBeGreaterThan(0);
    expect(interiorShellPlacements(interior)).toEqual(shell);

    const h = roomHeight(interior);
    const [ox, oz] = interior.portal.center;
    const xs = interior.room.rings[0]!.map(p => p[0]);
    const zs = interior.room.rings[0]!.map(p => p[1]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minZ = Math.min(...zs);
    const maxZ = Math.max(...zs);

    const ceilingIds = new Set(['rm_of_ceiling_baffle', 'rm_au_chandelier', 'rm_th_lantern_pendant']);
    let sawCeiling = false;

    for (const p of shell) {
      const lx = p.x - ox;
      const lz = p.z - oz;
      const localY = p.y - INTERIOR.pocketY;
      expect(lx).toBeGreaterThanOrEqual(minX);
      expect(lx).toBeLessThanOrEqual(maxX);
      expect(lz).toBeGreaterThanOrEqual(minZ);
      expect(lz).toBeLessThanOrEqual(maxZ);
      expect(localY).toBeGreaterThanOrEqual(0);
      expect(localY).toBeLessThan(h);

      if (ceilingIds.has(p.moduleId)) {
        sawCeiling = true;
        expect(localY).toBeGreaterThan(1.5);
        expect(localY).toBeLessThan(h);
      }
    }
    expect(sawCeiling).toBe(true);
  });

  it('无 template 时返回空数组且不破坏 reading 壳体逻辑', () => {
    const plain = makeRoom(undefined, 24, 30, 6.5, 'hall');
    expect(planRmInteriorFurniture(plain)).toEqual([]);
    expect(planRmInteriorShell(plain)).toEqual([]);
    expect(interiorShellPlacements(plain)).toEqual([]);

    const reading = makeRoom(undefined, 44, 84, 9, 'reading');
    expect(interiorShellPlacements(reading)).toHaveLength(24);
  });
});

describe('AUDITORIUM_COLORS 与 TEAHOUSE_COLORS 壳体配色接线', () => {
  it('auditorium / teahouse 模板在 interiorRoomGeometry 与 interiorGlowGeometry 上生效', () => {
    const au = interiorRoomGeometry(makeRoom('auditorium', 24, 30, 8, 'hall'));
    const th = interiorRoomGeometry(makeRoom('teahouse', 24, 30, 6.5, 'hall'));
    const office = interiorRoomGeometry(makeRoom('office', 24, 30, 6.5, 'hall'));
    const plain = interiorRoomGeometry(makeRoom(undefined, 24, 30, 6.5, 'hall'));

    expect([...office.getAttribute('color').array]).toEqual([...plain.getAttribute('color').array]);
    expect([...au.getAttribute('color').array]).not.toEqual([...plain.getAttribute('color').array]);
    expect([...th.getAttribute('color').array]).not.toEqual([...plain.getAttribute('color').array]);

    const auGlow = interiorGlowGeometry(makeRoom('auditorium', 24, 30, 8, 'hall'));
    const thGlow = interiorGlowGeometry(makeRoom('teahouse', 24, 30, 6.5, 'hall'));
    expect(auGlow.getAttribute('position').count).toBeGreaterThan(0);
    expect(thGlow.getAttribute('position').count).toBeGreaterThan(0);

    expect(AUDITORIUM_COLORS.floor).toEqual([0.24, 0.16, 0.16]);
    expect(TEAHOUSE_COLORS.floor).toEqual([0.34, 0.24, 0.19]);

    au.dispose();
    th.dispose();
    office.dispose();
    plain.dispose();
    auGlow.dispose();
    thGlow.dispose();
  });
});

function makeGroundL2Fixture(scene: string): GroundL2Data {
  return {
    version: 1,
    scene,
    bounds: [-400, -400, 400, 400],
    stats: {},
    licenseAudit: {
      forbidCommercial: true,
      distributable: true,
      licenses: ['ODbL-1.0'],
      hasNonDistributable: false,
      nonDistributableLicensesPresent: [],
    },
    archways: [],
    groundShops: [
      { id: 's1', name: '陶陶居茶楼', rawCategory: 'restaurant', kind: 'food', buildingId: 'b_shop_1', x: 12, z: 8, normal: [0, 1], t: 2 },
      { id: 's2', name: '点都德', rawCategory: 'restaurant', kind: 'food', buildingId: 'b_shop_2', x: 32, z: 14, normal: [1, 0], t: 4 },
    ],
    directoryBoards: [
      { id: 'd1', buildingId: 'b_dir_1', x: -18, z: 10, normal: [0, -1], entries: [{ id: 'e1', name: '高德置地', kind: 'office' }, { id: 'e2', name: '大会堂', kind: 'civic' }] },
      { id: 'd2', buildingId: 'b_dir_2', x: 46, z: -22, normal: [-1, 0], entries: [{ id: 'e3', name: '市政礼堂', kind: 'civic' }, { id: 'e4', name: '服务中心', kind: 'civic' }] },
    ],
    towerInferences: [],
    streetSigns: [],
    houseNumbers: [
      { id: 'h1', houseNumber: '18号', displayLabel: '18号', buildingId: 'b_hn_1', x: -60, z: 25, normal: [0, 1] },
    ],
  };
}

describe('pilotRmInteriorsForScene 与 interiorFurniturePlacements 回退接线', () => {
  it('guangzhou / futian / chaozhou 返回确定性试点房间，并避开 existingBuildingIds', () => {
    const gz = makeGroundL2Fixture('guangzhou');
    const a = pilotRmInteriorsForScene('guangzhou', gz, new Set(['b_dir_1']));
    const b = pilotRmInteriorsForScene('guangzhou', gz, new Set(['b_dir_1']));
    expect(a).toEqual(b);
    expect(a.map(i => i.room.template)).toEqual(['office', 'auditorium', 'teahouse']);
    expect(a.every(i => i.buildingId !== 'b_dir_1')).toBe(true);
    expect(new Set(a.map(i => i.buildingId)).size).toBe(3);

    for (const room of a) {
      expect(interiorFurniturePlacements(room).length).toBeGreaterThan(0);
      expect(interiorShellPlacements(room).length).toBeGreaterThan(0);
    }

    expect(pilotRmInteriorsForScene('futian', makeGroundL2Fixture('futian')).map(i => i.room.template))
      .toEqual(['office', 'auditorium']);
    expect(pilotRmInteriorsForScene('chaozhou', makeGroundL2Fixture('chaozhou')).map(i => i.room.template))
      .toEqual(['teahouse']);
    expect(pilotRmInteriorsForScene('nanshan', makeGroundL2Fixture('nanshan'))).toEqual([]);
    expect(pilotRmInteriorsForScene('guangzhou', null)).toEqual([]);
  });

  it('显式带 furniture[] 的旧房间不走 rm_* 模板回退', () => {
    const legacy: CityInterior = {
      buildingId: 'legacy_of',
      portal: { center: [0, 0], radius: 3, yaw: 0 },
      room: { rings: [[[-5, 0], [5, 0], [5, 8], [-5, 8]]], height: 4.2, style: 'hall' },
      spawn: [0, 2],
      furniture: [{ module: 'of_desk', x: 0, z: 4, yaw: 0 }],
    };
    const placed = interiorFurniturePlacements(legacy);
    expect(placed).toHaveLength(1);
    expect(placed[0]!.moduleId).toBe('of_desk');
  });
});
