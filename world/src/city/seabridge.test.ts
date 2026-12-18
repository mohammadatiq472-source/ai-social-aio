import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CitySeaBridge, type Point2 } from './data';
import {
  cableRadius, deckSurfaceDy, SEA_BRIDGE, SEA_BRIDGE_COLORS, SEA_BRIDGE_DECK, SEA_BRIDGE_MARKINGS,
  seaBridgeGeometry, seaBridgeJointStations, seaBridgeMarkingLaterals, seaBridgeSections,
} from './seabridge';

/**
 * 深圳湾大桥的**细节**测试（7 项缺口的验收）。
 *
 * 与 `city.test.ts` 的 9 条桥断言分工：
 * - `city.test.ts` 锁"这是不是深圳湾大桥"（单索面、双塔互倾、桥长/桥宽/塔高、三角上限）。
 * - 这个文件锁"细节是否可辨认"（车道线、伸缩缝、A 形塔、索径渐变、索数不对称、
 *   桥墩三段式 + 防撞墩、顶点色分层、预算、确定性、数据驱动）。
 *
 * 为什么按顶点色分层来量：整座桥是一个合并 mesh（只有 `city-sea-bridge` 一个），
 * 没有独立对象可取。顶点色是唯一还带"这是哪个构件"信息的通道——所以它的断言
 * 同时也是"材质接管了结构语义"的断言。
 */

/** `szbay.json` 的真实桥（3,473.3m / 38.97m / 210+180m / 128m 塔）。 */
function realBridge(): CitySeaBridge {
  const raw = JSON.parse(readFileSync(new URL('../../assets/city/szbay.json', import.meta.url), 'utf8'));
  return parseCityData(raw).seaBridge!;
}

const COLOR_BYTE_KEYS = new Map<string, string>(
  Object.entries(SEA_BRIDGE_COLORS).map(([name, value]) => [
    value.map(channel => Math.round(channel * 255)).join(','), name,
  ]),
);

const colorKey = (color: readonly number[]): string =>
  color.map(channel => Math.round(channel * 255)).join(',');

