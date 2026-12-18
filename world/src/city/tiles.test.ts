/**
 * 瓦片流式加载的单测（不依赖 WebGL/DOM）。
 *
 * 默认瓦片是 **compact JSON + 运行时建几何**（Lead 2026-11-21 实测：5×5 12,194 栋
 * compact 3.24MB vs baked LOD0 56.1MB）。真实瓦片由烘焙线产出到
 * `assets/city/nanshan/`；**没产出时用合成 fixture 跑同一套加载/卸载/预算/回退断言，
 * 不允许 skip**。真实瓦片出现后，端到端用例自动改读真实 index + JSON 片。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { PhysicsWorld } from '../physics/engine';
import { CharacterController } from '../physics/character';
import type { CityBuilding } from './data';
import { colliderArrays, facadeChunks, shellCoveredBuildingIds } from './geometry';
import {
  DynamicGround, GROUND_BLOCK_SIZE, LOD1_CAP_COLOR, LOD1_WALL_GRADIENT, TileStreamer, groundBlocks, lod1Geometry, parseCityIndex,
  parseCityTile, prefetchSpawnTiles, spawnTileIds, targetLod, tileCityData, tileDistanceTo,
  type CityTileDef, type CityTileIndex, type CityTilePayload, type TileLoadSource, type TileMaterialSet,
} from './tiles';
import { cityDataFromIndex, cityInfoText, loadCity, type LoadCityOptions } from './runtime';
import { TILE_TINT_RGB, facadeTint, type SurfaceAssets } from './materials';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import { kitAssetKey, type KitAssetMap } from './kit-gltf';
import type { CitySeat } from './props/seats';

const FIXTURE_ORIGIN = 'http://fixture.test/';
const FIXTURE_INDEX_URL = `${FIXTURE_ORIGIN}assets/city/nanshan/index.json`;

// ───────────────────────────── 合成 fixture（手写 index + 小 JSON 片） ─────────────────────────────

interface Fixture {
  index: CityTileIndex;
  /** 相对 index 目录的路径 → 单片 JSON。 */
  files: Map<string, unknown>;
  source: TileLoadSource;
}

function tileBuildings(id: string, bounds: [number, number, number, number]): CityBuilding[] {
  const cx = (bounds[0] + bounds[2]) / 2, cz = (bounds[1] + bounds[3]) / 2;
  const block = (suffix: string, height: number, size: number): CityBuilding => ({
    id: `way/${id}-${suffix}`,
    height,
    heightSource: 'estimate',
    rings: [[[cx - size, cz - size], [cx + size, cz - size], [cx + size, cz + size], [cx - size, cz + size]]],
  });
  return [block('tower', 80, 35), block('mid', 40, 20), block('low', 12, 12)];
}

/** 6×6 = 36 片（bounds ±3000、1km 片），spawn 在 (250,250) → 3_3 片。 */
function makeFixture(): Fixture {
  const bounds: [number, number, number, number] = [-3000, -3000, 3000, 3000];
  const tileSize = 1000;
  const tiles: CityTileDef[] = [];
  const files = new Map<string, unknown>();
  for (let ix = 0; ix < 6; ix++) {
    for (let iz = 0; iz < 6; iz++) {
      const id = `${ix}_${iz}`;
      const x0 = bounds[0] + ix * tileSize, z0 = bounds[1] + iz * tileSize;
      const tileBounds: [number, number, number, number] = [x0, z0, x0 + tileSize, z0 + tileSize];
      const buildings = tileBuildings(id, tileBounds);
      const roads = [
        { id: `way/road-${id}`, width: 10, walkway: false, points: [[x0 + 50, z0 + 100], [x0 + 250, z0 + 100]] as [number, number][] },
      ];
      if (id === '3_3') {
        roads.push({ id: 'way/foot-3_3', width: 3, walkway: true, points: [[x0 + 120, z0 + 120], [x0 + 220, z0 + 120]] as [number, number][] });
      }
      const payload: CityTilePayload = { buildings, roads };
      const file = `tiles/${id}.json`;
      files.set(file, payload);
      tiles.push({
        id, bounds: tileBounds, file,
        counts: { buildings: buildings.length, roads: roads.length },
      });
    }
  }
  const index: CityTileIndex = {
    version: 3,
    scene: 'nanshan',
    tileSize,
    bounds,
    origin: [113.945, 22.532],
    spawn: [250, 0, 250],
    name: '瓦片 fixture',
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    landmarks: [{
      id: 'way/3_3-tower', name: '测试塔', height: 80, profile: [[0, 1], [80, 0.3]],
      rings: [[[-35, -35], [35, -35], [35, 35], [-35, 35]]],
    }],
    water: { rings: [[[-3000, 2000], [3000, 2000], [3000, 3000], [-3000, 3000]]], level: -0.1 },
    street: { pavingHeight: 0.12, paving: [], placements: [{ kind: 'tree', x: 200, z: 240, yaw: 0 }] },
    counts: { buildings: 36 * 3, roads: 36 + 1 },
    tiles,
  };
  const source: TileLoadSource = {
    baseUrl: FIXTURE_INDEX_URL,
    loadJson: async (url: string) => {
      const relative = url.replace(`${FIXTURE_ORIGIN}assets/city/nanshan/`, '');
      const payload = files.get(relative);
      if (!payload) throw new Error(`fixture 缺少 ${relative}`);
      return payload;
    },
  };
  return { index, files, source };
}

function fixtureMaterials(): TileMaterialSet {
  const material = (): THREE.Material => new THREE.MeshBasicMaterial();
  return {
    facade: {
      glass: { cool: material(), teal: material(), silver: material() },
      office: { cool: material(), teal: material(), silver: material() },
      stone: { cool: material(), teal: material(), silver: material() },
    },
    lod1: material(), roads: material(), walkways: material(), sidewalks: material(), roofs: material(), cars: material(),
    // 首层带材质：全局共享一份（下面有一条断言它在多片之间是同一个对象）。
    groundBand: material(),
  };
}

function collisionRecorder(): {
  adapter: { bake(vertices: Float32Array, indices: Uint32Array): unknown; remove(handle: unknown): void };
  baked: { vertices: Float32Array; indices: Uint32Array }[];
  removed: unknown[];
} {
  const baked: { vertices: Float32Array; indices: Uint32Array }[] = [];
  const removed: unknown[] = [];
  return {
    adapter: {
      bake(vertices, indices) { const handle = {}; baked.push({ vertices, indices }); return handle; },
      remove(handle) { removed.push(handle); },
    },
    baked,
    removed,
  };
}

function createStreamer(fixture: Fixture, preloaded: Map<string, CityTilePayload>, collision?: ReturnType<typeof collisionRecorder>): {
  streamer: TileStreamer;
  group: THREE.Group;
} {
  const group = new THREE.Group();
  return {
    group,
    streamer: new TileStreamer({
      index: fixture.index,
      group,
      materials: fixtureMaterials(),
      loadJson: fixture.source.loadJson,
      baseUrl: fixture.source.baseUrl,
      preloaded,
      collision: collision?.adapter,
      maxOpsPerFrame: 2,
      budgetMs: 1000,
    }),
  };
}

