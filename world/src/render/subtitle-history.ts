/**
 * 字幕历史面板（T-004）：按 H 打开屏幕右侧的「最近对话」列表，最新在上。
 *
 * 为什么要做：字幕条只留最近两行、4.5 秒后淡出，玩家错过一句话就没地方找。
 * 数据来自 SubtitleBar.history()（最多 30 条），这里只负责展示。
 *
 * 规则：
 * - H 切换开关；Esc 关闭；手机打开（`#aio-phone[data-open="true"]`）时自动收起并不响应 H。
 * - 打开时不冻结游戏按键，玩家可以边走边看。
 * - 在输入框里按 H 不响应。
 * - 只在 `#aio-phone` 存在时绑定 H：宝安场景的 HUD（city/ui/hud.ts）也用 H，两者不能同时生效。
 * - 文案一律 textContent。颜色只用 `var(--hud-*)`，动效时长只用 `var(--hud-dur-*)`。
 *
 * 边界：模块不挂 window，调试口由调用方自己挂。
 */

export interface HistorySource {
  history(): { name: string; text: string; at: number }[];
}

export const SUBTITLE_HISTORY_STYLE_ID = 'aio-sub-history-style';
export const SUBTITLE_HISTORY_ID = 'aio-sub-history';

/**
 * 相对时间文案（纯函数，单测守着）。
 * `now` 与 `at` 都是 performance.now() 口径的毫秒。
 */
export function relativeTime(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  return `${minutes} 分钟前`;
}

/** 样式照抄 DESIGN.md 第 7 节「手机里的列表」：实心卡片、圆角 18px、--hud-* 颜色。 */
const CSS = `
#aio-sub-history { position: fixed; right: 18px; top: 50%; transform: translateY(-50%); z-index: 6;
  width: 300px; max-height: 60vh; display: flex; flex-direction: column; border-radius: 18px;
  background: var(--hud-surface-solid); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  opacity: 0; transform: translateY(calc(-50% + 8px));
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in), transform var(--hud-dur-fast) var(--hud-ease-in);
  pointer-events: none; }
#aio-sub-history[data-open='true'] { opacity: 1; transform: translateY(-50%); pointer-events: auto;
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out); }
#aio-sub-history .sh-head { padding: 16px 16px 8px; font-size: 15px; font-weight: 600; color: var(--hud-ink); }
#aio-sub-history .sh-list { overflow-y: auto; min-height: 0; padding: 0 16px 16px; display: grid; gap: 12px; }
#aio-sub-history { overflow: hidden; }
#aio-sub-history .sh-row { display: grid; gap: 2px; }
#aio-sub-history .sh-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
#aio-sub-history .sh-name { font-size: 13px; font-weight: 600; color: var(--hud-accent); }
#aio-sub-history .sh-time { font-size: 12px; color: var(--hud-dim); white-space: nowrap; }
#aio-sub-history .sh-text { font-size: 14px; line-height: 1.4; color: var(--hud-ink); overflow-wrap: anywhere; }
#aio-sub-history .sh-empty { font-size: 13px; color: var(--hud-dim); padding: 8px 0 16px; }
@media (prefers-reduced-motion: reduce) { #aio-sub-history { transition: none; } }
`;

export class SubtitleHistory {
  private readonly doc: Document;
  private readonly source: HistorySource;
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private openState = false;
  private readonly onKey = (event: KeyboardEvent): void => this.handleKey(event);
  private observer: MutationObserver | null = null;
  /** 上一次重画时的历史条数；面板打开时每帧对比，变了就重画（T-012）。 */
  private drawnCount = -1;
  private frame: number | null = null;

  constructor(source: HistorySource, doc?: Document) {
    this.source = source;
    this.doc = doc ?? document;
  }

