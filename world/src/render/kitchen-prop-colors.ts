/**
 * 后厨道具的固有色：给**没有贴图**的那几件补上"它本来是什么颜色"。
 *
 * ═══════════════ 为什么需要这个文件（实测发现） ═══════════════
 *
 * 10 件 GLB 里，**7 件完全没有材质**：
 *
 *   zongzi / cutting_board / condiment_jars / clay_pot / apron / ticket / stove
 *     → materials: []  images: 0
 *   wok / steamer / notebook
 *     → 1 个材质，带 baseColorTexture + 3 张图
 *
 * 原因写在 `assets/kitchen-props.ts` 的 source 里：这批是 `texture:false` 生成的
 * （HD v3.5 + detailed 几何、无贴图）。当时的目标是"先把形体做对"，贴图留后。
 *
 * 后果在画面上很具体：GLTFLoader 给无材质网格套的是 three 的默认白色
 * `MeshStandardMaterial`，于是整间厨房里——
 * - 围裙是一团**白色幽灵**（薄片 + 纯白 + 双面渲染，像飘着的塑料布）
 * - 粽子、砧板、砂锅、调料罐、机票、灶台**全是同一种白**
 * - 房间因此读起来像一间**空仓库**，而不是一间用过的后厨
 *
 * ═══════════════ 为什么用固有色，而不是重新生成带贴图的资产 ═══════════════
 *
 * 1. **积分是用户的。** 重做 7 件 = 7 次 image_to_model（带贴图更贵），
 *    而任务书明确"能不造就不造"。
 * 2. **形体已经对了。** 这些模型的问题是"没有颜色"，不是"形状不像"。
 *    为颜色重做几何是浪费已经做对的部分。
 * 3. **固有色在这间屋子里够用。** 后厨的道具本来就是**材质单一**的东西：
 *    不锈钢、竹子、陶土、帆布、纸。它们不像人脸需要次表面散射——
 *    一个"哑光深橄榄绿的粽叶"和"真实的粽叶贴图"在 1.5m 观看距离上差别很小，
 *    尤其是这间屋子的主光是低强度荧光 + 灶火。
 *
 * 代价必须说清楚（不粉饰）：**没有贴图就没有磨损、油渍、锈斑、木纹**。
 * 凑近看会比真实物件"平"。这是已知的、被接受的上限。
 * 真正的解法是重做带贴图的资产，那属于另一条线（需要用户点头花积分）。
 *
 * ═══════════════ 为什么在这里而不是 `props.ts` ═══════════════
 *
 * `src/render/props.ts` 是道具**加载与摆放**那条线（render-glb）的文件。
 * 颜色是"这间屋子怎么讲故事"的一部分，属于纪念场景这条线。
 * 用 `PropLayerOptions.onLoaded` 回调注入，两个文件互不改动——
 * 这是本项目"写域互斥"纪律的直接应用。
 */

import * as THREE from 'three';
import type { LoadedProp } from './props';

/**
 * 道具 key → 固有色（sRGB 十六进制）。
 *
 * 取值原则（不是随便挑好看的颜色）：
 *
 * - **按真实材质取**，不按"好看"取。不锈钢就是冷的灰、竹蒸笼就是暖的浅黄、
 *   陶土就是偏红褐。这些都是可以查证的常识，不是设计品味。
 * - **饱和度压低**。后厨是**背景**，人（和那几句话）才是主体。
 *   高饱和的橙/红会把注意力从围裙和锅上抢走，而且这间屋子的情绪不该是鲜艳的。
 * - **明度不要全挤在一起**。深色的锅、中灰的台面、浅色的围裙与纸，
 *   三者拉开层次，画面才有前后关系；全给中灰会糊成一片。
 *
 * 只列**无材质**的 7 件。wok / steamer / notebook 自带贴图，不在这里覆盖
 * （见 `applyPropColors` 的"有贴图就不动"判断）。
 */
