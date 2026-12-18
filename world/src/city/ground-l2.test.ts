import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  GROUND_L2,
  GROUND_L2_SCENES,
  LOCAL_POI_SCENES,
  archwayPlaquesLayer,
  archwaysStructureGeometry,
  civicPlatesGeometryFromPlates,
  formatBoardLines,
  groundL2Layers,
  normalizeXZ,
  parseGroundL2,
  planArchwayPlaques,
  planCivicPlates,
  planSignPlates,
  shopSignColor,
  shopSignWidth,
  signsGeometry,
  storefrontsGeometry,
  streetSignPolesGeometry,
  type GroundL2Data,
} from './ground-l2';
import { loadGroundL2 } from './runtime';

function makeValidRaw(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    version: 1,
    scene: 'futian',
    bounds: [-500, -500, 500, 500],
    stats: { shops: 2, archways: 1 },
    licenseAudit: {
      forbidCommercial: false,
      distributable: true,
      licenses: ['ODbL-1.0'],
      hasNonDistributable: false,
      nonDistributableLicensesPresent: [],
    },
    archways: [
      {
        id: 'arch-1',
        name: '潮州广济楼牌坊',
        rawCategory: 'historic=arch',
        kind: 'archway',
        placement: 'cross_road',
        x: 10,
        z: 20,
        normal: [0.6, 0.8],
        span: 8.4,
        roadName: '太平路',
      },
    ],
    groundShops: [
      {
        id: 'shop-1',
        name: '喜茶',
        rawCategory: 'amenity=cafe',
        kind: 'tea',
        buildingId: 'b-1',
        buildingName: '中心城',
        x: 5,
        z: -12,
        normal: [1, 0],
        t: 0.4,
      },
      {
        id: 'shop-2',
        name: '中国工商银行深圳福田支行营业部',
        rawCategory: 'amenity=bank',
        kind: 'bank',
        buildingId: 'b-2',
        buildingName: null,
        x: -18,
        z: 30,
        normal: [-0.7071, 0.7071],
        t: 0.7,
      },
    ],
    directoryBoards: [
      {
        id: 'board-1',
        buildingId: 'b-1',
        buildingName: '平安金融中心裙楼',
        x: 100,
        z: -40,
        normal: [0, -1],
        entries: [
          { id: 'e1', name: '星巴克臻选', kind: 'cafe' },
          { id: 'e2', name: '全家便利店24小时营业门店超级长名字', kind: 'convenience' },
          { id: 'e3', name: '海王星辰健康药房', kind: 'pharmacy' },
          { id: 'e4', name: '招商银行', kind: 'bank' },
          { id: 'e5', name: '不应出现的第五行', kind: 'restaurant' },
        ],
      },
    ],
    towerInferences: [],
    ...overrides,
  };
}

function assertNoNaN(geometry: THREE.BufferGeometry): void {
  for (const attrName of ['position', 'normal', 'uv', 'color']) {
    const attr = geometry.getAttribute(attrName);
    if (!attr) continue;
    const arr = attr.array;
    for (let i = 0; i < arr.length; i++) {
      expect(Number.isFinite(arr[i])).toBe(true);
    }
  }
}

function triangleNormal(pos: THREE.BufferAttribute, i0: number, i1: number, i2: number): [number, number, number] {
  const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
  const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
  const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  return len > 1e-8 ? [nx / len, ny / len, nz / len] : [0, 0, 0];
}

