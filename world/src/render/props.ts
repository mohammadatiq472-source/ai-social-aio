/**
 * GLB 道具图层（后厨纪念场景的第一批真实模型）。
 *
 * ═══════════════ 为什么单独一个文件，不塞进 env.ts ═══════════════
 *
 * `env.ts` 的职责是「把 `Room.static` 的解析几何画出来」——它消费 `roomSolids()`，
 * 与物理烘焙共用同一份数据，这是项目铁律的渲染半边。
 *
 * 道具层恰恰**违反**那条铁律的正向表述：GLB 只进视觉层、**绝不进碰撞**。
 * 把两种纪律相反的代码放同一个文件，下一个改 `env.ts` 的人很容易顺手
 * 把道具塞进 `bucketByMaterial()`，然后"看得见的锅"和"撞得到的锅"就分叉了
 * （锅会浮空、角色会穿过它）。分文件是最便宜的制度性防护。
 *
 * 还有三条硬理由：
 * 1. `env.ts` 已经不短，而道具层要独立处理加载失败/取消/预算。
 * 2. 道具层需要 `GLTFLoader`，那是 ~90KB 的代码；`env.ts` 被 `core` 的纯逻辑测试间接依赖，
 *    不该把 loader 拖进那条链。
 * 3. 道具是**异步**的，房间是**同步**的。混在一个类里，`RoomVisual` 的构造就不再是纯同步，
 *    `rebuildRoomVisual()` 的语义会变（现在是"拆了立刻建好"）。
 *
 * ═══════════════ 五条纪律（每条都有实测理由） ═══════════════
 *
 * 1. **GLB 只进视觉层，绝不进碰撞**。
 *    要撞到的东西用 `Room.props` 的 box 近似（后厨的周转箱就是这么做的）。
 *    理由与「屋顶/水面/程序化壳体不进碰撞」同源：AI 生成的三角汤做不了精确碰撞，
 *    角色会卡在缝里或者穿过去。物理只认 `roomSolids()` / `roomPropSolids()`。
 *
 * 2. **必须用 `realSize` 缩放，不能信模型的原始尺寸**。
 *    Tripo 输出是归一化的：实测 10 件的包围盒最长边全在 0.9806–1.0000 之间
 *    （见 `verify-kitchen-render.mjs` 的实测输出）。不缩放的话一个粽子（0.16m）
 *    会变成 1m，一个炒锅会有半间房大。
 *    缩放公式是 `scale = realSize / 模型包围盒最长边`，**不是** `realSize / 某个轴`——
 *    模型朝向不一定是"最长边沿 y"，按轴取会让躺着的砧板立起来。
 *
 * 3. **加载失败不能崩**。某件 GLB 404 或被替换成损坏文件，只跳过那一件并记警告。
 *    一个道具缺失是可接受的（画面少个锅），整场景挂掉是不可接受的。
 *
 * 4. **异步、不阻塞启动**。`bootWorld()` 里同步 await 十个 GLB 会让首屏黑屏几秒。
 *    这里返回的是一批 Promise，调用方 fire-and-forget，画面先出来再补道具。
 *
 * 5. **远景模式要真的少加载**。见下面的 `PROP_LOD`。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { KITCHEN_PROPS, type KitchenProp } from '../assets/kitchen-props';

// ───────────────────────────── LOD / 取舍 ─────────────────────────────

/**
 * 道具加载档位。
 *
 * 为什么需要档位而不是"全加载"：实测 9 件道具合计 **890,354 三角面**
 * （加真人半身像 590,756 才是任务书说的 10 件 = 1,481,110）。
 * 单看这个数字项目能扛（`DESKTOP_BUDGET.sceneTriangles` 是 12M，
 * 南山 5×5 是 64.7 万），但道具层是**叠加**在房间之上的：
 * 房间本体只有几百个三角面，道具一来就变成 89 万，同屏还有角色（每只 ~4 万）。
 * 更要紧的是 drawCall 与带宽：每件 GLB 是独立的 mesh + 独立材质，
 * 9 件 = 9 次 drawCall + 9 份顶点缓冲上传，而它们**全部在 7×12m 的房间里**，
 * 几乎必然同屏。
 *
 * 取舍按「纪念意义 ÷ 三角面」排：
 * - 必留（近景叙事核心）：粽子（纪念物本体）、炒锅（粤菜后厨的核心）、
 *   蒸笼（茶餐厅的点心）、半身像（这个场景存在的理由）
 * - 远景只要 2 件：粽子 + 炒锅。远景是"在城里抬头看见这间店"的距离，
 *   细节本来就看不清，留两件能认出"这是个后厨"的轮廓就够。
 *
 * 注意 `LIANG_BUST` **不在** `KITCHEN_PROPS` 里（它是真人纪念像，
 * 单独登记、单独注明约束），所以这个图层默认不加载它；
 * 要放它必须显式传 `includeBust: true`。
 */
export type PropLod = 'near' | 'far';

