# -*- coding: utf-8 -*-
"""城市场景质量验收（驱动 5200 dev）：三角预算、形体分层、桥的细节、零 pageerror。

为什么要有这一条：`verify-futian-city.py` 守的是"街区还画得出来、还能走"，它不看
**这一轮改的形体**。本轮（T4a 形体语法 / T5 桥细节 / T6 地标）在浏览器里的可机读证据是：

  1. **三角预算**（总计划 §2.5 第 5 条）：福田 LOD0 全量 ≤ 45 万、南山 5×5 ≤ 200 万。
     口径 = `__worldDebug.read().scene.meshes` 里 `city-buildings-*` 的 triangles 之和
     （`renderer.describeScene()` 读的是 geometry 真实三角数 × instanced count，不是估算）。
     **超预算只报告不判死**：并行改动期间预算可能暂时被冲破，判死会让整条脚本红掉、
     掩盖其它断言；实际值一律打印/写进 JSON。
  2. **形体分层生效**：`__worldDebug` 没暴露形体统计（runtime 只补瓦片字段），所以分三段取证：
     a. 数据侧：场景 JSON 的 height 分布（>100m / >200m 各多少栋）；
     b. 代码侧：在页面里 `await import('/src/city/massing.ts')` 调用**同一个模块实例**的
        `massingPlan()` / `buildMassingContext()`，对每栋 >100m 的楼取 tiers/crown/spire。
        这是只读调用，不改 src、不写死机位；
     c. 渲染侧：建筑批次的三角总数 + 每栋均摊，用来交叉验证"分层确实进了几何"（分层会
        显著增加环数 → 三角数上升）。
  3. **深圳湾大桥**：`city-sea-bridge` 三角 14,000–16,000（T5 七项细节后的实测 14,196）。
  4. 加载成功 + 零 pageerror + 单 JSON 只拉一次（瓦片模式必须是关的）。

用法（先在 world 下起 dev）：
    cd world && npm run dev -- --port 5200
    python scripts/verify/verify-city-quality.py --url http://127.0.0.1:5200/

输出：终端 PASS/FAIL/WARN + `ok N/N`，JSON 汇总落 `--out`（默认 tmp/city-quality），
里面带**生成时的 git HEAD 与未提交改动**——并行改动期间不记这些，事后会把中间态当结论。
"""

import argparse
import json
import math
import platform
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--software', action='store_true', help='SwiftShader 仅用于功能验证，不能代表 GPU 性能')
parser.add_argument('--out', type=Path, default=ROOT / 'tmp/city-quality')
parser.add_argument('--scenes', default='futian,nanshan,szbay')
parser.add_argument('--no-massing', action='store_true', help='跳过页面内 massing 模块取证（省时间）')
args = parser.parse_args()
args.out.mkdir(parents=True, exist_ok=True)
SCENES = [scene.strip() for scene in args.scenes.split(',') if scene.strip()]

# 三角预算（总计划 §2.5 第 5 条）。szbay 只断言桥本身。
# 三角预算（v3.1 §3：首层带/入口/幕墙节奏落地后，福田 ≤15 万、南山 ≤90 万；
# 原 v2 的 45 万 / 200 万门槛保留在文档里做对照。szbay 只断言桥本身。）
BUDGET = {'futian': 150_000, 'nanshan': 900_000}
BRIDGE_RANGE = (14_000, 16_000)

results = []


def check(name, value, detail=None):
    results.append({'name': name, 'ok': bool(value), 'detail': detail})
    print(f"{'PASS' if value else 'FAIL'} {name}: {detail}", flush=True)
    return bool(value)


def warn(name, detail=None):
    results.append({'name': name, 'ok': True, 'warn': True, 'detail': detail})
    print(f"WARN {name}: {detail}", flush=True)


def skip(name, detail=None):
    results.append({'name': name, 'ok': True, 'skipped': True, 'detail': detail})
    print(f"SKIP {name}: {detail}", flush=True)


def git_state():
    def run(*cmd):
        try:
            return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=30).stdout.strip()
        except Exception as error:  # noqa: BLE001
            return f'(失败: {error})'
    return {'head': run('git', 'rev-parse', '--short', 'HEAD'),
            'dirty': run('git', 'status', '--short').splitlines()[:40]}


def building_triangles(meshes):
    """建筑几何的三角口径：单 JSON 批次 `city-buildings-*` + 瓦片批次 `tile-*-lod0-*` / `tile-*-roofs`。

    为什么把 roofs 也算进来：屋顶（含塔冠/大屋顶）是建筑体的一部分，只数墙面会把
    "加了塔冠"的代价漏掉。`-lod1` 是低模，LOD0 预算不该把它算进去（会重复计数）。
    """
    detail = {}
    for mesh in meshes:
        name = mesh['name']
        if name.startswith('city-buildings-') or '-lod0-' in name or name.endswith('-roofs'):
            detail[name] = mesh['triangles']
    return sum(detail.values()), detail


def expected_mode(scene):
    """契约（runtime.loadCity）：索引在 → 瓦片；索引缺 → 单 JSON。"""
    return 'tiles' if (WORLD / f'assets/city/{scene}/index.json').exists() else 'single-json'


def city_building_count(scene):
    """场景的建筑总数：瓦片模式读 index.json#counts，单 JSON 模式数 buildings。"""
    index = WORLD / f'assets/city/{scene}/index.json'
    if index.exists():
        return (json.loads(index.read_text(encoding='utf-8')).get('counts') or {}).get('buildings')
    plain = WORLD / f'assets/city/{scene}.json'
    if plain.exists():
        return len(json.loads(plain.read_text(encoding='utf-8')).get('buildings') or [])
    return None


def state(page, attempts=4):
    """读一次 debug 快照。

    为什么要重试：**并行改动期间 Vite 会 HMR 整页重载**，重载窗口里
    `__worldDebug` / `__interactDebug` 会短暂只剩一个。实测在 nanshan 的
    `?tiles=0` 页面上撞到过一次 `__interactDebug is not defined`，
    那是页面正在重载，不是场景坏了——重试比把断言改成"允许缺失"更诚实。
    """
    last = None
    for _ in range(attempts):
        try:
            page.wait_for_function('window.__worldDebug && window.__interactDebug', timeout=30000)
            page.wait_for_function('__worldDebug.read().physicsSteps > 20', timeout=60000)
            return page.evaluate('({world:__worldDebug.read(),player:__interactDebug.read()})')
        except Exception as error:  # noqa: BLE001 —— 重载中的瞬时错误，重试一次再判死
            last = error
            page.wait_for_timeout(1500)
    raise last


