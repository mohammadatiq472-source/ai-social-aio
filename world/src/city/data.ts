export type Point2 = [number, number];

/**
 * 建筑用途。来自 ident 的 OSM `building`/`amenity`/`tourism` 标签（由
 * `build_city.py#kind_from_osm` 映射）或人工核验的 overrides；驱动形体语法。
 * `'other'` 是明确兜底：**不知道就写 other，不猜**。
 */
export const BUILDING_KINDS = [
  'office', 'residential', 'hotel', 'mall', 'civic',
  'education', 'medical', 'industrial', 'transport', 'other',
] as const;

export type BuildingKind = typeof BUILDING_KINDS[number];

/**
 * 形体分段（`CityMassing.tiers` 的一层）：`bottom`–`top` 高度区间内，
 * 本楼轮廓按 `scale` 水平缩放、按 `rotate`（度）绕中心旋转。
 *
 * 分段必须**从下往上连续覆盖 [0, height]**（校验器按这个断言），
 * 这样渲染层只按段拼，不需要处理空洞或重叠。
 */
export interface CityMassingTier {
  /** 段底高度（米）。 */
  bottom: number;
  /** 段顶高度（米），下一段的 bottom 必须等于它。 */
  top: number;
  /** 水平比例：相对本楼真实轮廓（0.3–2.0）。 */
  scale: number;
  /** 绕中心旋转（度，正=逆时针）；缺省 0。 */
  rotate?: number;
}

/**
 * 形体微调（人工/照片分析核验，见 `docs/world/建筑识别与重建-总计划.md` §2.3，
 * v2 由 `overrides/landmarks.json` version 2 提供）。
 *
 * 只有少数核心地标写它；其余楼由 `stableHash(building.id)` + `kind` 生成（§2.5）。
 * 全是**相对量**：`scale` 相对本楼真实轮廓，高度是米。**旧数据没有这个字段。**
 */
export interface CityMassing {
  /** 数据来源标记（`photo` / `manual` …）；只用于溯源，渲染不分派。 */
  source?: string;
  /** 分段形体，从下到上覆盖 [0, height]。 */
  tiers?: CityMassingTier[];
  /** 塔冠：形态名 + 高度 + 顶部水平比例。`height: 0` 表示没有塔冠。 */
  crown?: { form: string; height: number; scale: number };
  /** 桅杆/尖顶：高度与半径（米）。`height: 0` 表示没有桅杆。 */
  spire?: { height: number; radius: number };
  /** 整体扭转：总角度（度）与从第几段（0 起）开始扭。`totalDeg: 0` 表示不扭，`fromTier` 可省。 */
  twist?: { totalDeg: number; fromTier?: number };
  /** 竖向翼片/肋：条数与挑出深度（米）。`count: 0` 表示没有翼片。 */
  fin?: { count: number; depth: number };
  /**
   * 屋顶设备里的桅杆/擦窗机开关。缺省 = 按用途（办公 >200m 给）；`false` 明确不要。
   * 春笋这类"收分到针尖"的塔：锥顶上加一根桅杆是错的，所以数据里关掉。
   */
  roofMast?: boolean;
  /** 人读备注；不参与渲染。 */
  notes?: string;
}

/**
 * 出界天际线地标：**纯视觉远景层**，允许坐标越出 scene 的 5000m 上限（到 ±8000m），
 * **不参与碰撞**（玩家永远走不到那里，它只是画面里的背景楼）。
 *
 * 为什么单独一层而不是塞进 `buildings[]`：`buildings[]` 是"脚下这片地"的碰撞与
 * 几何来源，塞进一栋 6km 外的楼会让射线/出生点/切瓦片全部跟着变。赛格广场、
 * 深业上城、大疆天空之城这类楼在样区外，但站在样区里能看见它们。
 *
 * 本轮只定 schema（生成器还没产出）；缺这个字段的旧数据逐字通过。
 */
export interface CitySkylineLandmark {
  id: string;
  name: string;
  height: number;
  /** 平面中心 [x, z]，米；允许 |x|,|z| ≤ 8000。 */
  center: [number, number];
  rings: Point2[][];
  /** 形体微调（与 `CityBuilding.massing` 同一套形状与校验）。 */
  massing?: CityMassing;
}

/**
 * 立面参数（v3.1）：参考图取色 + `kind` 默认值给出的"这栋楼的立面长什么样"。
 *
 * 全部可选：旧数据没有这个字段，几何侧按现有 3 色调 + 3.2m bay 走。
 * 只有 override 命中的地标会写它（21 栋量级），12k 栋普通楼由 `stableHash` 定。
 */
export interface CityFacade {
  /** 立面基色（sRGB 0..1 三元组）：由参考图取色得到，缺省走现有的 3 色调。 */
  palette?: [number, number, number];
  /** 幕墙 bay：水平开间（米），缺省 3.2。 */
  bay?: number;
  /** 竖鳍密度（每 bay 几道），缺省 0。 */
  fins?: number;
  /** 首层带高度（米），缺省 4.5；0 = 不做首层带。 */
  groundband?: number;
  /** 入口朝向（弧度，0=+x），缺省 undefined = 由几何侧按最近道路算。 */
  entranceYaw?: number;
}

/**
 * 一栋建筑的室内（v3.2，口袋房间）。
 *
 * 实现方式是"把内部空间放在场景下方的独立坐标系，进入时淡入传送"：
 * `room.rings` 是**房间局部米制**轮廓，`spawn` 也是房间局部坐标（不是世界坐标）。
 * `portal` 是世界米制的门口（`center` + `radius` + 法向 `yaw`），玩家走到门口触发。
 * 本轮只有 schema；生成器还没产出 interiors[]。
 */
export interface CityInteriorPortal {
  /** 门口中心（世界米制）。 */
  center: [number, number];
  /** 触发半径（米）。 */
  radius: number;
  /** 门口法向（弧度，0=+x）。 */
  yaw: number;
}

export const RM_INTERIOR_TEMPLATES = ['office', 'auditorium', 'teahouse'] as const;
export type RmInteriorTemplate = (typeof RM_INTERIOR_TEMPLATES)[number];

export interface CityInteriorRoom {
  /** 房间轮廓（**房间局部**米制，可多环：外环 + 洞）。 */
  rings: Point2[][];
  /** 房间净高（米）。 */
  height: number;
  /** 风格，决定材质与家具模板。 */
  style: 'lobby' | 'hall' | 'reading' | 'gallery';
  /** Batch 3（rm_*）室内模板，可选；缺省时保持既有风格行为。 */
  template?: RmInteriorTemplate;
}

/**
 * 室内家具模块 id 的合法形态（2026-12-09 W-005；Batch 3 扩展 `rm_`）。
 *
 * 前缀必须与 `interior.ts#INTERIOR_FURNITURE_PREFIXES` 一致：`of_`（腾讯滨海办公层，T-139）、
 * `zsml_`（中山纪念图书馆，W-004，原正则 `/^(?:of_|zsml_)[a-z0-9_]+$/`）与 `rm_`（Batch 3 室内套件）。
 * **这里是校验侧的唯一副本**——`data.ts` 是纯数据/校验
 * 模块，不 import `interior.ts`（避免循环依赖），所以只能各留一份；新增前缀时两处一起改，
 * 并且 `verify-zsml-wired.py` 的 S8 会断言两边都在。
 */
