/**
 * Agent 化身的渲染接线（M5 的 avatar.ts + M2 的染色变体 → 场景里的 6 个角色）。
 *
 * 为什么单独一个文件而不是塞进 main.ts：
 * main.ts 已经负责"渲染器 + 相机 + Clock + 物理"的装配，再加 6 个角色的
 * 加载/克隆/染色/动画驱动/HUD 会让它变成什么都干的上帝对象。
 * 这里只做一件事：**把 AgentSystem 的实体表映射成场景里的可见角色**。
 *
 * 关键设计：**数据源只有一个**——`World` 的实体表。
 * AgentSystem 每 tick 把物理算出的 transform 写回 `world.updateActor()`，
 * 这里每帧从 `world.getActor()` 读，所以渲染**永远不会**和物理各跑各的。
 * 反过来（渲染自己维护位置）是这类项目最典型的漂移 bug。
 */

import * as THREE from 'three';
import type { EntityId } from '../core/types';
import type { World } from '../core/world';
import { AvatarAnimator, type MotionInput } from './avatar';
import { Hud } from './hud';
import { AssetLoader, instantiateAvatar, type LoadedAvatar } from '../assets/loader';
import { WHALEGIRL, XIAOXI } from '../assets/registry';
import type { LoadedVrmAvatar } from '../assets/vrm-loader';
import { CAPSULE_CENTER_HEIGHT } from '../interact/player';
import { ANIM_CLIP_ALIAS } from '../assets/registry';

const HUD_LABEL_HEIGHT = 1.85;
const VRM_IDLE_INPUT: MotionInput = { speed: 0, grounded: true, verticalSpeed: 0 };

/**
 * 把"胶囊中心"换算成"脚底"的世界 y。
 *
 * **为什么渲染层必须做这个换算**：
 * `ActorState.transform.p` 是**胶囊中心**的位置（Rapier 刚体的 translation 就是几何中心），
 * 而 avatar 模型的脚底在局部坐标 y=0。
 * 如果直接把 `root.position` 设成 `p`，模型会**悬空 0.85m**——
 * 表现为"角色浮在半空中，脚在网格线上方半个人高"。
 *
 * 这个 bug 很隐蔽：物理是对的（胶囊确实站在地上），
 * 只是渲染层把"中心"当成了"脚底"。integration-agent 用截图发现了它。
 *
 * 常量从 `interact/player.ts` 复用（那里由 `DEFAULT_CHARACTER` 算出 0.85），
 * 避免两处各写一份、以后改胶囊尺寸时只改一处漏另一处。
 */
export function feetYFromCenter(centerY: number): number {
  return centerY - CAPSULE_CENTER_HEIGHT;
}

export interface AgentAvatarOptions {
  scene: THREE.Scene;
  world: World;
  /** HUD 挂载的容器（通常是 canvas 父元素）。 */
  hudContainer: HTMLElement;
  /** 是否开阴影（移动端关）。 */
  shadows: boolean;
  /** 要渲染的 Agent id 与 tint。 */
  agents: ReadonlyArray<{ id: EntityId; name: string; tint: string }>;
  /** 加载进度回调（0..1）。 */
  onProgress?: (loaded: number, total: number) => void;
}

interface AgentView {
  id: EntityId;
  name: string;
  tint: string;
  root: THREE.Group;
  vrm?: LoadedVrmAvatar;
  hudAnchor?: THREE.Object3D;
  animator: AvatarAnimator;
  mixer: THREE.AnimationMixer;
  /** 上一帧位置，用于算水平速度（状态机需要）。 */
  lastPos: THREE.Vector3;
  /** 上一帧是否在地面。 */
  lastGrounded: boolean;
  /**
   * 上一次已经显示过的气泡文本（2026-12-02）。
   *
   * 为什么需要它：`world.say()` 把气泡写进 `ActorState.bubble`，而 `update()` 每帧都会跑——
   * 如果每帧都调 `hud.showBubble()`，气泡会被反复销毁重建，看起来像在闪。
   * 记下"这一句已经显示过了"，只在文本变化时推一次。
   *
   * 为什么用文本而不是 `until` 当键：同一句话说两遍（`until` 不同、文本相同）
   * 在观感上就是"又说了一遍"，应该重新弹；但**同一句还没过期**的每帧重复调用必须被吞掉。
   * 所以键是 `文本 + until`：`until` 变了说明是新的那次 say。
   */
  lastBubbleKey: string;
}

/**
 * 管理 6 个 Agent 的可见化身。
 *
 * 生命周期：`create()` 异步加载资产 → 克隆 6 份 → `update()` 每帧驱动。
 */
