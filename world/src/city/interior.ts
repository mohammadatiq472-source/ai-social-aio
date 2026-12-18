import * as THREE from 'three';
import type { CityInterior, Point2 } from './data';
import { planRmInteriorFurniture, planRmInteriorShell } from './interior-rm-templates';
import type { KitPlacement } from './kit-instances';
import { lodLevelForDistance } from './kit-registry';
import { emptyGeometry, pushBox, pushQuad, type RoofBuilder } from './mesh-builder';

/**
 * 室内（v3.2 口袋房间）的几何与坐标换算。
 *
 * **为什么是"口袋房间"**：给 12k 栋楼改地形/碰撞是不可能的；v3.2 只给极少数地标做
 * 可进入的内部，做法是把房间放在**场景下方 600m 的独立坐标系**里，进入时传送过去。
 *
 * 坐标约定（**唯一**，别在 runtime 里再算一套）：
 * - `room.rings` / `spawn` 是**房间局部**米制（原点 = 房间平面原点）；
 * - 房间的世界原点 = `[portal.center[0], INTERIOR.pocketY, portal.center[1]]`；
 * - `roomWorldPoint()` 是唯一的局部→世界换算入口。
 *
 * 光照：房间在 y=-600，城市的平行光/半球光照不进有天花的内厅（没有 GI），
 * 所以房间要自带灯（runtime 进入时加 2 盏 PointLight）+ 自发光灯带（`interiorGlowGeometry`）。
 */

export const INTERIOR = {
  /** 口袋房间所在高度（米）。 */
  pocketY: -600,
  /** 退出时回到门口法向 2m 外（Lead 定的验收口径）。 */
  exitOffset: 2,
  /**
   * 退出标记的触发半径（米）。实测 1.6 太紧：地垫贴着墙，角色胶囊到不了地垫中心。
   */
  exitRadius: 2.5,
  /** 进入触发半径的上下限。 */
  enterRadius: [1.6, 4] as const,
  /** 黑屏淡入/淡出各 300ms（合计 0.6s）。 */
  fadeMs: 300,
  /** 地板高度（房间局部 y=0）。 */
  floorY: 0,
  /** 房间净高缺省。 */
  defaultHeight: 6.5,
  /** 单间三角上限（Lead 的验收口径）。 */
  triangleBudget: 3000,
  /**
   * 室内壳体（地板/天花/幕墙 kit 件）的三角上限（2026-12-09 P1）。
   *
   * 为什么单独留一个数而不是直接塞进 {@link triangleBudget}：3,000 是房间+家具的既有验收口径
   * （`verify-zsml-wired.py` B5 按它断言），壳体是新加的一层，改旧口径会让"家具没超预算"
   * 这句话失去意义。当前取「3000 − 已用 1569 ≈ 1431」，即整间仍不超 3,000；
   * 用户若决定加大（卡点表里的「是否提到 30,000」），只改这个常量、不用重烘数据。
   */
  shellTriangleBudget: 1431,
  /** 门洞宽度（米）与高度。 */
  door: { width: 6.4, height: 3.6 },
  /** 灯带离地高度（天花下 0.35m）。 */
  stripDrop: 0.35,
} as const;

/** 房间顶点色（**sRGB 直觉值**；写进顶点色前用 `linear()` 转线性，否则 0.6 会渲染成 0.8 的白）。 */
export const INTERIOR_COLORS = {
  /** 地板：深灰石材（全场最暗，压住画面）。 */
  floor: [0.15, 0.16, 0.18] as const,
  /** 墙：浅灰石材（不是白！0.30 的 sRGB 渲染出来才是中灰）。 */
  wall: [0.30, 0.31, 0.33] as const,
  /** 踢脚线/墙裙：比墙再深一档，用来读出尺度。 */
  wallLower: [0.18, 0.19, 0.21] as const,
  /** 天花：暖灰白，但不能比墙亮太多（否则整屏"白顶"）。 */
  ceiling: [0.38, 0.39, 0.40] as const,
  /** 圆柱：浅石材，是大堂里最亮的构件。 */
  column: [0.52, 0.52, 0.51] as const,
  /** 接待台：木/深石。 */
  desk: [0.34, 0.26, 0.20] as const,
  /** 电梯门：深金属。 */
  elevator: [0.20, 0.22, 0.25] as const,
  /** 沙发：深蓝灰布面。 */
  sofa: [0.18, 0.22, 0.27] as const,
  /** 出口地垫（发光件）。 */
  exit: [0.30, 0.62, 0.90] as const,
  /** 门口门框（发光件）。 */
  portal: [0.35, 0.90, 1.00] as const,
  /** 天花灯带（发光件，最亮）。 */
  strip: [0.95, 0.95, 0.86] as const,
} as const;

function linear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/**
 * `hall` 风格（T-139 写字楼办公层、T-140 岗厦单间）用的壳体颜色：浅色地毯 + 白墙 + 亮天花。
 * 大堂（lobby）另有 {@link LOBBY_COLORS}（T-077 第二步提亮一档），这里是办公层专用。
 * 只换地板 / 墙 / 墙裙 / 天花四色，其它构件（灯带、地垫、门框）共用。
 */
export const HALL_COLORS = {
  floor: [0.42, 0.43, 0.45] as const,
  wall: [0.62, 0.63, 0.64] as const,
  wallLower: [0.40, 0.41, 0.43] as const,
  ceiling: [0.70, 0.70, 0.69] as const,
} as const;

/**
 * `lobby` 风格（平安金融中心 / COCO Park / 市民中心 18m 大屋顶大厅）的壳体颜色（T-077 第二步）。
 *
 * 为什么单开一档：`INTERIOR_COLORS` 的深石材是「压住画面、柱子最亮」的读法，在 9–12m 的中庭还行，
 * 但市民中心是 28×35×**18m**、无天光的大屋顶大厅——实测地板 33/255、墙 65/255，整屏读成黑盒子
 * （Lead 三次看图打回"暗"）。这里只把地板 / 墙 / 墙裙 / 天花各提亮一档，
 * **构件色（柱 0.52 / 前台 / 电梯 / 灯带）不动**，柱子仍是画面里最亮的构件，层次不丢。
 * `hall`（大办公层）、{@link isSmallHall}（岗厦单间）、reading/gallery 都不走这一档。
 */
export const LOBBY_COLORS = {
  floor: [0.26, 0.27, 0.29] as const,
  wall: [0.42, 0.43, 0.45] as const,
  wallLower: [0.28, 0.29, 0.31] as const,
  ceiling: [0.52, 0.52, 0.50] as const,
} as const;

/**
 * `reading` 风格（中山纪念图书馆，2026-12-09）：阅览厅不是大堂——白天要读得清书。
 *
 * 以前落到 {@link INTERIOR_COLORS}（深灰石材，为了压住 18m 中庭的画面才调暗），
 * 眼高实测整间读成黑盒子：地板近黑、墙 #333，画面里唯一亮的东西是书架
 * （`tmp/_diag_eye.png`，2026-12-09 18:5x）。这里只换地板/墙/墙裙/天花板四色，
 * 构件色（灯带/地垫/门框）共用，不改任何几何。
 */
