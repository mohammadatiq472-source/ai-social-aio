"""生成「21 栋地标」清单（assets/city/<scene>/landmarks.json）：名称 + 高度 + 楼心 + 参考图。

为什么单独一份（不改 `build_city.py` 的产物）：
- 用户实测第 5 条是"21 栋按照片建形的地标无法在场景里核对"。核验清单在 overrides 里
  （人工/照片分析），但运行时 `CityData` 只有 `buildings[]`：一栋地标在 GloBFP 里常被
  切成好几个碎片（福田 21 栋**带 facade 的碎片**只对应 12 个名字），按 facade 计数当
  "21 栋"会直接错。清单必须由"overrides 条目"来定义，而不是由碎片的数量来反推。
- 生成器产物（单 JSON / 瓦片 / index）的字节合同已被 `test_city.py` 固定，往里面加
  字段会打破"重跑等于仓库字节"的断言。所以这份清单是**场景附属 JSON**，对标
  `hud_assets.py` 的 `hud.json`，只被前端读取。

数据来源（全部只读）：
1. `overrides/*.json` —— 21 条核验条目（landmarks.json 16 + nanshan.json 5），
   合并语义与 `build_city.py#load_overrides` 完全一致（直接复用那个函数）。
2. `assets/city/<scene>.json` —— 楼心从 `buildings[]#rings` 的平面包围盒取；楼 id 优先用
   `provenance.identity.overrides.matched`（生成器自己记录的匹配结果，最可靠），
   其次 `osmWayId`，再按名字（含 `深圳湾1号·T7` 这种前缀碎片）兜底。
3. `assets/city/ident/reference-links.json` —— 参考图 `bestImage`。`assets/city/reference/`
   是 **gitignore** 的，换机器/CI 上图片不存在：前端必须 onerror 隐藏，不能 404 报错。
4. 样区外的条目（赛格/深业上城/前海世茂/大疆天空之城）：先找 `skylineLandmarks`（远景层
   真实落位），没有就按 override 的经纬度投影；`reach=air`（只飞过去看，不走地面）。

`nanshan-wide` 与 `nanshan` 是同一片区（wide 只是外框更大），只生成 futian/nanshan 两份，
运行时 wide 场景读 nanshan 的清单。

用法（仓库根目录）：
    python world/tools/build-city/landmark_assets.py
    python world/tools/build-city/landmark_assets.py --scene futian
    python world/tools/build-city/landmark_assets.py --check   # 只核对是否与磁盘一致
"""

import argparse
import json
import re
import sys
from pathlib import Path

from build_city import HEIGHT_SOURCES, SCENES, WORLD, frame, load_overrides

# 生成清单的场景（文件落在 assets/city/<scene>/landmarks.json）。
LANDMARK_SCENES = ('futian', 'nanshan')

# 地标视图要显示的"全城合计"：overrides 两个文件的人工核验条目数之和。
# 运行时用它显示「共 21 栋，本场景 N 栋」；由本脚本算出来，不写死。
REFERENCE_LINKS = WORLD / 'assets/city/ident/reference-links.json'


def _normalize(text):
    """名字归一：去掉空白与常见分隔符（与 build_city 的口径一致）。"""
    return re.sub(r'[\s·・\-—_()（）\[\]【】「」]', '', text or '')


def load_reference_images():
    """`referenceName` 归一 → bestImage。跨场景共用（南山的清单里也有福田的图）。"""
    if not REFERENCE_LINKS.exists():
        return {}
    payload = json.loads(REFERENCE_LINKS.read_text(encoding='utf-8'))
    images = {}
    for bucket in (payload.get('links') or {}).values():
        if not isinstance(bucket, dict):
            continue
        for value in bucket.values():
            if not isinstance(value, dict) or not value.get('bestImage'):
                continue
            key = _normalize(value.get('referenceName'))
            images.setdefault(key, value['bestImage'])
    return images


def _ring_center(rings):
    """平面包围盒中心（局部米制）：不用质心，凹形/内院轮廓下包围盒中心更稳。"""
    xs, zs = [], []
    for ring in rings or []:
        for point in ring:
            xs.append(point[0])
            zs.append(point[1])
    if not xs:
        return None
    return [round((min(xs) + max(xs)) / 2, 2), round((min(zs) + max(zs)) / 2, 2)]


