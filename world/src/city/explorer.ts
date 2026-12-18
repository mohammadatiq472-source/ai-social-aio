import * as THREE from 'three';
import type { CityBuilding, CityData, CityInterior, CitySkylineLandmark, Point2 } from './data';

/**
 * 城市导航与建筑信息面板（v3.3）。
 *
 * 为什么需要它：用户实测提了 5 条"看得到但走不到/认不出"的问题——
 *   ① 没有任何交通工具，走不到 21 栋地标、桥与远景层；
 *   ② `?scene=szbay` 打开后看不清桥；
 *   ③ "建筑识别"只在数据里（名字/用途/层数），画面里看不见；
 *   ④ 21 栋按照片建形的地标无法在场景里核对；
 *   ⑤ 春笋大堂能进，但走不到门口（离出生点 439m）。
 * 这三件事的共同解法是**一个入口**：点一下就到你想到的地方，点一下楼就知道它是谁。
 *
 * 边界（改之前先读）：
 * 1. **不改公共脊柱**：飞行仍走 `main.ts` 的 `__worldDebug.flyTo`，这里只负责"去哪"；
 * 2. **地面目标用传送、空中目标用飞行**：前者走物理（跑不动就掉下去），后者是相机态；
 * 3. **不新增渲染层**：选中高亮靠 AABB 线框（一次一个 Box3Helper），不碰立面批次；
 * 4. **没有数据就不显示**：`data.skylineLandmarks` / `interiors` 为空时对应按钮不出现。
 */

export interface ExplorerHost {
  data: CityData;
  /** 把玩家传送到地面某点（失败返回 false，例如物理未就绪）。 */
  teleport(x: number, z: number): boolean;
  /** 切换鸟瞰飞行（与 `city-info` 的按钮同一个状态）。 */
  setOverview(on: boolean): void;
  camera(): THREE.PerspectiveCamera;
  canvas(): HTMLCanvasElement;
  /** 选中的建筑要高亮：需要场景根节点挂 Box3Helper。 */
  scene(): THREE.Scene;
}

interface NavEntry {
  key: string;
  label: string;
  detail: string;
  kind: 'building' | 'bridge' | 'skyline' | 'interior';
  /** 地面目标的落点（米制局部坐标）；空中目标为 null。 */
  target: { x: number; z: number } | null;
  /** 建筑类条目的楼心（相机朝向/拾取瞄准用）。 */
  center?: { x: number; z: number };
  run: () => void;
}

/** 建筑平面包围盒（局部米制；只用外轮廓，内院不影响挑点）。 */
export function buildingBox(building: CityBuilding): THREE.Box3 {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const ring of building.rings) {
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return new THREE.Box3(new THREE.Vector3(minX, 0, minZ), new THREE.Vector3(maxX, building.height, maxZ));
}

/** 从质心朝某方向退 `distance` 米，得到一个"站在楼外看楼"的落点。 */
function standPoint(center: Point2, toward: Point2, distance: number): [number, number] {
  const dx = toward[0] - center[0], dz = toward[1] - center[1];
  const length = Math.hypot(dx, dz) || 1;
  return [center[0] + (dx / length) * distance, center[1] + (dz / length) * distance];
}

const HEIGHT_SOURCE_LABEL: Record<string, string> = {
  ctbuh: 'CTBUH 实测',
  osm: 'OSM 标签',
  override: '人工核验',
  estimate: 'GloBFP 估高',
};

const KIND_LABEL: Record<string, string> = {
  office: '办公', residential: '住宅', hotel: '酒店', mall: '商业',
  civic: '市政/文化', education: '教育', medical: '医疗',
  industrial: '工业', transport: '交通', other: '其它',
};

