/**
 * 地标配方（T-068）：`recipe.json` 描述"每段多少层、多少开间、用什么件"，这里只算摆放表。
 *
 * 输出合同与 `tower-kit.ts` 相同：显式 `moduleId + variant + Matrix4`，同一个 `moduleId#variant`
 * 可由调用方合成一个 InstancedMesh。本模块不加载资产、不挂场景；挂载另开任务。
 *
 * 坐标口径：摆放矩阵的 yaw = `atan2(nx, nz)`，模块**本地 +Z 对准外法线**（导出的 GLB 里挑出几何在 +Z，
 * 与 tw_ 件一致）；锚点在底面中心，Y 轴是楼层高度。方形平面的四条边按 +Z / -Z / +X / -X 摆。
 */
import * as THREE from 'three';
import type { KitRegistry } from './kit-registry';
import type { CityData } from './data';

const Y_AXIS = new THREE.Vector3(0, 1, 0);

export interface LandmarkPiece {
  module: string;
  variant: string;
}

export interface LandmarkTier {
  /** 该段幕墙层数（不含裙楼与收分段）。 */
  floors: number;
  /** 每边开间数；平面宽度 = (bays + 1) × bay（两端各留半个角柱）。 */
  bays: number;
  /** 段顶开间数；段内逐层线性收分，小于 bays。 */
  topBays: number;
  facade: LandmarkPiece;
}

export interface LandmarkRecipe {
  version: 1;
  id: string;
  name: string;
  /** OSM 建筑 id（`data.ts` 的 CityData.landmark.id）。 */
  buildingId: string;
  /** 设计总高（米），只用于验收比对；实际高度由各段层数推出来。 */
  height: number;
  bay: number;
  floor: number;
  lobby: LandmarkPiece & { floors: number };
  corner: LandmarkPiece & { size: number };
  taper: LandmarkPiece;
  mullion: LandmarkPiece;
  crown: LandmarkPiece & { height: number; baseWidth: number };
  /** 每隔多少层换一圈设备/避难带；缺省不换。 */
  band?: LandmarkPiece & { every: number };
  tiers: LandmarkTier[];
}

export interface LandmarkPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface LandmarkLayoutStats {
  /** 裙楼 + 幕墙 + 收分段 + 塔冠算出来的总高（米）。 */
  height: number;
  /** 幕墙层数（不含裙楼/收分段/塔冠）。 */
  floors: number;
  podiumWidth: number;
  towerBaseWidth: number;
  towerTopWidth: number;
  placements: number;
  cornerSegments: number;
  /** 角柱条数（四角各两根 = 8）。 */
  cornerLines: number;
  /** 传了 registry 才有：所有摆放的三角合计（运行时实例化后的场景成本）。 */
  triangles: number;
  /** 不同 `moduleId#variant` 组数 = 挂载后的 drawCall。 */
  drawCalls: number;
}

export interface LandmarkLayout {
  placements: LandmarkPlacement[];
  stats: LandmarkLayoutStats;
}

type Side = { nx: number; nz: number; tx: number; tz: number };

/** 四条外法线；切线方向只影响开间编号顺序，不影响几何。 */
const SIDES: readonly Side[] = [
  { nx: 0, nz: 1, tx: 1, tz: 0 },
  { nx: 0, nz: -1, tx: -1, tz: 0 },
  { nx: 1, nz: 0, tx: 0, tz: -1 },
  { nx: -1, nz: 0, tx: 0, tz: 1 },
];

function isPiece(value: unknown): value is LandmarkPiece {
  const piece = value as LandmarkPiece | undefined;
  return !!piece && typeof piece.module === 'string' && piece.module.length > 0
    && typeof piece.variant === 'string' && piece.variant.length > 0;
}

function positive(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`地标配方不合法：${field} 需要正数`);
  }
  return value;
}

function count(value: unknown, field: string, max: number): number {
  const number = positive(value, field);
  if (!Number.isInteger(number) || number > max) throw new Error(`地标配方不合法：${field} 需要 1–${max} 的整数`);
  return number;
}

