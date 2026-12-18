/**
 * 地面 L2 真实地标与沿街招牌层（2026-12-17）。
 *
 * 数据来源：`assets/city/ground-l2/<scene>.json`（由 `solve_ground.py` 生成的 OSM 合规数据）。
 * 渲染五层合并网格（最多 +5 drawCalls）：
 *   1. `city-l2-signs`：沿街具名店铺招牌（y=3.125）+ 写字楼/商场「商户导览」水牌（y=1.60），
 *      共用 1 张 shelf-packed 4096px 宽（最大 4096×4096）CanvasTexture + 1 个合并 BufferGeometry（+1 drawCall）。
 *   2. `city-l2-archways`：岭南牌坊/城楼结构（花岗岩基座 + 朱红主/副柱 + 净空≥5.2m 主额枋 + 斗拱 + 青黛双坡檐顶），
 *      顶点色合并 BufferGeometry（+1 drawCall）。
 *   3. `city-l2-archway-plaques`：牌坊正反双面金色匾额（y=6.25，±0.44m 法向偏移），
 *      1 张 CanvasTexture + 1 个合并 BufferGeometry（+1 drawCall）。
 *   4. `city-l2-street-poles`：交叉口人行道转角双臂路名牌镀锌立柱、法兰座与托板（+1 drawCall）。
 *   5. `city-l2-civic-plates`：GB 17733-2008 市政路名牌 + 广东蓝底白字建筑门牌号合并图集（+1 drawCall）。
 *
 * 纯函数分层（除 CanvasTexture 绘制函数外，所有解析/校验/打包/几何均可在 node/vitest 零 DOM 运行）。
 */

import * as THREE from 'three';
import { builderGeometry, emptyGeometry, pushOrientedBox, type RoofBuilder } from './mesh-builder';
import { textUnits } from './nameplates';

/** 允许按需加载 ground-l2 sidecar 的街区白名单（全部 32 座城市不含 `szbay`，其余街区零请求、不产生 404）。 */
export const GROUND_L2_SCENES: ReadonlySet<string> = new Set([
  'baoan',
  'baoan-pilot',
  'chaozhou',
  'dongguan',
  'foshan',
  'futian',
  'guangzhou',
  'heyuan',
  'hongkong',
  'huizhou',
  'jiangmen',
  'jieyang',
  'longgang',
  'longhua',
  'luohu',
  'macau',
  'maoming',
  'meizhou',
  'nanshan',
  'nanshan-wide',
  'qianhai',
  'qingyuan',
  'shantou',
  'shanwei',
  'shaoguan',
  'shenzhen-central',
  'yangjiang',
  'yunfu',
  'zhanjiang',
  'zhaoqing',
  'zhongshan',
  'zhuhai',
]);

/** Vite 开发模式下 `?localPoi=1` 支持本地高德/POI 增强的 32 座城市（全部 33 城不含 `szbay`）。 */
export const LOCAL_POI_SCENES: ReadonlySet<string> = new Set([
  'baoan',
  'baoan-pilot',
  'chaozhou',
  'dongguan',
  'foshan',
  'futian',
  'guangzhou',
  'heyuan',
  'hongkong',
  'huizhou',
  'jiangmen',
  'jieyang',
  'longgang',
  'longhua',
  'luohu',
  'macau',
  'maoming',
  'meizhou',
  'nanshan',
  'nanshan-wide',
  'qianhai',
  'qingyuan',
  'shantou',
  'shanwei',
  'shaoguan',
  'shenzhen-central',
  'yangjiang',
  'yunfu',
  'zhanjiang',
  'zhaoqing',
  'zhongshan',
  'zhuhai',
]);

export interface ParseGroundL2Options {
  allowLocalDev?: boolean;
}

export const GROUND_L2 = {
  atlasWidth: 4096,
  maxAtlasHeight: 4096,
  atlasGutter: 2,
  shopRowHeight: 40,
  boardRowHeight: 96,
  plaqueRowHeight: 128,
  /** 与 streetfront.ts 的招牌中心高度 signY = 3.125 对齐。 */
  shopSignY: 3.125,
  shopSignHeight: 0.62,
  shopSignMinWidth: 1.6,
  shopSignMaxWidth: 3.15,
  /** 向外法线前移 0.30m，避开 signDepth=0.18 的素色招牌盒与 groundBand 防 Z-fighting。 */
  shopNormalOffset: 0.30,
  boardY: 1.60,
  boardWidth: 1.15,
  boardHeight: 1.40,
  boardNormalOffset: 0.36,
  boardMaxLines: 4,
  boardMaxLineUnits: 8.5,
  /** 牌坊主额枋下沿最低净空（米）。 */
  archwayMinClearanceY: 5.2,
  archwayPlaqueY: 6.25,
  archwayPlaqueNormalOffset: 0.44,
  archwayPlaqueHeight: 0.95,
  archwayPlaqueMinWidth: 2.2,
  archwayPlaqueMaxWidth: 4.6,
  /** 交叉口路名牌立柱与双臂参数（GB 17733-2008 市政蓝底白字）。 */
  streetPoleHeight: 3.62,
  streetPrimaryY: 3.22,
  streetSecondaryY: 2.78,
  streetArmOffsetN: 0.056,
  streetSignHeight: 0.36,
  streetSignMinWidth: 1.05,
  streetSignMaxWidth: 1.95,
  roadRowHeight: 40,
  /** 建筑立面蓝底白字门牌号参数（y=2.56 ±0.19，位于 1.60±0.70 水牌与 3.125±0.31 店招之间零重叠）。 */
  houseNumberY: 2.56,
  houseNumberHeight: 0.38,
  houseNumberNormalOffset: 0.31,
  houseRowHeight: 48,
} as const;

export interface GroundL2LicenseAudit {
  forbidCommercial: boolean;
  distributable: boolean;
  licenses: string[];
  hasNonDistributable: boolean;
  nonDistributableLicensesPresent: string[];
}

export interface GroundL2Archway {
  id: string;
  name: string;
  rawCategory: string;
  kind: string;
  placement: 'cross_road' | 'plaza_freestanding';
  x: number;
  z: number;
  normal: [number, number];
  span: number;
  roadName?: string | null;
  overlapBuildingHeightM?: number | null;
  overlapBuildingDepthM?: number | null;
}

export interface GroundL2Shop {
  id: string;
  name: string;
  rawCategory: string;
  kind: string;
  buildingId: string;
  buildingName?: string | null;
  x: number;
  z: number;
  normal: [number, number];
  t: number;
}

export interface GroundL2DirectoryEntry {
  id: string;
  name: string;
  kind: string;
}

export interface GroundL2DirectoryBoard {
  id: string;
  buildingId: string;
  buildingName?: string | null;
  x: number;
  z: number;
  normal: [number, number];
  entries: GroundL2DirectoryEntry[];
}

export interface GroundL2StreetSign {
  id: string;
  x: number;
  z: number;
  primaryRoad: string;
  primaryDir: [number, number];
  secondaryRoad: string;
  secondaryDir: [number, number];
}

export interface GroundL2HouseNumber {
  id: string;
  streetName?: string | null;
  houseNumber: string;
  displayLabel: string;
  buildingId: string;
  x: number;
  z: number;
  normal: [number, number];
}

export interface GroundL2Data {
  version: 1;
  scene: string;
  bounds: [number, number, number, number];
  stats: Record<string, unknown>;
  licenseAudit: GroundL2LicenseAudit;
  archways: GroundL2Archway[];
  groundShops: GroundL2Shop[];
  directoryBoards: GroundL2DirectoryBoard[];
  towerInferences: Array<Record<string, unknown>>;
  streetSigns: GroundL2StreetSign[];
  houseNumbers: GroundL2HouseNumber[];
}

