/**
 * 嘉好食坊 · 粤菜餐馆后厨（纪念场景）
 *
 * 依据：Gothamist 对同事刘月圆的采访 —— 梁杰财生前最后工作的店是
 * 「嘉好食坊 Jiahao Restaurant，7218 18th Ave, Brooklyn NY 11214」，
 * 粤菜/茶餐厅，厨房每天 11 小时、每周 6 天，粤式炒锅重 5–7 斤常单手颠。
 *
 * 这不是一间"想象中的中餐馆"，而是把采访里能确认的东西落成几何：
 * - 一排猛火炒锅灶台（粤菜后厨的核心，师傅站一排颠锅）
 * - 上方长条排烟罩
 * - 旁边蒸笼架（茶餐厅的蒸点）
 * - 备菜台 + 水槽
 * - 靠墙的置物架（油盐酱醋）
 * - 出菜口（打荷位，把菜递到前厅）
 *
 * 空间取舍：后厨是长条形，宽 7m（灶台面到对面墙），长 12m（灶台一字排开）。
 * 走道留 2.2m —— 够两个人错身，也够镜头在灶台前推拉。
 *
 * 与 demo-room 的关系：同一套 `Room` 类型、同一条 `roomSolids()` 派生路径，
 * 所以渲染看到的墙和撞得到的墙必然是同一面。
 */
import type { Room } from '../src/core/room';
import { ceiling, lightTubes, backDoor, floorDrain, wallOutlets } from './kitchen-fixtures';

/** 后厨宽（x 方向，米）。灶台在一侧，走道在另一侧。 */
export const KITCHEN_WIDTH = 7;
/** 后厨长（z 方向，米）。灶台沿 +x 墙一字排开。 */
export const KITCHEN_LENGTH = 12;
/** 墙高（米）。后厨层高比前厅低，3.2m 是商用厨房常见值。 */
export const KITCHEN_HEIGHT = 3.2;
/** 墙厚（米）。 */
export const WALL_THICKNESS = 0.2;

const HALF_W = KITCHEN_WIDTH / 2;
const HALF_L = KITCHEN_LENGTH / 2;

/**
 * 灶台工作面高度（米）。商用猛火灶比家用高，0.85m 让师傅颠锅时手腕不吃力。
 */
export const COUNTER_HEIGHT = 0.85;

/**
 * 灶台进深（米）。粤式炒锅灶台比普通操作台深，因为锅要嵌进炉圈里。
 */
export const COUNTER_DEPTH = 0.75;

/** 一个灶位的宽度（米）。商用炒锅灶通常 0.8m 一孔。 */
export const BURNER_PITCH = 0.8;

/** 灶位数。12m 长的墙放 6 个灶位，剩下留给备菜台。 */
export const BURNER_COUNT = 6;

