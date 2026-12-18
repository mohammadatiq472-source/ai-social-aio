"""把整场景的 facilities.json 切进各瓦片 JSON 的 `facilities` 字段。

## 为什么必须切进瓦片，而不是单独一个文件

瓦片是流式加载的单位（`TileStreamer`）。如果设施放单独文件：
- 进一片要发**两个**请求（瓦片 + 设施），首屏延迟翻倍
- 卸载一片时容易漏掉设施文件，内存里留下孤儿
- 瓦片还没加载时，设施已经在了 → 玩家看见"悬空的路"

## 切分规则

- **步道**：按点落在哪个瓦片归属。跨片的步道会被切成多段，
  但每段**多带一个邻接点**（`overlap` 参数），保证段与段在片边界处接上
  （不多带就会出现 1 个网格间距的缺口，在山脊上能看出来）。
- **设施点**：按坐标归片，只在所属片出现（点没有"跨片"概念）。

## 为什么不做"整条路进每一片"

那样一条 4km 的路会在 4–5 片里各画一遍完整几何，
重叠区域 z-fighting，而且三角数翻几倍。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path('world/assets/city')
SCENES = ['luofushan', 'baiyunshan', 'qiniangshan', 'danxiashan', 'xiqueshan',
          'fenghuangshan', 'wutongshan']

POINT_BUCKETS = ('peaks', 'viewpoints', 'shelters', 'guideposts', 'towers', 'attractions')


def tile_of(tiles: list[dict], x: float, z: float) -> dict | None:
    """点落在哪个瓦片（用 tile.bounds，右开区间避免边界点进两片）。"""
    for tile in tiles:
        x0, z0, x1, z1 = tile['bounds']
        if x0 <= x < x1 and z0 <= z < z1:
            return tile
    # 边界点（正好在最后一列/行）：归到最后一个包含它的片
    for tile in tiles:
        x0, z0, x1, z1 = tile['bounds']
        if x0 <= x <= x1 and z0 <= z <= z1:
            return tile
    return None


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    for scene in SCENES:
        if only and scene != only:
            continue
        index_path = ROOT / scene / 'index.json'
        facilities_path = ROOT / scene / 'facilities.json'
        if not index_path.exists() or not facilities_path.exists():
            print('%-14s 跳过（缺 index 或 facilities）' % scene)
            continue
        index = json.loads(index_path.read_text(encoding='utf-8'))
        facilities = json.loads(facilities_path.read_text(encoding='utf-8'))
        tiles = index['tiles']

        # 每片一个累加器
        per_tile: dict[str, dict] = {
            tile['id']: {'trails': [], **{bucket: [] for bucket in POINT_BUCKETS}}
            for tile in tiles
        }

        # 设施点：按坐标归片
        for bucket in POINT_BUCKETS:
            for item in facilities.get(bucket, []):
                tile = tile_of(tiles, item['x'], item['z'])
                if tile is None:
                    continue
                per_tile[tile['id']][bucket].append(item)

        # 步道：按点切片
        split_count = 0
        for trail in facilities['trails']:
            points = trail['points']
            if len(points) < 2:
                continue
            # 把连续落在同一片的点聚成段
            segments: list[tuple[str, list[list[float]]]] = []
            current_tile = None
            current: list[list[float]] = []
            for point in points:
                tile = tile_of(tiles, point[0], point[2])
                if tile is None:
                    # 点在地形网格内但不在任何瓦片框内：结束当前段
                    if len(current) >= 2:
                        segments.append((current_tile, current))
                    current_tile, current = None, []
                    continue
                if tile['id'] != current_tile:
                    if len(current) >= 2:
                        segments.append((current_tile, current))
                    # 新段从上一段的**最后一个点**开始，保证接缝连续
                    current = [current[-1]] if current else []
                    current_tile = tile['id']
                current.append(point)
            if len(current) >= 2:
                segments.append((current_tile, current))

            if len(segments) > 1:
                split_count += 1
            for segment_index, (tile_id, segment_points) in enumerate(segments):
                if tile_id is None or len(segment_points) < 2:
                    continue
                entry = dict(trail)
                entry['id'] = '%s#%d' % (trail['id'], segment_index)
                entry['points'] = segment_points
                # 段的长度/爬升按它自己的点重算（原来的值属于整条）
                length = 0.0
                for i in range(len(segment_points) - 1):
                    a, b = segment_points[i], segment_points[i + 1]
                    length += ((b[0] - a[0]) ** 2 + (b[2] - a[2]) ** 2) ** 0.5
                entry['lengthM'] = round(length, 1)
                entry['climbM'] = round(abs(segment_points[-1][1] - segment_points[0][1]), 1)
                per_tile[tile_id]['trails'].append(entry)

        # 写回瓦片
        written = 0
        total_trail_entries = 0
        total_points = 0
        for tile in tiles:
            payload_path = ROOT / scene / tile['file']
            payload = json.loads(payload_path.read_text(encoding='utf-8'))
            bucket = per_tile[tile['id']]
            has_any = bucket['trails'] or any(bucket[b] for b in POINT_BUCKETS)
            if not has_any:
                # 干净地移除（避免上一轮留下的旧数据）
                payload.pop('facilities', None)
                payload_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
                continue
            payload['facilities'] = {
                'scene': scene,
                'trails': bucket['trails'],
                **{b: bucket[b] for b in POINT_BUCKETS if bucket[b]},
            }
            payload_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            written += 1
            total_trail_entries += len(bucket['trails'])
            total_points += sum(len(t['points']) for t in bucket['trails'])

        # 单独文件保留（人工排查用），但运行时不再读它
        print('%-14s %2d/%2d 片有设施  步道条目 %4d（原 %3d 条，跨片拆开 %d 条）  点数 %6d' % (
            scene, written, len(tiles), total_trail_entries,
            len(facilities['trails']), split_count, total_points))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
