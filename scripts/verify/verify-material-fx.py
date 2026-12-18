"""材质特效验收（v3.8）：湿地面 + 玻璃幕墙菲涅尔，A/B 像素差证明"真的生效"。

判据：
1. `__materialFx` 存在，wet/glass 材质计数 > 0；
2. 关闭 wet 后画面像素差 ≥3%（固定机位：低角度看铺装）；
3. 关闭 glass 后画面像素差 ≥2%（取一栋 150–300m 的玻璃塔正面）；
4. 预算不破（drawCall/三角）、零 pageerror、无 WebGL program 编译报错；
5. 恢复开关，截图落 `tmp/material-fx/`。

用法（仓库根目录，dev 5200）：
    python scripts/verify/verify-material-fx.py
"""

import argparse
import json
import math
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/material-fx')
args = parser.parse_args()
args.shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def diff_ratio(a: Path, b: Path, threshold: int = 6, crop: float = 1.0) -> tuple[float, float]:
    x = np.asarray(Image.open(a).convert('RGB'), dtype=np.int16)
    y = np.asarray(Image.open(b).convert('RGB'), dtype=np.int16)
    h, w, _ = x.shape
    y0, y1 = int(h * (1 - crop) / 2), int(h * (1 + crop) / 2)
    x0, x1 = int(w * (1 - crop) / 2), int(w * (1 + crop) / 2)
    delta = np.abs(x[y0:y1, x0:x1] - y[y0:y1, x0:x1]).mean(axis=2)
    return float((delta > threshold).mean() * 100), float(delta.mean())


def warm_ratio(path: Path, top: float = 0.6) -> float:
    """画面上半部分的暖色像素占比（B 风格夜间亮窗用）：偏金/橙，排除灰蓝夜色与白字。"""
    image = np.asarray(Image.open(path).convert('RGB'), dtype=np.int16)
    image = image[: int(image.shape[0] * top)]
    red, green, blue = image[..., 0], image[..., 1], image[..., 2]
    warm = (red >= 100) & (red - blue >= 40) & (red >= green + 10)
    return float(warm.mean() * 100)


# 选一栋 150–300m 的具名玻璃塔（facadeStyle: ≥65m 即 glass）
city = json.loads((WORLD / 'assets/city/futian.json').read_text(encoding='utf-8'))
spawn = city['spawn']
candidates = []
for building in city['buildings']:
    name = (building.get('name') or '').strip()
    height = building.get('height') or 0
    if not name or not (150 <= height <= 300):
        continue
    ring = building['rings'][0]
    cx = sum(point[0] for point in ring) / len(ring)
    cz = sum(point[1] for point in ring) / len(ring)
    distance = math.hypot(cx - spawn[0], cz - spawn[2])
    candidates.append((distance, height, name, cx, cz))
