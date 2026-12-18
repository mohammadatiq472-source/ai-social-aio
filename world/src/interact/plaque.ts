/**
 * 地标介绍牌（T-072）：走近平凡的“牌子”，按 E 把文案交给现有信息卡显示。
 *
 * 只做数据解析、点位注册和回传；不创建 DOM，也不改 explorer 的 #city-pick。
 * 显示卡片的接口申请见任务文件：Lead 把 show 回调接到现有信息卡上即可。
 */
import {
  INTERACT_PRIORITY, InteractRegistry,
  type InteractContext, type InteractPoint, type InteractPos,
} from './points';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const PLAQUE_REACH = 3;
export const PLAQUE_PROMPT = '看介绍';

export interface Plaque {
  id: string;
  /** 对应的真实建筑 id（plaque.test 用它核对 30m 内）。 */
  landmarkId: string;
  title: string;
  pos: [number, number, number];
  /** 牌子正面朝向（local +Z → (sin yaw, cos yaw)）。 */
  yaw: number;
  /** 2–3 句本地人说明；不写拿不准的年份/高度。 */
  text: string;
}

export interface PlaquePayload {
  version: number;
  scene: string;
  plaques: Plaque[];
}

export type ShowPlaque = (plaque: Plaque) => void;

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`plaque ${what} 非法`);
  return value;
}

/** 解析 plaques/<scene>.json；坏数据整份拒绝，不让一块坏牌子拖垮其余。 */
export function parsePlaques(raw: unknown): Plaque[] {
  if (typeof raw !== 'object' || raw === null) throw new Error('plaque payload 不是对象');
  const payload = raw as Partial<PlaquePayload>;
  if (payload.version !== 1) throw new Error(`plaque version 不是 1：${String(payload.version)}`);
  if (!Array.isArray(payload.plaques)) throw new Error('plaque plaques 不是数组');
  const ids = new Set<string>();
  return payload.plaques.map((item, index) => {
    if (typeof item !== 'object' || item === null) throw new Error(`plaque #${index} 不是对象`);
    const source = item as Partial<Plaque>;
    if (!Array.isArray(source.pos) || source.pos.length !== 3
      || source.pos.some(value => !Number.isFinite(value))) {
      throw new Error(`plaque #${index} pos 非法`);
    }
    if (!Number.isFinite(source.yaw)) throw new Error(`plaque #${index} yaw 非法`);
    const id = requireString(source.id, 'id');
    if (ids.has(id)) throw new Error(`plaque id 重复：${id}`);
    ids.add(id);
    return {
      id,
      landmarkId: requireString(source.landmarkId, 'landmarkId'),
      title: requireString(source.title, 'title'),
      pos: [source.pos[0]!, source.pos[1]!, source.pos[2]!],
      yaw: source.yaw!,
      text: requireString(source.text, 'text'),
    };
  });
}

/** 互动点注册表 + 显示回调；按 E 只把 plaque 交给回调，卡片的 DOM 由调用方决定。 */
export class PlaqueSystem {
  readonly registry = new InteractRegistry();
  private show: ShowPlaque | undefined;

  constructor(plaques: readonly Plaque[], show?: ShowPlaque) {
    this.show = show;
    for (const plaque of plaques) {
      this.registry.add({
        id: plaque.id,
        kind: 'plaque',
        pos: [...plaque.pos],
        radius: PLAQUE_REACH,
        prompt: PLAQUE_PROMPT,
        priority: INTERACT_PRIORITY.other,
        onUse: (ctx) => this.use(plaque, ctx),
      });
    }
  }

  get size(): number {
    return this.registry.size;
  }

  setShow(show: ShowPlaque | undefined): void {
    this.show = show;
  }

  nearest(pos: InteractPos, maxDist = 4): InteractPoint | null {
    return this.registry.nearest(pos, maxDist);
  }

  use(plaque: Plaque, _ctx: InteractContext): void {
    this.show?.(plaque);
  }
}

export interface PlaqueVisual {
  group: THREE.Group;
  triangles: number;
  dispose(): void;
}

function coloredBox(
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

/** 10 块牌子合并成 1 个 drawCall；板面不写文字，文案由信息卡负责。 */
export function buildPlaqueVisual(plaques: readonly Plaque[]): PlaqueVisual {
  const parts: THREE.BufferGeometry[] = [];
  for (const plaque of plaques) {
    const local = [
      coloredBox(0.1, 1.0, 0.1, 0, 0.5, 0, 0x3f4146),
      coloredBox(1.1, 0.72, 0.07, 0, 1.36, 0, 0xd8d2c4),
    ];
    const matrix = new THREE.Matrix4().makeRotationY(plaque.yaw);
    matrix.setPosition(plaque.pos[0], plaque.pos[1], plaque.pos[2]);
    for (const part of local) {
      part.applyMatrix4(matrix);
      parts.push(part);
    }
  }
  const geometry = mergeGeometries(parts, false) ?? new THREE.BufferGeometry();
  for (const part of parts) part.dispose();
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.05 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'plaque-boards';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  const group = new THREE.Group();
  group.name = 'plaques';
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