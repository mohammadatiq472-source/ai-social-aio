/**
 * 纪念园（室外）—— 梁杰财
 *
 * 为什么从「后厨」换成「纪念园」：
 * 后厨方案要求"使用痕迹"（油污、划痕、磨旧的台面），我们生产不出来，
 * 结果是一间空荡的商用厨房。而室外纪念园的视觉信息来自草、花、水、石，
 * 这些恰好是有机形状——AI 生成擅长的东西。而且半身像（我们唯一做好的资产）
 * 在园子里是主体，不用藏。
 *
 * 空间：24m × 24m 的方形园地，中心一座雕像基座。
 * 构图取「中轴对称」：入口 → 小径 → 基座 → 半身像，两侧花坛与长凳对称。
 * 对称是纪念场所的默认语言，不需要设计，只要不出错。
 *
 * 与后厨方案的关系：同一套 `Room` 类型、同一条 `roomSolids()` 派生路径。
 * 所有规整构件（地、基座、小径、矮墙、长凳）都是参数化 box，不用 GLB——
 * 理由与后厨一致：尺寸必须精确、必须能碰撞、面数预算。
 */
import type { Room } from '../src/core/room';

/** 园地边长（米）。24m 够放一个环形动线，又不至于空旷到没有边界感。 */
export const GARDEN_SIZE = 24;

/** 半边长。 */
const HALF = GARDEN_SIZE / 2;

/** 基座尺寸（米）。 */
export const PEDESTAL_SIZE = 1.2;
/** 基座高度（米）。1.1m 让半身像的视线略高于人，但不至于要仰头。 */
export const PEDESTAL_HEIGHT = 1.1;

/**
 * 半身像高度（米）。
 *
 * `bust_regen.glb` 的 `realSize` 是 0.62（真人半身），但雕像通常放大。
 * 1.3 倍是"略微超出真人，但不夸张"——纪念像的常见尺度。
 */
export const STATUE_SCALE = 1.3;
/** 半身像缩放后的高度（米），供摆位计算。 */
export const STATUE_HEIGHT = 0.62 * STATUE_SCALE;

/** 小径宽度（米）。1.2m 够两人并行。 */
export const PATH_WIDTH = 1.2;

export const MEMORIAL_GARDEN: Room = {
  name: 'memorial-garden',

  // 出生点：入口，面朝基座。相机在背后，第一眼看到的是整条中轴线。
  spawn: [[0, 0, HALF - 2]],

  lights: [
    // 室外：天空光偏冷，太阳偏暖，两者拉开色温差才有"户外"感
    { type: 'hemi', color: '#cfe4f5', intensity: 0.75 },
    // 主光从右后上方打，让雕像有明确的立体感（正面平光会让脸塌）
    { type: 'dir', dir: [-0.5, -0.72, 0.48], color: '#ffe9c9', intensity: 2.1, shadows: true },
    // 补光：从正面低位补一点，避免脸部全在阴影里
    { type: 'point', position: [0, 1.6, 3.2], color: '#fff2e0', intensity: 0.5 },
  ],

  static: [
    // ─────────── 草地 ───────────
    // 一整块深绿地面。中心在 y=-0.1，顶面正好 y=0。
    {
      type: 'box',
      pos: [0, -0.1, 0],
      size: [GARDEN_SIZE, 0.2, GARDEN_SIZE],
      mat: 'grass',
    },

    // ─────────── 中央铺装广场 ───────────
    // 基座周围一圈浅色石板，直径 8m。让雕像"站"在一块地面上，
    // 而不是直接插在草里——这是纪念场所的标准做法。
    {
      type: 'box',
      pos: [0, 0.02, 0],
      size: [8, 0.04, 8],
      mat: 'paving',
    },

    // ─────────── 基座 ───────────
    // 三段式：底盘（略宽）→ 柱身 → 顶板（略宽）。
    // 三段是石质基座的通用语法，比一个方柱耐看。
    {
      type: 'box',
      pos: [0, 0.08, 0],
      size: [PEDESTAL_SIZE + 0.3, 0.16, PEDESTAL_SIZE + 0.3],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [0, 0.16 + (PEDESTAL_HEIGHT - 0.3) / 2, 0],
      size: [PEDESTAL_SIZE, PEDESTAL_HEIGHT - 0.3, PEDESTAL_SIZE],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [0, PEDESTAL_HEIGHT - 0.07, 0],
      size: [PEDESTAL_SIZE + 0.16, 0.14, PEDESTAL_SIZE + 0.16],
      mat: 'stone',
    },

    // ─────────── 小径 ───────────
    // 从入口（+z）直通广场。用浅色石板，比草地高 1cm 避免 z-fighting。
    {
      type: 'box',
      pos: [0, 0.015, HALF - 4.6],
      size: [PATH_WIDTH, 0.03, 5.2],
      mat: 'paving',
    },

    // ─────────── 两侧花坛 ───────────
    // 长条石砌花坛，对称布置。里面种什么由 GLB 花丛实例填充。
    {
      type: 'box',
      pos: [-5.2, 0.22, 0],
      size: [1.6, 0.44, 6.0],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [5.2, 0.22, 0],
      size: [1.6, 0.44, 6.0],
      mat: 'stone',
    },

    // ─────────── 长凳 ───────────
    // 花坛内侧，背靠花坛。凳面 0.45m 高，是坐着不累的高度。
    {
      type: 'box',
      pos: [-3.9, 0.42, -1.2],
      size: [0.45, 0.08, 1.6],
      mat: 'wood',
    },
    {
      type: 'box',
      pos: [-3.9, 0.21, -1.2],
      size: [0.35, 0.42, 0.12],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [3.9, 0.42, -1.2],
      size: [0.45, 0.08, 1.6],
      mat: 'wood',
    },
    {
      type: 'box',
      pos: [3.9, 0.21, -1.2],
      size: [0.35, 0.42, 0.12],
      mat: 'stone',
    },

    // ─────────── 矮墙围合 ───────────
    // 0.6m 高的石矮墙，四面留出入口缺口。
    // 作用不是防人，是给"这是一个场所"一条边界线。
    // 北墙（-z）整段
    {
      type: 'box',
      pos: [0, 0.3, -HALF + 0.2],
      size: [GARDEN_SIZE, 0.6, 0.4],
      mat: 'stone',
    },
    // 东西墙，各留 3m 缺口在中间
    {
      type: 'box',
      pos: [-HALF + 0.2, 0.3, -HALF / 2 - 0.75],
      size: [0.4, 0.6, HALF - 1.5],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [-HALF + 0.2, 0.3, HALF / 2 + 0.75],
      size: [0.4, 0.6, HALF - 1.5],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [HALF - 0.2, 0.3, -HALF / 2 - 0.75],
      size: [0.4, 0.6, HALF - 1.5],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [HALF - 0.2, 0.3, HALF / 2 + 0.75],
      size: [0.4, 0.6, HALF - 1.5],
      mat: 'stone',
    },
    // 南墙（+z）只留中间 3m 入口
    {
      type: 'box',
      pos: [-HALF / 2 - 0.75, 0.3, HALF - 0.2],
      size: [HALF - 1.5, 0.6, 0.4],
      mat: 'stone',
    },
    {
      type: 'box',
      pos: [HALF / 2 + 0.75, 0.3, HALF - 0.2],
      size: [HALF - 1.5, 0.6, 0.4],
      mat: 'stone',
    },
  ],

  props: [],

  // 后园没有座位定义：长凳是静态几何，坐上去需要 seats 表，
  // 但当前 memorial 交互层没有"坐下"这个动作，加了也是空转。
  seats: [],
};