export const READING_COLORS = {
  floor: [0.46, 0.40, 0.32] as const,
  wall: [0.74, 0.72, 0.68] as const,
  wallLower: [0.52, 0.46, 0.40] as const,
  ceiling: [0.88, 0.87, 0.84] as const,
} as const;

/**
 * 小面积 `hall`（岗厦出租屋 6×7×3）的暖色系：木地板 + 米色墙 + 柔白顶。
 * 大办公层/大堂继续用 HALL_COLORS / INTERIOR_COLORS——只给"人住的单间"换这套，
 * 否则一屋子冷灰像没装修的毛坯房（Lead 反馈"偏空/朴素"）。
 */
export const ROOM_COLORS = {
  floor: [0.40, 0.30, 0.21] as const,
  wall: [0.60, 0.57, 0.52] as const,
  wallLower: [0.42, 0.36, 0.30] as const,
  ceiling: [0.78, 0.77, 0.74] as const,
} as const;

/** Batch 3 大礼堂模板壳体配色：胡桃木/暗酒红石材地面 + 暖米石墙 + 胡桃木墙裙 + 亮暖吸音顶。 */
export const AUDITORIUM_COLORS = {
  floor: [0.24, 0.16, 0.16] as const,
  wall: [0.58, 0.54, 0.48] as const,
  wallLower: [0.30, 0.22, 0.17] as const,
  ceiling: [0.78, 0.76, 0.72] as const,
} as const;

/** Batch 3 广式茶楼模板壳体配色：陶砖花岗岩地面 + 岭南米白灰墙 + 红木墙裙 + 暖色顶。 */
export const TEAHOUSE_COLORS = {
  floor: [0.34, 0.24, 0.19] as const,
  wall: [0.72, 0.67, 0.58] as const,
  wallLower: [0.28, 0.18, 0.13] as const,
  ceiling: [0.84, 0.80, 0.72] as const,
} as const;

/** 小房间细部色（踢脚/门套/画框/地毯/阴角/吸顶灯）。只服务于 {@link isSmallHall} 的房间。 */
const ROOM_DETAIL = {
  /** 踢脚线 / 门套 / 阴角柱：深胡桃木，用深色把墙角"读"出来。 */
  trim: [0.22, 0.15, 0.10] as const,
  /** 画框：更深的木色。 */
  frame: [0.15, 0.11, 0.08] as const,
  /** 画芯两种：灰绿 / 暖橙，给白墙一点生气。 */
  canvasA: [0.55, 0.62, 0.55] as const,
  canvasB: [0.72, 0.55, 0.42] as const,
  /** 地毯：暗梅色，铺在中央把地面尺度定住。 */
  rug: [0.33, 0.26, 0.29] as const,
  rugBorder: [0.24, 0.18, 0.21] as const,
  /** 顶角线：比顶面略深，压住天花边。 */
  cornice: [0.72, 0.71, 0.68] as const,
  /** 壁灯灯罩：暖白（发光件）。 */
  sconce: [1.0, 0.93, 0.78] as const,
} as const;

/**
 * 是否给这个房间做「小单间细部」（踢脚/门套/画/地毯/吸顶灯）。
 * 门槛：`hall` 风格 + 最大边 ≤14m + 净高 ≤4.5m。岗厦 6×7×3 命中；T-139 大办公层、
 * 春笋/市民中心大堂都不命中，保持原壳，避免动到大场景观感。
 */
export function isSmallHall(interior: CityInterior): boolean {
  if (interior.room.style !== 'hall') return false;
  const box = roomBox(interior);
  return Math.max(box.width, box.depth) <= 14 && roomHeight(interior) <= 4.5;
}

function shellColors(interior: CityInterior): { floor: readonly [number, number, number]; wall: readonly [number, number, number];
  wallLower: readonly [number, number, number]; ceiling: readonly [number, number, number] } {
  if (interior.room.template === 'auditorium') return AUDITORIUM_COLORS;
  if (interior.room.template === 'teahouse') return TEAHOUSE_COLORS;
  if (isSmallHall(interior)) return ROOM_COLORS;
  if (interior.room.style === 'reading') return READING_COLORS;
  if (interior.room.style === 'hall') return HALL_COLORS;
  if (interior.room.style === 'lobby') return LOBBY_COLORS;
  return INTERIOR_COLORS;
}

function colorOf(rgb: readonly [number, number, number]): [number, number, number] {
  return [linear(rgb[0]), linear(rgb[1]), linear(rgb[2])];
}

/**
 * 室内家具的 kit 模块 id 前缀（2026-12-09 W-004/W-005）。
 *
 * **为什么需要这个函数**：`of_`（腾讯滨海办公层，T-139）和 `zsml_*`（中山纪念图书馆，W-004）
 * 都是"室内家具"——类别记 `ground`、GLB 放 `interior/` 目录、由 `interior.furniture[]` 实例化。
 * 但过滤逻辑散在 `runtime.ts` 4 处 + `data.ts` 正则 + `build_city.py` 校验，
 * 各写一遍必然漂移（漏一处就是"资产不下载"或"整场景拒载"）。
 *
 * 新增一类室内家具时**只改这里**，然后 grep 这个函数名把调用点补齐。
 */
export const INTERIOR_FURNITURE_PREFIXES = ['of_', 'zsml_', 'rm_'] as const;

/** `id` 是否室内家具模块（`of_*` / `zsml_*` / `rm_*`）。 */
export function isInteriorFurniture(id: string): boolean {
  return INTERIOR_FURNITURE_PREFIXES.some(prefix => id.startsWith(prefix));
}

/**
 * 房间家具（T-139）：`interior.furniture[]`（房间局部）→ 世界摆放表。
 * 房间局部与世界 x/z 同向（roomWorldPoint 只平移不旋转），所以 yaw 原样透传；锚点在 GLB 底面中心。
 *
 * **y 透传（2026-12-09 W-005）**：`item.y` 缺省 = 地板，但**通高书架的书要落在 6 层层板上**
 * （zsml_stack_tall 的层板顶面 y = 0.13/0.5783/1.0267/1.475/1.9233/2.3717）。
 * 不给 y 的话所有书都堆在书架脚下，视觉上等于没做。
 */
export function interiorFurniturePlacements(
  interior: CityInterior,
  viewer?: readonly [number, number, number],
): KitPlacement[] {
  const items = (interior.furniture && interior.furniture.length > 0)
    ? interior.furniture
    : interior.room.template
      ? planRmInteriorFurniture(interior)
      : [];
  return items.map((item, index) => {
    const [x, y, z] = roomWorldPoint(interior, [item.x, item.z], item.y ?? INTERIOR.floorY);
    // LOD（2026-12-09）：给了观察点就算距离档，没给就按最近档（最高模）。
    // 只在 LOD 模块上生效（`module.lod` 存在）；程序化件忽略这个字段。
    const lodLevel = viewer
      ? lodLevelForDistance(Math.hypot(x - viewer[0], y - viewer[1], z - viewer[2]))
      : 0;
    return { moduleId: item.module, x, y, z, yaw: item.yaw, hash: index, lodLevel };
  });
}