export interface GroundL2AtlasCell {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GroundL2SignPlate {
  id: string;
  variant: 'shop' | 'board';
  kind: string;
  title: string;
  lines: string[];
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  cell: GroundL2AtlasCell;
}

export interface GroundL2SignsStats {
  shops: number;
  boards: number;
  plates: number;
  triangles: number;
  atlasWidth: number;
  atlasHeight: number;
}

export interface GroundL2ArchwaysStats {
  count: number;
  triangles: number;
}

export interface GroundL2ArchwayPlaquesStats {
  count: number;
  plates: number;
  triangles: number;
}

export interface GroundL2PlaquePlate {
  id: string;
  name: string;
  face: 'front' | 'back';
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  cell: GroundL2AtlasCell;
}

export interface GroundL2Options {
  enabled?: boolean;
}

export interface GroundL2StreetPolesStats {
  count: number;
  triangles: number;
}

export interface GroundL2CivicPlatesStats {
  streetSignCount: number;
  uniqueRoadNames: number;
  roadQuads: number;
  houseNumbers: number;
  plates: number;
  triangles: number;
  atlasWidth: number;
  atlasHeight: number;
}

export interface GroundL2CivicPlate {
  id: string;
  variant: 'road' | 'house';
  title: string;
  subline: string | null;
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  cell: GroundL2AtlasCell;
}

export interface GroundL2CivicAtlasEntry {
  variant: 'road' | 'house';
  title: string;
  subline: string | null;
  cell: GroundL2AtlasCell;
}

export interface GroundL2StorefrontsStats {
  count: number;
  triangles: number;
}

export interface GroundL2LayersResult {
  storefronts?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshStandardMaterial;
  };
  signs?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshBasicMaterial;
    texture: THREE.CanvasTexture | null;
  };
  archways?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshStandardMaterial;
  };
  plaques?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshBasicMaterial;
    texture: THREE.CanvasTexture | null;
  };
  streetPoles?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshStandardMaterial;
  };
  civicPlates?: {
    geometry: THREE.BufferGeometry;
    material: THREE.MeshBasicMaterial;
    texture: THREE.CanvasTexture | null;
  };
}

const SHOP_KIND_COLORS: Readonly<Record<string, string>> = {
  bank: '#163a6b',
  cafe: '#4e301d',
  restaurant: '#8f3b14',
  fast_food: '#8f3b14',
  convenience: '#195c34',
  supermarket: '#195c34',
  pharmacy: '#126b5c',
  clinic: '#126b5c',
  bakery: '#7a4c14',
  tea: '#7a4c14',
  fuel: '#7a1c1c',
};
const DEFAULT_SHOP_COLOR = '#25303d';

const ARCHWAY_COLORS = {
  granite: [0.42, 0.43, 0.45] as const,
  vermilion: [0.56, 0.14, 0.11] as const,
  vermilionDark: [0.43, 0.10, 0.08] as const,
  goldTrim: [0.78, 0.61, 0.24] as const,
  qingdai: [0.16, 0.21, 0.27] as const,
  ridge: [0.23, 0.29, 0.36] as const,
};

const POLE_COLORS = {
  base: [0.20, 0.23, 0.27] as const,
  shaft: [0.68, 0.72, 0.76] as const,
  cap: [0.30, 0.35, 0.40] as const,
  bracket: [0.12, 0.24, 0.44] as const,
};

const LINGNAN_STOREFRONT_SCENES: ReadonlySet<string> = new Set([
  'chaozhou',
  'guangzhou',
  'zhaoqing',
  'foshan',
  'shantou',
  'meizhou',
  'jiangmen',
  'zhongshan',
  'macau',
]);

const STOREFRONT_COLORS = {
  plinth: [0.38, 0.39, 0.41] as const,
  pilaster: [0.68, 0.66, 0.61] as const,
  mullion: [0.14, 0.16, 0.19] as const,
  lightbox: [0.18, 0.21, 0.25] as const,
  lingnanTimber: [0.44, 0.24, 0.12] as const,
  lingnanLantern: [0.78, 0.16, 0.12] as const,
  lingnanGold: [0.85, 0.68, 0.24] as const,
};

function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return [0.2, 0.24, 0.3];
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return [0.2, 0.24, 0.3];
  return [r / 255, g / 255, b / 255];
}

function displayWindowColor(kind: string): readonly [number, number, number] {
  switch (kind) {
    case 'cafe':
    case 'tea':
    case 'restaurant':
    case 'fast_food':
    case 'bakery':
    case 'bar':
      return [0.95, 0.78, 0.48];
    case 'convenience':
    case 'supermarket':
    case 'pharmacy':
      return [0.84, 0.93, 0.98];
    case 'clothing':
    case 'retail':
    case 'beauty':
      return [0.92, 0.85, 0.72];
    case 'bank':
    case 'hotel':
    case 'clinic':
      return [0.56, 0.70, 0.82];
    default:
      return [0.86, 0.83, 0.75];
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFinitePair(value: unknown): value is [number, number] {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === 'number'
    && Number.isFinite(value[0])
    && typeof value[1] === 'number'
    && Number.isFinite(value[1]);
}

/** 水平法线归一化；零向量/非有限值退化为 +Z。 */
export function normalizeXZ(normal: readonly [number, number]): [number, number] {
  const nx = normal[0];
  const nz = normal[1];
  const len = Math.hypot(nx, nz);
  if (!Number.isFinite(len) || len < 1e-6) return [0, 1];
  return [nx / len, nz / len];
}

export function shopSignColor(kind: string): string {
  return SHOP_KIND_COLORS[kind] ?? DEFAULT_SHOP_COLOR;
}

export function shopSignWidth(name: string): number {
  const aspect = textUnits(name) * 0.9 + 0.5;
  return clamp(aspect * GROUND_L2.shopSignHeight, GROUND_L2.shopSignMinWidth, GROUND_L2.shopSignMaxWidth);
}

/** 水牌行截断（纯函数，按视觉字数单位截断防溢出）。 */
export function formatBoardLines(
  entries: readonly GroundL2DirectoryEntry[],
  maxLines = GROUND_L2.boardMaxLines,
  maxUnits = GROUND_L2.boardMaxLineUnits,
): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (lines.length >= maxLines) break;
    const raw = entry.name.trim();
    if (!raw) continue;
    if (textUnits(raw) <= maxUnits) {
      lines.push(raw);
      continue;
    }
    let out = '';
    const budget = Math.max(1, maxUnits - 0.6);
    for (const ch of raw) {
      if (textUnits(out + ch) > budget) break;
      out += ch;
    }
    lines.push((out || raw.slice(0, 1)) + '…');
  }
  return lines;
}

/**
 * 解析并执行前端合规硬闸门：
 * - 校验 `version === 1`、`typeof scene === 'string'`
 * - 校验 `licenseAudit.distributable === true` 且 `licenseAudit.hasNonDistributable === false`
 * - 过滤掉无名招牌/牌坊及无具名条目的水牌
 */
