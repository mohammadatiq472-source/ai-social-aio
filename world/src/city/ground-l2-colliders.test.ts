import { beforeAll, describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GdPropPlacement } from './ground-l2-props';
import { GdPropColliderRing, propColliderProxies } from './ground-l2-colliders';

function makePlacement(
  moduleId: GdPropPlacement['moduleId'],
  x = 0,
  z = 0,
  yaw = 0,
): GdPropPlacement {
  return {
    moduleId,
    x,
    y: 0,
    z,
    yaw,
    scale: [1, 1, 1],
    sourceId: `${moduleId}-test`,
  };
}

/** 用真实 Rapier 胶囊 + CharacterController 沿 XZ 轴走一步，返回实际位移量。 */
function stepCharacter(
  world: RAPIER.World,
  startPos: { x: number; y: number; z: number },
  move: { x: number; z: number },
): { actualX: number; actualZ: number; rayHit: RAPIER.RayColliderHit | null } {
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(startPos.x, startPos.y, startPos.z),
  );
  const capsule = world.createCollider(RAPIER.ColliderDesc.capsule(0.55, 0.32), body);
  world.step();
  const controller = world.createCharacterController(0.01);

  controller.computeColliderMovement(capsule, { x: move.x, y: 0, z: move.z });
  const corrected = controller.computedMovement();

  const len = Math.hypot(move.x, move.z);
  const ray = new RAPIER.Ray(
    { x: startPos.x, y: startPos.y, z: startPos.z },
    { x: move.x / len, y: 0, z: move.z / len },
  );
  const rayHit = world.castRay(ray, len + 0.5, true, undefined, undefined, capsule);

  world.removeCharacterController(controller);
  world.removeRigidBody(body);

  return { actualX: corrected.x, actualZ: corrected.z, rayHit };
}

