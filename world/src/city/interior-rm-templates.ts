import type { CityInterior, CityInteriorFurniture, RmInteriorTemplate } from './data';
import type { GroundL2Data } from './ground-l2';
import type { KitPlacement } from './kit-instances';

/**
 * Batch 3（`rm_*`）22 件高频可走室内套件（写字楼 / 大礼堂 / 广式茶楼）。
 *
 * 与 `interior.ts` 刻意只做单向 type-only 依赖（不 value-import `./interior`，避免循环依赖）：
 * `interior.ts#interiorShellPlacements` 在 `room.template` 存在时调用 `planRmInteriorShell`，
 * `reading`（无 `template`）的既定 24 件壳体摆放逻辑逐字不变。
 */
export const RM_KIT_MODULES = [
  // Office (7)
  'rm_of_reception',
  'rm_of_sofa_lounge',
  'rm_of_workstation',
  'rm_of_potted_ficus',
  'rm_of_glass_partition',
  'rm_of_ceiling_baffle',
  'rm_of_floor_terrazzo',
  // Auditorium (7)
  'rm_au_podium',
  'rm_au_presidium_table',
  'rm_au_seat_row',
  'rm_au_chandelier',
  'rm_au_acoustic_panel',
  'rm_au_stage_riser',
  'rm_au_carpet_aisle',
  // Teahouse (8)
  'rm_th_round_table',
  'rm_th_chair_rosewood',
  'rm_th_dimsum_cart',
  'rm_th_screen_carved',
  'rm_th_tea_counter',
  'rm_th_lantern_pendant',
  'rm_th_floor_tile',
  'rm_th_wall_wainscot',
] as const;

export type RmKitModuleId = (typeof RM_KIT_MODULES)[number];

const RM_MODULE_TEMPLATE: Readonly<Record<RmKitModuleId, RmInteriorTemplate>> = {
  rm_of_reception: 'office',
  rm_of_sofa_lounge: 'office',
  rm_of_workstation: 'office',
  rm_of_potted_ficus: 'office',
  rm_of_glass_partition: 'office',
  rm_of_ceiling_baffle: 'office',
  rm_of_floor_terrazzo: 'office',
  rm_au_podium: 'auditorium',
  rm_au_presidium_table: 'auditorium',
  rm_au_seat_row: 'auditorium',
  rm_au_chandelier: 'auditorium',
  rm_au_acoustic_panel: 'auditorium',
  rm_au_stage_riser: 'auditorium',
  rm_au_carpet_aisle: 'auditorium',
  rm_th_round_table: 'teahouse',
  rm_th_chair_rosewood: 'teahouse',
  rm_th_dimsum_cart: 'teahouse',
  rm_th_screen_carved: 'teahouse',
  rm_th_tea_counter: 'teahouse',
  rm_th_lantern_pendant: 'teahouse',
  rm_th_floor_tile: 'teahouse',
  rm_th_wall_wainscot: 'teahouse',
};

const RM_KIT_MODULE_SET: ReadonlySet<string> = new Set(RM_KIT_MODULES);

export function isRmInteriorModule(id: string): id is RmKitModuleId {
  return RM_KIT_MODULE_SET.has(id);
}

export function templateForRmModule(id: RmKitModuleId): RmInteriorTemplate {
  return RM_MODULE_TEMPLATE[id];
}

const DEFAULT_POCKET_Y = -600;
const DEFAULT_ROOM_HEIGHT = 6.5;
const MAX_FURNITURE_ITEMS = 128;
const WALL_MARGIN = 1.2;
const SPAWN_CLEARANCE = 1.5;
/** 中轴走廊 `[centerX - 1.4, centerX + 1.4]` 必须保持净空；取 1.5m 留出安全余量。 */
const CORRIDOR_HALF_CLEARANCE = 1.5;

interface RoomBox2 {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  width: number;
  depth: number;
  centerX: number;
  centerZ: number;
}

