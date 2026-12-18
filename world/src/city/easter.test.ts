import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BridgeSunset, SUNSET_COOLDOWN_MS, SUNSET_DURATION_MS, SUNSET_LINE, SUNSET_PITCH,
  axisMidpoint, bridgeSunsetPoint, springBamboo, springWavePhase, sunsetYaw,
  type EasterSceneData,
} from './easter';

const szbay = JSON.parse(readFileSync(new URL('../../assets/city/szbay.json', import.meta.url), 'utf8')) as EasterSceneData;
const nanshan = JSON.parse(readFileSync(new URL('../../assets/city/nanshan.json', import.meta.url), 'utf8')) as EasterSceneData;
const nanshanIndex = JSON.parse(readFileSync(new URL('../../assets/city/nanshan/index.json', import.meta.url), 'utf8')) as EasterSceneData;

describe('深圳湾大桥日落点位（T-083）', () => {
  const point = bridgeSunsetPoint(szbay)!;

  it('桥轴中点、桥面高度、在场景边界内', () => {
    expect(point).not.toBeNull();
    expect(point.y).toBe(12);
    expect(point.distance).toBeGreaterThan(1700);
    expect(point.distance).toBeLessThan(1780);
    const bounds = (szbay as unknown as { bounds: [number, number, number, number] }).bounds;
    expect(point.x).toBeGreaterThan(bounds[0]);
    expect(point.x).toBeLessThan(bounds[2]);
    expect(point.z).toBeGreaterThan(bounds[1]);
    expect(point.z).toBeLessThan(bounds[3]);
  });

  it('相机环绕角让视线正对黄昏太阳', () => {
    const sun = [-10, 6, 4] as const;
    const yaw = sunsetYaw(sun);
    expect(yaw).toBeCloseTo(Math.atan2(10, -4), 9);
    // 相机在目标点 (sin yaw, cos yaw) 方向；视线 = 反方向，应指向太阳的水平投影。
    const length = Math.hypot(sun[0], sun[2]);
    const dot = (-Math.sin(yaw)) * (sun[0] / length) + (-Math.cos(yaw)) * (sun[2] / length);
    expect(dot).toBeCloseTo(1, 9);
    expect(point.yaw).toBeCloseTo(yaw, 9);
  });

  it('没有桥的数据返回 null；轴线少于两点也返回 null', () => {
    expect(bridgeSunsetPoint({})).toBeNull();
    expect(bridgeSunsetPoint({ seaBridge: { deckHeight: 12, axis: [[0, 0]] } })).toBeNull();
  });

  it('axisMidpoint 按折线长度取中点', () => {
    const mid = axisMidpoint([[0, 0], [10, 0], [10, 10]])!;
    expect(mid.total).toBeCloseTo(20, 9);
    expect(mid.x).toBeCloseTo(10, 9);
    expect(mid.z).toBeCloseTo(0, 9);
  });
});

describe('春笋定位与竖向波浪（T-083）', () => {
  it('单 JSON（building 同 id）与瓦片索引（landmark.rings）都能找到春笋', () => {
    const single = springBamboo(nanshan)!;
    const tiled = springBamboo(nanshanIndex)!;
    expect(single).not.toBeNull();
    expect(tiled).not.toBeNull();
    expect(single.id).toBe('way/529272473');
    expect(single.height).toBe(392.5);
    expect(single.radius).toBeGreaterThan(35);
    expect(single.radius).toBeLessThan(60);
    expect(single.center[0]).toBeCloseTo(tiled.center[0], 6);
    expect(single.center[1]).toBeCloseTo(tiled.center[1], 6);
    expect(single.center[0]).toBeCloseTo(165.72, 1);
    expect(single.center[1]).toBeCloseTo(1352.64, 1);
  });

  it('没有春笋数据返回 null', () => {
    expect(springBamboo({})).toBeNull();
    expect(springBamboo({ landmarks: [{ id: 'x', name: '春笋', height: 1 }] })).toBeNull();
  });

  it('每 24 秒从楼底升到楼顶，2.6 秒走完；其余时间是普通亮窗', () => {
    expect(springWavePhase(0)).toMatchObject({ active: true, front: 0, gain: 0 });
    const half = springWavePhase(1300);
    expect(half.active).toBe(true);
    expect(half.front).toBeCloseTo(0.5, 6);
    expect(half.gain).toBeCloseTo(1, 6);
    expect(springWavePhase(2599).active).toBe(true);
    expect(springWavePhase(2600)).toEqual({ active: false, front: 0, gain: 0 });
    expect(springWavePhase(10_000)).toEqual({ active: false, front: 0, gain: 0 });
    const again = springWavePhase(24_000 + 1300);
    expect(again.front).toBeCloseTo(0.5, 6);
    // 负时间按模 24s 落回 22.7s（不在上升段），不返回非法相位
    expect(springWavePhase(-1300).active).toBe(false);
  });
});