/** 颜色属性（`getAttribute` 的返回可能是 interleaved，两者都有 getX/getY/getZ）。 */
type ColorAttribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** 第 `vertex` 个顶点的颜色 → 设计表里的名字（对不上就是"表外的颜色"，直接暴露）。 */
function layerName(colors: ColorAttribute, vertex: number): string {
  const key = [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
    .map(channel => Math.round(channel * 255)).join(',');
  return COLOR_BY_BYTE_KEYS_get(key);
}

function COLOR_BY_BYTE_KEYS_get(key: string): string {
  return COLOR_BYTE_KEYS.get(key) ?? `未知(${key})`;
}

/** 某一层（顶点色）占了多少个**三角**。 */
function layerTriangles(geometry: THREE.BufferGeometry, color: readonly number[]): number {
  const position = geometry.getAttribute('position');
  const colors = geometry.getAttribute('color');
  const key = colorKey(color);
  const keyOf = (vertex: number): string => [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
    .map(channel => Math.round(channel * 255)).join(',');
  let count = 0;
  for (let vertex = 0; vertex < position.count; vertex += 3) {
    if (keyOf(vertex) === key) count++;
  }
  return count;
}

/** 各层三角数表（键是设计表里的名字）。 */
function layerTable(geometry: THREE.BufferGeometry): Record<string, number> {
  const position = geometry.getAttribute('position');
  const colors = geometry.getAttribute('color');
  const table: Record<string, number> = {};
  for (let vertex = 0; vertex < position.count; vertex += 3) {
    const name = layerName(colors, vertex);
    table[name] = (table[name] ?? 0) + 1;
  }
  return table;
}

type Corner = [number, number, number];

/** 把某一层里成对的三角读成四边形（4 个去重后的角点）。非四边形直接报错。 */
function colorQuads(geometry: THREE.BufferGeometry, color: readonly number[]): Corner[][] {
  const position = geometry.getAttribute('position');
  const colors = geometry.getAttribute('color');
  const key = colorKey(color);
  const keyOf = (vertex: number): string => [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
    .map(channel => Math.round(channel * 255)).join(',');
  const point = (vertex: number): Corner => [position.getX(vertex), position.getY(vertex), position.getZ(vertex)];
  const quads: Corner[][] = [];
  for (let vertex = 0; vertex < position.count; vertex += 6) {
    if (keyOf(vertex) !== key) continue;
    const corners: Corner[] = [];
    for (let i = 0; i < 6; i++) {
      const candidate = point(vertex + i);
      if (!corners.some(corner => Math.hypot(corner[0] - candidate[0], corner[1] - candidate[1], corner[2] - candidate[2]) < 1e-4)) {
        corners.push(candidate);
      }
    }
    expect(corners).toHaveLength(4);
    quads.push(corners);
  }
  return quads;
}

/** 顶点 → [里程, 横向偏移]：把点投到轴线折线上（真实轴线是折线，不是解析曲线）。 */
function project(axis: readonly Point2[], x: number, z: number): { station: number; lateral: number; distance: number } {
  let best = { station: 0, lateral: 0, distance: Infinity };
  let travelled = 0;
  for (let i = 1; i < axis.length; i++) {
    const [ax, az] = axis[i - 1]!, [bx, bz] = axis[i]!;
    const dx = bx - ax, dz = bz - az;
    const length = Math.hypot(dx, dz) || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (length * length)));
    const px = ax + dx * t, pz = az + dz * t;
    const distance = Math.hypot(x - px, z - pz);
    if (distance < best.distance) {
      const nx = -dz / length, nz = dx / length;
      best = { station: travelled + length * t, lateral: (x - px) * nx + (z - pz) * nz, distance };
    }
    travelled += length;
  }
  return best;
}

/** 平面聚类（两座塔相距 ~200m、塔身只有十几米，阈值 50m 安全）。 */
function clusterByDistance(points: [number, number][], threshold: number): [number, number][][] {
  const clusters: [number, number][][] = [];
  for (const point of points) {
    const hit = clusters.find(cluster => Math.hypot(cluster[0]![0] - point[0], cluster[0]![1] - point[1]) < threshold);
    if (hit) hit.push(point); else clusters.push([point]);
  }
  return clusters;
}

function centroid(points: [number, number][]): [number, number] {
  return [
    points.reduce((sum, point) => sum + point[0], 0) / points.length,
    points.reduce((sum, point) => sum + point[1], 0) / points.length,
  ];
}

/** 车道线四边形：横向位置（相对轴线）+ 沿轴长度（米）+ 起点里程 + 线宽。 */
function laneQuads(geometry: THREE.BufferGeometry, axis: readonly Point2[]): { lateral: number; length: number; from: number; width: number }[] {
  return colorQuads(geometry, SEA_BRIDGE_COLORS.lane).map(corners => {
    const projected = corners.map(corner => project(axis, corner[0], corner[2]));
    const stations = projected.map(item => item.station);
    const laterals = projected.map(item => item.lateral);
    let width = Infinity;
    for (let i = 0; i < corners.length; i++) {
      for (let j = i + 1; j < corners.length; j++) {
        const a = corners[i]!, b = corners[j]!;
        width = Math.min(width, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      }
    }
    return {
      lateral: laterals.reduce((sum, value) => sum + value, 0) / laterals.length,
      length: Math.max(...stations) - Math.min(...stations),
      from: Math.min(...stations),
      width,
    };
  });
}

/** 每一座塔的塔脚中心（里程）。倾斜只发生在塔顶，塔脚中心就是塔位。 */
function towerBases(geometry: THREE.BufferGeometry, axis: readonly Point2[]): { station: number; maxLateral: number; minLateral: number }[] {
  const position = geometry.getAttribute('position');
  const colors = geometry.getAttribute('color');
  const key = colorKey(SEA_BRIDGE_COLORS.tower);
  const keyOf = (vertex: number): string => [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
    .map(channel => Math.round(channel * 255)).join(',');
  const points: [number, number][] = [];
  for (let vertex = 0; vertex < position.count; vertex++) {
    const y = position.getY(vertex);
    if (y < -2.5 || y > 0.5) continue;
    if (keyOf(vertex) !== key) continue;
    points.push([position.getX(vertex), position.getZ(vertex)]);
  }
  return clusterByDistance(points, 50).map(cluster => {
    const centre = centroid(cluster);
    const laterals = cluster.map(point => Math.abs(project(axis, point[0], point[1]).lateral));
    return {
      station: project(axis, centre[0], centre[1]).station,
      maxLateral: Math.max(...laterals),
      minLateral: Math.min(...laterals),
    };
  });
}

/** 每根索：塔侧端点高度、桥面侧桩号、半径、三维长度。 */
function cables(geometry: THREE.BufferGeometry, axis: readonly Point2[]): { station: number; radius: number; anchorY: number; length: number }[] {
  return colorQuads(geometry, SEA_BRIDGE_COLORS.cable).map(corners => {
    const sorted = [...corners].sort((a, b) => a[1] - b[1]);
    const deckEnd = sorted.slice(0, 2);
    const anchorEnd = sorted.slice(-2);
    const deck: Corner = [(deckEnd[0]![0] + deckEnd[1]![0]) / 2, (deckEnd[0]![1] + deckEnd[1]![1]) / 2, (deckEnd[0]![2] + deckEnd[1]![2]) / 2];
    const anchor: Corner = [(anchorEnd[0]![0] + anchorEnd[1]![0]) / 2, (anchorEnd[0]![1] + anchorEnd[1]![1]) / 2, (anchorEnd[0]![2] + anchorEnd[1]![2]) / 2];
    return {
      station: project(axis, deck[0], deck[2]).station,
      // 索在桥面端的横向偏移正好是 ±半径：两点间距 = 2r。
      radius: Math.hypot(deckEnd[1]![0] - deckEnd[0]![0], deckEnd[1]![2] - deckEnd[0]![2]) / 2,
      anchorY: anchor[1],
      length: Math.hypot(anchor[0] - deck[0], anchor[1] - deck[1], anchor[2] - deck[2]),
    };
  });
}

describe('跨海大桥细节（深圳湾公路大桥 7 项缺口）', () => {
  it('① 车道线：4 条纯几何白线、宽 0.15m、实线边线 + 6/9 虚线、≤1500 三角', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const axis = bridge.axis;
    const quads = laneQuads(geometry, axis);
    expect(quads.length).toBeGreaterThan(0);

    // 预算：整座 3.5km 桥的车道线 ≤1500 三角（超过就该砍采样密度，不是砍标线）。
    expect(layerTriangles(geometry, SEA_BRIDGE_COLORS.lane)).toBeLessThanOrEqual(1500);

    // 线宽：四边形的**最短边**就是横断面上的线宽（长边是沿轴 6m / 32m）。
    // 0.15m 是公路标线常规值，也是 SEA_BRIDGE_MARKINGS.width。
    expect(SEA_BRIDGE_MARKINGS.width).toBe(0.15);
    for (const quad of quads) expect(quad.width).toBeCloseTo(0.15, 3);

    // 4 条线：横向位置聚成 4 簇（±边线、±车道分隔），两侧各一条。
    const lateralClusters: number[] = [];
    for (const quad of quads) {
      if (!lateralClusters.some(value => Math.abs(value - quad.lateral) < 1)) lateralClusters.push(quad.lateral);
    }
    expect(lateralClusters).toHaveLength(4);
    expect(lateralClusters.filter(value => value > 0)).toHaveLength(2);
    expect(lateralClusters.filter(value => value < 0)).toHaveLength(2);
    // 边线在行车道外沿、车道分隔在行车道中线（两侧对称）。
    const layout = seaBridgeMarkingLaterals();
    expect(layout.filter(line => !line.dashed)).toHaveLength(1);
    expect(layout.filter(line => line.dashed)).toHaveLength(1);

    // 虚线：6m 实 / 9m 空。2 条线 × 232 段 = 464 片。
    // 单片长度的容差是 0.2m 而不是 0.005：`project()` 把顶点投到**折线**轴线上，
    // 弯道处 ±0.1m 的投影噪声必然存在（实测单片最大 6.10m、平均 6.00m）。
    // 真正要锁的是"6m 而不是 8m/16m"——0.2m 的容差足以分辨，也不会放过画错的数量级。
    const dashed = quads.filter(quad => quad.length < 10);
    const solid = quads.filter(quad => quad.length > 20);
    expect(dashed).toHaveLength(464);
    for (const quad of dashed) {
      expect(quad.length).toBeGreaterThan(SEA_BRIDGE_MARKINGS.dashLength - 0.2);
      expect(quad.length).toBeLessThan(SEA_BRIDGE_MARKINGS.dashLength + 0.2);
    }
    expect(dashed.reduce((sum, quad) => sum + quad.length, 0) / dashed.length)
      .toBeCloseTo(SEA_BRIDGE_MARKINGS.dashLength, 1);
    // 节奏 15m：同一侧虚线的相邻起点间隔 = 6 + 9。
    const oneSide = dashed.filter(quad => quad.lateral > 0);
    expect(oneSide).toHaveLength(232);
    const oneSideStarts = oneSide.map(quad => quad.from).sort((a, b) => a - b);
    for (let i = 1; i < oneSideStarts.length; i++) {
      const gap = oneSideStarts[i]! - oneSideStarts[i - 1]!;
      expect(gap).toBeGreaterThan(SEA_BRIDGE_MARKINGS.dashLength + SEA_BRIDGE_MARKINGS.dashGap - 0.2);
      expect(gap).toBeLessThan(SEA_BRIDGE_MARKINGS.dashLength + SEA_BRIDGE_MARKINGS.dashGap + 0.2);
    }
    // 实线：32m 采样，全桥连续（含末端一段 17.3m，所以只断言片数下界与平均长度）。
    expect(solid.length).toBeGreaterThanOrEqual(216);
    expect(solid.reduce((sum, quad) => sum + quad.length, 0) / solid.length).toBeCloseTo(SEA_BRIDGE_MARKINGS.edgeStep, 0);
    geometry.dispose();
  });

  it('② 伸缩缝：每 75m 一道、共 46 道、横跨桥面全宽', () => {
    const bridge = realBridge();
    // 纯函数先锁节奏：46 道、间隔 75m、首道 75m、末道 3450m。
    const stations = seaBridgeJointStations(bridge.length ?? 3473.3);
    expect(stations).toHaveLength(46);
    expect(stations[0]).toBe(75);
    expect(stations[stations.length - 1]).toBe(3450);
    for (let i = 1; i < stations.length; i++) expect(stations[i]! - stations[i - 1]!).toBe(75);

    const geometry = seaBridgeGeometry(bridge);
    // 每道缝横跨 7 个断面段 × 2 三角 = 14 三角 → 46 × 14 = 644。
    expect(layerTriangles(geometry, SEA_BRIDGE_COLORS.joint)).toBe(stations.length * 14);

    // 缝必须横跨全宽：最外沿到轴线 ≥ 行车道路缘（19.0m），而不是只在中间画一条。
    const corners = colorQuads(geometry, SEA_BRIDGE_COLORS.joint).flat();
    const widest = Math.max(...corners.map(corner => Math.abs(project(bridge.axis, corner[0], corner[2]).lateral)));
    expect(widest).toBeGreaterThan(SEA_BRIDGE_DECK.medianHalf + SEA_BRIDGE_DECK.laneWidth + SEA_BRIDGE_DECK.shoulder - 0.5);
    // 深色：比桥面暗得多（否则读不出"分跨"）。
    expect(SEA_BRIDGE_COLORS.joint[0]).toBeLessThan(SEA_BRIDGE_COLORS.deck[0] - 0.2);
    geometry.dispose();
  });

  it('③ 塔形：A 形（塔脚分开、上窄下宽、塔顶收拢），双塔互倾保留', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const position = geometry.getAttribute('position');
    const colors = geometry.getAttribute('color');
    const key = colorKey(SEA_BRIDGE_COLORS.tower);
    const keyOf = (vertex: number): string => [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
      .map(channel => Math.round(channel * 255)).join(',');
    const top = bridge.deckHeight + bridge.towerHeight!;
    const extent = (minY: number, maxY: number): { max: number; min: number } => {
      let max = 0, min = Infinity;
      for (let vertex = 0; vertex < position.count; vertex++) {
        const y = position.getY(vertex);
        if (y < minY || y > maxY) continue;
        if (keyOf(vertex) !== key) continue;
        const lateral = Math.abs(project(bridge.axis, position.getX(vertex), position.getZ(vertex)).lateral);
        max = Math.max(max, lateral);
        min = Math.min(min, lateral);
      }
      return { max, min };
    };

    const base = extent(-2.5, 0.5);
    const apex = extent(top - 2, top + 1);
    // 塔底外沿 = towerBaseWidth / 2（14m 宽的塔脚）。
    // 精度取 0（±0.5m）：`project()` 把顶点投到**折线**轴线上，而断面法向来自平滑后的
    // 切向，塔身边缘会带 0.1m 量级的投影噪声（实测塔底 7.07 vs 设计 7、塔顶 3.19 vs 3）。
    expect(base.max).toBeCloseTo(SEA_BRIDGE.towerBaseWidth / 2, 0);
    // 塔脚是**两肢**：轴线附近必须有空档（min |lateral| ≈ 肢宽以内），否则就是一根实心柱。
    expect(base.min).toBeGreaterThan(2);
    expect(base.min).toBeLessThan(SEA_BRIDGE.towerLegHalfBase);
    // 塔顶收拢：只剩 6m 宽（承索），从塔底 14m 收上来。精度同样取 0（见上）。
    expect(apex.max).toBeCloseTo(SEA_BRIDGE.towerTopWidth / 2, 0);
    expect(base.max).toBeGreaterThan(apex.max * 2);

    // 双塔互倾必须保留（`city.test.ts` 也验，这里独立再验一次，因为改塔形最容易把它改丢）。
    const basePoints: [number, number][] = [];
    const topPoints: [number, number][] = [];
    for (let vertex = 0; vertex < position.count; vertex++) {
      if (keyOf(vertex) !== key) continue;
      const point: [number, number] = [position.getX(vertex), position.getZ(vertex)];
      const y = position.getY(vertex);
      if (y >= top - 2) topPoints.push(point);
      if (y >= -2.5 && y <= 0.5) basePoints.push(point);
    }
    const tops = clusterByDistance(topPoints, 50).map(centroid);
    const bases = clusterByDistance(basePoints, 50).map(centroid);
    expect(tops).toHaveLength(2);
    expect(bases).toHaveLength(2);
    const topGap = Math.hypot(tops[1]![0] - tops[0]![0], tops[1]![1] - tops[0]![1]);
    const baseGap = Math.hypot(bases[1]![0] - bases[0]![0], bases[1]![1] - bases[0]![1]);
    expect(topGap).toBeLessThan(baseGap);
    expect(baseGap - topGap).toBeCloseTo(2 * SEA_BRIDGE.towerLean, 0);
    // 塔顶仍在轴线上（倾斜沿桥轴，不是横向歪出去）。
    for (const towerTop of tops) {
      expect(project(bridge.axis, towerTop[0], towerTop[1]).distance).toBeLessThan(3);
    }
    expect(towerBases(geometry, bridge.axis)).toHaveLength(2);
    geometry.dispose();
  });

  it('④ 索径：按索长在 0.6–1.4× 之间渐变（不再等粗 0.45m）', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const list = cables(geometry, bridge.axis);
    expect(list.length).toBeGreaterThan(0);
    const radii = list.map(cable => cable.radius);
    const smallest = Math.min(...radii), largest = Math.max(...radii);
    // 基准半径 0.45：最细 0.6× = 0.27，最粗 1.4× = 0.63。
    expect(smallest).toBeCloseTo(SEA_BRIDGE.cableRadius * SEA_BRIDGE.cableScaleMin, 2);
    expect(largest).toBeCloseTo(SEA_BRIDGE.cableRadius * SEA_BRIDGE.cableScaleMax, 2);
    expect(largest / smallest).toBeCloseTo(SEA_BRIDGE.cableScaleMax / SEA_BRIDGE.cableScaleMin, 2);
    // 中间必须有渐变（等粗的话只有 1 种半径）。
    expect(new Set(radii.map(radius => radius.toFixed(3))).size).toBeGreaterThan(20);
    // 纯函数边界（索径 = 索长的线性函数）。
    expect(cableRadius(100, 100, 300)).toBeCloseTo(0.27, 3);
    expect(cableRadius(300, 100, 300)).toBeCloseTo(0.63, 3);
    // 长索更粗：按三维索长排序后半径必须单调不减，最长的索拿到最大半径。
    // （用"索长"而不是"锚点高度"排序：锚点高度只是近似，最短的索锚得最低但两座塔
    //  的跨径不同 210/180，锚高与索长不是同一个量。）
    // 容差 1e-4：顶点存 Float32，从几何反推的半径有 ~1e-5 的量化噪声；而真实半径跨度
    // 是 0.27–0.63（0.36m），1e-4 的容差比它小 3 个数量级，不会放过"等粗"。
    const byLength = [...list].sort((a, b) => a.length - b.length);
    for (let i = 1; i < byLength.length; i++) {
      expect(byLength[i]!.radius).toBeGreaterThanOrEqual(byLength[i - 1]!.radius - 1e-4);
    }
    expect(byLength[byLength.length - 1]!.radius).toBeCloseTo(largest, 3);
    expect(byLength[0]!.radius).toBeCloseTo(smallest, 3);
    // 锚固区分层：最高的锚点要在塔身高度的 60% 以上（否则扇面塌成一条线）。
    const highestAnchor = list.reduce((a, b) => (a.anchorY > b.anchorY ? a : b));
    expect(highestAnchor.anchorY).toBeGreaterThan(bridge.deckHeight + bridge.towerHeight! * 0.6);
    geometry.dispose();
  });

  it('⑤ 索数不对称：主跨侧 13 根 / 边跨侧 12 根（每塔 25 根，全桥 50 根）', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const list = cables(geometry, bridge.axis);
    const towers = towerBases(geometry, bridge.axis);
    expect(towers).toHaveLength(2);
    // 索数：每塔每侧 12 或 13（公开资料"12 对"/"13 对"两种说法，取不对称）。
    expect(SEA_BRIDGE.cablePairs).toBe(12);
    expect(SEA_BRIDGE.cablePairsMain).toBe(13);
    expect(list).toHaveLength(2 * (SEA_BRIDGE.cablePairs + SEA_BRIDGE.cablePairsMain));
    for (const tower of towers) {
      const own = list.filter(cable => {
        const nearest = towers.reduce((best, candidate) =>
          Math.abs(cable.station - candidate.station) < Math.abs(cable.station - best.station) ? candidate : best);
        return nearest === tower;
      });
      const other = towers.find(candidate => candidate !== tower)!;
      // 主跨侧 = 朝另一座塔的一侧。
      const towardOther = Math.sign(other.station - tower.station);
      const main = own.filter(cable => Math.sign(cable.station - tower.station) === towardOther).length;
      const side = own.length - main;
      expect([side, main].sort((a, b) => a - b)).toEqual([SEA_BRIDGE.cablePairs, SEA_BRIDGE.cablePairsMain]);
    }
    geometry.dispose();
  });

  it('⑥ 桥墩三段式（承台 12×8 + 墩身 + 墩帽 14 宽）+ 通航孔两侧防撞墩', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const table = layerTable(geometry);
    // 42 个非通航孔墩：承台 5 个四边形（4 侧 + 顶）/ 墩身 4 / 墩帽 5（4 侧 + 底）。
    const piers = 42;
    expect(table.pierCap).toBe(piers * 10);
    expect(table.pier).toBe(piers * 8);
    expect(table.pierHead).toBe(piers * 10);
    // 三段是**三种灰**：只靠顶点色也要看得出承台/墩身/墩帽不是一根柱子。
    expect(new Set([colorKey(SEA_BRIDGE_COLORS.pierCap), colorKey(SEA_BRIDGE_COLORS.pier),
      colorKey(SEA_BRIDGE_COLORS.pierHead)]).size).toBe(3);

    // 截面：在桩号 0 的桥墩上量横向半宽 —— 承台 6、墩身 1.5、墩帽 7（米）。
    const position = geometry.getAttribute('position');
    const colors = geometry.getAttribute('color');
    const lateralExtent = (color: readonly number[], centreStation: number): number => {
      const key = colorKey(color);
      let max = 0;
      for (let vertex = 0; vertex < position.count; vertex++) {
        const keyOf = [colors.getX(vertex), colors.getY(vertex), colors.getZ(vertex)]
          .map(channel => Math.round(channel * 255)).join(',');
        if (keyOf !== key) continue;
        const projected = project(bridge.axis, position.getX(vertex), position.getZ(vertex));
        if (Math.abs(projected.station - centreStation) > 30) continue;
        max = Math.max(max, Math.abs(projected.lateral));
      }
      return max;
    };
    expect(lateralExtent(SEA_BRIDGE_COLORS.pierCap, 0)).toBeCloseTo(SEA_BRIDGE.pierCapWidth / 2, 0);
    expect(lateralExtent(SEA_BRIDGE_COLORS.pier, 0)).toBeCloseTo(SEA_BRIDGE.pierWidth / 2, 0);
    expect(lateralExtent(SEA_BRIDGE_COLORS.pierHead, 0)).toBeCloseTo(SEA_BRIDGE.pierHeadWidth / 2, 0);
    // 墩帽必须比墩身宽（横向盖梁托住箱梁），承台必须比墩帽宽（水下基础）。
    expect(SEA_BRIDGE.pierHeadWidth).toBeGreaterThan(SEA_BRIDGE.pierWidth * 3);
    expect(SEA_BRIDGE.pierCapWidth).toBeLessThan(SEA_BRIDGE.pierHeadWidth);

    // 防撞墩：通航孔两端 × 左右两侧。两个主跨**共用中间那道桩号**，所以
    // 2 跨 × 2 端 = 4 个桩号、去重后 3 个（1541.65 / 1751.65 / 1931.65）× 2 侧 = 6 座。
    // 每座是 8 边柱（8 个侧面四边形 = 16 三角）+ 8 边形顶面（扇形三角化 = 6 三角）= 22 三角。
    expect(table.fender).toBe(6 * 22);
    const fenderQuads = colorQuads(geometry, SEA_BRIDGE_COLORS.fender);
    // 不能拿单个四边形的里程直接 round 成桩号：8 边形每个侧面都在同一座墩上，
    // 但它们的角点里程跨 ±半径（3.2m），round 之后会散成十几个"假桩号"（实测 19 个）。
    // 正确的量法是先按 2D 邻近把四边形聚成**墩**（同墩内相距 < 2×半径+1m），
    // 再把每墩中心投到轴线上得桩号——桩号再去重到 3 个。
    const fenderCentres: { station: number; lateral: number }[] = [];
    const groups: [number, number][][] = [];
    for (const quad of fenderQuads) {
      const centre: [number, number] = [
        quad.reduce((sum, corner) => sum + corner[0], 0) / quad.length,
        quad.reduce((sum, corner) => sum + corner[2], 0) / quad.length,
      ];
      const hit = groups.find(group => Math.hypot(group[0]![0] - centre[0], group[0]![1] - centre[1]) < 2 * SEA_BRIDGE.fenderRadius + 1);
      if (hit) hit.push(centre); else groups.push([centre]);
    }
    expect(groups).toHaveLength(6);
    for (const group of groups) {
      const centre: [number, number] = [
        group.reduce((sum, point) => sum + point[0], 0) / group.length,
        group.reduce((sum, point) => sum + point[1], 0) / group.length,
      ];
      const projected = project(bridge.axis, centre[0], centre[1]);
      fenderCentres.push({ station: projected.station, lateral: projected.lateral });
    }
    // 桩号去重：容差 20m（墩位由主跨桩号决定，墩本身半径 3.2m）。
    const stationBuckets: number[] = [];
    for (const fender of fenderCentres) {
      if (!stationBuckets.some(value => Math.abs(value - fender.station) < 20)) stationBuckets.push(fender.station);
    }
    expect(stationBuckets).toHaveLength(3);
    // 每个桩号左右各一座（横向一正一负）。
    for (const station of stationBuckets) {
      const own = fenderCentres.filter(fender => Math.abs(fender.station - station) < 20);
      expect(own).toHaveLength(2);
      expect(Math.sign(own[0]!.lateral) * Math.sign(own[1]!.lateral)).toBe(-1);
    }
    // 防撞墩在桥面轮廓之外（净距 2m），顶面 6m 在通航净空之下、墩帽底之上。
    const fenderTop = Math.max(...fenderQuads.flat().map(corner => corner[1]));
    expect(fenderTop).toBeCloseTo(SEA_BRIDGE.fenderTop, 6);
    for (const corner of fenderQuads.flat()) {
      expect(Math.abs(project(bridge.axis, corner[0], corner[2]).lateral)).toBeGreaterThan(bridge.deckWidth / 2);
      expect(corner[1]).toBeLessThan(bridge.deckHeight - SEA_BRIDGE.deckThickness - SEA_BRIDGE.pierHeadHeight);
    }
    geometry.dispose();
  });

  it('⑦ 材质：只用顶点色（13 组灰阶、无 UV、无贴图依赖）', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const table = layerTable(geometry);
    // 每个结构件一个灰阶：桥面/分隔带/腹板/箱底/护栏/标线/伸缩缝/墩身/承台/墩帽/防撞墩/塔/索。
    for (const name of ['deck', 'median', 'fascia', 'soffit', 'rail', 'lane', 'joint',
      'pier', 'pierCap', 'pierHead', 'fender', 'tower', 'cable']) {
      expect(table[name], `缺少 ${name} 层`).toBeGreaterThan(0);
    }
    expect(Object.keys(table)).toHaveLength(13);
    // 全是灰阶（各通道差 <0.1）：桥是混凝土/钢/漆白，不该出现彩色。
    for (const [name, color] of Object.entries(SEA_BRIDGE_COLORS)) {
      const spread = Math.max(...color) - Math.min(...color);
      expect(spread, `${name} 不是灰阶`).toBeLessThan(0.1);
    }
    // 不分层就只剩一个色：13 组灰阶是"细节可辨认"的物质基础。
    const distinct = new Set(Object.values(SEA_BRIDGE_COLORS).map(colorKey));
    expect(distinct.size).toBe(13);
    // 不贴图：几何里不能有 uv 属性（顶点色 + 无 UV 是这座桥的约束）。
    expect(geometry.getAttribute('uv')).toBeUndefined();
    expect(geometry.getAttribute('color')).toBeDefined();
    geometry.dispose();
  });

  it('三角预算：11,004 → 14,196，上限 16,000', () => {
    const bridge = realBridge();
    const geometry = seaBridgeGeometry(bridge);
    const position = geometry.getAttribute('position');
    const triangles = position.count / 3;
    expect(triangles).toBeLessThan(16000);
    // 细节必须真的加进去了（改前 11,004，全补完约 14.2k）。
    expect(triangles).toBeGreaterThan(13000);
    // 分层账目之和 == 总数（防止某一层漏统计）。
    const table = layerTable(geometry);
    const sum = Object.values(table).reduce((total, value) => total + value, 0);
    expect(sum).toBe(triangles);
    geometry.dispose();
  });

  it('确定性：同一份输入生成两次，位置/法线/颜色逐字节一致', () => {
    const bridge = realBridge();
    const first = seaBridgeGeometry(bridge);
    const second = seaBridgeGeometry(bridge);
    for (const name of ['position', 'normal', 'color']) {
      const a = first.getAttribute(name);
      const b = second.getAttribute(name);
      expect(a.count, name).toBe(b.count);
      const left = a.array as ArrayLike<number>, right = b.array as ArrayLike<number>;
      let identical = true;
      for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) { identical = false; break; }
      expect(identical, `${name} 两次生成不一致`).toBe(true);
    }
    first.dispose();
    second.dispose();
  });

  it('数据驱动：轴线/桥宽/塔高来自数据，没有写死坐标', () => {
    // 用一条**直线** fixture 才能把"桥宽 = 数据"量准：真实轴线是 S 形折线，
    // 桥宽在包围盒上的投影取决于弯道朝哪边（横向 2m 的放大在 x 跨度上看不出来）。
    const straight: CitySeaBridge = {
      id: 'bridge/straight', name: '直线测试桥',
      axis: [[0, 0], [0, 400]], deckHeight: 10, deckWidth: 30, towerHeight: 80, spans: [150],
    };
    const first = seaBridgeGeometry(straight);
    first.computeBoundingBox();
    const box = first.boundingBox!;
    // 轴线沿 +z（切向 (0,1)、法向 (-1,0)），所以 x 跨度由**最宽的那个构件**决定：
    // 防撞墩在桥面外 2m 净距处，中心离轴线 halfWidth + gap + 半径，外沿再加一个半径。
    const fenderOuter = straight.deckWidth / 2 + SEA_BRIDGE.fenderGap + 2 * SEA_BRIDGE.fenderRadius;
    expect(box.max.x - box.min.x).toBeCloseTo(2 * fenderOuter, 3);
    // 桥面自身宽度也随 deckWidth 走：把断面（38m 定尺）之外的余量交给护栏与桥面板厚，
    // 这里只用"最宽构件"证明数据链路——桥面的横向跨度 = deckWidth（见下一条 changed）。
    // 塔高来自数据（deckHeight + towerHeight），桥墩打到水下 -2m。
    expect(box.max.y).toBeCloseTo(10 + 80, 3);
    expect(box.min.y).toBeCloseTo(-2, 3);
    // 换数据 → 几何跟着换：桥宽 +2m、塔高 +20m。
    const changed = seaBridgeGeometry({ ...straight, deckWidth: 32, towerHeight: 100 });
    changed.computeBoundingBox();
    expect(changed.boundingBox!.max.x - changed.boundingBox!.min.x)
      .toBeCloseTo(2 * (32 / 2 + SEA_BRIDGE.fenderGap + 2 * SEA_BRIDGE.fenderRadius), 3);
    expect(changed.boundingBox!.max.y).toBeCloseTo(110, 3);
    first.dispose(); changed.dispose();

    // 平移整条轴线 2km：体量不变，位置整体跟着走（写死坐标的桥会留原地）。
    const bridge = realBridge();
    const base = seaBridgeGeometry(bridge);
    base.computeBoundingBox();
    const before = base.boundingBox!;
    const moved = seaBridgeGeometry({ ...bridge, axis: bridge.axis.map(([x, z]) => [x + 1000, z - 2000] as Point2) });
    moved.computeBoundingBox();
    const after = moved.boundingBox!;
    expect(after.max.x - after.min.x).toBeCloseTo(before.max.x - before.min.x, 3);
    expect(after.max.y).toBeCloseTo(before.max.y, 6);
    // 顶点存 Float32：3.5km 量级下相对误差 ~1e-4，所以容差取 0.001m（不是放宽到米级）。
    expect(Number((after.min.z - before.min.z).toFixed(3))).toBeCloseTo(-2000, 3);
    expect(Number((after.min.x - before.min.x).toFixed(3))).toBeCloseTo(1000, 3);
    base.dispose(); moved.dispose();
  });

  it('桥面横断面：车道线/伸缩缝贴着横坡与分隔带走（不浮空、不陷入）', () => {
    // 纯函数：分隔带顶面 +0.35，行车道 2% 横坡，外沿 -0.35。
    expect(deckSurfaceDy(0)).toBeCloseTo(SEA_BRIDGE_DECK.medianRise, 6);
    const { medianHalf, laneWidth, shoulder, crossFall } = SEA_BRIDGE_DECK;
    expect(deckSurfaceDy(medianHalf + laneWidth)).toBeCloseTo(-laneWidth * crossFall, 6);
    expect(deckSurfaceDy(medianHalf + laneWidth + shoulder))
      .toBeCloseTo(-(laneWidth + shoulder) * crossFall, 6);
    // 车道线都落在行车道范围内（不在分隔带、不在路肩外）。
    for (const line of seaBridgeMarkingLaterals()) {
      expect(Math.abs(line.lateral)).toBeGreaterThan(medianHalf);
      expect(Math.abs(line.lateral)).toBeLessThan(medianHalf + laneWidth);
    }
    // 断面重采样仍按 sampleStep（桥面几何不变）。
    const sections = seaBridgeSections(realBridge().axis);
    expect(sections[sections.length - 1]!.station).toBeCloseTo(3473.3, 0);
  });
});
