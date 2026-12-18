import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, validateCityGreens, type CityGreen, type CityRoad } from './data';
import {
  GREEN_HEIGHT, GREEN_TREES_PER_TILE, TREE_EDGE_CLEARANCE, greenContains, greenEdgeDistance, greenGeometry,
  greenLayerParts, greenTreeGeometry, greenTreePlacements,
} from './greens';
import { greenMaterial, grassTexture } from './materials';
import { parseCityIndex, parseCityTile, tileCityData, type CityTileDef, type CityTileIndex } from './tiles';

const square = (x: number, z: number, size: number): [number, number][] =>
  [[x, z], [x + size, z], [x + size, z + size], [x, z + size]];

const forest: CityGreen = { id: 'way/1', kind: 'forest', rings: [square(0, 0, 80)] };
const bed: CityGreen = { id: 'way/2', kind: 'flowerbed', rings: [square(200, 0, 30)] };
const lawn: CityGreen = { id: 'way/3', kind: 'grass', rings: [square(400, 0, 60), square(420, 20, 10).reverse()] };
const tiny: CityGreen = { id: 'way/4', kind: 'grass', rings: [square(600, 0, 10)] };

describe('绿地数据校验', () => {
  it('接受合法绿地，拒绝坏 kind / 重复 id / 空环', () => {
    expect(() => validateCityGreens([forest, bed, lawn], 'greens')).not.toThrow();
    expect(() => validateCityGreens([{ ...forest, kind: 'lava' }], 'greens')).toThrow();
    expect(() => validateCityGreens([forest, forest], 'greens')).toThrow();
    expect(() => validateCityGreens([{ id: 'x', kind: 'grass', rings: [] }], 'greens')).toThrow();
    expect(() => validateCityGreens([{ id: 'x', kind: 'grass', rings: [[[0, 0], [1, 1]]] }], 'greens')).toThrow();
  });
});

const baseCity = () => ({
  version: 1, name: 't', origin: [113, 22], bounds: [-100, -100, 100, 100], spawn: [0, 0, 0],
  buildings: [{ id: 'b', height: 10, heightSource: 'estimate', rings: [square(20, 20, 10)] }],
  roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
  attribution: [{ label: 'x', url: 'https://example.com' }],
});

describe('旧数据兼容', () => {
  it('没有 greens 的单 JSON 照常解析；带 greens 的合法', () => {
    expect(parseCityData(baseCity()).greens).toBeUndefined();
    const withGreens = parseCityData({ ...baseCity(), greens: [bed] });
    expect(withGreens.greens).toHaveLength(1);
    expect(() => parseCityData({ ...baseCity(), greens: [{ ...bed, kind: 'x' }] })).toThrow();
  });
});

describe('瓦片里的绿地', () => {
  const tile: CityTileDef = { id: '0_0', bounds: [0, 0, 1000, 1000], file: 'tiles/0_0.json', counts: { buildings: 1, roads: 0, greens: 2 } };
  const index = parseCityIndex({
    version: 3, scene: 't', tileSize: 1000, bounds: [0, 0, 1000, 1000], origin: [113, 22], spawn: [500, 0, 500],
    name: 't', attribution: [{ label: 'x', url: 'https://example.com' }], counts: { buildings: 1, roads: 0, greens: 2 },
    tiles: [tile],
  }) as CityTileIndex;
  const building = { id: 'b', height: 10, heightSource: 'estimate', rings: [square(20, 20, 10)] };

  it('payload.greens 解析并带进 CityData；条数必须与索引一致', () => {
    const payload = parseCityTile({ buildings: [building], roads: [], greens: [forest, bed] }, index, tile);
    expect(payload.greens).toHaveLength(2);
    expect(tileCityData(index, tile, payload).greens).toHaveLength(2);
    expect(() => parseCityTile({ buildings: [building], roads: [], greens: [forest] }, index, tile)).toThrow();
  });

  it('旧瓦片/旧索引没有 greens 照常解析', () => {
    const oldTile: CityTileDef = { ...tile, counts: { buildings: 1, roads: 0 } };
    const payload = parseCityTile({ buildings: [building], roads: [] }, index, oldTile);
    expect(payload.greens).toBeUndefined();
    expect(tileCityData(index, oldTile, payload).greens).toBeUndefined();
  });

  it('宝安真实资产：索引与每片 greens 条数一致且合法', () => {
    const base = new URL('../../assets/city/baoan-pilot/', import.meta.url);
    const real = parseCityIndex(JSON.parse(readFileSync(new URL('index.json', base), 'utf8')));
    let total = 0;
    for (const def of real.tiles) {
      const payload = parseCityTile(JSON.parse(readFileSync(new URL(def.file, base), 'utf8')), real, def);
      total += payload.greens?.length ?? 0;
    }
    expect(total).toBe(real.counts?.greens);
    expect(total).toBeGreaterThan(40);
  });
});

