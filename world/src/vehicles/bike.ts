/**
 * 可驾驶车辆（v1.5，2026-11-25）：电单车 + 出租车 + 厢式车共用一套街机操控。
 *
 * 文件边界：整个车辆域在 `world/src/vehicles/**`；主循环只留 `[VEHICLES-ADAPTER]` 接线。
 * v1 目标仍是**手感**：没有真悬挂，车体是 Rapier 动态刚体（锁旋转）+ cuboid，
 * 每固定步设水平速度；竖直交给重力与碰撞。
 *
 * 为什么三种车共用一个 manager：E 键只能有一个归属。分开三套监听会互相抢键
 * （谁先注册谁赢），所以"最近车辆 + 单一 E 捕获"是正确结构。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { PhysicsWorld } from '../physics/engine';

export interface RapierDynamicDesc {
  setTranslation(x: number, y: number, z: number): RapierDynamicDesc;
  lockRotations(): RapierDynamicDesc;
  setLinearDamping(value: number): RapierDynamicDesc;
}
export interface RapierCuboidDesc {
  setFriction(value: number): RapierCuboidDesc;
  setRestitution(value: number): RapierCuboidDesc;
}
export interface RapierLike {
  RigidBodyDesc: { dynamic(): RapierDynamicDesc };
  ColliderDesc: { cuboid(hx: number, hy: number, hz: number): RapierCuboidDesc };
}

export interface BikeCameraLike {
  setDistance(distance: number): void;
  readonly currentDistance: number;
  /** 骑乘时把镜头绕到车后方（`ThirdPersonCamera.setYaw`；与车辆 yaw 同一约定）。 */
  setYaw?(yaw: number): void;
}

export interface BikeContext {
  scene: THREE.Scene;
  physics: PhysicsWorld;
  rapier: RapierLike;
  camera: BikeCameraLike;
  heroPos(): [number, number, number];
  teleportHero(x: number, y: number, z: number): void;
  writeHero(x: number, y: number, z: number, anim: 'idle' | 'walk' | 'sit'): void;
  inputBlocked(): boolean;
  /** 玩家正站在座位范围内（E 应该优先坐下/起身，不抢车）。 */
  sitAvailable?(): boolean;
}

export type VehicleKind = 'ebike' | 'taxi' | 'van';

export interface VehicleState {
  riding: boolean;
  models: { ready: boolean; kinds: VehicleKind[] };
  kind: VehicleKind | null;
  nearbyKind: VehicleKind | null;
  speed: number;
  yaw: number;
  position: [number, number, number];
  vehicles: { kind: VehicleKind; position: [number, number, number] }[];
}

interface VehicleSpec {
  kind: VehicleKind;
  prompt: string;
  half: [number, number, number];
  seatHeight: number;
  cameraDistance: number;
  maxSpeed: number;
  reverseSpeed: number;
  accel: number;
  brake: number;
  coast: number;
  steerRate: number;
  enterRange: number;
  spawnOffset: [number, number];
  spawnYaw: number;
  build(): THREE.Group;
}

const SPECS: VehicleSpec[] = [
  {
    kind: 'ebike', prompt: '骑上电单车',
    half: [0.34, 0.55, 0.92], seatHeight: 1.05, cameraDistance: 7.5,
    maxSpeed: 6.8, reverseSpeed: 2.2, accel: 6.5, brake: 10, coast: 1.6, steerRate: 1.35,
    enterRange: 3.0, spawnOffset: [2.6, 1.2], spawnYaw: 0, build: buildEbike,
  },
  {
    kind: 'taxi', prompt: '坐进出租车',
    half: [0.9, 0.72, 2.25], seatHeight: 1.35, cameraDistance: 9,
    maxSpeed: 13, reverseSpeed: 3, accel: 7.5, brake: 14, coast: 1.2, steerRate: 0.85,
    enterRange: 4.5, spawnOffset: [7.5, 3.5], spawnYaw: Math.PI / 2, build: buildTaxi,
  },
  {
    kind: 'van', prompt: '坐进厢式车',
    half: [0.92, 0.95, 2.2], seatHeight: 1.6, cameraDistance: 9.5,
    maxSpeed: 10.5, reverseSpeed: 2.5, accel: 5.5, brake: 12, coast: 1.4, steerRate: 0.8,
    enterRange: 4.5, spawnOffset: [-5.5, 4.5], spawnYaw: -Math.PI / 2, build: buildVan,
  },
];

