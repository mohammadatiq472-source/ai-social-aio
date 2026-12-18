/**
 * GTA 式城市导航雷达（v3.4，2026-11-24）。
 *
 * 目标不是"再做一个面板"，而是把玩家在 12k 栋楼里"我在哪/要去哪/还有多远"压进
 * 左下角一个圆形 HUD（GTA 的 radar）：朝向向上、道路/楼块/水面/地标都在上面，
 * 点击地图设航点，航点在环外时贴边指方向，距离/步行时间实时刷新。
 *
 * 三条硬约束：
 * 1. **零资产、零网络关键路径**：地图由数据预烘成一张离屏 canvas（一次），每帧只做一次
 *    `drawImage` + 变换；没有贴图、没有瓦片请求。`assets/city/nav/<scene>.json` 是可选的
 *    精简地图（瓦片场景的 `index` 里没有道路），404 时退回 `data.roads`。
 * 2. **不碰公共脊柱**：不新增渲染层、不改相机；只读 `data` 与每帧的 (x,z,yaw)。
 * 3. **与既有 HUD 不重叠**：宝安已有 `CityHud`（右上小地图）时**不挂**本雷达；
 *    键位只用 M / Esc，且 Esc 只在"有航点且没有对话框打开"时消费。
 */
import type { CityData } from '../data';
import { RoadGraph, type RouteResult } from './route';
import { currentHudTheme, hudColors, hudThemeController, type HudTheme } from '../../render/hud-theme';
import { drawPin, drawPlayerArrow, mapImage, mapOriginOf as originOf, strokeRoute } from './map-render';

export interface NavMapData {
  bounds: [number, number, number, number];
  /** [宽度, x0,z0, x1,z1, …] */
  roads: number[][];
  /** 水面外环 [x0,z0, …] */
  water: number[][];
  /** 楼块（bbox）：x,z 是中心，w/d 是尺寸，h 是高度（用于深浅）。 */
  buildings: { x: number; z: number; w: number; d: number; h: number }[];
  landmarks: { name: string; x: number; z: number }[];
}

export interface NavState {
  zoom: number;
  waypoint: { x: number; z: number; label: string } | null;
  distance: number;
  yaw: number;
  /** 已加载的地图规模（验收断言用；0/0/0 = 还没烘好或空地图）。 */
  map: { roads: number; buildings: number; landmarks: number };
  /** 沿道路的航点路线（直线距离见 distance；这里给折线长度）。 */
  route: { length: number; points: number } | null;
  /** 显示策略（设置菜单）：always 常驻 / dynamic 情境 / off 关闭。 */
  mode: RadarMode;
  /** 当前是否在屏幕上（dynamic 下随情境变化）。 */
  shown: boolean;
}

/**
 * 雷达显示策略（GTA 6 的 Minimap: Always / Dynamic / Off）。
 * dynamic：有航点、在移动、或按 M 后 5s 内显示；静止且无航点 4s 后淡出。
 */
export type RadarMode = 'always' | 'dynamic' | 'off';
/** dynamic 下按 M 临时显示多久。 */
export const RADAR_REVEAL_MS = 5000;
/** dynamic 下停止移动多久后淡出。 */
export const RADAR_IDLE_MS = 4000;

/** 纯函数：dynamic 情境判定（单测守着）。 */
export function radarVisible(mode: RadarMode, now: number, ctx: { waypoint: boolean; lastMove: number; revealUntil: number }): boolean {
  if (mode === 'always') return true;
  if (mode === 'off') return now < ctx.revealUntil;
  return ctx.waypoint || now < ctx.revealUntil || now - ctx.lastMove < RADAR_IDLE_MS;
}

const NAV_STYLE_ID = 'aio-nav-style';
const RADAR_SIZE = 216;
const ZOOM_LEVELS = [220, 450, 900] as const;
const WALK_SPEED = 1.35; // m/s（步行口径，仅用于"步行 N 分钟"提示）

