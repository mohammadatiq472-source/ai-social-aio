import * as THREE from 'three';
import type RAPIER_NS from '@dimforge/rapier3d-compat';
import type { Rapier } from '../physics/bake';
import { interactionGroups } from '../physics/layers';

export interface CityWalkObstacleInput {
  readonly id: string;
  readonly x: number;
  /** 路障底部的世界高度。 */
  readonly y: number;
  readonly z: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

interface WalkObstacleRecord {
  readonly body: RAPIER_NS.RigidBody;
  readonly mesh: THREE.Mesh;
}

function assertPlacement(input: CityWalkObstacleInput): void {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw new TypeError('CityWalkObstacles.place: id 不能为空');
  }
  if (![input.x, input.y, input.z, input.width, input.height, input.depth].every(Number.isFinite)) {
    throw new TypeError(`CityWalkObstacles.place(${input.id}): 坐标和尺寸必须是有限数字`);
  }
  if (input.width <= 0 || input.height <= 0 || input.depth <= 0) {
    throw new RangeError(`CityWalkObstacles.place(${input.id}): width、height、depth 必须大于 0`);
  }
}

export class CityWalkObstacles {
  private readonly records = new Map<string, WalkObstacleRecord>();
  private readonly geometry = new THREE.BoxGeometry(1, 1, 1);
  private readonly material = new THREE.MeshStandardMaterial({
    color: 0xffb74d,
    roughness: 0.72,
    metalness: 0,
  });
  private disposed = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: RAPIER_NS.World,
    private readonly rapier: Rapier,
    private readonly onChange: () => void,
  ) {}

  place(input: CityWalkObstacleInput): void {
    if (this.disposed) {
      throw new Error('CityWalkObstacles.place: 模块已销毁');
    }
    assertPlacement(input);
    if (this.records.has(input.id)) {
      throw new Error(`CityWalkObstacles.place(${input.id}): 路障 ID 已存在`);
    }

    const centerY = input.y + input.height / 2;
    const body = this.world.createRigidBody(
      this.rapier.RigidBodyDesc.fixed().setTranslation(input.x, centerY, input.z),
    );
    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.name = `walk-obstacle:${input.id}`;
    mesh.position.set(input.x, centerY, input.z);
    mesh.scale.set(input.width, input.height, input.depth);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);

    this.world.createCollider(
      this.rapier.ColliderDesc.cuboid(input.width / 2, input.height / 2, input.depth / 2)
        .setCollisionGroups(interactionGroups('WORLD_STATIC'))
        .setFriction(0.85)
        .setRestitution(0),
      body,
    );
    this.records.set(input.id, { body, mesh });
    this.onChange();
  }

  remove(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;

    this.scene.remove(record.mesh);
    this.world.removeRigidBody(record.body);
    this.records.delete(id);
    this.onChange();
    return true;
  }

  list(): readonly {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  }[] {
    return [...this.records.values()].map((record) => {
      const position = record.mesh.position;
      const scaleX = record.mesh.scale.x;
      const scaleZ = record.mesh.scale.z;
      return {
        minX: position.x - scaleX / 2,
        minZ: position.z - scaleZ / 2,
        maxX: position.x + scaleX / 2,
        maxZ: position.z + scaleZ / 2,
      };
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const record of this.records.values()) {
      this.scene.remove(record.mesh);
      this.world.removeRigidBody(record.body);
    }
    this.records.clear();
    this.geometry.dispose();
    this.material.dispose();
  }
}
