"""按 bbox 流式裁剪 GloBFP GeoJSON（不把整块读进内存）。

为什么需要（2026-12-07）：`crop_inputs.py` 用 `shape(feature['geometry']).intersects(crop)`
逐要素建 shapely 对象，对 8×8km 的裁片没问题；但省域场景要处理的是 GloBFP 官方分块
（2264 = 112.5–113.75E / 22.5–23.75N，解压后数百 MB，几十万栋楼），
`json.load` 一次读进内存再逐个建 Polygon 会吃掉数 GB。

做法：一次流式扫描，对每个要素只取外环的**包围盒**做预筛（O(n) 浮点比较），
包围盒相交才做精确的多边形相交判断。GloBFP 的要素都是 Polygon/MultiPolygon，
外环包围盒预筛不会漏（包围盒不相交的图形必然不相交）。

输出与 `crop_inputs.py#crop_geojson` 同格式（FeatureCollection，属性原样保留），
所以 build_city.py 两个来源可以互换。

用法：
    python world/tools/build-city/crop_globfp_stream.py \
        --globfp tmp/province-raw/2265.geojson \
        --prefix dongguan --bbox 113.72 22.98 113.79 23.05 \
        --output world/tools/build-city/source
    # 多城一次扫完
    python world/tools/build-city/crop_globfp_stream.py \
        --globfp tmp/province-raw/2264.geojson --cities tmp/cities.json --output .../source
"""

import argparse
import json
import sys
from pathlib import Path

# shapely 只用来做精确相交；包围盒预筛不依赖它。
try:
    from shapely.geometry import shape, box
    HAVE_SHAPELY = True
except ImportError:  # 只跑包围盒模式时不需要
    HAVE_SHAPELY = False


def ring_bbox(coords):
    """取 Polygon 外环（MultiPolygon 取所有环）的经纬包围盒。"""
    xs, ys = [], []
    stack = [coords]
    while stack:
        item = stack.pop()
        if not item:
            continue
        if isinstance(item[0], (int, float)):
            xs.append(item[0])
            ys.append(item[1])
        else:
            stack.extend(item)
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def bbox_hit(bb, crop):
    if bb is None:
        return False
    return not (bb[2] < crop[0] or bb[0] > crop[2] or bb[3] < crop[1] or bb[1] > crop[3])


def iter_features(path):
    """流式产出 FeatureCollection 里的每个 feature。

    不用 ijson 是为了不引新依赖：GloBFP 的 GeoJSON 是单行/紧凑结构，
    这里用 `json.JSONDecoder.raw_decode` 在文本上逐个 feature 定位。
    为了内存可控，按块读文件并用 raw_decode 从游标推进。
    """
    decoder = json.JSONDecoder()
    with open(path, 'r', encoding='utf-8') as handle:
        head = handle.read(1 << 20)
        # 定位 "features" 数组起点
        marker = '"features"'
        pos = head.find(marker)
        while pos < 0:
            chunk = handle.read(1 << 20)
            if not chunk:
                raise SystemExit(f'{path} 里找不到 features 数组')
            head += chunk
            pos = head.find(marker)
        pos = head.index('[', pos) + 1
        buffer = head
        while True:
            # 跳过空白与逗号
            while pos < len(buffer) and buffer[pos] in ' \t\r\n,':
                pos += 1
            if pos >= len(buffer):
                chunk = handle.read(1 << 20)
                if not chunk:
                    return
                buffer = buffer[pos:] + chunk
                pos = 0
                continue
            if buffer[pos] == ']':
                return
            try:
                feature, end = decoder.raw_decode(buffer, pos)
            except json.JSONDecodeError:
                # 当前缓冲区不完整，补一块再试
                chunk = handle.read(1 << 20)
                if not chunk:
                    return
                buffer = buffer[pos:] + chunk
                pos = 0
                continue
            yield feature
            pos = end


def main(argv=None):
    parser = argparse.ArgumentParser(description='GloBFP GeoJSON 按 bbox 流式裁剪')
    parser.add_argument('--globfp', type=Path, required=True)
    parser.add_argument('--bbox', nargs=4, type=float, metavar=('W', 'S', 'E', 'N'))
    parser.add_argument('--prefix')
    parser.add_argument('--cities', type=Path, help='多城 bbox 表 JSON')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--exact', action='store_true',
                        help='包围盒命中后再做精确多边形相交（需要 shapely）')
    args = parser.parse_args(argv)

    if args.bbox:
        cities = {args.prefix or 'crop': tuple(args.bbox)}
    elif args.cities:
        table = json.loads(args.cities.read_text(encoding='utf-8'))
        cities = {name: tuple(value) for name, value in table.items()}
    else:
        raise SystemExit('需要 --bbox + --prefix，或 --cities')

    if args.exact and not HAVE_SHAPELY:
        raise SystemExit('--exact 需要 shapely')

    crops = {name: box(*bb) if args.exact else bb for name, bb in cities.items()}
    kept = {name: [] for name in cities}
    seen = 0
    for feature in iter_features(args.globfp):
        seen += 1
        geom = feature.get('geometry') or {}
        coords = geom.get('coordinates')
        if not coords:
            continue
        bb = ring_bbox(coords)
        for name, crop in crops.items():
            crop_bb = cities[name]
            if not bbox_hit(bb, crop_bb):
                continue
            if args.exact:
                try:
                    if not shape(geom).intersects(crop):
                        continue
                except Exception:
                    continue
            kept[name].append(feature)

    args.output.mkdir(parents=True, exist_ok=True)
    total = 0
    for name, features in kept.items():
        path = args.output / f'{name}-globfp.geojson'
        payload = {'type': 'FeatureCollection', 'features': features}
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        size = path.stat().st_size
        total += size
        print(f'{name}: {len(features)} 栋 → {path} ({size / 1024 / 1024:.2f} MB)', file=sys.stderr)
    print(f'扫描 {seen} 个要素，合计 {total / 1024 / 1024:.2f} MB', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
