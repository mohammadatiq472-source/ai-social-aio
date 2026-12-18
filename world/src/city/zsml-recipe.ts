/**
 * zsml 整栋拼装配方（2026-12-09，W-009 数据 → 运行时摆放表）。
 *
 * **为什么单独一套而不复用 `landmark-recipe.ts`**：
 * 那套是**塔楼型**（裙楼 + 逐层收分的幕墙 + 塔冠 + 角柱），
 * 中山纪念图书馆是**横向板楼**（等截面 7 层、平屋顶、基座内缩形成悬挑），
 * 形体逻辑完全不同。硬套会让两边都变难读。
 *
 * 配方是**数据**（`world/assets/city/zhongshan/zsml-recipe.json`），
 * 本模块只负责「配方 → 世界坐标矩阵表」，不碰渲染。
 *
 * 坐标约定（与 kit 一致）：Y 上、正面 +Z、锚点在底面中心、尺寸用米。
 */
import * as THREE from 'three';
import type { KitRegistry } from './kit-registry';

/** 一个 shell 步骤的摆放规则。 */
export type ZsmlRule =
  | 'ring-rows'        // 沿内缩环平铺（基座）
  | 'band-rows'        // 沿环逐道平铺（百叶）
  | 'corners-stacked'  // 四角竖向堆叠（圆弧转角）
  | 'points'           // 离散点（入口/指示牌）
  | 'grid'             // 网格铺满（屋顶花园）
  | 'grid-apron';      // 环外网格（广场）

export interface ZsmlSide {
  side: string;
  length: number;
  count: number;
  scaleX: number;
}

export interface ZsmlShellStep {
  step: string;
  module: string;
  variant: string;
  rule: ZsmlRule;
  y?: number;
  yFrom?: number;
  rows?: number;
  rowHeight?: number;
  zoneHeight?: number;
  bands?: number;
  bandPitch?: number;
  perCorner?: number;
  stackPitch?: number;
  scaleY?: number;
  count: number;
  sides?: ZsmlSide[];
  /** 摆放起点/网格参数（规则相关）。 */
  origin?: { x: number; z: number };
  pitch?: { x: number; z: number };
  /** 网格：沿 X / Z 的格数（配方用这个，不是 pitch）。 */
  tile?: number;
  grid?: { alongX: number; alongZ: number; scaleAlongX?: number; scaleAlongZ?: number };
  margin?: number;
  /** 离散点：配方用 `positions`（side/along/yaw 或 offset）。 */
  positions?: {
    side?: string;
    along?: number;
    yaw?: string;
    where?: string;
    offset?: [number, number];
  }[];
  /** 旧字段名（兼容）。 */
  points?: { x: number; z: number; yaw?: number }[];
}

export interface ZsmlRecipe {
  version: 1;
  id: string;
  name: string;
  kind: 'slab';
  target: { scene: string; buildingId: string; heightInScene: number };
  footprint: {
    bbox: { xSpan: number; zSpan: number; perimeter: number };
    center: { x: number; z: number };
    ring: [number, number][];
  };
  levels: {
    podiumTop: number;
    roofTop: number;
    floorsAboveGround: number;
    louverZone: number;
    louverBands: number;
    louverBandPitch: number;
  };
  massing: { podiumInset: number };
  shell: ZsmlShellStep[];
}

export interface ZsmlPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface ZsmlLayoutStats {
  placements: ZsmlPlacement[];
  triangles: number;
  /** 每种模块的实例数（InstancedMesh 的 count）。 */
  perModule: Record<string, number>;
  /** drawCall = 模块种类数（每个模块一个 InstancedMesh）。 */
  drawCalls: number;
  height: number;
}

/** 解析并校验配方；不合法就抛（构建期报错，不静默丢件）。 */
export function parseZsmlRecipe(raw: unknown): ZsmlRecipe {
  const value = raw as Partial<ZsmlRecipe>;
  if (value?.version !== 1) throw new Error('zsml 配方不合法：version');
  if (typeof value.id !== 'string' || !value.id) throw new Error('zsml 配方不合法：id');
  if (value.kind !== 'slab') throw new Error('zsml 配方不合法：kind 必须是 slab');
  const target = value.target;
  if (!target?.buildingId || typeof target.heightInScene !== 'number') {
    throw new Error('zsml 配方不合法：target');
  }
  const footprint = value.footprint;
  if (!footprint?.bbox || !footprint.center || !Array.isArray(footprint.ring)) {
    throw new Error('zsml 配方不合法：footprint');
  }
  const levels = value.levels;
  if (!levels || typeof levels.podiumTop !== 'number' || typeof levels.roofTop !== 'number') {
    throw new Error('zsml 配方不合法：levels');
  }
  if (!Array.isArray(value.shell) || !value.shell.length) {
    throw new Error('zsml 配方不合法：shell');
  }
  for (const step of value.shell) {
    if (!step.module || !step.rule) throw new Error('zsml 配方不合法：shell step 缺 module/rule');
    if (typeof step.count !== 'number' || step.count < 0) {
      throw new Error(`zsml 配方不合法：${step.module} count`);
    }
  }
  return value as ZsmlRecipe;
}

