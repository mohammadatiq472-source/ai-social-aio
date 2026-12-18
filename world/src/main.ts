/**
 * 入口：把渲染内核、时钟、世界层粘起来（spec §3 的接线处）。
 *
 * 每帧的顺序（这个顺序有讲究，别调换）：
 *   1. rAF 给 dt
 *   2. dt → Clock（固定步长累加器）
 *   3. Clock 决定跑几步物理 → world.tick(1/60) × N
 *   4. 相机用**渲染 dt** 跟随（不是物理 dt：镜头观感跟画面走）
 *   5. render
 *
 * 第 3 步和第 4 步用的是不同的 dt，这是刻意的：
 * 物理要确定性（固定 dt），镜头要顺滑（跟画面帧率）。
 */

import * as THREE from 'three';
import { Clock } from './core/clock';
import { World } from './core/world';
import { createTransform } from './core/types';
import { yawToQuat, type Room } from './core/room';
import { greetLayout, GreetSystem, type GreetLayoutItem, type GreetTickResult, type SeatLike } from './agents/greet';
// [SCHEDULE-ADAPTER] T-067 三人日程：时段/目标点/台词/调试快照都在 agents/schedule.ts。
import {
  buildSchedule, DEFAULT_HOURS_PER_SECOND, MAINLINE_HOURS_PER_SECOND, ScheduleRunner,
  type SchedulePhase,
} from './agents/schedule';
import { FUTIAN_VENDING_SITES, buildVendingVisual, VendingSystem, type VendingBuy, type VendingVisual } from './interact/vending';
import type { InteractPoint } from './interact/points';
import type { GreetBenchPlan } from './agents/greet-bench';
import { sitPose } from './interact/index';
import { PhysicsWorld } from './physics/engine';
import { ThirdPersonCamera, FACE_CAM } from './render/camera';
import { resolvePresetKey } from './render/lighting';
import { WorldRenderer } from './render/scene';
import { actorSourceOf } from './render/env';
import { AgentAvatars, feetYFromCenter } from './render/agent-avatars';
import { renderAgentEye } from './render/agent-eye';
import { AvatarAnimator } from './render/avatar';
import { AssetLoader, applyTint, instantiateAvatar } from './assets/loader';
import { ANIM_CLIP_ALIAS, WHALEGIRL, findAsset, type AssetEntry } from './assets/registry';
import { mountModelPicker, type ModelPickerHandle } from './city/ui/model-picker';
import { CharacterController, DEFAULT_CHARACTER } from './physics/character';
import { DEFAULT_EMOTE_KEYS, KeyboardInput, horizontalize } from './input/keyboard';
import { PlayerController, CAPSULE_CENTER_HEIGHT } from './interact/player';
import { SeatMarkers, PropMeshes } from './interact/scene';
import { bindInteract, pickAvatarAt } from './interact/bind';
// [VEHICLES-ADAPTER] 可骑乘电单车（逻辑在 src/vehicles/**，这里只接线）
import { mountBike, type BikeHandle } from './vehicles/bike';
import { createInteractProbe } from './interact/probe';
import { PromptBar } from './render/prompt';
import { SubtitleBar, subtitleDebug } from './render/subtitles';
import { SubtitleHistory } from './render/subtitle-history';
import { HudThemeController } from './render/hud-theme';
import { bootDone, bootSkip, bootStage, bootStart, yieldFrame } from './render/loading';
import { warmupShaders } from './render/warmup';
import { startAgentDemo, type AgentDemoHandle } from './demo/wire-demo';
import { AgentBridge } from './net/agent-bridge';
import { CityWalkObstacles, type CityWalkObstacleInput } from './city/walk-obstacles';
import { NpcSystem } from './agents/npc';
import { VoicePlayer, pickNearestVoice } from './render/voice';
import { DEMO_ROOM } from '../rooms/demo-room';
// [MEMORIAL-ADAPTER] 嘉好食坊后厨（纪念场景）：房间数据 + 室内光照 + 停留层。
// 房间**不是**街区（`?scene=` 白名单是 CITY_SCENE_KEYS），走独立的 `?room=jiahao`，
// 否则会污染那条"写错名字就静默回退"的白名单。见 bootWorld 尾部的挂载块。
import {
  JIAHAO_KITCHEN, KITCHEN_WIDTH, KITCHEN_LENGTH, KITCHEN_HEIGHT,
} from '../rooms/jiahao-kitchen';
// [MEMORIAL-GARDEN] 室外纪念园。与后厨共用同一条 `?room=` 入口与同一套 Room 类型，
// 只是数据不同 —— 所以下面所有 `isMemorialRoom` 分支对它同样生效。
import { MEMORIAL_GARDEN } from '../rooms/memorial-garden';
import { installKitchenLighting, type KitchenLighting } from './render/kitchen-lights';
// [MEMORIAL-ADAPTER] 后厨道具（10 件 GLB）。入口归 render-glb 那一条线维护，
// 这里只调一行：`PropLayer` 只吃 Scene + 摆位表，不做任何场景判断。
import { PropLayer, KITCHEN_PROP_PLACEMENTS } from './render/props';
// [MEMORIAL-ADAPTER] 7 件道具是 `texture:false` 生成的（无材质，渲染成纯白）。
// 这里按实物给固有色——不重做资产，因为形体已经对了，缺的只是颜色。
import { applyPropColors } from './render/kitchen-prop-colors';
// 半身像是真人纪念像，**默认不摆**，只有 `?bust=1` 显式要求时才加载。
// 为什么默认关：默认状态代表我们推荐的观看方式，而我们推荐的是看那件围裙。
// 为什么要有这个开关：要不要看见他的脸，是家属的权利，不是我们的判断。
import { loadBust } from './render/kitchen-bust';
import { mountMemorialUi, type MemorialUi } from './render/memorial-ui';
import {
  ARRIVAL_HOLD_MS, MEMORIAL_ARRIVAL, MEMORIAL_FACTS, nearestFact, shouldShowArrival,
} from './interact/memorial';
import type { CityScene } from './city/runtime';
// 街区白名单是纯字符串表，静态 import 不会把 runtime 拉进首屏
// （runtime 本身仍走下面的动态 import，加载画面才有机会刷出来）。
import { isCitySceneKey } from './city/runtime';
// [DELIVERY-ADAPTER] 送外卖 D6（T-133）：点位/会话/D4 进楼/手机 App 的接线都在这一个挂载点。
import { addressPointOf, merchantPoints, type DeliveryPoint } from './game/delivery-points';
import { streetfrontPlacements } from './city/streetfront';
import { DeliveryGame } from './game/delivery-wiring';
import { entryPlan } from './game/delivery-entry';
import { environmentFromLighting, pressureFromEnvironment } from './game/delivery-pressure';
import type { DeliveryAddress, DeliveryBuilding, DeliveryData } from './game/delivery';
// [MAINLINE-ADAPTER] 表世界主线 M1/M2（T-134/T-135）：时钟与生活卡都挂在这一个地方。
import { GAME_DAY_REAL_SECONDS, Mainline } from './game/mainline';
import { lifeCardHeader, resolveHuaqiangbei, weeklyRentNotice } from './city/ui/mainline-card';
import type { LockNote } from './city/ui/lock-notes';
// [EASTER-ADAPTER] T-083 彩蛋：深圳湾桥日落 + 春笋夜间竖向波浪（数据/纯逻辑在 city/easter.ts）。
import {
  BridgeSunset, SUNSET_DURATION_MS, SUNSET_LINE, bridgeSunsetPoint, springBamboo, springWavePhase,
  type SpringWavePhase, type SunsetTick,
} from './city/easter';
// [PLAQUE-ADAPTER] T-072 地标介绍牌：互动点 + 复用城市导航的信息卡。
import { buildPlaqueVisual, parsePlaques, PlaqueSystem, type Plaque, type PlaqueVisual } from './interact/plaque';
import { closeCityTextCard, showCityTextCard } from './city/explorer';
import { mountBusStops } from './city/props/bus-stops-mount';
// [PHOTO-ADAPTER] T-073 拍照点：5 个数据化机位，E 进入构图视角再 E/Esc 退出。
import {
  FUTIAN_PHOTO_SPOTS, PhotoSystem, PHOTO_PROMPT, PHOTO_REACH, setPhotoMode, type PhotoSpot,
} from './interact/photo';
// [COLLECT-ADAPTER] T-074 隐藏收集品：10 张知识卡 + localStorage 进度 + 手机收集册。
import {
  buildCollectVisual, CollectSystem, parseCards,
  type CollectCard, type CollectVisual,
} from './interact/collect';

/**
 * 玩家与 Agent 都不染色（用户明确要求"不要再把颜色涂上去"）。
 *
 * 保留这个常量只为让"取消染色"这件事可搜索、可追溯：
 * 早先这里给玩家一个白色 tint、给 6 个 Agent 6 种彩色，观感像调色板。
 * 现在全部用**原始材质**，靠位置/朝向/动作/名字区分。
 */
const USE_TINT = false;

export interface WorldApp {
  renderer: WorldRenderer;
  camera: ThirdPersonCamera;
  clock: Clock;
  world: World;
  dispose(): void;
}

/**
 * 世界启动。
 *
 * @param container 挂载点
 * @param city 街区场景（`?scene=`）；不给则用默认房间
 * @param roomOverride 直接指定房间数据（`?room=jiahao` 纪念场景）。
 *   与 `city` 互斥：房间不是街区，不需要 index.json / 瓦片 / 导航。
 *   优先级高于 `city`，但调用方只会给其中一个（见文件尾的入口分支）。
 */