export function parseLandmarkRecipe(raw: unknown): LandmarkRecipe {
  const value = raw as Partial<LandmarkRecipe> | undefined;
  if (!value || value.version !== 1) throw new Error('地标配方不合法：version 必须是 1');
  for (const field of ['id', 'name', 'buildingId'] as const) {
    if (typeof value[field] !== 'string' || !value[field]) throw new Error(`地标配方不合法：${field}`);
  }
  const bay = positive(value.bay, 'bay');
  const floor = positive(value.floor, 'floor');
  const lobby = value.lobby;
  if (!isPiece(lobby)) throw new Error('地标配方不合法：lobby');
  const corner = value.corner;
  if (!isPiece(corner) || typeof corner.size !== 'number' || corner.size <= 0) {
    throw new Error('地标配方不合法：corner');
  }
  if (!isPiece(value.taper)) throw new Error('地标配方不合法：taper');
  if (!isPiece(value.mullion)) throw new Error('地标配方不合法：mullion');
  const crown = value.crown;
  if (!isPiece(crown) || !(crown.height > 0) || !(crown.baseWidth > 0)) {
    throw new Error('地标配方不合法：crown');
  }
  const band = value.band;
  if (band !== undefined && (!isPiece(band) || !Number.isInteger(band.every) || band.every < 1)) {
    throw new Error('地标配方不合法：band');
  }
  const tiers = value.tiers;
  if (!Array.isArray(tiers) || tiers.length < 1 || tiers.length > 6) {
    throw new Error('地标配方不合法：tiers 需要 1–6 段');
  }
  const parsedTiers: LandmarkTier[] = tiers.map((tier, index) => {
    if (!isPiece(tier?.facade)) throw new Error(`地标配方不合法：tiers[${index}].facade`);
    const bays = count(tier.bays, `tiers[${index}].bays`, 80);
    const floors = count(tier.floors, `tiers[${index}].floors`, 200);
    const topBays = count(tier.topBays, `tiers[${index}].topBays`, 80);
    if (topBays > bays) throw new Error(`地标配方不合法：tiers[${index}].topBays 不能大于 bays`);
    return {
      floors,
      bays,
      topBays,
      facade: { module: tier.facade.module, variant: tier.facade.variant },
    };
  });
  for (let index = 1; index < parsedTiers.length; index++) {
    if (parsedTiers[index - 1]!.topBays !== parsedTiers[index]!.bays) {
      throw new Error(`地标配方不合法：tiers[${index}].bays 必须接续上一段 topBays`);
    }
  }
  const lobbyFloors = count(lobby.floors, 'lobby.floors', 8);
  if (lobbyFloors % 2 !== 0) throw new Error('地标配方不合法：lobby.floors 需要偶数');
  return {
    version: 1,
    id: value.id!,
    name: value.name!,
    buildingId: value.buildingId!,
    height: positive(value.height, 'height'),
    bay,
    floor,
    lobby: { module: lobby.module, variant: lobby.variant, floors: lobbyFloors },
    corner: { module: corner.module, variant: corner.variant, size: corner.size },
    taper: { module: value.taper!.module, variant: value.taper!.variant },
    mullion: { module: value.mullion!.module, variant: value.mullion!.variant },
    crown: { module: crown.module, variant: crown.variant, height: crown.height, baseWidth: crown.baseWidth },
    ...(band ? { band: { module: band.module, variant: band.variant, every: band.every } } : {}),
    tiers: parsedTiers,
  };
}

/** 段宽：两端各留半个角柱，中间按整开间铺。 */
function tierWidth(recipe: LandmarkRecipe, tier: LandmarkTier): number {
  return (tier.bays + 1) * recipe.bay;
}

function tierTopWidth(recipe: LandmarkRecipe, tier: LandmarkTier): number {
  return (tier.topBays + 1) * recipe.bay;
}

function place(
  out: LandmarkPlacement[],
  moduleId: string,
  variant: string,
  x: number,
  y: number,
  z: number,
  yaw: number,
  scaleX = 1,
): void {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
    new THREE.Vector3(scaleX, 1, 1),
  );
  out.push({ moduleId, variant, matrix });
}

/** 一条边上的点：沿边 `along` 米、离中心 `distance` 米。 */
function sidePoint(side: Side, distance: number, along: number): [number, number] {
  return [side.nx * distance + side.tx * along, side.nz * distance + side.tz * along];
}