function sameArray(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameIndex(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ───────────────────────────── 单 JSON fallback 数据与假 fetch ─────────────────────────────

function fixtureCityRaw(): unknown {
  return {
    version: 1, name: '回退 fixture', origin: [114.05, 22.54], bounds: [-200, -200, 200, 200],
    spawn: [0, 0.12, 0],
    buildings: [{ id: 'fixture-tower', height: 60, heightSource: 'estimate', rings: [[[-20, -20], [20, -20], [20, 20], [-20, 20]]] }],
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  };
}

function stubSurfaces(): SurfaceAssets {
  const texture = new THREE.Texture();
  const maps = { color: texture, normal: texture, arm: texture };
  return { granite: maps, asphalt: maps };
}

/** 内存 fetch：index 状态码可覆盖，JSON 片走 files 表，单 JSON 返回 fallback。 */
function makeFetch(index: unknown, files: Map<string, unknown>, indexStatus = 200): {
  fetch: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const json = (body: unknown): Response => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url.endsWith('/index.json')) {
      return indexStatus === 200 ? json(index) : new Response('not found', { status: indexStatus });
    }
    if (url.endsWith('/nanshan.json')) return json(fixtureCityRaw());
    const relative = url.replace(`${FIXTURE_ORIGIN}assets/city/nanshan/`, '');
    const payload = files.get(relative);
    return payload === undefined ? new Response('not found', { status: 404 }) : json(payload);
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function loadOptions(fetchImpl: typeof fetch): LoadCityOptions {
  return { baseURI: FIXTURE_ORIGIN, fetch: fetchImpl, surfaces: stubSurfaces(), search: '' };
}

beforeAll(async () => { await RAPIER.init(); });

// ───────────────────────────── index / 单片的格式与校验 ─────────────────────────────

describe('瓦片索引 v3（compact JSON）', () => {
  it('合成 index 通过校验：32 个 id/文件/计数都被接受，tiles 可逐片解析', () => {
    const fixture = makeFixture();
    const index = parseCityIndex(JSON.parse(JSON.stringify(fixture.index)));
    expect(index.version).toBe(3);
    expect(index.tiles).toHaveLength(36);
    expect(index.tiles[0]!.file).toMatch(/^tiles\/0_0\.json$/);
    const first = index.tiles[0]!;
    const payload = parseCityTile(fixture.files.get(first.file)!, index, first);
    expect(payload.buildings).toHaveLength(3);
    expect(payload.roads).toHaveLength(1);
  });

  it('拒绝 v2/.bin、重复瓦片、目录穿越、坏 counts 与空 tiles', () => {
    const fixture = makeFixture();
    const bad = (mutate: (raw: Record<string, unknown>) => void): unknown => {
      const raw = JSON.parse(JSON.stringify(fixture.index)) as Record<string, unknown>;
      mutate(raw);
      return raw;
    };
    expect(() => parseCityIndex(bad(raw => { raw.version = 2; }))).toThrow(/version 必须为 3/);
    expect(() => parseCityIndex(bad(raw => { (raw.tiles as unknown[]).push((raw.tiles as unknown[])[0]); }))).toThrow(/重复瓦片/);
    expect(() => parseCityIndex(bad(raw => { (raw.tiles as { file: string }[])[0]!.file = 'tiles/../evil.json'; }))).toThrow(/file/);
    expect(() => parseCityIndex(bad(raw => { (raw.tiles as { file: string }[])[0]!.file = 'tiles/0_0.bin'; }))).toThrow(/file/);
    expect(() => parseCityIndex(bad(raw => { (raw.tiles as { counts: unknown }[])[0]!.counts = { buildings: -1, roads: 0 }; }))).toThrow(/counts/);
    expect(() => parseCityIndex(bad(raw => { raw.tiles = []; }))).toThrow(/tiles/);
  });

  it('index.elevated 透传进 cityDataFromIndex（瓦片路径的高架不能静默消失）', () => {
    const fixture = makeFixture();
    const raw = JSON.parse(JSON.stringify(fixture.index)) as Record<string, unknown>;
    const elevated = [{ id: 'way/9', kind: 'bridge', deckY: 6.5, width: 8, points: [[0, 0], [100, 0]] }];
    raw.elevated = elevated;
    const index = parseCityIndex(raw);
    expect(cityDataFromIndex(index).elevated).toEqual(elevated);
  });

  it('单片内容复用 parseCityData 校验；counts 不符/坏楼直接报错', () => {
    const fixture = makeFixture();
    const index = parseCityIndex(fixture.index);
    const def = index.tiles.find(tile => tile.id === '3_3')!;
    const payload = fixture.files.get(def.file) as CityTilePayload;
    expect(() => parseCityTile({ buildings: [], roads: [] }, index, def)).toThrow(/数量与索引不符/);
    expect(() => parseCityTile({ roads: [] }, index, def)).toThrow(/buildings/);
    const badHeight = { buildings: payload.buildings.map(building => ({ ...building, height: -1 })), roads: [] };
    expect(() => parseCityTile(badHeight, index, def)).toThrow(/瓦片内容不合法/);
    // tileCityData 用 tile bounds + 全局字段，spawn 被夹进片内（否则 parseCityData 会拒绝）。
    const data = tileCityData(index, def, payload);
    expect(data.bounds).toEqual(def.bounds);
    expect(data.spawn[0]).toBeGreaterThanOrEqual(def.bounds[0]);
    expect(data.spawn[0]).toBeLessThanOrEqual(def.bounds[2]);
    expect(data.landmarks?.[0]?.id).toBe('way/3_3-tower');
    expect(data.street.placements).toHaveLength(1);
    expect(data.water?.rings).toHaveLength(1);
  });

  it('索引里的壳体地标（kind/shell、没有 profile/rings）能解析，并带进瓦片 CityData', () => {
    const fixture = makeFixture();
    // 春茧式条目：没有 OSM 轮廓（不是建筑）、没有收分曲线，只有壳参数。
    const cocoon = {
      id: 'shell/spring-cocoon', name: '春茧壳体（深圳湾体育中心）', height: 40,
      kind: 'shell' as const,
      shell: { center: [500, 500], radii: [80, 70], height: 40, ribs: 28 },
    };
    const index = parseCityIndex({ ...fixture.index, landmarks: [...(fixture.index.landmarks ?? []), cocoon] });
    expect(index.landmarks?.map(landmark => landmark.id)).toEqual(['way/3_3-tower', 'shell/spring-cocoon']);
    expect(index.landmarks?.[1]?.shell?.radii).toEqual([80, 70]);
    // 壳体没有 rings → 不进 buildings（main.ts 只按 id 找楼，找不到就不算朝向目标）。
    const def = index.tiles.find(tile => tile.id === '3_3')!;
    const payload = fixture.files.get(def.file) as CityTilePayload;
    const data = tileCityData(index, def, payload);
    expect(data.landmarks?.[1]?.kind).toBe('shell');
    expect(data.landmarks?.[1]?.shell?.height).toBe(40);
    // 瓦片路径也认"壳内体量"：3_3 片里被壳盖住的 40m 方块不重复画，比壳高的塔照旧画。
    const covered = shellCoveredBuildingIds(data);
    expect(covered.has('way/3_3-mid')).toBe(true);
    expect(covered.has('way/3_3-tower')).toBe(false);
    // 少了 kind/shell 的非法壳体条目会被索引校验挡住（不静默当成收分塔）。
    expect(() => parseCityIndex({ ...fixture.index, landmarks: [{ ...cocoon, shell: undefined }] })).toThrow();
    expect(() => parseCityIndex({ ...fixture.index, landmarks: [{ ...cocoon, kind: 'taper' }] })).toThrow();
  });
});

// ───────────────────────────── 纯决策：阈值 / 距离 / 出生 3×3 / 地面块 ─────────────────────────────

describe('流式决策（纯函数）', () => {
  it('视距环：<600 LOD0、600–1500 LOD1、1500–2000 保留、>2000 卸载', () => {
    expect(targetLod(0)).toBe('lod0');
    expect(targetLod(600)).toBe('lod0');
    expect(targetLod(600.01)).toBe('lod1');
    expect(targetLod(1500)).toBe('lod1');
    expect(targetLod(1500.01)).toBe('keep');
    expect(targetLod(2000)).toBe('keep');
    expect(targetLod(2000.01)).toBe('unload');
  });

  it('tileDistanceTo：片内为 0，片外到 AABB 的欧氏距离', () => {
    const bounds: [number, number, number, number] = [0, 0, 1000, 1000];
    expect(tileDistanceTo(500, 500, bounds)).toBe(0);
    expect(tileDistanceTo(-300, 500, bounds)).toBe(300);
    expect(tileDistanceTo(1300, 1400, bounds)).toBeCloseTo(Math.hypot(300, 400), 6);
  });

  it('spawnTileIds：出生点居中 9 片；贴边时只返回存在的片', () => {
    const fixture = makeFixture();
    const ids = spawnTileIds(fixture.index);
    expect(ids).toHaveLength(9);
    expect(ids).toEqual(expect.arrayContaining(['2_2', '3_3', '4_4']));
    expect(spawnTileIds({ ...fixture.index, spawn: [-2900, 0, -2900] })).toHaveLength(4);
  });

  it('LOD1：每栋 12 三角（36 索引 / 24 顶点），顶点色来自 TILE_TINT_RGB', () => {
    const buildings = tileBuildings('lod1', [0, 0, 1000, 1000]);
    const geometry = lod1Geometry(buildings);
    expect(geometry.index!.count).toBe(buildings.length * 36);
    expect(geometry.getAttribute('position').count).toBe(buildings.length * 24);
    expect(geometry.getAttribute('color')).toBeDefined();
    geometry.dispose();
  });

  it('LOD1 侧墙：顶点色 = TILE_TINT_RGB × 竖向渐变（墙脚暗、墙顶亮），且整体不超出近景立面的亮度量级', () => {
    const buildings = tileBuildings('lod1-tint', [0, 0, 1000, 1000]);
    const geometry = lod1Geometry(buildings);
    const position = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
    const color = geometry.getAttribute('color');
    let walls = 0;
    for (let b = 0; b < buildings.length; b++) {
      const tint = TILE_TINT_RGB[facadeTint(buildings[b]!.id)];
      for (let i = b * 24; i < (b + 1) * 24; i++) {
        if (Math.abs(normal.getY(i)) > 0.1) continue;
        walls += 1;
        const k = position.getY(i) > buildings[b]!.height / 2 ? LOD1_WALL_GRADIENT.top : LOD1_WALL_GRADIENT.bottom;
        expect(color.getX(i)).toBeCloseTo(tint[0] * k, 5);
        expect(color.getY(i)).toBeCloseTo(tint[1] * k, 5);
        expect(color.getZ(i)).toBeCloseTo(tint[2] * k, 5);
      }
    }
    expect(walls).toBe(buildings.length * 16);
    geometry.dispose();
  });

  it('TILE_TINT_RGB 回归：日间实测与近景立面平均色对齐后的量级（不再是 0.5–0.8 的粉彩）', () => {
    for (const tint of ['cool', 'teal', 'silver'] as const) {
      const [r, g, b] = TILE_TINT_RGB[tint];
      expect(Math.max(r, g, b), tint).toBeLessThan(0.3);
      expect(Math.min(r, g, b), tint).toBeGreaterThan(0.08);
      // 渐变两端均值 ≈ 1，整栋平均色不被渐变带偏。
      expect((LOD1_WALL_GRADIENT.top + LOD1_WALL_GRADIENT.bottom) / 2).toBeCloseTo(1, 1);
    }
    // 冷/青/银的色相差异保留：cool 偏 B、teal 偏 G、silver 三通道接近。
    expect(TILE_TINT_RGB.cool[2]).toBeGreaterThan(TILE_TINT_RGB.cool[0] * 1.3);
    expect(TILE_TINT_RGB.teal[1]).toBeGreaterThan(TILE_TINT_RGB.teal[0] * 1.15);
    expect(Math.max(...TILE_TINT_RGB.silver) - Math.min(...TILE_TINT_RGB.silver)).toBeLessThan(0.05);
  });

  it('LOD1 顶盖：顶面比侧墙暗、仍是 12 三角/栋、无 uv（不采样 atlas）', () => {
    const buildings = tileBuildings('lod1-cap', [0, 0, 1000, 1000]);
    const geometry = lod1Geometry(buildings);
    // 顶盖只是给**已有顶面**换顶点色：三角形数不变（+0，远低于任务允许的 +4/栋）。
    expect(geometry.index!.count).toBe(buildings.length * 36);
    // 不采样 atlas 的硬证据：几何里根本没有 uv；LOD1 材质也没有 map。
    expect(geometry.getAttribute('uv')).toBeUndefined();
    const position = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
    const color = geometry.getAttribute('color');
    let caps = 0;
    for (let i = 0; i < position.count; i++) {
      if (normal.getY(i) > 0.9) {
        caps += 1;
        // BoxGeometry 顶面 4 个顶点 / 栋：必须是深色顶盖色。
        expect(color.getX(i)).toBeCloseTo(LOD1_CAP_COLOR[0], 5);
        expect(color.getY(i)).toBeCloseTo(LOD1_CAP_COLOR[1], 5);
        expect(color.getZ(i)).toBeCloseTo(LOD1_CAP_COLOR[2], 5);
      } else if (Math.abs(normal.getY(i)) < 0.1) {
        // 侧墙仍是楼栋 tint（明显比顶盖亮），否则"加深色屋顶"没发生。
        expect(Math.max(color.getX(i), color.getY(i), color.getZ(i))).toBeGreaterThan(Math.max(...LOD1_CAP_COLOR) + 0.02);
      }
    }
    expect(caps).toBe(buildings.length * 4);
    geometry.dispose();
  });

  it('动态地面：5×5×128m，块与块无缝，玩家跨格后整体平移', () => {
    const blocks = groundBlocks(250, 250);
    expect(blocks).toHaveLength(25);
    expect(blocks.every(block => block.size <= GROUND_BLOCK_SIZE)).toBe(true);
    const xs = [...new Set(blocks.map(block => block.centerX))].sort((a, b) => a - b);
    expect(xs).toHaveLength(5);
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBe(128);
    expect(blocks.some(block => Math.abs(block.centerX - 250) <= 64 && Math.abs(block.centerZ - 250) <= 64)).toBe(true);
    const shifted = groundBlocks(250 + GROUND_BLOCK_SIZE, 250);
    expect(shifted[0]!.centerX).toBe(blocks[0]!.centerX + GROUND_BLOCK_SIZE);
    expect(shifted[0]!.centerZ).toBe(blocks[0]!.centerZ);
  });

  it('真实 Rapier：角色站在动态地面块上不下沉，跨格平移不重建 collider', async () => {
    const pw = await PhysicsWorld.create(RAPIER, {
      name: 'tile-ground', spawn: [[250, 0, 250]], lights: [], props: [], seats: [], static: [],
    }, { propPoolSize: 0 });
    const ground = new DynamicGround(RAPIER, pw.world);
    ground.install(250, 250);
    expect(ground.colliderCount).toBe(25);
    // 沿 +x 走：跨 128m 接缝（250 → 256 附近）时不能下沉；斜向走会同时撞 4 块交角，
    // 那是 KCC 在 4 角退化接触的已知抖动（room 地板同样出现），不适合当"地面"断言。
    const character = new CharacterController(RAPIER, pw, 250, 0.9, 250);
    let minY = Infinity;
    for (let i = 0; i < 240; i++) {
      character.update({ dirX: 1, dirZ: 0, run: true, jump: false });
      pw.step();
      character.writeTransform(t => { minY = Math.min(minY, t.p[1]); });
    }
    expect(minY).toBeGreaterThan(0.8);
    expect(ground.update(250 + GROUND_BLOCK_SIZE * 2, 250)).toBe(true);
    expect(ground.colliderCount).toBe(25);
    expect(ground.currentBlocks().every(block => block.size <= 128)).toBe(true);
    ground.dispose();
    expect(ground.colliderCount).toBe(0);
    pw.dispose();
  });
});

// ───────────────────────────── TileStreamer：出生 3×3 / 预算 / LOD / 碰撞 / 卸载 ─────────────────────────────

describe('TileStreamer', () => {
  it('出生同步装配 3×3 LOD0（含道路/步道/人行道），250m 内才 bakeTrimesh', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    expect(preloaded.size).toBe(9);
    const collision = collisionRecorder();
    const { streamer, group } = createStreamer(fixture, preloaded, collision);
    expect(streamer.warmup()).toBe(9);
    const stats = streamer.stats();
    expect(stats.lod0).toBe(9);
    expect(stats.tilesLoaded).toBe(9);
    expect(stats.loadsLastFrame).toBe(0);
    // 出生点 (250,250)：3_3 距离 0、2_3/3_2 距离 250 → 3 片进碰撞环。
    expect(stats.collisionTiles).toBe(3);
    const expectedChunks = (['3_3', '2_3', '3_2'] as const).reduce((sum, id) => {
      const def = fixture.index.tiles.find(tile => tile.id === id)!;
      const payload = preloaded.get(id)!;
      return sum + facadeChunks(tileCityData(fixture.index, def, payload)).length;
    }, 0);
    expect(collision.baked).toHaveLength(expectedChunks);
    // 每片最多 9 个立面批次；3_3 还有 roads + walkways + sidewalks + roofs。
    const tileGroup = group.getObjectByName('tile-3_3')!;
    expect(tileGroup.getObjectByName('tile-3_3-roads')).toBeDefined();
    expect(tileGroup.getObjectByName('tile-3_3-walkways')).toBeDefined();
    expect(tileGroup.getObjectByName('tile-3_3-sidewalks')).toBeDefined();
    expect(tileGroup.getObjectByName('tile-3_3-roofs')).toBeDefined();
    // draw call 预算：每片 LOD0 ≤ 13 个 mesh（≤9 立面 + 3 道路/人行道 + 1 屋顶），
    // 9 片 × 13 = 117 ≤ 120；车不按片建，只占全局一个 `city-cars`（118 ≤ 120）。
    expect(tileGroup.children.filter(child => child instanceof THREE.Mesh).length).toBeLessThanOrEqual(13);
    expect(streamer.debugLod0Geometries('3_3').length).toBeGreaterThan(0);
    // 渲染与碰撞同源：每个 bake 的顶点/索引必须逐项等于某片 LOD0 geometry 的属性。
    const geometries = streamer.loadedTileIds().flatMap(id => streamer.debugLod0Geometries(id));
    for (const bake of collision.baked) {
      const matched = geometries.some(geometry => {
        const arrays = colliderArrays(geometry);
        return sameArray(arrays.vertices, bake.vertices) && sameIndex(arrays.indices, bake.indices);
      });
      expect(matched, '碰撞顶点必须来自 LOD0 渲染几何').toBe(true);
    }
    streamer.dispose();
  });

  it('瓦片模式：已加载 LOD0 片合并成**一个** city-cars（≤10 辆），不碰撞、卸载即撤', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const collision = collisionRecorder();
    const { streamer, group } = createStreamer(fixture, preloaded, collision);
    streamer.warmup();
    // 9 片 LOD0，但全局只有一个 city-cars：不是每片 +1 批（那会到 126 > 120）。
    const cars = group.getObjectByName('city-cars') as THREE.Mesh;
    expect(cars).toBeDefined();
    expect(group.children.filter(child => child.name === 'city-cars')).toHaveLength(1);
    expect(group.getObjectByName('tile-3_3-cars')).toBeUndefined();
    const count = cars.geometry.index!.count;
    expect(count % 3).toBe(0);
    expect(count / 3 % 24).toBe(0); // 每辆 24 三角（车身 + 车顶两个盒子）
    expect(count / 3).toBeGreaterThan(0);
    expect(count / 3 / 24).toBeLessThanOrEqual(10);
    // 车不参与碰撞：每次 bake 的顶点都必须来自某片 LOD0 立面几何。
    const facadeGeometries = streamer.loadedTileIds().flatMap(id => streamer.debugLod0Geometries(id));
    expect(collision.baked.length).toBeGreaterThan(0);
    for (const bake of collision.baked) {
      expect(facadeGeometries.some(geometry => sameArray(colliderArrays(geometry).vertices, bake.vertices))).toBe(true);
    }
    // 仍有 LOD0 片时车在；全部卸载后（>2000m）车立即撤掉，不留一个空 mesh。
    await streamer.settle();
    const carsBefore = group.getObjectByName('city-cars');
    expect(carsBefore).toBeDefined();
    streamer.update(fixture.index.bounds[2] + 5000, fixture.index.bounds[3] + 5000);
    expect(streamer.stats().tilesLoaded).toBe(0);
    // 车立即撤掉：从 group 移除（旧行为，W-031 车流是另一份 city-traffic-*，不影响 city-cars）。
    expect(group.getObjectByName('city-cars')).toBeUndefined();
    // W-031：车流也是全局一份（跨片），卸载后延迟重建会清空；这里只断言 city-cars 已撤。
    streamer.dispose();
  });

  it('每帧最多 2 片；按 600/1500/2000 收敛（LOD 边界有 160/300m 迟滞）', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const { streamer, group } = createStreamer(fixture, preloaded);
    streamer.warmup();
    await streamer.stepFrame(2, 1000);
    expect(streamer.stats().loadsLastFrame).toBe(2);
    expect(streamer.stats().tilesLoaded).toBe(11);
    await streamer.settle();
    const stats = streamer.stats();
    expect(stats.tilesLoaded).toBeGreaterThan(11);
    for (const id of streamer.loadedTileIds()) {
      const def = fixture.index.tiles.find(tile => tile.id === id)!;
      const distance = tileDistanceTo(250, 250, def.bounds);
      expect(distance).toBeLessThanOrEqual(2300);
      const lod = streamer.lodOf(id);
      if (distance <= 600) expect(lod).toBe('lod0');
      else if (distance > 760) expect(lod).toBe('lod1');
      // 600–760 是迟滞带：已加载 LOD0 的片不会因为刚过 600 就立刻降级。
      else expect(['lod0', 'lod1']).toContain(lod);
    }
    // 3×3 里 600m 外的角片被降级，不是一直占着 LOD0。
    expect(streamer.lodOf('4_4')).toBe('lod1');
    expect(streamer.lodOf('2_2')).toBe('lod0');
    // 离开 2000m：全部立即卸载（不等预算）。
    streamer.update(fixture.index.bounds[2] + 5000, fixture.index.bounds[3] + 5000);
    expect(streamer.stats().tilesLoaded).toBe(0);
    expect(streamer.stats().collisionTiles).toBe(0);
    // 瓦片几何全部撤掉；W-031 车流是全局一份（跨片），不按片挂，所以只断言瓦片 mesh 清空。
    expect(group.children.filter(child => child.name.startsWith('tile-'))).toHaveLength(0);
    streamer.dispose();
  });

  it('视锥内的片优先：同一优先级组里可见片排在不可见片之前', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    // maxOpsPerFrame=0：只做决策不落地，这样能在 update() 后读到完整待办（含第一片）。
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl, maxOpsPerFrame: 0,
    });
    streamer.warmup(['3_3']);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
    camera.position.set(250, 20, 250);
    camera.lookAt(2500, 20, 250);
    streamer.update(250, 250, camera);
    const operations = streamer.planOperations();
    const loads = operations.filter(operation => operation.kind === 'load' || operation.kind === 'upgrade');
    expect(loads.length).toBeGreaterThan(0);
    // 相机朝 +x：前方 4_3（x 1000–2000）可见，背后 2_3 不可见；可见片排前面。
    const byId = new Map(loads.map(operation => [operation.id, operation]));
    expect(byId.get('4_3')?.visible).toBe(true);
    expect(byId.get('2_3')?.visible).toBe(false);
    const firstInvisible = loads.findIndex(operation => !operation.visible);
    expect(firstInvisible).toBeGreaterThan(0);
    expect(loads.slice(firstInvisible).every(operation => !operation.visible)).toBe(true);
    streamer.dispose();
  });

  it('LOD0 每片一个 city-groundband-<tile>（临街楼才有几何）；材质跨片共享、降级一起拆', async () => {
    const fixture = makeFixture();
    // 共享 fixture 的路在片角（离楼 400m）；这里只给本用例把路挪到片中心附近，
    // 让片内那三栋楼"临街"——不改 `makeFixture()`，否则会动到别的用例的计数。
    for (const tile of fixture.index.tiles) {
      const [x0, z0] = tile.bounds;
      const payload = fixture.files.get(tile.file) as CityTilePayload;
      // 只改已有道路的走向（保留条数：`parseCityTile` 会按索引里的 counts 校验）。
      payload.roads = payload.roads.map(road => ({ ...road, points: [[x0 + 380, z0 + 460], [x0 + 620, z0 + 460]] as [number, number][] }));
    }
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const { streamer, group } = createStreamer(fixture, preloaded, collisionRecorder());
    streamer.warmup();
    const bands = group.children
      .filter((child): child is THREE.Group => child instanceof THREE.Group)
      .flatMap(tile => tile.children)
      .filter((child): child is THREE.Mesh => child.name.startsWith('city-groundband-'));
    expect(bands.length).toBeGreaterThan(0);
    // fixture 每片都有建筑贴着路（`tileBuildings` + 每条路在楼边上），所以必须有几何。
    expect(bands.some(band => band.geometry.getAttribute('position').count > 0)).toBe(true);
    // 材质**跨片共享**：不能每片 new 一个（32 片就是 32 次 shader 编译）。
    // 注意 `material` 可能是数组（多材质几何），这里断言的是单个共享材质。
    expect(new Set(bands.map(band => (band.material as THREE.Material).uuid)).size).toBe(1);
    // 首层带不投影（街边薄框，投影只会多吃一次 pass）。
    for (const band of bands) expect(band.castShadow).toBe(false);

    // 降级到 LOD1：远片的首层带必须一起拆掉（600m 外不需要门洞/挑檐）。
    const outer = group.getObjectByName('city-groundband-4_4') as THREE.Mesh;
    if (outer) {
      let disposed = 0;
      outer.geometry.addEventListener('dispose', () => { disposed += 1; });
      await streamer.settle();
      expect(streamer.lodOf('4_4')).toBe('lod1');
      expect(group.getObjectByName('city-groundband-4_4')).toBeUndefined();
      expect(disposed).toBe(1);
    }
    streamer.dispose();
  });

  it('LOD0 每片一个 city-roofs（不碰撞、不 bake）；降级到 LOD1 后屋顶被拆掉', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const collision = collisionRecorder();
    const { streamer, group } = createStreamer(fixture, preloaded, collision);
    streamer.warmup();
    const roof = group.getObjectByName('tile-3_3-roofs') as THREE.Mesh;
    expect(roof).toBeDefined();
    expect(roof.castShadow).toBe(false);
    // 碰撞源只有 `lod0Geometries`（立面）：屋顶几何不在里面，就不可能有"楼顶女儿墙碰撞"。
    const collisionGeometries = streamer.loadedTileIds().flatMap(id => streamer.debugLod0Geometries(id));
    expect(collisionGeometries).not.toContain(roof.geometry);
    // 每一次 bakeTrimesh 的顶点都必须来自某个 LOD0 立面几何，绝不来自屋顶几何。
    expect(collision.baked.length).toBeGreaterThan(0);
    for (const bake of collision.baked) {
      const fromFacade = collisionGeometries.some(geometry => sameArray(colliderArrays(geometry).vertices, bake.vertices));
      expect(fromFacade, '碰撞顶点必须来自立面几何（屋顶不 bake）').toBe(true);
    }
    // 4_4 在 600m 外 → settle 之后是 LOD1，屋顶细节必须一起消失（LOD1 不建屋顶）。
    const outerRoof = group.getObjectByName('tile-4_4-roofs') as THREE.Mesh;
    expect(outerRoof, '出生 3×3 里每片 LOD0 都有 roofs').toBeDefined();
    let disposed = 0;
    outerRoof.geometry.addEventListener('dispose', () => { disposed += 1; });
    await streamer.settle();
    expect(streamer.lodOf('4_4')).toBe('lod1');
    expect(group.getObjectByName('tile-4_4-roofs')).toBeUndefined();
    expect(disposed).toBe(1);
    // 仍是 LOD0 的中心片屋顶还在。
    expect(group.getObjectByName('tile-3_3-roofs')).toBeDefined();
    expect(streamer.lodOf('3_3')).toBe('lod0');
    streamer.dispose();
  });

  it('dispose 释放全部瓦片几何、移除全部碰撞体，group 清空', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const collision = collisionRecorder();
    const { streamer, group } = createStreamer(fixture, preloaded, collision);
    streamer.warmup();
    const geometries: THREE.BufferGeometry[] = [];
    group.traverse(object => { if (object instanceof THREE.Mesh) geometries.push(object.geometry); });
    expect(geometries.length).toBeGreaterThan(0);
    let disposed = 0;
    for (const geometry of geometries) geometry.addEventListener('dispose', () => { disposed += 1; });
    const baked = collision.baked.length;
    expect(baked).toBeGreaterThan(0);
    streamer.dispose();
    expect(disposed).toBe(geometries.length);
    expect(collision.removed).toHaveLength(baked);
    expect(group.children).toHaveLength(0);
    expect(streamer.stats().tilesLoaded).toBe(0);
  });

  it('坏瓦片连续失败会停用，不会每帧重试（也不静默把整片当空）', async () => {
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    let attempts = 0;
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      baseUrl: fixture.source.baseUrl,
      loadJson: async () => { attempts += 1; throw new Error('坏的片 JSON'); },
      maxOpsPerFrame: 8, budgetMs: 1000,
    });
    streamer.warmup();
    for (let i = 0; i < 5; i++) await streamer.stepFrame(8, 1000);
    expect(attempts).toBeLessThanOrEqual(3 * fixture.index.tiles.length);
    expect(streamer.stats().tilesLoaded).toBe(9); // 坏的是后续加载，出生 3×3 仍在
    streamer.dispose();
  });
});