interface VehicleRuntime {
  spec: VehicleSpec;
  body: import('@dimforge/rapier3d-compat').RigidBody;
  mesh: THREE.Group;
  yaw: number;
  speed: number;
  steerVisual: number;
  /** 是否已换成 Blender GLB（GLB 原点在车底，需要把 y 从"刚体中心"下移 halfHeight）。 */
  usesGlb: boolean;
}

class VehicleManager {
  private readonly runtimes: VehicleRuntime[] = [];
  private active: VehicleRuntime | null = null;
  private nearby: VehicleRuntime | null = null;
  private previousCameraDistance = 6;
  private prompt: HTMLElement | null = null;
  private readonly releaseKey: () => void;
  private readonly materials: THREE.Material[] = [];
  /** Blender GLB 原型（按车型）；加载失败就用程序化占位，不影响上车。 */
  private readonly models = new Map<VehicleKind, THREE.Group>();
  private modelsReady = false;

  constructor(private readonly ctx: BikeContext) {
    this.releaseKey = bindKeys(this);
    void this.loadModels();
  }

  private async loadModels(): Promise<void> {
    try {
      const base = new URL('assets/vehicles/', document.baseURI);
      const response = await fetch(new URL('registry.json', base));
      if (!response.ok) return;
      const registry = await response.json() as { models?: Record<string, { file?: string }> };
      const loader = new GLTFLoader();
      await Promise.all(Object.entries(registry.models ?? {}).map(async ([kind, entry]) => {
        if (!entry.file) return;
        const gltf = await loader.loadAsync(new URL(entry.file, base).href);
        const root = gltf.scene;
        root.traverse(object => {
          const mesh = object as THREE.Mesh;
          if (!mesh.isMesh) return;
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          const material = mesh.material as THREE.MeshStandardMaterial;
          if (material && (material as THREE.MeshStandardMaterial).vertexColors !== undefined) {
            material.vertexColors = true;
            material.roughness = Math.min(0.7, material.roughness ?? 0.6);
            material.metalness = 0.25;
            material.needsUpdate = true;
          }
        });
        this.models.set(kind as VehicleKind, root);
      }));
      this.modelsReady = true;
      this.rebuildMeshes();
    } catch (error) {
      console.warn('[vehicles] GLB 加载失败，使用程序化占位模型：', error);
    }
  }

  private rebuildMeshes(): void {
    for (const runtime of this.runtimes) {
      const prototype = this.models.get(runtime.spec.kind);
      if (!prototype) continue;
      while (runtime.mesh.children.length) {
        const child = runtime.mesh.children[0]!;
        runtime.mesh.remove(child);
        child.traverse(object => {
          const mesh = object as THREE.Mesh;
          if (mesh.isMesh) mesh.geometry.dispose();
        });
      }
      runtime.mesh.add(prototype.clone(true));
      runtime.usesGlb = true;
    }
  }

  get riding(): boolean { return this.active !== null; }

  get state(): VehicleState {
    const active = this.active;
    const p = active?.body.translation();
    return {
      riding: Boolean(active),
      kind: active?.spec.kind ?? null,
      nearbyKind: this.nearby?.spec.kind ?? null,
      speed: active ? Math.round(active.speed * 10) / 10 : 0,
      yaw: active?.yaw ?? 0,
      position: active && p ? [p.x, p.y, p.z] : [0, 0, 0],
      models: { ready: this.modelsReady, kinds: [...this.models.keys()] },
      vehicles: this.runtimes.map(runtime => {
        const t = runtime.body.translation();
        return { kind: runtime.spec.kind, position: [t.x, t.y, t.z] as [number, number, number] };
      }),
    };
  }