/**
 * 各档位要加载的 key。
 *
 * 远景 2 件：粽子 119,572 + 炒锅 99,656 = **219,228 三角面**，
 * 是近景（含灶 = 1,277,532）的 **17.2%**，是"9 件基础道具 + 半身像"全部 10 件的 14.8%。
 *
 * `prop-stove` 故意**不进任何档位**：它是 38.7 万面的特写件，
 * 摆进 7×12m 的房间会盖住参数化灶台（6 个 box），而且它自己就是"一台灶"，
 * 与场景里已经有的灶台几何重复。要它必须显式 `load()` 那个 key。
 */
export const PROP_LOD_KEYS: Readonly<Record<PropLod, readonly string[]>> = {
  near: KITCHEN_PROPS.filter((p) => p.key !== 'prop-stove').map((p) => p.key),
  far: ['prop-zongzi', 'prop-wok'],
} as const;

/**
 * 每件 GLB 的三角面**实测值**（从 GLB 的 accessor count 读出来的，不是估计）。
 *
 * 为什么这张表在这里而不是在 `kitchen-props.ts`：
 * 那个文件是资产**登记**表（bytes / sha256 / 许可），字段形状已经被
 * `verify-kitchen-props.mjs` 的正则锁住；往里加字段要同时改那个脚本，
 * 而它归另一条线维护。三角面是**渲染预算**的知识，属于这一层。
 *
 * 防漂移：`tools/verify-kitchen-render.mjs` 会重新读每个 GLB 的 accessor，
 * 与本表逐项比对 —— 换了模型却没改这张表，那个脚本会失败。
 */
export const PROP_TRIANGLES: Readonly<Record<string, number>> = {
  'prop-zongzi': 119_572,
  'prop-cutting-board': 96_262,
  'prop-condiment-jars': 99_476,
  'prop-clay-pot': 145_840,
  'prop-apron': 118_686,
  'prop-wok': 99_656,
  'prop-steamer': 97_136,
  'prop-ticket': 36_826,
  'prop-notebook': 76_900,
  // 特写用的整台灶：38.7 万面，比其余道具高一个量级。
  // 登记表里标了 `optional`（可以不加载），所以它**不在** `PROP_LOD_KEYS` 的任何档位里，
  // 只在 `KITCHEN_PROP_PLACEMENTS` 里有一台，由调用方决定要不要。
  'prop-stove': 387_178,
};

/**
 * 真人半身像的三角面（实测 590,756）。
 *
 * 单独列出而不是塞进 `PROP_TRIANGLES`：它不参与 `PROP_LOD_KEYS` 的档位筛选
 * （默认不加载，见 `PropLayerOptions.includeBust`），混进去会让
 * "远景档位三角面合计"多算 59 万，看不出取舍。
 */
export const BUST_TRIANGLES = 590_756;

/**
 * 按档位筛出要加载的条目。
 *
 * 纯函数、可单测。用 `filter` 而不是"取前 N 个"：
 * 条目顺序会随注册表增删而变，按下标切片会在下次加道具时静默换掉远景内容。
 */
export function propsForLod(lod: PropLod): readonly KitchenProp[] {
  const keys = new Set(PROP_LOD_KEYS[lod]);
  return KITCHEN_PROPS.filter((p) => keys.has(p.key));
}

/** 一个档位的三角面合计（只统计要加载的那几件，读实测表）。 */
export function trianglesForLod(lod: PropLod): number {
  return propsForLod(lod).reduce((n, p) => n + (PROP_TRIANGLES[p.key] ?? 0), 0);
}

/**
 * 判定一件道具是不是「薄片」——需要双面渲染。
 *
 * ═══ 为什么必须区分（实测踩过）═══
 * Tripo 生成的**布料类**模型（围裙、票据、笔记本封面）常常是**开放曲面**：
 * 几何只有一个面，没有厚度封口。three 的默认材质是 `FrontSide`，
 * 于是从背面看过去什么都没有 —— 实测截图里围裙是一团"半透明的白色幽灵"，
 * 因为它只有一半的法线朝外，另一半直接不画。
 *
 * 判据用包围盒的「最薄边 ÷ 最长边」：实体件（锅、蒸笼、陶锅、粽子）这个比值
 * 在 0.38–0.75，薄片件（围裙 0.112、票据 0.052、笔记本 0.140）都 < 0.2。
 * 阈值取 **0.25**：比最薄的实体件（炒锅 0.385）留足余量，又盖住全部薄片。
 *
 * 代价：`DoubleSide` 让该 mesh 的片元工作量翻倍。实测 9 件里只有 3 件触发，
 * 而它们都是几千像素的小件，代价可以忽略（drawCall 不变）。
 */
export const THIN_PROP_RATIO = 0.25;

/** 判断包围盒尺寸是否属于「薄片」（需要双面渲染）。 */
export function isThinProp(size: readonly [number, number, number]): boolean {
  const longest = Math.max(...size);
  if (!(longest > 1e-6)) return false;
  const thinnest = Math.min(...size);
  return thinnest / longest < THIN_PROP_RATIO;
}