const INTERIOR_FURNITURE_MODULE = /^(?:of_|zsml_|rm_)[a-z0-9_]+$/;

/** 房间里的一件 Blender 家具（T-139）。坐标是房间局部米制，与 `spawn` 同一坐标系。 */
export interface CityInteriorFurniture {
  /** kit 注册表里的模块 id（`of_` / `zsml_` 前缀，见 `interior.ts#isInteriorFurniture`）。 */
  module: string;
  x: number;
  z: number;
  /**
   * 绕 Y 轴弧度（0 = 正面 +Z）。
   */
  yaw: number;
  /**
   * 房间局部高度（米），缺省 = 地板（0）。
   *
   * 2026-12-09 W-005：通高书架的书要落在**层板**上，不是地板。
   * `zsml_stack_tall` 的 6 层层板顶面在 y = 0.13 / 0.5783 / 1.0267 / 1.475 / 1.9233 / 2.3717，
   * 不给这个字段的话所有书都堆在书架脚下。
   */
  y?: number;
}

export interface CityInterior {
  /** 对应 `buildings[].id`（进入哪个门由它在世界里的位置决定）。 */
  buildingId: string;
  /** 世界米制的门口。 */
  portal: CityInteriorPortal;
  /** 房间（局部坐标）。 */
  room: CityInteriorRoom;
  /** 房间内出生点（房间局部坐标 [x, z]）。 */
  spawn: [number, number];
  /** 房间里的家具（T-139，可选；没有就是空房间）。 */
  furniture?: CityInteriorFurniture[];
}

/**
 * 导航面板用地标条目（v3.3）。
 *
 * 为什么单独一段：瓦片场景（南山/wide）的 `data.buildings` 是空的——楼在 tiles 里，
 * 索引没有逐楼清单，导航面板只能读到 2 条。生成器把"具名 + 高"的前 80 栋压成这一份
 * 轻量清单（约 60B/条），单 JSON 场景写 `data.navLandmarks`，瓦片场景写进 `index.json`。
 *
 * `x`/`z` 是楼体外轮廓质心（场景局部米制），不是门/出生点。
 */
export interface CityNavLandmark {
  id: string;
  name: string;
  height: number;
  kind?: BuildingKind;
  x: number;
  z: number;
}

/**
 * 一栋建筑。
 *
 * v2（2026-11-23）新增的 `nameEn`/`kind`/`levels`/`massing` **全部可选**：
 * 旧数据（福田/南山 v1 产物）一个字段都不带，必须逐字通过校验。
 * `name` 只写**真实建筑名**（ident/overrides），不写生成器猜的名字。
 *
 * `heightSource` 新增 `'osm'`（高度取自 OSM `height` 标签）与 `'override'`
 * （人工 overrides 给的高度），旧值 `'estimate'`（GloBFP 模型估高）与
 * `'ctbuh'`（公开资料核验）语义不变。
 *
 * 2026-12-09 新增 `'official'`：`build-city/overrides/landmarks.json` 里写的是**官方公布**的高度
 * （中山纪念图书馆 31.5m = 7 层 × 4.5m）。生成器原样写进瓦片，而这里以前不认这个值——
 * 结果含该楼的整片瓦片（`zhongshan/tiles/5_10.json`）在浏览器里解析抛错、连挂 3 次后被停用，
 * 那一片的楼和路整片消失（`verify-city-tiles.py` 抓到的 7 个 FAIL 之一）。
 */
export interface CityBuilding {
  id: string;
  name?: string;
  /** 英文名（OSM `name:en` / 公开资料）；只写真实名字。 */
  nameEn?: string;
  height: number;
  heightSource: 'estimate' | 'ctbuh' | 'osm' | 'override' | 'official';
  /** 用途；缺省时渲染层按 `'other'` 处理。 */
  kind?: BuildingKind;
  /** 楼层数（OSM `building:levels`）；有它就能算真实层高。 */
  levels?: number;
  /** 地标形体微调；只有 overrides 会写（v2 起是 tiers/crown/spire/twist/fin 形态）。 */
  massing?: CityMassing;
  /** 立面参数（v3.1）：只有 override 命中的地标会写，旧数据没有这个字段。 */
  facade?: CityFacade;
  rings: Point2[][];
}

/**
 * 程序化壳体（春茧/体育馆这类"没有楼体、只有壳"的地标）。
 *
 * 纯视觉参数：`center` 是壳在局部米制下的平面中心，`radii` 是椭圆的半轴（米），
 * `height` 是壳顶高度。**壳不参与碰撞**（见 runtime.ts），坐标必须来自真实轮廓
 * （生成器按两馆轮廓的并集包围盒算），手填会被 `test_city.py` 的几何测试抓到。
 */
export interface CityShell {
  /** 平面中心 [x, z]，米。 */
  center: [number, number];
  /** 平面椭圆半轴 [rx, rz]，米。 */
  radii: [number, number];
  /** 壳顶高度，米。 */
  height: number;
  /** 每族肋条数（两族交叉成菱形网格）；缺省见 `geometry.ts#SHELL.ribs`。 */
  ribs?: number;
}

/**
 * 一座空中连廊（腾讯滨海这类"双塔 + 连桥"的地标）。
 *
 * 纯视觉参数：`from`/`to` 是两栋楼的 `CityBuilding.id`，**几何由这两栋楼的真实轮廓算**，
 * 不手填跨度与朝向（手填会把桥架在楼外或穿墙）。`floors` 是公开资料里的楼层区间，
 * 高度由两塔各自的层高换算，取较低那栋的顶面——桥不能比矮塔还高。
 *
 * 连廊**不参与碰撞**（见 runtime.ts）：本版没有室内，玩家不该被一条悬空的桥挡住。
 */
export interface CityBridge {
  /** 连廊名（公开资料里的「文化/健康/知识连接层」）。 */
  name: string;
  /** 一端所在建筑 id。 */
  from: string;
  /** 另一端所在建筑 id。 */
  to: string;
  /** 公开资料给的楼层区间 [首层, 末层]，从 1 起数。 */
  floors: [number, number];
  /** 桥面宽（沿连廊横向），米。 */
  width: number;
}

/**
 * 连廊一端那栋楼的最小轮廓副本。
 *
 * **为什么需要它**：单 JSON 里双塔就是 `buildings[]` 的普通条目，按 id 一查就有；
 * 但瓦片模式下每片只有本片建筑，`CityScene.data` 由索引拼出、没有逐楼清单，
 * 于是 `bridgeSpans()` 在瓦片路径会找不到两端。索引带上这两栋楼的轮廓即可，
 * 只多 2 栋 × 11 点，却让两条路径共用同一份几何推导。
 */
export interface CityBridgeEnd {
  id: string;
  name?: string;
  height: number;
  /**
   * 楼层数（OSM `building:levels`）。有它就用 `height / levels` 算真实层高；
   * 缺省时按 4.9m 的通用层高推楼层数——那只是兜底，会把 38 层的塔推成 40 层。
   */
  levels?: number;
  rings: Point2[][];
}