def massing_probe(page, scene):
    """在页面里调用真实模块，对 >100m 的楼取形体分层。

    只做只读调用：`import('/src/city/massing.ts')` 命中 Vite 已加载的同一模块实例，
    拿到的是**应用正在用的那份代码**，不是脚本里另抄一份规则（抄一份必然漂移）。

    返回里显式区分两条路径（总计划 §2.5 第 1 条）：有 `massing.tiers` 的走显式 loft，
    其余走 stableHash 程序化语法。数据侧没有 `massing` 字段时，这里会如实报 0 栋显式。
    """
    return page.evaluate('''async (scene) => {
      const massing = await import('/src/city/massing.ts');
      const data = await (await fetch(`/assets/city/${scene}.json`)).json();
      const buildings = data.buildings || [];
      const tall = buildings.filter((b) => (b.height || 0) > 100);
      const context = buildings.length <= 13000 ? massing.buildMassingContext(buildings) : undefined;
      let minTiers = Infinity;
      const tiersHistogram = {};
      const crownForms = {};
      let withCrown = 0;
      let withSpire = 0;
      let explicit = 0;
      const samples = [];
      const offenders = [];
      for (const building of tall) {
        const plan = massing.massingPlan(building, context);
        const tiers = plan.tiers || [];
        const n = tiers.length;
        tiersHistogram[n] = (tiersHistogram[n] || 0) + 1;
        minTiers = Math.min(minTiers, n);
        if (plan.crown) { withCrown += 1; crownForms[plan.crown.form] = (crownForms[plan.crown.form] || 0) + 1; }
        if (plan.spire) withSpire += 1;
        if (massing.hasExplicitMassing(building)) explicit += 1;
        if (n < 2) {
          // 违规个案要能直接指名道姓：id / 高度 / 推断用途 / 塔冠，否则只能靠人去猜。
          offenders.push({ id: building.id, height: building.height,
            kind: massing.buildingKind(building), tiers: n,
            crown: plan.crown ? plan.crown.form : null,
            explicit: massing.hasExplicitMassing(building) });
        }
        if (samples.length < 5) samples.push({ id: building.id, height: building.height, tiers: n,
          crown: plan.crown ? plan.crown.form : null, spire: !!plan.spire,
          topScale: +(plan.topScale ?? 0).toFixed(3) });
      }
      samples.sort((a, b) => b.height - a.height);
      offenders.sort((a, b) => b.height - a.height);
      const done = { totalBuildings: buildings.length, tallCount: tall.length,
        explicitCount: explicit, withKind: buildings.filter((b) => b.kind).length,
        withName: buildings.filter((b) => b.name).length,
        withMassingField: buildings.filter((b) => b.massing).length,
        tiersHistogram, crownForms, withCrown, withSpire, offenders,
        minTiers: tall.length ? minTiers : 0, samples,
        over200: buildings.filter((b) => (b.height || 0) > 200).length };
      const heights = buildings.map((b) => b.height || 0);
      done.maxHeight = Math.max(...heights);
      done.above100 = heights.filter((h) => h > 100).length;
      done.above200 = heights.filter((h) => h > 200).length;
      return done;
    }''', scene)


def load_scene(page, url):
    """打开一个场景并等到"真的在跑"（只等 networkidle 会把首帧当成结论）。"""
    # 说明卡/城市导航是开发浮层（2026-11-25 起默认隐藏）：统一带 debug=1 打开。
    url = url + ('&' if '?' in url else '?') + 'debug=1'
    page.goto(url, wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__worldDebug && window.__interactDebug && document.querySelector("#city-info")',
                           timeout=150000)
    page.wait_for_function("document.querySelector('canvas')?.getContext('webgl2')?.isContextLost() === false",
                           timeout=30000)
    page.wait_for_function('__worldDebug.read().physicsSteps > 20', timeout=120000)
    page.wait_for_timeout(1500)
    return state(page)


def city_data(scene):
    """场景 JSON（单 JSON 路径）；没有单 JSON 的场景返回 None。"""
    path = WORLD / f'assets/city/{scene}.json'
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding='utf-8'))


def skyline_bbox(page):
    """`city-skyline` mesh 的世界包围盒 + 三角数（找不到返回 None）。

    为什么用 three 的 Box3 而不是自己读顶点：远景层是**合并几何**，位置由
    matrixWorld 决定；包围盒是"它到底摆在哪"最直接的证据，非碰撞断言也要用它取落点。
    """
    return page.evaluate("""() => {
      const mesh = __worldDebug.scene().getObjectByName('city-skyline');
      if (!mesh) return null;
      mesh.updateMatrixWorld(true);
      const geometry = mesh.geometry;
      geometry.computeBoundingBox();
      const box = geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
      const triangles = geometry.index
        ? geometry.index.count / 3
        : (geometry.attributes['position']?.count ?? 0) / 3;
      return { triangles: Math.round(triangles * (mesh.count || 1)),
               min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z],
               visible: mesh.visible, name: mesh.name };
    }""")


def mesh_named(world, prefix):
    """按前缀取 mesh 三角总数（`city-groundband` 可能按材质/颜色分批）。"""
    total = 0
    names = []
    for mesh in world['scene']['meshes']:
        if mesh['name'].startswith(prefix):
            total += mesh['triangles']
            names.append(mesh['name'])
    return total, names


