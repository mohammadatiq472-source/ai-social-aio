/**
 * HUD 主题与动效规则（2026-11-25）：雷达 / 全屏地图 / 设置 / 提示条 / 城市导航 / 手机 共用一套。
 *
 * 取向（用户拍板 A）：Apple 地图口径的**浅米色**为主，跟着游戏时段**自动切深色**——
 * day → light；dusk / night / storm → dark。两套是同一组变量的两组取值，不是两种风格：
 * 强调色（系统蓝）、航点红、地标橙、路线蓝在两套里都一样，只换表面与文字。
 *
 * 为什么挂在 `:root[data-hud-theme]` 而不是各模块自己判断：模块之间互不 import，
 * 改一处属性所有 HUD 一起换；CSS 变量自带过渡（各模块对 background/color 写 transition）。
 *
 * 画布（雷达/地图）读不到 CSS 变量，用 `hudColors(theme)` 拿同源的 JS 值；底图换主题时重烘一次。
 *
 * 动效规则（唯一定义处）：
 * - 时长只有三档：fast 160ms（提示、悬停、按下）/ mid 280ms（面板、卡片、雷达显隐）/
 *   slow 480ms（手机升降、全屏地图进出）；
 * - 缓动只有三条：进场 out = cubic-bezier(.2,.9,.25,1)（快起慢停）、
 *   退场 in = cubic-bezier(.4,0,.8,.6)（慢起快走）、
 *   尺寸 std = cubic-bezier(.4,0,.2,1)（高度/展开类：快出曲线用在高度上会像「跳」）；
 * - 每个进场都要有对称的退场（不许 display/visibility 硬切）。
 */

export type HudTheme = 'light' | 'dark';

export interface HudPalette {
  /** 地图纸面 / 大面积底色 */
  paper: string;
  /** 浮层面板（毛玻璃） */
  surface: string;
  /** 实心面板（菜单卡片） */
  surfaceSolid: string;
  /** 控件底（按钮/输入框/分段未选中） */
  control: string;
  controlHover: string;
  edge: string;
  ink: string;
  dim: string;
  /** 键帽（kbd）底与字 */
  keycap: string;
  keycapInk: string;
  shadow: string;
  scrim: string;
  accent: string;
  accentInk: string;
  accentSoft: string;
  waypoint: string;
  landmark: string;
  route: string;
  player: string;
  /** 画布描边（让点/线从底图上浮起来） */
  halo: string;
  // 底图（雷达/全屏地图/手机地图共用一套）
  water: string;
  building: string;
  buildingTall: string;
  roadCasing: string;
  road: string;
}

const SHARED = {
  accent: '#0a84ff',
  accentInk: '#ffffff',
  waypoint: '#ff453a',
  landmark: '#ff9f0a',
  route: '#0a84ff',
  player: '#0a84ff',
} as const;

export const HUD_PALETTES: Readonly<Record<HudTheme, HudPalette>> = {
  light: {
    ...SHARED,
    paper: '#f2efe6',
    surface: 'rgba(255,255,255,.9)',
    surfaceSolid: 'rgba(255,255,255,.96)',
    control: '#eef1f5',
    controlHover: '#e3e8ee',
    edge: 'rgba(0,0,0,.08)',
    ink: '#1c1c1e',
    dim: '#6b6b70',
    keycap: '#1c1c1e',
    keycapInk: '#ffffff',
    shadow: '0 10px 30px rgba(0,0,0,.16)',
    scrim: 'rgba(242,239,230,.5)',
    accentSoft: 'rgba(10,132,255,.14)',
    halo: 'rgba(255,255,255,.95)',
    water: '#a9d4e6',
    building: '#e6e1d4',
    buildingTall: '#d9d2c2',
    roadCasing: '#d8d2c3',
    road: '#ffffff',
  },
  dark: {
    ...SHARED,
    accent: '#409cff',
    route: '#409cff',
    player: '#409cff',
    paper: '#1b1f24',
    surface: 'rgba(28,28,30,.86)',
    surfaceSolid: 'rgba(28,28,30,.96)',
    control: 'rgba(255,255,255,.08)',
    controlHover: 'rgba(255,255,255,.14)',
    edge: 'rgba(255,255,255,.12)',
    ink: '#f2f2f7',
    dim: '#a1a1a8',
    keycap: '#f2f2f7',
    keycapInk: '#1c1c1e',
    shadow: '0 10px 30px rgba(0,0,0,.45)',
    scrim: 'rgba(0,0,0,.45)',
    accentSoft: 'rgba(64,156,255,.2)',
    halo: 'rgba(14,16,20,.92)',
    water: '#1d3a4c',
    building: '#2a2f36',
    buildingTall: '#333a42',
    roadCasing: '#20252b',
    road: '#4a525c',
  },
};