const CSS = `
#aio-nav { position: fixed; left: 18px; bottom: 18px; z-index: 6; pointer-events: none;
  font: 13px/1.4 -apple-system, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif; color: var(--hud-ink);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out); }
#aio-nav[data-hidden='true'] { display: none; }
#aio-nav[data-pick-open='true'] { opacity: .16; }
#aio-nav[data-shown='false'] { opacity: 0; transform: translateY(8px);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-in), transform var(--hud-dur-mid) var(--hud-ease-in); }
#aio-nav[data-shown='false'] .radar { pointer-events: none; }
#aio-nav .radar { position: relative; width: ${RADAR_SIZE}px; height: ${RADAR_SIZE}px; border-radius: 50%;
  overflow: hidden; pointer-events: auto; cursor: crosshair;
  background: var(--hud-paper); border: 3px solid var(--hud-surface-solid);
  box-shadow: var(--hud-shadow); transition: background-color var(--hud-dur-slow) ease, border-color var(--hud-dur-slow) ease; }
#aio-nav .radar canvas { width: 100%; height: 100%; display: block; }
#aio-nav .pill { position: absolute; left: 50%; bottom: calc(100% + 10px); transform: translate(-50%, 4px);
  display: flex; align-items: center; gap: 8px; padding: 7px 14px; border-radius: 999px;
  background: var(--hud-surface); border: 1px solid var(--hud-edge); box-shadow: var(--hud-shadow);
  backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
  white-space: nowrap; opacity: 0;
  transition: opacity var(--hud-dur-fast) var(--hud-ease-in), transform var(--hud-dur-fast) var(--hud-ease-in); }
#aio-nav .pill[data-on='true'] { opacity: 1; transform: translate(-50%, 0);
  transition: opacity var(--hud-dur-mid) var(--hud-ease-out), transform var(--hud-dur-mid) var(--hud-ease-out); }
#aio-nav .pill .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--hud-waypoint); }
#aio-nav .pill .name { font-weight: 700; }
#aio-nav .pill .dist { color: var(--hud-dim); font-variant-numeric: tabular-nums; }
#aio-nav .hint { margin-top: 8px; text-align: center; font-size: 11px; color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,.7); }
#aio-nav .hint kbd { display: inline-block; min-width: 16px; padding: 1px 5px; border-radius: 4px;
  background: var(--hud-surface-solid); color: var(--hud-ink); text-shadow: none;
  font: 700 10px/1.4 -apple-system, system-ui, sans-serif; }
@media (max-width: 720px) { #aio-nav { left: 10px; bottom: 10px; transform: scale(.8); transform-origin: left bottom; } }
`;

/** 从 CityData 现算一份精简地图（没有预烘文件时的回退）。 */
export function navMapFromData(data: CityData): NavMapData {
  const roads: number[][] = [];
  for (const road of data.roads) {
    if (road.points.length < 2) continue;
    // 每 ~12m 取一个点：小地图 3m/px，密点没有信息量，只会把 JSON 撑大。
    const points: number[] = [];
    let lastX = Infinity, lastZ = Infinity;
    for (const [x, z] of road.points) {
      if (Math.hypot(x - lastX, z - lastZ) < 12 && points.length) continue;
      points.push(Math.round(x * 2) / 2, Math.round(z * 2) / 2);
      lastX = x; lastZ = z;
    }
    if (points.length >= 4) roads.push([road.width, ...points]);
  }
  const water: number[][] = (data.water?.rings ?? []).map(ring =>
    ring.flatMap(([x, z]) => [Math.round(x), Math.round(z)]));
  const buildings = data.buildings
    .filter(building => (building.height ?? 0) >= 20)
    .map(building => {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of building.rings[0] ?? []) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      }
      return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2, w: maxX - minX, d: maxZ - minZ, h: building.height ?? 0 };
    })
    .sort((left, right) => right.h * right.w * right.d - left.h * left.w * left.d)
    .slice(0, 4000);
  const landmarks = (data.navLandmarks ?? []).map(item => ({ name: item.name, x: item.x, z: item.z }));
  if (!landmarks.length) {
    for (const building of data.buildings) {
      const name = (building.name ?? '').trim();
      if (!name || (building.height ?? 0) < 150) continue;
      const ring = building.rings[0] ?? [];
      let sx = 0, sz = 0;
      for (const [x, z] of ring) { sx += x; sz += z; }
      landmarks.push({ name, x: sx / Math.max(1, ring.length), z: sz / Math.max(1, ring.length) });
    }
  }
  return { bounds: data.bounds, roads, water, buildings, landmarks };
}

