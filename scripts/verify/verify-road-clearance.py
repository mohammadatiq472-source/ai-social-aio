"""道路上出现楼体（T-029，步骤 1：只量不改）。

两路来源分开量：
  A. 数据层：城区 JSON 里楼的底面多边形与车行道（walkway=false）路面带（中心线 ± width/2）的精确交面积。
     列 > 4m² 的楼；福田为主，南山同口径对照。
  B. 渲染层：B 风格 bSlot() 把 city-tile-lod1 / city-shell* / city-elevated / city-roof-wave 也当楼体上色。
     在重叠坐标和路口做 A/B 同机位截图，看 B 是否比 A 多出"楼"的观感。

用法：
  python scripts/verify/verify-road-clearance.py                 # 只量数据层 + 俯视图
  python scripts/verify/verify-road-clearance.py --shots         # 另拍 A/B 截图（需 dev 5200）
  python scripts/verify/verify-road-clearance.py --skip-nanshan # 跳过南山对照（跑得快）

输出：
  tmp/agents/T-029/overlaps.json   两城重叠清单（含全部 > 4m² 的楼）
  tmp/agents/T-029/overlap-futian.png  福田俯视图：灰路网 + 红重叠楼
  tmp/agents/T-029/shots/*.png     --shots 时的 A/B 截图（同名 -a / -b）

阈值暂不设：本脚本只报数，永远 exit 0（除非崩溃）。
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from shapely.geometry import LineString, Polygon
from shapely.strtree import STRtree

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-029'
OUT.mkdir(parents=True, exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--shots', action='store_true')
parser.add_argument('--skip-nanshan', action='store_true')
parser.add_argument('--threshold', type=float, default=4.0)
args = parser.parse_args()

CITY_DIR = ROOT / 'world' / 'assets' / 'city'


def load_city(key):
    return json.loads((CITY_DIR / f'{key}.json').read_text(encoding='utf-8'))


def building_polygon(rings):
    if not rings or len(rings[0]) < 3:
        return None
    poly = Polygon(rings[0])
    if not poly.is_valid:
        poly = poly.buffer(0)
        if poly.is_empty:
            return None
        if poly.geom_type == 'MultiPolygon':
            poly = max(poly.geoms, key=lambda g: g.area)
    return poly


def measure(city, key):
    """返回 face 列表：每栋与车行道带重叠的楼。"""
    rects = []
    meta = []
    for road in city['roads']:
        if road.get('walkway'):
            continue
        width = float(road.get('width') or 6)
        pts = road.get('points') or []
        for a, b in zip(pts, pts[1:]):
            if a[0] == b[0] and a[1] == b[1]:
                continue
            band = LineString([a, b]).buffer(width / 2, cap_style='flat', join_style='mitre')
            rects.append(band)
            meta.append((road.get('id'), width))
    if not rects:
        return []
    tree = STRtree(rects)

    rows = []
    for building in city['buildings']:
        poly = building_polygon(building.get('rings') or [])
        if poly is None:
            continue
        cand = tree.query(poly)
        if len(cand) == 0:
            continue
        # 相邻路段的矩形在路口会叠一块：先并集，避免面积重复计。
        union = rects[int(cand[0])]
        for idx in cand[1:]:
            union = union.union(rects[int(idx)])
        area = poly.intersection(union).area
        if area <= 0.25:
            continue
        # 贡献最大的那条路（用来报"所在道路宽度"）。
        best_w, best_area, best_road = 0.0, 0.0, None
        for idx in cand:
            a = poly.intersection(rects[int(idx)]).area
            if a > best_area:
                best_area, best_road, best_w = a, meta[int(idx)][0], meta[int(idx)][1]
        center = poly.representative_point()
        rows.append({
            'city': key,
            'id': building.get('id'),
            'name': building.get('name') or '',
            'height': building.get('height'),
            'area': round(area, 2),
            'center': [round(center.x, 1), round(center.y, 1)],
            'road': best_road,
            'roadWidth': best_w,
        })
    rows.sort(key=lambda r: -r['area'])
    return rows


def report(rows, key, threshold):
    big = [r for r in rows if r['area'] > threshold]
    total = sum(r['area'] for r in rows)
    print(f'[{key}] 重叠楼：>{threshold:g}m² {len(big)} 栋；任何重叠 {len(rows)} 栋；合计重叠 {total:.0f} m²')
    for r in big[:20]:
        print(f"  {r['area']:8.1f}m²  h={r['height'] or '?':>6}  路宽 {r['roadWidth']:g}m  "
              f"({r['center'][0]}, {r['center'][1]})  {r['id']}  {r['name']}")
    return big, total


def draw_topview(city, rows, out_png, threshold):
    size = 2048
    xs = [p[0] for road in city['roads'] for p in road['points']]
    zs = [p[1] for road in city['roads'] for p in road['points']]
    for b in city['buildings']:
        for ring in b.get('rings', []):
            xs.extend(p[0] for p in ring)
            zs.extend(p[1] for p in ring)
    min_x, max_x, min_z, max_z = min(xs), max(xs), min(zs), max(zs)
    pad = 0.02 * max(max_x - min_x, max_z - min_z)
    min_x, max_x, min_z, max_z = min_x - pad, max_x + pad, min_z - pad, max_z + pad
    scale = (size - 1) / max(max_x - min_x, max_z - min_z)

    def px(x, z):
        return (x - min_x) * scale, (max_z - z) * scale

    img = Image.new('RGB', (size, size), '#f2efe8')
    d = ImageDraw.Draw(img)
    for b in city['buildings']:
        rings = b.get('rings') or []
        if not rings:
            continue
        pts = [px(x, z) for x, z in rings[0]]
        if len(pts) >= 3:
            d.polygon(pts, fill='#b9b7b0')
    for road in city['roads']:
        pts = [px(x, z) for x, z in road['points']]
        if len(pts) < 2:
            continue
        d.line(pts, fill='#6f7377' if not road.get('walkway') else '#c9c5bb',
               width=max(1, round((road.get('width') or 6) * scale)), joint='curve')
    for r in rows:
        color = '#c8423a' if r['area'] > threshold else '#e0a09a'
        # 用「楼的坐标 + 面积」定位不方便，这里只画中心点与圆圈，表达重叠位置。
        cx, cy = px(r['center'][0], r['center'][1])
        d.ellipse((cx - 8, cy - 8, cx + 8, cy + 8), outline=color, width=3)

    font = None
    for candidate in ('C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf'):
        try:
            font = ImageFont.truetype(candidate, 24)
            break
        except OSError:
            continue
    if font is None:
        font = ImageFont.load_default()
    d.rounded_rectangle((16, 16, 520, 130), radius=10, fill='#fdfcf9', outline='#b8b2a6', width=2)
    d.text((32, 26), f'{city["name"]} · 楼压车道（红圈 > {threshold:g}m²）', fill='#1c1c1e', font=font)
    d.text((32, 66), f'重叠 {len(rows)} 栋 · 合计 {sum(r["area"] for r in rows):.0f} m²', fill='#1c1c1e', font=font)
    d.text((32, 100), '灰线 = 车行道，浅灰 = 步行道', fill='#5b5f64', font=font)
    img.save(out_png)
    print(f'[T-029] 俯视图 → {out_png}')


def junction_points(city, count=3):
    """路口点：用 placement.ts 的 drivewayIntersections。node -e 没有相对导入基准，所以在写域内落一个单行临时脚本。"""
    tmp = OUT / "_junctions.mjs"
    placement_uri = (ROOT / "world/src/city/props/placement.ts").as_uri()
    city_path = (CITY_DIR / "futian.json").as_posix()
    js = ('import { drivewayIntersections } from %s; import { readFileSync } from "node:fs"; '
          'const d = JSON.parse(readFileSync(%s, "utf-8")); '
          'console.log(JSON.stringify(drivewayIntersections(d.roads)));'
          % (json.dumps(placement_uri), json.dumps(city_path)))
    tmp.write_text(js, encoding="utf-8")
    raw = subprocess.check_output(["node", "--import", "./scripts/ts-node-loader.mjs", str(tmp)],
                                  cwd=ROOT / "world", text=True, stderr=subprocess.DEVNULL)
    tmp.unlink(missing_ok=True)
    pts = json.loads(raw)
    picked = []
    for p in pts:
        if all((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 > 300 ** 2 for q in picked):
            picked.append(p)
        if len(picked) >= count:
            break
    return picked


def shoot(shots, big):
    """A/B 同机位：重叠楼用鸟瞰机位（flyTo 只在鸟瞰模式生效），路口用传送后的平视机位。"""
    from playwright.sync_api import sync_playwright
    launch = json.loads(subprocess.check_output(
        ['node', '--input-type=module', '-e',
         "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
        cwd=ROOT / 'world', text=True))
    shots_dir = OUT / 'shots'
    shots_dir.mkdir(parents=True, exist_ok=True)

    aerial = []
    for r in shots[:2]:
        x, z = r['center']
        aerial.append((f"overlap-{r['id'].replace(':', '_')}", {'x': x + 40, 'y': 90, 'z': z + 40, 'yaw': 2.356, 'pitch': -0.8}))
    junctions = [(f'junction-{i}', x, z) for i, (x, z) in enumerate(junction_points(load_city('futian')))]

    set_overview = """(on) => {
      const panel = document.querySelector('#city-info');
      if (panel) panel.dataset.collapsed = 'false';
      const button = [...document.querySelectorAll('#city-info button')]
        .find(item => /鸟瞰街区|返回步行/.test(item.textContent));
      if (button && (button.getAttribute('aria-pressed') === 'true') !== on) button.click();
      return button ? button.getAttribute('aria-pressed') : null;
    }"""
    hide_hud = """() => { for (const sel of ['#aio-debug-panel', '#world-scenes', '#fly-hint', '#city-info', '#city-nav',
      '#city-pick', '#city-info-reopen', '#aio-nav', '#aio-phone', '#aio-prompt', '#aio-keys', '#aio-subtitles', '#aio-follow']) {
      const el = document.querySelector(sel); if (el) el.style.display = 'none'; } }"""

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                    args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
        for style in ('a', 'b'):
            page = browser.new_page(viewport={'width': 1440, 'height': 900})
            page.goto(f'{args.url}?scene=futian&time=day&style={style}', wait_until='networkidle', timeout=120000)
            # 不用 wait_for_function 等重对象（会拖慢物理初始化），300ms 轮询轻量标志。
            for _ in range(200):
                if page.evaluate("typeof window.__cityFlyTo === 'function'"):
                    break
                page.wait_for_timeout(300)
            page.wait_for_timeout(1500)

            # 1) 鸟瞰：拍重叠楼
            for _ in range(60):
                if page.evaluate(set_overview, True) == 'true':
                    break
                page.wait_for_timeout(300)
            page.wait_for_timeout(800)
            page.evaluate(hide_hud)
            for name, pose in aerial:
                page.evaluate('(pose) => window.__cityFlyTo(pose)', pose)
                page.wait_for_timeout(1400)
                page.screenshot(path=str(shots_dir / f'{name}-{style}.png'))

            # 2) 回到步行：传送到路口拍平视
            for _ in range(60):
                if page.evaluate(set_overview, False) == 'false':
                    break
                page.wait_for_timeout(300)
            page.wait_for_timeout(1000)
            for name, x, z in junctions:
                page.evaluate('([x, z]) => window.__cityTeleport(x, z)', [x, z])
                page.wait_for_timeout(1600)
                page.screenshot(path=str(shots_dir / f'{name}-{style}.png'))
            page.close()
        browser.close()
    print(f'[T-029] A/B 截图 {(len(aerial) + len(junctions)) * 2} 张 → {shots_dir}')


def main():
    futian = load_city('futian')
    rows_f = measure(futian, 'futian')
    big_f, total_f = report(rows_f, 'futian', args.threshold)
    draw_topview(futian, rows_f, OUT / 'overlap-futian.png', args.threshold)

    payload = {'generatedAt': '2026-11-25', 'threshold': args.threshold,
               'futian': {'big': big_f, 'all': rows_f, 'totalArea': round(total_f, 1)}}

    if not args.skip_nanshan:
        nanshan = load_city('nanshan')
        rows_n = measure(nanshan, 'nanshan')
        big_n, total_n = report(rows_n, 'nanshan', args.threshold)
        payload['nanshan'] = {'bigCount': len(big_n), 'anyCount': len(rows_n), 'totalArea': round(total_n, 1),
                              'top': big_n[:20]}
        draw_topview(nanshan, rows_n, OUT / 'overlap-nanshan.png', args.threshold)

    (OUT / 'overlaps.json').write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding='utf-8')
    print(f'[T-029] 清单 → {OUT / "overlaps.json"}')

    if args.shots:
        shoot(big_f, big_f)


if __name__ == '__main__':
    main()
    sys.exit(0)