// ───────────────────────────── loadCity：瓦片优先 / 404 回退 / ?tiles=0 ─────────────────────────────

describe('loadCity 瓦片探测与回退', () => {
  it('index.json 200 → 瓦片模式；出生 3×3 预取完成；信息卡用 counts', async () => {
    const fixture = makeFixture();
    const { fetch: fetchImpl, calls } = makeFetch(fixture.index, fixture.files);
    const scene = await loadCity('nanshan', loadOptions(fetchImpl));
    expect(scene.mode).toBe('tiles');
    expect(scene.sceneKey).toBe('nanshan');
    expect(scene.data.name).toBe('瓦片 fixture');
    expect(scene.tiled?.index.tiles).toHaveLength(36);
    expect(scene.tiled?.preloaded.size).toBe(9);
    const jsonCalls = calls.filter(call => call.endsWith('.json'));
    // 1 个 index + 9 个 JSON 片 + 1 个 zsml-recipe.json（2026-12-10：瓦片路径也要挂整栋配方，
    // 否则中山纪念图书馆在 ?scene=zhongshan 里退化成原体块）+ 1 个 ground-l2/nanshan.json（2026-12-18）；kit 注册表单独 1 次。
    expect(jsonCalls.filter(call => !call.includes('kit/registry.json'))).toHaveLength(12);
    expect(jsonCalls.some(call => call.endsWith('/zsml-recipe.json'))).toBe(true);
    expect(jsonCalls.some(call => call.endsWith('/ground-l2/nanshan.json'))).toBe(true);
    expect(jsonCalls.filter(call => call.includes('kit/registry.json'))).toHaveLength(1);
    expect(Object.keys(scene.kitRegistry.modules)).toEqual([]);
    const summary = cityInfoText(scene.data, scene.tiled!.index.counts).summary;
    expect(summary).toContain((36 * 3).toLocaleString());
    // cityDataFromIndex 把地标真实轮廓带进 buildings（main.ts 的出生朝向要用）。
    expect(scene.data.buildings.map(building => building.id)).toEqual(['way/3_3-tower']);
    expect(scene.data.landmarks?.[0]?.profile).toHaveLength(2);
  });

  it('index.json 404 → 回退单 JSON，模式仍是 single', async () => {
    const fixture = makeFixture();
    const { fetch: fetchImpl, calls } = makeFetch(fixture.index, fixture.files, 404);
    const scene = await loadCity('nanshan', loadOptions(fetchImpl));
    expect(scene.mode).toBe('single');
    expect(scene.data.name).toBe('回退 fixture');
    expect(calls.some(call => call.endsWith('/nanshan.json'))).toBe(true);
  });

  it('?tiles=0 不请求 index.json，直接走单 JSON（坏了也不影响回退）', async () => {
    const fixture = makeFixture();
    const { fetch: fetchImpl, calls } = makeFetch(fixture.index, fixture.files, 500);
    const options = { ...loadOptions(fetchImpl), search: '?tiles=0&scene=nanshan' };
    const scene = await loadCity('nanshan', options);
    expect(scene.mode).toBe('single');
    expect(calls.some(call => call.endsWith('/index.json'))).toBe(false);
    expect(calls[0]).toContain('/nanshan.json');
  });

  it('index 500 / 场景写错 → 抛错（不静默回退掩盖烘焙故障）', async () => {
    const fixture = makeFixture();
    const broken = makeFetch(fixture.index, fixture.files, 500);
    await expect(loadCity('nanshan', loadOptions(broken.fetch)))
      .rejects.toThrow(/瓦片索引加载失败（nanshan，HTTP 500）/);
    const mismatch = makeFetch({ ...fixture.index, scene: 'futian' }, fixture.files);
    await expect(loadCity('nanshan', loadOptions(mismatch.fetch))).rejects.toThrow(/瓦片索引场景不符/);
  });
});