function computeRoomBox(interior: CityInterior): RoomBox2 | null {
  const outer = interior.room.rings[0];
  if (!outer || outer.length < 3) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of outer) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const width = maxX - minX;
  const depth = maxZ - minZ;
  if (!Number.isFinite(width) || !Number.isFinite(depth) || width <= 0 || depth <= 0) return null;
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    width,
    depth,
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
  };
}

function computeRoomHeight(interior: CityInterior): number {
  const height = interior.room.height;
  return Number.isFinite(height) && height >= 2.5 ? Math.min(30, height) : DEFAULT_ROOM_HEIGHT;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function normalizeYaw(yaw: number): number {
  let angle = yaw % (Math.PI * 2);
  if (angle > Math.PI) angle -= Math.PI * 2;
  if (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}

function wingXPositions(box: RoomBox2, firstOffset: number, step: number, wallInset: number): number[] {
  const xs: number[] = [];
  const minAllowed = box.minX + wallInset;
  const maxAllowed = box.maxX - wallInset;
  for (let offset = firstOffset; ; offset += step) {
    const lx = box.centerX - offset;
    const rx = box.centerX + offset;
    const hasLeft = lx >= minAllowed;
    const hasRight = rx <= maxAllowed;
    if (!hasLeft && !hasRight) break;
    if (hasLeft) xs.push(lx);
    if (hasRight) xs.push(rx);
  }
  return xs;
}

function sampleSpan(start: number, end: number, step: number, maxCount: number): number[] {
  if (end < start || step <= 0 || maxCount <= 0) return [];
  const span = end - start;
  const rawCount = Math.floor(span / step) + 1;
  const count = Math.min(maxCount, Math.max(1, rawCount));
  if (count === 1) return [(start + end) / 2];
  const actualStep = span / (count - 1);
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(start + i * actualStep);
  return out;
}

/**
 * 根据 `interior.room.template` 确定性规划房间局部家具摆放（`<= 128` 件）。
 *
 * 硬约束：
 * - 所有件 `module` 均为 `rm_*`；
 * - 严格落在 `room.rings[0]` 包围盒内缩 `1.2m` 范围内；
 * - 距 `interior.spawn` 保持 `>= 1.5m` 净空；
 * - 中央通道 `[centerX - 1.4, centerX + 1.4]` 完全净空；
 * - 总数 `<= 128`。
 */
export function planRmInteriorFurniture(interior: CityInterior): CityInteriorFurniture[] {
  const template = interior.room.template;
  if (!template) return [];
  const box = computeRoomBox(interior);
  if (!box) return [];

  const [spawnX, spawnZ] = interior.spawn;
  const out: CityInteriorFurniture[] = [];

  const tryPush = (module: RmKitModuleId, rawX: number, rawZ: number, rawYaw: number, rawY?: number): boolean => {
    if (out.length >= MAX_FURNITURE_ITEMS) return false;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawZ) || !Number.isFinite(rawYaw)) return false;
    const x = round3(rawX);
    const z = round3(rawZ);
    const yaw = normalizeYaw(rawYaw);
    if (x < box.minX + WALL_MARGIN || x > box.maxX - WALL_MARGIN) return false;
    if (z < box.minZ + WALL_MARGIN || z > box.maxZ - WALL_MARGIN) return false;
    if (Math.abs(x - box.centerX) < CORRIDOR_HALF_CLEARANCE) return false;
    if (Math.hypot(x - spawnX, z - spawnZ) < SPAWN_CLEARANCE) return false;
    if (rawY !== undefined && (!Number.isFinite(rawY) || Math.abs(rawY) > 100)) return false;
    const item: CityInteriorFurniture = { module, x, z, yaw };
    if (rawY !== undefined && rawY !== 0) item.y = round3(rawY);
    out.push(item);
    return true;
  };

  const entranceNearMinZ = spawnZ <= box.centerZ;
  const dir = entranceNearMinZ ? 1 : -1;

  if (template === 'office') {
    const frontInset = Math.min(3.8, Math.max(2.0, box.depth * 0.16));
    const frontZ = entranceNearMinZ ? box.minZ + frontInset : box.maxZ - frontInset;
    const receptionX = Math.min(box.maxX - 1.6, box.centerX + Math.min(2.6, Math.max(1.7, box.width * 0.16)));
    const loungeX = Math.max(box.minX + 1.6, box.centerX - Math.min(2.8, Math.max(1.7, box.width * 0.16)));

    tryPush('rm_of_reception', receptionX, frontZ, -Math.PI / 2);
    tryPush('rm_of_sofa_lounge', loungeX, frontZ, Math.PI / 2);
    if (box.depth >= 16) {
      tryPush('rm_of_sofa_lounge', loungeX, frontZ + dir * 3.0, Math.PI / 2);
    }

    // 四角与过道绿植
    const plantLeftX = Math.max(box.minX + 1.5, box.centerX - box.width * 0.38);
    const plantRightX = Math.min(box.maxX - 1.5, box.centerX + box.width * 0.38);
    const plantFrontZ = entranceNearMinZ ? box.minZ + 1.8 : box.maxZ - 1.8;
    const plantBackZ = entranceNearMinZ ? box.maxZ - 1.8 : box.minZ + 1.8;
    for (const px of [plantLeftX, plantRightX]) {
      for (const pz of [plantFrontZ, plantBackZ]) {
        tryPush('rm_of_potted_ficus', px, pz, 0);
      }
    }

    // 开放工位矩阵（避开入口区与中轴走廊）
    const workXs = wingXPositions(box, 2.8, 3.2, 1.8);
    const workStartZ = entranceNearMinZ ? box.minZ + Math.max(6.2, box.depth * 0.28) : box.minZ + 2.2;
    const workEndZ = entranceNearMinZ ? box.maxZ - 2.2 : box.maxZ - Math.max(6.2, box.depth * 0.28);
    const workZs = sampleSpan(workStartZ, workEndZ, 3.4, 8);
    for (let zi = 0; zi < workZs.length; zi++) {
      const wz = workZs[zi]!;
      const facing = zi % 2 === 0 ? 0 : Math.PI;
      for (const wx of workXs) {
        if (out.length >= 64) break;
        tryPush('rm_of_workstation', wx, wz, facing);
      }
    }
    return out;
  }

  if (template === 'auditorium') {
    const stageInset = Math.min(3.8, Math.max(2.0, box.depth * 0.14));
    const stageZ = entranceNearMinZ ? box.maxZ - stageInset : box.minZ + stageInset;
    const audienceYaw = entranceNearMinZ ? 0 : Math.PI;
    const stageYaw = entranceNearMinZ ? Math.PI : 0;

    // 主席台讲台与长桌（置于舞台高台 y=0.45 上，且让出中轴通道）
    tryPush('rm_au_podium', Math.max(box.minX + 1.6, box.centerX - 2.0), stageZ - dir * 0.7, stageYaw, 0.45);
    tryPush('rm_au_presidium_table', Math.min(box.maxX - 1.8, box.centerX + 2.4), stageZ, stageYaw, 0.45);
    if (box.width >= 14) {
      tryPush('rm_au_presidium_table', Math.max(box.minX + 1.8, box.centerX - 4.4), stageZ, stageYaw, 0.45);
    }

    // 礼堂左右排椅
    const seatXs = wingXPositions(box, 3.0, 3.6, 2.0);
    const zMin = entranceNearMinZ ? box.minZ + Math.max(4.0, box.depth * 0.14) : box.minZ + Math.max(6.5, box.depth * 0.24);
    const zMax = entranceNearMinZ ? box.maxZ - Math.max(6.5, box.depth * 0.24) : box.maxZ - Math.max(4.0, box.depth * 0.14);
    const seatZs = sampleSpan(zMin, zMax, 2.4, 10);
    for (const sz of seatZs) {
      for (const sx of seatXs) {
        if (out.length >= 64) break;
        tryPush('rm_au_seat_row', sx, sz, audienceYaw);
      }
    }
    return out;
  }

  // 'teahouse'
  const counterInset = Math.min(2.8, Math.max(1.8, box.depth * 0.12));
  const counterZ = entranceNearMinZ ? box.maxZ - counterInset : box.minZ + counterInset;
  const counterYaw = entranceNearMinZ ? Math.PI : 0;
  tryPush('rm_th_tea_counter', Math.max(box.minX + 1.8, box.centerX - 3.0), counterZ, counterYaw);

  // 雕花屏风隔断（分置通道两侧）
  const screenZs = sampleSpan(box.minZ + 3.2, box.maxZ - 3.2, 6.0, 3);
  for (const sz of screenZs) {
    tryPush('rm_th_screen_carved', box.centerX - 1.9, sz, Math.PI / 2);
    tryPush('rm_th_screen_carved', box.centerX + 1.9, sz, -Math.PI / 2);
  }

  // 点心推车（2 辆停靠过道边）
  tryPush('rm_th_dimsum_cart', box.centerX - 1.8, box.centerZ - 1.4, Math.PI / 2);
  tryPush('rm_th_dimsum_cart', box.centerX + 1.8, box.centerZ + 1.6, -Math.PI / 2);

  // 圆桌 + 红木椅围合（每桌最多 4 把椅）
  const tableXs = wingXPositions(box, 3.6, 4.4, 2.3);
  const tableStartZ = entranceNearMinZ ? box.minZ + 3.6 : box.minZ + 4.4;
  const tableEndZ = entranceNearMinZ ? box.maxZ - 4.4 : box.maxZ - 3.6;
  const tableZs = sampleSpan(tableStartZ, tableEndZ, 4.4, 5);
  const chairOffsets: readonly [number, number, number][] = [
    [-1.05, 0, Math.PI / 2],
    [1.05, 0, -Math.PI / 2],
    [0, -1.05, 0],
    [0, 1.05, Math.PI],
  ];

  for (const tz of tableZs) {
    for (const tx of tableXs) {
      if (out.length >= 60) break;
      if (!tryPush('rm_th_round_table', tx, tz, 0)) continue;
      for (const [dx, dz, cyaw] of chairOffsets) {
        if (out.length >= 64) break;
        tryPush('rm_th_chair_rosewood', tx + dx, tz + dz, cyaw);
      }
    }
  }
  return out;
}