export function parseGroundL2(raw: unknown, options: ParseGroundL2Options = {}): GroundL2Data {
  if (!isRecord(raw)) throw new Error('ground-l2 数据必须是对象');
  if (raw.version !== 1) throw new Error(`ground-l2 version 不支持：${String(raw.version)}`);
  if (typeof raw.scene !== 'string' || !raw.scene.trim()) {
    throw new Error('ground-l2 缺少有效的 scene 字段');
  }
  const allowLocalDev = options.allowLocalDev === true;
  if (!isRecord(raw.licenseAudit) && !allowLocalDev) {
    throw new Error('ground-l2 缺少 licenseAudit 合规审计信息');
  }
  const audit = isRecord(raw.licenseAudit) ? raw.licenseAudit : {};
  if (!allowLocalDev && (audit.distributable !== true || audit.hasNonDistributable !== false)) {
    throw new Error(
      `ground-l2 合规闸门拦截（scene=${raw.scene}）：distributable=${String(audit.distributable)}, hasNonDistributable=${String(audit.hasNonDistributable)}`,
    );
  }
  const licenseAudit: GroundL2LicenseAudit = {
    forbidCommercial: Boolean(audit.forbidCommercial),
    distributable: Boolean(audit.distributable),
    licenses: Array.isArray(audit.licenses) ? audit.licenses.filter((s): s is string => typeof s === 'string') : [],
    hasNonDistributable: Boolean(audit.hasNonDistributable),
    nonDistributableLicensesPresent: Array.isArray(audit.nonDistributableLicensesPresent)
      ? audit.nonDistributableLicensesPresent.filter((s): s is string => typeof s === 'string')
      : [],
  };

  let bounds: [number, number, number, number] = [0, 0, 0, 0];
  if (raw.bounds !== undefined) {
    if (!Array.isArray(raw.bounds) || raw.bounds.length !== 4 || raw.bounds.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new Error('ground-l2 bounds 必须是 4 个有限数字');
    }
    bounds = [raw.bounds[0]!, raw.bounds[1]!, raw.bounds[2]!, raw.bounds[3]!];
  }

  const groundShops: GroundL2Shop[] = [];
  if (Array.isArray(raw.groundShops)) {
    for (const item of raw.groundShops) {
      if (!isRecord(item)) continue;
      if (typeof item.name !== 'string' || item.name.trim().length === 0) continue;
      if (typeof item.x !== 'number' || !Number.isFinite(item.x) || typeof item.z !== 'number' || !Number.isFinite(item.z)) continue;
      if (!isFinitePair(item.normal)) continue;
      groundShops.push({
        id: typeof item.id === 'string' ? item.id : '',
        name: item.name.trim(),
        rawCategory: typeof item.rawCategory === 'string' ? item.rawCategory : '',
        kind: typeof item.kind === 'string' ? item.kind : '',
        buildingId: typeof item.buildingId === 'string' ? item.buildingId : '',
        buildingName: typeof item.buildingName === 'string' ? item.buildingName : null,
        x: item.x,
        z: item.z,
        normal: [item.normal[0], item.normal[1]],
        t: typeof item.t === 'number' && Number.isFinite(item.t) ? item.t : 0,
      });
    }
  }

  const archways: GroundL2Archway[] = [];
  if (Array.isArray(raw.archways)) {
    for (const item of raw.archways) {
      if (!isRecord(item)) continue;
      if (typeof item.name !== 'string' || item.name.trim().length === 0) continue;
      if (
        typeof item.x !== 'number' || !Number.isFinite(item.x)
        || typeof item.z !== 'number' || !Number.isFinite(item.z)
        || typeof item.span !== 'number' || !Number.isFinite(item.span) || item.span <= 0
      ) continue;
      if (!isFinitePair(item.normal)) continue;
      archways.push({
        id: typeof item.id === 'string' ? item.id : '',
        name: item.name.trim(),
        rawCategory: typeof item.rawCategory === 'string' ? item.rawCategory : '',
        kind: typeof item.kind === 'string' ? item.kind : '',
        placement: item.placement === 'plaza_freestanding' ? 'plaza_freestanding' : 'cross_road',
        x: item.x,
        z: item.z,
        normal: [item.normal[0], item.normal[1]],
        span: item.span,
        roadName: typeof item.roadName === 'string' ? item.roadName : null,
        overlapBuildingHeightM:
          typeof item.overlapBuildingHeightM === 'number' && Number.isFinite(item.overlapBuildingHeightM) && item.overlapBuildingHeightM > 0
            ? item.overlapBuildingHeightM
            : null,
        overlapBuildingDepthM:
          typeof item.overlapBuildingDepthM === 'number' && Number.isFinite(item.overlapBuildingDepthM) && item.overlapBuildingDepthM > 0
            ? item.overlapBuildingDepthM
            : null,
      });
    }
  }

  const directoryBoards: GroundL2DirectoryBoard[] = [];
  if (Array.isArray(raw.directoryBoards)) {
    for (const item of raw.directoryBoards) {
      if (!isRecord(item) || !Array.isArray(item.entries)) continue;
      if (typeof item.x !== 'number' || !Number.isFinite(item.x) || typeof item.z !== 'number' || !Number.isFinite(item.z)) continue;
      if (!isFinitePair(item.normal)) continue;
      const entries: GroundL2DirectoryEntry[] = [];
      for (const entry of item.entries) {
        if (!isRecord(entry)) continue;
        if (typeof entry.name !== 'string' || entry.name.trim().length === 0) continue;
        entries.push({
          id: typeof entry.id === 'string' ? entry.id : '',
          name: entry.name.trim(),
          kind: typeof entry.kind === 'string' ? entry.kind : '',
        });
      }
      if (!entries.length) continue;
      directoryBoards.push({
        id: typeof item.id === 'string' ? item.id : '',
        buildingId: typeof item.buildingId === 'string' ? item.buildingId : '',
        buildingName: typeof item.buildingName === 'string' ? item.buildingName : null,
        x: item.x,
        z: item.z,
        normal: [item.normal[0], item.normal[1]],
        entries,
      });
    }
  }

  const streetSigns: GroundL2StreetSign[] = [];
  if (Array.isArray(raw.streetSigns)) {
    for (const item of raw.streetSigns) {
      if (!isRecord(item)) continue;
      if (typeof item.primaryRoad !== 'string' || !item.primaryRoad.trim()) continue;
      if (typeof item.secondaryRoad !== 'string' || !item.secondaryRoad.trim()) continue;
      if (typeof item.x !== 'number' || !Number.isFinite(item.x) || typeof item.z !== 'number' || !Number.isFinite(item.z)) continue;
      if (!isFinitePair(item.primaryDir) || !isFinitePair(item.secondaryDir)) continue;
      streetSigns.push({
        id: typeof item.id === 'string' ? item.id : '',
        x: item.x,
        z: item.z,
        primaryRoad: item.primaryRoad.trim(),
        primaryDir: [item.primaryDir[0], item.primaryDir[1]],
        secondaryRoad: item.secondaryRoad.trim(),
        secondaryDir: [item.secondaryDir[0], item.secondaryDir[1]],
      });
    }
  }

  const houseNumbers: GroundL2HouseNumber[] = [];
  if (Array.isArray(raw.houseNumbers)) {
    for (const item of raw.houseNumbers) {
      if (!isRecord(item)) continue;
      if (typeof item.houseNumber !== 'string' || !item.houseNumber.trim()) continue;
      if (typeof item.x !== 'number' || !Number.isFinite(item.x) || typeof item.z !== 'number' || !Number.isFinite(item.z)) continue;
      if (!isFinitePair(item.normal)) continue;
      const houseNumber = item.houseNumber.trim();
      const streetName = typeof item.streetName === 'string' && item.streetName.trim() ? item.streetName.trim() : null;
      const displayLabel =
        typeof item.displayLabel === 'string' && item.displayLabel.trim()
          ? item.displayLabel.trim()
          : (streetName ? `${streetName} ${houseNumber}` : houseNumber);
      houseNumbers.push({
        id: typeof item.id === 'string' ? item.id : '',
        streetName,
        houseNumber,
        displayLabel,
        buildingId: typeof item.buildingId === 'string' ? item.buildingId : '',
        x: item.x,
        z: item.z,
        normal: [item.normal[0], item.normal[1]],
      });
    }
  }

  return {
    version: 1,
    scene: raw.scene,
    bounds,
    stats: isRecord(raw.stats) ? raw.stats : {},
    licenseAudit,
    archways,
    groundShops,
    directoryBoards,
    towerInferences: Array.isArray(raw.towerInferences)
      ? raw.towerInferences.filter((entry): entry is Record<string, unknown> => isRecord(entry))
      : [],
    streetSigns,
    houseNumbers,
  };
}

function nextPowerOfTwo(value: number, min: number, max: number): number {
  let pot = 1;
  while (pot < value && pot < max) pot *= 2;
  return clamp(pot, min, max);
}

/**
 * 追加一张面向 `normal=(nx, 0, nz)` 的矩形牌子。
 * 绕序验证：`right = (nz, 0, -nx)`, `up = (0, 1, 0)` → `right × up = (nx, 0, nz) = normal`。
 * 角点顺序 BL → BR → TR → TL，三角形 `(0,1,2), (0,2,3)` 法线精确指向 `(nx, 0, nz)`，文字从左到右不镜像。
 */
