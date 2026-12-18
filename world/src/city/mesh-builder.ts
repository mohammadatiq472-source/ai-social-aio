import * as THREE from 'three';

/**
 * 顶点色网格的最小构造器：三角形 / 四边形 / 盒子，绕序按期望法线自动纠正。
 *
 * 为什么手写而不是用 BoxGeometry：城市里每栋楼只有几个小盒子，用几何类会留下一堆
 * 临时 BufferGeometry 再合并（属性不一致 + 内存抖动）。一片 1,170 栋的瓦片要生成
 * ~2 万个三角形，每次分配都会直接变成加载时的卡顿。
 *
 * 颜色按字节存（normalized Uint8）：12k 栋的整城屋顶几何若用 Float32 要多占 7.5MB。
 *
 * 拆成独立文件的原因：屋顶细节（geometry.ts）与跨海大桥（seabridge.ts）都要用，
 * 放在任一方的文件里都会造成反向 import 或复制粘贴。
 */

export interface RoofBuilder {
  positions: number[];
  normals: number[];
  colors: number[];
}

/**
 * 追加一个三角形，**绕序按期望法线自动纠正**（只写扁平数字，不建 Vector3）。
 *
 * 为什么手写而不是用 BoxGeometry：屋顶细节每栋楼几个小盒，用几何类会留下一堆
 * 临时 BufferGeometry 再合并（属性不一致 + 内存抖动）。一片 1170 栋的瓦片要生成
 * ~2 万个三角形，这里每次分配都会直接变成加载时的卡顿。
 */
export function pushTriangle(
  builder: RoofBuilder,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  nx: number, ny: number, nz: number,
  color: readonly number[],
): void {
  // 几何法线 = (b-a)×(c-a)；与期望法线反向就交换后两个顶点（否则 FrontSide 上看不到）。
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const dot = (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz;
  const flip = dot < 0;
  const qx = flip ? cx : bx, qy = flip ? cy : by, qz = flip ? cz : bz;
  const rx = flip ? bx : cx, ry = flip ? by : cy, rz = flip ? bz : cz;
  builder.positions.push(ax, ay, az, qx, qy, qz, rx, ry, rz);
  builder.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  // 颜色按字节存（normalized Uint8）：一张 12k 栋的整城屋顶几何，Float32 颜色要多占 7.5MB。
  const r = Math.round(color[0]! * 255), g = Math.round(color[1]! * 255), b = Math.round(color[2]! * 255);
  builder.colors.push(r, g, b, r, g, b, r, g, b);
}

/** 追加一个凸四边形（扇形三角化：2 个三角），绕序同样自动纠正。 */
export function pushQuad(
  builder: RoofBuilder,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
  nx: number, ny: number, nz: number,
  color: readonly number[],
): void {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const dot = (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz;
  if (dot < 0) {
    // 反向：a→d→c 与 a→c→b 与 a→b→c→d 等价（同一个四边形，绕序相反）。
    pushTriangle(builder, ax, ay, az, dx, dy, dz, cx, cy, cz, nx, ny, nz, color);
    pushTriangle(builder, ax, ay, az, cx, cy, cz, bx, by, bz, nx, ny, nz, color);
    return;
  }
  pushTriangle(builder, ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz, color);
  pushTriangle(builder, ax, ay, az, cx, cy, cz, dx, dy, dz, nx, ny, nz, color);
}

/** 一个轴对齐盒子（6 面 × 2 三角），给屋顶设备用。 */
export function pushBox(builder: RoofBuilder, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: readonly number[]): void {
  const x0 = cx - sx / 2, x1 = cx + sx / 2;
  const y0 = cy - sy / 2, y1 = cy + sy / 2;
  const z0 = cz - sz / 2, z1 = cz + sz / 2;
  pushQuad(builder, x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1, 1, 0, 0, color);
  pushQuad(builder, x0, y0, z1, x0, y1, z1, x0, y1, z0, x0, y0, z0, -1, 0, 0, color);
  pushQuad(builder, x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0, 0, 1, 0, color);
  pushQuad(builder, x0, y0, z1, x0, y0, z0, x1, y0, z0, x1, y0, z1, 0, -1, 0, color);
  pushQuad(builder, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, color);
  pushQuad(builder, x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1, color);
}


export function emptyGeometry(): THREE.BufferGeometry {
  // mergeGeometries([]) 返回 null；空街区/空水面不能让调用方拿到 null。
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
  return geometry;
}

/** 把构造器累积的扁平数组装配成一个 BufferGeometry（空则返回空几何）。 */
export function builderGeometry(builder: RoofBuilder): THREE.BufferGeometry {
  if (!builder.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(builder.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(builder.normals, 3));
  // 颜色是 0..255 的整数：第三个参数 normalized=true 让着色器读到 0..1。
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(builder.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 沿任意水平方向的盒子（kit 模块用）：`ux/uz` 是长边方向（单位向量），
 * 宽度沿法线 `(-uz, ux)`。轴对齐 `pushBox` 在斜边立面上会把模块插歪。
 */
export function pushOrientedBox(
  builder: RoofBuilder,
  cx: number, cy: number, cz: number,
  ux: number, uz: number,
  length: number, depth: number, height: number,
  color: readonly number[],
): void {
  const nx = -uz, nz = ux;
  const hx = ux * length / 2, hz = uz * length / 2;
  const dx = nx * depth / 2, dz = nz * depth / 2;
  const y0 = cy - height / 2, y1 = cy + height / 2;
  const corner = (su: number, sn: number, y: number): [number, number, number] =>
    [cx + hx * su + dx * sn, y, cz + hz * su + dz * sn];
  pushQuad(builder, ...corner(-1, 1, y0), ...corner(1, 1, y0), ...corner(1, 1, y1), ...corner(-1, 1, y1), nx, 0, nz, color);
  pushQuad(builder, ...corner(1, -1, y0), ...corner(-1, -1, y0), ...corner(-1, -1, y1), ...corner(1, -1, y1), -nx, 0, -nz, color);
  pushQuad(builder, ...corner(1, -1, y0), ...corner(1, 1, y0), ...corner(1, 1, y1), ...corner(1, -1, y1), ux, 0, uz, color);
  pushQuad(builder, ...corner(-1, 1, y0), ...corner(-1, -1, y0), ...corner(-1, -1, y1), ...corner(-1, 1, y1), -ux, 0, -uz, color);
  pushQuad(builder, ...corner(-1, -1, y1), ...corner(1, -1, y1), ...corner(1, 1, y1), ...corner(-1, 1, y1), 0, 1, 0, color);
  pushQuad(builder, ...corner(-1, 1, y0), ...corner(1, 1, y0), ...corner(1, -1, y0), ...corner(-1, -1, y0), 0, -1, 0, color);
}
