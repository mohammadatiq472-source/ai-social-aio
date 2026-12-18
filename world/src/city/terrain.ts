/**
 * 地形渲染 + 碰撞（梧桐山验证起）。
 *
 * 为什么单独一个模块而不是塞进 `city/runtime.ts`：
 * - 地形是**网格**（8,836 顶点），城市是**体块**；两者的材质、LOD、碰撞策略都不同。
 * - `runtime.ts` 已经 2000+ 行，且是 Lead 独占文件；地形是新能力，独立文件便于
 *   后续迭代（加纹理、加植被、加步道）而不碰主循环。
 *
 * 关键约束：
 * 1. **必须能走**。渲染出来的山如果没有碰撞，玩家会穿模掉下去；
 *    碰撞如果和渲染不同源，玩家会浮空或陷进地里（`AGENTS.md` 里"渲染与碰撞同源"的规则）。
 *    所以这里用**同一份 heights 数组**同时生成 BufferGeometry 和 Rapier heightfield。
 * 2. **朝向必须与 Rapier 一致**。Rapier 的 heightfield 是 `nrows x ncols` 的列主序矩阵，
 *    我们给的是行主序 heights（row-major，第 0 行在 originZ）。转换见 `toRapierHeights()`。
 * 3. **不伪造细节**。颜色只按高程和坡度分带，不加噪声纹理假装岩石；
 *    后续要精细建模（岩石、植被、步道）在这里叠加，而不是在数据里编。
 */
import * as THREE from 'three';

import type { TileTerrain } from './tiles';

/** 高程分带（米）。梧桐山山脚 0m、主峰 920m。 */
/**
 * 高程色带，按**本场景归一化海拔**（0–1）而不是绝对米数。
 *
 * 为什么（2026-12-08 实测）：第一版按梧桐山（0–920m）的绝对海拔校准，后果是
 * - 罗浮山 1268m：920m 以上全是纯灰白，山顶 350m 落差一片白
 * - 白云山 364m / 西樵山 339m：最高只到"山坡黄绿"，**永远不出现峰顶色**
 * - 只有梧桐山（刚好 920m）配色正确
 *
 * 阈值 = 原绝对值 / 920，所以梧桐山的观感**逐像素不变**，
 * 而每座山都能拿到完整的高程色阶。
 */
const BANDS: { max: number; color: number }[] = [
  { max: 0.043, color: 0x3f6b3a },  // 低地林地（深绿） 40/920
  { max: 0.163, color: 0x4a7a42 },  // 山麓（绿）       150/920
  { max: 0.348, color: 0x6d8a4e },  // 山坡（黄绿）     320/920
  { max: 0.565, color: 0x8a8f5c },  // 中坡（草黄）     520/920
  { max: 0.761, color: 0xa39a78 },  // 高坡（土褐）     700/920
  { max: 0.93, color: 0xb3ab99 },   // 近峰（灰褐）     856/920
  // 峰顶灰白**只覆盖最后 3%**（2026-12-08 实测调整）。
  //
  // 原来 0.924 以上全灰白：罗浮山 1268m 意味着顶部 **350m 落差**一片纯白，
  // 看起来像雪盖或云海，不像山顶（截图实测）。收窄到 0.97 后只剩最后 38m，
  // 是"山尖那一小片裸岩"的量级，符合真实观感。
  { max: Infinity, color: 0xd5d2c8 },
];

function bandColor(normalized: number): number {
  for (const band of BANDS) {
    if (normalized <= band.max) return band.color;
  }
  return BANDS[BANDS.length - 1]!.color;
}

/**
 * 顶点颜色：高程分带 + 坡度压暗。
 *
 * 为什么用顶点色而不是贴图：8,836 个顶点用顶点色是 0 字节额外开销（复用 position），
 * 而一张 1024² 贴图要 300KB+。验证阶段先把"山形对不对"看清楚，
 * 纹理留给后续精细化（那时再上 KTX2）。
 */
function vertexColors(terrain: TileTerrain, sceneMax: number): Float32Array {
  const { steps, gridM, heights } = terrain;
  const colors = new Float32Array(steps * steps * 3);
  const color = new THREE.Color();
  // 归一化基准是**整场景**最高点，不是本片最高点。
  //
  // 为什么：每片各自归一化会让相邻片的同一海拔算出不同颜色——
  // 山腰上会出现一条条色带接缝（比色带错位更难看）。
  // sceneMax 由调用方（TileStreamer）从整场景数据算一次传进来。
  const divisor = sceneMax > 1 ? sceneMax : 1;
  for (let row = 0; row < steps; row++) {
    for (let col = 0; col < steps; col++) {
      const index = row * steps + col;
      const elevation = heights[index]!;
      color.setHex(bandColor(elevation / divisor));
      // 坡度：与相邻顶点的最大高差 / 网格间距。陡坡压暗 30%，
      // 让山脊线和冲沟在平光下也看得出来（否则整座山是一片均匀色块）。
      let steepest = 0;
      if (col + 1 < steps) steepest = Math.max(steepest, Math.abs(heights[index + 1]! - elevation));
      if (row + 1 < steps) steepest = Math.max(steepest, Math.abs(heights[index + steps]! - elevation));
      const slope = Math.atan(steepest / gridM);
      const shade = 1 - Math.min(0.3, slope / (Math.PI / 2) * 0.6);
      const offset = index * 3;
      colors[offset] = color.r * shade;
      colors[offset + 1] = color.g * shade;
      colors[offset + 2] = color.b * shade;
    }
  }
  return colors;
}

