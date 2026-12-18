/**
 * 字幕条（2026-11-25）：屏幕下方一条字幕，显示 AI 角色刚说的话，带说话人名字。
 *
 * 为什么要做：角色头顶气泡 3 秒就消失，玩家转身就错过，也没法回看。字幕条把最近的话留在屏幕上，
 * 历史记录保留最近 30 条，供以后做回看面板。
 *
 * 规则：
 * - 同屏最多 2 行。新行从下方进入，旧行往上顶；每行显示 4.5 秒后淡出。
 * - 正文超过 60 个字截断并加「…」。
 * - 手机打开（`#aio-phone[data-open="true"]`）时整条隐藏，关上后恢复。
 * - `enabled=false` 时不显示，但照样记历史。
 * - 每行前面一个 20px 圆形首字头像（名字第一个字）。**同一说话人连续说话**时，第二行起
 *   头像和名字都不显示，只把正文缩进对齐（`data-dup="true"` + `.who` 占位不可见）——像电话
 *   通话记录里同一个人连发的几条，避免每行重复念名字。
 *
 * 边界：模块不挂 window；调试口由调用方用 `subtitleDebug(bar)` 自己挂。
 * 文案一律 textContent（头像用 `::before` + `attr(data-initial)`，不进 textContent，
 * 这样 DOM 正文仍是「名字：正文」，验收脚本与读屏口径不变）。颜色只用 `var(--hud-*)`。
 */

export interface SubtitleLine { name: string; text: string; at: number }

interface Shown extends SubtitleLine { id: number; expiresAt: number }

/** 单行显示时长（毫秒）。 */
export const SUBTITLE_HOLD_MS = 4500;
/** 同屏最多行数。 */
export const SUBTITLE_MAX_LINES = 2;
/** 历史保留条数。 */
export const SUBTITLE_HISTORY_MAX = 30;
/** 正文截断长度（按字符，不按 UTF-16 码元，避免截断代理对）。 */
export const SUBTITLE_TEXT_MAX = 60;

const ELLIPSIS = '…';

export const SUBTITLE_STYLE_ID = 'aio-subtitle-style';
/** 退场动画结束后再从 DOM 移除（与 --hud-dur-mid 对齐，reduced-motion 下为 0 也能正常移除）。 */
const LEAVE_REMOVE_MS = 280;

/**
 * 样式照抄 prompt.ts 的 #aio-prompt：毛玻璃胶囊、--hud-* 颜色。
 * 进场用 --hud-dur-mid + --hud-ease-out，退场用 --hud-ease-in（对称规则见 hud-theme.ts）。
 * 行是纵向堆叠，最新行在最下面；旧行自然往上顶。
 */
const CSS = `
#aio-subtitles { position: fixed; left: 50%; bottom: 150px; transform: translateX(-50%); z-index: 6;
  display: flex; flex-direction: column; align-items: flex-start; gap: 6px; max-width: min(720px, calc(100vw - 32px));
  pointer-events: none; }
#aio-subtitles[data-on='false'] { visibility: hidden; }
#aio-subtitles .line { display: flex; align-items: center; max-width: 100%; padding: 7px 16px; border-radius: 999px;
  font: 500 14px/1.35 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  color: var(--hud-ink); background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  overflow: hidden; opacity: 0; transform: translateY(8px);
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in), transform var(--hud-dur-fast) var(--hud-ease-in); }
#aio-subtitles .line[data-on='true'] { opacity: 1; transform: translateY(0);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out); }
#aio-subtitles .who { display: inline-flex; align-items: center; flex: none; }
#aio-subtitles .avatar { display: inline-grid; place-items: center; flex: none; width: 20px; height: 20px;
  margin-right: 6px; border-radius: 999px; background: var(--hud-accent); color: var(--hud-accent-ink);
  font: 600 11px/1 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif; }
#aio-subtitles .avatar::before { content: attr(data-initial); }
#aio-subtitles .body { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/*
 * 连续同一说话人（续行，T-011）：
 * - 外层 .line 不再画胶囊（透明、无描边阴影），只保留 16px 左内边距 + 一个不可见的 .who 占位，
 *   于是「正文胶囊」的左边缘正好落在上一行正文起点（上一行 = 16px padding + who 宽度 + 正文）；
 * - 胶囊画在 .body 自己身上（同色、同圆角、同内边距），所以续行胶囊里没有头像宽度那种空白。
 */
#aio-subtitles .line[data-dup='true'] { padding: 0 0 0 16px; background: none; border-color: transparent;
  box-shadow: none; backdrop-filter: none; -webkit-backdrop-filter: none; overflow: visible; }
#aio-subtitles .line[data-dup='true'] .who { visibility: hidden; }
#aio-subtitles .line[data-dup='true'] .body { padding: 7px 16px; border-radius: 999px;
  background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2); }
#aio-subtitles .line b { font-weight: 700; color: var(--hud-accent); margin-right: 2px; }
@media (max-width: 720px) { #aio-subtitles .line { font-size: 13px; } }
`;