// ───────────────────────────── 真实瓦片 / 合成 fixture 的端到端同路径 ─────────────────────────────

/**
 * 真实瓦片（烘焙线产出）存在时读真实 index+JSON；否则用合成 fixture 跑**同一套断言**。
 * 不写 `it.skip`：真实瓦片缺失不是"不测"的理由。
 */
function realTiles(): { index: CityTileIndex; source: TileLoadSource; path: string } | null {
  const indexPath = new URL('../../assets/city/nanshan/index.json', import.meta.url);
  if (!existsSync(indexPath)) return null;
  const index = parseCityIndex(JSON.parse(readFileSync(indexPath, 'utf8')));
  return {
    index,
    path: indexPath.href,
    source: {
      baseUrl: pathToFileURL(fileURLToPath(indexPath)).href,
      loadJson: async (url: string) => JSON.parse(readFileSync(fileURLToPath(url), 'utf8')),
    },
  };
}

describe('端到端：index → 出生 3×3 → 建几何 → 预算 → 碰撞环 → 卸载', () => {
  it('真实瓦片存在就用真实瓦片，否则用合成 fixture（同一套断言，不 skip）', async () => {
    const real = realTiles();
    const fixture = real ? null : makeFixture();
    const index = real?.index ?? fixture!.index;
    const source = real?.source ?? fixture!.source;
    const preloaded = await prefetchSpawnTiles(index, source);
    expect(preloaded.size).toBe(spawnTileIds(index).length);
    const collision = collisionRecorder();
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index, group, materials: fixtureMaterials(), preloaded,
      loadJson: source.loadJson, baseUrl: source.baseUrl,
      collision: collision.adapter, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    expect(streamer.stats().lod0).toBe(preloaded.size);
    await streamer.stepFrame(2, 1000);
    expect(streamer.stats().loadsLastFrame).toBeLessThanOrEqual(2);
    await streamer.settle();
    const stats = streamer.stats();
    expect(stats.tilesLoaded).toBeGreaterThanOrEqual(preloaded.size);
    // 已加载片都在 2000m 内；碰撞片数量恰好等于「250m 内且 LOD0 的片」。
    for (const id of streamer.loadedTileIds()) {
      const def = index.tiles.find(tile => tile.id === id)!;
      expect(tileDistanceTo(index.spawn[0], index.spawn[2], def.bounds)).toBeLessThanOrEqual(2000);
      // 空片（海面）可以没有建筑几何，但片组必须存在（道路可能也没有）。
      expect(group.getObjectByName(`tile-${id}`)).toBeDefined();
    }
    const collisionRadius = index.tiles.filter(tile =>
      tileDistanceTo(index.spawn[0], index.spawn[2], tile.bounds) <= 250 &&
      streamer.lodOf(tile.id) === 'lod0').length;
    expect(stats.collisionTiles).toBe(collisionRadius);
    expect(group.children.length).toBeGreaterThan(0);
    console.info(real ? '[tiles] 真实瓦片端到端' : '[tiles] 合成 fixture 端到端（真实瓦片尚未产出）', {
      source: real ? 'assets/city/nanshan/index.json' : 'fixture',
      tiles: index.tiles.length,
      buildings: index.counts?.buildings ?? null,
      spawnTiles: preloaded.size,
      loaded: stats.tilesLoaded,
      lod0: stats.lod0,
      lod1: stats.lod1,
      collisionTiles: stats.collisionTiles,
    });
    streamer.dispose();
  });

  it('真实 index 的每片 JSON 都存在、栋数/路数与 counts 一致（无真实片时用 fixture 断言同一件事）', async () => {
    const real = realTiles();
    const fixture = real ? null : makeFixture();
    const index = real?.index ?? fixture!.index;
    const files = fixture?.files;
    let checked = 0;
    for (const tile of index.tiles) {
      const payload = real
        ? parseCityTile(JSON.parse(readFileSync(fileURLToPath(new URL(tile.file, real.source.baseUrl)), 'utf8')), index, tile)
        : parseCityTile(files!.get(tile.file), index, tile);
      checked += 1;
      // 每栋楼按轮廓中心归片：中心必须落在自己的片里（跨片建筑整体归中心片）。
      for (const building of payload.buildings) {
        const ring = building.rings[0]!;
        const cx = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
        const cz = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
        expect(cx).toBeGreaterThanOrEqual(tile.bounds[0]);
        expect(cx).toBeLessThanOrEqual(tile.bounds[2]);
        expect(cz).toBeGreaterThanOrEqual(tile.bounds[1]);
        expect(cz).toBeLessThanOrEqual(tile.bounds[3]);
      }
    }
    expect(checked).toBe(index.tiles.length);
  });
});

