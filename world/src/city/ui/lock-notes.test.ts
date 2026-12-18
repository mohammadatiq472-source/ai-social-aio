import { describe, expect, it } from 'vitest';
import { groupNotes, LockNotes, type LockNote } from './lock-notes';

const note = (id: string, app: string, at: number, mark = app[0] ?? '?'): LockNote => ({
  id, app, mark, title: `${app} ${id}`, text: `正文 ${id}`, at,
});

const SAMPLE: LockNote[] = [
  note('a1', 'AIO', 100),
  note('p1', '深业', 300),
  note('a2', 'AIO', 500),
  note('a3', 'AIO', 200),
  note('p2', '深业', 150),
];

describe('groupNotes（分组与排序）', () => {
  it('按 app 分组，组内按 at 降序', () => {
    const groups = groupNotes(SAMPLE);
    const aio = groups.find((g) => g.app === 'AIO');
    expect(aio?.notes.map((n) => n.id)).toEqual(['a2', 'a3', 'a1']);
    const prop = groups.find((g) => g.app === '深业');
    expect(prop?.notes.map((n) => n.id)).toEqual(['p1', 'p2']);
  });

  it('组间按各组最新一条的 at 降序：AIO(500) 在 深业(300) 前面', () => {
    const groups = groupNotes(SAMPLE);
    expect(groups.map((g) => g.app)).toEqual(['AIO', '深业']);
  });

  it('组间排序看的是最新一条，不是组大小：旧的大组不会压过新的小组', () => {
    const groups = groupNotes([
      note('x1', 'OLD', 10), note('x2', 'OLD', 20), note('x3', 'OLD', 30),
      note('y1', 'NEW', 999),
    ]);
    expect(groups.map((g) => g.app)).toEqual(['NEW', 'OLD']);
  });

  it('空列表返回空数组，且不修改入参', () => {
    expect(groupNotes([])).toEqual([]);
    const input = [...SAMPLE];
    groupNotes(input);
    expect(input).toEqual(SAMPLE);
  });
});

describe('LockNotes 状态（未挂载，纯逻辑）', () => {
  it('set 之后 state 反映分组与总数', () => {
    const ln = new LockNotes();
    ln.set(SAMPLE);
    expect(ln.state.total).toBe(5);
    expect(ln.state.groups).toEqual([
      { app: 'AIO', count: 3, expanded: false },
      { app: '深业', count: 2, expanded: false },
    ]);
  });

  it('clear(id) 只删那一条，并且不存在的 id 不报错', () => {
    const ln = new LockNotes();
    ln.set(SAMPLE);
    ln.clear('a2');
    expect(ln.state.total).toBe(4);
    expect(ln.state.groups.find((g) => g.app === 'AIO')?.count).toBe(2);
    ln.clear('no-such-id');
    expect(ln.state.total).toBe(4);
  });

  it('清空某个 App 的全部通知后，该组消失', () => {
    const ln = new LockNotes();
    ln.set(SAMPLE);
    ln.clear('p1');
    ln.clear('p2');
    expect(ln.state.groups.map((g) => g.app)).toEqual(['AIO']);
  });

  it('set 不会修改调用方传进来的对象', () => {
    const ln = new LockNotes();
    const input = [note('z', 'AIO', 1)];
    ln.set(input);
    ln.clear('z');
    expect(input.length).toBe(1);
  });

  it('dispose 之后仍可安全调用 set / clear / state', () => {
    const ln = new LockNotes();
    ln.set(SAMPLE);
    ln.dispose();
    expect(() => ln.clear('a1')).not.toThrow();
    expect(() => ln.set([])).not.toThrow();
    expect(ln.state.total).toBe(0);
  });
});
