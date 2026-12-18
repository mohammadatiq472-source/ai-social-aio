/**
 * 后厨的室内光照：把 `Room.lights` 真的落到 three 场景上，并压掉室外日光。
 *
 * ═══════════════ 为什么必须有这个文件 ═══════════════
 *
 * 两个实测出来的事实：
 *
 * 1. **`Room.lights` 从来没被消费过。** `RoomVisual`（`render/env.ts`）只读
 *    `roomSolids()` 的 static 几何；`render/scene.ts` 的灯全部由 `lighting.ts`
 *    的四套室外预设驱动。所以 `rooms/jiahao-kitchen.ts` 里写的 hemi / dir /
 *    两盏 `#ff8c42` 灶火点光，一直是**装饰性代码**——写了，不生效。
 *
 * 2. **室外日光会从天花板漏进来。** 墙和天花板都是 `insideOnly`（BackSide），
 *    而 `render/env.ts` 里 `mesh.castShadow = !bucket.spec.insideOnly` ——
 *    也就是说天花板**不投影**。方向光从 y=16 斜射下来，穿过屋顶照亮整个后厨。
 *    结果是一间"屋顶不存在"的厨房：地上有太阳的亮斑，墙是白的，灶火看不见。
 *    这不是参数没调好，是光照模型与"室内"这件事根本不匹配。
 *
 * ═══════════════ 做法：不动预设，只在本房间内接管 ═══════════════
 *
 * 不改 `lighting.ts`（那是室外/天气系统，四套预设的验收数值都在里面），
 * 也不改 `scene.ts`（公共脊柱）。这个模块只做一件事：
 * **拿到 renderer 现有的灯架，在后厨里重新配平**，并在 dispose 时还回去。
 *
 * 具体配平：
 * - `sun`（方向光）保留为**唯一的阴影源**，但从斜射改成**近垂直向下**，
 *   颜色从暖阳改成荧光灯冷白，强度压到 0.55 —— 等价于"头顶一排灯管"。
 *   保留它是因为阴影必须有方向光；点光源投影要 6 面，代价不值。
 * - `rim`（轮廓光）归零。室外补光在室内没有物理对应，留着会让墙角发假光。
 * - `hemi` 用房间自己的半球光参数（偏冷、低强度），它负责"墙不会全黑"的下限。
 * - `Room.lights` 里的 `point` 灯逐盏建成真的 `THREE.PointLight`。
 *   这就是灶台上那两盏暖橙——这间厨房唯一"活着"的光。
 *
 * ═══════════════ 为什么每帧重设而不是只设一次 ═══════════════
 *
 * `?time=` 参数与调试面板会调 `setLightingImmediate()` 覆盖 `sun`/`hemi`/`rim`。
 * 室外天气对一间没有窗的后厨不该有意义。所以 `tick()` 每帧把配平值**重新写一遍**
 * （纯数值赋值，无分配，代价可忽略）。这样即使有人切了预设，厨房也不会变成晴天。
 * 这是刻意的：`?time=night` 在厨房里无效，因为厨房的光来自灯管和灶火，不来自天。
 */

import * as THREE from 'three';
import type { Room, RoomLight } from '../core/room';
import type { WorldRenderer } from './scene';

/**
 * 后厨里方向光的配平值。
 *
 * 0.55 是试出来的量级：再高，不锈钢台面会过曝成白纸（`steel` 的 metalness 0.82
 * 对高光极其敏感）；再低，锅和砧板在台面上就分不出层次，看起来像贴纸。
 */
const KITCHEN_SUN = {
  /** 荧光灯冷白。偏一点青，与灶火的橙形成冷暖对比。 */
  color: 0xe8f0ff,
  /**
   * 0.55 → **0.28**。它的职责只剩"给阴影一个方向"：
   * 点光不投影（6 面阴影太贵），所以必须有一个方向光负责投影。
   * 亮度压到 0.28，让它不明显改变明暗分布，只留下影子。
   */
  intensity: 0.28,
  /** 近垂直向下，略带一点角度让锅有明确的投影方向（正上方会让影子缩成一团）。 */
  position: [0.8, 14, 1.2] as const,
} as const;

