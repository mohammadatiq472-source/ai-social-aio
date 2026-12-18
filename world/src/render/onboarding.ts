/**
 * 开局引导（2026-11-25）：第一次进城市时，顶部一张小卡片按步骤教 4 件事。
 *
 * 为了好维护，三条约定：
 * 1. **步骤是数据**（ONBOARDING_STEPS）：加/删/改一步只改这张表，不碰流程代码。
 *    每步只声明"文案 + 按键 + 完成条件（等哪个事件，或一个判定函数）"。
 * 2. **完成条件靠事件，不靠互相 import**：手机/雷达在关键时刻往 window 发 `aio-hud` 事件
 *    （{ type: 'phone' | 'view' | 'waypoint', ... }，见 emitHud）。引导只监听，不知道谁发的；
 *    以后加字幕、拍照模式，同样发事件即可接进引导。
 * 3. **进度存 localStorage `aio.onboarding.v1`**（只存完成到哪一步 / 是否跳过）；
 *    手机「设置」App 里有「重新播放新手引导」（发 `aio-onboarding-restart`）。
 *
 * 不打扰：自动化浏览器（navigator.webdriver）不自动弹，避免每个验收脚本都先关引导；
 * `?onboarding=1` 强制显示（verify-onboarding 用）。卡片 z 31 在手机之上，打开手机时仍看得到下一步。
 */

export type HudEvent =
  | { type: 'phone'; open: boolean }
  | { type: 'view'; view: string }
  | { type: 'waypoint'; label: string }
  | { type: 'navigate'; active: boolean };

/** 手机/雷达等模块用它广播关键动作（引导、将来的成就/字幕都可以订阅）。 */
export function emitHud(event: HudEvent): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<HudEvent>('aio-hud', { detail: event }));
}

export interface OnboardingStep {
  id: string;
  /** 卡片标题（短句，动作导向）。 */
  title: string;
  /** 补充一行（可选）。 */
  hint?: string;
  /** 按键提示（渲染成键帽）。 */
  keys: string[];
  /** 事件型完成条件：收到匹配的 aio-hud 事件即完成。 */
  until?: (event: HudEvent) => boolean;
  /** 轮询型完成条件：每帧调（例如"走了 3 米"）。 */
  poll?: (ctx: OnboardingContext) => boolean;
}

export interface OnboardingContext {
  /** 本步开始时到现在玩家走过的平面距离（米）。 */
  moved: number;
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: 'move', title: '走走看', hint: '点一下画面后，鼠标转动视角',
    keys: ['W', 'A', 'S', 'D'], poll: ctx => ctx.moved > 3,
  },
  {
    id: 'phone', title: '拿出手机', hint: '地图、聊天、设置都在手机里',
    keys: ['V'], until: event => event.type === 'phone' && event.open,
  },
  {
    id: 'waypoint', title: '在地图上选一个目的地', hint: '按 Tab 直接打开地图，点地图或搜索地标',
    keys: ['Tab'], until: event => event.type === 'waypoint',
  },
  {
    id: 'settings', title: '需要时打开设置', hint: '可以关掉提示、调大字号，或重看这段引导',
    keys: ['P'], until: event => event.type === 'view' && event.view === 'settings',
  },
];

export const ONBOARDING_KEY = 'aio.onboarding.v1';

export interface OnboardingProgress { done: boolean; step: number }

/** 读进度（坏值/未知步骤数 → 从头）。纯函数，单测守着。 */
export function parseProgress(text: string | null, total: number): OnboardingProgress {
  try {
    const raw = text ? JSON.parse(text) as Partial<OnboardingProgress> : null;
    if (!raw || typeof raw !== 'object') return { done: false, step: 0 };
    const step = Number.isInteger(raw.step) ? Math.min(Math.max(0, raw.step as number), total) : 0;
    return { done: raw.done === true || step >= total, step };
  } catch {
    return { done: false, step: 0 };
  }
}

export interface OnboardingHost {
  player(): { x: number; z: number };
}

