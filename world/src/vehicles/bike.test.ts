/**
 * 可驾驶车辆的方向契约（T-035，判例 5：方向断言必须看符号）。
 *
 * 背景：旧验收只断言 `|Δyaw| > 0.4`，A/D 反了照样全绿。这里用假刚体驱动真实
 * `VehicleManager.fixedStep`，把"按 D 必须右转"锁成负号断言。
 */
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { PhysicsWorld } from '../physics/engine';
import { mountBike, type BikeHandle, type VehicleKind } from './bike';

class FakeBody {
  constructor(private readonly pos: [number, number, number] = [0, 0, 0]) {}
  private vel = { x: 0, y: 0, z: 0 };
  translation(): { x: number; y: number; z: number } {
    return { x: this.pos[0], y: this.pos[1], z: this.pos[2] };
  }
  linvel(): { x: number; y: number; z: number } {
    return { ...this.vel };
  }
  setLinvel(v: { x: number; y: number; z: number }): void {
    this.vel = { x: v.x, y: v.y, z: v.z };
  }
  /** 假物理：按当前速度积分（真实 Rapier 在 physics.step 里做同一件事）。 */
  integrate(dt: number): void {
    this.pos[0] += this.vel.x * dt;
    this.pos[2] += this.vel.z * dt;
  }
}

function chain(): Record<string, unknown> & { t?: [number, number, number] } {
  const builder: Record<string, unknown> & { t?: [number, number, number] } = {};
  builder['setTranslation'] = (x: number, y: number, z: number) => {
    builder.t = [x, y, z];
    return builder;
  };
  for (const name of ['lockRotations', 'setLinearDamping', 'setFriction', 'setRestitution']) {
    builder[name] = () => builder;
  }
  return builder;
}

function harness(kind: VehicleKind = 'ebike') {
  const bodies: FakeBody[] = [];
  const physics = {
    world: {
      createRigidBody: (descriptor: { t?: [number, number, number] }) => {
        const body = new FakeBody(descriptor.t ?? [0, 0, 0]);
        bodies.push(body);
        return body;
      },
      createCollider: () => ({}),
      removeRigidBody: () => {},
    },
  } as unknown as PhysicsWorld;
  const camera = {
    currentDistance: 6,
    yaw: 0,
    yaws: [] as number[],
    setDistance(value: number) { this.currentDistance = value; },
    setYaw(value: number) { this.yaw = value; this.yaws.push(value); },
  };
  const handle: BikeHandle = mountBike({
    scene: new THREE.Scene(),
    physics,
    rapier: { RigidBodyDesc: { dynamic: () => chain() }, ColliderDesc: { cuboid: () => chain() } } as never,
    camera,
    heroPos: () => [0, 0, 0],
    teleportHero: () => {},
    writeHero: () => {},
    inputBlocked: () => false,
  });
  handle.spawn(0, 0);
  handle.enter(kind);
  // spawn 按 SPECS 顺序建三个刚体：ebike / taxi / van。
  return { handle, camera, bodies };
}

const IDLE = { throttle: 0, brake: false, steer: 0, boost: false, blocked: false };
const DT = 1 / 60;

function drive(handle: BikeHandle, bodies: FakeBody[], steps: number, input: Partial<typeof IDLE>): void {
  for (let i = 0; i < steps; i++) {
    handle.fixedStep(DT, { ...IDLE, ...input });
    for (const body of bodies) body.integrate(DT);
    handle.sync(DT);
  }
}

describe('车辆方向契约（玩家视角）', () => {
  it('W 前进：速度为正，沿车头 -Z 方向位移', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies } = harness();
    const active = bodies[0]!;
    const start = active.translation();
    drive(handle, bodies, 60, { throttle: 1 });
    const moved = active.translation();
    expect(handle.state.speed).toBeGreaterThan(4);
    // 加速 6.5m/s² 一秒：位移 ≈ 3.3m（浏览器里衔接帧数略多，实测 4.5m）。
    expect(moved.z - start.z).toBeLessThan(-3);
    expect(Math.abs(moved.x - start.x)).toBeLessThan(0.3);
  });

  it('S 倒车：速度为负，位移与车头方向相反（+Z）', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies } = harness();
    const active = bodies[0]!;
    drive(handle, bodies, 40, { throttle: -1 });
    const moved = active.translation();
    expect(handle.state.speed).toBeLessThan(-0.5);
    expect(moved.z).toBeGreaterThan(0.5);
  });

  it('D 右转：yaw 减小，车头转向 +X（屏幕右）', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies } = harness();
    drive(handle, bodies, 40, { throttle: 1 });
    const before = handle.state.yaw;
    drive(handle, bodies, 30, { throttle: 1, steer: 1 });
    const after = handle.state.yaw;
    // forward = (-sin yaw, -cos yaw)：yaw 变小 → forward.x 变正 = 右。
    expect(after - before).toBeLessThan(-0.1);
    expect(-Math.sin(after)).toBeGreaterThan(0.05);
  });

  it('A 左转：yaw 增大，车头转向 -X（屏幕左）', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies } = harness();
    drive(handle, bodies, 40, { throttle: 1 });
    const before = handle.state.yaw;
    drive(handle, bodies, 30, { throttle: 1, steer: -1 });
    const after = handle.state.yaw;
    expect(after - before).toBeGreaterThan(0.1);
    expect(-Math.sin(after)).toBeLessThan(-0.05);
  });

  it('骑乘时相机跟到车后方：camera yaw = 车 yaw', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies, camera } = harness('taxi');
    drive(handle, bodies, 40, { throttle: 1 });
    drive(handle, bodies, 30, { throttle: 1, steer: 1 });
    expect(camera.yaws.length).toBeGreaterThan(0);
    expect(camera.yaw).toBeCloseTo(handle.state.yaw, 6);
  });

  it('倒车时转向感反向（真车同）', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handle, bodies } = harness();
    drive(handle, bodies, 40, { throttle: -1 });
    const before = handle.state.yaw;
    drive(handle, bodies, 20, { throttle: -1, steer: 1 });
    expect(handle.state.yaw - before).toBeGreaterThan(0.05);
  });

  it('三种车 D 都是右转', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const kind of ['ebike', 'taxi', 'van'] as const) {
      const { handle, bodies } = harness(kind);
      drive(handle, bodies, 40, { throttle: 1 });
      const before = handle.state.yaw;
      drive(handle, bodies, 30, { throttle: 1, steer: 1 });
      expect(handle.state.yaw - before, kind).toBeLessThan(-0.1);
      handle.dispose();
    }
  });
});