export class AgentAvatars {
  private readonly scene: THREE.Scene;
  private readonly world: World;
  private readonly hud: Hud;
  private readonly shadows: boolean;
  private readonly views: AgentView[] = [];
  private readonly spawning = new Set<EntityId>();
  private readonly loader: AssetLoader;
  private loaded: LoadedAvatar | null = null;
  private disposed = false;
  private xiaoxiClaimed = false;
  private readonly query = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);

  private constructor(opts: AgentAvatarOptions) {
    this.scene = opts.scene;
    this.world = opts.world;
    this.shadows = opts.shadows;
    this.hud = new Hud({ container: opts.hudContainer, labelHeight: HUD_LABEL_HEIGHT });
    this.loader = new AssetLoader({ onProgress: opts.onProgress });
    this.specs = opts.agents;
  }

  private readonly specs: ReadonlyArray<{ id: EntityId; name: string; tint: string }>;

  /** 加载资产并实例化所有 Agent。失败时不抛（降级为"没有化身"，世界照常跑）。 */
  static async create(opts: AgentAvatarOptions, renderer?: THREE.WebGLRenderer): Promise<AgentAvatars | null> {
    const self = new AgentAvatars(opts);
    try {
      self.loaded = await self.loader.loadAvatar(WHALEGIRL, renderer);
    } catch (err) {
      // 资产挂了不该让 3D 世界白屏（spec §6 M2：缺资产要显示可读错误，不白屏）
      console.error('[avatars] 角色资产加载失败，以降级模式继续（无化身）', err);
      self.hud.dispose();
      return null;
    }

    for (const spec of self.specs) {
      await self.spawnView(spec);
    }
    return self;
  }

  /**
   * 运行时新增一个化身（2026-12-01 新增，供 Agent 网关用）。
   *
   * 为什么需要它：`create()` 的 `agents[]` 是**启动时定格**的列表，
   * 而远程 Agent（AIO 的 `world_enter`）是**世界跑起来之后**才进场的——
   * 它进场时 `world.getActor(id)` 已经有实体，但场景里没有对应角色，
   * 于是"Agent 说它能动了，画面上却什么都没有"。这里复用 `spawnView`
   * 走**完全相同**的一条构造路径（克隆/骨骼/mixer/名字标签/阴影规则），
   * 不另写一份，避免"启动进来的 Agent 和后来进来的 Agent 长得不一样"。
   *
   * 幂等：同一个 id 重复调用只保留第一个（`AgentSystem.join` 本身也拒绝复用 id，
   * 这里是第二道闸，防止桥接重连时把同一个 Agent 克隆两份）。
   */
  async add(spec: { id: EntityId; name: string; tint?: string }): Promise<boolean> {
    if (this.disposed) return false;
    if (this.views.some((v) => v.id === spec.id)) return false;
    if (this.spawning.has(spec.id)) return false;
    if (!this.loaded) return false;
    await this.spawnView({ id: spec.id, name: spec.name, tint: spec.tint ?? 'tint-0' });
    return true;
  }

  private async spawnView(spec: { id: EntityId; name: string; tint: string }): Promise<void> {
    if (this.spawning.has(spec.id)) return;
    this.spawning.add(spec.id);
    try {
      await this.createView(spec);
    } finally {
      this.spawning.delete(spec.id);
    }
  }

  private async createView(spec: { id: EntityId; name: string; tint: string }): Promise<void> {
    if (!this.loaded) return;

    // Independent preview uses the first local demo actor. With a bridge, wait for the real 小汐.
    const useVrm = import.meta.env.DEV && this.query.get('agentAvatar') === XIAOXI.key && !this.xiaoxiClaimed
      && (spec.name === (this.query.get('agentAvatarName') || '小汐') || (!this.query.has('bridge') && spec === this.specs[0]));
    let vrm: LoadedVrmAvatar | undefined;
    if (useVrm) {
      this.xiaoxiClaimed = true;
      try {
        const { loadVrmAvatar } = await import('../assets/vrm-loader');
        const base = import.meta.env.BASE_URL;
        const animations = Object.fromEntries(Object.entries(XIAOXI.animationUrls).map(([name, url]) => [name, base + url]));
        vrm = await loadVrmAvatar(base + XIAOXI.url, animations);
      } catch (err) {
        this.xiaoxiClaimed = false;
        console.warn('[avatars] 小汐 VRM 加载失败，使用默认化身', err);
      }
    }

    // 克隆：SkeletonUtils.clone 会重建骨骼绑定但复用 geometry
    const root = vrm?.root ?? await instantiateAvatar(this.loaded.template);
    if (this.disposed || !this.world.getActor(spec.id)) {
      vrm?.dispose();
      if (useVrm) this.xiaoxiClaimed = false;
      return;
    }
    root.name = `avatar:${spec.id}`;
    // 不染色：用户明确要求"不要再把颜色涂上去"。
    // 6 个 Agent 现在都用原始材质，靠位置/朝向/动作/名字标签区分。
    // tint 字段仍保留在 ActorState 里（协议 §4.1 要求），只是渲染层不消费它——
    // 将来若要做"队长高亮"之类的局部标记，从这里恢复。
    void spec.tint;

    // 阴影：桌面开、移动关（M1 的降级规则）
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.castShadow = this.shadows;
      m.receiveShadow = this.shadows;
    });

    // 每个角色独立的 mixer：相位 offset 才能互不相同
    const mixer = new THREE.AnimationMixer(root);
    const animator = new AvatarAnimator(spec.id);
    animator.bind(mixer, vrm?.clips ?? this.loaded.clips, ANIM_CLIP_ALIAS);

    const actor = this.world.getActor(spec.id);
    const p = actor?.transform.p ?? [0, 0, 0];
    root.position.set(p[0], feetYFromCenter(p[1]), p[2]);
    this.scene.add(root);

    let hudAnchor: THREE.Object3D | undefined;
    if (vrm) {
      vrm.vrm.humanoid.update();
      root.updateMatrixWorld(true);
      vrm.vrm.springBoneManager?.reset();
      hudAnchor = new THREE.Object3D();
      hudAnchor.name = 'vrm-hud-anchor';
      root.add(hudAnchor);
      if (import.meta.env.DEV) {
        root.userData.vrmDebug = {
          vrm: vrm.vrm, height: vrm.height, loadMs: vrm.loadMs, springChains: vrm.springChains,
          playingClips: () => animator.playingClips(),
        };
      }
    }
    this.hud.setName(spec.id, spec.name, hudAnchor ?? root);

    this.views.push({
      id: spec.id,
      name: spec.name,
      tint: spec.tint,
      root,
      ...(vrm && hudAnchor ? { vrm, hudAnchor } : {}),
      animator,
      mixer,
      lastPos: new THREE.Vector3(p[0], p[1], p[2]),
      lastGrounded: true,
      lastBubbleKey: '',
    });
  }

  /**
   * 每**渲染帧**调一次（不是物理步）。
   *
   * 为什么用渲染 dt：动画与相机是观感，要跟画面帧率走。
   * 位置仍来自 `world`（物理写的），所以不会漂移。
   */
  update(renderDt: number, now: number): void {
    if (this.disposed) return;

    for (const v of this.views) {
      const actor = this.world.getActor(v.id);
      if (!actor) continue;

      const [x, y, z] = actor.transform.p;
      const prevX = v.lastPos.x;
      const prevZ = v.lastPos.z;

      // 位置直接对齐物理（不插值：60Hz 物理 + 60fps 渲染时插值收益很小，
      // 而插值会引入一帧延迟，让"角色看起来比物理慢"）
      //
      // ⚠ y 必须减掉胶囊中心高度：`transform.p[1]` 是胶囊中心，
      // 模型脚底在局部 y=0。不减会让角色悬空 0.85m（见 CAPSULE_CENTER_HEIGHT 注释）。
      v.root.position.set(x, feetYFromCenter(y), z);

      // 朝向：用位移方向推 yaw（spec §6 M5：状态由物理状态 + 输入决定）
      const dx = x - prevX;
      const dz = z - prevZ;
      if (dx * dx + dz * dz > 1e-6) {
        // 物理侧约定 +Z 为前方，yaw = atan2(fx, fz)
        const yaw = Math.atan2(dx, dz);
        v.root.rotation.y = yaw;
      } else {
        const q = actor.transform.r;
        v.root.rotation.y = Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] * q[1] + q[2] * q[2]));
      }

      // 水平速度（m/s），供状态机选 walk/run
      const speed = Math.hypot(dx, dz) / Math.max(renderDt, 1e-6);

      // 离地判定：y 明显低于站立高度视为下落
      // （真正的 grounded 由物理给，这里用 y 变化的近似，M4 落地后可换成精确值）
      const grounded = y > -0.05;
      const vSpeed = (y - v.lastPos.y) / Math.max(renderDt, 1e-6);

      const input: MotionInput = {
        speed,
        grounded,
        verticalSpeed: vSpeed,
        sitting: actor.anim === 'sit',
      };

      if (v.vrm && v.hudAnchor) {
        v.animator.update(VRM_IDLE_INPUT, renderDt);
        v.vrm.vrm.update(renderDt);
        const point = v.vrm.head.getWorldPosition(v.hudAnchor.position);
        v.root.worldToLocal(point);
        // Keep HUD offsets vertical while the animated head turns and tilts.
        point.y += 0.17 - HUD_LABEL_HEIGHT;
      } else {
        v.animator.update(input, renderDt);
      }

      v.lastPos.set(x, y, z);
      v.lastGrounded = grounded;
    }

    // HUD：气泡过期 + 出队
    this.hud.update(now, (id) => {
      const view = this.views.find((v) => v.id === id);
      return view?.hudAnchor ?? view?.root;
    });

    // 气泡：把 `ActorState.bubble` 反映到画面上（2026-12-02）。
    //
    // 为什么放在 `update()` 而不是只靠 `say()`：`world.say()` 是**数据层**的写入
    // （`actor.bubble = {text, until}`），任何来源（Agent 桥接、日程、打招呼、脚本）
    // 都走它；而 `say()` 这个方法是**渲染层的主动推送**，只有调用方记得调它才显示。
    // 桥接进来的 `world_say` 走的是 `submit({t:'say'})` → `world.say()`，
    // 没人会去调 `agentAvatars.say()`，所以之前 Agent 说话**数据在、画面没有**。
    // 改成每帧从 `actor.bubble` 同步，就把"谁说"和"怎么显示"彻底解耦了：
    // 数据层只管写，渲染层只管读。
    for (const v of this.views) {
      const actor = this.world.getActor(v.id);
      const bubble = actor?.bubble;
      if (!bubble || !bubble.text) continue;
      const key = `${bubble.until}|${bubble.text}`;
      if (v.lastBubbleKey === key) continue; // 同一句还没过期：别每帧重建
      v.lastBubbleKey = key;
      if (v.hudAnchor) {
        this.hud.showBubble(v.id, bubble.text, v.hudAnchor, now);
        continue;
      }
      this.hud.showBubble(v.id, bubble.text, v.root, now);
    }
  }

  /** 让某个 Agent 说一句话（气泡）。 */
  say(id: EntityId, text: string, now = performance.now()): void {
    const view = this.views.find((v) => v.id === id);
    if (!view) return;
    this.hud.showBubble(id, text, view.hudAnchor ?? view.root, now);
  }

  playOneShot(id: EntityId, clipName: string): boolean {
    const view = this.views.find((v) => v.id === id);
    return view ? view.animator.playOneShot(clipName) : false;
  }

  hasClip(id: EntityId, clip: string): boolean {
    return this.views.find((v) => v.id === id)?.animator.hasClip(clip) ?? false;
  }

  clipDurationMs(id: EntityId, clip: string): number | undefined {
    return this.views.find((v) => v.id === id)?.animator.clipDurationMs(clip);
  }

  remove(id: EntityId): void {
    const index = this.views.findIndex((view) => view.id === id);
    if (index < 0) return;
    const [view] = this.views.splice(index, 1);
    if (!view) return;
    this.hud.remove(id);
    view.animator.dispose();
    view.mixer.stopAllAction();
    view.vrm?.dispose();
    if (view.vrm) this.xiaoxiClaimed = false;
    view.root.removeFromParent();
  }

  /** HUD 渲染（CSS2D 需要每帧 render）。 */
  /** T-067：日程夜里另外两人隐藏 / 早上进楼。只切根节点可见性，不销毁资源。 */
  setVisible(id: EntityId, visible: boolean): void {
    const view = this.views.find(entry => entry.id === id);
    if (view) view.root.visible = visible;
  }

  renderHud(camera: THREE.Camera): void {
    this.hud.render(this.scene, camera);
  }

  resize(width: number, height: number): void {
    this.hud.resize(width, height);
  }

  /** 调试信息：6 个角色的状态（验收脚本与调试面板用）。 */
  debug(): Array<{ id: EntityId; name: string; tint: string; state: string; pos: [number, number, number]; yaw: number; clips: readonly string[]; bubbles: number }> {
    return this.views.map((v) => {
      const p = v.root.position;
      const anim = v.animator.debug();
      return {
        id: v.id,
        name: v.name,
        tint: v.tint,
        state: anim.state,
        pos: [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(p.z * 100) / 100],
        yaw: v.root.rotation.y,
        clips: anim.clips,
        bubbles: this.hud.activeBubbleCount(),
      };
    });
  }

  get count(): number {
    return this.views.length;
  }

  /** 所有 avatar 的根节点（验收脚本用来数场景里的角色）。 */
  roots(): THREE.Object3D[] {
    return this.views.map((v) => v.root);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const v of this.views) {
      v.animator.dispose();
      v.mixer.stopAllAction();
      v.vrm?.dispose();
      v.root.removeFromParent();
    }
    this.views.length = 0;
    this.hud.dispose();
    this.loader.dispose();
  }
}
