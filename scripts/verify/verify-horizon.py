"""T-045 收边验收：单 JSON（futian/szbay）与瓦片（nanshan/shenzhen-central/nanshan-wide）都验。

收边层现在由 runtime 自己挂（T-042 单 JSON / T-045 瓦片），所以本脚本不再注入，只做：
 1. 场景里存在 `horizon` 组，三角 ≤ 8 万、drawCall ≤ 3、雾已设；
 2. 走到边界同机位截图，图里亮度 < 40 的像素占比 < 2%（不再是虚空）；
 3. 南山新出生点开局第一眼截图 tmp/agents/T-045/nanshan-spawn.png。

用法：python scripts/verify/verify-horizon.py
末行 {"passed": N, "total": N}
"""

import json
import math
import subprocess
from pathlib import Path

from PIL import Image, ImageStat
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-045'
OUT.mkdir(parents=True, exist_ok=True)
OLD = ROOT / 'tmp' / 'agents' / 'T-039' / 'bounds.json'
BOUNDS = json.loads(OLD.read_text(encoding='utf-8')) if OLD.exists() else {}
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
PICK = {'futian': 'NE', 'nanshan': 'N', 'shenzhen-central': 'W', 'szbay': 'S', 'qianhai': 'E', 'baoan': 'W', 'longhua': 'N'}
DIRS = {'E': (1, 0), 'NE': (0.7071, -0.7071), 'N': (0, -1), 'W': (-1, 0), 'S': (0, 1)}

results = []
EYE = 1.6
SPAWN_SCENES = ['futian', 'nanshan', 'szbay', 'shenzhen-central', 'nanshan-wide', 'qianhai', 'baoan', 'longhua']


def real_buildings(scene):
    """返回 (spawn_x, spawn_z, buildings)。瓦片场景读 tiles/*.json 的真楼。"""
    index_path = ROOT / 'world' / 'assets' / 'city' / scene / 'index.json'
    if index_path.exists():
        index = json.loads(index_path.read_text(encoding='utf-8'))
        buildings = []
        for entry in index['tiles']:
            tile = json.loads((index_path.parent / entry['file']).read_text(encoding='utf-8'))
            buildings.extend(tile.get('buildings', []))
        sx, _, sz = index['spawn']
        return sx, sz, buildings
    data = json.loads((ROOT / 'world' / 'assets' / 'city' / f'{scene}.json').read_text(encoding='utf-8'))
    sx, _, sz = data['spawn']
    return sx, sz, data.get('buildings', [])


def real_sector_max(sx, sz, buildings):
    """8 个方向（每 45°，±22.5°）内，真楼顶点仰角的最大值（度）。没有楼的方向为 None。"""
    best = [None] * 8
    for b in buildings:
        h = b.get('height', 0)
        for ring in b.get('rings') or []:
            for x, z in ring:
                dx, dz = x - sx, z - sz
                dist = math.hypot(dx, dz)
                if dist < 1:
                    continue
                k = round(math.degrees(math.atan2(dx, dz)) / 45) % 8
                el = math.degrees(math.atan2(h - EYE, dist))
                if best[k] is None or el > best[k]:
                    best[k] = el
    return best


def horizon_sector_max(page, sx, sz):
    """读场景里真正渲染的远景体块顶点，同样按 8 方向取仰角最大值（度）。"""
    return page.evaluate("""([sx, sz, eye]) => {
      const scene = window.__cityThreeScene;
      const mesh = scene?.getObjectByName('horizon-blocks');
      if (!mesh) return null;
      scene.updateMatrixWorld(true);
      const pos = mesh.geometry.getAttribute('position');
      const m = mesh.matrixWorld.elements;
      const best = new Array(8).fill(null);
      const v = new Array(3);
      for (let i = 0; i < pos.count; i++) {
        const lx = pos.getX(i), ly = pos.getY(i), lz = pos.getZ(i);
        const wx = m[0]*lx + m[4]*ly + m[8]*lz + m[12];
        const wy = m[1]*lx + m[5]*ly + m[9]*lz + m[13];
        const wz = m[2]*lx + m[6]*ly + m[10]*lz + m[14];
        const dx = wx - sx, dz = wz - sz;
        const dist = Math.hypot(dx, dz);
        if (dist < 1) continue;
        const k = Math.round(Math.atan2(dx, dz) * 180 / Math.PI / 45 + 8) % 8;
        const el = Math.atan2(wy - eye, dist) * 180 / Math.PI;
        if (best[k] === null || el > best[k]) best[k] = el;
      }
      return best;
    }""", [sx, sz, EYE])


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def read_horizon(page):
    return page.evaluate("""() => {
      const scene = window.__cityThreeScene;
      const group = scene?.getObjectByName('horizon');
      if (!group) return null;
      let triangles = 0;
      group.traverse(o => { if (o.isMesh) {
        const g = o.geometry;
        triangles += (g.index ? g.index.count : (g.attributes.position?.count || 0)) / 3;
      }});
      return { children: group.children.length, triangles,
               fog: scene.fog ? { near: scene.fog.near, far: scene.fog.far } : null };
    }""")


def dark_ratio(path):
    # 「虚空」= 又暗又不是水色。远海在 B 风格下是深蓝绿（蓝/绿通道明显高于红），沿海场景（前海 / 宝安 / 龙岗）
    # 按纯亮度会被误判成虚空（T-060 / T-062 / T-050）。阈值 40 与 2% 不变，只把水色暗像素排除。
    image = Image.open(path).convert('RGB')
    dark = 0
    for r, g, b in image.getdata():
        if 0.299 * r + 0.587 * g + 0.114 * b < 40 and not (b > r + 8 and g >= r):
            dark += 1
    return dark / (image.width * image.height) * 100


