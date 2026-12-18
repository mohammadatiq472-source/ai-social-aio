/**
 * 游戏内 iPhone（v3.6，2026-11-24）：电脑里"打开一部手机"，不是真移动端。
 *
 * 交互链路（用户口径）：按 V → 手机升起 + 锁屏 → 轻点/上滑解锁 → 桌面只有两个 App
 * （地图、AIO）→ 点图标从图标位置放大打开；返回/上滑回桌面；Esc 逐级退出。
 *
 * AIO App = **同源 iframe 嵌真客户端**（world dev 的 `/aio/*` 反代到聊天后端）：
 * - 登录 cookie（SameSite=Lax）两边共享：在聊天那边登录过，手机里直接就是登录态；
 * - 消息实时同步靠客户端自己的 WebSocket（/ws 同源反代），所以手机里能收发、外面也能收发；
 * - 后端没起时 fetch 探测失败 → 显示"服务未启动"回退卡，不影响城市本身。
 *
 * 边界：桌面档才挂；宝安（已有 CityHud）不挂；移动端不挂；打开手机时拦截游戏按键。
 */
import type { NavMapData } from './nav';
import { PHONE_TOKENS, phoneTokenCss } from './phone-tokens';
import { currentHudTheme, hudColors, hudThemeController, type HudTheme } from '../../render/hud-theme';
import { drawPin, drawPlayerArrow, mapImage, strokeRoute } from './map-render';
import { emitHud } from '../../render/onboarding';
import { LockNotes, type LockNote } from './lock-notes';
import { loadCollected } from '../../interact/collect';
import { HUD_TEXT_CSS, SETTINGS_SCHEMA, defaultSettings, groupedSchema, loadSettings, safeStorage, saveSettings,
  type HudSettings, type SettingKey, type SettingsStorage } from './settings';
import { RoadGraph, type RouteResult } from './route';
import { DeliveryAppModel } from './delivery-app';

export interface PhoneHost {
  player(): { x: number; z: number; yaw: number };
  /**
   * 掏手机接缝（计划见 docs/archive/计划-掏手机动画.md）：打开前调用，返回"屏幕 UI 该出现的时刻"。
   * 现在没有实现 = 立即弹 2D 手机；以后接上角色"从口袋掏出 → 抬到面前"的动作与镜头推近，
   * 在动作到达"手机在面前"那一帧 resolve，2D 屏幕再淡入。收起时对称调用 stow。
   */
  draw?(): Promise<void>;
  stow?(): void;
  /** 设置变化时回调（交互提示开关、导航线开关、字号）。 */
  applySettings?(settings: HudSettings): void;
  /** 控制中心「夜景」：读/切游戏时段。 */
  isNight?(): boolean;
  setNight?(on: boolean): void;
  waypoint(): { x: number; z: number; label: string } | null;
  setWaypoint(x: number, z: number, label?: string): void;
  clearWaypoint(): void;
}

export interface DeliveryActions {
  /** 手机「外卖」页「接单」：返回是否真的接单（没有可用订单 / 已有进行中的单返回 false）。 */
  accept(): boolean;
  /** 弃单：只在未取餐时允许。 */
  abandon(): boolean;
}

export interface LifeCardController {
  /** 顶栏一行：第 N 周 · 第 D 天 HH:00（由 mainline 计算，手机不读主线的时钟）。 */
  header(): string;
  /** 华强北卡：结果只改钱和心情；null = 钱不够（进货 ¥200）。 */
  choose(choice: 'stock' | 'haggle'): { money: number; mood: number; income: number } | null;
}

export type PhoneView = 'locked' | 'home' | 'map' | 'aio' | 'settings' | 'delivery';

export interface PhoneState {
  open: boolean;
  view: PhoneView;
  apps: string[];
  waypoint: { x: number; z: number; label: string } | null;
  route: { length: number; points: number } | null;
  map: { roads: number; landmarks: number } | null;
  scale: number;
  aio: { src: string | null; state: 'idle' | 'loading' | 'ready' | 'fallback' };
  /** 控制中心是否拉下。 */
  controlCenter: boolean;
  /** 地图底部卡片是否展开（出行方式 + 开始）。 */
  sheet: boolean;
  routeMode: 'walk' | 'drive' | 'transit';
  /** HUD 设置（手机「设置」App；localStorage aio.hud.v1）。 */
  settings: HudSettings;
  /** 勿扰（控制中心）：开着时不弹横幅。 */
  dnd: boolean;
  /** 地图搜索框内容与匹配条数。 */
  search: { query: string; results: number };
  /** 地图画布累计重画次数（静止时不应增长；P0-2 的验收口径）。 */
  mapDraw: { draws: number; labels?: number };
}

const PHONE_STYLE_ID = 'aio-phone-style';
const GAME_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'KeyC', 'KeyE', 'KeyG', 'KeyP', 'KeyF', 'KeyH', 'KeyM', 'KeyV', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
]);


const T = PHONE_TOKENS;

/*
 * 规则区只许写 var(--ph-*)，不许写字面色值（phone-tokens.test.ts 守着）。
 * 尺寸（402×836、92px 图标等）是 iPhone 外形本身，不是主题，留在规则里。
 */
