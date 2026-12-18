/**
 * 纪念层的两块文字：**到场说明**（进门一次）+ **走近的一句话**（走到物件旁）。
 *
 * ═══════════════ 为什么单独一个模块 ═══════════════
 *
 * 项目里已有两块文字界面，都不能直接借用：
 * - `render/prompt.ts` 是「按 E 做什么」。事实不是动作，放进提示条会变成"引导"，
 *   暗示这里有个任务可做。
 * - `render/subtitles.ts` 是"角色在说话"，每行前面有说话人头像。厨房里没有人说话。
 *
 * 所以这是第三块：**墙上的说明牌**。视觉语言沿用现有 HUD（`--hud-*` 变量、
 * 同样的纸面/描边/圆角），不新造一套外观——一致性本身就是克制。
 *
 * ═══════════════ 三条实现纪律 ═══════════════
 *
 * 1. **只用 textContent**。文案里有「梁杰财」这种名字，任何 innerHTML 拼接都是
 *    给自己埋 XSS 的坑；而且这个模块的文案是常量，没有需要标记的地方。
 * 2. **只用 `--hud-*` 变量**，不写字面色值。项目的 `verify:tokens` 守这条；
 *    更要紧的是主题切换（白天/夜间）时文字不会变成看不见的灰。
 * 3. **不拦键盘、不拦鼠标**（除了自己的关闭按钮）。访客随时能继续走——
 *    说明牌不该把人钉在原地。
 *
 * ═══════════════ 位置为什么在左下角 ═══════════════
 *
 * 屏幕底部中间已经被提示条（96px）与字幕条（150px）占了，那里是"交互与对话"的位置。
 * 说明牌属于"展签"，展签在边缘，不在画面中间——中间是给房间的。
 * 左下角同时满足：不挡厨房、不与提示/字幕抢、读的时候不用移开视线太远。
 */

import type { MemorialArrival } from '../interact/memorial';

/** 两块文字的容器 id（验收脚本按它找）。 */
export const MEMORIAL_ROOT_ID = 'aio-memorial';
const STYLE_ID = 'aio-memorial-style';

/**
 * 样式。
 *
 * `bottom: 56px` 是刻意避开 `#aio-keys`（左下 16px 的按键提示）：
 * 展签压住按键提示会让人以为"这行字也是提示"。
 */
const CSS = `
#${MEMORIAL_ROOT_ID} {
  position: fixed; left: 18px; bottom: 56px; z-index: 5;
  display: flex; flex-direction: column; gap: 10px;
  width: min(380px, calc(100vw - 36px));
  pointer-events: none;
  font: 400 13px/1.65 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  color: var(--hud-ink);
}
#${MEMORIAL_ROOT_ID} > * { pointer-events: auto; }

/* ── 到场说明：一次性，14 秒后自己淡出 ── */
#${MEMORIAL_ROOT_ID} .arrival {
  padding: 14px 16px 15px; border-radius: 14px;
  background: var(--hud-surface); border: 1px solid var(--hud-edge);
  box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  opacity: 0; transform: translateY(6px);
  transition: opacity var(--hud-dur-slow) var(--hud-ease-out), transform var(--hud-dur-slow) var(--hud-ease-out);
}
#${MEMORIAL_ROOT_ID} .arrival[data-on='true'] { opacity: 1; transform: translateY(0); }
#${MEMORIAL_ROOT_ID} .arrival[data-leaving='true'] {
  opacity: 0; transform: translateY(-4px);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-in), transform var(--hud-dur-mid) var(--hud-ease-in);
}
#${MEMORIAL_ROOT_ID} .arrival-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
}
#${MEMORIAL_ROOT_ID} .arrival-title { font-size: 15px; font-weight: 600; letter-spacing: .01em; }
#${MEMORIAL_ROOT_ID} .arrival-close {
  flex: none; width: 24px; height: 24px; padding: 0; margin: -2px -4px 0 0;
  border: 0; border-radius: 999px; background: transparent; cursor: pointer;
  color: var(--hud-dim); font: 400 16px/1 -apple-system, system-ui, sans-serif;
  transition: background-color var(--hud-dur-fast) var(--hud-ease-std);
}
#${MEMORIAL_ROOT_ID} .arrival-close:hover { background: var(--hud-control); }
#${MEMORIAL_ROOT_ID} .arrival-sub {
  margin-top: 2px; color: var(--hud-dim); font-size: 12px;
}
#${MEMORIAL_ROOT_ID} .arrival-lines { margin-top: 9px; }
#${MEMORIAL_ROOT_ID} .arrival-lines p { margin: 0; }
#${MEMORIAL_ROOT_ID} .arrival-lines p + p { margin-top: 3px; }

/* ── 走近的一句话：无计数、无已读、走开就淡出 ── */
#${MEMORIAL_ROOT_ID} .fact {
  align-self: flex-start; max-width: 100%;
  padding: 8px 13px; border-radius: 12px;
  background: var(--hud-surface); border: 1px solid var(--hud-edge);
  box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  color: var(--hud-ink); font-size: 13.5px; line-height: 1.55;
  opacity: 0; transform: translateY(5px);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-in), transform var(--hud-dur-mid) var(--hud-ease-in);
}
#${MEMORIAL_ROOT_ID} .fact[data-on='true'] {
  opacity: 1; transform: translateY(0);
  transition: opacity var(--hud-dur-slow) var(--hud-ease-out), transform var(--hud-dur-slow) var(--hud-ease-out);
}

/* 手机打开 / 全屏菜单时整块让位（与提示条、字幕条同一条规则） */
body[data-hud-modal] #${MEMORIAL_ROOT_ID},
:root:has(#aio-phone[data-open='true']) #${MEMORIAL_ROOT_ID} { opacity: 0; }

@media (max-width: 720px) {
  #${MEMORIAL_ROOT_ID} { left: 12px; right: 12px; bottom: 52px; width: auto; }
  #${MEMORIAL_ROOT_ID} .fact { font-size: 13px; }
}
`;

