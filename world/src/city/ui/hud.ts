/**
 * 城市 HUD（宝安试点起步）：左上片区名、右上朝向小地图、底部交互提示、地点卡。
 *
 * 只由数据驱动（`assets/city/<scene>/hud.json`）：没有这份文件的场景不挂 HUD。
 * 键位避开已占用的 WASD / 方向键 / 空格 / Shift / Ctrl / C / E(坐下) / G / P(调试)：
 *   F = 查看附近互动点，H = 隐藏/显示 HUD，M = 小地图缩放。
 * 文字一律 textContent，不当 HTML。
 */
import { nearestPoi, parsePois, type Poi } from '../poi';
import { drawMinimap, type HudMapData, type MapMarker } from './minimap';
import { injectHudStyles } from './tokens';

export interface HudData {
  region: { zh: string; en: string };
  map: HudMapData;
  pois: Poi[];
}

const MINIMAP_SIZE = 200;
const ZOOM_LEVELS = [400, 900, 1800] as const;
const KIND_COLOR: Record<string, string> = {
  'landmark-info': '#e84a7f', ride: '#e84a7f', viewpoint: '#ffc35c', transit: '#5ef2d6',
  checkin: '#5ef2d6', shop: '#ffc35c', seat: '#eef6f7', 'message-pin': '#eef6f7',
};
const KIND_LABEL: Record<string, string> = {
  'landmark-info': 'LANDMARK', ride: 'RIDE', viewpoint: 'VIEWPOINT', transit: 'TRANSIT',
  checkin: 'CHECK-IN', shop: 'SHOP', seat: 'REST', 'message-pin': 'NOTE',
};

function numberRows(value: unknown, what: string): number[][] {
  if (!Array.isArray(value) || !value.every(row => Array.isArray(row) && row.every(Number.isFinite))) {
    throw new Error(`HUD 数据不合法：${what}`);
  }
  return value as number[][];
}

export function parseHudData(raw: unknown): HudData {
  const o = raw as Record<string, unknown>;
  const region = o?.region as Record<string, unknown> | undefined;
  if (!region || typeof region.zh !== 'string' || typeof region.en !== 'string') throw new Error('HUD 数据不合法：region');
  const map = o.map as Record<string, unknown> | undefined;
  if (!map) throw new Error('HUD 数据不合法：map');
  return {
    region: { zh: region.zh, en: region.en },
    map: { roads: numberRows(map.roads, 'map.roads'), water: numberRows(map.water, 'map.water') },
    pois: parsePois(o.pois ?? []),
  };
}

function kbd(doc: Document, key: string): HTMLElement {
  const el = doc.createElement('kbd');
  el.className = 'ba-kbd';
  el.textContent = key;
  return el;
}

export class CityHud {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private tip: HTMLElement | null = null;
  private tipText: HTMLElement | null = null;
  private card: HTMLDialogElement | null = null;
  private near: Poi | null = null;
  private zoom = 1;
  private readonly onKey = (event: KeyboardEvent): void => this.handleKey(event);
  /** 建筑信息卡显隐（来自 explorer 的 `city-pick` 事件）：打开时淡出小地图，避免压住卡片。 */
  private readonly onPick = (event: Event): void => {
    const open = Boolean((event as CustomEvent<{ open?: boolean }>).detail?.open);
    if (this.root) this.root.dataset['pickOpen'] = String(open);
  };

  constructor(private readonly data: HudData, private readonly doc: Document = document) {}

