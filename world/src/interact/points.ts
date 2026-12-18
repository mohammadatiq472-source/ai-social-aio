/**
 * 互动点统一框架（T-070）。
 *
 * 现有座位 / 打招呼 / 车辆各自判定提示和按键；铺多种互动点之前先把「一个点是什么、
 * 谁优先、怎么触发」抽出来。这里**只做纯逻辑**，不碰 DOM、three、物理，也不改现有三条路径。
 *
 * 距离口径：只看水平距离（x/z）。玩家胶囊中心与点位 y 本来就不一致，把 y 算进去会让
 * 地面上的售货机/牌子永远"够不着"。
 */

export type InteractPos = readonly [number, number, number];

export interface InteractPoint {
  id: string;
  kind: string;
  pos: [number, number, number];
  /** 水平触发半径（米）。 */
  radius: number;
  /** 一行提示（由调用方交给 PromptBar；建议 ≤20 个汉字）。 */
  prompt: string;
  /** 越大越优先；同优先级比距离。 */
  priority: number;
  onUse(ctx: InteractContext): void;
}

export interface InteractContext {
  point: InteractPoint;
  /** 玩家当前位置（世界坐标，通常传脚底或胶囊中心）。 */
  pos: InteractPos;
  /** 触发来源，便于日志/动画分支。 */
  source: 'keyboard' | 'pointer' | 'script';
  /** 毫秒时间戳（performance.now）。 */
  now: number;
}

/** 既有提示的优先级：上车 > 坐下 > 打招呼 > 其它互动点。 */
export const INTERACT_PRIORITY = {
  vehicle: 30,
  seat: 20,
  greet: 15,
  other: 10,
} as const;

interface Entry {
  point: InteractPoint;
  order: number;
}

/**
 * 互动点注册表。
 *
 * `nearest()` 的名字沿用任务接口，但语义是「**可交互范围内最优**」：先比 priority，
 * 再比水平距离，最后按注册顺序。否则一个 10 优先级的牌子会抢掉旁边的上车提示，
 * 与现有 PromptBar 的优先级规则冲突。
 */
export class InteractRegistry {
  private readonly entries = new Map<string, Entry>();
  private nextOrder = 0;

  /** 同 id 覆盖旧点（不新增第二条）。 */
  add(point: InteractPoint): void {
    const existing = this.entries.get(point.id);
    this.entries.set(point.id, { point, order: existing?.order ?? this.nextOrder++ });
  }

  remove(id: string): boolean {
    return this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }

  list(): InteractPoint[] {
    return [...this.entries.values()].map(entry => entry.point);
  }

  nearest(pos: InteractPos, maxDist = Infinity): InteractPoint | null {
    let best: Entry | null = null;
    let bestDistance = Infinity;
    for (const entry of this.entries.values()) {
      const point = entry.point;
      if (!(point.radius > 0) || !Number.isFinite(point.radius)) continue;
      const reach = Math.min(point.radius, maxDist);
      const distance = Math.hypot(point.pos[0] - pos[0], point.pos[2] - pos[2]);
      if (distance > reach) continue;
      if (!best
        || point.priority > best.point.priority
        || (point.priority === best.point.priority
          && (distance < bestDistance || (distance === bestDistance && entry.order < best.order)))) {
        best = entry;
        bestDistance = distance;
      }
    }
    return best?.point ?? null;
  }
}