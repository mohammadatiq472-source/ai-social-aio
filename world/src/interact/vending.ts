/**
 * 自动售货机（T-071）：用 T-070 的互动点框架做的第一个新互动点。
 *
 * 只做逻辑、数据和简单体块几何，不挂场景、不碰 DOM/物理：
 * - 福田出生点 300m 内 3 台，位置贴着三栋塔楼首层的临街面，0.9m 外、离道路中心 >20m；
 * - 购买结果进内存流水 `records`，由调用方把「买了一瓶水」字幕与记录面板接上；
 * - 模型是 4 个带顶点色的盒子合并成 1 个 drawCall，够看清「这是售货机」即可。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  INTERACT_PRIORITY, InteractRegistry,
  type InteractContext, type InteractPoint, type InteractPos,
} from './points';

export const VENDING_REACH = 1.8;
export const VENDING_PROMPT = '买水';
export const VENDING_LINE = '买了一瓶水';
export const VENDING_PRICE = 2;
export const VENDING_MAX_RECORDS = 20;

export interface VendingSite {
  id: string;
  /** 贴着哪栋塔（只用于命名与复核）。 */
  host: string;
  pos: [number, number, number];
  /** 机器正面朝向（local +Z → (sin yaw, cos yaw)）。 */
  yaw: number;
}

/**
 * 福田出生点附近 3 台。坐标由 futian.json 的三栋楼外轮廓向外偏 0.9m：
 * 拟合楼 `PAFC Mall`（globfp:2265:92252:0）、`卓越时代广场一期`（92589）、
 * `荣超国际商会中心`（91944）；三处都离车行道中心 >20m，不压人行道。
 */
export const FUTIAN_VENDING_SITES: readonly VendingSite[] = [
  { id: 'vending/pafc-mall', host: 'PAFC Mall', pos: [-372.8, 0.12, 409.7], yaw: 1.84 },
  { id: 'vending/excellence', host: '卓越时代广场一期', pos: [-199.59, 0.12, 346.01], yaw: 0.76 },
  { id: 'vending/rongchao', host: '荣超国际商会中心', pos: [-192.97, 0.12, 450.02], yaw: 2.17 },
];

export interface VendingRecord {
  machineId: string;
  item: string;
  price: number;
  at: number;
}

export interface VendingBuy extends VendingRecord {
  line: string;
}

export type VendingBought = (buy: VendingBuy) => void;

/** 购买结果进流水，并可回调给字幕/手机记录。纯内存，不碰 UI。 */
export class VendingSystem {
  readonly registry = new InteractRegistry();
  readonly records: VendingRecord[] = [];
  private readonly sites = new Map<string, VendingSite>();
  private onBought: VendingBought | undefined;

  constructor(sites: readonly VendingSite[] = FUTIAN_VENDING_SITES, onBought?: VendingBought) {
    this.onBought = onBought;
    for (const site of sites) {
      this.sites.set(site.id, site);
      this.registry.add({
        id: site.id,
        kind: 'vending',
        pos: [...site.pos],
        radius: VENDING_REACH,
        prompt: VENDING_PROMPT,
        priority: INTERACT_PRIORITY.other,
        onUse: (ctx) => this.buy(site.id, ctx),
      });
    }
  }

  get size(): number {
    return this.sites.size;
  }

  /** 玩家当前位置附近的售货机（优先级低于座/车/打招呼）。 */
  nearest(pos: InteractPos, maxDist = 4): InteractPoint | null {
    return this.registry.nearest(pos, maxDist);
  }

  /** 直接使用某个互动点；`onUse` 也走这里。距离超出触发半径返回 null。 */
  buy(id: string, ctx: InteractContext): VendingBuy | null {
    const site = this.sites.get(id);
    if (!site) return null;
    if (Math.hypot(site.pos[0] - ctx.pos[0], site.pos[2] - ctx.pos[2]) > VENDING_REACH) return null;
    const record: VendingRecord = { machineId: id, item: '瓶装水', price: VENDING_PRICE, at: ctx.now };
    this.records.unshift(record);
    if (this.records.length > VENDING_MAX_RECORDS) this.records.length = VENDING_MAX_RECORDS;
    const buy = { ...record, line: VENDING_LINE };
    this.onBought?.(buy);
    return buy;
  }

  setOnBought(callback: VendingBought | undefined): void {
    this.onBought = callback;
  }
}

export interface VendingVisual {
  group: THREE.Group;
  triangles: number;
  dispose(): void;
}

const BODY_COLOR = 0x315f9c;
const PANEL_COLOR = 0x15212a;
const WINDOW_COLOR = 0x9fd8d0;
const PLINTH_COLOR = 0x1e2a32;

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

/** 4 个盒子合并成 1 个 mesh：机身、底座、面板、饮料窗。 */
export function buildVendingVisual(sites: readonly VendingSite[] = FUTIAN_VENDING_SITES): VendingVisual {
  const parts: THREE.BufferGeometry[] = [];
  for (const site of sites) {
    const local = [
      coloredBox(0.9, 1.9, 0.7, 0, 0.95, 0, BODY_COLOR),
      coloredBox(0.98, 0.12, 0.78, 0, 0.06, 0, PLINTH_COLOR),
      coloredBox(0.72, 1.1, 0.03, 0, 1.0, 0.365, PANEL_COLOR),
      coloredBox(0.58, 0.45, 0.03, 0, 1.48, 0.38, WINDOW_COLOR),
    ];
    const matrix = new THREE.Matrix4().makeRotationY(site.yaw);
    matrix.setPosition(site.pos[0], site.pos[1], site.pos[2]);
    for (const part of local) {
      part.applyMatrix4(matrix);
      parts.push(part);
    }
  }
  const geometry = mergeGeometries(parts, false) ?? new THREE.BufferGeometry();
  for (const part of parts) part.dispose();
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.12 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'vending-machines';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  const group = new THREE.Group();
  group.name = 'vending';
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