function appendFacingQuad(
  positions: number[],
  normals: number[],
  uvs: number[],
  indices: number[],
  x: number, y: number, z: number,
  nx: number, nz: number,
  width: number, height: number,
  u0: number, v0: number, u1: number, v1: number,
): void {
  const rx = nz;
  const rz = -nx;
  const hw = width / 2;
  const hh = height / 2;
  const base = positions.length / 3;
  const corners: readonly [number, number, number, number][] = [
    [-hw, -hh, u0, v0],
    [hw, -hh, u1, v0],
    [hw, hh, u1, v1],
    [-hw, hh, u0, v1],
  ];
  for (const [dx, dy, u, v] of corners) {
    positions.push(x + rx * dx, y + dy, z + rz * dx);
    normals.push(nx, 0, nz);
    uvs.push(u, v);
  }
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

interface SignSeed {
  id: string;
  variant: 'shop' | 'board';
  kind: string;
  title: string;
  lines: string[];
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
  cellW: number;
  cellH: number;
}

/** 规划招牌与水牌的 shelf 图集打包及世界坐标（纯函数）。 */
export function planSignPlates(data: GroundL2Data): {
  plates: GroundL2SignPlate[];
  atlasWidth: number;
  atlasHeight: number;
  stats: GroundL2SignsStats;
} {
  const seeds: SignSeed[] = [];
  for (const shop of data.groundShops) {
    const [nx, nz] = normalizeXZ(shop.normal);
    const width = shopSignWidth(shop.name);
    const height = GROUND_L2.shopSignHeight;
    const cellH = GROUND_L2.shopRowHeight;
    const cellW = clamp(Math.round(cellH * (width / height)), 72, 256);
    seeds.push({
      id: shop.id,
      variant: 'shop',
      kind: shop.kind,
      title: shop.name,
      lines: [shop.name],
      x: shop.x + nx * GROUND_L2.shopNormalOffset,
      y: GROUND_L2.shopSignY,
      z: shop.z + nz * GROUND_L2.shopNormalOffset,
      nx,
      nz,
      width,
      height,
      cellW,
      cellH,
    });
  }
  for (const board of data.directoryBoards) {
    const [nx, nz] = normalizeXZ(board.normal);
    const width = GROUND_L2.boardWidth;
    const height = GROUND_L2.boardHeight;
    const cellH = GROUND_L2.boardRowHeight;
    const cellW = Math.max(72, Math.round(cellH * (width / height)));
    const lines = formatBoardLines(board.entries);
    if (!lines.length) continue;
    seeds.push({
      id: board.id,
      variant: 'board',
      kind: 'directory',
      title: '商户导览',
      lines,
      x: board.x + nx * GROUND_L2.boardNormalOffset,
      y: GROUND_L2.boardY,
      z: board.z + nz * GROUND_L2.boardNormalOffset,
      nx,
      nz,
      width,
      height,
      cellW,
      cellH,
    });
  }

  const atlasWidth = GROUND_L2.atlasWidth;
  const gutter = GROUND_L2.atlasGutter;
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  const packed: Array<{ seed: SignSeed; cell: GroundL2AtlasCell }> = [];

  for (const seed of seeds) {
    if (cursorX > 0 && cursorX + seed.cellW > atlasWidth) {
      cursorY += rowHeight + gutter;
      cursorX = 0;
      rowHeight = 0;
    }
    if (cursorY + seed.cellH > GROUND_L2.maxAtlasHeight) {
      break;
    }
    packed.push({
      seed,
      cell: { x: cursorX, y: cursorY, w: seed.cellW, h: seed.cellH },
    });
    cursorX += seed.cellW + gutter;
    rowHeight = Math.max(rowHeight, seed.cellH);
  }

  const usedY = cursorY + rowHeight;
  const atlasHeight = nextPowerOfTwo(usedY, GROUND_L2.shopRowHeight, GROUND_L2.maxAtlasHeight);

  let shops = 0;
  let boards = 0;
  const plates: GroundL2SignPlate[] = packed.map(({ seed, cell }) => {
    if (seed.variant === 'shop') shops++;
    else boards++;
    return {
      id: seed.id,
      variant: seed.variant,
      kind: seed.kind,
      title: seed.title,
      lines: seed.lines,
      x: seed.x,
      y: seed.y,
      z: seed.z,
      nx: seed.nx,
      nz: seed.nz,
      width: seed.width,
      height: seed.height,
      u0: cell.x / atlasWidth,
      u1: (cell.x + cell.w) / atlasWidth,
      v1: 1 - cell.y / atlasHeight,
      v0: 1 - (cell.y + cell.h) / atlasHeight,
      cell,
    };
  });

  return {
    plates,
    atlasWidth,
    atlasHeight,
    stats: {
      shops,
      boards,
      plates: plates.length,
      triangles: plates.length * 2,
      atlasWidth,
      atlasHeight,
    },
  };
}

/** 构造 `city-l2-signs` 合并几何（纯函数，可在 node 下运行）。 */
export function signsGeometryFromPlates(
  plates: readonly GroundL2SignPlate[],
  stats: GroundL2SignsStats,
): THREE.BufferGeometry {
  if (!plates.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2Signs?: GroundL2SignsStats }).groundL2Signs = stats;
    return empty;
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const plate of plates) {
    appendFacingQuad(
      positions, normals, uvs, indices,
      plate.x, plate.y, plate.z,
      plate.nx, plate.nz,
      plate.width, plate.height,
      plate.u0, plate.v0, plate.u1, plate.v1,
    );
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  (geometry.userData as { groundL2Signs?: GroundL2SignsStats }).groundL2Signs = stats;
  return geometry;
}

export function signsGeometry(data: GroundL2Data): THREE.BufferGeometry {
  const { plates, stats } = planSignPlates(data);
  return signsGeometryFromPlates(plates, stats);
}

