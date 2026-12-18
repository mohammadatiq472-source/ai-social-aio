# -*- coding: utf-8 -*-
"""把单 JSON 场景烘成 GTA 雷达用的精简地图（assets/city/nav/<scene>.json）。

为什么不让运行时直接读单 JSON：瓦片路径的 `index.json` 不含 roads（3,958–15,233 栋楼的
roads 在 tile 里），而单 JSON 在南山是 3.5MB、wide 7.2MB；雷达只要"路网 + 楼块 + 地标"
这三类，精简后 ~几十 KB，且**一次预烘、所有客户端只读一份**。

用法：
    python world/tools/build-city/build_navmap.py
    python world/tools/build-city/build_navmap.py --only futian nanshan
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / 'assets' / 'city'
OUT = ASSETS / 'nav'
SCENES = ['futian', 'nanshan', 'nanshan-wide', 'shenzhen-central', 'baoan-pilot', 'szbay']


def simplify(points, step=12.0):
    kept = []
    last_x = last_z = math.inf
    for point in points:
        x, z = float(point[0]), float(point[1])
        if kept and math.hypot(x - last_x, z - last_z) < step:
            continue
        kept.append([round(x * 2) / 2, round(z * 2) / 2])
        last_x, last_z = x, z
    return kept


def build_from_tiles(scene: str) -> dict | None:
    """从**瓦片索引**烘导航地图（合并世界与 tileOnly 场景用这条）。

    为什么不复用 `build()`：`build()` 读 `<scene>.json`（单 JSON），
    而合并世界（`world/`）根本没有单 JSON——它的内容就是 index + 各场景的瓦片。
    15×15km 的省域城虽然有单 JSON，但它是"切分输入"（14–19 万栋），
    读进来只为画雷达不划算；瓦片里同样有 roads/buildings，直接聚合更省。

    `bounds` 用索引的世界 bounds，坐标已经是世界坐标（瓦片带 `offset`），
    所以不需要再平移一次——这正是 `offset` 让"世界索引可以直接被地图消费"的好处。
    """
    index_path = ASSETS / scene / 'index.json'
    if not index_path.exists():
        print(f'跳过 {scene}：没有瓦片索引')
        return None
    index = json.loads(index_path.read_text(encoding='utf-8'))
    # `assets/city/reference/` 也有 index.json，但那是参考资料索引，不是瓦片索引。
    # 判据用"有没有 tiles 数组"，而不是猜目录名。
    if not isinstance(index.get('tiles'), list) or not index['tiles']:
        print(f'跳过 {scene}：不是瓦片索引')
        return None
    roads = []
    blocks = []
    for tile in index['tiles']:
        tile_path = index_path.parent / tile['file']
        if not tile_path.exists():
            continue
        payload = json.loads(tile_path.read_text(encoding='utf-8'))
        ox, oz = tile.get('offset') or (0, 0)
        for road in payload.get('roads') or []:
            points = simplify([[p[0] + ox, p[1] + oz] for p in road.get('points', [])])
            if len(points) < 2:
                continue
            roads.append([road.get('width', 8)] + [value for point in points for value in point])
        for building in payload.get('buildings') or []:
            height = building.get('height') or 0
            if height < 20:
                continue
            ring = (building.get('rings') or [[]])[0]
            if len(ring) < 3:
                continue
            xs = [point[0] + ox for point in ring]
            zs = [point[1] + oz for point in ring]
            blocks.append({
                'x': round((max(xs) + min(xs)) / 2, 1), 'z': round((max(zs) + min(zs)) / 2, 1),
                'w': round(max(xs) - min(xs), 1), 'd': round(max(zs) - min(zs), 1),
                'h': round(height, 1),
            })
    if not roads and not blocks:
        print(f'跳过 {scene}：瓦片里没有路/楼')
        return None
    # 世界尺度下按面积决定采样密度：`simplify()` 的 12m 步长是给 5km 样区的，
    # 合并世界（434×223km）照搬会得到 15 万条路、13.5MB 的导航文件——
    # 而雷达画布只有 1600px（270m/px），这个密度完全读不出来，只是白白拖慢加载。
    #
    # 按"世界对角线 / 单场景对角线"放大简化步长，让道路条数回落到与 5km 场景同量级。
    world_diagonal = math.hypot(index['bounds'][2] - index['bounds'][0],
                                index['bounds'][3] - index['bounds'][1])
    scale = max(1.0, world_diagonal / 8000.0)
    if scale > 1.5:
        step = 12.0 * scale
        resampled = []
        for road in roads:
            width = road[0]
            flat = road[1:]
            points = [[flat[i], flat[i + 1]] for i in range(0, len(flat) - 1, 2)]
            kept = simplify(points, step)
            if len(kept) < 2:
                continue
            resampled.append([width] + [value for point in kept for value in point])
        roads = resampled
    # 雷达只画"高且占地大"的前 N 栋：世界尺度下全画会到几十万块，
    # 远超 canvas 的分辨率（1600px 画 434km = 270m/px，一栋楼不到一个像素）。
    blocks.sort(key=lambda item: item['h'] * item['w'] * item['d'], reverse=True)
    blocks = blocks[:4000]
    water = []
    for ring in (index.get('water') or {}).get('rings', []):
        flat = []
        for x, z in ring:
            flat += [round(x), round(z)]
        if len(flat) >= 6:
            water.append(flat)
    landmarks = [{'name': item['name'], 'x': round(item['x'], 1), 'z': round(item['z'], 1)}
                 for item in index.get('navLandmarks') or []]
    return {
        'version': 1,
        'scene': scene,
        'bounds': index['bounds'],
        'roads': roads,
        'water': water,
        'buildings': blocks,
        'landmarks': landmarks,
    }


def build(scene: str) -> dict | None:
    path = ASSETS / f'{scene}.json'
    if not path.exists():
        print(f'跳过 {scene}：没有单 JSON（纯瓦片场景）')
        return None
    data = json.loads(path.read_text(encoding='utf-8'))
    roads = []
    for road in data.get('roads', []):
        points = simplify(road.get('points', []))
        if len(points) < 2:
            continue
        roads.append([road.get('width', 8)] + [value for point in points for value in point])
    water = []
    for ring in (data.get('water') or {}).get('rings', []):
        flat = []
        for x, z in ring:
            flat += [round(x), round(z)]
        if len(flat) >= 6:
            water.append(flat)
    blocks = []
    for building in data.get('buildings', []):
        height = building.get('height') or 0
        if height < 20:
            continue
        ring = (building.get('rings') or [[]])[0]
        if len(ring) < 3:
            continue
        xs = [point[0] for point in ring]
        zs = [point[1] for point in ring]
        width, depth = max(xs) - min(xs), max(zs) - min(zs)
        blocks.append({
            'x': round((max(xs) + min(xs)) / 2, 1), 'z': round((max(zs) + min(zs)) / 2, 1),
            'w': round(width, 1), 'd': round(depth, 1), 'h': round(height, 1),
        })
    blocks.sort(key=lambda item: item['h'] * item['w'] * item['d'], reverse=True)
    blocks = blocks[:4000]
    landmarks = [{'name': item['name'], 'x': round(item['x'], 1), 'z': round(item['z'], 1)}
                 for item in data.get('navLandmarks', [])]
    if not landmarks:
        for building in data.get('buildings', []):
            name = (building.get('name') or '').strip()
            height = building.get('height') or 0
            ring = (building.get('rings') or [[]])[0]
            if not name or height < 150 or not ring:
                continue
            landmarks.append({
                'name': name,
                'x': round(sum(point[0] for point in ring) / len(ring), 1),
                'z': round(sum(point[1] for point in ring) / len(ring), 1),
            })
    return {
        'version': 1,
        'scene': scene,
        'bounds': data['bounds'],
        'roads': roads,
        'water': water,
        'buildings': blocks,
        'landmarks': landmarks,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--only', nargs='*', default=None)
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    # 默认烘"所有有数据的场景"：单 JSON 或瓦片索引任一存在就算有数据。
    # 这样新增省域城（tileOnly，只有瓦片）和合并世界（只有瓦片）都自动被覆盖，
    # 不需要再维护一份硬编码 SCENES 列表（那份列表漏了 9 个城 + world，
    # 直接后果是 `?scene=world` 的雷达是空的——实测 map.roads=0）。
    if args.only:
        targets = args.only
    else:
        targets = []
        for index_path in sorted(ASSETS.glob('*/index.json')):
            targets.append(index_path.parent.name)
        for single in sorted(ASSETS.glob('*.json')):
            name = single.stem
            # 排除非场景的单 JSON：kit/pbr/hud 是资源注册表，facade-palette 是配色表。
            # 判据用"文件里有没有 buildings/roads 键"，比维护排除名单可靠。
            if name in ('kit', 'pbr', 'hud', 'facade-palette') or name in targets:
                continue
            try:
                probe = json.loads(single.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                continue
            if not isinstance(probe, dict) or 'buildings' not in probe:
                continue
            targets.append(name)
    for scene in targets:
        single = ASSETS / f'{scene}.json'
        if single.exists():
            payload = build(scene)
        else:
            payload = build_from_tiles(scene)
        if payload is None:
            continue
        if not payload['roads'] and not payload['buildings'] and not payload['landmarks']:
            print(f'跳过 {scene}：没有路网/楼块/地标（例如只有桥的场景），雷达不会挂')
            continue
        target = OUT / f'{scene}.json'
        target.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
        print(f'{scene}: roads={len(payload["roads"])} blocks={len(payload["buildings"])} '
              f'landmarks={len(payload["landmarks"])} → {target.stat().st_size // 1024}KB')


if __name__ == '__main__':
    main()