/** 房间局部坐标 → 世界坐标（唯一入口）。 */
export function roomWorldPoint(interior: CityInterior, point: readonly [number, number], y: number = INTERIOR.floorY): [number, number, number] {
  return [interior.portal.center[0] + point[0], INTERIOR.pocketY + y, interior.portal.center[1] + point[1]];
}

/**
 * 阅读区壳体三件的 kit 模块 id（规格 §三 第 5/6/10 件：木地板 / 平顶筒灯 / 落地幕墙）。
 *
 * 为什么单独一组而不是混进 `furniture[]`：
 * - 家具数组有 128 件上限（data.ts），壳体要按面积铺，件数完全不是一个量级；
 * - 家具有 y 语义（书落在层板上），壳体是贴面/贴顶，校验规则不同；
 * - 现有验收脚本逐条硬编码了 62 件家具表，混进去会把"家具没变"这句话搞糊。
 */
export const INTERIOR_SHELL_MODULES = {
  floor: 'zsml_floor_wood',
  ceiling: 'zsml_ceiling_spot',
  curtain: 'zsml_curtain_wall',
} as const;

/**
 * 阅读区壳体（地板/天花/幕墙）的**确定性**摆放表（2026-12-09 P1）。
 *
 * 为什么不写进 `zhongshan.json` 再重烘：壳体完全由房间尺寸推导（零随机、零 OSM 依赖），
 * 放运行时算等于把「改一个常量」和「15 分钟重烘」解耦；数据里只留家具。
 * 房间不是矩形也只是按包围盒铺，越界的件落在墙外/房间外，不可见但不崩。
 *
 * 数量按 {@link INTERIOR.shellTriangleBudget} 卡（单元测试用 registry 实测三角数复核），
 * 当前分配：幕墙 6 片 ×108 + 木地板 8 片 ×52 + 筒灯 10 个 ×34 = 1,404 ≤ 1,431。
 */
export function interiorShellPlacements(interior: CityInterior): KitPlacement[] {
  if (interior.room.template) return planRmInteriorShell(interior, INTERIOR.pocketY);
  if (interior.room.style !== 'reading') return [];
  const loops = interior.room.rings;
  if (!loops.length || (loops[0] ?? []).length < 3) return [];
  const box = roomBox(interior);
  const height = roomHeight(interior);
  const out: KitPlacement[] = [];
  const push = (moduleId: string, x: number, y: number, z: number, yaw: number): void => {
    const [wx, wy, wz] = roomWorldPoint(interior, [x, z], y);
    out.push({ moduleId, x: wx, y: wy, z: wz, yaw, hash: out.length, lodLevel: 0 });
  };

  // 幕墙：西墙内侧沿 Z 铺 6 片（原生 3.06m 宽，合计 18.36m）。
  // 离墙 0.08m：幕墙薄轴是 Z（±0.05），贴 0 会与墙面 z-fighting。
  for (let i = 0; i < 6; i++) {
    push(INTERIOR_SHELL_MODULES.curtain, box.minX + 0.08, 0,
      box.minZ + 6 + 1.53 + i * 3.06, Math.PI / 2);
  }
  // 木地板：书架正前方 4×2 片（7.2×2.4m），抬 12mm 压在地板上方防 z-fighting。
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 2; j++) {
      push(INTERIOR_SHELL_MODULES.floor, box.minX + 17.3 + i * 1.8, 0.012,
        box.minZ + 6.6 + j * 1.2, 0);
    }
  }
  // 筒灯：木地板正上方 5×2 网格，顶面贴天花（件高 0.06）。
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 2; j++) {
      push(INTERIOR_SHELL_MODULES.ceiling, box.minX + 16.3 + i * 2.5, height - 0.06,
        box.minZ + 7.25 + j * 2.5, 0);
    }
  }
  return out;
}

/** 退出落点：门口法向再往外 2m（世界米制，y 取城市地面 0.12）。 */
export function portalExitPoint(interior: CityInterior): [number, number, number] {
  const yaw = interior.portal.yaw ?? 0;
  return [
    interior.portal.center[0] + Math.cos(yaw) * INTERIOR.exitOffset,
    0.12,
    interior.portal.center[1] + Math.sin(yaw) * INTERIOR.exitOffset,
  ];
}

/** 进入触发半径（数据给了 `portal.radius` 就用，夹在 [1.6, 4]）。 */
export function enterRadius(interior: CityInterior): number {
  const raw = interior.portal.radius;
  if (!Number.isFinite(raw) || raw <= 0) return INTERIOR.enterRadius[0];
  return Math.min(INTERIOR.enterRadius[1], Math.max(INTERIOR.enterRadius[0], raw));
}

/** 房间净高（数据缺省时用 6.5m）。 */
export function roomHeight(interior: CityInterior): number {
  const height = interior.room.height;
  return Number.isFinite(height) && height >= 2.5 ? Math.min(30, height) : INTERIOR.defaultHeight;
}

/* ───────────────────────── 房间平面工具 ───────────────────────── */

interface Box2 { minX: number; maxX: number; minZ: number; maxZ: number; width: number; depth: number }

function roomBox(interior: CityInterior): Box2 {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of interior.room.rings[0] ?? []) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ, width: maxX - minX, depth: maxZ - minZ };
}

/**
 * 出口地垫：从出生点朝"房间中心的反方向"（靠门那侧）挪 2.2–3.2m。
 *
 * 不能放在出生点上：一进来就踩在出口上，下一帧立刻被送出去（"进不去的门"）。
 */
export function exitPadPoint(interior: CityInterior): [number, number] {
  const box = roomBox(interior);
  const centerX = (box.minX + box.maxX) / 2, centerZ = (box.minZ + box.maxZ) / 2;
  const dx = interior.spawn[0] - centerX, dz = interior.spawn[1] - centerZ;
  const length = Math.hypot(dx, dz);
  const yaw = interior.portal.yaw ?? 0;
  const ux = length > 0.5 ? dx / length : -Math.cos(yaw);
  const uz = length > 0.5 ? dz / length : -Math.sin(yaw);
  const step = Math.min(3.2, Math.max(2.2, Math.min(box.width, box.depth) * 0.12));
  const x = Math.min(box.maxX - 1.5, Math.max(box.minX + 1.5, interior.spawn[0] + ux * step));
  const z = Math.min(box.maxZ - 1.5, Math.max(box.minZ + 1.5, interior.spawn[1] + uz * step));
  return [x, z];
}

/**
 * 进入后角色实际落点（房间局部）＝数据 spawn 再往大堂里走 8m。
 *
 * **为什么不能直接用数据 spawn**：春笋的 spawn 就在门口（67×67 的房间，spawn z=63，离墙 4m），
 * 第三人称相机吊臂在背后 2.6–6m，会顶在门洞/墙里——实测进去看到的是一块糊住的面。
 * 往里收 8m 后：相机在门洞内侧、视线正对大堂（柱/前台/电梯厅都在画面里），
 * 出口地垫仍然在门口侧（踩回去就出去），语义不变。
 */