function yawOf(side: Side): number {
  return Math.atan2(side.nx, side.nz);
}

/**
 * 配方 → 摆放表。顺序固定（裙楼 → 段 → 收分 → 塔冠，段内 边 → 层 → 开间），
 * 同样输入永远得到同样输出（确定性验收只比这份表）。
 */
/** 挂载锚点：配方在本地原点生成，运行时平移到楼中心（可选绕 Y 旋转）。 */
export interface LandmarkAnchor { x: number; z: number; yaw?: number }

export function landmarkLayout(recipe: LandmarkRecipe, registry?: KitRegistry, anchor?: LandmarkAnchor): LandmarkLayout {
  const placements: LandmarkPlacement[] = [];
  let y = 0;
  let floors = 0;
  let cornerSegments = 0;

  const baseWidth = tierWidth(recipe, recipe.tiers[0]!);
  const topWidth = tierTopWidth(recipe, recipe.tiers[recipe.tiers.length - 1]!);
  const podiumWidth = baseWidth + recipe.bay * 2;
  // 裙楼向外扩一个开间，塔身角柱仍留在塔身角点并直通塔冠。
  const lobbyLength = podiumWidth - recipe.corner.size;
  const lobbyCount = Math.max(1, Math.round(lobbyLength / (recipe.bay * 2)));
  const lobbyStep = lobbyLength / lobbyCount;
  // 角柱站**地面上**的角点、直上直下贯穿全高（照片里 8 根巨柱是直的，收分发生在柱子后面的玻璃面上）；
  // 换收分段时柱子不动，所以柱线只有 8 条、从 0 到塔冠底连续。
  const columnDistance = baseWidth / 2;
  const columnAlong = baseWidth / 2 - recipe.corner.size / 2;

  const emitCorner = (levelY: number): void => {
    for (const side of SIDES) {
      for (const sign of [-1, 1]) {
        const [x, z] = sidePoint(side, columnDistance, sign * columnAlong);
        place(placements, recipe.corner.module, recipe.corner.variant, x, levelY, z, yawOf(side));
      }
    }
    cornerSegments += SIDES.length * 2;
  };

  // tw_lobby 单件原生 8.4m，已经覆盖两个 4.2m 楼层；只摆一行，避免第二行与幕墙穿插。
  for (let level = 0; level < recipe.lobby.floors; level += 2) {
    for (const side of SIDES) {
      for (let index = 0; index < lobbyCount; index++) {
        const along = (index - (lobbyCount - 1) / 2) * lobbyStep;
        const [x, z] = sidePoint(side, podiumWidth / 2, along);
        place(placements, recipe.lobby.module, recipe.lobby.variant, x, y, z, yawOf(side));
      }
    }
    emitCorner(y);
    emitCorner(y + recipe.floor);
    y += recipe.floor * 2;
  }

  recipe.tiers.forEach(tier => {
    const bottomWidth = tierWidth(recipe, tier);
    const topWidth = tierTopWidth(recipe, tier);
    for (let level = 0; level < tier.floors; level++) {
      const width = bottomWidth + (topWidth - bottomWidth) * level / Math.max(1, tier.floors - 1);
      const piece = recipe.band && (floors + 1) % recipe.band.every === 0
        ? { module: recipe.band.module, variant: recipe.band.variant }
        : tier.facade;
      for (const side of SIDES) {
        for (let index = 0; index < tier.bays; index++) {
          const along = -width / 2 + width / tier.bays * (index + 0.5);
          const [x, z] = sidePoint(side, width / 2, along);
          place(placements, piece.module, piece.variant, x, y, z, yawOf(side), width / bottomWidth);
        }
        for (let index = 0; index <= tier.bays; index++) {
          const along = -width / 2 + width / tier.bays * index;
          const [x, z] = sidePoint(side, width / 2 + 0.09, along);
          place(placements, recipe.mullion.module, recipe.mullion.variant, x, y, z, yawOf(side));
        }
      }
      emitCorner(y);
      y += recipe.floor;
      floors++;
    }
  });

  // 塔冠肩部：楔形件贴着**塔冠**外皮摆，底面外张到塔身外皮（宽度差正好一个开间）。
  const shoulderWidth = tierTopWidth(recipe, recipe.tiers[recipe.tiers.length - 1]!);
  if (recipe.crown.baseWidth < shoulderWidth) {
    const crownHalf = recipe.crown.baseWidth / 2;
    const bays = Math.round(recipe.crown.baseWidth / recipe.bay) - 1;
    for (const side of SIDES) {
      for (let index = 0; index < bays; index++) {
        const along = -crownHalf + recipe.bay / 2 + recipe.bay * index;
        const [x, z] = sidePoint(side, crownHalf, along);
        place(placements, recipe.taper.module, recipe.taper.variant, x, y, z, yawOf(side));
      }
    }
    emitCorner(y);
    y += recipe.floor;
  }

  const crownBottom = y;
  place(placements, recipe.crown.module, recipe.crown.variant, 0, crownBottom, 0, 0);
  const height = crownBottom + recipe.crown.height;

  const triangles = registry
    ? placements.reduce((sum, item) => sum + (registry.modules[item.moduleId]?.triangles ?? 0), 0)
    : 0;
  const groups = new Set(placements.map(item => `${item.moduleId}#${item.variant}`));
  if (anchor) {
    const block = new THREE.Matrix4().makeRotationY(anchor.yaw ?? 0);
    block.setPosition(anchor.x, 0, anchor.z);
    for (const placement of placements) placement.matrix.premultiply(block);
  }
  return {
    placements,
    stats: {
      height,
      floors,
      podiumWidth,
      towerBaseWidth: baseWidth,
      towerTopWidth: topWidth,
      placements: placements.length,
      cornerSegments,
      cornerLines: SIDES.length * 2,
      triangles,
      drawCalls: groups.size,
    },
  };
}

