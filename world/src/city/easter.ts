/**
 * 彩蛋（T-083）：深圳湾大桥日落 / 南山春笋夜景竖向波浪。
 *
 * 本文件只做**数据定位 + 纯状态机**，不碰 DOM、three、shader：
 * - 桥段：给定桥轴算中点、给定黄昏太阳方向算相机 yaw；`BridgeSunset` 负责
 *   「站到桥中间 → 5 秒缓慢转向夕阳 → 字幕」的节拍，main 每帧推进相机并接字幕；
 * - 春笋段：从数据里找春笋的圆心/半径/高度，给 B 风格亮窗算一条从底往顶走的
 *   竖向波浪相位（0→1）；真正的 shader 波浪由 fx-1 在 `facadeGrid` 里加 uniform，
 *   本文件不写 shader。
 *
 * 只在桌面档启用（调用方传 `desktop`）；手机画面不挂彩蛋。
 */
import { CITY_LIGHTING } from './materials';

export interface EasterBridgeData {
  deckHeight: number;
  axis: readonly (readonly [number, number])[];
}

export interface EasterLandmarkLike {
  id: string;
  name: string;
  height: number;
  /** 瓦片索引里的地标带轮廓；单 JSON 的 landmarks[] 不带，要去 buildings[] 找同 id。 */
  rings?: readonly (readonly (readonly [number, number])[])[];
}

export interface EasterBuildingLike {
  id: string;
  height: number;
  rings: readonly (readonly (readonly [number, number])[])[];
}

export interface EasterSceneData {
  seaBridge?: EasterBridgeData;
  landmarks?: readonly EasterLandmarkLike[];
  buildings?: readonly EasterBuildingLike[];
}

export interface BridgeSunsetPoint {
  x: number;
  z: number;
  y: number;
  /** 转向夕阳的相机环绕角（相机在玩家背向太阳的一侧）。 */
  yaw: number;
  /** 桥中点对应的里程（米）。 */
  distance: number;
}

/** 站在桥中间多少米内触发。 */
export const SUNSET_REACH = 8;
/** 镜头从当前朝向转到夕阳用多久（任务要求 5 秒）。 */
export const SUNSET_DURATION_MS = 5000;
/** 看完一次后，离开再回来至少隔多久才能再触发。 */
export const SUNSET_COOLDOWN_MS = 120_000;
/** 相机略高于胸口、看向桥尽头的海面。 */
export const SUNSET_PITCH = 0.12;
export const SUNSET_LINE = '深圳湾的日落，海面会先变成金色。';

/** 沿折线按长度取中点（返回坐标、总长与里程）。 */
export function axisMidpoint(axis: readonly (readonly [number, number])[]): {
  x: number; z: number; distance: number; total: number;
} | null {
  if (axis.length < 2) return null;
  let total = 0;
  for (let i = 1; i < axis.length; i++) {
    total += Math.hypot(axis[i]![0] - axis[i - 1]![0], axis[i]![1] - axis[i - 1]![1]);
  }
  if (!(total > 0)) return null;
  const half = total / 2;
  let walked = 0;
  for (let i = 1; i < axis.length; i++) {
    const a = axis[i - 1]!, b = axis[i]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (walked + length >= half) {
      const t = (half - walked) / (length || 1);
      return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t, distance: half, total };
    }
    walked += length;
  }
  const last = axis[axis.length - 1]!;
  return { x: last[0], z: last[1], distance: total, total };
}

/** 相机 yaw：相机站位在「玩家背向太阳」一侧，于是视线朝夕阳。 */
export function sunsetYaw(sunPosition: readonly [number, number, number]): number {
  const length = Math.hypot(sunPosition[0], sunPosition[2]);
  if (!(length > 0)) return Math.PI;
  return Math.atan2(-sunPosition[0] / length, -sunPosition[2] / length);
}

/** 桥中点触发位（y=桥面高度）；不是桥场景返回 null。 */
export function bridgeSunsetPoint(data: EasterSceneData): BridgeSunsetPoint | null {
  const bridge = data.seaBridge;
  if (!bridge) return null;
  const mid = axisMidpoint(bridge.axis);
  if (!mid) return null;
  const sun = CITY_LIGHTING['dusk']?.sun.position ?? [-10, 6, 4];
  const yaw = sunsetYaw([sun[0], sun[1], sun[2]]);
  return { x: mid.x, z: mid.z, y: bridge.deckHeight, yaw, distance: mid.distance };
}

export interface SpringBambooInfo {
  id: string;
  name: string;
  /** 平面圆心与外包半径（米）。 */
  center: [number, number];
  radius: number;
  /** 楼高（米）。 */
  height: number;
}

