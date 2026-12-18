/**
 * 道具层的**纯逻辑**单测。
 *
 * 与 `env.test.ts` 同一套分工：需要 WebGL 的部分（真的把 GLB 画出来）交给
 * `tools/verify-kitchen-render.mjs` 的浏览器侧验收；这里测的是
 * 缩放公式、档位筛选、摆位表自洽、drawCall 计数这些**纯算术**。
 *
 * 为什么缩放公式必须有单测：
 * `scale = realSize / 包围盒最长边` 是整个道具层唯一"看起来对但很容易写错"的公式。
 * 写成 `realSize / size.y`（按高度）在粽子这种接近立方体的模型上看不出问题，
 * 但躺着的砧板（0.153m 高、0.681m 长）会被放大 4.4 倍而不是 1.0 倍，
 * 直接穿出备菜台。这种错误只有单测能低成本拦住。
 */
import { describe, it, expect } from 'vitest';
import {
  PROP_LOD_KEYS,
  PROP_TRIANGLES,
  BUST_TRIANGLES,
  KITCHEN_PROP_PLACEMENTS,
  propsForLod,
  trianglesForLod,
  propScale,
  propRestOffset,
  propBottomY,
  countDrawCalls,
} from './props';
import { KITCHEN_PROPS, LIANG_BUST } from '../assets/kitchen-props';

describe('propScale（realSize / 包围盒最长边）', () => {
  it('归一化模型（最长边 1）缩放后最长边正好等于 realSize', () => {
    for (const p of KITCHEN_PROPS) {
      const scale = propScale(1, p.realSize);
      expect(scale * 1, `${p.key}`).toBeCloseTo(p.realSize, 10);
    }
  });

  it('不按高度算：躺着的砧板不会被放大（回归用）', () => {
    // 砧板实测包围盒 0.6811 × 0.1535 × 0.981，最长边 0.981，realSize 0.5
    const rawLongest = 0.981;
    const realSize = 0.5;
    const correct = propScale(rawLongest, realSize);
    expect(correct).toBeCloseTo(0.5097, 3);
    // 错误写法（按高度）会得到 0.5/0.1535 = 3.26 倍，差 6.4 倍
    const wrong = propScale(0.1535, realSize);
    expect(wrong / correct).toBeGreaterThan(6);
  });

  it('退化输入返回 1（不产生 NaN/Infinity 顶点）', () => {
    expect(propScale(0, 0.5)).toBe(1);
    expect(propScale(Number.NaN, 0.5)).toBe(1);
    expect(propScale(1, 0)).toBe(1);
    expect(propScale(1, Number.NaN)).toBe(1);
    expect(Number.isFinite(propScale(1e-9, 1))).toBe(true);
  });

  it('缩放结果始终有限且为正（任何真实输入组合）', () => {
    for (const raw of [0.05, 0.5, 0.98, 1, 2.5]) {
      for (const real of [0.16, 0.5, 0.9, 2]) {
        const s = propScale(raw, real);
        expect(Number.isFinite(s)).toBe(true);
        expect(s).toBeGreaterThan(0);
      }
    }
  });
});

describe('propRestOffset（restY 是底面高度，不是中心）', () => {
  it('包围盒最低点已在 0 时，偏移就是目标高度', () => {
    expect(propRestOffset(0, 1, 0.85)).toBeCloseTo(0.85, 10);
  });

  it('几何居中到原点（min.y = -0.5）时，偏移要把下半身补回来', () => {
    // 归一化模型 min.y=-0.4905、realSize 0.5 → scale≈0.5097
    const scale = propScale(0.981, 0.5);
    const y = propRestOffset(-0.4905, scale, 0);
    // 缩放后最低点 = -0.4905*0.5097 = -0.25；补 +0.25 后底面正好在 0
    expect(y).toBeCloseTo(0.25, 3);
  });

  it('目标高度抬多高，底面就抬多高（不是中心）', () => {
    const scale = 1;
    const minY = -0.5;
    const base = propRestOffset(minY, scale, 0);
    const raised = propRestOffset(minY, scale, 0.85);
    expect(raised - base).toBeCloseTo(0.85, 10);
  });

  it('非法 minY/scale 时退回目标高度（不产生 NaN 位移）', () => {
    expect(propRestOffset(Number.NaN, 1, 0.9)).toBe(0.9);
    expect(propRestOffset(0, Number.NaN, 0.9)).toBe(0.9);
  });
});