/**
 * 根据 `interior.room.template` 确定性规划室内壳体摆放（地板块 / 天花构件 / 周界隔断护墙）。
 *
 * 所有天花件（`rm_of_ceiling_baffle` / `rm_au_chandelier` / `rm_th_lantern_pendant`）
 * 严格低于净高 `roomHeight(interior)`；世界 `y = pocketY + localY`。
 */
export function planRmInteriorShell(
  interior: CityInterior,
  pocketY: number = DEFAULT_POCKET_Y,
): KitPlacement[] {
  const template = interior.room.template;
  if (!template) return [];
  const box = computeRoomBox(interior);
  if (!box) return [];
  const height = computeRoomHeight(interior);
  const [originX, originZ] = interior.portal.center;
  const out: KitPlacement[] = [];

  const push = (moduleId: RmKitModuleId, x: number, localY: number, z: number, yaw: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(localY) || !Number.isFinite(z) || !Number.isFinite(yaw)) return;
    if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) return;
    out.push({
      moduleId,
      x: round3(originX + x),
      y: round3(pocketY + localY),
      z: round3(originZ + z),
      yaw: normalizeYaw(yaw),
      hash: out.length,
      lodLevel: 0,
    });
  };

  const wallZs = sampleSpan(box.minZ + 1.8, box.maxZ - 1.8, 3.6, 10);
  const entranceNearMinZ = interior.spawn[1] <= box.centerZ;

  if (template === 'office') {
    const floorXs = sampleSpan(box.minX + 1.6, box.maxX - 1.6, 3.2, 6);
    const floorZs = sampleSpan(box.minZ + 1.6, box.maxZ - 1.6, 3.2, 6);
    for (const fx of floorXs) {
      for (const fz of floorZs) {
        push('rm_of_floor_terrazzo', fx, 0.012, fz, 0);
      }
    }

    const baffleY = Math.max(2.2, height - 0.35);
    const baffleXs = sampleSpan(box.minX + 2.4, box.maxX - 2.4, 4.2, 4);
    const baffleZs = sampleSpan(box.minZ + 2.4, box.maxZ - 2.4, 4.2, 4);
    for (const bx of baffleXs) {
      for (const bz of baffleZs) {
        push('rm_of_ceiling_baffle', bx, baffleY, bz, 0);
      }
    }

    for (const wz of wallZs) {
      push('rm_of_glass_partition', box.minX + 0.12, 0, wz, Math.PI / 2);
      push('rm_of_glass_partition', box.maxX - 0.12, 0, wz, -Math.PI / 2);
    }
    return out;
  }

  if (template === 'auditorium') {
    const stageZ = entranceNearMinZ
      ? box.maxZ - Math.min(3.0, box.depth * 0.12)
      : box.minZ + Math.min(3.0, box.depth * 0.12);
    const stageXs = sampleSpan(box.minX + 2.4, box.maxX - 2.4, 3.6, 6);
    for (const sx of stageXs) {
      push('rm_au_stage_riser', sx, 0.012, stageZ, 0);
    }

    const aisleZs = sampleSpan(box.minZ + 2.0, box.maxZ - 2.0, 3.2, 10);
    for (const az of aisleZs) {
      push('rm_au_carpet_aisle', box.centerX, 0.012, az, 0);
    }

    const chandelierY = Math.max(2.4, height - Math.min(1.4, height * 0.18));
    const chandXs = box.width >= 16
      ? [box.centerX - box.width * 0.22, box.centerX, box.centerX + box.width * 0.22]
      : [box.centerX];
    const chandZs = sampleSpan(box.minZ + 3.5, box.maxZ - 3.5, 6.0, 4);
    for (const cx of chandXs) {
      for (const cz of chandZs) {
        push('rm_au_chandelier', cx, chandelierY, cz, 0);
      }
    }

    for (const wz of wallZs) {
      push('rm_au_acoustic_panel', box.minX + 0.12, 0, wz, Math.PI / 2);
      push('rm_au_acoustic_panel', box.maxX - 0.12, 0, wz, -Math.PI / 2);
    }
    return out;
  }

  // 'teahouse'
  const tileXs = sampleSpan(box.minX + 1.6, box.maxX - 1.6, 3.2, 6);
  const tileZs = sampleSpan(box.minZ + 1.6, box.maxZ - 1.6, 3.2, 6);
  for (const tx of tileXs) {
    for (const tz of tileZs) {
      push('rm_th_floor_tile', tx, 0.012, tz, 0);
    }
  }

  const lanternY = Math.max(2.2, height - Math.max(0.9, height * 0.18));
  const lanternXs = box.width >= 12
    ? [box.centerX - box.width * 0.24, box.centerX, box.centerX + box.width * 0.24]
    : [box.centerX];
  const lanternZs = sampleSpan(box.minZ + 3.0, box.maxZ - 3.0, 5.0, 5);
  for (const lx of lanternXs) {
    for (const lz of lanternZs) {
      push('rm_th_lantern_pendant', lx, lanternY, lz, 0);
    }
  }

  for (const wz of wallZs) {
    push('rm_th_wall_wainscot', box.minX + 0.12, 0, wz, Math.PI / 2);
    push('rm_th_wall_wainscot', box.maxX - 0.12, 0, wz, -Math.PI / 2);
  }
  return out;
}