/**
 * 大屋顶（深圳市民中心「大鹏展翅」这类沿长轴的双拱曲面）。
 *
 * 纯视觉参数：`center` 是平面中心，`halfLength`/`halfWidth` 是半轴，
 * `height` 是拱顶、`eaveHeight` 是檐口。**不参与碰撞**（屋顶在 60m 高）。
 *
 * 事实来源：屋盖长 486m、面积 6.3 万㎡（人民网）；建筑总长 435m、最大宽 145m（维基）。
 * 屋盖比建筑长是因为两端出檐——数据里 `halfLength` 用屋盖的半长。
 */
export interface CityRoofWave {
  /** 平面中心 [x, z]，米。 */
  center: [number, number];
  /** 长轴半长（米）。 */
  halfLength: number;
  /** 短轴半宽（米）。 */
  halfWidth: number;
  /** 拱顶高度（米，相对地面）。 */
  height: number;
  /** 檐口高度（米，相对地面）。 */
  eaveHeight: number;
  /** 长轴朝向（弧度）：0 = 沿 +x。 */
  yaw?: number;
}

/**
 * 一个明确核验过的地标。
 *
 * `kind` 缺省 = `'taper'`：带 `profile`（[高度m, 水平比例] 收分曲线）的塔楼，旧数据全是这一种。
 * `kind: 'shell'`：没有楼体，只有 `shell` 描述的程序化壳体，`profile` 可以不写。
 * `kind: 'towers'`：双塔 + 空中连廊（腾讯滨海），楼体照常是普通建筑，`bridges` 是连廊。
 * `kind: 'roofWave'`：大屋顶（市民中心），楼体照常是普通建筑，`roofWave` 是屋盖。
 */
export interface CityLandmark {
  id: string;
  name: string;
  height: number;
  /** 收分曲线；`kind: 'shell'` / `'towers'` / `'roofWave'` 没有楼体收分，这个字段可省。 */
  profile?: [number, number][];
  /** 地标形态：收分塔（默认）、程序化壳体、双塔连廊、或大屋顶。 */
  kind?: 'taper' | 'shell' | 'towers' | 'roofWave';
  /** `kind: 'shell'` 时的壳体参数。 */
  shell?: CityShell;
  /** `kind: 'towers'` 时的空中连廊清单（1–4 座）。 */
  bridges?: CityBridge[];
  /** `kind: 'towers'` 时连廊两端那几栋楼的轮廓（瓦片路径必需，单 JSON 可省）。 */
  ends?: CityBridgeEnd[];
  /** `kind: 'roofWave'` 时的大屋顶参数。 */
  roofWave?: CityRoofWave;
}

/** 入口雨棚：位置、尺寸与可选文字牌；没有就不建。 */
export interface CityCanopy {
  x: number;
  z: number;
  width: number;
  depth: number;
  height: number;
  label?: string;
}

/** 独立路牌（不挂在 placements 上）；没有就不建。 */
export interface CitySign {
  text: string;
  x: number;
  z: number;
  yaw: number;
  width: number;
}

/** 水面（深圳湾/内湖）：只渲染，不参与碰撞；rings 是局部米制多边形。 */
export interface CityWater {
  rings: Point2[][];
  /** 水面高度，默认 -0.1（略低于地面，避免与铺装/道路 z-fighting）。 */
  level?: number;
}

/** 绿地类型：草地 / 林地（含灌木）/ 花坛（含花园）。 */
export type CityGreenKind = 'grass' | 'forest' | 'flowerbed';

/**
 * 绿地多边形（OSM landuse=grass/forest/flowerbed 等）：只渲染，不参与碰撞。
 * `rings[0]` 是外环、其余是洞（生成器已让出建筑/车行道/水面）。旧数据没有这个字段。
 */
export interface CityGreen {
  id: string;
  kind: CityGreenKind;
  rings: Point2[][];
}

export type CityElevatedKind = 'bridge' | 'tunnel';

/**
 * 高架桥/隧道（`layer≠0`、`bridge=yes`、`tunnel=yes` 的道路）。
 *
 * 为什么单独一层而不是并进 `roads[]`：`roads[]` 是"贴地可走"的车道，参与路面/人行道
 * 几何与碰撞；高架是另一个高度上的结构，混进去会让路面几何与碰撞全部错位。
 * 本轮只做**纯视觉桥体**（桥面 + 栏杆 + 桥墩），隧道只留数据不渲染。
 */
export interface CityElevated {
  id: string;
  name?: string;
  kind: CityElevatedKind;
  /** 桥面（隧道为负）相对地面的高度，米。 */
  deckY: number;
  /** 桥面宽度，米。 */
  width: number;
  /** 中心线（局部米制），至少 2 点。 */
  points: Point2[];
}

export interface CityRoad {
  id: string;
  width: number;
  walkway: boolean;
  points: Point2[];
}

export interface StreetPlacement {
  kind: 'tree' | 'lamp' | 'bench' | 'sign';
  x: number;
  z: number;
  yaw: number;
  /** sign 类零件的文字；缺省时用通用占位，不写死某条街名。 */
  label?: string;
}

export interface CityStreet {
  pavingHeight: number;
  paving: Point2[][][];
  placements: StreetPlacement[];
  canopy?: CityCanopy;
  signs?: CitySign[];
}

/**
 * 跨海大桥（深圳湾公路大桥这类"没有楼、只有一条弯曲轴线"的地标）。
 *
 * `axis` 是 OSM 真实中心线（局部米制，从北往南），`deckHeight` 是桥面中心线离水面高度，
 * `deckWidth` 是桥面宽。**塔与主跨不在这里写死**：运行时按 `spans` 沿轴线布置，
 * 这样换桥/换场景不用改代码。
 */
export interface CitySeaBridge {
  id: string;
  name: string;
  /** 桥面中心线（局部米制，[x, z]），从北往南，至少 2 点。 */
  axis: Point2[];
  /** 桥面中心线离水面高度（米）。 */
  deckHeight: number;
  /** 桥面宽（米）。 */
  deckWidth: number;
  /** 通航孔主跨（米）：每个元素一个主跨，塔立在主跨中点。 */
  spans?: number[];
  /** 塔顶高出桥面的高度（米）；缺省见 `SEA_BRIDGE.towerHeight`。 */
  towerHeight?: number;
  /** 沿轴线的总长（米），由生成器写；运行时只用它做自检。 */
  length?: number;
}

export interface CityData {
  version: 1;
  name: string;
  origin: Point2;
  bounds: [number, number, number, number];
  spawn: [number, number, number];
  buildings: CityBuilding[];
  roads: CityRoad[];
  street: CityStreet;
  attribution: { label: string; url: string }[];
  /** 地标可空：南山样区没有与平安同级的核验地标。 */
  landmark?: CityLandmark;
  /** 多个核验地标（春笋等）；与 landmark 合并使用，兼容福田的单地标写法。 */
  landmarks?: CityLandmark[];
  /** 水面（深圳湾）；只渲染，不参与碰撞。 */
  water?: CityWater;
  /** 跨海大桥（`?scene=szbay`）；没有就不建。 */
  seaBridge?: CitySeaBridge;
  /** 绿地（宝安试点起）；缺省 = 没有绿地层。 */
  greens?: CityGreen[];
  /** 信息卡上的补充说明；缺省时用通用文案。 */
  note?: string;
  /**
   * 出界远景地标（纯视觉、不碰撞、坐标可到 ±8000m）。
   * 缺省表示没有这一层；旧数据不受影响。
   */
  skylineLandmarks?: CitySkylineLandmark[];
  /**
   * 可进入的室内（v3.2 口袋房间）。缺省表示没有可进入建筑；旧数据不受影响。
   * 本轮只有 schema，生成器还没产出。
   */
  interiors?: CityInterior[];
  /**
   * 导航面板清单（v3.3）：具名建筑里按高度取前 80 栋。缺省时导航退回逐楼 `buildings`。
   * 旧数据没有这个字段，不影响校验。
   */
  navLandmarks?: CityNavLandmark[];
  /**
   * 高架桥/隧道（P1，2026-11-24 冻结接口）：`layer≠0` / `bridge=yes` / `tunnel=yes` 的道路
   * 不再整段丢弃。桥面按 `points` 中心线 + `width` 出纯视觉桥体；隧道只记数据（`deckY<0`），
   * 本轮不渲染。**不参与碰撞**（与远景层同口径，独立 bake 留给下一轮）。
   */
  elevated?: CityElevated[];
}