/** 按字符截断：超出 max 个字符则保留前 max 个并加省略号。 */
export function clipSubtitleText(text: string, max = SUBTITLE_TEXT_MAX): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join('') + ELLIPSIS;
}

/** 头像上的字：名字第一个字符（按码点，不切开代理对）；空名字给「?」。 */
export function speakerInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ?? '?';
}

/**
 * 连续同一说话人：第 i 行与第 i-1 行同名时为 true（该行不再显示头像与名字）。
 * 第 0 行永远是 false。纯函数，渲染和 state 共用。
 */
export function consecutiveSpeakerFlags(names: readonly string[]): boolean[] {
  return names.map((name, i) => i > 0 && names[i - 1] === name);
}

export class SubtitleBar {
  private readonly doc: Document;
  private shown: Shown[] = [];
  private hist: SubtitleLine[] = [];
  private nextId = 1;
  private enabledState = true;
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  /** 行 id → 已挂到 DOM 的节点。 */
  private readonly nodes = new Map<number, HTMLElement>();
  private readonly removeTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(doc?: Document) {
    this.doc = doc ?? document;
  }

  /** 注入样式与容器；重复调用无副作用。 */
  mount(): void {
    if (this.root || this.doc.getElementById('aio-subtitles')) return;
    const style = this.doc.createElement('style');
    style.id = SUBTITLE_STYLE_ID;
    style.textContent = CSS;
    this.doc.head.append(style);
    const root = this.doc.createElement('div');
    root.id = 'aio-subtitles';
    // log + polite：新句子被读屏念一次，旧句子不重复念。
    root.setAttribute('role', 'log');
    root.setAttribute('aria-live', 'polite');
    root.dataset['on'] = 'false';
    this.doc.body.append(root);
    this.root = root;
    this.style = style;
  }

  push(name: string, text: string, now: number = performance.now()): void {
    const line: SubtitleLine = { name, text: clipSubtitleText(text), at: now };
    this.hist.push(line);
    if (this.hist.length > SUBTITLE_HISTORY_MAX) {
      this.hist.splice(0, this.hist.length - SUBTITLE_HISTORY_MAX);
    }
    // 同屏超过上限时，最旧的那行立刻退场。
    while (this.shown.length >= SUBTITLE_MAX_LINES) this.shown.shift();
    this.shown.push({ ...line, id: this.nextId++, expiresAt: now + SUBTITLE_HOLD_MS });
    this.render();
  }

  /** 每帧调：移除到期的行，并处理手机遮挡。 */
  tick(now: number = performance.now()): void {
    this.shown = this.shown.filter((l) => now < l.expiresAt);
    this.render();
  }

  get enabled(): boolean { return this.enabledState; }

  set enabled(on: boolean) {
    this.enabledState = on;
    this.render();
  }