describe('ground-l2（地面 L2 招牌/水牌/牌坊）', () => {
  it('白名单覆盖全部 32 座目标城市且排除 szbay', () => {
    expect(GROUND_L2_SCENES.size).toBe(32);
    for (const scene of LOCAL_POI_SCENES) {
      expect(GROUND_L2_SCENES.has(scene)).toBe(true);
    }
    expect(GROUND_L2_SCENES.has('szbay')).toBe(false);
    expect(GROUND_L2_SCENES.has('unknown-city')).toBe(false);
  });

  it('parseGroundL2：合法解析 + 合规硬闸门拦截不合规数据', () => {
    const parsed = parseGroundL2(makeValidRaw());
    expect(parsed.scene).toBe('futian');
    expect(parsed.groundShops.length).toBe(2);
    expect(parsed.archways.length).toBe(1);
    expect(parsed.directoryBoards.length).toBe(1);

    // 拒绝 distributable: false
    expect(() =>
      parseGroundL2(makeValidRaw({
        licenseAudit: {
          forbidCommercial: true,
          distributable: false,
          licenses: ['NC'],
          hasNonDistributable: false,
          nonDistributableLicensesPresent: [],
        },
      })),
    ).toThrow(/合规闸门/);

    // 拒绝 hasNonDistributable: true
    expect(() =>
      parseGroundL2(makeValidRaw({
        licenseAudit: {
          forbidCommercial: false,
          distributable: true,
          licenses: ['CC-BY-NC'],
          hasNonDistributable: true,
          nonDistributableLicensesPresent: ['CC-BY-NC'],
        },
      })),
    ).toThrow(/合规闸门/);

    // 拒绝 version != 1 或非对象
    expect(() => parseGroundL2(null)).toThrow();
    expect(() => parseGroundL2(makeValidRaw({ version: 2 }))).toThrow();
  });

  it('parseGroundL2：自动过滤无名招牌、无名牌坊与空条目水牌', () => {
    const parsed = parseGroundL2(makeValidRaw({
      groundShops: [
        { id: 's-empty', name: '   ', rawCategory: '', kind: 'cafe', buildingId: 'b1', x: 0, z: 0, normal: [1, 0], t: 0.5 },
        { id: 's-ok', name: '瑞幸咖啡', rawCategory: '', kind: 'cafe', buildingId: 'b1', x: 1, z: 2, normal: [0, 1], t: 0.5 },
      ],
      archways: [
        { id: 'a-empty', name: '', rawCategory: '', kind: 'archway', placement: 'cross_road', x: 0, z: 0, normal: [0, 1], span: 6 },
      ],
      directoryBoards: [
        {
          id: 'b-empty', buildingId: 'b1', x: 0, z: 0, normal: [0, 1],
          entries: [{ id: 'e0', name: '  ', kind: 'cafe' }],
        },
        {
          id: 'b-ok', buildingId: 'b2', x: 3, z: 4, normal: [1, 0],
          entries: [
            { id: 'e1', name: '', kind: 'cafe' },
            { id: 'e2', name: '奈雪的茶', kind: 'tea' },
          ],
        },
      ],
    }));

    expect(parsed.groundShops.map(s => s.id)).toEqual(['s-ok']);
    expect(parsed.archways.length).toBe(0);
    expect(parsed.directoryBoards.length).toBe(1);
    expect(parsed.directoryBoards[0]!.entries.map(e => e.name)).toEqual(['奈雪的茶']);
  });

  it('招牌几何：y=3.125、宽度 <=3.15m、minY>0、三角形法线点积 >0.99、零 NaN', () => {
    const data = parseGroundL2(makeValidRaw());
    const { plates, atlasWidth, atlasHeight, stats } = planSignPlates(data);
    expect(atlasWidth).toBe(4096);
    expect(atlasHeight).toBeLessThanOrEqual(4096);
    expect(atlasHeight & (atlasHeight - 1)).toBe(0);
    expect(stats.shops).toBe(2);
    expect(stats.boards).toBe(1);
    expect(stats.plates).toBe(3);

    const shops = plates.filter(p => p.variant === 'shop');
    for (const shop of shops) {
      expect(shop.y).toBeCloseTo(GROUND_L2.shopSignY, 5);
      expect(shop.width).toBeGreaterThanOrEqual(1.6);
      expect(shop.width).toBeLessThanOrEqual(3.15);
      expect(shop.height).toBeCloseTo(0.62, 5);
      expect(shop.cell.h).toBe(40);
    }
    expect(shopSignWidth('一')).toBe(1.6);
    expect(shopSignWidth('非常非常长的银行连锁商业旗舰店名称')).toBe(3.15);

    const boards = plates.filter(p => p.variant === 'board');
    expect(boards.length).toBe(1);
    expect(boards[0]!.y).toBeCloseTo(1.60, 5);
    expect(boards[0]!.width).toBeCloseTo(1.15, 5);
    expect(boards[0]!.height).toBeCloseTo(1.40, 5);
    expect(boards[0]!.cell.h).toBe(96);

    const geometry = signsGeometry(data);
    assertNoNaN(geometry);
    const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
    const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
    const index = geometry.getIndex()!;
    expect(pos.count).toBe(plates.length * 4);
    expect(index.count).toBe(plates.length * 6);

    let minY = Infinity;
    for (let i = 0; i < pos.count; i++) {
      minY = Math.min(minY, pos.getY(i));
      expect(uv.getX(i)).toBeGreaterThanOrEqual(0);
      expect(uv.getX(i)).toBeLessThanOrEqual(1);
      expect(uv.getY(i)).toBeGreaterThanOrEqual(0);
      expect(uv.getY(i)).toBeLessThanOrEqual(1);
    }
    expect(minY).toBeGreaterThan(0);

    // 验证每块牌两个三角形的真实几何绕序法线与外法线 (nx, 0, nz) 点积 > 0.99
    for (let p = 0; p < plates.length; p++) {
      const plate = plates[p]!;
      const triStart = p * 6;
      for (let t = 0; t < 2; t++) {
        const i0 = index.getX(triStart + t * 3);
        const i1 = index.getX(triStart + t * 3 + 1);
        const i2 = index.getX(triStart + t * 3 + 2);
        const [gnx, gny, gnz] = triangleNormal(pos, i0, i1, i2);
        const dot = gnx * plate.nx + gny * 0 + gnz * plate.nz;
        expect(dot).toBeGreaterThan(0.99);
      }
    }

    expect((geometry.userData as { groundL2Signs: typeof stats }).groundL2Signs).toEqual(stats);
  });

  it('业态配色与水牌最多 4 行截断', () => {
    expect(shopSignColor('bank')).toBe('#163a6b');
    expect(shopSignColor('cafe')).toBe('#4e301d');
    expect(shopSignColor('restaurant')).toBe('#8f3b14');
    expect(shopSignColor('fast_food')).toBe('#8f3b14');
    expect(shopSignColor('convenience')).toBe('#195c34');
    expect(shopSignColor('pharmacy')).toBe('#126b5c');
    expect(shopSignColor('bakery')).toBe('#7a4c14');
    expect(shopSignColor('fuel')).toBe('#7a1c1c');
    expect(shopSignColor('unknown_kind')).toBe('#25303d');

    const lines = formatBoardLines([
      { id: '1', name: '短店名', kind: 'cafe' },
      { id: '2', name: '全家便利店二十四小时营业超级旗舰店', kind: 'convenience' },
      { id: '3', name: '第三行', kind: 'bank' },
      { id: '4', name: '第四行', kind: 'tea' },
      { id: '5', name: '第五行应被裁掉', kind: 'fuel' },
    ]);
    expect(lines.length).toBe(4);
    expect(lines[0]).toBe('短店名');
    expect(lines[1]!.endsWith('…')).toBe(true);
    expect(lines[1]!.length).toBeLessThan(15);
  });

  it('牌坊结构：主跨 y<5.2m 中央净空零遮挡、柱子沿切线 ±span/2 展开', () => {
    const data = parseGroundL2(makeValidRaw());
    const arch = data.archways[0]!;
    const [nx, nz] = normalizeXZ(arch.normal);
    // 切线方向 right = (nz, -nx)
    const tx = nz;
    const tz = -nx;

    const geom = archwaysStructureGeometry([arch]);
    assertNoNaN(geom);
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    const stats = (geom.userData as { groundL2Archways: { count: number; triangles: number } }).groundL2Archways;
    expect(stats.count).toBe(1);
    expect(stats.triangles).toBe(pos.count / 3);

    const clearanceHalfT = arch.span / 2 - 0.5;
    let minY = Infinity;
    let maxY = -Infinity;
    let hasLeftMainPillar = false;
    let hasRightMainPillar = false;
    let hasLeftSidePillar = false;
    let hasRightSidePillar = false;

    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i) - arch.x;
      const vy = pos.getY(i);
      const vz = pos.getZ(i) - arch.z;
      const alongT = vx * tx + vz * tz;
      const alongN = vx * nx + vz * nz;
      minY = Math.min(minY, vy);
      maxY = Math.max(maxY, vy);

      // 中央通廊 |alongT| < span/2 - 0.5 且 y < 5.2m 内不允许有任何顶点
      if (vy < GROUND_L2.archwayMinClearanceY) {
        expect(Math.abs(alongT)).toBeGreaterThanOrEqual(clearanceHalfT - 1e-4);
      }

      // 检验柱子确在切线方向 ±span/2 与 ±(span/2 + 1.5)，且不在法线方向（道路纵向）挡路
      if (vy < 5.0) {
        expect(Math.abs(alongN)).toBeLessThan(0.5);
      }
      if (Math.abs(vy - 0.65) < 0.02) {
        if (Math.abs(alongT + arch.span / 2) < 0.35) hasLeftMainPillar = true;
        if (Math.abs(alongT - arch.span / 2) < 0.35) hasRightMainPillar = true;
        if (Math.abs(alongT + (arch.span / 2 + 1.5)) < 0.35) hasLeftSidePillar = true;
        if (Math.abs(alongT - (arch.span / 2 + 1.5)) < 0.35) hasRightSidePillar = true;
      }
    }

    // 再逐三角形验证没有三角形横跨中央净空区（防止大盒跨过通道）
    for (let i = 0; i < pos.count; i += 3) {
      let triMinT = Infinity;
      let triMaxT = -Infinity;
      let triMinY = Infinity;
      for (let k = 0; k < 3; k++) {
        const vx = pos.getX(i + k) - arch.x;
        const vy = pos.getY(i + k);
        const vz = pos.getZ(i + k) - arch.z;
        const t = vx * tx + vz * tz;
        triMinT = Math.min(triMinT, t);
        triMaxT = Math.max(triMaxT, t);
        triMinY = Math.min(triMinY, vy);
      }
      if (triMinY < GROUND_L2.archwayMinClearanceY) {
        const overlapsCorridor = triMaxT > -clearanceHalfT + 1e-3 && triMinT < clearanceHalfT - 1e-3;
        expect(overlapsCorridor).toBe(false);
      }
    }

    expect(minY).toBeGreaterThanOrEqual(0);
    expect(maxY).toBeGreaterThanOrEqual(8.3);
    expect(maxY).toBeLessThanOrEqual(8.9);
    expect(hasLeftMainPillar && hasRightMainPillar).toBe(true);
    expect(hasLeftSidePillar && hasRightSidePillar).toBe(true);

    // 窄牌坊（span < 7.0）不生成外侧副柱
    const narrowGeom = archwaysStructureGeometry([{ ...arch, span: 5.2 }]);
    expect(narrowGeom.getAttribute('position').count).toBeLessThan(pos.count);
  });

  it('牌坊双面匾额：y=6.25m、正反面法线互反且点积 >0.99、无 NaN', () => {
    const data = parseGroundL2(makeValidRaw());
    const arch = data.archways[0]!;
    const [nx, nz] = normalizeXZ(arch.normal);
    const { plates, stats } = planArchwayPlaques([arch]);
    expect(plates.length).toBe(2);
    expect(stats).toEqual({ count: 1, plates: 2, triangles: 4 });

    const layer = archwayPlaquesLayer([arch]);
    expect(layer).not.toBeNull();
    assertNoNaN(layer!.geometry);
    const pos = layer!.geometry.getAttribute('position') as THREE.BufferAttribute;
    const index = layer!.geometry.getIndex()!;
    expect(pos.count).toBe(8);
    expect(index.count).toBe(12);

    // 前匾额（第 0..1 个三角）法线 = (+nx, 0, +nz)
    const [fnx, fny, fnz] = triangleNormal(pos, index.getX(0), index.getX(1), index.getX(2));
    expect(fnx * nx + fnz * nz).toBeGreaterThan(0.99);
    expect(Math.abs(fny)).toBeLessThan(1e-5);

    // 后匾额（第 2..3 个三角）法线 = (-nx, 0, -nz)，与正面互反
    const [bnx, bny, bnz] = triangleNormal(pos, index.getX(6), index.getX(7), index.getX(8));
    expect(bnx * (-nx) + bnz * (-nz)).toBeGreaterThan(0.99);
    expect(fnx * bnx + fny * bny + fnz * bnz).toBeLessThan(-0.99);
  });

  it('城楼重叠建筑体块时构筑屋顶冠顶且双面匾额抬高到建筑外侧', () => {
    const crownedArch = parseGroundL2(makeValidRaw({
      archways: [{
        id: 'cz-gate',
        name: '竹木门城楼',
        rawCategory: 'historic=city_gate',
        kind: 'city_gate',
        placement: 'cross_road',
        x: 0,
        z: 0,
        normal: [0, 1],
        span: 7.0,
        overlapBuildingHeightM: 10.0,
        overlapBuildingDepthM: 8.0,
      }],
    })).archways[0]!;

    const geom = archwaysStructureGeometry([crownedArch]);
    assertNoNaN(geom);
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      minY = Math.min(minY, pos.getY(i));
      maxY = Math.max(maxY, pos.getY(i));
    }
    expect(minY).toBeGreaterThanOrEqual(10.55 - 1e-4);
    expect(maxY).toBeGreaterThanOrEqual(14.5);

    const { plates } = planArchwayPlaques([crownedArch]);
    expect(plates.length).toBe(2);
    expect(plates[0]!.y).toBeCloseTo(12.40, 5);
    expect(plates[0]!.z).toBeCloseTo(1.54, 5);
    expect(plates[1]!.z).toBeCloseTo(-1.54, 5);
  });

  it('真实 macau.json 全部招牌+水牌零截断打入 4096² 单图集', () => {
    const macauUrl = new URL('../../assets/city/ground-l2/macau.json', import.meta.url);
    if (!existsSync(macauUrl)) return;
    const raw = JSON.parse(readFileSync(macauUrl, 'utf8'));
    const data = parseGroundL2(raw);
    const expected = data.groundShops.length + data.directoryBoards.length;
    const { atlasWidth, atlasHeight, stats } = planSignPlates(data);
    expect(atlasWidth).toBe(4096);
    expect(atlasHeight).toBeLessThanOrEqual(4096);
    expect(stats.plates).toBe(expected);
    expect(stats.boards).toBe(data.directoryBoards.length);
  });

  it('路口双臂路名牌与门牌号：按路名复用图集、正反双面法线互反、真实六城零截断', () => {
    const raw = makeValidRaw({
      streetSigns: [
        {
          id: 'ss-1',
          x: 100,
          z: 50,
          primaryRoad: '深南大道',
          primaryDir: [1, 0],
          secondaryRoad: '益田路',
          secondaryDir: [0, 1],
        },
        {
          id: 'ss-2',
          x: 180,
          z: 50,
          primaryRoad: '深南大道',
          primaryDir: [1, 0],
          secondaryRoad: '新洲路',
          secondaryDir: [0, 1],
        },
      ],
      houseNumbers: [
        {
          id: 'hn-1',
          streetName: '益田路',
          houseNumber: '5013号',
          displayLabel: '益田路 5013号',
          buildingId: 'b-1',
          x: 20,
          z: 30,
          normal: [0, 1],
        },
        {
          id: 'hn-2',
          streetName: null,
          houseNumber: '277号',
          displayLabel: '277号',
          buildingId: 'b-2',
          x: 40,
          z: 30,
          normal: [1, 0],
        },
      ],
    });
    const data = parseGroundL2(raw);
    expect(data.streetSigns.length).toBe(2);
    expect(data.houseNumbers.length).toBe(2);

    const poleGeom = streetSignPolesGeometry(data.streetSigns);
    assertNoNaN(poleGeom);
    const polePos = poleGeom.getAttribute('position') as THREE.BufferAttribute;
    let pMinY = Infinity, pMaxY = -Infinity;
    for (let i = 0; i < polePos.count; i++) {
      pMinY = Math.min(pMinY, polePos.getY(i));
      pMaxY = Math.max(pMaxY, polePos.getY(i));
    }
    expect(pMinY).toBeCloseTo(0, 4);
    expect(pMaxY).toBeCloseTo(GROUND_L2.streetPoleHeight, 4);

    const { plates, entries, atlasWidth, atlasHeight, stats } = planCivicPlates(data);
    // 2 座路牌共 4 臂 = 8 面片，深南大道复用图集只占 1 格 → 3 独特路名 + 2 门牌 = 5 图集格
    expect(stats.streetSignCount).toBe(2);
    expect(stats.uniqueRoadNames).toBe(3);
    expect(stats.roadQuads).toBe(8);
    expect(stats.houseNumbers).toBe(2);
    expect(stats.plates).toBe(10);
    expect(entries.length).toBe(5);
    expect(atlasWidth).toBe(4096);
    expect(atlasHeight).toBeLessThanOrEqual(4096);

    const plateGeom = civicPlatesGeometryFromPlates(plates, stats);
    assertNoNaN(plateGeom);
    const pos = plateGeom.getAttribute('position') as THREE.BufferAttribute;
    const index = plateGeom.getIndex()!;
    // 第 0 张（正面）与第 1 张（背面）双面路牌法线互反
    const nFront = triangleNormal(pos, index.getX(0), index.getX(1), index.getX(2));
    const nBack = triangleNormal(pos, index.getX(6), index.getX(7), index.getX(8));
    expect(nFront[0] * nBack[0] + nFront[2] * nBack[2]).toBeLessThan(-0.99);

    const layers = groundL2Layers(data);
    expect(layers.streetPoles).toBeDefined();
    expect(layers.civicPlates).toBeDefined();

    // 真实 macau.json 市政牌与商铺照样 4096² + 2px gutter 零截断、零重叠
    const macauUrl = new URL('../../assets/city/ground-l2/macau.json', import.meta.url);
    if (existsSync(macauUrl)) {
      const macauData = parseGroundL2(JSON.parse(readFileSync(macauUrl, 'utf8')));
      const mSigns = planSignPlates(macauData);
      expect(mSigns.stats.shops).toBe(macauData.groundShops.length);
      expect(mSigns.atlasHeight).toBeLessThanOrEqual(4096);
      for (let i = 1; i < mSigns.plates.length; i++) {
        const a = mSigns.plates[i - 1]!.cell;
        const b = mSigns.plates[i]!.cell;
        if (a.y === b.y) {
          expect(b.x).toBeGreaterThanOrEqual(a.x + a.w + GROUND_L2.atlasGutter);
        }
      }
      const mPlan = planCivicPlates(macauData);
      expect(mPlan.stats.streetSignCount).toBe(macauData.streetSigns.length);
      expect(mPlan.stats.houseNumbers).toBe(macauData.houseNumbers.length);
      expect(mPlan.atlasHeight).toBeLessThanOrEqual(4096);
    }

    // 图集溢出时，立柱数不得超过实际分到路牌面片的路口数（绝不画光杆立柱）
    const overflowRoads: Record<string, unknown>[] = [];
    for (let i = 0; i < 6500; i++) {
      overflowRoads.push({
        id: `ov:${i}`,
        x: i * 10,
        z: 0,
        primaryRoad: `测试超长东路_${i}`,
        primaryDir: [1, 0],
        secondaryRoad: `测试超长北路_${i}`,
        secondaryDir: [0, 1],
      });
    }
    const overflowData = parseGroundL2(makeValidRaw({ streetSigns: overflowRoads, houseNumbers: [] }));
    const ovPlan = planCivicPlates(overflowData);
    expect(ovPlan.placedStreetSignIds.size).toBeLessThan(overflowRoads.length);
    const ovLayers = groundL2Layers(overflowData);
    const ovPoleStats = (ovLayers.streetPoles!.geometry.userData as { groundL2StreetPoles: { count: number } }).groundL2StreetPoles;
    expect(ovPoleStats.count).toBe(ovPlan.placedStreetSignIds.size);
  });

  it('groundL2Layers 与 loadGroundL2：按需白名单加载与异常降级', async () => {
    const data: GroundL2Data = parseGroundL2(makeValidRaw());
    const layers = groundL2Layers(data);
    expect(layers.storefronts).toBeDefined();
    expect(layers.storefronts!.material.name).toBe('city-l2-storefronts');
    expect(layers.storefronts!.material.vertexColors).toBe(true);
    expect(layers.signs).toBeDefined();
    expect(layers.archways).toBeDefined();
    expect(layers.plaques).toBeDefined();
    expect(groundL2Layers(data, { enabled: false })).toEqual({});

    // 非白名单城市（szbay / unknown-city）零请求直接返回 null
    const nonWhitelistFetch = vi.fn();
    expect(await loadGroundL2('szbay', 'http://localhost/', nonWhitelistFetch as unknown as typeof fetch)).toBeNull();
    expect(nonWhitelistFetch).not.toHaveBeenCalled();

    // 404 / 合规报错只 warn 并返回 null
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch404 = vi.fn(async () => new Response('not found', { status: 404 }));
    expect(await loadGroundL2('futian', 'http://localhost/', fetch404 as unknown as typeof fetch)).toBeNull();
    expect(warnSpy).toHaveBeenCalled();

    const fetchBadLicense = vi.fn(async () => new Response(JSON.stringify(makeValidRaw({
      licenseAudit: { forbidCommercial: true, distributable: false, licenses: [], hasNonDistributable: true, nonDistributableLicensesPresent: ['NC'] },
    })), { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await loadGroundL2('futian', 'http://localhost/', fetchBadLicense as unknown as typeof fetch)).toBeNull();

    // 合法白名单请求返回 GroundL2Data
    const fetchOk = vi.fn(async () => new Response(JSON.stringify(makeValidRaw()), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const loaded = await loadGroundL2('futian', 'http://localhost/', fetchOk as unknown as typeof fetch);
    expect(loaded).not.toBeNull();
    expect(loaded!.scene).toBe('futian');
    expect(loaded!.groundShops.length).toBe(2);
    warnSpy.mockRestore();
  });

  it('storefrontsGeometry：3D 立体店面、雨棚顶沿不遮挡招牌、岭南街区加木楣与角灯', () => {
    const empty = storefrontsGeometry([], 'futian');
    expect((empty.userData as { groundL2Storefronts: { count: number; triangles: number } }).groundL2Storefronts).toEqual({
      count: 0,
      triangles: 0,
    });

    const data = parseGroundL2(makeValidRaw());
    const stdGeom = storefrontsGeometry(data.groundShops, 'futian');
    assertNoNaN(stdGeom);
    const stdStats = (stdGeom.userData as { groundL2Storefronts: { count: number; triangles: number } }).groundL2Storefronts;
    expect(stdStats.count).toBe(2);
    // 每店 9 个盒子 × 12 三角 = 108 三角
    expect(stdStats.triangles).toBe(2 * 9 * 12);

    // 验证所有雨棚（第 8 个盒：offset 0..7 后的第 8 个，即索引 7）顶沿 y <= 2.80 < 2.815，且灯箱前缘 <= 0.295 < 0.30
    const pos = stdGeom.getAttribute('position') as THREE.BufferAttribute;
    const vertsPerBox = 36;
    const awningBoxIdx = 7;
    const lightboxBoxIdx = 8;
    const shop0 = data.groundShops[0]!;
    const [nx, nz] = normalizeXZ(shop0.normal);
    let awningMaxY = -Infinity;
    for (let i = awningBoxIdx * vertsPerBox; i < (awningBoxIdx + 1) * vertsPerBox; i++) {
      awningMaxY = Math.max(awningMaxY, pos.getY(i));
    }
    expect(awningMaxY).toBeLessThanOrEqual(2.80);
    expect(awningMaxY).toBeLessThan(GROUND_L2.shopSignY - GROUND_L2.shopSignHeight / 2);

    let lightboxMaxOutward = -Infinity;
    for (let i = lightboxBoxIdx * vertsPerBox; i < (lightboxBoxIdx + 1) * vertsPerBox; i++) {
      const outward = (pos.getX(i) - shop0.x) * nx + (pos.getZ(i) - shop0.z) * nz;
      lightboxMaxOutward = Math.max(lightboxMaxOutward, outward);
    }
    expect(lightboxMaxOutward).toBeLessThan(GROUND_L2.shopNormalOffset);

    // 岭南街区（潮州等）比标准街区多出暖木门楣与双角灯（14 盒 vs 9 盒）
    const lingnanGeom = storefrontsGeometry(data.groundShops, 'chaozhou');
    assertNoNaN(lingnanGeom);
    const lingnanStats = (lingnanGeom.userData as { groundL2Storefronts: { count: number; triangles: number } }).groundL2Storefronts;
    expect(lingnanStats.count).toBe(2);
    expect(lingnanStats.triangles).toBeGreaterThan(stdStats.triangles);
    expect(lingnanStats.triangles).toBe(2 * 14 * 12);
  });

  it('LOCAL_POI_SCENES 与 parseGroundL2 allowLocalDev 开关边界', () => {
    expect(LOCAL_POI_SCENES.size).toBe(32);
    expect(LOCAL_POI_SCENES.has('szbay')).toBe(false);
    expect(LOCAL_POI_SCENES.has('baoan-pilot')).toBe(true);
    expect(LOCAL_POI_SCENES.has('futian')).toBe(true);

    const nonDistRaw = makeValidRaw({
      scene: 'baoan-pilot',
      licenseAudit: {
        forbidCommercial: true,
        distributable: false,
        licenses: ['AMAP-LOCAL-DEV'],
        hasNonDistributable: true,
        nonDistributableLicensesPresent: ['AMAP-LOCAL-DEV'],
      },
    });
    expect(() => parseGroundL2(nonDistRaw)).toThrow(/合规闸门/);
    const localParsed = parseGroundL2(nonDistRaw, { allowLocalDev: true });
    expect(localParsed.scene).toBe('baoan-pilot');
    expect(localParsed.groundShops.length).toBe(2);
    expect(localParsed.licenseAudit.distributable).toBe(false);
  });
});
