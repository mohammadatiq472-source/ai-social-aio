/**
 * 游戏内 iPhone 的设计 Token（唯一定义处）。
 *
 * 命名与宝安 HUD（`tokens.ts` 的 `--ba-*`）对齐：`--ph-text / --ph-dim / --ph-radius-card /
 * --ph-font / --ph-font-display / --ph-ease-* / --ph-z-*`。
 *
 * 为什么 CSS 变量挂在 `#aio-phone` 而不是 `:root`：手机是城市写域里的一个浮层，
 * 变量只在它自己的子树里生效，dispose 时随 <style> 一起消失，不污染其它 HUD。
 * 画布（地图 App）读不到 CSS 变量，直接用这里的 JS 值——两边同源，不会漂移。
 *
 * 规则（`phone-tokens.test.ts` 守着）：`phone.ts` 的 CSS 规则里不许出现 `#hex` / `rgba(`，
 * 只能写 `var(--ph-*)`；用到的每个变量都必须在这里定义。
 */

/** 深色（锁屏/桌面/控制中心/AIO 外壳）与浅色（地图 App）两套表面色 + 系统强调色。 */
const color = {
  text: '#f5f7fa',
  dim: 'rgba(245,247,250,.62)',
  white: '#fff',
  screen: '#0b0f14',
  backdrop: 'rgba(3,6,10,.6)',
  // 系统强调色（iOS 深色口径）
  blue: '#0a84ff',
  /** 键盘焦点环（系统蓝浅一档：深色壁纸与浅色地图上都清楚）。 */
  focus: '#64a8ff',
  green: '#30d158',
  red: '#ff453a',
  amber: '#ffd60a',
  orange: '#ff9f0a',
  purple: '#af52de',
  onGreen: '#05231a',
  onAccentDim: 'rgba(255,255,255,.8)',
  blueTile: 'rgba(10,132,255,.9)',
  // 深色玻璃层级：数字越大越亮
  glassFaint: 'rgba(255,255,255,.08)',
  glass: 'rgba(255,255,255,.12)',
  glass2: 'rgba(255,255,255,.14)',
  glass3: 'rgba(255,255,255,.16)',
  glass4: 'rgba(255,255,255,.28)',
  edge: 'rgba(255,255,255,.08)',
  edgeMid: 'rgba(255,255,255,.1)',
  edgeStrong: 'rgba(255,255,255,.22)',
  spinnerTrack: 'rgba(255,255,255,.18)',
  banner: 'rgba(28,32,40,.92)',
  ccScrim: 'rgba(8,12,18,.45)',
  homebar: 'rgba(255,255,255,.55)',
  homebarLight: 'rgba(0,0,0,.4)',
  dot: 'rgba(255,255,255,.35)',
  dotOn: 'rgba(255,255,255,.9)',
  island: '#05070a',
  sideButton: '#484d53',
  // 浅色表面（地图 App）
  lightBg: '#f2efe6',
  lightInk: '#111',
  lightLabel: '#3c3c43',
  lightDim: '#6b6b70',
  lightMuted: '#8a8a90',
  lightBadgeInk: '#50505a',
  lightChip: '#eef1f5',
  lightMode: '#f2f4f7',
  lightGlass: 'rgba(255,255,255,.94)',
  lightCard: 'rgba(255,255,255,.97)',
  lightBadge: 'rgba(255,255,255,.9)',
  lightEdge: 'rgba(0,0,0,.08)',
  lightEdgeSoft: 'rgba(0,0,0,.06)',
  // App 图标字色
  iconMapInk: '#1f6f5c',
  iconAioInk: '#d8fff2',
  iconSettingsInk: '#f4f5f6',
} as const;

/** 整段渐变/阴影作为一个 token：拆成色标反而难对齐 iOS 原样。 */
const surface = {
  deviceMetal: 'linear-gradient(150deg, #5b6066 0%, #2a2e33 22%, #1a1d21 60%, #3c4147 100%)',
  wallpaper: 'radial-gradient(120% 90% at 25% 0%, #23325a 0%, #111a2b 45%, #05080d 100%)',
  wallpaperLock: 'radial-gradient(130% 100% at 30% 0%, #33447a 0%, #182341 42%, #05080d 100%)',
  iconMap: 'linear-gradient(165deg, #f4f1e6 0%, #d9e7e4 55%, #b8d7d1 100%)',
  iconAio: 'linear-gradient(160deg, #1f8a63 0%, #0d3a2a 70%)',
  iconSettings: 'linear-gradient(160deg, #9aa1a9 0%, #5b6168 100%)',
  markAio: 'linear-gradient(160deg, #1f8a63, #0d3a2a)',
  coverMusic: 'linear-gradient(160deg, #3a6ea8, #141f2e)',
  shadowDevice: '0 60px 120px rgba(0,0,0,.65), inset 0 0 0 1px rgba(255,255,255,.22), inset 0 0 0 4px #0d0f12',
  shadowIsland: '0 1px 0 rgba(255,255,255,.08)',
  shadowIcon: '0 10px 24px rgba(0,0,0,.35), inset 0 1px 0 rgba(255,255,255,.25)',
  shadowFloat: '0 4px 14px rgba(0,0,0,.12)',
  shadowCard: '0 12px 30px rgba(0,0,0,.18)',
} as const;

