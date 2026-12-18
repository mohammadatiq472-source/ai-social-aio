/**
 * 交互提示条（2026-11-25）：屏幕下方居中一行「[E] 坐下」。
 *
 * 为什么要统一一条：坐下（E）、走进室内（自动）、点 AI 角色看它（左键）三种交互原来都
 * 没有任何屏幕提示，玩家发现不了。GTA/RDR2 的做法是**同一时刻只显示一条**、按优先级选，
 * 离开范围就淡出——多条同时堆出来反而谁都不看。
 *
 * 用法：各来源每帧（或节流后）`set(source, item | null)`；提示条只显示优先级最高的那条。
 * 来源之间互不知道彼此，main.ts / city runtime 各管各的判定。
 *
 * 边界：
 * - 手机打开（`#aio-phone[data-open=true]`）或全屏地图/设置菜单打开（`body[data-hud-modal]`）时隐藏；
 * - 文案一律 textContent；不参与物理/相机；
 * - `enabled=false`（设置菜单里的开关）时整条不显示，但来源仍可写入（切回来立即生效）。
 */

export interface PromptItem {
  /** 按键标签（'E'、'左键'）；没有按键的提示（如"走进门"）留空。 */
  key?: string;
  /** 动作文案（"坐下"、"进入 平安金融中心 大堂"）。 */
  text: string;
  /** 数字越大越优先；同优先级按写入先后。 */
  priority?: number;
}

export interface PromptState {
  visible: boolean;
  enabled: boolean;
  source: string | null;
  key: string | null;
  text: string | null;
  sources: string[];
}

export const PROMPT_STYLE_ID = 'aio-prompt-style';

const CSS = `
#aio-prompt { position: fixed; left: 50%; bottom: 96px; transform: translate(-50%, 8px); z-index: 6;
  display: flex; align-items: center; gap: 10px; padding: 7px 16px 7px 7px; border-radius: 999px;
  pointer-events: none; opacity: 0;
  font: 600 14px/1.3 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  color: var(--hud-ink); background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2); white-space: nowrap;
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in), transform var(--hud-dur-fast) var(--hud-ease-in); }
#aio-prompt[data-on='true'] { opacity: 1; transform: translate(-50%, 0);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out); }
#aio-prompt[data-key='false'] { padding-left: 16px; }
#aio-prompt kbd { display: inline-grid; place-items: center; min-width: 28px; height: 28px; padding: 0 8px;
  border-radius: 999px; background: var(--hud-keycap); color: var(--hud-keycap-ink);
  font: 700 13px/1 -apple-system, system-ui, sans-serif; }
#aio-prompt[data-key='false'] kbd { display: none; }
@media (max-width: 720px) { #aio-prompt { bottom: 72px; font-size: 13px; } }
/* 左下按键提示：雷达/城市导航去掉后，画面上唯一告诉玩家"有手机/地图/设置"的地方。很淡，不抢画面。 */
#aio-keys { position: fixed; left: 18px; bottom: 16px; z-index: 5; display: flex; gap: 12px; pointer-events: none;
  font: 500 12px/1 -apple-system, "PingFang SC", system-ui, sans-serif; color: #fff; opacity: .78;
  text-shadow: 0 1px 3px rgba(0,0,0,.55); transition: opacity var(--hud-dur-mid) var(--hud-ease-out); }
#aio-keys kbd { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; margin-right: 5px;
  border-radius: 5px; background: var(--hud-surface); color: var(--hud-ink); text-shadow: none; font: 700 11px/1 -apple-system, system-ui, sans-serif; }
body[data-hud-modal] #aio-keys, :root:has(#aio-phone[data-open='true']) #aio-keys { opacity: 0; }
`;

export class PromptBar {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private keys: HTMLElement | null = null;
  private keyNode: HTMLElement | null = null;
  private textNode: HTMLElement | null = null;
  private readonly items = new Map<string, PromptItem & { order: number }>();
  private order = 0;
  private enabledState = true;
  private shown: { source: string; key: string; text: string } | null = null;

  constructor(private readonly doc: Document = document) {}

