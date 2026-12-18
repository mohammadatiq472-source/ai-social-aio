import { describe, expect, it, vi } from 'vitest';
import { INTERACT_PRIORITY, InteractRegistry, type InteractPoint } from './points';

function point(
  id: string,
  x: number,
  z: number,
  priority: number,
  radius = 4,
  kind = 'other',
): InteractPoint {
  return {
    id,
    kind,
    pos: [x, 0, z],
    radius,
    prompt: `用 ${id}`,
    priority,
    onUse: vi.fn(),
  };
}

describe('InteractRegistry（T-070）', () => {
  it('只返回触发半径内最近的点', () => {
    const registry = new InteractRegistry();
    const far = point('far', 10, 0, INTERACT_PRIORITY.other);
    const near = point('near', 2, 0, INTERACT_PRIORITY.other);
    registry.add(far);
    registry.add(near);
    expect(registry.nearest([0, 1.7, 0], 5)).toBe(near);
    expect(registry.nearest([0, 1.7, 0], 1.5)).toBeNull();
  });

  it('maxDist 比点自身 radius 更小时按 maxDist 截断', () => {
    const registry = new InteractRegistry();
    const p = point('p', 3, 0, INTERACT_PRIORITY.other, 10);
    registry.add(p);
    expect(registry.nearest([0, 0, 0], 2.9)).toBeNull();
    expect(registry.nearest([0, 0, 0], 3)).toBe(p);
  });

  it('优先级：上车 > 坐下 > 打招呼 > 其它，即使低优先级更近', () => {
    const registry = new InteractRegistry();
    const other = point('sign', 0.2, 0, INTERACT_PRIORITY.other, 4, 'sign');
    const greet = point('greet', 0.4, 0, INTERACT_PRIORITY.greet, 4, 'greet');
    const seat = point('seat', 0.6, 0, INTERACT_PRIORITY.seat, 4, 'seat');
    const vehicle = point('vehicle', 0.8, 0, INTERACT_PRIORITY.vehicle, 4, 'vehicle');
    for (const p of [other, greet, seat, vehicle]) registry.add(p);
    expect(INTERACT_PRIORITY.vehicle).toBeGreaterThan(INTERACT_PRIORITY.seat);
    expect(INTERACT_PRIORITY.seat).toBeGreaterThan(INTERACT_PRIORITY.greet);
    expect(INTERACT_PRIORITY.greet).toBeGreaterThan(INTERACT_PRIORITY.other);
    expect(registry.nearest([0, 0, 0])).toBe(vehicle);
  });

  it('同优先级取更近的；同距离按注册顺序', () => {
    const registry = new InteractRegistry();
    const first = point('first', 2, 0, INTERACT_PRIORITY.other);
    const second = point('second', 1, 0, INTERACT_PRIORITY.other);
    registry.add(first);
    registry.add(second);
    expect(registry.nearest([0, 0, 0])).toBe(second);

    const tieA = point('tie-a', 1, 0, INTERACT_PRIORITY.other);
    const tieB = point('tie-b', -1, 0, INTERACT_PRIORITY.other);
    const tied = new InteractRegistry();
    tied.add(tieA);
    tied.add(tieB);
    expect(tied.nearest([0, 0, 0])).toBe(tieA);
  });

  it('同 id 再 add 覆盖旧点，不重复', () => {
    const registry = new InteractRegistry();
    const old = point('same', 1, 0, INTERACT_PRIORITY.other);
    const replacement = point('same', 2, 0, INTERACT_PRIORITY.other);
    registry.add(old);
    registry.add(replacement);
    expect(registry.size).toBe(1);
    expect(registry.list()).toEqual([replacement]);
    expect(registry.nearest([0, 0, 0])).toBe(replacement);
  });

  it('remove 后不再命中；未知 id 返回 false', () => {
    const registry = new InteractRegistry();
    const p = point('gone', 1, 0, INTERACT_PRIORITY.other);
    registry.add(p);
    expect(registry.remove('gone')).toBe(true);
    expect(registry.remove('gone')).toBe(false);
    expect(registry.nearest([0, 0, 0])).toBeNull();
  });

  it('距离只看水平面，忽略 y', () => {
    const registry = new InteractRegistry();
    const p = point('height', 0, 0, INTERACT_PRIORITY.other, 1);
    registry.add(p);
    expect(registry.nearest([0, 100, 0], 1)).toBe(p);
  });

  it('onUse 收到点、玩家位置、来源与时间', () => {
    const registry = new InteractRegistry();
    const p = point('use', 0, 0, INTERACT_PRIORITY.other);
    registry.add(p);
    const selected = registry.nearest([0, 0, 0])!;
    selected.onUse({ point: selected, pos: [0, 1.7, 0], source: 'keyboard', now: 1234 });
    expect(p.onUse).toHaveBeenCalledWith({
      point: p,
      pos: [0, 1.7, 0],
      source: 'keyboard',
      now: 1234,
    });
  });
});