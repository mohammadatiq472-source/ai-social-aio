import { describe, expect, it, vi } from 'vitest';
import { mountMemorialUi, MEMORIAL_ROOT_ID } from './memorial-ui';
import { ARRIVAL_HOLD_MS, MEMORIAL_ARRIVAL } from '../interact/memorial';

/**
 * 极简 DOM 桩。
 *
 * 为什么不装 jsdom：项目的 vitest 环境是 `node`，且 `prompt.test.ts` 已经建立了
 * 「手写最小桩」的惯例（见那个文件顶部的注释）。为一个模块引入一整个 DOM 实现
 * 既违反"不引入新依赖"，也会让测试跑在和生产不同的 DOM 语义上。
 *
 * 桩覆盖 `memorial-ui.ts` 真正用到的 API：createElement / append / replaceChildren /
 * remove / getElementById / dataset / addEventListener / offsetWidth。
 */
function fakeDoc() {
  class FakeEl {
    id = '';
    className = '';
    type = '';
    textContent = '';
    dataset: Record<string, string> = {};
    attrs: Record<string, string> = {};
    children: FakeEl[] = [];
    private listeners = new Map<string, ((ev: unknown) => void)[]>();

    /** `void el.offsetWidth` 用来强制样式重算；桩只要不是 undefined 就行。 */
    offsetWidth = 0;

    setAttribute(k: string, v: string): void { this.attrs[k] = v; }
    getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
    hasAttribute(k: string): boolean { return k in this.attrs; }
    removeAttribute(k: string): void { delete this.attrs[k]; }

    /** 父节点指针：`remove()` 必须像真 DOM 一样从父节点摘除，否则 findAll 还能找到它。 */
    parent: FakeEl | null = null;

    append(...nodes: FakeEl[]): void {
      for (const n of nodes) {
        // 真 DOM 里 append 会先把节点从原父节点摘走（move 语义），这里照做
        n.parent?.detach(n);
        n.parent = this;
        this.children.push(n);
        if (n.id) byId.set(n.id, n);
      }
    }

    replaceChildren(...nodes: FakeEl[]): void {
      for (const c of this.children) c.parent = null;
      this.children = [];
      this.append(...nodes);
    }

    detach(child: FakeEl): void {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
    }

    remove(): void {
      if (this.id) byId.delete(this.id);
      this.parent?.detach(this);
      this.parent = null;
    }

    addEventListener(type: string, fn: (ev: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    removeEventListener(type: string, fn: (ev: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
      this.listeners.set(type, list);
    }

    /** 测试里手动触发点击。 */
    dispatch(type: string): void {
      for (const fn of this.listeners.get(type) ?? []) fn({ type });
    }

    /** 递归收集所有后代（测试断言文案用）。 */
    allText(): string {
      return [this.textContent, ...this.children.map((c) => c.allText())].join('|');
    }

    find(pred: (el: FakeEl) => boolean): FakeEl | null {
      if (pred(this)) return this;
      for (const c of this.children) {
        const hit = c.find(pred);
        if (hit) return hit;
      }
      return null;
    }

    findAll(pred: (el: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
      if (pred(this)) out.push(this);
      for (const c of this.children) c.findAll(pred, out);
      return out;
    }
  }

  const byId = new Map<string, FakeEl>();
  const body = new FakeEl();
  const head = new FakeEl();
  const doc = {
    body,
    head,
    createElement: () => new FakeEl(),
    getElementById: (id: string) => byId.get(id) ?? null,
  };
  return { doc: doc as unknown as Document, body, head, byId, FakeEl };
}

describe('纪念层 UI：到场说明', () => {
  it('显示标题、地址与四行事实', () => {
    const { doc, body } = fakeDoc();
    const ui = mountMemorialUi(doc, 1000);
    ui.showArrival(MEMORIAL_ARRIVAL);
    const root = (body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    const text = root.allText();
    expect(text).toContain('嘉好食坊');
    expect(text).toContain('布鲁克林 18 大道 7218 号');
    expect(text).toContain('梁杰财');
    expect(text).toContain('器官');
    ui.dispose();
  });

  it('超时后自己淡出，并把可见性置为 false', () => {
    vi.useFakeTimers();
    try {
      const { doc } = fakeDoc();
      const ui = mountMemorialUi(doc, 5000);
      ui.showArrival(MEMORIAL_ARRIVAL);
      expect(ui.arrivalVisible).toBe(true);
      // 淡出动画 300ms 后才把 data-on 落回 false
      vi.advanceTimersByTime(5000 + 400);
      expect(ui.arrivalVisible).toBe(false);
      ui.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('点 × 提前关掉', () => {
    vi.useFakeTimers();
    try {
      const { doc } = fakeDoc();
      const ui = mountMemorialUi(doc, 999_999);
      ui.showArrival(MEMORIAL_ARRIVAL);
      const root = (doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
      const close = root.find((el: any) => el.className === 'arrival-close');
      expect(close).not.toBeNull();
      close.dispatch('click');
      vi.advanceTimersByTime(400);
      expect(ui.arrivalVisible).toBe(false);
      ui.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('关掉之后不会再显示 —— 说明只说一次', () => {
    vi.useFakeTimers();
    try {
      const { doc } = fakeDoc();
      const ui = mountMemorialUi(doc, 999_999);
      ui.showArrival(MEMORIAL_ARRIVAL);
      ui.dismissArrival();
      vi.advanceTimersByTime(400);
      // 再调一次 showArrival 不该把它拉回来（防止帧循环里误调导致反复弹窗）
      ui.showArrival(MEMORIAL_ARRIVAL);
      expect(ui.arrivalVisible).toBe(false);
      ui.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('重复 showArrival 不会叠出两块', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    ui.showArrival(MEMORIAL_ARRIVAL);
    ui.showArrival(MEMORIAL_ARRIVAL);
    expect(doc.querySelectorAll).toBeUndefined(); // 桩没有 querySelectorAll，用别的方式数
    const root = (doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    const arrivals = root.findAll((el: any) => el.className === 'arrival');
    expect(arrivals).toHaveLength(1);
    ui.dispose();
  });
});

describe('纪念层 UI：走近的一句话', () => {
  it('设置与清空；factText 反映当前那句', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    expect(ui.factText).toBeNull();
    ui.setFact('五到七斤的锅，他单手颠。');
    expect(ui.factText).toBe('五到七斤的锅，他单手颠。');
    ui.setFact(null);
    expect(ui.factText).toBeNull();
    ui.dispose();
  });

  it('同一句重复设置是幂等的（不会重播淡入）', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    ui.setFact('甲。');
    const root = (doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    const factEl = root.find((el: any) => el.className === 'fact');
    expect(factEl.dataset['on']).toBe('true');
    // 手动改掉，再设同一句：幂等实现不该把它重新打开
    factEl.dataset['on'] = 'touched';
    ui.setFact('甲。');
    expect(factEl.dataset['on']).toBe('touched');
    ui.dispose();
  });

  it('换一句会更新文本并保持可见', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    ui.setFact('甲。');
    ui.setFact('乙。');
    const root = (doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    const factEl = root.find((el: any) => el.className === 'fact');
    expect(factEl.textContent).toBe('乙。');
    expect(factEl.dataset['on']).toBe('true');
    ui.dispose();
  });

  it('文案用 textContent 写入，不解析标记', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    const evil = '<img src=x onerror=alert(1)>';
    ui.setFact(evil);
    const root = (doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    const factEl = root.find((el: any) => el.className === 'fact');
    // textContent 存的是原文，没有任何 child 被创建出来
    expect(factEl.textContent).toBe(evil);
    expect(factEl.children).toHaveLength(0);
    ui.dispose();
  });
});

describe('纪念层 UI：生命周期', () => {
  it('dispose 后根节点从 body 摘除', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    expect((doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID)).not.toBeNull();
    ui.dispose();
    expect((doc.body as any).find((el: { id: string }) => el.id === MEMORIAL_ROOT_ID)).toBeNull();
  });

  it('dispose 后 setFact 是安全的空操作', () => {
    const { doc } = fakeDoc();
    const ui = mountMemorialUi(doc, 999_999);
    ui.dispose();
    expect(() => ui.setFact('甲。')).not.toThrow();
    expect(ui.factText).toBeNull();
  });

  it('重复挂载会替换旧节点，不会出现两块说明牌', () => {
    const { doc, body } = fakeDoc();
    const first = mountMemorialUi(doc, 999_999);
    const second = mountMemorialUi(doc, 999_999);
    const roots = (body as any).findAll((el: { id: string }) => el.id === MEMORIAL_ROOT_ID);
    expect(roots).toHaveLength(1);
    first.dispose();
    second.dispose();
  });

  it('样式表只注入一次', () => {
    const { doc, head } = fakeDoc();
    const first = mountMemorialUi(doc, 999_999);
    const second = mountMemorialUi(doc, 999_999);
    const styles = (head as any).findAll((el: { id: string }) => el.id === 'aio-memorial-style');
    expect(styles).toHaveLength(1);
    first.dispose();
    second.dispose();
  });

  it('自动淡出时长与 ARRIVAL_HOLD_MS 一致（由调用方传入，不写第二份）', () => {
    vi.useFakeTimers();
    try {
      const { doc } = fakeDoc();
      const ui = mountMemorialUi(doc, ARRIVAL_HOLD_MS);
      ui.showArrival(MEMORIAL_ARRIVAL);
      // 还没到时间：仍然可见
      vi.advanceTimersByTime(ARRIVAL_HOLD_MS - 500);
      expect(ui.arrivalVisible).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(ui.arrivalVisible).toBe(false);
      ui.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