function requireValue(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`街区数据不合法：${field}`);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function vector(value: unknown, size: number, limit: number): value is number[] {
  return Array.isArray(value) && value.length === size && value.every(
    v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit,
  );
}

function optionalText(value: unknown, limit: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= limit);
}

/**
 * 地标条目（单个 landmark 与 landmarks[] 共用同一套校验；`tiles.ts` 也复用这一份，
 * 避免单 JSON 与瓦片索引两套边界漂移）。
 *
 * 旧数据（只有 `profile`、没有 `kind`）逐字通过：`kind` 缺省即 `'taper'`，
 * 此时 `profile` 仍是必填。`kind: 'shell'` 才允许没有 `profile`。
 */
/**
 * 地标校验。
 *
 * `maxCoord` 是坐标绝对值上限，默认 5000（单场景契约，见 `parseCityData` 的 bounds 校验）。
 * 合并世界（`assets/city/world`）的索引里，地标坐标是**世界坐标**（原点=福田，
 * 宝安在 −17000m、龙岗在 +20000m），所以 `tiles.ts#parseCityIndex` 会按索引自身的
 * bounds 传一个更大的上限。默认值不变 → 单场景行为逐字节一致。
 */
export function validateCityLandmark(value: unknown, field: string, maxCoord = 5000): void {
  requireValue(object(value) && typeof value.id === 'string' && value.id.length <= 120 &&
    typeof value.name === 'string' && value.name.length <= 80 &&
    typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0 && value.height <= 1000, field);
  requireValue(value.kind === undefined || value.kind === 'taper' || value.kind === 'shell' ||
    value.kind === 'towers' || value.kind === 'roofWave', `${field} kind`);
  const shell = value.kind === 'shell';
  if (shell) {
    const spec = value.shell;
    requireValue(object(spec) && vector(spec.center, 2, maxCoord) && vector(spec.radii, 2, 5000) &&
      typeof spec.height === 'number' && Number.isFinite(spec.height) && spec.height > 0 && spec.height <= 200,
      `${field} shell`);
    const [rx, rz] = spec.radii as [number, number];
    // 半轴必须为正且不能大到把整个街区盖住（5000m 的壳没有意义，也挡住"参数写错一位"）。
    requireValue(rx > 1 && rz > 1 && rx <= 2000 && rz <= 2000, `${field} shell radii`);
    const ribs = (spec as { ribs?: unknown }).ribs;
    requireValue(ribs === undefined ||
      (typeof ribs === 'number' && Number.isInteger(ribs) && ribs >= 4 && ribs <= 64), `${field} shell ribs`);
  }
  if (value.kind === 'towers') {
    const bridges = value.bridges;
    requireValue(Array.isArray(bridges) && bridges.length >= 1 && bridges.length <= 4, `${field} bridges`);
    for (const bridge of bridges) {
      requireValue(object(bridge) && typeof bridge.name === 'string' && bridge.name.length > 0 &&
        bridge.name.length <= 40, `${field} bridge name`);
      requireValue(typeof bridge.from === 'string' && bridge.from.length > 0 && bridge.from.length <= 120 &&
        typeof bridge.to === 'string' && bridge.to.length > 0 && bridge.to.length <= 120, `${field} bridge ends`);
      // 两端必须是两栋不同的楼：自己连自己会退化成一条零长桥。
      requireValue(bridge.from !== bridge.to, `${field} bridge self`);
      requireValue(Array.isArray(bridge.floors) && bridge.floors.length === 2 &&
        bridge.floors.every(floor => typeof floor === 'number' && Number.isInteger(floor) && floor >= 1 && floor <= 200) &&
        bridge.floors[0] <= bridge.floors[1], `${field} bridge floors`);
      requireValue(typeof bridge.width === 'number' && Number.isFinite(bridge.width) &&
        bridge.width >= 2 && bridge.width <= 60, `${field} bridge width`);
    }
    // `ends` 可选：单 JSON 直接读 buildings[]；瓦片索引必须带上（否则瓦片路径无桥）。
    if (value.ends !== undefined) {
      const ends = value.ends;
      requireValue(Array.isArray(ends) && ends.length >= 2 && ends.length <= 8, `${field} ends`);
      for (const end of ends) {
        requireValue(object(end) && typeof end.id === 'string' && end.id.length > 0 && end.id.length <= 120,
          `${field} end id`);
        requireValue(end.name === undefined || (typeof end.name === 'string' && end.name.length <= 80),
          `${field} end name`);
        requireValue(typeof end.height === 'number' && Number.isFinite(end.height) && end.height > 0 && end.height <= 1000,
          `${field} end height`);
        requireValue(end.levels === undefined ||
          (typeof end.levels === 'number' && Number.isInteger(end.levels) && end.levels >= 1 && end.levels <= 200),
          `${field} end levels`);
        requireValue(Array.isArray(end.rings) && end.rings.length > 0 && end.rings.length <= 100, `${field} end rings`);
        for (const ring of end.rings) {
          requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 &&
            ring.every(point => vector(point, 2, maxCoord)), `${field} end ring`);
        }
      }
    }
  }
  if (value.kind === 'roofWave') {
    const roof = value.roofWave;
    requireValue(object(roof) && vector(roof.center, 2, maxCoord), `${field} roofWave`);
    requireValue(typeof roof.halfLength === 'number' && Number.isFinite(roof.halfLength) &&
      roof.halfLength > 10 && roof.halfLength <= 2000, `${field} roofWave halfLength`);
    requireValue(typeof roof.halfWidth === 'number' && Number.isFinite(roof.halfWidth) &&
      roof.halfWidth > 5 && roof.halfWidth <= 1000, `${field} roofWave halfWidth`);
    requireValue(typeof roof.height === 'number' && Number.isFinite(roof.height) &&
      roof.height > 1 && roof.height <= 300, `${field} roofWave height`);
    requireValue(typeof roof.eaveHeight === 'number' && Number.isFinite(roof.eaveHeight) &&
      roof.eaveHeight >= 0 && roof.eaveHeight < roof.height, `${field} roofWave eaveHeight`);
    requireValue(roof.yaw === undefined || (typeof roof.yaw === 'number' && Number.isFinite(roof.yaw)),
      `${field} roofWave yaw`);
  }
  // 壳体/连廊/大屋顶地标没有楼体收分曲线，可以不写 profile；其它情况（含旧数据）profile 仍是必填。
  if ((shell || value.kind === 'towers' || value.kind === 'roofWave') && value.profile === undefined) return;
  requireValue(Array.isArray(value.profile) && value.profile.length >= 2 && value.profile.length <= 100, `${field} profile`);
  let previous = -1;
  for (const point of value.profile as unknown[]) {
    requireValue(Array.isArray(point) && point.length === 2 && typeof point[0] === 'number' && Number.isFinite(point[0]) &&
      typeof point[1] === 'number' && Number.isFinite(point[1]), `${field} profile point`);
    const [height, scale] = point as [number, number];
    requireValue(height > previous && height <= 1000 && scale > 0 && scale <= 2, `${field} profile range`);
    previous = height;
  }
}