/** 绘制 `city-l2-signs` 图集 CanvasTexture（浏览器专用；node 下返回 null）。 */
export function signsTexture(
  plates: readonly GroundL2SignPlate[],
  atlasWidth: number,
  atlasHeight: number,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || !plates.length) return null;
  const canvas = document.createElement('canvas');
  canvas.width = atlasWidth;
  canvas.height = atlasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, atlasWidth, atlasHeight);

  for (const plate of plates) {
    const { x, y, w, h } = plate.cell;
    if (plate.variant === 'shop') {
      ctx.fillStyle = shopSignColor(plate.kind);
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#e7cf96';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
      const fontSize = Math.max(14, Math.round(h * 0.54));
      ctx.font = `700 ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fff8e6';
      ctx.fillText(plate.title, x + w / 2, y + h / 2 + 1, Math.max(8, w - 12));
    } else {
      // 深色石板底 + 顶部「商户导览」徽标 + 最多 4 行真实店名
      ctx.fillStyle = '#161e27';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#8fa3b8';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

      const headerH = Math.round(h * 0.23);
      ctx.fillStyle = '#22384f';
      ctx.fillRect(x + 2, y + 2, w - 4, headerH - 2);
      ctx.font = `700 ${Math.max(10, Math.round(headerH * 0.58))}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f5d57a';
      ctx.fillText('商户导览', x + w / 2, y + headerH / 2 + 1, Math.max(8, w - 10));

      const bodyTop = y + headerH + 4;
      const lineStep = (h - headerH - 8) / GROUND_L2.boardMaxLines;
      const lineFont = Math.max(10, Math.round(lineStep * 0.60));
      ctx.font = `600 ${lineFont}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#eef3f8';
      for (let idx = 0; idx < plate.lines.length; idx++) {
        const ly = bodyTop + (idx + 0.5) * lineStep;
        ctx.fillText(`· ${plate.lines[idx]!}`, x + 6, ly, Math.max(8, w - 12));
      }
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  texture.name = 'city-l2-signs-atlas';
  return texture;
}

export interface CrownedArchwaySpec {
  baseY: number;
  crownSpan: number;
  beamDepth: number;
  plaqueY: number;
  plaqueOffset: number;
}

/** 城楼重叠建筑白膜时的屋顶冠顶与匾额几何规格（由结构与匾额共享以防脱节）。 */
export function crownedArchwaySpec(arch: GroundL2Archway): CrownedArchwaySpec {
  const overlapH = arch.overlapBuildingHeightM ?? 0;
  const span = Math.max(3.6, arch.span);
  const baseY = overlapH + 0.55;
  const crownSpan = Math.max(6.2, span + 1.4);
  const beamDepth = Math.max(2.2, Math.min(4.8, (arch.overlapBuildingDepthM ?? 4.0) * 0.35));
  return {
    baseY,
    crownSpan,
    beamDepth,
    plaqueY: baseY + 1.85,
    plaqueOffset: beamDepth / 2 + 0.14,
  };
}

/**
 * 岭南牌坊/城楼合并几何（`city-l2-archways`）。
 *
 * 朝向约定：`yaw = Math.atan2(nx, nz)`，切线方向 `tx = cos(yaw) = nz, tz = -sin(yaw) = -nx`。
 * `pushOrientedBox(..., tx, tz, lenT, depthN, h, color)` 将 `lenT` 沿切线跨路展开、
 * `depthN` 沿法线方向展开，柱子对称分布于 `±span/2` 道路两侧，中央通廊 `y < 5.2m` 全净空。
 */
export function archwaysStructureGeometry(archways: readonly GroundL2Archway[]): THREE.BufferGeometry {
  if (!archways.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2Archways?: GroundL2ArchwaysStats }).groundL2Archways = { count: 0, triangles: 0 };
    return empty;
  }

  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };

  for (const arch of archways) {
    const [nx, nz] = normalizeXZ(arch.normal);
    const yaw = Math.atan2(nx, nz);
    const tx = Math.cos(yaw);
    const tz = -Math.sin(yaw);
    const span = Math.max(3.6, arch.span);

    const box = (
      offsetT: number, cy: number, offsetN: number,
      lenT: number, depthN: number, height: number,
      color: readonly number[],
    ): void => {
      pushOrientedBox(
        builder,
        arch.x + tx * offsetT + nx * offsetN,
        cy,
        arch.z + tz * offsetT + nz * offsetN,
        tx, tz,
        lenT, depthN, height,
        color,
      );
    };

    const overlapH = arch.overlapBuildingHeightM ?? null;
    if (overlapH !== null && overlapH > 0) {
      // 城楼已有建筑白膜：在其屋顶女儿墙之上 (y = overlapH + 0.55) 构筑岭南重檐歇山冠顶，避免被白膜吞没
      const { baseY, crownSpan, beamDepth } = crownedArchwaySpec(arch);
      // 花岗岩台基 (baseY .. baseY + 0.40)
      box(0, baseY + 0.20, 0, crownSpan + 1.2, beamDepth + 0.7, 0.40, ARCHWAY_COLORS.granite);
      // 四根朱红亭柱 (baseY + 0.40 .. baseY + 2.30)
      for (const frac of [-0.42, -0.18, 0.18, 0.42]) {
        box(frac * crownSpan, baseY + 1.35, 0, 0.42, 0.44, 1.90, ARCHWAY_COLORS.vermilion);
      }
      // 主匾额承梁（完全托住双面匾额，避免悬空脱节）
      box(0, baseY + 1.85, 0, crownSpan + 0.6, beamDepth, 1.05, ARCHWAY_COLORS.vermilionDark);
      // 斗拱垫梁与金色斗拱挑块
      box(0, baseY + 2.55, 0, crownSpan + 1.0, beamDepth + 0.5, 0.36, ARCHWAY_COLORS.vermilionDark);
      const bracketCount = Math.max(3, Math.round(crownSpan / 1.5));
      for (let i = 0; i < bracketCount; i++) {
        const frac = bracketCount === 1 ? 0.5 : i / (bracketCount - 1);
        box((frac - 0.5) * (crownSpan - 0.8), baseY + 2.55, 0, 0.34, beamDepth + 0.75, 0.30, ARCHWAY_COLORS.goldTrim);
      }
      // 三叠青黛重檐歇山屋顶
      box(0, baseY + 2.90, 0, crownSpan + 2.2, beamDepth + 1.6, 0.38, ARCHWAY_COLORS.qingdai);
      box(0, baseY + 3.28, 0, crownSpan + 1.5, beamDepth + 1.0, 0.38, ARCHWAY_COLORS.qingdai);
      box(0, baseY + 3.64, 0, crownSpan + 0.9, Math.max(0.8, beamDepth + 0.4), 0.34, ARCHWAY_COLORS.qingdai);
      // 正脊与两端金色翘角饰件
      box(0, baseY + 3.96, 0, crownSpan + 0.7, 0.46, 0.30, ARCHWAY_COLORS.ridge);
      for (const side of [-1, 1] as const) {
        box(side * (crownSpan / 2 + 0.38), baseY + 4.18, 0, 0.40, 0.50, 0.36, ARCHWAY_COLORS.goldTrim);
      }
      continue;
    }

    // 主柱（左右各一，位于切线方向 ±span/2，内缘在 ±(span/2 - 0.36)，不侵入中央净空 |t| < span/2 - 0.5）
    for (const side of [-1, 1] as const) {
      const pt = side * (span / 2);
      // 花岗岩灰基座 (0..0.65m)
      box(pt, 0.325, 0, 0.72, 0.78, 0.65, ARCHWAY_COLORS.granite);
      // 朱红主柱身 (0.65..6.80m)
      box(pt, 3.725, 0, 0.50, 0.54, 6.15, ARCHWAY_COLORS.vermilion);
      // 柱头箍饰 (5.23..5.47m，高于 5.2m 净空)
      box(pt, 5.35, 0, 0.62, 0.66, 0.24, ARCHWAY_COLORS.goldTrim);
    }

    // 跨度 >= 7.0m 时增加外侧副柱与侧间低檐翼
    if (span >= 7.0) {
      for (const side of [-1, 1] as const) {
        const outerT = side * (span / 2 + 1.5);
        // 副柱基座 (0..0.65m)
        box(outerT, 0.325, 0, 0.58, 0.64, 0.65, ARCHWAY_COLORS.granite);
        // 副柱身 (0.65..5.40m)
        box(outerT, 3.025, 0, 0.40, 0.44, 4.75, ARCHWAY_COLORS.vermilion);
        // 次额枋 (4.40..5.00m，位于主柱与副柱之间，不入主跨)
        const midSideT = side * (span / 2 + 0.75);
        box(midSideT, 4.70, 0, 1.50, 0.46, 0.60, ARCHWAY_COLORS.vermilionDark);
        // 侧间低檐翼 (5.40..6.26m)
        const wingT = side * (span / 2 + 0.85);
        box(wingT, 5.56, 0, 2.05, 1.40, 0.32, ARCHWAY_COLORS.qingdai);
        box(wingT, 5.88, 0, 1.85, 0.90, 0.32, ARCHWAY_COLORS.qingdai);
        box(wingT, 6.15, 0, 1.65, 0.38, 0.22, ARCHWAY_COLORS.ridge);
      }
    }

    // 主额枋（下沿 y = 5.25m >= 5.2m）
    box(0, 5.60, 0, span + 0.60, 0.62, 0.70, ARCHWAY_COLORS.vermilion);
    // 匾额承梁（y = 5.95..6.70m，前后表面 ±0.34m，匾额挂在 ±0.44m）
    box(0, 6.325, 0, span + 0.50, 0.68, 0.75, ARCHWAY_COLORS.vermilionDark);
    // 斗拱垫梁（y = 6.70..7.15m）
    box(0, 6.925, 0, span + 0.90, 0.94, 0.45, ARCHWAY_COLORS.vermilionDark);
    // 斗拱挑块
    const bracketCount = Math.max(3, Math.round(span / 1.5));
    const bracketSpan = Math.max(0.5, span - 1.0);
    for (let i = 0; i < bracketCount; i++) {
      const frac = bracketCount === 1 ? 0.5 : i / (bracketCount - 1);
      const bt = (frac - 0.5) * bracketSpan;
      box(bt, 6.925, 0, 0.34, 1.12, 0.36, ARCHWAY_COLORS.goldTrim);
    }

    // 青黛双坡檐顶（y = 7.15..8.77m）
    box(0, 7.325, 0, span + 1.80, 2.00, 0.35, ARCHWAY_COLORS.qingdai);
    box(0, 7.69, 0, span + 1.40, 1.44, 0.38, ARCHWAY_COLORS.qingdai);
    box(0, 8.06, 0, span + 1.00, 0.92, 0.36, ARCHWAY_COLORS.qingdai);
    box(0, 8.395, 0, span + 0.80, 0.44, 0.31, ARCHWAY_COLORS.ridge);
    // 正脊两端翘角饰件
    for (const side of [-1, 1] as const) {
      box(side * (span / 2 + 0.42), 8.60, 0, 0.38, 0.48, 0.34, ARCHWAY_COLORS.goldTrim);
    }
  }

  const geometry = builderGeometry(builder);
  const triangles = builder.positions.length / 9;
  (geometry.userData as { groundL2Archways?: GroundL2ArchwaysStats }).groundL2Archways = {
    count: archways.length,
    triangles,
  };
  return geometry;
}

/** 规划牌坊双面匾额与图集格（纯函数）。 */
export function planArchwayPlaques(archways: readonly GroundL2Archway[]): {
  plates: GroundL2PlaquePlate[];
  cells: Array<{ name: string; cell: GroundL2AtlasCell }>;
  atlasWidth: number;
  atlasHeight: number;
  stats: GroundL2ArchwayPlaquesStats;
} {
  const atlasWidth = GROUND_L2.atlasWidth;
  const gutter = GROUND_L2.atlasGutter;
  const cellH = GROUND_L2.plaqueRowHeight;
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  const packed: Array<{ arch: GroundL2Archway; width: number; cell: GroundL2AtlasCell }> = [];
  for (const arch of archways) {
    const width = clamp(arch.span * 0.42, GROUND_L2.archwayPlaqueMinWidth, GROUND_L2.archwayPlaqueMaxWidth);
    const cellW = clamp(Math.round(cellH * (width / GROUND_L2.archwayPlaqueHeight)), 224, 720);
    if (cursorX > 0 && cursorX + cellW > atlasWidth) {
      cursorY += rowHeight + gutter;
      cursorX = 0;
      rowHeight = 0;
    }
    if (cursorY + cellH > GROUND_L2.maxAtlasHeight) break;
    packed.push({
      arch,
      width,
      cell: { x: cursorX, y: cursorY, w: cellW, h: cellH },
    });
    cursorX += cellW + gutter;
    rowHeight = Math.max(rowHeight, cellH);
  }

  const usedY = cursorY + rowHeight;
  const atlasHeight = nextPowerOfTwo(usedY, cellH, GROUND_L2.maxAtlasHeight);

  const plates: GroundL2PlaquePlate[] = [];
  const cells: Array<{ name: string; cell: GroundL2AtlasCell }> = [];

  for (const { arch, width, cell } of packed) {
    cells.push({ name: arch.name, cell });
    const [nx, nz] = normalizeXZ(arch.normal);
    const u0 = cell.x / atlasWidth;
    const u1 = (cell.x + cell.w) / atlasWidth;
    const v1 = 1 - cell.y / atlasHeight;
    const v0 = 1 - (cell.y + cell.h) / atlasHeight;
    const overlapH = arch.overlapBuildingHeightM ?? null;
    const crownSpec = overlapH !== null && overlapH > 0 ? crownedArchwaySpec(arch) : null;
    const py = crownSpec ? crownSpec.plaqueY : GROUND_L2.archwayPlaqueY;
    const offset = crownSpec ? crownSpec.plaqueOffset : GROUND_L2.archwayPlaqueNormalOffset;

    plates.push({
      id: arch.id,
      name: arch.name,
      face: 'front',
      x: arch.x + nx * offset,
      y: py,
      z: arch.z + nz * offset,
      nx,
      nz,
      width,
      height: GROUND_L2.archwayPlaqueHeight,
      u0, v0, u1, v1,
      cell,
    });
    plates.push({
      id: arch.id,
      name: arch.name,
      face: 'back',
      x: arch.x - nx * offset,
      y: py,
      z: arch.z - nz * offset,
      nx: -nx,
      nz: -nz,
      width,
      height: GROUND_L2.archwayPlaqueHeight,
      u0, v0, u1, v1,
      cell,
    });
  }

  return {
    plates,
    cells,
    atlasWidth,
    atlasHeight,
    stats: {
      count: packed.length,
      plates: plates.length,
      triangles: plates.length * 2,
    },
  };
}

export function archwayPlaquesGeometryFromPlates(
  plates: readonly GroundL2PlaquePlate[],
  stats: GroundL2ArchwayPlaquesStats,
): THREE.BufferGeometry {
  if (!plates.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2ArchwayPlaques?: GroundL2ArchwayPlaquesStats }).groundL2ArchwayPlaques = stats;
    return empty;
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const plate of plates) {
    appendFacingQuad(
      positions, normals, uvs, indices,
      plate.x, plate.y, plate.z,
      plate.nx, plate.nz,
      plate.width, plate.height,
      plate.u0, plate.v0, plate.u1, plate.v1,
    );
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  (geometry.userData as { groundL2ArchwayPlaques?: GroundL2ArchwayPlaquesStats }).groundL2ArchwayPlaques = stats;
  return geometry;
}

export function archwayPlaquesTexture(
  cells: readonly { name: string; cell: GroundL2AtlasCell }[],
  atlasWidth: number,
  atlasHeight: number,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || !cells.length) return null;
  const canvas = document.createElement('canvas');
  canvas.width = atlasWidth;
  canvas.height = atlasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, atlasWidth, atlasHeight);

  for (const { name, cell } of cells) {
    const { x, y, w, h } = cell;
    ctx.fillStyle = '#7a1814';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#e5be5c';
    ctx.lineWidth = 4;
    ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);
    ctx.strokeStyle = '#b4872c';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 7, y + 7, w - 14, h - 14);

    const fontSize = Math.round(h * 0.50);
    ctx.font = `700 ${fontSize}px "STKaiti", "KaiTi", "Microsoft YaHei", serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f7d97e';
    ctx.fillText(name, x + w / 2, y + h / 2 + 1, Math.max(8, w - 26));
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  texture.name = 'city-l2-archway-plaques-atlas';
  return texture;
}

export function archwayPlaquesLayer(archways: readonly GroundL2Archway[]): {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshBasicMaterial;
  texture: THREE.CanvasTexture | null;
} | null {
  if (!archways.length) return null;
  const { plates, cells, atlasWidth, atlasHeight, stats } = planArchwayPlaques(archways);
  if (!plates.length) return null;
  const geometry = archwayPlaquesGeometryFromPlates(plates, stats);
  const texture = archwayPlaquesTexture(cells, atlasWidth, atlasHeight);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    alphaTest: 0.08,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  material.name = 'city-l2-archway-plaques';
  return { geometry, material, texture };
}

/**
 * 沿街 3D 发光店面立体结构合并几何（`city-l2-storefronts`，+1 drawCall）。
 *
 * 每家店铺包含：花岗岩勒脚、左右壁柱、内嵌暖光橱窗与深色铝框竖梃、业态配色雨棚（顶沿 ≤ 2.79m，
 * 严格低于店招下沿 2.815m）、3D 店招背板灯箱（前移 0.22m ±0.07m，严格位于 0.30m 店招面片之后）；
 * 岭南历史街区额外追加暖木门楣与红金角灯托架。
 */
export function storefrontsGeometry(shops: readonly GroundL2Shop[], scene: string): THREE.BufferGeometry {
  if (!shops.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2Storefronts?: GroundL2StorefrontsStats }).groundL2Storefronts = {
      count: 0,
      triangles: 0,
    };
    return empty;
  }

  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  const isLingnan = LINGNAN_STOREFRONT_SCENES.has(scene);

  for (const shop of shops) {
    const [nx, nz] = normalizeXZ(shop.normal);
    const yaw = Math.atan2(nx, nz);
    const tx = Math.cos(yaw);
    const tz = -Math.sin(yaw);
    const signW = shopSignWidth(shop.name);
    const bayW = signW + 0.48;
    const innerW = Math.max(0.4, bayW - 0.44);
    const pilasterOffsetT = bayW / 2 - 0.11;
    const stileOffsetT = bayW / 2 - 0.255;

    const box = (
      offsetT: number, cy: number, offsetN: number,
      lenT: number, depthN: number, height: number,
      color: readonly number[],
    ): void => {
      pushOrientedBox(
        builder,
        shop.x + tx * offsetT + nx * offsetN,
        cy,
        shop.z + tz * offsetT + nz * offsetN,
        tx, tz,
        lenT, depthN, height,
        color,
      );
    };

    // 1. 花岗岩/水磨石底台 (y = 0..0.38m)
    box(0, 0.19, 0.12, bayW, 0.24, 0.38, STOREFRONT_COLORS.plinth);
    // 2. 左右建筑壁柱 (y = 0..3.52m)
    box(-pilasterOffsetT, 1.76, 0.13, 0.22, 0.26, 3.52, STOREFRONT_COLORS.pilaster);
    box(pilasterOffsetT, 1.76, 0.13, 0.22, 0.26, 3.52, STOREFRONT_COLORS.pilaster);
    // 3. 内嵌暖光陈列橱窗 + 深色铝框中梃与门边柱 (y = 0.38..2.66m)
    box(0, 1.52, 0.06, innerW, 0.10, 2.28, displayWindowColor(shop.kind));
    box(0, 1.52, 0.08, 0.08, 0.15, 2.28, STOREFRONT_COLORS.mullion);
    box(-stileOffsetT, 1.52, 0.08, 0.07, 0.15, 2.28, STOREFRONT_COLORS.mullion);
    box(stileOffsetT, 1.52, 0.08, 0.07, 0.15, 2.28, STOREFRONT_COLORS.mullion);
    // 4. 业态配色挑出雨棚 (y = 2.66..2.79m，严格 < 2.815m 店招下沿)
    box(0, 2.725, 0.31, bayW, 0.62, 0.13, hexToRgb01(shopSignColor(shop.kind)));
    // 5. 3D 店招背板灯箱 (y = 3.125m ±0.33m，法向中心 0.22m / 前缘 0.29m < 0.30m)
    box(0, GROUND_L2.shopSignY, 0.22, signW + 0.08, 0.14, 0.66, STOREFRONT_COLORS.lightbox);

    // 6. 岭南老城街区细节：暖木内门楣 + 红金角灯托架
    if (isLingnan) {
      box(0, 2.62, 0.11, innerW, 0.14, 0.08, STOREFRONT_COLORS.lingnanTimber);
      for (const side of [-1, 1] as const) {
        box(side * pilasterOffsetT, 2.50, 0.33, 0.16, 0.16, 0.22, STOREFRONT_COLORS.lingnanLantern);
        box(side * pilasterOffsetT, 2.63, 0.33, 0.18, 0.18, 0.04, STOREFRONT_COLORS.lingnanGold);
      }
    }
  }

  const geometry = builderGeometry(builder);
  const triangles = builder.positions.length / 9;
  (geometry.userData as { groundL2Storefronts?: GroundL2StorefrontsStats }).groundL2Storefronts = {
    count: shops.length,
    triangles,
  };
  return geometry;
}

