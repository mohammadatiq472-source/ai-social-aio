"""把单 JSON 城市切成 1km 的 compact JSON 瓦片（默认瓦片格式 v3）。

为什么不是烘焙二进制：实测 5×5（12,194 栋）baked LOD0 56.1MB，
compact JSON 只有 3.24MB（17×）。全深圳 20 万栋，baked 会到 ~900MB，
compact 只要 ~54MB；运行时按 3×3 片建几何，代价可控。
2026-11-21 补春茧两馆 + 腾讯滨海双塔后仍是 12,194 栋 / 32 片，实测 3.41MB
（多出来的是两处 OSM 轮廓的更细边界，不是新增体块数量）。

南山 wide（8×8 外框，27,303 栋 / 7,842 段路）：70 片、7.09MB（index 18KB），
单瓦片中位 95KB / 最大 346KB（tile 6_2，1,855 栋）；7 片超过文档的 800 栋线，
但都没到 1.5MB 单片上限，先不切 500m 子片。空瓦片（只有海）不写文件。

用法：
  python world/tools/build-city/split_tiles.py --scene nanshan
  python world/tools/build-city/split_tiles.py --scene nanshan-wide
  python world/tools/build-city/split_tiles.py --scene nanshan --check
"""

import argparse
import json
import math
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORLD = HERE.parent.parent


def centroid(rings):
    ring = rings[0]
    return (sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring))


def key_for(x, z, xmin, zmin, size):
    return f"{math.floor((x - xmin) / size)}_{math.floor((z - zmin) / size)}"


def nav_landmarks(buildings, limit=80):
    """导航面板清单：与 `build_city.nav_landmark_payload` 同一口径。

    刻意不 import build_city（两个脚本都能单独跑，互相 import 会让 `python split_tiles.py`
    在没有 sys.path[0] 的场景下变脆）；口径只有"具名 + 高度降序 + 外轮廓质心"三件事，
    测试会逐条比对 index 与单 JSON 的清单一致。
    """
    rows = []
    for building in buildings:
        name = building.get('name')
        if not isinstance(name, str) or not name.strip():
            continue
        ring = building['rings'][0]
        area = 0.0
        cx = 0.0
        cz = 0.0
        for index in range(len(ring)):
            x1, z1 = ring[index]
            x2, z2 = ring[(index + 1) % len(ring)]
            cross = x1 * z2 - x2 * z1
            area += cross
            cx += (x1 + x2) * cross
            cz += (z1 + z2) * cross
        if area == 0:
            cx = sum(point[0] for point in ring) / len(ring)
            cz = sum(point[1] for point in ring) / len(ring)
        else:
            cx /= 3 * area
            cz /= 3 * area
        row = {'id': building['id'], 'name': name, 'height': building['height']}
        if building.get('kind'):
            row['kind'] = building['kind']
        row['x'] = round(cx, 2)
        row['z'] = round(cz, 2)
        rows.append(row)
    rows.sort(key=lambda row: (-row['height'], row['id']))
    return rows[:limit]