const CSS = `${phoneTokenCss()}
#aio-phone { position: fixed; inset: 0; z-index: var(--ph-z-root); display: grid; place-items: center;
  pointer-events: none; font-family: var(--ph-font);
  color: var(--ph-text); }
#aio-phone[data-open='false'] { visibility: hidden; transition: visibility 0s linear var(--ph-dur-rise); }
#aio-phone .backdrop { position: absolute; inset: 0; background: var(--ph-backdrop);
  backdrop-filter: blur(10px) saturate(1.1); opacity: 0; transition: opacity var(--ph-dur-backdrop) var(--ph-ease-close); pointer-events: auto; }
#aio-phone[data-open='false'] .backdrop, #aio-phone[data-open='false'] .device { pointer-events: none; }
#aio-phone[data-open='true'] .backdrop { opacity: 1; }
/*
 * 机身比例（2026-11-25）：用户反馈"太宽太胖"。旧版 402×836（2.08:1）在 max-height 压缩后更宽扁。
 * 改为 9:19.5（≈0.46，旧版实际 0.48），高度占视口 86%（上限 820），
 * 宽度由 aspect-ratio 推出；圆角/边框/灵动岛按 --ph-h 的比例算，矮窗口里不变形。
 */
#aio-phone { --ph-h: min(86vh, 820px); }
#aio-phone .device { position: relative; box-sizing: border-box; height: var(--ph-h); aspect-ratio: 9 / 19.5;
  border-radius: calc(var(--ph-h) * .066); padding: calc(var(--ph-h) * .011);
  background: var(--ph-device-metal);
  box-shadow: var(--ph-shadow-device);
  transform: translateY(140px) scale(.84); opacity: 0;
  transition: transform var(--ph-dur-rise) var(--ph-ease-close), opacity var(--ph-dur-fade) var(--ph-ease-close); pointer-events: auto; }
#aio-phone[data-open='true'] .device { transform: none; opacity: 1;
  transition: transform var(--ph-dur-rise) var(--ph-ease-rise), opacity var(--ph-dur-fade) ease; }
#aio-phone .device::before { content: ''; position: absolute; top: calc(var(--ph-h) * .025); left: 50%; transform: translateX(-50%);
  width: 31%; height: calc(var(--ph-h) * .036); border-radius: var(--ph-radius-island); background: var(--ph-island); z-index: var(--ph-z-island);
  box-shadow: var(--ph-shadow-island); }
#aio-phone .device::after { content: ''; position: absolute; right: -3px; top: 210px; width: 3px; height: 84px;
  border-radius: 0 var(--ph-radius-bar) var(--ph-radius-bar) 0; background: var(--ph-side-button); box-shadow: 0 108px 0 0 var(--ph-side-button); }
#aio-phone .screen { position: relative; width: 100%; height: 100%; border-radius: var(--ph-radius-screen); overflow: hidden;
  background: var(--ph-wallpaper); display: flex; flex-direction: column; }
/* 开机亮屏已去掉（2026-11-25）：900ms 的 brightness 动画被 480ms 的升起完全盖住，胶片上看不出来，
   只多一档规则外的时长。屏幕随 .device 的 opacity 一起淡入即可。data-boot 仍保留给验收脚本。 */
#aio-phone .status { height: 46px; flex: none; display: flex; align-items: center; justify-content: space-between;
  padding: 14px 30px 0; font-size: 13px; font-weight: 600; z-index: var(--ph-z-status); color: var(--ph-text); }
#aio-phone[data-light='true'] .status { color: var(--hud-ink); background: var(--hud-paper); padding-bottom: 8px; }
#aio-phone[data-view='settings'] .status { color: var(--hud-ink); }
/* 地图 App 夜间：Apple 地图深色口径（状态栏/卡片/按钮跟着 HUD 主题变暗） */
#aio-phone[data-light='true'][data-map-theme='dark'] .status { color: var(--hud-ink); background: var(--hud-paper); }
#aio-phone[data-map-theme='dark'] .mapwrap { background: var(--hud-paper); }
#aio-phone[data-map-theme='dark'] .iconbtn, #aio-phone[data-map-theme='dark'] .search, #aio-phone[data-map-theme='dark'] .mapctl button,
#aio-phone[data-map-theme='dark'] .mapbadge, #aio-phone[data-map-theme='dark'] .mapcard {
  background: var(--hud-surface-solid); color: var(--hud-ink); border-color: var(--hud-edge); }
#aio-phone[data-map-theme='dark'] .mapcard span, #aio-phone[data-map-theme='dark'] .search { color: var(--hud-dim); }
#aio-phone[data-map-theme='dark'] .mapcard button, #aio-phone[data-map-theme='dark'] .mapcard .mode { background: var(--hud-control); color: var(--hud-ink); }
#aio-phone[data-map-theme='dark'] .mapcard .mode[data-on='true'], #aio-phone[data-map-theme='dark'] .mapcard .start { background: var(--hud-accent); color: var(--hud-accent-ink); }
#aio-phone[data-light='true'][data-map-theme='dark'] .homebar { background: var(--ph-homebar); }
#aio-phone .status .right { display: flex; gap: 8px; align-items: center; }
#aio-phone .signal { display: flex; gap: 2px; align-items: flex-end; height: 10px; }
#aio-phone .signal i { width: 3px; background: currentColor; border-radius: 1px; opacity: .9; }
#aio-phone .signal i:nth-child(1) { height: 4px; } #aio-phone .signal i:nth-child(2) { height: 6px; }
#aio-phone .signal i:nth-child(3) { height: 8px; } #aio-phone .signal i:nth-child(4) { height: 10px; opacity: .4; }
#aio-phone .battery { width: 24px; height: 12px; border: 1.4px solid currentColor; border-radius: 4px; position: relative; opacity: .95; }
#aio-phone .battery::after { content: ''; position: absolute; inset: 1.6px; background: currentColor; border-radius: 2px; }
#aio-phone .viewport { position: relative; flex: 1; overflow: hidden; }
/* 地图 / 设置 App：整块屏幕一个底色（状态栏 + 视口 + 画布），不再出现"深色边框里一张米色卡片"。 */
#aio-phone[data-light='true'] .screen { background: var(--hud-paper); }
#aio-phone[data-view='settings'] .screen { background: var(--hud-paper); }
#aio-phone .view { position: absolute; inset: 0; display: none; flex-direction: column; }
#aio-phone .view[data-active='true'] { display: flex; }
#aio-phone .view[data-zoom='true'] { animation: aio-app-in var(--ph-dur-app-in) var(--ph-ease-app) both;
  transform-origin: var(--ox, 50%) var(--oy, 50%); }
@keyframes aio-app-in { from { opacity: .2; transform: scale(.35); border-radius: var(--ph-radius-zoom); } }
/* ── 锁屏 ── */
#aio-phone .lock { align-items: center; justify-content: flex-start; padding: 26px 26px 18px; cursor: pointer;
  background: var(--ph-wallpaper-lock); }
#aio-phone .lock .date { font-size: 15px; color: var(--ph-dim); letter-spacing: .02em; }
#aio-phone .lock .clock { font: 200 84px/1 var(--ph-font-display);
  letter-spacing: -.02em; margin-top: -6px; }
#aio-phone .lock .notes { width: 100%; display: grid; gap: 8px; margin-top: 44px; }
#aio-phone .note { display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-radius: var(--ph-radius-card);
  background: var(--ph-glass); backdrop-filter: blur(14px); border: 1px solid var(--ph-edge);
  animation: aio-note-in var(--ph-dur-note) ease both; }
#aio-phone .note:nth-child(2) { animation-delay: var(--ph-dur-note-stagger); }
@keyframes aio-note-in { from { opacity: 0; transform: translateY(10px); } }
#aio-phone .note .appmark { width: 34px; height: 34px; border-radius: var(--ph-radius-mark); display: grid; place-items: center;
  font: 700 14px var(--ph-font-mark); background: var(--ph-mark-aio); flex: none; }
#aio-phone .note .body { display: grid; gap: 1px; min-width: 0; }
#aio-phone .note b { font-size: 13px; }
#aio-phone .note span { font-size: 12px; color: var(--ph-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#aio-phone .lock .hint { font-size: 12px; color: var(--ph-dim); margin-top: auto; padding-bottom: 6px; }
#aio-phone .homebar { position: absolute; bottom: 9px; left: 50%; transform: translateX(-50%);
  width: 136px; height: 5px; border-radius: var(--ph-radius-bar); background: var(--ph-homebar); z-index: var(--ph-z-homebar); cursor: pointer; }
#aio-phone[data-light='true'] .homebar { background: var(--ph-homebar-light); }
/* ── 桌面 ── */
#aio-phone .home { padding: 12px 22px 30px; cursor: default; }
/* 只给活动桌面加 flex：id 选择器权重比 .view[data-active] 高，写死会让锁屏时桌面透在底下。 */
#aio-phone .view.home[data-active='true'] { display: flex; flex-direction: column; }
/* 小组件在横幅下方（横幅 top 50，高约 60）：不会被盖住 */
#aio-phone .home-hint { margin: auto 0 12px; text-align: center; font-size: 12px; color: var(--ph-dim); }
#aio-phone .apps { display: grid; grid-template-columns: repeat(4, 1fr); gap: 26px 14px; justify-items: center; margin-top: 22px; }
/* 把手只属于桌面：App 打开时桌面视图虽然隐藏，但 .cc-grab 是绝对定位，漏出来压在设置页右上角（巡检截图发现）。 */
#aio-phone .view:not([data-active='true']) .cc-grab { display: none; }
#aio-phone .cc-handle { position: absolute; top: 10px; right: 22px; width: 36px; height: 4px; border-radius: 2px; background: var(--ph-dot-on); opacity: .7; }
#aio-phone .cc .cc-hint { margin: 0; text-align: center; font-size: 12px; color: var(--ph-dim); }
#aio-phone .app-icon { border: 0; background: none; color: var(--ph-text); cursor: pointer; display: grid; gap: 8px;
  justify-items: center; font: inherit; padding: 0; }
#aio-phone .app-icon .glyph { width: 68px; height: 68px; border-radius: var(--ph-radius-icon); display: grid; place-items: center;
  font-size: 34px; font-weight: 800; letter-spacing: .02em; position: relative;
  box-shadow: var(--ph-shadow-icon);
  transition: transform var(--ph-dur-icon) ease, filter var(--ph-dur-icon) ease; }
#aio-phone .app-icon:hover .glyph, #aio-phone .app-icon:focus-visible .glyph { transform: scale(1.06); filter: brightness(1.08); }
#aio-phone .app-icon span { font-size: 13px; }
#aio-phone .app-icon[data-app='map'] .glyph { background: var(--ph-icon-map); color: var(--ph-icon-map-ink); }
#aio-phone .app-icon[data-app='aio'] .glyph { background: var(--ph-icon-aio); color: var(--ph-icon-aio-ink); font-size: 22px; }
#aio-phone .app-icon[data-app='settings'] .glyph { background: var(--ph-icon-settings); color: var(--ph-icon-settings-ink); font-size: 30px; }
#aio-phone .app-icon .glyph { font-size: 26px; }
#aio-phone .dots { display: none; }
#aio-phone .dots i { width: 7px; height: 7px; border-radius: 50%; background: var(--ph-dot); }
#aio-phone .dots i[data-on='true'] { background: var(--ph-dot-on); }
/* ── App 通用 ── */
#aio-phone .appview { background: var(--ph-screen); }
#aio-phone .appview.mapview, #aio-phone .appview.settingsview, #aio-phone .appview.deliveryview { background: var(--hud-paper); }
#aio-phone .mapwrap { position: relative; flex: 1; overflow: hidden; background: var(--hud-paper); touch-action: none; }
#aio-phone .mapwrap canvas { width: 100%; height: 100%; display: block; cursor: grab; }
#aio-phone .mapwrap canvas:active { cursor: grabbing; }
#aio-phone .mapbar { position: absolute; left: 12px; right: 12px; top: 12px; display: flex; gap: 8px; align-items: center; }
#aio-phone .iconbtn { width: 38px; height: 38px; border-radius: var(--ph-radius-btn); border: 1px solid var(--ph-light-edge);
  background: var(--ph-light-glass); color: var(--ph-light-ink); font-size: 18px; cursor: pointer;
  box-shadow: var(--ph-shadow-float); }
#aio-phone .results { position: absolute; left: 12px; right: 12px; top: 58px; max-height: 46%; overflow-y: auto; z-index: 4;
  border-radius: var(--ph-radius-card); background: var(--hud-surface-solid); box-shadow: var(--hud-shadow); padding: 4px; }
#aio-phone .results[hidden] { display: none; }
#aio-phone .results button { width: 100%; display: flex; justify-content: space-between; gap: 8px; padding: 10px 12px; border: 0;
  border-radius: 10px; background: none; color: var(--hud-ink); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
#aio-phone .results button:hover, #aio-phone .results button:focus-visible { background: var(--hud-control); }
#aio-phone .results button span { color: var(--hud-dim); font-variant-numeric: tabular-nums; flex: none; }
#aio-phone .results .empty { padding: 10px 12px; color: var(--hud-dim); font-size: 13px; }
#aio-phone .search { flex: 1; height: 38px; border-radius: var(--ph-radius-btn); background: var(--ph-light-glass); font: inherit; outline-offset: 0;
  border: 1px solid var(--ph-light-edge); display: flex; align-items: center; padding: 0 12px;
  font-size: 13px; color: var(--ph-light-dim); box-shadow: var(--ph-shadow-float); }
#aio-phone .mapbadge { position: absolute; left: 12px; top: 60px; padding: 5px 10px; border-radius: var(--ph-radius-pill);
  background: var(--ph-light-badge); border: 1px solid var(--ph-light-edge-soft); font-size: 11.5px; color: var(--ph-light-badge-ink); }
#aio-phone .mapctl { position: absolute; right: 12px; bottom: 132px; display: grid; gap: 8px;
  transition: bottom var(--ph-dur-sheet) var(--ph-ease-app); }
/* 卡片展开（出行方式 + 开始导航，约高 120px）：缩放按钮跟着上移，不被压住。 */
#aio-phone .mapwrap:has(.mapcard[data-open='true']) .mapctl { bottom: 252px; }
#aio-phone .mapctl button { width: 38px; height: 38px; border-radius: var(--ph-radius-btn); border: 1px solid var(--ph-light-edge);
  background: var(--ph-light-glass); color: var(--ph-light-ink); font-size: 18px; cursor: pointer; box-shadow: var(--ph-shadow-float); }
#aio-phone .mapcard { position: absolute; left: 10px; right: 10px; bottom: 10px; padding: 14px 16px; border-radius: var(--ph-radius-card);
  background: var(--ph-light-card); color: var(--ph-light-ink); border: 1px solid var(--ph-light-edge-soft);
  box-shadow: var(--ph-shadow-card); display: flex; align-items: center; gap: 12px; }
#aio-phone .mapcard .grow { flex: 1; display: grid; gap: 2px; }
#aio-phone .mapcard b { font-size: 16px; }
#aio-phone .mapcard span { font-size: 12.5px; color: var(--ph-light-dim); }
#aio-phone .mapcard button { border: 0; background: var(--ph-light-chip); color: var(--ph-blue); border-radius: var(--ph-radius-chip); padding: 7px 12px;
  font: inherit; font-weight: 600; cursor: pointer; }
/* ── AIO（iframe）── */
#aio-phone .aiowrap { position: relative; flex: 1; background: var(--ph-white); }
#aio-phone .aiowrap iframe { width: 100%; height: 100%; border: 0; display: block; background: var(--ph-white); }
#aio-phone .aioload { position: absolute; inset: 0; display: grid; place-items: center; gap: 12px;
  background: var(--ph-screen); color: var(--ph-text); }
#aio-phone .aioload[data-on='false'] { display: none; }
#aio-phone .spinner { width: 34px; height: 34px; border-radius: 50%; border: 3px solid var(--ph-spinner-track);
  border-top-color: var(--ph-green); animation: aio-spin var(--ph-dur-spin) linear infinite; }
@keyframes aio-spin { to { transform: rotate(360deg); } }
#aio-phone .aioload p { margin: 0; font-size: 13px; color: var(--ph-dim); }
#aio-phone .aioload .card { display: grid; gap: 12px; justify-items: center; padding: 22px; text-align: center; }
#aio-phone .aioload .card b { font-size: 16px; }
#aio-phone .aioload .card span { font-size: 12px; color: var(--ph-dim); max-width: 240px; }
#aio-phone .aioload .row { display: flex; gap: 8px; }
#aio-phone .aioload button { border: 1px solid var(--ph-edge-strong); background: var(--ph-glass-faint);
  color: var(--ph-text); border-radius: var(--ph-radius-chip); padding: 8px 14px; font: inherit; cursor: pointer; }
#aio-phone .aioload button.primary { background: var(--ph-green); color: var(--ph-on-green); border-color: transparent; font-weight: 700; }
#aio-phone .banner { position: absolute; left: 12px; right: 12px; top: 50px; z-index: var(--ph-z-banner); padding: 11px 13px;
  border-radius: var(--ph-radius-card); color: var(--hud-ink); background: var(--hud-surface);
  backdrop-filter: blur(20px) saturate(1.4); -webkit-backdrop-filter: blur(20px) saturate(1.4);
  border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow); display: flex; gap: 10px; align-items: center;
  transform: translateY(-18px); opacity: 0; pointer-events: none;
  transition: transform var(--ph-dur-banner) var(--ph-ease-close), opacity var(--ph-dur-banner) var(--ph-ease-close); }
/* 隐藏的横幅（opacity 0）必须不吃点击：实测它盖在地图搜索框上，点搜索框没反应。 */
#aio-phone .banner[data-on='true'] { transform: none; opacity: 1; pointer-events: auto;
  transition: transform var(--ph-dur-banner) var(--ph-ease-app), opacity var(--ph-dur-banner) var(--ph-ease-app); }
/* 地图 App 顶部有返回+搜索栏（12–50px）：横幅让到它下面，不盖住搜索。 */
/* 横幅不能盖内容（试玩：地图里压住搜索结果第一条，桌面上压住图标上沿）：
   App 里贴在底部卡片上方；桌面上图标区整体下移，给横幅让出位置。 */
#aio-phone[data-light='true'] .banner { top: auto; bottom: 108px; }

#aio-phone .banner .appmark { width: 34px; height: 34px; border-radius: var(--ph-radius-mark); display: grid; place-items: center;
  background: var(--ph-mark-aio); color: var(--ph-white); font: 700 13px var(--ph-font-mark); flex: none; }
#aio-phone .banner .body { display: grid; gap: 1px; min-width: 0; }
#aio-phone .banner b { font-size: 13px; }
#aio-phone .banner .body > span { font-size: 12px; color: var(--hud-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 桌面右上角的控制中心抓取区（避开通知横幅的 50–110px 高度；z 必须高于 banner） */
#aio-phone .cc-grab { position: absolute; top: 0; right: 0; width: 130px; height: 70px; z-index: var(--ph-z-grab); }
/* ── 控制中心（从顶部右侧下拉）── */
#aio-phone .cc { position: absolute; inset: 0; z-index: var(--ph-z-cc); display: flex; flex-direction: column;
  padding: 54px 14px 20px; gap: 12px; background: var(--ph-cc-scrim); backdrop-filter: blur(22px) saturate(.9);
  transform: translateY(-100%); transition: transform var(--ph-dur-cc) var(--ph-ease-app); }
#aio-phone .cc[data-on='true'] { transform: none; }
#aio-phone .cc .grid4 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
#aio-phone .cc .tile { border: 0; border-radius: var(--ph-radius-card); min-height: 64px; display: flex; align-items: center; gap: 10px;
  padding: 12px 14px; background: var(--ph-glass-2); color: var(--ph-text); font: inherit; cursor: pointer; text-align: left; }
#aio-phone .cc .tile .ic { width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center;
  background: var(--ph-glass-3); font-size: 16px; }
#aio-phone .cc .tile b { font-size: 12.5px; font-weight: 600; }
#aio-phone .cc .tile[data-on='true'] { background: var(--ph-blue-tile); }
#aio-phone .cc .tile[data-on='true'] .ic { background: var(--ph-glass-4); }
#aio-phone .cc .slider { border-radius: var(--ph-radius-card); background: var(--ph-glass-2); padding: 12px 14px;
  display: grid; gap: 8px; }
#aio-phone .cc .slider label { font-size: 12px; color: var(--ph-dim); }
#aio-phone .cc input[type='range'] { width: 100%; accent-color: var(--ph-white); height: 26px; }
#aio-phone .cc .music { margin-top: auto; border-radius: var(--ph-radius-panel); background: var(--ph-glass);
  padding: 14px; display: flex; gap: 12px; align-items: center; }
#aio-phone .cc .music .cover { width: 46px; height: 46px; border-radius: var(--ph-radius-btn);
  background: var(--ph-cover-music); }
#aio-phone .cc .music b { font-size: 13px; display: block; }
#aio-phone .cc .music span { font-size: 12px; color: var(--ph-dim); }
/* 关闭 App：按图标位置缩回去 */
#aio-phone .view[data-close='true'] { animation: aio-app-out var(--ph-dur-app-out) var(--ph-ease-close) both;
  transform-origin: var(--ox, 50%) var(--oy, 50%); }
@keyframes aio-app-out { to { opacity: 0; transform: scale(.3); border-radius: var(--ph-radius-zoom); } }
/* 锁屏上滑解锁 */
#aio-phone .lock[data-unlocking='true'] { animation: aio-unlock var(--ph-dur-unlock) ease both; }
@keyframes aio-unlock { to { transform: translateY(-18%); opacity: 0; filter: blur(4px); } }
/* 地图卡片：收起一行，点开显示出行方式 + 开始 */
#aio-phone .mapcard { cursor: pointer; flex-wrap: wrap; transition: padding var(--ph-dur-sheet) ease; }
/*
 * 展开节奏：max-height 64px 只是上限、真实高度约 44px，用快出曲线时 75ms 就到了九成（胶片实测像"跳"）。
 * 改成标准缓动（慢-快-慢）+ 上限贴近真实高度，280ms 内匀速长出来；内容晚 1/3 再淡入（先有空间再有东西）。
 */
#aio-phone .mapcard .modes, #aio-phone .mapcard .start { display: flex; width: 100%; max-height: 0; margin-top: 0; opacity: 0;
  overflow: hidden; transition: max-height var(--ph-dur-sheet) var(--ph-ease-std), opacity var(--ph-dur-icon) var(--ph-ease-close),
  margin-top var(--ph-dur-sheet) var(--ph-ease-std); }
#aio-phone .mapcard .modes { gap: 8px; }
#aio-phone .mapcard[data-open='true'] .modes { max-height: 48px; }
#aio-phone .mapcard[data-open='true'] .start { max-height: 44px; }
#aio-phone .mapcard[data-open='true'] .modes, #aio-phone .mapcard[data-open='true'] .start { margin-top: 10px; opacity: 1;
  transition: max-height var(--ph-dur-sheet) var(--ph-ease-std), margin-top var(--ph-dur-sheet) var(--ph-ease-std),
  opacity var(--ph-dur-icon) var(--ph-ease-app) calc(var(--ph-dur-sheet) / 3); }
#aio-phone .mapcard .mode { flex: 1; border: 1px solid var(--ph-light-edge); background: var(--ph-light-mode); color: var(--ph-light-label);
  border-radius: var(--ph-radius-btn); padding: 8px 6px; display: grid; justify-items: center; gap: 2px; font: inherit; cursor: pointer; }
#aio-phone .mapcard .mode b { font-size: 12px; }
#aio-phone .mapcard .mode span { font-size: 10.5px; color: var(--ph-light-muted); }
#aio-phone .mapcard .mode[data-on='true'] { background: var(--ph-blue); border-color: var(--ph-blue); color: var(--ph-white); }
#aio-phone .mapcard .mode[data-on='true'] span { color: var(--ph-on-accent-dim); }
#aio-phone .mapcard .start { justify-content: center; border: 0; border-radius: var(--ph-radius-cta);
  background: var(--ph-blue); color: var(--ph-white); font: 700 14px var(--ph-font-mark); padding: 0; cursor: pointer; }
#aio-phone .mapcard[data-open='true'] .start { padding: 11px; }
#aio-phone .mapcard .start:disabled { background: var(--hud-control); color: var(--hud-dim); cursor: default; }
/* 收起时连同 .start 本体一起隐藏（只藏子按钮会留一条淡蓝色残影：.start 自己就是按钮、有底色）。
   visibility 延迟到收起动画结束，收起过程中仍能看到内容缩回去。 */
#aio-phone .mapcard:not([data-open='true']) .modes, #aio-phone .mapcard:not([data-open='true']) .start {
  visibility: hidden; transition: max-height var(--ph-dur-sheet) var(--ph-ease-std), margin-top var(--ph-dur-sheet) var(--ph-ease-std),
  opacity var(--ph-dur-icon) var(--ph-ease-close), visibility 0s linear var(--ph-dur-sheet); }
/* ── 设置 App（iOS 分组列表）── */
#aio-phone .setwrap { flex: 1; overflow-y: auto; padding: 8px 16px 40px; color: var(--hud-ink); }
#aio-phone .sethead { display: flex; align-items: center; gap: 8px; margin: 4px 0 14px; }
#aio-phone .sethead h2 { margin: 0; font-size: 28px; font-weight: 700; }
#aio-phone .setback { width: 34px; height: 34px; border: 0; border-radius: 50%; background: var(--hud-control); color: var(--hud-accent);
  font: 600 20px/1 var(--ph-font); cursor: pointer; }
#aio-phone .deliveryview .setwrap { padding-bottom: 40px; }
#aio-phone .delivery-current { margin: 0 0 14px; padding: 12px 14px; border-radius: 14px; background: var(--hud-surface-solid);
  font-size: 14px; font-weight: 600; color: var(--hud-ink); }
#aio-phone .delivery-records { position: static; max-height: none; overflow: visible; margin: 0; padding: 0; list-style: none;
  border-radius: 14px; background: var(--hud-surface-solid); }
#aio-phone .delivery-records li { padding: 10px 14px; font-size: 14px; color: var(--hud-ink); border-bottom: 1px solid var(--hud-edge); }
#aio-phone .delivery-records li:last-child { border-bottom: 0; }
#aio-phone .delivery-actions { display: flex; gap: 8px; margin: 0 0 14px; }
#aio-phone .delivery-action { flex: 1; min-height: 40px; border: 0; border-radius: 12px; background: var(--hud-accent);
  color: var(--hud-accent-ink); font: 600 15px/1 var(--ph-font); cursor: pointer; }
#aio-phone .delivery-action[disabled] { background: var(--hud-control); color: var(--hud-dim); cursor: default; }
#aio-phone .delivery-life-header { margin: 0 0 10px; font-size: 13px; font-weight: 600; color: var(--hud-dim); }
#aio-phone .delivery-life { margin: 0 0 14px; padding: 12px 14px; border-radius: 14px;
  background: var(--hud-surface-solid); border: 1px solid var(--hud-edge); }
#aio-phone .delivery-life[hidden] { display: none; }
#aio-phone .delivery-life-title { margin-bottom: 10px; font-size: 14px; font-weight: 700; color: var(--hud-ink); }
#aio-phone .delivery-life-result { margin: 10px 0 0; font-size: 13px; color: var(--hud-dim); }
#aio-phone .setcollectlist { margin-top: 8px; display: grid; gap: 8px; }
#aio-phone .setcollectlist[hidden] { display: none; }
#aio-phone .setcollectitem { margin: 0; font-size: 13px; line-height: 1.45; color: var(--hud-dim); }
#aio-phone .setgroup { margin-bottom: 14px; padding: 12px 14px; border-radius: 14px; background: var(--hud-surface-solid); }
#aio-phone .setsection { font-size: 13px; font-weight: 600; color: var(--hud-dim); margin: 16px 4px 6px; }
#aio-phone .setlabel { font-weight: 600; font-size: 14px; margin-bottom: 8px; }
#aio-phone .setseg { display: flex; gap: 2px; padding: 2px; border-radius: 9px; background: var(--hud-control); }
#aio-phone .setseg button { flex: 1; min-height: 32px; border: 0; border-radius: 7px; background: transparent; color: var(--hud-ink);
  font: inherit; font-size: 13px; cursor: pointer;
  transition: background-color var(--ph-dur-icon) var(--ph-ease-app), color var(--ph-dur-icon) var(--ph-ease-app); }
#aio-phone .setseg button[aria-checked='true'] { background: var(--hud-accent); color: var(--hud-accent-ink); font-weight: 600; }
#aio-phone .sethint { margin: 8px 2px 0; font-size: 12px; color: var(--hud-dim); }
#aio-phone .setreset { width: 100%; min-height: 40px; border: 0; border-radius: 12px; background: var(--hud-surface-solid);
  color: var(--hud-waypoint); font: 600 14px var(--ph-font); cursor: pointer; }
#aio-phone .setkeys { text-align: center; margin-top: 14px; }
#aio-phone .setreplay { width: 100%; min-height: 40px; border: 0; border-radius: 12px; background: var(--hud-surface-solid);
  color: var(--hud-accent); font: 600 14px var(--ph-font); cursor: pointer; margin-bottom: 10px; }
#aio-phone[data-view='settings'] .homebar { background: var(--ph-homebar-light); }
:root[data-hud-theme='dark'] #aio-phone[data-view='settings'] .homebar { background: var(--ph-homebar); }
/* 焦点环：只对键盘焦点显示（:focus-visible），鼠标点击不出环 */
#aio-phone :focus { outline: none; }
#aio-phone :focus-visible { outline: 2px solid var(--ph-focus); outline-offset: 2px; }
#aio-phone .app-icon:focus-visible { outline: none; }
#aio-phone .app-icon:focus-visible .glyph { outline: 3px solid var(--ph-focus); outline-offset: 3px; }
#aio-phone .lock:focus-visible, #aio-phone .mapcard:focus-visible { outline-offset: -4px; }
/* 减少动效：全量降级。所有过渡与关键帧时长归零（终态立即生效），spinner 改成静态环 */
@media (prefers-reduced-motion: reduce) {
  #aio-phone, #aio-phone *, #aio-phone *::before, #aio-phone *::after {
    transition-duration: 0s !important; transition-delay: 0s !important;
    animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; }
  #aio-phone .spinner { animation: none !important; }
}
`;

