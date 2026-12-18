# -*- coding: utf-8 -*-
"""T-village 城中村观感验收：南山白石洲 / 宝安西乡最密村，实机多机位 + 屋顶件不变量。

分两层，互相独立：
  A. 确定性（不依赖截图）：从单 JSON 取「村最密的 100m 格」半径 300m 子集，在页面里跑
     `villageKitLayout` 两次比逐矩阵一致，再对每栋单独跑一次布局，检查屋顶件：
       - 铁皮棚/水塔四角都在**内芯屋顶板**（轮廓 ×0.72）内、离板边 ≥0.1m（悬空 = FAIL）；
       - 同一栋的棚与水塔足迹不重叠（穿模 = FAIL）；
     processed ≥20 作为「村真的拼上了」的下限。
  B. 实机（`?scene=nanshan|baoan&style=b&time=day&debug=1`）：
     `__cityTeleport` 到同一个格心 → `-village-kit-` 组出现且组件三角 >0 →
     两张机位（3–4m 窄巷平视 1.7m、45° 俯视）各出一张非空截图 → 零 pageerror。

用法（仓库根目录；复用 Lead 的 5200，不要自己起服务）：
    python scripts/verify/verify-village-visual.py
    python scripts/verify/verify-village-visual.py --shots tmp/agents/T-village --software
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', default=str(ROOT / 'tmp/agents/T-village'))
parser.add_argument('--software', action='store_true', help='保留 Chromium 的 SwiftShader 参数（无 GPU 环境）')
args = parser.parse_args()
shots = Path(args.shots)
shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
    elapsed = 0
    while elapsed < timeout_ms:
        try:
            if page.evaluate(expr):
                return True
        except Exception:
            pass
        page.wait_for_timeout(step_ms)
        elapsed += step_ms
    return False


def eval_safe(page, expr, arg=None):
    """共享工作区有人保存文件会触发 HMR 整页重载，这期间 evaluate 会抛 ReferenceError。"""
    try:
        return page.evaluate(expr, arg) if arg is not None else page.evaluate(expr)
    except Exception:
        return None


def hide_hud(page):
    eval_safe(page, """() => {
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
        '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone', '#aio-onboarding', '#aio-follow',
        '#aio-prompt', '#aio-subtitles', '#aio-keys']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }""")


def point_segment(point, a, b):
    dx, dz = b[0] - a[0], b[1] - a[1]
    length_squared = dx * dx + dz * dz
    t = max(0.0, min(1.0, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / length_squared)) if length_squared else 0.0
    at = (a[0] + dx * t, a[1] + dz * t)
    return math.hypot(point[0] - at[0], point[1] - at[1]), at


def closest_between(first, second):
    best = (1e9, None, None)
    for i in range(len(first)):
        a1, a2 = first[i], first[(i + 1) % len(first)]
        for j in range(len(second)):
            b1, b2 = second[j], second[(j + 1) % len(second)]
            for point, start, end, flip in ((a1, b1, b2, False), (a2, b1, b2, False),
                                           (b1, a1, a2, True), (b2, a1, a2, True)):
                distance, at = point_segment(point, start, end)
                if distance < best[0]:
                    best = (distance, point if not flip else at, at if not flip else point)
    return best


def village_target(scene):
    """村最密的 100m 格：格心作传送点，再找一条「两边楼夹着、沿巷 ≥12m 通」的窄巷作机位。

    只取两栋楼间距不够——巷子可能 3m 就堵死（相机贴墙/贴卷帘门，截图全黑）。
    所以要求巷中线沿走向 ±12m 内每 1m 都离最近墙 ≥0.9m。
    """
    raw = json.loads((WORLD / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8'))
    villages = [b for b in raw['buildings'] if b.get('category') == 'urban_village']
    cells, centers = {}, []
    for building in villages:
        ring = building['rings'][0]
        center = (sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring))
        centers.append((building, center))
        cells.setdefault((int(math.floor(center[0] / 100)), int(math.floor(center[1] / 100))), []).append(center)
    key = max(cells, key=lambda k: len(cells[k]))
    members = cells[key]
    center = (sum(c[0] for c in members) / len(members), sum(c[1] for c in members) / len(members))

    local_rings = [b['rings'][0] for b, c in centers
                   if math.hypot(c[0] - center[0], c[1] - center[1]) <= 140]

    def clearance(x, z):
        best = 1e9
        for ring in local_rings:
            for i in range(len(ring)):
                distance, _ = point_segment((x, z), ring[i], ring[(i + 1) % len(ring)])
                if distance < best:
                    best = distance
                    if best < 0.9:
                        return best
        return best

    near = sorted(centers, key=lambda item: (item[1][0] - center[0]) ** 2 + (item[1][1] - center[1]) ** 2)[:40]
    alley = None
    best_score = None
    for i in range(len(near)):
        for j in range(i + 1, len(near)):
            gap, pa, pb = closest_between(near[i][0]['rings'][0], near[j][0]['rings'][0])
            if not (2.5 <= gap <= 4.6):
                continue
            dx, dz = pb[0] - pa[0], pb[1] - pa[1]
            length = math.hypot(dx, dz) or 1
            along = (-dz / length, dx / length)
            mid = ((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2)
            if any(clearance(mid[0] + along[0] * t, mid[1] + along[1] * t) < 0.9
                   for t in range(-12, 13)):
                continue
            score = abs(gap - 3.2)
            if best_score is None or score < best_score:
                best_score = score
                alley = {'gap': round(gap, 2), 'mid': mid, 'along': along}
    return {'center': center, 'alley': alley, 'villages': len(villages), 'cellMembers': len(members)}


# 页面内确定性检查：两次布局一致 + 每栋屋顶件四角在屋顶板内 + 棚/水塔不重叠。
ROOF_JS = r"""async ([scene, cx, cz, radius]) => {
  const { loadKitRegistry } = await import('/src/city/kit-registry.ts');
  const { villageKitLayout } = await import('/src/city/village-kit.ts');
  const raw = await (await fetch(new URL(`assets/city/${scene}.json`, location.href))).json();
  const registry = await loadKitRegistry(new URL('assets/city/kit/registry.json', location.href).href);
  const subset = raw.buildings.filter(building => {
    if (building.category !== 'urban_village') return false;
    const ring = building.rings[0];
    const x = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
    const z = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
    return Math.hypot(x - cx, z - cz) <= radius;
  });
  const data = { ...raw, buildings: subset, spawn: [cx, 0.12, cz] };
  const layout = villageKitLayout(data, registry);
  const again = villageKitLayout(data, registry);
  const deterministic = JSON.stringify(layout.placements.map(p => [...p.matrix.elements])) ===
    JSON.stringify(again.placements.map(p => [...p.matrix.elements]));

  const half = {
    uv_roof_shed: { x: 1.575, zBack: 1.275, zFront: 1.075 },
    uv_roof_tank: { x: 0.75, zBack: 0.75, zFront: 0.75 },
  };
  const inside = (ring, x, z) => {
    let hit = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], zi = ring[i][1], xj = ring[j][0], zj = ring[j][1];
      if (((zi > z) !== (zj > z)) && (x < (xj - xi) * (z - zi) / (zj - zi) + xi)) hit = !hit;
    }
    return hit;
  };
  const distToRing = (ring, x, z) => {
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const l2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / l2));
      best = Math.min(best, Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t)));
    }
    return best;
  };
  const plateOf = building => {
    const ring = building.rings[0];
    const xs = ring.map(p => p[0]), zs = ring.map(p => p[1]);
    const bx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const bz = (Math.min(...zs) + Math.max(...zs)) / 2;
    return ring.map(p => [bx + (p[0] - bx) * 0.72, bz + (p[1] - bz) * 0.72]);
  };

  const byId = new Map(subset.map(building => [building.id, building]));
  let floating = 0, overlapping = 0, sheds = 0, tanks = 0, worstClearance = Infinity;
  for (const id of layout.stats.buildingIds) {
    const building = byId.get(id);
    if (!building) continue;
    // 单栋跑一次：OSM 楼会互相压边，不能靠「谁的板包含锚点」归属。
    const solo = villageKitLayout({ ...data, buildings: [building] }, registry);
    const plate = plateOf(building);
    const props = solo.placements.filter(p => half[p.moduleId]);
    const local = [];
    for (const placement of props) {
      const e = placement.matrix.elements;
      const spec = half[placement.moduleId];
      const axl = Math.hypot(e[0], e[2]) || 1, azl = Math.hypot(e[8], e[10]) || 1;
      const ax = [e[0] / axl, e[2] / axl], az = [e[8] / azl, e[10] / azl];
      let clearance = Infinity;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const lx = sx * spec.x, lz = sz === -1 ? -spec.zBack : spec.zFront;
        const wx = e[12] + ax[0] * lx + az[0] * lz;
        const wz = e[14] + ax[1] * lx + az[1] * lz;
        if (!inside(plate, wx, wz)) clearance = -1;
        else clearance = Math.min(clearance, distToRing(plate, wx, wz));
      }
      worstClearance = Math.min(worstClearance, clearance);
      if (clearance < 0.1) floating++;
      if (placement.moduleId === 'uv_roof_shed') sheds++;
      if (placement.moduleId === 'uv_roof_tank') tanks++;
      local.push({ moduleId: placement.moduleId, e });
    }
    const shed = local.find(item => item.moduleId === 'uv_roof_shed');
    const tank = local.find(item => item.moduleId === 'uv_roof_tank');
    if (shed && tank) {
      const se = shed.e, te = tank.e;
      const axl = Math.hypot(se[0], se[2]) || 1, azl = Math.hypot(se[8], se[10]) || 1;
      const lx = ((te[12] - se[12]) * se[0] + (te[14] - se[14]) * se[2]) / (axl * axl);
      const lz = ((te[12] - se[12]) * se[8] + (te[14] - se[14]) * se[10]) / (azl * azl);
      const apartX = Math.abs(lx) >= 1.575 + 0.75 + 0.1;
      const apartZ = (lz + 0.75 <= -1.275 - 0.1) || (lz - 0.75 >= 1.075 + 0.1);
      if (!apartX && !apartZ) overlapping++;
    }
  }
  return {
    subset: subset.length,
    processed: layout.stats.processed,
    placements: layout.stats.placements,
    triangles: layout.stats.triangles,
    drawCalls: layout.stats.drawCalls,
    wires: layout.stats.wires,
    deterministic, sheds, tanks, floating, overlapping,
    worstClearance: Number.isFinite(worstClearance) ? Number(worstClearance.toFixed(2)) : null,
  };
}"""


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=launch['args'] if args.software else [a for a in launch['args'] if 'swiftshader' not in a])

    deterministic_page = browser.new_page(viewport={'width': 900, 'height': 600})
    deterministic_page.goto(f'{args.url.rstrip("/")}/?scene=futian&debug=1', wait_until='load', timeout=120000)
    deterministic_page.wait_for_timeout(3000)

    for scene, label in (('nanshan', '南山最密村'), ('baoan', '西乡最密村')):
        target = village_target(scene)
        cx, cz = target['center']
        deterministic = eval_safe(deterministic_page, ROOF_JS, [scene, cx, cz, 300])
        if deterministic is None:
            check(f'[{scene}] 确定性检查可运行', False, '页面 evaluate 失败（HMR 重载？）')
            continue
        check(f'[{scene}] 300m 子集有城中村', deterministic['subset'] >= 20, deterministic['subset'])
        check(f'[{scene}] processed ≥20', deterministic['processed'] >= 20, deterministic['processed'])
        check(f'[{scene}] 两次布局逐矩阵一致', deterministic['deterministic'])
        check(f'[{scene}] 屋顶件四角在屋顶板内（不悬空）', deterministic['floating'] == 0,
              {'floating': deterministic['floating'], 'worstClearance': deterministic['worstClearance'],
               'sheds': deterministic['sheds'], 'tanks': deterministic['tanks']})
        check(f'[{scene}] 铁皮棚/水塔不重叠（不穿模）', deterministic['overlapping'] == 0,
              deterministic['overlapping'])

        page = browser.new_page(viewport={'width': 1440, 'height': 960}, device_scale_factor=1)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(f'{args.url.rstrip("/")}/?scene={scene}&style=b&time=day&debug=1',
                  wait_until='load', timeout=120000)
        ready = wait_js(page, 'typeof window.__worldDebug === "object" && typeof window.__cityTeleport === "function"')
        check(f'[{scene}] 实机调试口就绪', ready)
        found = 0
        if ready:
            page.wait_for_timeout(2200)
            for attempt in range(3):
                if not wait_js(page, 'typeof window.__cityTeleport === "function"', 60000):
                    page.reload(wait_until='load', timeout=120000)
                    page.wait_for_timeout(2500)
                    continue
                eval_safe(page, '([x, z]) => __cityTeleport(x, z)', [cx, cz])
                for _ in range(120):
                    page.wait_for_timeout(500)
                    meshes = eval_safe(page, '__worldDebug.read().scene.meshes')
                    if meshes is None:
                        wait_js(page, 'typeof window.__worldDebug === "object"', 60000)
                        eval_safe(page, '([x, z]) => __cityTeleport(x, z)', [cx, cz])
                        continue
                    found = len([m for m in meshes if '-village-kit-' in m['name'] and m.get('visible', True)])
                    if found:
                        break
                if found:
                    break
            check(f'[{scene}] {label} LOD0 出现城中村组件组', found >= 1, found)
            stats = eval_safe(page, """() => {
              const all = __worldDebug.read().scene.meshes.filter(m => m.visible !== false);
              const village = all.filter(m => m.name.includes('-village-kit-'));
              return {
                groups: village.length,
                triangles: village.reduce((sum, m) => sum + m.triangles, 0),
                sceneTriangles: all.reduce((sum, m) => sum + m.triangles, 0),
              };
            }""")
            if stats is None:
                check(f'[{scene}] 组件三角可读', False, 'scene.meshes 读不到')
            else:
                check(f'[{scene}] 组件三角 >0 且 ≤ 整场景三角',
                      stats['triangles'] > 0 and stats['triangles'] <= stats['sceneTriangles'], stats)

            # 鸟瞰模式后才能 flyTo（T-040 的坑）；两个机位都在鸟瞰里切。
            eval_safe(page, """() => { const b = [...document.querySelectorAll('#city-info button')]
              .find(x => /鸟瞰街区|返回步行/.test(x.textContent));
              if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); }""")
            page.wait_for_timeout(800)
            hide_hud(page)
            alley = target['alley'] or {'mid': [cx, cz], 'along': [0.0, 1.0], 'gap': 0}
            along = alley['along']
            yaw = math.atan2(-along[0], -along[1])
            # 站在巷中线上往回退 8m，沿巷看：巷子进画面，不是一张墙贴脸。
            pose = {'x': alley['mid'][0] - along[0] * 8, 'y': 1.7,
                    'z': alley['mid'][1] - along[1] * 8, 'yaw': yaw, 'pitch': 0.02}
            if eval_safe(page, '(pose) => { if (typeof __worldDebug === "undefined") return false; __worldDebug.flyTo(pose); return true; }', pose) is not True:
                wait_js(page, 'typeof window.__worldDebug === "object"', 60000)
                eval_safe(page, '(pose) => { __worldDebug.flyTo(pose); }', pose)
            page.wait_for_timeout(1500)
            alley_shot = shots / f'after-{scene}-alley.png'
            page.screenshot(path=str(alley_shot), full_page=True)
            check(f'[{scene}] 窄巷平视截图非空（巷宽 {alley["gap"]}m）',
                  alley_shot.exists() and alley_shot.stat().st_size > 40_000,
                  alley_shot.stat().st_size if alley_shot.exists() else 0)

            pose_top = {'x': cx - 55, 'y': 34, 'z': cz + 55, 'yaw': math.atan2(55, -55), 'pitch': -0.42}
            if eval_safe(page, '(pose) => { if (typeof __worldDebug === "undefined") return false; __worldDebug.flyTo(pose); return true; }', pose_top) is not True:
                wait_js(page, 'typeof window.__worldDebug === "object"', 60000)
                eval_safe(page, '(pose) => { __worldDebug.flyTo(pose); }', pose_top)
            page.wait_for_timeout(1400)
            top_shot = shots / f'after-{scene}-top.png'
            page.screenshot(path=str(top_shot), full_page=True)
            check(f'[{scene}] 俯视 45° 截图非空',
                  top_shot.exists() and top_shot.stat().st_size > 40_000,
                  top_shot.stat().st_size if top_shot.exists() else 0)
        check(f'[{scene}] 零 pageerror', not errors, errors[:3])
        page.close()

    deterministic_page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results), 'shots': str(shots)}, ensure_ascii=False))
raise SystemExit(0 if all(results) else 1)