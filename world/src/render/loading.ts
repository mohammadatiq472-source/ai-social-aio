/**
 * 加载画面（2026-11-25）。试玩实测：福田从打开到能操作 8–12 秒，期间只有一块空画面。
 *
 * 剖析结论（Chrome 有头、d3d11，CDP Profiler）：
 * - 下载很快（最大的 whalegirl.glb 2MB，本机约 4s 但与别的并行）；
 * - 真正卡住主线程的是**首帧着色器编译**（three 的 onFirstUse ≈ 6s，SwiftShader 下 10s）+
 *   反射探针 captureEnvironment（第一次渲染立方体贴图时触发编译，≈ 3s）。
 * 着色器数量由材质决定，这一轮不动材质（另一条线在做），所以先做两件事：
 *  1. 有一个像样的加载画面：场景名 + 分阶段进度（"下载城市数据 → 准备物理 → 搭建街区 → 编译光影"），
 *     每阶段写进度条，让人知道没卡死；
 *  2. 阶段之间让出一帧（`yieldFrame`），否则长任务期间 DOM 不刷新，进度条就是摆设。
 *
 * 只有 index.html 里的 `#boot-loading` 与这个模块：main.ts 在关键点调 `bootStage(key)`，就绪后 `bootDone()`。
 * 失败时 showBootError 会盖住它（z 更高），不需要额外处理。
 */

export type BootStageKey = 'fetch' | 'physics' | 'city' | 'shaders' | 'avatar' | 'ready';

/** 阶段顺序与进度位置（经验比例：按实测耗时分配，保证进度条匀速感）。 */
export const BOOT_STAGES: readonly { key: BootStageKey; label: string; at: number }[] = [
  { key: 'fetch', label: '下载城市数据', at: 0.08 },
  { key: 'physics', label: '准备物理世界', at: 0.22 },
  { key: 'city', label: '搭建街区', at: 0.38 },
  { key: 'shaders', label: '编译光影（第一次会久一点）', at: 0.6 },
  { key: 'avatar', label: '请出主角', at: 0.9 },
  { key: 'ready', label: '就绪', at: 1 },
];

const SCENE_NAMES: Readonly<Record<string, string>> = {
  futian: '福田 · 中心区',
  nanshan: '南山 · 后海',
  'nanshan-wide': '南山全域',
  'baoan-pilot': '宝安 · 试点',
  szbay: '深圳湾大桥',
  'shenzhen-central': '深圳 · 中央走廊',
  luohu: '罗湖 · 东门',
  baoan: '宝安 · 中心区',
  qianhai: '前海 · 桂湾',
  longhua: '龙华 · 民治',
  longgang: '龙岗 · 中心城',
  // 省域 15×15km 样区（2026-12-07）
  guangzhou: '广州 · 中心城区',
  dongguan: '东莞 · 中心城区',
  huizhou: '惠州 · 惠城',
  zhongshan: '中山 · 中心城区',
  jiangmen: '江门 · 蓬江',
  foshan: '佛山 · 禅城',
  zhuhai: '珠海 · 香洲',
  hongkong: '香港 · 维港',
  macau: '澳门 · 半岛',
  zhanjiang: '湛江 · 赤坎',
  // 合并世界：把上面所有场景平移进同一个坐标系
  world: '广东 · 连续世界',
  // 广东主要山脉（2026-12-08）：真实 DEM 地形场景，只有地形没有楼
  wutongshan: '梧桐山',
  luofushan: '罗浮山 · 飞云顶',
  baiyunshan: '白云山 · 摩星岭',
  qiniangshan: '七娘山',
  danxiashan: '丹霞山 · 长老峰',
  xiqueshan: '西樵山 · 大科峰',
  fenghuangshan: '凤凰山',
};

/**
 * 房间 key（`?room=`）的加载卡名字。
 *
 * 与 `SCENE_NAMES` 分开维护：房间不是街区，混在一张表里会让
 * `?scene=jiahao` 也"看起来"有效，而实际上它静默回退到默认房间。
 *
 * 名字写「嘉好食坊 · 后厨」而不是「纪念厨房」：加载画面是场景的第一句话，
 * 该说的是这地方叫什么，不是我们给它贴的标签。
 */
const ROOM_NAMES: Readonly<Record<string, string>> = {
  jiahao: '嘉好食坊 · 后厨',
};

let startedAt = 0;
const timings: Partial<Record<BootStageKey, number>> = {};

function el(id: string): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

/** 让出一帧：长同步任务之间调用，进度条才画得出来。 */
export function yieldFrame(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'undefined') { resolve(); return; }
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

/**
 * 开始加载画面。
 *
 * @param scene 街区 key（`?scene=`）
 * @param roomKey 房间 key（`?room=`）。房间优先：`?room=jiahao` 时忽略 scene。
 *
 * 为什么把 room 单独一个参数而不是塞进 `SCENE_NAMES`：
 * 那张表是**街区**的名字，塞进去会让 `?scene=jiahao` 也能"看起来"有效，
 * 而实际上它会静默回退到默认房间 —— 这正是 main.ts 注释里警告过的坑。
 */
export function bootStart(scene: string | null, roomKey?: string | null): void {
  const root = el('boot-loading');
  if (!root) return;
  // 加载卡在 index.html 里**静态就是显示的**（data-on=true）：浏览器第一次绘制就能看到，不用等这个模块下载执行完。
  // 这里只填场景名、开始计时。
  startedAt = performance.now();
  root.dataset['on'] = 'true';
  const title = el('boot-loading-scene');
  if (title) title.textContent = ROOM_NAMES[roomKey ?? ''] ?? ((scene && SCENE_NAMES[scene]) || '原房间');
  bootStage('fetch');
}

export function bootStage(key: BootStageKey): void {
  const root = el('boot-loading');
  if (!root || root.dataset['on'] !== 'true') return;
  const stage = BOOT_STAGES.find(item => item.key === key);
  if (!stage) return;
  timings[key] = Math.round(performance.now() - startedAt);
  const bar = el('boot-loading-bar');
  if (bar) bar.style.width = `${Math.round(stage.at * 100)}%`;
  const label = el('boot-loading-label');
  if (label) label.textContent = stage.label;
  root.dataset['stage'] = key;
}

/** 不走 bootWorld 的入口（?verify=1 等）调用：直接移除加载卡。 */
export function bootSkip(): void {
  el('boot-loading')?.remove();
}

/** 就绪：进度走满、淡出、移除（不留一个看不见的全屏层吃点击）。 */
export function bootDone(): void {
  const root = el('boot-loading');
  if (!root || root.dataset['on'] !== 'true') return;
  bootStage('ready');
  root.dataset['on'] = 'false';
  (window as unknown as { __bootTimings?: unknown }).__bootTimings = { ...timings };
  window.setTimeout(() => root.remove(), 600);
}