type AppId = 'map' | 'aio' | 'settings' | 'delivery';
type CcTile = 'route' | 'prompts' | 'dnd' | 'night';
const APPS: { app: AppId; glyph: string; label: string }[] = [
  { app: 'map', glyph: '◈', label: '地图' },
  { app: 'aio', glyph: 'AIO', label: 'AIO' },
  { app: 'settings', glyph: '⚙', label: '设置' },
  { app: 'delivery', glyph: '外', label: '外卖' },
];

export class PhoneUi {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private screen: HTMLElement | null = null;
  private views: Partial<Record<PhoneView, HTMLElement>> = {};
  readonly deliveryApp: DeliveryAppModel;
  /** T-133：外卖页的接单/弃单动作；由 main 的 DeliveryGame 注入，null 时按钮禁用。 */
  private deliveryActions: DeliveryActions | null = null;
  /** T-135：主线生活卡（顶栏 + 华强北卡）；由 main 的 Mainline 注入，null 时整块隐藏。 */
  private lifeCard: LifeCardController | null = null;
  /** T-074：手机收集册（设置页一行进度 + 点开纯文字列表）。 */
  private collectButton: HTMLButtonElement | null = null;
  private collectList: HTMLElement | null = null;
  private collectCards: readonly { id: string; title: string; text: string }[] = [];
  private readonly onCollectChanged = (): void => { this.refreshCollectBook(); };
  private deliveryView: {
    current: HTMLElement;
    records: HTMLElement;
    actions: HTMLElement;
    lifeHeader: HTMLElement;
    lifeCard: HTMLElement;
    lifeResult: HTMLElement;
    lifeButtons: HTMLButtonElement[];
  } | null = null;
  private mapCanvas: HTMLCanvasElement | null = null;
  private mapCardTitle: HTMLElement | null = null;
  private mapCardMeta: HTMLElement | null = null;
  private aioWrap: HTMLElement | null = null;
  private aioLoad: HTMLElement | null = null;
  private aioFrame: HTMLIFrameElement | null = null;
  private aioState: PhoneState['aio']['state'] = 'idle';
  private aioTimer: number | null = null;
  private banner: HTMLElement | null = null;
  private bannerTimer: number | null = null;
  private map: NavMapData | null = null;
  private mapImage: HTMLCanvasElement | null = null;
  private lastDrawKey = '';
  private drawStats = { draws: 0 };
  private graph: RoadGraph | null = null;
  private route: RouteResult | null = null;
  private viewName: PhoneView = 'locked';
  private openState = false;
  private controlCenterOpen = false;
  private sheetOpen = false;
  private routeMode: 'walk' | 'drive' | 'transit' = 'drive';
  private readonly iconOrigin: Partial<Record<AppId, { x: string; y: string }>> = {};
  private settingsValues: HudSettings = defaultSettings();
  private settingsStorage: SettingsStorage | null = null;
  private searchInput: HTMLInputElement | null = null;
  private searchResults: HTMLElement | null = null;
  private searchHits: { name: string; x: number; z: number }[] = [];
  private textStyle: HTMLStyleElement | null = null;
  private startButton: HTMLButtonElement | null = null;
  private dnd = false;
  /** 锁屏通知中心（分组/展开/左滑清除；T-002 · haiku-1）。 */
  private lockNotes: LockNotes | null = null;
  private ccRange: HTMLInputElement | null = null;
  private ccWhere: HTMLElement | null = null;
  private labelsDrawn = 0;
  private cc: HTMLElement | null = null;
  private gesture: { kind: 'lock' | 'homebar' | 'cc'; y: number } | null = null;
  private sheetModes: HTMLElement | null = null;
  private mapScale = 0.34;
  private mapCenter = { x: 0, z: 0 };
  private drag: { x: number; y: number; cx: number; cz: number; moved: boolean } | null = null;
  private lastMapDraw = 0;
  /** 桌面上一次刷新小组件的时间（每 2 秒节流；T-010 · ds-2）。 */
  private routeAnchor = { x: Infinity, z: Infinity };
  private clockTimer: number | null = null;
  private returnFocus: HTMLElement | null = null;
  /** 横幅等到第一次进桌面再弹：锁屏上它和通知列表第一条重复，还压住日期。 */
  private bannerPending = false;
  private theme: HudTheme = 'light';
  private unsubscribeTheme: (() => void) | null = null;
  private readonly onKey = (event: KeyboardEvent): void => this.handleKey(event);
  private readonly onPointerUp = (event: PointerEvent): void => {
    const gesture = this.gesture;
    this.gesture = null;
    if (!gesture) return;
    const dy = event.clientY - gesture.y;
    if (gesture.kind === 'lock' && dy < -60) {
      const lock = this.views['locked'];
      lock?.setAttribute('data-unlocking', 'true');
      window.setTimeout(() => { lock?.setAttribute('data-unlocking', 'false'); this.showView('home'); }, T.motion.unlockSwap);
    } else if (gesture.kind === 'homebar' && dy < -36) {
      this.homebar();
    } else if (gesture.kind === 'cc' && dy > 30) {
      this.setControlCenter(true);
    }
  };

