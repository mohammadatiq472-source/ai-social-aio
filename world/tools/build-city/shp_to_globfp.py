"""GloBFP 官方 Shapefile 分块 → 本仓库的 GeoJSON 裁片（按 bbox 过滤，属性口径对齐现有 source/）。

为什么需要（2026-12-07）：`fetch_region.py` 假设手上有 GeoJSON，但 GloBFP 官方分块
（figshare PART I–X）给的是 ESRI Shapefile（.shp + .dbf + .prj）。现有 `source/*-globfp.geojson`
是早期人工转换的，仓库里没有转换器，扩到新城市时无法复现。

属性口径**必须与现有裁片逐字段一致**，否则 build_city.py 的取高逻辑会变：
    {"source": "3D-GloBFP", "grid_id": <int>, "record_index": <int>,
     "height_m": <float>, "height_kind": "model_estimate", "nominal_year": 2020}
现有 source/baoan-globfp.geojson 的属性就是这六个键；`grid_id` 来自文件名前缀，
`record_index` 是要素在分块里的序号，`height_m` 是 dbf 里的高度字段。

高度字段名在不同分块可能不同（GloBFP 用 `height` / `Height` / `h`），
本工具按候选列表探测，找不到就报错退出而不是静默写 0——静默 0 会让全城变成平地，
是那种"看起来跑通了、其实数据全错"的失败。

用法：
    python world/tools/build-city/shp_to_globfp.py \
        --shp tmp/province-raw/2264_xxx.shp \
        --prefix guangzhou --bbox 113.20 23.02 113.35 23.17 \
        --output world/tools/build-city/source
    # 多城一次扫完
    python world/tools/build-city/shp_to_globfp.py --shp <shp> --cities tmp/cities.json --output .../source
"""

import argparse
import json
import sys
from pathlib import Path

import shapefile

HEIGHT_FIELDS = ('height', 'Height', 'HEIGHT', 'height_m', 'h', 'Height_m')
GRID_RE = None


def detect_height_field(fields):
    names = [f[0] for f in fields[1:]]
    for candidate in HEIGHT_FIELDS:
        if candidate in names:
            return candidate
    raise SystemExit(f'dbf 里找不到高度字段；候选 {HEIGHT_FIELDS}，实际字段 {names}')


def grid_id_from(path):
    """从文件名前缀取 grid_id（如 `2264_112.5_..._guangdongCN.shp` → 2264）。"""
    head = path.name.split('_', 1)[0]
    try:
        return int(head)
    except ValueError:
        return None


def bbox_hit(bb, crop):
    return not (bb[2] < crop[0] or bb[0] > crop[2] or bb[3] < crop[1] or bb[1] > crop[3])


def shape_to_geometry(shape):
    """pyshp 的 shape → GeoJSON geometry。

    GloBFP 只有 Polygon(5)/MultiPatch 之类；这里按 parts 分环：
    外环顺时针、内环逆时针的判定交给下游 shapely/自研，本工具只保证环序原样保留。
    """
    points = shape.points
    parts = list(shape.parts) + [len(points)]
    rings = []
    for index in range(len(parts) - 1):
        start, end = parts[index], parts[index + 1]
        ring = [[round(float(x), 8), round(float(y), 8)] for x, y in points[start:end]]
        if len(ring) >= 4:
            rings.append(ring)
    if not rings:
        return None
    if len(rings) == 1:
        return {'type': 'Polygon', 'coordinates': rings}
    return {'type': 'MultiPolygon', 'coordinates': [[ring] for ring in rings]}


def main(argv=None):
    parser = argparse.ArgumentParser(description='GloBFP Shapefile → 裁片 GeoJSON')
    parser.add_argument('--shp', type=Path, required=True)
    parser.add_argument('--bbox', nargs=4, type=float, metavar=('W', 'S', 'E', 'N'))
    parser.add_argument('--prefix')
    parser.add_argument('--cities', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--limit', type=int, default=0, help='调试用：最多输出多少栋（0=不限）')
    args = parser.parse_args(argv)

    if args.bbox:
        if not args.prefix:
            raise SystemExit('--bbox 需要 --prefix')
        cities = {args.prefix: tuple(args.bbox)}
    elif args.cities:
        table = json.loads(args.cities.read_text(encoding='utf-8'))
        cities = {name: tuple(value) for name, value in table.items()}
    else:
        raise SystemExit('需要 --bbox + --prefix，或 --cities')

    grid_id = grid_id_from(args.shp)
    reader = shapefile.Reader(str(args.shp))
    height_field = detect_height_field(reader.fields)
    height_index = [f[0] for f in reader.fields[1:]].index(height_field)

    kept = {name: [] for name in cities}
    seen = 0
    for record_index, shape_record in enumerate(reader.iterShapeRecords()):
        seen += 1
        shape = shape_record.shape
        if not shape.points:
            continue
        bb = (shape.bbox[0], shape.bbox[1], shape.bbox[2], shape.bbox[3])
        targets = [name for name, crop in cities.items() if bbox_hit(bb, crop)]
        if not targets:
            continue
        geometry = shape_to_geometry(shape)
        if geometry is None:
            continue
        raw_height = shape_record.record[height_index]
        try:
            height = float(raw_height)
        except (TypeError, ValueError):
            continue
        if not (height > 0):
            continue
        feature = {
            'type': 'Feature',
            'id': f'grid{grid_id}/{record_index}',
            'geometry': geometry,
            'properties': {
                'source': '3D-GloBFP',
                'grid_id': grid_id,
                'record_index': record_index,
                'height_m': height,
                'height_kind': 'model_estimate',
                'nominal_year': 2020,
            },
        }
        for name in targets:
            kept[name].append(feature)
            if args.limit and len(kept[name]) >= args.limit:
                pass

    args.output.mkdir(parents=True, exist_ok=True)
    total = 0
    for name, features in kept.items():
        path = args.output / f'{name}-globfp.geojson'
        payload = {'type': 'FeatureCollection', 'features': features}
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        size = path.stat().st_size
        total += size
        print(f'{name}: {len(features)} 栋 → {path} ({size / 1048576.0:.2f} MB)', file=sys.stderr)
    print(f'扫描 {seen} 个要素（grid {grid_id}，高度字段 {height_field}），合计 {total / 1048576.0:.2f} MB',
          file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