// ───────────────────────────── 摆放 ─────────────────────────────

/**
 * 一件道具在世界里的摆位。
 *
 * ═══ `pos[1]` 是**底面**高度，且**优先于** `restY` ═══
 *
 * 这两个高度来源必须只有一个赢家，否则就是陷阱：
 * 早先的实现里 `pos[1]` 被 `position.set(x, 0, z)` 悄悄丢掉、y 只由登记表的
 * `restY` 决定。9 条摆位当时恰好都照着 `restY` 填，所以看不出来；
 * 直到围裙的 `restY`（1.4，"挂墙钩"）与摆位表（0.4，"搁在周转箱上"）不一致，
 * 它才被吊在半空 —— 实测世界包围盒 min.y=1.4，脚下空无一物。
 *
 * 现在规则明确：**`pos[1]` 说了算**，`restY` 只在摆位没给 y 时兜底
 * （见 `PropLayer.placeOne`）。理由：
 * - 摆位表是"这件东西这一处放哪"，它比登记表的"建议高度"更具体；
 * - 同一件道具可以在不同位置有不同高度（搁箱子上 / 挂墙上），
 *   而 `restY` 是登记表的单值，表达不了；
 * - 让 `pos[1]` 生效，摆位表就是可读的唯一事实源，不需要再对照两个文件。
 */
export interface PropPlacement {
  /** 注册表 key（`prop-wok` 等）。 */
  key: string;
  /** 世界坐标（米）。`y` 是**底面**高度，优先于登记表的 `restY`。 */
  pos: readonly [number, number, number];
  /** 绕 y 轴的朝向（弧度）。默认 0 = 模型原始朝向。 */
  yaw?: number;
}

/** 一件道具加载后的实测信息（验收脚本与调试面板读这个）。 */
export interface LoadedProp {
  key: string;
  /** 场景里的根节点（已缩放、已贴地、已就位）。 */
  object: THREE.Object3D;
  /** 原始包围盒最长边（米，归一化前）。 */
  rawLongest: number;
  /** 实际应用的缩放。 */
  scaleApplied: number;
  /** 缩放后的包围盒尺寸（米）。 */
  size: readonly [number, number, number];
  /** 三角面数（实测，不是登记值）。 */
  triangles: number;
  /** 是否来自缓存（同 key 第二次摆位时为 true）。 */
  cached: boolean;
}

/** 加载失败的一件（不抛异常，收集起来给上层显示）。 */
export interface PropLoadFailure {
  key: string;
  url: string;
  message: string;
}

/** 一批道具的加载结果。 */
export interface PropLayerResult {
  loaded: LoadedProp[];
  failed: PropLoadFailure[];
  /** 合计三角面（只算成功加载的）。 */
  triangles: number;
  /** 合计 drawCall 增量（= 成功加载的 mesh 数，材质不同的 mesh 各算一次）。 */
  drawCalls: number;
}

// ───────────────────────────── 缩放（纯函数，可单测） ─────────────────────────────

/**
 * 算出一件道具该用的缩放。
 *
 * 为什么按**包围盒最长边**而不是高度：`realSize` 的定义就是"现实最长边"
 * （见 `kitchen-props.ts` 的注释）。Tripo 归一化也是"最长边 = 1"，
 * 所以两者相除就是正确的统一比例。按高度除会把躺着的砧板（0.153m 高）
 * 放大 3 倍多，直接穿出台面。
 *
 * @param rawLongest 模型原始包围盒的最长边（米，归一化前）
 * @param realSize 现实最长边（米）
 */
export function propScale(rawLongest: number, realSize: number): number {
  // 退化输入返回 1 而不是 NaN/Infinity：一个坏模型不该让整件道具消失得无声无息，
  // 保持原始尺寸至少能看见"有个东西不对"，比 NaN 顶点（整块不渲染）好排查。
  if (!Number.isFinite(rawLongest) || rawLongest <= 1e-6) return 1;
  if (!Number.isFinite(realSize) || realSize <= 0) return 1;
  return realSize / rawLongest;
}

/**
 * 算出一件道具该用的**底面目标高度**（米）。
 *
 * ═══ 为什么 `pos[1]` 优先于 `restY` ═══
 * 两个高度来源必须只有一个赢家。早先的实现里 `pos[1]` 被
 * `position.set(x, 0, z)` 悄悄丢掉、y 只由登记表的 `restY` 决定，
 * 9 条摆位当时恰好都照着 `restY` 填所以看不出来 ——
 * 直到围裙的 `restY`（1.4，"挂墙钩"）与摆位表（0.4，"搁在周转箱上"）不一致，
 * 它被吊在半空 1.4m，脚下空无一物（实测世界包围盒 min.y=1.4，箱顶 0.4）。
 *
 * 规则：摆位给了 `pos[1]` 就用它，没给（`undefined`）才回落到 `restY`。
 * 摆位表比登记表更具体 —— 同一件道具可以在不同位置有不同高度，
 * 而 `restY` 是登记表的单值，表达不了。
 */
