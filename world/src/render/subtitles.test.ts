import { describe, expect, it } from 'vitest';
import {
  SUBTITLE_HISTORY_MAX,
  SUBTITLE_HOLD_MS,
  SUBTITLE_TEXT_MAX,
  SubtitleBar,
  clipSubtitleText,
  consecutiveSpeakerFlags,
  speakerInitial,
  subtitleDebug,
} from './subtitles';

/** 极简 DOM 桩：SubtitleBar 只用到 querySelector。 */
function fakeDoc() {
  let phoneOpen = false;
  const doc = {
    querySelector: (sel: string) => (sel.startsWith('#aio-phone') && phoneOpen ? {} : null),
  };
  return { doc: doc as unknown as Document, setPhone: (on: boolean) => { phoneOpen = on; } };
}

describe('clipSubtitleText', () => {
  it('不超过 60 字原样返回，超过则截断并加省略号', () => {
    const short = '你好'.repeat(30);
    expect(clipSubtitleText(short)).toBe(short);
    const long = '字'.repeat(SUBTITLE_TEXT_MAX + 5);
    const clipped = clipSubtitleText(long);
    expect(Array.from(clipped)).toHaveLength(SUBTITLE_TEXT_MAX + 1);
    expect(clipped.endsWith('…')).toBe(true);
  });

  it('按字符截断，不切开代理对（emoji）', () => {
    const text = '😀'.repeat(SUBTITLE_TEXT_MAX + 1);
    const clipped = clipSubtitleText(text);
    expect(clipped).toBe('😀'.repeat(SUBTITLE_TEXT_MAX) + '…');
  });
});

describe('SubtitleBar 行队列', () => {
  it('push 后 state 带上截断后的正文和说话人', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('阿 May', '你好', 0);
    expect(bar.state).toMatchObject({ visible: true, lines: ['阿 May：你好'], enabled: true, history: 1 });
    bar.push('小杰', '字'.repeat(70), 0);
    expect(bar.state.lines[1]).toBe('小杰：' + '字'.repeat(SUBTITLE_TEXT_MAX) + '…');
  });

  it('同屏最多 2 行，第 3 条进来时最旧的一行退场', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('A', 'one', 0);
    bar.push('B', 'two', 0);
    bar.push('C', 'three', 0);
    expect(bar.state.lines).toEqual(['B：two', 'C：three']);
    expect(bar.state.history).toBe(3);
  });

  it('每行 4.5 秒后到期淡出；到期前保留', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('A', 'hi', 1000);
    bar.tick(1000 + SUBTITLE_HOLD_MS - 1);
    expect(bar.state.lines).toHaveLength(1);
    bar.tick(1000 + SUBTITLE_HOLD_MS);
    expect(bar.state.lines).toHaveLength(0);
    expect(bar.state.visible).toBe(false);
  });

  it('到期只移除到期的那行，较新的行继续显示', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('A', 'old', 0);
    bar.push('B', 'new', 2000);
    bar.tick(SUBTITLE_HOLD_MS + 100);
    expect(bar.state.lines).toEqual(['B：new']);
  });

  it('历史最多保留 30 条，且保持先后顺序', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    for (let i = 0; i < SUBTITLE_HISTORY_MAX + 5; i++) bar.push('A', `第${i}句`, i);
    const hist = bar.history();
    expect(hist).toHaveLength(SUBTITLE_HISTORY_MAX);
    expect(hist[0]).toMatchObject({ name: 'A', text: '第5句', at: 5 });
    expect(hist[hist.length - 1]!.text).toBe(`第${SUBTITLE_HISTORY_MAX + 4}句`);
  });

  it('enabled=false 时不显示，但照样记历史；切回后立即恢复显示', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.enabled = false;
    bar.push('A', 'silent', 0);
    expect(bar.state).toMatchObject({ visible: false, enabled: false, history: 1 });
    expect(bar.history()).toEqual([{ name: 'A', text: 'silent', at: 0 }]);
    bar.enabled = true;
    expect(bar.state.visible).toBe(true);
  });

  it('手机打开时隐藏，关上后恢复', () => {
    const { doc, setPhone } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('A', 'hi', 0);
    setPhone(true);
    bar.tick(0);
    expect(bar.state.visible).toBe(false);
    setPhone(false);
    bar.tick(0);
    expect(bar.state.visible).toBe(true);
  });
});

describe('subtitleDebug', () => {
  it('read / push / setEnabled 都接到同一个实例', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    const dbg = subtitleDebug(bar);
    dbg.push('A', 'hi');
    expect(dbg.read()).toMatchObject({ enabled: true, history: 1 });
    dbg.setEnabled(false);
    expect(bar.enabled).toBe(false);
  });
});

describe('首字头像与连续同名去重', () => {
  it('speakerInitial 取第一个码点，空名字给 ?', () => {
    expect(speakerInitial('阿 May')).toBe('阿');
    expect(speakerInitial(' 小杰')).toBe('小');
    expect(speakerInitial('')).toBe('?');
    expect(speakerInitial('😀仔')).toBe('😀');
  });

  it('consecutiveSpeakerFlags：首行 false，紧挨着同名才 true', () => {
    expect(consecutiveSpeakerFlags([])).toEqual([]);
    expect(consecutiveSpeakerFlags(['A'])).toEqual([false]);
    expect(consecutiveSpeakerFlags(['A', 'A', 'B', 'B', 'A'])).toEqual([false, true, false, true, false]);
  });

  it('同一人连说两句：第二行 dup=true（不显示头像和名字）', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('阿 May', '一', 0);
    expect(bar.state.dups).toEqual([false]);
    bar.push('阿 May', '二', 0);
    expect(bar.state.dups).toEqual([false, true]);
  });

  it('换人说话后 dup 归零（第二行重新显示头像和名字）', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('阿 May', '一', 0);
    bar.push('阿 May', '二', 0);
    bar.push('小杰', '三', 0);
    // 队列 [阿 May, 小杰]：阿 May 已是队列首行，不再继承
    expect(bar.state.lines).toEqual(['阿 May：二', '小杰：三']);
    expect(bar.state.dups).toEqual([false, false]);
  });

  it('上一行过期后，剩下那行重新显示自己的头像与名字', () => {
    const { doc } = fakeDoc();
    const bar = new SubtitleBar(doc);
    bar.push('阿 May', '一', 0);
    bar.push('阿 May', '二', 1000);
    expect(bar.state.dups).toEqual([false, true]);
    bar.tick(SUBTITLE_HOLD_MS + 30); // 第一行到期，第二行还在
    expect(bar.state.lines).toEqual(['阿 May：二']);
    expect(bar.state.dups).toEqual([false]);
  });
});
