/**
 * 名字牌（nameplate）——只给具名楼加“名字”，不做立面（D2 档 C，2026-12-15）。
 *
 * 路径：**1 张 Canvas 文字图集 + 1 个合并 mesh**。每块牌只是 1 个四边形（2 三角），
 * UV 指向图集里自己那一格；整层恒为 **1 drawCall**（合并 mesh），与块数无关。
 * 为什么不用 Sprite：Sprite 逐个体一个 drawCall，402 栋具名楼就是 +402，桌面预算
 * drawCall ≤600 直接破。合并成单 mesh 后 +1，块数再多也不涨 drawCall。
 *
 * 数据来源：只吃 `data.navLandmarks`（+ 可选 `data.buildings` 里的出生点近景具名楼）。
 * 瓦片路径与单 JSON 路径都从同一份 `navLandmarks` 取（index.json 与 futian.json 的
 * 80 条逐条同名同高、坐标差 <1m），所以**两条路径块数确定性相同**。
 *
 * 为什么浮在“楼顶上空”而不是贴外墙面：瓦片/landmark 数据只有中心点 + 高度，**没有
 * 楼轮廓**，算不出外墙面退让量；浮在顶上空可跨两条路径通用，也不会与楼体穿插。
 * 朝向：法线指向 spawn（固定），保证出生点视角能读到正面（瓦片路径无全量路网，
 * 逐栋“最近道路”朝向不可得）。
 *
 * 纯函数分层（都可在 node/vitest 里跑，不需要 document / WebGL）：
 *   - `nameplatePlates()`  上榜集合 + 每块牌的位置/尺寸（纯数字）
 *   - `packNameplateAtlas()`  图集 shelf 打包（纯数字：每格像素矩形 + UV）
 *   - `nameplatesGeometry()`  四边形几何（position/normal/uv），userData 带统计
 *   - `nameplateTexture()`  画 canvas → CanvasTexture（**浏览器专用**，node 下返回 null）
 *   - `nameplateLayer()`  上面几件拼成 { geometry, material }，给 runtime 一行挂载
 */

import * as THREE from 'three';
import type { CityBuilding, CityData, CityNavLandmark, Point2 } from './data';

export const NAMEPLATE = {
  /** 只在这些场景挂（futian 先行；扩城只改这里，runtime 不用动）。 */
  scenes: new Set<string>(['futian']),
  /** 图集宽（像素）。shelf 打包，行高 = cellHeight。 */
  atlasWidth: 2048,
  /** 单格高（像素）。文字像素密度由它决定；改小省显存、改大更清晰。 */
  cellHeight: 96,
  /** 单格最大宽（像素），防止超长名字撑爆一行。 */
  maxCellWidth: 1024,
  /** 出生点近景半径（米）：把 200m 内、不在 navLandmarks 的具名楼也上榜。 */
  nearRadius: 200,
  /** 牌高随楼高：h = clamp(H * heightRatio, minHeight, maxHeight) 米。 */
  heightRatio: 0.04,
  minHeight: 5,
  maxHeight: 16,
  /** 牌底沿抬高：gap = clamp(H * gapRatio, minGap, maxGap) 米。
   * 必须抬得够高：牌只比屋顶高一点点时，从地面仰视会被楼自己的屋顶边缘挡住（实测）。 */
  gapRatio: 0.05,
  minGap: 4,
  maxGap: 18,
  /** 牌宽 = 牌高 × aspect；aspect = clamp(0.9*字数单位 + 0.5, minAspect, maxAspect)。 */
  minAspect: 2.0,
  maxAspect: 3.6,
} as const;

export interface NameplateStats {
  plates: number;
  triangles: number;
  atlasWidth: number;
  atlasHeight: number;
}