describe('propBottomY（pos[1] 优先于 restY）', () => {
  it('摆位给了 y 就用它，忽略 restY', () => {
    // 围裙的实测 bug：登记表 restY=1.4（设想挂墙钩），摆位表 0.4（周转箱顶面）。
    // 早先 pos[1] 被丢弃 → 围裙吊在半空 1.4m，脚下空无一物。
    expect(propBottomY(0.4, 1.4)).toBe(0.4);
  });

  it('摆位没给 y（undefined）才回落到 restY', () => {
    expect(propBottomY(undefined, 1.4)).toBe(1.4);
    expect(propBottomY(undefined, 0)).toBe(0);
  });

  it('摆位给了 0 就是 0（不能被当成"没给"而回落）', () => {
    // 这是 JS 里最经典的假值陷阱：`pos[1] || restY` 会让 0 变成 restY
    expect(propBottomY(0, 0.85)).toBe(0);
  });

  it('两侧都非法时回落到 0（不产生 NaN）', () => {
    expect(propBottomY(Number.NaN, Number.NaN)).toBe(0);
    expect(propBottomY(undefined, Number.NaN)).toBe(0);
  });

  it('摆位表的 y 全部落在合法范围内（0 到层高）', () => {
    for (const p of KITCHEN_PROP_PLACEMENTS) {
      const y = propBottomY(p.pos[1], 999); // 传一个荒谬的 restY，证明 pos[1] 生效
      expect(y, `${p.key}`).toBe(p.pos[1]);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(3.2); // 后厨层高
    }
  });
});

describe('LOD 档位', () => {
  it('近景加载 9 件基础道具，不含特写灶（它 38.7 万面、且与参数化灶台重复）', () => {
    const near = propsForLod('near');
    expect(near).toHaveLength(KITCHEN_PROPS.length - 1);
    expect(near.map((p) => p.key)).not.toContain('prop-stove');
  });

  it('远景只加载 2 件，且确实少了一个数量级的面数', () => {
    const far = propsForLod('far');
    expect(far).toHaveLength(2);
    expect(far.map((p) => p.key).sort()).toEqual(['prop-wok', 'prop-zongzi']);

    const farTris = trianglesForLod('far');
    const nearTris = trianglesForLod('near');
    expect(farTris).toBe(219_228);
    expect(farTris / nearTris).toBeLessThan(0.3);
  });

  it('远景是近景的真子集（不会出现"远景有近景没有"的怪事）', () => {
    const near = new Set(PROP_LOD_KEYS['near']);
    for (const key of PROP_LOD_KEYS['far']) expect(near.has(key), key).toBe(true);
  });

  it('档位里没有拼错的 key（每个 key 都能在注册表里找到）', () => {
    const known = new Set(KITCHEN_PROPS.map((p) => p.key));
    for (const lod of ['near', 'far'] as const) {
      for (const key of PROP_LOD_KEYS[lod]) {
        expect(known.has(key), `${lod} 档位的 "${key}" 在 KITCHEN_PROPS 里不存在`).toBe(true);
      }
    }
  });

  it('半身像不在任何档位里（真人模型必须显式 opt-in）', () => {
    for (const lod of ['near', 'far'] as const) {
      expect(PROP_LOD_KEYS[lod]).not.toContain(LIANG_BUST.key);
    }
  });

  it('标了 optional 的道具不进任何档位（"可以不加载"必须真的不被默认加载）', () => {
    for (const p of KITCHEN_PROPS) {
      if (!p.optional) continue;
      for (const lod of ['near', 'far'] as const) {
        expect(PROP_LOD_KEYS[lod], `${p.key} 标了 optional 却进了 ${lod} 档位`).not.toContain(p.key);
      }
    }
  });
});