/**
 * 统一入口：构建地面 L2 全部有效图层。
 * 无数据项不建空层；headless node 环境无 document 时 `texture` 为 `null`，
 * 但仍完整返回 `geometry` 与 `material` 以便单测校验。
 */
export function groundL2Layers(
  data: GroundL2Data,
  options: GroundL2Options = {},
): GroundL2LayersResult {
  if (options.enabled === false) return {};
  const result: GroundL2LayersResult = {};

  if (data.groundShops.length > 0) {
    const storefrontGeom = storefrontsGeometry(data.groundShops, data.scene);
    const storefrontMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.12,
    });
    storefrontMat.name = 'city-l2-storefronts';
    result.storefronts = { geometry: storefrontGeom, material: storefrontMat };
  }

  const { plates: signPlates, atlasWidth, atlasHeight, stats: signStats } = planSignPlates(data);
  if (signPlates.length > 0) {
    const geometry = signsGeometryFromPlates(signPlates, signStats);
    const texture = signsTexture(signPlates, atlasWidth, atlasHeight);
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      alphaTest: 0.08,
      side: THREE.FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    material.name = 'city-l2-signs';
    result.signs = { geometry, material, texture };
  }

  if (data.archways.length > 0) {
    const archGeom = archwaysStructureGeometry(data.archways);
    const archMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.05,
    });
    archMat.name = 'city-l2-archways';
    result.archways = { geometry: archGeom, material: archMat };

    const plaques = archwayPlaquesLayer(data.archways);
    if (plaques) result.plaques = plaques;
  }

  if (data.streetSigns.length > 0 || data.houseNumbers.length > 0) {
    const { plates, entries, atlasWidth, atlasHeight, stats, placedStreetSignIds } = planCivicPlates(data);
    const activeSigns = data.streetSigns.filter(ss => placedStreetSignIds.has(ss.id));
    if (activeSigns.length > 0) {
      const poleGeom = streetSignPolesGeometry(activeSigns);
      const poleMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.48,
        metalness: 0.55,
      });
      poleMat.name = 'city-l2-street-poles';
      result.streetPoles = { geometry: poleGeom, material: poleMat };
    }
    if (plates.length > 0) {
      const geometry = civicPlatesGeometryFromPlates(plates, stats);
      const texture = civicPlatesTexture(entries, atlasWidth, atlasHeight);
      const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.08,
        side: THREE.FrontSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      material.name = 'city-l2-civic-plates';
      result.civicPlates = { geometry, material, texture };
    }
  }

  return result;
}

