/**
 * 路灯下的暖色地面光斑（T-020，2026-11-25）——B 风格夜间街道的"伪光源"。
 *
 * 为什么不做真实点光源：福田 1760 盏路灯，每个点光源都会有逐片元的计算开销，几百个就掉帧。
 * 这里用一个 InstancedMesh + 一张 64×64 径向渐变贴图，每盏灯下面贴一个加法混合的圆斑，
 * 只在黄昏/夜间把 `setStrength` 调高——观感足够，成本是一个 drawCall。
 *
 * 约定：
 * - 圆盘 16 段，半径默认 5.5m，贴地 y 默认 0.03（比标线的 0.02 再高 1cm，防 z-fighting）；
 * - 颜色只用 0xffd9a0（任务给定）；贴图是"中心白 → 边缘透明"，颜色由材质 color 乘上去；
 * - `AdditiveBlending` + `depthWrite: false` + `transparent`：不挡后面的东西，也不写深度；
 * - `setStrength(0..1)`：Lead 按时段调（白天 0、黄昏 0.5、夜 1）；为 0 时整层不可见；
 * - 不挂场景：挂载/时段驱动由 Lead 在 runtime 做。
 *
 * node 测试环境没有 canvas：纹理在无 `document` 时退回同参数的 `DataTexture`（像素同一套径向衰减），
 * 浏览器里仍是 CanvasTexture。
 */

import * as THREE from 'three';

export const LIGHT_POOL_COLOR = 0xffd9a0;
export const LIGHT_POOL_TEXTURE_SIZE = 64;

export interface LightPools {
  mesh: THREE.InstancedMesh;
  /** 0 = 关（mesh.visible=false），1 = 全亮；中间值线性调不透明度。 */
  setStrength(value: number): void;
  dispose(): void;
}

export interface LightPoolOptions {
  /** 贴地高度（米），默认 0.03。 */
  y?: number;
  /** 圆斑半径（米），默认 5.5。 */
  radius?: number;
}

/** 用 canvas 画径向渐变；中心白不透明 → 边缘全透明。 */
function canvasTexture(size: number): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const half = size / 2;
  const gradient = ctx.createRadialGradient(half, half, 0, half, half, half);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.45, 'rgba(255,255,255,0.55)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** 无 document 时的等价贴图：alpha 按 (1 - r/R)² 衰减，rgb 全白（颜色由材质乘）。 */
function dataTexture(size: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.min(1, Math.hypot(x + 0.5 - half, y + 0.5 - half) / half);
      const alpha = Math.round((1 - r) * (1 - r) * 255);
      const index = (y * size + x) * 4;
      data[index] = 255;
      data[index + 1] = 255;
      data[index + 2] = 255;
      data[index + 3] = alpha;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.needsUpdate = true;
  return texture;
}

/**
 * 给每盏路灯建一个地面光斑（同一个 InstancedMesh）。
 * 不修改传入数组；实例矩阵 = 位置 (x, y, z) + 均匀缩放 radius。
 */
export function lightPools(lamps: readonly { x: number; z: number }[], opts: LightPoolOptions = {}): LightPools {
  const y = opts.y ?? 0.03;
  const radius = opts.radius ?? 5.5;

  const texture = canvasTexture(LIGHT_POOL_TEXTURE_SIZE) ?? dataTexture(LIGHT_POOL_TEXTURE_SIZE);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    color: LIGHT_POOL_COLOR,
    transparent: true,
    opacity: 1,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: true,
  });

  // CircleGeometry 在 XY 平面；转到 XZ 平面并让正面朝上。
  const plane = new THREE.CircleGeometry(1, 16);
  plane.rotateX(-Math.PI / 2);

  const mesh = new THREE.InstancedMesh(plane, material, Math.max(1, lamps.length));
  mesh.name = 'city-light-pools';
  mesh.renderOrder = 1;
  // 实例铺满全城，几何包围球只按 1m 圆算，视锥剔除会在斜看时误裁；几千个实例不值得省这一次剔除。
  mesh.frustumCulled = false;

  const dummy = new THREE.Object3D();
  lamps.forEach((lamp, index) => {
    dummy.position.set(lamp.x, y, lamp.z);
    dummy.scale.setScalar(radius);
    dummy.rotation.set(0, 0, 0);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
  });
  mesh.count = lamps.length;
  if (lamps.length > 0) mesh.instanceMatrix.needsUpdate = true;

  const applyStrength = (value: number): void => {
    const strength = Math.min(1, Math.max(0, value));
    mesh.visible = strength > 0 && lamps.length > 0;
    material.opacity = strength;
  };
  applyStrength(1);

  return {
    mesh,
    setStrength(value: number): void { applyStrength(value); },
    dispose(): void {
      mesh.removeFromParent();
      mesh.dispose();
      plane.dispose();
      texture.dispose();
      material.dispose();
    },
  };
}