/** 配方引用的模块必须都在注册表里、变体存在；地标专用件必须放在 landmark 类别。 */
export function landmarkRecipeViolations(recipe: LandmarkRecipe, registry: KitRegistry): string[] {
  const problems: string[] = [];
  const check = (piece: LandmarkPiece, field: string, landmark: boolean): void => {
    const module = registry.modules[piece.module];
    if (!module) { problems.push(`${field}: 注册表没有 ${piece.module}`); return; }
    if (!(piece.variant in module.file)) problems.push(`${field}: ${piece.module} 没有变体 ${piece.variant}`);
    if (landmark && module.category !== 'landmark') {
      problems.push(`${field}: ${piece.module} 类别应为 landmark（实际 ${module.category ?? '未写'}）`);
    }
  };
  check(recipe.lobby, 'lobby', false);
  check(recipe.corner, 'corner', true);
  check(recipe.taper, 'taper', true);
  check(recipe.mullion, 'mullion', true);
  check({ module: recipe.crown.module, variant: recipe.crown.variant }, 'crown', true);
  if (recipe.band) check(recipe.band, 'band', false);
  recipe.tiers.forEach((tier, index) => check(tier.facade, `tiers[${index}].facade`, false));
  return problems;
}

/**
 * 从注册表反推有哪些地标配方：模块文件路径约定 `landmark/<recipeId>/...`。
 * 以后新增 lm_ 地标件并放好 `recipe.json`，不需要改这份代码就能被发现（T-090）。
 */
export function landmarkRecipeIds(registry: KitRegistry): string[] {
  const ids = new Set<string>();
  for (const module of Object.values(registry.modules)) {
    for (const file of Object.values(module.file)) {
      const match = /(?:^|\/)landmark\/([^/]+)\//.exec(file);
      if (match?.[1]) ids.add(match[1]);
    }
  }
  return [...ids].sort();
}

/** 配方对应的楼在数据里的中心；楼不在当前街区返回 null（调用方跳过该配方）。 */
export function landmarkAnchorFor(
  data: Pick<CityData, 'buildings'>,
  recipe: LandmarkRecipe,
): LandmarkAnchor | null {
  const building = data.buildings.find(item => item.id === recipe.buildingId);
  if (!building) return null;
  const ring = building.rings[0];
  if (!ring?.length) return null;
  const x = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
  const z = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  return { x, z };
}