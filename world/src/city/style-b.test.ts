import { describe, expect, it } from 'vitest';
import { B_PALETTE, bSlot, buildingTone, styleFromUrl } from './style-b';

describe('美术方向 B', () => {
  it('按网格名分档：楼/路/铺装/水各归其位，车辆/导航线/招牌/室内不碰', () => {
    expect(bSlot('city-buildings-office-cool-3')).toBe('buildings');
    expect(bSlot('city-tile-lod1')).toBe('buildings');
    expect(bSlot('city-roads')).toBe('road');
    expect(bSlot('city-walkways')).toBe('walkway');
    expect(bSlot('city-paving')).toBe('paving');
    expect(bSlot('city-water')).toBe('water');
    expect(bSlot('city-roof-kit-roof_ac#v1')).toBe('roofDetail');
    expect(bSlot('city-streetfront-shopfront_a#v2')).toBe('facadeDetail');
    for (const keep of ['city-ground-route', 'city-sign', 'city-interior-room', 'city-lamp-glow', 'city-cars', 'taxi_hood', 'ebike_seat', 'room-floor']) {
      expect(bSlot(keep), keep).toBeNull();
    }
  });
  it('楼体色稳定且来自调色板', () => {
    expect(buildingTone('city-buildings-a')).toBe(buildingTone('city-buildings-a'));
    expect(B_PALETTE.buildings).toContain(buildingTone('city-buildings-office-teal-7'));
  });
  it('路面比铺装深（读得出路网）', () => {
    const luma = (c: number) => ((c >> 16) & 255) * 0.2126 + ((c >> 8) & 255) * 0.7152 + (c & 255) * 0.0722;
    expect(luma(B_PALETTE.road)).toBeLessThan(luma(B_PALETTE.paving) - 15);
  });
  it('URL 开关只认 style=b', () => {
    expect(styleFromUrl('?scene=futian&style=b')).toBe('b');
    expect(styleFromUrl('?style=bb')).toBe('a');
    expect(styleFromUrl('')).toBe('a');
  });
});