describe('绿地几何', () => {
  it('地块合并成一个 mesh 几何，贴地高度在 0 与车行道 0.012 之间、法线朝上、洞被挖掉', () => {
    const geometry = greenGeometry([forest, bed, lawn]);
    const position = geometry.getAttribute('position');
    expect(geometry.getAttribute('flower')).toBeDefined();
    expect(GREEN_HEIGHT).toBeGreaterThan(0);
    expect(GREEN_HEIGHT).toBeLessThan(0.012);
    let area = 0;
    const index = geometry.getIndex()!;
    for (let i = 0; i < index.count; i += 3) {
      const a = new THREE.Vector3().fromBufferAttribute(position, index.getX(i));
      const b = new THREE.Vector3().fromBufferAttribute(position, index.getX(i + 1));
      const c = new THREE.Vector3().fromBufferAttribute(position, index.getX(i + 2));
      expect(a.y).toBeCloseTo(GREEN_HEIGHT, 6);
      const normal = b.clone().sub(a).cross(c.clone().sub(a));
      expect(normal.y).toBeGreaterThan(0); // 朝上，FrontSide 不会被剔除
      area += normal.length() / 2;
    }
    expect(area).toBeCloseTo(80 * 80 + 30 * 30 + (60 * 60 - 10 * 10), 3);
    const flowers = geometry.getAttribute('flower');
    const flowerVertices = Array.from({ length: flowers.count }, (_, i) => flowers.getX(i)).filter(v => v === 1).length;
    expect(flowerVertices).toBe(4); // 只有花坛那 4 个顶点
  });

  it('没有绿地 → 空几何', () => {
    expect(greenGeometry([]).getAttribute('position')?.count ?? 0).toBe(0);
  });

  it('程序纹理与材质不请求外部文件', () => {
    const texture = grassTexture();
    expect(texture.image.data.length).toBe(128 * 128 * 4);
    expect(greenMaterial().map).toBeTruthy();
  });
});

describe('绿地里的树', () => {
  const walkway: CityRoad = { id: 'w', width: 2, walkway: true, points: [[0, 40], [80, 40]] };

  it('确定性：同样输入两次结果一致，与输入顺序无关', () => {
    const a = greenTreePlacements([forest, lawn, bed]);
    const b = greenTreePlacements([bed, lawn, forest]);
    expect(a.length).toBeGreaterThan(5);
    expect(b).toEqual(a);
  });

  it('只在林地和大草地里，不在花坛/小草地，且离边缘与洞 ≥ 3m', () => {
    const trees = greenTreePlacements([forest, bed, lawn, tiny]);
    for (const tree of trees) {
      const owner = [forest, lawn].find(green => greenContains(green, tree.x, tree.z));
      expect(owner, `${tree.x},${tree.z}`).toBeDefined();
      expect(greenEdgeDistance(owner!, tree.x, tree.z)).toBeGreaterThanOrEqual(TREE_EDGE_CLEARANCE);
    }
    expect(trees.some(tree => greenContains(bed, tree.x, tree.z))).toBe(false);
    expect(trees.some(tree => greenContains(tiny, tree.x, tree.z))).toBe(false);
  });

  it('避开步道，整片封顶', () => {
    const trees = greenTreePlacements([forest], [walkway]);
    for (const tree of trees) expect(Math.abs(tree.z - 40) >= 1 + TREE_EDGE_CLEARANCE || tree.x < 0 || tree.x > 80).toBe(true);
    const big: CityGreen = { id: 'way/9', kind: 'forest', rings: [square(0, 0, 600)] };
    expect(greenTreePlacements([big]).length).toBe(GREEN_TREES_PER_TILE);
    expect(greenTreePlacements([big], [], 7).length).toBe(7);
  });

  it('树几何带 street-kit 材质需要的 color/surface 属性，空输入给空几何', () => {
    const geometry = greenTreeGeometry(greenTreePlacements([forest]));
    expect(geometry.getAttribute('color')).toBeDefined();
    expect(geometry.getAttribute('surface')).toBeDefined();
    expect(geometry.getAttribute('position').count).toBeGreaterThan(0);
    expect(greenTreeGeometry([]).getAttribute('position')?.count ?? 0).toBe(0);
  });

  it('greenLayerParts 汇总地块与树数', () => {
    const parts = greenLayerParts([forest, bed], []);
    expect(parts.treeCount).toBeGreaterThan(0);
    expect(parts.ground.getAttribute('position').count).toBeGreaterThan(0);
  });
});