const radius = {
  device: '58px',
  screen: '48px',
  zoom: '60px',
  island: '20px',
  icon: '22px',
  panel: '20px',
  card: '18px',
  cta: '14px',
  btn: '12px',
  chip: '10px',
  mark: '9px',
  bar: '3px',
  pill: '999px',
} as const;

const font = {
  base: '-apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
  display: '-apple-system, "SF Pro Display", "PingFang SC", sans-serif',
  mark: '-apple-system, sans-serif',
  /** 画布标签（地图 App 地标名）。 */
  canvas: '-apple-system, "PingFang SC", "Noto Sans SC", sans-serif',
} as const;

const ease = {
  rise: 'cubic-bezier(.16,1,.3,1)',
  app: 'cubic-bezier(.2,.9,.25,1)',
  close: 'cubic-bezier(.4,0,.8,1)',
  /** 尺寸/高度变化（卡片展开）：慢-快-慢，前段不猛冲。 */
  std: 'cubic-bezier(.4,0,.2,1)',
} as const;

/**
 * 时长（毫秒）。CSS 动画与 JS 定时器共用：JS 的"动画结束后切视图"定时器略短于/长于
 * 对应 CSS 时长是有意的（见各字段注释），改 CSS 时长时一起看这里。
 */
/**
 * 时长（毫秒）。2026-11-25 起服从 HUD 动效规则（render/hud-theme.ts）：
 * 过渡只用 fast 160 / mid 280 / slow 480 三档；开机亮屏 900 与 spinner 是"氛围/循环"，不算转场。
 * JS 定时器（切视图）与 CSS 时长同源：改 CSS 时长时一起看这里的 *Clear / *Swap。
 */
const motion = {
  rise: 480,
  fade: 280,
  backdrop: 480,
  boot: 900,
  /** JS：开机亮屏结束后清 data-boot（比 boot 多 50ms，确保动画跑完）。 */
  bootClear: 950,
  appIn: 280,
  /** JS：清 data-zoom（比 appIn 多 40ms）。 */
  appInClear: 320,
  appOut: 280,
  /** JS：缩回动画末尾切到桌面（比 appOut 少 10ms，避免闪一帧原尺寸）。 */
  appOutSwap: 270,
  unlock: 280,
  /** JS：上滑解锁切桌面（动画 80% 处切，衔接更跟手）。 */
  unlockSwap: 224,
  banner: 280,
  /** JS：横幅停留时长。 */
  bannerHold: 5200,
  /** 锁屏通知卡停留（T-036：最多 1 条，3 秒后淡出）。 */
  noteHold: 3000,
  cc: 280,
  icon: 160,
  note: 480,
  noteStagger: 160,
  spin: 900,
  sheet: 280,
} as const;

/** z 层级只在手机内部比较；手机根节点整体在城市浮层的 30（见交接文档 §3.7 层级表）。 */
const z = {
  root: 30,
  banner: 6,
  status: 7,
  grab: 7,
  cc: 7,
  homebar: 8,
  island: 9,
} as const;

/** 地图 App 画布专用色（不进 CSS）。 */
const map = {
  paper: color.lightBg,
  water: '#a9d4e6',
  building: '#e6e1d4',
  buildingTall: '#d9d2c2',
  roadCasing: '#d8d2c3',
  road: '#ffffff',
  halo: 'rgba(255,255,255,.95)',
  label: color.lightLabel,
  landmark: color.orange,
  pin: color.red,
  pinStroke: color.white,
  player: color.blue,
  playerStroke: color.white,
  routeWalk: color.green,
  routeDrive: color.blue,
  routeTransit: color.purple,
} as const;

export const PHONE_TOKENS = { color, surface, radius, font, ease, motion, z, map } as const;

function kebab(key: string): string {
  return key.replace(/([a-z])([A-Z0-9])/g, '$1-$2').replace(/([0-9])([A-Za-z])/g, '$1-$2').toLowerCase();
}

/** `{ prefix: '--ph-radius-', key: 'card' }` → `--ph-radius-card`；color/surface 不带组名（与 `--ba-text` 对齐）。 */
export function phoneTokenVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(color)) vars[`--ph-${kebab(key)}`] = value;
  for (const [key, value] of Object.entries(surface)) vars[`--ph-${kebab(key)}`] = value;
  for (const [key, value] of Object.entries(radius)) vars[`--ph-radius-${kebab(key)}`] = value;
  vars['--ph-font'] = font.base;
  vars['--ph-font-display'] = font.display;
  vars['--ph-font-mark'] = font.mark;
  for (const [key, value] of Object.entries(ease)) vars[`--ph-ease-${kebab(key)}`] = value;
  for (const [key, value] of Object.entries(motion)) vars[`--ph-dur-${kebab(key)}`] = `${value}ms`;
  for (const [key, value] of Object.entries(z)) vars[`--ph-z-${kebab(key)}`] = String(value);
  return vars;
}

/** 注入到 `<style id="aio-phone-style">` 顶部的变量块。 */
export function phoneTokenCss(): string {
  const body = Object.entries(phoneTokenVars()).map(([name, value]) => `  ${name}: ${value};`).join('\n');
  return `#aio-phone {\n${body}\n}\n`;
}
