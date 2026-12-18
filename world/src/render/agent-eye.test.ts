import { describe, expect, it } from 'vitest';
import { CAPSULE_CENTER_HEIGHT } from '../interact/player';
import { FACE_CAM } from './camera';
import { agentEyePose } from './agent-eye';

describe('agentEyePose', () => {
  const actor = {
    transform: {
      p: [12, CAPSULE_CENTER_HEIGHT + 0.2, -4] as const,
      r: [0, 0, 0, 1] as const,
    },
  };

  it('零朝向面向 +Z，眼高由胶囊中心与现有身体估算常量推导', () => {
    const pose = agentEyePose(actor);
    expect(pose).toEqual({
      x: 12,
      y: 0.2 + FACE_CAM.lookHeight,
      z: -4,
      yaw: 0,
      facing: '南',
      forward: [0, 0, 1],
    });
  });

  it('移动朝向使用 atan2(dx,dz) 约定，yaw=π/2 面向 +X', () => {
    const pose = agentEyePose(actor, Math.atan2(1, 0));
    expect(pose.yaw).toBeCloseTo(Math.PI / 2, 12);
    expect(pose.facing).toBe('东');
    expect(pose.forward[0]).toBeCloseTo(1, 12);
    expect(pose.forward[1]).toBe(0);
    expect(pose.forward[2]).toBeCloseTo(0, 12);
  });

  it('缺少化身时用胶囊四元数推导朝向', () => {
    const quarterTurn = Math.SQRT1_2;
    const pose = agentEyePose({
      transform: {
        p: actor.transform.p,
        r: [0, quarterTurn, 0, quarterTurn],
      },
    });
    expect(pose.yaw).toBeCloseTo(Math.PI / 2, 12);
    expect(pose.forward[0]).toBeCloseTo(1, 12);
  });
});
