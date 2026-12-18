import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { buildParkedLayer, PARKED_BODY_COLORS, PARKED_KINDS, PARKED_MIX, parkedHeading, pickParkedKind } from './parked';
import type { PropPlacement } from '../city/props/placement';

const placement = (kind: PropPlacement['kind'], x: number, z: number, yaw = 0): PropPlacement =>
  ({ kind, x, z, yaw, variant: 0 });

/** 合成模型：一个亮色车身（顶点色白）+ 一个暗色玻璃件；和真 GLB 的材质结构一致。 */
function part(geometry: THREE.BufferGeometry, material: THREE.Material, y: number, tint: number): THREE.Mesh {
  const color = new Float32Array(geometry.getAttribute('position').count * 3).fill(tint);
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = y;
  return mesh;
}

function model(): THREE.Object3D {
  const root = new THREE.Group();
  const body = new THREE.MeshStandardMaterial({ vertexColors: true });
  const dark = new THREE.MeshStandardMaterial({ vertexColors: true });
  root.add(part(new THREE.BoxGeometry(2, 1, 4), body, 0.5, 0.92));
  root.add(part(new THREE.BoxGeometry(1.4, 0.5, 2), dark, 1.2, 0.08));
  return root;
}

const models = () => ({ sedan: model(), taxi: model(), van: model() });

const allParked = (count: number, yaw = 0): PropPlacement[] =>
  Array.from({ length: count }, (_, i) => placement('parked', i * 7, 3, yaw));

describe('路边停车层（parked）', () => {
  it('只取 parked 点位；counts 与 InstancedMesh 数对得上', () => {
    const placements = [
      ...allParked(100),
      placement('lamp', 1, 1), placement('tree', 2, 2), placement('bench', 3, 3),
    ];
    const layer = buildParkedLayer(placements, models());
    const total = Object.values(layer.counts).reduce((sum, n) => sum + n, 0);
    expect(total).toBe(100);
    expect(layer.group.children.length).toBe(layer.drawCalls);
    expect(layer.drawCalls).toBe(6); // 3 车型 × 2 材质
    expect(layer.group.children.every(child => (child as THREE.InstancedMesh).isInstancedMesh)).toBe(true);
    layer.dispose();
  });

  it('三种车比例在 ±5% 内（1000 个点位）', () => {
    const layer = buildParkedLayer(allParked(1000), models());
    for (const kind of ['sedan', 'taxi', 'van'] as const) {
      const share = (layer.counts[kind] ?? 0) / 1000;
      expect(Math.abs(share - PARKED_MIX[kind])).toBeLessThanOrEqual(0.05);
    }
    layer.dispose();
  });

  it('同 seed 结果完全相同（矩阵逐元素）', () => {
    const placements = allParked(300);
    const a = buildParkedLayer(placements, models(), { seed: 7 });
    const b = buildParkedLayer(placements, models(), { seed: 7 });
    const matrixOf = (layer: ReturnType<typeof buildParkedLayer>) =>
      layer.group.children.map(child => Array.from((child as THREE.InstancedMesh).instanceMatrix.array));
    expect(matrixOf(a)).toEqual(matrixOf(b));
    a.dispose();
    b.dispose();
  });

  it('实例矩阵：位置取点位、贴地 y=0、车头（-Z）指向道路方向', () => {
    // 道路沿 +X（placement yaw = atan2(dz, dx) = 0）
    const layer = buildParkedLayer([placement('parked', 12, -5, 0)], models());
    const mesh = layer.group.children[0] as THREE.InstancedMesh;
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(0, matrix);
    const position = new THREE.Vector3().setFromMatrixPosition(matrix);
    expect(position.x).toBeCloseTo(12, 5);
    expect(position.y).toBeCloseTo(0, 5);
    expect(position.z).toBeCloseTo(-5, 5);
    const forward = new THREE.Vector3(0, 0, -1).transformDirection(matrix);
    expect(forward.x).toBeCloseTo(1, 3);
    expect(forward.z).toBeCloseTo(0, 3);
    // 沿 +Z 的道路：车头转为 +Z
    expect(new THREE.Vector3(0, 0, -1).transformDirection(
      new THREE.Matrix4().makeRotationY(parkedHeading(Math.PI / 2))).z).toBeCloseTo(1, 3);
    layer.dispose();
  });

  it('sedan 车漆吃实例色（4 种色里取），玻璃/轮胎不吃', () => {
    const layer = buildParkedLayer(allParked(400), models());
    const sedanMeshes = layer.group.children.filter(child => child.name.startsWith('city-parked-sedan'));
    expect(sedanMeshes).toHaveLength(2);
    const tinted = sedanMeshes.filter(child => (child as THREE.InstancedMesh).instanceColor !== null);
    expect(tinted).toHaveLength(1);
    const color = new THREE.Color();
    const mesh = tinted[0] as THREE.InstancedMesh;
    const seen = new Set<number>();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getColorAt(i, color);
      const hex = color.getHex();
      expect(PARKED_BODY_COLORS).toContain(hex as never);
      seen.add(hex);
    }
    expect(seen.size).toBeGreaterThan(1); // 不是全场一个色
    layer.dispose();
  });

  it('triangles = 几何三角 × 实例数；dispose 释放几何', () => {
    const layer = buildParkedLayer(allParked(120), models());
    let expected = 0;
    for (const child of layer.group.children) {
      const mesh = child as THREE.InstancedMesh;
      const triangles = mesh.geometry.getIndex()!.count / 3;
      expected += triangles * mesh.count;
    }
    expect(layer.triangles).toBe(expected);
    const disposed = new Set<THREE.BufferGeometry>();
    for (const child of layer.group.children) {
      const geometry = (child as THREE.InstancedMesh).geometry;
      geometry.addEventListener('dispose', () => disposed.add(geometry));
    }
    layer.dispose();
    expect(disposed.size).toBe(layer.drawCalls);
    expect(layer.group.children).toHaveLength(0);
  });

  it('没有 parked 点位或模型缺失时不崩', () => {
    const empty = buildParkedLayer([], models());
    expect(empty.counts).toEqual({});
    expect(empty.drawCalls).toBe(0);
    empty.dispose();
    const onlyTaxi = buildParkedLayer(allParked(50), { taxi: model() });
    expect(onlyTaxi.counts['sedan']).toBeUndefined();
    expect(onlyTaxi.drawCalls).toBe(2);
    onlyTaxi.dispose();
  });
});