/**
 * 形体微调（`CityBuilding.massing`，只有 overrides 会写）。
 *
 * `height` 是这栋楼最终写进数据的高度。**塔冠计在 height 之内**：`crown`
 * 占 `[height - crown.height, height]`，所以 `tiers`（塔身）覆盖
 * `[0, height - crown.height]`。不这么拆，渲染层按段拼出来的塔会短一截或多一截
 * （这是数据错，不是渲染错）。`spire` 是塔冠上的细杆装饰，不再额外加高。
 *
 * 容差是**为了照片分析产出的数据**：`top`/`bottom` 由人在参考图上量、写到 0.1m，
 * 段间允许 0.05m 的接缝，首段底与末段顶允许 0.5m 的误差；超过就是数据没对齐。
 * 不认识的键**不报错**（未来加参数时旧校验器不该把新数据挡在门外）。
 */
export function validateCityMassing(value: unknown, height: number, field: string): void {
  requireValue(object(value), field);
  requireValue(value.source === undefined || (typeof value.source === 'string' &&
    value.source.length > 0 && value.source.length <= 40), `${field} source`);
  // 塔冠先校验：`tiers` 的覆盖范围要减掉 crown.height（塔冠叠在塔身之上，
  // 但它计在总高 height 之内，见总计划 §2.3 与 landmark-shape 的数据口径）。
  let crownHeight = 0;
  if (value.crown !== undefined) {
    const crown = value.crown;
    requireValue(object(crown) && typeof crown.form === 'string' && crown.form.length > 0 && crown.form.length <= 24,
      `${field} crown form`);
    requireValue(typeof crown.height === 'number' && Number.isFinite(crown.height) &&
      crown.height >= 0 && crown.height <= 300, `${field} crown height`);
    requireValue(typeof crown.scale === 'number' && Number.isFinite(crown.scale) &&
      crown.scale > 0 && crown.scale <= 2, `${field} crown scale`);
    crownHeight = crown.height;
  }
  if (value.tiers !== undefined) {
    const tiers = value.tiers;
    requireValue(Array.isArray(tiers) && tiers.length >= 1 && tiers.length <= 32, `${field} tiers`);
    let previous = 0;
    for (const tier of tiers as unknown[]) {
      requireValue(object(tier) && typeof tier.bottom === 'number' && Number.isFinite(tier.bottom) &&
        typeof tier.top === 'number' && Number.isFinite(tier.top) &&
        typeof tier.scale === 'number' && Number.isFinite(tier.scale) &&
        tier.scale >= 0.3 && tier.scale <= 2, `${field} tier scale`);
      const { bottom, top } = tier as { bottom: number; top: number };
      // 连续、非空、不倒退：段与段之间不许有缝也不许叠。
      requireValue(top > bottom, `${field} tier order`);
      requireValue(Math.abs(bottom - previous) <= 0.05, `${field} tier gap`);
      requireValue(tier.rotate === undefined ||
        (typeof tier.rotate === 'number' && Number.isFinite(tier.rotate) &&
          Math.abs(tier.rotate) <= 180), `${field} tier rotate`);
      previous = top;
    }
    // 塔身覆盖 [0, height - crown.height]：首段从地面起，末段接到塔冠底。
    const bodyTop = height - crownHeight;
    const lastTop = (tiers[tiers.length - 1] as { top: number }).top;
    requireValue(Math.abs((tiers[0] as { bottom: number }).bottom) <= 0.5, `${field} tiers bottom`);
    requireValue(Math.abs(lastTop - bodyTop) <= 0.5,
      `${field} tiers cover height（末段 ${lastTop}m / 楼高 ${height}m / crown ${crownHeight}m → 塔身应为 ${bodyTop}m）`);
  }
  if (value.spire !== undefined) {
    const spire = value.spire;
    requireValue(object(spire) && typeof spire.height === 'number' && Number.isFinite(spire.height) &&
      spire.height >= 0 && spire.height <= 300, `${field} spire height`);
    requireValue(typeof spire.radius === 'number' && Number.isFinite(spire.radius) &&
      spire.radius > 0 && spire.radius <= 20, `${field} spire radius`);
  }
  if (value.twist !== undefined) {
    const twist = value.twist;
    requireValue(object(twist) && typeof twist.totalDeg === 'number' && Number.isFinite(twist.totalDeg) &&
      Math.abs(twist.totalDeg) <= 360, `${field} twist totalDeg`);
    // `totalDeg: 0` 的数据不写 fromTier（没有"从第几段开始扭"这回事）。
    requireValue(twist.fromTier === undefined ||
      (typeof twist.fromTier === 'number' && Number.isInteger(twist.fromTier) &&
        twist.fromTier >= 0 && twist.fromTier <= 31), `${field} twist fromTier`);
  }
  requireValue(value.roofMast === undefined || typeof value.roofMast === 'boolean', `${field} roofMast`);
  if (value.fin !== undefined) {
    const fin = value.fin;
    requireValue(object(fin) && typeof fin.count === 'number' && Number.isInteger(fin.count) &&
      fin.count >= 0 && fin.count <= 64, `${field} fin count`);
    requireValue(typeof fin.depth === 'number' && Number.isFinite(fin.depth) &&
      fin.depth >= 0 && fin.depth <= 20, `${field} fin depth`);
    // `count: 0` = 没有翼片（照片分析这么写）；有翼片就必须给挑出深度。
    requireValue(fin.count === 0 || fin.depth > 0, `${field} fin depth`);
  }
  requireValue(value.notes === undefined || (typeof value.notes === 'string' && value.notes.length <= 1000),
    `${field} notes`);
}

/**
 * 立面参数（`CityBuilding.facade`，v3.1）。全部可选；只校验"写错一位"的量级，
 * 不做审美判断。旧数据没有这个字段，逐字通过。
 */
export function validateCityFacade(value: unknown, field: string): void {
  requireValue(object(value), field);
  if (value.palette !== undefined) {
    requireValue(Array.isArray(value.palette) && value.palette.length === 3 &&
      value.palette.every(channel => typeof channel === 'number' && Number.isFinite(channel) &&
        channel >= 0 && channel <= 1), `${field} palette`);
  }
  if (value.bay !== undefined) {
    requireValue(typeof value.bay === 'number' && Number.isFinite(value.bay) &&
      value.bay >= 0.8 && value.bay <= 12, `${field} bay`);
  }
  if (value.fins !== undefined) {
    requireValue(typeof value.fins === 'number' && Number.isInteger(value.fins) &&
      value.fins >= 0 && value.fins <= 12, `${field} fins`);
  }
  if (value.groundband !== undefined) {
    requireValue(typeof value.groundband === 'number' && Number.isFinite(value.groundband) &&
      value.groundband >= 0 && value.groundband <= 12, `${field} groundband`);
  }
  if (value.entranceYaw !== undefined) {
    requireValue(typeof value.entranceYaw === 'number' && Number.isFinite(value.entranceYaw) &&
      Math.abs(value.entranceYaw) <= Math.PI, `${field} entranceYaw`);
  }
}