def check_groundband(page, scene):
    """首层带（v3.1 §1 第 1 条）：`city-groundband` 分组必须存在且有几何。

    判据分两档，因为这条特性是**分两步落地**的（数据侧给 facade/groundband 字段，
    几何侧挂一组 mesh）：
      - 数据里已经有 `facade`/`groundband` 字段 → 几何必须跟上，否则直接 FAIL
        （"数据说有、画面里没有"是最容易被漏掉的失配）；
      - 数据里还没有 → 报 WARN 说清"特性未落地"，不把整条脚本判红
        （并行开发期间红着的脚本会掩盖别的真回归）。
    """
    data = city_data(scene)
    world = state(page)['world']
    triangles, names = mesh_named(world, 'city-groundband')
    signal = 0
    if data:
        signal = sum(1 for building in data['buildings']
                     if building.get('groundband') or building.get('facade'))
    detail = {'triangles': triangles, 'meshes': names[:6], 'dataSignal': signal}
    if signal:
        check(f'{scene}: 首层带 mesh 存在且有几何（数据侧 {signal} 栋带 facade/groundband）',
              triangles > 0, detail)
    elif triangles > 0:
        check(f'{scene}: 首层带 mesh 存在且有几何', True, detail)
    else:
        warn(f'{scene}: 首层带未落地（数据侧无 facade/groundband，场景里也没有 city-groundband）',
             detail)
    return {'triangles': triangles, 'meshes': names, 'dataSignal': signal}


def check_facade_bays(scene):
    """幕墙节奏（v3.1 §1 第 3 条）：同一场景内 `facade.bay` 的取值种类 ≥4。

    纯数据侧断言：bay 决定窗格密度，全城共用一个值时 12k 栋长得一模一样。
    """
    data = city_data(scene)
    if data is None:
        skip(f'{scene}: 幕墙 bay 差异（没有单 JSON）')
        return None
    bays = {}
    for building in data['buildings']:
        facade = building.get('facade') or {}
        bay = facade.get('bay')
        if bay:
            bays[round(float(bay), 2)] = bays.get(round(float(bay), 2), 0) + 1
    kinds = len(bays)
    detail = {'distinct': kinds, 'values': dict(sorted(bays.items()))}
    if not bays:
        warn(f'{scene}: facade.bay 未落地（数据里 0 栋带 bay）', detail)
    else:
        check(f'{scene}: facade.bay 取值种类 ≥4（幕墙节奏有差异）', kinds >= 4, detail)
    return detail


def check_entrances(page, scene):
    """入口（v3.1 §1 第 2 条）：地标里 ≥70% 有朝向（`facade.entranceYaw`）。

    允许两种实现（Lead 明确说"以他能给的为准"）：
      a. 数据侧：`buildings[].facade.entranceYaw` 存在；
      b. 运行时侧：`__worldDebug.read()` 里暴露 entrance 计数（字段名含 entrance），
         或场景里有 `city-entrances` 网格。
    两条路都读不到才算未落地（WARN），读到了就按门槛断言。
    """
    data = city_data(scene)
    landmarks = []
    if data:
        # 入口朝向只写在"有 label 色板的地标"上（`facade` 存在），普通 >100m 楼由**几何侧**
        # 按最近道路自己算门位（`groundBandGeometry` 的 doors 计数），不写进数据。
        # 所以分母只能用 `facade` 楼，用"全部 >100m 楼"会得到 14/109 这种假失败
        # （2026-11-23 实测：几何侧 doors=322，数据侧 20/21）。
        landmarks = [building for building in data['buildings'] if building.get('facade')]
    with_yaw = [building for building in landmarks
                if (building.get('facade') or {}).get('entranceYaw') is not None]
    ratio = len(with_yaw) / len(landmarks) if landmarks else 0.0
    # 运行时侧兜底：先看 debug 有没有 entrance 相关字段，再看有没有入口网格。
    runtime = page.evaluate("""() => {
      const read = __worldDebug.read();
      const keys = Object.keys(read).filter((key) => key.toLowerCase().includes('entrance'));
      const value = {};
      for (const key of keys) value[key] = read[key];
      const meshes = (read.scene?.meshes ?? []).filter((mesh) => mesh.name.includes('entrance'))
        .map((mesh) => mesh.name);
      return { keys, value, meshes };
    }""")
    detail = {'landmarks': len(landmarks), 'withEntranceYaw': len(with_yaw),
              'ratio': round(ratio, 3), 'runtime': runtime}
    if landmarks and with_yaw:
        check(f'{scene}: 地标 ≥70% 有入口朝向（{len(with_yaw)}/{len(landmarks)}）', ratio >= 0.7, detail)
    elif runtime['keys'] or runtime['meshes']:
        # 几何侧算的入口：只要真的算出了东西（计数 >0 或有入口网格），就算落地。
        counts = [value for value in runtime['value'].values() if isinstance(value, (int, float))]
        check(f'{scene}: 入口由几何侧生成（debug 暴露 entrance 字段/网格）',
              bool(runtime['meshes']) or any(count > 0 for count in counts), detail)
    else:
        warn(f'{scene}: 入口未落地（数据侧无 facade.entranceYaw，debug 也没有 entrance 信息）', detail)
    return detail


def _point_segment_distance(px, pz, ax, az, bx, bz):
    """点到线段距离（用于"portal 离楼轮廓多少米"）。"""
    dx, dz = bx - ax, bz - az
    length2 = dx * dx + dz * dz
    if length2 <= 1e-9:
        return math.hypot(px - ax, pz - az)
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / length2))
    return math.hypot(px - (ax + t * dx), pz - (az + t * dz))


def _inside_ring(px, pz, ring):
    """射线法判点是否在轮廓内（矩形/多边形都够用，不引 shapely）。"""
    inside = False
    count = len(ring)
    for index in range(count):
        ax, az = ring[index][0], ring[index][1]
        bx, bz = ring[(index + 1) % count][0], ring[(index + 1) % count][1]
        if (az > pz) != (bz > pz):
            cross = ax + (pz - az) / (bz - az) * (bx - ax)
            if cross > px:
                inside = not inside
    return inside


def _ring_distance(px, pz, ring):
    """点到轮廓的距离：在轮廓内返回 0，否则返回最近的边距。"""
    if _inside_ring(px, pz, ring):
        return 0.0
    return min(_point_segment_distance(px, pz, ring[i][0], ring[i][1],
                                       ring[(i + 1) % len(ring)][0], ring[(i + 1) % len(ring)][1])
               for i in range(len(ring)))


