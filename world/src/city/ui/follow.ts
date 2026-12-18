/**
 * 导航跟随态顶部提示条（2026-11-25）：手机里点「开始导航」之后，屏幕顶部一行
 * 「↱ 前方 80 米右转 · 剩余 420 米 · 5 分钟」，右侧一个「结束」。
 *
 * 为什么单独一条：地面蓝线只告诉玩家"往这边走"，不知道"还有多远、下一个路口往哪拐"。
 * 百度/高德步行导航把这两件事放在屏幕顶部同一条里，玩家的视线不用离开街面。
 *
 * 状态机（什么时候算「导航中」）：
 * - 进：`aio-hud` 事件 `{ type: 'navigate', active: true }`（手机「开始导航」发）；
 * - 出：①到达（离终点 < FOLLOW_ARRIVE 米，显示「已到达 X」2 秒再淡出）
 *       ②航点被清 / 路线没了（`host.route()` 返回 null）
 *       ③换了航点但没再点开始（收到 `aio-hud` 的 `waypoint` 事件，或路线终点变了）
 *       ④点「结束」（只退出导航态，**航点保留**）。
 *
 * 边界：
 * - 手机打开（`#aio-phone[data-open=true]`）或全屏菜单（`body[data-hud-modal]`）时隐藏，
 *   与 `prompt.ts` 的 blocked() 同口径；`#aio-onboarding[data-on=true]` 在顶部时，导航条贴在它底边下 12px；
 * - 纯几何 `nextTurn()` 不碰 DOM，单测守着；DOM 文案一律 textContent；
 * - 颜色只用 `var(--hud-*)`，动效只用 `var(--hud-dur-*|ease-*)`（见 hud-theme.ts）。
 *
 * 挂载由 Lead 在 `city/runtime.ts` 做（本模块不 import 任何 runtime 东西）。
 */

export interface P2 { x: number; z: number }

export type TurnDir = 'left' | 'right' | 'straight';

/** 转角判定阈值（度）：路口一般 ≥ 45°，35° 能抓到斜插的岔路又不被道路抽稀的抖动触发。 */
export const TURN_THRESHOLD_DEG = 35;
/** 步行速度（米/秒），时间估算口径。 */
export const WALK_SPEED = 1.35;
/** 到达半径（米）：与 ground-route.ts 的 arrive 一致，两条提示同时消失。 */
export const FOLLOW_ARRIVE = 12;

interface Seg {
  ax: number;
  az: number;
  len: number;
  /** 单位方向（x 东、z 南；俯视图里 z 向下）。 */
  ux: number;
  uz: number;
}

/** 去掉重复点后的线段（重复点会在拐角检测里造成"假转角"）。 */
function segmentsOf(points: readonly P2[]): Seg[] {
  const out: Seg[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    out.push({ ax: a.x, az: a.z, len, ux: dx / len, uz: dz / len });
  }
  return out;
}

export interface NextTurn {
  /** 到下一个转角（> thresholdDeg）的沿线距离；没有转角时等于 remaining。 */
  distance: number;
  dir: TurnDir;
  /** 玩家投影点沿路线到终点的距离。 */
  remaining: number;
  /** 距下一个转角 ≤ IMMINENT_METERS（有转角时才可能为 true）：提示换成"马上拐"的高亮。 */
  imminent: boolean;
}

/** 「马上拐」的距离阈值（米）。 */
export const IMMINENT_METERS = 20;

/**
 * 玩家在折线上的投影之后：下一个转角（>thresholdDeg）的距离与方向；剩余总长。
 *
 * 左右判定用叉积符号：俯视坐标 x 东、z 南（地图画布 y 向下），
 * `in × out > 0` = 顺时针 = 玩家右手边。与手机地图上看到的方向一致。
 */