describe('桥日落节拍（T-083）', () => {
  const point = bridgeSunsetPoint(szbay)!;
  const hero: [number, number, number] = [point.x, point.y, point.z];
  const context = { sceneKey: 'szbay', lighting: 'dusk', desktop: true } as const;
  const far: [number, number, number] = [point.x + 300, point.y, point.z];

  it('进入 8m 内返回 start（带字幕与目标 yaw），5 秒走完只 end 一次', () => {
    const sunset = new BridgeSunset(point);
    const start = sunset.tick(hero, 1000, context);
    expect(start.phase).toBe('start');
    expect(start.progress).toBe(0);
    expect(start.line).toBe(SUNSET_LINE);
    expect(start.yaw).toBeCloseTo(point.yaw, 9);
    expect(start.pitch).toBe(SUNSET_PITCH);

    const quarter = sunset.tick(hero, 1000 + SUNSET_DURATION_MS * 0.25, context);
    expect(quarter.phase).toBe('turning');
    expect(quarter.progress).toBeCloseTo(0.15625, 6);
    expect(quarter.line).toBeNull();

    const end = sunset.tick(hero, 1000 + SUNSET_DURATION_MS, context);
    expect(end.phase).toBe('end');
    expect(end.progress).toBe(1);
    // 还站在桥上：不重复触发，也不重复 end
    expect(sunset.tick(hero, 1000 + SUNSET_DURATION_MS + 16, context).phase).toBe('idle');
    expect(sunset.tick(hero, 1000 + SUNSET_DURATION_MS + 5000, context).phase).toBe('idle');
  });

  it('离开再回来才有机会重看，且要过 2 分钟冷却', () => {
    const sunset = new BridgeSunset(point);
    const start = 1000;
    sunset.tick(hero, start, context);
    sunset.tick(hero, start + SUNSET_DURATION_MS, context);
    sunset.tick(far, start + SUNSET_DURATION_MS + 100, context);
    expect(sunset.tick(hero, start + SUNSET_DURATION_MS + 200, context).phase).toBe('idle');
    const ready = start + SUNSET_DURATION_MS + SUNSET_COOLDOWN_MS + 200;
    expect(sunset.tick(hero, ready, context).phase).toBe('start');
  });

  it('中途走开会取消，回来可立刻重来（不占冷却）', () => {
    const sunset = new BridgeSunset(point);
    sunset.tick(hero, 1000, context);
    sunset.tick(hero, 3000, context);
    sunset.tick(far, 3500, context);
    const restart = sunset.tick(hero, 4000, context);
    expect(restart.phase).toBe('start');
  });

  it('非桥场景 / 非黄昏 / 手机档都不触发', () => {
    const pointData = bridgeSunsetPoint(szbay)!;
    for (const ctx of [
      { sceneKey: 'nanshan', lighting: 'dusk', desktop: true },
      { sceneKey: 'szbay', lighting: 'night', desktop: true },
      { sceneKey: 'szbay', lighting: 'dusk', desktop: false },
    ]) {
      const sunset = new BridgeSunset(pointData);
      expect(sunset.tick(hero, 1000, ctx).phase).toBe('idle');
    }
  });
});