/**
 * 美术方向 B「干净体块 / 建筑沙盘」（用户 2026-11-25 拍板）。
 *
 * 做法：**不改任何生成器与材质工厂**，在城市装配完成后按网格名把材质换成哑光、无贴图的统一配色。
 * 这样 A（现状）和 B 可以用 `?style=b` 随时切换对比，材质线（shader-fx）与车辆线的代码都不用动；
 * 定稿后再把配色下沉到各自的材质工厂里。
 *
 * 规则（数据在 B_PALETTE，一处定义）：
 * - 楼体：5 个相近的暖白/灰白，按网格名哈希取一个（同一批楼同色，批与批之间有轻微差别，避免整片死白）；
 * - 地面：铺装 / 人行道 / 车行道三档灰，车行道最深，读得出路网；
 * - 屋顶零件、街面组件：比楼体深一档；
 * - 车辆、交互物件、地面导航线、招牌：**不碰**（它们有自己的颜色语义）；
 * - 玻璃噪点与湿地面：通过材质线已有的 `__materialFx.set({ wet:false, glass:false })` 关掉，不改它们的代码。
 *
 * 光照不在这里改：B 用现有的白天/黄昏/夜预设，只是材质变哑光后阴影和天光本身就更干净。
 */
import * as THREE from 'three';

export const B_PALETTE = {
  buildings: [0xece7de, 0xe4e6e5, 0xe9e1d6, 0xdfe2e0, 0xf0ebe3],
  roofDetail: 0xcfcac1,
  facadeDetail: 0xd8d3ca,
  paving: 0xe2ded5,
  sidewalk: 0xcdc9c0,
  road: 0x9fa1a3,
  walkway: 0xd8d3c8,
  groundband: 0xcfcbc2,
  streetKit: 0xa8aaa8,
  greens: 0xa9c79a,
  trees: 0x8fb67e,
  ridges: 0xc8d0d2,
  skyline: 0xd5dbdd,
  water: 0x9cc8d8,
} as const;

/** 按网格名分到哪一档（返回 null = 不碰）。纯函数，单测守着。 */
export function bSlot(name: string): keyof typeof B_PALETTE | null {
  if (!name.startsWith('city-')) return null;
  if (/^city-(ground-route|sign|interior|lamp-glow|cars)/.test(name)) return null;
  if (name.startsWith('city-buildings') || name === 'city-tile-lod1' || name.startsWith('city-shell') || name === 'city-roof-wave') return 'buildings';
  // 高架桥面按路面色：当楼体上色时南山 98 座高架看起来像盖在路上的楼（T-029）。
  if (name === 'city-elevated') return 'road';
  if (name === 'city-roofs' || name.startsWith('city-roof-kit')) return 'roofDetail';
  if (name.startsWith('city-streetfront') || name === 'city-facade-kit') return 'facadeDetail';
  if (name === 'city-paving') return 'paving';
  if (name === 'city-sidewalks') return 'sidewalk';
  if (name === 'city-roads') return 'road';
  if (name === 'city-walkways') return 'walkway';
  if (name === 'city-groundband') return 'groundband';
  if (name === 'city-street-kit') return 'streetKit';
  if (name === 'city-greens') return 'greens';
  if (name === 'city-green-trees') return 'trees';
  if (name === 'city-ridges') return 'ridges';
  if (name === 'city-skyline') return 'skyline';
  if (name === 'city-water' || name === 'city-shore') return 'water';
  if (name.startsWith('city-bridges') || name === 'city-sea-bridge') return 'roofDetail';
  return null;
}

/** 同名网格稳定取同一个楼体色（FNV-1a）。 */
export function buildingTone(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
  const list = B_PALETTE.buildings;
  return list[(h >>> 0) % list.length]!;
}

export interface StyleBState { active: boolean; restyled: number; skipped: number; slots: Record<string, number> }

/**
 * 把场景里城市网格换成 B 风格材质。原材质存进 userData，`restore()` 可以换回（A/B 对比用）。
 * 每个原材质只换一次（同一材质被多个网格共享时共用同一个 B 材质）。
 */
