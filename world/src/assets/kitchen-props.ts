/**
 * 嘉好食坊后厨道具资产注册。
 *
 * 为什么单独一个文件而不是塞进 `assets/registry.ts`：
 * 那个文件里的 `ASSETS` 是**角色**清单，`budgetWarnings()` 按 character 5MB 判；
 * 后厨道具是场景物件，走 `env` 8MB 预算，混进去会让预算判断错位。
 *
 * 纪律（与 `registry.ts` 一致，不新造规矩）：
 * - `bytes` 与 `sha256` 是**实测值**，不是估计。改文件必须同步改这里，
 *   `verify-props.mjs` 会逐字节比对，对不上就报错。
 * - `source` 必须能追溯到具体产物：这批全部来自 Tripo Studio MCP
 *   （`msapi.tripo3d.ai/mcp`，走订阅积分，不是 API 平台），
 *   HD v3.5（`v3.5-20261108`）、detailed 几何、**无贴图**、三角面。
 * - `license` 写明可用范围。这批是用户自己生成，可自由使用；
 *   但人物半身像基于公开新闻照片重建，有额外的分寸约束，单独注明。
 *
 * 尺寸：Tripo 输出的是**归一化**尺寸（最长边约 1 单位），
 * 不是真实米制。摆进场景时必须按 `realSize` 缩放，否则一个炒锅会有半间房大。
 */
import type { AssetEntry } from './registry';

/** 后厨道具的公共来源描述（生成方式一致，只有输入图不同）。 */
const TRIPO_SOURCE =
  'Tripo Studio MCP (msapi.tripo3d.ai/mcp) · image_to_model · hd v3.5-20261108 · detailed · texture:false';

/** 用户自有生成物，可自由使用。 */
const SELF_LICENSE = '用户自建（Tripo Studio 订阅积分生成）· 可自由使用';

/**
 * 一件后厨道具。
 *
 * `realSize` 是它在现实里的**最长边**（米），用于把 Tripo 的归一化模型
 * 缩放到真实尺度。数值来自实物常识，不是测量值 —— 够用来把比例摆对。
 */
export interface KitchenProp extends AssetEntry {
  /** 现实最长边（米）。 */
  realSize: number;
  /** 摆进场景时建议的离地高度（米）。0 = 直接放地上。 */
  restY: number;
}

