# -*- coding: utf-8 -*-
"""取 szbay 场景的 OSM 输入：深圳湾大桥几何 + 这一带的岸线/水面。

为什么单独取：`nanshan-wide-osm.json` 的裁片只到 z=4430，桥的 3/4 在框外。
这里按 szbay 的 bbox 重新取一份（含 coastline / natural=water / 桥的 way）。

用法（仓库根目录）：
    python world/tools/build-city/fetch_szbay.py
"""
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = HERE / 'source'

# szbay 的 bbox（与 build_city.py 的 SCENES['szbay'] 一致，含 300m 余量）
BBOX = (22.446026, 113.935388, 22.500275, 113.981127)  # south, west, north, east

QUERY = f'''
[out:json][timeout:180];
(
  way["name"~"深圳灣公路大橋|Shenzhen Bay Bridge"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
  way["natural"="coastline"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
  way["natural"="water"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
  way["natural"="wetland"]({BBOX[0]},{BBOX[1]},{BBOX[2]},{BBOX[3]});
);
out tags geom;
'''

HEADERS = {'User-Agent': 'aio-world-szbay/1.0 (bridge scene data)', 'Accept': 'application/json'}
HOSTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
]


def main():
    SOURCE.mkdir(parents=True, exist_ok=True)
    out = SOURCE / 'szbay-osm.json'
    for host in HOSTS:
        url = host + '?data=' + urllib.parse.quote(QUERY)
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=200) as resp:
                data = json.loads(resp.read())
        except Exception as exc:
            print(f'FAIL {host}: {type(exc).__name__} {exc}')
            continue
        elements = data.get('elements') or []
        kinds = {}
        for element in elements:
            tags = element.get('tags') or {}
            if 'Bridge' in tags.get('name', '') or '大橋' in tags.get('name', ''):
                key = 'bridge'
            elif tags.get('natural') == 'coastline':
                key = 'coastline'
            elif tags.get('natural') == 'water':
                key = 'water'
            elif tags.get('natural') == 'wetland':
                key = 'wetland'
            else:
                key = 'other'
            kinds[key] = kinds.get(key, 0) + 1
        print(f'OK {host}: {len(elements)} elements, {kinds}')
        if kinds.get('bridge', 0) < 2:
            print('  桥的 way 太少，换下一个镜像')
            continue
        out.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        print(f'wrote {out} ({out.stat().st_size} bytes)')
        return 0
    return 1


if __name__ == '__main__':
    sys.exit(main())