export function streetSignWidth(name: string): number {
  return clamp(0.45 + textUnits(name) * 0.18, GROUND_L2.streetSignMinWidth, GROUND_L2.streetSignMaxWidth);
}

export function houseNumberWidth(streetName: string | null | undefined, houseNumber: string): number {
  if (!streetName) return clamp(0.40 + textUnits(houseNumber) * 0.08, 0.58, 0.78);
  return clamp(0.46 + Math.max(textUnits(streetName), textUnits(houseNumber)) * 0.075, 0.72, 1.02);
}

/** 交叉口双臂路名牌立柱与托架合并几何（`city-l2-street-poles`，+1 drawCall）。 */
export function streetSignPolesGeometry(streetSigns: readonly GroundL2StreetSign[]): THREE.BufferGeometry {
  if (!streetSigns.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2StreetPoles?: GroundL2StreetPolesStats }).groundL2StreetPoles = { count: 0, triangles: 0 };
    return empty;
  }

  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  for (const ss of streetSigns) {
    // 底部铸铁法兰座 (y=0..0.22)
    pushOrientedBox(builder, ss.x, 0.11, ss.z, 1, 0, 0.22, 0.22, 0.22, POLE_COLORS.base);
    // 镀锌立柱 (y=0.22..3.52，截面 ±0.034m 严格位于双面牌 ±0.056m 内侧，避免穿出字面)
    pushOrientedBox(builder, ss.x, 1.87, ss.z, 1, 0, 0.068, 0.068, 3.30, POLE_COLORS.shaft);
    // 柱顶装饰帽 (y=3.52..3.62)
    pushOrientedBox(builder, ss.x, 3.57, ss.z, 1, 0, 0.12, 0.12, 0.10, POLE_COLORS.cap);

    // 上臂与下臂内芯托板（厚 0.076m，夹在 ±0.056m 双面牌片内侧兼包裹立柱中段）
    const [pDx, pDz] = normalizeXZ(ss.primaryDir);
    pushOrientedBox(
      builder, ss.x, GROUND_L2.streetPrimaryY, ss.z,
      pDx, pDz, streetSignWidth(ss.primaryRoad), 0.076, GROUND_L2.streetSignHeight - 0.02,
      POLE_COLORS.bracket,
    );
    const [sDx, sDz] = normalizeXZ(ss.secondaryDir);
    pushOrientedBox(
      builder, ss.x, GROUND_L2.streetSecondaryY, ss.z,
      sDx, sDz, streetSignWidth(ss.secondaryRoad), 0.076, GROUND_L2.streetSignHeight - 0.02,
      POLE_COLORS.bracket,
    );
  }

  const geometry = builderGeometry(builder);
  const triangles = builder.positions.length / 9;
  (geometry.userData as { groundL2StreetPoles?: GroundL2StreetPolesStats }).groundL2StreetPoles = {
    count: streetSigns.length,
    triangles,
  };
  return geometry;
}

/**
 * 规划路名牌（按路名去重复用图集格）与建筑门牌号的图集打包和世界面片（纯函数）。
 * 路牌每臂生成正反两面，法线互反且文字从左到右不镜像；门牌单面朝外于 y=2.56m。
 */