/**
 * 「21 栋地标」清单（`assets/city/<scene>/landmarks.json`，生成器
 * `tools/build-city/landmark_assets.py`）。
 *
 * 为什么不从 `data.buildings` 现算：一栋核验地标在 GloBFP 里常被切成好几个碎片
 * （福田 21 栋带 facade 的碎片只对应 12 个名字），按碎片计数会得到错误的"21"。
 * 清单以 overrides 的核验条目为单位，`center` 已按楼心算好，瓦片场景（`data.buildings`
 * 为空）也能用。
 */
interface LandmarkAsset {
  id: string;
  name: string;
  nameEn?: string;
  height: number;
  heightSource?: string;
  kind?: string;
  /** 楼心 [x, z]（局部米制）；样区外条目是投影坐标。 */
  center: [number, number];
  /** `ground` = 走到楼外；`air` = 飞行视角（样区外/远景层）。 */
  reach: 'ground' | 'air';
  /** 位置是推断的（远景层落位或经纬度投影），不是可走的楼心。 */
  approx?: boolean;
  /** overrides 标注在样区外（场景里可能没有几何）。 */
  outside?: boolean;
  /** overrides 为保护 landmark 剖面而没改到的楼高；与 `height` 不一致时并排显示。 */
  builtHeight?: number;
  /** 参考图（`ident/reference-links.json` 的 bestImage）；reference/ 是 gitignore 的，可能 404。 */
  reference?: { name: string; image: string };
}

interface LandmarkPayload {
  version: number;
  scene: string;
  /** 全城合计（当前 21 栋人工核验条目）。 */
  total?: number;
  count: number;
  landmarks: LandmarkAsset[];
}

/**
 * T-072：把 `#city-pick` 当通用文字卡用（介绍牌等）。
 * 只操作 DOM 与 `city-pick` 事件，不改建筑点选逻辑；卡片由 mountExplorer 创建。
 */
export function showCityTextCard(title: string, body: string): boolean {
  const card = document.getElementById('city-pick');
  if (!card) return false;
  card.replaceChildren();
  const head = document.createElement('div');
  head.className = 'city-pick-head';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const close = document.createElement('button');
  close.type = 'button';
  close.id = 'city-pick-close';
  close.setAttribute('aria-label', '关闭');
  close.textContent = '×';
  close.addEventListener('click', () => closeCityTextCard());
  head.append(strong, close);
  const text = document.createElement('p');
  text.className = 'city-pick-text';
  text.textContent = body;
  card.append(head, text);
  // T-072：介绍牌在正式构建里也要可见（#city-pick 只在 data-dev-ui 下显示建筑信息卡）。
  card.dataset['plaque'] = '1';
  card.hidden = false;
  window.dispatchEvent(new CustomEvent('city-pick', { detail: { open: true } }));
  return true;
}

export function closeCityTextCard(): void {
  const card = document.getElementById('city-pick');
  if (!card) return;
  delete card.dataset['plaque'];
  card.hidden = true;
  window.dispatchEvent(new CustomEvent('city-pick', { detail: { open: false } }));
}