const STYLE_ID = 'aio-onboarding-style';
const CSS = `
#aio-onboarding { position: fixed; top: 18px; left: 50%; z-index: 31; transform: translate(-50%, -12px); opacity: 0;
  display: flex; align-items: center; gap: 14px; padding: 10px 12px 10px 16px; max-width: min(560px, calc(100vw - 32px));
  border-radius: 16px; color: var(--hud-ink); background: var(--hud-surface); border: 1px solid var(--hud-edge);
  box-shadow: var(--hud-shadow); backdrop-filter: blur(16px) saturate(1.2); -webkit-backdrop-filter: blur(16px) saturate(1.2);
  font: 13px/1.35 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif; pointer-events: none;
  transition: opacity var(--hud-dur-mid) var(--hud-ease-in), transform var(--hud-dur-mid) var(--hud-ease-in); }
#aio-onboarding[data-on='true'] { opacity: 1; transform: translate(-50%, 0); pointer-events: auto;
  transition: opacity var(--hud-dur-slow) var(--hud-ease-out), transform var(--hud-dur-slow) var(--hud-ease-out); }
#aio-onboarding .ob-count { flex: none; font: 700 11px/1 -apple-system, system-ui, sans-serif; color: var(--hud-dim);
  font-variant-numeric: tabular-nums; }
#aio-onboarding .ob-body { display: grid; gap: 2px; min-width: 0; }
#aio-onboarding .ob-title { font-weight: 700; font-size: 15px; }
#aio-onboarding .ob-hint { color: var(--hud-dim); font-size: 12px; }
#aio-onboarding .ob-keys { display: flex; gap: 4px; flex: none; }
#aio-onboarding kbd { display: inline-grid; place-items: center; min-width: 26px; height: 26px; padding: 0 7px; border-radius: 7px;
  background: var(--hud-keycap); color: var(--hud-keycap-ink); font: 700 12px/1 -apple-system, system-ui, sans-serif; }
#aio-onboarding .ob-skip { flex: none; min-height: 30px; padding: 0 10px; border: 0; border-radius: 9px; background: var(--hud-control);
  color: var(--hud-dim); font: 600 12px/1 -apple-system, system-ui, sans-serif; cursor: pointer; }
#aio-onboarding .ob-skip:hover { color: var(--hud-ink); }
#aio-onboarding .ob-bar { position: absolute; left: 16px; right: 16px; bottom: 5px; height: 2px; border-radius: 1px; background: var(--hud-control); overflow: hidden; }
#aio-onboarding .ob-bar i { display: block; height: 100%; background: var(--hud-accent); transition: width var(--hud-dur-slow) var(--hud-ease-out); }
#aio-onboarding[data-flash='true'] .ob-title { color: var(--hud-accent); }
/* 手机打开时让位：挪到左上角、窄一点（试玩：720 高的屏幕上卡片压住手机状态栏和灵动岛）。 */
:root:has(#aio-phone[data-open='true']) #aio-onboarding { left: 18px; top: 18px; transform: none; max-width: min(300px, calc(50vw - 200px)); }
:root:has(#aio-phone[data-open='true']) #aio-onboarding .ob-skip { display: none; }
`;

export class Onboarding {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private titleNode: HTMLElement | null = null;
  private hintNode: HTMLElement | null = null;
  private keysNode: HTMLElement | null = null;
  private countNode: HTMLElement | null = null;
  private barNode: HTMLElement | null = null;
  private progress: OnboardingProgress;
  private origin: { x: number; z: number } | null = null;
  private advanceTimer: number | null = null;
  private readonly onHud = (event: Event): void => this.handle((event as CustomEvent<HudEvent>).detail);
  private readonly onRestart = (): void => this.restart();

  constructor(
    private readonly host: OnboardingHost,
    private readonly steps: readonly OnboardingStep[] = ONBOARDING_STEPS,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage(),
    private readonly doc: Document = document,
  ) {
    this.progress = parseProgress(this.read(), steps.length);
  }