const PILOT_RM_SCENE_TEMPLATES: Readonly<Record<string, readonly RmInteriorTemplate[]>> = {
  guangzhou: ['office', 'auditorium', 'teahouse'],
  futian: ['office', 'auditorium'],
  chaozhou: ['teahouse'],
};

const PILOT_ROOM_SPECS: Readonly<Record<RmInteriorTemplate, { width: number; depth: number; height: number }>> = {
  office: { width: 18, depth: 16, height: 4.2 },
  auditorium: { width: 24, depth: 28, height: 6.5 },
  teahouse: { width: 18, depth: 16, height: 4.2 },
};

interface PilotCandidate {
  buildingId: string;
  x: number;
  z: number;
  nx: number;
  nz: number;
  priority: number;
}

/**
 * 为试点城市按 Ground L2 真实沿街建筑生成确定性的 Batch 3（`rm_*`）可走室内入口。
 * 只挑选不在 `existingBuildingIds` 内的楼，确保与已有 `of_*`/`zsml_*` 试点房间零冲突。
 */
export function pilotRmInteriorsForScene(
  scene: string,
  groundL2: GroundL2Data | null,
  existingBuildingIds?: ReadonlySet<string>,
): CityInterior[] {
  const templates = PILOT_RM_SCENE_TEMPLATES[scene];
  if (!templates?.length || !groundL2) return [];

  const byBuilding = new Map<string, PilotCandidate>();
  const addCandidate = (
    buildingId: string,
    x: number,
    z: number,
    normal: readonly [number, number],
    priority: number,
  ): void => {
    if (!buildingId || existingBuildingIds?.has(buildingId)) return;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    const len = Math.hypot(normal[0], normal[1]);
    const nx = len > 1e-4 ? normal[0] / len : 0;
    const nz = len > 1e-4 ? normal[1] / len : 1;
    const prev = byBuilding.get(buildingId);
    if (!prev || priority < prev.priority) {
      byBuilding.set(buildingId, { buildingId, x, z, nx, nz, priority });
    }
  };

  for (const board of groundL2.directoryBoards) {
    addCandidate(board.buildingId, board.x, board.z, board.normal, 0);
  }
  for (const shop of groundL2.groundShops) {
    addCandidate(shop.buildingId, shop.x, shop.z, shop.normal, 1);
  }
  for (const hn of groundL2.houseNumbers) {
    addCandidate(hn.buildingId, hn.x, hn.z, hn.normal, 2);
  }

  const candidates = [...byBuilding.values()].sort(
    (a, b) => a.priority - b.priority
      || Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z)
      || a.buildingId.localeCompare(b.buildingId),
  );
  if (!candidates.length) return [];

  const pickedCenters: Array<[number, number]> = [];
  const usedBuildings = new Set<string>();
  const out: CityInterior[] = [];

  for (const template of templates) {
    // 写字楼/礼堂优先用 directoryBoards(priority=0)，茶楼优先用 groundShops(priority=1)
    const preferPrio = template === 'teahouse' ? 1 : 0;
    const pick =
      candidates.find(c => !usedBuildings.has(c.buildingId) && c.priority === preferPrio
        && pickedCenters.every(([px, pz]) => Math.hypot(c.x - px, c.z - pz) >= 8))
      ?? candidates.find(c => !usedBuildings.has(c.buildingId)
        && pickedCenters.every(([px, pz]) => Math.hypot(c.x - px, c.z - pz) >= 8))
      ?? candidates.find(c => !usedBuildings.has(c.buildingId));
    if (!pick) break;

    usedBuildings.add(pick.buildingId);
    const cx = Number((pick.x + pick.nx * 1.1).toFixed(3));
    const cz = Number((pick.z + pick.nz * 1.1).toFixed(3));
    pickedCenters.push([cx, cz]);

    const spec = PILOT_ROOM_SPECS[template];
    const halfW = spec.width / 2;
    out.push({
      buildingId: pick.buildingId,
      portal: {
        center: [cx, cz],
        radius: 3.2,
        yaw: Number(Math.atan2(pick.nx, pick.nz).toFixed(4)),
      },
      room: {
        rings: [[[-halfW, 0], [halfW, 0], [halfW, spec.depth], [-halfW, spec.depth]]],
        height: spec.height,
        style: 'hall',
        template,
      },
      spawn: [0, 2.5],
    });
  }

  return out;
}