export function mountExplorer(host: ExplorerHost): () => void {
  const data = host.data;
  const spawn = data.spawn;
  const toward: Point2 = [spawn[0], spawn[2]];

  /** 参考图挂接表：`ident/reference-links.json`，没有就是空表（不影响导航）。 */
  let referenceLinks: Record<string, { dir: string; bestImage: string | null; imageCount: number }> = {};

  /**
   * 地标视图的场景键（'futian' / 'nanshan'；`nanshan-wide` 与 nanshan 是同一片区）。
   * 桥/宝安没有人工核验清单 → 不出现「地标」按钮，原下拉导航逐字节不变。
   */
  const landmarkScene = landmarkSceneOf(data.name);

  const panel = document.createElement('section');
  panel.id = 'city-nav';
  const head = document.createElement('div');
  head.className = 'city-nav-head';
  const title = document.createElement('strong');
  title.textContent = '城市导航';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'city-nav-landmarks';
  toggle.textContent = '地标';
  toggle.disabled = true;
  toggle.setAttribute('aria-pressed', 'false');
  toggle.setAttribute('aria-label', '切换 21 栋地标视图');
  const collapse = document.createElement('button');
  collapse.type = 'button';
  collapse.textContent = '收起';
  if (landmarkScene) head.append(title, toggle, collapse);
  else head.append(title, collapse);

  const row = document.createElement('div');
  row.className = 'city-nav-row';
  const select = document.createElement('select');
  select.id = 'city-nav-select';
  select.setAttribute('aria-label', '选择要前往的地点');
  const go = document.createElement('button');
  go.type = 'button';
  go.id = 'city-nav-go';
  go.textContent = '前往';
  row.append(select, go);

  const hint = document.createElement('p');
  hint.className = 'city-nav-hint';
  hint.textContent = '点击场景里的楼可看名字/用途/层数；空中目标会切到飞行视角（WASD + 空格/Ctrl）。';

  // 地标视图：每行 = 名字 + 高度 + 参考图缩略图（可能没有）+「前往」。
  // 用 `style.display` 而不是 `hidden`：`.city-nav-row` 这类类选择器会盖掉 UA 的 [hidden]。
  const list = document.createElement('div');
  list.id = 'city-nav-landmark-list';
  list.className = 'city-landmark-list';
  list.style.display = 'none';
  list.style.gap = '6px';
  list.style.marginTop = '8px';
  list.style.maxHeight = '38vh';
  list.style.overflowY = 'auto';

  panel.append(head, row, hint, list);
  document.body.append(panel);

  let landmarks: LandmarkAsset[] | null = null;
  let landmarkTotal = 0;
  let view: 'nav' | 'landmarks' = 'nav';

  const applyView = (): void => {
    const open = view === 'landmarks' && landmarks !== null;
    const collapsed = panel.dataset['collapsed'] === 'true';
    row.style.display = open ? 'none' : '';
    hint.style.display = open ? 'none' : '';
    list.style.display = open && !collapsed ? 'grid' : 'none';
    toggle.textContent = open ? '导航' : '地标';
    toggle.setAttribute('aria-pressed', String(open));
  };

  collapse.addEventListener('click', () => {
    panel.dataset['collapsed'] = panel.dataset['collapsed'] === 'true' ? 'false' : 'true';
    collapse.textContent = panel.dataset['collapsed'] === 'true' ? '展开' : '收起';
    applyView();
  });
  toggle.addEventListener('click', () => {
    if (!landmarks) return;
    view = view === 'landmarks' ? 'nav' : 'landmarks';
    applyView();
  });

  // ── 导航条目 ─────────────────────────────────────────────
  const entries: NavEntry[] = [];
  /**
   * 导航名单来源（按优先级）：
   * 1. `data.navLandmarks`（v3.3，生成器把"具名 + 高"的前 80 栋压成 60 字节/条）——
   *    **瓦片场景必须走这条**：南山 12,202 栋在 tiles 里，`data.buildings` 是空的，
   *    只靠它导航会只剩 1 条（实测）。
   * 2. 回退 `data.buildings`（老数据 / 单 JSON fixture）。
   */
  const nav = (data.navLandmarks ?? []) as Array<{
    id: string; name: string; height: number; kind?: keyof typeof KIND_LABEL; x: number; z: number;
  }>;
  const candidates = nav.length
    ? nav.map(item => ({ id: item.id, name: item.name, height: item.height, kind: item.kind, x: item.x, z: item.z, levels: undefined as number | undefined, source: undefined as string | undefined }))
    : data.buildings
      .filter(building => Boolean(building.name))
      .sort((a, b) => b.height - a.height)
      .slice(0, 80)
      .map(building => {
        const box = buildingBox(building);
        const center = box.getCenter(new THREE.Vector3());
        return {
          id: building.id, name: building.name!, height: building.height, kind: building.kind,
          x: center.x, z: center.z, levels: building.levels, source: building.heightSource as string | undefined,
        };
      });
  for (const item of candidates) {
    // 退距用"名字里没有尺寸信息"的保守值：具名楼多是塔楼，60m 外既能看清又不至于穿进裙房。
    const [spotX, spotZ] = standPoint([item.x, item.z], toward, 60);
    entries.push({
      key: `b:${item.id}`,
      label: `${item.name} · ${Math.round(item.height)}m`,
      detail: `${KIND_LABEL[item.kind ?? 'other'] ?? '其它'}${item.levels ? ` / ${item.levels} 层` : ''}${item.source ? ` / ${HEIGHT_SOURCE_LABEL[item.source] ?? item.source}` : ''}`,
      kind: 'building',
      target: { x: spotX, z: spotZ },
      center: { x: item.x, z: item.z },
      run: () => {
        host.setOverview(false);
        host.teleport(spotX, spotZ);
      },
    });
  }

  const bridge = data.seaBridge;
  if (bridge && bridge.axis.length >= 2) {
    entries.push({
      key: 'bridge',
      label: `深圳湾大桥 · 桥面上空（${Math.round(bridge.axis.length)} 点轴线）`,
      detail: `桥宽 ${bridge.deckWidth.toFixed(1)}m / 桥面高 ${bridge.deckHeight}m`,
      kind: 'bridge',
      target: null,
      run: () => {
        host.setOverview(true);
        // 站在桥轴约 28% 处（主跨塔附近）后退约 6 个采样点，抬头看塔。
        // 为什么不在跨中：站在塔脚下只能拍到一堵墙，看不到双塔互倾。
        const count = bridge.axis.length;
        const towerIndex = Math.min(count - 1, Math.max(1, Math.round(count * 0.28)));
        const tower = bridge.axis[towerIndex]!;
        const back = bridge.axis[Math.max(0, towerIndex - 6)]!;
        const yaw = Math.atan2(-(tower[0] - back[0]), -(tower[1] - back[1]));
        flyTo({ x: back[0], y: bridge.deckHeight + 18, z: back[1], yaw, pitch: 0.05 });
      },
    });
  }

  for (const landmark of (data.skylineLandmarks ?? []) as CitySkylineLandmark[]) {
    entries.push({
      key: `s:${landmark.id}`,
      label: `远景 · ${landmark.name}（${Math.round(landmark.height)}m）`,
      detail: `样区外真实位置 [${Math.round(landmark.center[0])}, ${Math.round(landmark.center[1])}]`,
      kind: 'skyline',
      target: null,
      run: () => {
        host.setOverview(true);
        // 站在楼外 260m、约 0.75 楼高处平视：能看到轮廓与塔冠，又不至于穿进楼里。
        const x = landmark.center[0] - 260;
        const z = landmark.center[1] - 260;
        flyTo({ x, y: landmark.height * 0.75, z, yaw: Math.atan2(-(260), -(-260)), pitch: -0.05 });
      },
    });
  }

  for (const interior of (data.interiors ?? []) as CityInterior[]) {
    const building = data.buildings.find(item => item.id === interior.buildingId);
    if (!building) continue;
    // 门口外侧 9m：`yaw` 是入口朝向（0=+x），沿它朝外退，站定后自动进入判定会触发。
    const x = interior.portal.center[0] + Math.cos(interior.portal.yaw) * 9;
    const z = interior.portal.center[1] + Math.sin(interior.portal.yaw) * 9;
    entries.push({
      key: `i:${interior.buildingId}`,
      label: `进楼 · ${building.name ?? interior.buildingId} 首层`,
      detail: `门口半径 ${interior.portal.radius}m · 房间净高 ${interior.room.height}m`,
      kind: 'interior',
      target: { x, z },
      run: () => {
        host.setOverview(false);
        host.teleport(x, z);
      },
    });
  }

  entries.forEach((entry, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = entry.label;
    select.append(option);
  });

  const flyTo = (pose: { x: number; y: number; z: number; yaw?: number; pitch?: number }): void => {
    // 优先 `__cityFlyTo`（bootWorld 直接挂的），再退 `__worldDebug.flyTo`（installDebug 桥接的）。
    const holder = window as unknown as {
      __cityFlyTo?: (p: typeof pose) => void;
      __worldDebug?: { flyTo?: (p: typeof pose) => void };
    };
    const fn = holder.__cityFlyTo ?? holder.__worldDebug?.flyTo;
    if (fn) {
      fn(pose);
      return;
    }
    host.camera().position.set(pose.x, pose.y, pose.z);
  };

  const travel = (): void => {
    const index = Number(select.value);
    const entry = entries[index];
    if (!entry) return;
    if (entry.kind !== 'skyline' && entry.kind !== 'bridge' && entry.kind === 'building') {
      // 步行目标：先退出飞行，否则相机会被飞行分支接管。
      host.setOverview(false);
    }
    entry.run();
  };
  go.addEventListener('click', travel);
  select.addEventListener('change', () => { /* 只选中，不自动前往（避免误触） */ });

  // ── 「21 栋地标」视图 ───────────────────────────────────────
  /**
   * 为什么另存一份 JSON：一栋核验地标在 GloBFP 里常是多个碎片（福田 21 个带 facade 的
   * 碎片只有 12 个名字），从 `data.buildings` 数不出"21 栋"。清单由
   * `tools/build-city/landmark_assets.py` 按 overrides 条目生成，含楼心/高度/参考图，
   * 瓦片场景（`data.buildings` 为空）也能定位。
   */
  const landmarkMeta = (item: LandmarkAsset): string => {
    const parts = [KIND_LABEL[item.kind ?? 'other'] ?? '其它'];
    parts.push(item.reach === 'air' ? (item.outside ? '样区外 · 只能飞过去看' : '飞行视角') : '地面传送');
    if (item.builtHeight !== undefined && Math.abs(item.builtHeight - item.height) >= 1) {
      // 核验高度与场景里的楼高不一致时说清楚（市民中心 84.7m vs 74.34m），免得用户以为数据打架。
      parts.push(`场景楼高 ${Math.round(item.builtHeight)}m`);
    }
    parts.push(HEIGHT_SOURCE_LABEL[item.heightSource ?? 'override'] ?? '人工核验');
    return parts.join(' · ');
  };

  /** 前往：地面条目走到楼外；样区外/远景层只切飞行视角（玩家位置不动）。 */
  const travelToLandmark = (item: LandmarkAsset): void => {
    const [cx, cz] = item.center;
    if (item.reach === 'air') {
      host.setOverview(true);
      const back = 260;
      flyTo({ x: cx - back, y: Math.max(12, item.height * 0.75), z: cz - back,
        yaw: Math.atan2(-back, -back), pitch: -0.05 });
      return;
    }
    // 站在 60m 外看 600m 的塔只能仰视；退到 0.35×楼高，上限 200m（再远就落到隔街的楼里）。
    const distance = Math.min(200, Math.max(60, item.height * 0.35));
    const [x, z] = standPoint([cx, cz], toward, distance);
    host.setOverview(false);
    host.teleport(x, z);
  };

  const renderLandmarks = (payload: LandmarkPayload): void => {
    landmarks = payload.landmarks;
    landmarkTotal = payload.total ?? payload.count;
    list.replaceChildren();
    const summary = document.createElement('p');
    summary.className = 'city-nav-hint';
    summary.style.margin = '0';
    summary.textContent = `共 ${landmarkTotal} 栋人工核验地标，其中本场景 ${payload.count} 栋；「前往」到楼外可看处，没有参考图的条目只显示文字。`;
    list.append(summary);
    for (const item of payload.landmarks) {
      const line = document.createElement('div');
      line.className = 'city-landmark-row';
      line.dataset['landmark'] = item.name;
      line.style.display = 'flex';
      line.style.alignItems = 'center';
      line.style.gap = '8px';
      if (item.reference?.image) {
        const thumb = document.createElement('img');
        thumb.className = 'city-landmark-thumb';
        thumb.src = item.reference.image;
        thumb.alt = `${item.name} 参考图`;
        thumb.loading = 'lazy';
        thumb.style.width = '44px';
        thumb.style.height = '44px';
        thumb.style.objectFit = 'cover';
        thumb.style.flex = '0 0 auto';
        thumb.style.borderRadius = '4px';
        // `assets/city/reference/` 是 gitignore 的：换机器/CI 没有图。加载失败就藏起来，
        // 不留破图标，也不让 404 反复重试。
        thumb.addEventListener('error', () => { thumb.style.display = 'none'; });
        line.append(thumb);
      } else {
        const blank = document.createElement('span');
        blank.className = 'city-nav-hint';
        blank.style.margin = '0';
        blank.style.flex = '0 0 auto';
        blank.style.width = '44px';
        blank.style.fontSize = '11px';
        blank.textContent = '无图';
        line.append(blank);
      }
      const text = document.createElement('div');
      text.style.flex = '1';
      text.style.minWidth = '0';
      const name = document.createElement('div');
      name.className = 'city-landmark-name';
      name.textContent = `${item.name} · ${Math.round(item.height)}m`;
      const meta = document.createElement('div');
      meta.className = 'city-nav-hint';
      meta.style.margin = '0';
      meta.style.fontSize = '11px';
      meta.textContent = landmarkMeta(item);
      text.append(name, meta);
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'city-landmark-go';
      jump.textContent = '前往';
      jump.setAttribute('aria-label', `前往 ${item.name}`);
      jump.addEventListener('click', () => travelToLandmark(item));
      line.append(text, jump);
      list.append(line);
    }
    toggle.disabled = payload.landmarks.length === 0;
    toggle.title = toggle.disabled ? '本场景没有地标清单' : '';
    applyView();
  };

  if (landmarkScene) {
    void fetch(`assets/city/${landmarkScene}/landmarks.json`)
      .then(response => (response.ok ? response.json() : null))
      .then((payload: LandmarkPayload | null) => {
        if (!payload || !Array.isArray(payload.landmarks) || !payload.landmarks.length) return;
        renderLandmarks(payload);
      })
      .catch(() => { /* 文件不存在/解析失败：地标按钮保持不可用，不影响下拉导航 */ });
  }

  // ── 点选建筑：解析式 AABB 拾取（不依赖批次顶点）────────────────
  const card = document.createElement('aside');
  card.id = 'city-pick';
  card.hidden = true;
  document.body.append(card);
  /**
   * 信息卡显隐的唯一入口：同时向 HUD 广播。
   * 宝安的小地图在右上（top:84 right:16），卡片在右上（top:96 right:16）会重叠；
   * HUD（`ui/hud.ts`）听 `city-pick` 事件把地图淡出。**反向依赖不允许**：HUD 不知道 explorer。
   */
  const setPickOpen = (open: boolean): void => {
    card.hidden = !open;
    window.dispatchEvent(new CustomEvent('city-pick', { detail: { open } }));
  };
  const helper = new THREE.Box3Helper(new THREE.Box3(), 0x7fd4ff);
  helper.visible = false;
  const world = host.scene();
  world.add(helper);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const _forward = new THREE.Vector3();

  /**
   * 卡片渲染的唯一入口（建筑 AABB 点选与「导航清单回退」共用）。
   * 为什么抽出：瓦片场景（futian/nanshan）的 `data.buildings` 只含 index 里带 rings 的
   * 少数地标，导航清单里的楼大多没有 AABB；回退路径要复用同一张卡片，不该复制一遍 DOM 拼装。
   */
  const renderPickCard = (info: {
    id: string; name: string; height: number; kind?: string;
    levels?: number; heightSource?: string; box: THREE.Box3;
  }): void => {
    helper.box.copy(info.box);
    helper.visible = true;
    const link = referenceLinks[info.id];
    const image = link?.bestImage
      ? `<img class="city-pick-img" src="${link.bestImage}" alt="${escapeHtml(info.name || info.id)} 参考图" />`
      : '';
    const meta = [KIND_LABEL[info.kind ?? 'other'] ?? '其它', `${Math.round(info.height)}m`];
    if (info.levels) meta.push(`${info.levels} 层`);
    if (info.heightSource) meta.push(HEIGHT_SOURCE_LABEL[info.heightSource] ?? info.heightSource);
    card.innerHTML = [
      '<div class="city-pick-head"><strong>', escapeHtml(info.name || '（未命名体块）'), '</strong>',
      '<button type="button" id="city-pick-close" aria-label="关闭">×</button></div>',
      `<div class="city-pick-meta">${meta.join(' · ')}</div>`,
      image,
      `<div class="city-pick-id">${escapeHtml(info.id)}</div>`,
    ].join('');
    setPickOpen(true);
    card.querySelector('#city-pick-close')?.addEventListener('click', () => { setPickOpen(false); helper.visible = false; });
  };

  /**
   * 瓦片场景的点选回退（W-052 的真因就在这里，不是"相机在盒体内"）：
   * `data.buildings` 只由 `cityDataFromIndex` 从 index 里**带 rings 的地标**构造——futian/nanshan
   * 各只有 1 栋（平安金融中心 / 春笋），而导航清单有 80 栋。点其余楼时射线在这唯一的 AABB
   * 上必然取空（`pick=None`，与相机位置无关）。回退做法：没有任何 AABB 命中时，在导航清单里
   * 找**楼心投影最靠近点击**的那栋（仅相机前方），用它的 id/name/height 出卡；阈值 NDC 0.12，
   * 点空地不误弹。只在前方、且只在 AABB 全空时生效，不影响原本能命中的场景（如 nanshan 春笋）。
   */
  const NAV_PICK_NDC = 0.12;

  const pick = (event: PointerEvent): void => {
    const canvas = host.canvas();
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    const camera = host.camera();
    raycaster.setFromCamera(pointer, camera);
    // 收集所有命中，**优先具名建筑**：射线经常先穿过楼前的小体块（8m 的雨棚/设备房），
    // 直接取最近会一直显示"（未命名体块）"——用户点的是那栋楼，不是门口的盒子。
    const hits: Array<{ building: CityBuilding; distance: number }> = [];
    for (const building of data.buildings) {
      const box = buildingBox(building);
      const hit = raycaster.ray.intersectBox(box, new THREE.Vector3());
      if (!hit) continue;
      hits.push({ building, distance: hit.distanceTo(raycaster.ray.origin) });
    }
    hits.sort((a, b) => a.distance - b.distance);
    const nearest = hits[0];
    let best: { building: CityBuilding; distance: number } | null = nearest ?? null;
    if (nearest && !nearest.building.name) {
      const named = hits.find(hit => hit.building.name && hit.distance < nearest.distance + 250);
      if (named) best = named;
    }
    if (best) {
      const building = best.building;
      renderPickCard({
        id: building.id, name: building.name ?? '', height: building.height,
        kind: building.kind, levels: building.levels, heightSource: building.heightSource,
        box: buildingBox(building),
      });
      return;
    }

    // 回退：导航清单里楼心投影最靠近点击的楼（瓦片场景无 AABB 的楼）。
    let navBest: (typeof nav)[number] | null = null;
    let navBestDist = Infinity;
    const forward = camera.getWorldDirection(_forward);
    for (const item of nav) {
      if (!item || !(item.height > 0)) continue;
      const point = new THREE.Vector3(item.x, item.height * 0.5, item.z);
      if (forward.dot(point.clone().sub(camera.position)) <= 0) continue; // 楼心在相机后方
      const ndc = point.project(camera);
      if (ndc.z < -1 || ndc.z > 1) continue;
      const d = Math.hypot(ndc.x - pointer.x, ndc.y - pointer.y);
      if (d < navBestDist) { navBestDist = d; navBest = item; }
    }
    if (navBest && navBestDist <= NAV_PICK_NDC) {
      const half = 6;
      renderPickCard({
        id: navBest.id, name: navBest.name, height: navBest.height, kind: navBest.kind,
        box: new THREE.Box3(
          new THREE.Vector3(navBest.x - half, 0, navBest.z - half),
          new THREE.Vector3(navBest.x + half, navBest.height, navBest.z + half),
        ),
      });
      return;
    }
    setPickOpen(false);
    helper.visible = false;
  };
  host.canvas().addEventListener('pointerdown', pick);

  // 参考图挂接表（可选；失败不影响导航）
  void fetch('assets/city/ident/reference-links.json')
    .then(response => (response.ok ? response.json() : null))
    .then((payload: { links?: Record<string, Record<string, { dir: string; bestImage: string | null; imageCount: number }>> } | null) => {
      const scene = data.name;
      const bucket = payload?.links?.[sceneKeyOf(scene)] ?? {};
      referenceLinks = {};
      for (const [id, value] of Object.entries(bucket)) referenceLinks[id] = value;
    })
    .catch(() => { /* 没有取色/参考表就只显示文字信息 */ });

  const debugHolder = window as unknown as { __worldDebug?: Record<string, unknown> };
  debugHolder.__worldDebug ??= {};
  debugHolder.__worldDebug['explorer'] = {
    entries: entries.map(entry => ({ key: entry.key, label: entry.label, kind: entry.kind, target: entry.target, center: entry.center ?? null })),
    travel: (index: number) => { select.value = String(index); travel(); },
    /** 地标视图的状态（验收脚本用它等待异步 JSON；判据仍以 DOM 为准）。 */
    landmarkView: () => ({
      scene: landmarkScene, view, total: landmarkTotal, count: landmarks?.length ?? 0,
      names: landmarks?.map(item => item.name) ?? [],
    }),
    /**
     * 点选实际能命中的楼 id 集合：`data.buildings`（有 AABB）∪ 导航清单（有高度，走投影回退）。
     * 验收脚本用它断言"导航目标确实在可点选范围内"，防 `data.buildings` 在瓦片场景漏楼时
     * 点位又静默失效（W-052 的回归点）。
     */
    pickableIds: () => {
      const ids = new Set(data.buildings.map(building => building.id));
      for (const item of nav) if (item && item.height > 0) ids.add(item.id);
      return [...ids];
    },
  };

  return () => {
    panel.remove();
    card.remove();
    world.remove(helper);
    host.canvas().removeEventListener('pointerdown', pick);
  };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}

/** `data.name` → `reference-links.json` 的 scene 键（'福田 · 街区原型' → 'futian'）。 */
function sceneKeyOf(name: string): string {
  if (name.includes('深圳湾')) return 'szbay';
  if (name.includes('宝安')) return 'baoan-pilot';
  if (name.includes('全域')) return 'nanshan-wide';
  if (name.includes('南山')) return 'nanshan';
  return 'futian';
}

/**
 * `data.name` → 地标清单所在目录；null = 本场景没有人工核验清单（桥/宝安）。
 * `nanshan-wide` 与 nanshan 是同一片区（wide 只是外框更大），共用 nanshan 的清单。
 */
function landmarkSceneOf(name: string): 'futian' | 'nanshan' | null {
  if (name.includes('深圳湾') || name.includes('宝安')) return null;
  if (name.includes('福田')) return 'futian';
  if (name.includes('南山') || name.includes('全域')) return 'nanshan';
  return null;
}
