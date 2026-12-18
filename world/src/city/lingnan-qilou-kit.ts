/**
 * 第 2 批 · 岭南连续可穿行骑楼街景组件包（`lq_*` 14 件）组装规则（2026-12-18）。
 *
 * 与 `ground-l2-props.ts` 的广东四件套（`gd_*`）共用同一条实例化 + 三层实时 LOD（55m/140m/600m）
 * + 解析碰撞环通道，但本模块负责按「3.8m 开间 × 4.6m 首层净高 × 2.25m 可走连廊」拼出连续骑楼街廓：
 *   - 结构体（3+1）：`lq_bay_mid`、`lq_bay_corner`、`lq_pier_end`、`lq_arch_fascia`
 *   - 门窗/雨棚/匾额（3+2）：`lq_door_wood`、`lq_awning_cloth`、`lq_sign_plaque`、`lq_balcony_upper`、`lq_window_manchu`
 *   - 首层折闸与街道烟火（1+4）：`lq_shutter_fold`、`lq_lamp_retro`、`lq_ac_utility`、`lq_lantern_hang`、`lq_curb_planter`
 *
 * 纪律：
 *   - 零 DOM 依赖，可在 node / vitest 直接单测；
 *   - 自动避开已放置的 `gd_qilou_front` / `gd_teahouse_front` / `gd_night_stall` 与 `gd_banyan_tree`；
 *   - 招牌匾额 `lq_sign_plaque` 放到 `y = 3.65m`（高于 `ground-l2.ts` `shopSignY = 3.125m` 真实店招），零重影遮挡。
 */

import type { GroundL2Data } from './ground-l2';
import type { GdPropPlacement } from './ground-l2-props';

export const LQ_KIT_MODULES = [
  'lq_bay_mid',
  'lq_bay_corner',
  'lq_pier_end',
  'lq_arch_fascia',
  'lq_door_wood',
  'lq_awning_cloth',
  'lq_sign_plaque',
  'lq_lamp_retro',
  'lq_ac_utility',
  'lq_lantern_hang',
  'lq_balcony_upper',
  'lq_window_manchu',
  'lq_shutter_fold',
  'lq_curb_planter',
] as const;

export type LqKitModuleId = (typeof LQ_KIT_MODULES)[number];

const LQ_KIT_SET: ReadonlySet<string> = new Set(LQ_KIT_MODULES);

export function isLingnanQilouModule(id: string): id is LqKitModuleId {
  return LQ_KIT_SET.has(id);
}

export interface LqKitModuleSpec {
  yawOffset: number;
  normalOffset: number;
  y: number;
  scale: [number, number, number];
  aoScale?: [number, number];
  maxCount: number;
}

export const LQ_BAY_PITCH_M = 3.8;

