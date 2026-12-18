/**
 * 广东地面 L2 Tripo 室外道具近距物理碰撞环（2026-12-18）。
 *
 * 设计纪律：
 * - 不直接把高面数 Tripo GLB 丢进 trimesh：每个模块映射成 1–2 个解析图元（cuboid / cylinder），
 *   其中骑楼 `gd_qilou_front` 只在两侧廊柱建柱脚碰撞体，中间 ~2.9m 连廊完全可通行。
 * - `GdPropColliderRing` 以玩家为圆心做 `75m` 激活 / `90m` 回收滞回圈，避免跨全城创建数千个静态碰撞体，
 *   并在 `moveThreshold = 6m` 内节流跳过重算。
 */

import type RAPIER_NS from '@dimforge/rapier3d-compat';
import { interactionGroups } from '../physics/layers';
import type { Rapier } from '../physics/bake';
import type { GdPropPlacement } from './ground-l2-props';

export type GdPropColliderProxy =
  | {
      kind: 'cuboid';
      pos: [number, number, number];
      halfExtents: [number, number, number];
      rot: { x: number; y: number; z: number; w: number };
    }
  | {
      kind: 'cylinder';
      pos: [number, number, number];
      halfHeight: number;
      radius: number;
      rot: { x: number; y: number; z: number; w: number };
    };

export const GD_PROP_COLLIDER_RING = {
  activateRadius: 75,
  removeRadius: 90,
  moveThreshold: 6,
  friction: 0.85,
  restitution: 0.0,
} as const;

function toWorldProxyPos(
  placement: GdPropPlacement,
  lx: number,
  ly: number,
  lz: number,
  cosYaw: number,
  sinYaw: number,
): [number, number, number] {
  return [
    placement.x + lx * cosYaw + lz * sinYaw,
    placement.y + ly,
    placement.z - lx * sinYaw + lz * cosYaw,
  ];
}

/** 将单个广东道具摆放点展开为世界空间解析碰撞代理（纯函数，无 Rapier 依赖）。 */
export function propColliderProxies(placement: GdPropPlacement): GdPropColliderProxy[] {
  const cosYaw = Math.cos(placement.yaw);
  const sinYaw = Math.sin(placement.yaw);
  const rot = { x: 0, y: Math.sin(placement.yaw / 2), z: 0, w: Math.cos(placement.yaw / 2) };

  switch (placement.moduleId) {
    case 'gd_qilou_front': {
      const halfExtents: [number, number, number] = [0.28, 1.5, 0.28];
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0.75, 1.5, -1.75, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0.75, 1.5, 1.75, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
      ];
    }
    case 'gd_banyan_tree':
      return [
        {
          kind: 'cylinder',
          pos: toWorldProxyPos(placement, 0, 0.55, 0, cosYaw, sinYaw),
          halfHeight: 0.55,
          radius: 1.35,
          rot,
        },
        {
          kind: 'cylinder',
          pos: toWorldProxyPos(placement, 0, 1.5, 0, cosYaw, sinYaw),
          halfHeight: 1.5,
          radius: 0.45,
          rot,
        },
      ];
    case 'gd_night_stall':
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.15, 0, cosYaw, sinYaw),
          halfExtents: [1.05, 1.15, 1.35],
          rot,
        },
      ];
    case 'gd_teahouse_front':
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.35, 0, cosYaw, sinYaw),
          halfExtents: [0.38, 1.35, 1.85],
          rot,
        },
      ];
    case 'lq_bay_mid': {
      const halfExtents: [number, number, number] = [0.3, 1.8, 0.3];
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.8, -1.62, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.8, 1.62, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
      ];
    }
    case 'lq_bay_corner': {
      const halfExtents: [number, number, number] = [0.28, 1.8, 0.28];
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, -1.45, 1.8, -1.45, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 1.45, 1.8, -1.45, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, -1.45, 1.8, 1.45, cosYaw, sinYaw),
          halfExtents,
          rot,
        },
      ];
    }
    case 'lq_pier_end':
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.8, 0, cosYaw, sinYaw),
          halfExtents: [0.3, 1.8, 0.3],
          rot,
        },
      ];
    case 'lq_door_wood':
    case 'lq_shutter_fold':
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 1.45, 0, cosYaw, sinYaw),
          halfExtents: [0.18, 1.45, 1.15],
          rot,
        },
      ];
    case 'lq_lamp_retro':
      return [
        {
          kind: 'cylinder',
          pos: toWorldProxyPos(placement, 0, 1.8, 0, cosYaw, sinYaw),
          halfHeight: 1.8,
          radius: 0.2,
          rot,
        },
      ];
    case 'lq_curb_planter':
      return [
        {
          kind: 'cuboid',
          pos: toWorldProxyPos(placement, 0, 0.3, 0, cosYaw, sinYaw),
          halfExtents: [0.52, 0.3, 0.8],
          rot,
        },
      ];
    case 'lq_arch_fascia':
    case 'lq_awning_cloth':
    case 'lq_sign_plaque':
    case 'lq_lantern_hang':
    case 'lq_balcony_upper':
    case 'lq_window_manchu':
    case 'lq_ac_utility':
      return [];
  }
}

interface RingEntry {
  placement: GdPropPlacement;
  proxies: GdPropColliderProxy[];
  colliders: RAPIER_NS.Collider[] | null;
}