export const JIAHAO_KITCHEN: Room = {
  name: 'jiahao-kitchen',

  // 出生点：站在走道中央，面朝灶台。相机在角色背后，所以第一眼看到的是灶台。
  spawn: [[0, 0, 0]],

  lights: [
    // 环境光偏冷：厨房是荧光灯，不是家里的暖光
    { type: 'hemi', color: '#cfe0f0', intensity: 0.5 },
    // 主光从走道上方斜打向灶台，让锅具和台面有明确阴影
    { type: 'dir', dir: [-0.35, -0.85, -0.4], color: '#fff4e2', intensity: 1.7, shadows: true },
    // 灶火：两盏暖橙点光贴在灶台上方，是这间厨房唯一"活着"的光
    { type: 'point', position: [-2.4, 1.15, -2.2], color: '#ff8c42', intensity: 2.2 },
    { type: 'point', position: [1.6, 1.15, -2.2], color: '#ff8c42', intensity: 2.2 },
  ],

  static: [
    // ─────────── 地面 ───────────
    // 商用厨房是防滑地砖，深灰、带缝。中心在 y=-0.1，顶面正好 y=0。
    {
      type: 'box',
      pos: [0, -0.1, 0],
      size: [KITCHEN_WIDTH, 0.2, KITCHEN_LENGTH],
      mat: 'kitchenFloor',
    },

    // ─────────── 四面墙 ───────────
    // 尺寸是全尺寸（不是半尺寸），中心抬到 KITCHEN_HEIGHT/2。
    // 渲染侧当"从屋里看的壳"处理，镜头退到屋外自动隐去。
    {
      type: 'box',
      pos: [0, KITCHEN_HEIGHT / 2, -HALF_L],
      size: [KITCHEN_WIDTH, KITCHEN_HEIGHT, WALL_THICKNESS],
      mat: 'tile',
    },
    {
      type: 'box',
      pos: [0, KITCHEN_HEIGHT / 2, HALF_L],
      size: [KITCHEN_WIDTH, KITCHEN_HEIGHT, WALL_THICKNESS],
      mat: 'tile',
    },
    // 灶台侧墙（-x）
    {
      type: 'box',
      pos: [-HALF_W, KITCHEN_HEIGHT / 2, 0],
      size: [WALL_THICKNESS, KITCHEN_HEIGHT, KITCHEN_LENGTH],
      mat: 'tile',
    },
    // 备菜侧墙（+x）
    {
      type: 'box',
      pos: [HALF_W, KITCHEN_HEIGHT / 2, 0],
      size: [WALL_THICKNESS, KITCHEN_HEIGHT, KITCHEN_LENGTH],
      mat: 'tile',
    },

    // ─────────── 踢脚线 ───────────
    // 墙脚一条深色分界。只花 4 个盒体，但把墙与地的交界讲清楚，性价比最高。
    {
      type: 'box',
      pos: [0, 0.06, -(HALF_L - WALL_THICKNESS / 2) + 0.03],
      size: [KITCHEN_WIDTH - WALL_THICKNESS, 0.12, 0.06],
      mat: 'trim',
    },
    {
      type: 'box',
      pos: [0, 0.06, HALF_L - WALL_THICKNESS / 2 - 0.03],
      size: [KITCHEN_WIDTH - WALL_THICKNESS, 0.12, 0.06],
      mat: 'trim',
    },
    {
      type: 'box',
      pos: [-(HALF_W - WALL_THICKNESS / 2) + 0.03, 0.06, 0],
      size: [0.06, 0.12, KITCHEN_LENGTH - WALL_THICKNESS],
      mat: 'trim',
    },
    {
      type: 'box',
      pos: [HALF_W - WALL_THICKNESS / 2 - 0.03, 0.06, 0],
      size: [0.06, 0.12, KITCHEN_LENGTH - WALL_THICKNESS],
      mat: 'trim',
    },

    // ─────────── 炒锅灶台（核心）───────────
    // 一条贴 -x 墙的长台面。台面下方是灶体，上方是炉圈。
    // 台面从 z=-4.4 到 z=+0.4，正好 6 个灶位 × 0.8m = 4.8m。
    {
      type: 'box',
      pos: [-HALF_W + COUNTER_DEPTH / 2 + 0.1, COUNTER_HEIGHT / 2, -2.0],
      size: [COUNTER_DEPTH, COUNTER_HEIGHT, BURNER_PITCH * BURNER_COUNT],
      mat: 'steel', // 不锈钢台面，借用 stair 的冷灰色
    },
    // 灶台后挡水板（贴墙，防止油水溅到墙上）
    {
      type: 'box',
      pos: [-HALF_W + 0.06, COUNTER_HEIGHT + 0.25, -2.0],
      size: [0.12, 0.5, BURNER_PITCH * BURNER_COUNT],
      mat: 'trim',
    },

    // ─────────── 排烟罩 ───────────
    // 长条罩体悬在灶台上方 2.0m，比台面宽 0.3m（前后各探出一点才拢得住烟）
    {
      type: 'box',
      pos: [-HALF_W + COUNTER_DEPTH / 2 + 0.1, 2.05, -2.0],
      size: [COUNTER_DEPTH + 0.3, 0.35, BURNER_PITCH * BURNER_COUNT + 0.2],
      mat: 'hood',
    },

    // ─────────── 备菜台（+x 侧）──────────
    // 对面一条矮一点的台面，打荷/切配用。
    {
      type: 'box',
      pos: [HALF_W - 0.35, 0.45, 1.5],
      size: [0.7, 0.9, 4.0],
      mat: 'steel',
    },

    // ─────────── 水槽 ───────────
    // 嵌在备菜台中段，用深色盒体表示下沉的槽
    {
      type: 'box',
      pos: [HALF_W - 0.35, 0.92, 1.5],
      size: [0.6, 0.06, 1.0],
      mat: 'steel',
    },

    // ─────────── 置物架（-z 尽头墙）──────────
    // 三层，放油盐酱醋和干货
    {
      type: 'box',
      pos: [-1.2, 1.4, -HALF_L + 0.25],
      size: [3.2, 0.06, 0.4],
      mat: 'crate',
    },
    {
      type: 'box',
      pos: [-1.2, 1.9, -HALF_L + 0.25],
      size: [3.2, 0.06, 0.4],
      mat: 'crate',
    },
    {
      type: 'box',
      pos: [-1.2, 2.4, -HALF_L + 0.25],
      size: [3.2, 0.06, 0.4],
      mat: 'crate',
    },

    // ─────────── 出菜口（+z 尽头墙）──────────
    // 墙上开一个洞，台面从洞里探出来。打荷从这里把菜递到前厅。
    // 用一个矮台 + 上方横梁表示"洞"，比真的挖洞简单且视觉上成立。
    {
      type: 'box',
      pos: [0.5, 0.55, HALF_L - 0.4],
      size: [1.6, 1.1, 0.5],
      mat: 'steel',
    },
    {
      type: 'box',
      pos: [0.5, 2.3, HALF_L - 0.25],
      size: [1.6, 0.5, 0.3],
      mat: 'tile',
    },

    // ─────────── 蒸笼架 ───────────
    // 灶台靠 +z 一侧的尽头，蒸茶餐厅的点心
    {
      type: 'box',
      pos: [-HALF_W + 0.4, 0.6, 2.8],
      size: [0.7, 1.2, 1.4],
      mat: 'crate',
    },

    // ─────────── 规整建筑件（参数化，不是 AI 生成）───────────
    // 天花板、灯管、后门、排水沟、插座。这些用 box 精确写，
    // 因为尺寸是设计参数、必须能碰撞、三角面预算也承受不起 AI 生成的量。
    ...ceiling(KITCHEN_WIDTH, KITCHEN_LENGTH, KITCHEN_HEIGHT),
    ...lightTubes(KITCHEN_WIDTH, KITCHEN_LENGTH, KITCHEN_HEIGHT),
    // 后门放在 +z 尽头墙左侧，与出菜口（x=0.5）错开
    ...backDoor(KITCHEN_LENGTH, KITCHEN_HEIGHT, WALL_THICKNESS, -1.6),
    ...floorDrain(KITCHEN_LENGTH, HALF_W),
    ...wallOutlets(KITCHEN_LENGTH, HALF_W, WALL_THICKNESS),
  ],

  props: [
    // 可推动的周转箱：验收 P8 用 10kg，这里也一样。
    // 放在走道边不挡路，但撞得到 —— 让"这房间是活的"这件事有反馈。
    {
      type: 'box',
      size: [0.5, 0.4, 0.4],
      pos: [1.8, 0.2, -1.2],
      mass: 10,
      mat: 'crate',
    },
    {
      type: 'box',
      size: [0.5, 0.4, 0.4],
      pos: [1.8, 0.6, -1.2],
      mass: 10,
      mat: 'crate',
    },
  ],

  seats: [
    // 后厨没有座位，但留一个"歇脚处"（厨房后门的小板凳），
    // 同事说他休息日还回来给大家包粽子，就是坐这里。
    { id: 'stool', pos: [2.2, 0, -4.6], rot: Math.PI },
  ],
};