export class NavRadar {
  private root: HTMLElement | null = null;
  private style: HTMLStyleElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private pill: HTMLElement | null = null;
  private pillName: HTMLElement | null = null;
  private pillDist: HTMLElement | null = null;
  private map: NavMapData | null = null;
  private mapImage: HTMLCanvasElement | null = null;
  private mapOrigin = { minX: 0, minZ: 0, mPerPx: 3 };
  private zoom = 1;
  private waypoint: NavState['waypoint'] = null;
  private graph: RoadGraph | null = null;
  private routeResult: RouteResult | null = null;
  private routeAnchor = { x: Infinity, z: Infinity };
  private lastDraw = 0;
  private lastPill = 0;
  private x = 0;
  private z = 0;
  private yaw = 0;
  /** 默认情境式（GTA 6 默认 Dynamic）；设置菜单可改常驻/关闭。 */
  private modeState: RadarMode = 'dynamic';
  private lastMove = -Infinity;
  private revealUntil = 0;
  private lastPos = { x: NaN, z: NaN };
  private shownState = true;
  private readonly onKey = (event: KeyboardEvent): void => this.handleKey(event);
  private readonly onPick = (event: Event): void => {
    const open = Boolean((event as CustomEvent<{ open?: boolean }>).detail?.open);
    if (this.root) this.root.dataset['pickOpen'] = String(open);
  };
  private readonly onClick = (event: MouseEvent): void => this.handleClick(event);
  private theme: HudTheme = 'light';
  private unsubscribeTheme: (() => void) | null = null;

  constructor(private readonly scene: string, private readonly doc: Document = document) {}

  mount(): void {
    const doc = this.doc;
    if (doc.getElementById('aio-nav')) return;
    const style = doc.createElement('style');
    style.id = NAV_STYLE_ID;
    style.textContent = CSS;
    doc.head.append(style);
    this.style = style;

    const root = doc.createElement('div');
    root.id = 'aio-nav';
    const radar = doc.createElement('div');
    radar.className = 'radar';
    radar.setAttribute('role', 'img');
    radar.setAttribute('aria-label', '城市导航雷达（上方为你的朝向；点击设置航点）');
    const canvas = doc.createElement('canvas');
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    canvas.width = Math.round(RADAR_SIZE * dpr);
    canvas.height = Math.round(RADAR_SIZE * dpr);
    radar.append(canvas);

    const pill = doc.createElement('div');
    pill.className = 'pill';
    pill.dataset['on'] = 'false';
    const dot = doc.createElement('span');
    dot.className = 'dot';
    const name = doc.createElement('span');
    name.className = 'name';
    const dist = doc.createElement('span');
    dist.className = 'dist';
    pill.append(dot, name, dist);

    const hint = doc.createElement('div');
    hint.className = 'hint';
    for (const [key, label] of [['M', '缩放'], ['Tab', '地图'], ['Esc', '清除航点']] as const) {
      const kbd = doc.createElement('kbd');
      kbd.textContent = key;
      hint.append(kbd, doc.createTextNode(` ${label}　`));
    }

    root.append(radar, pill, hint);
    doc.body.append(root);
    doc.addEventListener('keydown', this.onKey);
    window.addEventListener('city-pick', this.onPick);
    radar.addEventListener('click', this.onClick);
    this.unsubscribeTheme = hudThemeController()?.subscribe(theme => {
      this.theme = theme;
      if (this.map) this.mapImage = mapImage(this.map, theme);
      this.draw();
    }) ?? null;
    root.dataset['shown'] = 'true';
    this.root = root;
    this.canvas = canvas;
    this.pill = pill;
    this.pillName = name;
    this.pillDist = dist;
  }

  /** 预烘地图：`assets/city/nav/<scene>.json`；404/坏文件时用 data 现算的回退。 */
  async loadMap(fallback: () => NavMapData | null): Promise<void> {
    let map: NavMapData | null = null;
    try {
      const response = await fetch(new URL(`assets/city/nav/${this.scene}.json`, document.baseURI));
      if (response.ok) map = parseNavMap(await response.json());
    } catch {
      map = null;
    }
    if (!map) map = fallback();
    if (map) this.setMap(map);
  }