describe('三角面实测表', () => {
  it('每件道具都有实测值（新增道具必须同步补这张表）', () => {
    for (const p of KITCHEN_PROPS) {
      expect(PROP_TRIANGLES[p.key], `${p.key} 缺实测三角面`).toBeTypeOf('number');
      expect(PROP_TRIANGLES[p.key]!).toBeGreaterThan(0);
    }
  });

  it('表里没有多余条目（删了道具要同步删表）', () => {
    const known = new Set(KITCHEN_PROPS.map((p) => p.key));
    for (const key of Object.keys(PROP_TRIANGLES)) {
      expect(known.has(key), `PROP_TRIANGLES 里的 "${key}" 已不在 KITCHEN_PROPS`).toBe(true);
    }
  });

  it('半身像 59 万面，单独列出不参与档位合计', () => {
    expect(BUST_TRIANGLES).toBe(590_756);
    // 近景 9 件基础道具 = 890,354（不含特写灶 38.7 万）
    expect(trianglesForLod('near')).toBe(890_354);
    // 近景 + 灶 + 半身像 = 186.8 万（"全部 GLB 都在场"的极端口径）
    expect(trianglesForLod('near') + PROP_TRIANGLES['prop-stove']! + BUST_TRIANGLES).toBe(1_868_288);
  });

  it('近景 89 万面在桌面预算（12M）内，且只占 7.4%', () => {
    const DESKTOP_SCENE_TRIANGLES = 12_000_000;
    expect(trianglesForLod('near')).toBeLessThan(DESKTOP_SCENE_TRIANGLES);
    expect(trianglesForLod('near') / DESKTOP_SCENE_TRIANGLES).toBeLessThan(0.08);
  });
});