def _pick_anchor(entry, data, matched, to_local):
    """一条 override → (中心 [x,z], 楼 id, 场景内楼高, 匹配方式, reach)。"""
    buildings = data['buildings']
    by_id = {building['id']: building for building in buildings}

    # 1. 生成器记录的匹配结果（最权威；卓越世纪中心有 4 座塔，取最高那座）
    anchor = None
    for building_id in matched.get(entry['name']) or []:
        building = by_id.get(building_id)
        if building and (anchor is None or building['height'] > anchor['height']):
            anchor = building
    if anchor is not None:
        return _ring_center(anchor['rings']), anchor['id'], anchor['height'], 'provenance', 'ground'

    # 2. osmWayId：overrides 自带的地标锚
    way = entry.get('osmWayId')
    if isinstance(way, str) and way in by_id:
        building = by_id[way]
        return _ring_center(building['rings']), building['id'], building['height'], 'osmWayId', 'ground'

    # 3. 名字：整体相等 → 去分隔符相等 → 场景楼名以核验名为前缀（深圳湾1号·T7 …）
    target = _normalize(entry['name'])
    exact = [b for b in buildings if b.get('name') == entry['name']]
    if not exact:
        exact = [b for b in buildings if _normalize(b.get('name')) == target]
    if not exact:
        exact = [b for b in buildings if _normalize(b.get('name')).startswith(target)]
    if exact:
        building = max(exact, key=lambda b: b['height'])
        return _ring_center(building['rings']), building['id'], building['height'], 'name', 'ground'

    # 4. 远景层（样区外的纯视觉地标，真实落位）：深业上城主塔/副塔取最高一座
    skyline = [s for s in (data.get('skylineLandmarks') or [])
               if _normalize(s['name']).startswith(target)]
    if skyline:
        item = max(skyline, key=lambda s: s['height'])
        return [round(item['center'][0], 2), round(item['center'][1], 2)], None, item['height'], 'skyline', 'air'

    # 5. 经纬度投影（样区外、场景里根本没有几何的条目：只给坐标，飞行可达）
    location = entry.get('location') or {}
    if 'lon' in location and 'lat' in location:
        x, z = to_local(location['lon'], location['lat'])
        return [round(x, 2), round(z, 2)], None, None, 'location', 'air'

    raise ValueError(f"地标 {entry['name']!r} 在场景里既没有楼、也没有远景层与经纬度")


def build_scene(scene, images=None):
    """一个场景的清单（不含 total；total 由 build_all 统一算）。"""
    config = SCENES[scene]
    data = json.loads((WORLD / 'assets/city' / config['output']).read_text(encoding='utf-8'))
    identity = (data.get('provenance') or {}).get('identity') or {}
    matched = {}
    for item in (identity.get('overrides') or {}).get('matched') or []:
        matched.setdefault(item['override'], []).append(item['buildingId'])
    to_local = frame(config['origin'])
    images = images if images is not None else load_reference_images()

    entries, _ = load_overrides(scene)
    landmarks = []
    for entry in entries:
        center, building_id, built_height, how, reach = _pick_anchor(entry, data, matched, to_local)
        height = entry.get('height')
        if not isinstance(height, (int, float)) or not (0.5 <= height <= 1000):
            height = built_height
        if not isinstance(height, (int, float)):
            raise ValueError(f"地标 {entry['name']!r} 没有可用高度")
        source = entry.get('heightSource')
        item = {
            'id': building_id or f"{how}:{entry['name']}",
            'name': entry['name'],
            'nameEn': entry.get('nameEn') or None,
            'height': round(float(height), 2),
            'heightSource': source if source in HEIGHT_SOURCES else 'override',
            'kind': entry.get('kind') or 'other',
            'center': center,
            'reach': reach,
            'outside': bool((entry.get('location') or {}).get('outsideScene')),
            'approx': reach == 'air',
            'matchedBy': how,
            # 场景里那栋楼的实际高度（override 为保护 landmark profile 时可能没改到楼高，
            # 例如市民中心 74.34m vs 核验 84.7m）：前端在两者不一致时并排显示，避免"数据打架"。
            'builtHeight': round(float(built_height), 2) if isinstance(built_height, (int, float)) else None,
        }
        image = images.get(_normalize(entry['name']))
        if image is None:
            image = images.get(_normalize((entry.get('match') or {}).get('name')))
        if image:
            item['reference'] = {'name': entry['name'], 'image': image}
        landmarks.append({key: value for key, value in item.items() if value is not None})

    landmarks.sort(key=lambda item: (-item['height'], item['name']))
    return {
        'version': 1,
        'scene': scene,
        'source': 'overrides（人工/照片核验）→ 场景单 JSON 的楼心',
        'count': len(landmarks),
        'landmarks': landmarks,
    }


def build_all(scenes=LANDMARK_SCENES):
    images = load_reference_images()
    payloads = {scene: build_scene(scene, images) for scene in scenes}
    total = sum(payload['count'] for payload in payloads.values())
    for payload in payloads.values():
        payload['total'] = total
    return payloads


def output_path(scene):
    return WORLD / 'assets/city' / scene / 'landmarks.json'


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成 21 栋地标的场景清单')
    parser.add_argument('--scene', action='append', choices=sorted(LANDMARK_SCENES),
                        help='只写某个场景（缺省全部）')
    parser.add_argument('--check', action='store_true', help='不写盘，只核对与磁盘字节是否一致')
    args = parser.parse_args(argv)

    payloads = build_all()
    selected = args.scene or list(LANDMARK_SCENES)
    total = payloads[selected[0]]['total']
    report = {'total': total, 'scenes': {}}
    stale = []
    for scene in selected:
        payload = payloads[scene]
        text = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
        path = output_path(scene)
        if args.check:
            current = path.read_text(encoding='utf-8') if path.exists() else None
            if current != text:
                stale.append(scene)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')
        report['scenes'][scene] = {
            'file': str(path.relative_to(WORLD.parent)),
            'count': payload['count'],
            'bytes': len(text.encode('utf-8')),
            'byteIdentical': True if not args.check else scene not in stale,
            'names': [item['name'] for item in payload['landmarks']],
        }
    if args.check and stale:
        print(json.dumps({**report, 'stale': stale}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())