import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityBuilding, CityData, CitySkylineLandmark, Point2 } from './data';
import { massingPlan } from './massing';
import { massingSolidGeometry } from './geometry';
import { emptyGeometry } from './mesh-builder';

/**
 * 出界天际线远景层（赛格广场 / 深业上城 / 大疆天空之城 / 前海世茂）。
 *
 * **为什么需要这一层**：这 4 栋真实高楼在样区外（东 1.7km / 北 1.2km / 西 1.5km），
 * 但它们真的在福田/南山的视线里。挪进样区是"摆好看"（用户的判定标准就是不要这个），
 * 塞进 `buildings[]` 又会把射线、出生点、切瓦片、碰撞全拖进来。
 *
 * 所以：**纯视觉、单批次、按真实坐标放在雾里**。
 *
 * 三条硬边界：
 * 1. **不碰撞、不投影**：玩家走不到（最近的也在 1.2km 外），远景楼投影只会白烧 shadow map；
 * 2. **一个 mesh**：4 栋合并成一份几何，1 个 draw call（和 `city-ridges` 同一套纪律）；
 * 3. **确定性**：形体来自 `massingPlan()`（数据 tiers 优先，否则 hash），两次生成逐字节一致。
 *
 * 坐标陷阱（读 `resolveRings()`）：数据里的 `rings` 可能是**世界米制**，也可能是
 * **以 `center` 为原点的局部坐标**——两种都会出现，所以按"轮廓包围盒中心离 center 多远"判定。
 */

/** 远景层的配色与阈值。改颜色要和 `materials.ts#ridgeMaterial` 的 0x35485a 一起看。 */
export const SKYLINE = {
  /**
   * 远景楼体基准色（**sRGB**，写入顶点色时转线性，见 `srgbToLinear()`）。
   * 参照山脊 0x35485a，比它亮一档：远景楼要读成"雾里的一层剪影"，
   * 不是发光白盒子（第一版用 0.40/0.45/0.50 写进线性空间就是这么翻车的）。
   */
  base: [0.26, 0.30, 0.36] as const,
  /** 屋顶封顶色（比墙略深，远景能读出"有顶"）。 */
  roof: [0.20, 0.24, 0.29] as const,
  /** 逐栋亮度抖动（±），保证一排远景楼不是一个色块；由 id 的稳定 hash 决定。 */
  tintSpread: 0.05,
  /**
   * 局部坐标判定阈值（米）：轮廓包围盒中心离 `center` 超过它，就认为 rings 是局部坐标，
   * 按 `center` 平移。50m 远大于任何真实楼的轮廓半径误差，又远小于 1km 量级的间距。
   */
  localRingThreshold: 50,
} as const;

/** 稳定 32 位 hash（FNV-1a 变体），只用于远景层 ±tintSpread 的抖动。 */
function tintHash(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * sRGB → 线性。**顶点色属性走的是线性空间**（three r170 默认 colorManagement 开），
 * 直接把 0.29 这种 sRGB 直觉值写进去，渲染出来是 sRGB 0.57 的浅灰——
 * 实测第一版那两栋远景楼就是这样变成"白纸板"，比远处的山脊（0x35485a）亮一大截。
 */
function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/**
 * 把 `rings` 归一到**世界米制**。
 *
 * 两种数据写法都接受：
 * - 世界坐标：直接返回（生成器常用，因为可以复用 build_city 的投影）；
 * - 局部坐标：整体平移到 `center`（手写 overrides 更省字）。
 *
 * 判据是"轮廓包围盒中心到 `center` 的距离"，不是"最小的那个坐标"——
 * 世界坐标的楼中心可能正好在原点附近（样区本来就在原点周围），距离判据更稳。
 */
function resolveRings(spec: CitySkylineLandmark): Point2[][] {
  const rings = spec.rings.map(loop => loop.map(([x, z]) => [x, z] as Point2));
  const first = rings[0];
  if (!first || first.length < 3) return rings;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of first) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  if (Math.hypot(cx - spec.center[0], cz - spec.center[1]) <= SKYLINE.localRingThreshold) return rings;
  const dx = spec.center[0] - cx, dz = spec.center[1] - cz;
  return rings.map(loop => loop.map(([x, z]) => [x + dx, z + dz] as Point2));
}

/** 远景地标 → 一份"类建筑"（`massingPlan()` / `buildingGeometry()` 都按这个接口吃）。 */
function asBuilding(spec: CitySkylineLandmark): CityBuilding {
  return {
    id: `skyline:${spec.id}`,
    name: spec.name,
    height: spec.height,
    heightSource: 'ctbuh',
    // 远景全是地标塔楼：给 office 让 100m+ 有退台/塔冠（hash 路径的兜底 shape）。
    kind: 'office',
    ...(spec.massing ? { massing: spec.massing } : {}),
    rings: resolveRings(spec),
  };
}

/**
 * 整层远景楼体：4 栋左右，合并成**一个** BufferGeometry（顶点色、无 uv）。
 *
 * 空数据/全部退化 → `emptyGeometry()`（`hasVertices()` 为 false，`mountSkyline()` 不建 mesh）。
 */
export function skylineGeometry(data: CityData): THREE.BufferGeometry {
  const specs = data.skylineLandmarks ?? [];
  if (!specs.length) return emptyGeometry();
  const parts: THREE.BufferGeometry[] = [];
  for (const spec of specs) {
    if (!(spec.height > 0) || !spec.rings.length) continue;
    const building = asBuilding(spec);
    const geometry = massingSolidGeometry(building, massingPlan(building));
    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');
    if (!position || !normal || position.count === 0) { geometry.dispose(); continue; }
    // 逐栋亮度抖动：远景层不能是一个色块，但也不能花——±0.05 只有明暗差别。
    // 抖动在 **sRGB** 里做，写完再转线性（见 `srgbToLinear()` 的注释）。
    const hash = tintHash(spec.id);
    const shift = ((hash % 1000) / 1000 - 0.5) * 2 * SKYLINE.tintSpread;
    const colors = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i++) {
      const roof = Math.abs(normal.getY(i)) > 0.9;
      const base = roof ? SKYLINE.roof : SKYLINE.base;
      colors[i * 3] = srgbToLinear(Math.max(0, Math.min(1, base[0] + shift)));
      colors[i * 3 + 1] = srgbToLinear(Math.max(0, Math.min(1, base[1] + shift)));
      colors[i * 3 + 2] = srgbToLinear(Math.max(0, Math.min(1, base[2] + shift)));
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    parts.push(geometry);
  }
  if (!parts.length) return emptyGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false);
  if (parts.length > 1) for (const part of parts) part.dispose();
  if (!merged) return emptyGeometry();
  merged.computeBoundingSphere();
  return merged;
}