export function roomSpawnPoint(interior: CityInterior): [number, number] {
  const box = roomBox(interior);
  const centerX = (box.minX + box.maxX) / 2, centerZ = (box.minZ + box.maxZ) / 2;
  const dx = centerX - interior.spawn[0], dz = centerZ - interior.spawn[1];
  const length = Math.hypot(dx, dz);
  const step = Math.min(8, length);
  const ux = length > 0.5 ? dx / length : 0;
  const uz = length > 0.5 ? dz / length : 0;
  const margin = 4;
  return [
    Math.min(box.maxX - margin, Math.max(box.minX + margin, interior.spawn[0] + ux * step)),
    Math.min(box.maxZ - margin, Math.max(box.minZ + margin, interior.spawn[1] + uz * step)),
  ];
}

/** 门洞所在的那条墙边（离出口地垫最近的一条轮廓边）。 */
export function doorEdge(interior: CityInterior): number {
  const loop = interior.room.rings[0];
  if (!loop || loop.length < 3) return -1;
  const pad = exitPadPoint(interior);
  let best = -1, bestDistance = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz) || 1;
    // 点到线段距离（门洞要开在离地垫最近的墙上）。
    const t = Math.max(0, Math.min(1, ((pad[0] - a[0]) * dx + (pad[1] - a[1]) * dz) / (length * length)));
    const px = a[0] + dx * t, pz = a[1] + dz * t;
    const distance = Math.hypot(pad[0] - px, pad[1] - pz);
    if (distance < bestDistance) { bestDistance = distance; best = i; }
    void mx; void mz;
  }
  return best;
}

/* ───────────────────────── 几何 ───────────────────────── */

function builder(): RoofBuilder {
  return { positions: [], normals: [], colors: [] };
}

function quad(out: RoofBuilder, p0: [number, number, number], p1: [number, number, number],
  p2: [number, number, number], p3: [number, number, number],
  nx: number, ny: number, nz: number, color: readonly [number, number, number]): void {
  pushQuad(out, p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2], p3[0], p3[1], p3[2], nx, ny, nz, color);
}

function triangle(out: RoofBuilder, p0: [number, number, number], p1: [number, number, number],
  p2: [number, number, number], nx: number, ny: number, nz: number, color: readonly [number, number, number]): void {
  out.positions.push(...p0, ...p1, ...p2);
  for (let i = 0; i < 3; i++) out.normals.push(nx, ny, nz);
  // 颜色按字节存（0–255），与 `mesh-builder` 的 pushTriangle/pushQuad 同约定：
  // 这里若直接 push 0–1 的 float，同一条几何里就会混两种编码（房间曾经因此整屏纯白）。
  const r = Math.round(color[0]! * 255), g = Math.round(color[1]! * 255), b = Math.round(color[2]! * 255);
  for (let i = 0; i < 3; i++) out.colors.push(r, g, b);
}

/**
 * 在**某条墙的内侧面**贴一个矩形（门套/画框/踢脚/壁灯都用它）。
 *
 * 参数是墙的局部基：`o` 墙起点、`u` 沿墙单位向量、`n` 朝房间内的法向；
 * `s0..s1` 是沿墙的里程，`y0..y1` 是高度，`off` 是离墙面往房间内的偏移（避免 z-fighting）。
 * 用显式四角而不是 pushBox：墙不一定是轴对齐的，pushBox 拼出来的斜墙套会歪。
 */
function wallRect(out: RoofBuilder, ox: number, oz: number, ux: number, uz: number,
  nx: number, nz: number, s0: number, s1: number, y0: number, y1: number,
  off: number, color: readonly [number, number, number]): void {
  const x0 = ox + ux * s0 + nx * off, z0 = oz + uz * s0 + nz * off;
  const x1 = ox + ux * s1 + nx * off, z1 = oz + uz * s1 + nz * off;
  quad(out, [x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], nx, 0, nz, color);
}

/** 墙边局部基：起点、单位沿向、朝内法向、长度。门洞与细部共用同一套算法，才不会错位。 */
interface EdgeBasis { ox: number; oz: number; ux: number; uz: number; nx: number; nz: number; length: number }

function edgeBasis(a: readonly [number, number], b: readonly [number, number], loopArea: number): EdgeBasis | null {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (length < 1e-6) return null;
  const ux = dx / length, uz = dz / length;
  const sign = loopArea > 0 ? -1 : 1;
  return { ox: a[0], oz: a[1], ux, uz, nx: sign * uz, nz: -sign * ux, length };
}

