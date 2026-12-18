/**
 * 绿地：贴地草坪/林地/花坛多边形 + 林地与大草地里的零星树。
 *
 * 数据由生成器给出（`CityData.greens`，已让出建筑/车行道/水面），这里只做渲染几何：
 * - 地块：每片（或整城）合并成**一个** mesh，高度 `GREEN_HEIGHT` 略高于地面(0)、低于车行道(0.012)
 *   与步道(0.018)，所以不需要 polygonOffset（offset 在远处会反过来盖住步道）。
 * - 树：沿用街树的外形（树干 + 树冠），但不带树池；位置按绿地 id 的 hash 抖动网格，
 *   离绿地边缘（= 建筑/车行道/水面）≥ `TREE_EDGE_CLEARANCE`，离步道也留出余量，每片封顶。
 * 纯视觉，不进碰撞。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityGreen, CityGreenKind, CityRoad, Point2 } from './data';
import { emptyGeometry } from './geometry';
import { STREET_PALETTE, stableHash } from './materials';
import { STREET_KIT } from './kit';

/** 绿地贴地高度（米）：高于地面 0，低于车行道 0.012 / 步道 0.018 / 人行道 0.035。 */
export const GREEN_HEIGHT = 0.008;
/** 每片（单 JSON 为整城）最多撒这么多棵树，控制三角形与 draw call。 */
export const GREEN_TREES_PER_TILE = 40;
/** 树离绿地边缘的最小距离：树冠半径 1.75 + 偏移 0.65 ≈ 2.4，再留 0.6。 */
export const TREE_EDGE_CLEARANCE = 3;
/** 面积 ≥ 此值的草地才撒树；花坛不撒。 */
export const GRASS_TREE_MIN_AREA = 600;

/** 每棵树占的地面（m²）：林地密、草地稀。 */
const TREE_AREA: Record<CityGreenKind, number> = { forest: 170, grass: 900, flowerbed: Infinity };

/** 顶点色（与程序纹理相乘）：偏灰的中低饱和绿，避免"荧光漆"。 */
export const GREEN_TINTS: Record<CityGreenKind, readonly [number, number, number]> = {
  grass: [0.45, 0.55, 0.37],
  forest: [0.30, 0.41, 0.29],
  flowerbed: [0.46, 0.55, 0.38],
};

export function greenArea(green: CityGreen): number {
  const area = (ring: readonly Point2[]): number => {
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
      sum += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(sum) / 2;
  };
  return green.rings.reduce((total, ring, index) => total + (index === 0 ? area(ring) : -area(ring)), 0);
}

function ringContains(ring: readonly Point2[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a[1] > z) !== (b[1] > z) && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

function segmentDistance(x: number, z: number, a: Point2, b: Point2): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared));
  return Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
}

/** 点在绿地内（外环内、洞外）。 */
export function greenContains(green: CityGreen, x: number, z: number): boolean {
  if (!ringContains(green.rings[0]!, x, z)) return false;
  return !green.rings.slice(1).some(hole => ringContains(hole, x, z));
}

/** 点到绿地任一边（外环或洞）的最短距离。 */
export function greenEdgeDistance(green: CityGreen, x: number, z: number): number {
  let best = Infinity;
  for (const ring of green.rings) {
    for (let i = 0; i < ring.length; i++) {
      best = Math.min(best, segmentDistance(x, z, ring[i]!, ring[(i + 1) % ring.length]!));
    }
  }
  return best;
}

function hash01(seed: string): number {
  return stableHash(seed) / 0x100000000;
}

export interface GreenTree {
  x: number;
  z: number;
  /** 稳定缩放 0.8–1.25。 */
  scale: number;
  /** 0..2：冠色索引。 */
  tone: number;
}

/**
 * 在林地与大草地里撒树：确定性（只取决于绿地 id 与几何）、不进建筑/车行道（绿地本身已让出）、
 * 离步道留出余量、整片封顶。网格锚在世界坐标，同一块地每次一样。
 */
export function greenTreePlacements(
  greens: readonly CityGreen[],
  roads: readonly CityRoad[] = [],
  cap = GREEN_TREES_PER_TILE,
): GreenTree[] {
  const walkways = roads.filter(road => road.walkway && road.points.length >= 2);
  const candidates: { key: number; tree: GreenTree }[] = [];
  for (const green of greens) {
    const perTree = TREE_AREA[green.kind];
    if (!Number.isFinite(perTree)) continue;
    const area = greenArea(green);
    if (green.kind === 'grass' && area < GRASS_TREE_MIN_AREA) continue;
    if (area < perTree * 0.8) continue;
    const spacing = Math.sqrt(perTree);
    const outer = green.rings[0]!;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const [x, z] of outer) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const ix0 = Math.floor(minX / spacing), ix1 = Math.ceil(maxX / spacing);
    const iz0 = Math.floor(minZ / spacing), iz1 = Math.ceil(maxZ / spacing);
    if ((ix1 - ix0 + 1) * (iz1 - iz0 + 1) > 40000) continue;
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const seed = `${green.id}|${ix}|${iz}`;
        // 草地只留约 6 成格子，别排成整齐的棋盘。
        if (green.kind === 'grass' && hash01(`${seed}|keep`) > 0.6) continue;
        const x = (ix + 0.15 + 0.7 * hash01(`${seed}|x`)) * spacing;
        const z = (iz + 0.15 + 0.7 * hash01(`${seed}|z`)) * spacing;
        if (!greenContains(green, x, z)) continue;
        if (greenEdgeDistance(green, x, z) < TREE_EDGE_CLEARANCE) continue;
        if (walkways.some(road => {
          const reach = road.width / 2 + TREE_EDGE_CLEARANCE;
          for (let i = 1; i < road.points.length; i++) {
            if (segmentDistance(x, z, road.points[i - 1]!, road.points[i]!) < reach) return true;
          }
          return false;
        })) continue;
        candidates.push({
          key: stableHash(`${seed}|rank`),
          tree: { x, z, scale: 0.8 + 0.45 * hash01(`${seed}|s`), tone: stableHash(`${seed}|t`) % 3 },
        });
      }
    }
  }
  candidates.sort((a, b) => a.key - b.key || a.tree.x - b.tree.x || a.tree.z - b.tree.z);
  return candidates.slice(0, Math.max(0, cap)).map(item => item.tree);
}