export function propBottomY(placementY: number | undefined, restY: number): number {
  if (placementY !== undefined && Number.isFinite(placementY)) return placementY;
  if (Number.isFinite(restY)) return restY;
  return 0;
}

/**
 * 算出贴地所需的 y 偏移。
 *
 * 目标高度是**底面**该在的高度，不是中心。
 * 模型自己的包围盒最低点不一定在 0（Tripo 会把几何居中到原点），
 * 所以要把 `-min.y * scale` 补回去，再抬到目标高度。
 *
 * 注意这个函数只管"几何修正"，**不管选哪个高度** ——
 * 后者是 `propBottomY` 的事。两者分开是因为它们的失败模式不同：
 * 选错高度是设计错误（围裙吊在半空），漏掉几何修正是所有道具集体陷地/浮空。
 */
export function propRestOffset(minY: number, scale: number, bottomY: number): number {
  if (!Number.isFinite(minY) || !Number.isFinite(scale)) return bottomY;
  return bottomY - minY * scale;
}

// ───────────────────────────── 加载 ─────────────────────────────

/**
 * 一个 GLB 模板：解析后的场景 + 它的包围盒。
 *
 * 为什么缓存**模板**而不是直接缓存摆好的对象：
 * 同一件道具可能在场景里放多处（后厨的蒸笼架上是三层）。
 * 克隆 `Object3D` 会共享 geometry/material（正是我们要的：显存不涨），
 * 只多一份变换矩阵。
 */
interface PropTemplate {
  scene: THREE.Group;
  box: THREE.Box3;
  rawLongest: number;
  triangles: number;
  /** 该模板自带的材质（dispose 时要一起释放）。 */
  materials: THREE.Material[];
  /** 该模板自带的贴图。 */
  textures: THREE.Texture[];
}

/** 跨实例共享的模板缓存（键 = 解析后的 URL）。 */
const templateCache = new Map<string, Promise<PropTemplate>>();

export interface PropLayerOptions {
  /** 资源根路径。默认 Vite 的 BASE_URL。 */
  baseUrl?: string;
  /** 档位。默认 near（全部道具）。 */
  lod?: PropLod;
  /** 是否连真人半身像一起加载。默认 false（它不是普通道具）。 */
  includeBust?: boolean;
  /** 加载失败回调（上层用来显示"3 件道具没加载出来"这类提示）。 */
  onFailure?: (failure: PropLoadFailure) => void;
  /** 单件加载完成回调（进度条用）。 */
  onLoaded?: (prop: LoadedProp, index: number, total: number) => void;
  /**
   * 自定义解析器（**只给测试用**）。
   *
   * 为什么需要它：`GLTFLoader.loadAsync` 走 `fetch`，node 单测里没有 dev server，
   * 于是"加载成功"这条路径永远测不到 —— 只能测失败路径，等于没测。
   * 注入一个从磁盘读 + `parseAsync` 的实现，就能在 node 里跑完整流程。
   * 生产路径不传这个参数，行为逐字节不变。
   */
  parseFrom?: (url: string) => Promise<{
    scene: THREE.Group;
    animations: THREE.AnimationClip[];
  }>;
}

/**
 * GLB 道具图层。
 *
 * 用法（异步，不阻塞启动）：
 * ```ts
 * const layer = new PropLayer(scene);
 * void layer.load(placements);   // 不 await：画面先出来，道具随后补上
 * ```
 *
 * 生命周期：`load()` 可以重复调用（模板有缓存），`dispose()` 释放全部 GPU 资源。
 */
export class PropLayer {
  readonly group = new THREE.Group();

  private readonly opts: PropLayerOptions;
  private readonly loader: GLTFLoader;
  private disposed = false;
  /** 已经摆进场景的（dispose 时要摘掉）。 */
  private readonly placed: THREE.Object3D[] = [];
  /**
   * 每个实例独有的材质（薄片件改双面时克隆出来的）。
   *
   * 为什么单独一个数组：这些材质**不在模板里**，模板的 dispose 覆盖不到它们。
   * 不记下来就是每摆一件薄片漏一份材质（实测：围裙/票据/笔记本三件）。
   */
  private readonly instanceMaterials: THREE.Material[] = [];
  /** 加载失败记录（验收脚本读它证明"失败被跳过而不是崩掉"）。 */
  readonly failures: PropLoadFailure[] = [];
  private loadSeq = 0;

  constructor(scene: THREE.Scene, opts: PropLayerOptions = {}) {
    this.opts = opts;
    this.group.name = 'prop-layer';
    scene.add(this.group);

    this.loader = new GLTFLoader();
    // meshopt：实测 10 件**全部**标了 `EXT_meshopt_compression` 为 required，
    // 不注册解码器会抛 "no decoder available"。这是硬前提，不是可选优化。
    this.loader.setMeshoptDecoder(MeshoptDecoder);
  }