export function nextTurn(points: readonly P2[], player: P2, thresholdDeg = TURN_THRESHOLD_DEG): NextTurn {
  const segs = segmentsOf(points);
  if (segs.length === 0) return { distance: 0, dir: 'straight', remaining: 0, imminent: false };

  // 1. 玩家在折线上的最近投影（段索引 + 段内参数）；等距时偏好后一段（刚过拐角不报 0 米）。
  let best = { seg: 0, t: 0, d: Infinity };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const dx = player.x - s.ax, dz = player.z - s.az;
    const t = Math.max(0, Math.min(1, (dx * s.ux + dz * s.uz) / s.len));
    const px = s.ax + s.ux * s.len * t, pz = s.az + s.uz * s.len * t;
    const d = Math.hypot(player.x - px, player.z - pz);
    if (d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && i > best.seg)) best = { seg: i, t, d };
  }

  // 2. 剩余距离：当前段剩的 + 之后各段全长。
  let remaining = segs[best.seg]!.len * (1 - best.t);
  for (let i = best.seg + 1; i < segs.length; i++) remaining += segs[i]!.len;

  // 3. 从投影点往前走，找第一个转角。
  let along = segs[best.seg]!.len * (1 - best.t);
  for (let i = best.seg; i + 1 < segs.length; i++) {
    const a = segs[i]!, b = segs[i + 1]!;
    const dot = Math.max(-1, Math.min(1, a.ux * b.ux + a.uz * b.uz));
    const deg = Math.acos(dot) * (180 / Math.PI);
    const cross = a.ux * b.uz - a.uz * b.ux;
    // 折返（≈180°、叉积≈0）方向说不清左右，当作"直行"跳过：宁可不提示也不指错。
    if (deg > thresholdDeg && Math.abs(cross) > 1e-6) {
      return { distance: along, dir: cross > 0 ? 'right' : 'left', remaining, imminent: along <= IMMINENT_METERS };
    }
    along += b.len;
  }
  return { distance: remaining, dir: 'straight', remaining, imminent: false };
}

/** 路线数据（由 runtime 从 NavRadar 转接）。 */
export interface FollowRoute {
  points: readonly P2[];
  target: P2 & { label: string };
}

export interface FollowHost {
  player(): P2;
  route(): FollowRoute | null;
}

export interface FollowState {
  active: boolean;
  arrived: boolean;
  visible: boolean;
  dir: TurnDir;
  distance: number;
  remaining: number;
  minutes: number;
  label: string | null;
  /** 距下一个转角 ≤ 20 米（「马上拐」高亮用）。 */
  imminent: boolean;
}

export const FOLLOW_STYLE_ID = 'aio-follow-style';
/** 文字刷新节流（毫秒）：每帧算没问题，每帧写 DOM 会让读屏/重排变吵。 */
const TEXT_MS = 200;
/** 「已到达」停留时长（毫秒）。 */
const ARRIVED_MS = 2000;
/** 「✓ 已转弯」停留时长（毫秒）：1 秒，之后换回下一段提示。 */
const TURNED_MS = 1000;
/** 判定「刚转过」：上一帧转角距离 ≤ 3 米，且这一帧下一个转角至少远出 3 米。 */
const JUST_TURNED_METERS = 3;

const ARROW: Readonly<Record<TurnDir, string>> = { left: '↰', right: '↱', straight: '↑' };

const CSS = `
#aio-follow { position: fixed; left: 50%; top: 18px; z-index: 8;
  transform: translate(-50%, -8px); display: flex; align-items: center; gap: 10px;
  padding: 6px 6px 6px 14px; border-radius: 999px; pointer-events: none; opacity: 0;
  font: 600 14px/1.3 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  color: var(--hud-ink); background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2); white-space: nowrap;
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in), transform var(--hud-dur-fast) var(--hud-ease-in),
    top var(--hud-dur-mid) var(--hud-ease-std); }
#aio-follow[data-imminent='true'] { background: var(--hud-accent); color: var(--hud-accent-ink); border-color: var(--hud-accent);
  transition: background var(--hud-dur-fast) var(--hud-ease-std), color var(--hud-dur-fast) var(--hud-ease-std); }
#aio-follow[data-imminent='true'] .arrow { color: var(--hud-accent-ink); }
#aio-follow[data-on='true'] { opacity: 1; transform: translate(-50%, 0);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out),
    top var(--hud-dur-mid) var(--hud-ease-std); }
#aio-follow .arrow { display: inline-grid; place-items: center; min-width: 22px; height: 22px;
  color: var(--hud-accent); font: 700 19px/1 "Segoe UI Symbol", -apple-system, system-ui, sans-serif; }
#aio-follow .end { pointer-events: auto; border: 0; border-radius: 999px; padding: 6px 12px;
  background: var(--hud-control); color: var(--hud-ink); cursor: pointer;
  font: 600 13px/1.2 -apple-system, "PingFang SC", "Noto Sans SC", system-ui, sans-serif; }
#aio-follow .end:hover { background: var(--hud-control-hover); }
#aio-follow .end:focus-visible { outline: 2px solid var(--hud-accent); outline-offset: 2px; }
@media (max-width: 720px) { #aio-follow { gap: 8px; font-size: 13px; } #aio-follow .end { padding: 5px 10px; } }
`;

/** 引导卡片底边与导航条之间的间距（px）。 */
export const FOLLOW_GAP_BELOW_ONBOARDING = 12;

