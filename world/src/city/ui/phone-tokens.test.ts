import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PHONE_TOKENS, phoneTokenCss, phoneTokenVars } from './phone-tokens';

/**
 * 守卫：手机样式只能通过 token 改。
 * 读源码文本而不是 import phone.ts：phone.ts 依赖 DOM，node 环境下不加载它。
 */
const source = readFileSync(new URL('./phone.ts', import.meta.url), 'utf8');
const cssBlock = /const CSS = `\$\{phoneTokenCss\(\)\}([\s\S]*?)\n`;/.exec(source)?.[1] ?? '';

describe('phone tokens', () => {
  it('CSS 规则块能被定位到', () => {
    expect(cssBlock.length).toBeGreaterThan(5000);
  });

  it('CSS 规则区零字面色值（#hex / rgb[a]( / hsl()', () => {
    const offenders = cssBlock.split('\n').filter(line => /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(line.replace(/#aio-phone/g, '')));
    expect(offenders).toEqual([]);
  });

  it('CSS 规则区不写裸 font-family / cubic-bezier', () => {
    expect(cssBlock).not.toMatch(/-apple-system|cubic-bezier\(/);
  });

  it('用到的每个 --ph-* 变量都有定义', () => {
    const defined = new Set(Object.keys(phoneTokenVars()));
    const used = new Set([...source.matchAll(/var\((--ph-[a-z0-9-]+)\)/g)].map(match => match[1]!));
    // --ph-h 是布局变量（机身高度，phone.ts 里按视口算），不是主题 token。
    const missing = [...used].filter(name => !defined.has(name) && name !== '--ph-h');
    expect(missing).toEqual([]);
    expect(used.size).toBeGreaterThan(40);
  });

  it('画布与 JS 不写字面色值（统一走 T.map / T.color）', () => {
    const js = source.replace(cssBlock, '');
    const offenders = js.split('\n').filter(line => /['"]#[0-9a-fA-F]{3,8}['"]|['"]rgba?\(/.test(line));
    expect(offenders).toEqual([]);
  });

  it('JS 定时器与 CSS 时长同源', () => {
    expect(source).not.toMatch(/setTimeout\([^)]*\}, \d{3,}\)/);
    const { motion } = PHONE_TOKENS;
    expect(motion.appOutSwap).toBeLessThan(motion.appOut);
    expect(motion.appInClear).toBeGreaterThan(motion.appIn);
    expect(motion.bootClear).toBeGreaterThan(motion.boot);
    expect(motion.unlockSwap).toBeLessThan(motion.unlock);
  });

  it('z 层级：控制中心抓取区必须高于通知横幅（交接文档 §6 坑 2）', () => {
    expect(PHONE_TOKENS.z.grab).toBeGreaterThan(PHONE_TOKENS.z.banner);
    expect(PHONE_TOKENS.z.root).toBe(30);
  });

  it('变量块挂在 #aio-phone 而非 :root，命名与 --ba-* 对齐', () => {
    const css = phoneTokenCss();
    expect(css.startsWith('#aio-phone {')).toBe(true);
    const vars = phoneTokenVars();
    for (const name of ['--ph-text', '--ph-dim', '--ph-radius-card', '--ph-font', '--ph-font-display', '--ph-z-root']) {
      expect(vars[name], name).toBeTruthy();
    }
    expect(vars['--ph-dur-app-in']).toBe('280ms');
    expect(vars['--ph-glass-2']).toBe('rgba(255,255,255,.14)');
  });
});