  constructor(private readonly host: PhoneHost, private readonly doc: Document = document, storage: SettingsStorage | null = safeStorage()) {
    this.settingsStorage = storage;
    this.settingsValues = loadSettings(storage);
    this.deliveryApp = new DeliveryAppModel(storage);
  }

  mount(): void {
    if (this.doc.getElementById('aio-phone')) return;
    const doc = this.doc;
    const style = doc.createElement('style');
    style.id = PHONE_STYLE_ID;
    style.textContent = CSS;
    doc.head.append(style);
    this.style = style;
    const textStyle = doc.createElement('style');
    textStyle.id = 'aio-hud-text-style';
    textStyle.textContent = HUD_TEXT_CSS;
    doc.head.append(textStyle);
    this.textStyle = textStyle;

    const root = doc.createElement('div');
    root.id = 'aio-phone';
    // 对话框语义：读屏把手机当成一个模态窗口；打开时焦点困在里面（trapTab）。
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', '手机');
    root.dataset['open'] = 'false';
    root.dataset['boot'] = 'false';
    root.dataset['light'] = 'false';
    root.dataset['mapTheme'] = currentHudTheme();
    const backdrop = doc.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.addEventListener('click', () => this.close());
    const device = doc.createElement('div');
    device.className = 'device';
    backdrop.setAttribute('aria-hidden', 'true');
    const screen = doc.createElement('div');
    screen.className = 'screen';

    const status = this.buildStatus(doc);
    const viewport = doc.createElement('div');
    viewport.className = 'viewport';
    const lock = this.buildLock(doc);
    const home = this.buildHome(doc);
    const map = this.buildMapApp(doc);
    const aio = this.buildAioApp(doc);
    const settingsView = this.buildSettingsApp(doc);
    const deliveryView = this.buildDeliveryApp(doc);
    viewport.append(lock, home, map, aio, settingsView, deliveryView);
    const homebar = doc.createElement('div');
    homebar.className = 'homebar';
    homebar.setAttribute('role', 'button');
    homebar.setAttribute('aria-label', '回到桌面');
    homebar.tabIndex = 0;
    homebar.addEventListener('keydown', event => {
      if (event.code === 'Enter' || event.code === 'Space') { event.preventDefault(); this.homebar(); }
    });
    homebar.addEventListener('click', () => this.homebar());
    // 上滑 homebar = 关闭 App；下滑从桌面顶部右侧 = 控制中心。
    homebar.addEventListener('pointerdown', event => { this.gesture = { kind: 'homebar', y: event.clientY }; });
    const cc = this.buildControlCenter(doc);
    screen.append(status, viewport, cc, homebar);
    this.cc = cc;
    // 手势统一在 window 上收 pointerup：element.setPointerCapture 在部分环境下
    // 仍会把 up 派发给别的层（实测通知横幅），只记"起点 + 种类"最可靠。
    window.addEventListener('pointerup', this.onPointerUp);
    this.unsubscribeTheme = hudThemeController()?.subscribe(theme => {
      this.theme = theme;
      if (this.map) this.mapImage = mapImage(this.map, theme);
      root.dataset['mapTheme'] = theme;
      this.lastDrawKey = '';
      if (this.openState && this.viewName === 'map') this.drawMap();
    }) ?? null;
    device.append(screen);
    root.append(backdrop, device);
    doc.body.append(root);

    this.root = root;
    this.screen = screen;
    this.views = { locked: lock, home, map, aio, settings: settingsView, delivery: deliveryView };
    // T-074：收集后（main 广播 aio-collect）刷新收集册；手机上不新开 App。
    window.addEventListener('aio-collect', this.onCollectChanged);
    this.showView('locked', false);
    this.applySettings();
    doc.addEventListener('keydown', this.onKey, true);
    this.clockTimer = window.setInterval(() => {
      if (!this.openState) return;
      const time = status.querySelector('.time');
      if (time) time.textContent = clockText();
      const lockTime = lock.querySelector('.clock');
      if (lockTime) lockTime.textContent = clockText();
      const date = lock.querySelector('.date');
      if (date) date.textContent = dateText();
    }, 20_000);
  }

  /** T-133：注入外卖页的接单/弃单动作（main 的 DeliveryGame）；null = 按钮禁用。 */
  setDeliveryActions(actions: DeliveryActions | null): void {
    this.deliveryActions = actions;
    this.renderDelivery();
  }

  /** T-133：外卖状态变化后刷新当前单/记录（接单、取餐、送达、弃单）。 */
  refreshDelivery(): void {
    this.renderDelivery();
  }

  /** T-133：设计 §4 的航点口——接单后指商家、取餐后改地址、送达后清航点。 */
  waypointTo(x: number, z: number, label?: string): void {
    this.host.setWaypoint(x, z, label);
  }

  clearWaypoint(): void {
    this.host.clearWaypoint();
  }

  setMap(map: NavMapData): void {
    this.map = map;
    this.theme = currentHudTheme();
    this.mapImage = mapImage(map, this.theme);
    this.lastDrawKey = '';
    this.graph = new RoadGraph(map.roads);
    const player = this.host.player();
    this.mapCenter = { x: player.x, z: player.z };
    this.route = null;
    this.refreshMapCard();
    if (this.openState && this.viewName === 'map') this.drawMap();
  }

  get state(): PhoneState {
    return {
      open: this.openState,
      view: this.viewName,
      apps: APPS.map(item => item.app),
      waypoint: this.host.waypoint(),
      route: this.route ? { length: this.route.length, points: this.route.points.length } : null,
      map: this.map ? { roads: this.map.roads.length, landmarks: this.map.landmarks.length } : null,
      scale: this.mapScale,
      aio: { src: this.aioFrame?.getAttribute('src') ?? null, state: this.aioState },
      controlCenter: this.controlCenterOpen,
      sheet: this.sheetOpen,
      routeMode: this.routeMode,
      settings: { ...this.settingsValues },
      dnd: this.dnd,
      search: { query: this.searchInput?.value ?? '', results: this.searchHits.length },
      mapDraw: { ...this.drawStats, labels: this.labelsDrawn },
    };
  }

  update(x: number, z: number, yaw: number): void {
    void yaw;
    // 桌面可见时每 2 秒刷新小组件：从 AIO 聊天回到桌面、或站在桌面上看距离，数字不会停在旧值。
    if (!this.openState || this.viewName !== 'map') return;
    if (this.host.waypoint() && Math.hypot(x - this.routeAnchor.x, z - this.routeAnchor.z) > 25) {
      this.recomputeRoute();
      this.refreshMapCard();
    }
    const now = performance.now();
    if (now - this.lastMapDraw < 180) return;
    this.lastMapDraw = now;
    // 静止时（玩家没动、没转身、航点/路线/视口都没变）不重画。
    if (this.drawKey() === this.lastDrawKey) return;
    this.drawMap();
  }

  /** 决定画面的全部输入；位置量化到 0.25m、朝向到 ~0.5°，低于一个屏幕像素的变化不触发重画。 */
  private drawKey(): string {
    const player = this.host.player();
    const target = this.host.waypoint();
    return [
      Math.round(player.x * 4), Math.round(player.z * 4), Math.round(player.yaw * 120),
      this.mapCenter.x.toFixed(2), this.mapCenter.z.toFixed(2), this.mapScale.toFixed(4),
      target ? `${target.x.toFixed(1)},${target.z.toFixed(1)}` : '-',
      this.route ? `${this.route.points.length}:${this.route.length.toFixed(1)}` : '-',
      this.routeMode, this.theme,
      // 画布实测尺寸：App 打开的放大动画（scale .35→1）期间 getBoundingClientRect 偏小，
      // 第一帧会按小尺寸画；必须在动画结束后的下一次 update 里补画，否则停在糊图上。
      this.canvasSizeKey(), window.devicePixelRatio,
    ].join('|');
  }

  private canvasSizeKey(): string {
    const rect = this.mapCanvas?.getBoundingClientRect();
    return rect ? `${Math.round(rect.width)}x${Math.round(rect.height)}` : '-';
  }

  toggle(): void { this.openState ? this.close() : this.open(); }

  /**
   * 打开手机；`app` 给了就跳过锁屏直达（Tab=地图、P=设置）。
   * 打开时**主动退出鼠标锁定**：游戏视角会把指针锁住并隐藏，手机却要用鼠标点——
   * 以前用户得按 Win 键把指针"抢"回来（实测反馈）。关上后点一下画面，相机会照常重新锁定。
   */
  open(app?: 'map' | 'settings'): void {
    if (!this.root || this.openState) return;
    if (this.doc.pointerLockElement) this.doc.exitPointerLock?.();
    const draw = this.host.draw?.();
    if (draw) {
      // 先冻结按键/标记打开（不让角色在掏手机时继续跑），屏幕等动作到位再出现。
      this.openState = true;
      void draw.then(() => { if (this.openState) this.present(app); }, () => { if (this.openState) this.present(app); });
      return;
    }
    this.openState = true;
    this.present(app);
  }

  private present(app?: 'map' | 'settings'): void {
    if (!this.root) return;
    const active = this.doc.activeElement;
    this.returnFocus = active instanceof HTMLElement && !this.root.contains(active) ? active : null;
    this.openState = true;
    this.root.dataset['open'] = 'true';
    this.root.dataset['boot'] = 'true';
    window.setTimeout(() => { if (this.root) this.root.dataset['boot'] = 'false'; }, T.motion.bootClear);
    if (app) {
      this.showView(app, true);
    } else {
      this.showView('locked', true);
      this.bannerPending = true;
    }
    emitHud({ type: 'phone', open: true });
  }

  close(): void {
    if (!this.root) return;
    this.openState = false;
    this.root.dataset['open'] = 'false';
    this.hideBanner();
    this.renderSearch('', true);
    this.searchInput?.blur();
    this.host.stow?.();
    emitHud({ type: 'phone', open: false });
    // 归还焦点：打开前在哪就回哪；否则把留在手机里的焦点放掉（隐藏元素不能持有焦点）。
    const back = this.returnFocus;
    this.returnFocus = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
    else if (this.root.contains(this.doc.activeElement)) (this.doc.activeElement as HTMLElement).blur();
  }