/**
 * 导航条的 `top` 内联值。引导卡片不显示（传 null）时返回空串，让 CSS 的 18px 生效。
 * 纯函数：DOM 量高度的事放在调用方，单测不需要 DOM。
 */
export function followTopBelow(onboardingBottom: number | null): string {
  if (onboardingBottom === null || !Number.isFinite(onboardingBottom)) return '';
  return `${Math.ceil(onboardingBottom + FOLLOW_GAP_BELOW_ONBOARDING)}px`;
}

function meters(d: number): number {
  // 100m 以上取整到 10m（"剩余 420 米"更稳，不每步跳 1）；近处取整米。
  return d >= 100 ? Math.round(d / 10) * 10 : Math.max(1, Math.round(d));
}

export class FollowBar {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private arrowNode: HTMLElement | null = null;
  private textNode: HTMLElement | null = null;
  private active = false;
  private arrived = false;
  private arrivedAt = 0;
  private target: { x: number; z: number; label: string } | null = null;
  private dir: TurnDir = 'straight';
  private distance = 0;
  private remaining = 0;
  private minutes = 0;
  private label: string | null = null;
  private lastText = '';
  private lastTextAt = 0;
  private topOffset = '';
  private imminent = false;
  private prevTurn: { dir: TurnDir; distance: number } | null = null;
  private turnedAt: number | null = null;

  constructor(private readonly host: FollowHost, private readonly doc: Document = document) {}

  mount(): void {
    if (this.root || this.doc.getElementById('aio-follow')) return;
    const style = this.doc.createElement('style');
    style.id = FOLLOW_STYLE_ID;
    style.textContent = CSS;
    this.doc.head.append(style);
    const root = this.doc.createElement('div');
    root.id = 'aio-follow';
    root.dataset['on'] = 'false';
    root.dataset['dir'] = 'straight';
    // 不是 aria-live：文字 200ms 一跳，读屏会被念成噪音。结束按钮本身就是可读的控件。
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', '导航提示');
    const arrow = this.doc.createElement('span');
    arrow.className = 'arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = ARROW.straight;
    const text = this.doc.createElement('span');
    text.className = 'text';
    const end = this.doc.createElement('button');
    end.type = 'button';
    end.className = 'end';
    end.textContent = '结束';
    end.setAttribute('aria-label', '结束导航');
    end.addEventListener('click', event => {
      event.stopPropagation();
      this.stop();
    });
    root.append(arrow, text, end);
    this.doc.body.append(root);
    this.doc.defaultView?.addEventListener('aio-hud', this.onHud as EventListener);
    this.root = root;
    this.style = style;
    this.arrowNode = arrow;
    this.textNode = text;
    this.render();
  }

  /** 手机「开始导航」/ 换航点发的 aio-hud 事件（HudEvent 类型由 Lead 补）。 */
  private readonly onHud = (event: Event): void => {
    const detail = (event as CustomEvent<{ type?: string; active?: boolean }>).detail;
    if (!detail) return;
    if (detail.type === 'navigate') {
      if (detail.active !== true) { this.stop(); return; }
      const route = this.host.route();
      this.active = true;
      this.arrived = false;
      this.dir = 'straight';
      this.label = route?.target.label ?? null;
      this.target = route ? { x: route.target.x, z: route.target.z, label: route.target.label } : null;
      this.lastTextAt = 0;
      this.render();
      return;
    }
    // 换了航点：退出导航态，等玩家再点「开始导航」（航点本身不动）。
    if (detail.type === 'waypoint' && this.active) this.stop();
  };

  /** 每帧调：显隐（手机/菜单/引导）、到达计时、文字 200ms 节流。 */
  tick(now: number = Date.now()): void {
    this.place();
    if (this.active) {
      if (this.arrived) {
        if (now - this.arrivedAt >= ARRIVED_MS) this.stop();
      } else {
        const route = this.host.route();
        if (!route || route.points.length < 2) {
          this.stop();
        } else if (this.target && this.moved(this.target, route.target)) {
          this.stop();
        } else {
          if (!this.target) this.target = { x: route.target.x, z: route.target.z, label: route.target.label };
          this.advance(route, now);
        }
      }
    }
    this.render();
  }

  /** 点「结束」/ 清航点 / 换航点 / 到达 2 秒后：只退出导航态，不碰航点。 */
  stop(): void {
    this.active = false;
    this.arrived = false;
    this.target = null;
    this.imminent = false;
    this.prevTurn = null;
    this.turnedAt = null;
    this.render();
  }

  get state(): FollowState {
    return {
      active: this.active,
      arrived: this.arrived,
      visible: this.root?.dataset['on'] === 'true',
      dir: this.dir,
      distance: this.distance,
      remaining: this.remaining,
      minutes: this.minutes,
      label: this.label,
      imminent: this.imminent,
    };
  }