/**
 * 绿地地块：所有多边形合并成一个带 uv（米）/顶点色/`flower` 标记的几何。
 * 没有绿地返回空几何（调用方用 hasVertices 判断，不建 mesh）。
 */
export function greenGeometry(greens: readonly CityGreen[]): THREE.BufferGeometry {
  const positions: number[] = [], uvs: number[] = [], colors: number[] = [], flowers: number[] = [], indices: number[] = [];
  for (const green of greens) {
    const outer = green.rings[0];
    if (!outer || outer.length < 3) continue;
    const shape = new THREE.Shape(outer.map(([x, z]) => new THREE.Vector2(x, -z)));
    for (const hole of green.rings.slice(1)) {
      if (hole.length >= 3) shape.holes.push(new THREE.Path(hole.map(([x, z]) => new THREE.Vector2(x, -z))));
    }
    const shaped = new THREE.ShapeGeometry(shape);
    const position = shaped.getAttribute('position');
    const index = shaped.getIndex();
    if (!index || position.count === 0) { shaped.dispose(); continue; }
    // 每块绿地一个稳定的明暗抖动（±8%），相邻地块不会糊成一整张色。
    const jitter = 0.92 + 0.16 * hash01(`${green.id}|tone`);
    const tint = GREEN_TINTS[green.kind];
    const base = positions.length / 3;
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), z = -position.getY(i);
      positions.push(x, GREEN_HEIGHT, z);
      uvs.push(x, z);
      colors.push(tint[0] * jitter, tint[1] * jitter, tint[2] * jitter);
      flowers.push(green.kind === 'flowerbed' ? 1 : 0);
    }
    // (x, y, 0) → (x, H, -y) 等价于 rotateX(-90°)：法线 +Z → +Y，绕序保持，不用换序。
    for (let i = 0; i < index.count; i++) indices.push(base + index.getX(i));
    shaped.dispose();
  }
  if (!positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const normals = new Float32Array(positions.length);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('flower', new THREE.Float32BufferAttribute(flowers, 1));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return geometry;
}

/** 绿地里的树：外形与街树一致（树干 + 树冠），无树池；属性与 `streetKitMaterial` 对齐。 */
export function greenTreeGeometry(trees: readonly GreenTree[]): THREE.BufferGeometry {
  if (!trees.length) return emptyGeometry();
  const parts: THREE.BufferGeometry[] = [];
  const kit = STREET_KIT.tree;
  const paint = (geometry: THREE.BufferGeometry, color: number): void => {
    const count = geometry.getAttribute('position').count;
    const c = new THREE.Color(color);
    const colors = new Float32Array(count * 3), surface = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) { colors.set([c.r, c.g, c.b], i * 3); surface.set([0.9, 0], i * 2); }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('surface', new THREE.BufferAttribute(surface, 2));
    geometry.deleteAttribute('uv');
    parts.push(geometry.index ? geometry.toNonIndexed() : geometry);
  };
  for (const tree of trees) {
    const s = tree.scale;
    const trunk = new THREE.CylinderGeometry(kit.trunkRadius * s, kit.trunkRadius * s, kit.trunkHeight * s, 6);
    trunk.translate(tree.x, GREEN_HEIGHT + kit.trunkHeight * s / 2, tree.z);
    paint(trunk, STREET_PALETTE.trunk);
    for (let i = 0; i < 2; i++) {
      const angle = i * Math.PI + tree.tone;
      const crown = new THREE.IcosahedronGeometry(kit.crownRadius * s * (i === 0 ? 1 : 0.8), 1);
      crown.scale(1, 0.78, 1).translate(
        tree.x + Math.cos(angle) * 0.55 * s, GREEN_HEIGHT + (kit.crownHeight + i * 0.25) * s, tree.z + Math.sin(angle) * 0.55 * s);
      paint(crown, STREET_PALETTE.leaves[(tree.tone + i) % 3]!);
    }
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

export interface GreenLayerParts {
  ground: THREE.BufferGeometry;
  trees: THREE.BufferGeometry;
  treeCount: number;
}

/** 一批绿地 → 地块 + 树的几何（单 JSON 整城一份；瓦片按片各一份）。 */
export function greenLayerParts(greens: readonly CityGreen[], roads: readonly CityRoad[], cap = GREEN_TREES_PER_TILE): GreenLayerParts {
  const trees = greenTreePlacements(greens, roads, cap);
  return { ground: greenGeometry(greens), trees: greenTreeGeometry(trees), treeCount: trees.length };
}
