"""地形 JSON → 世界可加载的 v3 瓦片（参数化，替代写死梧桐山的旧脚本）。

复用现有 v3 瓦片契约：`TileStreamer` 已经解决了流式加载、LOD、卸载、预算。
地形只要伪装成"一片有 terrain 字段的瓦片"，就能免费拿到这些能力。

## 瓦片不能重叠（梧桐山踩过，这里从根上修掉）

梧桐山那版让相邻片**共享边界顶点行**，同时网格间距是 64m：
`col1 - col0 = round(1000/64) = 16` → 每片实际宽 `16 × 64 = 1024m`，
但步进是 1000m → 相邻片在空间上重叠 24m，产生 16 对重叠瓦片。
后果：渲染 z-fighting、两片 trimesh 碰撞打架、玩家穿下去。
上一轮的"修法"是把顶点区间改成右开 `[col0, col1)`，代价是片间留 64m 缝隙。

**根因是 gridM 不能整除 TILE_SIZE，不是"共享顶点"。** 本版把 gridM 定为
62.5m（= 1000/16），于是：

- 每片 17×17 顶点 = 16 格 = **正好 1000m**，与 `tileSize` 完全一致
- 相邻片共享边界顶点行，但**空间上严格不重叠**（A 是 [0,1000]，B 是 [1000,2000]）
- 因此既没有 z-fighting / 碰撞打架，也**没有缝隙**（共享顶点 → 网格连续）

即"边界顶点共享、三角形不共享"，正是梧桐山那节笔记里说的精细化方向。

## 坐标

世界原点 = 福田（`world/assets/city/wutongshan/index.json` 的 `origin`）。
地形的高度和 xy 已经是世界坐标，所以瓦片**不带 offset**——
带 offset 会把山搬到海里（`buildTerrain` 的注释记着这个坑）。
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from mountains import (MOUNTAINS, ORIGIN_LAT, ORIGIN_LON, TILE_SIZE)  # noqa: E402

SRC_DIR = Path('tmp/terrain')
OUT_ROOT = Path('world/assets/city')
METRES_PER_DEG_LAT = 110574.0


def metres_per_deg_lon(lat: float) -> float:
    return 111320.0 * math.cos(math.radians(lat))


def tile_one(key: str) -> dict:
    spec = MOUNTAINS[key]
    src = SRC_DIR / ('%s-terrain.json' % key)
    data = json.loads(src.read_text(encoding='utf-8'))
    steps: int = data['steps']
    grid: float = data['gridM']
    heights: list[float] = data['heights']
    center_lon, center_lat = data['center']
    span: float = data['spanM']

    # 场景中心 → 世界坐标。z 向南为正（与 tiles.ts 一致）。
    m_lon = metres_per_deg_lon(ORIGIN_LAT)
    center_x = (center_lon - ORIGIN_LON) * m_lon
    center_z = -(center_lat - ORIGIN_LAT) * METRES_PER_DEG_LAT
    origin_x = center_x - span / 2.0
    origin_z = center_z - span / 2.0

    # 每片多少格。必须整除，否则片与片之间会重叠或留缝（见模块 docstring）。
    cells = int(round(TILE_SIZE / grid))
    if abs(cells * grid - TILE_SIZE) > 1e-6:
        raise SystemExit('gridM=%.4f 不能整除 tileSize=%.0f，会重叠/留缝' % (grid, TILE_SIZE))
    tiles_per_side = int(round(span / TILE_SIZE))
    expected = tiles_per_side * cells + 1
    if steps != expected:
        raise SystemExit('steps=%d 与 span/grid 推导的 %d 不一致' % (steps, expected))

    out_dir = OUT_ROOT / key
    tiles_dir = out_dir / 'tiles'
    tiles_dir.mkdir(parents=True, exist_ok=True)
    # 清掉旧片，避免改了网格尺寸后残留孤儿文件被 index 之外的路径加载。
    #
    # **但设施数据要保住**（2026-12-08 踩过）：重跑这个脚本会把瓦片整个重写，
    # 而 `facilities` 是 `tile_facilities.py` 后加的字段——重跑后它静默消失，
    # 表现为"景区设施全没了"，但 `tsc` 和所有校验都通过（瓦片依然合法，只是少了一层）。
    # 这里先把已存在的 facilities 存下来，重写完再贴回去。
    preserved: dict[str, dict] = {}
    for stale in tiles_dir.glob('*.json'):
        try:
            old = json.loads(stale.read_text(encoding='utf-8'))
        except (json.JSONDecodeError, OSError):
            continue
        if isinstance(old, dict) and old.get('facilities'):
            preserved[stale.stem] = old['facilities']
        stale.unlink()
    if preserved:
        print('  保留 %d 片的既有 facilities（重写完会贴回）' % len(preserved))

    tiles: list[dict] = []
    for ix in range(tiles_per_side):
        for iz in range(tiles_per_side):
            col0 = ix * cells
            row0 = iz * cells
            # 17 x 17 顶点 = 16 格 = 1000m。含两端边界顶点（与邻片共享，空间不重叠）。
            sub_steps = cells + 1
            sub_heights: list[float] = []
            for r in range(row0, row0 + sub_steps):
                base = r * steps
                sub_heights.extend(heights[base + col0: base + col0 + sub_steps])

            tile_origin_x = origin_x + col0 * grid
            tile_origin_z = origin_z + row0 * grid
            tile_id = '%d_%d' % (ix, iz)
            payload = {
                'buildings': [],
                'roads': [],
                'terrain': {
                    'steps': sub_steps,
                    'gridM': grid,
                    'originX': round(tile_origin_x, 3),
                    'originZ': round(tile_origin_z, 3),
                    'heights': sub_heights,
                },
            }
            # 贴回既有设施（见上方 `preserved` 的注释：重跑不该静默丢设施）
            if tile_id in preserved:
                payload['facilities'] = preserved[tile_id]
            (tiles_dir / ('%s.json' % tile_id)).write_text(
                json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            tiles.append({
                'id': tile_id,
                'file': 'tiles/%s.json' % tile_id,
                # bounds 与几何范围**逐米一致**（都是 1000m）。
                # 梧桐山那版写 1024m 是几何比 bounds 大，正是重叠的来源。
                'bounds': [
                    round(tile_origin_x, 3), round(tile_origin_z, 3),
                    round(tile_origin_x + cells * grid, 3),
                    round(tile_origin_z + cells * grid, 3),
                ],
                'counts': {'buildings': 0, 'roads': 0},
            })

    # 出生点：build 阶段挑好的缓坡格（外环、邻域高差最小）
    spawn_row, spawn_col = data['spawnCell']
    spawn_x = origin_x + spawn_col * grid
    spawn_z = origin_z + spawn_row * grid
    spawn_y = heights[spawn_row * steps + spawn_col]

    index = {
        'version': 3,
        'scene': key,
        'name': spec['cn'],
        'tileSize': int(TILE_SIZE),
        'bounds': [round(origin_x, 3), round(origin_z, 3),
                   round(origin_x + span, 3), round(origin_z + span, 3)],
        'origin': [ORIGIN_LON, ORIGIN_LAT],
        'spawn': [round(spawn_x, 3), round(spawn_y, 1), round(spawn_z, 3)],
        'attribution': [
            {'label': 'Elevation: Mapzen / Amazon Terrain Tiles (SRTM 30m)',
             'url': 'https://registry.opendata.aws/terrain-tiles/'},
        ],
        'note': data['note'],
        # 高程范围（渲染端色带归一化用）：
        # 相邻片各自按本片最高点归一化会让同一海拔算出不同颜色，
        # 山腰出现色带接缝。写进索引让渲染端一次拿到整场景基准。
        'elevation': {
            'min': round(min(heights), 1),
            'max': round(max(heights), 1),
        },
        'counts': {'buildings': 0, 'roads': 0},
        'tiles': tiles,
    }
    index_path = out_dir / 'index.json'
    index_path.write_text(json.dumps(index, ensure_ascii=False), encoding='utf-8')

    total = sum((tiles_dir / ('%s.json' % t['id'])).stat().st_size for t in tiles)
    return {
        'key': key, 'name': spec['cn'], 'tiles': len(tiles),
        'indexBytes': index_path.stat().st_size, 'tileBytes': total,
        'bounds': index['bounds'], 'spawn': index['spawn'],
        'demMax': data['elevation']['max'], 'official': spec['official_m'],
        'tileSpanM': cells * grid,
    }


def main() -> int:
    only = sys.argv[1] if len(sys.argv) > 1 else None
    results = []
    for key in MOUNTAINS:
        if only and key != only:
            continue
        info = tile_one(key)
        results.append(info)
        print('%-14s %2d 片  片宽 %.0fm  index %.1f KB + tiles %.1f KB  出生 (%.0f, %.0f, %.0f)' % (
            info['key'], info['tiles'], info['tileSpanM'],
            info['indexBytes'] / 1024, info['tileBytes'] / 1024, *info['spawn']), flush=True)
    if results:
        out = Path('tmp/terrain-tiles-summary.json')
        out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
        print()
        print('汇总:', out)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