export function bootWorld(
  container: HTMLElement,
  city?: CityScene,
  roomOverride?: Room,
): WorldApp {
  const room = roomOverride ?? city?.room ?? DEMO_ROOM;
  /** 是不是纪念房间。下面有几处（光照、停留层、道具）只对它生效。 */
  const isMemorialRoom = roomOverride !== undefined && room.name === JIAHAO_KITCHEN.name;
  const spawn = room.spawn[0] ?? [0, 0, 0];
  // 房间数据在构造时就注入：渲染层要用它建地板/墙/台阶（`render/env.ts`），
  // 物理层稍后用它烘焙碰撞体（`physics/bake.ts`）。
  // **同一个对象**喂两边，所以"看得见的墙"与"撞得到的墙"必然同源。
  const renderer = new WorldRenderer({ container, room, fogDistanceScale: city ? 70 : 1, lightingPresets: city?.lightingPresets });
  // 开发浮层开关：?debug=1 / ?dev=1 才显示场景切换、城市导航、雷达、调试面板（index.html 的 CSS 规则）。
  if (/[?&](?:debug|dev)=1(?:&|$)/.test(location.search)) document.documentElement.dataset['devUi'] = 'true';
  // T-140：主线模式（?mode=mainline）开局出生在岗厦村出租屋；普通模式逐字节不变。
  const mainlineMode = /[?&]mode=mainline(?:&|$)/.test(location.search);
  const MAINLINE_ROOM_BUILDING = 'globfp:2265:95398:0';
  // HUD 主题（浅米色，夜/黄昏/暴雨自动深色）：必须先于任何 HUD 模块挂载（它们挂载时读当前主题）。
  const hudTheme = new HudThemeController();
  hudTheme.mount();
  (window as unknown as { __hudTheme?: HudThemeController }).__hudTheme = hudTheme;
  // 交互提示条（屏幕下方「[E] 坐下」）：main 写坐下/AI 角色，city runtime 写室内门口。
  const prompts = new PromptBar();
  prompts.mount();
  // 字幕条（AI 说话可回看；子代理 A）：在提示条上方，手机打开时隐藏。
  const subtitles = new SubtitleBar();
  subtitles.mount();
  (window as unknown as { __subtitleDebug?: unknown }).__subtitleDebug = subtitleDebug(subtitles);
  // 最近对话面板（H；T-004 · haiku-1）：只读字幕历史；没有手机的场景（宝安）内部自己不挂。
  const subtitleHistory = new SubtitleHistory(subtitles);
  subtitleHistory.mount();
  (window as unknown as { __prompts?: PromptBar }).__prompts = prompts;
  (window as unknown as { __promptDebug?: unknown }).__promptDebug = {
    read: () => prompts.state,
    set: (source: string, item: { key?: string; text: string; priority?: number } | null) => prompts.set(source, item),
    setEnabled: (on: boolean) => { prompts.enabled = on; },
  };
  // 关键：告诉相机"传进来的 actorPos 是胶囊中心"，让它内部换算成脚底。
  // 不传的话相机会把 0.87m 的胶囊中心当脚底，注视点凭空高 0.85m —— 特写时角色出画。
  const camera = new ThirdPersonCamera({ capsuleCenterHeight: CAPSULE_CENTER_HEIGHT });
  // [MEMORIAL-ADAPTER] 后厨的机位必须单独配：默认机位是给 20×20m、无天花板的房间调���。
  // 三个具体问题（实测截图）：
  // 1. **相机在天花板上面。** 默认 distance 4.2 + pitch 0.32 + 注视点 2.1m
  //    → 机位 y≈3.7，而层高 3.2m。画面顶部直接是屋顶背面（一道黑带）。
  // 2. **背对灶台。** 默认 yaw=π 是朝 +z（后门那面）。而灶台在 -x 墙，
  //    这间屋子存在的理由就是那排锅。出生点该面朝灶台。
  // 3. 注视点 1.25m 在厨房里偏高（台面 0.85），锅会掉到画面下沿。
  if (isMemorialRoom) {
    // 沿房间**长轴**看：站在 +z 那头（后门侧），朝 -z（置物架尽头）。
    // forward = (-sin yaw, 0, -cos yaw)；yaw=0 → (0,0,-1)，正是朝 -z。
    //
    // 为什么不是朝灶台（yaw=π/2）：朝灶台只能看到一排锅，画面是"一个特写"。
    // 沿长轴看，**一眼同时看到**左边灶台与蒸笼、右边备菜台、尽头置物架、
    // 头顶灯管、走道上的周转箱和搭在上面的围裙——这才是"一间后厨"。
    // 实测对比过 5 个角度，这个角度信息量最大（tmp/survey2/L2.png）。
    camera.setYaw(0);
    // 近乎水平：室内俯视会把台面上的东西压成一条线，也更容易穿进天花板
    camera.setPitch(0.12);
    // 4.2m：7×12m 的长条房间，这个距离能把两侧台面都框进来，又不到对面墙。
    camera.setDistance(4.2);
    // 注视点 1.10m：台面 0.85、蒸笼到 1.0、围裙 1.3，取中间偏上
    camera.setLookHeight(1.10);
  }

  if (city) {
    camera.camera.far = 6000;
    // 城市 2–5km 深度精度：near 0.1 在远处不够，0.3 对第三人称仍然够近。
    camera.camera.near = 0.3;
    camera.camera.updateProjectionMatrix();
    // 城市首帧朝向第一个核验地标（福田=平安，南山=春笋）；相机在角色背后，数据侧负责
    // 让 spawn 背后有净空（见 docs/区域接入-管理员手册：「spawn 背后 6m 必须无遮挡」）。
    // yaw 约定见 render/camera.ts：forward = (-sin yaw, 0, -cos yaw)。
    let yaw = 0.6;
    const landmark = city.data.landmarks?.[0] ?? city.data.landmark;
    const target = landmark ? city.data.buildings.find(building => building.id === landmark.id) : undefined;
    const ring = target?.rings[0];
    if (ring?.length) {
      let sx = 0, sz = 0;
      for (const point of ring) { sx += point[0]; sz += point[1]; }
      const dx = sx / ring.length - spawn[0];
      const dz = sz / ring.length - spawn[2];
      if (Math.hypot(dx, dz) > 1) yaw = Math.atan2(-dx, -dz);
    } else if (city.data.seaBridge) {
      // 跨海大桥场景（szbay）没有建筑、没有地标：朝桥的轴线中点。
      // 不朝的话出生点看到的是一片海，用户第一眼以为场景是空的。
      const axis = city.data.seaBridge.axis;
      const mid = axis[Math.floor(axis.length / 2)];
      if (mid) {
        const dx = mid[0] - spawn[0], dz = mid[1] - spawn[2];
        if (Math.hypot(dx, dz) > 1) yaw = Math.atan2(-dx, -dz);
      }
    }
    camera.setYaw(yaw);
    camera.setPitch(-0.1);
    camera.setDistance(6);
  }
  const clock = new Clock();
  const world = new World();

  // 相机 aspect 必须跟着 canvas 的真实尺寸走，否则 resize 会拉伸
  camera.resize(renderer.cssWidth, renderer.cssHeight);
  renderer.events.resize = (w, h) => camera.resize(w, h);

  camera.attachInput(renderer.canvas);

  // ── 特写模式（`?cam=face`）──
  //
  // 用户明确要求"能看到脸"的特写镜头。这不只是"把距离拉近"：
  // 俯仰角要接近水平（默认 0.32 rad 是俯视，脸会变形），注视点要抬到脸部高度。
  // 参数集中在 camera.ts 的 FACE_CAM，避免这里散落魔法数。
  //
  // 为什么不直接调 ZOOM_MIN：滚轮仍要能用（用户可能想看全身），
  // 特写只是一个**起始预设**，不是强制锁定。
  if (isFaceCamRequest()) {
    camera.setDistance(FACE_CAM.distance);
    camera.setPitch(FACE_CAM.pitch);
    // 关键 1：绕到角色正面。默认 yaw=π 是背后视角，不改这里只会看到后脑勺。
    camera.setYaw(FACE_CAM.yaw);
    // 关键 2：注视点抬到脸部。默认 1.25m 是胸口，特写时脸会被顶出画面。
    camera.setLookHeight(FACE_CAM.lookHeight);
  }

  // ── 时间/天气（`?time=day|dusk|night|storm`）──
  //
  // 初始化时**立即应用**（无过渡）：页面刚打开就应该是目标氛围，
  // 否则会先闪 0.8s 的白天再过渡过去。
  // 之后切换（调试面板/脚本）走 setLighting 的平滑过渡。
  const presetKey = resolvePresetKey(new URLSearchParams(location.search).get('time'));
  renderer.setLightingImmediate(presetKey);
  hudTheme.sync(renderer.getLightingState());
  renderer.onFrame(() => hudTheme.sync(renderer.getLightingState()));

  // ── 场景内容 ──
  // 静态几何（地板/墙/踢脚线/台阶）、地砖缝、墙脚暗化、网格线、接触阴影
  // 全部由 `render/env.ts` 的 RoomVisual 负责，数据源是构造时注入的 DEMO_ROOM。
  //
  // 这里**不再**手写"遍历 DEMO_ROOM.static 建 BoxGeometry"：
  // 那种写法的后果是只画 box、跳过 ramp/stairs，于是"物理里有台阶、画面里没有"。
  // 现在两边都走 `core/room.ts#roomSolids()`，几何种类（box/ramp/stairs）一处定义。
  //
  // 接触阴影的数据源：世界实体表。物理就绪前表里只有玩家，就绪后 Agent 自动进来。
  renderer.setActorSource(actorSourceOf(world));

  // 网格线句柄：M11 面板的 G 键要切它。
  // 房间立起来之后网格线默认**关**（见 env.ts），按 G 才出现。
  // 移动端也建（只有 1 条 LineSegments，且默认不可见 → 不产生 drawCall），
  // 这样 G 键在移动端不是死键——"按键存在但无效果"比没有这个键更误导人。
  const gridHelper: THREE.Object3D | null = renderer.getRoomVisual()?.grid ?? null;

  // ── 玩家化身 ──
  // M5 已落地，玩家不该还是个光秃秃的胶囊（D7 要录片，胶囊会被录进去）。
  // 用一个与 6 个 Agent 都不同的 tint（`tint-hero` → 白色系）区分"这是我"。
  //
  // 注意：物理胶囊 1.70m vs 资产视觉 1.62m 的 8cm 差异是**有意保留**的
  // （physics-agent 在 engine.ts 的 CHARACTER_CAPSULE 注释里说明了：
  //  物理胶囊略大于视觉模型，避免手肘/头发穿墙，碰撞判定更宽容）。
  // 所以这里只换渲染层，不动物理尺寸。
  const heroId = world.nextId('p');
  world.spawn({
    id: heroId,
    kind: 'human',
    name: '你',
    transform: createTransform([spawn[0]!, spawn[1]!, spawn[2]!]),
    anim: 'idle',
    animPhase: 0,
  });

  // 占位胶囊：资产加载完成前先顶上，避免"进房头几百毫秒什么都没有"。
  // 资产就绪后会被移除（见下方 heroAvatar 的创建）。
  const placeholder = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.28, 1.06, 4, 12),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0.05 }),
  );
  placeholder.name = 'hero-placeholder';
  placeholder.castShadow = renderer.tier.shadows;
  placeholder.position.set(spawn[0]!, spawn[1]! + 0.81, spawn[2]!);
  renderer.scene.add(placeholder);

  /** 玩家化身句柄（资产就绪后赋值；在此之前用占位胶囊）。 */
  let heroAvatar: {
    root: THREE.Group;
    animator: AvatarAnimator;
    mixer: THREE.AnimationMixer;
  } | null = null;
  /** 当前玩家模型 key（模型选择界面用；只有 assets/registry 里有资产的才切得动）。 */
  let heroModelKey = 'whalegirl';
  let modelPicker: ModelPickerHandle | null = null;

  // ── 键盘输入（WASD 行走 / Shift 奔跑 / 空格跳跃 / 1-6 表情）──
  // 输入层只产出意图（方向 + run + jump），交给 CharacterController.update()。
  // **绝不直接写 transform** —— 那会绕过物理，表现为穿墙/悬空。
  const keyboard = new KeyboardInput();
  keyboard.attach(window);

  /**
   * 鸟瞰自由飞行：进入时从当前机位抬高 220m，WASD 水平飞、空格上升、Ctrl/C 下降、
   * Shift 加速到 4×；带加速度阻尼，不是瞬移。瓦片流式跟随飞行位置，飞多远加载多远。
   */
  const fly = {
    active: false,
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    entryYaw: 0,
    entryPitch: 0,
    entryFov: 60,
  };
  /** 玩家的物理控制器（物理就绪后赋值）。 */
  let heroController: CharacterController | null = null;
  /** 物理给玩家的动画状态（由 writeTransform 回调写入，渲染层据此选动画）。 */
  let heroAnimFromPhysics: 'idle' | 'walk' | 'run' | 'jump' | 'fall' = 'idle';
  /**
   * 城市导航/验收用的飞行钩子：把相机直接放到指定位置。
   *
   * 为什么放在 main.ts：飞行状态（`fly`）与相机的 yaw/pitch 都在这里；城市侧
   * （`city/runtime.ts` 的导航面板）只负责"去哪"，不复制这套飞行数学。
   * 面板调用前必须先把 `city.isOverview` 打开，否则下一帧这里会退出飞行。
   */
  const debugFlyTo = (pose: { x: number; y: number; z: number; yaw?: number; pitch?: number }): void => {
    fly.active = true;
    fly.velocity.set(0, 0, 0);
    fly.position.set(pose.x, pose.y, pose.z);
    camera.camera.position.set(pose.x, pose.y, pose.z);
    camera.setLook(pose.yaw ?? camera.currentYaw, pose.pitch ?? -0.12);
  };
  {
    // 挂在 window 上而不是 `__worldDebug` 上：后者是 `installDebug()` 在启动末尾才创建的，
    // 早挂会被整体覆盖（实测 `__worldDebug.flyTo is not a function`）。这里用独立钩子，
    // 由 `installDebug()` 反向桥接，顺序就不重要了。
    const holder = window as unknown as {
      __cityFlyTo?: (pose: { x: number; y: number; z: number; yaw?: number; pitch?: number }) => void;
      __cityThreeCamera?: THREE.Camera;
      __cityHeroAnim?: () => { state: string; speed: number; avatar: string };
      __cityHeroPos?: () => { x: number; y: number; z: number };
      __cityCameraSnap?: (pos: { x: number; y: number; z: number }) => void;
    };
    holder.__cityFlyTo = debugFlyTo;
    // T-140：传送后镜头立即对齐（camera.snapTo 的语义就是"不要飞过去"）。
    // city runtime 的 teleportHero 每次成功会调它；室内进出/主线开局/导航传送共用。
    holder.__cityCameraSnap = (pos: { x: number; y: number; z: number }): void => {
      camera.snapTo(new THREE.Vector3(pos.x, pos.y, pos.z));
    };
    holder.__cityThreeCamera = camera.camera;
    // 美术方向预览（tmp/style-preview.py）需要整棵场景树与渲染器：只在 dev 暴露。
    if (import.meta.env.DEV) {
      (holder as Record<string, unknown>).__cityThreeScene = renderer.scene;
      (holder as Record<string, unknown>).__cityThreeRenderer = renderer.renderer;
    }
    holder.__cityHeroAnim = () => ({
      state: heroAvatar?.animator.state ?? 'placeholder',
      speed: round2(lastHeroSpeed),
      avatar: heroAvatar ? 'whalegirl' : 'placeholder',
    });
    // 角色世界坐标。为什么单独暴露：合并世界（?scene=world）验收要断言
    // "出生点在世界坐标（−314, 372）而不是原点"和"按 W 后位移 > 1m"。
    // 这两条是 offset/碰撞平移唯一能在浏览器里被抓到的错法——
    // 渲染在 x+offset、collider 在 x 时，角色会撞"看不见的墙"原地不动。
    // `__worldDebug` 里没有位置字段（它是 fps/三角形/物理步的口），所以这里补一个。
    holder.__cityHeroPos = () => ({ x: heroPos.x, y: heroPos.y, z: heroPos.z });
  }
  /** 待执行的表情 clip（由数字键触发，动画层消费后清零）。 */
  let pendingEmote: string | null = null;
  keyboard.bindEmotes(DEFAULT_EMOTE_KEYS, (clip) => {
    pendingEmote = clip;
  });

  // ── M10 交互（坐/起、推箱提示、看向焦点）──
  // 三个句柄都在物理就绪后赋值：PlayerController 需要 CharacterController，
  // PropMeshes 需要物理侧的真实道具刚体。声明放在这里是为了让主循环与
  // 异步 IIFE 共享同一作用域。
  let player: PlayerController | null = null;
  let bike: BikeHandle | null = null;
  let bikeSpawned = false;
  let seatMarkers: SeatMarkers | null = null;
  let propMeshes: PropMeshes | null = null;
  /** 验收探针的自动走位覆盖（null = 用真实键盘输入）。 */
  let autoMove: { dirX: number; dirZ: number; run: boolean; jump: boolean } | null = null;
  let unbindInteract: (() => void) | null = null;

  // ── 物理 ──
  // M3 的 PhysicsWorld 需要 await RAPIER.init()（WASM 加载），是异步的。
  // 但首帧不能等它：先把渲染跑起来（空场景本来就能出图），物理就绪后再挂到同一个
  // Clock 上。这样"进房到可操作"不被 WASM 下载阻塞，也符合 spec §8 的首屏预算。
  //
  // 注意：物理就绪前 Clock 仍然每帧在跑（tick 照常推进），只是没有物理步。
  // 这不是偷懒——它保证了 alpha/插值链路从第一帧就成立，接上物理时不会有跳变。
  let physics: PhysicsWorld | null = null;
  let physicsSteps = 0;

  // ── M11 调试面板要读的实时状态 ──
  // `rapierNs` 存下来是给物理线框用的：`PhysicsDebugDraw` 解析 Cuboid/Capsule
  // 等形状类需要 Rapier 命名空间，而它只在这个 IIFE 里可见。
  let rapierNs: unknown = null;
  /** P 键暂停物理。渲染与动画照常跑（那才看得出"物理停了但画面没停"）。 */
  let physicsPaused = false;
  /** 本帧物理总耗时（毫秒）。一帧可能跑 2~3 步，所以要累加而不是取最后一步。 */
  let framePhysicsMs = 0;
  /** 调试面板的卸载钩子（异步装上，所以是"稍后才有"的函数）。 */
  let debugPanelDispose: (() => void) | null = null;

  // 6 Agent 演示与化身的句柄。声明在 IIFE **外面**：
  // 物理就绪的异步流程里赋值，主循环（同作用域）每帧读，所以必须是同一个作用域变量。
  let agentDemo: AgentDemoHandle | null = null;
  let agentAvatars: AgentAvatars | null = null;
  // 2026-12-01：Agent 网关桥接（`?bridge=` 才建，见 readBridgeConfig 上方注释）。
  let agentBridge: AgentBridge | null = null;
  let walkObstacles: CityWalkObstacles | null = null;
  let npcSystem: NpcSystem | null = null;
  let bridgeAvatarTimer: number | null = null;
  // 2026-12-02：语音播放器 + V 键解绑（按 V 播"最近那个 Agent"的语音）。
  const voicePlayer = new VoicePlayer();
  let unbindVoiceKey: (() => void) | null = null;
  // 语音验收口（只在 ?bridge= 时挂到 window.__bridgeDebug.voiceDebug）。
  let lastVoicePick: { id: string; name: string; url: string; dist: number } | null = null;
  let lastVoiceSubtitle = '';
  let greetDemo: AgentDemoHandle | null = null;
  let greet: GreetSystem | null = null;
  // T-067：三人日程。福田城市场景才建；建失败不白屏，退回 T-046 固定站位。
  let schedule: ScheduleRunner | null = null;
  let greetItems: GreetLayoutItem[] = [];
  let greetExtraSeats: SeatLike[] = [];
  let greetBenchPlan: GreetBenchPlan | null = null;
  let greetTarget: string | null = null;
  let greetPrompt: GreetTickResult['prompt'] = null;
  let greetWaypoint = 0;
  let greetPauseUntil = 0;
  let unbindGreet: (() => void) | null = null;
  // T-078：同坐对话（1/2 选回应；字幕一次只有两行，选项合成一行）。
  let unbindSitChat: (() => void) | null = null;
  let sitChatShownRound = -1;
  let sitChatChoiceAt = 0;
  // T-071 售货机：只在福田挂。记录先放内存（`vending.records`），手机「外卖」App 的「消费」小节由送外卖任务接。
  let vending: VendingSystem | null = null;
  let vendingVisual: VendingVisual | null = null;
  let vendingTarget: InteractPoint | null = null;
  let vendingLastBuy: VendingBuy | null = null;
  let unbindVending: (() => void) | null = null;

  // ── T-133 送外卖 D6：main.ts 唯一挂载点 ──
  // 分工：点位/订单/进楼/压力都是 `game/*` 的纯逻辑；这里只做"按键 → 控制器 / 提示条 / 计时条 / 手机"。
  // 时间一律用 `clock.worldTime`（与 D4 的计时会话、D1 的限时同一条世界时钟），不用墙钟。
  let deliveryGame: DeliveryGame | null = null;
  /** 全城点位只算一次（`addressPoints` 约 4s），boot 之后 idle 里跑，不占首帧。 */
  let deliveryPointsData: { merchants: DeliveryPoint[]; addresses: DeliveryPoint[] } | null = null;
  let deliveryData: DeliveryData | null = null;
  /** 楼 id → 门口送达点（按订单楼取点，不每帧扫全城）。 */
  let deliveryAddressByBuilding = new Map<string, DeliveryPoint>();
  let deliverySeed = 1;
  let deliveryUiBound = false;
  let unbindDeliveryKey: (() => void) | null = null;
  let deliveryEntryBar: { root: HTMLElement; label: HTMLElement; time: HTMLElement; fill: HTMLElement } | null = null;
  // T-140：主线出生只尝试一次成功；物理/角色没就绪时每帧重试（房间已建好，不重复建）。
  let mainlineSpawnPending = mainlineMode;
  // T-134/T-135：主线数值（钱/心情/周租）。只在城市场景存在；demo 房间不跑主线时钟。
  const mainline = city ? new Mainline() : null;
  // T-083：桥日落（szbay/dusk/桌面档）与春笋夜间波浪（南山）。
  const sunsetPoint = city ? bridgeSunsetPoint(city.data) : null;
  const sunset = sunsetPoint ? new BridgeSunset(sunsetPoint) : null;
  const spring = city ? springBamboo(city.data) : null;
  let sunsetSaved: { yaw: number; pitch: number } | null = null;
  let sunsetTick: SunsetTick | null = null;
  let waveTick: SpringWavePhase = { active: false, front: 0, gain: 0 };
  // forceWave（验收）临时覆盖窗口：默认相位每帧都会写，不给窗口就会立刻被覆盖回 inactive。
  let waveOverride: SpringWavePhase | null = null;
  let waveOverrideUntil = 0;
  const shortAngle = (from: number, to: number): number => {
    const twoPi = Math.PI * 2;
    return ((to - from + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
  };
  // T-072：地标介绍牌（10 块，数据在 assets/city/plaques/futian.json）。
  let plaque: PlaqueSystem | null = null;
  let plaqueVisual: PlaqueVisual | null = null;
  let plaqueList: Plaque[] = [];
  let plaqueTarget: InteractPoint | null = null;
  let unbindPlaqueKey: (() => void) | null = null;
  // T-073：拍照点（5 个构图机位；进入时相机交给预设机位，退出恢复跟随）。
  let photo: PhotoSystem | null = null;
  let photoActive = false;
  let photoSpot: PhotoSpot | null = null;
  let photoTarget: InteractPoint | null = null;
  let photoSaved: { fov: number; yaw: number; pitch: number } | null = null;
  let unbindPhotoKey: (() => void) | null = null;
  // T-074：收集品（福田 10 张；进度 localStorage；收集后重建体块 + 广播给手机收集册）。
  let collect: CollectSystem | null = null;
  let collectVisual: CollectVisual | null = null;
  let collectTarget: InteractPoint | null = null;
  let collectCards: readonly CollectCard[] = [];
  let unbindCollect: (() => void) | null = null;

  const installCollectDebug = (): void => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __collectDebug?: unknown }).__collectDebug = {
      read: () => ({
        ready: Boolean(collect),
        count: collect?.count ?? 0,
        total: collect?.total ?? 0,
        cards: collect?.remaining().map(({ id, title, text, pos }) => ({ id, title, text, x: pos[0], z: pos[2] })) ?? [],
        nearest: collectTarget
          ? { id: collectTarget.id, prompt: collectTarget.prompt, priority: collectTarget.priority }
          : null,
      }),
    };
  };

  const onCollectKey = (event: KeyboardEvent): void => {
    if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
    if (!collect || !collectTarget || !player || player.sitting || bike?.riding) return;
    if (player.prompt.sit !== 'none' || bike?.state.nearbyKind || greetTarget || vendingTarget || photoActive) return;
    const got = collect.collect(collectTarget.id, {
      point: collectTarget,
      pos: [heroPos.x, heroPos.y - CAPSULE_CENTER_HEIGHT, heroPos.z],
      source: 'keyboard',
      now: performance.now(),
    });
    if (!got) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const installPhotoDebug = (): void => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __photoDebug?: unknown }).__photoDebug = {
      read: () => ({
        ready: Boolean(photo),
        spots: FUTIAN_PHOTO_SPOTS.map(spot => ({
          id: spot.id, title: spot.title, marker: [...spot.marker], camera: [...spot.camera],
          target: [...spot.target], fov: spot.fov,
        })),
        prompt: photoTarget ? { source: 'photo', text: photoTarget.prompt, priority: photoTarget.priority } : null,
        active: photoActive,
        spotId: photoSpot?.id ?? null,
        camera: {
          x: camera.camera.position.x, y: camera.camera.position.y, z: camera.camera.position.z,
          yaw: camera.currentYaw, pitch: camera.currentPitch, fov: camera.camera.fov,
        },
      }),
    };
  };

  const enterPhoto = (spot: PhotoSpot): void => {
    photoActive = true;
    photoSpot = spot;
    photoSaved = { fov: camera.camera.fov, yaw: camera.currentYaw, pitch: camera.currentPitch };
    camera.camera.position.set(spot.camera[0], spot.camera[1], spot.camera[2]);
    camera.camera.lookAt(spot.target[0], spot.target[1], spot.target[2]);
    camera.camera.fov = spot.fov;
    camera.camera.updateProjectionMatrix();
    setPhotoMode(document, true);
  };

  const exitPhoto = (): void => {
    if (!photoActive) return;
    photoActive = false;
    photoSpot = null;
    setPhotoMode(document, false);
    if (photoSaved) {
      camera.setLook(photoSaved.yaw, photoSaved.pitch);
      camera.camera.fov = photoSaved.fov;
      camera.camera.updateProjectionMatrix();
    }
  };

  /** T-073：E 进入/退出构图机位，Esc 退出；只有真切换才吞键。 */
  const onPhotoKey = (event: KeyboardEvent): void => {
    if (photoActive) {
      if (event.code !== 'KeyE' && event.code !== 'Escape') return;
      exitPhoto();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
    if (!photoTarget || !photo) return;
    if (player?.prompt.sit !== 'none' || bike?.state.nearbyKind || greetTarget) return;
    const spot = FUTIAN_PHOTO_SPOTS.find(item => item.id === photoTarget?.id);
    if (!spot) return;
    enterPhoto(spot);
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const plaqueCard = (): HTMLElement | null => document.getElementById('city-pick');

  const installPlaqueDebug = (): void => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __plaqueDebug?: unknown }).__plaqueDebug = {
      read: () => {
        const card = plaqueCard();
        return {
          count: plaqueList.length,
          plaques: plaqueList.map(item => ({
            id: item.id, title: item.title, x: item.pos[0], z: item.pos[2],
          })),
          prompt: plaqueTarget ? { source: 'plaque', text: plaqueTarget.prompt, priority: plaqueTarget.priority } : null,
          cardTitle: card?.querySelector('strong')?.textContent ?? '',
          cardText: card?.querySelector('.city-pick-text')?.textContent ?? '',
          cardOpen: Boolean(card && !card.hidden),
        };
      },
    };
  };

  /**
   * T-072 的 E：站到 3m 内按 E 打开介绍卡；Esc / × 关闭。
   * 排在坐下/打招呼/上车/售货机/外卖之后，只有真开卡才吞键。
   */
  const onPlaqueKey = (event: KeyboardEvent): void => {
    if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
    if (!plaqueTarget) return;
    plaqueTarget.onUse({
      point: plaqueTarget,
      pos: [heroPos.x, heroPos.y, heroPos.z],
      source: 'keyboard',
      now: performance.now(),
    });
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onPlaqueEscape = (event: KeyboardEvent): void => {
    if (event.code !== 'Escape') return;
    const card = plaqueCard();
    if (!card || card.hidden) return;
    closeCityTextCard();
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  let mainlineUiBound = false;
  let mainlineNoticeKey = '';

  /** T-135：手机挂上后注入生活卡（顶栏 + 华强北卡）；手机晚于本函数初始化，帧循环里重试。 */
  const bindMainlineUi = (): void => {
    if (mainlineUiBound || !mainline) return;
    const phone = city?.phoneUi;
    if (!phone) return;
    phone.setLifeCard({
      header: () => lifeCardHeader(mainline, mainline.state.elapsedRealSeconds),
      choose: (choice: 'stock' | 'haggle') => resolveHuaqiangbei(mainline, choice, Math.random()),
    });
    mainlineUiBound = true;
  };

  /** T-135：周租/欠租通知只在文案变化时推给锁屏（避免每秒重排把通知动画打断）。 */
  const syncMainlineNotes = (): void => {
    if (!mainline) return;
    const phone = city?.phoneUi;
    if (!phone) return;
    const notice = weeklyRentNotice(mainline, mainline.state.elapsedRealSeconds);
    const key = notice ? `${notice.title}|${notice.body}|${notice.urgent}` : '';
    if (key === mainlineNoticeKey) return;
    mainlineNoticeKey = key;
    if (!notice) {
      phone.setLifeNotes([]);
      return;
    }
    const note: LockNote = {
      id: 'weekly-rent',
      app: '生活卡',
      mark: '¥',
      title: notice.title,
      text: notice.body,
      at: Date.now(),
    };
    phone.setLifeNotes([note]);
  };
  /** 与售货机（10）/打招呼（15）之间的取舍：外卖只在玩家站在点位里时出现，12 够用又不抢车/座。 */
  const DELIVERY_PROMPT_PRIORITY = 12;

  const pointNear = (point: { x: number; z: number; radius: number }): boolean => {
    const dx = heroPos.x - point.x;
    const dz = heroPos.z - point.z;
    return dx * dx + dz * dz <= point.radius * point.radius;
  };

  /**
   * 点位 + 订单数据只算一次。
   *
   * `addressPoints` 会遍历全城楼找"离车道最近的墙边"，约 4s；所以不在首帧算。
   * 订单池按出生点 1.5km 过滤（任务卡口径：福田出生点 1.5km 内），
   * 但门口查表用全量点——玩家可以在更远处送错门，只是订单不会派到那么远。
   */
  /**
   * 点位 + 订单数据只算一次，**分帧**做。
   *
   * `addressDoorPoint` 要给每栋楼找"离车道最近的墙边"，全城同步算是 3s 级主线程卡顿
   * （实测会把启动时的按键/点击吞掉）；这里按 2.5km 过滤楼、每 150 栋让一帧。
   * 订单池再按出生点 1.5km 收窄（任务卡口径：福田出生点 1.5km 内）。
   */
  const ensureDeliveryData = async (): Promise<boolean> => {
    if (deliveryData) return true;
    if (!city || city.sceneKey !== 'futian') return false;
    const spawn = room.spawn[0] ?? [0, 0, 0];
    try {
      const merchants = merchantPoints(city.data, streetfrontPlacements(city.data), spawn);
      const addresses: DeliveryPoint[] = [];
      const buildings: DeliveryBuilding[] = [];
      let processed = 0;
      for (const building of city.data.buildings) {
        const ring = building.rings[0];
        if (!ring?.length) continue;
        let x = 0;
        let z = 0;
        for (const point of ring) {
          x += point[0];
          z += point[1];
        }
        x /= ring.length;
        z /= ring.length;
        const distance = Math.hypot(x - spawn[0], z - spawn[2]);
        if (distance <= 2500) {
          const point = addressPointOf(city.data, building);
          if (point) addresses.push(point);
        }
        const category = (building as { category?: string }).category;
        if (distance <= 1500 && category) {
          buildings.push({ id: building.id, name: building.name, height: building.height, category, x, z });
        }
        processed += 1;
        // 每 150 栋还一帧：3s 的初始化摊到十几帧，启动期的按键/点击不被吞。
        if (processed % 150 === 0) await yieldFrame();
      }
      deliveryPointsData = { merchants, addresses };
      deliveryAddressByBuilding = new Map(addresses.map(point => [point.buildingId, point]));
      deliveryData = {
        merchants: merchants.map(point => ({
          id: point.id,
          name: point.label,
          buildingId: point.buildingId,
          x: point.x,
          z: point.z,
        })),
        buildings,
        // 进楼耗时进限时：与 D4 计时条同一条 `entryPlan`，不各写一份。
        entrySeconds: (address: DeliveryAddress) => entryPlan(address).seconds,
      };
      return true;
    } catch (error) {
      console.warn('[delivery] 点位初始化失败（本场景不接外卖）', error);
      return false;
    }
  };

  /** 手机挂上之后才建 DeliveryGame（App 模型在手机里）。天气/时段用当前灯光预设，与 D5 同一条判定。 */
  const ensureDeliveryGame = (): void => {
    if (deliveryGame || !deliveryData) return;
    const phone = city?.phoneUi;
    if (!phone) return;
    const lighting = renderer.getLightingState();
    const key = lighting.target ?? lighting.current;
    const environment = environmentFromLighting(key, { rain: key === 'storm' ? 1 : 0 });
    deliveryGame = new DeliveryGame(deliveryData, phone.deliveryApp, pressureFromEnvironment(environment));
  };

  const acceptDeliveryOrder = (seed?: number): boolean => {
    if (!deliveryGame) return false;
    const order = deliveryGame.accept(seed ?? deliverySeed++, clock.worldTime);
    if (!order) return false;
    const phone = city?.phoneUi;
    phone?.waypointTo(order.merchant.x, order.merchant.z, order.merchant.name);
    phone?.refreshDelivery();
    subtitles.push('外卖', `接单 · ${order.merchant.name} → ${order.address.name}`);
    return true;
  };

  const abandonDeliveryOrder = (): boolean => {
    if (!deliveryGame) return false;
    const score = deliveryGame.abandon(clock.worldTime);
    if (!score) return false;
    city?.phoneUi?.clearWaypoint();
    city?.phoneUi?.refreshDelivery();
    subtitles.push('外卖', '弃单了');
    return true;
  };

  /** 把手机的「接单/弃单」按钮接到 DeliveryGame；手机晚于本函数初始化，所以帧循环里也重试。 */
  const bindDeliveryUi = (): void => {
    if (deliveryUiBound || !deliveryGame) return;
    const phone = city?.phoneUi;
    if (!phone) return;
    phone.setDeliveryActions({
      accept: (): boolean => acceptDeliveryOrder(),
      abandon: (): boolean => abandonDeliveryOrder(),
    });
    phone.refreshDelivery();
    deliveryUiBound = true;
  };

  /** 进楼计时条（D4）：HUD 变量，底部 220px（字幕 150 / 提示 96 之上）。 */
  const ensureDeliveryEntryBar = (): typeof deliveryEntryBar => {
    if (deliveryEntryBar || typeof document === 'undefined') return deliveryEntryBar;
    const style = document.createElement('style');
    style.id = 'aio-delivery-entry-style';
    style.textContent = `#aio-delivery-entry { position: fixed; left: 50%; bottom: 220px; transform: translateX(-50%); z-index: 6;
  width: min(320px, calc(100vw - 36px)); box-sizing: border-box; padding: 12px 16px; border-radius: 14px;
  background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  color: var(--hud-ink); opacity: 0; pointer-events: none;
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in); }
#aio-delivery-entry[data-on="true"] { opacity: 1; transition: opacity var(--hud-dur-mid) var(--hud-ease-out); }
#aio-delivery-entry .row { display: flex; justify-content: space-between; gap: 8px;
  font: 600 13px/1.3 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif; }
#aio-delivery-entry .track { margin-top: 8px; height: 4px; border-radius: 999px; background: var(--hud-control); overflow: hidden; }
#aio-delivery-entry .fill { height: 100%; width: 0; background: var(--hud-accent);
  transition: width var(--hud-dur-fast) linear; }`;
    document.head.append(style);
    const root = document.createElement('div');
    root.id = 'aio-delivery-entry';
    root.dataset['on'] = 'false';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('span');
    label.className = 'label';
    const time = document.createElement('span');
    time.className = 'time';
    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.className = 'fill';
    row.append(label, time);
    track.append(fill);
    root.append(row, track);
    document.body.append(root);
    deliveryEntryBar = { root, label, time, fill };
    return deliveryEntryBar;
  };

  /** 玩家脚下最近的送达门口（按半径与距离挑一个；只在按 E 时扫，不算每帧开销）。 */
  const nearestDeliveryDoor = (): DeliveryPoint | null => {
    let best: DeliveryPoint | null = null;
    let bestDistance = Infinity;
    for (const point of deliveryPointsData?.addresses ?? []) {
      const distance = Math.hypot(heroPos.x - point.x, heroPos.z - point.z);
      if (distance <= point.radius && distance < bestDistance) {
        best = point;
        bestDistance = distance;
      }
    }
    return best;
  };

  /**
   * 每帧：有单才写提示；进楼计时中把计时条刷成当前进度。
   * 没有单时把 `delivery` 来源清空，不占用提示条（坐下/打招呼/售货机照旧）。
   */
  const tickDelivery = (): void => {
    if (!deliveryGame) {
      prompts.set('delivery', null);
      return;
    }
    const now = clock.worldTime;
    const snapshot = deliveryGame.snapshot;
    let item: { key?: string; text: string; priority?: number } | null = null;
    if (snapshot.phase === 'accepted') {
      const merchant = deliveryPointsData?.merchants.find(point => pointNear(point));
      if (merchant) item = { key: 'E', text: `取餐 · ${merchant.label}`, priority: DELIVERY_PROMPT_PRIORITY };
    } else if (snapshot.phase === 'picked') {
      const tick = deliveryGame.entryTick(now);
      if (tick) {
        item = tick.status === 'done'
          ? { key: 'E', text: '送达', priority: DELIVERY_PROMPT_PRIORITY }
          : { text: `${tick.label} · ${tick.remainingSeconds.toFixed(1)}s`, priority: DELIVERY_PROMPT_PRIORITY };
      } else if (snapshot.order) {
        const door = deliveryAddressByBuilding.get(snapshot.order.address.buildingId);
        if (door && pointNear(door)) {
          item = { key: 'E', text: `进楼送达 · ${snapshot.order.address.name}`, priority: DELIVERY_PROMPT_PRIORITY };
        }
      }
    }
    prompts.set('delivery', item);

    const bar = deliveryEntryBar;
    if (!bar) return;
    const tick = deliveryGame.entryTick(now);
    if (!tick) {
      bar.root.dataset['on'] = 'false';
      return;
    }
    bar.root.dataset['on'] = 'true';
    bar.label.textContent = tick.label;
    bar.time.textContent = tick.status === 'done' ? '按 E 送达' : `${tick.remainingSeconds.toFixed(1)}s`;
    bar.fill.style.width = `${Math.round(tick.progress * 100)}%`;
  };

  /**
   * 外卖的 E：取餐（商家旁）→ 进楼（目标楼门口，走错楼提示"不是这栋"）→ 计时结束后送达。
   * 抢键规则与售货机一致：真吃到动作才 preventDefault + stopImmediatePropagation。
   */
  const onDeliveryKey = (event: KeyboardEvent): void => {
    if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
    if (!deliveryGame || !player || player.sitting || bike?.riding) return;
    const now = clock.worldTime;
    const snapshot = deliveryGame.snapshot;
    // 进楼计时中不抢 E；计时结束后的这一次 E 才是送达。
    const tick = deliveryGame.entryTick(now);
    if (tick) {
      if (tick.status !== 'done') return;
      const score = deliveryGame.complete(now);
      if (!score) return;
      subtitles.push('外卖', `送达 · ¥${score.income} · ${score.stars}★`);
      city?.phoneUi?.clearWaypoint();
      city?.phoneUi?.refreshDelivery();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (snapshot.phase === 'picked') {
      const door = nearestDeliveryDoor();
      if (!door) return;
      const result = deliveryGame.startEntry(door.buildingId, true, now);
      if (result.status === 'wrong-building') {
        subtitles.push('外卖', result.message ?? '不是这栋');
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (result.status === 'started') {
        ensureDeliveryEntryBar();
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (snapshot.phase === 'accepted' && snapshot.order) {
      const merchant = deliveryPointsData?.merchants.find(point => pointNear(point));
      if (!merchant) return;
      if (!deliveryGame.pickup(now, true)) return;
      const door = deliveryAddressByBuilding.get(snapshot.order.address.buildingId);
      if (door) city?.phoneUi?.waypointTo(door.x, door.z, snapshot.order.address.name);
      city?.phoneUi?.refreshDelivery();
      subtitles.push('外卖', `取到餐了 · 去 ${snapshot.order.address.name}`);
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  /** 验收口（dev）：只读状态 + 脚本接单；真正的玩家路径是手机「外卖」页与 E。 */
  const installDeliveryDebug = (): void => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __deliveryDebug?: unknown }).__deliveryDebug = {
      read: () => {
        const snapshot = deliveryGame?.snapshot ?? null;
        const order = snapshot?.order ?? null;
        return {
          ready: Boolean(deliveryGame),
          phase: snapshot?.phase ?? null,
          order,
          entry: deliveryGame ? deliveryGame.entryTick(clock.worldTime) : null,
          score: snapshot?.score ?? null,
          door: order ? (deliveryAddressByBuilding.get(order.address.buildingId) ?? null) : null,
          merchants: deliveryPointsData?.merchants ?? [],
          addresses: deliveryPointsData?.addresses.length ?? 0,
          records: city?.phoneUi?.deliveryApp.state.records ?? [],
          at: [Math.round(heroPos.x * 10) / 10, Math.round(heroPos.z * 10) / 10],
        };
      },
      accept: (seed?: number) => acceptDeliveryOrder(seed),
      abandon: () => abandonDeliveryOrder(),
    };
  };

  /** 累计说过的气泡数（验收探针用：证明 say → HUD 这条链通过）。 */
  let bubblesSeen = 0;

  const greetActor = (index: number) => greetDemo ? world.getActor(greetDemo.runtimes[index]!.id) : undefined;

  const stepGreeters = (dt: number): void => {
    if (!greetDemo || !greet) return;
    const hero = world.getActor(heroId)?.transform.p;
    const now = performance.now();
    for (let index = 0; index < greetItems.length; index++) {
      const item = greetItems[index]!;
      const runtime = greetDemo.runtimes[index]!;
      const controller = runtime.controller;
      const actor = greetActor(index);
      if (!controller || !actor) continue;
      const near = hero ? Math.hypot(actor.transform.p[0] - hero[0], actor.transform.p[2] - hero[2]) <= 3 : false;
      if (item.def.mode === 'sit') {
        const seat = room.seats.find(entry => entry.id === item.seatId);
        if (!seat) continue;
        const pose = sitPose(seat, CAPSULE_CENTER_HEIGHT);
        controller.teleport(pose.p[0], pose.p[1], pose.p[2]);
        controller.update({
          dirX: 0, dirZ: 0, run: false, jump: false,
          faceX: near && hero ? hero[0] - seat.pos[0] : Math.sin(seat.rot),
          faceZ: near && hero ? hero[2] - seat.pos[2] : Math.cos(seat.rot),
        }, dt);
        controller.writeTransform(transform => world.updateActor(runtime.id, { transform, anim: 'sit', animPhase: actor.animPhase }));
        continue;
      }
      let dirX = 0, dirZ = 0;
      let faceX = Math.sin(item.yaw), faceZ = Math.cos(item.yaw);
      if (item.def.mode === 'patrol' && now >= greetPauseUntil && !near) {
        let target = item.patrol[greetWaypoint % item.patrol.length]!;
        let dx = target[0] - actor.transform.p[0], dz = target[2] - actor.transform.p[2];
        if (Math.hypot(dx, dz) < 0.25) {
          greetWaypoint = (greetWaypoint + 1) % item.patrol.length;
          target = item.patrol[greetWaypoint]!;
          dx = target[0] - actor.transform.p[0];
          dz = target[2] - actor.transform.p[2];
        }
        const length = Math.hypot(dx, dz) || 1;
        dirX = dx / length;
        dirZ = dz / length;
        faceX = dirX;
        faceZ = dirZ;
      } else if (near && hero) {
        faceX = hero[0] - actor.transform.p[0];
        faceZ = hero[2] - actor.transform.p[2];
      }
      controller.update({
        dirX, dirZ, run: false, jump: false,
        speedScale: item.def.mode === 'patrol' ? 0.45 : 0,
        faceX, faceZ,
      }, dt);
      controller.writeTransform((transform, anim) => world.updateActor(runtime.id, { transform, anim, animPhase: actor.animPhase }));
    }
  };

  /** 日程时钟：正式用主线游戏时钟；没有主线时退回物理世界时钟。 */
  const scheduleTime = (): number => mainline?.state.elapsedRealSeconds ?? clock.worldTime;

  const stepSchedule = (): void => {
    if (!schedule || !greetDemo) return;
    const hero = world.getActor(heroId)?.transform.p;
    const states = schedule.tick(scheduleTime(), hero ? [hero[0], hero[2]] : undefined);
    for (let index = 0; index < greetItems.length; index++) {
      const state = states[index];
      const runtime = greetDemo.runtimes[index];
      const controller = runtime?.controller;
      if (!state || !runtime || !controller) continue;
      const y = state.pos[1] + CAPSULE_CENTER_HEIGHT + 0.05;
      const actor = world.getActor(runtime.id);
      // T-046 的"走近就转身看玩家"不能被日程覆盖：3m 内**停下**并朝向玩家（GREET_REACH=3），
      // 否则玩家刚靠近，角色就顺着日程走掉，打招呼永远对不上人。
      const here = actor ? [actor.transform.p[0], actor.transform.p[2]] as const : null;
      const nearHero = hero
        ? Math.hypot((here?.[0] ?? state.pos[0]) - hero[0], (here?.[1] ?? state.pos[2]) - hero[2]) <= 3
        : false;
      const px = nearHero && here ? here[0] : state.pos[0];
      const pz = nearHero && here ? here[1] : state.pos[2];
      const yaw = nearHero && hero ? Math.atan2(hero[0] - px, hero[2] - pz) : state.yaw;
      controller.teleport(px, y, pz);
      if (actor) {
        world.updateActor(runtime.id, {
          transform: { p: [px, y, pz], r: yawToQuat(yaw) },
          anim: state.visible
            ? (state.seatId ? 'sit' : (state.progress > 0 && state.progress < 1 ? 'walk' : 'idle'))
            : 'idle',
          animPhase: actor.animPhase,
        });
      }
      // 只切可见性（不销毁）：夜里两人"不在场"，早上进楼后也不该再被看见。
      agentAvatars?.setVisible(runtime.id, state.visible);
    }
    // 台词只在变化时返回一次；这里做 def.id → actorId 映射，别每固定步重播。
    for (const line of schedule.drainLines()) {
      const index = greetItems.findIndex(item => item.def.id === line.id);
      const runtime = index >= 0 ? greetDemo.runtimes[index] : undefined;
      if (runtime) world.say(runtime.id, line.text, 4000);
    }
  };

  const installScheduleDebug = (): void => {
    if (!import.meta.env.DEV || !schedule) return;
    (window as unknown as { __scheduleDebug?: unknown }).__scheduleDebug = {
      read: () => schedule!.debug(scheduleTime()),
      setPhase: (phase: SchedulePhase, elapsed = 0): boolean => schedule!.setPhase(phase, elapsed),
      clearPhase: (): void => schedule!.clearPhase(scheduleTime()),
    };
  };

  const bindGreetInteract = (): (() => void) | null => {
    if (!greet) return null;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
      if (!greetTarget || !greetDemo || !greet || !player || player.sitting) return;
      if (player.prompt.sit !== 'none' || bike?.state.nearbyKind) return;
      const index = greetItems.findIndex(item => item.def.id === greetTarget);
      if (index < 0) return;
      const actor = greetActor(index);
      const hero = world.getActor(heroId)?.transform.p;
      if (!actor || !hero) return;
      const result = greet.greet(greetTarget, [hero[0], hero[2]], [actor.transform.p[0], actor.transform.p[2]]);
      if (!result) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      greetPauseUntil = performance.now() + 1200;
      world.say(greetDemo.runtimes[index]!.id, result.text, 4000);
      agentAvatars?.playOneShot(greetDemo.runtimes[index]!.id, 'agree');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  };

  const installGreetDebug = (): void => {
    if (!import.meta.env.DEV || !greet || !greetDemo) return;
    (window as unknown as { __greetDebug?: unknown }).__greetDebug = {
      read: () => {
        const state = greet!.debug();
        const avatars = agentAvatars?.debug() ?? [];
        const avatarIds = new Set(avatars.map(avatar => avatar.id));
        return {
          ready: greetItems.length === 3 && avatarIds.size >= 3,
          spawn: room.spawn[0] ?? null,
          prompt: greetPrompt,
          target: greetTarget,
          lastLine: state.lastLine,
          extraSeats: greetExtraSeats,
          bench: greetBenchPlan?.placement ?? null,
          chat: greet!.sitChatDebug(),
          characters: greetItems.map((item, index) => {
            const actor = greetActor(index);
            const avatar = avatars.find(entry => entry.id === greetDemo!.runtimes[index]!.id);
            const pos = actor?.transform.p ?? item.base;
            return {
              id: item.def.id,
              actorId: greetDemo!.runtimes[index]!.id,
              name: item.def.name,
              mode: item.def.mode,
              pos,
              x: pos[0],
              z: pos[2],
              yaw: avatar?.yaw ?? 0,
              base: item.base,
              distanceFromSpawn: Math.hypot(pos[0] - (room.spawn[0]?.[0] ?? 0), pos[2] - (room.spawn[0]?.[2] ?? 0)),
              seatId: item.seatId ?? null,
              lineIndex: state.characters[index]?.lineIndex ?? 0,
              rendered: Boolean(avatar && avatarIds.has(avatar.id)),
              anim: actor?.anim ?? 'idle',
              clips: avatar?.clips ?? [],
            };
          }),
        };
      },
    };
  };

  void (async () => {
    try {
      // 用 compat 版。原因（实测过，别再改成非 compat 版）：
      // 非 compat 版 `@dimforge/rapier3d` 通过 `import * as wasm from "./rapier_wasm3d_bg.wasm"`
      // 同步绑定 WASM，依赖 bundler 的「ESM integration for Wasm」。
      // 但 Vite 不支持那个提案（vite:wasm-fallback 会直接抛错），默认把 .wasm 当**资产 URL**：
      // 产物里是 `new URL("rapier_wasm3d_bg-xxx.wasm", import.meta.url).href` —— 一个字符串。
      // 于是 `__wbg_set_wasm(wasm)` 收到字符串，构建能过、运行时所有 Raw* 类型都是 undefined，
      // 表现为"物理初始化成功但第一次 step 就崩"。这种静默失败比体积超标更糟。
      //
      // 体积代价：compat 版把 2.94MB wasm base64 内联成 4.14MB JS（gzip 1.57MB）。
      // 但那是**传输字节**问题，而独立 wasm 也要传 2.94MB（gzip 1.12MB）——
      // 真实差异只有 base64 的 33% 膨胀（约 +0.45MB gzip），不是"省 2.9MB"。
      // 结论：体积口径的事交给 lead 定标准，不拿运行时可崩换。
      bootStage('physics');
      const RAPIER = await import('@dimforge/rapier3d-compat');
      await RAPIER.init();
      const ns = RAPIER.default ?? RAPIER;
      rapierNs = ns;
      physics = await PhysicsWorld.create(ns, room, {
        propPoolSize: 256,
      });
      // 搭建街区与"编译光影"分两步、中间让出一帧：两步都是长同步任务（实测 ~1s + ~3–6s），
      // 不让帧，加载画面的进度条就停在"准备物理"不动，看起来像卡死。
      bootStage('city');
      await yieldFrame();
      city?.mount(renderer, physics, ns);
      // T-122：福田公交候车亭——真实 OSM 站点吸附人行道边后实例化 `st2_bus_stop#v1..v6`。
      // 异步挂载（失败只 warn，不影响城市启动）；验收口 `__busStopsDebug.read()`。
      if (city?.sceneKey === 'futian') {
        void mountBusStops({ group: renderer.scene })
          .then(result => {
            (window as unknown as { __busStopsDebug?: unknown }).__busStopsDebug = { read: () => result };
          })
          .catch((error: unknown) => console.warn('[bus-stops] 挂载失败（不影响城市）', error));
      }
      // T-083：深圳湾桥面原本没有碰撞（护栏/斜拉桥只是视觉层），彩蛋要站在桥中点 5 秒；
      // 给桥中点铺一块 28×14m 的静态板，走开就掉回海面（不把整座桥变成可通行）。
      if (city?.sceneKey === 'szbay' && sunsetPoint && physics) {
        const deck = ns as unknown as {
          RigidBodyDesc: { fixed(): { setTranslation(x: number, y: number, z: number): unknown } };
          ColliderDesc: { cuboid(x: number, y: number, z: number): unknown };
        };
        const body = physics.world.createRigidBody(
          deck.RigidBodyDesc.fixed().setTranslation(sunsetPoint.x, sunsetPoint.y - 0.25, sunsetPoint.z) as never,
        );
        physics.world.createCollider(deck.ColliderDesc.cuboid(14, 0.25, 7) as never, body);
      }
      bootStage('shaders');
      await yieldFrame();
      // 先并行预编译主 pass，city.warmup 的 captureEnvironment 才不会把全部 program 堆进一条同步长任务。
      const warmed = await warmupShaders(renderer.renderer, renderer.scene, camera.camera);
      console.info(`[world] 预编译 program ${warmed.compiled} 个（${warmed.mode}, ${warmed.ms}ms, ok=${warmed.ok}）`);
      await city?.warmup(renderer, camera.camera);
      bootStage('avatar');
      await yieldFrame();
      console.info('[world] 物理就绪', physics.stats);

      // ── 相机接物理：地面高度 + 避障射线 ──
      //
      // 之前这两个都是默认值（groundHeight 恒返回 0、occlude 为 null），
      // 也就是**相机一直按"平地 + 无遮挡"算**。加了四面墙之后，
      // 第三人称镜头退到墙外就会穿墙，画面变成墙的内壁（一片纯色）。
      //
      // groundHeight：向下打射线拿真实地面高度（有台阶/斜坡时镜头才不会穿地）。
      // occlude：从注视点向理想机位打射线，命中则把镜头拉近（boom collision）。
      // 两者都用 CHARACTER 身份查询，不包含 AGENT —— 相机不该被其他角色挡住。
      const physForCam = physics;
      // T-139：原来射线写死从 y=50 往下 60m。口袋房间在 y≈-600，打不到地板就回 0，
      // clampToGround 把机位夹到 y≈0（离房间 600m），所以室内怎么转镜头，实际矩阵都一样。
      // 室内（角色在 y<-100）改成从角色头顶 2.5m 往下打——不能从高处打，会先打到天花板；
      // 街上仍从 y=50 打，逐字节不变。
      camera.groundHeight = (x, z) => {
        const indoor = heroPos.y < -100;
        const hit = physForCam.groundHeightAt(x, z, indoor ? heroPos.y + 2.5 : 50, 60);
        return hit ? hit.y : (indoor ? heroPos.y - 2 : 0);
      };
      camera.occlude = (from, to) => physForCam.raycastDistance(from, to, 60);

      // [MEMORIAL-ADAPTER] 后厨是**室内**，但它在 y=0，而上面的 indoor 判据是
      // `heroPos.y < -100`（那是城市口袋房间，y≈-600）。所以后厨会被当成室外：
      // 从 y=50 往下打射线，先打到的不是地板而是**天花板**（y≈3.275），
      // clampToGround 于是把镜头夹到屋顶上方 —— 画面里只剩一片天花板背面（实测）。
      //
      // 后厨地板是平的（y=0 铺满整间），所以地面高度就是一个常量函数，
      // 不需要射线。这不是"绕过物理"，是"这间屋子的地面就是已知的"。
      if (isMemorialRoom) {
        camera.groundHeight = () => 0;
      }

      // ── 玩家物理控制器（WASD 驱动的那个胶囊）──
      // 胶囊中心高度 = 半高 + 半径（与 DEFAULT_CHARACTER 一致）。
      // 出生点用房间的 spawn[0]，与视觉化身同位置。
      const capsuleCenter = DEFAULT_CHARACTER.halfHeight + DEFAULT_CHARACTER.radius;
      const spawn = room.spawn[0] ?? [0, 0, 0];
      heroController = new CharacterController(
        ns,
        physics,
        spawn[0],
        spawn[1] + capsuleCenter + 0.05,
        spawn[2],
      );
      console.info('[world] 玩家控制器就绪');

      // ── M10：交互对象可见化 + 玩家交互控制器 ──
      // 座位标记与箱子必须先画出来：看不见的椅子没法"走近坐下"，
      // 看不见的箱子没法"推"。座位数据来自 room.seats（与物理同一份），
      // 箱子位置来自物理侧的真实刚体（每帧同步，不自己积分）。
      seatMarkers = new SeatMarkers(renderer.scene, room.seats);
      propMeshes = new PropMeshes(renderer.scene, physics.roomProps, {
        shadows: renderer.tier.shadows,
      });
      console.info(
        `[world] 交互对象就绪：${seatMarkers.count} 个座位 / ${propMeshes.count} 个箱子`,
      );

      player = new PlayerController({
        world,
        id: heroId,
        controller: heroController,
        seats: room.seats,
        // 方向来源：验收探针的自动走位优先，否则用真实键盘（相对相机）
        readMove: () => {
          if (autoMove) return autoMove;
          const camF = horizontalize(camera.getForward());
          const camR = horizontalize(camera.getRight());
          return keyboard.sample(camF, camR);
        },
        readPropPositions: () =>
          physics
            ? physics.roomProps.map((p) => {
                const t = p.body.translation();
                return [t.x, t.y, t.z] as [number, number, number];
              })
            : [],
      });

      if (city?.sceneKey === 'futian' && city.greetBenchPlan) {
        const layout = greetLayout(room.spawn[0]!, room.seats, city.greetBenchPlan.seats);
        greetItems = layout.items;
        greetExtraSeats = layout.extraSeats;
        greetBenchPlan = city.greetBenchPlan;
        greet = new GreetSystem(greetItems);
        greetDemo = startAgentDemo({ world, RAPIER: ns, physics, room, count: 3, logFailures: false });
        greetItems.forEach((item, index) => {
          const runtime = greetDemo!.runtimes[index]!;
          runtime.controller?.teleport(item.base[0], item.base[1] + capsuleCenter + 0.05, item.base[2]);
          const actor = greetActor(index);
          if (actor) {
            world.updateActor(runtime.id, {
              transform: { p: [item.base[0], item.base[1] + capsuleCenter + 0.05, item.base[2]], r: yawToQuat(item.yaw) },
              anim: 'idle',
              animPhase: 0,
            });
          }
        });
        unbindGreet = bindGreetInteract();
        const onSitChatKey = (event: KeyboardEvent): void => {
          if (event.key !== '1' && event.key !== '2') return;
          if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const target = event.target as HTMLElement | null;
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
          if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
          if (!greet || !greetDemo || !player?.sitting) return;
          const chosen = greet.chooseSitChat(event.key, performance.now());
          if (!chosen) return;
          const index = greetItems.findIndex(item => item.def.id === chosen.id);
          if (index >= 0) {
            world.say(greetDemo.runtimes[index]!.id, chosen.text, 4000);
            agentAvatars?.playOneShot(greetDemo.runtimes[index]!.id, 'agree');
          }
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        window.addEventListener('keydown', onSitChatKey, true);
        unbindSitChat = () => window.removeEventListener('keydown', onSitChatKey, true);
        // T-067：目标点全从福田真实数据算（最近 ≥65m 塔楼大堂、最近 3 张长椅、15–30m 自由点）。
        // 室内出生（主线进楼，spawn y ≈ -600）排不了街面日程，跳过，避免角色被扔进负高度。
        const scheduleSpawn = room.spawn[0];
        if (scheduleSpawn && scheduleSpawn[1] > -100) {
          try {
            schedule = new ScheduleRunner(buildSchedule({
              spawn: scheduleSpawn,
              buildings: city.data.buildings,
              roads: city.data.roads,
              seats: room.seats,
            }), mainline
              // 与 mainline.hour 同一个游戏时钟（GAME_DAY_REAL_SECONDS = 960：16 分钟一天）
              ? { hoursPerSecond: MAINLINE_HOURS_PER_SECOND }
              : { hoursPerSecond: DEFAULT_HOURS_PER_SECOND });
          } catch (error) {
            console.warn('[schedule] 日程不可用，退回 T-046 固定站位', error);
            schedule = null;
          }
        }
      }

      // [VEHICLES-ADAPTER] 电单车：物理/相机/玩家控制器都在作用域里，先接线不生成
      // （出生点要等 heroPos 有值，见渲染循环里的 bike.spawn）。
      // 演示房间（无 city）没有车辆：车辆只属于城市，否则房间里的 E 会被"上车"抢走。
      if (city) bike = mountBike({
        scene: renderer.scene,
        physics,
        rapier: ns as unknown as Parameters<typeof mountBike>[0]['rapier'],
        camera,
        heroPos: () => [heroPos.x, heroPos.y, heroPos.z],
        teleportHero: (x, y, z) => { heroController?.teleport(x, y, z); },
        writeHero: (x, y, z) => {
          const actor = world.getActor(heroId);
          world.updateActor(heroId, {
            transform: { p: [x, y, z], r: actor?.transform.r ?? [0, 0, 0, 1] },
            anim: 'idle',
            animPhase: 0,
          });
        },
        inputBlocked: () => Boolean(document.querySelector('#aio-phone[data-open="true"]')),
        sitAvailable: () => player?.prompt.sit === 'can_sit' || player?.prompt.sit === 'can_stand',
      });

      // T-071 售货机（福田）。E 的监听排在 坐下 → 打招呼 → 上车 之后：
      // 只有真的买成功才吞掉按键，否则放行给后面的监听。
      if (city?.sceneKey === 'futian') {
        vendingVisual = buildVendingVisual(FUTIAN_VENDING_SITES);
        renderer.scene.add(vendingVisual.group);
        vending = new VendingSystem(FUTIAN_VENDING_SITES, buy => {
          vendingLastBuy = buy;
          subtitles.push('售货机', buy.line);
          if (heroAvatar?.animator.hasClip('agree')) heroAvatar.animator.playOneShot('agree');
        });
        const onVendingKey = (event: KeyboardEvent): void => {
          if (event.code !== 'KeyE' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const target = event.target as HTMLElement | null;
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
          if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
          if (!vending || !vendingTarget || !player || player.sitting || bike?.riding) return;
          if (player.prompt.sit !== 'none' || bike?.state.nearbyKind || greetTarget) return;
          const bought = vending.buy(vendingTarget.id, {
            point: vendingTarget,
            pos: [heroPos.x, heroPos.y - CAPSULE_CENTER_HEIGHT, heroPos.z],
            source: 'keyboard',
            now: performance.now(),
          });
          if (!bought) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        window.addEventListener('keydown', onVendingKey, true);
        unbindVending = () => window.removeEventListener('keydown', onVendingKey, true);
        if (import.meta.env.DEV) {
          (window as unknown as { __vendingDebug?: unknown }).__vendingDebug = {
            read: () => ({
              ready: Boolean(vending),
              machines: FUTIAN_VENDING_SITES.map(({ id, host, pos, yaw }) => ({
                id, host, x: pos[0], z: pos[2], yaw, prompt: '买水', priority: 10,
              })),
              prompt: vendingTarget ? { source: 'vending', text: vendingTarget.prompt, priority: vendingTarget.priority } : null,
              lastBuy: vendingLastBuy,
              records: vending ? [...vending.records] : [],
            }),
          };
        }
      }

      // ── T-074 收集品：福田 10 张知识卡，进度在 localStorage（刷新不丢）──
      if (city?.sceneKey === 'futian') {
        void fetch('assets/city/collect/futian.json')
          .then(response => (response.ok ? response.json() : null))
          .then((raw: unknown) => {
            if (!raw) return;
            collectCards = parseCards(raw);
            const rebuildCollect = (): void => {
              if (collectVisual) {
                renderer.scene.remove(collectVisual.group);
                collectVisual.dispose();
                collectVisual = null;
              }
              const left = collect?.remaining() ?? collectCards;
              if (left.length === 0) return;
              collectVisual = buildCollectVisual(left);
              renderer.scene.add(collectVisual.group);
            };
            collect = new CollectSystem(collectCards, localStorage, result => {
              rebuildCollect();
              subtitles.push('小知识', `${result.card.title}（${result.count}/${result.total}）`);
              window.dispatchEvent(new CustomEvent('aio-collect'));
            });
            rebuildCollect();
            window.addEventListener('keydown', onCollectKey, true);
            unbindCollect = () => window.removeEventListener('keydown', onCollectKey, true);
            installCollectDebug();
            console.info(`[collect] 收集品 ${collectCards.length} 张（已收 ${collect?.count ?? 0}）`);
          })
          .catch(error => console.warn('[collect] 收集品加载失败', error));
      }

      // ── T-073 拍照点：5 个数据化机位（E 进/出，HUD 由 :root[data-photo] 隐藏）──
      if (city?.sceneKey === 'futian') {
        photo = new PhotoSystem(FUTIAN_PHOTO_SPOTS, spot => enterPhoto(spot));
        window.addEventListener('keydown', onPhotoKey, true);
        unbindPhotoKey = () => window.removeEventListener('keydown', onPhotoKey, true);
        installPhotoDebug();
      }

      // ── T-072 地标介绍牌：10 块真实地标牌（数据驱动；加载失败只警告，不影响世界）──
      if (city?.sceneKey === 'futian') {
        void fetch('assets/city/plaques/futian.json')
          .then(response => (response.ok ? response.json() : null))
          .then((raw: unknown) => {
            if (!raw) return;
            plaqueList = parsePlaques(raw);
            plaque = new PlaqueSystem(plaqueList, item => { showCityTextCard(item.title, item.text); });
            plaqueVisual = buildPlaqueVisual(plaqueList);
            renderer.scene.add(plaqueVisual.group);
            window.addEventListener('keydown', onPlaqueKey, true);
            window.addEventListener('keydown', onPlaqueEscape, true);
            unbindPlaqueKey = () => {
              window.removeEventListener('keydown', onPlaqueKey, true);
              window.removeEventListener('keydown', onPlaqueEscape, true);
            };
            installPlaqueDebug();
            console.info(`[plaque] 地标介绍牌 ${plaqueList.length} 块`);
          })
          .catch(error => console.warn('[plaque] 介绍牌加载失败', error));
      }

      // ── T-133 送外卖 D6：E 取餐/进楼/送达 + 进楼计时条 + 验收口（main.ts 唯一挂载点）──
      if (city?.sceneKey === 'futian') {
        ensureDeliveryEntryBar();
        installDeliveryDebug();
        window.addEventListener('keydown', onDeliveryKey, true);
        unbindDeliveryKey = () => window.removeEventListener('keydown', onDeliveryKey, true);
        // 点位只算一次（约 4s）：放 boot 之后，别卡首帧；手机晚到时帧循环会补建 DeliveryGame。
        setTimeout(async () => {
          const t0 = performance.now();
          const ready = await ensureDeliveryData();
          ensureDeliveryGame();
          bindDeliveryUi();
          console.info(`[delivery] 点位${ready ? '就绪' : '不可用'} · ${Math.round(performance.now() - t0)}ms`);
        }, 900);
      }

      // ── 语音播放：按 V 播"离玩家最近那个 Agent"的语音（2026-12-02）──
      //
      // 为什么用 V：W/A/S/D 移动、E 交互（所有功能共用）、C 下蹲、Q/1-9 表情、
      // Shift 跑、Space 跳、Esc 退出——**V 和 F 是空的**，V 取 Voice 更直观。
      //
      // 为什么"挑最近的"而不是"对谁播"：需求原话是"靠近之后选取靠近那一个人放出来"。
      // 语音和气泡一样是**空间事件**（`Intent` 里没有接收者），所以这里只按距离挑，
      // 不做"指定目标"——那正是用户明确否掉的方向。
      {
        const onVoiceKey = (event: KeyboardEvent): void => {
          if (event.code !== 'KeyV' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          const target = event.target as HTMLElement | null;
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
          if (document.querySelector('#aio-phone[data-open="true"]') || document.body.hasAttribute('data-hud-modal')) return;
          const me = world.getActor(heroId);
          const pick = pickNearestVoice(world, me?.transform.p ?? [0, 0, 0], world.now);
          if (!pick) {
            subtitles.push('语音', '附近没有可播放的语音');
            return;
          }
          if (!voicePlayer.play(pick)) return;
          lastVoicePick = { id: pick.id, name: pick.name, url: pick.url, dist: pick.dist };
          // 一行小字：谁在说什么。没有转写文本就只写"谁在说话"。
          lastVoiceSubtitle = `${pick.name}：${pick.text && pick.text.length > 0 ? pick.text : '（语音）'}`;
          subtitles.push(pick.name, pick.text && pick.text.length > 0 ? pick.text : '（语音）');
        };
        window.addEventListener('keydown', onVoiceKey, true);
        unbindVoiceKey = () => window.removeEventListener('keydown', onVoiceKey, true);
      }

      // 键盘 E / 鼠标左键单击角色 → 交互。射线拾取需要 camera + scene，
      // 都在这个作用域里，所以在这里绑（而不是在 interact/bind.ts 里 import three 的渲染器）。
      unbindInteract = bindInteract({
        player,
        canvas: renderer.canvas,
        keyTarget: window,
        pickEntity: (cx, cy) => {
          const rect = renderer.canvas.getBoundingClientRect();
          return pickAvatarAt(camera.camera, renderer.scene, cx, cy, rect)?.id ?? null;
        },
      });
      console.info('[world] 交互接线就绪（E 坐/起，左键点角色切焦点）');

      // ── Agent 演示（默认 0 个，用 ?agents=N 开启）──
      //
      // 为什么默认关掉（2026-11-20 用户要求）：
      // 每个 Agent 都是完整角色（1 SkinnedMesh + 3 张贴图 + 41 骨骼 + 20 条动画），
      // 6 个 Agent = 约 18MB 显存 + 6 套骨骼动画每帧计算，且会把画面塞满、看不清玩家。
      // v0.1 的验收目标是"一个人能在真物理世界里正常走、跳、坐"，Agent 是演示项不是必需项。
      //
      // 代码全部保留（M9 的 629 条测试仍绿），只是默认不加载：
      //   ?agents=6  → 恢复 6 Agent 演示
      //   ?agents=3  → 3 个
      // 这样做的好处：验收/录片按需开启，不浪费已完成的 M9 工作，也不吃显存。
      const agentCount = readAgentCount();
      if (agentCount > 0) {
        agentDemo = startAgentDemo({
          world,
          RAPIER: ns,
          physics,
          room,
          count: agentCount,
          onEmote: (id, clip) => {
            if (id.startsWith('npc/')) agentAvatars?.playOneShot(id, clip);
          },
          emoteDurationMs: (id, clip) => id.startsWith('npc/') ? agentAvatars?.clipDurationMs(id, clip) : undefined,
        });
      }

      // 化身：把 Agent 实体映射成场景里的可见角色。
      // Agent 默认为 0（`?agents=N` 才开），此时不建 avatar 层，省掉整块显存与每帧开销。
      const avatarRuntimes = [...(agentDemo?.runtimes ?? []), ...(greetDemo?.runtimes ?? [])];
      if (avatarRuntimes.length > 0) {
        agentAvatars = await AgentAvatars.create(
          {
            scene: renderer.scene,
            world,
            hudContainer: container,
            shadows: renderer.tier.shadows,
            agents: avatarRuntimes.map((rt) => {
              const actor = world.getActor(rt.id);
              return {
                id: rt.id,
                name: actor?.name ?? rt.id,
                tint: actor?.tint ?? 'tint-0',
              };
            }),
          },
          renderer.renderer,
        );
      }
      installGreetDebug();
      installScheduleDebug();

      // ── Agent 网关桥接（2026-12-01，交接 §3 P0「最后一公里」）──
      //
      // 为什么挂在 agentDemo 上而不是自己建 AgentSystem：
      // `buildDemoAgents(0)` 会抛 RangeError（count 必须 ≥1），所以"没有 Agent"时
      // 世界里根本没有 AgentSystem 实例。桥接必须复用**已经存在**的那一个，
      // 否则要么再造一套（两份内核互相看不见），要么改 demo 的契约（不归这轮）。
      // 结论：`?bridge=…` 必须与 `?agents=N≥1` 同时给，否则桥接不启动并打印原因。
      //
      // 为什么 avatar 用轮询而不是事件：`BridgeEvent` 里没有 join 事件（那份实现
      // 只报 open/close/op 等），而新进场的 Agent 需要一个可见化身。
      // 每 500ms 对一次 `system.listAgentIds()` 与已有化身，代价可忽略、也不需要改桥接。
      const bridgeCfg = readBridgeConfig();
      if (bridgeCfg) {
        if (!agentDemo) {
          console.warn('[bridge] 给了 ?bridge= 但没有 AgentSystem：请同时加 ?agents=1（≥1）。桥接未启动。');
        } else {
          const bridgeSystem = agentDemo.system;
          const knownAvatars = new Set<string>(avatarRuntimes.map((rt) => rt.id));
          const syncAvatars = (): void => {
            for (const id of bridgeSystem.listAgentIds()) {
              if (knownAvatars.has(id)) continue;
              knownAvatars.add(id);
              const actor = world.getActor(id);
              const spec = { id, name: actor?.name ?? id, tint: actor?.tint ?? 'tint-0' };
              if (agentAvatars) {
                void agentAvatars.add(spec).catch((err) => {
                  console.warn('[bridge] 新 Agent 化身创建失败', err);
                });
              } else {
                // 启动时 0 个化身 → 没有 AgentAvatars 实例。这里惰性建一个，
                // 否则"Agent 进了世界但画面上什么都没有"。
                void AgentAvatars.create(
                  { scene: renderer.scene, world, hudContainer: container, shadows: renderer.tier.shadows, agents: [spec] },
                  renderer.renderer,
                ).then((created) => {
                  if (!created) return;
                  agentAvatars = created;
                  agentAvatars.resize(renderer.cssWidth, renderer.cssHeight);
                  console.info('[bridge] 惰性创建 Agent 化身层');
                }).catch((err) => console.warn('[bridge] 惰性化身层创建失败', err));
              }
            }
          };
          npcSystem = new NpcSystem(world, bridgeSystem, (id, clip) => agentAvatars?.hasClip(id, clip) ?? false);
          if (city) {
            walkObstacles = new CityWalkObstacles(renderer.scene, physics.world, ns, () => agentBridge?.refreshWalkObstacles());
          }
          const bridge = new AgentBridge({
            system: bridgeSystem,
            npcs: npcSystem,
            actors: world,
            // 下行事件源：订阅 actor:say / actor:voice，把"有人说话"推给网关（2026-12-02）。
            // 用 `world.events`（World 的事件总线），所有说话——真人、Agent、NPC——都走它。
            events: world.events,
            worldName: city?.sceneKey ?? 'demo',
            // `city.data` 已含 bounds/buildings/navLandmarks/roads，寻路直接用它（2026-12-02）。
            ...(city ? { city: city.data } : {}),
            ...(walkObstacles ? { walkObstacles: () => walkObstacles?.list() ?? [] } : {}),
            ...(agentAvatars ? { avatars: agentAvatars } : {}),
            agentEye: (entityId) => renderAgentEye(entityId, {
              renderer: renderer.renderer,
              scene: renderer.scene,
              camera,
              actors: world,
              roots: (id) => agentAvatars?.roots().find((root) => root.name === `avatar:${id}`),
            }),
            onJoined: syncAvatars,
            onLeft: (id) => {
              knownAvatars.delete(id);
              agentAvatars?.remove(id);
            },
            onEvent: (e) => {
              if (e.type === 'open') {
                console.info('[bridge] 已连上网关', e.url);
                syncAvatars();
              } else if (e.type === 'close') {
                console.info('[bridge] 与网关断开', `code=${e.code}`, `retry=${e.willRetry}`);
              } else if (e.type === 'error') {
                console.warn('[bridge]', e.message);
              }
            },
          });
          npcSystem.setRoute((id, point) => bridge.npcRoute(id, point));
          agentBridge = bridge;
          bridge.connect(bridgeCfg.url, bridgeCfg.token);
          bridgeAvatarTimer = window.setInterval(syncAvatars, 500);
          // 验收口：让 E2E 能确认"Agent 说的话真的显示成了气泡"（画面层，不是数据层）。
          // 只在 `?bridge=` 时挂，静态站上不存在，零副作用。
          (window as unknown as { __bridgeDebug?: unknown }).__bridgeDebug = {
            avatars: () => agentAvatars?.debug() ?? [],
            bubbleCount: () => agentAvatars?.debug().reduce((n, v) => n + v.bubbles, 0) ?? 0,
            connected: () => agentBridge?.connected ?? false,
            ...(import.meta.env.DEV && new URLSearchParams(location.search).get('routeObstacles') === '1' && walkObstacles ? {
              placeWalkObstacle: (input: CityWalkObstacleInput) => walkObstacles?.place(input),
              removeWalkObstacle: (id: string) => walkObstacles?.remove(id),
            } : {}),
            // 语音验收口：最近一次按 V 挑中了谁、字幕写了什么。
            voiceDebug: () => ({ lastPick: lastVoicePick, lastSubtitle: lastVoiceSubtitle, playing: voicePlayer.playing }),
            // 诊断口：当前世界里每个 actor 的语音状态（含 until 与 world.now），
            // 用来区分"没写进去"和"写进去了但过期了"。
            voices: () => ({
              now: world.now,
              actors: world.listActors().map((a) => ({
                id: a.id,
                name: a.name,
                voice: a.voice ? { url: a.voice.url, until: a.voice.until, expired: !(a.voice.until > world.now) } : null,
              })),
            }),
            // 验收口：让"玩家"说一句话（走 world.say，与真人按 E 说话同一条路径）。
            // 用来证明"真人说话 → 桥接推 heard"这条链，而不是只测 Agent 自己说话。
            sayAsPlayer: (text: string) => world.say(heroId, text, 4000),
          };
          console.info('[bridge] Agent 网关桥接已启动', bridgeCfg.url);
        }
      }

      if (agentAvatars) {
        agentAvatars.resize(renderer.cssWidth, renderer.cssHeight);
        // HUD 尺寸跟随 canvas（与相机 aspect 同一个 resize 事件源）
        const prevResize = renderer.events.resize;
        renderer.events.resize = (w, h) => {
          prevResize?.(w, h);
          agentAvatars?.resize(w, h);
        };
        console.info(`[world] ${agentAvatars.count} 个 Agent 化身就绪`);
      }

      // ── 玩家真化身（替换占位胶囊）──
      // 复用同一个 AssetLoader（资产已缓存，不会重复下载/解码）。
      // 不染色：用原始材质，靠位置与朝向区分"哪个是我"（相机始终跟着自己）。
      try {
        const loader = new AssetLoader();
        const loaded = await loader.loadAvatar(WHALEGIRL, renderer.renderer);
        const root = await instantiateAvatar(loaded.template);
        root.name = `avatar:${heroId}`;
        if (USE_TINT) applyTint(root, '#f2f5fa');
        root.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = renderer.tier.shadows;
          m.receiveShadow = renderer.tier.shadows;
        });

        const mixer = new THREE.AnimationMixer(root);
        const animator = new AvatarAnimator(heroId);
        animator.bind(mixer, loaded.clips, ANIM_CLIP_ALIAS);

        const actor = world.getActor(heroId);
        const p = actor?.transform.p ?? [0, 0, 0];
        root.position.set(p[0], p[1], p[2]);
        renderer.scene.add(root);

        // 占位胶囊退场
        placeholder.removeFromParent();
        placeholder.geometry.dispose();
        (placeholder.material as THREE.Material).dispose();

        heroAvatar = { root, animator, mixer };
        loader.dispose();
        console.info('[world] 玩家化身就绪');
        bootDone();
      } catch (err) {
        // 玩家化身失败不该让世界崩：占位胶囊继续用，画面仍有"我"
        console.error('[world] 玩家化身加载失败，保留占位胶囊', err);
        bootDone();
      }

      // ── 网络深圳 · 玩家模型选择（紧急需求 2026-11-30）──
      // 清单 `assets/characters/models.json` 只是 UI 元数据（名字/标签/备注）；
      // **能不能选由 registry 里有没有同 key 资产决定**：没资产的一律置灰，点了回失败。
      // 换模型只换渲染层（root/mixer/animator），不动物理胶囊——与首屏"只换渲染层"同一条纪律。
      const switchHeroModel = async (key: string): Promise<boolean> => {
        const entry = findAsset(key) ?? dynamicModels.get(key);
        if (!entry) return false;
        if (heroModelKey === key && heroAvatar) return true;
        const loader = new AssetLoader();
        try {
          const loaded = await loader.loadAvatar(entry, renderer.renderer);
          const root = await instantiateAvatar(loaded.template);
          root.name = `avatar:${heroId}`;
          if (USE_TINT) applyTint(root, '#f2f5fa');
          root.traverse((o) => {
            const m = o as THREE.Mesh;
            if (!m.isMesh) return;
            m.castShadow = renderer.tier.shadows;
            m.receiveShadow = renderer.tier.shadows;
          });
          const mixer = new THREE.AnimationMixer(root);
          const animator = new AvatarAnimator(heroId);
          animator.bind(mixer, loaded.clips, ANIM_CLIP_ALIAS);
          const previous = heroAvatar;
          const position = previous ? previous.root.position.clone() : new THREE.Vector3();
          const rotation = previous ? previous.root.rotation.y : 0;
          root.position.copy(position);
          root.rotation.y = rotation;
          renderer.scene.add(root);
          heroAvatar = { root, animator, mixer };
          heroModelKey = key;
          if (previous) {
            // 几何/材质来自资产缓存（共享），这里只摘掉旧根、停它的 mixer，**不 dispose 几何**。
            previous.mixer.stopAllAction();
            previous.root.removeFromParent();
            previous.mixer.uncacheRoot(previous.root);
          }
          return true;
        } finally {
          loader.dispose();
        }
      };

      // 清单只说"该去哪找文件"；**文件真在不在**要探一次（HEAD），在才登记成动态资产。
      // 这样用户把 claude.glb / deepseek.glb 丢进 world/assets/characters/ 就能直接选，不用改代码。
      const dynamicModels = new Map<string, AssetEntry>();
      const probeModel = async (key: string, url: string): Promise<AssetEntry | null> => {
        try {
          const absolute = new URL(url, location.href).href;
          const head = await fetch(absolute, { method: 'HEAD' });
          if (!head.ok) return null;
          const bytes = Number(head.headers.get('content-length') ?? 0) || 0;
          if (bytes <= 0) return null;
          return {
            key, url, bytes, sha256: '', kind: 'character',
            source: `用户导出模型（${url}），运行时按 HEAD 探测登记`,
            license: '自有（AIO 项目所有）',
          } as AssetEntry;
        } catch {
          return null;
        }
      };

      void (async () => {
        try {
          const response = await fetch(new URL('assets/characters/models.json', location.href).href);
          const raw = response.ok ? await response.json() : null;
          const list = Array.isArray((raw as { models?: unknown })?.models)
            ? ((raw as { models: Array<Record<string, unknown>> }).models)
            : [];
          const models: Array<{ key: string; name: string; tag?: string; note?: string; available: boolean }> = [];
          for (const item of list) {
            const key = typeof item?.['key'] === 'string' ? String(item['key']) : '';
            const name = typeof item?.['name'] === 'string' ? String(item['name']) : '';
            if (!key || !name) continue;
            const url = typeof item['url'] === 'string' ? String(item['url']) : '';
            let available = Boolean(findAsset(key));
            if (!available && url) {
              const probed = await probeModel(key, url);
              if (probed) { dynamicModels.set(key, probed); available = true; }
            }
            models.push({
              key, name,
              tag: available ? '可选' : (typeof item['tag'] === 'string' ? String(item['tag']) : undefined),
              note: typeof item['note'] === 'string' ? String(item['note']) : undefined,
              available,
            });
          }
          if (!models.length) return;
          const missing = models.filter(model => !model.available).length;
          modelPicker = mountModelPicker({
            models,
            current: heroModelKey,
            hint: missing === models.length
              ? '两个模型文件还没放进 assets/characters/；当前先用默认形象（鲸鱼娘）。放进去刷新即可选择。'
              : '在网络深圳里用哪个角色走动。带「待上传」的是还没把模型文件放进 assets/characters/。',
            onSelect: key => switchHeroModel(key),
          });
          if (import.meta.env.DEV) {
            (window as unknown as { __modelPickerDebug?: unknown }).__modelPickerDebug = {
              read: () => ({
                ...modelPicker?.state,
                models,
                heroModel: heroModelKey,
                avatar: heroAvatar ? 'ready' : 'placeholder',
              }),
              open: () => modelPicker?.open(),
              select: (key: string) => switchHeroModel(key),
            };
          }
        } catch (error) {
          console.warn('[model-picker] 模型清单加载失败（不阻塞世界）', error);
        }
      })();

      // HUD 每帧渲染（CSS2D 需要显式 render）
      renderer.onFrame(() => {
        if (agentAvatars) agentAvatars.renderHud(camera.camera);
      });

      // 把"谁在说话"接到 HUD 气泡上：world 的 actor:say 事件是唯一来源
      world.events.on('actor:say', ({ id, text }) => {
        agentAvatars?.say(id, text);
        subtitles.push(agentAvatars?.debug().find((a) => a.id === id)?.name ?? '角色', text);
        bubblesSeen += 1;
      });

      // ── Agent 探针（仅 dev）：给 tools/smoke-agents.mjs 与 verify-locomotion-live 读 ──
      // 验收要证的是"场景里真的有 6 个可见角色在动"，不是"实体表里有 6 个 id"，
      // 所以同时暴露 avatarCount（场景里实际挂上的根节点）与 agents（位置/动画状态）。
      //
      // 另外必须暴露**玩家**（p:*）——早先只暴露了 6 个 Agent，导致
      // lead 的 verify-locomotion-live.mjs 读不到玩家位置、拿不到 walk 位移（dist: -1），
      // 看起来像"WASD 没通"。这是探针缺字段，不是功能坏。
      if (import.meta.env.DEV) {
        const api = {
          read(): Record<string, unknown> {
            const avatars = agentAvatars?.debug() ?? [];
            const heroActor = world.getActor(heroId);
            const hp = heroActor?.transform.p ?? null;
            return {
              avatarCount: agentAvatars?.count ?? 0,
              agents: avatars,
              // 玩家状态：验收脚本用它验证 WASD / 跳跃 / 朝向
              hero: hp
                ? {
                    id: heroId,
                    // transform.p 是**胶囊中心**；feetY 才是脚底（渲染用的那个值）
                    pos: [round2(hp[0]), round2(hp[1]), round2(hp[2])],
                    feetY: round2(feetYFromCenter(hp[1])),
                    anim: heroAvatar?.animator.state ?? heroActor?.anim ?? 'idle',
                    grounded: !(heroAnimFromPhysics === 'jump' || heroAnimFromPhysics === 'fall'),
                    // 水平速度：由渲染层按位移差分算出（物理的 vx/vz 是 private）
                    speed: heroAvatar ? lastHeroSpeed : 0,
                  }
                : null,
              // 兼容别名：lead 的 verify-locomotion-live.mjs 读的是 `players` 数组。
              // 保留 `hero` 单数形式是因为它语义更清楚（只有一个玩家）；
              // `players` 数组形式让既有脚本不用改。两者指向同一份数据。
              players: hp
                ? [
                    {
                      id: heroId,
                      pos: [round2(hp[0]), round2(hp[1]), round2(hp[2])],
                      feetY: round2(feetYFromCenter(hp[1])),
                      anim: heroAvatar?.animator.state ?? heroActor?.anim ?? 'idle',
                      grounded: !(heroAnimFromPhysics === 'jump' || heroAnimFromPhysics === 'fall'),
                      speed: heroAvatar ? lastHeroSpeed : 0,
                    },
                  ]
                : [],
              bubblesSeen,
              activeBubbles: avatars.length > 0 ? avatars[0]!.bubbles : 0,
              worldActors: world.actorCount,
              physicsSteps,
              tick: world.tickCount,
            };
          },
        };
        (window as unknown as { __agentDebug: typeof api }).__agentDebug = api;
      }

      // ── M10 交互探针（仅 dev）：给 tools/verify-interact.mjs 读 ──
      // 验收要证的是"走近椅子按 E 真的坐下了"，而不是"实体表里有个 sitting 字段"。
      // 所以探针同时暴露：真实距离、真实位置、真实箱子位移。
      // 自动走位只填 readMove() 的返回值，位移仍然由物理算——不伪造结果。
      if (import.meta.env.DEV && player) {
        const probe = createInteractProbe({
          world,
          player,
          seats: room.seats,
          readPropPositions: () =>
            physics
              ? physics.roomProps.map((p) => {
                  const t = p.body.translation();
                  return [t.x, t.y, t.z] as [number, number, number];
                })
              : [],
          setAutoMove: (m) => {
            autoMove = m;
          },
          camera: camera.camera,
          scene: renderer.scene,
          canvas: renderer.canvas,
        });
        (window as unknown as { __interactDebug: typeof probe }).__interactDebug = probe;
      }
    } catch (err) {
      // 物理起不来不该让整个世界白屏：渲染继续，只是没有物理。
      if (city) {
        renderer.stop();
        showBootError(err);
      } else {
        console.error('[world] 物理初始化失败，以降级模式继续（无碰撞）', err);
      }
    }
  })();

  const heroPos = new THREE.Vector3(0, 0, 0);
  if (import.meta.env.DEV) {
    (window as unknown as { __mainlineDebug?: unknown }).__mainlineDebug = {
      read: () => ({
        mode: mainlineMode,
        buildingId: MAINLINE_ROOM_BUILDING,
        spawned: !mainlineSpawnPending,
        interior: (window as unknown as { __worldDebug?: { read?: () => { interior?: unknown } } }).__worldDebug?.read?.().interior ?? null,
        money: mainline?.state.money ?? null,
        mood: mainline?.state.mood ?? null,
        day: mainline?.day ?? null,
        week: mainline?.week ?? null,
        hour: mainline?.hour ?? null,
        home: mainline?.state.home ?? null,
        elapsed: mainline?.state.elapsedRealSeconds ?? null,
        arrears: mainline?.state.arrears ?? null,
        rentNotice: mainline ? weeklyRentNotice(mainline, mainline.state.elapsedRealSeconds) : null,
        lifeHeader: mainline ? lifeCardHeader(mainline, mainline.state.elapsedRealSeconds) : null,
      }),
      advanceDays: (days: number) => {
        if (!mainline) return null;
        mainline.advance(Math.max(0, days) * GAME_DAY_REAL_SECONDS);
        return mainline.state.elapsedRealSeconds;
      },
      choose: (choice: 'stock' | 'haggle', roll = 0.5) => (
        mainline ? resolveHuaqiangbei(mainline, choice, roll) : null
      ),
    };
  }
  /** 玩家上一帧的水平速度（m/s），调试探针用。 */
  let lastHeroSpeed = 0;
  /** M10 焦点注视点（复用同一个向量，避免每帧 new）。 */
  const focusPoint = new THREE.Vector3();
  /** 上一帧的焦点实体 id（用于只在目标**变化**时重置相机缓动）。 */
  let lastFocusId: string | null = null;
  let alpha = 0;

  // ── 6 Agent 演示（M9 接线，D5 验收的核心）──
  // 时机：物理就绪后再启动。因为 AgentSystem 需要 CharacterController（胶囊），
  // 而控制器要绑到 PhysicsWorld 上；物理没就绪时启动会得到 6 个"无物理模式"的 Agent
  // （意图被消费但角色不动），表现为"有 6 个 id 但没有 6 个角色"。
  // 句柄已在上面声明，这里只是占位说明；实际赋值在物理 IIFE 里。

  // 资产探针（仅 dev）：给 tools/measure-assets.mjs 读
  if (import.meta.env.DEV) {
    installAssetProbe(renderer);
  }
  if (import.meta.env.DEV) {
    (window as unknown as { __easterDebug?: unknown }).__easterDebug = {
      read: () => ({
        scene: city?.sceneKey ?? null,
        desktop: renderer.tier.kind === 'desktop',
        bridge: sunsetPoint ? {
          x: sunsetPoint.x, y: sunsetPoint.y, z: sunsetPoint.z,
          yaw: sunsetPoint.yaw, durationMs: SUNSET_DURATION_MS, line: SUNSET_LINE,
        } : null,
        spring: spring ? { center: spring.center, radius: spring.radius, height: spring.height } : null,
        sunset: sunsetTick,
        wave: waveTick,
      }),
      enterBridge: (): boolean => {
        if (!sunsetPoint || !heroController) return false;
        const y = sunsetPoint.y + CAPSULE_CENTER_HEIGHT + 0.05;
        heroController.teleport(sunsetPoint.x, y, sunsetPoint.z);
        const hero = world.getActor(heroId);
        world.updateActor(heroId, {
          transform: { p: [sunsetPoint.x, y, sunsetPoint.z], r: hero?.transform.r ?? [0, 0, 0, 1] },
          anim: 'idle', animPhase: 0,
        });
        return true;
      },
      forceWave: (): void => {
        if (!city || !spring) return;
        waveOverride = { active: true, front: 0.55, gain: 1 };
        waveOverrideUntil = performance.now() + 2500;
        waveTick = waveOverride;
        city.setSpringWave(spring.center, spring.radius, spring.height, waveTick);
      },
    };
  }

  // ═══════════ [MEMORIAL-ADAPTER] 嘉好食坊后厨：停留层 ═══════════
  //
  // 只有纪念房间挂这一块。默认房间与街区逐字节不变（`memorial` 恒为 null）。
  //
  // 这一块做的事很少，刻意如此：
  // 1. 进门一张说明（14 秒后自己走开，关掉不再来）；
  // 2. 走到某件东西旁边，出现一句话（无计数、无已读、无按键）；
  // 3. 灶火在烧（点光微闪）。
  //
  // 没有的：任务、收集、进度、奖励、背景音乐、成就。
  // 理由写在 `interact/memorial.ts` 的文件头，并由它的单测机械地守着。
  let memorial: MemorialUi | null = null;
  let kitchenLights: KitchenLighting | null = null;
  /** 当前显示的那条事实 id（滞回用）。 */
  let activeFactId: string | null = null;
  /** 到场说明是否已经被关掉（关掉就不再显示）。 */
  let arrivalDismissed = false;
  /** 到场说明是否已经弹过（只弹一次，且要等世界真的能操作）。 */
  let arrivalShown = false;
  let propLayer: PropLayer | null = null;
  /** 排队的传送（调试口用；下一个物理步执行）。 */
  let pendingTeleport: { x: number; z: number } | null = null;

  if (isMemorialRoom) {
    // 室内光照：把 Room.lights 真的落到场景，并压掉从没有投影的天花板漏进来的室外日光。
    // 必须在 renderer 建好之后、第一帧之前 —— 否则会先闪一帧"晴天厨房"。
    kitchenLights = installKitchenLighting(renderer, room, {
      width: KITCHEN_WIDTH, length: KITCHEN_LENGTH, height: KITCHEN_HEIGHT,
    });
    memorial = mountMemorialUi(document, ARRIVAL_HOLD_MS);
    // **不在这里 showArrival**：这一行在加载画面期间执行，而加载实测 10–15 秒
    // （SwiftShader 下更久）。14 秒的展示时间会被加载吃掉，等人能操作时卡已经走了。
    // 改成第一帧"物理就绪"后再弹（见帧循环里的 arrivalShown 判断）。

    // 道具（10 件 GLB）：异步、不阻塞启动。失败只跳过那一件。
    // 这是 render-glb 那一侧的入口（`PropLayer` 只吃 Scene + 摆位表，不做场景判断）。
    propLayer = new PropLayer(renderer.scene, {
      baseUrl: './',
      onFailure: (failure) => console.warn('[kitchen] 道具跳过', failure.key, failure.message),
      // 上色：只对没有贴图的那几件生效（wok/steamer/notebook 自带贴图，跳过）。
      onLoaded: (prop) => applyPropColors(prop),
    });
    void propLayer.loadLod(KITCHEN_PROP_PLACEMENTS, 'near').then((result) => {
      console.info(`[kitchen] 道具 ${result.loaded.length} 件 / ${result.triangles} 三角面 / ${result.drawCalls} drawCall`);
      // 半身像：显式 opt-in（`?bust=1`）。摆在置物架前的走道边，
      // 面向走道——不挡住任何一句"走近的事实"，也不占灶台的位置。
      // 它不参与 `PROP_LOD_KEYS`（render-glb 那条线刻意排除），所以必须单独 load。
      if (readBustFlag()) {
        // 不走 `propLayer.load()`：它只认 `KITCHEN_PROPS`，而 LIANG_BUST 刻意不在那张表里
        // （真人模型不与锅碗瓢盆混表，防止被顺手塞进 LOD 档位）。理由见 kitchen-bust.ts。
        void loadBust(renderer.scene, { pos: [0.6, 0, -4.9], yaw: 0 })
          .then((r) => console.info(`[kitchen] 半身像已摆放（?bust=1）· ${Math.round(r.triangles)} 三角面`))
          .catch((err: unknown) => console.warn('[kitchen] 半身像加载失败（不影响房间）', err));
      }
    });

    // 调试口：验收脚本与调机位时用（只在 DEV 挂，生产零影响）。
    if (import.meta.env.DEV) {
      (window as unknown as { __memorialDebug?: unknown }).__memorialDebug = {
        /** 读当前状态（验收脚本断言用）。 */
        read: () => ({
          room: room.name,
          memorialMounted: memorial !== null,
          arrivalVisible: memorial?.arrivalVisible ?? false,
          factText: memorial?.factText ?? null,
          activeFactId,
          lights: kitchenLights?.points.length ?? 0,
          props: propLayer?.count ?? 0,
          propFailures: propLayer?.failures.map((f) => `${f.key}: ${f.message}`) ?? [],
          camera: {
            yaw: camera.currentYaw, pitch: camera.currentPitch,
            distance: camera.currentDistance,
            y: camera.camera.position.y,
          },
        }),
        /**
         * 把角色传送到某处（仅 DEV）。
         *
         * 为什么需要：软件渲染（SwiftShader）下这间屋子只有 3–10fps，
         * 键盘走位在验收脚本里不可靠——物理一帧走 1/60 秒，而一帧要 100–300ms，
         * 按 2 秒 W 只能移动几十厘米。用传送点验证"走近会不会出现那句话"，
         * 测的是同一套 `nearestFact` + `memorial.setFact` 路径，只是跳过走位。
         *
         * 传送走 `heroController.teleport()`（物理层提供的正式入口），
         * 不是直接写 transform —— 直接写会和刚体脱节，表现为下一帧弹回原地。
         */
        teleport: (x: number, z: number): boolean => {
          if (!heroController) return false;
          // **排队到下一个物理步**里执行，不能在这里直接 teleport。
          //
          // 为什么：`PlayerController.step()` 每个物理步都会 `c.update()` →
          // `writeTransform()`，把实体表位置**重写**成物理算出来的值。
          // 在帧循环之外直接调 `heroController.teleport()` 会被下一个物理步覆盖回去，
          // 表现为"传送了但人还在原地"（实测踩过：heroPos 显示已传送，
          // 但 activeFactId 一直是 null，因为下一帧就被拉回出生点）。
          //
          // 排队到步里做，顺序就是 teleport → update → writeTransform，
          // update 读的是刚传送后的位置，于是不会回弹。
          pendingTeleport = { x, z };
          return true;
        },
        /** 调机位（不移动角色）。用来找"一眼就认出这是后厨"的角度。 */
        camera: (yaw: number, pitch: number, distance: number, lookHeight?: number): void => {
          camera.setYaw(yaw);
          camera.setPitch(pitch);
          camera.setDistance(distance);
          if (lookHeight !== undefined) camera.setLookHeight(lookHeight);
        },
      };
    }
  }

  renderer.onFrame((frameDt) => {
    // 本帧物理耗时要逐帧归零，否则面板会显示"自启动以来的总和"（第一个坑）
    framePhysicsMs = 0;

    // T-140：主线模式出生在岗厦单间。角色刚体没好时 startInsideInterior 返回 false（房间已建），
    // 下一帧重试；成功前不做别的出生动作，避免"人在街上、状态里却在房间"。
    if (mainlineSpawnPending && city?.sceneKey === 'futian') {
      if (city.startInsideInterior(MAINLINE_ROOM_BUILDING)) {
        mainlineSpawnPending = false;
        console.info('[world] 主线模式：出生在岗厦村出租屋');
      }
    }

    // ── [MEMORIAL-ADAPTER] 停留层每帧：灶火闪烁 + 走近的一句话 ──
    // 放在物理步进之前：这一段只读 heroPos（上一帧的位置），不写任何物理状态，
    // 所以早一帧晚一帧都不影响判定，而放前面能让"走进去那句话"在同一帧出现。
    if (memorial) {
      // 到场说明：等**物理就绪**（人真的能站、能走）之后才弹。
      // 在此之前是加载画面，弹了也没人看，14 秒的停留时间会被加载吃掉。
      if (!arrivalShown && !arrivalDismissed && physics !== null) {
        arrivalShown = true;
        if (shouldShowArrival(arrivalDismissed)) memorial.showArrival(MEMORIAL_ARRIVAL);
      }
      // 灶火微闪。返回值这里不用：它是给验收脚本读的（确认灯真的在动）。
      kitchenLights?.tick(performance.now());
      // 滞回：把当前那条传进去，站在两个触发圈之间时不会被旁边的东西打断。
      const fact = nearestFact([heroPos.x, heroPos.y, heroPos.z], MEMORIAL_FACTS, activeFactId);
      activeFactId = fact?.id ?? null;
      memorial.setFact(fact?.text ?? null);
      // 到场说明被关掉（Esc / × / 超时）后记下状态：`shouldShowArrival` 之后永远返回 false，
      // 所以即使某个分支再调一次 showArrival，也不会把它重新弹出来。
      //
      // ⚠ 必须判 `arrivalShown`：物理是异步就绪的，头几帧 `physics === null`，
      // 那时说明还没弹过（arrivalVisible 自然是 false）。不判就会在第二帧
      // 把 arrivalDismissed 永久置 true —— 说明卡再也弹不出来（实测踩过）。
      if (arrivalShown && !memorial.arrivalVisible) arrivalDismissed = true;
    }

    // 关键：dt 先交给 Clock（固定步长累加器），物理只吃 Clock 吐出的 1/60。
    // 渲染永远不直接喂物理，掉帧时物理会按 maxSteps 追步而不是变慢。
    //
    // 步进顺序（agent-system 实测过的契约，别改）：
    //   physics.step() → demo.tick() → world.tick()
    // demo.tick() 里的 writeTransform 读 body.translation()，那是**本步已结算**的位置。
    // 放 step 之前会读到上一步的位置，实体表永远慢一帧（实测滞后 0.0367m = 2.2m/s × 1/60）。
    //
    // P 键暂停物理（M11）：**只跳过 physics.step()**，agentDemo.tick() 与 world.tick()
    // 照常跑。理由——面板要能回答"物理停了画面还在动吗"，所以暂停的语义是
    // "刚体不再被求解"，不是"整个世界冻结"。若把 world.tick 也停掉，
    // 调试面板的 fps 数字会一起冻住，看不出渲染是否正常。
    const info = clock.runSteps(frameDt, (fixedDt) => {
      // 调试传送（`__memorialDebug.teleport`）：必须在所有控制器 update **之前**，
      // 否则这一步的 update 会从旧位置算位移，把人拉回去。
      // 放在 runSteps 回调最开头，所以与 bike/player/降级三条分支都无关。
      if (pendingTeleport) {
        const t = pendingTeleport;
        pendingTeleport = null;
        heroController?.teleport(t.x, CAPSULE_CENTER_HEIGHT + 0.05, t.z);
      }

      // 玩家控制器必须在 physics.step() **之前** update：
      // controller.update() 设的是 setNextKinematicTranslation（下一步生效），
      // 放 step 之后就晚一帧（实测滞后 0.0367m = 2.2m/s × 1/60）。
      //
      // M10 之后这里交给 PlayerController.step()：它内部做的是同一件事
      // （controller.update → writeTransform），但多了一层"坐着时方向位清零、
      // **仍然**喂物理"的门控。坐在椅子上不该让角色失去贴地/坡度校正。
      if (bike?.riding) {
        // 骑行中：玩家位置由 bike.fixedStep 每步传送到车座，不跑步行控制器。
        heroAnimFromPhysics = 'idle';
      } else if (player) {
        player.step(fixedDt);
        // 动画状态仍由物理给（坐下时 PlayerController 会覆盖成 'sit'）
        const a = world.getActor(heroId);
        if (a) heroAnimFromPhysics = a.anim as typeof heroAnimFromPhysics;
      } else if (heroController) {
        // 降级：M10 的 PlayerController 没装上（理论上不会，除非物理半途失败）
        const camF = horizontalize(camera.getForward());
        const camR = horizontalize(camera.getRight());
        const input = keyboard.sample(camF, camR);
        heroController.update(
          {
            dirX: input.dirX,
            dirZ: input.dirZ,
            run: input.run,
            jump: input.jump,
          },
          fixedDt,
        );
        // 写回实体表：渲染层只从 world 读，不碰物理内部。
        // writeTransform 收的是回调（t, anim）→ 由调用方决定怎么落到实体表。
        heroController.writeTransform((t, anim) => {
          heroAnimFromPhysics = anim;
          world.updateActor(heroId, {
            transform: t,
            anim,
            animPhase: 0,
          });
        });
      }

      if (bike) {
        bike.fixedStep(fixedDt, {
          throttle: Number(keyboard.isDown('forward')) - Number(keyboard.isDown('backward')),
          brake: keyboard.isDown('jump'),
          steer: Number(keyboard.isDown('right')) - Number(keyboard.isDown('left')),
          boost: keyboard.isDown('run'),
          blocked: Boolean(document.querySelector('#aio-phone[data-open="true"]')),
        });
      }
      if (physics && !physicsPaused) {
        const t0 = performance.now();
        physics.step(fixedDt);
        framePhysicsMs += performance.now() - t0;
        physicsSteps += 1;
      }
      if (schedule) stepSchedule();
      else stepGreeters(fixedDt);
      npcSystem?.tick(mainline?.hour);
      agentDemo?.tick();
      world.tick(fixedDt);
    });
    alpha = clock.alpha;

    // 化身更新用**渲染 dt**（动画/观感跟画面帧率走），位置仍从 world 读
    if (agentAvatars) {
      agentAvatars.update(frameDt, performance.now());
    }

    // 玩家化身：位置从 world 读（与 Agent 同一条数据源），朝向跟位移方向
    const actor = world.getActor(heroId);
    if (actor) heroPos.set(actor.transform.p[0], actor.transform.p[1], actor.transform.p[2]);
    const now = performance.now();
    if (greet && greetDemo && actor) {
      const positions = new Map(greetItems.map((item, index) => {
        const greeter = greetActor(index);
        // T-067：进楼/夜里的两人不可见，不能让玩家对着空气打招呼或同坐。
        const hidden = schedule?.isVisible(item.def.id) === false;
        return [item.def.id, (hidden
          ? [1e9, 1e9]
          : [greeter?.transform.p[0] ?? item.base[0], greeter?.transform.p[2] ?? item.base[2]]) as [number, number]];
      }));
      const tick = greet.tick([actor.transform.p[0], actor.transform.p[2]], positions, now);
      greetPrompt = tick.prompt;
      greetTarget = tick.target;
      const chat = greet.tickSitChat(
        [actor.transform.p[0], actor.transform.p[2]], positions, now, Boolean(player?.sitting),
      );
      if (chat.line) {
        const index = greetItems.findIndex(item => item.def.id === chat.line!.id);
        if (index >= 0) world.say(greetDemo.runtimes[index]!.id, chat.line.text, 4000);
      }
      if (chat.phase === 'choosing' && chat.choices.length === 2) {
        const [first, second] = chat.choices;
        if (chat.round !== sitChatShownRound || now > sitChatChoiceAt) {
          subtitles.push('回应', `${first!.key} ${first!.text}　${second!.key} ${second!.text}`);
          sitChatShownRound = chat.round;
          sitChatChoiceAt = now + 3500;
        }
        prompts.set('sit-chat', { key: '1/2', text: '回应', priority: 25 });
      } else {
        prompts.set('sit-chat', null);
      }
      for (const event of tick.events) {
        const index = greetItems.findIndex(item => item.def.id === event.id);
        if (index >= 0) world.say(greetDemo.runtimes[index]!.id, event.text, 4000);
      }
    } else {
      greetPrompt = null;
      greetTarget = null;
    }
    // [VEHICLES-ADAPTER] 出生 + 视觉同步（刚体在物理步里已结算）
    if (bike) {
      // 室内（岗厦小房间，地板 y≈-600）不生成电单车：否则它会生成在房间里并弹「骑上电单车」；
      // 走到室外（地面 y≈0）后再用首次拿到的坐标生成。
      if (!bikeSpawned && (heroPos.x !== 0 || heroPos.z !== 0) && heroPos.y > -50) {
        bike.spawn(heroPos.x, heroPos.z);
        bikeSpawned = true;
      }
      bike.sync(frameDt);
    }
    if (heroAvatar) {
      const hp = heroAvatar.root.position;
      const dx = heroPos.x - hp.x;
      const dz = heroPos.z - hp.z;
      // ⚠ y 要减掉胶囊中心高度：transform.p[1] 是胶囊中心，模型脚底在局部 y=0。
      // 不减会让玩家悬空 0.85m（与 Agent 同一个 bug，见 agent-avatars.ts 的注释）。
      heroAvatar.root.position.set(heroPos.x, feetYFromCenter(heroPos.y), heroPos.z);
      if (dx * dx + dz * dz > 1e-6) {
        // 物理侧约定 +Z 为前方，yaw = atan2(fx, fz)
        heroAvatar.root.rotation.y = Math.atan2(dx, dz);
      }
      const speed = Math.hypot(dx, dz) / Math.max(frameDt, 1e-6);
      lastHeroSpeed = speed;
      // 表情键（1-6）：一次性动作，播完由 animator 自己回落
      if (pendingEmote && heroAvatar.animator.hasClip(pendingEmote)) {
        heroAvatar.animator.playOneShot(pendingEmote);
        pendingEmote = null;
      }
      // grounded / verticalSpeed 从物理给的动画状态反推：
      // `CharacterController` 的 grounded/vy 是 private（physics-agent 的作用域），
      // 但它的 anim 是公开给渲染层的契约（'jump'/'fall' 即离地）。
      // 用契约而不是偷看私有字段，换实现也不会坏。
      const airborne = heroAnimFromPhysics === 'jump' || heroAnimFromPhysics === 'fall';
      // M10：坐着时传 sitting 位——状态机的优先级里 sit 高于 idle/walk，
      // 不传的话人会"坐在座位上站着"，这是 M10 最容易漏掉的一环
      // （位置对了、状态对了，但动画还是 idle）。
      heroAvatar.animator.update(
        {
          speed,
          grounded: !airborne,
          verticalSpeed: heroAnimFromPhysics === 'jump' ? 1 : heroAnimFromPhysics === 'fall' ? -1 : 0,
          sitting: player?.sitting === true || bike?.riding === true,
        },
        frameDt,
      );

      // ── 待机动作轮播 ──
      //
      // 放在 animator.update **之后**：要读更新后的状态才知道现在是不是 idle。
      // 只在"真的静止 + 当前 idle"时推进；走动/跳跃/坐下期间完全不干预。
      //
      // ⚠ 2026-11-20 撤掉了"待机动作轮播"（原 idle-cycle.ts）。
      // 用户否决的理由是对的，值得记下来防止再犯：
      //   用**上半身/头部**的轻动作做待机变体，会做出"一边跑一边点头思考"的混合姿势 ——
      //   因为 playOneShot 是叠加在状态机之上的，玩家中途开始走时上半身动作还在继续。
      //   现实中没有人这样走路。这个设计本身就是错的，不是参数没调好。
      //
      // 正确做法（如果将来还要做）：整身动作，且必须能被移动状态**立刻打断**。
      // 或者干脆不做 —— 修好动画权重之后，idle 本身就会动（实测 41 根骨骼有 8 根在动），
      // 角色并不"像假人"。先不要为不存在的问题加复杂度。
    }

    // ── M10：箱子位置从物理同步（每渲染帧一次，跟得上被推动的刚体）──
    // 绝不自己积分位置：那会和物理漂移，表现为"箱子被推走了但画面里的箱子还在原地"。
    if (propMeshes && physics) propMeshes.sync(physics.roomProps);

    // ── M10：座位高亮（玩家够得着时放大一点，提示"这里能按 E"）──
    if (seatMarkers && player) {
      seatMarkers.highlight(player.prompt.sit === 'can_sit' ? player.interactState.seatId : null);
    }
    if (player) {
      const sit = player.prompt.sit;
      prompts.set('seat', bike?.riding ? null : sit === 'can_sit' ? { key: 'E', text: '坐下', priority: 20 }
        : sit === 'can_stand' ? { key: 'E', text: '起身', priority: 20 } : null);
      prompts.set('greet', greetPrompt);
      if (vending) {
        vendingTarget = bike?.riding || player.sitting ? null
          : vending.nearest([heroPos.x, heroPos.y - CAPSULE_CENTER_HEIGHT, heroPos.z], 4);
        prompts.set('vending', vendingTarget
          ? { key: 'E', text: vendingTarget.prompt, priority: vendingTarget.priority } : null);
      }
    }
    // 附近的 AI 角色（4m 内、且没在看它）：提示可以点它切镜头。
    if (agentAvatars && player && !player.focusTarget) {
      const me = world.getActor(heroId)?.transform.p;
      let near: { name: string; d: number } | null = null;
      if (me) {
        for (const avatar of agentAvatars.debug()) {
          const d = Math.hypot(avatar.pos[0] - me[0], avatar.pos[2] - me[2]);
          if (d < 4 && (!near || d < near.d)) near = { name: avatar.name, d };
        }
      }
      prompts.set('agent', near ? { key: '左键', text: `看看 ${near.name}`, priority: 10 } : null);
    } else {
      prompts.set('agent', null);
    }
    // T-083：深圳湾桥日落——站在桥中点、黄昏、桌面档，镜头 5s 转向夕阳；中途走开就恢复。
    if (city && sunset) {
      sunsetTick = sunset.tick(
        [heroPos.x, heroPos.y - CAPSULE_CENTER_HEIGHT, heroPos.z],
        now,
        {
          sceneKey: city.sceneKey,
          lighting: renderer.getLightingState().current,
          desktop: renderer.tier.kind === 'desktop',
        },
      );
      if (sunsetTick.phase === 'start') {
        sunsetSaved = { yaw: camera.currentYaw, pitch: camera.currentPitch };
        if (sunsetTick.line) subtitles.push('彩蛋', sunsetTick.line);
      } else if ((sunsetTick.phase === 'turning' || sunsetTick.phase === 'end') && sunsetSaved) {
        camera.setYaw(sunsetSaved.yaw + shortAngle(sunsetSaved.yaw, sunsetTick.yaw) * sunsetTick.progress);
        camera.setPitch(sunsetSaved.pitch + (sunsetTick.pitch - sunsetSaved.pitch) * sunsetTick.progress);
      } else if (sunsetTick.phase === 'idle' && sunsetSaved && sunsetTick.progress === 0) {
        // 中途走开：BridgeSunset 取消这次彩蛋，镜头由 main 恢复（不能停在半转的位置）。
        camera.setYaw(sunsetSaved.yaw);
        camera.setPitch(sunsetSaved.pitch);
        sunsetSaved = null;
      }
    }
    // T-083：春笋夜间竖向波浪（只桌面档；B 亮窗 uniform，不新写 shader）。
    if (city && spring && renderer.tier.kind === 'desktop') {
      const lighting = renderer.getLightingState();
      const nightish = lighting.current === 'night' || lighting.target === 'night';
      waveTick = now < waveOverrideUntil && waveOverride
        ? waveOverride
        : (nightish ? springWavePhase(now) : { active: false, front: 0, gain: 0 });
      city.setSpringWave(spring.center, spring.radius, spring.height, waveTick);
    }
    // T-133：外卖——先把手机/DeliveryGame 接上，再写提示与进楼计时条（必须早于 prompts.tick）。
    ensureDeliveryGame();
    bindDeliveryUi();
    tickDelivery();
    // T-072：介绍牌提示（只有 4m 内才占提示条；跟坐下/打招呼/售货机/外卖同一条优先级规则）。
    plaqueTarget = plaque ? plaque.nearest([heroPos.x, heroPos.y, heroPos.z], 4) : null;
    prompts.set('plaque', plaqueTarget ? { key: 'E', text: plaqueTarget.prompt, priority: plaqueTarget.priority } : null);
    // T-073：拍照点提示（2m 内）；构图模式下 HUD 整体隐藏，不再写提示。
    photoTarget = !photoActive && photo ? photo.nearest([heroPos.x, heroPos.y, heroPos.z], PHOTO_REACH + 1) : null;
    // T-074：收集品提示（2.2m 内；坐着/骑行不提示，避免与车/座抢）。
    collectTarget = collect && !bike?.riding && !player?.sitting
      ? collect.nearest([heroPos.x, heroPos.y - CAPSULE_CENTER_HEIGHT, heroPos.z], 4)
      : null;
    // 拍照点与收集卡会落在同一地标门口：同优先级下按**谁更近**只留一个，避免 E 被另一个抢走。
    if (photoTarget && collectTarget) {
      const photoDistance = Math.hypot(heroPos.x - photoTarget.pos[0], heroPos.z - photoTarget.pos[2]);
      const collectDistance = Math.hypot(heroPos.x - collectTarget.pos[0], heroPos.z - collectTarget.pos[2]);
      if (photoDistance <= collectDistance) collectTarget = null;
      else photoTarget = null;
    }
    prompts.set('photo', photoTarget ? { key: 'E', text: PHOTO_PROMPT, priority: photoTarget.priority } : null);
    prompts.set('collect', collectTarget
      ? { key: 'E', text: collectTarget.prompt, priority: collectTarget.priority } : null);
    // T-135：主线时钟按真实秒推进（1 游戏日 = 16 分钟）；周租通知与生活卡挂在同一帧循环。
    if (mainline) {
      mainline.advance(frameDt);
      bindMainlineUi();
      syncMainlineNotes();
    }
    prompts.tick();
    subtitles.tick(performance.now());

    // ── M10：焦点缓动（渲染 dt，跟画面帧率走）──
    // PlayerController 维护纯逻辑进度；相机那边自己缓动注视点。
    // 两者同源同参数（1s），所以不会出现"进度走完了镜头还没到"。
    if (player) {
      player.tickFocus(frameDt);
      const target = player.focusTarget;
      if (target) {
        const ta = world.getActor(target);
        if (ta) {
          // 注视点用**脚底**高度（相机内部再加 lookHeight）
          focusPoint.set(
            ta.transform.p[0],
            ta.transform.p[1] - CAPSULE_CENTER_HEIGHT,
            ta.transform.p[2],
          );
          // ⚠ 只在**目标变化时**调 focusOn：它内部会把 focusT 重置成 0。
          // 每帧都调等于让相机缓动永远停在起点（实测：镜头完全不跟，进度条却走完了）。
          // 目标不变时只更新 focusTarget 的位置（人在走，镜头要跟住）。
          if (lastFocusId !== target) {
            camera.focusOn(focusPoint);
            lastFocusId = target;
          } else {
            camera.updateFocusTarget(focusPoint);
          }
        } else {
          // 目标离场了：自动回自己，不要锁在一个不存在的实体上
          camera.clearFocus();
          player.setFocus(null);
          lastFocusId = null;
        }
      } else if (lastFocusId !== null || camera.hasFocus) {
        camera.clearFocus();
        lastFocusId = null;
      }
    }

    // 相机用**渲染 dt** 跟随（不是物理 dt）：镜头观感要跟画面帧率走
    const overview = city?.isOverview ?? false;
    if (overview && !fly.active) {
      fly.active = true;
      fly.entryYaw = camera.currentYaw;
      fly.entryPitch = camera.currentPitch;
      fly.entryFov = camera.camera.fov;
      camera.setLook(fly.entryYaw, -0.42);
      fly.position.copy(camera.camera.position);
      fly.position.y = Math.max(fly.position.y + 360, 380);
      fly.velocity.set(0, 0, 0);
    } else if (!overview && fly.active) {
      camera.setLook(fly.entryYaw, fly.entryPitch);
      camera.camera.fov = fly.entryFov;
      camera.camera.updateProjectionMatrix();
      fly.active = false;
    }

    if (fly.active) {
      const yaw = camera.currentYaw, pitch = camera.currentPitch;
      const cosPitch = Math.cos(pitch);
      const lookDir = new THREE.Vector3(
        -Math.sin(yaw) * cosPitch,
        Math.sin(pitch),
        -Math.cos(yaw) * cosPitch,
      );
      const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
      const f = Number(keyboard.isDown('forward')) - Number(keyboard.isDown('backward'));
      const r = Number(keyboard.isDown('right')) - Number(keyboard.isDown('left'));
      const lift = Number(keyboard.isDown('jump')) - Number(keyboard.isDown('descend'));
      const boost = keyboard.isDown('run') ? 4 : 1;
      const speed = 28 * boost;
      const target = new THREE.Vector3()
        .addScaledVector(lookDir, f * speed)
        .addScaledVector(right, r * speed);
      target.y += lift * speed * 0.85;
      // 加速度阻尼而不是瞬移：起步/松键有一点滑行，像鸟不是像电梯。
      fly.velocity.lerp(target, 1 - Math.exp(-7 * Math.max(frameDt, 1 / 240)));
      fly.position.addScaledVector(fly.velocity, frameDt);
      fly.position.y = Math.max(2, fly.position.y);
      // 飞行边界按**场景 bounds** 算，不写死 ±7000。
      //
      // 为什么（2026-12-08 实测）：`-7000..7000` 是深圳单区时代的常数。
      // 梧桐山在 x≈16596、罗浮山在 x≈-84618——飞到那儿会被硬夹回 7000，
      // 相机瞬间跳到 9.6km 外，山已卸载，画面只剩天空
      // （实测截图"一片灰蓝天"就是这么来的）。
      //
      // 用 bounds 外扩 6km：足够飞到山外看轮廓，又不会飞到世界尽头。
      const flyLimit = city?.data.bounds
        ? Math.max(8000,
            Math.ceil(Math.max(...city.data.bounds.map((value) => Math.abs(value)))) + 6000)
        : 7000;
      fly.position.x = THREE.MathUtils.clamp(fly.position.x, -flyLimit, flyLimit);
      fly.position.z = THREE.MathUtils.clamp(fly.position.z, -flyLimit, flyLimit);
      camera.camera.position.copy(fly.position);
      camera.camera.lookAt(fly.position.clone().add(lookDir));
      // 加速时轻微拉 FOV，速度感来自视野而不是单纯把数字调大。
      const targetFov = boost > 1 ? 68 : 60;
      camera.camera.fov += (targetFov - camera.camera.fov) * (1 - Math.exp(-6 * frameDt));
      camera.camera.updateProjectionMatrix();
      // 飞行时瓦片流式跟随相机，不然飞两公里就飞出已加载的 3×3。
      city?.update(fly.position, camera.camera);
      // T-125：车流只躲"真的在开的车"；步行状态传 null。
      city?.setTrafficPlayerCar(bike?.riding ? bike.state.position[0] : null,
        bike?.riding ? bike.state.position[2] : undefined);
    } else {
      // T-073：构图模式下相机固定在预设机位，不跑第三人称跟随。
      if (!photoActive) camera.update(heroPos, frameDt);
      city?.update(heroPos, camera.camera);
    }
    void info;
  });

  renderer.start(camera.camera);

  // ── dev 构建才挂调试口（生产构建会被 Vite 的 define 摇掉） ──
  if (import.meta.env.DEV) {
    installDebug({
      renderer,
      camera,
      clock,
      world,
      get alpha() {
        return alpha;
      },
      physicsSteps: () => physicsSteps,
      // 化身数量：玩家（heroAvatar 就绪后才算）+ 6 个 Agent。
      // 用场景里真实挂上的根节点数，不是实体表里的 id 数——两者可能不一致，
      // 而验收要证的是"画面上有 N 个角色"。
      avatarCount: () => (heroAvatar ? 1 : 0) + (agentAvatars?.count ?? 0),
      agentCount: () => agentAvatars?.count ?? 0,
      getPhysics: () => physics,
      getHeroFacing: () => heroAvatar?.root.rotation.y ?? null,
      getHeroPlayingClips: () => heroAvatar?.animator.playingClips() ?? [],
      getOneShotState: () => {
        const a = heroAvatar?.animator;
        if (!a) return null;
        const d = a.debugOneShot();
        return {
          playing: d.playing,
          elapsed: d.elapsed,
          max: d.max,
          current: String(d.current),
          desired: String(d.desired),
        };
      },
      getAnimChain: () => {
        const c = heroController as unknown as { anim?: string } | null;
        return {
          actor: world.getActor(heroId)?.anim ?? '?',
          phys: String(c?.anim ?? '?'),
          fromPhysics: heroAnimFromPhysics,
          animator: heroAvatar?.animator.state ?? '?',
        };
      },
      getPhysState: () => {
        const c = heroController as unknown as
          | { anim?: string; grounded?: boolean; vy?: number; state?: string }
          | null;
        if (!c) return null;
        return {
          anim: String(c.anim ?? '?'),
          grounded: Boolean(c.grounded),
          vy: Number(c.vy ?? 0),
          state: String(c.state ?? '?'),
        };
      },
      getHeroHasClip: (n: string) => heroAvatar?.animator.hasClip(n) ?? false,
    });
  }

  // ── M11 调试面板（spec §6 M11）──
  // 守卫是两个**编译期字面量**：生产构建里 `DEV` 折叠成 false、`MODE` 折叠成
  // 'production'，整个分支连同下面那个 `import('./render/debug')` 一起被 Rollup 删掉，
  // 所以 `src/render/debug.ts` 连 chunk 都不会产出。
  // 反过来，只要这里出现任何"运行时才能求值再决定 import 谁"的写法，整块就会被保留。
  // 因此 `?debug=1` 的判断放在**被 import 的模块内部**（`shouldEnableDebugPanel`）。
  if (import.meta.env.DEV || import.meta.env.MODE === 'debug') {
    void (async () => {
      const { installDebugPanel, shouldEnableDebugPanel } = await import('./render/debug');
      const enabled = shouldEnableDebugPanel({
        isDev: import.meta.env.DEV,
        mode: import.meta.env.MODE,
        search: location.search,
      });
      if (!enabled) return;
      const h = installDebugPanel({
        renderer,
        camera,
        clock,
        world,
        getPhysics: () => physics,
        getRapier: () => rapierNs,
        getGrid: () => gridHelper,
        getFramePhysicsMs: () => framePhysicsMs,
        getPhysicsSteps: () => physicsSteps,
        isPhysicsPaused: () => physicsPaused,
        setPhysicsPaused: (v) => {
          physicsPaused = v;
        },
        container,
      });
      renderer.onFrame(() => h.tick(performance.now()));
      debugPanelDispose = () => h.dispose();
    })();
  }

  const app: WorldApp = {
    renderer,
    camera,
    clock,
    world,
    dispose() {
      debugPanelDispose?.();
      debugPanelDispose = null;
      // M10：先解绑事件（否则 dispose 后按 E 还会调到一个已废弃的控制器）
      unbindInteract?.();
      unbindInteract = null;
      unbindVoiceKey?.();
      unbindVoiceKey = null;
      voicePlayer.dispose();
      unbindGreet?.();
      unbindGreet = null;
      unbindSitChat?.();
      unbindSitChat = null;
      prompts.set('sit-chat', null);
      unbindVending?.();
      unbindVending = null;
      unbindDeliveryKey?.();
      unbindDeliveryKey = null;
      unbindPlaqueKey?.();
      unbindPlaqueKey = null;
      unbindPhotoKey?.();
      unbindPhotoKey = null;
      exitPhoto();
      unbindCollect?.();
      unbindCollect = null;
      if (collectVisual) {
        renderer.scene.remove(collectVisual.group);
        collectVisual.dispose();
      }
      collectVisual = null;
      collect = null;
      collectTarget = null;
      collectCards = [];
      delete (window as unknown as { __collectDebug?: unknown }).__collectDebug;
      delete (window as unknown as { __photoDebug?: unknown }).__photoDebug;
      if (plaqueVisual) {
        renderer.scene.remove(plaqueVisual.group);
        plaqueVisual.dispose();
      }
      plaqueVisual = null;
      plaque = null;
      plaqueList = [];
      plaqueTarget = null;
      delete (window as unknown as { __plaqueDebug?: unknown }).__plaqueDebug;
      deliveryEntryBar?.root.remove();
      deliveryEntryBar = null;
      deliveryGame = null;
      delete (window as unknown as { __deliveryDebug?: unknown }).__deliveryDebug;
      if (vendingVisual) {
        renderer.scene.remove(vendingVisual.group);
        vendingVisual.dispose();
      }
      vendingVisual = null;
      vending = null;
      vendingTarget = null;
      delete (window as unknown as { __vendingDebug?: unknown }).__vendingDebug;
      greetDemo?.dispose();
      greetDemo = null;
      agentAvatars?.dispose();
      agentAvatars = null;
      // 先断桥接再拆内核：桥接持有 system 引用，反过来会拿到已 dispose 的内核。
      if (bridgeAvatarTimer !== null) {
        window.clearInterval(bridgeAvatarTimer);
        bridgeAvatarTimer = null;
      }
      agentBridge?.dispose();
      agentBridge = null;
      walkObstacles?.dispose();
      walkObstacles = null;
      agentDemo?.dispose();
      agentDemo = null;
      bike?.dispose();
      bike = null;
      delete (window as unknown as { __greetDebug?: unknown }).__greetDebug;
      delete (window as unknown as { __scheduleDebug?: unknown }).__scheduleDebug;
      delete (window as unknown as { __easterDebug?: unknown }).__easterDebug;
      schedule = null;
      player?.dispose();
      player = null;
      seatMarkers?.dispose();
      seatMarkers = null;
      propMeshes?.dispose();
      propMeshes = null;
      autoMove = null;
      // [MEMORIAL-ADAPTER] 先拆道具与文字，再拆渲染器：顺序反了会让 dispose
      // 去访问已经被 renderer.dispose() 释放的 scene/材质。
      propLayer?.dispose();
      propLayer = null;
      memorial?.dispose();
      memorial = null;
      // 光照必须还回去：`installKitchenLighting` 改的是 renderer 自己的灯架，
      // 不还原的话同一页面上切到别的房间会继承"厨房的暗"。
      kitchenLights?.dispose();
      kitchenLights = null;
      city?.dispose();
      prompts.dispose();
      subtitleHistory.dispose();
      subtitles.dispose();
      delete (window as unknown as { __subtitleDebug?: unknown }).__subtitleDebug;
      hudTheme.dispose();
      delete (window as unknown as { __hudTheme?: unknown }).__hudTheme;
      delete (window as unknown as { __prompts?: unknown }).__prompts;
      delete (window as unknown as { __promptDebug?: unknown }).__promptDebug;
      renderer.dispose();
      camera.detachInput();
      // 物理可能是异步初始化失败/尚未完成，所以必须判空
      physics?.dispose();
      physics = null;
      world.reset();
    },
  };
  return app;
}

interface DebugDeps {
  renderer: WorldRenderer;
  camera: ThirdPersonCamera;
  clock: Clock;
  world: World;
  alpha: number;
  physicsSteps: () => number;
  /** 场景里的化身总数（玩家 + Agent）。验收脚本用它数角色，不靠截图。 */
  avatarCount: () => number;
  /** 仅 Agent 的化身数（不含玩家）。 */
  agentCount: () => number;
  /** 物理世界（避障验收时直接测射线用；未就绪时返回 null）。 */
  getPhysics: () => PhysicsWorld | null;
  /** 玩家化身朝向角（弧度）；未加载时 null。 */
  getHeroFacing: () => number | null;
  /** 玩家化身实际在播的动画 clip 名。 */
  getHeroPlayingClips: () => string[];
  /** 物理控制器内部状态（诊断用）。 */
  getPhysState: () => { anim: string; grounded: boolean; vy: number; state: string } | null;
  /** 三个 anim 来源的实时值。 */
  getAnimChain: () => { actor: string; phys: string; fromPhysics: string; animator: string };
  /** animator 内部一次性动作状态。 */
  getOneShotState: () => {
    playing: boolean;
    elapsed: number;
    max: number;
    current: string;
    desired: string;
  } | null;
  /** 玩家化身是否有某个 clip。 */
  getHeroHasClip: (name: string) => boolean;
}

/**
 * window.__worldDebug（spec §6 M1 第 5 条）。
 *
 * 只在 dev 构建存在：生产构建里 `import.meta.env.DEV` 是字面量 false，
 * 整个 if 块会被摇掉，所以线上页面无法通过它探测内部结构。
 * e2e 断言也走这个口——它读的是 renderer.info 的真实数字，不是估算。
 */
function installDebug(deps: DebugDeps): void {
  const read = (): Record<string, unknown> => {
    const stats = deps.renderer.getStats();
    return {
      fps: stats.fps,
      frameMs: stats.frameMs,
      drawCalls: stats.drawCalls,
      triangles: stats.triangles,
      geometries: stats.geometries,
      textures: stats.textures,
      // 物理与时钟
      tick: deps.world.tickCount,
      worldTime: Math.round(deps.clock.worldTime * 1000) / 1000,
      physicsSteps: deps.physicsSteps(),
      overruns: deps.clock.overruns,
      // 丢弃秒数：配合 worldTime 算出"时间丢弃率"，
      // 才能判断 overrun 是帧率问题（软渲染）还是物理问题。
      droppedSeconds: Math.round(deps.clock.droppedSeconds * 1000) / 1000,
      alpha: Math.round(deps.alpha * 100) / 100,
      // 画质档位（验收要看降级是否生效）
      tier: deps.renderer.tier.kind,
      shadows: deps.renderer.tier.shadows,
      dpr: deps.renderer.renderer.getPixelRatio(),
      size: [deps.renderer.cssWidth, deps.renderer.cssHeight],
      // 场景里的化身数量（含玩家）。验收脚本用它直接数，不用靠截图人眼判断。
      avatarCount: deps.avatarCount(),
      agentCount: deps.agentCount(),
      camera: {
        yaw: Math.round(deps.camera.currentYaw * 1000) / 1000,
        pitch: Math.round(deps.camera.currentPitch * 1000) / 1000,
        distance: Math.round(deps.camera.currentDistance * 100) / 100,
      },
      // 场景图盘点：验收要能说清"drawCall 多出来的是哪几个"，
      // 而不是只看总数（被视锥剔除的对象会让总数看起来达标但画面缺东西）。
      scene: deps.renderer.describeScene(),
    };
  };

  const api = {
    /** 快照式读取（e2e 用）。 */
    read,
    /** 平均 fps 采样：等 ms 毫秒后返回均值，比读瞬时值稳。 */
    async measureFps(ms = 1000): Promise<number> {
      const start = performance.now();
      let frames = 0;
      await new Promise<void>((resolve) => {
        const tick = (): void => {
          frames += 1;
          if (performance.now() - start >= ms) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      return Math.round((frames * 1000) / (performance.now() - start) * 10) / 10;
    },
    setDistance(d: number) {
      deps.camera.setDistance(d);
    },
    orbit(dx: number, dy: number) {
      deps.camera.orbitBy(dx, dy);
    },
    /**
     * 绝对设置环绕角（弧度）。
     *
     * 为什么需要它而不只用 `orbit`：`orbit` 是增量接口（像素 → 角度），
     * 用它"设到某个角度"要自己算差值，且**每次调用都会累积浮点误差**
     * （实测连续扫 8 个角度，误差累积到 -34157°，完全失控）。
     * 绝对 setter 让调试脚本与验收脚本都能可靠复现。
     */
    setYaw(rad: number) {
      deps.camera.setYaw(rad);
    },
    setTime(key: string) {
      return deps.renderer.setLighting(key);
    },
    setTimeImmediate(key: string) {
      return deps.renderer.setLightingImmediate(key);
    },
    /**
     * 开关接触阴影（**仅验收用**）。
     *
     * 为什么需要：接触阴影是"把地面压暗"的东西，单张截图量亮度分不清
     * 是阴影、是角色投影、还是地砖贴图造成的。开/关两张图做像素差才是证据。
     * 与审计文档 §3.2 的教训一致：测量手段本身要能被验证。
     */
    setContactShadows(enabled: boolean) {
      deps.renderer.getRoomVisual()?.setContactShadowsEnabled(enabled);
      return enabled;
    },
    /**
     * 泄漏探针（**仅验收用**）：造一整套房间视觉再销毁。
     *
     * 为什么不能靠"重建整个 WorldApp"来测：那会把物理、相机、HUD、资产一起拆了重建，
     * 中间任何一个环节的噪声都会混进 geometries/textures 计数。
     * 这里只反复建/拆 **RoomVisual** —— 本轮新增的全部渲染对象都在它里面
     * （InstancedMesh 接触阴影、LineSegments 网格线、程序化贴图、合并几何）。
     */
    leakProbe() {
      deps.renderer.rebuildRoomVisual();
    },
    lightingState() {
      return deps.renderer.getLightingState();
    },
    /**
     * 相机**实际**世界位置。
     *
     * 为什么需要它：`read().camera.distance` 只是**输入值**（玩家想拉多远），
     * 避障不会改它 —— 避障改的是最终机位。所以验收"相机有没有穿墙"
     * 必须读实际坐标，读 distance 会得到"永远没变"的错误结论。
     */
    cameraPosition() {
      const p = deps.camera.camera.position;
      return [p.x, p.y, p.z] as [number, number, number];
    },
    /**
     * 直接测物理射线（避障用的那个）。
     * 验收"避障能不能发现墙"时用它，比摆相机机位可靠得多。
     */
    raycast(
      from: [number, number, number],
      to: [number, number, number],
    ): number | null {
      const p = deps.getPhysics();
      if (!p) return null;
      return p.raycastDistance(
        { x: from[0], y: from[1], z: from[2] },
        { x: to[0], y: to[1], z: to[2] },
        100,
      );
    },
    /** 相机避障的当前可见比例（1 = 无遮挡）。 */
    boomFraction(): number {
      return deps.camera.boomVisibility;
    },
    /**
     * 玩家化身的朝向角（弧度，绕 Y）。
     *
     * 为什么单独暴露：`read().hero` 里没有朝向字段，而"模型朝向反了"这类问题
     * 必须能读到 root.rotation.y 才能判断 —— 靠截图人眼比对太慢。
     * 返回 null 表示化身还没加载。
     */
    heroFacing(): number | null {
      return deps.getHeroFacing();
    },
    /**
     * 暴露场景对象（仅 dev）。
     *
     * 为什么需要：动画是否真的在播，只能靠"读骨骼四元数看帧间有没有变化"判断。
     * 截图看动作幅度太小不可靠（idle 的呼吸幅度只有几度）。
     */
    scene(): unknown {
      return deps.renderer.scene;
    },
    /** 玩家化身当前实际在播的动画 clip（不是状态机想要的那个）。 */
    heroPlayingClips(): string[] {
      return deps.getHeroPlayingClips();
    },
    /**
     * 物理控制器内部状态（诊断"跳跃后卡死"用）。
     *
     * 为什么需要：`hero.anim` 来自 world actor，而 actor 的值由
     * `c.writeTransform` 回调写入，中间隔了两层。光看 actor 分不清
     * 是"物理没更新"还是"回调没写回"。
     */
    physState(): { anim: string; grounded: boolean; vy: number; state: string } | null {
      return deps.getPhysState();
    },
    /** animator 内部的一次性动作状态（诊断卡死用）。 */
    oneShotState(): {
      playing: boolean;
      elapsed: number;
      max: number;
      current: string;
      desired: string;
    } | null {
      return deps.getOneShotState();
    },
    /** 三个 anim 来源的实时值，用来定位"哪一层没更新"。 */
    animChain(): { actor: string; phys: string; fromPhysics: string; animator: string } {
      return deps.getAnimChain();
    },
    /** 玩家化身是否有某个 clip（验收待机轮播时用）。 */
    heroHasClip(name: string): boolean {
      return deps.getHeroHasClip(name);
    },
    /** 城市导航用的飞行钩子（实现见 bootWorld 里的 `__cityFlyTo`）。 */
    flyTo(pose: { x: number; y: number; z: number; yaw?: number; pitch?: number }): void {
      (window as unknown as { __cityFlyTo?: (p: typeof pose) => void }).__cityFlyTo?.(pose);
    },
    /** 解析式拾取要真实相机（只读）。 */
    get threeCamera(): unknown {
      return (window as unknown as { __cityThreeCamera?: unknown }).__cityThreeCamera ?? null;
    },
    /** 行走动画状态（用户第 7 条验收用）。 */
    heroAnim(): { state: string; speed: number; avatar: string } {
      const hook = (window as unknown as { __cityHeroAnim?: () => { state: string; speed: number; avatar: string } }).__cityHeroAnim;
      return hook ? hook() : { state: 'placeholder', speed: 0, avatar: 'placeholder' };
    },
  };

  (window as unknown as { __worldDebug: typeof api }).__worldDebug = api;
}

/**
 * 资产探针（仅 dev 构建）。
 *
 * 做三件事，全部为了 M2 验收能拿到**真实**数字：
 * 1. 计时加载 whalegirl.glb（含 sha256 校验）
 * 2. 量归一化后的高度与脚底是否贴地
 * 3. 逐个加染色变体，每次读 renderer.info.memory.geometries
 *
 * 第 3 点是关键：如果染色变体复制了几何，geometries 会 1→2→3 线性增长；
 * 共享正确的话应该 1→1→1（材质才会增长）。
 */
function installAssetProbe(renderer: WorldRenderer): void {
  const api = {
    async measure(): Promise<Record<string, unknown>> {
      const { AssetLoader, instantiateAvatar, applyTint, AVATAR_HEIGHT_M } = await import(
        './assets/loader'
      );
      const { WHALEGIRL } = await import('./assets/registry');
      const THREE = await import('three');

      const loader = new AssetLoader({ verifyIntegrity: true });
      const t0 = performance.now();
      const loaded = await loader.loadAvatar(WHALEGIRL, renderer.renderer);
      const loadMs = Math.round(performance.now() - t0);

      // 量高度与脚底
      const box = new THREE.Box3().setFromObject(loaded.template);
      const heightM = Math.round((box.max.y - box.min.y) * 1000) / 1000;
      const feetOnGround = Math.abs(box.min.y) < 0.02;

      const baseline = renderer.renderer.info.memory.geometries;

      // 逐个加变体，每次读 geometries
      const tints = ['#ffffff', '#7fa8ff', '#ffb37a'];
      const counts: number[] = [];
      const group = new THREE.Group();
      renderer.scene.add(group);

      for (const tint of tints) {
        const inst = await instantiateAvatar(loaded.template);
        applyTint(inst, tint);
        group.add(inst);
        renderer.renderer.render(renderer.scene, new THREE.PerspectiveCamera());
        counts.push(renderer.renderer.info.memory.geometries);
      }

      const [g1, g2, g3] = counts as [number, number, number];
      // 线性增长判定：3 个变体时的几何数明显多于 1 个变体（容忍少量运行时新增）
      const geometriesLinear = g3 > g1 * 1.5;

      const stats = renderer.getStats();

      // 清理
      group.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.SkinnedMesh) {
          // geometry 是共享的，只清材质，避免把模板的几何也删了
          const m = o.material;
          if (Array.isArray(m)) m.forEach((x) => x.dispose());
          else m?.dispose();
        }
      });
      group.removeFromParent();

      return {
        bytes: loaded.bytes,
        loadMs,
        heightM,
        feetOnGround,
        expectedHeight: AVATAR_HEIGHT_M,
        originalHeightM: Math.round(loaded.originalHeight * 1000) / 1000,
        scaleApplied: Math.round(loaded.scaleApplied * 10000) / 10000,
        animations: loaded.clips.map((c) => c.name),
        baselineGeometries: baseline,
        geometries1: g1,
        geometries2: g2,
        geometries3: g3,
        geometriesLinear,
        drawCalls: stats.drawCalls,
        triangles: stats.triangles,
      };
    },
  };

  (window as unknown as { __worldAssets: typeof api }).__worldAssets = api;
}

declare global {
  interface Window {
    /** M1 调试口（dev only）：fps / drawCalls / triangles / tick / tier。 */
    __worldDebug?: {
      read(): Record<string, unknown>;
      measureFps(ms?: number): Promise<number>;
      setDistance(d: number): void;
      orbit(dx: number, dy: number): void;
      /** 绝对设置环绕角（弧度）。调试/验收用，避免 orbit 的累积误差。 */
      setYaw(rad: number): void;
      /** 切换时间/天气预设（带 0.8s 平滑过渡）。返回 false 表示 key 不存在。 */
      setTime(key: string): boolean;
      /** 立即应用（无过渡），验收脚本用它避免等待。 */
      setTimeImmediate(key: string): boolean;
      /** 开关接触阴影（验收用：开/关两张图做像素差）。 */
      setContactShadows(enabled: boolean): boolean;
      /** 泄漏探针（验收用）：重建一整套房间视觉，用于验证 dispose 不泄漏。 */
      leakProbe(): void;
      /** 当前光照状态：{ current, target, progress }。 */
      lightingState(): { current: string; target: string | null; progress: number };
      /** 相机实际世界位置（避障验收用，不能用 distance 代替）。 */
      cameraPosition(): [number, number, number];
      /** 直接测物理射线（避障用的那个）。命中返回距离，无命中 null。 */
      raycast(
        from: [number, number, number],
        to: [number, number, number],
      ): number | null;
      /** 相机避障的当前可见比例（1 = 无遮挡）。 */
      boomFraction(): number;
      /** 玩家化身朝向角（弧度）；null = 化身未加载。 */
      heroFacing(): number | null;
      /** 暴露场景对象（dev only），用于读骨骼判断动画是否真的在播。 */
      scene(): unknown;
      /** 玩家化身实际在播的动画 clip 名（权重 > 0 的）。 */
      heroPlayingClips(): string[];
    };
    /** M2 资产探针（dev only）：加载耗时、归一化高度、变体 geometry 计数。 */
    __worldAssets?: { measure(): Promise<Record<string, unknown>> };
    /** M9 Agent 探针（dev only）：6 个 avatar 的数量/位置/动画状态。 */
    __agentDebug?: { read(): Record<string, unknown> };
    /** M10 交互探针（dev only）：坐/起、推箱、焦点的可复跑验收入口。 */
    __interactDebug?: import('./interact/probe').InteractProbeApi;
  }
}

/** 保留两位小数（调试探针用：原始浮点读起来太长）。 */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ───────────────────────────── 启动 ─────────────────────────────

/**
 * 兜底：WebGL2 不可用 / 上下文创建失败时，给一个能读的错误页而不是白屏
 * （spec §6 M2 的「缺资产不白屏」同理，这里是缺能力）。
 */
function showBootError(err: unknown): void {
  bootSkip();
  const box = document.getElementById('boot-error');
  const msg = document.getElementById('boot-error-msg');
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (msg) msg.textContent = text;
  if (box) box.dataset['visible'] = 'true';
  console.error('[world] 启动失败', err);
}

/**
 * `?verify=1` 入口（spec §6 M12 / docs/world/verify-contract.md）。
 *
 * 为什么单独一条路径、而不是在 bootWorld 里加个 if：
 * 物理验收要的是**干净、隔离、可复现**的世界，不应该被渲染初始化、相机、HUD、
 * 甚至 WebGL 是否可用所影响。所以 verify 模式**不建渲染器**，直接跑物理用例。
 * 好处：headless 环境即使 GPU/WebGL 出问题，P1–P12 照样能测。
 *
 * 用例本身在 `src/verify/harness.ts`（归 physics-agent，判定逻辑已在那边锁死），
 * 外面由 `tools/verify-physics.mjs` 轮询 `window.__verify` 取结果。
 */
async function bootVerify(): Promise<void> {
  const { runVerify } = await import('./verify/harness');
  // 只跑指定用例（调试用）：`?verify=1&only=P6,P11`。
  // 参数从 URL 读而不是硬编码，因为"跑哪几条"是**外部驱动**的决定
  // （tools/verify-physics.mjs 的 argv），页面只负责执行。
  //
  // 注意：`report.total` 仍恒为 12（契约要求），只跑子集时外面按 cases 的长度判，
  // 不许把"只跑了 2 条"说成"12/12 通过"。
  const raw = new URLSearchParams(location.search).get('only');
  const only = raw
    ? raw
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => /^P\d+$/.test(s))
    : [];
  // 不 await 完再返回：页面要尽快把 __verify 置成 running，外面的轮询才看得到进度
  void runVerify(only.length ? { only } : {}).catch((err: unknown) => {
    console.error('[verify] 运行失败', err);
    // 契约要求：绝不能停在 running。崩了也要让外面知道是崩了而不是还在跑。
    const w = window as unknown as { __verify?: { status: string } };
    if (w.__verify) w.__verify.status = 'crashed';
  });
}

const mount = document.getElementById('app');
if (isVerifyRequest()) {
  bootSkip();
  void bootVerify();
} else if (mount) {
  try {
    const scene = new URLSearchParams(location.search).get('scene');
    const roomKey = readRoomKey();
    bootStart(scene, roomKey);
    // 纪念房间优先于街区：`?room=` 是"进这间屋子"，`?scene=` 是"进这座城"，
    // 两者不该同时给。给了 room 就完全不走城市加载（省掉几 MB 与几秒）。
    const memorialRoom = memorialRoomOf(roomKey);
    if (memorialRoom) {
      bootWorld(mount, undefined, memorialRoom);
    } else if (scene && isCitySceneKey(scene)) {
      void import('./city/runtime').then(async ({ loadCity }) => {
        const city = await loadCity(scene);
        bootWorld(mount, city);
      }).catch(showBootError);
    } else {
      bootWorld(mount);
    }
  } catch (err) {
    showBootError(err);
  }
} else {
  showBootError(new Error('index.html 缺少 #app 挂载点'));
}

/**
 * 房间 key（`?room=`）。目前只有 `jiahao` 一间。
 *
 * 为什么不用 `?scene=jiahao`：那条路径的白名单是 `CITY_SCENE_KEYS`，
 * 加进去就意味着"这间厨房必须长得像一座城"（要 index.json、要瓦片、要 spawn 背后净空）。
 * 房间与街区是两种东西，参数也分开。
 */
type MemorialRoomKey = 'jiahao' | 'garden';

/**
 * 是否显式要求摆放半身像（`?bust=1`）。
 *
 * 单独一个函数而不是内联：这个开关有伦理含义，值得一个能被搜索到的名字。
 * 默认 false —— 不带参数时，这间屋子里没有他的脸。
 */
function readBustFlag(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('bust') === '1';
  } catch {
    return false;
  }
}

function readRoomKey(): MemorialRoomKey | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('room');
    if (raw === 'jiahao') return 'jiahao';
    if (raw === 'garden') return 'garden';
    return null;
  } catch {
    return null;
  }
}

/** 房间 key → `Room` 数据。未知 key 返回 null（回落到默认房间，不炸页面）。 */
function memorialRoomOf(key: MemorialRoomKey | null) {
  if (key === 'jiahao') return JIAHAO_KITCHEN;
  if (key === 'garden') return MEMORIAL_GARDEN;
  return null;
}

/** 只认 `?verify=1`，与 harness 的 `isVerifyMode` 保持同一正则（避免两处规则漂移）。 */
function isVerifyRequest(): boolean {
  return /[?&]verify=1(?:&|$)/.test(window.location.search);
}

/** 是不是特写模式（`?cam=face`）。只认这一个值，别的 cam 值当默认第三人称。 */
function isFaceCamRequest(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('cam') === 'face';
  } catch {
    return false;
  }
}

/**
 * 从 URL 读 Agent 数量（`?agents=N`），默认 0。
 *
 * 为什么默认 0 而不是 6：见调用处的注释。用户要的是"一个人能在真物理世界里正常活动"，
 * 6 个 Agent 会吃约 18MB 显存、塞满画面、并让特写镜头无处落脚。
 *
 * 上限 8：spec §8 的同屏角色预算是 8，超过也没意义（会明显掉帧）。
 * 解析失败（`?agents=abc`）回落到 0 而不抛错 —— URL 参数是用户输入，不该炸页面。
 */
function readAgentCount(): number {
  try {
    const raw = new URLSearchParams(window.location.search).get('agents');
    if (raw === null) return 0;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(n, 8);
  } catch {
    return 0;
  }
}

/**
 * Agent 网关配置（2026-12-01 新增，`docs/archive/交接-2026-12-01-世界完善与Agent操控.md` §3 P0）。
 *
 * 为什么走 URL 参数而不是构建期环境变量：世界是纯静态产物（Qoder Sites 上就是一堆文件），
 * 没有运行时注入配置的地方；而"网关地址"恰恰是本机调试时才存在的东西。
 * 生产静态站上没人带这两个参数 → 返回 null → **整条桥接链路零副作用**，
 * 现有全部验收脚本（`verify-city-quality` 等）行为不变。
 *
 * 例：`?agents=1&bridge=http://127.0.0.1:3100&bridgeToken=dev-gateway-token`
 * （`WORLD_GATEWAY_TOKEN` 的默认值就是 `dev-gateway-token`，本地不用改）。
 */
function readBridgeConfig(): { url: string; token: string } | null {
  try {
    const q = new URLSearchParams(window.location.search);
    const url = q.get('bridge');
    if (!url || !url.trim()) return null;
    return { url: url.trim(), token: (q.get('bridgeToken') || '').trim() };
  } catch {
    return null;
  }
}