function signedArea(loop: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < loop.length; i++) {
    const [x0, z0] = loop[i]!;
    const [x1, z1] = loop[(i + 1) % loop.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return area / 2;
}

/** 平顶/平底（地板与天花）。 */
function flatCap(out: RoofBuilder, loops: readonly Point2[][], y: number, up: boolean, color: readonly [number, number, number]): void {
  const contour = loops[0];
  if (!contour || contour.length < 3) return;
  const outer = contour.map(([x, z]) => new THREE.Vector2(x, -z));
  const holes = loops.slice(1).map(loop => loop.map(([x, z]) => new THREE.Vector2(x, -z)));
  let faces: number[][] = [];
  try {
    faces = THREE.ShapeUtils.triangulateShape(outer, holes);
  } catch {
    faces = [];
  }
  const all = [...outer, ...holes.flat()];
  const ny = up ? 1 : -1;
  for (const face of faces) {
    if (face.length !== 3) continue;
    const [i0, i1, i2] = face as [number, number, number];
    const p0 = all[i0], p1 = all[i1], p2 = all[i2];
    if (!p0 || !p1 || !p2) continue;
    triangle(out, [p0.x, y, -p0.y], [p1.x, y, -p1.y], [p2.x, y, -p2.y], 0, ny, 0, color);
  }
}

/** 8 边棱柱（大堂的圆柱：比 box 多 8 个三角，但一眼是"柱子"不是"方块"）。 */
function pushCylinder(out: RoofBuilder, cx: number, cz: number, radius: number, height: number,
  sides: number, color: readonly [number, number, number]): void {
  const step = (Math.PI * 2) / sides;
  for (let i = 0; i < sides; i++) {
    const a0 = i * step, a1 = (i + 1) * step;
    const x0 = cx + Math.cos(a0) * radius, z0 = cz + Math.sin(a0) * radius;
    const x1 = cx + Math.cos(a1) * radius, z1 = cz + Math.sin(a1) * radius;
    const nx = Math.cos((a0 + a1) / 2), nz = Math.sin((a0 + a1) / 2);
    // 侧面（朝外）
    quad(out, [x0, 0, z0], [x1, 0, z1], [x1, height, z1], [x0, height, z0], nx, 0, nz, color);
    // 顶面扇形
    triangle(out, [cx, height, cz], [x0, height, z0], [x1, height, z1], 0, 1, 0, color);
  }
}

/**
 * 小单间细部（只对 {@link isSmallHall} 房间）：踢脚线 / 腰线 / 顶角线 / 阴角柱 /
 * 墙面挂画 / 门套。
 *
 * **只做装饰叠加，不改壳体轮廓与碰撞**：这些都是贴着墙 2–5cm 的薄片，仍会被
 * `bakeTrimesh` 烘进房间碰撞体，但薄片不改变房间轮廓，取地/碰撞行为不变。
 *
 * 为什么要做：岗厦 6×7×3 单间交付时是一层灰面（相机修好后能看见了，但仍是空壳）。
 * Basic 材质没有光照明暗，可读性只能靠色阶与边线——深色踢脚/腰线/顶角线/阴角柱
 * 把墙角"读"出来，挂画与地毯给白墙一点尺度参照，门套让单扇门一眼可辨。
 */
function decorateSmallHall(out: RoofBuilder, interior: CityInterior, height: number, doorEdgeIndex: number): void {
  const loop = interior.room.rings[0];
  if (!loop || loop.length < 3) return;
  const loopArea = signedArea(loop);
  const trim = colorOf(ROOM_DETAIL.trim);
  const cornice = colorOf(ROOM_DETAIL.cornice);
  const skirt = Math.min(1.2, height * 0.18);

  // 找出「有窗的那条墙」，挂画避开它（否则画和窗叠在一起）。
  const windowEdges = new Set<number>();
  for (const item of interior.furniture ?? []) {
    if (!/window/i.test(item.module)) continue;
    let best = -1, bestDist = Infinity;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((item.x - a[0]) * dx + (item.z - a[1]) * dz) / len2));
      const px = a[0] + dx * t, pz = a[1] + dz * t;
      const d = Math.hypot(item.x - px, item.z - pz);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    if (best >= 0) windowEdges.add(best);
  }

  // 沿每条墙：踢脚(0–0.12) / 腰线(skirt) / 顶角线(顶部)；门洞那条墙只补顶角线（门套单独画）。
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
    const basis = edgeBasis(a, b, loopArea);
    if (!basis) continue;
    const { ox, oz, ux, uz, nx, nz, length } = basis;
    const off = 0.02;
    wallRect(out, ox, oz, ux, uz, nx, nz, 0, length, height - 0.09, height, off, cornice); // 顶角线（所有墙都有）
    if (i === doorEdgeIndex) continue;
    wallRect(out, ox, oz, ux, uz, nx, nz, 0, length, 0, 0.12, off, trim);               // 踢脚线
    wallRect(out, ox, oz, ux, uz, nx, nz, 0, length, skirt - 0.04, skirt + 0.02, off, trim); // 腰线
  }

  // 阴角柱：每个转角竖一根深色细柱，把"房间是方的"读出来。
  for (let i = 0; i < loop.length; i++) {
    const v = loop[i]!;
    const prev = loop[(i - 1 + loop.length) % loop.length]!;
    const next = loop[(i + 1) % loop.length]!;
    const b1 = edgeBasis(prev, v, loopArea);
    const b2 = edgeBasis(v, next, loopArea);
    if (!b1 || !b2) continue;
    const dx = b1.nx + b2.nx, dz = b1.nz + b2.nz;
    const dl = Math.hypot(dx, dz) || 1;
    pushBox(out, v[0] + (dx / dl) * 0.1, height / 2, v[1] + (dz / dl) * 0.1, 0.14, height, 0.14, trim);
  }

  // 墙面挂画：没有门、没有窗的墙各挂 1–2 幅（长墙 2 幅）。
  let accent = 0;
  for (let i = 0; i < loop.length; i++) {
    if (i === doorEdgeIndex || windowEdges.has(i)) continue;
    const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
    const basis = edgeBasis(a, b, loopArea);
    if (!basis || basis.length < 2.4) continue;
    const { ox, oz, ux, uz, nx, nz, length } = basis;
    const count = length >= 5 ? 2 : 1;
    for (let k = 0; k < count; k++) {
      const center = length * (count === 1 ? 0.5 : (k === 0 ? 0.3 : 0.7));
      const canvas = accent % 2 === 0 ? ROOM_DETAIL.canvasA : ROOM_DETAIL.canvasB;
      const w = 0.9, h = 0.66;
      wallRect(out, ox, oz, ux, uz, nx, nz, center - w / 2, center + w / 2, 1.28, 1.28 + h, 0.03, colorOf(ROOM_DETAIL.frame));
      wallRect(out, ox, oz, ux, uz, nx, nz, center - w / 2 + 0.07, center + w / 2 - 0.07, 1.35, 1.28 + h - 0.07, 0.05, colorOf(canvas));
      accent += 1;
    }
  }

  // 门套：门洞左右两根立套 + 上横套（深色木），进门一眼看到"这是门"。
  if (doorEdgeIndex >= 0) {
    const a = loop[doorEdgeIndex]!, b = loop[(doorEdgeIndex + 1) % loop.length]!;
    const basis = edgeBasis(a, b, loopArea);
    if (basis) {
      const { ox, oz, ux, uz, nx, nz, length } = basis;
      const doorWidth = Math.min(1.5, Math.max(1.0, length * 0.22));
      const half = Math.max(0.5, doorWidth / 2);
      const mid = length / 2;
      const doorTop = Math.min(2.2, height - 0.4);
      const jamb = 0.12, off = 0.03;
      const frame = colorOf(ROOM_DETAIL.frame);
      wallRect(out, ox, oz, ux, uz, nx, nz, mid - half - jamb, mid - half, 0, doorTop + jamb, off, frame);
      wallRect(out, ox, oz, ux, uz, nx, nz, mid + half, mid + half + jamb, 0, doorTop + jamb, off, frame);
      wallRect(out, ox, oz, ux, uz, nx, nz, mid - half - jamb, mid + half + jamb, doorTop, doorTop + jamb, off, frame);
    }
  }
}

/**
 * 房间几何（`city-interior-room`）：地板 + 天花 + 墙（带门洞）+ 大堂家具。
 *
 * 三角预算（≤3000/间）：真实数据 67×67m 大堂实测 ~900–1400（6 根圆柱 144、
 * 前台 12、电梯厅 3 樘门 36、两排沙发 96、墙与地板/天花 ~300）。
 *
 * `style`：`lobby` 有家具；`hall` / `reading` / `gallery` 先只做壳（TODO 家具）。
 *
 * **天花不在这一份几何里**（在 `interiorGlowGeometry`）：这份几何会被 runtime
 * `bakeTrimesh` 烘成房间碰撞体，而第三人称相机的室内取地用射线
 * （`main.ts` `camera.groundHeight`：从胶囊中心 +2.5m 往下打 60m）——
 * 房间净高 <~3.4m 时起点会**高过天花**，射线先打到天花顶面，`groundHeight` 就返回天花高度，
 * `clampToGround` 把镜头夹到屋顶上方，实机看到的就是"一块灰面 + 远处城市"
 * （岗厦 6×7×3 单间实测相机 y=-596.65 = 天花 -597 + 0.35 余量，正好卡在屋顶上）。
 * 把天花挪到不参与碰撞的装饰几何后，取地射线穿过去落到地板，镜头回到房间里。
 * 天花对碰撞没有作用（玩家在房内，跳不到 3m 高），但少了一整块"头顶地面"。
 */