  spawn(x: number, z: number): void {
    if (this.runtimes.length) return;
    const heroY = this.ctx.heroPos()[1];
    for (const spec of SPECS) {
      const px = x + spec.spawnOffset[0];
      const pz = z + spec.spawnOffset[1];
      const py = heroY + spec.half[1] + 0.05;
      const descriptor = this.ctx.rapier.RigidBodyDesc.dynamic()
        .setTranslation(px, py, pz)
        .lockRotations()
        .setLinearDamping(1.4) as unknown as import('@dimforge/rapier3d-compat').RigidBodyDesc;
      const body = this.ctx.physics.world.createRigidBody(descriptor);
      const collider = this.ctx.rapier.ColliderDesc.cuboid(spec.half[0], spec.half[1], spec.half[2])
        .setFriction(0.7)
        .setRestitution(0.1) as unknown as import('@dimforge/rapier3d-compat').ColliderDesc;
      this.ctx.physics.world.createCollider(collider, body);
      const mesh = spec.build();
      mesh.name = `city-${spec.kind}`;
      mesh.position.set(px, py, pz);
      mesh.rotation.set(0, spec.spawnYaw, 0);
      mesh.traverse(object => {
        const asMesh = object as THREE.Mesh;
        if (asMesh.isMesh && asMesh.material) {
          const list = Array.isArray(asMesh.material) ? asMesh.material : [asMesh.material];
          for (const material of list) this.materials.push(material);
        }
      });
      this.ctx.scene.add(mesh);
      this.runtimes.push({ spec, body, mesh, yaw: spec.spawnYaw, speed: 0, steerVisual: 0, usesGlb: false });
    }
  }

  fixedStep(dt: number, input: { throttle: number; brake: boolean; steer: number; boost: boolean; blocked: boolean }): void {
    for (const runtime of this.runtimes) {
      const body = runtime.body;
      if (runtime === this.active) {
        if (!input.blocked) {
          const spec = runtime.spec;
          const boost = input.boost ? 1.3 : 1;
          const target = input.throttle > 0 ? spec.maxSpeed * boost
            : input.throttle < 0 ? -spec.reverseSpeed : 0;
          const rate = input.throttle === 0 ? spec.coast : (input.brake ? spec.brake : spec.accel);
          runtime.speed += Math.max(-rate * dt, Math.min(rate * dt, target - runtime.speed));
          if (input.brake && runtime.speed > 0) runtime.speed = Math.max(0, runtime.speed - spec.brake * dt);
          const agility = spec.steerRate * (0.3 + Math.min(1, Math.abs(runtime.speed) / 5) * 0.45);
          // forward = (-sin yaw, -cos yaw)：yaw 增大是左转，而 steer 是 right − left（D = +1），
          // 所以往右打方向必须**减** yaw。倒车时转向感反向（真车同）。
          const turn = input.steer * (runtime.speed < -0.1 ? -1 : 1);
          runtime.yaw -= turn * agility * dt;
          runtime.steerVisual = turn;
        } else {
          runtime.speed *= Math.max(0, 1 - 3 * dt);
        }
        const current = body.linvel();
        const fx = -Math.sin(runtime.yaw), fz = -Math.cos(runtime.yaw);
        body.setLinvel({ x: fx * runtime.speed, y: current.y, z: fz * runtime.speed }, true);
        const t = body.translation();
        const seatY = t.y + runtime.spec.seatHeight - runtime.spec.half[1] + 0.55;
        // 只写"世界里的角色"（化身/镜头跟随它），**不**把玩家胶囊传送进车体：
        // 座位点在碰撞盒内部（van 重叠 0.25m），运动学胶囊每步与动态车体做穿透修正，
        // 会把车钉在原地——表现为"按 W 不动"。胶囊留在上车处，exit() 再传送到车旁。
        this.ctx.writeHero(t.x, seatY, t.z, 'sit');
      } else {
        // 停着的车不要被"上一次速度"推着走：水平速度清零。
        const current = body.linvel();
        body.setLinvel({ x: 0, y: current.y, z: 0 }, true);
      }
    }
  }