  mount(): void {
    const doc = this.doc;
    this.style = injectHudStyles(doc);
    const root = doc.createElement('div');
    root.id = 'ba-hud';

    const region = doc.createElement('div');
    region.id = 'ba-region';
    region.className = 'ba-glass';
    region.style.setProperty('--i', '0');
    const zh = doc.createElement('span');
    zh.className = 'zh';
    zh.textContent = this.data.region.zh;
    const en = doc.createElement('span');
    en.className = 'en';
    en.textContent = this.data.region.en;
    region.append(zh, en);

    const minimap = doc.createElement('div');
    minimap.id = 'ba-minimap';
    minimap.className = 'ba-glass';
    minimap.style.setProperty('--i', '1');
    minimap.setAttribute('role', 'img');
    minimap.setAttribute('aria-label', '小地图（朝向向上）');
    const canvas = doc.createElement('canvas');
    canvas.width = MINIMAP_SIZE * 2;
    canvas.height = MINIMAP_SIZE * 2;
    const north = doc.createElement('span');
    north.className = 'ba-north';
    north.textContent = '▲';
    minimap.append(canvas, north);

    const tip = doc.createElement('div');
    tip.id = 'ba-tip';
    tip.className = 'ba-glass';
    tip.hidden = true;
    tip.setAttribute('role', 'status');
    const tipText = doc.createElement('span');
    tip.append(kbd(doc, 'F'), tipText);

    const keys = doc.createElement('div');
    keys.id = 'ba-keys';
    keys.className = 'ba-glass';
    keys.style.setProperty('--i', '2');
    for (const [key, label] of [['F', '查看'], ['M', '地图缩放'], ['H', '隐藏界面']] as const) {
      const item = doc.createElement('span');
      item.append(kbd(doc, key), doc.createTextNode(` ${label}`));
      keys.append(item);
    }

    root.append(region, minimap, tip, keys);
    doc.body.append(root);
    doc.addEventListener('keydown', this.onKey);
    window.addEventListener('city-pick', this.onPick);
    this.root = root;
    this.canvas = canvas;
    this.tip = tip;
    this.tipText = tipText;
  }

  /** 每帧调用：玩家位置 + 相机朝向（yaw，约定见 render/camera.ts）。 */
  update(x: number, z: number, yaw: number): void {
    if (!this.root) return;
    const near = nearestPoi(this.data.pois, x, z);
    if (near !== this.near) {
      this.near = near;
      if (this.tip && this.tipText) {
        this.tip.hidden = !near;
        this.tipText.textContent = near ? `查看${near.name}` : '';
      }
    }
    const ctx = this.canvas?.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    const markers: MapMarker[] = this.data.pois.map(poi => ({
      x: poi.position[0], z: poi.position[2], color: KIND_COLOR[poi.kind] ?? '#eef6f7',
    }));
    drawMinimap(ctx, this.data.map, x, z, yaw, MINIMAP_SIZE, ZOOM_LEVELS[this.zoom]!, markers,
      { sea: '#0c2233', water: '#1d5f7a', road: 'rgba(238,246,247,.55)', you: '#5ef2d6' });
  }

  get nearest(): Poi | null { return this.near; }

  openCard(poi: Poi): void {
    const doc = this.doc;
    this.card?.remove();
    const card = doc.createElement('dialog');
    card.id = 'ba-card';
    card.setAttribute('aria-labelledby', 'ba-card-title');
    const eyebrow = doc.createElement('div');
    eyebrow.className = 'eyebrow';
    eyebrow.textContent = [KIND_LABEL[poi.kind] ?? poi.kind, poi.street].filter(Boolean).join(' · ');
    const title = doc.createElement('h2');
    title.id = 'ba-card-title';
    title.textContent = poi.name;
    card.append(eyebrow, title);
    if (poi.description) {
      const text = doc.createElement('p');
      text.textContent = poi.description;
      card.append(text);
    }
    if (poi.actions.length) {
      const list = doc.createElement('ul');
      for (const action of poi.actions) {
        const item = doc.createElement('li');
        item.append(kbd(doc, action.key), doc.createTextNode(action.label));
        list.append(item);
      }
      card.append(list);
    }
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.append(doc.createTextNode(' '), kbd(doc, 'Esc'));
    close.addEventListener('click', () => this.closeCard());
    card.append(close);
    card.addEventListener('close', () => { if (this.card === card) { card.remove(); this.card = null; } });
    doc.body.append(card);
    this.card = card;
    if (typeof card.showModal === 'function') card.showModal(); else card.setAttribute('open', '');
  }

  closeCard(): void {
    const card = this.card;
    if (!card) return;
    this.card = null;
    if (typeof card.close === 'function' && card.open) card.close();
    card.remove();
  }

  private handleKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (event.repeat) return;
    if (event.code === 'KeyH' && this.root) {
      this.root.dataset['hidden'] = this.root.dataset['hidden'] === 'true' ? 'false' : 'true';
    } else if (event.code === 'KeyM') {
      this.zoom = (this.zoom + 1) % ZOOM_LEVELS.length;
    } else if (event.code === 'KeyF' && this.near && !this.card) {
      this.openCard(this.near);
    }
  }

  dispose(): void {
    this.doc.removeEventListener('keydown', this.onKey);
    window.removeEventListener('city-pick', this.onPick);
    this.closeCard();
    this.root?.remove();
    this.root = null;
    this.style?.remove();
    this.style = null;
    this.canvas = null;
    this.tip = null;
    this.tipText = null;
    this.near = null;
  }
}
