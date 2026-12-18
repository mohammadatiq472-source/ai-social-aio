/**
 * 地面导航线（2026-11-25）：设了航点后，沿路线在地面上铺一条蓝色带子（百度/高德步行导航口径）。
 *
 * 用户拍板：雷达去掉之后，关上手机回到街上要能看出往哪走——不加 HUD 小地图，而是"画在地面上"。
 *
 * 做法：
 * - 路线点来自 NavRadar（与手机地图同一条 Dijkstra 路线），这里不再算路；
 * - 只铺玩家前方 MAX_AHEAD 米（远处看不见，铺了也是浪费三角形），每 STEP 米一个截面；
 * - 截面高度用物理射线打地面（`groundHeightAt`）再 +LIFT，桥面/台阶/人行道边沿都贴得住；
 *   打不到（瓦片还没加载）就用铺装高度兜底；
 * - 一个 mesh、一个 draw call、一张 64×64 程序化贴图（白边 + 蓝底 + 白色箭头），
 *   贴图沿路线方向重复、每帧往前滚一点，读作"往这边走"；
 * - 材质不受光照、略带自发光（夜里也看得见），depthWrite 关掉 + polygonOffset，不和地面打架；
 * - 离终点 < ARRIVE 米时整条淡出；航点清掉立即消失。
 *
 * 纯几何函数（resampleAhead / ribbon）不碰 three 的场景，单测守着。
 */
import * as THREE from 'three';

export const GROUND_ROUTE = {
  /** 前方铺多远（米）。 */
  maxAhead: 140,
  /** 截面间距（米）。 */
  step: 2,
  /** 带宽（米）。 */
  /** 带宽（米）：用户反馈加宽，2.6m 接近一条人行道的宽度，远处也看得清。 */
  width: 2.6,
  /** 离地高度（米）：贴地但不 z-fight。 */
  lift: 0.06,
  /** 到达半径（米）：进入后整条淡出。 */
  arrive: 12,
  /** 贴图沿路线重复周期（米）。 */
  tile: 3,
  /** 贴图滚动速度（米/秒）。 */
  flow: 1.2,
  /** 路线重采样触发距离：玩家走出这么远才重建几何。 */
  rebuildMove: 2,
  /**
   * 相邻截面允许的最大抬升（米）。射线从 y=80 往下打，挨着楼的点会先打到楼顶/雨棚、
   * 整条线竖起来贴墙（用户实测反馈）。高度跳变超过这个值就丢弃这次命中、沿用前一个点。
   * 只限制往上；下坡不设限（台阶/下穿道正常下降）。
   */
  maxStep: 1.5,
  color: '#2f7cf6',
} as const;

export interface P2 { x: number; z: number }

/**
 * 从玩家最近的路线位置开始，沿折线往前每 step 米取一个点，取满 maxAhead 为止。
 * 返回的第一个点是玩家在路线上的投影（不是路线起点），所以走过的部分自然消失。
 */
export function resampleAhead(points: readonly P2[], from: P2, step: number, maxAhead: number): P2[] {
  if (points.length < 2) return [];
  // 1. 玩家在折线上的最近投影（段索引 + 段内参数）
  let best = { seg: 0, t: 0, d: Infinity };
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((from.x - a.x) * dx + (from.z - a.z) * dz) / len2)) : 0;
    const px = a.x + dx * t, pz = a.z + dz * t;
    const d = Math.hypot(from.x - px, from.z - pz);
    if (d < best.d) best = { seg: i, t, d };
  }
  // 2. 从投影点沿折线前进
  const out: P2[] = [];
  let seg = best.seg;
  let a = points[seg]!, b = points[seg + 1]!;
  let cur = { x: a.x + (b.x - a.x) * best.t, z: a.z + (b.z - a.z) * best.t };
  out.push(cur);
  let travelled = 0;
  let carry = 0; // 距离下一个采样点还差多少
  carry = step;
  while (travelled < maxAhead && seg < points.length - 1) {
    b = points[seg + 1]!;
    const remain = Math.hypot(b.x - cur.x, b.z - cur.z);
    if (remain >= carry) {
      const k = carry / remain;
      cur = { x: cur.x + (b.x - cur.x) * k, z: cur.z + (b.z - cur.z) * k };
      travelled += carry;
      out.push(cur);
      carry = step;
    } else {
      carry -= remain;
      travelled += remain;
      cur = { x: b.x, z: b.z };
      seg += 1;
      if (seg >= points.length - 1) {
        // 终点：补上最后一个点（不足一个 step 也要画到头）
        const last = out[out.length - 1]!;
        if (Math.hypot(last.x - b.x, last.z - b.z) > 0.05) out.push({ x: b.x, z: b.z });
      }
    }
  }
  return out;
}

