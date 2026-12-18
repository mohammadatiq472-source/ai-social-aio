import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCityData } from './data';
import {
  NAMEPLATE, nameplatePlates, nameplatesGeometry, nameplateTexture, packNameplateAtlas, plateAspect, plateHeight, plateSeeds, textUnits,
} from './nameplates';

const raw = (): unknown => JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8'));

describe('nameplates（D2 档 C：具名楼名字牌）', () => {
  it('futian 上榜 = 49 块（navLandmarks 去重 47 + 出生点 200m 内 2 栋低层具名楼）', () => {
    const data = parseCityData(raw());
    const seeds = plateSeeds(data);
    expect(seeds.length).toBe(49);
    // 同名去重：navLandmarks 80 条 → 47 个名字。
    const navNames = new Set((data.navLandmarks ?? []).map(entry => entry.name));
    expect(navNames.size).toBe(47);
    // 两块近景：PAFC Mall / 荣超国际商会中心（不在 navLandmarks，200m 内）。
    const names = new Set(seeds.map(seed => seed.name));
    expect(names.has('PAFC Mall')).toBe(true);
    expect(names.has('荣超国际商会中心')).toBe(true);
    // 排序稳定：高度降序，第一名是平安金融中心。
    expect(seeds[0]!.name).toBe('平安金融中心');
  });

  it('每块牌 4 顶点 / 6 索引 / 2 三角；整层三角上限 ≤ 200', () => {
    const data = parseCityData(raw());
    const { plates, stats } = nameplatePlates(data);
    expect(stats.triangles).toBe(plates.length * 2);
    expect(stats.triangles).toBeLessThanOrEqual(200);
    const geometry = nameplatesGeometry(data);
    const position = geometry.getAttribute('position');
    const uv = geometry.getAttribute('uv');
    const normal = geometry.getAttribute('normal');
    const index = geometry.getIndex()!;
    expect(position.count).toBe(plates.length * 4);
    expect(uv.count).toBe(plates.length * 4);
    expect(normal.count).toBe(plates.length * 4);
    expect(index.count).toBe(plates.length * 6);
    // userData 统计与几何三角一致。
    expect((geometry.userData as { nameplates: { triangles: number } }).nameplates.triangles).toBe(plates.length * 2);
  });

  it('图集 1 张：宽 2048、高 ≤ 1024、格数 = 牌数（shelf 打包确定性）', () => {
    const data = parseCityData(raw());
    const seeds = plateSeeds(data);
    const atlas = packNameplateAtlas(seeds);
    expect(atlas.atlasWidth).toBe(NAMEPLATE.atlasWidth);
    expect(atlas.atlasWidth).toBe(2048);
    expect(atlas.atlasHeight).toBeLessThanOrEqual(1024);
    expect(atlas.cells.length).toBe(seeds.length);
    // 每格都落进图集包围盒内（不越界）。
    for (const cell of atlas.cells) {
      expect(cell.x).toBeGreaterThanOrEqual(0);
      expect(cell.x + cell.w).toBeLessThanOrEqual(atlas.atlasWidth);
      expect(cell.y + cell.h).toBeLessThanOrEqual(atlas.atlasHeight);
    }
    // node 无 document：CanvasTexture 返回 null（浏览器才画）。
    expect(nameplateTexture(seeds, atlas.cells, atlas.atlasWidth, atlas.atlasHeight)).toBeNull();
  });

  it('确定性：两次几何逐顶点完全一致（无随机）', () => {
    const data = parseCityData(raw());
    const a = nameplatesGeometry(data).getAttribute('position').array;
    const b = nameplatesGeometry(data).getAttribute('position').array;
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) expect(a[i]).toBe(b[i]);
  });

  it('尺寸随楼高：牌高 = clamp(0.04H,5,16)，字号单位与宽高比单调', () => {
    expect(plateHeight(599.1)).toBe(16);      // 顶到上限
    expect(plateHeight(100)).toBe(5);         // 4.0 取到下限 5
    expect(plateHeight(37.1)).toBeCloseTo(5, 5); // 下限
    expect(plateHeight(250)).toBeCloseTo(10, 5); // 中间
    expect(textUnits('平安金融中心')).toBeCloseTo(6, 5);
    expect(textUnits('PAFC Mall')).toBeCloseTo(4 * 0.6 + 0.35 + 4 * 0.6, 5);
    expect(plateAspect('3座')).toBeGreaterThanOrEqual(NAMEPLATE.minAspect);
    expect(plateAspect('深圳中心·大百汇广场')).toBeLessThanOrEqual(NAMEPLATE.maxAspect);
  });
});