  showView(view: PhoneView, animate = true): void {
    const element = this.views[view];
    if (!element) return;
    if (this.openState) emitHud({ type: 'view', view });
    // 只有浅色地图需要反转状态栏；桌面/锁屏/AIO 都保持白字。
    if (this.root) {
      this.root.dataset['light'] = String(view === 'map');
      this.root.dataset['view'] = view;
    }
    this.viewName = view;
    if (view !== 'map') this.renderSearch('', false);
    if (view !== 'map') this.setSheet(false);
    this.setControlCenter(false);
    for (const [name, node] of Object.entries(this.views)) {
      const active = name === view;
      if (node) {
        node.dataset['active'] = String(active);
        node.inert = !active;
      }
      // 只清非活动视图的放大原点；活动视图的 --ox/--oy 是 openFromIcon 刚写的，清了就变成从屏幕中心放大。
      if (!active) {
        node?.style.removeProperty('--ox');
        node?.style.removeProperty('--oy');
      }
    }
    if (animate) {
      element.dataset['zoom'] = 'true';
      window.setTimeout(() => { delete element.dataset['zoom']; }, T.motion.appInClear);
    }
    if (view === 'map') {
      const player = this.host.player();
      this.mapCenter = { x: player.x, z: player.z };
      this.recomputeRoute();
      this.drawMap();
      this.refreshMapCard();
    }
    if (view === 'aio') this.openAio();
    if (view === 'home' && this.bannerPending) {
      this.bannerPending = false;
      window.setTimeout(() => {
        if (this.openState && this.viewName === 'home') this.showBanner('AIO', '有 2 条新消息，打开 AIO 查看');
      }, T.motion.appInClear);
    }
    if (this.openState) this.focusView(element);
  }

  /** 切视图后把焦点放进新视图（键盘用户不会停在已隐藏的按钮上）。 */
  private focusView(element: HTMLElement): void {
    const target = element.matches('[tabindex]') ? element : focusables(element)[0];
    // focusVisible:false：程序把焦点放进新视图只是为了读屏/后续 Tab，不该亮一圈蓝环
    // （实测 Enter 解锁后「地图」图标上挂着焦点环）。用户真按 Tab 时 :focus-visible 照常显示。
    target?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
  }

  /** Tab / Shift+Tab 在手机内循环（模态对话框的焦点陷阱）。 */
  private trapTab(event: KeyboardEvent): void {
    if (!this.root) return;
    const items = focusables(this.root);
    if (!items.length) { event.preventDefault(); return; }
    const first = items[0]!, last = items[items.length - 1]!;
    const active = this.doc.activeElement as HTMLElement | null;
    const inside = !!active && this.root.contains(active);
    if (event.shiftKey && (!inside || active === first)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (!inside || active === last)) { event.preventDefault(); first.focus(); }
  }

  private openFromIcon(view: AppId, icon: HTMLElement): void {
    const screen = this.screen?.getBoundingClientRect();
    const rect = icon.getBoundingClientRect();
    const element = this.views[view];
    if (screen && element) {
      const ox = `${((rect.left + rect.width / 2 - screen.left) / screen.width) * 100}%`;
      const oy = `${((rect.top + rect.height / 2 - screen.top) / screen.height) * 100}%`;
      element.style.setProperty('--ox', ox);
      element.style.setProperty('--oy', oy);
      this.iconOrigin[view] = { x: ox, y: oy };
    }
    this.showView(view, true);
  }

  private homebar(): void {
    if (this.viewName === 'map' || this.viewName === 'aio' || this.viewName === 'settings') this.closeToHome();
    else if (this.viewName === 'home') this.showView('locked');
  }

  /** 关闭 App：从图标位置缩回去（iOS 的"回到主屏"观感）。 */
  private closeToHome(): void {
    if (this.viewName !== 'map' && this.viewName !== 'aio' && this.viewName !== 'settings') { this.showView('home'); return; }
    const element = this.views[this.viewName];
    const origin = this.iconOrigin[this.viewName];
    if (element && origin) {
      element.style.setProperty('--ox', origin.x);
      element.style.setProperty('--oy', origin.y);
      element.dataset['close'] = 'true';
      window.setTimeout(() => {
        delete element.dataset['close'];
        this.showView('home', false);
      }, T.motion.appOutSwap);
      return;
    }
    this.showView('home');
  }

  private setControlCenter(on: boolean): void {
    this.controlCenterOpen = on;
    if (on) this.syncTiles();
    if (this.cc) {
      this.cc.dataset['on'] = String(on);
      // 收起时整块 inert：Tab 不会走进看不见的开关。
      this.cc.inert = !on;
      this.cc.setAttribute('aria-hidden', String(!on));
      if (on) this.cc.querySelector<HTMLElement>('.tile')?.focus({ preventScroll: true });
    }
  }

  /** 控制中心开关：切换后同步按钮态。 */
  toggleTile(key: CcTile): void {
    if (key === 'prompts') this.setSetting('prompts', this.settingsValues.prompts === 'off' ? 'on' : 'off');
    else if (key === 'route') this.setSetting('route', this.settingsValues.route === 'off' ? 'on' : 'off');
    else if (key === 'dnd') {
      this.dnd = !this.dnd;
      if (this.dnd) this.hideBanner();
    } else if (key === 'night') this.host.setNight?.(!this.host.isNight?.());
    this.syncTiles();
  }

  private syncTiles(): void {
    const on: Record<CcTile, boolean> = {
      route: this.settingsValues.route !== 'off',
      prompts: this.settingsValues.prompts !== 'off',
      dnd: this.dnd,
      night: this.host.isNight?.() ?? false,
    };
    for (const button of this.cc?.querySelectorAll<HTMLElement>('.tile') ?? []) {
      const value = on[button.dataset['toggle'] as CcTile] ?? false;
      button.dataset['on'] = String(value);
      button.setAttribute('aria-pressed', String(value));
    }
    if (this.ccRange) this.ccRange.value = this.settingsValues.textSize === 'large' ? '1' : '0';
    if (this.ccWhere) this.ccWhere.textContent = this.nearestLabel(this.host.player().x, this.host.player().z);
  }

  private setSheet(on: boolean): void {
    this.sheetOpen = on;
    const card = this.sheetModes?.closest('.mapcard');
    card?.setAttribute('data-open', String(on));
    card?.setAttribute('aria-expanded', String(on));
    this.refreshMapCard();
  }

  private setRouteMode(mode: 'walk' | 'drive' | 'transit'): void {
    this.routeMode = mode;
    for (const button of this.sheetModes?.querySelectorAll<HTMLElement>('.mode') ?? []) {
      button.dataset['on'] = String(button.dataset['mode'] === mode);
      button.setAttribute('aria-pressed', String(button.dataset['mode'] === mode));
    }
    this.refreshMapCard();
    this.drawMap();
  }

  private buildControlCenter(doc: Document): HTMLElement {
    const cc = doc.createElement('div');
    cc.className = 'cc';
    cc.dataset['on'] = 'false';
    cc.setAttribute('aria-label', '控制中心');
    cc.setAttribute('aria-hidden', 'true');
    cc.inert = true;
    cc.addEventListener('click', event => { if (event.target === cc) this.setControlCenter(false); });

    // 开关都接真功能（试玩：原来的 Wi-Fi/蓝牙/飞行/专注只是摆设）。
    // 「导航线」「交互提示」「时段」直接改游戏；「勿扰」挡住横幅。状态来自同一份设置/宿主，不各存一份。
    const grid = doc.createElement('div');
    grid.className = 'grid4';
    const tiles: { key: CcTile; label: string; icon: string }[] = [
      { key: 'route', label: '导航线', icon: '⇢' },
      { key: 'prompts', label: '交互提示', icon: 'E' },
      { key: 'dnd', label: '勿扰模式', icon: '☾' },
      { key: 'night', label: '夜景', icon: '✦' },
    ];
    for (const { key, label, icon } of tiles) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'tile';
      button.dataset['toggle'] = key;
      const ic = doc.createElement('span');
      ic.className = 'ic';
      ic.textContent = icon;
      const text = doc.createElement('b');
      text.textContent = label;
      button.append(ic, text);
      button.addEventListener('click', () => this.toggleTile(key));
      grid.append(button);
    }

    const slider = doc.createElement('div');
    slider.className = 'slider';
    const label = doc.createElement('label');
    label.textContent = '界面字号';
    const range = doc.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '1';
    range.step = '1';
    range.value = this.settingsValues.textSize === 'large' ? '1' : '0';
    range.setAttribute('aria-label', '界面字号');
    range.addEventListener('input', () => this.setSetting('textSize', range.value === '1' ? 'large' : 'normal'));
    slider.append(label, range);
    this.ccRange = range;

    const music = doc.createElement('div');
    music.className = 'music';
    const cover = doc.createElement('div');
    cover.className = 'cover';
    const body = doc.createElement('div');
    const strong = doc.createElement('b');
    strong.textContent = '当前位置';
    const sub = doc.createElement('span');
    sub.className = 'cc-where';
    sub.textContent = '—';
    body.append(strong, sub);
    music.append(cover, body);
    this.ccWhere = sub;
    const hint = doc.createElement('p');
    hint.className = 'cc-hint';
    hint.textContent = '点空白处或按 Esc 收起';