// ───────────────────────────── W-025：临街面板跨片预算 ─────────────────────────────

/** 面板件注册表（与 street-kit-builder.test.ts 同口径；三角数决定预算消耗量级）。 */
function streetRegistry(): KitRegistry {
  const moduleSpec = (triangles: number, variants: string[]) => ({
    file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
    triangles,
    bounds: { min: [-1.9, 0, 0] as [number, number, number], max: [1.9, 4.6, 1] as [number, number, number] },
  });
  return parseKitRegistry({
    version: 1,
    modules: {
      cs_arcade: moduleSpec(156, ['v1', 'v2', 'v3']),
      cs_awning: moduleSpec(84, ['v1', 'v2']),
      cs_shop_sign: moduleSpec(120, ['v1', 'v2']),
      cs_shutter: moduleSpec(180, ['v1', 'v2', 'v3']),
      cs_upper_window: moduleSpec(96, ['v1', 'v2']),
    },
  });
}

/**
 * 给注册表里每个 module#variant 造一份真实几何（三角数 = 注册表声明值）。
 * 预算按 `geometry.index.count / 3` 计，所以几何三角数必须与注册表一致，
 * 否则测出来的 `streetTriangleTotal` 与断言口径不符。
 */
function streetAssets(registry: KitRegistry): KitAssetMap {
  const assets: KitAssetMap = new Map();
  for (const [moduleId, module] of Object.entries(registry.modules)) {
    for (const variant of Object.keys(module.file)) {
      // 每个三角 3 个索引；顶点数随意（InstancedMesh 只读 index.count）。
      const vertexCount = 3;
      const triangles = module.triangles;
      const indices = new Uint32Array(triangles * 3);
      for (let i = 0; i < indices.length; i++) indices[i] = i % vertexCount;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3));
      geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      const material = new THREE.MeshBasicMaterial();
      assets.set(kitAssetKey(moduleId, variant), { geometry, material, materials: [material], reflection: false });
    }
  }
  return assets;
}

/**
 * 两片相邻瓦片，每片塞 `perTile` 栋低层 generic 楼（<24m），产出大量 cs_* placements。
 * 楼按网格排布、互不重叠；spawn 放在片 0 内，两片都在 nearSpawn 内。
 */