export interface Ribbon {
  positions: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  /** 带子总长（米），给贴图重复用。 */
  length: number;
}

/**
 * 把中心线（带高度）展成一条贴地带子：每点左右各一个顶点，法向用相邻点的切线求（转角处平滑）。
 * uv.u ∈ {0,1} 横跨带宽；uv.v = 累计长度 / tile（贴图沿路线重复）。
 */
export function ribbon(center: readonly { x: number; y: number; z: number }[], width: number, tile: number): Ribbon {
  const n = center.length;
  const positions = new Float32Array(Math.max(0, n) * 2 * 3);
  const uvs = new Float32Array(Math.max(0, n) * 2 * 2);
  const indices = new Uint32Array(Math.max(0, n - 1) * 6);
  let length = 0;
  for (let i = 0; i < n; i++) {
    const p = center[i]!;
    const prev = center[Math.max(0, i - 1)]!, next = center[Math.min(n - 1, i + 1)]!;
    let tx = next.x - prev.x, tz = next.z - prev.z;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl; tz /= tl;
    // 左法向（俯视 x 右、z 下）：(-tz, tx)
    const nx = -tz, nz = tx;
    if (i > 0) length += Math.hypot(p.x - center[i - 1]!.x, p.z - center[i - 1]!.z);
    const h = width / 2;
    positions.set([p.x + nx * h, p.y, p.z + nz * h, p.x - nx * h, p.y, p.z - nz * h], i * 6);
    const v = length / tile;
    uvs.set([0, v, 1, v], i * 4);
  }
  for (let i = 0; i + 1 < n; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.set([a, c, b, b, c, d], i * 6);
  }
  return { positions, uvs, indices, length };
}

/** 64×64 程序化贴图：白边 + 蓝底 + 白色 V 形箭头（指向 +v，即路线前进方向）。 */
function makeArrowTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = GROUND_ROUTE.color;
  ctx.fillRect(5, 0, size - 10, size);
  // 箭头：canvas 的 y 向下 = 贴图 v 递减；three 的 flipY 默认翻转，所以画"尖朝上"即指向前进方向
  ctx.strokeStyle = 'rgba(255,255,255,.92)';
  ctx.lineWidth = 7;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(18, 42);
  ctx.lineTo(32, 24);
  ctx.lineTo(46, 42);
  ctx.stroke();
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export interface GroundRouteHost {
  /** 当前路线（世界米制折线）与终点；null = 没有航点。 */
  route(): { points: readonly P2[]; target: P2 } | null;
  /** 地面高度（物理射线）；打不到返回 null。 */
  groundY(x: number, z: number): number | null;
  /** 兜底高度（铺装面）。 */
  fallbackY: number;
}

export interface GroundRouteState {
  visible: boolean;
  points: number;
  length: number;
  opacity: number;
  rebuilds: number;
}

/**
 * 逐点高度钳制（纯函数）：任何点比前一个**已接受**点高出超过 maxStep，就丢弃这次射线命中、
 * **沿用前一个点的高度**（等值，不是 prev+maxStep）。沿墙连续命中时线保持在玩家脚下高度，
 * 不会一台阶一台阶爬上去；正常缓坡（每步 < maxStep）不受影响。
 * 第一个点的参考高度是 `playerY`（玩家脚下）；首个采样点自身也按它钳制。下坡不加限制。
 */