/** 一块牌：世界坐标（米），正面朝 spawn，尺寸（米），图集 UV（0..1）。 */
export interface NameplatePlate {
  id: string;
  name: string;
  height: number;
  /** 牌中心（世界米）。 */
  x: number;
  y: number;
  z: number;
  /** 法线指向 spawn（水平单位向量）。 */
  nx: number;
  nz: number;
  width: number;
  heightM: number;
  /** 图集 UV：u0/u1 横向，v0 底 / v1 顶。 */
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/** 图集里一格（像素，左上角为原点，y 向下——canvas 习惯）。 */
export interface AtlasCell {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 文字“字数单位”：CJK 计 1，半角字母/数字 0.6，分隔符 0.5，空格 0.35。 */
export function textUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === ' ' || ch === '\u3000') units += 0.35;
    else if ('·・-—:：'.includes(ch)) units += 0.5;
    else if (code < 128) units += 0.6;
    else units += 1;
  }
  return units;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** 牌高（米），随楼高。 */
export function plateHeight(buildingHeight: number): number {
  return clamp(buildingHeight * NAMEPLATE.heightRatio, NAMEPLATE.minHeight, NAMEPLATE.maxHeight);
}

/** 牌宽高比，随名字长度（字越多越宽）。 */
export function plateAspect(name: string): number {
  return clamp(textUnits(name) * 0.9 + 0.5, NAMEPLATE.minAspect, NAMEPLATE.maxAspect);
}

interface PlateSeed {
  id: string;
  name: string;
  height: number;
  /** 平面中心（世界米）。 */
  x: number;
  z: number;
}