export class StyleB {
  private readonly swapped = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private readonly created: THREE.Material[] = [];
  private stateValue: StyleBState = { active: false, restyled: 0, skipped: 0, slots: {} };

  /** 新材质创建后回调：瓦片场景会不断 apply 出新网格，遍历场景只能覆盖调用那一刻。 */
  constructor(private readonly decorate?: (material: THREE.Material, slot: keyof typeof B_PALETTE) => void) {}

  get state(): StyleBState { return { ...this.stateValue, slots: { ...this.stateValue.slots } }; }

  apply(root: THREE.Object3D): StyleBState {
    const cache = new Map<string, THREE.Material>();
    const slots: Record<string, number> = {};
    let restyled = 0, skipped = 0;
    root.traverse(object => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || this.swapped.has(mesh)) return;
      const slot = bSlot(mesh.name || '');
      if (!slot) { skipped++; return; }
      const color = slot === 'buildings' ? buildingTone(mesh.name) : (B_PALETTE[slot] as number);
      const instanced = (mesh as THREE.InstancedMesh).isInstancedMesh === true;
      const original = mesh.material;
      const first = Array.isArray(original) ? original[0] : original;
      // 顶点色会把新颜色"乘暗"：楼体与首层带（深灰底商）都去掉，B 要的就是干净的大面。
      // 街面组件/屋顶零件保留顶点色——那是它们的明暗细节，乘上浅色后仍然读得出形状。
      const vertexColors = !!(first as THREE.MeshStandardMaterial | undefined)?.vertexColors
        && slot !== 'buildings' && slot !== 'groundband';
      // 原材质不受光（远景山脊、天际线是 MeshBasicMaterial，几何里没有法线）：换成受光材质会整片变黑（实测海面那条黑带）。
      const unlit = (first as THREE.Material | undefined)?.type === 'MeshBasicMaterial' || !mesh.geometry?.attributes?.['normal'];
      const key = `${slot}:${color}:${vertexColors}:${instanced}:${unlit}`;
      let material = cache.get(key);
      if (!material) {
        const water = slot === 'water';
        material = unlit ? new THREE.MeshBasicMaterial({ color, vertexColors, fog: true }) : new THREE.MeshStandardMaterial({
          color,
          roughness: water ? 0.35 : 0.92,
          metalness: 0,
          envMapIntensity: water ? 0.6 : 0.12,
          vertexColors,
          // 道路层与铺装叠放：保留原材质的 polygonOffset，否则会 z-fighting。
          polygonOffset: (first as THREE.Material | undefined)?.polygonOffset ?? false,
          polygonOffsetFactor: (first as THREE.Material | undefined)?.polygonOffsetFactor ?? 0,
          polygonOffsetUnits: (first as THREE.Material | undefined)?.polygonOffsetUnits ?? 0,
          transparent: false,
        });
        material.name = `style-b-${slot}`;
        cache.set(key, material);
        this.created.push(material);
        this.decorate?.(material, slot);
      }
      this.swapped.set(mesh, original);
      mesh.material = material;
      slots[slot] = (slots[slot] ?? 0) + 1;
      restyled++;
    });
    // 累计：瓦片场景会多次 apply（每次只处理新网格），状态要反映总数。
    const merged = { ...this.stateValue.slots };
    for (const [k, v] of Object.entries(slots)) merged[k] = (merged[k] ?? 0) + v;
    this.stateValue = { active: true, restyled: this.stateValue.restyled + restyled, skipped, slots: merged };
    return this.state;
  }

  restore(): void {
    for (const [mesh, material] of this.swapped) mesh.material = material;
    this.swapped.clear();
    for (const material of this.created) material.dispose();
    this.created.length = 0;
    this.stateValue = { active: false, restyled: 0, skipped: 0, slots: {} };
  }
}

/** URL 开关：`?style=b`。默认（不带参数）仍是现状 A，直到定稿。 */
export function styleFromUrl(search: string): 'a' | 'b' {
  return /[?&]style=b(?:&|$)/.test(search) ? 'b' : 'a';
}