describe('摆位表', () => {
  it('每件道具都有摆位（10 件道具 → 10 条，含可选的灶）', () => {
    expect(KITCHEN_PROP_PLACEMENTS).toHaveLength(KITCHEN_PROPS.length);
  });

  it('摆位里的 key 全部已登记，且不重复', () => {
    const known = new Set(KITCHEN_PROPS.map((p) => p.key));
    const seen = new Set<string>();
    for (const p of KITCHEN_PROP_PLACEMENTS) {
      expect(known.has(p.key), `摆位引用了未登记的 "${p.key}"`).toBe(true);
      expect(seen.has(p.key), `"${p.key}" 摆了两次（本场景不需要重复摆位）`).toBe(false);
      seen.add(p.key);
    }
  });

  it('坐标都在后厨内部（7m 宽 × 12m 长，内表面 ±3.4 / ±5.9）', () => {
    // 墙面内表面：x = ±(3.5 - 0.1) = ±3.4，z = ±(6 - 0.1) = ±5.9
    const INNER_X = 3.4;
    const INNER_Z = 5.9;
    for (const p of KITCHEN_PROP_PLACEMENTS) {
      expect(Math.abs(p.pos[0]), `${p.key} 的 x 越出墙面`).toBeLessThanOrEqual(INNER_X);
      expect(Math.abs(p.pos[2]), `${p.key} 的 z 越出墙面`).toBeLessThanOrEqual(INNER_Z);
      expect(p.pos[1], `${p.key} 的 y 不能为负`).toBeGreaterThanOrEqual(0);
    }
  });

  it('y 是底面高度，且必须等于某个实心盒的顶面（不能悬空）', async () => {
    // 为什么这条必须有：`Room.seats` 只是座位定义、**不产生几何**。
    // 实测第一版把粽子摆在"板凳面"（y=0.42），画面里它直接落到地上。
    // `static` 和 `props` 都要算（可推动的周转箱在 `props` 里，不在 `static`）。
    //
    // ═══ 为什么用内联快照而不是 import rooms/jiahao-kitchen ═══
    // tsconfig 的 include 只有 `src`，但 import 链会把 `rooms/` 拉进 tsc 的编译图，
    // 于是 rooms 里任何 unused 警告都变成"src 的编译错误"——
    // 而那些文件不归这一层维护，改不动也修不了（实测：`lightTubeLights` 未使用）。
    //
    // 快照的漂移风险由 `tools/verify-kitchen-render.mjs` 兜住：那个脚本
    // **真的读 `rooms/jiahao-kitchen.ts`** 并做同一项检查，所以只要房间改动了
    // 支撑面高度，验收脚本会立刻失败，而不是这个单测悄悄通过。
    const supports: Array<{ minX: number; maxX: number; minZ: number; maxZ: number; topY: number }> = [
      // 灶台（-x 墙）：中心 [-3.15, 0.425, -2.0]，尺寸 [0.75, 0.85, 4.8]
      { minX: -3.525, maxX: -2.775, minZ: -4.4, maxZ: 0.4, topY: 0.85 },
      // 备菜台（+x 墙）：中心 [3.15, 0.45, 1.5]，尺寸 [0.7, 0.9, 4.0]
      { minX: 2.8, maxX: 3.5, minZ: -0.5, maxZ: 3.5, topY: 0.9 },
      // 置物架第一层：中心 [-1.2, 1.4, -5.75]，尺寸 [3.2, 0.06, 0.4]
      { minX: -2.8, maxX: 0.4, minZ: -5.95, maxZ: -5.55, topY: 1.43 },
      // 周转箱 ×2（Room.props，动态刚体）：中心 [1.8, 0.2 / 0.6, -1.2]，尺寸 [0.5, 0.4, 0.4]
      { minX: 1.55, maxX: 2.05, minZ: -1.4, maxZ: -1.0, topY: 0.4 },
      { minX: 1.55, maxX: 2.05, minZ: -1.4, maxZ: -1.0, topY: 0.8 },
      // 地面（后厨 7×12）：顶面 y=0
      { minX: -3.5, maxX: 3.5, minZ: -6, maxZ: 6, topY: 0 },
    ];

    for (const p of KITCHEN_PROP_PLACEMENTS) {
      const [x, y, z] = p.pos;
      const support = supports.find(
        (b) =>
          x >= b.minX - 0.02 &&
          x <= b.maxX + 0.02 &&
          z >= b.minZ - 0.02 &&
          z <= b.maxZ + 0.02 &&
          Math.abs(b.topY - y) < 0.06,
      );
      expect(
        support,
        `${p.key} 的 y=${y} 没有实心盒托着（会悬空或落地）。` +
        `注意 Room.seats 不产生几何，墙上也没有挂钩。` +
        `若房间几何改过，请同步更新本测试的快照与 verify-kitchen-render.mjs。`,
      ).toBeDefined();
    }
  });

  it('不把道具摆在走道中央（走道要留给角色）', () => {
    for (const p of KITCHEN_PROP_PLACEMENTS) {
      const x = p.pos[0];
      // 例外：粽子在地面上（板凳旁，走道边缘），是设计如此
      if (p.key === 'prop-zongzi') continue;
      // 走道中央 = |x| < 1.5 且贴地。台面上的东西（y ≥ 0.4）不算占走道。
      const blocksAisle = Math.abs(x) < 1.5 && p.pos[1] < 0.1;
      expect(blocksAisle, `${p.key} 摆在走道中央（x=${x}, y=${p.pos[1]}）`).toBe(false);
    }
  });
});

describe('countDrawCalls', () => {
  it('单 mesh 单材质 = 1 次', async () => {
    const THREE = await import('three');
    const root = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial();
    root.add(new THREE.Mesh(geo, mat));
    expect(countDrawCalls(root)).toBe(1);
    geo.dispose();
    mat.dispose();
  });

  it('多材质 mesh 按材质数拆成多次 draw（three 的 group 行为）', async () => {
    const THREE = await import('three');
    const root = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const m1 = new THREE.MeshStandardMaterial();
    const m2 = new THREE.MeshStandardMaterial();

    const single = new THREE.Mesh(geo, m1);
    const multi = new THREE.Mesh(geo, [m1, m2]);
    root.add(single);
    root.add(multi);

    expect(countDrawCalls(root)).toBe(3);
    geo.dispose();
    m1.dispose();
    m2.dispose();
  });

  it('非 mesh 节点不计（Group / Light / Camera）', async () => {
    const THREE = await import('three');
    const root = new THREE.Group();
    root.add(new THREE.Group());
    root.add(new THREE.PointLight());
    root.add(new THREE.PerspectiveCamera());
    expect(countDrawCalls(root)).toBe(0);
  });
});
