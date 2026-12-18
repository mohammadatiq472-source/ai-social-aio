import { describe, expect, it } from 'vitest';
import { ONBOARDING_STEPS, parseProgress } from './onboarding';

describe('开局引导', () => {
  it('步骤 id 唯一、每步都有完成条件与按键', () => {
    const ids = ONBOARDING_STEPS.map(step => step.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const step of ONBOARDING_STEPS) {
      expect(!!step.until || !!step.poll, step.id).toBe(true);
      expect(step.keys.length, step.id).toBeGreaterThan(0);
    }
  });

  it('完成条件匹配对应事件', () => {
    const by = Object.fromEntries(ONBOARDING_STEPS.map(step => [step.id, step]));
    expect(by['move']!.poll!({ moved: 3.5 })).toBe(true);
    expect(by['move']!.poll!({ moved: 1 })).toBe(false);
    expect(by['phone']!.until!({ type: 'phone', open: true })).toBe(true);
    expect(by['phone']!.until!({ type: 'phone', open: false })).toBe(false);
    expect(by['waypoint']!.until!({ type: 'waypoint', label: 'x' })).toBe(true);
    expect(by['settings']!.until!({ type: 'view', view: 'settings' })).toBe(true);
    expect(by['settings']!.until!({ type: 'view', view: 'map' })).toBe(false);
  });

  it('进度：坏值从头、越界夹住、到末尾即完成', () => {
    expect(parseProgress(null, 4)).toEqual({ done: false, step: 0 });
    expect(parseProgress('{bad', 4)).toEqual({ done: false, step: 0 });
    expect(parseProgress('{"step":2}', 4)).toEqual({ done: false, step: 2 });
    expect(parseProgress('{"step":99}', 4)).toEqual({ done: true, step: 4 });
    expect(parseProgress('{"step":-3}', 4)).toEqual({ done: false, step: 0 });
    expect(parseProgress('{"done":true,"step":1}', 4)).toEqual({ done: true, step: 1 });
  });
});