  history(): SubtitleLine[] {
    return this.hist.map((l) => ({ name: l.name, text: l.text, at: l.at }));
  }

  get state(): { visible: boolean; lines: string[]; dups: boolean[]; enabled: boolean; history: number } {
    return {
      visible: this.isVisible(),
      lines: this.shown.map((l) => `${l.name}：${l.text}`),
      // 与 render 同源：第几行不显示头像+名字（连续同一说话人）。
      dups: consecutiveSpeakerFlags(this.shown.map((l) => l.name)),
      enabled: this.enabledState,
      history: this.hist.length,
    };
  }

  dispose(): void {
    for (const t of this.removeTimers) clearTimeout(t);
    this.removeTimers.clear();
    this.shown = [];
    this.hist = [];
    this.nodes.clear();
    this.root?.remove();
    this.style?.remove();
    this.root = null;
    this.style = null;
  }

  private isVisible(): boolean {
    return this.enabledState && this.shown.length > 0 && !this.blocked();
  }

  private blocked(): boolean {
    return !!this.doc.querySelector('#aio-phone[data-open="true"]');
  }

  /**
   * 把行队列同步到 DOM。只做增量：新行进场，离开队列的行退场后移除，其余节点不碰。
   * 没挂载（root 为空）时什么都不做；队列照样维护，挂载后下一次 render 会补上。
   * `data-dup` 每帧按队列位置重算（只有 2 行，成本可忽略）：上面的行过期后，
   * 原本"继承"的那行会重新显示自己的头像与名字，不会出现裸正文。
   */
  private render(): void {
    const root = this.root;
    if (!root) return;
    root.dataset['on'] = String(this.isVisible());

    const rows = this.shown;
    const flags = consecutiveSpeakerFlags(rows.map((l) => l.name));
    rows.forEach((line, i) => {
      let node = this.nodes.get(line.id);
      if (!node) {
        node = this.createLine(line);
        root.append(node);
        this.nodes.set(line.id, node);
        // 先让浏览器算一次样式，下一帧再切到 on，进场过渡才会播放。
        void node.offsetWidth;
        node.dataset['on'] = 'true';
      }
      const dup = String(flags[i]);
      if (node.dataset['dup'] !== dup) node.dataset['dup'] = dup;
    });

    const live = new Set(this.shown.map((l) => l.id));
    for (const [id, node] of this.nodes) {
      if (live.has(id) || node.dataset['leaving'] === 'true') continue;
      node.dataset['leaving'] = 'true';
      node.dataset['on'] = 'false';
      const timer = setTimeout(() => {
        node.remove();
        this.nodes.delete(id);
        this.removeTimers.delete(timer);
      }, LEAVE_REMOVE_MS);
      this.removeTimers.add(timer);
    }
  }

  /** 一行的 DOM：`[头像][名字]：正文`。头像字走 ::before + attr()，textContent 里只有「名字：正文」。 */
  private createLine(line: Shown): HTMLElement {
    const node = this.doc.createElement('span');
    node.className = 'line';
    node.dataset['on'] = 'false';
    node.dataset['dup'] = 'false';
    const who = this.doc.createElement('span');
    who.className = 'who';
    const avatar = this.doc.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.dataset['initial'] = speakerInitial(line.name);
    const name = this.doc.createElement('b');
    name.textContent = line.name;
    who.append(avatar, name, this.doc.createTextNode('：'));
    const body = this.doc.createElement('span');
    body.className = 'body';
    body.textContent = line.text;
    node.append(who, body);
    return node;
  }
}

/** 调试口的形状；由调用方挂到 window 上，模块本身不挂。 */
export function subtitleDebug(bar: SubtitleBar): {
  read(): SubtitleBar['state'];
  push(name: string, text: string): void;
  setEnabled(on: boolean): void;
} {
  return {
    read: () => bar.state,
    push: (name, text) => bar.push(name, text),
    setEnabled: (on) => { bar.enabled = on; },
  };
}
