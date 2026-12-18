import { describe, expect, it } from 'vitest';
import { PromptBar } from './prompt';

/** 极简 DOM 桩：PromptBar 只用到 createElement/append/getElementById/querySelector/hasAttribute。 */
function fakeDoc() {
  const byId = new Map<string, FakeEl>();
  class FakeEl {
    id = '';
    textContent = '';
    dataset: Record<string, string> = {};
    attrs: Record<string, string> = {};
    children: FakeEl[] = [];
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    hasAttribute(k: string) { return k in this.attrs; }
    append(...nodes: FakeEl[]) { for (const n of nodes) { this.children.push(n); if (n.id) byId.set(n.id, n); } }
    remove() { byId.delete(this.id); }
  }
  const body = new FakeEl();
  const head = new FakeEl();
  let phoneOpen = false;
  const doc = {
    body, head,
    createElement: () => new FakeEl(),
    createTextNode: () => new FakeEl(),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => (sel.startsWith('#aio-phone') && phoneOpen ? {} : null),
  };
  return { doc: doc as unknown as Document, body, setPhone: (on: boolean) => { phoneOpen = on; } };
}

describe('PromptBar', () => {
  it('只显示优先级最高的一条，清掉后回落到下一条', () => {
    const { doc } = fakeDoc();
    const bar = new PromptBar(doc);
    bar.mount();
    bar.set('agent', { key: '左键', text: '看看 阿 May', priority: 10 });
    bar.set('seat', { key: 'E', text: '坐下', priority: 20 });
    expect(bar.state).toMatchObject({ visible: true, source: 'seat', key: 'E', text: '坐下' });
    bar.set('seat', null);
    expect(bar.state).toMatchObject({ visible: true, source: 'agent', text: '看看 阿 May' });
    bar.set('agent', null);
    expect(bar.state.visible).toBe(false);
  });

  it('同优先级按写入先后；没有按键时 key 为 null', () => {
    const { doc } = fakeDoc();
    const bar = new PromptBar(doc);
    bar.mount();
    bar.set('a', { text: '走进 大楼', priority: 5 });
    bar.set('b', { key: 'E', text: '坐下', priority: 5 });
    expect(bar.state).toMatchObject({ source: 'a', key: null });
  });

  it('手机打开或 body[data-hud-modal] 时隐藏，关掉后恢复', () => {
    const { doc, body, setPhone } = fakeDoc();
    const bar = new PromptBar(doc);
    bar.mount();
    bar.set('seat', { key: 'E', text: '坐下' });
    setPhone(true);
    bar.tick();
    expect(bar.state.visible).toBe(false);
    setPhone(false);
    bar.tick();
    expect(bar.state.visible).toBe(true);
    (body as unknown as { setAttribute(k: string, v: string): void }).setAttribute('data-hud-modal', 'map');
    bar.tick();
    expect(bar.state.visible).toBe(false);
  });

  it('enabled=false 时不显示，但来源保留，切回立即生效', () => {
    const { doc } = fakeDoc();
    const bar = new PromptBar(doc);
    bar.mount();
    bar.set('seat', { key: 'E', text: '坐下' });
    bar.enabled = false;
    expect(bar.state).toMatchObject({ visible: false, enabled: false, sources: ['seat'] });
    bar.enabled = true;
    expect(bar.state.visible).toBe(true);
  });
});