/** 室内环境光下限。墙是 `tile`（不给 emissive），全靠它兜住"不是全黑"。 */
const KITCHEN_HEMI = {
  /** 天花板反下来的冷白。 */
  sky: 0xd8e4f2,
  /** 地面的反射色：深灰地砖 + 一点暖，避免整体发青。 */
  ground: 0x3a3a3e,
  /**
   * 0.42 → **0.22**。
   *
   * 为什么降：加上 4 盏灯管点光之后，环境光再给 0.42 就等于"两套主光"，
   * 画面会重新变成没有来源的均匀灰——灯管的明暗过渡全被环境光填平。
   * 0.22 只负责"墙不会全黑"的下限，明暗关系交给灯管。
   */
  intensity: 0.22,
} as const;

/**
 * 灶火的闪烁参数。
 *
 * 为什么要闪：完全静止的橙色点光在画面上就是一块贴图——它不会随镜头移动产生
 * 明暗变化，人对"光"的感知很大一部分来自这种微动。商用猛火灶本身就是一直在响、
 * 一直在晃的。
 *
 * 为什么这么弱（±5%、0.55Hz）：这是纪念场景。闪得像篝火/爆炸会把注意力
 * 拉到特效上。5% 在暗部刚好能感觉到"它在烧"，在亮部几乎看不出。
 * 频率 0.55Hz 比心跳慢，不会让人紧张。
 */
const BURNER_FLICKER = {
  amplitude: 0.05,
  /** 每秒周期数。 */
  hz: 0.55,
} as const;

/** 灶火点光的基准强度倍率（乘在 Room.lights 的 intensity 上）。 */
const BURNER_GAIN = 1;

/** 室内光照句柄。 */
export interface KitchenLighting {
  /** 建出来的点光源（灶火 + 灯管）。验收脚本数它们。 */
  readonly points: readonly THREE.PointLight[];
  /** 每帧调：重设配平值 + 推进灶火闪烁。返回当前闪烁系数（1±amplitude）。 */
  tick(nowMs: number): number;
  /** 还原 renderer 原来的灯架参数，并摘掉本模块建的所有灯。 */
  dispose(): void;
}

/** 本模块建的一盏点光，连同它在 Room.lights 里的原始规格。 */
interface PointEntry {
  light: THREE.PointLight;
  spec: RoomLight;
  /** 是不是灶火（参与闪烁）。 */
  burner: boolean;
}

/**
 * 把后厨的灯装进场景。
 *
 * 只处理 `point` 类型：`hemi`/`dir` 复用 renderer 已有的灯架（见文件头），
 * 再造一套会和现有灯叠加，变成"两盏半球光"，比不配平还糟。
 *
 * @param renderer `bootWorld` 建好的渲染器（要用它的 scene 与 lights）
 * @param room 房间数据（读 `room.lights`）
 */