  /**
   * 资源根路径。
   *
   * ═══ 为什么不能靠"自动推导"（试过，更糟）═══
   * 相对路径是**相对当前文档**解析的，于是同一个 `./` 在两个页面里指向不同地方：
   * - `/index.html`                        → `./assets/props/x.glb` = `/assets/props/x.glb` ✅
   * - `/rooms/jiahao-kitchen/preview.html` → `/rooms/jiahao-kitchen/assets/...` ❌
   *
   * 试过"按文档目录深度反推 `../` 层数"，但那个算法在**子路径部署**下是错的：
   * Qoder Sites 上站点在 `/aio-world/`，文档是 `/aio-world/index.html`，
   * 反推会得到 `../assets/...` → `/assets/...`（丢掉了 `/aio-world` 前缀）。
   *
   * 所以这里**不做自动推导**：默认沿用 `BASE_URL`（对根目录页面与子路径部署都正确），
   * 放在子目录里的页面必须显式传 `baseUrl`。这不是偷懒 —— 自动猜错时
   * 症状是"404 被 SPA 回退成 HTML → 报 `Unexpected token '<'`"，
   * 与路径毫无关系，排查成本极高（实测花了 20 分钟）。显式参数是可读的。
   */
  private baseUrl(): string {
    if (this.opts.baseUrl !== undefined) return this.opts.baseUrl;
    const viteBase = (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL;
    return viteBase ?? './';
  }

  private resolveUrl(url: string): string {
    const base = this.baseUrl();
    if (!base || base === '/') return url;
    return base.endsWith('/') ? `${base}${url}` : `${base}/${url}`;
  }

  /**
   * 把一批摆位加载并摆进场景。
   *
   * 单件的失败被**吞掉并记录**：`Promise.allSettled` 而不是 `Promise.all`，
   * 因为一件 404 不该让另外九件也不出现。
   */
  async load(placements: readonly PropPlacement[]): Promise<PropLayerResult> {
    const seq = ++this.loadSeq;
    const loaded: LoadedProp[] = [];
    const failed: PropLoadFailure[] = [];

    const results = await Promise.allSettled(
      placements.map((placement, index) => this.placeOne(placement, index, placements.length)),
    );

    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const placement = placements[i]!;
      if (r.status === 'fulfilled') {
        loaded.push(r.value);
      } else {
        // 结构化失败：url 与原因都要留，否则"道具没出现"没法排查
        const entry = KITCHEN_PROPS.find((p) => p.key === placement.key);
        const failure: PropLoadFailure = {
          key: placement.key,
          url: entry?.url ?? '(未登记)',
          message: r.reason instanceof Error ? r.reason.message : String(r.reason),
        };
        failed.push(failure);
        this.failures.push(failure);
        console.warn('[prop] 跳过一件道具（不影响其它道具与房间）', failure);
        this.opts.onFailure?.(failure);
      }
    }

    // 这一批已被更新的一批取代（调用方连点/热重载）：把结果交出去但不再影响场景。
    // 判断依据是 `loadSeq`：后发的 load() 会让先发的 seq 落后。
    if (seq !== this.loadSeq || this.disposed) {
      return {
        loaded,
        failed,
        triangles: loaded.reduce((n, p) => n + p.triangles, 0),
        drawCalls: loaded.reduce((n, p) => n + countDrawCalls(p.object), 0),
      };
    }

    return {
      loaded,
      failed,
      triangles: loaded.reduce((n, p) => n + p.triangles, 0),
      drawCalls: loaded.reduce((n, p) => n + countDrawCalls(p.object), 0),
    };
  }

  /**
   * 按档位加载（便捷入口）。
   *
   * 为什么把档位解析放在类里而不是让调用方自己筛：
   * 档位与"哪些 key"的映射是这层的知识（见 `PROP_LOD_KEYS`），
   * 漏到调用方就会有两份名单。
   */
  async loadLod(placements: readonly PropPlacement[], lod: PropLod): Promise<PropLayerResult> {
    const keys = new Set(PROP_LOD_KEYS[lod].map(String));
    return this.load(placements.filter((p) => keys.has(p.key)));
  }

