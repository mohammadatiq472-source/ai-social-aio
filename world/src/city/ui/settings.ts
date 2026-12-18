/**
 * HUD 设置的数据层（2026-11-25）：schema + 存储 + 校验。纯函数，不碰 DOM。
 *
 * 界面在手机「设置」App 里（phone.ts#buildSettingsApp，P 键直达）——用户拍板"地图和设置都移进手机"，
 * 原来的全屏设置浮层已删除。只放已存在部件的开关，不预留空项：
 * - 交互提示：开 / 关（PromptBar.enabled）；
 * - 界面字号：标准 / 大（:root[data-hud-text]）；
 * - 恢复默认。
 * 新部件（字幕等）落地时往 SETTINGS_SCHEMA 加一行，App 自动出现对应项。
 *
 * 存储：localStorage `aio.hud.v1`（只存枚举值，不存身份/内容）；读不到、坏值、旧键（radar）都回默认/丢弃。
 */

export type SettingKey = 'prompts' | 'route' | 'textSize';

export interface SettingOption { value: string; label: string }

/** 设置页的分组标题（iOS 设置口径：同组的项放在一个卡片里）。 */
export type SettingGroup = '显示' | '导航';

export interface SettingSpec {
  key: SettingKey;
  label: string;
  hint: string;
  options: SettingOption[];
  default: string;
  /** 所属分组；缺省时归入最后一组，保证旧的 schema 行不加 group 也能渲染。 */
  group?: SettingGroup;
}

export const SETTINGS_SCHEMA: SettingSpec[] = [
  {
    key: 'prompts', label: '交互提示', hint: '屏幕下方的「[E] 坐下」「走进 …」',
    options: [{ value: 'on', label: '开' }, { value: 'off', label: '关' }],
    default: 'on', group: '导航',
  },
  {
    key: 'route', label: '地面导航线', hint: '有目的地时，在地面上画一条蓝色路线',
    options: [{ value: 'on', label: '开' }, { value: 'off', label: '关' }],
    default: 'on', group: '导航',
  },
  {
    key: 'textSize', label: '界面字号', hint: '交互提示条与手机里的文字',
    options: [{ value: 'normal', label: '标准' }, { value: 'large', label: '大' }],
    default: 'normal', group: '显示',
  },
];

/** 分组的显示顺序：先「显示」后「导航」，与 iOS 设置里外观在前的习惯一致。 */
export const SETTING_GROUP_ORDER: readonly SettingGroup[] = ['显示', '导航'];

/**
 * 按 group 分组，组内保持 schema 里的原顺序；空组不输出。
 * 没写 group 的项归入 SETTING_GROUP_ORDER 最后一组（当前为「导航」）。
 */
export function groupedSchema(schema: readonly SettingSpec[] = SETTINGS_SCHEMA): { group: SettingGroup; items: SettingSpec[] }[] {
  const fallback = SETTING_GROUP_ORDER[SETTING_GROUP_ORDER.length - 1] as SettingGroup;
  return SETTING_GROUP_ORDER
    .map(group => ({
      group,
      items: schema.filter(spec => (spec.group ?? fallback) === group),
    }))
    .filter(section => section.items.length > 0);
}

export type HudSettings = Record<SettingKey, string>;

export const STORAGE_KEY = 'aio.hud.v1';

export function defaultSettings(): HudSettings {
  return Object.fromEntries(SETTINGS_SCHEMA.map(spec => [spec.key, spec.default])) as HudSettings;
}

/** 从任意输入恢复设置：未知键丢弃、坏值回默认（纯函数，单测守着）。 */
export function sanitizeSettings(raw: unknown): HudSettings {
  const out = defaultSettings();
  if (!raw || typeof raw !== 'object') return out;
  for (const spec of SETTINGS_SCHEMA) {
    const value = (raw as Record<string, unknown>)[spec.key];
    if (typeof value === 'string' && spec.options.some(option => option.value === value)) out[spec.key] = value;
  }
  return out;
}

export interface SettingsStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }

export function loadSettings(storage: SettingsStorage | null): HudSettings {
  try {
    const text = storage?.getItem(STORAGE_KEY);
    return sanitizeSettings(text ? JSON.parse(text) : null);
  } catch {
    return defaultSettings();
  }
}

export function safeStorage(): SettingsStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function saveSettings(storage: SettingsStorage | null, values: HudSettings): void {
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(values)); } catch { /* 隐私模式/配额满：只是不记住 */ }
}

/** 字号设置的全局样式（:root[data-hud-text=large]）；由手机挂载时注入一次。 */
export const HUD_TEXT_CSS = `
:root[data-hud-text='large'] #aio-prompt { font-size: 17px; }
:root[data-hud-text='large'] #aio-phone { --ph-text-scale: 1.12; }
:root[data-hud-text='large'] #aio-phone .screen { font-size: 15px; }
`;