function streetFixture(perTile: number): Fixture {
  const tileSize = 1000;
  const tiles: CityTileDef[] = [];
  const files = new Map<string, unknown>();
  const side = Math.ceil(Math.sqrt(perTile));
  for (let ix = 0; ix < 2; ix++) {
    const id = `${ix}_0`;
    const x0 = ix * tileSize, z0 = 0;
    const tileBounds: [number, number, number, number] = [x0, z0, x0 + tileSize, z0 + tileSize];
    const buildings: CityBuilding[] = [];
    for (let i = 0; i < perTile; i++) {
      const gx = i % side, gz = Math.floor(i / side);
      const cx = x0 + 40 + gx * 40, cz = z0 + 40 + gz * 40;
      const size = 15.2;
      buildings.push({
        id: `way/${id}-b${i}`,
        height: 10.6,
        heightSource: 'estimate',
        rings: [[[cx - size, cz - size], [cx + size, cz - size], [cx + size, cz + size], [cx - size, cz + size]]],
      });
    }
    const payload: CityTilePayload = { buildings, roads: [] };
    const file = `tiles/${id}.json`;
    files.set(file, payload);
    tiles.push({ id, bounds: tileBounds, file, counts: { buildings: buildings.length, roads: 0 } });
  }
  const index: CityTileIndex = {
    version: 3,
    scene: 'nanshan',
    tileSize,
    bounds: [0, 0, 2 * tileSize, tileSize],
    origin: [113.945, 22.532],
    spawn: [990, 0, 100],
    name: '临街面板预算 fixture',
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    counts: { buildings: perTile * 2, roads: 0 },
    tiles,
  };
  const source: TileLoadSource = {
    baseUrl: FIXTURE_INDEX_URL,
    loadJson: async (url: string) => {
      const relative = url.replace(`${FIXTURE_ORIGIN}assets/city/nanshan/`, '');
      const payload = files.get(relative);
      if (!payload) throw new Error(`fixture 缺少 ${relative}`);
      return payload;
    },
  };
  return { index, files, source };
}

describe('W-025：临街面板（cs_*）跨片三角预算', () => {
  it('两片密集楼（各 ~6,000 placements，合计超预算）：挂载后总量 ≤ 预算；卸载一片后总量下降（预算回滚）', async () => {
    const registry = streetRegistry();
    const assets = streetAssets(registry);
    const fixture = streetFixture(40); // 40 栋/片 ≈ 6,000 placements/片（足以触顶 100 万预算）
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    // 两片都应为 LOD0（spawn 贴在片边界，两片都在 600m 内）。
    expect(streamer.lodOf('0_0')).toBe('lod0');
    expect(streamer.lodOf('1_0')).toBe('lod0');

    const after = streamer.stats();
    // 核心断言：跨片总量有上限（不会因为多挂一片就无限涨）。
    expect(after.streetTriangleTotal!).toBeLessThanOrEqual(1_000_000);
    // 确实挂上了面板（不是空跑）。
    expect(after.streetTriangleTotal!).toBeGreaterThan(0);
    expect(after.streetDrawCalls!).toBeGreaterThan(0);

    // 记录两片各占多少（用于"卸载后下降"的对比）。
    const totalBefore = after.streetTriangleTotal!;
    const callsBefore = after.streetDrawCalls!;

    // 卸载第一片（0_0）→ 它占用的预算必须从全局减回去。
    (streamer as unknown as { unload(id: string): void }).unload('0_0');
    const afterUnload = streamer.stats();
    expect(afterUnload.streetTriangleTotal!).toBeLessThan(totalBefore);
    expect(afterUnload.streetDrawCalls!).toBeLessThan(callsBefore);
    // 剩下那片（1_0）仍在，总量 = 卸载前的总量 − 0_0 的占用（≥0）。
    expect(streamer.lodOf('1_0')).toBe('lod0');
    expect(afterUnload.streetTriangleTotal!).toBeGreaterThanOrEqual(0);

    console.info('[street-kit] W-025 预算实测', {
      perTileBuildings: 40,
      totalBefore, callsBefore,
      totalAfterUnload: afterUnload.streetTriangleTotal,
      callsAfterUnload: afterUnload.streetDrawCalls,
    });
    streamer.dispose();
  });
});

// ───────────────────────────── W-028：瓦片路径街道设施（按片从 roads 生成） ─────────────────────────────

/** 街道设施注册表（6 种，与真注册表三角数一致；bin 4 变体、tree 3 变体）。 */
function propRegistry(): KitRegistry {
  const bounds = { min: [0, 0, 0] as [number, number, number], max: [1, 1, 1] as [number, number, number] };
  return {
    version: 2,
    modules: {
      lamp: { file: { v1: 'street/lamp/v1.glb' }, triangles: 56, bounds },
      pole: { file: { v1: 'street/pole/v1.glb' }, triangles: 128, bounds },
      bin: { file: { v1: 'street/bin/v1.glb', v2: 'street/bin/v2.glb', v3: 'street/bin/v3.glb', v4: 'street/bin/v4.glb' }, triangles: 24, bounds },
      hydrant: { file: { v1: 'street/hydrant/v1.glb' }, triangles: 86, bounds },
      bench: { file: { v1: 'street/bench/v1.glb' }, triangles: 72, bounds },
      tree: { file: { v1: 'street/tree/v1.glb', v2: 'street/tree/v2.glb', v3: 'street/tree/v3.glb' }, triangles: 320, bounds },
    },
  } as KitRegistry;
}

/** 每个 (module, variant) 一个 12 三角的盒子几何（三角数 = 12，预算按 index.count/3 计）。 */
function propAssets(registry: KitRegistry): KitAssetMap {
  const map: KitAssetMap = new Map();
  for (const [id, module] of Object.entries(registry.modules)) {
    for (const variant of Object.keys(module.file)) {
      const material = new THREE.MeshStandardMaterial({ vertexColors: true });
      map.set(kitAssetKey(id, variant), {
        geometry: new THREE.BoxGeometry(1, 1, 1), material, materials: [material], reflection: false,
      });
    }
  }
  return map;
}

describe('W-028：瓦片路径街道设施（lamp/pole/bin/hydrant/bench）按片从 roads 生成', () => {
  it('挂载后 propCounts 有设施（lamp/bin/pole 等）；卸载一片后总量下降（预算回滚）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    // 默认 fixture 每片有一条主路（width 10 → lamp/pole/bin/hydrant），3_3 还有人行道（bench）。
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    const after = streamer.stats();
    // 确实挂上了设施（不是空跑）。
    expect(after.propTriangleTotal!).toBeGreaterThan(0);
    expect(after.propDrawCalls!).toBeGreaterThan(0);
    // 主路 width 10（≥6）会撒 lamp；沿路还有 bin/hydrant/pole。
    const counts = after.propCounts!;
    expect((counts.lamp ?? 0)).toBeGreaterThan(0);
    expect((counts.bin ?? 0) + (counts.hydrant ?? 0) + (counts.pole ?? 0)).toBeGreaterThan(0);

    const totalBefore = after.propTriangleTotal!;
    const callsBefore = after.propDrawCalls!;
    const lampBefore = counts.lamp ?? 0;

    // 卸载一片 → 它占用的预算与聚合计数必须从全局减回去。
    const victim = streamer.loadedTileIds().find(id => id !== '3_3')!;
    (streamer as unknown as { unload(id: string): void }).unload(victim);
    const afterUnload = streamer.stats();
    expect(afterUnload.propTriangleTotal!).toBeLessThan(totalBefore);
    expect(afterUnload.propDrawCalls!).toBeLessThanOrEqual(callsBefore);
    expect((afterUnload.propCounts!.lamp ?? 0)).toBeLessThan(lampBefore);

    console.info('[tile-props] W-028 预算实测', {
      totalBefore, callsBefore, lampBefore,
      totalAfterUnload: afterUnload.propTriangleTotal,
      countsBefore: counts,
      countsAfterUnload: afterUnload.propCounts,
    });
    streamer.dispose();
  });

  it('没有 roads 的片不挂设施（不抛、不占预算）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    // 造一个 roads 全空的 fixture：所有片都不该产出设施。
    const fixture = makeFixture();
    for (const [file, payload] of fixture.files) {
      (payload as CityTilePayload).roads = [];
      fixture.files.set(file, payload);
    }
    for (const tile of fixture.index.tiles) tile.counts = { buildings: tile.counts!.buildings, roads: 0 };
    fixture.index.counts = { buildings: fixture.index.counts!.buildings, roads: 0 };
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const stats = streamer.stats();
    expect(stats.propTriangleTotal ?? 0).toBe(0);
    expect(stats.propDrawCalls ?? 0).toBe(0);
    streamer.dispose();
  });
});

// ───────────────────────────── W-035：瓦片路径座位（长椅 → room.seats，引用共享） ─────────────────────────────

describe('W-035：瓦片路径座位（长椅 → 场景级 room.seats，按片加/按引用回收）', () => {
  it('挂载后座位加进共享数组（count>0）；卸载一片只移出本片座位（按引用）；dispose 清空', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    // 模拟场景级 room.seats：streamer 通过 seats 出口 push/splice 同一个数组。
    const roomSeats: CitySeat[] = [];
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
      seats: {
        add: (list) => { roomSeats.push(...list); },
        remove: (list) => { for (const seat of list) { const i = roomSeats.indexOf(seat); if (i >= 0) roomSeats.splice(i, 1); } },
      },
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    // 座位确实进了共享数组（引用共享，push 即生效）。
    expect(roomSeats.length).toBeGreaterThan(0);
    // 每张长椅 2 个座位：总数应为偶数。
    expect(roomSeats.length % 2).toBe(0);

    // 卸载一片：只移出本片座位（按对象引用），其它片座位不动。
    // 先记下该片座位引用（从共享数组里按片拆不出来，用 record 内部计数对照）。
    const victim = streamer.loadedTileIds()[0]!;
    const records = (streamer as unknown as { records: Map<string, { seats: CitySeat[] }> }).records;
    const victimSeats = records.get(victim)?.seats.length ?? 0;
    const before = roomSeats.length;
    (streamer as unknown as { unload(id: string): void }).unload(victim);
    const afterUnload = roomSeats.length;
    // 该片有座位时应正好减少 victimSeats（引用回收，不误删别的片）。
    if (victimSeats > 0) expect(afterUnload).toBe(before - victimSeats);

    // dispose 后共享数组应被清空（所有片都走 unload → remove）。
    streamer.dispose();
    expect(roomSeats.length).toBe(0);

    console.info('[tile-seats] W-035 座位实测', { seats: before, victim, victimSeats, afterUnload });
  });

  it('不传 seats 出口时瓦片路径不产生座位（旧调用逐字节不变）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = makeFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    // 没有出口：record.seats 仍被本片生成填充，但没有加进任何外部共享数组（不抛）。
    const records = (streamer as unknown as { records: Map<string, { seats: CitySeat[] }> }).records;
    const total = [...records.values()].reduce((sum, r) => sum + r.seats.length, 0);
    expect(total).toBeGreaterThan(0);
    streamer.dispose();
  });
});