    cc.append(grid, slider, music, hint);
    return cc;
  }

  private buildStatus(doc: Document): HTMLElement {
    const status = doc.createElement('div');
    status.className = 'status';
    const time = doc.createElement('span');
    time.className = 'time';
    time.textContent = clockText();
    const right = doc.createElement('div');
    right.className = 'right';
    const signal = doc.createElement('span');
    signal.className = 'signal';
    for (let index = 0; index < 4; index++) signal.append(doc.createElement('i'));
    const battery = doc.createElement('i');
    battery.className = 'battery';
    right.append(signal, battery);
    status.append(time, right);
    return status;
  }

  private buildLock(doc: Document): HTMLElement {
    const lock = doc.createElement('div');
    lock.className = 'view lock';
    lock.setAttribute('role', 'button');
    lock.setAttribute('aria-label', '锁屏，按 Enter 解锁');
    lock.tabIndex = 0;
    const date = doc.createElement('div');
    date.className = 'date';
    date.textContent = dateText();
    const clock = doc.createElement('div');
    clock.className = 'clock';
    clock.textContent = clockText();
    const notes = doc.createElement('div');
    notes.className = 'notes';
    this.lockNotes?.dispose();
    // T-036：锁屏默认不显示通知；来消息时最多 1 条、3 秒后淡出。
    this.lockNotes = new LockNotes(doc, { maxVisible: 1, autoHideMs: T.motion.noteHold });
    this.lockNotes.mount(notes);
    this.lockNotes.set([]);
    // 通知区里的点按/拖动不冒泡到锁屏：否则点一下想展开分组，锁屏就当成"轻点解锁"了。
    notes.addEventListener('click', event => event.stopPropagation());
    notes.addEventListener('pointerdown', event => event.stopPropagation());
    const hint = doc.createElement('div');
    hint.className = 'hint';
    hint.textContent = '轻点或按 Enter 解锁';
    lock.append(date, clock, notes, hint);
    lock.addEventListener('click', () => this.showView('home'));
    // 上滑解锁：与点击并行（iOS 两种都支持）。阈值 60px，避免误触。
    lock.addEventListener('pointerdown', event => { this.gesture = { kind: 'lock', y: event.clientY }; });
    return lock;
  }

  /** 桌面：一行 App 图标，其余留白（T-036 回到 3ad24de 的极简；大小组件与 Dock 背板已移除）。 */
  private buildHome(doc: Document): HTMLElement {
    const home = doc.createElement('div');
    home.className = 'view home';
    const apps = doc.createElement('div');
    apps.className = 'apps';
    for (const item of APPS) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'app-icon';
      button.dataset['app'] = item.app;
      const glyph = doc.createElement('span');
      glyph.className = 'glyph';
      glyph.setAttribute('aria-hidden', 'true');
      button.setAttribute('aria-label', `打开${item.label}`);
      glyph.textContent = item.glyph;
      const label = doc.createElement('span');
      label.textContent = item.label;
      button.append(glyph, label);
      button.addEventListener('click', () => this.openFromIcon(item.app, button));
      apps.append(button);
    }
    const hint = doc.createElement('p');
    hint.className = 'home-hint';
    hint.textContent = '从右上角往下拉，打开控制中心';
    const grab = doc.createElement('div');
    grab.className = 'cc-grab';
    grab.setAttribute('aria-hidden', 'true');
    grab.addEventListener('pointerdown', event => { this.gesture = { kind: 'cc', y: event.clientY }; });
    // 点一下把手也能打开（鼠标用户不一定会"下拉"）
    grab.addEventListener('click', () => this.setControlCenter(true));
    const handle = doc.createElement('i');
    handle.className = 'cc-handle';
    grab.append(handle);
    home.append(grab, apps, hint);
    return home;
  }


  private buildMapApp(doc: Document): HTMLElement {
    const view = doc.createElement('div');
    view.className = 'view appview mapview';
    const wrap = doc.createElement('div');
    wrap.className = 'mapwrap';
    const canvas = doc.createElement('canvas');
    const bar = doc.createElement('div');
    bar.className = 'mapbar';
    const back = doc.createElement('button');
    back.type = 'button';
    back.className = 'iconbtn';
    back.textContent = '‹';
    back.setAttribute('aria-label', '返回桌面');
    back.addEventListener('click', () => this.showView('home'));
    const search = doc.createElement('input');
    search.type = 'search';
    search.className = 'search';
    search.placeholder = '搜索地标';
    search.setAttribute('aria-label', '搜索地标');
    search.addEventListener('input', () => this.renderSearch(search.value));
    search.addEventListener('keydown', event => {
      if (event.code === 'Enter') { event.preventDefault(); this.pickSearch(0); }
    });
    bar.append(back, search);
    const results = doc.createElement('div');
    results.className = 'results';
    results.setAttribute('role', 'listbox');
    results.hidden = true;
    this.searchInput = search;
    this.searchResults = results;
    const badge = doc.createElement('div');
    badge.className = 'mapbadge';
    badge.hidden = true;
    const controls = doc.createElement('div');
    controls.className = 'mapctl';
    const zoomIn = doc.createElement('button');
    zoomIn.type = 'button';
    zoomIn.textContent = '+';
    zoomIn.setAttribute('aria-label', '放大地图');
    const zoomOut = doc.createElement('button');
    zoomOut.type = 'button';
    zoomOut.textContent = '−';
    zoomOut.setAttribute('aria-label', '缩小地图');
    const locate = doc.createElement('button');
    locate.type = 'button';
    locate.textContent = '◎';
    locate.setAttribute('aria-label', '回到我的位置');
    controls.append(zoomIn, zoomOut, locate);
    const card = doc.createElement('div');
    card.className = 'mapcard';
    const grow = doc.createElement('div');
    grow.className = 'grow';
    const cardTitle = doc.createElement('b');
    cardTitle.textContent = '点击地图设置目的地';
    const cardMeta = doc.createElement('span');
    cardMeta.textContent = '或在上方搜索地标';
    grow.append(cardTitle, cardMeta);
    const clear = doc.createElement('button');
    clear.type = 'button';
    clear.textContent = '清除';
    clear.addEventListener('click', () => {
      this.host.clearWaypoint();
      this.route = null;
      this.drawMap();
      this.refreshMapCard();
    });
    const modes = doc.createElement('div');
    modes.className = 'modes';
    for (const [mode, label] of [['walk', '步行'], ['drive', '驾车'], ['transit', '公交']] as const) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'mode';
      button.dataset['mode'] = mode;
      button.dataset['on'] = String(mode === this.routeMode);
      button.setAttribute('aria-pressed', String(mode === this.routeMode));
      const strong = doc.createElement('b');
      strong.textContent = label;
      const span = doc.createElement('span');
      span.textContent = '—';
      button.append(strong, span);
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.setRouteMode(mode);
      });
      modes.append(button);
    }
    const start = doc.createElement('button');
    start.type = 'button';
    start.className = 'start';
    start.textContent = '开始导航';
    start.addEventListener('click', event => {
      event.stopPropagation();
      if (!this.host.waypoint()) return;
      // 开始导航 = 收起手机回到街上，地面上那条蓝线就是导航（雷达已去掉，用户拍板）。
      emitHud({ type: 'navigate', active: true }); // 顶部转向提示条（city/ui/follow.ts）订阅
      this.close();
    });
    this.startButton = start;
    card.append(grow, clear, modes, start);
    card.addEventListener('click', () => this.setSheet(!this.sheetOpen));
    card.setAttribute('role', 'button');
    card.setAttribute('aria-expanded', 'false');
    card.setAttribute('aria-label', '路线卡片，展开出行方式');
    card.tabIndex = 0;
    card.addEventListener('keydown', event => {
      if (event.target !== card) return;
      if (event.code === 'Enter' || event.code === 'Space') { event.preventDefault(); this.setSheet(!this.sheetOpen); }
    });
    this.sheetModes = modes;
    wrap.append(canvas, bar, results, badge, controls, card);
    view.append(wrap);
    zoomIn.addEventListener('click', () => this.zoomBy(1.35));
    zoomOut.addEventListener('click', () => this.zoomBy(1 / 1.35));
    locate.addEventListener('click', () => {
      const player = this.host.player();
      this.mapCenter = { x: player.x, z: player.z };
      this.drawMap();
    });
    this.bindMapPointer(canvas);
    this.mapCanvas = canvas;
    this.mapCardTitle = cardTitle;
    this.mapCardMeta = cardMeta;
    return view;
  }

  /** 设置 App（P 直达）：交互提示 / 界面字号 / 恢复默认。iOS 设置的分组列表口径。 */
  private buildDeliveryApp(doc: Document): HTMLElement {
    const view = doc.createElement('div');
    view.className = 'view appview deliveryview';
    const wrap = doc.createElement('div');
    wrap.className = 'setwrap';
    const head = doc.createElement('div');
    head.className = 'sethead';
    const back = doc.createElement('button');
    back.type = 'button';
    back.className = 'setback';
    back.textContent = '‹';
    back.setAttribute('aria-label', '返回桌面');
    back.addEventListener('click', () => this.showView('home'));
    const title = doc.createElement('h2');
    title.textContent = '外卖';
    head.append(back, title);
    const lifeHeader = doc.createElement('p');
    lifeHeader.className = 'delivery-life-header';
    const current = doc.createElement('p');
    current.className = 'delivery-current';
    const records = doc.createElement('ul');
    records.className = 'results delivery-records';
    const actions = doc.createElement('div');
    actions.className = 'delivery-actions';
    // T-135：华强北首版就是一张手机卡（不新增图标、不做场景、不伪造档口）。
    const lifeCard = doc.createElement('section');
    lifeCard.className = 'delivery-life';
    lifeCard.hidden = true;
    const lifeTitle = doc.createElement('div');
    lifeTitle.className = 'delivery-life-title';
    lifeTitle.textContent = '周末去华强北';
    const lifeChoices = doc.createElement('div');
    lifeChoices.className = 'delivery-actions';
    const lifeButtons: HTMLButtonElement[] = ['stock', 'haggle'].map(choice => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'delivery-action';
      button.dataset['choice'] = choice;
      button.textContent = choice === 'stock' ? '进货 ¥200' : '砍价';
      button.addEventListener('click', () => {
        const outcome = this.lifeCard?.choose(choice as 'stock' | 'haggle') ?? null;
        if (!outcome) {
          lifeResult.textContent = choice === 'stock' ? '钱不够，先去跑两单' : '这周没货可砍';
          return;
        }
        lifeResult.textContent = `${choice === 'stock' ? '进货' : '砍价'} · 收入 ¥${outcome.income} · 现有 ¥${outcome.money} · 心情 ${outcome.mood}`;
        this.renderDelivery();
      });
      return button;
    });
    lifeChoices.append(...lifeButtons);
    const lifeResult = doc.createElement('p');
    lifeResult.className = 'delivery-life-result';
    lifeCard.append(lifeTitle, lifeChoices, lifeResult);
    wrap.append(head, lifeHeader, current, actions, lifeCard, records);
    view.append(wrap);
    this.deliveryView = { current, records, actions, lifeHeader, lifeCard, lifeResult, lifeButtons };
    this.renderDelivery();
    return view;
  }

  private renderDelivery(): void {
    if (!this.deliveryView) return;
    const { current, records, actions } = this.deliveryView;
    this.renderLifeCard();
    const doc = this.doc;
    const state = this.deliveryApp.state;
    current.textContent = state.current
      ? `${state.current.order.merchant.name} → ${state.current.order.address.name}`
      : '暂无订单';
    // T-133：没有进行中的单给「接单」，刚接单还没取餐给「弃单」。动作由 main 注入（DeliveryGame）；
    // 没有注入时按钮禁用——T-129 的只读页面与它的验收断言照常成立。
    const action = (label: string, run: () => boolean, enabled: boolean): HTMLButtonElement => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'delivery-action';
      button.textContent = label;
      button.disabled = !enabled;
      button.addEventListener('click', () => {
        if (!enabled) return;
        if (run()) this.renderDelivery();
      });
      return button;
    };
    // 上一单送达/弃单后 DeliveryAppModel 仍保留 current（记录用），所以「接单」也要在这两个
    // 终态出现；只有 accepted/picked（进行中）才给「弃单」，且只在未取餐时可点。
    const phase = state.current?.phase ?? null;
    const canAccept = phase === null || phase === 'delivered' || phase === 'abandoned';
    const controller = this.deliveryActions;
    if (canAccept) {
      actions.replaceChildren(action('接单', () => controller?.accept() ?? false, Boolean(controller)));
    } else {
      actions.replaceChildren(action('弃单', () => controller?.abandon() ?? false,
        Boolean(controller) && phase === 'accepted'));
    }
    records.replaceChildren(...state.records.map(record => {
      const item = doc.createElement('li');
      item.textContent = `${record.merchant} → ${record.address} · ${record.outcome === 'delivered' ? `¥${record.income}` : '弃单'}`;
      return item;
    }));
  }

  /** T-135：顶栏时刻 + 华强北卡的可用状态；结果行由点击写。 */
  private renderLifeCard(): void {
    const view = this.deliveryView;
    if (!view) return;
    const controller = this.lifeCard;
    view.lifeHeader.textContent = controller ? controller.header() : '';
    view.lifeHeader.hidden = !controller;
    view.lifeCard.hidden = !controller;
    for (const button of view.lifeButtons) button.disabled = !controller;
  }

  /** T-135：注入主线生活卡（main 的 Mainline）；null = 隐藏整块，T-129 的只读页面不变。 */
  setLifeCard(controller: LifeCardController | null): void {
    this.lifeCard = controller;
    this.renderDelivery();
  }

  /** T-135：锁屏通知（周租/欠租）；由 main 按主线时钟算好后推进来。 */
  setLifeNotes(notes: LockNote[]): void {
    this.lockNotes?.set(notes);
  }

  /** T-074：手机收集册（只读 localStorage；数据由 runtime 拉 plaques 同目录的 collect 文件）。 */
  setCollect(cards: readonly { id: string; title: string; text: string }[]): void {
    this.collectCards = cards;
    this.refreshCollectBook();
  }

  private refreshCollectBook(): void {
    const button = this.collectButton;
    const list = this.collectList;
    if (!button || !list) return;
    const done = loadCollected(safeStorage() ?? undefined);
    const picked = this.collectCards.filter(card => done.has(card.id));
    button.textContent = `已收集 ${picked.length}/${this.collectCards.length}`;
    if (picked.length === 0) {
      const row = this.doc.createElement('p');
      row.className = 'setcollectitem';
      row.textContent = '还没有收集';
      list.replaceChildren(row);
      return;
    }
    list.replaceChildren(...picked.map(card => {
      const row = this.doc.createElement('p');
      row.className = 'setcollectitem';
      row.textContent = `${card.title}：${card.text}`;
      return row;
    }));
  }

  private buildSettingsApp(doc: Document): HTMLElement {
    const view = doc.createElement('div');
    view.className = 'view appview settingsview';
    const wrap = doc.createElement('div');
    wrap.className = 'setwrap';
    const head = doc.createElement('div');
    head.className = 'sethead';
    const back = doc.createElement('button');
    back.type = 'button';
    back.className = 'setback';
    back.textContent = '‹';
    back.setAttribute('aria-label', '返回桌面');
    back.addEventListener('click', () => this.showView('home'));
    const title = doc.createElement('h2');
    title.textContent = '设置';
    head.append(back, title);
    wrap.append(head);
    // T-074：收集册（极简：一行进度 + 点开纯文字列表；不新增 App 图标）。
    const collectButton = doc.createElement('button');
    collectButton.type = 'button';
    collectButton.className = 'setreplay';
    collectButton.textContent = '已收集 0/10';
    collectButton.setAttribute('aria-expanded', 'false');
    const collectList = doc.createElement('div');
    collectList.className = 'setcollectlist';
    collectList.hidden = true;
    collectButton.addEventListener('click', () => {
      collectList.hidden = !collectList.hidden;
      collectButton.setAttribute('aria-expanded', String(!collectList.hidden));
    });
    const collectGroup = doc.createElement('div');
    collectGroup.className = 'setgroup';
    collectGroup.append(collectButton, collectList);
    wrap.append(collectGroup);
    this.collectButton = collectButton;
    this.collectList = collectList;
    // 分组（T-008 · haiku-1）：标题来自 schema 的 group 字段，界面只负责按 groupedSchema() 画。
    for (const section of groupedSchema()) {
      const heading = doc.createElement('div');
      heading.className = 'setsection';
      heading.textContent = section.group;
      wrap.append(heading);
      for (const spec of section.items) {
        const group = doc.createElement('div');
        group.className = 'setgroup';
        const label = doc.createElement('div');
        label.className = 'setlabel';
        label.textContent = spec.label;
        const seg = doc.createElement('div');
        seg.className = 'setseg';
        seg.setAttribute('role', 'radiogroup');
        seg.setAttribute('aria-label', spec.label);
        for (const option of spec.options) {
          const button = doc.createElement('button');
          button.type = 'button';
          button.setAttribute('role', 'radio');
          button.dataset['key'] = spec.key;
          button.dataset['value'] = option.value;
          button.textContent = option.label;
          button.addEventListener('click', () => this.setSetting(spec.key, option.value));
          seg.append(button);
        }
        const hint = doc.createElement('p');
        hint.className = 'sethint';
        hint.textContent = spec.hint;
        group.append(label, seg, hint);
        wrap.append(group);
      }
    }
    const reset = doc.createElement('button');
    reset.type = 'button';
    reset.className = 'setreset';
    reset.textContent = '恢复默认';
    reset.addEventListener('click', () => { this.settingsValues = defaultSettings(); this.applySettings(true); });
    const keys = doc.createElement('p');
    keys.className = 'sethint setkeys';
    keys.textContent = 'V 手机　Tab 地图　P 设置　Esc 返回';
    const replay = doc.createElement('button');
    replay.type = 'button';
    replay.className = 'setreplay';
    replay.textContent = '重新播放新手引导';
    replay.addEventListener('click', () => {
      this.close();
      window.dispatchEvent(new CustomEvent('aio-onboarding-restart'));
    });
    wrap.append(replay, reset, keys);
    view.append(wrap);
    return view;
  }

  /** 改一项设置：存储 + 回调宿主 + 刷新按钮态。 */
  setSetting(key: SettingKey, value: string): void {
    const spec = SETTINGS_SCHEMA.find(item => item.key === key);
    if (!spec || !spec.options.some(option => option.value === value)) return;
    this.settingsValues = { ...this.settingsValues, [key]: value };
    this.applySettings(true);
  }

  private applySettings(save = false): void {
    if (save) saveSettings(this.settingsStorage, this.settingsValues);
    this.host.applySettings?.(this.settingsValues);
    this.doc.documentElement.dataset['hudText'] = this.settingsValues.textSize;
    for (const button of this.views['settings']?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []) {
      const on = this.settingsValues[button.dataset['key'] as SettingKey] === button.dataset['value'];
      button.setAttribute('aria-checked', String(on));
      button.tabIndex = on ? 0 : -1;
    }
  }

  /** 地图搜索：按名字（含子串）筛地标，同名只留最近一栋，最多 8 条。 */
  private renderSearch(query: string, clearInput = false): void {
    const list = this.searchResults;
    if (!list) return;
    if (clearInput && this.searchInput) this.searchInput.value = '';
    const q = query.trim().toLowerCase();
    list.replaceChildren();
    if (!q) { this.searchHits = []; list.hidden = true; return; }
    const player = this.host.player();
    this.searchHits = (this.map?.landmarks ?? [])
      .filter(item => item.name.toLowerCase().includes(q))
      .map(item => ({ ...item, d: Math.hypot(item.x - player.x, item.z - player.z) }))
      .sort((a, b) => a.d - b.d)
      .filter((item, index, all) => all.findIndex(other => other.name === item.name) === index)
      .slice(0, 8);
    list.hidden = false;
    if (!this.searchHits.length) {
      const empty = this.doc.createElement('div');
      empty.className = 'empty';
      empty.textContent = '没有匹配的地标';
      list.append(empty);
      return;
    }
    this.searchHits.forEach((hit, index) => {
      const button = this.doc.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'option');
      const name = this.doc.createElement('b');
      name.textContent = hit.name;
      const dist = this.doc.createElement('span');
      dist.textContent = formatDistance(Math.hypot(hit.x - player.x, hit.z - player.z));
      button.append(name, dist);
      button.addEventListener('click', () => this.pickSearch(index));
      list.append(button);
    });
  }

  private pickSearch(index: number): void {
    const hit = this.searchHits[index];
    if (!hit) return;
    this.host.setWaypoint(hit.x, hit.z, hit.name);
    emitHud({ type: 'waypoint', label: hit.name });
    this.mapCenter = { x: hit.x, z: hit.z };
    this.renderSearch('', true);
    this.searchInput?.blur();
    this.recomputeRoute();
    this.drawMap();
    this.refreshMapCard();
  }

  private buildAioApp(doc: Document): HTMLElement {
    const view = doc.createElement('div');
    view.className = 'view appview';
    const wrap = doc.createElement('div');
    wrap.className = 'aiowrap';
    const loading = doc.createElement('div');
    loading.className = 'aioload';
    loading.dataset['on'] = 'true';
    wrap.append(loading);
    view.append(wrap);

    const bar = doc.createElement('div');
    bar.className = 'mapbar';
    const back = doc.createElement('button');
    back.type = 'button';
    back.className = 'iconbtn';
    back.textContent = '‹';
    back.setAttribute('aria-label', '返回桌面');
    back.addEventListener('click', () => this.showView('home'));
    bar.append(back);
    wrap.append(bar);
    if (this.root) this.root.dataset['light'] = 'false';

    this.aioWrap = wrap;
    this.aioLoad = loading;
    return view;
  }

  private openAio(): void {
    if (this.aioState === 'ready' || this.aioState === 'loading') return;
    this.aioState = 'loading';
    this.renderAioLoad();
    // HEAD 探活：后端没起时直接进回退卡，不创建 iframe（避免一个 502 白页）。
    fetch(new URL('/aio/', document.baseURI).href, { method: 'HEAD', credentials: 'same-origin' })
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        this.createAioFrame();
      })
      .catch(() => this.aioFallback());
  }

  private createAioFrame(): void {
    if (this.aioFrame || !this.aioWrap) return;
    const frame = this.doc.createElement('iframe');
    frame.src = new URL('/aio/', document.baseURI).href;
    frame.title = 'AIO 聊天客户端';
    frame.setAttribute('allow', 'microphone; clipboard-write');
    frame.addEventListener('load', () => {
      if (this.aioTimer !== null) window.clearTimeout(this.aioTimer);
      this.aioTimer = null;
      this.aioState = 'ready';
      this.renderAioLoad();
    });
    this.aioWrap.insertBefore(frame, this.aioWrap.firstChild);
    this.aioFrame = frame;
    // 8s 还没 load：给回退（不是白屏）。iframe 的 load 在多数错误页也会触发，
    // 所以真正的"没起来"靠上面的 HEAD 探测兜底，这里只处理"卡住"。
    this.aioTimer = window.setTimeout(() => {
      if (this.aioState !== 'ready') this.aioFallback();
    }, 8000);
  }

  private aioFallback(): void {
    if (this.aioTimer !== null) window.clearTimeout(this.aioTimer);
    this.aioTimer = null;
    this.aioState = 'fallback';
    this.renderAioLoad();
  }

  private renderAioLoad(): void {
    const loading = this.aioLoad;
    if (!loading) return;
    loading.replaceChildren();
    if (this.aioState === 'ready') {
      loading.dataset['on'] = 'false';
      return;
    }
    loading.dataset['on'] = 'true';
    if (this.aioState === 'loading') {
      const spinner = this.doc.createElement('div');
      spinner.className = 'spinner';
      const text = this.doc.createElement('p');
      text.textContent = '正在打开 AIO…';
      loading.append(spinner, text);
      return;
    }
    const card = this.doc.createElement('div');
    card.className = 'card';
    const strong = this.doc.createElement('b');
    strong.textContent = '暂时连不上 AIO';
    const text = this.doc.createElement('span');
    text.textContent = '聊天服务这会儿没有响应，可以稍后重试。城市和地图不受影响。';
    // 开发提示不放在玩家看得到的地方：鼠标悬停才显示。
    card.title = '开发环境：在仓库根目录运行 npm run dev 并启动本地数据库（见 docs/交接-2026-11-24-手机UI与3D前端.md §1.2）';
    const row = this.doc.createElement('div');
    row.className = 'row';
    const retry = this.doc.createElement('button');
    retry.type = 'button';
    retry.className = 'primary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (this.aioFrame) { this.aioFrame.remove(); this.aioFrame = null; }
      this.aioState = 'idle';
      this.openAio();
    });
    const home = this.doc.createElement('button');
    home.type = 'button';
    home.textContent = '返回桌面';
    home.addEventListener('click', () => this.showView('home'));
    row.append(retry, home);
    card.append(strong, text, row);
    loading.append(card);
  }

  private bindMapPointer(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', event => {
      canvas.setPointerCapture(event.pointerId);
      this.drag = { x: event.clientX, y: event.clientY, cx: this.mapCenter.x, cz: this.mapCenter.z, moved: false };
    });
    canvas.addEventListener('pointermove', event => {
      if (!this.drag) return;
      const dx = event.clientX - this.drag.x, dy = event.clientY - this.drag.y;
      if (Math.hypot(dx, dy) > 4) this.drag.moved = true;
      if (!this.drag.moved) return;
      this.mapCenter = { x: this.drag.cx - dx / this.mapScale, z: this.drag.cz - dy / this.mapScale };
      this.drawMap();
    });
    canvas.addEventListener('pointerup', event => {
      const drag = this.drag;
      this.drag = null;
      if (!drag || drag.moved) return;
      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left - rect.width / 2;
      const sy = event.clientY - rect.top - rect.height / 2;
      const x = this.mapCenter.x + sx / this.mapScale;
      const z = this.mapCenter.z + sy / this.mapScale;
      const label = this.nearestLabel(x, z);
      this.host.setWaypoint(x, z, label);
      emitHud({ type: 'waypoint', label });
      this.recomputeRoute();
      this.drawMap();
      this.refreshMapCard();
    });
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      this.zoomBy(event.deltaY < 0 ? 1.12 : 1 / 1.12);
    }, { passive: false });
  }

  private nearestLabel(x: number, z: number): string {
    let best = { name: this.map ? '街上' : '地图选点', distance: 260 };
    for (const landmark of this.map?.landmarks ?? []) {
      const distance = Math.hypot(landmark.x - x, landmark.z - z);
      if (distance < best.distance) best = { name: landmark.name, distance };
    }
    return best.name;
  }

  private zoomBy(factor: number): void {
    this.mapScale = Math.max(0.06, Math.min(1.4, this.mapScale * factor));
    this.drawMap();
  }

  private recomputeRoute(): void {
    if (!this.graph || !this.map) { this.route = null; return; }
    const target = this.host.waypoint();
    if (!target) { this.route = null; return; }
    const player = this.host.player();
    this.routeAnchor = { x: player.x, z: player.z };
    this.route = this.graph.route(player.x, player.z, target.x, target.z);
  }

  private refreshMapCard(): void {
    const target = this.host.waypoint();
    if (!this.mapCardTitle || !this.mapCardMeta) return;
    if (this.startButton) {
      this.startButton.disabled = !target;
      this.startButton.textContent = target ? '开始导航 · 地面会出现蓝色路线' : '先选一个目的地';
    }
    if (!target) {
      this.mapCardTitle.textContent = '点击地图设置目的地';
      this.mapCardMeta.textContent = '或在上方搜索地标';
      for (const button of this.sheetModes?.querySelectorAll<HTMLElement>('.mode') ?? []) {
        const span = button.querySelector('span');
        if (span) span.textContent = '—';
      }
      return;
    }
    const player = this.host.player();
    const straight = Math.hypot(target.x - player.x, target.z - player.z);
    this.mapCardTitle.textContent = target.label;
    const minutes = this.route ? travelMinutes(this.route.length, this.routeMode) : null;
    this.mapCardMeta.textContent = this.route
      ? `${modeLabel(this.routeMode)} ${minutes} 分钟 · ${formatDistance(this.route.length)} · 直线 ${formatDistance(straight)}`
      : `直线 ${formatDistance(straight)} · 没有连通的步行路线`;
    // 三种方式各自时长（卡片展开时显示）。
    for (const button of this.sheetModes?.querySelectorAll<HTMLElement>('.mode') ?? []) {
      const mode = (button.dataset['mode'] ?? 'drive') as 'walk' | 'drive' | 'transit';
      const span = button.querySelector('span');
      if (span) span.textContent = this.route ? `${travelMinutes(this.route.length, mode)} 分钟` : '—';
    }
  }

  private drawMap(): void {
    const canvas = this.mapCanvas;
    if (!canvas || !this.map || !this.mapImage) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const hc = hudColors(this.theme);
    ctx.fillStyle = hc.paper;
    ctx.fillRect(0, 0, width, height);
    const scale = this.mapScale * dpr;
    const [minX, minZ] = this.map.bounds;
    const mapPx = (width / 2) - (this.mapCenter.x - minX) * scale;
    const mapPy = (height / 2) - (this.mapCenter.z - minZ) * scale;
    const mPerPx = sourceMetersPerPixel(this.map);
    // 整图 drawImage + 变换：实测（nanshan-wide，60 次摊销）一次约 0.2ms，且与裁剪成 9 参数
    // drawImage 相比只差 ~10%，后者放大时 GPU 边缘采样会变，像素不再与旧版一致——不值得。
    ctx.setTransform(scale / mPerPx, 0, 0, scale / mPerPx, mapPx, mapPy);
    ctx.drawImage(this.mapImage, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.drawStats = { draws: this.drawStats.draws + 1 };
    this.lastDrawKey = this.drawKey();

    const project = (x: number, z: number): [number, number] => [
      width / 2 + (x - this.mapCenter.x) * scale,
      height / 2 + (z - this.mapCenter.z) * scale,
    ];

    if (this.route) {
      ctx.beginPath();
      for (const [index, point] of this.route.points.entries()) {
        const [px, py] = project(point.x, point.z);
        if (index === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      // 驾车 = 统一路线蓝（与雷达/全屏地图同色）；步行/公交保留 Apple 地图的绿/紫区分出行方式。
      strokeRoute(ctx, dpr, this.routeMode === 'walk' ? T.map.routeWalk : this.routeMode === 'transit' ? T.map.routeTransit : hc.route, hc.halo);
    }

    if (this.mapScale > 0.28) {
      ctx.font = `600 ${11 * dpr}px ${T.font.canvas}`;
      ctx.textAlign = 'center';
      // 标签避让（数据按高度排序，高楼优先）：与已放的框相交就只画点，不压字。
      const placed: [number, number, number, number][] = [];
      for (const landmark of this.map.landmarks) {
        const [px, py] = project(landmark.x, landmark.z);
        if (px < -40 || py < -20 || px > width + 40 || py > height + 20) continue;
        ctx.fillStyle = hc.landmark;
        ctx.beginPath();
        ctx.arc(px, py - 2 * dpr, 2.2 * dpr, 0, Math.PI * 2);
        ctx.fill();
        const w = ctx.measureText(landmark.name).width;
        const box: [number, number, number, number] = [px - w / 2 - 3 * dpr, py - 22 * dpr, px + w / 2 + 3 * dpr, py - 4 * dpr];
        if (placed.some(o => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) continue;
        placed.push(box);
        ctx.lineWidth = 3 * dpr;
        ctx.strokeStyle = hc.halo;
        ctx.strokeText(landmark.name, px, py - 8 * dpr);
        ctx.fillStyle = hc.ink;
        ctx.fillText(landmark.name, px, py - 8 * dpr);
      }
      this.labelsDrawn = placed.length;
    }

    const target = this.host.waypoint();
    if (target) {
      const [px, py] = project(target.x, target.z);
      drawPin(ctx, px, py, 8 * dpr, hc.waypoint, hc.halo);
    }

    const player = this.host.player();
    const [px, py] = project(player.x, player.z);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(player.yaw);
    drawPlayerArrow(ctx, dpr, hc.player, hc.halo);
    ctx.restore();

    const barMeters = this.mapScale > 0.7 ? 50 : this.mapScale > 0.3 ? 100 : 500;
    const barPx = barMeters * scale;
    ctx.strokeStyle = hc.ink;
    ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath();
    ctx.moveTo(14 * dpr, height - 60 * dpr);
    ctx.lineTo(14 * dpr + barPx, height - 60 * dpr);
    ctx.stroke();
    ctx.fillStyle = hc.ink;
    ctx.font = `500 ${10.5 * dpr}px ${T.font.mark}`;
    ctx.textAlign = 'left';
    ctx.fillText(formatDistance(barMeters), 14 * dpr, height - 66 * dpr);
  }

  private showBanner(title: string, text: string): void {
    if (this.dnd) return;
    // 锁屏上没有横幅的容身处：消息变成锁屏通知卡（最多 1 条、3 秒淡出）。
    if (this.viewName === 'locked' && this.lockNotes) {
      this.lockNotes.set([{
        id: `lock-${Date.now()}`, app: title === '导航' ? '深' : 'AIO', mark: title === '导航' ? '深' : 'AIO',
        title, text, at: performance.now(),
      }]);
      return;
    }
    if (!this.banner) {
      const banner = this.doc.createElement('div');
      banner.className = 'banner';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');
      banner.dataset['on'] = 'false';
      const mark = this.doc.createElement('span');
      mark.className = 'appmark';
      mark.textContent = 'AIO';
      const body = this.doc.createElement('div');
      body.className = 'body';
      const strong = this.doc.createElement('b');
      const span = this.doc.createElement('span');
      body.append(strong, span);
      banner.append(mark, body);
      banner.addEventListener('click', () => { this.hideBanner(); this.showView('aio'); });
      this.screen?.append(banner);
      this.banner = banner;
    }
    // 必须限定在 .body 里：横幅第一个 <span> 是图标 .appmark，裸 querySelector('span')
    // 会把正文写进图标（实测图标显示「有 2 :」、正文为空）。
    const strong = this.banner.querySelector('.body > b');
    const span = this.banner.querySelector('.body > span');
    const mark = this.banner.querySelector('.appmark');
    if (mark) mark.textContent = title === '导航' ? '◈' : 'AIO';
    if (strong) strong.textContent = title;
    if (span) span.textContent = text;
    if (this.bannerTimer !== null) window.clearTimeout(this.bannerTimer);
    this.banner.dataset['on'] = 'true';
    this.bannerTimer = window.setTimeout(() => this.hideBanner(), T.motion.bannerHold);
  }

  /** 验收用：弹一条横幅（布局断言要真实的横幅元素）。 */
  debugBanner(title: string, text: string): void { this.showBanner(title, text); }

  private hideBanner(): void {
    if (this.bannerTimer !== null) window.clearTimeout(this.bannerTimer);
    this.bannerTimer = null;
    if (this.banner) this.banner.dataset['on'] = 'false';
  }

  private handleKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (!this.openState) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || typing) return;
      // V 手机 / Tab 手机地图 / P 手机设置（地图与设置都只在手机里，用户拍板）。
      const shortcut = event.code === 'KeyV' ? null : event.code === 'Tab' && !event.shiftKey ? 'map'
        : event.code === 'KeyP' && !event.shiftKey ? 'settings' : undefined;
      if (shortcut === undefined) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.open(shortcut ?? undefined);
      return;
    }
    // 输入框里打字：字母键留给输入框（游戏收不到）。Enter 在这里直接处理——手机的监听挂在
    // document 捕获阶段、先于输入框自己的 keydown，又 stopImmediatePropagation 了，输入框收不到
    // （实测：输入「平安」按 Enter 没设上航点，引导卡在第 3 步）。
    if (typing && target === this.searchInput && (event.code === 'Enter' || event.code === 'NumpadEnter')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.pickSearch(0);
      return;
    }
    if (typing && event.code !== 'Escape' && event.code !== 'Tab') {
      event.stopImmediatePropagation();
      return;
    }
    // 打开状态下：Tab 在地图里再按一次 = 收起（与 V 对称）；P 在设置里再按 = 收起。
    // 但键盘用户要用 Tab 在手机里移动焦点：焦点已经在手机里的某个控件上时，Tab 照常走焦点陷阱；
    // 只有焦点在画布/视图本身（刚用 Tab 打开地图、或点过地图）时，Tab 才是"收起"。
    const focusInControl = isInteractive(this.doc.activeElement) && !!this.root?.contains(this.doc.activeElement)
      && !this.doc.activeElement?.classList.contains('view');
    if (!event.repeat && !event.shiftKey && ((event.code === 'Tab' && this.viewName === 'map'
        // 搜索框里有字 = 正在搜索，Tab 收起（试玩：焦点卡在搜索框里收不起）；空框 = 键盘用户在 Tab 走焦点，照常移动。
        && ((target === this.searchInput && !!this.searchInput?.value) || (!typing && !focusInControl)))
      || (event.code === 'KeyP' && this.viewName === 'settings'))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.close();
      return;
    }
    if (event.code === 'Tab') {
      event.stopImmediatePropagation();
      this.trapTab(event);
      return;
    }
    // 焦点在按钮/滑块上时，Space/方向键交给控件本身（按下按钮、拖亮度）；游戏照样收不到。
    const focused = this.doc.activeElement;
    const onControl = isInteractive(focused) && !!this.root?.contains(focused);
    if (GAME_KEYS.has(event.code)) {
      event.stopImmediatePropagation();
      // 方向键在滑块上归控件（调亮度）；其余一律不给游戏也不给浏览器默认行为。
      if (!(onControl && event.code.startsWith('Arrow'))) event.preventDefault();
      // Space 在按钮上：原生是在 keyup 时激活，但游戏键盘层也监听 keyup，靠不住——
      // 在 keydown 就主动点一下（已 preventDefault，不会再触发第二次）。
      if (onControl && event.code === 'Space' && !event.repeat && focused instanceof HTMLElement
        && !(focused instanceof HTMLInputElement)) {
        focused.click();
        return;
      }
    }
    if (event.code === 'Escape') {
      event.stopImmediatePropagation();
      event.preventDefault();
      if (this.controlCenterOpen) { this.setControlCenter(false); return; }
      if (this.sheetOpen) { this.setSheet(false); return; }
      if (this.searchResults && !this.searchResults.hidden) { this.renderSearch('', true); return; }
      if (this.viewName === 'map' || this.viewName === 'aio' || this.viewName === 'settings') this.showView('home');
      else if (this.viewName === 'home') this.showView('locked');
      else this.close();
    } else if (event.code === 'KeyV') {
      event.stopImmediatePropagation();
      this.close();
    } else if ((event.code === 'Enter' || event.code === 'Space') && this.viewName === 'locked'
      && !this.controlCenterOpen) {
      event.stopImmediatePropagation();
      // 必须 preventDefault：showView 会把焦点移到「地图」按钮，Enter 后续的 keypress
      // 会落到新焦点上，等于又点了一次图标（解锁直接打开了地图）。
      event.preventDefault();
      this.showView('home');
    }
  }

  dispose(): void {
    window.removeEventListener('aio-collect', this.onCollectChanged);
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.doc.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('pointerup', this.onPointerUp);
    if (this.clockTimer !== null) window.clearInterval(this.clockTimer);
    if (this.aioTimer !== null) window.clearTimeout(this.aioTimer);
    this.hideBanner();
    this.aioFrame?.remove();
    this.aioFrame = null;
    this.root?.remove();
    this.root = null;
    this.style?.remove();
    this.style = null;
    this.textStyle?.remove();
    this.textStyle = null;
    this.lockNotes?.dispose();
    this.lockNotes = null;
    this.screen = null;
    this.views = {};
    this.mapCanvas = null;
    this.mapImage = null;
    this.graph = null;
    this.map = null;
  }
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, iframe, [tabindex]:not([tabindex="-1"])';

/** 可见且不在 inert 子树里的可聚焦元素（顺序即 Tab 顺序）。 */
function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter(node => !node.closest('[inert]') && node.getClientRects().length > 0);
}