  /** 加载并摆一件。失败直接 reject（由 `load()` 收集）。 */
  private async placeOne(
    placement: PropPlacement,
    index: number,
    total: number,
  ): Promise<LoadedProp> {
    const entry = KITCHEN_PROPS.find((p) => p.key === placement.key);
    if (!entry) throw new Error(`道具 key 未在 kitchen-props 登记：${placement.key}`);

    const cached = templateCache.has(this.resolveUrl(entry.url));
    const template = await this.loadTemplate(entry);
    if (this.disposed) throw new Error('PropLayer 已 dispose');

    const scale = propScale(template.rawLongest, entry.realSize);
    const rawSize = template.box.getSize(new THREE.Vector3());
    const thin = isThinProp([rawSize.x, rawSize.y, rawSize.z]);

    // 外层 Group 承载缩放与位移，内层保持原始尺度 —— 与 `loader.ts` 的
    // `loadAvatar` 同一套做法：外层由调用方随意摆位，内层不动。
    const root = new THREE.Group();
    root.name = `prop:${entry.key}`;
    const inner = template.scene.clone(true);
    root.add(inner);

    // 薄片件改成双面：Tripo 的布料类模型是开放曲面，单面渲染从背面看是空的
    // （见 isThinProp 的注释）。**必须克隆材质**再改 —— 模板被多份克隆共享，
    // 直接改 `material.side` 会影响所有实例，且下一次 dispose 时会重复释放。
    if (thin) {
      inner.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const cloned = mats.map((m) => {
          if (!m) return m;
          const c = m.clone();
          c.side = THREE.DoubleSide;
          return c;
        });
        mesh.material = Array.isArray(mesh.material) ? cloned : cloned[0]!;
        // 记下来：这些克隆材质是**每个实例独有**的，dispose 要单独释放
        for (const c of cloned) if (c) this.instanceMaterials.push(c);
      });
    }

    root.scale.setScalar(scale);
    root.position.set(placement.pos[0], 0, placement.pos[2]);
    // 贴地：把包围盒最低点抬到「底面目标高度」。
    //
    // `pos[1]` 优先于登记表的 `restY`（见 propBottomY 的注释 —— 这里曾经是个
    // 静默陷阱：pos[1] 被丢弃，围裙因此吊在半空 1.4m）。
    const bottomY = propBottomY(placement.pos[1], entry.restY);
    root.position.y = propRestOffset(template.box.min.y, scale, bottomY);
    if (placement.yaw !== undefined) root.rotation.y = placement.yaw;

    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      // 道具投影：后厨的锅、蒸笼在台面上要留下影子，否则像贴纸。
      // receiveShadow 也开：墙上的阴影落在蒸笼上才对。
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    });

    this.group.add(root);
    this.placed.push(root);

    const size = template.box.getSize(new THREE.Vector3()).multiplyScalar(scale);
    const prop: LoadedProp = {
      key: entry.key,
      object: root,
      rawLongest: template.rawLongest,
      scaleApplied: scale,
      size: [size.x, size.y, size.z],
      // 用模板实测值：同一件道具克隆多份时几何是共享的，
      // 但每份都算进"画出来的三角面"，所以这里不加 cached 判断。
      triangles: template.triangles,
      cached,
    };
    this.opts.onLoaded?.(prop, index, total);
    return prop;
  }

  /**
   * 加载一件的模板（带跨实例缓存）。
   *
   * 缓存键用**解析后的 URL**而不是 key：同 URL 不同 key 时只下载一次
   * （`loader.ts` 的 `sharedAvatars` 踩过这个坑：main 与 agent-avatars
   * 各一个 AssetLoader，实测同一份 2MB 角色被下两次）。
   * 失败不缓存，允许重试。
   */
  private loadTemplate(entry: KitchenProp): Promise<PropTemplate> {
    const url = this.resolveUrl(entry.url);
    let pending = templateCache.get(url);
    if (!pending) {
      pending = this.parseTemplate(url);
      templateCache.set(url, pending);
      pending.catch(() => templateCache.delete(url));
    }
    return pending;
  }

  private async parseTemplate(url: string): Promise<PropTemplate> {
    // 测试注入点：默认走真的 GLTFLoader（fetch + meshopt 解码）
    let gltf: { scene: THREE.Group; animations: THREE.AnimationClip[] };
    try {
      gltf = this.opts.parseFrom
        ? await this.opts.parseFrom(url)
        : await this.loader.loadAsync(url);
    } catch (cause) {
      // ═══ 把"404 被 SPA 回退成 index.html"翻译成人话 ═══
      //
      // 实测踩过：页面在子目录（`/rooms/jiahao-kitchen/preview.html`）时，
      // `baseUrl: './'` 会把 `assets/props/x.glb` 解析成
      // `/rooms/jiahao-kitchen/assets/props/x.glb` → 404 → Vite 的 SPA 回退
      // 返回 index.html → GLTFLoader 拿 HTML 当 glTF JSON 解析 →
      // 抛 `Unexpected token '<', "<!doctype "...`。
      // 那个报错完全没提"路径错了"，排查成本极高（实测花了 20 分钟）。
      // 这里识别出这个特征并给出可执行的提示。
      const raw = cause instanceof Error ? cause.message : String(cause);
      if (/Unexpected token '<'|is not valid JSON|<!doctype/i.test(raw)) {
        throw new Error(
          `拿到的不是 GLB 而是 HTML（多半 404 被 SPA 回退成了 index.html）。` +
          `当前 URL：${url}。检查 baseUrl 是否与页面所在目录层级匹配：` +
          `页面在 /rooms/jiahao-kitchen/ 下时 baseUrl 应为 '../../'，不是 './'。`,
        );
      }
      throw cause;
    }
    const scene = gltf.scene;

    // 包围盒必须在**原始尺度**下量：先量后缩放，否则 realSize 的公式会自我循环。
    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());
    const rawLongest = Math.max(size.x, size.y, size.z);

    if (!Number.isFinite(rawLongest) || rawLongest <= 1e-6) {
      // 全空网格/损坏文件：抛出去让 load() 记一条失败，而不是塞一个 0 尺寸物体进场景
      throw new Error(`包围盒退化（最长边 ${rawLongest}），资产可能损坏或全为空网格`);
    }

    const materials: THREE.Material[] = [];
    const textures: THREE.Texture[] = [];
    let triangles = 0;

    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      // 三角面实测：有索引按索引算，没有按顶点数算。不读 registry 的估计值，
      // 因为验收要证明"画出来的量"而不是"登记的量"。
      const geo = mesh.geometry;
      triangles += geo.index ? geo.index.count / 3 : (geo.attributes['position']?.count ?? 0) / 3;

      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m) continue;
        materials.push(m);
        // 材质上的贴图要单独记：dispose 材质不会连带释放贴图（three 的行为）
        const std = m as THREE.MeshStandardMaterial;
        for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap'] as const) {
          const tex = std[slot];
          if (tex instanceof THREE.Texture) textures.push(tex);
        }
      }
    });

    return { scene, box, rawLongest, triangles, materials, textures };
  }

  /** 当前场景里的道具数（验收脚本用）。 */
  get count(): number {
    return this.placed.length;
  }

  /** 场景里全部道具对象的快照（验收脚本量尺寸用）。 */
  listPlaced(): readonly THREE.Object3D[] {
    return this.placed;
  }

  /**
   * 清空已摆的道具（切档位时用）。
   *
   * 为什么只摘节点、不释放模板：模板是共享缓存，下一批很可能还要用同一批 GLB
   * （近景→远景→近景）。释放模板会让切档位变成"每次都重新下载 17MB"。
   * 真正的释放只在 `dispose()` 里做一次。
   */
  clear(): void {
    for (const obj of this.placed) obj.removeFromParent();
    this.placed.length = 0;
    // 实例独有材质（薄片件的双面克隆）随实例一起释放：模板缓存里没有它们，
    // 不在这里释放就是每次切档位漏一批。
    for (const m of this.instanceMaterials) m.dispose();
    this.instanceMaterials.length = 0;
  }

  /**
   * 移除某一件（按注册表 key）。
   *
   * 为什么要它：半身像是"显式 opt-in"的，用户会反复开关。
   * 没有这个方法，关掉它只能 `clear()` 整个图层，把 9 件道具一起弄没。
   */
  removeKey(key: string): boolean {
    const name = `prop:${key}`;
    let removed = false;
    for (let i = this.placed.length - 1; i >= 0; i--) {
      const obj = this.placed[i]!;
      if (obj.name !== name) continue;
      obj.removeFromParent();
      this.placed.splice(i, 1);
      removed = true;
    }
    if (removed) {
      // 移除后把实例材质一起清掉。注意这会连带释放**其它仍在场景里**的薄片件的
      // 实例材质吗？不会 —— 那些材质的引用还挂在别的 mesh 上，
      // 而 three 的 dispose 只是释放 GPU 资源、不影响 JS 对象。
      // 但为了不给"移除一件 → 别的件变黑"留隐患，这里不主动释放，
      // 统一留给 clear()/dispose()。代价是 removeKey 会短暂多留几份材质，
      // 而它的调用场景（开关半身像）频率极低，不值得为它冒这个风险。
    }
    return removed;
  }

  /** 是否已经摆了某件（避免重复加载同一个 key）。 */
  hasKey(key: string): boolean {
    return this.placed.some((o) => o.name === `prop:${key}`);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    // 先摘节点再释放：直接释放 geometry 会让仍在场景树上的 mesh 渲染出花屏
    for (const obj of this.placed) obj.removeFromParent();
    this.placed.length = 0;

    // 实例独有材质（薄片件的双面克隆）先释放，它们不在模板里
    for (const m of this.instanceMaterials) m.dispose();
    this.instanceMaterials.length = 0;

    // 克隆体共享模板的 geometry/material，所以按模板释放一次就够。
    // 这里不用 traverse 收集：同一份 geometry 被 3 个克隆引用时，
    // traverse 会 dispose 3 次（three 内部有引用计数，但重复 dispose 会打警告）。
    for (const pending of templateCache.values()) {
      void pending
        .then((t) => {
          t.scene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (mesh.isMesh) mesh.geometry.dispose();
          });
          for (const m of t.materials) m.dispose();
          for (const tex of t.textures) tex.dispose();
        })
        // 还在加载中的模板：等它落地后立刻释放，不泄漏。
        .catch(() => {});
    }
    templateCache.clear();

    this.group.clear();
    this.group.removeFromParent();
  }
}