distance, height, name, cx, cz = min(candidates)
print(f'glass target: {name} h={height:.0f} c=({cx:.0f},{cz:.0f}) d={distance:.0f}m')

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1600, 'height': 1000})
    errors = []
    console = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('console', lambda message: console.append(message.text)
            if message.type in ('error', 'warning') else None)
    page.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__materialFx && window.__worldDebug', timeout=120000)
    page.wait_for_timeout(2600)

    fx = page.evaluate('__materialFx.read()')
    check('wet/glass 材质已注册', fx['wetMaterials'] >= 3 and fx['glassMaterials'] >= 3, fx)
    check('夜间/雨天开关字段存在', 'night' in fx and 'rain' in fx, fx)
    toggled = page.evaluate('__materialFx.set({wet:false,glass:false})')
    check('A/B 开关可切且可恢复',
          toggled['wet'] is False and toggled['glass'] is False
          and page.evaluate('__materialFx.read()')['wet'] is False)
    page.evaluate('__materialFx.set({wet:true,glass:true})')

    page.evaluate('''() => {
      const panel = document.querySelector('#city-info');
      if (panel) panel.dataset.collapsed = 'false';
      const button = [...document.querySelectorAll('#city-info button')]
        .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
      if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
                              '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }''')
    page.wait_for_function('document.querySelector("#city-info button[aria-pressed]")?.getAttribute("aria-pressed") === "true"',
                           timeout=60000)
    page.evaluate("() => __worldDebug.setTimeImmediate('day')")

    # ── 湿地面：低角度沿街看铺装 ──
    cam = [-280, 1.9, 430]
    target = [-370, 3, 360]
    dx, dz = target[0] - cam[0], target[2] - cam[2]
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': cam[0], 'y': cam[1], 'z': cam[2],
        'yaw': math.atan2(-dx, -dz), 'pitch': math.atan2(target[1] - cam[1], math.hypot(dx, dz)),
    })
    page.wait_for_timeout(1600)
    page.screenshot(path=str(args.shots / 'wet-on.jpg'), type='jpeg', quality=90)
    page.evaluate("() => __materialFx.set({wet:false})")
    page.wait_for_timeout(700)
    page.screenshot(path=str(args.shots / 'wet-off.jpg'), type='jpeg', quality=90)
    wet_changed, wet_mean = diff_ratio(args.shots / 'wet-on.jpg', args.shots / 'wet-off.jpg')
    check('湿地面 A/B 像素差 ≥3%', wet_changed >= 3,
          {'changed%': round(wet_changed, 2), 'mean': round(wet_mean, 2)})
    page.evaluate("() => __materialFx.set({wet:true, glass:true})")

    # ── 玻璃：150–300m 玻璃塔正面（wet 关掉，只测玻璃）──
    page.evaluate("() => __materialFx.set({wet:false})")
    glass_cam = [cx + 110, height * 0.5, cz + 230]
    gx, gz = cx - glass_cam[0], cz - glass_cam[2]
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': glass_cam[0], 'y': glass_cam[1], 'z': glass_cam[2],
        'yaw': math.atan2(-gx, -gz), 'pitch': math.atan2(height * 0.55 - glass_cam[1], math.hypot(gx, gz)),
    })
    page.wait_for_timeout(1800)
    page.screenshot(path=str(args.shots / 'glass-on.jpg'), type='jpeg', quality=90)
    page.evaluate("() => __materialFx.set({glass:false})")
    page.wait_for_timeout(800)
    page.screenshot(path=str(args.shots / 'glass-off.jpg'), type='jpeg', quality=90)
    glass_changed, glass_mean = diff_ratio(args.shots / 'glass-on.jpg', args.shots / 'glass-off.jpg')
    check('玻璃 A/B 像素差 ≥2%', glass_changed >= 2,
          {'changed%': round(glass_changed, 2), 'mean': round(glass_mean, 2)})

    # 恢复 + 预算/错误检查
    page.evaluate("() => __materialFx.set({wet:true, glass:true})")
    stats = page.evaluate('__worldDebug.read()')
    check('drawCall 在桌面预算内', stats['drawCalls'] <= 600, stats['drawCalls'])
    check('三角在桌面预算内', stats['triangles'] <= 12_000_000, stats['triangles'])
    check('零 pageerror', not errors, errors[:2])
    shader_errors = [text for text in console if 'WebGLProgram' in text or 'Shader Error' in text]
    check('无 shader 编译报错', not shader_errors, shader_errors[:2])

    # ── 夜间：亮窗强度 + 玻璃闪点收敛 ──
    page.evaluate("() => __worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(900)
    night_state = page.evaluate('__materialFx.read()')
    emissive = page.evaluate('''() => {
      let max = 0;
      __worldDebug.scene().traverse(object => {
        if (!object.isMesh || !object.material || !object.material.emissiveMap) return;
        max = Math.max(max, object.material.emissiveIntensity || 0);
      });
      return max;
    }''')
    check('夜间：逐窗 emissive 强度 >0.5', night_state['night'] and emissive > 0.5,
          {'night': night_state['night'], 'emissiveIntensity': round(emissive, 3)})
    page.screenshot(path=str(args.shots / 'night.jpg'), type='jpeg', quality=90)

    # ── 暴雨：雨量 + 雾更近 + 积水更满 ──
    page.evaluate("() => __worldDebug.setTimeImmediate('storm')")
    page.wait_for_timeout(1000)
    storm_state = page.evaluate('__materialFx.read()')
    fog = page.evaluate('(() => { const f = __worldDebug.scene().fog; return f ? { near: f.near, far: f.far } : null; })()')
    # 城市场景的雾距会乘 fogDistanceScale（约 70）：预设 7/26 → 实际 ~490/1820。
    check('暴雨：rain 开关 + 雾 near/far 收紧',
          storm_state['rain'] and fog is not None and fog['near'] <= 520 and fog['far'] <= 1900,
          {'rain': storm_state['rain'], 'fog': fog})
    page.screenshot(path=str(args.shots / 'rain.jpg'), type='jpeg', quality=90)
    # 雨滴涟漪动画：同机位 0.8s 后再拍一张，应有像素变化；白天（无雨）同间隔应当静默。
    page.wait_for_timeout(800)
    page.screenshot(path=str(args.shots / 'rain2.jpg'), type='jpeg', quality=90)
    anim_changed, _ = diff_ratio(args.shots / 'rain.jpg', args.shots / 'rain2.jpg', threshold=3)
    check('暴雨：雨滴涟漪在动（0.8s 像素差 >0.2%）', anim_changed > 0.2, {'changed%': round(anim_changed, 3)})

    # ── 雨点落地溅射：贴地低机位，0.8s 两帧应有变化 ──
    cam = [-280, 1.7, 455]
    target = [-345, 2.5, 385]
    dx, dz = target[0] - cam[0], target[2] - cam[2]
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': cam[0], 'y': cam[1], 'z': cam[2],
        'yaw': math.atan2(-dx, -dz), 'pitch': math.atan2(target[1] - cam[1], math.hypot(dx, dz)),
    })
    page.wait_for_timeout(1200)
    page.screenshot(path=str(args.shots / 'splash-a.jpg'), type='jpeg', quality=90)
    page.wait_for_timeout(800)
    page.screenshot(path=str(args.shots / 'splash-b.jpg'), type='jpeg', quality=90)
    splash_changed, _ = diff_ratio(args.shots / 'splash-a.jpg', args.shots / 'splash-b.jpg', threshold=3)
    check('暴雨：地面溅射/涟漪在动（0.8s 像素差 >0.3%）', splash_changed > 0.3,
          {'changed%': round(splash_changed, 3)})

    # ── 夜间招牌：走到一个店面正前方，切 signs 开关做 A/B ──
    page.evaluate("() => __worldDebug.setTimeImmediate('night')")
    placement = page.evaluate('''async () => {
      const mod = await import('/src/city/streetfront.ts');
      const data = await (await fetch('/assets/city/futian.json')).json();
      const spawn = data.spawn;
      return mod.streetfrontPlacements(data)
        .map(item => ({ ...item, distance: Math.hypot(item.x - spawn[0], item.z - spawn[2]) }))
        .filter(item => item.width > 3.0 && item.distance < 160)
        .sort((left, right) => left.distance - right.distance)[0];
    }''')
    if placement:
        front_x, front_z = -math.sin(placement['yaw']), -math.cos(placement['yaw'])
        cam = [placement['x'] + front_x * 9, placement['y'] + 1.8, placement['z'] + front_z * 9]
        page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
            'x': cam[0], 'y': cam[1], 'z': cam[2],
            'yaw': placement['yaw'] + math.pi, 'pitch': 0.02,
        })
        page.wait_for_timeout(1400)
        page.screenshot(path=str(args.shots / 'signs-on.jpg'), type='jpeg', quality=90)
        page.evaluate("() => __materialFx.set({signs:false})")
        page.wait_for_timeout(700)
        page.screenshot(path=str(args.shots / 'signs-off.jpg'), type='jpeg', quality=90)
        signs_changed, signs_mean = diff_ratio(args.shots / 'signs-on.jpg', args.shots / 'signs-off.jpg')
        check('夜间招牌自发光 A/B 像素差 ≥0.5%', signs_changed >= 0.5,
              {'changed%': round(signs_changed, 3), 'mean': round(signs_mean, 2)})
        page.evaluate("() => __materialFx.set({signs:true})")
    else:
        check('夜间招牌自发光 A/B 像素差 ≥0.5%', False, '找不到店面摆放点')

    page.evaluate("() => __worldDebug.setTimeImmediate('day')")
    page.wait_for_timeout(2600)  # 传送后瓦片流式加载；等场景静止再拍，避免把"还在加载"当成逐帧动画
    # 动态层（车流/行人/角色/NPC）在动，会让 0.8s 整帧像素差 >0.1%，破「整帧静止」代理
    # （T-125 车流、T-067 日程接入后必红）。
    # 另：湿地面会反射**微动的天空/环境**（shader 里涟漪由 uFxRain 门控、无雨应为静止，
    # 实测湿开 0.96% / 湿关 0.096%），所以这条「静态场景无逐帧动画」代理要在 wet 关掉后测，
    # 只抓"意外逐帧动画"；雨滴涟漪动画由上面 storm/splash 两条单独兜住。
    page.evaluate("() => __materialFx.set({wet:false, signs:false, windows:false})")
    hidden = page.evaluate('''() => {
      const scene = window.__cityThreeScene; if (!scene) return 0;
      const re = /traffic|crowd|pedestrian|agent|hero|vehicle|sedan|taxi|bus|character|avatar|whale/i;
      let n = 0;
      scene.traverse(o => { const m = o; if (!m.isMesh) return;
        const label = (m.name || '') + ' ' + ((o.parent && o.parent.name) || '');
        if (re.test(label) && m.visible) { m.visible = false; m.userData.__fxHidden = true; n++; } });
      return n;
    }''')
    page.wait_for_timeout(300)
    page.screenshot(path=str(args.shots / 'calm-a.jpg'), type='jpeg', quality=90)
    page.wait_for_timeout(800)
    page.screenshot(path=str(args.shots / 'calm-b.jpg'), type='jpeg', quality=90)
    page.evaluate('''() => { const scene = window.__cityThreeScene; if (!scene) return;
      scene.traverse(o => { const m = o; if (m.isMesh && m.userData && m.userData.__fxHidden) { m.visible = true; delete m.userData.__fxHidden; } }); }''')
    page.evaluate("() => __materialFx.set({wet:true, signs:true, windows:true})")
    calm_changed, _ = diff_ratio(args.shots / 'calm-a.jpg', args.shots / 'calm-b.jpg', threshold=3)
    check('无雨时静态场景无逐帧动画（0.8s 像素差 <0.1%，已排除车流/行人/湿地面/招牌亮窗等动态层）', calm_changed < 0.1,
          {'changed%': round(calm_changed, 3), 'hidden': hidden})

    # ── T-024：B 风格楼体淡窗格（?style=b 另开一页，A 风格的 15 条断言不动）──
    # 楼体只压暗 12%：近景要能测出像素差，俯视屋顶必须测不出（只画竖直面），且不能有编译报错。
    def inside_ring(ring, x, z):
        inside = False
        for i in range(len(ring)):
            x1, z1 = ring[i]
            x2, z2 = ring[(i + 1) % len(ring)]
            if (z1 > z) != (z2 > z) and x < (x2 - x1) * (z - z1) / (z2 - z1) + x1:
                inside = not inside
        return inside

    grid_candidates = []
    for building in city['buildings']:
        b_name = (building.get('name') or '').strip()
        b_height = building.get('height') or 0
        if not b_name or not (60 <= b_height <= 220):
            continue
        ring = building['rings'][0]
        gx_c = sum(point[0] for point in ring) / len(ring)
        gz_c = sum(point[1] for point in ring) / len(ring)
        if not inside_ring(ring, gx_c, gz_c):
            continue
        # 选"屋顶最宽敞"的楼：从质心到最远边的距离（内切半径），俯视裁剪框才只落在屋顶上。
        inner = float('inf')
        for i in range(len(ring)):
            x1, z1 = ring[i]
            x2, z2 = ring[(i + 1) % len(ring)]
            seg = math.hypot(x2 - x1, z2 - z1) or 1.0
            inner = min(inner, abs((x2 - x1) * (gz_c - z1) - (z2 - z1) * (gx_c - x1)) / seg)
        if inner < 8:
            continue
        grid_candidates.append((-inner, math.hypot(gx_c - spawn[0], gz_c - spawn[2]), b_height, b_name, gx_c, gz_c, inner))
    _, _, grid_height, grid_name, gx_c, gz_c, grid_inner = min(grid_candidates)
    toward_x, toward_z = spawn[0] - gx_c, spawn[2] - gz_c
    toward_len = math.hypot(toward_x, toward_z) or 1.0
    toward_x, toward_z = toward_x / toward_len, toward_z / toward_len
    print(f'grid target: {grid_name} h={grid_height:.0f} c=({gx_c:.0f},{gz_c:.0f}) inradius={grid_inner:.1f}m')

    agent_shots = ROOT / 'tmp/agents/T-024'
    agent_shots.mkdir(parents=True, exist_ok=True)
    grid_page = browser.new_page(viewport={'width': 1600, 'height': 1000})
    grid_errors, grid_console = [], []
    grid_page.on('pageerror', lambda error: grid_errors.append(str(error)))
    grid_page.on('console', lambda message: grid_console.append(message.text)
                 if message.type in ('error', 'warning') else None)
    grid_page.goto(f'{args.url}?scene=futian&style=b', wait_until='networkidle', timeout=120000)
    grid_page.wait_for_function('window.__materialFx && window.__worldDebug', timeout=120000)
    grid_page.wait_for_timeout(2600)
    grid_page.evaluate('''() => {
      const panel = document.querySelector('#city-info');
      if (panel) panel.dataset.collapsed = 'false';
      const button = [...document.querySelectorAll('#city-info button')]
        .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
      if (button && button.getAttribute('aria-pressed') !== 'true') button.click();
      for (const selector of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
                              '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone']) {
        const element = document.querySelector(selector);
        if (element) element.style.display = 'none';
      }
    }''')
    grid_page.wait_for_function('document.querySelector("#city-info button[aria-pressed]")?.getAttribute("aria-pressed") === "true"',
                                timeout=60000)
    grid_page.evaluate("() => __worldDebug.setTimeImmediate('day')")
    grid_state = grid_page.evaluate('__materialFx.read()')

    # 屋顶机位：用向下射线找"裁剪框内全是水平面"的高度。
    # grid 只画在 style-b-buildings 的竖直面上，所以框内只要没有这类竖直面，开/关像素差必须是 0。
    # （Lead 2026-11-25：上一版 14m 俯视把邻楼立面切进了中心 60%，阈值不改，改机位。）
    roof_probe = grid_page.evaluate('''async ([cx, cz, crop]) => {
      const THREE = await import('/node_modules/three/build/three.module.js');
      const scene = __worldDebug.scene();
      const ray = new THREE.Raycaster();
      const down = new THREE.Vector3(0, -1, 0);
      const normal = new THREE.Vector3();
      const probe = (x, z) => {
        ray.set(new THREE.Vector3(x, 400, z), down);
        const hits = ray.intersectObjects(scene.children, true);
        if (!hits.length) return null;
        const hit = hits[0];
        const faceNormal = hit.face ? hit.face.normal : new THREE.Vector3(0, 1, 0);
        normal.copy(faceNormal).transformDirection(hit.object.matrixWorld);
        const list = Array.isArray(hit.object.material) ? hit.object.material : [hit.object.material];
        const buildings = list.some(m => m && String(m.name || '').startsWith('style-b-buildings'));
        return { y: hit.point.y, ny: normal.y, buildings };
      };
      const center = probe(cx, cz);
      if (!center) return { altitude: 14, roofY: 0, ok: false };
      // 竖直 FOV 55°、16:10：半高 = 0.5206·d、半宽 = 0.8333·d；crop 后乘 crop。
      // 从低到高找第一个"框内没有窗格竖直面"的高度：高度越低画面越贴近屋顶，越不容易把邻楼切进来。
      for (const d of [10, 12, 15, 18, 22, 26, 32]) {
        const halfH = 0.5206 * d * crop;
        const halfW = 0.8333 * d * crop;
        let ok = true;
        for (let i = -3; i <= 3 && ok; i++) {
          for (let j = -3; j <= 3 && ok; j++) {
            const hit = probe(cx + (halfW * i) / 3, cz + (halfH * j) / 3);
            // 只要框内没有"会被画窗格的竖直面"就算过：shader 的条件是 |法线.y| < 0.3，
            // 斜顶/女儿墙（|ny| ≥ 0.3）本来就不画线；屋顶零件（非 style-b-buildings）更无关。
            if (!hit || (hit.buildings && Math.abs(hit.ny) < 0.3)) ok = false;
          }
        }
        if (ok) return { altitude: d, roofY: center.y, ok: true };
      }
      return { altitude: 10, roofY: center.y, ok: false };
    }''', [gx_c, gz_c, 0.6])
    print(f'roof probe: {roof_probe}')
    roof_y = roof_probe['roofY'] if roof_probe['ok'] else grid_height
    roof_alt = roof_probe['altitude']

    # 近景 80m：正对楼体立面（grid 关 → 开）
    near_cam = [gx_c + toward_x * 80, 14, gz_c + toward_z * 80]
    dx, dz = gx_c - near_cam[0], gz_c - near_cam[2]
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': near_cam[0], 'y': near_cam[1], 'z': near_cam[2],
        'yaw': math.atan2(-dx, -dz),
        'pitch': math.atan2(grid_height * 0.45 - near_cam[1], math.hypot(dx, dz)),
    })
    grid_page.wait_for_timeout(1600)
    grid_page.evaluate("() => __materialFx.set({grid: false})")
    grid_page.wait_for_timeout(700)
    grid_page.screenshot(path=str(agent_shots / 'near-off-day.png'), type='png')
    grid_page.evaluate("() => __materialFx.set({grid: true})")
    grid_page.wait_for_timeout(700)
    grid_page.screenshot(path=str(agent_shots / 'near-on-day.png'), type='png')
    near_changed, near_mean = diff_ratio(agent_shots / 'near-off-day.png', agent_shots / 'near-on-day.png')
    check('B 风格淡窗格 A/B 像素差 ≥1%（近景 80m）', near_changed >= 1.0,
          {'changed%': round(near_changed, 2), 'mean': round(near_mean, 2),
           'gridMaterials': grid_state.get('gridMaterials', 0)})

    # 远景 400m：只记录（>400m 淡出属于预期，不设门槛）+ 交夜间截图
    far_cam = [gx_c + toward_x * 400, 80, gz_c + toward_z * 400]
    dx, dz = gx_c - far_cam[0], gz_c - far_cam[2]
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': far_cam[0], 'y': far_cam[1], 'z': far_cam[2],
        'yaw': math.atan2(-dx, -dz),
        'pitch': math.atan2(grid_height * 0.3 - far_cam[1], math.hypot(dx, dz)),
    })
    grid_page.wait_for_timeout(1500)
    grid_page.screenshot(path=str(agent_shots / 'far-on-day.png'), type='png')

    # 屋顶：正上方俯视，只统计画面中心 60%；机位高度由射线探测给出（框内全是水平面）
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', {
        'x': gx_c, 'y': roof_y + roof_alt, 'z': gz_c,
        'yaw': 0, 'pitch': -math.pi / 2,
    })
    grid_page.wait_for_timeout(1500)
    grid_page.screenshot(path=str(agent_shots / 'roof-on.png'), type='png')
    grid_page.evaluate("() => __materialFx.set({grid: false})")
    grid_page.wait_for_timeout(700)
    grid_page.screenshot(path=str(agent_shots / 'roof-off.png'), type='png')
    roof_changed, roof_mean = diff_ratio(agent_shots / 'roof-on.png', agent_shots / 'roof-off.png', crop=0.6)
    check('B 风格屋顶区域像素差 <0.1%（只画竖直面）',
          grid_state.get('gridMaterials', 0) > 0 and roof_changed < 0.1,
          {'changed%': round(roof_changed, 3), 'mean': round(roof_mean, 3),
           'gridMaterials': grid_state.get('gridMaterials', 0)})

    # 夜间：近景同机位（T-024 截图，网格不额外发光；T-028 亮窗也在这里验）
    grid_page.evaluate("() => __worldDebug.setTimeImmediate('night')")
    near_pose = {
        'x': near_cam[0], 'y': near_cam[1], 'z': near_cam[2],
        'yaw': math.atan2(-(gx_c - near_cam[0]), -(gz_c - near_cam[2])),
        'pitch': math.atan2(grid_height * 0.45 - near_cam[1], math.hypot(gx_c - near_cam[0], gz_c - near_cam[2])),
    }
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', near_pose)
    grid_page.evaluate("() => __materialFx.set({grid: true})")
    grid_page.wait_for_timeout(1400)
    grid_page.screenshot(path=str(agent_shots / 'near-on-night.png'), type='png')

    # ── T-028：B 风格夜间亮窗（同一机位；暖色像素占比 + 白天逐像素不变）──
    t028 = ROOT / 'tmp/agents/T-028'
    t028.mkdir(parents=True, exist_ok=True)
    night_state = grid_page.evaluate('__materialFx.read()')
    grid_page.screenshot(path=str(t028 / 'night-near.png'), type='png')
    warm = warm_ratio(t028 / 'night-near.png')
    check('B 风格夜景暖色像素 ≥10%（近景 80m 画面上半）', warm >= 10.0,
          {'warm%': round(warm, 2), 'nightGain': night_state.get('nightGain'),
           'windows': night_state.get('windows'), 'gridMaterials': night_state.get('gridMaterials', 0)})

    # 远景 400m 夜景（交截图；>600m 整片均匀暖色，不闪）
    far_pose = {
        'x': far_cam[0], 'y': far_cam[1], 'z': far_cam[2],
        'yaw': math.atan2(-(gx_c - far_cam[0]), -(gz_c - far_cam[2])),
        'pitch': math.atan2(grid_height * 0.3 - far_cam[1], math.hypot(gx_c - far_cam[0], gz_c - far_cam[2])),
    }
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', far_pose)
    grid_page.wait_for_timeout(1400)
    grid_page.screenshot(path=str(t028 / 'night-far.png'), type='png')

    # A 风格同机位夜景 → 并排对照
    page.evaluate("() => __worldDebug.setTimeImmediate('night')")
    page.evaluate('(pose) => __worldDebug.flyTo(pose)', near_pose)
    page.wait_for_timeout(1600)
    page.screenshot(path=str(t028 / 'night-a.png'), type='png')
    left = Image.open(t028 / 'night-a.png').convert('RGB')
    right = Image.open(t028 / 'night-near.png').convert('RGB')
    canvas = Image.new('RGB', (left.width + right.width + 8, max(left.height, right.height)), (255, 255, 255))
    canvas.paste(left, (0, 0))
    canvas.paste(right, (left.width + 8, 0))
    canvas.save(t028 / 'night-vs-a.png')

    # 黄昏：交截图（亮度 0.5 由 nightGain 驱动，接线后生效；现在先拍现状）
    grid_page.evaluate("() => __worldDebug.setTimeImmediate('dusk')")
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', near_pose)
    grid_page.wait_for_timeout(1400)
    grid_page.screenshot(path=str(t028 / 'dusk-near.png'), type='png')

    # 白天：亮窗开关不应产生任何像素差（uFxNightGain=0，与 T-024 白天逐像素一致）
    grid_page.evaluate("() => __worldDebug.setTimeImmediate('day')")
    grid_page.evaluate('(pose) => __worldDebug.flyTo(pose)', near_pose)
    grid_page.wait_for_timeout(1200)
    grid_page.evaluate("() => __materialFx.set({windows: false})")
    grid_page.wait_for_timeout(600)
    grid_page.screenshot(path=str(t028 / 'windows-off-day.png'), type='png')
    grid_page.evaluate("() => __materialFx.set({windows: true})")
    grid_page.wait_for_timeout(600)
    grid_page.screenshot(path=str(t028 / 'windows-on-day.png'), type='png')
    day_changed, day_mean = diff_ratio(t028 / 'windows-off-day.png', t028 / 'windows-on-day.png')
    check('B 风格白天：亮窗开关像素差 <0.1%（白天画面不变）', day_changed < 0.1,
          {'changed%': round(day_changed, 3), 'mean': round(day_mean, 3),
           'nightGain': grid_page.evaluate('__materialFx.read()')['nightGain']})

    grid_shader_errors = [text for text in grid_console if 'WebGLProgram' in text or 'Shader Error' in text]
    check('B 风格：无 shader 编译报错', not grid_shader_errors and not grid_errors,
          {'shader': grid_shader_errors[:2], 'pageerror': grid_errors[:2]})

    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))