export function interiorRoomGeometry(interior: CityInterior): THREE.BufferGeometry {
  const out = builder();
  const height = roomHeight(interior);
  const loops = interior.room.rings;
  if (!loops.length) return emptyGeometry();
  const box = roomBox(interior);
  const area = signedArea(loops[0]!);
  const edge = doorEdge(interior);
  const pad = exitPadPoint(interior);
  const door = INTERIOR.door;
  const shell = shellColors(interior);
  const smallRoom = isSmallHall(interior);

  // 地板（大堂 lobby：{@link LOBBY_COLORS} 提亮一档 / 办公 hall：浅色地毯 {@link HALL_COLORS}）。
  // 天花**不在这里**：见函数头注释（挪到不参与碰撞的 `interiorGlowGeometry`，否则相机取地射线打到天花顶）。
  flatCap(out, loops, 0, true, colorOf(shell.floor));

  // 地毯（小单间）：中央一块深色地毯 + 深色包边，给地面一个尺度参照（否则木地板一片平）。
  if (smallRoom) {
    const inset = 1.3, bw = 0.18;
    const x0 = box.minX + inset, x1 = box.maxX - inset;
    const z0 = box.minZ + inset, z1 = box.maxZ - inset;
    if (x1 - x0 > 1 && z1 - z0 > 1) {
      quad(out, [x0, 0.02, z0], [x1, 0.02, z0], [x1, 0.02, z1], [x0, 0.02, z1], 0, 1, 0, colorOf(ROOM_DETAIL.rug));
      const border = colorOf(ROOM_DETAIL.rugBorder);
      quad(out, [x0, 0.03, z0], [x1, 0.03, z0], [x1, 0.03, z0 + bw], [x0, 0.03, z0 + bw], 0, 1, 0, border);
      quad(out, [x0, 0.03, z1 - bw], [x1, 0.03, z1 - bw], [x1, 0.03, z1], [x0, 0.03, z1], 0, 1, 0, border);
      quad(out, [x0, 0.03, z0 + bw], [x0 + bw, 0.03, z0 + bw], [x0 + bw, 0.03, z1 - bw], [x0, 0.03, z1 - bw], 0, 1, 0, border);
      quad(out, [x1 - bw, 0.03, z0 + bw], [x1, 0.03, z0 + bw], [x1, 0.03, z1 - bw], [x1 - bw, 0.03, z1 - bw], 0, 1, 0, border);
    }
  }

  // 墙：下半 1/2 用深一档（踢脚线/墙裙），上半浅灰；门洞所在的边挖开一段。
  const skirt = Math.min(1.2, height * 0.18);
  for (const loop of loops) {
    const loopArea = signedArea(loop);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!, b = loop[(i + 1) % loop.length]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz);
      if (length < 0.1) continue;
      const sign = loopArea > 0 ? -1 : 1;
      const nx = sign * dz / length, nz = -sign * dx / length;
      const isDoor = i === edge && loop === loops[0];
      if (!isDoor) {
        quad(out, [a[0], 0, a[1]], [b[0], 0, b[1]], [b[0], skirt, b[1]], [a[0], skirt, a[1]], nx, 0, nz, colorOf(shell.wallLower));
        quad(out, [a[0], skirt, a[1]], [b[0], skirt, b[1]], [b[0], height, b[1]], [a[0], height, a[1]], nx, 0, nz, colorOf(shell.wall));
        continue;
      }
      // 门洞：沿边居中，左右留墙垛；门洞上方补一段墙。
      const ux = dx / length, uz = dz / length;
      // 小单间（岗厦 6×7×3）按房间尺度收门：6.4m 的门洞放在 7m 墙上等于整面墙都开着，
      // 出租屋应该是 ~1.2–1.5m 的单扇门。大堂才用满宽门洞。
      const doorWidth = smallRoom
        ? Math.min(1.5, Math.max(1.0, length * 0.22))
        : Math.min(door.width, length - 2);
      const half = Math.max(0.5, doorWidth / 2);
      const midX = (a[0] + b[0]) / 2, midZ = (a[1] + b[1]) / 2;
      const p0: [number, number] = [midX - ux * half, midZ - uz * half];
      const p1: [number, number] = [midX + ux * half, midZ + uz * half];
      const doorTop = smallRoom ? Math.min(2.2, height - 0.4) : Math.min(door.height, height - 0.4);
      // 左/右墙垛（全高，带墙裙）
      for (const [from, to] of [[[a[0], a[1]], p0], [[p1[0], p1[1]], [b[0], b[1]]]] as const) {
        quad(out, [from[0], 0, from[1]], [to[0], 0, to[1]], [to[0], skirt, to[1]], [from[0], skirt, from[1]], nx, 0, nz, colorOf(shell.wallLower));
        quad(out, [from[0], skirt, from[1]], [to[0], skirt, to[1]], [to[0], height, to[1]], [from[0], height, from[1]], nx, 0, nz, colorOf(shell.wall));
      }
      // 门洞上方（doorTop → height）
      quad(out, [p0[0], doorTop, p0[1]], [p1[0], doorTop, p1[1]], [p1[0], height, p1[1]], [p0[0], height, p0[1]], nx, 0, nz, colorOf(shell.wall));
      // 门洞侧壁（厚度 0.5m，朝门内）
      const depth = 0.5;
      const inX = -nx * depth, inZ = -nz * depth;
      quad(out, [p0[0], 0, p0[1]], [p0[0] + inX, 0, p0[1] + inZ], [p0[0] + inX, doorTop, p0[1] + inZ], [p0[0], doorTop, p0[1]], ux, 0, uz, colorOf(shell.wallLower));
      quad(out, [p1[0] + inX, 0, p1[1] + inZ], [p1[0], 0, p1[1]], [p1[0], doorTop, p1[1]], [p1[0] + inX, doorTop, p1[1] + inZ], -ux, 0, -uz, colorOf(shell.wallLower));
    }
  }

  if (smallRoom) decorateSmallHall(out, interior, height, edge);

  if (interior.room.style === 'lobby') {
    const [sx, sz] = interior.spawn;
    // 圆柱：2×3 或 2×2 网格，避开出生点与出口地垫 4m。
    const columns: [number, number][] = [];
    const inset = 8;
    const countX = box.width >= 40 ? 3 : 2, countZ = box.depth >= 40 ? 3 : 2;
    for (let ix = 0; ix < countX; ix++) {
      for (let iz = 0; iz < countZ; iz++) {
        const x = box.minX + inset + (box.width - inset * 2) * (countX > 1 ? ix / (countX - 1) : 0.5);
        const z = box.minZ + inset + (box.depth - inset * 2) * (countZ > 1 ? iz / (countZ - 1) : 0.5);
        if (Math.hypot(x - sx, z - sz) < 4) continue;
        if (Math.hypot(x - pad[0], z - pad[1]) < 4) continue;
        columns.push([x, z]);
      }
    }
    for (const [x, z] of columns.slice(0, 8)) pushCylinder(out, x, z, 0.85, height, 8, colorOf(INTERIOR_COLORS.column));

    // 接待长台：6×1.1×1.2m，放在房间中心与门洞之间偏一侧。
    const cx = (box.minX + box.maxX) / 2, cz = (box.minZ + box.maxZ) / 2;
    const deskX = cx + box.width * 0.16, deskZ = cz - box.depth * 0.12;
    pushBox(out, deskX, 0.55, deskZ, 6, 1.1, 1.2, colorOf(INTERIOR_COLORS.desk));

    // 电梯厅：3 樘门贴在与门洞相对的墙上（门洞在 edge，对面就是 edge + n/2 那条边）。
    const loop = loops[0]!;
    const opposite = loop.length > 2 ? (edge + Math.floor(loop.length / 2)) % loop.length : -1;
    if (opposite >= 0) {
      const a = loop[opposite]!, b = loop[(opposite + 1) % loop.length]!;
      const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
      const ex = b[0] - a[0], ez = b[1] - a[1];
      const length = Math.hypot(ex, ez) || 1;
      const ux = ex / length, uz = ez / length;
      const insetX = -ux * 0.4, insetZ = -uz * 0.4;
      const doorH = Math.min(3.2, height - 1);
      for (let i = 0; i < 3; i++) {
        const offset = (i - 1) * 3.2;
        const x = mx + ux * offset + insetX, z = mz + uz * offset + insetZ;
        // 门体沿墙方向 2.2m、法向 0.25m；3 樘之间留 1m 墙垛（视觉上"三台电梯"）。
        const nx = -uz, nz = ux;
        pushBox(out, x, doorH / 2, z, Math.abs(ux) * 2.2 + Math.abs(nx) * 0.25, doorH, Math.abs(uz) * 2.2 + Math.abs(nz) * 0.25, colorOf(INTERIOR_COLORS.elevator));
      }
    }

    // 两排等候沙发（6m 长、0.9m 深、0.45m 坐高 + 0.5m 靠背）。
    for (const side of [-1, 1]) {
      const z = cz + side * box.depth * 0.26;
      pushBox(out, cx - box.width * 0.1, 0.225, z, 6, 0.45, 0.9, colorOf(INTERIOR_COLORS.sofa));
      pushBox(out, cx - box.width * 0.1, 0.62, z + side * 0.42, 6, 0.5, 0.18, colorOf(INTERIOR_COLORS.sofa));
    }
  }
  void area;

  if (!out.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(out.normals, 3));
  // 0–255 字节 + normalized：与 `mesh-builder#builderGeometry` 同一约定。
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(out.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 房间里的**自发光 + 不参与碰撞的装饰壳体**（`city-interior-glow`）：天花 + 天花灯带 +
 * 出口地垫 + 门洞发光边。
 *
 * 为什么单独一份几何：房间是受光材质（Standard），灯带/地垫要"自己亮"（Basic），
 * 一份材质做不了两种；两份几何各 1 个 draw call，代价可控。
 *
 * **天花为什么在这里**：这份几何不被 runtime 烘进房间碰撞体（只 `interiorRoomGeometry` 会）。
 * 把天花放这儿，第三人称相机的室内取地射线（从胶囊中心 +2.5m 往下）就不会先打到天花顶面
 * 而被 `clampToGround` 夹到屋顶上——净高 3m 的小房间（岗厦单间）实测会整屏只剩屋顶灰面。
 * 天花与灯带都是 Basic + 顶点色 + DoubleSide，和房间材质观感一致，玩家看不出差别。
 */
export function interiorGlowGeometry(interior: CityInterior): THREE.BufferGeometry {
  const out = builder();
  const height = roomHeight(interior);
  const loops = interior.room.rings;
  const box = roomBox(interior);
  const shell = shellColors(interior);
  const small = isSmallHall(interior);
  const stripColor = colorOf(INTERIOR_COLORS.strip);
  const exitColor = colorOf(INTERIOR_COLORS.exit);
  const y = height - INTERIOR.stripDrop;

  // 天花（平底朝下）：挪出碰撞几何，见函数头注释。颜色沿用大堂/办公的壳体色。
  flatCap(out, loops, height, false, colorOf(shell.ceiling));

  // 小单间：天花正中一盏吸顶灯（暖白发光块），比"几根长灯管"更像出租屋；
  // 大房间仍用沿长边的灯带（下面）。
  if (small) {
    const cx = (box.minX + box.maxX) / 2, cz = (box.minZ + box.maxZ) / 2;
    const lamp = colorOf(ROOM_DETAIL.sconce);
    pushBox(out, cx, height - 0.06, cz, 1.35, 0.1, 1.35, lamp);       // 灯罩
    pushBox(out, cx, height - 0.12, cz, 1.55, 0.03, 1.55, colorOf(ROOM_DETAIL.cornice)); // 灯座圈
  }

  // 天花灯带：沿房间长边 2–3 条（细长条，向下发光的面）。小单间用吸顶灯，跳过灯带。
  // 截面厚度 0.35m（T-077：原 0.14 在 15–30m 机距上只有 2–4px，18m 净高的大厅读不出"有灯带"；
  // 0.35 让它在远机位也能拉出一条能看见的亮带，宽度 0.34 保持不变，不压观感）。
  const longSide = Math.max(box.width, box.depth);
  const strips = small ? 0 : Math.max(2, Math.min(8, Math.round(longSide / 7)));
  const along = Math.min(box.width, box.depth);
  for (let i = 0; i < strips; i++) {
    const t = strips > 1 ? i / (strips - 1) : 0.5;
    if (box.width >= box.depth) {
      const z = box.minZ + box.depth * (0.25 + t * 0.5);
      pushBox(out, (box.minX + box.maxX) / 2, y, z, along * 0.72, 0.35, 0.34, stripColor);
    } else {
      const x = box.minX + box.width * (0.25 + t * 0.5);
      pushBox(out, x, y, (box.minZ + box.maxZ) / 2, 0.34, 0.35, along * 0.72, stripColor);
    }
  }

  // 出口地垫：发光方块 + 一圈边（踩上去就出去）。小单间缩小到 1.4m 见方，
  // 否则 3×3m 的蓝垫会铺满 6×7 单间大半地面，像块蓝地毯而不是"门口地垫"。
  const [ex, ez] = exitPadPoint(interior);
  const half = small ? 0.7 : 1.5;
  quad(out, [ex - half, 0.03, ez - half], [ex + half, 0.03, ez - half], [ex + half, 0.03, ez + half], [ex - half, 0.03, ez + half], 0, 1, 0, exitColor);
  const rim = small ? 0.08 : 0.12;
  for (const [dx, dz, w, d] of [[0, -half, half * 2, rim], [0, half, half * 2, rim], [-half, 0, rim, half * 2], [half, 0, rim, half * 2]] as const) {
    pushBox(out, ex + dx, 0.06, ez + dz, w, 0.08, d, exitColor);
  }

  // 门洞地面箭头（指向门里），进门就知道方向。
  const edge = doorEdge(interior);
  const loop = interior.room.rings[0];
  if (edge >= 0 && loop) {
    const a = loop[edge]!, b = loop[(edge + 1) % loop.length]!;
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz) || 1;
    const ux = dx / length, uz = dz / length;
    const nx = -uz, nz = ux;
    triangle(out,
      [mx - nx * 0.6, 0.03, mz - nz * 0.6],
      [mx - nx * 1.6 + ux * 0.9, 0.03, mz - nz * 1.6 + uz * 0.9],
      [mx - nx * 1.6 - ux * 0.9, 0.03, mz - nz * 1.6 - uz * 0.9],
      0, 1, 0, exitColor);
  }

  if (!out.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(out.normals, 3));
  // 0–255 字节 + normalized：与 `mesh-builder#builderGeometry` 同一约定。
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(out.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 门口的可交互标识：一圈发光门框 + 地面箭头（"这里能进"）。
 */
export function entrancePortalGeometry(interior: CityInterior): THREE.BufferGeometry {
  const out = builder();
  const yaw = interior.portal.yaw ?? 0;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const world = (lx: number, ly: number, lz: number): [number, number, number] => [
    interior.portal.center[0] + lx * cos - lz * sin,
    ly,
    interior.portal.center[1] + lx * sin + lz * cos,
  ];
  const color = colorOf(INTERIOR_COLORS.portal);
  const halfWidth = 3.2, postWidth = 0.35, postHeight = 3.8;

  pushBox(out, world(0, postHeight / 2, -halfWidth)[0], postHeight / 2, world(0, postHeight / 2, -halfWidth)[2], postWidth, postHeight, postWidth, color);
  pushBox(out, world(0, postHeight / 2, halfWidth)[0], postHeight / 2, world(0, postHeight / 2, halfWidth)[2], postWidth, postHeight, postWidth, color);
  const lintel = world(0, postHeight, 0);
  pushBox(out, lintel[0], postHeight, lintel[2], postWidth, 0.3, halfWidth * 2 + postWidth, color);

  const tip = world(1.6, 0.04, 0);
  const left = world(0.5, 0.04, -0.9);
  const right = world(0.5, 0.04, 0.9);
  triangle(out, tip, left, right, 0, 1, 0, color);

  if (!out.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(out.normals, 3));
  // 0–255 字节 + normalized：与 `mesh-builder#builderGeometry` 同一约定。
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(out.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/* ───────────────────────── 进/出判定（纯函数，runtime 与测试共用） ───────────────────────── */

export type InteriorAction = { kind: 'enter'; index: number } | { kind: 'exit'; index: number } | null;

/**
 * 每帧的进/出判定（纯函数，便于单测）。
 *
 * - `outside`：走到任一 `portal.radius` 内 → enter；
 * - `inside`：踩到出口地垫 → exit（必须先 `exitArmed`，见 runtime 的武装逻辑）；
 * - 其它状态（entering/exiting）由 runtime 的状态机自己管，这里返回 null。
 */
export function interiorProximity(
  interiors: readonly CityInterior[],
  position: { x: number; z: number },
  state: 'outside' | 'inside' | 'entering' | 'exiting',
  currentIndex: number,
  /** 出口是否已"武装"（进房后必须先离开地垫一次，防止出生点与地垫重叠时立刻被送出）。 */
  exitArmed = true,
): InteriorAction {
  if (!interiors.length) return null;
  if (state === 'outside') {
    for (let i = 0; i < interiors.length; i++) {
      const interior = interiors[i]!;
      const dx = position.x - interior.portal.center[0];
      const dz = position.z - interior.portal.center[1];
      const radius = enterRadius(interior);
      if (dx * dx + dz * dz <= radius * radius) return { kind: 'enter', index: i };
    }
    return null;
  }
  if (state === 'inside' && currentIndex >= 0) {
    if (!exitArmed) return null;
    const interior = interiors[currentIndex]!;
    if (exitPadDistance(interior, position) <= INTERIOR.exitRadius) return { kind: 'exit', index: currentIndex };
  }
  return null;
}

/** 玩家离出口地垫的平面距离（米）：runtime 用它决定出口是否"武装"。 */
export function exitPadDistance(interior: CityInterior, position: { x: number; z: number }): number {
  const pad = exitPadPoint(interior);
  const exit = roomWorldPoint(interior, pad, 0);
  return Math.hypot(position.x - exit[0], position.z - exit[2]);
}

/* ───────────────────────── 传送（物理，独立于 main.ts） ───────────────────────── */

interface KinematicBody {
  numColliders(): number;
  isKinematic(): boolean;
  translation(): { x: number; y: number; z: number };
  setTranslation(position: { x: number; y: number; z: number }, wake: boolean): void;
  setNextKinematicTranslation(position: { x: number; y: number; z: number }): void;
}

/**
 * 把"离 `near` 最近的 kinematic 刚体"（就是玩家胶囊）传送到 `target`。
 *
 * **为什么不用 `main.ts` 的 CharacterController.teleport**：`main.ts` / `index.html`
 * 是公共脊柱，本版不动；而 `PhysicsWorld.world` 是公开的，角色控制器创建的就是
 * 一具 `kinematicPositionBased` 刚体。这里按位置反查它，然后写 `setTranslation` +
 * `setNextKinematicTranslation`（与 `CharacterController.teleport()` 同一对调用）。
 *
 * 反查失败（没有物理世界 / 8m 内没有 kinematic 刚体）返回 false，调用方必须放弃进入：
 * 宁可走不进去，也不要把角色传到半空。
 */
export function teleportKinematicNear(
  world: unknown,
  near: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
): boolean {
  const bodies = world as {
    forEachRigidBody?: (callback: (body: KinematicBody) => void) => void;
    bodies?: { forEach: (callback: (body: KinematicBody) => void) => void };
  } | null;
  if (!bodies) return false;
  let best: KinematicBody | null = null;
  let bestDistance = Infinity;
  const consider = (body: KinematicBody): void => {
    if (!body || typeof body.numColliders !== 'function' || body.numColliders() < 1) return;
    if (typeof body.isKinematic !== 'function' || !body.isKinematic()) return;
    const t = body.translation();
    const distance = Math.hypot(t.x - near.x, t.y - near.y, t.z - near.z);
    if (distance < bestDistance) { bestDistance = distance; best = body; }
  };
  if (typeof bodies.forEachRigidBody === 'function') bodies.forEachRigidBody(consider);
  else bodies.bodies?.forEach(consider);
  if (!best || bestDistance > 8) return false;
  const picked = best as KinematicBody;
  picked.setTranslation(target, true);
  picked.setNextKinematicTranslation(target);
  return true;
}