/** 围绕观察点动态增删广东道具静态碰撞体的滞回环（75m 激活 / 90m 移除 / 6m 节流）。 */
export class GdPropColliderRing {
  readonly activateRadius = GD_PROP_COLLIDER_RING.activateRadius;
  readonly removeRadius = GD_PROP_COLLIDER_RING.removeRadius;
  readonly moveThreshold = GD_PROP_COLLIDER_RING.moveThreshold;
  readonly collisionGroups = interactionGroups('WORLD_STATIC');
  readonly friction = GD_PROP_COLLIDER_RING.friction;
  readonly restitution = GD_PROP_COLLIDER_RING.restitution;

  private readonly rapier: Rapier;
  private readonly world: RAPIER_NS.World;
  private readonly entries: RingEntry[];
  private lastViewerX = Number.NaN;
  private lastViewerZ = Number.NaN;
  private activePlacements = 0;
  private activeColliders = 0;
  private disposed = false;
  private hiddenProps: ReadonlySet<string> = new Set();
  private hiddenBuildings: ReadonlySet<string> = new Set();

  constructor(placements: readonly GdPropPlacement[], rapier: Rapier, world: RAPIER_NS.World) {
    this.rapier = rapier;
    this.world = world;
    const entries: RingEntry[] = [];
    for (const placement of placements) {
      const proxies = propColliderProxies(placement);
      if (proxies.length === 0) continue;
      entries.push({
        placement,
        proxies,
        colliders: null,
      });
    }
    this.entries = entries;
  }

  private createEntryColliders(entry: RingEntry): void {
    const created: RAPIER_NS.Collider[] = [];
    for (const proxy of entry.proxies) {
      const desc =
        proxy.kind === 'cuboid'
          ? this.rapier.ColliderDesc.cuboid(
              proxy.halfExtents[0],
              proxy.halfExtents[1],
              proxy.halfExtents[2],
            )
          : this.rapier.ColliderDesc.cylinder(proxy.halfHeight, proxy.radius);
      desc
        .setTranslation(proxy.pos[0], proxy.pos[1], proxy.pos[2])
        .setRotation(proxy.rot)
        .setCollisionGroups(this.collisionGroups)
        .setFriction(this.friction)
        .setRestitution(this.restitution);
      created.push(this.world.createCollider(desc));
    }
    entry.colliders = created;
    this.activePlacements += 1;
    this.activeColliders += created.length;
  }

  private removeEntryColliders(entry: RingEntry): void {
    if (!entry.colliders) return;
    for (const collider of entry.colliders) {
      this.world.removeCollider(collider, false);
    }
    this.activePlacements -= 1;
    this.activeColliders -= entry.colliders.length;
    entry.colliders = null;
  }

  /** 设置隐藏表皮/建筑集合：立即拆掉被隐藏条目的碰撞体，并在有已知视点时刷新激活环。 */
  setHiddenFilter(hiddenProps: ReadonlySet<string>, hiddenBuildings: ReadonlySet<string>): void {
    this.hiddenProps = hiddenProps;
    this.hiddenBuildings = hiddenBuildings;
    if (this.disposed) return;
    for (const entry of this.entries) {
      if (
        this.hiddenProps.has(entry.placement.sourceId)
        || (entry.placement.buildingId !== undefined && this.hiddenBuildings.has(entry.placement.buildingId))
      ) {
        this.removeEntryColliders(entry);
      }
    }
    if (Number.isFinite(this.lastViewerX) && Number.isFinite(this.lastViewerZ)) {
      this.update(this.lastViewerX, this.lastViewerZ, true);
    }
  }

  /** 若观察点位移小于 `moveThreshold` 且 `force !== true` 则跳过；返回本次是否重算了碰撞环。 */
  update(viewerX: number, viewerZ: number, force = false): boolean {
    if (this.disposed) return false;
    if (!Number.isFinite(viewerX) || !Number.isFinite(viewerZ)) return false;
    if (!force && Number.isFinite(this.lastViewerX) && Number.isFinite(this.lastViewerZ)) {
      const dx = viewerX - this.lastViewerX;
      const dz = viewerZ - this.lastViewerZ;
      if (dx * dx + dz * dz < this.moveThreshold * this.moveThreshold) {
        return false;
      }
    }
    this.lastViewerX = viewerX;
    this.lastViewerZ = viewerZ;

    const activateSq = this.activateRadius * this.activateRadius;
    const removeSq = this.removeRadius * this.removeRadius;

    for (const entry of this.entries) {
      if (
        this.hiddenProps.has(entry.placement.sourceId)
        || (entry.placement.buildingId !== undefined && this.hiddenBuildings.has(entry.placement.buildingId))
      ) {
        this.removeEntryColliders(entry);
        continue;
      }
      const dx = entry.placement.x - viewerX;
      const dz = entry.placement.z - viewerZ;
      const distSq = dx * dx + dz * dz;
      if (entry.colliders === null) {
        if (distSq <= activateSq) {
          this.createEntryColliders(entry);
        }
      } else if (distSq > removeSq) {
        this.removeEntryColliders(entry);
      }
    }

    return true;
  }

  /** 拆掉环内当前全部存活碰撞体；重复调用安全。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries) {
      this.removeEntryColliders(entry);
    }
  }

  stats(): { activePlacements: number; activeColliders: number } {
    return {
      activePlacements: this.activePlacements,
      activeColliders: this.activeColliders,
    };
  }
}
