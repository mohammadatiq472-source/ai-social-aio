"""世界数据总账：每个场景的栋数/路数/瓦片/字节，以及合并世界的规模。

为什么要有这个脚本（可复跑）：合并世界跨 13+ 个场景、47 万栋，
"到底合进来多少"必须能一条命令读出来，而不是翻各个子代理的报告拼数字。
"""
import json
import math
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / 'world' / 'assets' / 'city'

SEMI_MAJOR = 6378137.0
E2 = 0.00669437999014
WORLD_ORIGIN = (114.054, 22.540)


def frame(origin):
    latitude = math.radians(origin[1])
    ellipsoid = 1 - E2 * math.sin(latitude) ** 2
    scale_x = SEMI_MAJOR / math.sqrt(ellipsoid) * math.cos(latitude) * math.pi / 180
    scale_z = SEMI_MAJOR * (1 - E2) / ellipsoid ** 1.5 * math.pi / 180

    def to_local(lon, lat):
        return (lon - origin[0]) * scale_x, -(lat - origin[1]) * scale_z

    return to_local


def scene_stats(path):
    data = json.loads(path.read_text(encoding='utf-8'))
    tiles = data.get('tiles') or []
    total_bytes = 0
    largest = 0
    missing = 0
    for tile in tiles:
        tile_path = path.parent / tile['file']
        if not tile_path.exists():
            missing += 1
            continue
        size = tile_path.stat().st_size
        total_bytes += size
        largest = max(largest, size)
    index_bytes = path.stat().st_size
    counts = data.get('counts') or {}
    return {
        'tiles': len(tiles),
        'buildings': counts.get('buildings', 0),
        'roads': counts.get('roads', 0),
        'index_bytes': index_bytes,
        'tile_bytes': total_bytes,
        'largest': largest,
        'missing': missing,
        'bounds': data.get('bounds'),
        'origin': data.get('origin'),
    }


def main():
    rows = []
    for index_path in sorted(ASSETS.glob('*/index.json')):
        name = index_path.parent.name
        if name == 'world':
            continue
        rows.append((name, scene_stats(index_path)))

    print('{:<18} {:>6} {:>10} {:>8} {:>10} {:>10} {:>9} {:>6}'.format(
        '场景', '瓦片', '建筑', '道路', 'index KB', '瓦片 MB', '最大片KB', '缺失'))
    print('-' * 84)
    total_buildings = total_roads = total_tiles = 0
    for name, stat in sorted(rows, key=lambda item: -item[1]['buildings']):
        total_buildings += stat['buildings']
        total_roads += stat['roads']
        total_tiles += stat['tiles']
        print('{:<18} {:>6} {:>10,} {:>8,} {:>10.1f} {:>10.1f} {:>9.1f} {:>6}'.format(
            name, stat['tiles'], stat['buildings'], stat['roads'],
            stat['index_bytes'] / 1024, stat['tile_bytes'] / 1024 / 1024,
            stat['largest'] / 1024, stat['missing']))
    print('-' * 84)
    print('{:<18} {:>6} {:>10,} {:>8,}'.format('合计（不含 world）', total_tiles, total_buildings, total_roads))

    world_path = ASSETS / 'world' / 'index.json'
    if world_path.exists():
        world = scene_stats(world_path)
        bounds = world['bounds']
        print()
        print('合并世界:')
        print('  瓦片 {} · 建筑 {:,} · 道路 {:,}'.format(
            world['tiles'], world['buildings'], world['roads']))
        print('  外框 {:.0f} x {:.0f} km（{:.0f} km²）'.format(
            (bounds[2] - bounds[0]) / 1000, (bounds[3] - bounds[1]) / 1000,
            (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) / 1e6))
        print('  index {:.1f} KB · 最大片 {:.1f} KB · 缺失 {}'.format(
            world['index_bytes'] / 1024, world['largest'] / 1024, world['missing']))

        # 覆盖率：各场景包围盒之和 / 世界外框
        covered = 0.0
        for name, stat in rows:
            b = stat['bounds']
            if not b:
                continue
            covered += (b[2] - b[0]) * (b[3] - b[1])
        world_area = (bounds[2] - bounds[0]) * (bounds[3] - bounds[1])
        print('  场景包围盒合计 {:.0f} km² / 外框 {:.0f} km² = 覆盖 {:.1f}%'.format(
            covered / 1e6, world_area / 1e6, covered / world_area * 100))
        print('  （其余是尚未采样的真实地理空隙，本工具不伪造填充）')


if __name__ == '__main__':
    main()
