/**
 * 隐藏收集品（T-074）：福田街角的 10 张「深圳小知识」卡。
 *
 * 卡片靠近时用自发光材质轻微发亮（无新 shader）；按 E 收进手机收集册。
 * 进度存 localStorage（键 aio-collect-v1），刷新后已收集的卡片不再出现。
 * 本文件只做数据/进度/体块；手机收集册与 main 接线写接口申请。
 */
import {
  INTERACT_PRIORITY, InteractRegistry,
  type InteractContext, type InteractPoint, type InteractPos,
} from './points';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const COLLECT_REACH = 2.2;
export const COLLECT_PROMPT = '收集';
export const COLLECT_STORAGE_KEY = 'aio-collect-v1';

export interface CollectCard {
  id: string;
  title: string;
  pos: [number, number, number];
  text: string;
}

export interface CollectPayload {
  version: number;
  scene: string;
  cards: CollectCard[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`collect ${what} 非法`);
  return value;
}

export function parseCards(raw: unknown): CollectCard[] {
  if (typeof raw !== 'object' || raw === null) throw new Error('collect payload 不是对象');
  const payload = raw as Partial<CollectPayload>;
  if (payload.version !== 1) throw new Error(`collect version 不是 1：${String(payload.version)}`);
  if (!Array.isArray(payload.cards)) throw new Error('collect cards 不是数组');
  const ids = new Set<string>();
  return payload.cards.map((item, index) => {
    if (typeof item !== 'object' || item === null) throw new Error(`collect #${index} 不是对象`);
    const source = item as Partial<CollectCard>;
    if (!Array.isArray(source.pos) || source.pos.length !== 3
      || source.pos.some(value => !Number.isFinite(value))) {
      throw new Error(`collect #${index} pos 非法`);
    }
    const id = requireString(source.id, 'id');
    if (ids.has(id)) throw new Error(`collect id 重复：${id}`);
    ids.add(id);
    return {
      id,
      title: requireString(source.title, 'title'),
      pos: [source.pos[0]!, source.pos[1]!, source.pos[2]!],
      text: requireString(source.text, 'text'),
    };
  });
}

/** 已收集 id（坏 JSON / 未来版本当空进度，不阻塞开局）。 */
export function loadCollected(storage: StorageLike | undefined): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = JSON.parse(storage.getItem(COLLECT_STORAGE_KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((id): id is string => typeof id === 'string'));
  } catch {
    return new Set();
  }
}

export function saveCollected(storage: StorageLike | undefined, ids: ReadonlySet<string>): void {
  storage?.setItem(COLLECT_STORAGE_KEY, JSON.stringify([...ids].sort()));
}

export interface CollectResult {
  card: CollectCard;
  count: number;
  total: number;
}

export type OnCollected = (result: CollectResult) => void;

export class CollectSystem {
  readonly registry = new InteractRegistry();
  readonly cards: readonly CollectCard[];
  private readonly collected: Set<string>;
  private readonly storage: StorageLike | undefined;
  private onCollected: OnCollected | undefined;

  constructor(cards: readonly CollectCard[], storage?: StorageLike, onCollected?: OnCollected) {
    this.cards = cards;
    this.storage = storage;
    this.onCollected = onCollected;
    this.collected = loadCollected(storage);
    for (const card of cards) {
      if (this.collected.has(card.id)) continue;
      this.registry.add({
        id: card.id,
        kind: 'collect',
        pos: [...card.pos],
        radius: COLLECT_REACH,
        prompt: COLLECT_PROMPT,
        priority: INTERACT_PRIORITY.other,
        onUse: (ctx) => this.collect(card.id, ctx),
      });
    }
  }

  get count(): number {
    return this.collected.size;
  }

  get total(): number {
    return this.cards.length;
  }

  has(id: string): boolean {
    return this.collected.has(id);
  }

  setOnCollected(callback: OnCollected | undefined): void {
    this.onCollected = callback;
  }

  nearest(pos: InteractPos, maxDist = 3): InteractPoint | null {
    return this.registry.nearest(pos, maxDist);
  }

  collect(id: string, ctx: InteractContext): CollectResult | null {
    const card = this.cards.find(item => item.id === id);
    if (!card || this.collected.has(id)) return null;
    if (Math.hypot(card.pos[0] - ctx.pos[0], card.pos[2] - ctx.pos[2]) > COLLECT_REACH) return null;
    this.collected.add(id);
    this.registry.remove(id);
    saveCollected(this.storage, this.collected);
    const result = { card, count: this.collected.size, total: this.cards.length };
    this.onCollected?.(result);
    return result;
  }

  /** 当前仍可收集的卡片（画发光体时用；收完就重建成空组）。 */
  remaining(): CollectCard[] {
    return this.cards.filter(card => !this.collected.has(card.id));
  }
}

export interface CollectVisual {
  group: THREE.Group;
  triangles: number;
  dispose(): void;
}

function glowingBox(
  width: number, height: number, depth: number,
  x: number, y: number, z: number,
  color: number,
): THREE.BufferGeometry {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const tint = new THREE.Color(color);
  const count = geometry.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = tint.r;
    colors[i * 3 + 1] = tint.g;
    colors[i * 3 + 2] = tint.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.translate(x, y, z);
  return geometry;
}

/** 卡片 + 小底座合并成 1 drawCall；发光用材质 emissive，不加 shader。 */
export function buildCollectVisual(cards: readonly CollectCard[]): CollectVisual {
  const parts: THREE.BufferGeometry[] = [];
  for (const card of cards) {
    parts.push(
      glowingBox(0.52, 0.08, 0.34, card.pos[0], card.pos[1] + 0.2, card.pos[2], 0xf0d28c),
      glowingBox(0.16, 0.16, 0.16, card.pos[0], card.pos[1] + 0.08, card.pos[2], 0x6f6653),
    );
  }
  const geometry = mergeGeometries(parts, false) ?? new THREE.BufferGeometry();
  for (const part of parts) part.dispose();
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.5,
    metalness: 0.05,
    emissive: 0xffd9a0,
    emissiveIntensity: 0.55,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'collect-cards';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  const group = new THREE.Group();
  group.name = 'collectibles';
  group.add(mesh);
  return {
    group,
    triangles: geometry.index ? geometry.index.count / 3 : 0,
    dispose() {
      group.clear();
      geometry.dispose();
      material.dispose();
    },
  };
}