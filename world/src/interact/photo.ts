/**
 * 拍照点（T-073）：站到标记上按 E 进入预设构图相机，HUD 隐藏；再按 E / Esc 退出。
 *
 * 本文件只做：机位数据表、相机 yaw/pitch 推导、互动点注册、HUD 隐藏 CSS。
 * 真正的相机切换与截图保存由 main.ts 接线（见任务文件接口申请）。
 * 机位是独立数据表（id/标题/站位/机位/视线目标/FOV），不写在相机逻辑里。
 */
import {
  INTERACT_PRIORITY, InteractRegistry,
  type InteractContext, type InteractPoint, type InteractPos,
} from './points';

export const PHOTO_REACH = 2;
export const PHOTO_PROMPT = '拍照';

export interface PhotoSpot {
  id: string;
  title: string;
  /** 玩家站的标记（世界米制，y = 地面高度）。 */
  marker: [number, number, number];
  /** 相机位置（世界米制，可离地抬高，例如天桥）。 */
  camera: [number, number, number];
  /** 相机看向的世界点。 */
  target: [number, number, number];
  fov: number;
}

/** 福田 5 个构图位；marker 已核在楼外、离车道中心 >0.7m。 */
export const FUTIAN_PHOTO_SPOTS: readonly PhotoSpot[] = [
  {
    id: 'photo/civic-front',
    title: '市民中心正对面',
    marker: [-31.74, 0.12, -609.85],
    camera: [-31.74, 1.82, -609.85],
    target: [0, 25, -700],
    fov: 55,
  },
  {
    id: 'photo/pafc-up',
    title: '平安金融中心仰拍位',
    marker: [-349.43, 0.12, 407.06],
    camera: [-349.43, 1.82, 407.06],
    target: [-376.7, 120, 370.3],
    fov: 58,
  },
  {
    id: 'photo/cbd-bridge',
    title: '福田中心区天桥',
    marker: [-100, 0.12, 300],
    camera: [-100, 7.5, 300],
    target: [-220, 4, 330],
    fov: 52,
  },
  {
    id: 'photo/lianhua-view',
    title: '莲花山方向远眺',
    marker: [-205.84, 0.12, -897.21],
    camera: [-205.84, 1.82, -897.21],
    target: [0, 80, -1500],
    fov: 55,
  },
  {
    id: 'photo/gangxia-alley',
    title: '岗厦巷口',
    marker: [1001, 0.12, 62],
    camera: [1001, 2.0, 62],
    target: [1005, 3, 100],
    fov: 55,
  },
];

/** 相机姿态由「机位 → 视线目标」现算，避免数据里同时存 yaw/pitch 两个真相。 */
export function photoPose(spot: PhotoSpot): { yaw: number; pitch: number; fov: number } {
  const dx = spot.target[0] - spot.camera[0];
  const dy = spot.target[1] - spot.camera[1];
  const dz = spot.target[2] - spot.camera[2];
  const length = Math.hypot(dx, dy, dz) || 1;
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.asin(Math.max(-1, Math.min(1, dy / length))),
    fov: spot.fov,
  };
}

export type ShowPhotoSpot = (spot: PhotoSpot) => void;

/** 标记点的互动注册表；按 E 只把 spot 交给回调，相机切换由调用方做。 */
export class PhotoSystem {
  readonly registry = new InteractRegistry();
  private show: ShowPhotoSpot | undefined;

  constructor(spots: readonly PhotoSpot[] = FUTIAN_PHOTO_SPOTS, show?: ShowPhotoSpot) {
    this.show = show;
    for (const spot of spots) {
      this.registry.add({
        id: spot.id,
        kind: 'photo',
        pos: [...spot.marker],
        radius: PHOTO_REACH,
        prompt: PHOTO_PROMPT,
        priority: INTERACT_PRIORITY.other,
        onUse: (ctx) => this.use(spot, ctx),
      });
    }
  }

  get size(): number {
    return this.registry.size;
  }

  setShow(show: ShowPhotoSpot | undefined): void {
    this.show = show;
  }

  nearest(pos: InteractPos, maxDist = 3): InteractPoint | null {
    return this.registry.nearest(pos, maxDist);
  }

  use(spot: PhotoSpot, _ctx: InteractContext): void {
    this.show?.(spot);
  }
}

export const PHOTO_STYLE_ID = 'aio-photo-style';

/**
 * 隐藏所有常驻 HUD；用 `:root[data-photo='true']` 而不是给每个模块加判断，
 * 退出时只删一个属性，模块自己不用知道拍照模式。时长/缓动走现有变量。
 */
export const PHOTO_HIDE_CSS = `
:root[data-photo='true'] :is(
  #aio-prompt, #aio-subtitles, #aio-keys, #aio-follow, #aio-onboarding,
  #aio-phone, #aio-nav, #city-nav, #city-pick, #city-info, #city-info-reopen,
  #aio-debug-panel, #aio-vehicle-prompt
) {
  opacity: 0 !important;
  pointer-events: none !important;
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out);
}
`;

/** 进入/退出拍照模式的 DOM 侧动作（不碰相机）。 */
export function setPhotoMode(doc: Document, on: boolean): void {
  let style = doc.getElementById(PHOTO_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = PHOTO_STYLE_ID;
    style.textContent = PHOTO_HIDE_CSS;
    doc.head.append(style);
  }
  doc.documentElement.dataset['photo'] = on ? 'true' : 'false';
}