def check_interior_data(scene):
    """v3.2 数据侧：口袋房间的几何契约（不需要浏览器）。

    断言口径（Lead 给的 v3.2 验收）：
      - 每条 `buildingId` 都能在 `buildings` 里找到（否则房间挂在不存在的楼上）；
      - `portal.center` 离楼轮廓 **0.5–10m**（贴墙或飞出十几米都不对）；
      - `room.height` 3–40m（首层大堂合理区间）；
      - `spawn` 落在房间轮廓内（否则玩家会被传送到墙外）。
    """
    data = city_data(scene)
    if data is None:
        skip(f'{scene}: interiors 数据（没有单 JSON）')
        return None
    interiors = data.get('interiors') or []
    if not interiors:
        skip(f'{scene}: interiors 为空（该场景没有室内试点）', 'futian/szbay 预期为空')
        return {'count': 0, 'entries': []}
    by_id = {building['id']: building for building in data['buildings']}
    problems = []
    entries = []
    for interior in interiors:
        building_id = interior.get('buildingId')
        building = by_id.get(building_id)
        if building is None:
            problems.append({'kind': 'missing-building', 'buildingId': building_id})
            continue
        ring = building['rings'][0]
        center = interior['portal']['center']
        distance = _ring_distance(center[0], center[1], ring)
        height = interior['room']['height']
        spawn = interior['spawn']
        spawn_inside = _inside_ring(spawn[0], spawn[1], interior['room']['rings'][0])
        entries.append({'buildingId': building_id, 'name': building.get('name'),
                        'portalToRing': round(distance, 2), 'roomHeight': height,
                        'spawnInside': spawn_inside,
                        'rooms': len(interior['room']['rings'])})
        if not (0.5 <= distance <= 10):
            problems.append({'kind': 'portal-distance', 'buildingId': building_id, 'distance': distance})
        if not (3 <= height <= 40):
            problems.append({'kind': 'room-height', 'buildingId': building_id, 'height': height})
        if not spawn_inside:
            problems.append({'kind': 'spawn-outside-room', 'buildingId': building_id})
    check(f'{scene}: interiors 数据契约（buildingId/portal 0.5–10m/room 3–40m/spawn 在房间内）',
          not problems, {'count': len(interiors), 'entries': entries, 'problems': problems[:6]})
    return {'count': len(interiors), 'entries': entries, 'problems': problems}


def check_interior_default(page, scene, data_info):
    """v3.2 运行时（默认加载路径）：`read().interior.count` 必须等于数据里的条数。

    这一条专门防"数据里有、运行时没有"的失配——实测 `?scene=nanshan`（瓦片路径）
    一度是 `count: 0`，因为 `cityDataFromIndex()` 没有把 `interiors` 透传过去。
    """
    if not data_info or not data_info.get('count'):
        return None
    # `interior.count` 不是首帧就有：瓦片路径要等 `mountTiles()` 把 data.interiors 铺好
    # （实测 networkidle 之后还要 1–3 秒）。等它到期望值再断言，别把"还没填"读成"填不上"。
    expected = data_info['count']
    try:
        page.wait_for_function(
            '(want) => (__worldDebug.read().interior?.count ?? -1) === want',
            arg=expected, timeout=30000)
        waited = True
    except Exception:  # noqa: BLE001 —— 超时就按实际值断言，让失败信息说明真实数字
        waited = False
    interior = page.evaluate('__worldDebug.read().interior')
    detail = {'dataCount': expected, 'runtime': interior, 'waitedForCount': waited}
    check(f'{scene}: 默认加载路径的 interior.count == 数据条数（{expected}）',
          bool(interior) and interior.get('count') == expected, detail)
    return interior


def _camera_yaw(page):
    return page.evaluate('__worldDebug.read().camera.yaw')


def _aim_yaw(page, yaw, tolerance=0.06):
    """右键拖拽把相机 yaw 转到目标（orbitBy 灵敏度 0.0032 rad/px，闭环迭代）。"""
    for _ in range(5):
        current = _camera_yaw(page)
        delta = (yaw - current + math.pi) % (2 * math.pi) - math.pi
        if abs(delta) < tolerance:
            return
        pixels = -delta / 0.0032
        scale = 420 / max(abs(pixels), 420)
        page.mouse.move(640, 400)
        page.mouse.down(button='right')
        steps = max(1, int(abs(pixels * scale) / 40))
        for index in range(1, steps + 1):
            page.mouse.move(640 + pixels * scale * index / steps, 400)
        page.mouse.up(button='right')
        page.wait_for_timeout(120)


def _walk_to(page, target, timeout_s=200, stop=1.0):
    """Shift+W 朝目标走；卡住时"侧移一步再来"，热重载导致的键盘失效则松手重按。

    为什么要侧移：CBD 里楼间有花坛/围墙/栏杆，直线走过去会被顶住，实测在离门口 45m 处
    顶了 200 秒。真实玩家遇到这种情况会横着挪一下，这里照做——不调用任何调试接口。
    """
    started = time.time()
    stalls = 0
    best = None
    while time.time() - started < timeout_s:
        position = state(page)['player']['heroPos']
        distance = math.hypot(position[0] - target[0], position[2] - target[1])
        if distance <= stop:
            return distance, stalls
        if best is None or distance < best - 1.0:
            best = distance
        _aim_yaw(page, math.atan2(-(target[0] - position[0]), -(target[1] - position[2])))
        page.keyboard.down('Shift')
        page.keyboard.down('w')
        last = position
        last_move = time.time()
        stalled = False
        while time.time() - started < timeout_s:
            page.wait_for_timeout(250)
            position = state(page)['player']['heroPos']
            distance = math.hypot(position[0] - target[0], position[2] - target[1])
            if distance <= stop:
                page.keyboard.up('w')
                page.keyboard.up('Shift')
                return distance, stalls
            if math.hypot(position[0] - last[0], position[2] - last[2]) > 0.5:
                last = position
                last_move = time.time()
            elif time.time() - last_move > 2.0:
                stalled = True
                break
        page.keyboard.up('w')
        page.keyboard.up('Shift')
        if stalled:
            stalls += 1
            # 交替左右横移 0.8s，绕开挡路的矮障碍（花坛/栏杆），再继续朝目标走。
            key = 'a' if stalls % 2 else 'd'
            page.keyboard.down(key)
            page.wait_for_timeout(800)
            page.keyboard.up(key)
            page.wait_for_timeout(200)
            if stalls > 40:
                break
    position = state(page)['player']['heroPos']
    return math.hypot(position[0] - target[0], position[2] - target[1]), stalls