  sync(dt: number): void {
    for (const runtime of this.runtimes) {
      const t = runtime.body.translation();
      const lean = runtime === this.active ? -runtime.steerVisual * Math.min(1, Math.abs(runtime.speed) / 8) * 0.05 : 0;
      // GLB 原点在车底；刚体中心在半高处，所以往下移 halfHeight。
      runtime.mesh.position.set(t.x, t.y - (runtime.usesGlb ? runtime.spec.half[1] : 0), t.z);
      runtime.mesh.rotation.set(0, runtime.yaw, lean);
      // 镜头必须跟在车后：否则从车正面上的车，W 会朝镜头开、看起来像"停着不动"。
      if (runtime === this.active) this.ctx.camera.setYaw?.(runtime.yaw);
      runtime.steerVisual *= Math.max(0, 1 - 6 * dt);
    }
    if (!this.active) {
      const hero = this.ctx.heroPos();
      let best: VehicleRuntime | null = null;
      let bestDistance = Infinity;
      for (const runtime of this.runtimes) {
        const t = runtime.body.translation();
        const distance = Math.hypot(hero[0] - t.x, hero[2] - t.z);
        if (distance <= runtime.spec.enterRange && distance < bestDistance) {
          best = runtime;
          bestDistance = distance;
        }
      }
      if (best !== this.nearby) {
        this.nearby = best;
        this.setPrompt(best);
      }
    } else {
      this.nearby = null;
      this.setPrompt(null);
    }
  }

  enter(kind?: VehicleKind): void {
    if (this.active) return;
    const target = kind ? this.runtimes.find(runtime => runtime.spec.kind === kind) ?? null : this.nearby;
    if (!target) return;
    this.active = target;
    this.nearby = null;
    this.setPrompt(null);
    this.previousCameraDistance = this.ctx.camera.currentDistance;
    this.ctx.camera.setDistance(target.spec.cameraDistance);
  }

  exit(): void {
    if (!this.active) return;
    const runtime = this.active;
    const t = runtime.body.translation();
    const side = Math.cos(runtime.yaw) * 1.2;
    const forward = -Math.sin(runtime.yaw) * 1.2;
    this.ctx.teleportHero(t.x + side, t.y + runtime.spec.half[1], t.z + forward);
    runtime.speed = 0;
    this.active = null;
    this.ctx.camera.setDistance(this.previousCameraDistance);
  }

  handleKey(event: KeyboardEvent): boolean {
    if (event.code !== 'KeyE' || this.ctx.inputBlocked()) return false;
    // 座位优先：演示房间/城市里只要 E 的语义是"坐下/起身"，车辆就不抢。
    if (this.ctx.sitAvailable?.()) return false;
    if (this.active) { this.exit(); return true; }
    if (this.nearby) { this.enter(); return true; }
    return false;
  }

  dispose(): void {
    this.releaseKey();
    this.prompt?.remove();
    this.prompt = null;
    for (const runtime of this.runtimes) {
      this.ctx.physics.world.removeRigidBody(runtime.body);
      runtime.mesh.removeFromParent();
      runtime.mesh.traverse(object => {
        const mesh = object as THREE.Mesh;
        if (mesh.isMesh) mesh.geometry.dispose();
      });
    }
    for (const material of new Set(this.materials)) material.dispose();
    this.runtimes.length = 0;
    this.active = null;
  }

  private setPrompt(runtime: VehicleRuntime | null): void {
    if (!runtime) {
      if (this.prompt) this.prompt.dataset['on'] = 'false';
      return;
    }
    if (!this.prompt) this.prompt = createVehiclePrompt();
    const text = this.prompt.querySelector('span');
    if (text) text.textContent = runtime.spec.prompt;
    this.prompt.dataset['on'] = 'true';
  }
}

/* ───────────────────────────── 模型（程序化占位，可换 GLB） ───────────────────────────── */