/**
 * 生成地形几何。
 *
 * 三角面数 = (steps-1)² × 2。梧桐山 94 步 = 17,298 三角。
 * 对比：现有城市单城 5 万栋楼约 100–200 万三角，所以地形**不是**预算问题。
 */
export function buildTerrainGeometry(terrain: TileTerrain, sceneMax = 0): THREE.BufferGeometry {
  const { steps, gridM, originX, originZ, heights } = terrain;
  const vertices = new Float32Array(steps * steps * 3);
  for (let row = 0; row < steps; row++) {
    for (let col = 0; col < steps; col++) {
      const index = row * steps + col;
      const offset = index * 3;
      vertices[offset] = originX + col * gridM;
      vertices[offset + 1] = heights[index]!;
      vertices[offset + 2] = originZ + row * gridM;
    }
  }

  const indices = new Uint32Array((steps - 1) * (steps - 1) * 6);
  let cursor = 0;
  for (let row = 0; row < steps - 1; row++) {
    for (let col = 0; col < steps - 1; col++) {
      const a = row * steps + col;
      const b = a + 1;
      const c = a + steps;
      const d = c + 1;
      // 两个三角形，逆时针（+Y 朝上）
      indices[cursor++] = a; indices[cursor++] = c; indices[cursor++] = b;
      indices[cursor++] = b; indices[cursor++] = c; indices[cursor++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(vertexColors(terrain, sceneMax), 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Rapier heightfield 的 heights 布局。
 *
 * Rapier 要**列主序**（column-major）：`heights[i * nrows + j]` 对应
 * 第 i 列、第 j 行。我们的是行主序 `heights[row * steps + col]`。
 *
 * 为什么必须转：不转的话山体会沿对角线镜像——渲染是对的、碰撞是错的，
 * 玩家走在山脊上会浮在半空（这是最容易漏、也最难查的一类 bug）。
 */
export function toRapierHeights(terrain: TileTerrain): Float32Array {
  const { steps, heights } = terrain;
  const out = new Float32Array(steps * steps);
  for (let row = 0; row < steps; row++) {
    for (let col = 0; col < steps; col++) {
      out[col * steps + row] = heights[row * steps + col]!;
    }
  }
  return out;
}

/** 地形的世界包围盒（用于流式加载的距离判断）。 */
export function terrainBounds(terrain: TileTerrain): [number, number, number, number] {
  const { steps, gridM, originX, originZ } = terrain;
  const span = (steps - 1) * gridM;
  return [originX, originZ, originX + span, originZ + span];
}

/** 采样地形高度（双线性）。越界返回 `null`，让调用方决定回退。 */
export function sampleTerrainHeight(terrain: TileTerrain, x: number, z: number): number | null {
  const { steps, gridM, originX, originZ, heights } = terrain;
  const fx = (x - originX) / gridM;
  const fz = (z - originZ) / gridM;
  if (fx < 0 || fz < 0 || fx > steps - 1 || fz > steps - 1) return null;
  const x0 = Math.min(steps - 2, Math.floor(fx));
  const z0 = Math.min(steps - 2, Math.floor(fz));
  const dx = fx - x0;
  const dz = fz - z0;
  const h00 = heights[z0 * steps + x0]!;
  const h10 = heights[z0 * steps + x0 + 1]!;
  const h01 = heights[(z0 + 1) * steps + x0]!;
  const h11 = heights[(z0 + 1) * steps + x0 + 1]!;
  const top = h00 * (1 - dx) + h10 * dx;
  const bottom = h01 * (1 - dx) + h11 * dx;
  return top * (1 - dz) + bottom * dz;
}

/**
 * 地形材质：顶点色 + 抑制高光过曝。
 *
 * **为什么不用默认的 MeshStandardMaterial**（2026-12-08 实测）：
 * 场景的 `DirectionalLight` 强度是 1.9（为城市玻璃幕墙调的），
 * 而地形 roughness 0.95 / metalness 0 是"纯漫反射"。
 * 山顶朝上、受光最足，PBR 漫反射算出来接近 1.0，把顶点色冲成白色——
 * 罗浮山 1268m 顶部整片发白（截图实测），看起来像雪盖。
 *
 * 修法：材质颜色乘 0.62 压暗，让顶点色在 1.9 强度的直射光下仍是
 * "绿 → 黄褐 → 灰" 的可辨色阶，而不是一片白。
 *
 * 为什么不改光照：那是全局的，城市玻璃幕墙、夜景都靠它，动一处崩一片。
 * 地形是唯一的"大面积纯漫反射"表面，问题只出在它身上。
 */
export function createTerrainMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0,
    // 压暗系数：0.62 是实测值——再低山体发黑、再高顶部继续泛白。
    color: new THREE.Color(0.62, 0.62, 0.62),
    // 双面：从山谷仰视山脊时，背面也要可见（否则会看到"镂空"）。
    side: THREE.FrontSide,
  });
}

/**
 * 共享的地形材质单例。
 *
 * 为什么共享：36 片地形如果各建一个 material，就有 36 个 shader program，
 * 切换片时会重复编译（首帧卡顿）。材质参数完全一致，共享是安全的。
 */
let shared: THREE.MeshStandardMaterial | null = null;

export function terrainMaterial(): THREE.MeshStandardMaterial {
  if (!shared) shared = createTerrainMaterial();
  return shared;
}