export function installKitchenLighting(
  renderer: WorldRenderer,
  room: Room,
  /**
   * 房间尺寸（米）。用来在**灯管几何的同一位置**生成点光。
   *
   * 为什么要传而不是从 `room.static` 里推：`kitchen-fixtures.ts` 的
   * `lightTubes()` 按 `width/4`、`height-0.28` 这些**设计参数**摆灯管，
   * 从几何反推会得到"包围盒中心"，不是灯管的位置。传参是唯一不产生
   * 第二套布局逻辑的做法。
   */
  dims: { width: number; length: number; height: number },
): KitchenLighting {
  const scene = renderer.scene;
  const rig = renderer.lights;

  // ── 备份原值：dispose 时还回去，别的场景不受影响 ──
  const saved = {
    sunColor: rig.sun.color.getHex(),
    sunIntensity: rig.sun.intensity,
    sunPosition: rig.sun.position.clone(),
    hemiSky: rig.hemi.color.getHex(),
    hemiGround: rig.hemi.groundColor.getHex(),
    hemiIntensity: rig.hemi.intensity,
    rimIntensity: rig.rim.intensity,
    envIntensity: scene.environmentIntensity,
    background: (scene.background as THREE.Color | null)?.getHex() ?? 0,
  };

  // ── 方向光：改造成"头顶灯管" ──
  // 阴影相机原来按 24×24m 活动区配（buildLights 里），后厨只有 7×12m。
  // 不收窄的话 2048 贴图铺在 24m 上只有 85px/m，锅沿的阴影会糊成一团。
  rig.sun.color.setHex(KITCHEN_SUN.color);
  rig.sun.intensity = KITCHEN_SUN.intensity;
  rig.sun.position.set(KITCHEN_SUN.position[0], KITCHEN_SUN.position[1], KITCHEN_SUN.position[2]);
  rig.sun.target.position.set(0, 0.85, 0);
  if (rig.sun.castShadow) {
    const cam = rig.sun.shadow.camera;
    cam.left = -5;
    cam.right = 5;
    cam.top = 7;
    cam.bottom = -7;
    cam.near = 4;
    cam.far = 22;
    cam.updateProjectionMatrix();
  }

  // ── 半球光：房间自己的参数 ──
  rig.hemi.color.setHex(KITCHEN_HEMI.sky);
  rig.hemi.groundColor.setHex(KITCHEN_HEMI.ground);
  rig.hemi.intensity = KITCHEN_HEMI.intensity;

  // ── 轮廓光归零（室外补光在室内没有对应物）──
  rig.rim.intensity = 0;

  // ── 点光：Room.lights 里的 point 逐盏建成真的灯 ──
  const points: PointEntry[] = [];
  for (const spec of room.lights) {
    if (spec.type !== 'point') continue;
    const position = spec.position ?? [0, 1.5, 0];
    // 灶火识别：暖橙色（红通道显著高于蓝）。用它而不是写死 id，
    // 是因为 Room.lights 没有 id 字段，而颜色本来就是"这是灶火"的表达。
    const color = new THREE.Color(spec.color);
    const burner = color.r > color.b * 1.6;
    const light = new THREE.PointLight(
      spec.color,
      spec.intensity * (burner ? BURNER_GAIN : 1),
      // 距离衰减：后厨 12m 长，一盏灯照 8m 就够。给太远会让对面墙也亮，
      // 失去"灶台这一片是暖的、其余是冷的"对比。
      burner ? 7 : 9,
      // decay 2 = 物理正确的平方反比。灯管用 1.4 稍柔一点，
      // 因为荧光灯管是线光源，不是点。
      burner ? 2 : 1.4,
    );
    light.position.set(position[0], position[1], position[2]);
    light.name = burner ? 'kitchen-burner' : 'kitchen-tube';
    light.castShadow = false;
    scene.add(light);
    points.push({ light, spec, burner });
  }

  // ── 灯管点光：**这才是这间屋子的主光** ──
  //
  // `kitchen-fixtures.ts` 的 `lightTubes()` 画了 4 根看得见的灯管，
  // 但 `lightTubeLights()`（本该提供它们的光）从来没被 `Room.lights` 引用——
  // 于是 4 根灯管只是**自发光几何体**，照亮不任何东西。整间屋子只剩
  // 半球光 + 方向光，画面是一片没有来源的均匀灰（实测截图）。
  //
  // 这里按 `lightTubes()` 的同一套坐标补上点光：
  //   x = ±width/4, y = height - 0.28（灯管高度）, z = ±length/4
  // 4 盏而不是 2 盏：`lightTubeLights()` 只给了 2 盏（对角），
  // 在 7×12m 的长条房间里，另外两个角会明显偏暗，灯管却在那儿亮着——不一致。
  const tubeY = dims.height - 0.28;
  const tubePositions: [number, number, number][] = [
    [-dims.width / 4, tubeY, -dims.length / 4],
    [-dims.width / 4, tubeY, dims.length / 4],
    [dims.width / 4, tubeY, -dims.length / 4],
    [dims.width / 4, tubeY, dims.length / 4],
  ];
  for (const [x, y, z] of tubePositions) {
    const light = new THREE.PointLight(
      0xeaf2ff,
      // 荧光灯管的量级：比灶火亮一点（它是主光），但别亮到把灶火压没。
      0.9,
      // 衰减半径 6m：灯管在天花板下 2.9m，照到台面（0.85m）刚好；
      // 给太大整间屋会变成无阴影的均匀白。
      6,
      // decay 1.6：灯管是**线光源**，不是点。物理正确的 2 会让正下方过亮、
      // 两米外骤暗，像聚光灯而不像日光灯。
      1.6,
    );
    light.position.set(x, y, z);
    light.name = 'kitchen-tube';
    light.castShadow = false;
    scene.add(light);
    points.push({ light, spec: { type: 'point', color: '#eaf2ff', intensity: 0.9, position: [x, y, z] }, burner: false });
  }

  // ── 环境反射：不锈钢必须"有东西可反" ──
  //
  // 这是这间屋子最要紧的一条材质修正，理由是物理的：
  // `MATERIALS.steel` 是 metalness 0.82 —— 金属的**颜色几乎全部来自反射**，
  // 它自己的 color 只调制反射色。室外预设给 envIntensity 0.3~0.45（为了"夜/黄昏"的观感），
  // 在 7×12m 的室内、又没有天空可反，结果是**整条灶台和备菜台渲染成纯黑**
  // （实测截图：不锈钢台面比地面还黑，完全不像擦亮的台面）。
  //
  // 抬到 1.0 不是"加亮"，是把"室内墙面互相反弹的光"补回去——
  // 真实后厨的不锈钢之所以亮，正是因为它反射四周的白瓷砖。
  // `scene.environment` 是 `RoomEnvironment`（程序化室内环境），正好是这个语义。
  scene.environmentIntensity = 1.0;

  // ── 背景：室内不该看见"天空" ──
  // 墙是 BackSide，镜头退到屋外时会"剖开"房间，露出背景色。
  // 用一个近黑的暖灰，比室外预设的蓝黑更像"屋里没开灯的那一面"。
  if (scene.background instanceof THREE.Color) scene.background.setHex(0x0e0f12);

  let disposed = false;

  const reassert = (): void => {
    // 只写数值，不分配对象。见文件头"为什么每帧重设"。
    rig.sun.color.setHex(KITCHEN_SUN.color);
    rig.sun.intensity = KITCHEN_SUN.intensity;
    rig.sun.position.set(KITCHEN_SUN.position[0], KITCHEN_SUN.position[1], KITCHEN_SUN.position[2]);
    rig.hemi.color.setHex(KITCHEN_HEMI.sky);
    rig.hemi.groundColor.setHex(KITCHEN_HEMI.ground);
    rig.hemi.intensity = KITCHEN_HEMI.intensity;
    rig.rim.intensity = 0;
    // envIntensity 也要每帧重设：`setLightingImmediate` 会把它改回预设值
    scene.environmentIntensity = 1.0;
    if (scene.background instanceof THREE.Color) scene.background.setHex(0x0e0f12);
  };

  return {
    points: points.map((p) => p.light),

    tick(nowMs: number): number {
      if (disposed) return 1;
      reassert();
      // 灶火闪烁：单一正弦，没有随机跳变。两盏灯用同一相位，
      // 因为它们是同一排灶台——各自乱闪会像霓虹灯。
      const phase = Math.sin((nowMs / 1000) * Math.PI * 2 * BURNER_FLICKER.hz);
      const factor = 1 + phase * BURNER_FLICKER.amplitude;
      for (const entry of points) {
        if (!entry.burner) continue;
        entry.light.intensity = entry.spec.intensity * BURNER_GAIN * factor;
      }
      return factor;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of points) {
        entry.light.removeFromParent();
        entry.light.dispose();
      }
      points.length = 0;

      rig.sun.color.setHex(saved.sunColor);
      rig.sun.intensity = saved.sunIntensity;
      rig.sun.position.copy(saved.sunPosition);
      rig.hemi.color.setHex(saved.hemiSky);
      rig.hemi.groundColor.setHex(saved.hemiGround);
      rig.hemi.intensity = saved.hemiIntensity;
      rig.rim.intensity = saved.rimIntensity;
      scene.environmentIntensity = saved.envIntensity;
      if (scene.background instanceof THREE.Color) scene.background.setHex(saved.background);
      // 阴影相机不还原：它只是投影范围，下一次有房间的场景会自己配
      // （`buildLights` 只在构造时配一次，但 24m 与 7m 的差别不影响正确性，只影响清晰度）。
    },
  };
}
