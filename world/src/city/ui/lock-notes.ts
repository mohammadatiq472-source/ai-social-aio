/**
 * 锁屏通知中心（T-002）：同一 App 的通知叠成一组，点一下展开，向左拖超过 80px 清除。
 *
 * 为什么独立成模块：phone.ts 的锁屏现在是写死的两条通知，要做分组、展开、清除，
 * 放进 phone.ts 会让它更难改。这里只管通知列表本身，phone.ts 以后把锁屏的 .notes 容器传进来即可。
 *
 * 规则：
 * - 收起：只露出该组最新一条，下方两层"叠纸"，右上角 `+N` 表示还有几条。
 * - 点组：展开（高度过渡 --hud-dur-mid + --hud-ease-std）；再点收起。
 * - 拖动：向左拖超过 80px 的那一条先滑出（280ms），然后从状态里删除；未超过则弹回。
 * - 文案一律 textContent。颜色只用 `var(--hud-*)`，动效时长只用 `var(--hud-dur-*)`。
 *
 * 边界：未 mount 时 set / clear 只改状态，不碰 DOM，所以纯逻辑可以在 node 里单测。
 */

export interface LockNote { id: string; app: string; mark: string; title: string; text: string; at: number }

export interface LockNoteGroup { app: string; notes: LockNote[] }

/** 锁屏的克制模式（T-036）：最多同时显示 N 条、到点自动淡出。不传就是原来的分组堆叠。 */
export interface LockNotesOptions {
  /** 最多同时显示几条（取最新）。不传 = 全显示并分组。 */
  maxVisible?: number;
  /** 显示多久后自动淡出并清空（毫秒）。不传 = 不自动消失。 */
  autoHideMs?: number;
}

/** 左拖超过这个像素数就清除。 */
export const LOCK_NOTE_SWIPE_PX = 80;
/** 滑出动画时长（毫秒），等于 --hud-dur-mid。 */
export const LOCK_NOTE_LEAVE_MS = 280;
/** 超过这个位移才算拖动，否则算点按。 */
const DRAG_SLOP_PX = 6;

const STYLE_ID = 'aio-lock-notes-style';

/**
 * 样式照抄 phone.ts 的 `#aio-phone .note`（同一套圆角、描边、毛玻璃），颜色换成 --hud-*。
 * 没用 --ph-*：那些变量只定义在 `#aio-phone` 子树里，挂在别处（比如验收用的临时容器）就会失效。
 */
const CSS = `
.lock-notes { width: 100%; display: grid; gap: 8px; }
.lock-notes .lg { position: relative; }
.lock-notes .lg-stack { position: relative; isolation: isolate; }
.lock-notes .lg-face { position: relative; z-index: 1; }
.lock-notes .lg-stack.stacked { margin-bottom: 12px; }
.lock-notes .lg-stack.stacked::before, .lock-notes .lg-stack.stacked::after {
  content: ''; position: absolute; top: 0; z-index: -1; border-radius: 14px;
  background: var(--hud-surface-solid); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow); }
.lock-notes .lg-stack.stacked::before { left: 12px; right: 12px; bottom: -6px; }
.lock-notes .lg-stack.stacked::after { left: 24px; right: 24px; bottom: -12px; }
.lock-notes .lg[data-expanded='true'] .lg-stack { margin-bottom: 0; }
.lock-notes .lg[data-expanded='true'] .lg-stack::before,
.lock-notes .lg[data-expanded='true'] .lg-stack::after,
.lock-notes .lg[data-expanded='true'] .lg-face { display: none; }
.lock-notes .lg-rows { display: grid; grid-template-rows: 0fr;
  transition: grid-template-rows var(--hud-dur-mid) var(--hud-ease-std); }
.lock-notes .lg[data-expanded='true'] .lg-rows { grid-template-rows: 1fr; }
.lock-notes .lg-rows-in { min-height: 0; overflow: hidden; display: grid; gap: 8px; }
.lock-notes .ln-card { position: relative; display: flex; gap: 12px; align-items: center; padding: 12px 16px;
  border-radius: 14px; background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  cursor: pointer; user-select: none; touch-action: pan-y;
  transition: transform var(--hud-dur-fast) var(--hud-ease-out); }
.lock-notes .ln-card[data-dragging='true'] { transition: none; }
.lock-notes .ln-card[data-leaving='true'] { opacity: 0;
  transition: transform var(--hud-dur-mid) var(--hud-ease-in), opacity var(--hud-dur-mid) var(--hud-ease-in); }
.lock-notes .appmark { width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center; flex: none;
  font: 700 14px -apple-system, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
  background: var(--hud-accent); color: var(--hud-accent-ink); }
.lock-notes .body { display: grid; gap: 1px; min-width: 0; flex: 1; }
.lock-notes .ttl { font-size: 13px; font-weight: 600; color: var(--hud-ink); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lock-notes .txt { font-size: 12px; color: var(--hud-dim); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lock-notes .more { position: absolute; right: 14px; top: 8px; font-size: 12px; font-weight: 600; color: var(--hud-dim); }
`;