  /** `force`：无视"已完成/自动化浏览器"，从头显示（?onboarding=1）。 */
  mount(force = false): void {
    if (this.root || this.doc.getElementById('aio-onboarding')) return;
    const doc = this.doc;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.append(style);
    const root = doc.createElement('div');
    root.id = 'aio-onboarding';
    root.dataset['on'] = 'false';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    const count = doc.createElement('span');
    count.className = 'ob-count';
    const body = doc.createElement('div');
    body.className = 'ob-body';
    const title = doc.createElement('span');
    title.className = 'ob-title';
    const hint = doc.createElement('span');
    hint.className = 'ob-hint';
    body.append(title, hint);
    const keys = doc.createElement('span');
    keys.className = 'ob-keys';
    const skip = doc.createElement('button');
    skip.type = 'button';
    skip.className = 'ob-skip';
    skip.textContent = '跳过';
    skip.addEventListener('click', () => this.finish());
    const bar = doc.createElement('span');
    bar.className = 'ob-bar';
    const fill = doc.createElement('i');
    bar.append(fill);
    root.append(count, body, keys, skip, bar);
    doc.body.append(root);
    this.root = root;
    this.style = style;
    this.titleNode = title;
    this.hintNode = hint;
    this.keysNode = keys;
    this.countNode = count;
    this.barNode = fill;
    window.addEventListener('aio-hud', this.onHud);
    window.addEventListener('aio-onboarding-restart', this.onRestart);
    const automated = typeof navigator !== 'undefined' && navigator.webdriver === true;
    if (force) this.restart();
    else if (!this.progress.done && !automated) this.render();
  }

  get state(): { visible: boolean; done: boolean; step: number; id: string | null } {
    return {
      visible: this.root?.dataset['on'] === 'true',
      done: this.progress.done,
      step: this.progress.step,
      id: this.steps[this.progress.step]?.id ?? null,
    };
  }

  /** 每帧调（轮询型条件）。没在显示时零成本。 */
  tick(): void {
    if (!this.visible() || this.advanceTimer !== null) return;
    const step = this.steps[this.progress.step];
    if (!step?.poll) return;
    const p = this.host.player();
    if (!this.origin) this.origin = { x: p.x, z: p.z };
    if (step.poll({ moved: Math.hypot(p.x - this.origin.x, p.z - this.origin.z) })) this.complete();
  }

  restart(): void {
    this.progress = { done: false, step: 0 };
    this.save();
    this.origin = null;
    this.render();
  }

  finish(): void {
    this.progress = { done: true, step: this.steps.length };
    this.save();
    if (this.root) this.root.dataset['on'] = 'false';
  }

  dispose(): void {
    window.removeEventListener('aio-hud', this.onHud);
    window.removeEventListener('aio-onboarding-restart', this.onRestart);
    if (this.advanceTimer !== null) window.clearTimeout(this.advanceTimer);
    this.root?.remove();
    this.style?.remove();
    this.root = null;
    this.style = null;
  }

  private visible(): boolean { return this.root?.dataset['on'] === 'true'; }

  private handle(event: HudEvent | undefined): void {
    if (!event || !this.visible() || this.advanceTimer !== null) return;
    const step = this.steps[this.progress.step];
    if (step?.until?.(event)) this.complete();
  }

  /** 完成当前步：标题闪一下强调色，~0.6s 后换下一步（让玩家看到"做对了"）。 */
  private complete(): void {
    if (this.root) this.root.dataset['flash'] = 'true';
    if (this.titleNode) this.titleNode.textContent = '✓ ' + (this.steps[this.progress.step]?.title ?? '');
    this.advanceTimer = window.setTimeout(() => {
      this.advanceTimer = null;
      if (this.root) delete this.root.dataset['flash'];
      this.progress = { done: false, step: this.progress.step + 1 };
      this.origin = null;
      if (this.progress.step >= this.steps.length) { this.finish(); return; }
      this.save();
      this.render();
    }, 650);
  }

  private render(): void {
    const step = this.steps[this.progress.step];
    if (!this.root || !step) { this.finish(); return; }
    if (this.titleNode) this.titleNode.textContent = step.title;
    if (this.hintNode) { this.hintNode.textContent = step.hint ?? ''; this.hintNode.hidden = !step.hint; }
    if (this.countNode) this.countNode.textContent = `${this.progress.step + 1}/${this.steps.length}`;
    if (this.barNode) this.barNode.style.width = `${(this.progress.step / this.steps.length) * 100}%`;
    if (this.keysNode) {
      this.keysNode.replaceChildren();
      for (const key of step.keys) {
        const kbd = this.doc.createElement('kbd');
        kbd.textContent = key;
        this.keysNode.append(kbd);
      }
    }
    this.root.dataset['on'] = 'true';
  }

  private read(): string | null {
    try { return this.storage?.getItem(ONBOARDING_KEY) ?? null; } catch { return null; }
  }

  private save(): void {
    try { this.storage?.setItem(ONBOARDING_KEY, JSON.stringify(this.progress)); } catch { /* 不记住而已 */ }
  }
}

function safeStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