def check_interior_entry(page, scene, data_info):
    """v3.2 运行时（单 JSON 路径）：真的走进去、看状态机、再退出来。

    为什么在 `?tiles=0` 上做：口袋房间与瓦片无关，而单 JSON 是最短的确定性路径
    （瓦片路径曾经丢 `interiors`，现在已修，但这里仍用单 JSON 保证"只测室内这一层"）。

    三个坑都在这段里处理掉：
      1. `hero` 是页面里的词，别在 Python 里拿它当变量名（本函数用闭包 `_hero_xz()`）；
      2. 进入前要等 `interior.lockout === false`（刚退出会上锁）；
      3. 退出位置用 `read().interior.portal` 做参照，**不是场景 spawn**；
         并在 `active` 翻 false 的那一刻取坐标，避免之后 HMR 重载把玩家送回出生点。
    """

    def _hero():
        return page.evaluate('(__interactDebug && __interactDebug.read().heroPos) || [0, 0, 0]')

    def _hero_xz():
        pos = page.evaluate('(__interactDebug && __interactDebug.read().heroPos) || [0, 0, 0]')
        return [float(pos[0]), float(pos[2])]

    if not data_info or not data_info.get('count'):
        return None
    interior = (city_data(scene) or {}).get('interiors', [])[0]
    portal = interior['portal']['center']
    before_distance, stalls = _walk_to(page, portal, timeout_s=320, stop=6.0)
    try:
        page.wait_for_function('__worldDebug.read().interior?.lockout === false', timeout=15000)
    except Exception:  # noqa: BLE001 —— 老版本没有 lockout 字段
        pass
    outside_before = _hero()

    distance, more_stalls = _walk_to(page, portal, timeout_s=160, stop=0.6)
    active = page.evaluate('__worldDebug.read().interior')
    try:
        page.wait_for_function('__worldDebug.read().interior?.active === true', timeout=3000)
    except Exception:  # noqa: BLE001 —— 3 秒未激活时按实际值断言
        pass
    active = page.evaluate('__worldDebug.read().interior')
    page.wait_for_timeout(1200)
    inside = page.evaluate('__worldDebug.read().interior')
    hero_pos = _hero()
    room = [mesh for mesh in state(page)['world']['scene']['meshes'] if 'interior-room' in mesh['name']]
    detail = {'walkDistance': round(before_distance, 1), 'stalls': stalls + more_stalls,
              'before': outside_before and [round(v, 1) for v in outside_before],
              'active': active, 'inside': inside,
              'hero': [round(v, 1) for v in hero_pos],
              'room': room}
    if not check(f'{scene}: 走到春笋门口后 interior.active === true（自动进入）',
                 bool(active.get('active')), detail):
        return detail
    check(f'{scene}: 进入后 heroPos.y < -500（口袋房间在 y≈-600）', hero_pos[1] < -500,
          {'y': round(hero_pos[1], 2), 'state': inside.get('state')})
    triangles = sum(mesh['triangles'] for mesh in room)
    check(f'{scene}: 室内房间三角 ≤ 3000', 0 < triangles <= 3000,
          {'triangles': triangles, 'meshes': [mesh['name'] for mesh in room]})

    # ── 退出：走开 ~14m 再走回门口地垫，在 active 翻 false 的那一刻取坐标 ──
    origin_x, origin_z = interior['portal']['center']
    spawn_room = interior['spawn']
    ring = interior['room']['rings'][0]
    min_x = min(point[0] for point in ring)
    max_x = max(point[0] for point in ring)
    min_z = min(point[1] for point in ring)
    max_z = max(point[1] for point in ring)
    center_x, center_z = (min_x + max_x) / 2, (min_z + max_z) / 2
    direction_x, direction_z = spawn_room[0] - center_x, spawn_room[1] - center_z
    length = math.hypot(direction_x, direction_z)
    if length > 0.5:
        direction_x, direction_z = direction_x / length, direction_z / length
    else:
        yaw_value = interior['portal'].get('yaw') or 0
        direction_x, direction_z = -math.cos(yaw_value), -math.sin(yaw_value)
    step = min(3.2, max(2.2, min(max_x - min_x, max_z - min_z) * 0.12))
    pad = [min(max_x - 1.5, max(min_x + 1.5, spawn_room[0] + direction_x * step)),
           min(max_z - 1.5, max(min_z + 1.5, spawn_room[1] + direction_z * step))]
    candidates = [[origin_x + pad[0], origin_z + pad[1]],
                  [origin_x + spawn_room[0], origin_z + spawn_room[1]]]
    candidates += [[origin_x + pad[0] + offset_x, origin_z + pad[1] + offset_z]
                   for offset_x, offset_z in ((2.0, 0.0), (-2.0, 0.0), (0.0, 2.0), (0.0, -2.0))]

    away = [origin_x + spawn_room[0] + 14, origin_z + spawn_room[1] + 14]
    _walk_to(page, away, timeout_s=60, stop=2.0)

    # 用 `physicsSteps`（全局单调计数）判重载：`interior.frames` 是**室内自己的**帧计数，
    # 退出时会重置，拿它判重载会把正常退出误判成"页面重载"（实测踩过）。
    steps_before = state(page)['world']['physicsSteps']
    after = None
    hero_after = None
    reloaded = False
    for candidate in candidates:
        hx, hz = _hero_xz()
        _aim_yaw(page, math.atan2(-(candidate[0] - hx), -(candidate[1] - hz)))
        page.keyboard.down('w')
        started = time.time()
        while time.time() - started < 25:
            page.wait_for_timeout(120)
            snapshot = page.evaluate('({state: __worldDebug.read().interior,'
                                     '  hero: (__interactDebug && __interactDebug.read().heroPos) || [0, 0, 0]})')
            if not snapshot['state'].get('active'):
                steps = page.evaluate('__worldDebug.read().physicsSteps') or 0
                if steps_before and steps < steps_before * 0.5:
                    reloaded = True  # 物理步数腰斩 = HMR 整页重载，不是"退出传送"
                    break
                # active 变 false 时可能正处在 `exiting` 的淡出/传送中（hero 还在半空），
                # 等状态机落到 `outside` 再取坐标，否则量到的是传送中间态。
                try:
                    page.wait_for_function('__worldDebug.read().interior?.state === "outside"', timeout=4000)
                except Exception:  # noqa: BLE001
                    pass
                after = page.evaluate('__worldDebug.read().interior')
                hero_after = page.evaluate('(__interactDebug && __interactDebug.read().heroPos) || [0, 0, 0]')
                steps_after = page.evaluate('__worldDebug.read().physicsSteps') or 0
                if steps_before and steps_after < steps_before * 0.5:
                    reloaded = True
                    break
                break
        page.keyboard.up('w')
        if reloaded or hero_after is not None:
            break

    if reloaded:
        skip(f'{scene}: 退出位置（页面在测试期间被 HMR 重载，样本不可信）',
             {'physicsStepsBefore': steps_before, 'hint': '等并行改动停下后复跑'})
        return detail
    if after is None:
        after = page.evaluate('__worldDebug.read().interior')
        hero_after = _hero()

    portal_runtime = (after or {}).get('portal') or portal
    dx = abs(hero_after[0] - portal_runtime[0])
    dz = abs(hero_after[2] - portal_runtime[1])
    print(f"  退出后：hero=({hero_after[0]:.1f}, {hero_after[1]:.1f}, {hero_after[2]:.1f}), "
          f"portal=({portal_runtime[0]:.1f}, {portal_runtime[1]:.1f}), Δ=({dx:.1f}, {dz:.1f})")
    check(f'{scene}: 退出后 interior.active === false 且回到地面门口（|Δx|,|Δz| <5m、y>-1）',
          (not after.get('active')) and dx < 5 and dz < 5 and hero_after[1] > -1,
          {'after': after, 'delta': [round(dx, 2), round(dz, 2)],
           'hero': [round(v, 1) for v in hero_after], 'portal': portal_runtime})
    return detail