export function clampStep(ys: readonly (number | null)[], playerY: number, fallbackY: number, maxStep: number): number[] {
  const out: number[] = [];
  let prev = playerY;
  for (const raw of ys) {
    const y = raw ?? fallbackY;
    const accepted = y - prev > maxStep ? prev : y;
    out.push(accepted);
    prev = accepted;
  }
  return out;
}

export class GroundRoute {
  readonly mesh: THREE.Mesh;
  private readonly geometry = new THREE.BufferGeometry();
  private readonly material: THREE.MeshBasicMaterial;
  private readonly texture: THREE.CanvasTexture | null;
  private anchor = { x: Infinity, z: Infinity };
  private routeKey = '';
  private stateValue: GroundRouteState = { visible: false, points: 0, length: 0, opacity: 0, rebuilds: 0 };
  private offset = 0;

  constructor(private readonly host: GroundRouteHost) {
    this.texture = makeArrowTexture();
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.texture,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
      fog: true,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'city-ground-route';
    this.mesh.renderOrder = 2;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
  }

  get state(): GroundRouteState { return { ...this.stateValue }; }

  /** 每帧调：路线变了或人走出 rebuildMove 才重建；其余时间只滚贴图、调透明度。 */
  update(player: { x: number; z: number }, dt: number): void {
    const route = this.host.route();
    if (!route || route.points.length < 2) {
      if (this.mesh.visible) { this.mesh.visible = false; this.stateValue = { ...this.stateValue, visible: false, opacity: 0 }; }
      this.routeKey = '';
      return;
    }
    const key = `${route.points.length}:${route.target.x.toFixed(1)},${route.target.z.toFixed(1)}:${route.points[0]!.x.toFixed(0)},${route.points[0]!.z.toFixed(0)}`;
    const moved = Math.hypot(player.x - this.anchor.x, player.z - this.anchor.z);
    if (key !== this.routeKey || moved > GROUND_ROUTE.rebuildMove) {
      this.rebuild(route.points, player);
      this.routeKey = key;
    }
    const toTarget = Math.hypot(route.target.x - player.x, route.target.z - player.z);
    const want = toTarget < GROUND_ROUTE.arrive ? 0 : 0.92;
    const opacity = this.material.opacity + (want - this.material.opacity) * Math.min(1, dt * 6);
    this.material.opacity = opacity;
    this.mesh.visible = opacity > 0.01 && this.stateValue.points > 1;
    if (this.texture) {
      this.offset = (this.offset - (GROUND_ROUTE.flow / GROUND_ROUTE.tile) * dt) % 1;
      this.texture.offset.y = this.offset;
    }
    this.stateValue = { ...this.stateValue, visible: this.mesh.visible, opacity: +opacity.toFixed(3) };
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.texture?.dispose();
    this.mesh.removeFromParent();
  }

  private rebuild(points: readonly P2[], player: P2): void {
    this.anchor = { x: player.x, z: player.z };
    const flat = resampleAhead(points, player, GROUND_ROUTE.step, GROUND_ROUTE.maxAhead);
    // 起点离玩家太近会钻进脚下（被角色挡住看不见）：从玩家前方 0.8m 开始画
    const rawY = flat.map(p => this.host.groundY(p.x, p.z));
    const playerY = this.host.groundY(player.x, player.z) ?? this.host.fallbackY;
    const ys = clampStep(rawY, playerY, this.host.fallbackY, GROUND_ROUTE.maxStep);
    const center = flat.map((p, i) => ({ x: p.x, y: ys[i]! + GROUND_ROUTE.lift, z: p.z }));
    const strip = ribbon(center, GROUND_ROUTE.width, GROUND_ROUTE.tile);
    this.geometry.setAttribute('position', new THREE.BufferAttribute(strip.positions, 3));
    this.geometry.setAttribute('uv', new THREE.BufferAttribute(strip.uvs, 2));
    this.geometry.setIndex(new THREE.BufferAttribute(strip.indices, 1));
    this.geometry.computeBoundingSphere();
    this.stateValue = { ...this.stateValue, points: center.length, length: +strip.length.toFixed(1), rebuilds: this.stateValue.rebuilds + 1 };
  }
}