export const PROP_BASE_COLORS: Readonly<Record<string, number>> = {
  /**
   * 粽叶：干粽叶是深橄榄绿，不是鲜绿。
   * 煮过之后会偏黄褐，取中间值。
   */
  'prop-zongzi': 0x4a5a35,

  /**
   * 砧板：粤菜后厨用厚木砧板（不是白色塑料板）。
   * 长期浸水 + 刀痕，颜色是偏深的暖木色，比新木头暗一档。
   */
  'prop-cutting-board': 0x8a6440,

  /**
   * 调料罐：玻璃瓶身 + 深色内容物。
   * 玻璃本身接近无色，所以取"装了酱油/油之后"的暖灰褐，
   * 比纯玻璃色更接近肉眼看到的一排瓶子。
   */
  'prop-condiment-jars': 0x6b5a45,

  /**
   * 砂锅：无釉陶土，红褐偏暗。粤菜煲仔饭/老火汤用的就是这种。
   */
  'prop-clay-pot': 0x7a4a3a,

  /**
   * 围裙：**不是纯白**。后厨围裙是米白帆布，穿一天就有油渍。
   * 给纯白会让它继续当"白幽灵"；给到 0xd8d2c6 这种脏米色，
   * 它才读得出是"一块布"而不是"一块发光的板"。
   */
  'prop-apron': 0xc9c2b4,

  /**
   * 机票：纸。接近白但略暖（登机牌是热敏纸，偏米）。
   */
  'prop-ticket': 0xe4dfd4,

  /**
   * 灶台：不锈钢。冷灰、略暗。
   * 比房间里的 `steel` 材质（0xb8bcc0）暗一档，因为这是**用过的**灶：
   * 台面常年有油膜与烧痕，不该和擦得发亮的操作台同色。
   */
  'prop-stove': 0x8e9296,
};

/**
 * 一件道具上色的结果（验收脚本读）。
 */
export interface PropColorResult {
  key: string;
  /** 是否真的改了颜色（false = 自带贴图，按设计跳过）。 */
  applied: boolean;
  /** 改了几个 mesh。 */
  meshes: number;
}

/**
 * 给一件道具套固有色。
 *
 * 直接当 `PropLayer` 的 `onLoaded` 用：
 * ```ts
 * new PropLayer(scene, { onLoaded: (prop) => applyPropColors(prop) })
 * ```
 *
 * ═══ 三条纪律 ═══
 *
 * 1. **有贴图就不动。** wok / steamer / notebook 自带 baseColorTexture，
 *    覆盖 color 会把贴图乘成脏色（three 的 color × map 是相乘的）。
 *    判断看 `material.map`，不看 key —— key 会随注册表变，贴图不会。
 * 2. **克隆材质再改。** 模板的材质被 `templateCache` 跨实例共享；
 *    直接改会让"同一件道具的第二份"也变色，且 dispose 时会重复释放。
 * 3. **只改 color，不动 roughness/metalness。** 那两个决定高光形状，
 *    是形体的一部分；颜色错了是"不像"，粗糙度错了是"假的"。
 */
export function applyPropColors(prop: LoadedProp): PropColorResult {
  const color = PROP_BASE_COLORS[prop.key];
  if (color === undefined) return { key: prop.key, applied: false, meshes: 0 };

  const tint = new THREE.Color(color);
  let meshes = 0;

  prop.object.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;

    const source = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    // 有任何一张 baseColor 贴图就整件跳过：混着上色会比不上色更难看
    if (source.some((m) => m && (m as THREE.MeshStandardMaterial).map)) return;

    const cloned = source.map((m) => {
      const c = m.clone() as THREE.MeshStandardMaterial;
      if (c.color) c.color.copy(tint);
      return c;
    });

    // **不释放旧材质**：它是模板缓存里那份，被所有克隆共享，
    // 由 `PropLayer.dispose()` 统一释放。在这里 dispose 会让"第二件同 key 道具"
    // 拿到已释放的材质（黑模型），且 three 会打重复释放警告。
    mesh.material = Array.isArray(mesh.material) ? cloned : cloned[0]!;
    meshes += 1;
  });

  return { key: prop.key, applied: meshes > 0, meshes };
}