  setMap(map: NavMapData): void {
    this.map = map;
    this.mapOrigin = mapOriginOf(map);
    this.theme = currentHudTheme();
    this.mapImage = mapImage(map, this.theme);
    this.graph = new RoadGraph(map.roads);
    this.routeResult = null;
    this.routeAnchor = { x: Infinity, z: Infinity };
  }

  update(x: number, z: number, yaw: number): void {
    const now = performance.now();
    if (Number.isNaN(this.lastPos.x) || Math.hypot(x - this.lastPos.x, z - this.lastPos.z) > 0.05) {
      this.lastMove = now;
      this.lastPos = { x, z };
    }
    this.x = x; this.z = z; this.yaw = yaw;
    this.applyShown(now);
    this.recomputeRoute();
    if (!this.shownState) return;
    if (now - this.lastDraw >= 80) {
      this.lastDraw = now;
      this.draw();
    }
    if (now - this.lastPill >= 200) {
      this.lastPill = now;
      this.updatePill();
    }
  }

  setWaypoint(x: number, z: number, label?: string): void {
    const name = label ?? this.nearestName(x, z);
    this.waypoint = { x, z, label: name };
    this.recomputeRoute(true);
    this.updatePill();
    this.draw();
  }

  clearWaypoint(): void {
    this.waypoint = null;
    this.routeResult = null;
    this.updatePill();
    this.draw();
  }

  /** 沿道路重算路线；走路超过 25m 才重算（几百个顶点 Dijkstra 不必每帧跑）。 */
  private recomputeRoute(force = false): void {
    if (!this.waypoint || !this.graph) { this.routeResult = null; return; }
    const moved = Math.hypot(this.x - this.routeAnchor.x, this.z - this.routeAnchor.z);
    if (!force && moved < 25 && this.routeResult) return;
    this.routeAnchor = { x: this.x, z: this.z };
    this.routeResult = this.graph.route(this.x, this.z, this.waypoint.x, this.waypoint.z);
  }

  get mode(): RadarMode { return this.modeState; }

  set mode(mode: RadarMode) {
    this.modeState = mode;
    this.applyShown(performance.now());
  }

  /** 临时显示（M 键；dynamic/off 下都有效）。 */
  reveal(ms = RADAR_REVEAL_MS): void {
    this.revealUntil = performance.now() + ms;
    this.applyShown(performance.now());
    this.draw();
  }

  private applyShown(now: number): void {
    const shown = radarVisible(this.modeState, now, { waypoint: !!this.waypoint, lastMove: this.lastMove, revealUntil: this.revealUntil });
    if (shown === this.shownState && this.root?.dataset['shown'] === String(shown)) return;
    this.shownState = shown;
    if (this.root) this.root.dataset['shown'] = String(shown);
    if (shown) this.draw();
  }

  /** 当前地图（验收/运行时判断空地图用）。 */
  get mapData(): NavMapData | null { return this.map; }

  /** 预烘的深色底图与它的坐标口径（全屏地图复用，避免再烘一张 2048 图）。 */
  get mapImageCanvas(): { image: HTMLCanvasElement; origin: { minX: number; minZ: number; mPerPx: number } } | null {
    return this.mapImage ? { image: this.mapImage, origin: this.mapOrigin } : null;
  }

  /** 当前 HUD 主题（全屏地图跟着雷达走，避免两处各自判断）。 */
  get hudTheme(): HudTheme { return this.theme; }

  /** 当前沿路路线的折线点（全屏地图画路线用；没有航点/不连通时为 null）。 */
  get routePoints(): readonly { x: number; z: number }[] | null {
    return this.routeResult?.points ?? null;
  }

  get state(): NavState {
    return {
      zoom: ZOOM_LEVELS[this.zoom]!,
      waypoint: this.waypoint,
      distance: this.waypoint ? Math.hypot(this.waypoint.x - this.x, this.waypoint.z - this.z) : 0,
      yaw: this.yaw,
      map: {
        roads: this.map?.roads.length ?? 0,
        buildings: this.map?.buildings.length ?? 0,
        landmarks: this.map?.landmarks.length ?? 0,
      },
      route: this.routeResult ? { length: this.routeResult.length, points: this.routeResult.points.length } : null,
      mode: this.modeState,
      shown: this.shownState,
    };
  }