/** 环的四个面（用于平铺）：按 ring 包围盒切成南北长边 + 东西短边。 */
interface FacadeSide {
  name: string;
  /** 起点（世界 x,z）。 */
  start: [number, number];
  /** 方向单位向量。 */
  dir: [number, number];
  /** 长度（米）。 */
  length: number;
  /** 法向（朝外）。 */
  normal: [number, number];
}

function sidesOfBox(center: [number, number], xSpan: number, zSpan: number): FacadeSide[] {
  const hx = xSpan / 2;
  const hz = zSpan / 2;
  return [
    { name: 'south', start: [center[0] - hx, center[1] + hz], dir: [1, 0], length: xSpan, normal: [0, 1] },
    { name: 'north', start: [center[0] + hx, center[1] - hz], dir: [-1, 0], length: xSpan, normal: [0, -1] },
    { name: 'east', start: [center[0] + hx, center[1] + hz], dir: [0, -1], length: zSpan, normal: [1, 0] },
    { name: 'west', start: [center[0] - hx, center[1] - hz], dir: [0, 1], length: zSpan, normal: [-1, 0] },
  ];
}

/**
 * 配方 → 世界摆放表。
 *
 * `registry` 只用来算三角；不传就不算（摆放表照出）。
 */
export function zsmlLayout(recipe: ZsmlRecipe, registry?: KitRegistry): ZsmlLayoutStats {
  const placements: ZsmlPlacement[] = [];
  const perModule: Record<string, number> = {};
  const [cx, cz] = [recipe.footprint.center.x, recipe.footprint.center.z];
  const xSpan = recipe.footprint.bbox.xSpan;
  const zSpan = recipe.footprint.bbox.zSpan;
  const inset = recipe.massing.podiumInset;

  const push = (moduleId: string, variant: string, x: number, y: number, z: number,
                yaw: number, sx = 1, sy = 1) => {
    const matrix = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    matrix.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, 1));
    placements.push({ moduleId, variant, matrix });
    perModule[moduleId] = (perModule[moduleId] ?? 0) + 1;
  };

  for (const step of recipe.shell) {
    const { module: moduleId, variant } = step;

    if (step.rule === 'ring-rows') {
      // 基座：沿内缩环平铺（比外轮廓小 2×inset）
      const sides = sidesOfBox([cx, cz], xSpan - 2 * inset, zSpan - 2 * inset);
      const y = step.y ?? 0;
      for (const side of sides) {
        const declared = step.sides?.find(s => s.side.startsWith(side.name));
        const count = declared?.count ?? Math.max(1, Math.round(side.length / 6.12));
        const pitch = side.length / count;
        for (let i = 0; i < count; i += 1) {
          const t = (i + 0.5) * pitch;
          const px = side.start[0] + side.dir[0] * t;
          const pz = side.start[1] + side.dir[1] * t;
          const yaw = Math.atan2(side.normal[0], side.normal[1]);
          push(moduleId, variant, px, y, pz, yaw, declared?.scaleX ?? 1);
        }
      }
    } else if (step.rule === 'band-rows') {
      // 百叶：沿外轮廓逐道平铺
      const sides = sidesOfBox([cx, cz], xSpan, zSpan);
      const y0 = step.yFrom ?? recipe.levels.podiumTop;
      const bands = step.bands ?? recipe.levels.louverBands;
      const pitchY = step.bandPitch ?? recipe.levels.louverBandPitch;
      for (const side of sides) {
        const declared = step.sides?.find(s => s.side.startsWith(side.name));
        const count = declared?.count ?? Math.max(1, Math.round(side.length / 3));
        const pitch = side.length / count;
        for (let b = 0; b < bands; b += 1) {
          const y = y0 + b * pitchY;
          for (let i = 0; i < count; i += 1) {
            const t = (i + 0.5) * pitch;
            const px = side.start[0] + side.dir[0] * t;
            const pz = side.start[1] + side.dir[1] * t;
            const yaw = Math.atan2(side.normal[0], side.normal[1]);
            push(moduleId, variant, px, y, pz, yaw, declared?.scaleX ?? 1, step.scaleY ?? 1);
          }
        }
      }
    } else if (step.rule === 'corners-stacked') {
      // 转角：四角竖向堆叠
      const y0 = step.yFrom ?? recipe.levels.podiumTop;
      const perCorner = step.perCorner ?? 1;
      const stackPitch = step.stackPitch ?? 6;
      const corners: [number, number][] = [
        [cx + xSpan / 2, cz + zSpan / 2],
        [cx - xSpan / 2, cz + zSpan / 2],
        [cx + xSpan / 2, cz - zSpan / 2],
        [cx - xSpan / 2, cz - zSpan / 2],
      ];
      for (const [px, pz] of corners) {
        for (let i = 0; i < perCorner; i += 1) {
          push(moduleId, variant, px, y0 + i * stackPitch, pz, 0, 1, step.scaleY ?? 1);
        }
      }
    } else if (step.rule === 'grid' || step.rule === 'grid-apron') {
      // 网格铺满（屋顶）或环外网格（广场）。
      // 配方用 `grid.alongX/alongZ` 给格数（不是 pitch），尺寸由 bbox ± margin 推出。
      const g = step.grid;
      const margin = step.margin ?? 0;
      const isApron = step.rule === 'grid-apron';
      const halfX = (xSpan - (isApron ? 0 : 2 * inset)) / 2 + (isApron ? margin : 0);
      const halfZ = (zSpan - (isApron ? 0 : 2 * inset)) / 2 + (isApron ? margin : 0);
      const nx = g?.alongX ?? Math.max(1, Math.round((halfX * 2) / (step.tile ?? 6)));
      const nz = g?.alongZ ?? Math.max(1, Math.round((halfZ * 2) / (step.tile ?? 6)));
      const y = step.y ?? (step.rule === 'grid' ? recipe.levels.roofTop : 0);
      const stepX = (halfX * 2) / nx;
      const stepZ = (halfZ * 2) / nz;
      const sx = g?.scaleAlongX ?? 1;
      const sz = g?.scaleAlongZ ?? 1;
      // 广场：剔除落在建筑包围盒内的格（建筑占地不铺广场）
      const innerX = xSpan / 2 - 0.05;
      const innerZ = zSpan / 2 - 0.05;
      for (let i = 0; i < nx; i += 1) {
        for (let j = 0; j < nz; j += 1) {
          const px = cx - halfX + (i + 0.5) * stepX;
          const pz = cz - halfZ + (j + 0.5) * stepZ;
          if (isApron && Math.abs(px - cx) < innerX && Math.abs(pz - cz) < innerZ) continue;
          push(moduleId, variant, px, y, pz, 0, sx, sz);
        }
      }
    } else if (step.rule === 'points') {
      // 离散点：配方用 `positions`。
      //  - `side` + `along`：沿该面中线摆（along=0 表示面中点）
      //  - `offset`：相对楼心的世界偏移
      const y = step.y ?? 0;
      const sides = sidesOfBox([cx, cz], xSpan, zSpan);
      for (const entry of step.positions ?? []) {
        if (entry.offset) {
          push(moduleId, variant, cx + entry.offset[0], y, cz + entry.offset[1], 0);
          continue;
        }
        const sideName = (entry.side ?? '').split(/[（(]/)[0]!.trim();
        const side = sides.find(s => s.name === sideName)
          ?? sides.find(s => sideName.startsWith(s.name));
        if (!side) continue;
        const t = side.length / 2 + (entry.along ?? 0);
        const px = side.start[0] + side.dir[0] * t;
        const pz = side.start[1] + side.dir[1] * t;
        const yaw = Math.atan2(side.normal[0], side.normal[1]);
        push(moduleId, variant, px, y, pz, yaw);
      }
      // 兼容旧的 points 字段
      for (const point of step.points ?? []) {
        push(moduleId, variant, point.x, y, point.z, point.yaw ?? 0);
      }
    }
  }

  let triangles = 0;
  if (registry) {
    for (const [moduleId, count] of Object.entries(perModule)) {
      const module = registry.modules[moduleId];
      if (module) triangles += module.triangles * count;
    }
  }

  return {
    placements,
    triangles,
    perModule,
    drawCalls: Object.keys(perModule).length,
    height: recipe.levels.roofTop,
  };
}

/** 配方引用的模块是否都在 registry 里（缺一件就整条回退，与 landmark 同口径）。 */
export function zsmlRecipeViolations(recipe: ZsmlRecipe, registry: KitRegistry): string[] {
  const problems: string[] = [];
  for (const step of recipe.shell) {
    const module = registry.modules[step.module];
    if (!module) {
      problems.push(`${step.module}: registry 里没有`);
      continue;
    }
    if (!module.file[step.variant]) {
      problems.push(`${step.module}: 缺变体 ${step.variant}`);
    }
  }
  return problems;
}