function buildEbike(): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.MeshStandardMaterial({ color: 0xf2f4f2, roughness: 0.55, metalness: 0.15 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x22262a, roughness: 0.7, metalness: 0.2 });
  const teal = new THREE.MeshStandardMaterial({ color: 0x2f9e8f, roughness: 0.5, metalness: 0.1 });
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff1c0 });
  addWheel(group, dark, teal, 0, -0.25, -0.68, 0.3);
  addWheel(group, dark, teal, 0, -0.25, 0.68, 0.3);
  addBox(group, 0.28, 0.34, 0.56, 0, -0.3, 0.06, dark);
  addBox(group, 0.3, 0.12, 0.72, 0, -0.14, 0.02, teal);
  addBox(group, 0.24, 0.1, 0.42, 0, 0.18, 0.34, dark);
  addBox(group, 0.07, 0.32, 0.07, 0, 0.0, 0.34, dark);
  addBox(group, 0.08, 0.5, 0.08, 0, 0.02, -0.66, dark);
  addBox(group, 0.5, 0.06, 0.08, 0, 0.36, -0.62, dark);
  addBox(group, 0.34, 0.22, 0.26, 0, 0.24, -0.72, body);
  addBox(group, 0.16, 0.12, 0.06, 0, 0.08, -0.76, lamp);
  addBox(group, 0.14, 0.04, 0.36, 0, 0.02, -0.72, body);
  addBox(group, 0.14, 0.04, 0.36, 0, 0.02, 0.72, body);
  return group;
}

function buildTaxi(): THREE.Group {
  const group = new THREE.Group();
  const blue = new THREE.MeshStandardMaterial({ color: 0x2f6aa8, roughness: 0.45, metalness: 0.25 });
  const white = new THREE.MeshStandardMaterial({ color: 0xe9eef2, roughness: 0.5, metalness: 0.1 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x14212b, roughness: 0.15, metalness: 0.6 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b1e21, roughness: 0.8 });
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff3cf });
  const tail = new THREE.MeshBasicMaterial({ color: 0xff4a3d });
  const sign = new THREE.MeshBasicMaterial({ color: 0xffd36b });
  addBox(group, 1.8, 0.62, 4.5, 0, -0.36, 0, blue);
  addBox(group, 1.72, 0.5, 2.9, 0, 0.16, 0.1, white);
  addBox(group, 1.64, 0.5, 2.4, 0, 0.22, 0.1, glass);
  addBox(group, 1.5, 0.38, 0.9, 0, 0.52, 0.25, white);
  for (const x of [-0.82, 0.82]) for (const z of [-1.45, 1.45]) addWheel(group, dark, dark, x, -0.46, z, 0.34);
  addBox(group, 1.86, 0.12, 0.3, 0, -0.5, -2.2, dark);
  addBox(group, 1.86, 0.12, 0.3, 0, -0.5, 2.2, dark);
  addBox(group, 0.34, 0.14, 0.08, -0.6, -0.2, -2.28, lamp);
  addBox(group, 0.34, 0.14, 0.08, 0.6, -0.2, -2.28, lamp);
  addBox(group, 0.3, 0.12, 0.08, -0.66, -0.18, 2.28, tail);
  addBox(group, 0.3, 0.12, 0.08, 0.66, -0.18, 2.28, tail);
  addBox(group, 0.7, 0.18, 0.3, 0, 0.78, 0.2, sign);
  return group;
}

function buildVan(): THREE.Group {
  const group = new THREE.Group();
  const white = new THREE.MeshStandardMaterial({ color: 0xe8e9e6, roughness: 0.65, metalness: 0.05 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b1e21, roughness: 0.8 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x1a2730, roughness: 0.2, metalness: 0.5 });
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff3cf });
  const tail = new THREE.MeshBasicMaterial({ color: 0xff4a3d });
  addBox(group, 1.84, 1.5, 4.3, 0, 0.05, 0, white);
  addBox(group, 1.7, 0.5, 0.9, 0, 0.35, -2.0, glass);
  addBox(group, 1.6, 0.55, 0.1, 0, 0.35, -2.2, white);
  for (const x of [-0.84, 0.84]) for (const z of [-1.45, 1.45]) addWheel(group, dark, dark, x, -0.62, z, 0.36);
  addBox(group, 1.9, 0.16, 0.3, 0, -0.62, -2.1, dark);
  addBox(group, 0.34, 0.16, 0.08, -0.62, -0.4, -2.18, lamp);
  addBox(group, 0.34, 0.16, 0.08, 0.62, -0.4, -2.18, lamp);
  addBox(group, 0.3, 0.14, 0.08, -0.7, -0.3, 2.16, tail);
  addBox(group, 0.3, 0.14, 0.08, 0.7, -0.3, 2.16, tail);
  return group;
}