/** 室内风格（v3.2）：决定材质与家具模板。 */
export const INTERIOR_STYLES = ['lobby', 'hall', 'reading', 'gallery'] as const;

/** 点是否在多边形外环内（射线法）；interiors 的 spawn 必须落在房间里。 */
function insideRing(point: Point2, ring: Point2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]!;
    const [xj, zj] = ring[j]!;
    const crosses = (zi > point[1]) !== (zj > point[1]) &&
      point[0] < ((xj - xi) * (point[1] - zi)) / (zj - zi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

/**
 * 口袋房间（`CityData.interiors[]`，v3.2）。
 *
 * `buildingId` 必须能在 `buildings[]` 里找到（进入哪栋楼的门由它决定）；
 * `room.height` 3–40m：低于 3m 转不开身，高于 40m 就不是"房间"而是中庭了。
 * 坐标两类刻意分开：`portal.center` 是世界米制，`room.rings`/`spawn` 是**房间局部**坐标；
 * `spawn` 必须在 `room.rings[0]` 内，否则一进门就掉到房间外。
 */
export function validateCityInterior(value: unknown, field: string,
  buildingIds?: ReadonlySet<string>): void {
  requireValue(object(value), field);
  requireValue(typeof value.buildingId === 'string' && value.buildingId.length > 0 &&
    value.buildingId.length <= 120, `${field} buildingId`);
  if (buildingIds) {
    requireValue(buildingIds.has(value.buildingId as string), `${field} buildingId exists`);
  }
  const portal = value.portal;
  requireValue(object(portal) && vector(portal.center, 2, 5000), `${field} portal`);
  requireValue(typeof portal.radius === 'number' && Number.isFinite(portal.radius) &&
    portal.radius > 0 && portal.radius <= 50, `${field} portal radius`);
  requireValue(typeof portal.yaw === 'number' && Number.isFinite(portal.yaw) &&
    Math.abs(portal.yaw) <= Math.PI, `${field} portal yaw`);
  const room = value.room;
  requireValue(object(room) && Array.isArray(room.rings) &&
    room.rings.length >= 1 && room.rings.length <= 100, `${field} room rings`);
  for (const ring of room.rings as unknown[]) {
    requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 &&
      ring.every(point => vector(point, 2, 5000)), `${field} room ring points`);
  }
  requireValue(typeof room.height === 'number' && Number.isFinite(room.height) &&
    room.height >= 3 && room.height <= 40, `${field} room height`);
  requireValue(INTERIOR_STYLES.includes(String(room.style) as typeof INTERIOR_STYLES[number]),
    `${field} room style`);
  requireValue(
    room.template === undefined ||
      (typeof room.template === 'string' &&
        RM_INTERIOR_TEMPLATES.includes(room.template as RmInteriorTemplate)),
    `${field} room template`,
  );
  requireValue(vector(value.spawn, 2, 5000), `${field} spawn`);
  requireValue(insideRing(value.spawn as Point2, (room.rings as Point2[][])[0]!),
    `${field} spawn inside room`);
  if (value.furniture !== undefined) {
    const furniture = value.furniture;
    // 上限 128：T-139 办公层 66 件（38 块落地窗 + 28 件家具）。家具是实例化的，件数不直接变成 drawCall，
    // 三角 / drawCall 预算由 verify-office-interior 另外守。
    requireValue(Array.isArray(furniture) && furniture.length <= 128, `${field} furniture`);
    for (const item of furniture as unknown[]) {
      // 2026-12-09 W-005：室内家具不止 of_（腾讯滨海办公层），还有 zsml_*（中山纪念图书馆）。
      // 前缀清单的唯一事实源是 interior.ts#INTERIOR_FURNITURE_PREFIXES——这里不重复列，
      // 否则新增一类家具就会"代码改了、数据整场景拒载"（这正是本轮发现的第 5 处闸门）。
      requireValue(object(item) && typeof item.module === 'string' && INTERIOR_FURNITURE_MODULE.test(item.module),
        `${field} furniture module`);
      const entry = item as Record<string, unknown>;
      for (const axis of ['x', 'z'] as const) {
        requireValue(typeof entry[axis] === 'number' && Number.isFinite(entry[axis]) && Math.abs(entry[axis] as number) <= 5000,
          `${field} furniture ${axis}`);
      }
      requireValue(typeof entry.yaw === 'number' && Number.isFinite(entry.yaw) && Math.abs(entry.yaw) <= Math.PI,
        `${field} furniture yaw`);
      // y 可选：缺省 = 地板。给了就必须是有限数（层板高度）。
      requireValue(entry.y === undefined
        || (typeof entry.y === 'number' && Number.isFinite(entry.y) && Math.abs(entry.y as number) <= 100),
        `${field} furniture y`);
    }
  }
}

/** 绿地数组校验（单 JSON 与瓦片 payload 共用）。 */
export function validateCityGreens(value: unknown, field: string): void {
  requireValue(Array.isArray(value) && value.length <= 2000, field);
  const ids = new Set<string>();
  for (const green of value as unknown[]) {
    requireValue(object(green) && typeof green.id === 'string' && green.id.length > 0 && green.id.length <= 120, `${field} id`);
    requireValue(!ids.has(green.id as string), `${field} duplicate`);
    ids.add(green.id as string);
    requireValue(green.kind === 'grass' || green.kind === 'forest' || green.kind === 'flowerbed', `${field} kind`);
    const rings = green.rings;
    requireValue(Array.isArray(rings) && rings.length >= 1 && rings.length <= 50, `${field} rings`);
    for (const ring of rings as unknown[]) {
      requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 && ring.every(p => vector(p, 2, 5000)), `${field} ring`);
    }
  }
}

/** 高架/隧道数组校验（单 JSON 与瓦片索引共用一个函数）。
 *
 * `maxCoord` 同 `validateCityLandmark`：默认 5000（单场景契约），
 * 合并世界按索引 bounds 传更大的值（宝安 −17384 / 龙岗 +20676）。
 */
export function validateCityElevated(value: unknown, field: string, maxCoord = 5000): void {
  requireValue(Array.isArray(value) && value.length <= 2000, field);
  const ids = new Set<string>();
  for (const item of value as unknown[]) {
    requireValue(object(item) && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 120, `${field} id`);
    requireValue(!ids.has(item.id as string), `${field} duplicate`);
    ids.add(item.id as string);
    requireValue(item.kind === 'bridge' || item.kind === 'tunnel', `${field} kind`);
    requireValue(item.name === undefined || (typeof item.name === 'string' &&
      item.name.length > 0 && item.name.length <= 80), `${field} name`);
    requireValue(typeof item.deckY === 'number' && Number.isFinite(item.deckY) &&
      item.deckY >= -30 && item.deckY <= 60, `${field} deckY`);
    requireValue(typeof item.width === 'number' && Number.isFinite(item.width) &&
      item.width >= 2 && item.width <= 80, `${field} width`);
    const points = item.points;
    requireValue(Array.isArray(points) && points.length >= 2 && points.length <= 400, `${field} points`);
    requireValue((points as unknown[]).every(point => vector(point, 2, maxCoord)), `${field} point`);
  }
}