export const HUD_MOTION = {
  fast: 160,
  mid: 280,
  slow: 480,
  easeOut: 'cubic-bezier(.2,.9,.25,1)',
  easeIn: 'cubic-bezier(.4,0,.8,.6)',
  easeStd: 'cubic-bezier(.4,0,.2,1)',
} as const;

/** 光照预设 → HUD 主题。未知预设按白天处理（宁可亮着能读，也不要黑底黑字）。 */
export function themeForLighting(key: string | null | undefined): HudTheme {
  return key === 'dusk' || key === 'night' || key === 'storm' ? 'dark' : 'light';
}

export function hudColors(theme: HudTheme): HudPalette {
  return HUD_PALETTES[theme];
}

function kebab(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

/** 生成 `:root[data-hud-theme=…] { --hud-*: … }` 两块 + 动效变量。 */
export function hudThemeCss(): string {
  const block = (theme: HudTheme): string => {
    const lines = Object.entries(HUD_PALETTES[theme]).map(([k, v]) => `  --hud-${kebab(k)}: ${v};`);
    return `:root[data-hud-theme='${theme}'] {\n  color-scheme: ${theme};\n${lines.join('\n')}\n}`;
  };
  const motion = `:root {\n  --hud-dur-fast: ${HUD_MOTION.fast}ms;\n  --hud-dur-mid: ${HUD_MOTION.mid}ms;\n  --hud-dur-slow: ${HUD_MOTION.slow}ms;\n  --hud-ease-out: ${HUD_MOTION.easeOut};\n  --hud-ease-in: ${HUD_MOTION.easeIn};\n  --hud-ease-std: ${HUD_MOTION.easeStd};\n}\n@media (prefers-reduced-motion: reduce) {\n  :root { --hud-dur-fast: 0ms; --hud-dur-mid: 0ms; --hud-dur-slow: 0ms; }\n}`;
  // 没设属性时（页面刚加载、模块还没挂）按浅色，保证首帧有值。
  const fallback = `:root:not([data-hud-theme]) {\n${Object.entries(HUD_PALETTES.light).map(([k, v]) => `  --hud-${kebab(k)}: ${v};`).join('\n')}\n}`;
  return [fallback, block('light'), block('dark'), motion].join('\n');
}

const STYLE_ID = 'aio-hud-theme';
type Listener = (theme: HudTheme) => void;

/**
 * 主题控制器（单例挂在 window.__hudTheme）：main.ts 每帧喂光照状态，变了才写属性、通知订阅者。
 * 过渡期间看 target（切到夜里时 HUD 和天空一起变暗，而不是等 0.8s 过渡完才跳）。
 */
export class HudThemeController {
  private current: HudTheme | null = null;
  private forced: HudTheme | null = null;
  private readonly listeners = new Set<Listener>();
  private style: HTMLStyleElement | null = null;

  constructor(private readonly doc: Document = document) {}

  mount(): void {
    if (this.style || this.doc.getElementById(STYLE_ID)) return;
    const style = this.doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = hudThemeCss();
    this.doc.head.prepend(style);
    this.style = style;
  }

  get theme(): HudTheme { return this.current ?? 'light'; }

  /** 调试/验收：强制主题（null = 跟随光照）。 */
  force(theme: HudTheme | null): void {
    this.forced = theme;
    if (theme) this.apply(theme);
  }

  /** 每帧调；只在变化时写 DOM。 */
  sync(lighting: { current: string; target: string | null }): void {
    if (this.forced) return;
    this.apply(themeForLighting(lighting.target ?? lighting.current));
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.style?.remove();
    this.style = null;
    this.listeners.clear();
    delete this.doc.documentElement.dataset['hudTheme'];
  }

  private apply(theme: HudTheme): void {
    if (theme === this.current) return;
    this.current = theme;
    this.doc.documentElement.dataset['hudTheme'] = theme;
    for (const listener of this.listeners) listener(theme);
  }
}

/** 各 HUD 模块取全局控制器（main.ts 挂载）；没有时（单测/独立页面）返回 null，按浅色画。 */
export function hudThemeController(): HudThemeController | null {
  return typeof window === 'undefined' ? null
    : (window as unknown as { __hudTheme?: HudThemeController }).__hudTheme ?? null;
}

export function currentHudTheme(): HudTheme {
  return hudThemeController()?.theme ?? 'light';
}