export function planCivicPlates(data: GroundL2Data): {
  plates: GroundL2CivicPlate[];
  entries: GroundL2CivicAtlasEntry[];
  atlasWidth: number;
  atlasHeight: number;
  stats: GroundL2CivicPlatesStats;
  placedStreetSignIds: Set<string>;
} {
  const atlasWidth = GROUND_L2.atlasWidth;
  const gutter = GROUND_L2.atlasGutter;
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let full = false;

  const entries: GroundL2CivicAtlasEntry[] = [];
  const roadCellByName = new Map<string, GroundL2AtlasCell>();
  const houseCellByKey = new Map<string, GroundL2AtlasCell>();

  const allocCell = (
    variant: 'road' | 'house',
    title: string,
    subline: string | null,
    cellW: number,
    cellH: number,
  ): GroundL2AtlasCell | null => {
    if (full) return null;
    if (cursorX > 0 && cursorX + cellW > atlasWidth) {
      cursorY += rowHeight + gutter;
      cursorX = 0;
      rowHeight = 0;
    }
    if (cursorY + cellH > GROUND_L2.maxAtlasHeight) {
      full = true;
      return null;
    }
    const cell: GroundL2AtlasCell = { x: cursorX, y: cursorY, w: cellW, h: cellH };
    cursorX += cellW + gutter;
    rowHeight = Math.max(rowHeight, cellH);
    entries.push({ variant, title, subline, cell });
    return cell;
  };

  interface RawPlateSeed {
    id: string;
    variant: 'road' | 'house';
    title: string;
    subline: string | null;
    x: number;
    y: number;
    z: number;
    nx: number;
    nz: number;
    width: number;
    height: number;
    cell: GroundL2AtlasCell;
  }

  const seeds: RawPlateSeed[] = [];
  const placedStreetSignIds = new Set<string>();
  let streetSignCount = 0;
  let roadQuads = 0;
  let houseCount = 0;

  for (const ss of data.streetSigns) {
    const arms: Array<{ name: string; dir: [number, number]; y: number; suffix: string }> = [
      { name: ss.primaryRoad, dir: ss.primaryDir, y: GROUND_L2.streetPrimaryY, suffix: 'p' },
      { name: ss.secondaryRoad, dir: ss.secondaryDir, y: GROUND_L2.streetSecondaryY, suffix: 's' },
    ];
    let addedArm = false;
    for (const arm of arms) {
      const roadName = arm.name.trim();
      if (!roadName) continue;
      const w = streetSignWidth(roadName);
      let cell = roadCellByName.get(roadName);
      if (!cell) {
        const cellH = GROUND_L2.roadRowHeight;
        const cellW = clamp(Math.round(cellH * (w / GROUND_L2.streetSignHeight)), 100, 240);
        const allocated = allocCell('road', roadName, null, cellW, cellH);
        if (!allocated) continue;
        cell = allocated;
        roadCellByName.set(roadName, cell);
      }
      const [dx, dz] = normalizeXZ(arm.dir);
      // right = (dx, dz) => normal = (-dz, dx)
      const fnx = -dz;
      const fnz = dx;
      const off = GROUND_L2.streetArmOffsetN;
      seeds.push({
        id: `${ss.id}:${arm.suffix}+`,
        variant: 'road',
        title: roadName,
        subline: null,
        x: ss.x + fnx * off,
        y: arm.y,
        z: ss.z + fnz * off,
        nx: fnx,
        nz: fnz,
        width: w,
        height: GROUND_L2.streetSignHeight,
        cell,
      });
      seeds.push({
        id: `${ss.id}:${arm.suffix}-`,
        variant: 'road',
        title: roadName,
        subline: null,
        x: ss.x - fnx * off,
        y: arm.y,
        z: ss.z - fnz * off,
        nx: -fnx,
        nz: -fnz,
        width: w,
        height: GROUND_L2.streetSignHeight,
        cell,
      });
      roadQuads += 2;
      addedArm = true;
    }
    if (addedArm) {
      streetSignCount++;
      placedStreetSignIds.add(ss.id);
    }
  }

  for (const hn of data.houseNumbers) {
    const street = hn.streetName ? hn.streetName.trim() : null;
    const num = hn.houseNumber.trim();
    if (!num) continue;
    const key = street ? `${street}\n${num}` : `\n${num}`;
    const w = houseNumberWidth(street, num);
    const h = GROUND_L2.houseNumberHeight;
    let cell = houseCellByKey.get(key);
    if (!cell) {
      const cellH = GROUND_L2.houseRowHeight;
      const cellW = clamp(Math.round(cellH * (w / h)), 64, 144);
      const allocated = allocCell('house', num, street, cellW, cellH);
      if (!allocated) continue;
      cell = allocated;
      houseCellByKey.set(key, cell);
    }
    const [nx, nz] = normalizeXZ(hn.normal);
    seeds.push({
      id: hn.id,
      variant: 'house',
      title: num,
      subline: street,
      x: hn.x + nx * GROUND_L2.houseNumberNormalOffset,
      y: GROUND_L2.houseNumberY,
      z: hn.z + nz * GROUND_L2.houseNumberNormalOffset,
      nx,
      nz,
      width: w,
      height: h,
      cell,
    });
    houseCount++;
  }

  const usedY = cursorY + rowHeight;
  const atlasHeight = nextPowerOfTwo(usedY, GROUND_L2.roadRowHeight, GROUND_L2.maxAtlasHeight);

  const plates: GroundL2CivicPlate[] = seeds.map(seed => ({
    ...seed,
    u0: seed.cell.x / atlasWidth,
    u1: (seed.cell.x + seed.cell.w) / atlasWidth,
    v1: 1 - seed.cell.y / atlasHeight,
    v0: 1 - (seed.cell.y + seed.cell.h) / atlasHeight,
  }));

  return {
    plates,
    entries,
    atlasWidth,
    atlasHeight,
    stats: {
      streetSignCount,
      uniqueRoadNames: roadCellByName.size,
      roadQuads,
      houseNumbers: houseCount,
      plates: plates.length,
      triangles: plates.length * 2,
      atlasWidth,
      atlasHeight,
    },
    placedStreetSignIds,
  };
}

export function civicPlatesGeometryFromPlates(
  plates: readonly GroundL2CivicPlate[],
  stats: GroundL2CivicPlatesStats,
): THREE.BufferGeometry {
  if (!plates.length) {
    const empty = emptyGeometry();
    (empty.userData as { groundL2CivicPlates?: GroundL2CivicPlatesStats }).groundL2CivicPlates = stats;
    return empty;
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const plate of plates) {
    appendFacingQuad(
      positions, normals, uvs, indices,
      plate.x, plate.y, plate.z,
      plate.nx, plate.nz,
      plate.width, plate.height,
      plate.u0, plate.v0, plate.u1, plate.v1,
    );
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  (geometry.userData as { groundL2CivicPlates?: GroundL2CivicPlatesStats }).groundL2CivicPlates = stats;
  return geometry;
}

/** 绘制路名牌与门牌号图集（GB 17733-2008 市政蓝底白字 + 广东搪瓷门牌；node 下返回 null）。 */
export function civicPlatesTexture(
  entries: readonly GroundL2CivicAtlasEntry[],
  atlasWidth: number,
  atlasHeight: number,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || !entries.length) return null;
  const canvas = document.createElement('canvas');
  canvas.width = atlasWidth;
  canvas.height = atlasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, atlasWidth, atlasHeight);

  for (const entry of entries) {
    const { x, y, w, h } = entry.cell;
    if (entry.variant === 'road') {
      // GB 17733-2008：上部 26% 白色顶带（含左右方向标记），下部 74% 市政蓝底 + 白字路名
      const topH = Math.max(8, Math.round(h * 0.26));
      ctx.fillStyle = '#0c4da2';
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#f5f8fc';
      ctx.fillRect(x + 1, y + 1, w - 2, topH - 1);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

      // 白色顶带上的浅灰双向指路箭标
      ctx.font = `700 ${Math.max(8, Math.round(topH * 0.72))}px sans-serif`;
      ctx.fillStyle = '#3b5880';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('←   →', x + w / 2, y + topH / 2 + 0.5, Math.max(8, w - 8));

      const bodyY = y + topH;
      const bodyH = h - topH;
      const fontSize = Math.max(13, Math.round(bodyH * 0.62));
      ctx.font = `700 ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(entry.title, x + w / 2, bodyY + bodyH / 2 + 0.5, Math.max(8, w - 12));
    } else {
      // 广东蓝底白字搪瓷门牌
      ctx.fillStyle = '#0c4da2';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
      ctx.strokeStyle = '#9fc2f0';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 4, y + 4, w - 8, h - 8);

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (entry.subline) {
        const subFont = Math.max(10, Math.round(h * 0.25));
        ctx.font = `600 ${subFont}px "Microsoft YaHei", "PingFang SC", sans-serif`;
        ctx.fillText(entry.subline, x + w / 2, y + h * 0.31, Math.max(8, w - 16));

        const numFont = Math.max(13, Math.round(h * 0.40));
        ctx.font = `700 ${numFont}px "Microsoft YaHei", "PingFang SC", sans-serif`;
        ctx.fillText(entry.title, x + w / 2, y + h * 0.69, Math.max(8, w - 16));
      } else {
        const numFont = Math.max(15, Math.round(h * 0.46));
        ctx.font = `700 ${numFont}px "Microsoft YaHei", "PingFang SC", sans-serif`;
        ctx.fillText(entry.title, x + w / 2, y + h / 2 + 1, Math.max(8, w - 16));
      }
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  texture.name = 'city-l2-civic-plates-atlas';
  return texture;
}