/** 焦点在这些元素上时，Space/方向键归控件（锁屏除外：它的 Space 就是解锁）。 */
function isInteractive(node: Element | null): boolean {
  return !!node && node.matches('button, input, select, textarea, [role="button"]:not(.lock)');
}

function clockText(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function dateText(): string {
  const now = new Date();
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()] ?? '';
  return `${now.getMonth() + 1} 月 ${now.getDate()} 日 ${weekday}`;
}

function modeLabel(mode: 'walk' | 'drive' | 'transit'): string {
  return mode === 'walk' ? '步行' : mode === 'transit' ? '公交' : '驾车';
}

function travelMinutes(meters: number, mode: 'walk' | 'drive' | 'transit'): number {
  const speed = mode === 'walk' ? 1.35 : mode === 'transit' ? 5.5 : 8.3; // m/s
  return Math.max(1, Math.round(meters / speed / 60));
}

function formatDistance(meters: number): string {
  return meters >= 950 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

function sourceMetersPerPixel(map: NavMapData): number {
  const [minX, minZ, maxX, maxZ] = map.bounds;
  return Math.max(Math.max(1, maxX - minX), Math.max(1, maxZ - minZ)) / 2048;
}

/** 浅色底图（保留导出给既有调用方；实现统一在 map-render，雷达/全屏地图/手机同一套画法）。 */
export function renderLightMap(map: NavMapData): HTMLCanvasElement {
  return mapImage(map, 'light');
}