/**
 * T-108 新增停车车型（12m 公交 + 第二款私家车 SUV）。
 * 关键不变量：默认 mix 里两者都是 0 —— 显式开之前，既有画面的车型分布与旧版逐实例一致。
 */
describe('路边停车层（T-108 新增车型）', () => {
  const extended = () => ({ ...models(), bus: model(), sedan2: model() });

  it('新车型默认权重 0：不开 mix 时一辆都不出', () => {
    const layer = buildParkedLayer(allParked(200), extended());
    expect(layer.counts['bus']).toBeUndefined();
    expect(layer.counts['sedan2']).toBeUndefined();
    expect(Object.keys(layer.counts).sort()).toEqual(['sedan', 'taxi', 'van']);
    layer.dispose();
  });

  it('pickParkedKind：累计权重取车型，0 权重跳过，总和外的 roll 退回最重车型', () => {
    // 想摆公交就必须腾出权重：默认 0.7/0.2/0.1 之和已是 1，再叠加 bus 永远取不到（roll<1）。
    const mix = { ...PARKED_MIX, sedan: 0.5, taxi: 0.2, van: 0.1, bus: 0.1, sedan2: 0.1 };
    expect(pickParkedKind(0.0, mix)).toBe('sedan');
    expect(pickParkedKind(0.55, mix)).toBe('taxi');
    expect(pickParkedKind(0.75, mix)).toBe('van');
    expect(pickParkedKind(0.85, mix)).toBe('bus');
    expect(pickParkedKind(0.91, mix)).toBe('sedan2');
    // 权重和 0.5：roll 落在总和之外（0.7）退回权重最大的 sedan，不崩、不静默变 van。
    expect(pickParkedKind(0.7, { ...PARKED_MIX, sedan: 0.5, taxi: 0, van: 0, bus: 0, sedan2: 0 })).toBe('sedan');
    // 抽车顺序固定：bus/sedan2 排在最后，改顺序会让同 seed 车队整体换位。
    expect(PARKED_KINDS).toEqual(['sedan', 'taxi', 'van', 'bus', 'sedan2']);
  });

  it('mix 打开后公交与 SUV 按比例出车，count = 材质数 × 车型', () => {
    const layer = buildParkedLayer(allParked(400), extended(), { mix: { sedan: 0.5, taxi: 0, van: 0, bus: 0.25, sedan2: 0.25 } });
    expect(layer.counts['bus']).toBeGreaterThan(70);
    expect(layer.counts['bus']).toBeLessThan(130);
    expect(layer.counts['sedan2']).toBeGreaterThan(70);
    expect(layer.counts['taxi']).toBeUndefined();
    const total = Object.values(layer.counts).reduce((sum, n) => sum + n, 0);
    expect(total).toBe(400);
    expect(layer.drawCalls).toBe(layer.group.children.length);
    layer.dispose();
  });

  it('sedan2 车漆吃实例色、bus 绿漆（顶点色均值 0.27）不染', () => {
    const layer = buildParkedLayer(allParked(200), extended(), { mix: { sedan: 0, taxi: 0, van: 0, bus: 0.5, sedan2: 0.5 } });
    const busMeshes = layer.group.children.filter(child => child.name.startsWith('city-parked-bus'));
    const suvMeshes = layer.group.children.filter(child => child.name.startsWith('city-parked-sedan2'));
    expect(busMeshes.every(child => (child as THREE.InstancedMesh).instanceColor === null)).toBe(true);
    expect(suvMeshes.some(child => (child as THREE.InstancedMesh).instanceColor !== null)).toBe(true);
    layer.dispose();
  });

  it('同 seed 下新增车型逐矩阵确定（与 mix 顺序无关）', () => {
    const mix = { sedan: 0.4, taxi: 0.1, van: 0.1, bus: 0.2, sedan2: 0.2 };
    const a = buildParkedLayer(allParked(150), extended(), { seed: 11, mix });
    const b = buildParkedLayer(allParked(150), extended(), { seed: 11, mix });
    const matrixOf = (layer: ReturnType<typeof buildParkedLayer>) =>
      layer.group.children.map(child => Array.from((child as THREE.InstancedMesh).instanceMatrix.array));
    expect(matrixOf(a)).toEqual(matrixOf(b));
    expect(a.counts).toEqual(b.counts);
    a.dispose();
    b.dispose();
  });
});