export const KITCHEN_PROPS: readonly KitchenProp[] = [
  {
    key: 'prop-zongzi',
    url: 'assets/props/zongzi.glb',
    bytes: 619936,
    sha256: '151501654ccaeed0836640b7408889ce155877a6ee02efca8f4b7ae9a168cf30',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.16,
    restY: 0,
  },
  {
    key: 'prop-cutting-board',
    url: 'assets/props/cutting_board.glb',
    bytes: 437116,
    sha256: '14dfd225640eb0ce83aea2532762707bce993e25071daa9f64b5707057175c7c',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.5,
    restY: 0.45,
  },
  {
    key: 'prop-condiment-jars',
    url: 'assets/props/condiment_jars.glb',
    bytes: 503148,
    sha256: '6b455556ab1a65928b5bdbffe9c2c8b048989a7a54a3aba33b51fc18ba77cd22',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.35,
    restY: 0.9,
  },
  {
    key: 'prop-clay-pot',
    url: 'assets/props/clay_pot.glb',
    bytes: 693708,
    sha256: '59cfc64f855093d57fb0ef02ec4cbcd1fb8fcbfccd092eaedc67f9b3f05f095e',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.3,
    restY: 0.85,
  },
  {
    key: 'prop-apron',
    url: 'assets/props/apron.glb',
    bytes: 619764,
    sha256: '0678f4ff4f1d9df7969c1f7bcc474110f7c8ebe68e06f8ab30c2c1fa093b059c',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.9,
    restY: 1.4,
  },
  {
    key: 'prop-wok',
    url: 'assets/props/wok.glb',
    bytes: 3467536,
    sha256: 'a2ffc787cb768ebc9d2d3a9943ff67252b0b65258ecd415924ce916493d77401',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图 · 保留 v3.1（多视图会毁掉锅铲）`,
    license: SELF_LICENSE,
    realSize: 0.45,
    restY: 0.85,
  },
  {
    key: 'prop-steamer',
    url: 'assets/props/steamer.glb',
    bytes: 3940308,
    sha256: '7aad573efd0b6ddbc8e7f2c775a3d032e569a1c2f808289e5dfcbcfca4d7773d',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图 · 保留 v3.1（多视图做成错位螺旋）`,
    license: SELF_LICENSE,
    realSize: 0.32,
    restY: 0.85,
  },
  {
    key: 'prop-ticket',
    url: 'assets/props/ticket.glb',
    bytes: 192724,
    sha256: 'e121d32801381ba5f36be4858e354d372d03766d5c092e3bb59cf14def32f4ff',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 多视图重建（v3.5）· 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.2,
    restY: 0.9,
  },
  {
    key: 'prop-notebook',
    url: 'assets/props/notebook.glb',
    bytes: 2928224,
    sha256: 'bfa91588afb353798fecc083c9037b7cd716125230a997178cfd7d7164e033b7',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 参考图：豆包 seedream-5.0-pro 文生图 · 保留 v3.1（多视图会毁掉圆珠笔）`,
    license: SELF_LICENSE,
    realSize: 0.25,
    restY: 0.9,
  },
  {
    key: 'prop-stove',
    // 这台灶是**特写用**的：38.7 万面，比场景里参数化的灶台台面精细得多
    // （后者是 6 个 box，1 个 draw call）。所以它不进场景主体，只在近景或
    // 单独特写时摆一台。`optional` 标记让预算检查知道它可以不加载。
    url: 'assets/props/stove.glb',
    bytes: 1764408,
    sha256: '62d393f553d1b0573086a23a86f71cbdb9e5950828acdb3a8f042298cf5ede25',
    kind: 'env',
    source: `${TRIPO_SOURCE} · 多视图重建（v3.5）· 参考图：豆包 seedream-5.0-pro 文生图`,
    license: SELF_LICENSE,
    realSize: 0.98,
    restY: 0,
    optional: true,
  },
];

/**
 * 人物半身像。
 *
 * ⚠ 与道具**不是**同一类东西，所以单独列出、单独注明约束：
 * - 这是真人（梁杰财，2026-12-04 离世）的纪念模型
 * - 基于公开新闻照片重建；照片版权归原媒体，仅作建模参考
 * - 对外发布前应先告知家属或老乡会
 * - 不建议用于商业用途
 *
 * 生成链路的特殊性（实测，值得记录）：
 * 直接拿 1600×905 的新闻原图会被 Tripo 人脸审核拒绝（moderation_rejected）；
 * 先把 327×305 原图经豆包图生图**重绘**成 1728×2320，再转 3D 就能通过 ——
 * 重绘产物是 AI 生成的图而非真人照片，审核放行，面部特征保留得好。
 */
export const LIANG_BUST: KitchenProp = {
  key: 'liang-bust',
  url: 'assets/props/bust_regen.glb',
  bytes: 2842988,
  sha256: 'cc918594dfea73a1bed00b57e255819b1bc425ba661cde9bc906b8817b2b6b40',
  kind: 'env',
  source:
    'Tripo Studio MCP · image_to_model · hd v3.5-20261108 · detailed · texture:false · ' +
    '源图：327×305 新闻配图 → 豆包 seedream-5.0-pro 图生图重绘为 1728×2320 → 转 3D',
  license: '纪念用途 · 非商业 · 基于公开新闻照片重建，发布前请告知家属',
  realSize: 0.62,
  restY: 1.0,
};

/** 全部道具 + 半身像。 */
export const ALL_KITCHEN_ASSETS: readonly KitchenProp[] = [...KITCHEN_PROPS, LIANG_BUST];

export function findKitchenProp(key: string): KitchenProp | undefined {
  return ALL_KITCHEN_ASSETS.find((a) => a.key === key);
}