  private nearestName(x: number, z: number): string {
    let best = { name: '航点', distance: 140 };
    for (const landmark of this.map?.landmarks ?? []) {
      const distance = Math.hypot(landmark.x - x, landmark.z - z);
      if (distance < best.distance) best = { name: landmark.name, distance };
    }
    return best.name;
  }

  private updatePill(): void {
    if (!this.pill || !this.pillName || !this.pillDist) return;
    if (!this.waypoint) {
      this.pill.dataset['on'] = 'false';
      return;
    }
    const distance = this.state.distance;
    this.pill.dataset['on'] = 'true';
    this.pillName.textContent = this.waypoint.label;
    this.pillDist.textContent = distance < 25
      ? '已到达'
      : `${formatDistance(distance)} · 步行 ${Math.max(1, Math.round(distance / WALK_SPEED / 60))} 分钟`;
  }

  private handleKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (event.repeat) return;
    if (event.code === 'KeyM') {
      // M：雷达没在屏幕上 → 临时显示 5s（GTA 的"方向键下"）；已经在屏幕上 → 切缩放并续 5s。
      // 一个键两件事，不必再占新键；常驻模式下就是老行为（切缩放）。
      if (this.shownState) {
        this.zoom = (this.zoom + 1) % ZOOM_LEVELS.length;
        if (this.modeState !== 'always') this.revealUntil = performance.now() + RADAR_REVEAL_MS;
        this.draw();
      } else {
        this.reveal();
      }
    } else if (event.code === 'Escape' && this.waypoint && !document.querySelector('dialog[open]')) {
      this.clearWaypoint();
      event.preventDefault();
    }
  }

  private handleClick(event: MouseEvent): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = canvas.width / rect.width;
    const px = (event.clientX - rect.left) * dpr;
    const py = (event.clientY - rect.top) * dpr;
    const radius = canvas.width / 2;
    const sx = px - radius, sy = py - radius;
    const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
    // 与 draw() 的正变换互逆（见 draw 的注释）：屏幕 → 场地米制。
    const dx = (sx * cos + sy * sin) / this.pixelsPerMeter(dpr);
    const dz = (-sx * sin + sy * cos) / this.pixelsPerMeter(dpr);
    this.setWaypoint(this.x + dx, this.z + dz);
  }

  private pixelsPerMeter(dpr: number): number {
    return (RADAR_SIZE * dpr) / ZOOM_LEVELS[this.zoom]!;
  }

  private draw(): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const size = canvas.width;
    const radius = size / 2;
    const c = hudColors(this.theme);
    const dprScale = canvas.width / RADAR_SIZE;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = c.paper;
    ctx.fillRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(radius, radius, radius - 1, 0, Math.PI * 2);
    ctx.clip();

    if (this.mapImage && this.map) {
      // 正变换推导（与小地图同一套）：世界差 (dx,dz) → 屏幕
      //   sx = dx·cos(yaw) − dz·sin(yaw)；sy = dx·sin(yaw) + dz·cos(yaw)
      // 对应 canvas: translate(center) → rotate(yaw) → scale(k) → translate(−px,−pz)。
      // 位图像素换算成屏幕像素：屏幕像素/米 × 米/位图像素。
      const k = this.pixelsPerMeter(canvas.width / RADAR_SIZE) * this.mapOrigin.mPerPx;
      ctx.translate(radius, radius);
      ctx.rotate(this.yaw);
      ctx.scale(k, k);
      ctx.translate(-(this.x - this.mapOrigin.minX) / this.mapOrigin.mPerPx,
        -(this.z - this.mapOrigin.minZ) / this.mapOrigin.mPerPx);
      ctx.drawImage(this.mapImage, 0, 0);
    }

    // 路线（沿道路折线，屏幕坐标；虚线 + 描边，读作导航路线）。
    if (this.routeResult) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const scale = this.pixelsPerMeter(canvas.width / RADAR_SIZE);
      const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
      ctx.beginPath();
      for (const [index, point] of this.routeResult.points.entries()) {
        const dx = point.x - this.x, dz = point.z - this.z;
        const sx = radius + (dx * cos - dz * sin) * scale;
        const sy = radius + (dx * sin + dz * cos) * scale;
        if (index === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      strokeRoute(ctx, dprScale * 0.8, c.route, c.halo);
    }

    // 航点（在地图内画菱形；在地图外贴边画箭头）。
    if (this.waypoint) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const scale = this.pixelsPerMeter(canvas.width / RADAR_SIZE);
      const dx = this.waypoint.x - this.x, dz = this.waypoint.z - this.z;
      const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
      const sx = (dx * cos - dz * sin) * scale;
      const sy = (dx * sin + dz * cos) * scale;
      const distance = Math.hypot(sx, sy);
      const limit = radius - 14;
      const k = distance > limit ? limit / distance : 1;
      const wx = radius + sx * k, wy = radius + sy * k;
      if (distance <= limit) {
        drawPin(ctx, wx, wy, 6 * dprScale, c.waypoint, c.halo);
      } else {
        ctx.fillStyle = c.waypoint;
        ctx.strokeStyle = c.halo;
        ctx.lineWidth = 2;
        ctx.beginPath();
        const angle = Math.atan2(sy, sx);
        ctx.moveTo(wx + Math.cos(angle) * 8, wy + Math.sin(angle) * 8);
        ctx.lineTo(wx + Math.cos(angle + 2.5) * 7, wy + Math.sin(angle + 2.5) * 7);
        ctx.lineTo(wx + Math.cos(angle - 2.5) * 7, wy + Math.sin(angle - 2.5) * 7);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // 玩家：朝向向上（因为整张地图已按 yaw 旋转）。
    ctx.setTransform(1, 0, 0, 1, radius, radius);
    drawPlayerArrow(ctx, dprScale, c.player, c.halo);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    // 北向刻字：绕环随 yaw 转（小地图"朝向向上"，N 不是一个固定角标）。
    const nx = radius + Math.sin(this.yaw) * (radius - 16);
    const ny = radius - Math.cos(this.yaw) * (radius - 16);
    ctx.fillStyle = c.waypoint;
    ctx.font = `700 ${Math.round(11 * dprScale)}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny);
    ctx.restore();

    // 内圈刻度：每 45° 一小段，读"雷达感"。
    ctx.strokeStyle = c.edge;
    ctx.lineWidth = 1;
    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * Math.PI * 2 + this.yaw;
      const inner = radius - 6, outer = radius - 1;
      ctx.beginPath();
      ctx.moveTo(radius + Math.cos(angle) * inner, radius + Math.sin(angle) * inner);
      ctx.lineTo(radius + Math.cos(angle) * outer, radius + Math.sin(angle) * outer);
      ctx.stroke();
    }
  }

  dispose(): void {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.doc.removeEventListener('keydown', this.onKey);
    window.removeEventListener('city-pick', this.onPick);
    this.canvas?.parentElement?.removeEventListener('click', this.onClick);
    this.root?.remove();
    this.root = null;
    this.style?.remove();
    this.style = null;
    this.canvas = null;
    this.pill = null;
    this.pillName = null;
    this.pillDist = null;
    this.map = null;
    this.mapImage = null;
    this.waypoint = null;
  }
}

function formatDistance(meters: number): string {
  return meters >= 950 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

export function parseNavMap(raw: unknown): NavMapData {
  const object = raw as Partial<NavMapData>;
  if (!Array.isArray(object?.bounds) || object.bounds.length !== 4) throw new Error('导航地图不合法：bounds');
  return {
    bounds: object.bounds as [number, number, number, number],
    roads: Array.isArray(object.roads) ? object.roads : [],
    water: Array.isArray(object.water) ? object.water : [],
    buildings: Array.isArray(object.buildings) ? object.buildings : [],
    landmarks: Array.isArray(object.landmarks) ? object.landmarks : [],
  };
}

/** 坐标口径（雷达变换要用）；实现在 map-render，这里保留导出给既有调用方与单测。 */
export function mapOriginOf(map: NavMapData): { minX: number; minZ: number; mPerPx: number } {
  return originOf(map);
}

export function navMapLength(map: NavMapData): number {
  return map.roads.length + map.water.length + map.buildings.length + map.landmarks.length;
}
