/**
 * kit 资产注册表（Blender 导出产物 → 运行时）。见 `world/tools/blender/export_kit.py`。
 *
 * v2（M0，2026-11-26）：组件按类别分目录（`facade/` `ground/` `roof/` `structure/` `street/` `landmark/`），
 * 每个模块多四个字段：`category` / `fits` / `budget` / `preview`。目录约定见 `docs/agents/PLAN.md` §1。
 *
 * 兼容：**v1 注册表仍可解析**（读到 v1 时 category 按 id 推断、budget 按类别查表、fits 视为未知）。
 * v1 兼容只留到 M0 结束（PLAN §2），之后删掉 legacy 分支与 `kitCategory()`。
 *
 * 契约（导出脚本必须逐条满足，否则运行时会在构建期报错，而不是静默丢掉模块）：
 * - `modules[id].file` 是 `variant → 相对路径`（forward slash，含类别子目录），至少一个变体；
 * - `triangles` 是该模块所有变体里**单个变体**的三角上限（模块级预算）；
 * - `bounds` 给摆放/碰撞代理用（min/max 三元组）。
 */
import { BUILDING_CATEGORIES, type BuildingCategory } from './facade-grammar';

/**
 * v2 组件类别（六个目录）。与 v1 的 `KitCategory`（streetfront/facade/roof/prop/hero）不同：
 * v2 按**用途/位置**分目录，预算也按这个分。
 */
export const KIT_CATEGORIES = ['facade', 'ground', 'roof', 'structure', 'street', 'landmark'] as const;
export type KitCategoryV2 = typeof KIT_CATEGORIES[number];

/** v2 每类三角预算（单个变体）。依据 PLAN §1：立面 1200 · 首层 600 · 屋顶 800 · 街道 500。 */
export const KIT_BUDGET: Record<KitCategoryV2, number> = {
  facade: 1_200,
  ground: 600,
  roof: 800,
  structure: 1_200,
  street: 500,
  // 地标专用件允许很大（塔冠/桅杆等）：沿用 v1 hero 口径。
  landmark: 400_000,
};

export interface KitBounds { min: [number, number, number]; max: [number, number, number] }

export interface KitModule {
  file: Record<string, string>;
  triangles: number;
  bounds: KitBounds;
  materials?: string[];
  tags?: string[];
  /** v2：类别（决定目录与预算）。v1 缺省时由 id 推断。 */
  category?: KitCategoryV2;
  /** v2：适用的建筑类别（`facade-grammar.ts` 的 BUILDING_CATEGORIES）。v1 缺省 = 未知（空数组）。 */
  fits?: BuildingCategory[];
  /** v2：该类别的三角上限（默认 = KIT_BUDGET[category]）。 */
  budget?: number;
  /** v2：预览图相对路径 `catalog/<id>.png`；可以暂缺。 */
  preview?: string;
  /**
   * LOD 档位面数（2026-12-09）：存在即表示这是**按距离切档**的模块。
   * key 必须是 `v1`（最近/最高模）/ `v2` / `v3`（最远/最低模），值与 `file` 的 key 对应。
   * 用于 H3.5 生成的室内近景道具（圈椅 2000/798/500、圆几 12000/6000/4000）。
   */
  lod?: Partial<Record<'v1' | 'v2' | 'v3', number>>;
}

export interface KitRegistry {
  version: 1 | 2;
  modules: Record<string, KitModule>;
}

/**
 * v1 的模块级三角预算（街面/立面/屋顶/prop/hero）。
 * @deprecated v2 用 `KIT_BUDGET`（按六个目录分）；v1 兼容期结束后删除。
 */
export const KIT_TRIANGLES = {
  streetfront: 600,
  facade: 1_200,
  roof: 900,
  prop: 400,
  hero: 400_000,
} as const;

/** @deprecated v2 用 `KIT_CATEGORIES`；v1 兼容期结束后删除。 */
export type KitCategory = keyof typeof KIT_TRIANGLES;

/** v1 兼容：从模块名猜 v1 类别。@deprecated 见 `categoryOfModule()`。 */
export function kitCategory(id: string): KitCategory {
  if (/shop|store|street|front|cafe|bank/i.test(id)) return 'streetfront';
  if (/facade|mullion|fin|ledge/i.test(id)) return 'facade';
  if (/roof|tank|stair|ac|solar|sign/i.test(id)) return 'roof';
  if (/hero|landmark|crown|spire|cocoon|bridge/i.test(id)) return 'hero';
  return 'prop';
}

/** v1 类别 → v2 目录的换算（v1 兼容期用）。 */
const V1_TO_V2: Record<KitCategory, KitCategoryV2> = {
  streetfront: 'ground',
  facade: 'facade',
  roof: 'roof',
  prop: 'street',
  hero: 'landmark',
};