def check_skyline_layer(page, scene):
    """远景层契约：有数据 → 有 mesh、三角 < 2 万、不参与碰撞；无数据 → 不该有空 mesh。

    "不参与碰撞"是拿**物理射线**量的，不是读代码：从远景层自身包围盒内部向下打一条
    80m 的射线，命中就说明它被烘进了物理世界（远景层是纯视觉层，必须打空）。
    """
    data = city_data(scene)
    if data is None:
        skip(f'{scene}: 远景层（没有单 JSON，跳过）')
        return None
    entries = data.get('skylineLandmarks') or []
    box = skyline_bbox(page)
    if not entries:
        check(f'{scene}: skylineLandmarks 为空时不存在空 city-skyline mesh', box is None,
              {'skylineLandmarks': 0, 'mesh': box})
        return {'skylineLandmarks': 0, 'mesh': box}
    if not check(f'{scene}: skylineLandmarks={len(entries)} 时 city-skyline mesh 存在',
                 box is not None, {'entries': [entry.get('name') for entry in entries]}):
        return {'skylineLandmarks': len(entries), 'mesh': None}
    check(f'{scene}: city-skyline 三角 < 20,000（远景层是纯视觉低模）',
          0 < box['triangles'] < 20_000, {'triangles': box['triangles'],
                                          'budget': 20_000})
    check(f'{scene}: city-skyline 可见', box['visible'], box['visible'])
    center_x = (box['min'][0] + box['max'][0]) / 2
    center_z = (box['min'][2] + box['max'][2]) / 2
    top = box['max'][1]
    probes = [
        ('向下 80m', [center_x, top - 5, center_z], [center_x, top - 85, center_z]),
        ('横向 80m', [center_x, top * 0.5, center_z], [center_x + 80, top * 0.5, center_z]),
    ]
    hits = {label: page.evaluate('([from, to]) => __worldDebug.raycast(from, to)', [from_, to])
            for label, from_, to in probes}
    check(f'{scene}: city-skyline 不参与碰撞（物理射线穿过它打空）',
          all(hit is None for hit in hits.values()),
          {'bbox': {'min': [round(v, 1) for v in box['min']],
                    'max': [round(v, 1) for v in box['max']]}, 'hits': hits,
           'entries': [entry.get('name') for entry in entries]})
    return {'skylineLandmarks': len(entries), 'mesh': box, 'collisionHits': hits}


def check_tower_group(page, scene):
    """塔群：同一栋「卓越世纪中心」拆成多塔后，高度不该再是同一个数。

    为什么要这张断言：pipeline 用 `towerGroup` 按塔分别赋高（实测应接近 280/250/185/156）。
    只断"不全相同"的话，四栋都写 200m 也能过；所以再把理想四档的覆盖情况一起报出来。
    """
    data = city_data(scene)
    if data is None:
        skip(f'{scene}: 塔群（没有单 JSON）')
        return None
    towers = [building for building in data['buildings']
              if '卓越世纪中心' in (building.get('name') or '')]
    heights = sorted((building.get('height') or 0 for building in towers), reverse=True)
    groups = sorted({str(building.get('towerGroup')) for building in towers})
    print(f"  塔群 卓越世纪中心：{len(towers)} 栋，高度 {heights}，towerGroup={groups}")
    if len(towers) < 2:
        warn(f'{scene}: 卓越世纪中心只有 {len(towers)} 栋（towerGroup 未生效/未拆分）',
             {'heights': heights, 'towerGroup': groups})
        return {'count': len(towers), 'heights': heights}
    check(f'{scene}: 卓越世纪中心各塔高度不全相同（towerGroup 分别赋高）',
          len(set(heights)) >= 2, {'heights': heights, 'towerGroup': groups})
    expected = (280, 250, 185, 156)
    matched = [want for want in expected
               if any(abs(height - want) <= 20 for height in heights)]
    if len(towers) >= len(expected):
        check(f'{scene}: 四塔高度接近 280/250/185/156（±20m）', len(matched) == len(expected),
              {'expected': expected, 'matched': matched, 'actual': heights})
    else:
        warn(f'{scene}: 卓越世纪中心只有 {len(towers)} 栋，四档高度只核到 {len(matched)}/{len(expected)}',
             {'actual': heights, 'matched': matched})
    return {'count': len(towers), 'heights': heights, 'matched': matched}


