import type { DeliveryAppModel } from '../city/ui/delivery-app';
import type { DeliveryConditions, DeliveryData, DeliveryOrder, OrderScore, SessionPhase } from './delivery';
import { DeliverySession, nextOrder } from './delivery';
import type { DeliveryPoint } from './delivery-points';
import { DeliveryEntrySession, startDeliveryEntry, type EntryTick } from './delivery-entry';
import { pressuredQuote } from './delivery-pressure';

export type GamePhase = 'idle' | 'accepted' | 'picked' | 'entering' | 'delivered' | 'abandoned';

export interface GameSnapshot {
  phase: GamePhase;
  order: DeliveryOrder | null;
  entry: EntryTick | null;
  score: OrderScore | null;
}

export class DeliveryGame {
  private session: DeliverySession | null = null;
  private entry: DeliveryEntrySession | null = null;
  private lastScore: OrderScore | null = null;

  constructor(
    private readonly data: DeliveryData,
    private readonly app: DeliveryAppModel,
    private readonly conditions: DeliveryConditions = {},
  ) {}

  get snapshot(): GameSnapshot {
    return {
      phase: this.phaseOf(),
      order: this.session?.order ?? null,
      entry: this.entry ? this.entry.tick(this.lastNow) : null,
      score: this.lastScore,
    };
  }

  private lastNow = 0;

  /** 接单：只在没有进行中的单时生效。收入按压力条件报价，与手机 App 显示同一个数。 */
  accept(seed: number, now: number): DeliveryOrder | null {
    if (this.session && this.phaseOf() !== 'delivered' && this.phaseOf() !== 'abandoned') return null;
    const order = nextOrder(seed, this.data);
    const quote = pressuredQuote(order, this.conditions);
    const priced: DeliveryOrder = { ...order, expectedIncome: quote };
    this.session = new DeliverySession(priced, now, this.conditions);
    this.entry = null;
    this.lastScore = null;
    this.lastNow = now;
    this.app.accept(priced, now);
    return priced;
  }

  /** 取餐：必须在商家点位范围内。 */
  pickup(now: number, atMerchant: boolean): boolean {
    this.lastNow = now;
    const ok = this.session?.pickup(now, atMerchant) ?? false;
    if (ok) this.app.pickup(now, true);
    return ok;
  }

  /** 进楼：按 E 在楼门口开始，返回状态与提示文字（不是这栋或不在门口都不创建会话）。 */
  startEntry(buildingId: string, atDoor: boolean, now: number): { status: string; message: string | null } {
    this.lastNow = now;
    if (!this.session || this.session.phase !== 'picked') return { status: 'no-picked-order', message: null };
    const start = startDeliveryEntry(this.session.order, buildingId, atDoor, now);
    if (start.status === 'started') {
      this.entry = start.session;
    }
    return { status: start.status, message: start.message };
  }

  /** 进楼计时结束后送达：这一步才计分、才写进手机记录。 */
  complete(now: number): OrderScore | null {
    this.lastNow = now;
    if (!this.session || !this.entry) return null;
    if (this.entry.tick(now).status !== 'done') return null;
    const score = this.session.deliver(now);
    if (score) {
      this.app.deliver(now);
      this.lastScore = score;
    }
    this.entry = null;
    return score;
  }

  /** 弃单：只在未取餐时允许。 */
  abandon(now: number): OrderScore | null {
    this.lastNow = now;
    const score = this.session?.abandon(now) ?? null;
    if (score) {
      this.app.abandon(now);
      this.lastScore = score;
    }
    return score;
  }

  /** 进楼计时的当前状态，供 HUD 画计时条（D4 接线）。 */
  entryTick(now: number): EntryTick | null {
    return this.entry ? this.entry.tick(now) : null;
  }

  /** 商家与地址点位（D3）只由调用方算一次；这里只按建筑 id 取点，不重新计算。 */
  pointFor(points: readonly DeliveryPoint[], buildingId: string): DeliveryPoint | null {
    return points.find(point => point.buildingId === buildingId) ?? null;
  }

  private phaseOf(): GamePhase {
    if (!this.session) return 'idle';
    const phase: SessionPhase = this.session.phase;
    if (phase === 'accepted') return 'accepted';
    if (phase === 'abandoned') return 'abandoned';
    if (phase === 'delivered') return 'delivered';
    return this.entry ? 'entering' : 'picked';
  }
}