/**
 * 校验一份 `CityData`（单 JSON 与瓦片单片共用）。
 *
 * `maxCoord` 是平面坐标绝对值上限，默认 5000（单场景契约）。
 * 合并世界（`assets/city/world`）的索引里 `street` / `water` 是**世界坐标**
 * （原点=福田，宝安 −17384 / 龙岗 +20676），而单片 bounds 仍是场景本地坐标，
 * 两者会同时出现在同一份 `CityData` 里。所以 `tiles.ts` 按索引 bounds 传入更大的上限；
 * 默认值不变 → 单场景逐字节一致。
 */
export function parseCityData(raw: unknown, maxCoord = 5000): CityData {
  requireValue(object(raw), 'root');
  requireValue(raw.version === 1 && typeof raw.name === 'string', 'version/name');
  requireValue(vector(raw.origin, 2, 180), 'origin');
  requireValue(vector(raw.bounds, 4, maxCoord), 'bounds');
  requireValue(raw.bounds[0]! < raw.bounds[2]! && raw.bounds[1]! < raw.bounds[3]!, 'bounds order');
  requireValue(vector(raw.spawn, 3, maxCoord) && raw.spawn[1]! >= 0 && raw.spawn[1]! <= 5, 'spawn');
  requireValue(raw.spawn[0]! > raw.bounds[0]! && raw.spawn[0]! < raw.bounds[2]! &&
    raw.spawn[2]! > raw.bounds[1]! && raw.spawn[2]! < raw.bounds[3]!, 'spawn bounds');
  // 单 JSON fallback 的上限：5×5km（12k 栋）实测 3.25MiB / parse 79ms，20000 足够；
  // 再大（8×8 / 全深圳）必须走瓦片 index，不要再调高这个数。
  //
  // **允许空数组**：跨海大桥场景（`?scene=szbay`）整片是海，没有一栋楼。
  // 以前要求 `length > 0`，逼得桥场景只能塞一个占位体块——那会在画面里凭空多一栋楼。
  // 空 `buildings` 是合法状态：`facadeChunks()` 返回空表、`roofGeometry()` 返回空几何，
  // 渲染层对空几何本来就有 `hasVertices()` 兜底。
  requireValue(Array.isArray(raw.buildings) && raw.buildings.length <= 20000, 'buildings');
  const ids = new Set<string>();
  for (const b of raw.buildings) {
    requireValue(object(b) && typeof b.id === 'string', 'building id');
    requireValue(!ids.has(b.id), 'duplicate building');
    ids.add(b.id);
    requireValue(b.name === undefined || typeof b.name === 'string', 'building name');
    // 新字段全部可选：旧数据（无 nameEn/kind/levels/massing）逐字通过，这是向后兼容的合同。
    requireValue(b.nameEn === undefined || (typeof b.nameEn === 'string' &&
      b.nameEn.length > 0 && b.nameEn.length <= 120), 'building nameEn');
    requireValue(b.kind === undefined || BUILDING_KINDS.includes(String(b.kind) as BuildingKind),
      'building kind');
    // 2026-12-09：`levels: -1` 是生成器给"OSM 没写楼层"的哨兵值（foshan/guangzhou 实测 4 处）。
    // 以前这里直接 requireValue 失败 → **整片瓦片**被 tiles.ts 连续 3 次失败后停用，整片楼/路消失。
    // 一个可选字段不该吃掉 500 栋楼：非法值当成"没有"（geometry 会回退到 height/4.9 推层数）。
    if (b.levels !== undefined && !(typeof b.levels === 'number' && Number.isInteger(b.levels) &&
        b.levels >= 1 && b.levels <= 200)) {
      b.levels = undefined;
    }
    requireValue(typeof b.height === 'number' && Number.isFinite(b.height) && b.height > 0 && b.height <= 1000, 'height');
    // massing 的 tiers 要盖住 [0, height]，所以必须拿到已校验的 height 之后再验。
    if (b.massing !== undefined) validateCityMassing(b.massing, b.height, 'building massing');
    if (b.facade !== undefined) validateCityFacade(b.facade, 'building facade');
    requireValue(b.heightSource === 'estimate' || b.heightSource === 'ctbuh' ||
      b.heightSource === 'osm' || b.heightSource === 'override' || b.heightSource === 'official',
      'height source');
    requireValue(Array.isArray(b.rings) && b.rings.length > 0 && b.rings.length <= 100, 'rings');
    for (const ring of b.rings) {
      requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 && ring.every(p => vector(p, 2, maxCoord)), 'ring points');
    }
  }
  requireValue(Array.isArray(raw.roads) && raw.roads.length <= 10000, 'roads');
  for (const road of raw.roads) {
    requireValue(object(road) && typeof road.id === 'string' && typeof road.walkway === 'boolean', 'road');
    requireValue(typeof road.width === 'number' && Number.isFinite(road.width) && road.width > 0 && road.width <= 50, 'road width');
    requireValue(Array.isArray(road.points) && road.points.length >= 2 && road.points.length <= 5000 && road.points.every(p => vector(p, 2, maxCoord)), 'road points');
  }
  requireValue(object(raw.street) && typeof raw.street.pavingHeight === 'number' && Number.isFinite(raw.street.pavingHeight) && raw.street.pavingHeight > 0 && raw.street.pavingHeight <= 0.3, 'street');
  requireValue(Array.isArray(raw.street.paving) && raw.street.paving.length <= 100, 'paving');
  for (const polygon of raw.street.paving) {
    requireValue(Array.isArray(polygon) && polygon.length > 0 && polygon.length <= 100, 'paving polygon');
    for (const ring of polygon) requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 && ring.every(p => vector(p, 2, maxCoord)), 'paving ring');
  }
  // 上限 6000：单场景约 160 件，合并世界实测 1608 件（10 个场景各一套街具）。
  // 与 `tiles.ts#parseCityIndex` 的同类上限保持一致，避免"索引能过、单片不认"。
  requireValue(Array.isArray(raw.street.placements) && raw.street.placements.length <= 6000, 'placements');
  for (const placement of raw.street.placements) {
    requireValue(object(placement) && ['tree', 'lamp', 'bench', 'sign'].includes(String(placement.kind)) && vector([placement.x, placement.z, placement.yaw], 3, maxCoord) && placement.yaw === 0 && optionalText(placement.label, 40), 'placement');
  }
  if (raw.street.canopy !== undefined) {
    const canopy = raw.street.canopy;
    requireValue(object(canopy) && vector([canopy.x, canopy.z, canopy.width, canopy.depth, canopy.height], 5, maxCoord) &&
      optionalText(canopy.label, 40), 'canopy');
    const size = canopy as { width: number; depth: number; height: number };
    requireValue(size.width > 0 && size.depth > 0 && size.height > 0 && size.height <= 50, 'canopy size');
  }
  if (raw.street.signs !== undefined) {
    requireValue(Array.isArray(raw.street.signs) && raw.street.signs.length <= 20, 'signs');
    for (const sign of raw.street.signs) {
      requireValue(object(sign) && typeof sign.text === 'string' && sign.text.length > 0 && sign.text.length <= 40 &&
        vector([sign.x, sign.z, sign.yaw, sign.width], 4, maxCoord), 'sign');
      const size = sign as { width: number };
      requireValue(size.width > 0 && size.width <= 20, 'sign width');
    }
  }
  if (raw.landmark !== undefined) validateCityLandmark(raw.landmark, 'landmark', maxCoord);
  if (raw.landmarks !== undefined) {
    requireValue(Array.isArray(raw.landmarks) && raw.landmarks.length >= 1 && raw.landmarks.length <= 20, 'landmarks');
    for (const landmark of raw.landmarks) validateCityLandmark(landmark, 'landmarks entry', maxCoord);
  }
  // 出界远景地标：坐标上限放宽到 8000m（普通建筑/道路仍是 5000m），其余同建筑。
  // 8000 而不是 6000：大疆天空之城在南山西丽、离 8×8 外框中心约 6.7km，6000 装不下。
  if (raw.skylineLandmarks !== undefined) {
    const skyline = raw.skylineLandmarks;
    requireValue(Array.isArray(skyline) && skyline.length >= 1 && skyline.length <= 40, 'skylineLandmarks');
    const skylineIds = new Set<string>();
    for (const entry of skyline) {
      requireValue(object(entry) && typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 120,
        'skyline id');
      requireValue(!skylineIds.has(entry.id), 'duplicate skyline landmark');
      skylineIds.add(entry.id);
      requireValue(typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= 80,
        'skyline name');
      requireValue(typeof entry.height === 'number' && Number.isFinite(entry.height) &&
        entry.height > 0 && entry.height <= 1000, 'skyline height');
      requireValue(vector(entry.center, 2, 8000), 'skyline center');
      requireValue(Array.isArray(entry.rings) && entry.rings.length > 0 && entry.rings.length <= 100,
        'skyline rings');
      for (const ring of entry.rings) {
        requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 &&
          ring.every(point => vector(point, 2, 8000)), 'skyline ring points');
      }
      if (entry.massing !== undefined) validateCityMassing(entry.massing, entry.height, 'skyline massing');
    }
  }
  // 可进入的室内（v3.2 口袋房间）：buildingId 必须指向本场景的某栋楼。
  if (raw.interiors !== undefined) {
    requireValue(Array.isArray(raw.interiors) && raw.interiors.length >= 1 && raw.interiors.length <= 50,
      'interiors');
    for (const interior of raw.interiors) validateCityInterior(interior, 'interior', ids);
  }
  // 导航面板清单（v3.3）：轻量投影，不参与几何；只守形状与去重。
  if (raw.navLandmarks !== undefined) {
    requireValue(Array.isArray(raw.navLandmarks) && raw.navLandmarks.length >= 1 &&
      raw.navLandmarks.length <= 200, 'navLandmarks');
    const navIds = new Set<string>();
    for (const entry of raw.navLandmarks) {
      requireValue(object(entry) && typeof entry.id === 'string' && entry.id.length > 0 &&
        entry.id.length <= 120, 'navLandmark id');
      requireValue(!navIds.has(entry.id), 'duplicate navLandmark');
      navIds.add(entry.id);
      requireValue(typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= 80,
        'navLandmark name');
      requireValue(typeof entry.height === 'number' && Number.isFinite(entry.height) &&
        entry.height > 0 && entry.height <= 1000, 'navLandmark height');
      requireValue(entry.kind === undefined ||
        BUILDING_KINDS.includes(String(entry.kind) as BuildingKind), 'navLandmark kind');
      requireValue(vector([entry.x, entry.z], 2, 8000), 'navLandmark xy');
    }
  }
  if (raw.water !== undefined) {
    // 上限 400：单场景最多 20 环，合并世界实测 64 环（每个场景各带一块水面）。
    requireValue(object(raw.water) && Array.isArray(raw.water.rings) && raw.water.rings.length >= 1 && raw.water.rings.length <= 400, 'water');
    for (const ring of raw.water.rings) {
      requireValue(Array.isArray(ring) && ring.length >= 3 && ring.length <= 5000 && ring.every(p => vector(p, 2, maxCoord)), 'water ring');
    }
    if (raw.water.level !== undefined) {
      requireValue(typeof raw.water.level === 'number' && Number.isFinite(raw.water.level) && raw.water.level >= -5 && raw.water.level <= 5, 'water level');
    }
  }
  if (raw.seaBridge !== undefined) {
    const bridge = raw.seaBridge;
    requireValue(object(bridge) && typeof bridge.id === 'string' && bridge.id.length > 0 && bridge.id.length <= 120 &&
      typeof bridge.name === 'string' && bridge.name.length > 0 && bridge.name.length <= 80, 'seaBridge');
    // 轴线是桥的全部几何来源：少于 2 点画不出桥面，点数上限挡住"整条海岸线当桥"。
    requireValue(Array.isArray(bridge.axis) && bridge.axis.length >= 2 && bridge.axis.length <= 2000 &&
      bridge.axis.every(point => vector(point, 2, maxCoord)), 'seaBridge axis');
    requireValue(typeof bridge.deckHeight === 'number' && Number.isFinite(bridge.deckHeight) &&
      bridge.deckHeight > 0 && bridge.deckHeight <= 200, 'seaBridge deckHeight');
    requireValue(typeof bridge.deckWidth === 'number' && Number.isFinite(bridge.deckWidth) &&
      bridge.deckWidth >= 2 && bridge.deckWidth <= 200, 'seaBridge deckWidth');
    if (bridge.spans !== undefined) {
      requireValue(Array.isArray(bridge.spans) && bridge.spans.length >= 1 && bridge.spans.length <= 8 &&
        bridge.spans.every(span => typeof span === 'number' && Number.isFinite(span) && span >= 20 && span <= 2000),
        'seaBridge spans');
    }
    if (bridge.towerHeight !== undefined) {
      requireValue(typeof bridge.towerHeight === 'number' && Number.isFinite(bridge.towerHeight) &&
        bridge.towerHeight >= 10 && bridge.towerHeight <= 400, 'seaBridge towerHeight');
    }
    if (bridge.length !== undefined) {
      requireValue(typeof bridge.length === 'number' && Number.isFinite(bridge.length) && bridge.length > 0,
        'seaBridge length');
    }
  }
  if (raw.greens !== undefined) validateCityGreens(raw.greens, 'greens');
  if (raw.elevated !== undefined) validateCityElevated(raw.elevated, 'elevated', maxCoord);
  requireValue(optionalText(raw.note, 200), 'note');
  requireValue(Array.isArray(raw.attribution) && raw.attribution.length > 0, 'attribution');
  for (const entry of raw.attribution) {
    requireValue(object(entry) && typeof entry.label === 'string' && typeof entry.url === 'string', 'attribution entry');
    const url = new URL(entry.url);
    requireValue(url.protocol === 'https:' && !url.username && !url.password, 'attribution URL');
  }
  return raw as unknown as CityData;
}