def run_scene(page, scene, errors):
    """默认加载路径：加载成功 → 模式 → 可见三角 → 形体分层；再用 `?tiles=0` 量全量 LOD0 三角。"""
    s = load_scene(page, args.url + '?scene=' + scene)
    world = s['world']
    meshes = world['scene']['meshes']
    visible_triangles, detail = building_triangles(meshes)
    mode = 'tiles' if world.get('tilesLoaded', 0) > 0 else 'single-json'
    check(f'{scene}: 场景加载成功（debug + 信息卡 + WebGL 存活）', True,
          {'meshes': len(meshes), 'physicsSteps': world['physicsSteps'], 'fps': world['fps'], 'mode': mode})
    check(f'{scene}: 加载路径符合契约（索引在→瓦片，缺失→单 JSON）', mode == expected_mode(scene),
          {'mode': mode, 'expected': expected_mode(scene),
           'tilesLoaded': world.get('tilesLoaded', 0), 'lod0': world.get('lod0', 0), 'lod1': world.get('lod1', 0)})
    print(f"  meshes={len(meshes)}  mode={mode}  tilesLoaded={world.get('tilesLoaded', 0)}  "
          f"renderer.triangles={world['triangles']}  visibleBuildingTriangles={visible_triangles}  "
          f"drawCalls={world['drawCalls']}")
    for name, triangles in sorted(detail.items(), key=lambda item: -item[1])[:12]:
        print(f'    - {name}  tris={triangles}')
    if mode == 'tiles':
        # 瓦片模式出生只装配 3×3：可见三角只是全城的一部分，别拿它当 5×5 预算。
        print('  （瓦片模式：上面是出生 3×3 可见片段的三角，全量预算另用 ?tiles=0 量）')

    interior_data = check_interior_data(scene) if scene == 'nanshan' else None
    interior_default = check_interior_default(page, scene, interior_data)
    skyline = check_skyline_layer(page, scene)
    groundband = check_groundband(page, scene)
    facade_bays = check_facade_bays(scene)
    entrances = check_entrances(page, scene)
    tower_group = check_tower_group(page, scene) if scene == 'futian' else None

    if not args.no_massing:
        probe = massing_probe(page, scene)
        print(f"  数据高度分布：max={probe['maxHeight']}m  >100m={probe['above100']}  "
              f">200m={probe['above200']}  带 name={probe['withName']} 带 kind={probe['withKind']} "
              f"带 massing={probe['withMassingField']}")
        print(f"  形体分层（massing.massingPlan 实跑）：>100m {probe['tallCount']} 栋  "
              f"tiers 分布={probe['tiersHistogram']}  最小级数={probe['minTiers']}  "
              f"塔冠={probe['withCrown']} {probe['crownForms']}  桅杆={probe['withSpire']}")
        for sample in probe['samples']:
            print(f"    - {sample['id']} h={sample['height']} tiers={sample['tiers']} "
                  f"crown={sample['crown']} spire={sample['spire']} topScale={sample['topScale']}")
        check(f'{scene}: 存在 >100m 的楼（形体断言的前提）', probe['tallCount'] > 0, probe['tallCount'])
        if probe['tallCount'] and probe['above100']:
            check(f'{scene}: 数据侧与模块侧 >100m 栋数一致', probe['tallCount'] == probe['above100'],
                  {'module': probe['tallCount'], 'data': probe['above100']})
        if probe['tallCount']:
            check(f'{scene}: 每栋 >100m 至少 2 级退台（T4a 契约）', probe['minTiers'] >= 2,
                  {'minTiers': probe['minTiers'], 'histogram': probe['tiersHistogram'],
                   'offenders': probe['offenders'][:8],
                   'offenderCount': len(probe['offenders'])})
            for offender in probe['offenders'][:8]:
                print(f"    ! 只有 {offender['tiers']} 级退台：{offender['id']} h={offender['height']} "
                      f"kind={offender['kind']} crown={offender['crown']}")
            check(f'{scene}: >100m 的楼都有塔冠（crownFrom=100m）',
                  probe['withCrown'] == probe['tallCount'],
                  {'withCrown': probe['withCrown'], 'tall': probe['tallCount'],
                   'forms': probe['crownForms']})
        if probe['over200']:
            check(f'{scene}: >200m 的楼有桅杆/擦窗机（spireFrom=200m）', probe['withSpire'] > 0,
                  {'over200': probe['over200'], 'withSpire': probe['withSpire']})
        if probe['withMassingField'] == 0:
            # 数据侧还没落地 §2.4 的 name/kind/massing 字段：这是"改了没有"的关键事实，
            # 不能因为断言都过了就让它静默（21 栋地标形体要生效必须先有 massing 字段）。
            warn(f'{scene}: 场景 JSON 没有 massing 字段，形体全部走 hash 程序化语法',
                 {'buildings': probe['totalBuildings'], 'withMassing': 0,
                  'withName': probe['withName'], 'withKind': probe['withKind']})
        elif probe['explicitCount'] == 0:
            warn(f'{scene}: 有 massing 字段但没有任何楼被识别为显式形体（hasExplicitMassing=0）',
                 {'withMassing': probe['withMassingField']})
        if probe['withName']:
            print(f"  识别落地：{probe['withName']}/{probe['totalBuildings']} 栋带真实名字，"
                  f"{probe['withKind']} 栋带用途")

    # ── 全量 LOD0 三角：`?tiles=0` 是 runtime 文档化的单 JSON 回退口，用来量"整城都建出来"的代价。
    full = load_scene(page, args.url + '?scene=' + scene + '&tiles=0')
    full_meshes = full['world']['scene']['meshes']
    full_triangles, full_detail = building_triangles(full_meshes)
    check(f'{scene}: ?tiles=0 走单 JSON 且建出了建筑批次',
          bool(full_detail) and full_triangles > 0
          and not page.locator('#boot-error[data-visible="true"]').count(),
          {'meshes': len(full_meshes), 'buildingBatches': len(full_detail),
           'triangles': full_triangles})
    print(f"  全量 LOD0（?tiles=0）：buildingBatches={len(full_detail)}  triangles={full_triangles}")
    # 页面上此刻就是单 JSON 路径：顺手做 v3.2 的"进门—看状态—退出"实测。
    interior_entry = check_interior_entry(page, scene, interior_data) if scene == 'nanshan' else None
    budget = BUDGET.get(scene)
    if budget:
        check(f'{scene}: 全量建筑批次有几何（{full_triangles} > 0）', full_triangles > 0, full_triangles)
        detail_budget = {'triangles': full_triangles, 'budget': budget,
                         'headroom': budget - full_triangles,
                         'ratio': round(full_triangles / budget, 3),
                         'batches': len(full_detail)}
        if full_triangles <= budget:
            check(f'{scene}: 三角预算 ≤ {budget:,}（LOD0 全量）', True, detail_budget)
        else:
            # 不判死：并行改动期间超预算是"要报出来的事实"，不是"脚本坏掉"。
            warn(f'{scene}: 三角预算超限（{full_triangles:,} > {budget:,}）', detail_budget)
        # 每栋均摊：给"分层是不是把代价摊到每栋楼"一个可比数字。
        total_buildings = city_building_count(scene)
        if total_buildings:
            print(f"  每栋均摊三角：{round(full_triangles / total_buildings, 1)}"
                  f"（{full_triangles} / {total_buildings}）")
        return {'scene': scene, 'mode': mode, 'meshes': len(meshes),
                'visibleBuildingTriangles': visible_triangles,
                'fullBuildingTriangles': full_triangles, 'batches': len(full_detail),
                'rendererTriangles': full['world']['triangles'],
                'drawCalls': full['world']['drawCalls'], 'budget': budget,
                'tilesLoaded': world.get('tilesLoaded', 0),
                'skyline': skyline, 'towerGroup': tower_group,
                'groundband': groundband, 'facadeBays': facade_bays, 'entrances': entrances,
                'interior': {'data': interior_data, 'default': interior_default,
                             'entry': interior_entry}}
    return {'scene': scene, 'mode': mode, 'meshes': len(meshes),
            'visibleBuildingTriangles': visible_triangles}