export const LQ_KIT_SPECS: Readonly<Record<LqKitModuleId, LqKitModuleSpec>> = {
  lq_bay_mid: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.25,
    y: 0,
    scale: [2.8, 4.6, 3.8],
    aoScale: [1.1, 3.8],
    maxCount: 150,
  },
  lq_bay_corner: {
    yawOffset: -Math.PI / 4,
    normalOffset: 2.25,
    y: 0,
    scale: [4.4, 4.6, 4.4],
    aoScale: [3.6, 3.6],
    maxCount: 24,
  },
  lq_pier_end: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.25,
    y: 0,
    scale: [2.4, 4.6, 2.4],
    aoScale: [0.9, 0.9],
    maxCount: 100,
  },
  lq_arch_fascia: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.28,
    y: 5.22,
    scale: [2.6, 3.2, 3.8],
    maxCount: 80,
  },
  lq_door_wood: {
    yawOffset: -Math.PI / 2,
    normalOffset: 0.36,
    y: 0,
    scale: [1.8, 3.05, 3.4],
    aoScale: [0.7, 2.3],
    maxCount: 90,
  },
  lq_awning_cloth: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.78,
    y: 2.68,
    scale: [2.6, 1.65, 3.4],
    maxCount: 80,
  },
  lq_sign_plaque: {
    yawOffset: -Math.PI / 2,
    normalOffset: 2.58,
    y: 3.65,
    scale: [2.6, 1.35, 2.35],
    maxCount: 80,
  },
  lq_lamp_retro: {
    yawOffset: -Math.PI / 2,
    normalOffset: 3.55,
    y: 0,
    scale: [4.2, 4.2, 4.2],
    aoScale: [0.9, 0.9],
    maxCount: 80,
  },
  lq_ac_utility: {
    yawOffset: -Math.PI / 2,
    normalOffset: 0.42,
    y: 4.95,
    scale: [1.05, 1.05, 1.15],
    maxCount: 60,
  },
  lq_lantern_hang: {
    yawOffset: 0,
    normalOffset: 1.45,
    y: 2.85,
    scale: [1.15, 1.15, 1.15],
    maxCount: 90,
  },
  lq_balcony_upper: {
    yawOffset: -Math.PI / 2,
    normalOffset: 1.24,
    y: 4.55,
    scale: [6.4, 2.2, 3.8],
    maxCount: 150,
  },
  lq_window_manchu: {
    yawOffset: -Math.PI / 2,
    normalOffset: 0.25,
    y: 5.05,
    scale: [1.6, 1.85, 2.15],
    maxCount: 140,
  },
  lq_shutter_fold: {
    yawOffset: -Math.PI / 2,
    normalOffset: 0.36,
    y: 0,
    scale: [1.5, 3.55, 2.65],
    aoScale: [0.7, 2.6],
    maxCount: 90,
  },
  lq_curb_planter: {
    yawOffset: -Math.PI / 2,
    normalOffset: 3.55,
    y: 0,
    scale: [1.65, 1.55, 1.65],
    aoScale: [1.1, 1.7],
    maxCount: 90,
  },
};

const HISTORIC_LINGNAN_SCENES: ReadonlySet<string> = new Set([
  'chaozhou',
  'guangzhou',
  'foshan',
  'zhaoqing',
  'jiangmen',
  'macau',
  'shantou',
  'jieyang',
  'zhongshan',
  'meizhou',
  'shaoguan',
  'yangjiang',
  'maoming',
  'zhanjiang',
  'qingyuan',
  'heyuan',
  'shanwei',
  'yunfu',
]);