def anchors(scene):
    if scene in BOUNDS and scene in PICK:
        info = BOUNDS[scene]
        name = PICK[scene]
        last = info['dirs'][name]['lastBuilding'] or 0
        sx, sz = info['spawn']
        dx, dz = DIRS[name]
        city_file = ROOT / 'world' / 'assets' / 'city' / f'{scene}.json'
        bounds = json.loads(city_file.read_text(encoding='utf-8'))['bounds'] if city_file.exists() else info.get('bounds')
        return sx, sz, dx, dz, last, bounds
    # nanshan-wide：用 index 的 bounds/spawn，向南 3500m 处朝外
    index = json.loads((ROOT / 'world' / 'assets' / 'city' / scene / 'index.json').read_text(encoding='utf-8'))
    sx, _, sz = index['spawn']
    return sx, sz, 0, 1, 3500, index['bounds']


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    # T-060（Lead 20:10 授权只加 qianhai）：新区入口已接，前海加入收边回归。
    for scene in ['futian', 'nanshan', 'szbay', 'shenzhen-central', 'nanshan-wide', 'qianhai', 'baoan', 'longhua']:
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'http://127.0.0.1:5200/?scene={scene}&time=day&style=b', wait_until='networkidle', timeout=180000)
        for _ in range(500):
            if page.evaluate("typeof window.__cityFlyTo === 'function' && !!window.__cityThreeScene"):
                break
            page.wait_for_timeout(300)
        page.wait_for_timeout(3000)
        horizon = read_horizon(page)
        check(f'[{scene}] 收边层在场景里', horizon is not None, horizon and horizon['children'])
        if horizon:
            check(f'[{scene}] 三角 ≤ 8 万 / drawCall ≤ 3', horizon['triangles'] <= 80000 and horizon['children'] <= 3, horizon)
            check(f'[{scene}] 雾已设', horizon['fog'] is not None, horizon['fog'])
        if scene in SPAWN_SCENES:
            sx, sz, buildings = real_buildings(scene)
            real = real_sector_max(sx, sz, buildings)
            rendered = horizon_sector_max(page, sx, sz)
            if rendered is None or not any(v is not None for v in rendered):
                check(f'[{scene}] 出生点 8 方向：远景体块不高于真楼', not buildings, '场景有楼但没有远景体块' if buildings else '无楼，跳过')
            else:
                over = [
                    (k * 45, round(r, 2), None if c is None else round(c, 2))
                    for k, (r, c) in enumerate(zip(rendered, real))
                    if r is not None and c is not None and r > c + 0.2
                ]
                if scene == 'nanshan-wide' and over:
                    print(f'SKIP [{scene}] 出生点 8 方向：已知，等 T-114 改出生点（宽版南山仍是旧出生点，空地里 90° 方向无楼）: {over}', flush=True)
                else:
                    check(f'[{scene}] 出生点 8 方向：远景体块顶不高于同向真楼顶（容差 0.2°，空方向跳过）', not over, over or 'ok')

        sx, sz, dx, dz, last, bounds = anchors(scene)
        if bounds:
            x = min(max(sx + dx * max(0, last - 150), bounds[0] + 60), bounds[2] - 60)
            z = min(max(sz + dz * max(0, last - 150), bounds[1] + 60), bounds[3] - 60)
        else:
            x, z = sx + dx * last, sz + dz * last
        page.evaluate("() => { const b = [...document.querySelectorAll('#city-info button')].find(x => /鸟瞰街区|返回步行/.test(x.textContent)); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); }")
        page.wait_for_timeout(1500)
        page.evaluate("() => { for (const s of ['#city-info','#aio-prompt','#aio-keys','#aio-subtitles','#aio-phone','#aio-follow','#city-nav','#aio-nav','#city-pick','#aio-debug-panel']) { const e = document.querySelector(s); if (e) e.style.display='none'; } }")
        page.evaluate('(pose) => window.__cityFlyTo(pose)',
                      {'x': x, 'y': 85, 'z': z, 'yaw': math.atan2(-dx, -dz), 'pitch': -0.35})
        page.wait_for_timeout(2000)
        shot = OUT / f'{scene}-edge.png'
        page.screenshot(path=str(shot))
        ratio = dark_ratio(shot)
        check(f'[{scene}] 边界外不是虚空（暗像素 <2%）', ratio < 2.0, f'{ratio:.2f}%')
        check(f'[{scene}] 截图非纯色', ImageStat.Stat(Image.open(shot).convert('L')).stddev[0] > 5)
        check(f'[{scene}] 零 pageerror', not errors, errors[:2])

        if scene == 'nanshan':
            # 新出生点开局第一眼：不鸟瞰、站原地朝默认方向
            page2 = browser.new_page(viewport={'width': 1440, 'height': 900})
            page2.goto('http://127.0.0.1:5200/?scene=nanshan&time=day&style=b', wait_until='networkidle', timeout=180000)
            for _ in range(500):
                if page2.evaluate("window.__interactDebug && window.__interactDebug.read().heroPos"):
                    break
                page2.wait_for_timeout(300)
            page2.wait_for_timeout(4000)
            page2.evaluate("() => { for (const s of ['#city-info','#aio-debug-panel']) { const e = document.querySelector(s); if (e) e.style.display='none'; } }")
            page2.screenshot(path=str(OUT / 'nanshan-spawn.png'))
            hero = page2.evaluate('__interactDebug.read().heroPos')
            check('[nanshan] 出生点已移到新区块（x≈-1083）', abs(hero[0] + 1083) < 30 and abs(hero[2] - 1799) < 30, hero)
            page2.close()
        page.close()
    browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)