/** 多边形面积（外环 - 洞），用于“同名取最大碎片”。与 streetfront 同口径。 */
function polygonArea(rings: readonly Point2[][]): number {
  const ring = rings[0];
  if (!ring || ring.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i]!;
    const [x1, z1] = ring[(i + 1) % ring.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return Math.abs(area) / 2;
}

function ringCentroid(rings: readonly Point2[][]): [number, number] {
  const ring = rings[0] ?? [];
  if (!ring.length) return [0, 0];
  let x = 0, z = 0;
  for (const [px, pz] of ring) { x += px; z += pz; }
  return [x / ring.length, z / ring.length];
}

/**
 * 选上榜集合：navLandmarks 去重（同名取最高）+ 出生点近景具名楼（同名取最大碎片）。
 * 纯函数；`buildings` 缺省（瓦片路径只喂 spawn 预取片的楼）时只出 navLandmarks。
 */
export function plateSeeds(data: CityData, buildings?: readonly CityBuilding[]): PlateSeed[] {
  const byName = new Map<string, PlateSeed>();
  const nav = (data.navLandmarks ?? []) as CityNavLandmark[];
  for (const entry of nav) {
    const prev = byName.get(entry.name);
    if (!prev || entry.height > prev.height) {
      byName.set(entry.name, { id: entry.id, name: entry.name, height: entry.height, x: entry.x, z: entry.z });
    }
  }
  const spawn = data.spawn;
  const buildingList = buildings ?? data.buildings ?? [];
  // 同名楼里取面积最大的那块（GloBFP 碎片常有 3~6 片主/裙楼，取最大片当代表）。
  const best = new Map<string, { seed: PlateSeed; area: number }>();
  for (const building of buildingList) {
    if (!building.name) continue;
    const area = polygonArea(building.rings);
    const current = best.get(building.name);
    if (current && current.area >= area) continue;
    const [cx, cz] = ringCentroid(building.rings);
    best.set(building.name, { area, seed: { id: building.id, name: building.name, height: building.height, x: cx, z: cz } });
  }
  for (const [name, { seed }] of best) {
    if (byName.has(name)) continue;
    const distance = Math.hypot(seed.x - spawn[0], seed.z - spawn[2]);
    if (distance <= NAMEPLATE.nearRadius) byName.set(name, seed);
  }
  // 名字稳定排序：先按高度降序、再按名字，保证跨路径/跨次确定性。
  return [...byName.values()].sort((left, right) =>
    right.height - left.height || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/**
 * shelf 打包：把每块牌的名字放进一格（宽由 aspect 定），按行排进 atlasWidth 宽的图集。
 * 返回每格的像素矩形与图集尺寸（高取 2 的幂，向上取整）。
 */
export function packNameplateAtlas(seeds: readonly PlateSeed[]): { cells: AtlasCell[]; atlasWidth: number; atlasHeight: number } {
  const cellH = NAMEPLATE.cellHeight;
  const atlasWidth = NAMEPLATE.atlasWidth;
  const cells: AtlasCell[] = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  for (const seed of seeds) {
    const aspect = plateAspect(seed.name);
    const cellW = Math.min(NAMEPLATE.maxCellWidth, Math.max(1, Math.round(cellH * aspect)));
    if (cursorX + cellW > atlasWidth) {
      cursorY += rowHeight;
      cursorX = 0;
      rowHeight = 0;
    }
    cells.push({ x: cursorX, y: cursorY, w: cellW, h: cellH });
    cursorX += cellW;
    rowHeight = Math.max(rowHeight, cellH);
  }
  const used = cursorY + rowHeight;
  let atlasHeight = 1;
  while (atlasHeight < used) atlasHeight *= 2;
  return { cells, atlasWidth, atlasHeight: Math.max(atlasHeight, cellH) };
}

/** 上榜集合 + 图集布局 → 每块牌的世界位置/尺寸/UV（纯数字，可单测）。 */
export function nameplatePlates(data: CityData, buildings?: readonly CityBuilding[]): { plates: NameplatePlate[]; atlasWidth: number; atlasHeight: number; stats: NameplateStats } {
  const seeds = plateSeeds(data, buildings);
  const atlas = packNameplateAtlas(seeds);
  const spawn = data.spawn;
  const plates: NameplatePlate[] = seeds.map((seed, index) => {
    const cell = atlas.cells[index]!;
    const heightM = plateHeight(seed.height);
    const width = heightM * plateAspect(seed.name);
    const gap = clamp(seed.height * NAMEPLATE.gapRatio, NAMEPLATE.minGap, NAMEPLATE.maxGap);
    const y = seed.height + gap + heightM / 2;
    // 法线指向 spawn（水平）；楼正好在出生点时退化成 +Z。
    let nx = spawn[0] - seed.x;
    let nz = spawn[2] - seed.z;
    const len = Math.hypot(nx, nz);
    if (len < 1e-6) { nx = 0; nz = 1; } else { nx /= len; nz /= len; }
    return {
      id: seed.id, name: seed.name, height: seed.height,
      x: seed.x, y, z: seed.z, nx, nz, width, heightM,
      u0: cell.x / atlas.atlasWidth,
      u1: (cell.x + cell.w) / atlas.atlasWidth,
      // three 的 CanvasTexture 默认 flipY=true：v=1 对应 canvas 顶部（cell.y 小）。
      v1: 1 - cell.y / atlas.atlasHeight,
      v0: 1 - (cell.y + cell.h) / atlas.atlasHeight,
    };
  });
  return {
    plates,
    atlasWidth: atlas.atlasWidth,
    atlasHeight: atlas.atlasHeight,
    stats: { plates: plates.length, triangles: plates.length * 2, atlasWidth: atlas.atlasWidth, atlasHeight: atlas.atlasHeight },
  };
}

/**
 * 四边形几何（每块 2 三角）。position/normal/uv 三属性 + 索引；userData.nameplates 带统计
 * 与每块牌的名字（验收脚本读它）。
 */
export function nameplatesGeometry(data: CityData, buildings?: readonly CityBuilding[]): THREE.BufferGeometry {
  const { plates, stats } = nameplatePlates(data, buildings);
  if (!plates.length) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    (empty.userData as { nameplates?: NameplateStats }).nameplates = stats;
    return empty;
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const plate of plates) {
    // right = cross(up, n) = (nz, 0, -nx)
    const rx = plate.nz, rz = -plate.nx;
    const hw = plate.width / 2, hh = plate.heightM / 2;
    const base = positions.length / 3;
    // 角点顺序：BL BR TR TL（dx 沿 right、dy 沿上、u/v 为图集坐标）
    const corners: [number, number, number, number][] = [
      [-hw, -hh, plate.u0, plate.v0],
      [hw, -hh, plate.u1, plate.v0],
      [hw, hh, plate.u1, plate.v1],
      [-hw, hh, plate.u0, plate.v1],
    ];
    for (const [dx, dy, u, v] of corners) {
      positions.push(
        plate.x + rx * dx, plate.y + dy, plate.z + rz * dx,
      );
      normals.push(plate.nx, 0, plate.nz);
      uvs.push(u, v);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  (geometry.userData as { nameplates?: NameplateStats }).nameplates = stats;
  // 调试/验收用：每块牌名字（顺序同 4 顶点一组的顺序），便于浏览器里核对“上了哪些楼”。
  (geometry.userData as { plateNames?: string[] }).plateNames = plates.map(plate => plate.name);
  return geometry;
}

/**
 * 画图集 → CanvasTexture（**浏览器专用**；node 下无 document 返回 null）。
 * `cells` 与 `seeds` 一一对应；每格画深色底板 + 浅色文字，留 3px 亮边框读作“牌子”。
 */
export function nameplateTexture(
  seeds: readonly PlateSeed[],
  cells: readonly AtlasCell[],
  atlasWidth: number,
  atlasHeight: number,
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = atlasWidth;
  canvas.height = atlasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, atlasWidth, atlasHeight);
  for (let i = 0; i < seeds.length; i++) {
    const cell = cells[i]!;
    const seed = seeds[i]!;
    // 底板：深冷色，与夜色/白天都形成对比；3px 亮边框读作牌框。
    ctx.fillStyle = '#12181f';
    ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
    ctx.strokeStyle = '#c9d3dc';
    ctx.lineWidth = 3;
    ctx.strokeRect(cell.x + 1.5, cell.y + 1.5, cell.w - 3, cell.h - 3);
    // 文字：按格高给字号，超宽用 maxWidth 压缩，居中。
    const fontSize = Math.round(cell.h * 0.56);
    ctx.font = `600 ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f2f6fa';
    ctx.fillText(seed.name, cell.x + cell.w / 2, cell.y + cell.h / 2 + 1, Math.max(4, cell.w - 12));
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

export interface NameplateOptions {
  /** 当前场景（runtime 传 this.sceneKey）；不在 NAMEPLATE.scenes 里就返回 null。 */
  scene?: string;
  /** 桌面档才挂（runtime 传 kitsEnabled；移动档预算低，不建）。默认 true。 */
  enabled?: boolean;
  /** 可用于 200m 近景扫描的楼（瓦片路径传 spawn 预取片的楼；单 JSON 可省，默认用 data.buildings）。 */
  buildings?: readonly CityBuilding[];
  /** 强制启用（测试/其它城试点用，绕过 scenes 门）。 */
  force?: boolean;
}

export interface NameplateLayer {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  stats: NameplateStats;
}

/**
 * runtime 一行挂载的入口：拼 geometry + 材质。
 * 任何门不满足（场景不在白名单 / 移动档 / 无上榜楼 / 无 document）都返回 null，调用方 dispose 都不用管。
 */
export function nameplateLayer(data: CityData, options: NameplateOptions = {}): NameplateLayer | null {
  if (options.enabled === false) return null;
  if (!options.force && options.scene !== undefined && !NAMEPLATE.scenes.has(String(options.scene))) return null;
  const { plates, stats } = nameplatePlates(data, options.buildings);
  if (!plates.length) return null;
  const seeds = plateSeeds(data, options.buildings);
  const atlas = packNameplateAtlas(seeds);
  const texture = nameplateTexture(seeds, atlas.cells, atlas.atlasWidth, atlas.atlasHeight);
  if (!texture) return null; // node / 无 canvas
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: false,
    depthWrite: true,
    side: THREE.FrontSide,
    toneMapped: false,
    fog: true,
  });
  material.name = 'city-nameplates';
  const geometry = nameplatesGeometry(data, options.buildings);
  return { geometry, material, stats };
}
