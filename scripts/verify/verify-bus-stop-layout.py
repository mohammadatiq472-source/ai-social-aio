# -*- coding: utf-8 -*-
"""公交站摆放数据校验（T-122 步骤 2，纯数据，不开浏览器）。

独立复算「哪些站能放 / 哪些跳过」，与 TS 模块 `world/src/city/props/bus-stops.ts` 的规则同口径：
- 压车行道：到任一车行道（walkway=False, width>=3）中线的距离 <= width/2 + 0.5m → on-driveway
- 落楼轮廓：落在任一楼 ring 内 → inside-building
- 其余：可放（吸附人行道边由 TS 模块负责，这里只校验数据假设与范围）

末行 `{"passed": N, "total": N, ...}`。
"""
import json
import math
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
STOPS = ROOT / 'world/assets/city/metro/bus-stops-futian.json'
CITY = ROOT / 'world/assets/city/futian.json'
OUT = ROOT / 'tmp/agents/T-122'
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def nearest_on_polyline(points, x, z):
    if len(points) < 2:
        return None
    best = None
    for i in range(len(points) - 1):
        ax, az = points[i][0], points[i][1]
        bx, bz = points[i + 1][0], points[i + 1][1]
        dx, dz = bx - ax, bz - az
        length_sq = dx * dx + dz * dz
        t = 0.0 if length_sq <= 1e-9 else max(0.0, min(1.0, ((x - ax) * dx + (z - az) * dz) / length_sq))
        px, pz = ax + dx * t, az + dz * t
        distance = math.hypot(x - px, z - pz)
        if best is None or distance < best[0]:
            length = math.hypot(dx, dz) or 1.0
            best = (distance, dx / length, dz / length)
    return best


def point_in_ring(ring, x, z):
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, zi = ring[i][0], ring[i][1]
        xj, zj = ring[j][0], ring[j][1]
        if ((zi > z) != (zj > z)) and (x < (xj - xi) * (z - zi) / ((zj - zi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def main():
    stops_payload = json.loads(STOPS.read_text(encoding='utf-8'))
    stops = stops_payload['stops']
    bounds = stops_payload['bounds']
    city = json.loads(CITY.read_text(encoding='utf-8'))
    roads = city['roads']
    buildings = city['buildings']

    check('sidecar 存在且有 stops', len(stops) > 0, len(stops))
    check('站点数 = 74', len(stops) == 74, len(stops))
    check('bounds 字段合法', len(bounds) == 4 and bounds[0] < bounds[2] and bounds[1] < bounds[3], bounds)
    check('站点 id 唯一', len({s['id'] for s in stops}) == len(stops), len(stops))

    inside_bounds = [s for s in stops
                     if bounds[0] <= s['x'] <= bounds[2] and bounds[1] <= s['z'] <= bounds[3]]
    check('所有站都在 bounds 内', len(inside_bounds) == len(stops), f'{len(inside_bounds)}/{len(stops)}')

    drives = [r for r in roads if not r.get('walkway') and (r.get('width') or 0) >= 3]
    walkways = [r for r in roads if r.get('walkway')]

    on_drive = []
    for stop in stops:
        for road in drives:
            nearest = nearest_on_polyline(road['points'], stop['x'], stop['z'])
            if nearest and nearest[0] <= (road.get('width') or 0) / 2 + 0.5:
                on_drive.append(stop['id'])
                break

    inside_building = []
    for stop in stops:
        for building in buildings:
            if any(point_in_ring(ring, stop['x'], stop['z']) for ring in building.get('rings') or []):
                inside_building.append(stop['id'])
                break

    skip_ids = set(on_drive) | set(inside_building)
    check('检测到压在车行道内的站（≈13）', 8 <= len(on_drive) <= 25, len(on_drive))
    check('检测到落在楼轮廓内的站（≈4）', 2 <= len(inside_building) <= 12, len(inside_building))
    check('跳过站点合计合理（10–30）', 10 <= len(skip_ids) <= 30, len(skip_ids))
    check('可放站点 > 40', len(stops) - len(skip_ids) > 40, len(stops) - len(skip_ids))

    # 俯视图：楼灰、路灰线、可放绿点、跳过红点
    from PIL import Image, ImageDraw
    width, height = 1000, 1000
    minx, minz, maxx, maxz = bounds
    scale = width / max(maxx - minx, maxz - minz) * 0.92

    def to_px(x, z):
        return ((x - minx) * scale + 40, height - ((z - minz) * scale + 40))

    img = Image.new('RGB', (width, height), (14, 18, 24))
    draw = ImageDraw.Draw(img)
    for building in buildings:
        for ring in building.get('rings') or []:
            pts = [to_px(p[0], p[1]) for p in ring]
            if len(pts) >= 3:
                draw.polygon(pts, fill=(52, 58, 66))
    for road in roads:
        pts = [to_px(p[0], p[1]) for p in road['points']]
        if len(pts) >= 2:
            draw.line(pts, fill=(70, 74, 80), width=1)
    for stop in stops:
        x, y = to_px(stop['x'], stop['z'])
        color = (235, 80, 80) if stop['id'] in skip_ids else (90, 220, 120)
        draw.ellipse([x - 3, y - 3, x + 3, y + 3], fill=color)
    img.save(OUT / 'layout-map.png')

    head = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=ROOT, text=True).strip()
    print(json.dumps({
        'passed': sum(results), 'total': len(results), 'stops': len(stops),
        'onDrive': len(on_drive), 'insideBuilding': len(inside_building),
        'skipTotal': len(skip_ids), 'head': head, 'map': str(OUT / 'layout-map.png'),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()