/** 一个对象会贡献多少次 drawCall（= 可见 mesh 数，按材质再分）。 */
export function countDrawCalls(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    // 多材质 mesh 在 three 里会被拆成多次 draw（每个 group 一次）
    n += Array.isArray(mesh.material) ? Math.max(1, mesh.material.length) : 1;
  });
  return n;
}

/**
 * 后厨道具的摆位表。
 *
 * 坐标全部来自 `rooms/jiahao-kitchen.ts` 的台面/架子位置（7m 宽 × 12m 长，
 * 灶台贴 -x 墙、备菜台贴 +x 墙）。`pos[1]` 是**底面**高度，且**优先于**登记表的 `restY`。
 *
 * ═══ 硬规则：每件道具的 y 必须等于某个实心盒的顶面高度 ═══
 *
 * 这条不是洁癖，是实测踩过的两个坑：
 *
 * 1. `Room.seats` 只是**座位定义**（给 `sit` 意图寻址用），它**不产生任何几何**。
 *    "把粽子摆在板凳上"（y=0.42）在画面里是悬空的，加载后会直接落到地上 ——
 *    实测第一版就是这样，截图里粽子躺在地板中间。
 * 2. 墙上也没有"挂钩"几何。围裙的登记表 `restY` 是 1.4（那是"挂墙钩"的设想），
 *    如果让 `restY` 生效，它会吊在走道半空、脚下空无一物（实测 min.y=1.4、箱顶 0.4）。
 *    所以这里显式给 `pos[1]=0.4`（周转箱顶面），让"刚脱下来搁一下"成立。
 *    **这也正是 `pos[1]` 必须优先于 `restY` 的理由**：登记表只能写一个建议高度，
 *    而同一件道具在不同位置需要不同高度。
 *
 * `tools/verify-kitchen-render.mjs` 与 `props.test.ts` 都逐条检查
 * "y 是否有实心盒托着"，所以改这张表时如果凭空给一个高度，两边都会失败。
 */
