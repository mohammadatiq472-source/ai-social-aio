import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HUD_MOTION, HUD_PALETTES, HudThemeController, hudThemeCss, themeForLighting } from './hud-theme';

describe('HUD 主题', () => {
  it('白天浅色，黄昏/夜/暴雨深色，未知按浅色', () => {
    expect(themeForLighting('day')).toBe('light');
    expect(themeForLighting('dusk')).toBe('dark');
    expect(themeForLighting('night')).toBe('dark');
    expect(themeForLighting('storm')).toBe('dark');
    expect(themeForLighting('???')).toBe('light');
    expect(themeForLighting(null)).toBe('light');
  });

  it('两套主题字段完全一致（换主题不会漏变量）', () => {
    expect(Object.keys(HUD_PALETTES.dark).sort()).toEqual(Object.keys(HUD_PALETTES.light).sort());
  });

  it('航点/地标两套同色（同一个东西在白天黑夜不换颜色）', () => {
    expect(HUD_PALETTES.dark.waypoint).toBe(HUD_PALETTES.light.waypoint);
    expect(HUD_PALETTES.dark.landmark).toBe(HUD_PALETTES.light.landmark);
  });

  it('动效只有三档时长、两条缓动；reduced-motion 归零', () => {
    expect([HUD_MOTION.fast, HUD_MOTION.mid, HUD_MOTION.slow]).toEqual([160, 280, 480]);
    const css = hudThemeCss();
    expect(css).toContain('--hud-dur-mid: 280ms');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*--hud-dur-slow: 0ms/);
  });

  it('控制器：过渡中看 target、只在变化时通知、force 优先', () => {
    const dataset: Record<string, string> = {};
    const doc = { documentElement: { dataset }, getElementById: () => null, head: { prepend() {} }, createElement: () => ({}) };
    const ctl = new HudThemeController(doc as unknown as Document);
    const seen: string[] = [];
    ctl.subscribe(theme => seen.push(theme));
    ctl.sync({ current: 'day', target: null });
    ctl.sync({ current: 'day', target: null });
    ctl.sync({ current: 'day', target: 'night' });
    expect(seen).toEqual(['light', 'dark']);
    expect(dataset['hudTheme']).toBe('dark');
    ctl.force('light');
    ctl.sync({ current: 'night', target: null });
    expect(dataset['hudTheme']).toBe('light');
    ctl.force(null);
    ctl.sync({ current: 'night', target: null });
    expect(dataset['hudTheme']).toBe('dark');
  });

  it('HUD 模块的 CSS 不再写死旧深色面板色（统一走 --hud-*）', () => {
    for (const file of ['../city/ui/nav.ts', './prompt.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      const css = /const CSS = `([\s\S]*?)`;/.exec(source)?.[1] ?? '';
      expect(css.length, file).toBeGreaterThan(500);
      expect(css, file).not.toMatch(/rgba\(8,\s*19,\s*29|#08131d|#5ef2d6|#eef6f7/);
    }
  });
});