def build_tiles(data, scene, out_dir, size=1000.0):
    """把单 JSON 数据切成瓦片并写 `index.json`；返回统计。

    单独抽出来是为了让 `build_city.py --tiles` 用**同一份**切分逻辑（改完单 JSON 立刻
    重建瓦片，避免"单 JSON 有新字段、瓦片还是旧的"这种半成品）。
    """
    xmin, zmin, xmax, zmax = data['bounds']

    def bounds_of(key):
        ix, iz = (int(part) for part in key.split('_'))
        return [xmin + ix * size, zmin + iz * size, xmin + (ix + 1) * size, zmin + (iz + 1) * size]

    tiles = {}
    for building in data['buildings']:
        x, z = centroid(building['rings'])
        key = key_for(x, z, xmin, zmin, size)
        tiles.setdefault(key, {'buildings': [], 'roads': []})['buildings'].append(building)
    for road in data['roads']:
        mid = road['points'][len(road['points']) // 2]
        key = key_for(mid[0], mid[1], xmin, zmin, size)
        tiles.setdefault(key, {'buildings': [], 'roads': []})['roads'].append(road)
    # 绿地按外环质心归片（与建筑同口径）；只有场景带 greens 时才写 `greens` 字段，旧产物字节不变。
    has_greens = 'greens' in data
    for green in data.get('greens', []):
        x, z = centroid(green['rings'])
        key = key_for(x, z, xmin, zmin, size)
        tiles.setdefault(key, {'buildings': [], 'roads': []}).setdefault('greens', []).append(green)

    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.rmtree(out_dir / 'tiles', ignore_errors=True)
    (out_dir / 'tiles').mkdir(parents=True, exist_ok=True)

    entries = []
    total_bytes = 0
    for key in sorted(tiles):
        payload = tiles[key]
        if not payload['buildings'] and not payload['roads'] and not payload.get('greens'):
            continue
        file = f'tiles/{key}.json'
        raw = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        (out_dir / 'tiles' / f'{key}.json').write_bytes(raw)
        total_bytes += len(raw)
        entries.append({
            'id': key,
            'bounds': [round(v, 2) for v in bounds_of(key)],
            'file': file,
            'counts': {'buildings': len(payload['buildings']), 'roads': len(payload['roads']),
                       **({'greens': len(payload.get('greens', []))} if has_greens else {})},
        })

    landmarks = []
    for landmark in [*(data.get('landmarks') or []), *([data['landmark']] if data.get('landmark') else [])]:
        building = next((b for b in data['buildings'] if b['id'] == landmark['id']), None)
        item = dict(landmark)
        if building:
            item['rings'] = building['rings']
        landmarks.append(item)

    # 高架/隧道是整城一份的视觉结构（不属于任何一片），与 water/landmarks 一样透传。
    elevated = data.get('elevated')
    index = {
        'version': 3,
        'scene': scene,
        'tileSize': size,
        'bounds': data['bounds'],
        'origin': data['origin'],
        'spawn': data['spawn'],
        'name': data['name'],
        **({'note': data['note']} if data.get('note') else {}),
        'attribution': data['attribution'],
        **({'landmark': data['landmark']} if data.get('landmark') else {}),
        **({'landmarks': landmarks} if landmarks else {}),
        **({'water': data['water']} if data.get('water') else {}),
        # 跨海大桥是**全局**视觉层（不属于任何一片建筑）：必须进索引，否则瓦片路径看不到桥。
        # 与 `water`/`street` 同一个理由：它们都不按片重复。
        **({'seaBridge': data['seaBridge']} if data.get('seaBridge') else {}),
        # v3.2 口袋房间同样是全局层：门口在世界坐标、房间在局部坐标，不按片重复。
        **({'interiors': data['interiors']} if data.get('interiors') else {}),
        # v3.3 导航清单：瓦片场景没有逐楼清单，导航面板靠这份（约 60B/栋，前 80 栋）。
        # 单 JSON 已有清单就照抄（避免两套质心算法在小数位上打架）；tileOnly 没有就现算。
        'navLandmarks': data.get('navLandmarks') or nav_landmarks(data['buildings']),
        # 出界远景层（赛格/深业上城等）：**全局**纯视觉层，与 water/landmarks 同理进索引。
        # 漏写 = 瓦片路径没有 city-skyline（W-037 实测：瓦片页远景塔整块消失）。
        # 从单 JSON 原样取；没有就空数组（`cityDataFromIndex` 透传后 `mountSkyline` 见空不建 mesh）。
        'skylineLandmarks': data.get('skylineLandmarks') or [],
        'street': data['street'],
        'counts': {'buildings': len(data['buildings']), 'roads': len(data['roads']),
                   **({'greens': len(data['greens'])} if has_greens else {})},
        'tiles': entries,
        **({'elevated': elevated} if elevated else {}),
    }
    index_raw = json.dumps(index, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    (out_dir / 'index.json').write_bytes(index_raw)

    # 按**字节数**排序取 min/median/max：按 id 排序会让 "0_1" 永远当 min，报告就没有意义。
    sizes = sorted(((out_dir / entry['file']).stat().st_size, entry['id']) for entry in entries)
    ordered = [[tile_id, size] for size, tile_id in sizes]
    return {
        'scene': scene,
        'tiles': len(entries),
        'counts': index['counts'],
        'bytes': {'tiles': total_bytes, 'index': len(index_raw), 'total': total_bytes + len(index_raw)},
        'perTile': {'min': ordered[0], 'median': ordered[len(ordered) // 2], 'max': ordered[-1]},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--scene', default='nanshan')
    parser.add_argument('--input', type=Path)
    parser.add_argument('--out', type=Path)
    parser.add_argument('--tile', type=float, default=1000.0)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()

    input_path = args.input or (WORLD / 'assets/city' / f'{args.scene}.json')
    out_dir = args.out or (WORLD / 'assets/city' / args.scene)

    if args.check:
        index = json.loads((out_dir / 'index.json').read_text(encoding='utf-8'))
        buildings = 0
        roads = 0
        for tile in index['tiles']:
            payload = json.loads((out_dir / tile['file']).read_text(encoding='utf-8'))
            buildings += len(payload['buildings'])
            roads += len(payload['roads'])
            assert payload['buildings'] or payload['roads'] or payload.get('greens'), tile['id']
        assert buildings == index['counts']['buildings'], (buildings, index['counts'])
        assert roads == index['counts']['roads'], (roads, index['counts'])
        print(json.dumps({'ok': True, 'tiles': len(index['tiles']), 'buildings': buildings, 'roads': roads}))
        return

    data = json.loads(input_path.read_text(encoding='utf-8'))
    print(json.dumps(build_tiles(data, args.scene, out_dir, args.tile), ensure_ascii=False))


if __name__ == '__main__':
    main()