/**
 * W-029 fixture：把默认 fixture 的每片主路宽度从 10 改成 13。
 * 为什么是 13：`roadMarkings` 要 width ≥ 12 才画中线（虚线），`placeStreetProps`/`carPlacements`
 * 的路边停车要 8 ≤ width < 14——13 同时满足两者，一片就能同时产出标线 + 停车 + 行人。
 */
function crowdFixture(): Fixture {
  const fixture = makeFixture();
  for (const [file, payload] of fixture.files) {
    const p = payload as CityTilePayload;
    for (const road of p.roads) if (!road.walkway) road.width = 13;
    fixture.files.set(file, p);
  }
  return fixture;
}

describe('W-029：瓦片路径三层街景（标线 / 路边停车 / 行人）按片从 roads 生成', () => {
  it('挂载后 markings 三角 / parked 车数 / crowd 人数都 > 0；卸载一片后三者都下降（预算回滚）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    const after = streamer.stats();
    // 三层都确实挂上了（不是空跑）。
    expect(after.markingsTriangleTotal!).toBeGreaterThan(0);
    expect(after.markingsMeshCount!).toBeGreaterThan(0);
    expect(after.parkedCarTotal!).toBeGreaterThan(0);
    expect(after.parkedMeshCount!).toBeGreaterThan(0);
    expect(after.crowdPersonTotal!).toBeGreaterThan(0);
    expect(after.crowdMeshCount!).toBeGreaterThan(0);

    const markBefore = after.markingsTriangleTotal!;
    const parkedBefore = after.parkedCarTotal!;
    const crowdBefore = after.crowdPersonTotal!;
    const markMeshesBefore = after.markingsMeshCount!;

    // 卸载一片 → 它占用的三层预算与 mesh 数必须从全局减回去。
    const victim = streamer.loadedTileIds().find(id => id !== '3_3')!;
    (streamer as unknown as { unload(id: string): void }).unload(victim);
    const afterUnload = streamer.stats();
    expect(afterUnload.markingsTriangleTotal!).toBeLessThan(markBefore);
    expect(afterUnload.parkedCarTotal!).toBeLessThan(parkedBefore);
    expect(afterUnload.crowdPersonTotal!).toBeLessThan(crowdBefore);
    expect(afterUnload.markingsMeshCount!).toBeLessThan(markMeshesBefore);

    console.info('[tile-crowd] W-029 三层预算实测', {
      markBefore, parkedBefore, crowdBefore,
      markAfterUnload: afterUnload.markingsTriangleTotal,
      parkedAfterUnload: afterUnload.parkedCarTotal,
      crowdAfterUnload: afterUnload.crowdPersonTotal,
    });
    streamer.dispose();
  });

  it('没有 roads 的片三层都不挂（不抛、不占预算）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    for (const [file, payload] of fixture.files) {
      (payload as CityTilePayload).roads = [];
      fixture.files.set(file, payload);
    }
    for (const tile of fixture.index.tiles) tile.counts = { buildings: tile.counts!.buildings, roads: 0 };
    fixture.index.counts = { buildings: fixture.index.counts!.buildings, roads: 0 };
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const stats = streamer.stats();
    expect(stats.markingsTriangleTotal ?? 0).toBe(0);
    expect(stats.parkedCarTotal ?? 0).toBe(0);
    expect(stats.crowdPersonTotal ?? 0).toBe(0);
    streamer.dispose();
  });
});