/** 从地标（瓦片索引）或 buildings[]（单 JSON）找春笋的圆心与半径。 */
export function springBamboo(data: EasterSceneData): SpringBambooInfo | null {
  const landmark = data.landmarks?.find(item => item.id === 'way/529272473' || item.name.includes('春笋'));
  const id = landmark?.id ?? 'way/529272473';
  const rings = landmark?.rings?.[0] ?? data.buildings?.find(item => item.id === id)?.rings[0];
  if (!rings || rings.length < 3) return null;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const point of rings) {
    minX = Math.min(minX, point[0]); maxX = Math.max(maxX, point[0]);
    minZ = Math.min(minZ, point[1]); maxZ = Math.max(maxZ, point[1]);
  }
  const center: [number, number] = [(minX + maxX) / 2, (minZ + maxZ) / 2];
  let radius = 0;
  for (const point of rings) radius = Math.max(radius, Math.hypot(point[0] - center[0], point[1] - center[1]));
  return {
    id,
    name: landmark?.name ?? '春笋（中国华润大厦）',
    center,
    radius,
    height: landmark?.height ?? data.buildings?.find(item => item.id === id)?.height ?? 392.5,
  };
}

export const SPRING_WAVE_PERIOD_MS = 24_000;
export const SPRING_WAVE_RISE_MS = 2_600;

export interface SpringWavePhase {
  /** 波浪是否在楼体上（从底到顶那段）。 */
  active: boolean;
  /** 0=楼底，1=楼顶；active 时在 [0,1)。 */
  front: number;
  /** 波浪带亮度（两端淡、中间最亮），0–1。 */
  gain: number;
}

/** 春笋夜里的竖向波浪：每 24 秒从楼底升到楼顶（2.6 秒），其余时间保持普通亮窗。 */
export function springWavePhase(now: number, period = SPRING_WAVE_PERIOD_MS, rise = SPRING_WAVE_RISE_MS): SpringWavePhase {
  if (!(period > 0) || !(rise > 0) || !Number.isFinite(now)) return { active: false, front: 0, gain: 0 };
  const t = ((now % period) + period) % period;
  if (t >= rise) return { active: false, front: 0, gain: 0 };
  const front = t / rise;
  return { active: true, front, gain: Math.sin(Math.PI * front) };
}

export type SunsetPhase = 'idle' | 'start' | 'turning' | 'end';

export interface SunsetTick {
  phase: SunsetPhase;
  /** 0–1，已经平滑；start 帧为 0，end 帧为 1。 */
  progress: number;
  yaw: number;
  pitch: number;
  line: string | null;
}

export interface SunsetContext {
  sceneKey: string;
  lighting: string;
  desktop: boolean;
}

/**
 * 桥日落的触发/节拍。main 每帧传玩家位置与上下文：
 * - 只有 `szbay + dusk + desktop`、且玩家在桥中点 8m 内才触发；
 * - 进入范围的第一帧返回 `start`（带字幕与目标 yaw），之后每帧 `turning` 带 0→1 进度；
 * - 满 5 秒返回一次 `end`，main 把镜头恢复；离开再回来且冷却已过才会再次触发。
 */
export class BridgeSunset {
  private startedAt: number | null = null;
  private inside = false;
  private lastEndAt = -Infinity;
  private ended = false;
  private lastProgress = 0;

  constructor(
    private readonly point: BridgeSunsetPoint,
    private readonly durationMs = SUNSET_DURATION_MS,
    private readonly cooldownMs = SUNSET_COOLDOWN_MS,
    private readonly reach = SUNSET_REACH,
  ) {}

  tick(hero: readonly [number, number, number], now: number, context: SunsetContext): SunsetTick {
    const idle: SunsetTick = { phase: 'idle', progress: 0, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: null };
    const eligible = context.sceneKey === 'szbay' && context.lighting === 'dusk' && context.desktop;
    const near = eligible
      && Math.hypot(hero[0] - this.point.x, hero[2] - this.point.z) <= this.reach
      && Math.abs(hero[1] - this.point.y) <= 2.5;

    if (!near) {
      this.inside = false;
      if (this.startedAt !== null) {
        // 中途走开：取消这次，镜头由 main 恢复；不占冷却。
        this.startedAt = null;
        this.ended = false;
        this.lastProgress = 0;
      }
      return idle;
    }

    if (!this.inside) {
      this.inside = true;
      this.startedAt = null;
      this.ended = false;
      this.lastProgress = 0;
    }

    if (this.startedAt !== null && !this.ended) {
      const raw = Math.min(1, Math.max(0, (now - this.startedAt) / this.durationMs));
      const eased = raw * raw * (3 - 2 * raw);
      this.lastProgress = eased;
      if (raw >= 1) {
        this.ended = true;
        this.lastEndAt = now;
        return { phase: 'end', progress: 1, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: null };
      }
      return { phase: 'turning', progress: eased, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: null };
    }

    if (this.ended) {
      // 还站在桥上，不重复触发；离开再回来才看冷却。
      return { phase: 'idle', progress: 1, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: null };
    }

    if (now - this.lastEndAt < this.cooldownMs) {
      return { phase: 'idle', progress: this.lastProgress, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: null };
    }

    this.startedAt = now;
    this.ended = false;
    this.lastProgress = 0;
    return { phase: 'start', progress: 0, yaw: this.point.yaw, pitch: SUNSET_PITCH, line: SUNSET_LINE };
  }
}