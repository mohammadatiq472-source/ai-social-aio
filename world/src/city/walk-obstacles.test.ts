import { beforeAll, describe, expect, it, vi } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CityWalkObstacles, type CityWalkObstacleInput } from './walk-obstacles';
import { buildPathGrid, findPath } from '../net/pathfind';
import { interactionGroups } from '../physics/layers';

const obstacle: CityWalkObstacleInput = {
  id: 'roadblock-a',
  x: 0,
  y: 0,
  z: 0,
  width: 2,
  height: 1,
  depth: 3,
};

beforeAll(async () => {
  await RAPIER.init();
});

describe('CityWalkObstacles', () => {
  it('可见网格、fixed collider 与导航投影使用同一尺寸', () => {
    const scene = new THREE.Scene();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const onChange = vi.fn();
    const obstacles = new CityWalkObstacles(scene, world, RAPIER, onChange);
    obstacles.place(obstacle);

    const mesh = scene.children.find((child): child is THREE.Mesh => child instanceof THREE.Mesh);
    expect(mesh?.name).toBe('walk-obstacle:roadblock-a');
    expect(mesh?.visible).toBe(true);
    expect(mesh?.position.x).toBe(0);
    expect(mesh?.position.y).toBe(0.5);
    expect(mesh?.position.z).toBe(0);
    expect(mesh?.scale.x).toBe(2);
    expect(mesh?.scale.y).toBe(1);
    expect(mesh?.scale.z).toBe(3);

    expect(obstacles.list()).toEqual([
      { minX: -1, minZ: -1.5, maxX: 1, maxZ: 1.5 },
    ]);
    expect(onChange).toHaveBeenCalledTimes(1);

    const beforeStepHit = world.castRay(
      new RAPIER.Ray({ x: 5, y: 0.5, z: 0 }, { x: -1, y: 0, z: 0 }),
      10,
      true,
      undefined,
      interactionGroups('AGENT'),
    );
    expect(beforeStepHit).toBeNull();

    world.step();

    const horizontalHit = world.castRay(
      new RAPIER.Ray({ x: 5, y: 0.5, z: 0 }, { x: -1, y: 0, z: 0 }),
      10,
      true,
      undefined,
      interactionGroups('AGENT'),
    );
    expect(horizontalHit?.timeOfImpact).toBeCloseTo(4, 5);
    expect(horizontalHit?.collider.parent()?.isFixed()).toBe(true);

    const verticalHit = world.castRay(
      new RAPIER.Ray({ x: 0, y: 0.5, z: 5 }, { x: 0, y: 0, z: -1 }),
      10,
      true,
      undefined,
      interactionGroups('AGENT'),
    );
    expect(verticalHit?.timeOfImpact).toBeCloseTo(3.5, 5);

    const bounds = obstacles.list()[0]!;
    const grid = buildPathGrid({
      bounds: [-10, -5, 15, 5],
      cellSize: 1,
      buildings: [{ rings: [[
        [bounds.minX, bounds.minZ],
        [bounds.maxX, bounds.minZ],
        [bounds.maxX, bounds.maxZ],
        [bounds.minX, bounds.maxZ],
      ]] }],
    });
    const path = findPath({
      bounds: [-10, -5, 15, 5],
      buildings: [{ rings: [[
        [bounds.minX, bounds.minZ],
        [bounds.maxX, bounds.minZ],
        [bounds.maxX, bounds.maxZ],
        [bounds.minX, bounds.maxZ],
      ]] }],
      start: { x: -5, z: 0 },
      goal: { x: 10, z: 0 },
    }, grid);
    expect(path.ok).toBe(true);
    if (!path.ok) throw new Error('导航测试需要一条绕行路径');
    for (const point of path.waypoints) {
      const insideExpanded = point.x > bounds.minX - 0.41
        && point.x < bounds.maxX + 0.41
        && point.z > bounds.minZ - 0.41
        && point.z < bounds.maxZ + 0.41;
      expect(insideExpanded).toBe(false);
    }

    expect(obstacles.remove(obstacle.id)).toBe(true);
    expect(obstacles.remove(obstacle.id)).toBe(false);
    expect(obstacles.list()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
    world.free();
  });

  it('拒绝非法输入和重复 ID，且失败不通知', () => {
    const scene = new THREE.Scene();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const onChange = vi.fn();
    const obstacles = new CityWalkObstacles(scene, world, RAPIER, onChange);
    obstacles.place(obstacle);
    const before = obstacles.list();

    expect(() => obstacles.place({ ...obstacle })).toThrow(/已存在/);
    expect(() => obstacles.place({ ...obstacle, id: '' })).toThrow(/id 不能为空/);
    expect(() => obstacles.place({ ...obstacle, id: 'bad-size', width: 0 })).toThrow(/大于 0/);
    expect(() => obstacles.place({ ...obstacle, id: 'bad-y', y: Number.NaN })).toThrow(/有限数字/);
    expect(obstacles.list()).toEqual(before);
    expect(onChange).toHaveBeenCalledTimes(1);
    world.free();
  });

  it('销毁清空实体且不触发导航重算', () => {
    const scene = new THREE.Scene();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const onChange = vi.fn();
    const obstacles = new CityWalkObstacles(scene, world, RAPIER, onChange);
    obstacles.place(obstacle);
    const mesh = scene.children.find((child): child is THREE.Mesh => child instanceof THREE.Mesh)!;
    const geometryDispose = vi.spyOn(mesh.geometry, 'dispose');
    const material = mesh.material as THREE.MeshStandardMaterial;
    const materialDispose = vi.spyOn(material, 'dispose');

    obstacles.dispose();
    expect(scene.children).toHaveLength(0);
    expect(obstacles.list()).toEqual([]);
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    obstacles.dispose();
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    world.free();
  });
});