/** 模块的 v2 类别：显式字段优先，v1 按 id 推断。 */
export function categoryOfModule(id: string, module: KitModule): KitCategoryV2 {
  return module.category ?? V1_TO_V2[kitCategory(id)];
}

/** 模块的三角预算：显式字段优先，否则按 v2 类别查表。 */
export function budgetOfModule(id: string, module: KitModule): number {
  return module.budget ?? KIT_BUDGET[categoryOfModule(id, module)];
}

function isTriple(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(item => typeof item === 'number' && Number.isFinite(item));
}

function isCategory(value: unknown): value is KitCategoryV2 {
  return typeof value === 'string' && (KIT_CATEGORIES as readonly string[]).includes(value);
}

function isFits(value: unknown): value is BuildingCategory[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && (BUILDING_CATEGORIES as readonly string[]).includes(item));
}

export function parseKitRegistry(raw: unknown): KitRegistry {
  const value = raw as { version?: unknown; modules?: unknown };
  if ((value?.version !== 1 && value?.version !== 2) || typeof value.modules !== 'object' || value.modules === null) {
    throw new Error('kit 注册表不合法：version/modules');
  }
  const version = value.version as 1 | 2;
  const modules: Record<string, KitModule> = {};
  for (const [id, entry] of Object.entries(value.modules as Record<string, unknown>)) {
    const module = entry as Partial<KitModule>;
    if (!id || !module.file || typeof module.file !== 'object' || Array.isArray(module.file)) {
      throw new Error(`kit 模块不合法：${id} file`);
    }
    const files = module.file as Record<string, unknown>;
    const variants = Object.keys(files);
    if (!variants.length) throw new Error(`kit 模块不合法：${id} 没有变体`);
    for (const variant of variants) {
      const path = files[variant];
      if (typeof path !== 'string' || !path.endsWith('.glb') || path.includes('\\')) {
        throw new Error(`kit 模块不合法：${id}.${variant} 需要 forward-slash 的 .glb 路径`);
      }
    }
    if (typeof module.triangles !== 'number' || !Number.isFinite(module.triangles) || module.triangles < 0) {
      throw new Error(`kit 模块不合法：${id} triangles`);
    }
    const bounds = module.bounds as KitBounds | undefined;
    if (!bounds || !isTriple(bounds.min) || !isTriple(bounds.max)) {
      throw new Error(`kit 模块不合法：${id} bounds`);
    }
    if (version === 2) {
      if (!isCategory(module.category)) throw new Error(`kit 模块不合法：${id} category`);
      if (!isFits(module.fits)) throw new Error(`kit 模块不合法：${id} fits`);
      if (typeof module.budget !== 'number' || !Number.isFinite(module.budget) || module.budget <= 0) {
        throw new Error(`kit 模块不合法：${id} budget`);
      }
      if (module.preview !== undefined && (typeof module.preview !== 'string' || module.preview.includes('\\'))) {
        throw new Error(`kit 模块不合法：${id} preview`);
      }
    }
    const resolved: KitModule = {
      file: files as Record<string, string>,
      triangles: module.triangles,
      bounds,
      ...(module.materials ? { materials: module.materials } : {}),
      ...(module.tags ? { tags: module.tags } : {}),
    };
    if (version === 2) {
      resolved.category = module.category as KitCategoryV2;
      resolved.fits = module.fits as BuildingCategory[];
      resolved.budget = module.budget as number;
      if (module.preview !== undefined) resolved.preview = module.preview;
      // LOD（2026-12-09）：保留 `lod` 字段；缺字段 = 非 LOD 模块，行为不变。
      if (module.lod !== undefined) {
        const lod = module.lod as Record<string, unknown>;
        const cleaned: Partial<Record<'v1' | 'v2' | 'v3', number>> = {};
        for (const key of ['v1', 'v2', 'v3'] as const) {
          const value = lod[key];
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            cleaned[key] = value;
          }
        }
        if (Object.keys(cleaned).length) resolved.lod = cleaned;
      }
    } else {
      // v1 兼容：类别按 id 推断，fits 未知（空数组），预算按目录表。
      resolved.category = categoryOfModule(id, resolved);
      resolved.fits = [];
      resolved.budget = KIT_BUDGET[resolved.category];
    }
    modules[id] = resolved;
  }
  return { version, modules };
}

/** 按 hash 选变体（确定性：同一楼/同一位置永远同一变体）。 */
export function pickKitVariant(module: KitModule, hash: number): { variant: string; file: string } {
  const variants = Object.keys(module.file).sort();
  const variant = variants[Math.abs(hash) % variants.length]!;
  return { variant, file: module.file[variant]! };
}