function normalize2D(nx: number, nz: number): [number, number] | null {
  const len = Math.hypot(nx, nz);
  if (!Number.isFinite(len) || len < 1e-4) return null;
  return [nx / len, nz / len];
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function isFarFromAll(
  x: number,
  z: number,
  points: readonly { x: number; z: number }[],
  minDist: number,
): boolean {
  const minDistSq = minDist * minDist;
  for (const pt of points) {
    const dx = x - pt.x;
    const dz = z - pt.z;
    if (dx * dx + dz * dz < minDistSq) return false;
  }
  return true;
}

/** 规划第 2 批 14 件岭南连续骑楼套件摆放表（纯函数、确定性、避开 `existingGdProps`）。 */
export function planLingnanQilouStreet(
  data: GroundL2Data,
  existingGdProps: readonly GdPropPlacement[] = [],
): GdPropPlacement[] {
  const placements: GdPropPlacement[] = [];
  const counts: Record<LqKitModuleId, number> = {
    lq_bay_mid: 0,
    lq_bay_corner: 0,
    lq_pier_end: 0,
    lq_arch_fascia: 0,
    lq_door_wood: 0,
    lq_awning_cloth: 0,
    lq_sign_plaque: 0,
    lq_lamp_retro: 0,
    lq_ac_utility: 0,
    lq_lantern_hang: 0,
    lq_balcony_upper: 0,
    lq_window_manchu: 0,
    lq_shutter_fold: 0,
    lq_curb_planter: 0,
  };

  const historic = HISTORIC_LINGNAN_SCENES.has(data.scene);
  const stripCap = historic ? 50 : 8;
  const cornerCap = historic ? LQ_KIT_SPECS.lq_bay_corner.maxCount : 6;
  const lampCap = historic ? LQ_KIT_SPECS.lq_lamp_retro.maxCount : 24;
  const planterCap = historic ? LQ_KIT_SPECS.lq_curb_planter.maxCount : 24;

  const occupiedFacades: Array<{ x: number; z: number }> = [];
  const existingTrees: Array<{ x: number; z: number }> = [];
  const existingStalls: Array<{ x: number; z: number }> = [];
  for (const p of existingGdProps) {
    if (p.moduleId === 'gd_banyan_tree') existingTrees.push({ x: p.x, z: p.z });
    else if (p.moduleId === 'gd_night_stall') existingStalls.push({ x: p.x, z: p.z });
    else occupiedFacades.push({ x: p.x, z: p.z });
  }

  const pushIfUnderCap = (
    moduleId: LqKitModuleId,
    x: number,
    y: number,
    z: number,
    baseYaw: number,
    sourceId: string,
    overrideMax?: number,
    buildingId?: string,
  ): boolean => {
    const spec = LQ_KIT_SPECS[moduleId];
    const limit = overrideMax !== undefined ? Math.min(spec.maxCount, overrideMax) : spec.maxCount;
    if (counts[moduleId] >= limit) return false;
    counts[moduleId] += 1;
    placements.push({
      moduleId,
      x,
      y,
      z,
      yaw: baseYaw + spec.yawOffset,
      scale: spec.scale,
      ...(spec.aoScale ? { aoScale: spec.aoScale } : {}),
      sourceId,
      ...(buildingId ? { buildingId } : {}),
    });
    return true;
  };

  const stripAnchors: Array<{ x: number; z: number }> = [];
  const bayCenters: Array<{ x: number; z: number }> = [];

  for (const shop of data.groundShops) {
    if (stripAnchors.length >= stripCap || counts.lq_bay_mid >= LQ_KIT_SPECS.lq_bay_mid.maxCount) {
      break;
    }
    const unitNormal = normalize2D(shop.normal[0], shop.normal[1]);
    if (!unitNormal) continue;
    const [nx, nz] = unitNormal;
    // 与 `yaw = baseYaw - π/2` 时本地 +Z 完全同向：沿店面前切线左右拼开间。
    const tx = -nz;
    const tz = nx;
    const baseYaw = Math.atan2(nx, nz);

    const probeX = shop.x + nx * LQ_KIT_SPECS.lq_bay_mid.normalOffset;
    const probeZ = shop.z + nz * LQ_KIT_SPECS.lq_bay_mid.normalOffset;
    if (!isFarFromAll(probeX, probeZ, stripAnchors, 14.0)) continue;
    if (!isFarFromAll(probeX, probeZ, occupiedFacades, 5.2)) continue;
    if (!isFarFromAll(shop.x, shop.z, occupiedFacades, 4.8)) continue;

    // 优先拼 3 连间 [-3.8, 0, +3.8]，若两侧撞到既有店面则退回 2 间或单间。
    const offsetsCandidate = historic ? [-LQ_BAY_PITCH_M, 0, LQ_BAY_PITCH_M] : [0];
    const validOffsets: number[] = [];
    for (const off of offsetsCandidate) {
      const cx = shop.x + tx * off + nx * LQ_KIT_SPECS.lq_bay_mid.normalOffset;
      const cz = shop.z + tz * off + nz * LQ_KIT_SPECS.lq_bay_mid.normalOffset;
      if (
        isFarFromAll(cx, cz, occupiedFacades, 4.6)
        && isFarFromAll(cx, cz, bayCenters, 3.3)
        && isFarFromAll(cx, cz, existingStalls, 4.5)
      ) {
        validOffsets.push(off);
      }
    }
    if (!validOffsets.includes(0) || validOffsets.length === 0) continue;
    if (counts.lq_bay_mid + validOffsets.length > LQ_KIT_SPECS.lq_bay_mid.maxCount) {
      validOffsets.splice(LQ_KIT_SPECS.lq_bay_mid.maxCount - counts.lq_bay_mid);
    }
    if (validOffsets.length === 0) continue;

    stripAnchors.push({ x: probeX, z: probeZ });
    const seed = stableHash(shop.id);

    for (let i = 0; i < validOffsets.length; i += 1) {
      const off = validOffsets[i]!;
      const wallX = shop.x + tx * off;
      const wallZ = shop.z + tz * off;
      const bayId = `${shop.id}#bay${i}`;
      const baySpec = LQ_KIT_SPECS.lq_bay_mid;
      const bx = wallX + nx * baySpec.normalOffset;
      const bz = wallZ + nz * baySpec.normalOffset;

      if (!pushIfUnderCap('lq_bay_mid', bx, baySpec.y, bz, baseYaw, bayId, undefined, shop.buildingId)) break;
      bayCenters.push({ x: bx, z: bz });
      occupiedFacades.push({ x: wallX, z: wallZ });

      // 内墙底层门面：偶数/中心开间放趟栊木门，其余交替放半开折叠铁拉闸。
      if ((i + (seed & 1)) % 2 === 0) {
        const s = LQ_KIT_SPECS.lq_door_wood;
        pushIfUnderCap('lq_door_wood', wallX + nx * s.normalOffset, s.y, wallZ + nz * s.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      } else {
        const s = LQ_KIT_SPECS.lq_shutter_fold;
        pushIfUnderCap('lq_shutter_fold', wallX + nx * s.normalOffset, s.y, wallZ + nz * s.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      }

      // 连续二楼挑檐楼板盖满整条可穿行连廊顶，中心开间正上方加巴洛克山花。
      const bal = LQ_KIT_SPECS.lq_balcony_upper;
      pushIfUnderCap('lq_balcony_upper', wallX + nx * bal.normalOffset, bal.y, wallZ + nz * bal.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      const isCenter = off === 0;
      if (isCenter) {
        const s = LQ_KIT_SPECS.lq_arch_fascia;
        pushIfUnderCap('lq_arch_fascia', wallX + nx * s.normalOffset, s.y, wallZ + nz * s.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      }

      const wm = LQ_KIT_SPECS.lq_window_manchu;
      pushIfUnderCap('lq_window_manchu', wallX + nx * wm.normalOffset, wm.y, wallZ + nz * wm.normalOffset, baseYaw, bayId, undefined, shop.buildingId);

      // 遮阳帆布与高位空白匾额交替，且均避开 shopSignY=3.125。
      if (i % 2 === 1) {
        const aw = LQ_KIT_SPECS.lq_awning_cloth;
        pushIfUnderCap('lq_awning_cloth', wallX + nx * aw.normalOffset, aw.y, wallZ + nz * aw.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      } else {
        const sp = LQ_KIT_SPECS.lq_sign_plaque;
        pushIfUnderCap('lq_sign_plaque', wallX + nx * sp.normalOffset, sp.y, wallZ + nz * sp.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      }

      // 骑楼连廊内挂朱红宫灯。
      if (isCenter || i === 0) {
        const lt = LQ_KIT_SPECS.lq_lantern_hang;
        pushIfUnderCap('lq_lantern_hang', wallX + nx * lt.normalOffset, lt.y, wallZ + nz * lt.normalOffset, baseYaw, bayId, undefined, shop.buildingId);
      }

      // ~35% 开间点缀外墙空调外机（偏移开间边柱侧）。
      if ((stableHash(bayId) % 3) === 0) {
        const ac = LQ_KIT_SPECS.lq_ac_utility;
        pushIfUnderCap(
          'lq_ac_utility',
          wallX + tx * 1.25 + nx * ac.normalOffset,
          ac.y,
          wallZ + tz * 1.25 + nz * ac.normalOffset,
          baseYaw,
          bayId,
          undefined,
          shop.buildingId,
        );
      }
    }

    // 连续骑楼段左右两端收口方柱。
    const minOff = Math.min(...validOffsets);
    const maxOff = Math.max(...validOffsets);
    const pierSpec = LQ_KIT_SPECS.lq_pier_end;
    for (const endOff of [minOff - LQ_BAY_PITCH_M * 0.52, maxOff + LQ_BAY_PITCH_M * 0.52]) {
      const px = shop.x + tx * endOff + nx * pierSpec.normalOffset;
      const pz = shop.z + tz * endOff + nz * pierSpec.normalOffset;
      pushIfUnderCap('lq_pier_end', px, pierSpec.y, pz, baseYaw, `${shop.id}#pier:${endOff.toFixed(1)}`, undefined, shop.buildingId);
    }
  }

  // 街角 45° 转角三柱骑楼：靠近交叉口路牌且不与已有立面冲突的位置。
  const cornerCenters: Array<{ x: number; z: number }> = [];
  for (const sign of data.streetSigns) {
    if (counts.lq_bay_corner >= cornerCap) break;
    const d1 = normalize2D(sign.primaryDir[0], sign.primaryDir[1]);
    const d2 = normalize2D(sign.secondaryDir[0], sign.secondaryDir[1]);
    const bisect = d1 && d2 ? normalize2D(-d1[0] - d2[0], -d1[1] - d2[1]) : d1 ?? d2;
    if (!bisect) continue;
    const [bx, bz] = bisect;
    const cx = sign.x + bx * 4.6;
    const cz = sign.z + bz * 4.6;
    const nearShop = data.groundShops.some((s) => Math.hypot(s.x - cx, s.z - cz) <= 32);
    if (!nearShop) continue;
    if (
      isFarFromAll(cx, cz, cornerCenters, 28)
      && isFarFromAll(cx, cz, bayCenters, 5.2)
      && isFarFromAll(cx, cz, occupiedFacades, 5.2)
      && isFarFromAll(cx, cz, existingTrees, 4.5)
      && isFarFromAll(cx, cz, existingStalls, 6.0)
    ) {
      const baseYaw = Math.atan2(bx, bz);
      const spec = LQ_KIT_SPECS.lq_bay_corner;
      if (pushIfUnderCap('lq_bay_corner', cx, spec.y, cz, baseYaw, sign.id || `corner:${cx.toFixed(1)}`, cornerCap)) {
        cornerCenters.push({ x: cx, z: cz });
      }
    }
  }

  // 连续骑楼段端侧补复古铸铁街灯（每 16m）与人行道树池路缘。
  const lampPts: Array<{ x: number; z: number }> = [];
  const planterPts: Array<{ x: number; z: number }> = [];
  for (const shop of data.groundShops) {
    const unitNormal = normalize2D(shop.normal[0], shop.normal[1]);
    if (!unitNormal) continue;
    const [nx, nz] = unitNormal;
    const tx = -nz;
    const tz = nx;
    const baseYaw = Math.atan2(nx, nz);

    if (counts.lq_lamp_retro < lampCap) {
      const ls = LQ_KIT_SPECS.lq_lamp_retro;
      const lx = shop.x + nx * ls.normalOffset + tx * 5.2;
      const lz = shop.z + nz * ls.normalOffset + tz * 5.2;
      if (
        isFarFromAll(lx, lz, lampPts, 16)
        && isFarFromAll(lx, lz, planterPts, 3.2)
        && isFarFromAll(lx, lz, existingTrees, 4.2)
        && isFarFromAll(lx, lz, existingStalls, 5.0)
        && isFarFromAll(lx, lz, bayCenters, 2.2)
        && isFarFromAll(lx, lz, cornerCenters, 3.0)
      ) {
        if (pushIfUnderCap('lq_lamp_retro', lx, ls.y, lz, baseYaw, `${shop.id}#lamp`, lampCap, shop.buildingId)) {
          lampPts.push({ x: lx, z: lz });
        }
      }
    }

    if (counts.lq_curb_planter < planterCap) {
      const ps = LQ_KIT_SPECS.lq_curb_planter;
      const px = shop.x + nx * ps.normalOffset - tx * 2.4;
      const pz = shop.z + nz * ps.normalOffset - tz * 2.4;
      if (
        isFarFromAll(px, pz, planterPts, 15)
        && isFarFromAll(px, pz, lampPts, 3.2)
        && isFarFromAll(px, pz, existingTrees, 4.5)
        && isFarFromAll(px, pz, existingStalls, 5.0)
        && isFarFromAll(px, pz, bayCenters, 1.8)
        && isFarFromAll(px, pz, cornerCenters, 3.0)
      ) {
        if (pushIfUnderCap('lq_curb_planter', px, ps.y, pz, baseYaw, `${shop.id}#planter`, planterCap, shop.buildingId)) {
          planterPts.push({ x: px, z: pz });
        }
      }
    }
  }

  return placements;
}
