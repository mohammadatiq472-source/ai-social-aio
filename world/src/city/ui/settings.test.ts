import { describe, expect, it } from 'vitest';
import { defaultSettings, groupedSchema, loadSettings, sanitizeSettings, SETTINGS_SCHEMA, STORAGE_KEY, type SettingSpec } from './settings';

describe('HUD 设置', () => {
  it('默认值：提示开、标准字号', () => {
    expect(defaultSettings()).toEqual({ prompts: 'on', route: 'on', textSize: 'normal' });
  });

  it('坏值回默认、未知键丢弃、合法值保留', () => {
    // 旧版存过 radar（雷达已移除）：读回时丢弃，不报错
    expect(sanitizeSettings({ radar: 'always', prompts: 'maybe', evil: '<script>', textSize: 'large' }))
      .toEqual({ prompts: 'on', route: 'on', textSize: 'large' });
    expect(sanitizeSettings(null)).toEqual(defaultSettings());
    expect(sanitizeSettings('radar=off')).toEqual(defaultSettings());
  });

  it('存储坏 JSON / 抛异常时回默认', () => {
    expect(loadSettings({ getItem: () => '{bad', setItem: () => {} })).toEqual(defaultSettings());
    expect(loadSettings({ getItem: () => { throw new Error('denied'); }, setItem: () => {} })).toEqual(defaultSettings());
    expect(loadSettings(null)).toEqual(defaultSettings());
    const stored: Record<string, string> = { [STORAGE_KEY]: JSON.stringify({ prompts: 'off' }) };
    expect(loadSettings({ getItem: key => stored[key] ?? null, setItem: () => {} }).prompts).toBe('off');
  });

  it('每一项的默认值都在自己的选项里', () => {
    for (const spec of SETTINGS_SCHEMA) expect(spec.options.map(option => option.value)).toContain(spec.default);
  });

  it('现有 3 项都有分组：交互提示/地面导航线 → 导航，界面字号 → 显示', () => {
    const byKey = Object.fromEntries(SETTINGS_SCHEMA.map(spec => [spec.key, spec.group]));
    expect(byKey).toEqual({ prompts: '导航', route: '导航', textSize: '显示' });
  });

  it('groupedSchema：按分组输出，显示在前、导航在后，组内保持原顺序', () => {
    const sections = groupedSchema();
    expect(sections.map(section => section.group)).toEqual(['显示', '导航']);
    expect(sections[0]!.items.map(spec => spec.key)).toEqual(['textSize']);
    expect(sections[1]!.items.map(spec => spec.key)).toEqual(['prompts', 'route']);
  });

  it('groupedSchema 不改入参，且覆盖每一项（不丢不重）', () => {
    const before = JSON.stringify(SETTINGS_SCHEMA);
    const flat = groupedSchema().flatMap(section => section.items.map(spec => spec.key));
    expect(JSON.stringify(SETTINGS_SCHEMA)).toBe(before);
    expect([...flat].sort()).toEqual(SETTINGS_SCHEMA.map(spec => spec.key).sort());
  });

  it('没写 group 的项归入最后一组；空组不输出', () => {
    const fake: SettingSpec[] = [
      { key: 'textSize', label: 'a', hint: '', options: [{ value: 'normal', label: '标准' }], default: 'normal' },
    ];
    const sections = groupedSchema(fake);
    expect(sections).toEqual([{ group: '导航', items: fake }]);
    expect(groupedSchema([])).toEqual([]);
  });
});