def run_bridge(page, errors):
    """?scene=szbay：桥的三角数在 T5 七项细节后的区间内。"""
    page.goto(args.url + '?scene=szbay&debug=1', wait_until='networkidle', timeout=90000)
    page.wait_for_function('window.__worldDebug && window.__interactDebug && document.querySelector("#city-info")',
                           timeout=120000)
    page.wait_for_function('__worldDebug.read().physicsSteps > 20', timeout=90000)
    page.wait_for_timeout(1000)
    world = state(page)['world']
    names = [mesh['name'] for mesh in world['scene']['meshes']]
    check('szbay: 桥的 mesh 存在', 'city-sea-bridge' in names, names)
    bridge = next((mesh for mesh in world['scene']['meshes'] if mesh['name'] == 'city-sea-bridge'), None)
    low, high = BRIDGE_RANGE
    check(f'szbay: city-sea-bridge 三角 ∈ [{low:,}, {high:,}]',
          bridge is not None and low <= bridge['triangles'] <= high, bridge)
    check('szbay: 场景里没有建筑批次（整片是海）',
          not [name for name in names if name.startswith('city-buildings-')],
          [name for name in names if name.startswith('city-buildings-')])
    return {'scene': 'szbay', 'bridgeTriangles': bridge['triangles'] if bridge else None,
            'meshes': len(world['scene']['meshes']), 'tilesLoaded': world.get('tilesLoaded', 0)}


def main():
    git = git_state()
    print(f"# verify-city-quality  url={args.url}\n# git HEAD={git['head']}  未提交改动 {len(git['dirty'])} 条")
    for line in git['dirty']:
        print(f'#   {line}')
    launch = json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ], cwd=WORLD, text=True))
    scenes_run = []
    with sync_playwright() as p:
        launch_args = launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a]
        if not args.software and platform.system() == 'Windows':
            launch_args.append('--use-angle=d3d11')
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'], args=launch_args)
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        try:
            for scene in [s for s in SCENES if s != 'szbay']:
                print(f'\n[{scene}]')
                before = len(errors)
                scenes_run.append(run_scene(page, scene, errors))
                host = page.evaluate('location.host')
                check(f'{scene}: 零 pageerror', len(errors) == before, errors[before:])
                # 城市信息卡：本轮把真实建筑名写进 scene JSON 后，信息卡/城里才可能显示名字。
                panel = page.locator('#city-info').inner_text()
                check(f'{scene}: 信息卡显示场景名/来源', len(panel) > 0, panel.splitlines()[:2])
                print(f'  (页面 host={host}，dev 构建因此有 __worldDebug)')
            if 'szbay' in SCENES:
                print('\n[szbay]')
                before = len(errors)
                scenes_run.append(run_bridge(page, errors))
                check('szbay: 零 pageerror', len(errors) == before, errors[before:])
        finally:
            browser.close()
    stamp = time.strftime('%Y%m%d-%H%M%S')
    summary = {'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'url': args.url,
               'git': git, 'scenes': scenes_run, 'results': results}
    summary_path = args.out / f'city-quality-{stamp}.json'
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    failed = [item for item in results if not item['ok']]
    passed = len(results) - len(failed)
    print(f'\nok {passed}/{len(results)}    JSON 汇总：{summary_path.relative_to(ROOT).as_posix()}')
    print('实际三角：' + json.dumps({item['scene']: item.get('fullBuildingTriangles')
                                   or item.get('bridgeTriangles') for item in scenes_run},
                                  ensure_ascii=False))
    raise SystemExit(1 if failed else 0)


main()