  mount(): void {
    if (this.root || this.doc.getElementById('aio-prompt')) return;
    const style = this.doc.createElement('style');
    style.id = PROMPT_STYLE_ID;
    style.textContent = CSS;
    this.doc.head.append(style);
    const root = this.doc.createElement('div');
    root.id = 'aio-prompt';
    root.dataset['on'] = 'false';
    root.dataset['key'] = 'false';
    // polite：换提示时读屏会念一次；不打断别的播报。
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    const kbd = this.doc.createElement('kbd');
    const text = this.doc.createElement('span');
    root.append(kbd, text);
    this.doc.body.append(root);
    const keys = this.doc.createElement('div');
    keys.id = 'aio-keys';
    keys.setAttribute('aria-hidden', 'true');
    for (const [key, label] of [['V', '手机'], ['Tab', '地图'], ['P', '设置'], ['H', '对话']] as const) {
      const item = this.doc.createElement('span');
      const kbd = this.doc.createElement('kbd');
      kbd.textContent = key;
      item.append(kbd, this.doc.createTextNode(label));
      keys.append(item);
    }
    this.doc.body.append(keys);
    this.keys = keys;
    this.root = root;
    this.style = style;
    this.keyNode = kbd;
    this.textNode = text;
  }

  /** 写入/清除一个来源的提示。内容没变时不碰 DOM（每帧调用也便宜）。 */
  set(source: string, item: PromptItem | null): void {
    const prev = this.items.get(source);
    if (!item) {
      if (!prev) return;
      this.items.delete(source);
    } else if (prev && prev.text === item.text && prev.key === item.key && prev.priority === item.priority) {
      return;
    } else {
      this.items.set(source, { ...item, order: prev?.order ?? this.order++ });
    }
    this.render();
  }

  get enabled(): boolean { return this.enabledState; }

  set enabled(on: boolean) {
    this.enabledState = on;
    this.render();
  }

  /**
   * 避让：底部居中的提示条会压到左下的街区说明卡（展开时约 140px 高、横跨屏幕中线）。
   * 卡片高度随文案变，所以量真实矩形；只在提示可见时量（每帧一次 getBoundingClientRect，可忽略）。
   */
  private avoid(): void {
    const root = this.root;
    if (!root || root.dataset['on'] !== 'true') return;
    const info = this.doc.getElementById?.('city-info');
    let bottom = '';
    if (info && info.dataset['collapsed'] !== 'true') {
      const card = info.getBoundingClientRect();
      const self = root.getBoundingClientRect();
      const overlapsX = self.left < card.right && self.right > card.left;
      if (overlapsX && card.height > 0) bottom = `${Math.round(window.innerHeight - card.top + 12)}px`;
    }
    if (root.style && root.style.bottom !== bottom) root.style.bottom = bottom;
  }

  /** 每帧调：模态浮层开合不经过 set()，要靠这里补一次判定。 */
  tick(): void {
    this.avoid();
    const blocked = this.blocked();
    const on = this.root?.dataset['on'] === 'true';
    if (on === (!blocked && this.enabledState && !!this.shown)) return;
    this.render();
  }

  get state(): PromptState {
    const visible = this.root?.dataset['on'] === 'true';
    return {
      visible,
      enabled: this.enabledState,
      source: this.shown?.source ?? null,
      key: this.shown?.key || null,
      text: this.shown?.text ?? null,
      sources: [...this.items.keys()],
    };
  }

  dispose(): void {
    this.keys?.remove();
    this.keys = null;
    this.root?.remove();
    this.style?.remove();
    this.root = null;
    this.style = null;
    this.items.clear();
    this.shown = null;
  }

  private blocked(): boolean {
    return !!this.doc.querySelector('#aio-phone[data-open="true"]') || this.doc.body.hasAttribute('data-hud-modal');
  }

  private pick(): { source: string; item: PromptItem } | null {
    let best: { source: string; item: PromptItem & { order: number } } | null = null;
    for (const [source, item] of this.items) {
      const p = item.priority ?? 0, bp = best?.item.priority ?? 0;
      if (!best || p > bp || (p === bp && item.order < best.item.order)) best = { source, item };
    }
    return best;
  }

  private render(): void {
    const root = this.root;
    if (!root || !this.keyNode || !this.textNode) return;
    const top = this.pick();
    if (top) {
      const key = top.item.key ?? '';
      if (!this.shown || this.shown.key !== key || this.shown.text !== top.item.text) {
        this.keyNode.textContent = key;
        this.textNode.textContent = top.item.text;
        root.dataset['key'] = String(key.length > 0);
      }
      this.shown = { source: top.source, key, text: top.item.text };
    } else {
      // 文案保留到淡出结束（不清空），否则淡出那 200ms 里是一个空胶囊。
      this.shown = null;
    }
    root.dataset['on'] = String(!!this.shown && this.enabledState && !this.blocked());
  }
}
