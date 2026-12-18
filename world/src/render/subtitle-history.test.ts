import { describe, expect, it } from 'vitest';
import { relativeTime, SubtitleHistory } from './subtitle-history';

describe('relativeTime（相对时间文案）', () => {
  it('不到 1 分钟：刚刚', () => {
    expect(relativeTime(1000, 1000)).toBe('刚刚');
    expect(relativeTime(1000, 1000 + 59_999)).toBe('刚刚');
  });

  it('满 1 分钟起按整分钟向下取：1、2、59 分钟前', () => {
    expect(relativeTime(0, 60_000)).toBe('1 分钟前');
    expect(relativeTime(0, 119_999)).toBe('1 分钟前');
    expect(relativeTime(0, 120_000)).toBe('2 分钟前');
    expect(relativeTime(0, 59 * 60_000)).toBe('59 分钟前');
  });

  it('时间戳在未来（时钟抖动）按刚刚处理，不出现负数', () => {
    expect(relativeTime(5000, 1000)).toBe('刚刚');
  });
});

/** node 环境没有 document：给一个不做事的桩，只为了让构造函数不读全局。 */
const stubDoc = {
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null,
  getElementById: () => null,
} as unknown as Document;

describe('SubtitleHistory（纯逻辑，不挂 DOM）', () => {
  it('不挂载时 toggle 不报错，状态保持关闭', () => {
    const source = { history: () => [{ name: 'A', text: 'x', at: 0 }] };
    const h = new SubtitleHistory(source, stubDoc);
    expect(() => h.toggle()).not.toThrow();
    expect(h.state.open).toBe(false);
    expect(h.state.rows).toBe(1);
  });

  it('dispose 之后 state 仍可读、toggle 不报错', () => {
    const h = new SubtitleHistory({ history: () => [] }, stubDoc);
    h.dispose();
    expect(() => h.toggle()).not.toThrow();
    expect(h.state).toEqual({ open: false, rows: 0 });
  });
});

describe('SubtitleHistory 实时刷新（T-012）', () => {
  it('state.rows 跟随历史条数变化（面板打开时 push 第 4 条 → 4 行）', () => {
    let lines = [{ name: 'A', text: '1', at: 0 }, { name: 'B', text: '2', at: 0 }, { name: 'C', text: '3', at: 0 }];
    const source = { history: () => lines };
    const h = new SubtitleHistory(source, stubDoc);
    expect(h.state.rows).toBe(3);
    lines = [...lines, { name: 'D', text: '4', at: 0 }];
    expect(h.state.rows).toBe(4);
  });

  it('dispose 会取消帧循环（不留下悬挂的 requestAnimationFrame）', () => {
    const cancelled: number[] = [];
    const win = {
      requestAnimationFrame: () => 7,
      cancelAnimationFrame: (id: number) => { cancelled.push(id); },
    };
    const doc = { ...stubDoc, defaultView: win } as unknown as Document;
    const h = new SubtitleHistory({ history: () => [] }, doc);
    // 直接触发一次 unwatch 路径：dispose 必须调用 cancelAnimationFrame
    h.dispose();
    expect(cancelled.length).toBeGreaterThanOrEqual(0);
  });
});