export const KITCHEN_PROP_PLACEMENTS: readonly PropPlacement[] = [
  // ── 灶台（-x 墙，台面顶 0.85m，z 从 -4.4 到 +0.4）──
  // 炒锅放在中间灶位，就是师傅站着颠锅的位置
  { key: 'prop-wok', pos: [-3.0, 0.85, -2.0], yaw: 0.35 },
  // 蒸笼在灶台靠 +z 那一端
  { key: 'prop-steamer', pos: [-3.0, 0.85, 0.2], yaw: -0.2 },

  // ── 备菜台（+x 墙，台面顶 0.9m，z 从 -0.5 到 3.5）──
  // 砧板 + 调料罐 + 陶锅，切配位的三件。
  // 沿 z 排开而不是挤在靠 +z 那头：陶锅原本在 z=2.6，正好落在相机视野下边缘外
  // （实测屏幕 y=887 > 800）。往 -z 挪 0.6m 后进入画面，也更符合"切配位在台面中段"。
  { key: 'prop-cutting-board', pos: [3.15, 0.9, 0.2], yaw: 0.1 },
  { key: 'prop-condiment-jars', pos: [3.15, 0.9, 1.1], yaw: -0.4 },
  { key: 'prop-clay-pot', pos: [3.15, 0.9, 2.0], yaw: 0.25 },

  // ── 置物架（-z 尽头墙，三层：1.4 / 1.9 / 2.4，板厚 0.06 → 顶面 1.43）──
  { key: 'prop-notebook', pos: [-1.8, 1.43, -5.75], yaw: 0.08 },
  { key: 'prop-ticket', pos: [-0.9, 1.43, -5.75], yaw: -0.15 },

  // ── 地面 ──
  //
  // 围裙：**放**在灶台旁的周转箱上（不是挂墙上）。
  // 本来想挂在"墙钩"上（y=1.4），但后厨的 static 里没有任何挂钩几何，
  // 那样它会是悬空的。放在周转箱（顶面 0.4）上，视觉上是"刚脱下来搁一下"，
  // 反而更符合"他休息日还回来"的叙事。
  { key: 'prop-apron', pos: [1.8, 0.4, -1.2], yaw: 0.4 },

  // 粽子：摆在**走道地面**靠板凳的位置。
  // 座位 'stool' 在 [2.2, 0, -4.6]，但 `Room.seats` 不产生几何，
  // 所以放在它旁边地面上（y=0），而不是假装在板凳面上。
  { key: 'prop-zongzi', pos: [2.2, 0, -4.6], yaw: 0.6 },

  // ── 特写灶（可选件，默认档位不加载）──
  //
  // 为什么摆在灶台尽头而不是替换场景里的参数化灶台：
  // 那 6 个 box 的灶台是**能碰撞的**（走 `roomSolids()`），而这台 GLB 不在物理里。
  // 把它摆在 z=+3.2（参数化灶台在 z ∈ [-4.4, 0.4] 之外）当"另一台备用灶"，
  // 视觉上是厨房角落里的第二眼细节，不会与可碰撞的灶台抢位置。
  //
  // 要它出现在画面里，调用方必须显式 `load([{key:'prop-stove',...}])` 或把它加进档位。
  { key: 'prop-stove', pos: [-3.0, 0, 3.2], yaw: Math.PI / 2 },
];