function addBox(group: THREE.Group, w: number, h: number, d: number, x: number, y: number, z: number, material: THREE.Material): void {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
}

function addWheel(group: THREE.Group, tireMaterial: THREE.Material, hubMaterial: THREE.Material,
  x: number, y: number, z: number, radius: number): void {
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.1, 16), tireMaterial);
  tire.rotation.z = Math.PI / 2;
  tire.position.set(x, y, z);
  tire.castShadow = true;
  group.add(tire);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.4, radius * 0.4, 0.12, 10), hubMaterial);
  hub.rotation.z = Math.PI / 2;
  hub.position.copy(tire.position);
  group.add(hub);
}

function createVehiclePrompt(): HTMLElement {
  const doc = document;
  let style = doc.getElementById('aio-vehicle-style') as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = 'aio-vehicle-style';
    style.textContent = `
#aio-vehicle-prompt { position: fixed; left: 50%; bottom: 96px; transform: translateX(-50%) translateY(8px);
  z-index: 26; padding: 8px 14px; border-radius: 999px; background: rgba(8,19,29,.78); color: #eef6f7;
  border: 1px solid rgba(255,255,255,.2); backdrop-filter: blur(8px); font: 13px/1.4 system-ui, sans-serif;
  pointer-events: none; opacity: 0; transition: opacity .2s ease, transform .2s ease; }
#aio-vehicle-prompt[data-on='true'] { opacity: 1; transform: translateX(-50%) translateY(0); }
#aio-vehicle-prompt kbd { display: inline-grid; place-items: center; min-width: 22px; height: 22px; margin-right: 8px;
  border-radius: 4px; border: 1px solid rgba(255,255,255,.35); background: rgba(255,255,255,.1); font-weight: 700; }
    `;
    doc.head.append(style);
  }
  const element = doc.createElement('div');
  element.id = 'aio-vehicle-prompt';
  element.dataset['on'] = 'false';
  const key = doc.createElement('kbd');
  key.textContent = 'E';
  const text = doc.createElement('span');
  text.textContent = '上车';
  element.append(key, text);
  doc.body.append(element);
  return element;
}

function bindKeys(manager: VehicleManager): () => void {
  // 单位测试（node，无 window）里不绑全局键；管理器本身仍然可驱动。
  if (typeof window === 'undefined') return () => {};
  const onKeyDown = (event: KeyboardEvent): void => {
    if (manager.handleKey(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  window.addEventListener('keydown', onKeyDown, true);
  return () => window.removeEventListener('keydown', onKeyDown, true);
}

export interface BikeHandle {
  readonly riding: boolean;
  readonly state: VehicleState;
  spawn(x: number, z: number): void;
  fixedStep(dt: number, input: { throttle: number; brake: boolean; steer: number; boost: boolean; blocked: boolean }): void;
  sync(dt: number): void;
  enter(kind?: VehicleKind): void;
  exit(): void;
  dispose(): void;
}

/** 适配层入口：main.ts 只调这一个函数（`[VEHICLES-ADAPTER]`）。 */
export function mountBike(ctx: BikeContext): BikeHandle {
  const manager = new VehicleManager(ctx);
  if (typeof window !== 'undefined') {
    (window as unknown as { __bikeDebug?: unknown }).__bikeDebug = {
      read: () => manager.state,
      enter: (kind?: VehicleKind) => manager.enter(kind),
      exit: () => manager.exit(),
      spawn: (x: number, z: number) => manager.spawn(x, z),
    };
    (window as unknown as { __vehiclesDebug?: unknown }).__vehiclesDebug = {
      read: () => manager.state,
    };
  }
  return manager;
}