  dispose(): void {
    this.doc.defaultView?.removeEventListener('aio-hud', this.onHud as EventListener);
    this.root?.remove();
    this.style?.remove();
    this.root = null;
    this.style = null;
    this.arrowNode = null;
    this.textNode = null;
    this.active = false;
    this.arrived = false;
    this.target = null;
    this.lastText = '';
  }

  /** 到达判定 + 文字（节流）。 */
  private advance(route: FollowRoute, now: number): void {
    const player = this.host.player();
    const toTarget = Math.hypot(route.target.x - player.x, route.target.z - player.z);
    if (toTarget < FOLLOW_ARRIVE) {
      this.arrived = true;
      this.arrivedAt = now;
      this.dir = 'straight';
      this.distance = 0;
      this.remaining = 0;
      this.minutes = 0;
      this.label = route.target.label || this.label;
      this.write(`已到达 ${this.label ?? '目的地'}`);
      this.render();
      return;
    }
    if (now - this.lastTextAt < TEXT_MS) return;
    this.lastTextAt = now;
    const turn = nextTurn(route.points, player);
    // 刚越过一个转角：上一次还在转角前（≤ 3 米、有方向），这次下一个转角已经远了。
    // 注意：不能因为这一帧是 straight 就清掉 prevTurn，否则「一步跨过转角」的那一帧就判不出来。
    // 上一次记录的转角（有方向）在本帧已经没有了（直行或换成更远的下一个转角）→ 算转过。
    // 只有上一帧已经贴近转角（≤ 3 米）才算「刚转过」：若在 20 米外就直行，不能误报已转弯。
    // 真实行走每个文字节流周期（200ms）约 0.27 米，车辆约 2.5 米，3 米足以抓到经过。
    const justTurned = this.prevTurn !== null && this.prevTurn.distance <= JUST_TURNED_METERS
      && (turn.dir === 'straight' || turn.distance > this.prevTurn.distance + JUST_TURNED_METERS);
    if (justTurned) this.turnedAt = now;
    if (turn.dir !== 'straight') this.prevTurn = { dir: turn.dir, distance: turn.distance };
    else if (justTurned) this.prevTurn = null;
    this.imminent = turn.imminent;
    this.dir = turn.dir;
    this.distance = turn.distance;
    this.remaining = turn.remaining;
    this.minutes = Math.max(1, Math.round(turn.remaining / (WALK_SPEED * 60)));
    const head = turn.dir === 'straight' ? '直行'
      : `前方 ${meters(turn.distance)} 米${turn.dir === 'right' ? '右转' : '左转'}`;
    const flashing = this.turnedAt !== null && now - this.turnedAt < TURNED_MS;
    this.write(flashing ? '✓ 已转弯' : `${head} · 剩余 ${meters(turn.remaining)} 米 · ${this.minutes} 分钟`);
    this.render();
  }

  private write(text: string): void {
    if (text === this.lastText || !this.textNode) return;
    this.textNode.textContent = text;
    this.lastText = text;
  }

  /** 显隐与箭头：只在变化时写 DOM（每帧调也便宜）。 */
  private render(): void {
    const root = this.root;
    if (!root) return;
    const on = String(this.active && !this.blocked());
    if (root.dataset['on'] !== on) root.dataset['on'] = on;
    const imminent = String(this.active && this.imminent && this.dir !== 'straight');
    if (root.dataset['imminent'] !== imminent) root.dataset['imminent'] = imminent;
    if (root.dataset['dir'] !== this.dir) {
      root.dataset['dir'] = this.dir;
      if (this.arrowNode) this.arrowNode.textContent = ARROW[this.dir];
    }
  }

  /** 引导卡片也在顶部居中：它出现时贴着卡片底边往下 12px，不叠字（卡片高度随步骤变，所以每次量）。 */
  private place(): void {
    const root = this.root;
    if (!root) return;
    const card = this.doc.querySelector<HTMLElement>('#aio-onboarding[data-on="true"]');
    const top = followTopBelow(card ? card.getBoundingClientRect().bottom : null);
    if (top !== this.topOffset) {
      root.style.top = top;
      this.topOffset = top;
    }
  }

  private moved(snapshot: P2, target: P2): boolean {
    return Math.hypot(snapshot.x - target.x, snapshot.z - target.z) > 1;
  }

  private blocked(): boolean {
    return !!this.doc.querySelector('#aio-phone[data-open="true"]') || this.doc.body.hasAttribute('data-hud-modal');
  }
}