describe('ground-l2-colliders', () => {
  beforeAll(async () => {
    await RAPIER.init();
  });

  it('builds analytical proxies with yaw rotation and preserves ~2.9m center qilou corridor', () => {
    const yaw = Math.PI / 2;
    const qilou = propColliderProxies(makePlacement('gd_qilou_front', 10, 20, yaw));
    expect(qilou).toHaveLength(2);
    expect(qilou[0]?.kind).toBe('cuboid');
    expect(qilou[1]?.kind).toBe('cuboid');

    // cos(pi/2)=0, sin(pi/2)=1 -> wx = 10 + lz, wz = 20 - lx
    if (qilou[0]?.kind === 'cuboid' && qilou[1]?.kind === 'cuboid') {
      expect(qilou[0].pos[0]).toBeCloseTo(10 - 1.75, 5);
      expect(qilou[0].pos[1]).toBeCloseTo(1.5, 5);
      expect(qilou[0].pos[2]).toBeCloseTo(20 - 0.75, 5);
      expect(qilou[1].pos[0]).toBeCloseTo(10 + 1.75, 5);
      expect(qilou[1].pos[2]).toBeCloseTo(20 - 0.75, 5);
      expect(qilou[0].rot.y).toBeCloseTo(Math.sin(yaw / 2), 5);
      expect(qilou[0].rot.w).toBeCloseTo(Math.cos(yaw / 2), 5);

      const clearGap = Math.abs(qilou[1].pos[0] - qilou[0].pos[0]) - qilou[0].halfExtents[2] * 2;
      expect(clearGap).toBeCloseTo(2.94, 2);
    }

    const banyan = propColliderProxies(makePlacement('gd_banyan_tree', 0, 0, 0));
    expect(banyan).toEqual([
      {
        kind: 'cylinder',
        pos: [0, 0.55, 0],
        halfHeight: 0.55,
        radius: 1.35,
        rot: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        kind: 'cylinder',
        pos: [0, 1.5, 0],
        halfHeight: 1.5,
        radius: 0.45,
        rot: { x: 0, y: 0, z: 0, w: 1 },
      },
    ]);

    const stall = propColliderProxies(makePlacement('gd_night_stall', 0, 0, 0));
    expect(stall[0]).toMatchObject({
      kind: 'cuboid',
      pos: [0, 1.15, 0],
      halfExtents: [1.05, 1.15, 1.35],
    });

    const tea = propColliderProxies(makePlacement('gd_teahouse_front', 0, 0, 0));
    expect(tea[0]).toMatchObject({
      kind: 'cuboid',
      pos: [0, 1.35, 0],
      halfExtents: [0.38, 1.35, 1.85],
    });
  });

  it('blocks character movement into banyan planter, qilou column, night stall, and teahouse front', () => {
    const cases: Array<{
      placement: GdPropPlacement;
      start: { x: number; y: number; z: number };
      move: { x: number; z: number };
    }> = [
      {
        placement: makePlacement('gd_banyan_tree', 0, 0, 0),
        start: { x: -3.0, y: 0.85, z: 0 },
        move: { x: 3.0, z: 0 },
      },
      {
        placement: makePlacement('gd_qilou_front', 0, 0, 0),
        start: { x: -2.0, y: 0.85, z: 1.75 },
        move: { x: 3.5, z: 0 },
      },
      {
        placement: makePlacement('gd_night_stall', 0, 0, 0),
        start: { x: -3.0, y: 0.85, z: 0 },
        move: { x: 3.0, z: 0 },
      },
      {
        placement: makePlacement('gd_teahouse_front', 0, 0, 0),
        start: { x: -2.0, y: 0.85, z: 0 },
        move: { x: 3.0, z: 0 },
      },
    ];

    for (const c of cases) {
      const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
      const ring = new GdPropColliderRing([c.placement], RAPIER, world);
      expect(ring.update(0, 0, true)).toBe(true);

      const res = stepCharacter(world, c.start, c.move);
      expect(res.actualX, `${c.placement.moduleId} actualX`).toBeLessThan(c.move.x - 0.3);
      expect(res.rayHit, `${c.placement.moduleId} rayHit`).not.toBeNull();

      ring.dispose();
      world.free();
    }
  });

  it('keeps center corridor of gd_qilou_front completely walkable', () => {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const ring = new GdPropColliderRing([makePlacement('gd_qilou_front', 0, 0, 0)], RAPIER, world);
    ring.update(0, 0, true);

    const res = stepCharacter(world, { x: -2.5, y: 0.85, z: 0 }, { x: 5.0, z: 0 });
    expect(res.rayHit).toBeNull();
    expect(res.actualX).toBeCloseTo(5.0, 4);
    expect(res.actualZ).toBeCloseTo(0, 4);

    // Also test a rotated qilou (yaw = pi/2): corridor runs along Z at x = 0
    const ringRot = new GdPropColliderRing(
      [makePlacement('gd_qilou_front', 0, 0, Math.PI / 2)],
      RAPIER,
      world,
    );
    ring.dispose();
    ringRot.update(0, 0, true);

    const resRot = stepCharacter(world, { x: 0, y: 0.85, z: -2.5 }, { x: 0, z: 5.0 });
    expect(resRot.rayHit).toBeNull();
    expect(resRot.actualZ).toBeCloseTo(5.0, 4);

    ringRot.dispose();
    world.free();
  });

  it('enforces 75m/90m hysteresis, 6m move throttling, and removes all colliders on dispose', () => {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const placements: GdPropPlacement[] = [
      makePlacement('gd_banyan_tree', 100, 0, 0), // 2 colliders
      makePlacement('gd_qilou_front', 100, 10, 0), // 2 colliders
    ];
    const ring = new GdPropColliderRing(placements, RAPIER, world);

    // At x=0 -> distance ~100m > 75m -> inactive
    expect(ring.update(0, 0, true)).toBe(true);
    expect(ring.stats()).toEqual({ activePlacements: 0, activeColliders: 0 });
    expect(world.colliders.len()).toBe(0);

    // Move to x=26 -> distance to banyan is 74m <= 75m, distance to qilou is ~74.67m <= 75m -> activate both
    expect(ring.update(26, 0)).toBe(true);
    expect(ring.stats()).toEqual({ activePlacements: 2, activeColliders: 4 });
    expect(world.colliders.len()).toBe(4);

    // Move < 6m -> throttled no-op
    expect(ring.update(23, 0)).toBe(false);

    // Move to x=20 (distance to banyan = 80m, qilou = ~80.6m: inside 75m..90m hysteresis band) -> holds!
    expect(ring.update(20, 0)).toBe(true);
    expect(ring.stats()).toEqual({ activePlacements: 2, activeColliders: 4 });
    expect(world.colliders.len()).toBe(4);

    // Move to x=9 (distance to banyan = 91m > 90m, qilou = ~91.5m > 90m) -> both removed!
    expect(ring.update(9, 0)).toBe(true);
    expect(ring.stats()).toEqual({ activePlacements: 0, activeColliders: 0 });
    expect(world.colliders.len()).toBe(0);

    // Re-activate and dispose -> 0 colliders
    expect(ring.update(30, 0)).toBe(true);
    expect(ring.stats()).toEqual({ activePlacements: 2, activeColliders: 4 });
    expect(world.colliders.len()).toBe(4);

    ring.dispose();
    expect(ring.stats()).toEqual({ activePlacements: 0, activeColliders: 0 });
    expect(world.colliders.len()).toBe(0);

    // Safe to call dispose twice and update after dispose is a no-op
    ring.dispose();
    expect(ring.update(100, 0, true)).toBe(false);
    expect(world.colliders.len()).toBe(0);

    world.free();
  });

  it('builds pier-only walkable arch colliders for lq_bay_mid and 0 colliders for elevated lq_* modules', () => {
    const elevated = [
      'lq_arch_fascia',
      'lq_awning_cloth',
      'lq_sign_plaque',
      'lq_lantern_hang',
      'lq_balcony_upper',
      'lq_window_manchu',
      'lq_ac_utility',
    ] as const;
    for (const id of elevated) {
      expect(propColliderProxies(makePlacement(id, 0, 0, 0)), id).toEqual([]);
    }

    const bay = makePlacement('lq_bay_mid', 0, 0, 0);
    const bayProxies = propColliderProxies(bay);
    expect(bayProxies).toHaveLength(2);
    if (bayProxies[0]?.kind === 'cuboid' && bayProxies[1]?.kind === 'cuboid') {
      const clearGap = Math.abs(bayProxies[1].pos[2] - bayProxies[0].pos[2]) - bayProxies[0].halfExtents[2] * 2;
      expect(clearGap).toBeCloseTo(2.64, 2);
    }

    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const ring = new GdPropColliderRing(
      [bay, ...elevated.map((id) => makePlacement(id, 0, 0, 0))],
      RAPIER,
      world,
    );
    ring.update(0, 0, true);
    // Only the 2 pier colliders from lq_bay_mid are registered; elevated modules take 0 slots.
    expect(ring.stats()).toEqual({ activePlacements: 1, activeColliders: 2 });

    // Walking straight through the open arch center (z=0) succeeds unobstructed
    const clear = stepCharacter(world, { x: -2.0, y: 0.85, z: 0 }, { x: 4.0, z: 0 });
    expect(clear.rayHit).toBeNull();
    expect(clear.actualX).toBeCloseTo(4.0, 4);

    // Walking directly into the pier at z=1.62 is blocked
    const blocked = stepCharacter(world, { x: -2.0, y: 0.85, z: 1.62 }, { x: 3.5, z: 0 });
    expect(blocked.rayHit).not.toBeNull();
    expect(blocked.actualX).toBeLessThan(3.2);

    ring.dispose();
    world.free();
  });
});