/**
 * LOD 档位 → 变体名的约定（2026-12-09，H3.5 室内近景道具）。
 *
 * 为什么单独一套而不是复用 `pickKitVariant`：那个按 hash 选（同一位置永远同一变体，
 * 用于外观件避免相邻楼一样）；LOD 要按**玩家距离**选，两者语义冲突。
 *
 * 约定：`lod` 字段存在 = 这个模块是 LOD 件，`file` 的 key 必须是 `v1`（最近）/`v2`/`v3`（最远）。
 */
export const LOD_VARIANTS = ['v1', 'v2', 'v3'] as const;
export type LodLevel = 0 | 1 | 2;

/**
 * 按距离档选 LOD 变体。`level` 0=近（最高模）、1=中、2=远（最低模）。
 *
 * 非 LOD 模块（没有 `lod` 字段）回退到 `pickKitVariant`，行为与改动前逐字节一致。
 */
export function pickLodVariant(
  module: KitModule,
  level: LodLevel,
  hash: number,
): { variant: string; file: string; triangles: number } {
  const lod = module.lod;
  if (!lod) {
    const picked = pickKitVariant(module, hash);
    return { ...picked, triangles: module.triangles };
  }
  // 该档没有就往下找（v3 一定有），再没有就往上
  for (let i = level; i < LOD_VARIANTS.length; i += 1) {
    const variant = LOD_VARIANTS[i]!;
    if (module.file[variant]) {
      return { variant, file: module.file[variant]!, triangles: lod[variant] ?? module.triangles };
    }
  }
  const picked = pickKitVariant(module, hash);
  return { ...picked, triangles: module.triangles };
}

/**
 * 距离（米）→ LOD 档。
 *
 * **阈值按实际场景定，不是拍脑袋**（2026-12-09 实测）：
 * 中山纪念图书馆的阅读区房间 75×146m，62 件家具挤在 x≈18.6–21.4 / z≈12.8–13.2 一块，
 * 进门落点 `spawn=[37.5, 4.0]` 离家具 **18.4–21.0m**（中位 19.8m）。
 *
 * 原来用 3/9m 的后果：**62 件全部落进远档**，H3.5 的高模白做。
 * 改成 12/24m 后：进门看到的书架用中档（798 面），走近到 12m 内才切高模。
 *
 * - `≤ 12m` 近档：能看清金钱纹透雕、月牙扶手的曲面
 * - `≤ 24m` 中档：能看出形体，细节开始模糊（**进门默认落在这一档**）
 * - `> 24m` 远档：只看轮廓
 */
export function lodLevelForDistance(distance: number): LodLevel {
  if (distance <= 12) return 0;
  if (distance <= 24) return 1;
  return 2;
}

/** 超预算清单（空 = 通过）。导出脚本与门禁共用同一口径（v2 用模块自己的 budget）。 */
export function kitBudgetViolations(registry: KitRegistry): string[] {
  const problems: string[] = [];
  for (const [id, module] of Object.entries(registry.modules)) {
    const budget = budgetOfModule(id, module);
    if (module.triangles > budget) problems.push(`${id}（${categoryOfModule(id, module)}）${module.triangles} > ${budget}`);
  }
  return problems;
}

/**
 * 注册表完整性检查（超预算 + 文件存在 + 类别合法）。空数组 = 通过。
 * `hasFile` 由调用方给：浏览器里传不了文件系统，node 侧测试/脚本传 `fs.existsSync`。
 * 文件路径按**相对 kit 根目录**解释（例如 `facade/facade_fin/v1.glb`）。
 */
export function kitRegistryViolations(registry: KitRegistry, hasFile?: (path: string) => boolean): string[] {
  const problems: string[] = [];
  for (const [id, module] of Object.entries(registry.modules)) {
    const category = categoryOfModule(id, module);
    const budget = budgetOfModule(id, module);
    if (!isCategory(category)) problems.push(`${id}: category「${String(category)}」不合法`);
    if (module.triangles > budget) problems.push(`${id}（${category}）${module.triangles} > ${budget}`);
    if (hasFile) {
      for (const [variant, path] of Object.entries(module.file)) {
        if (!hasFile(path)) problems.push(`${id}.${variant}: 文件不存在 ${path}`);
      }
    }
  }
  return problems;
}

/** 运行时加载：文件不存在（404）返回空表，不代表故障。 */
export async function loadKitRegistry(url = 'assets/city/kit/registry.json', fetchImpl: typeof fetch = fetch): Promise<KitRegistry> {
  const response = await fetchImpl(url);
  if (response.status === 404) return { version: 2, modules: {} };
  if (!response.ok) throw new Error(`kit 注册表加载失败：HTTP ${response.status}`);
  return parseKitRegistry(await response.json());
}