/** 两块文字的句柄。 */
export interface MemorialUi {
  /** 显示到场说明（只应在进房时调一次）。 */
  showArrival(arrival: MemorialArrival): void;
  /** 关闭到场说明（Esc / × / 超时）。关掉之后不再出现。 */
  dismissArrival(): void;
  /** 到场说明是否还在显示。 */
  readonly arrivalVisible: boolean;
  /**
   * 设置"走近的一句话"。传 null 淡出。
   *
   * 同一句重复传入是幂等的：不会重新播淡入动画，也不会闪一下。
   */
  setFact(text: string | null): void;
  /** 当前显示的那句话（没有则 null）。验收脚本读它。 */
  readonly factText: string | null;
  dispose(): void;
}

/**
 * 挂载两块文字。
 *
 * @param doc 注入 document 便于单测（本项目其它 HUD 模块同样的做法）
 * @param holdMs 到场说明自动淡出的时长
 */
export function mountMemorialUi(doc: Document = document, holdMs: number): MemorialUi {
  // 重复挂载直接复用：热重载/二次 boot 时不要出现两块重叠的说明牌
  const existing = doc.getElementById(MEMORIAL_ROOT_ID);
  existing?.remove();

  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.append(style);
  }

  const root = doc.createElement('section');
  root.id = MEMORIAL_ROOT_ID;
  // aria-live=polite：读屏用户也能读到这两块文字，但不会打断正在朗读的内容。
  root.setAttribute('aria-live', 'polite');
  root.setAttribute('aria-label', '纪念说明');
  doc.body.append(root);

  // ── 到场说明 ──
  const arrivalEl = doc.createElement('article');
  arrivalEl.className = 'arrival';
  arrivalEl.dataset['on'] = 'false';

  const head = doc.createElement('div');
  head.className = 'arrival-head';
  const titleEl = doc.createElement('span');
  titleEl.className = 'arrival-title';
  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'arrival-close';
  closeBtn.setAttribute('aria-label', '关闭说明');
  closeBtn.textContent = '×';
  head.append(titleEl, closeBtn);

  const subEl = doc.createElement('div');
  subEl.className = 'arrival-sub';

  const linesEl = doc.createElement('div');
  linesEl.className = 'arrival-lines';

  arrivalEl.append(head, subEl, linesEl);

  // ── 走近的一句话 ──
  const factEl = doc.createElement('p');
  factEl.className = 'fact';
  factEl.dataset['on'] = 'false';

  root.append(arrivalEl, factEl);

  let arrivalVisible = false;
  let arrivalDismissed = false;
  let factText: string | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let leaveTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearHold = (): void => {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };

  const dismissArrival = (): void => {
    if (!arrivalVisible || arrivalDismissed) return;
    arrivalDismissed = true;
    clearHold();
    // 两段式退场：先标记 leaving 让 CSS 播淡出，动画结束再从 data-on 落回去。
    // 不这么做的话元素会停在 opacity:0 但仍然占着布局，下一句 fact 的位置会跳。
    arrivalEl.dataset['leaving'] = 'true';
    const finish = (): void => {
      arrivalEl.dataset['on'] = 'false';
      delete arrivalEl.dataset['leaving'];
      arrivalVisible = false;
    };
    // reduced-motion 下 --hud-dur-mid 是 0ms，此时 setTimeout(…, 280) 仍然会等；
    // 用一个与 CSS 对齐的固定值，宁可多等一帧也不要留下半透明的残影。
    leaveTimer = setTimeout(finish, 300);
  };

  const onCloseClick = (): void => dismissArrival();
  closeBtn.addEventListener('click', onCloseClick);

  return {
    showArrival(arrival: MemorialArrival): void {
      if (disposed || arrivalDismissed || arrivalVisible) return;
      titleEl.textContent = arrival.title;
      subEl.textContent = arrival.subtitle;
      linesEl.replaceChildren();
      for (const line of arrival.lines) {
        const p = doc.createElement('p');
        p.textContent = line;
        linesEl.append(p);
      }
      arrivalVisible = true;
      // 先让浏览器算一次 opacity:0 的初始态，再加 data-on，
      // 否则同一次样式重算里两个状态合并，过渡不会播（经典坑）。
      void arrivalEl.offsetWidth;
      arrivalEl.dataset['on'] = 'true';
      clearHold();
      holdTimer = setTimeout(() => dismissArrival(), holdMs);
    },

    dismissArrival,

    get arrivalVisible(): boolean {
      return arrivalVisible;
    },

    setFact(text: string | null): void {
      if (disposed) return;
      if (text === factText) return; // 幂等：同一句不重播动画
      factText = text;
      if (text === null) {
        factEl.dataset['on'] = 'false';
        return;
      }
      factEl.textContent = text;
      void factEl.offsetWidth;
      factEl.dataset['on'] = 'true';
    },

    get factText(): string | null {
      return factText;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearHold();
      if (leaveTimer !== null) clearTimeout(leaveTimer);
      closeBtn.removeEventListener('click', onCloseClick);
      root.remove();
      // 样式表保留：多个场景共用，且删除会让还在挂载中的同类元素掉样式。
      // 页面卸载时随文档一起回收。
    },
  };
}