  /** 注入样式与面板（默认隐藏），绑定 H / Esc。重复调用无副作用。 */
  mount(): void {
    if (this.root || this.doc.getElementById(SUBTITLE_HISTORY_ID)) return;
    if (!this.doc.querySelector('#aio-phone')) return;
    const style = this.doc.createElement('style');
    style.id = SUBTITLE_HISTORY_STYLE_ID;
    style.textContent = CSS;
    this.doc.head.append(style);
    const root = this.doc.createElement('section');
    root.id = SUBTITLE_HISTORY_ID;
    root.setAttribute('aria-label', '最近对话');
    root.dataset['open'] = 'false';
    this.doc.body.append(root);
    this.root = root;
    this.style = style;
    this.doc.addEventListener('keydown', this.onKey, true);
    // 手机打开时面板必须收起：只靠按键检查不够，手机可能由点击或别处打开，面板此时正开着。
    const phone = this.doc.querySelector('#aio-phone');
    if (phone && typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => { if (this.blocked()) this.close(); });
      this.observer.observe(phone, { attributes: true, attributeFilter: ['data-open'] });
    }
  }

  toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  get state(): { open: boolean; rows: number } {
    return { open: this.openState, rows: this.source.history().length };
  }

  dispose(): void {
    this.doc.removeEventListener('keydown', this.onKey, true);
    this.unwatch();
    this.observer?.disconnect();
    this.observer = null;
    this.root?.remove();
    this.style?.remove();
    this.root = null;
    this.style = null;
    this.openState = false;
  }

  private open(): void {
    if (!this.root || this.blocked()) return;
    this.render();
    this.openState = true;
    this.root.dataset['open'] = 'true';
    this.watch();
  }

  private close(): void {
    if (!this.root) return;
    this.openState = false;
    this.root.dataset['open'] = 'false';
    this.unwatch();
  }

  /** 面板打开期间，字幕一进来就刷新；只在条数变化时重画，避免每帧清空列表。 */
  private watch(): void {
    this.unwatch();
    const win = this.doc.defaultView;
    if (!win || typeof win.requestAnimationFrame !== 'function') return;
    const step = (): void => {
      if (!this.openState) { this.frame = null; return; }
      const count = this.source.history().length;
      if (count !== this.drawnCount) this.render();
      this.frame = win.requestAnimationFrame(step);
    };
    this.frame = win.requestAnimationFrame(step);
  }

  private unwatch(): void {
    const win = this.doc.defaultView;
    if (this.frame !== null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(this.frame);
    }
    this.frame = null;
  }

  private blocked(): boolean {
    return !!this.doc.querySelector('#aio-phone[data-open="true"]');
  }

  private handleKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (event.repeat) return;
    if (event.code === 'Escape' && this.openState) {
      this.close();
      return;
    }
    if (event.code !== 'KeyH') return;
    if (this.blocked()) {
      // 手机打开时 H 不响应，面板也一并收起。
      this.close();
      return;
    }
    this.toggle();
  }

  /** 每次打开时重画：历史只有 30 条，重画成本可以忽略，省去增量同步的状态。 */
  private render(): void {
    const root = this.root;
    if (!root) return;
    const doc = this.doc;
    root.textContent = '';

    const head = doc.createElement('div');
    head.className = 'sh-head';
    head.textContent = '最近对话';

    const list = doc.createElement('div');
    list.className = 'sh-list';
    const now = performance.now();
    const rows = [...this.source.history()].reverse();
    if (rows.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'sh-empty';
      empty.textContent = '还没有人说话';
      list.append(empty);
    } else {
      for (const line of rows) {
        const row = doc.createElement('div');
        row.className = 'sh-row';
        const meta = doc.createElement('div');
        meta.className = 'sh-meta';
        const name = doc.createElement('b');
        name.className = 'sh-name';
        name.textContent = line.name;
        const time = doc.createElement('span');
        time.className = 'sh-time';
        time.textContent = relativeTime(line.at, now);
        meta.append(name, time);
        const text = doc.createElement('div');
        text.className = 'sh-text';
        text.textContent = line.text;
        row.append(meta, text);
        list.append(row);
      }
    }
    root.append(head, list);
    this.drawnCount = rows.length;
    // 新消息在最上面：每次重画把列表滚回顶部，玩家一眼能看到刚说的话。
    list.scrollTop = 0;
  }
}