/** 纯函数：按 app 分组，组内按 at 降序，组间按各组最新一条的 at 降序。 */
export function groupNotes(notes: readonly LockNote[]): LockNoteGroup[] {
  const byApp = new Map<string, LockNote[]>();
  for (const note of notes) {
    const list = byApp.get(note.app);
    if (list) list.push(note);
    else byApp.set(note.app, [note]);
  }
  const groups: LockNoteGroup[] = [];
  for (const [app, list] of byApp) {
    groups.push({ app, notes: [...list].sort((a, b) => b.at - a.at) });
  }
  groups.sort((a, b) => (b.notes[0]?.at ?? 0) - (a.notes[0]?.at ?? 0));
  return groups;
}

interface Gesture { id: string; app: string; x: number; el: HTMLElement; moved: boolean }

export class LockNotes {
  private notes: LockNote[] = [];
  private readonly expanded = new Set<string>();
  private root: HTMLElement | null = null;
  private win: Window | null = null;
  private ownStyle: HTMLStyleElement | null = null;
  private readonly wraps = new Map<string, HTMLElement>();
  private gesture: Gesture | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private autoHideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly doc?: Document, private readonly opts: LockNotesOptions = {}) {}

  /** 渲染到给定容器里（phone.ts 以后把锁屏的 .notes 容器传进来）。重复调用无副作用。 */
  mount(container: HTMLElement): void {
    if (this.root) return;
    const doc = this.doc ?? container.ownerDocument;
    if (!doc.getElementById(STYLE_ID)) {
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      doc.head.append(style);
      this.ownStyle = style;
    }
    const root = doc.createElement('div');
    root.className = 'lock-notes';
    root.addEventListener('pointerdown', this.onPointerDown);
    root.addEventListener('keydown', this.onKeyDown);
    container.append(root);
    this.root = root;
    this.win = doc.defaultView;
    this.win?.addEventListener('pointermove', this.onPointerMove);
    this.win?.addEventListener('pointerup', this.onPointerUp);
    this.win?.addEventListener('pointercancel', this.onPointerCancel);
    this.render();
  }

  set(notes: LockNote[]): void {
    this.notes = notes.map((note) => ({ ...note }));
    this.prune();
    this.render();
    this.scheduleAutoHide();
  }

  clear(id: string): void {
    const next = this.notes.filter((note) => note.id !== id);
    if (next.length === this.notes.length) return;
    this.notes = next;
    this.prune();
    this.render();
  }

  get state(): { groups: { app: string; count: number; expanded: boolean }[]; total: number } {
    return {
      groups: groupNotes(this.notes).map((group) => ({
        app: group.app,
        count: group.notes.length,
        expanded: this.expanded.has(group.app),
      })),
      total: this.notes.length,
    };
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    if (this.autoHideTimer) clearTimeout(this.autoHideTimer);
    this.autoHideTimer = null;
    this.win?.removeEventListener('pointermove', this.onPointerMove);
    this.win?.removeEventListener('pointerup', this.onPointerUp);
    this.win?.removeEventListener('pointercancel', this.onPointerCancel);
    this.win = null;
    this.root?.remove();
    this.root = null;
    this.ownStyle?.remove();
    this.ownStyle = null;
    this.wraps.clear();
    this.gesture = null;
  }

  /** 组已经不存在（清空了）就丢掉它的展开状态。 */
  private prune(): void {
    const apps = new Set(this.notes.map((note) => note.app));
    for (const app of [...this.expanded]) if (!apps.has(app)) this.expanded.delete(app);
  }

  private toggle(app: string): void {
    if (this.expanded.has(app)) this.expanded.delete(app);
    else this.expanded.add(app);
    const wrap = this.wraps.get(app);
    if (!wrap) return;
    const open = this.expanded.has(app);
    wrap.dataset['expanded'] = String(open);
    wrap.querySelector('.lg-face')?.setAttribute('aria-expanded', String(open));
    const rows = wrap.querySelector('.lg-rows');
    if (open) rows?.removeAttribute('inert');
    else rows?.setAttribute('inert', '');
  }

  private leave(el: HTMLElement, id: string): void {
    el.dataset['leaving'] = 'true';
    el.style.transform = 'translateX(-110%)';
    this.schedule(() => this.clear(id), LOCK_NOTE_LEAVE_MS);
  }

  /** 克制模式：倒计时结束先把当前卡片滑出，再从状态里清空（与左滑清除同一条退场动画）。 */
  private scheduleAutoHide(): void {
    if (!this.opts.autoHideMs) return;
    if (this.autoHideTimer) { clearTimeout(this.autoHideTimer); this.autoHideTimer = null; }
    if (!this.notes.length) return;
    this.autoHideTimer = setTimeout(() => {
      this.autoHideTimer = null;
      for (const el of [...(this.root?.querySelectorAll<HTMLElement>('.ln-card') ?? [])]) {
        el.dataset['leaving'] = 'true';
        el.style.transform = 'translateX(-110%)';
      }
      this.schedule(() => { this.notes = []; this.prune(); this.render(); }, LOCK_NOTE_LEAVE_MS);
    }, this.opts.autoHideMs);
  }

  private schedule(fn: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const el = (event.target as Element | null)?.closest?.('.ln-card') as HTMLElement | null | undefined;
    if (!el || el.dataset['leaving'] === 'true') return;
    this.gesture = { id: el.dataset['id'] ?? '', app: el.dataset['app'] ?? '', x: event.clientX, el, moved: false };
    el.dataset['dragging'] = 'true';
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const gesture = this.gesture;
    if (!gesture) return;
    const dx = event.clientX - gesture.x;
    if (Math.abs(dx) > DRAG_SLOP_PX) gesture.moved = true;
    if (gesture.moved) gesture.el.style.transform = `translateX(${Math.min(0, dx)}px)`;
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const gesture = this.gesture;
    if (!gesture) return;
    this.gesture = null;
    gesture.el.removeAttribute('data-dragging');
    const dx = event.clientX - gesture.x;
    if (!gesture.moved) {
      gesture.el.style.transform = '';
      this.toggle(gesture.app);
      return;
    }
    if (dx < -LOCK_NOTE_SWIPE_PX) this.leave(gesture.el, gesture.id);
    else gesture.el.style.transform = '';
  };

  private readonly onPointerCancel = (): void => {
    const gesture = this.gesture;
    if (!gesture) return;
    this.gesture = null;
    gesture.el.removeAttribute('data-dragging');
    gesture.el.style.transform = '';
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const wrap = (event.target as Element | null)?.closest?.('.lg') as HTMLElement | null | undefined;
    const app = wrap?.dataset['app'];
    if (app === undefined) return;
    event.preventDefault();
    this.toggle(app);
  };

  private render(): void {
    const root = this.root;
    if (!root) return;
    const doc = root.ownerDocument;
    root.textContent = '';
    this.wraps.clear();
    // 克制模式：只渲染最新的 N 条，平铺（不套「叠纸 + 展开列表」，避免同一张卡片在 DOM 里出现两次）。
    if (this.opts.maxVisible) {
      const visible = [...this.notes].sort((a, b) => b.at - a.at).slice(0, this.opts.maxVisible);
      for (const note of visible) root.append(this.card(doc, note, 0));
      return;
    }
    for (const group of groupNotes(this.notes)) {
      const top = group.notes[0];
      if (!top) continue;
      const count = group.notes.length;
      const open = this.expanded.has(group.app);

      const wrap = doc.createElement('div');
      wrap.className = 'lg';
      wrap.dataset['app'] = group.app;
      wrap.dataset['expanded'] = String(open);

      const stack = doc.createElement('div');
      stack.className = count > 1 ? 'lg-stack stacked' : 'lg-stack';
      const face = this.card(doc, top, count > 1 ? count - 1 : 0);
      face.classList.add('lg-face');
      face.setAttribute('role', 'button');
      face.tabIndex = 0;
      face.setAttribute('aria-expanded', String(open));
      stack.append(face);

      const rows = doc.createElement('div');
      rows.className = 'lg-rows';
      if (!open) rows.setAttribute('inert', '');
      const inner = doc.createElement('div');
      inner.className = 'lg-rows-in';
      for (const note of group.notes) inner.append(this.card(doc, note, 0));
      rows.append(inner);

      wrap.append(stack, rows);
      root.append(wrap);
      this.wraps.set(group.app, wrap);
    }
  }

  private card(doc: Document, note: LockNote, more: number): HTMLElement {
    const el = doc.createElement('div');
    el.className = 'ln-card';
    el.dataset['id'] = note.id;
    el.dataset['app'] = note.app;

    const mark = doc.createElement('span');
    mark.className = 'appmark';
    mark.textContent = note.mark;

    const body = doc.createElement('div');
    body.className = 'body';
    const title = doc.createElement('b');
    title.className = 'ttl';
    title.textContent = note.title;
    const text = doc.createElement('span');
    text.className = 'txt';
    text.textContent = note.text;
    body.append(title, text);

    el.append(mark, body);
    if (more > 0) {
      const badge = doc.createElement('span');
      badge.className = 'more';
      badge.textContent = `+${more}`;
      el.append(badge);
    }
    return el;
  }
}
