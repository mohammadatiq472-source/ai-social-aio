"""生成城市 HUD 数据（assets/city/<scene>/hud.json）：小地图用的简化路网/水面 + 互动点。

为什么单独一份：瓦片模式下运行时没有整城路网（roads 在各瓦片里），小地图却要一张
全区的"轮廓图"。这里从 build_city 的单 JSON 抽出路中线（简化到 2m、坐标取整到 0.1m），
体积是单 JSON 的一小部分，开局一次性读。

互动点坐标来自 OSM（经纬度在下面的表里写明出处），按场景 origin 转到区域米制。
用法：python world/tools/build-city/hud_assets.py --scene baoan-pilot
"""

import argparse
import json
import math

from shapely.geometry import LineString, Point

from build_city import SCENES, WORLD, frame

HUD_SCENES = {
    'baoan-pilot': {
        'region': {'zh': '宝安中心区', 'en': "Bao'an CBD"},
        'pois': [
            {'id': 'bay-light', 'kind': 'ride', 'name': '湾区之光摩天轮',
             'lonlat': (113.8830265, 22.5440539), 'source': 'OSM node/7851738804', 'radius': 45,
             'street': '新安',
             'description': '欢乐港湾海边的摩天轮，入夜亮灯，是宝安中心区滨海最好认的地标。',
             'actions': [{'key': 'F', 'label': '查看地点卡', 'action': 'card'},
                         {'key': 'R', 'label': '上轮俯瞰（制作中）', 'action': 'ride'}]},
            {'id': 'happy-harbour', 'kind': 'landmark-info', 'name': '欢乐港湾',
             'lonlat': (113.87861, 22.54632), 'source': 'OSM way/771513760 中心点', 'radius': 80,
             'street': '新安',
             'description': '宝安中心区西侧的滨海片区，沿岸是步道、草坡和水岸广场。',
             'actions': [{'key': 'F', 'label': '查看地点卡', 'action': 'card'}]},
            {'id': 'sunset-point', 'kind': 'viewpoint', 'name': '海岸日落观景点',
             # 取西侧岸线上离提示点最近的 OSM coastline 顶点（见 coast_point）。
             'coastHint': (113.8745, 22.5500), 'source': 'OSM coastline way/630851935 顶点', 'radius': 35,
             'street': '新安',
             'description': '面朝西边的海，黄昏时太阳落在海面上。',
             'actions': [{'key': 'F', 'label': '查看地点卡', 'action': 'card'}]},
            {'id': 'task-board', 'kind': 'checkin', 'name': '宝安通委托板',
             'atSpawn': (6.0, 4.0), 'source': '出生点旁（玩法入口，不对应实物）', 'radius': 12,
             'description': '小任务入口：送外卖、找人、按提示找地方。任务系统还在做，先在这里打卡。',
             'actions': [{'key': 'F', 'label': '查看委托', 'action': 'card'}]},
        ],
    },
}


def coast_point(osm, hint, to_local):
    hx, hz = to_local(*hint)
    best = None
    for item in osm['elements']:
        if (item.get('tags') or {}).get('natural') != 'coastline':
            continue
        for p in item.get('geometry') or []:
            x, z = to_local(p['lon'], p['lat'])
            d = math.hypot(x - hx, z - hz)
            if best is None or d < best[0]:
                best = (d, x, z)
    if best is None:
        raise ValueError('找不到海岸线顶点')
    return best[1], best[2]


def build_hud(scene):
    config = SCENES[scene]
    spec = HUD_SCENES[scene]
    data = json.loads((WORLD / 'assets/city' / config['output']).read_text(encoding='utf-8'))
    osm = json.loads((WORLD / 'tools/build-city/source' / config['inputs']['roads']).read_text(encoding='utf-8'))
    to_local = frame(config['origin'])

    roads = []
    for road in data['roads']:
        line = LineString(road['points']).simplify(2.0, preserve_topology=False)
        coords = [round(v, 1) for point in line.coords for v in point]
        if len(coords) >= 4:
            roads.append([road['width'], *coords])
    water = [[round(v, 1) for point in ring for v in point] for ring in (data.get('water') or {}).get('rings', [])]

    pois = []
    for item in spec['pois']:
        if 'lonlat' in item:
            x, z = to_local(*item['lonlat'])
        elif 'coastHint' in item:
            x, z = coast_point(osm, item['coastHint'], to_local)
        else:
            x, z = data['spawn'][0] + item['atSpawn'][0], data['spawn'][2] + item['atSpawn'][1]
        bounds = data['bounds']
        if not (bounds[0] <= x <= bounds[2] and bounds[1] <= z <= bounds[3]):
            raise ValueError(f"互动点 {item['id']} 在 bounds 外")
        poi = {'id': item['id'], 'kind': item['kind'], 'name': item['name'],
               'position': [round(x, 1), 0, round(z, 1)], 'radius': item['radius'],
               'actions': item['actions'], 'source': item['source']}
        for key in ('street', 'description'):
            if key in item:
                poi[key] = item[key]
        pois.append(poi)
    return {'version': 1, 'scene': scene, 'region': spec['region'],
            'map': {'roads': roads, 'water': water}, 'pois': pois}


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成城市 HUD 数据')
    parser.add_argument('--scene', required=True, choices=sorted(HUD_SCENES))
    args = parser.parse_args(argv)
    payload = build_hud(args.scene)
    path = WORLD / 'assets/city' / args.scene / 'hud.json'
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(json.dumps({'scene': args.scene, 'output': str(path.relative_to(WORLD.parent)), 'bytes': path.stat().st_size,
                      'roads': len(payload['map']['roads']), 'water': len(payload['map']['water']),
                      'pois': [(p['id'], p['position']) for p in payload['pois']]}, ensure_ascii=False))


if __name__ == '__main__':
    main()