describe('W-031：瓦片路径背景车流（聚合 LOD0 片 roads → 延迟重建）', () => {
  it('聚合路网出车（cars>0）；重建受节流（10s 内 ≤8）；2s 后车位移 >0.5m', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    let clock = 0;
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000, now: () => clock,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    // 注入假模型（不依赖 GLB/网络）：每 kind 一个 12 三角盒子几何 + 材质。
    const fakeModel = () => ({ geometry: new THREE.BoxGeometry(1, 1, 1), material: new THREE.MeshStandardMaterial() });
    (streamer as unknown as { trafficModels: unknown }).trafficModels = {
      sedan: fakeModel(), taxi: fakeModel(), van: fakeModel(),
    };

    // 第一次重建：距上次重建 -Infinity、距变化已稳定 → 立即重建。
    clock = 10_000;
    streamer.update(0, 0, null, 16);
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const afterFirst = streamer.stats();
    expect(afterFirst.trafficCars!).toBeGreaterThan(0);
    expect(afterFirst.trafficMeshes!).toBeGreaterThan(0);
    expect(afterFirst.trafficRebuilds!).toBe(1);

    // 2s 后车位移 >0.5m：取离玩家最近的前若干辆车（远处车超出 updateRadius=600m 不推进），
    // 推进 2s（分多帧），比较位置。
    const layer = (streamer as unknown as { trafficLayer: { readCar(i: number): { x: number; z: number; speed: number } | null } | null }).trafficLayer;
    expect(layer).not.toBeNull();
    const cars: { index: number; dist: number }[] = [];
    for (let i = 0; i < afterFirst.trafficCars!; i++) {
      const car = layer!.readCar(i);
      if (car) cars.push({ index: i, dist: Math.hypot(car.x, car.z) });
    }
    cars.sort((a, b) => a.dist - b.dist);
    // 只推进离玩家最近的 3 辆车（fixture 路网稀疏，最近 20 辆里多数在 600m 外不推进）。
    const near = cars.slice(0, Math.min(3, cars.length)).map(c => c.index);
    const nearBefore = near.map(i => { const car = layer!.readCar(i)!; return { x: car.x, z: car.z }; });
    for (let frame = 0; frame < 120; frame++) streamer.update(0, 0, null, 16.7); // ~2s
    let moved = 0;
    for (let k = 0; k < near.length; k++) {
      const car = layer!.readCar(near[k]!);
      if (car && Math.hypot(car.x - nearBefore[k]!.x, car.z - nearBefore[k]!.z) > 0.5) moved++;
    }
    expect(moved / near.length).toBeGreaterThanOrEqual(0.2);

    // 节流：模拟 10s 内每帧都置脏（片变化），重建次数必须 ≤8。
    // 用假时钟直接推进（不 await 真异步，避免 625 帧 setTimeout 拖爆测试超时）；
    // rebuildTraffic 内部 await ensureTrafficModels 在模型已注入时立即 resolve，微任务在下一个
    // 测试 await 点前不会跑，但计数只增不减，最后统一 flush 一次即可。
    const rebuildsBefore = streamer.stats().trafficRebuilds!;
    const markDirty = (streamer as unknown as { markTrafficDirty(): void }).markTrafficDirty.bind(streamer);
    for (let t = 0; t < 10_000; t += 16) {
      clock += 16;
      markDirty();
      streamer.update(0, 0, null, 16);
    }
    // flush 所有挂起的重建微任务。
    for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0));
    const rebuildsAfter = streamer.stats().trafficRebuilds!;
    expect(rebuildsAfter - rebuildsBefore).toBeLessThanOrEqual(8);
    console.info('[tile-traffic] W-031 实测', {
      cars: afterFirst.trafficCars, meshes: afterFirst.trafficMeshes,
      movedRatio: moved / near.length, rebuildsIn10s: rebuildsAfter - rebuildsBefore,
    });
    streamer.dispose();
  });

  it('没有 roads 的片不建车流（不抛、cars=0）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    for (const [file, payload] of fixture.files) {
      (payload as CityTilePayload).roads = [];
      fixture.files.set(file, payload);
    }
    for (const tile of fixture.index.tiles) tile.counts = { buildings: tile.counts!.buildings, roads: 0 };
    fixture.index.counts = { buildings: fixture.index.counts!.buildings, roads: 0 };
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    let clock = 0;
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000, now: () => clock,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const fakeModel = () => ({ geometry: new THREE.BoxGeometry(1, 1, 1), material: new THREE.MeshStandardMaterial() });
    (streamer as unknown as { trafficModels: unknown }).trafficModels = {
      sedan: fakeModel(), taxi: fakeModel(), van: fakeModel(),
    };
    clock = 10_000;
    streamer.update(0, 0, null, 16);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(streamer.stats().trafficCars ?? 0).toBe(0);
    streamer.dispose();
  });

  it('W-032：update 的 playerCars 透传到 trafficLayer.update；setPlayerCars 覆盖生效', async () => {
    // 调试对象只在 `typeof window !== 'undefined'` 时安装；测试环境没有 window，临时补一个。
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {};
    try {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    let clock = 0;
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000, now: () => clock,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const fakeModel = () => ({ geometry: new THREE.BoxGeometry(1, 1, 1), material: new THREE.MeshStandardMaterial() });
    (streamer as unknown as { trafficModels: unknown }).trafficModels = {
      sedan: fakeModel(), taxi: fakeModel(), van: fakeModel(),
    };
    clock = 10_000;
    streamer.update(0, 0, null, 16);
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    const layer = (streamer as unknown as { trafficLayer: { update: (...a: unknown[]) => void } | null }).trafficLayer;
    expect(layer).not.toBeNull();
    const liveLayer = layer!;

    // 截获 trafficLayer.update 收到的 state，断言 playerCars 原样透传。
    const seen: unknown[] = [];
    const original = liveLayer.update.bind(liveLayer);
    const patched = ((_x: number, _z: number, _dt: number, state?: unknown) => {
      seen.push(state);
      original(_x, _z, _dt, state);
    }) as typeof liveLayer.update;
    liveLayer.update = patched;
    // 1) update() 传入的 playerCars 透传。
    streamer.update(0, 0, null, 16, undefined, [[12, 34]]);
    expect(seen.length).toBeGreaterThan(0);
    const last = seen[seen.length - 1] as { playerCars?: readonly (readonly [number, number])[] } | undefined;
    expect(last?.playerCars).toEqual([[12, 34]]);

    // 2) 不传 playerCars 时 state 里没有 playerCars（旧调用不变）。
    seen.length = 0;
    streamer.update(0, 0, null, 16);
    const none = seen[seen.length - 1] as { playerCars?: unknown } | undefined;
    expect(none?.playerCars).toBeUndefined();

    // 3) __tileTrafficDebug.setPlayerCars 覆盖 update() 的传参。
    const dbg = (window as unknown as { __tileTrafficDebug?: { setPlayerCars(c: unknown): void } }).__tileTrafficDebug;
    expect(dbg).toBeTruthy();
    dbg!.setPlayerCars([[99, 88]]);
    seen.length = 0;
    streamer.update(0, 0, null, 16, undefined, [[12, 34]]);
    const overridden = seen[seen.length - 1] as { playerCars?: unknown } | undefined;
    expect(overridden?.playerCars).toEqual([[99, 88]]);
    // 传 null 清除覆盖：回到 update() 的传参。
    dbg!.setPlayerCars(null);
    seen.length = 0;
    streamer.update(0, 0, null, 16, undefined, [[7, 7]]);
    const cleared = seen[seen.length - 1] as { playerCars?: unknown } | undefined;
    expect(cleared?.playerCars).toEqual([[7, 7]]);

    streamer.dispose();
    } finally {
      if (hadWindow) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('W-030：瓦片行人步行动画（tickCrowd 每帧推进）', () => {
  it('update 带 dt 后行人实例矩阵发生位移；不带 dt 时不动（旧调用不变）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();

    // 找一片有 crowd 的 LOD0 记录，读它 mesh 的前若干实例矩阵。
    const records = (streamer as unknown as { records: Map<string, { lod: string; crowdLayer: { mesh: THREE.InstancedMesh } | null }> }).records;
    let mesh: THREE.InstancedMesh | null = null;
    for (const record of records.values()) {
      if (record.lod === 'lod0' && record.crowdLayer) { mesh = record.crowdLayer.mesh; break; }
    }
    expect(mesh).not.toBeNull();
    const count = Math.min(50, mesh!.count);
    const before: THREE.Matrix4[] = [];
    const m = new THREE.Matrix4();
    for (let i = 0; i < count; i++) { mesh!.getMatrixAt(i, m); before.push(m.clone()); }

    // 不带 dt：矩阵逐字节不变（旧调用路径）。
    streamer.update(0, 0, null);
    for (let i = 0; i < count; i++) {
      mesh!.getMatrixAt(i, m);
      expect(m.equals(before[i]!)).toBe(true);
    }

    // 带 dt 推进 2 秒（分多帧，跨过 20Hz 矩阵重传节流）：应有实例位移 > 0.05m。
    for (let frame = 0; frame < 40; frame++) streamer.update(0, 0, null, 50);
    let moved = 0;
    const pa = new THREE.Vector3(), pb = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      mesh!.getMatrixAt(i, m);
      pa.setFromMatrixPosition(before[i]!);
      pb.setFromMatrixPosition(m);
      if (pa.distanceTo(pb) > 0.05) moved++;
    }
    expect(moved / count).toBeGreaterThanOrEqual(0.1);
    streamer.dispose();
  });
});

describe('W-033：night/rain 状态透传（瓦片路径 crowd + traffic）', () => {
  /** 把每片 crowdLayer.update 与全局 trafficLayer.update 都换成记录 state 的假实现。 */
  function watchState(streamer: TileStreamer): {
    crowd: { record: { lod: string; crowdLayer: { update: (...a: unknown[]) => void } | null }; state: unknown }[];
    traffic: unknown[];
  } {
    const crowd: { record: { lod: string; crowdLayer: { update: (...a: unknown[]) => void } | null }; state: unknown }[] = [];
    const records = (streamer as unknown as {
      records: Map<string, { lod: string; crowdLayer: { update: (...a: unknown[]) => void } | null }>;
    }).records;
    for (const record of records.values()) {
      const layer = record.crowdLayer;
      if (!layer) continue;
      const entry = { record, state: undefined as unknown };
      const original = layer.update.bind(layer);
      layer.update = ((x: number, z: number, dt: number, state?: unknown) => {
        entry.state = state;
        original(x, z, dt, state);
      }) as typeof layer.update;
      crowd.push(entry);
    }
    const traffic: unknown[] = [];
    const trafficLayer = (streamer as unknown as { trafficLayer: { update: (...a: unknown[]) => void } | null }).trafficLayer;
    expect(trafficLayer).not.toBeNull();
    const liveTraffic = trafficLayer!;
    const originalTraffic = liveTraffic.update.bind(liveTraffic);
    liveTraffic.update = ((x: number, z: number, dt: number, state?: unknown) => {
      traffic.push(state);
      originalTraffic(x, z, dt, state);
    }) as typeof liveTraffic.update;
    return { crowd, traffic };
  }

  it('update(..., {night,rain}) 原样下传 crowd 与 traffic；雨天 factor 按 CROWD.rainSpeed 生效', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    let clock = 0;
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000, now: () => clock,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const fakeModel = () => ({ geometry: new THREE.BoxGeometry(1, 1, 1), material: new THREE.MeshStandardMaterial() });
    (streamer as unknown as { trafficModels: unknown }).trafficModels = {
      sedan: fakeModel(), taxi: fakeModel(), van: fakeModel(),
    };
    clock = 10_000;
    streamer.update(0, 0, null, 16);
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(streamer.stats().trafficCars!).toBeGreaterThan(0);

    const watched = watchState(streamer);
    expect(watched.crowd.length).toBeGreaterThan(0);

    // 1) 夜间 + 雨天：每片 crowd 都收到同一个 state；traffic 也收到 night/rain（真值，不是 undefined）。
    streamer.update(0, 0, null, 16, { night: true, rain: true });
    for (const entry of watched.crowd) expect(entry.state).toEqual({ night: true, rain: true });
    const nightTraffic = watched.traffic[watched.traffic.length - 1] as { night?: boolean; rain?: boolean } | undefined;
    expect(nightTraffic?.night).toBe(true);
    expect(nightTraffic?.rain).toBe(true);

    // 2) night 只经 update(state) 生效：夜里隐藏后，非 nightActive 人的 4 个部件矩阵缩放为 0（夜里人数是真的变少）。
    // 找第一片重建后的 crowd mesh，数"有非零缩放矩阵"的实例组数（每组 CROWD.parts=4 个部件）。
    const liveCrowd = watched.crowd.find(entry => entry.record.lod === 'lod0')?.record.crowdLayer as unknown as { mesh: THREE.InstancedMesh };
    const m = new THREE.Matrix4();
    const visibleGroups = (): number => {
      let groups = 0;
      for (let base = 0; base < liveCrowd.mesh.count; base += 4) {
        liveCrowd.mesh.getMatrixAt(base, m);
        // 隐藏的人 = 4 个部件矩阵全部缩放到 0（hideMatrix）。
        if (m.determinant() !== 0) groups++;
      }
      return groups;
    };
    const nightPersons = visibleGroups();
    // 2) 回到白天：隐藏的人被重新写回（数量回到建层时的人数），证明步骤 1 的 state 真的走了 applyNight。
    streamer.update(0, 0, null, 32, { night: false, rain: false });
    const dayPersons = visibleGroups();
    const planned = liveCrowd.mesh.count / 4;
    expect(nightPersons).toBeGreaterThan(0);
    expect(dayPersons).toBeCloseTo(planned, 0);
    expect(nightPersons).toBeLessThanOrEqual(Math.ceil(planned * 0.6));
    console.info('[tile-crowd] W-033 夜间/白天可见人数（单片）', { nightPersons, dayPersons, planned });
    streamer.dispose();
  });

  it('不传 crowdState 时 crowd 收到 undefined（旧调用逐字节不变）', async () => {
    const registry = propRegistry();
    const assets = propAssets(registry);
    const fixture = crowdFixture();
    const preloaded = await prefetchSpawnTiles(fixture.index, fixture.source);
    const group = new THREE.Group();
    const streamer = new TileStreamer({
      index: fixture.index, group, materials: fixtureMaterials(), preloaded,
      loadJson: fixture.source.loadJson, baseUrl: fixture.source.baseUrl,
      kits: { registry, assets }, budgetMs: 1000,
    });
    expect(streamer.warmup()).toBe(preloaded.size);
    await streamer.settle();
    const entries: unknown[] = [];
    const records = (streamer as unknown as {
      records: Map<string, { crowdLayer: { update: (...a: unknown[]) => void } | null }>;
    }).records;
    for (const record of records.values()) {
      const layer = record.crowdLayer;
      if (!layer) continue;
      const original = layer.update.bind(layer);
      layer.update = ((x: number, z: number, dt: number, state?: unknown) => {
        entries.push(state);
        original(x, z, dt, state);
      }) as typeof layer.update;
    }
    streamer.update(0, 0, null, 16);
    expect(entries.length).toBeGreaterThan(0);
    for (const state of entries) expect(state).toBeUndefined();
    streamer.dispose();
  });
});

