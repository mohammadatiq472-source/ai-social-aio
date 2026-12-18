import type { DeliveryOrder, OrderScore } from '../../game/delivery';
import { DeliverySession } from '../../game/delivery';
import type { SettingsStorage } from './settings';

export const DELIVERY_STORAGE_KEY = 'aio-delivery-v1';
export const DELIVERY_RECORD_LIMIT = 20;

export interface DeliveryRecord {
  orderNo: string;
  merchant: string;
  address: string;
  income: number;
  stars: number;
  outcome: 'delivered' | 'abandoned';
  at: number;
}

export interface ConsumptionEntry {
  text: string;
  price: number;
  at: number;
}

export interface DeliveryAppState {
  current: { order: DeliveryOrder; phase: DeliverySession['phase'] } | null;
  records: DeliveryRecord[];
  consumption: ConsumptionEntry[];
}

export class DeliveryAppModel {
  private session: DeliverySession | null = null;
  private records: DeliveryRecord[];
  private consumption: ConsumptionEntry[];

  constructor(private readonly storage: SettingsStorage | null) {
    const saved = loadSaved(storage);
    this.records = saved.records;
    this.consumption = saved.consumption;
  }

  get state(): DeliveryAppState {
    return {
      current: this.session ? { order: this.session.order, phase: this.session.phase } : null,
      records: [...this.records],
      consumption: [...this.consumption],
    };
  }

  accept(order: DeliveryOrder, now: number): boolean {
    if (this.session && this.session.phase !== 'delivered' && this.session.phase !== 'abandoned') return false;
    this.session = new DeliverySession(order, now);
    return true;
  }

  pickup(now: number, atMerchant: boolean): boolean {
    return this.session?.pickup(now, atMerchant) ?? false;
  }

  deliver(now: number): OrderScore | null {
    const score = this.session?.deliver(now) ?? null;
    if (score && this.session) this.push(this.session.order, 'delivered', score.income, score.stars, now);
    return score;
  }

  abandon(now: number): OrderScore | null {
    const score = this.session?.abandon(now) ?? null;
    if (score && this.session) this.push(this.session.order, 'abandoned', 0, score.stars, now);
    return score;
  }

  addConsumption(entry: ConsumptionEntry): void {
    this.consumption = [entry, ...this.consumption].slice(0, DELIVERY_RECORD_LIMIT);
    this.persist();
  }

  private push(order: DeliveryOrder, outcome: DeliveryRecord['outcome'], income: number, stars: number, at: number): void {
    const record: DeliveryRecord = {
      orderNo: order.orderNo,
      merchant: order.merchant.name,
      address: order.address.name,
      income,
      stars,
      outcome,
      at,
    };
    this.records = [record, ...this.records].slice(0, DELIVERY_RECORD_LIMIT);
    this.persist();
  }

  private persist(): void {
    try {
      this.storage?.setItem(DELIVERY_STORAGE_KEY, JSON.stringify({ records: this.records, consumption: this.consumption }));
    } catch {
      /* 隐私模式/配额满：只是不记住 */
    }
  }
}

function loadSaved(storage: SettingsStorage | null): { records: DeliveryRecord[]; consumption: ConsumptionEntry[] } {
  try {
    const text = storage?.getItem(DELIVERY_STORAGE_KEY);
    const parsed = text ? JSON.parse(text) : null;
    return {
      records: Array.isArray(parsed?.records) ? parsed.records.slice(0, DELIVERY_RECORD_LIMIT) : [],
      consumption: Array.isArray(parsed?.consumption) ? parsed.consumption.slice(0, DELIVERY_RECORD_LIMIT) : [],
    };
  } catch {
    return { records: [], consumption: [] };
  }
}
