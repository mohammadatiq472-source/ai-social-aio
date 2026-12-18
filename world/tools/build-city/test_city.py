"""城市数据管线测试：福田样例 + 南山 5×5 + 南山 8×8 全区共用一份生成器时的合同。

覆盖：
- 三个 scene 可复现（重跑 build_scene 等于仓库里的 assets/city/*.json）
- 建筑几何合法（有效多边形、面积/高度下限）、道路点在 bounds 内
- spawn 净空 >2m、y 跟随真实地面（有铺装=铺装顶 0.12，无铺装=0）、
  8 个方向 3–60m 内有楼墙（与浏览器 raycast 口径一致）
- 南山 v3：5×5km（前海东/南山中心/后海/深圳湾）、12,202 建筑 + 4,558 段路、春笋唯一
  ctbuh 392.5m、水面在南边界以南、沿 spawn 附近主路的 40–60 个树/灯；福田 1,233/809（含卓越世纪中心 4 栋 OSM 塔）
  且字节不变。春茧两馆（OSM way/665408865、665408866）与腾讯滨海双塔（way/694152192、
  694152193）按 `extraBuildings` 当**普通建筑**加入（高度取 OSM 标签 40 / 245.8 / 194.8m，
  `heightSource='estimate'`），不进 `landmarks`；腾讯滨海处与 GloBFP 重叠的 4 栋整栋替换、
  2 栋裁剪；深圳湾1号 8 栋塔按 OSM 轮廓加入（GloBFP 在园区里是空洞），建筑总数 12,202。
- `assets/city/nanshan/` 32 片 compact JSON 瓦片与单 JSON 口径一致（counts 相加 = 单 JSON
  的 buildings/roads，每片 payload counts 与 index 条目对齐，4 个补充建筑各落在唯一一片）
- 南山 wide（8×8 全区）：外框 0.08°×0.08°、origin 取外框中心、spawn 与 5×5 相同；
  27,311 栋 / 7,842 段路，`tileOnly`（超过 data.ts 的 20k 单 JSON 上限，只作切分输入）；
  建筑/道路按南山区行政边界裁——每栋楼/每段路都在边界内，西北角宝安样本点没有楼；
  春笋轮廓与 5×5 逐点一致；`assets/city/nanshan-wide/` 70 片瓦片与单 JSON 口径一致，
  `split_tiles.py --check` 通过；水面由海岸线闭合、顶点都在 5000m 内。
- 5×5/福田的既有产物字节不变（nanshan.json / futian.json 的 sha256 与字节数锁死）
- 福田有唯一地标且收分曲线与 kit 一致
- 署名保留 CC BY 4.0 + ODbL + CTBUH；行政边界带 relation/5664195 与 ODbL 署名；
  输入裁片留在仓库、不依赖 tmp/

跑法（仓库根目录）：
    python world/tools/build-city/test_city.py
"""

import json
import hashlib
import math
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon, box, shape
from shapely.ops import transform, unary_union
from shapely.prepared import prep
from shapely.strtree import STRtree

import build_city
from build_city import BBOX, HERE, ORIGIN, SCENES, WORLD, frame, local

ASSETS = WORLD / 'assets' / 'city'
SCENE_NAMES = build_city.SCENE_NAMES
DIRECTIONS = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)]
WIDE = 'nanshan-wide'
# 8×8 外框里属于宝安的样本（都在外框内、都不在南山区边界内）：新安/宝体/宝安中心一带。
BAOAN_SAMPLES = {
    '新安': (113.9050, 22.5600),
    '宝体': (113.9105, 22.5695),
    '宝安中心': (113.9010, 22.5550),
}


def polygons(buildings):
    return [Polygon(building['rings'][0], building['rings'][1:]) for building in buildings]


def _sha256_lf(path):
    """跨平台稳定的文件哈希：先把 CRLF 归一成 LF 再算 sha256。

    为什么必须归一：同一份 JSON 在 Windows 工作树是 CRLF、在 Linux/CI 是 LF，
    直接 `read_bytes()` 会得到两个不同的哈希，产物里的 provenance 就变成"机器相关"，
    跨平台重建永远对不上（2026-12-01 CI 实测）。
    """
    data = Path(path).read_bytes().replace(b'\r\n', b'\n')
    return hashlib.sha256(data).hexdigest()
def stored(scene):
    return json.loads((ASSETS / SCENES[scene]['output']).read_text(encoding='utf-8'))


def boundary_local(scene=WIDE):
    """行政边界在场景局部米制下的多边形（与 build_city 裁建筑/道路用同一个变换）。"""
    path = HERE / 'source' / SCENES[scene]['boundary']
    payload = json.loads(path.read_text(encoding='utf-8'))
    to_local = frame(SCENES[scene]['origin'])
    return unary_union([transform(to_local, shape(feature['geometry']))
                        for feature in payload['features']])


def wall_hit(prepared, x, z, ux, uz, minimum=3.0, maximum=60.0, step=0.5):
    """与 build_city.find_spawn、verify-nanshan-city.py 相同的"近墙"口径。"""
    distance = minimum
    while distance <= maximum:
        if prepared.contains(Point(x + ux * distance, z + uz * distance)):
            return distance
        distance += step
    return None


class CityPipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # `SCENE_NAMES` 在 `__main__` 里被 `--scenes` 覆盖成"本轮请求的场景"，所以这里
        # 只构建被请求的场景；`cls.requested` 留一份"本轮允许构建什么"的快照，
        # 供 `scene()/require()` 判断"要不要 skip"，避免测试体里偷偷重建别的城。
        cls.requested = tuple(SCENE_NAMES)
        cls.data = {name: build_city.build_scene(name) for name in SCENE_NAMES}
        cls.polygons = {name: polygons(data['buildings']) for name, data in cls.data.items()}

    def scene(self, name):
        """按需拿某个场景；不在本轮 `--scenes` 集合里就 skip。

        这是"测试方法里别偷偷重建别的城"的统一入口：只要测试硬性依赖另一个场景，
        就先过这一关。`self.data` 里已有（setUpClass 只构建被请求的场景）就直接复用，
        否则说明本轮没请求它，skip 而不是真去 build。
        """
        if name not in self.requested or name not in self.data:
            self.skipTest(f'本轮未构建：{name}')
        return self.data[name]

    def data_of(self, name):
        """取某个场景的数据；本轮没构建就 skip。

        这是 `--scenes` 的配套：只跑部分场景时，硬性依赖别的场景的测试
        应该"跳过"而不是 `KeyError`。用 `data_of('x')` 替掉 `self.data_of('x')`
        比在每个测试开头手写 `self.require()` 可靠——后者容易漏，
        而漏掉的表现是"看起来代码坏了"，比不跑更糟。
        """
        if name not in self.data:
            self.skipTest(f'本轮未构建：{name}')
        return self.data[name]

    def require(self, *names):
        """断言这些场景在本轮被构建了；没构建就 skip。"""
        missing = [name for name in names if name not in self.data]
        if missing:
            self.skipTest(f'本轮未构建：{", ".join(missing)}')

    # --- 可复现与输入 ---

    def test_artifacts_are_reproducible(self):
        for name in SCENE_NAMES:
            self.assertEqual(self.data[name], stored(name), name)

    def test_inputs_live_in_the_repository(self):
        for name in SCENE_NAMES:
            files = sorted(SCENES[name]['inputs'].values())
            digests = {}
            for filename in files:
                path = HERE / 'source' / filename
                self.assertTrue(path.is_file(), f'{name} 输入缺失: {path}')
                digests[filename] = _sha256_lf(path)
            self.assertEqual(self.data[name]['provenance']['inputsSha256'], digests, name)

    def test_no_tmp_dependency(self):
        for name in SCENE_NAMES:
            payload = json.dumps(self.data[name], ensure_ascii=False)
            self.assertNotIn('city-recon', payload, name)
        source = Path(build_city.__file__).read_text(encoding='utf-8')
        self.assertNotIn('city-recon', source)
        self.assertNotIn("'tmp/", source)

    def test_provenance_tracks_road_snapshot(self):
        for name in SCENE_NAMES:
            roads = json.loads((HERE / 'source' / SCENES[name]['inputs']['roads']).read_text(encoding='utf-8'))
            snapshot = (roads.get('osm3s') or {}).get('timestamp_osm_base', 'merged-chunks')
            self.assertEqual(self.data[name]['provenance']['osmSnapshot'], snapshot, name)
            # 桥场景没有 GloBFP 建筑，也就没有 `globfpNominalYear`（那是建筑源的年份）。
            if SCENES[name].get('bridgeOnly'):
                self.assertNotIn('globfpNominalYear', self.data[name]['provenance'], name)
                continue
            self.assertEqual(self.data[name]['provenance']['globfpNominalYear'], 2020, name)

    # --- 几何 ---

    def test_building_geometry_is_valid(self):
        for name, data in self.data.items():
            self.assertTrue(all(p.is_valid for p in self.polygons[name]), name)
            self.assertTrue(all(p.area >= 4 for p in self.polygons[name]), name)
            self.assertTrue(all(0 < building['height'] <= 1000 for building in data['buildings']), name)
            self.assertEqual(len({building['id'] for building in data['buildings']}), len(data['buildings']), name)
            for building in data['buildings']:
                # v2（2026-11-23）新增 osm（OSM height 标签）/override（人工核验）两个来源。
                self.assertIn(building['heightSource'], ('estimate', 'ctbuh', 'osm', 'override'), name)
                self.assertTrue(1 <= len(building['rings']) <= 100, name)
                for ring in building['rings']:
                    self.assertGreaterEqual(len(ring), 3, name)
                    self.assertLessEqual(len(ring), 5000, name)

    def test_road_points_are_inside_bounds(self):
        for name, data in self.data.items():
            xmin, zmin, xmax, zmax = data['bounds']
            for road in data['roads']:
                self.assertGreaterEqual(len(road['points']), 2, (name, road['id']))
                self.assertTrue(0 < road['width'] <= 50, (name, road['id']))
                for x, z in road['points']:
                    self.assertTrue(xmin <= x <= xmax and zmin <= z <= zmax, (name, road['id'], x, z))

    def test_walkway_widths_follow_the_shared_table(self):
        for name, data in self.data.items():
            for road in data['roads']:
                if road['walkway']:
                    self.assertIn(road['width'], (2, 5), (name, road['id']))
                else:
                    self.assertGreaterEqual(road['width'], 4, (name, road['id']))

    # --- 两个 scene 的明确差异 ---

    def test_arterial_widths_are_opt_in(self):
        # 默认表不收快速路/匝道（福田/南山字节不变）；新场景用 ARTERIAL_WIDTHS 打开后主干不再被丢。
        # 本用例要在 nanshan 上重开主干再对比，没请求 nanshan 时跳过（避免 `--scenes futian`
        # 偷偷重建一次完整的南山，实测约占整轮 116s）。
        self.require('nanshan')
        self.assertNotIn('trunk', build_city.WIDTHS)
        self.assertEqual(build_city.ARTERIAL_WIDTHS['trunk'], 20)
        self.assertTrue(set(build_city.WIDTHS.items()) <= set(build_city.ARTERIAL_WIDTHS.items()))
        original = SCENES['nanshan'].get('roadWidths')
        try:
            SCENES['nanshan']['roadWidths'] = build_city.ARTERIAL_WIDTHS
            opened = build_city.build_scene('nanshan')
        finally:
            if original is None:
                SCENES['nanshan'].pop('roadWidths', None)
            else:
                SCENES['nanshan']['roadWidths'] = original
        default = self.data_of('nanshan')
        self.assertGreater(len(opened['roads']), len(default['roads']))
        self.assertTrue(any(road['width'] == 20 for road in opened['roads']))

    def test_wide_single_json_is_build_input_not_a_runtime_scene(self):
        # wide 有 27,311 栋，**天然超过 data.ts 单 JSON 的 20,000 上限**：这份单 JSON 只是
        # `split_tiles.py` 的构建输入（`build_city --tiles` 同一次生成写出），运行时入口是
        # `assets/city/nanshan-wide/index.json`。这条把这个事实固定住，免得有人把它当
        # "能 parse 的场景"接进运行时（parseCityData 会直接抛 `buildings`）。
        data = self.data_of(WIDE)
        self.assertGreater(len(data['buildings']), 20000)
        asset = ASSETS / SCENES[WIDE]['output']
        self.assertTrue(asset.is_file(), 'wide 单 JSON 是瓦片构建输入，必须留在仓库里')
        index = json.loads((ASSETS / WIDE / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index['counts'], {'buildings': len(data['buildings']),
                                           'roads': len(data['roads'])})

    def test_water_relations_survive_fetch_and_crop(self):
        # multipolygon 水面的坐标在 members[].geometry：fetch 摊平、crop 也认 relation，不能静默丢。
        import crop_inputs
        import fetch_region
        from shapely.geometry import box
        self.assertIn('relation["natural"="water"]', fetch_region.overpass_query((113.8, 22.5, 113.9, 22.6)))
        ring = [{'lat': 22.51, 'lon': 113.81}, {'lat': 22.51, 'lon': 113.83},
                {'lat': 22.53, 'lon': 113.83}, {'lat': 22.51, 'lon': 113.81}]
        island = [{'lat': 22.515, 'lon': 113.815}, {'lat': 22.515, 'lon': 113.82},
                  {'lat': 22.52, 'lon': 113.82}, {'lat': 22.515, 'lon': 113.815}]
        relation = {'type': 'relation', 'id': 9, 'tags': {'type': 'multipolygon', 'natural': 'water'},
                    'members': [{'type': 'way', 'ref': 1, 'role': 'outer', 'geometry': ring},
                                {'type': 'way', 'ref': 2, 'role': 'inner', 'geometry': island},
                                {'type': 'node', 'ref': 3, 'role': ''}]}
        bare = {'type': 'relation', 'id': 10, 'tags': {'natural': 'water'}, 'members': []}
        crop = box(113.80, 22.50, 113.90, 22.60)

        kept, missing = crop_inputs.crop_overpass({'elements': [relation, bare]}, crop)
        self.assertEqual([e['id'] for e in kept['elements']], [9])
        self.assertEqual(missing, ['relation/10'])
        far, _ = crop_inputs.crop_overpass({'elements': [relation]}, box(114.0, 22.7, 114.1, 22.8))
        self.assertEqual(far['elements'], [])

        flat, dropped = fetch_region.flatten_relations({'version': 0.6, 'elements': [relation, bare]})
        self.assertEqual(dropped, [10])
        self.assertEqual(flat['version'], 0.6)
        self.assertEqual([(e['type'], e['id'], e['tags']['aio:role']) for e in flat['elements']],
                         [('way', 1, 'outer'), ('way', 2, 'inner')])
        self.assertEqual(flat['elements'][0]['tags']['natural'], 'water')
        self.assertEqual(flat['elements'][0]['tags']['aio:relation'], '9')
        self.assertNotIn('type', flat['elements'][0]['tags'])
        cropped, missing = crop_inputs.crop_overpass(flat, crop)
        self.assertEqual(len(cropped['elements']), 2)
        self.assertEqual(missing, [])

    def test_baoan_pilot_sea_is_west_of_the_coast(self):
        # 宝安海在西侧：按 OSM 岸线方向闭合，不能沿用"海在南边"的闭合（会把中心区判成海）。
        data = self.data_of('baoan-pilot')
        self.assertEqual(SCENES['baoan-pilot']['roadWidths'], build_city.ARTERIAL_WIDTHS)
        rings = data['water']['rings']
        self.assertLessEqual(len(rings), 20)
        sea = Polygon(rings[0])
        west, _, east, _ = sea.bounds
        bounds = data['bounds']
        self.assertAlmostEqual(west, bounds[0], delta=1)  # 海贴外框西沿
        self.assertLess(sea.centroid.x, 0)
        self.assertGreater(sea.area, 1_000_000)
        self.assertLess(sea.area, 0.5 * (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))
        spawn = Point(data['spawn'][0], data['spawn'][2])
        water = unary_union([Polygon(ring) for ring in rings])
        self.assertFalse(water.contains(spawn))
        prepared = prep(sea)
        inside = [b['id'] for b in data['buildings'] if prepared.contains(Polygon(b['rings'][0]).centroid)]
        self.assertEqual(inside, [])
        self.assertTrue(any(road['width'] >= 20 for road in data['roads']))

    def test_coastal_new_cities_draw_sea_and_keep_inland_water(self):
        # 2026-12-14：汕头/汕尾补 `water.coastline`（side='osm'）。两条不变量：
        #  ① ring0 是海面（来自 OSM 海岸线闭合，面积得过 floor）；
        #  ② 内陆水面不能因为"只收闭合环"被整片丢掉——汕尾品清湖是 6 条开口 outer way，
        #     必须靠 `inland.assembleRelations` 拼回（否则约 21 km² 湖水消失）。
        wanted = {'shantou', 'shanwei'} & set(self.requested)
        if not wanted:
            self.skipTest('本轮未构建：shantou / shanwei')
        for name, sea_floor, total_floor in (('shantou', 10e6, 15e6), ('shanwei', 3e6, 20e6)):
            if name not in wanted:
                continue  # 单场景跑时只验被请求的那一城
            data = self.data_of(name)
            water = data['water']
            self.assertEqual(water['level'], -0.1, name)
            self.assertGreaterEqual(len(water['rings']), 2, name)
            self.assertGreater(Polygon(water['rings'][0]).area, sea_floor, name)
            self.assertGreater(unary_union([Polygon(ring) for ring in water['rings']]).area,
                               total_floor, name)

    def test_baoan_pilot_towers_come_from_osm_heights(self):
        # GloBFP 在宝安中心区最高 117m；OSM 高层轮廓补上后，前海北/中心区的塔要回到 200–300m。
        data = self.data_of('baoan-pilot')
        towers = [b for b in data['buildings'] if b['id'].startswith('way/')]
        self.assertGreater(len(towers), 150)
        self.assertTrue(all(b['heightSource'] == 'estimate' for b in towers))
        self.assertGreaterEqual(max(b['height'] for b in towers), 290)
        self.assertEqual(sum(1 for b in data['buildings'] if b['height'] >= 200), 25)
        shapes = [Polygon(b['rings'][0]) for b in towers]
        for i, a in enumerate(shapes):
            for b in shapes[i + 1:]:
                self.assertLess(a.intersection(b).area, 1.0)
        xmin, zmin, xmax, zmax = data['bounds']
        for building in towers:
            for x, z in building['rings'][0]:
                self.assertTrue(xmin - 0.01 <= x <= xmax + 0.01 and zmin - 0.01 <= z <= zmax + 0.01, building['id'])

    def test_greens_are_opt_in_per_scene(self):
        self.require('futian')
        # 只有配置了 `greens` 的场景才输出绿地字段；其它场景产物不变（字节合同另有测试锁）。
        for name in SCENE_NAMES:
            self.assertEqual('greens' in self.data[name], 'greens' in SCENES[name], name)
        self.assertIn('greens', SCENES['baoan-pilot'])
        self.assertNotIn('greens', self.data_of('nanshan'))
        self.assertNotIn('greens', self.data_of('futian'))

    def test_baoan_greens_are_valid_and_inside_bbox(self):
        data = self.data_of('baoan-pilot')
        greens = data['greens']
        self.assertGreater(len(greens), 40)
        self.assertEqual(len({g['id'] for g in greens}), len(greens))
        self.assertEqual({g['kind'] for g in greens}, {'grass', 'forest', 'flowerbed'})
        xmin, zmin, xmax, zmax = data['bounds']
        building_union = unary_union(polygons(data['buildings']))
        water = unary_union([Polygon(ring) for ring in data['water']['rings']])
        for green in greens:
            polygon = Polygon(green['rings'][0], green['rings'][1:])
            self.assertTrue(polygon.is_valid, green['id'])
            self.assertGreaterEqual(polygon.area, 50, green['id'])
            for ring in green['rings']:
                for x, z in ring:
                    self.assertTrue(xmin - 0.01 <= x <= xmax + 0.01 and zmin - 0.01 <= z <= zmax + 0.01, green['id'])
            # 生成器已让出建筑与水面（允许舍入误差）。
            self.assertLess(polygon.intersection(building_union).area, 1.0, green['id'])
            self.assertLess(polygon.intersection(water).area, 1.0, green['id'])

    def test_baoan_greens_are_reproducible_and_follow_the_source(self):
        # 重跑 baoan-pilot（默认源 + 删掉绿地的临时源）做对比；没请求 baoan-pilot 就跳过，
        # 不要在一次 `--scenes futian` 里重建整个宝安。
        self.require('baoan-pilot')
        import shutil
        import tempfile
        again = build_city.build_scene('baoan-pilot')['greens']
        self.assertEqual(again, self.data_of('baoan-pilot')['greens'])
        self.assertEqual(again, stored('baoan-pilot')['greens'])
        # 删掉源数据里的所有绿地 → greens 为空（说明确实从 OSM 来，不是写死）。
        with tempfile.TemporaryDirectory() as folder:
            for name in SCENES['baoan-pilot']['inputs'].values():
                shutil.copy(HERE / 'source' / name, Path(folder) / name)
            path = Path(folder) / SCENES['baoan-pilot']['inputs']['roads']
            raw = json.loads(path.read_text(encoding='utf-8'))
            green_keys = set(build_city.GREEN_KINDS)
            raw['elements'] = [e for e in raw['elements']
                               if not any((k, (e.get('tags') or {}).get(k)) in green_keys
                                          for k in ('landuse', 'natural', 'leisure'))]
            path.write_text(json.dumps(raw, ensure_ascii=False), encoding='utf-8')
            self.assertEqual(build_city.build_scene('baoan-pilot', folder)['greens'], [])

    def test_baoan_tiles_carry_every_green_once(self):
        index = json.loads((ASSETS / 'baoan-pilot' / 'index.json').read_text(encoding='utf-8'))
        data = self.data_of('baoan-pilot')
        self.assertEqual(index['counts']['greens'], len(data['greens']))
        seen = []
        for tile in index['tiles']:
            payload = json.loads((ASSETS / 'baoan-pilot' / tile['file']).read_text(encoding='utf-8'))
            greens = payload.get('greens', [])
            self.assertEqual(tile['counts']['greens'], len(greens), tile['id'])
            x0, z0, x1, z1 = tile['bounds']
            for green in greens:
                cx = sum(p[0] for p in green['rings'][0]) / len(green['rings'][0])
                cz = sum(p[1] for p in green['rings'][0]) / len(green['rings'][0])
                self.assertTrue(x0 <= cx < x1 and z0 <= cz < z1, green['id'])
            seen.extend(g['id'] for g in greens)
        self.assertEqual(sorted(seen), sorted(g['id'] for g in data['greens']))
        # 不带绿地的场景索引里不出现 greens 计数。
        nanshan = json.loads((ASSETS / 'nanshan' / 'index.json').read_text(encoding='utf-8'))
        self.assertNotIn('greens', nanshan['counts'])

    def test_baoan_tall_buildings_follow_the_source_directory(self):
        # 高度配置从 build_scene 读到的输入生成：换 --source 目录时不能沿用默认目录的高度。
        # 同样要先确认本轮请求了 baoan-pilot，否则跳过。
        self.require('baoan-pilot')
        import shutil
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            for name in SCENES['baoan-pilot']['inputs'].values():
                shutil.copy(HERE / 'source' / name, Path(folder) / name)
            path = Path(folder) / SCENES['baoan-pilot']['inputs']['extra']
            raw = json.loads(path.read_text(encoding='utf-8'))
            element = next(e for e in raw['elements'] if e['id'] == 493098666)
            self.assertNotIn('height', element['tags'])
            element['tags']['building:levels'] = '40'
            path.write_text(json.dumps(raw, ensure_ascii=False), encoding='utf-8')
            data = build_city.build_scene('baoan-pilot', folder)
        tower = next(b for b in data['buildings'] if b['id'] == 'way/493098666')
        self.assertEqual(tower['height'], 132.0)
    def test_hud_assets_are_reproducible(self):
        # hud.json 由 hud_assets.py 从单 JSON + OSM 生成；改了场景必须重跑，否则小地图与城市对不上。
        # HUD_SCENES 里的场景可能不在本轮 `--scenes` 集合里——只验被请求的那些，
        # 一个都没请求就 skip（别为了验 futian 去重建 baoan 的 hud）。
        import hud_assets
        checked = 0
        for scene in hud_assets.HUD_SCENES:
            if scene not in self.data:
                continue
            stored_hud = json.loads((ASSETS / scene / 'hud.json').read_text(encoding='utf-8'))
            self.assertEqual(stored_hud, hud_assets.build_hud(scene), scene)
            checked += 1
        if not checked:
            self.skipTest(f'本轮未构建 HUD 场景：{", ".join(hud_assets.HUD_SCENES)}')

    def test_nanshan_elevated_bridges_are_real_and_stable(self):
        self.require('nanshan')
        # P1（2026-11-24）：layer≠0 / bridge / tunnel 的道路不再整段丢弃。只验数据合同与确定性；
        # 渲染（桥面/栏杆/桥墩）的三角预算在 verify-city-quality 里看 mesh。
        for name in SCENE_NAMES:
            # T-060：前海 qianhai 也开了 elevated（高架/隧道只渲染不碰撞），与宝安试点同管线；
            # T-059：宝安中心区 baoan 同样打开 elevated（实测数据 120 条）。
            if name in ('nanshan', 'nanshan-wide', 'baoan-pilot', 'qianhai', 'baoan', 'longgang', 'longhua'):
                self.assertIn('elevated', self.data[name], name)
            else:
                self.assertNotIn('elevated', self.data[name], name)
        elevated = self.data_of('nanshan')['elevated']
        self.assertEqual(len(elevated), 120)
        self.assertEqual(len({entry['id'] for entry in elevated}), len(elevated))
        self.assertIn('bridge', {entry['kind'] for entry in elevated})
        xmin, zmin, xmax, zmax = self.data_of('nanshan')['bounds']
        for entry in elevated:
            self.assertIn(entry['kind'], ('bridge', 'tunnel'))
            if entry['kind'] == 'bridge':
                self.assertGreaterEqual(entry['deckY'], 4.0)
                self.assertLessEqual(entry['deckY'], 30.0)
            else:
                self.assertLess(entry['deckY'], 0)
            self.assertGreaterEqual(entry['width'], 3.0)
            self.assertLessEqual(entry['width'], 60.0)
            self.assertGreaterEqual(len(entry['points']), 2)
            for x, z in entry['points']:
                self.assertTrue(xmin - 0.01 <= x <= xmax + 0.01 and zmin - 0.01 <= z <= zmax + 0.01, entry['id'])
        self.assertEqual(build_city.build_scene('nanshan')['elevated'], elevated)
        index = json.loads((ASSETS / 'nanshan' / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index.get('elevated'), elevated)
        wide_index = json.loads((ASSETS / 'nanshan-wide' / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(wide_index.get('elevated'), self.data_of('nanshan-wide')['elevated'])

    def test_central_corridor_connects_districts(self):
        # 2026-11-24 真实数据连通：后海(wide 东缘 113.98) ↔ 福田(西缘 114.044) 之间用
        # Overpass 现抓的 OSM 道路 + 全部 building=* 铺满；外框必须与两邻区**重叠**，
        # 否则场景切换处仍是一道空缝。
        central = self.data_of('shenzhen-central')
        self.assertTrue(SCENES['shenzhen-central']['tileOnly'])
        self.assertGreater(len(central['buildings']), 3000)
        self.assertGreater(len(central['roads']), 3000)
        west, south, east, north = SCENES['shenzhen-central']['bbox']
        wide = SCENES['nanshan-wide']['bbox']
        futian = SCENES['futian']['bbox']
        self.assertLess(west, wide[2], '西缘必须进入 wide 东缘')
        self.assertGreater(east, futian[0], '东缘必须进入福田西缘')
        self.assertGreater(min(north, futian[3]) - max(south, futian[1]), 0, '纬度与福田重叠')
        index = json.loads((ASSETS / 'shenzhen-central' / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index['counts']['buildings'], len(central['buildings']))
        self.assertGreaterEqual(len(index['tiles']), 30)
        self.assertEqual(sum(tile['counts']['buildings'] for tile in index['tiles']), len(central['buildings']))
        named = [building['name'] for building in central['buildings'] if building.get('name')]
        self.assertGreater(len(named), 1000)
        self.assertGreaterEqual(sum(1 for building in central['buildings']
                                    if building['heightSource'] == 'osm'), 30)
        self.assertIn('skippedInvalidExtras', central['cleaning'])

    def test_futian_counts_and_height_do_not_regress(self):
        data = self.data_of('futian')
        # 1,230 → 1,233：卓越世纪中心 4 栋塔按 OSM 真实轮廓加入（1/3/4 号楼原本 GloBFP
        # 没有体块），其中 2 号楼位置的 GloBFP 122m² 碎片被 OSM 轮廓整栋替换（净 +3）。
        # T-030 车道净空：1233 → 1132（剔除 101 / 裁剪 39 / 保护 20 不动）
        self.assertEqual(len(data['buildings']), 1132)
        self.assertEqual(len(data['roads']), 809)
        # ctbuh 是"公开资料核验过高度"的强声明，福田只有平安一栋：
        # 用**精确集合**断言（id + 高度），不写 `len(towers) == 1`——位置断言在
        # overrides 加入更多地标后会把"另一栋也校验过"误报成回归。
        # （2026-11-23：市民中心 84.7m 是中文维基/百科口径，CTBUH 未收录，已改 estimate。）
        towers = {building['id']: building['height']
                  for building in data['buildings'] if building['heightSource'] == 'ctbuh'}
        self.assertEqual(towers, {'way/535860513': 599.1})

    def test_futian_landmark_matches_kit_profile(self):
        data = self.data_of('futian')
        landmark = data['landmark']
        self.assertEqual(landmark['id'], 'way/535860513')
        self.assertEqual(landmark['name'], '平安金融中心')
        self.assertEqual(landmark['height'], 599.1)
        # 必须与 world/src/city/landmark.ts 的 PING_AN_PROFILE 逐点一致（kit 收分曲线靠它）。
        self.assertEqual(landmark['profile'], [[0, 1], [12, 1], [60, 0.985], [400, 0.86],
                                               [540, 0.76], [565, 0.66], [599.1, 0.025]])
        heights = [point[0] for point in landmark['profile']]
        self.assertEqual(heights, sorted(set(heights)))
        # 按 landmark['id'] 取塔体，**不要**取"第一栋 ctbuh"：overrides 加入更多地标后
        # 「第一栋」会变成别处的楼（2026-11-23 就踩过，报 1521m 交叠）。
        tower = next(p for b, p in zip(data['buildings'], self.polygons['futian'])
                     if b['id'] == landmark['id'])
        for building, polygon in zip(data['buildings'], self.polygons['futian']):
            if building['id'] == landmark['id']:
                continue
            self.assertLess(polygon.intersection(tower).area, 0.5, building['id'])

    def test_futian_roofwave_centroid_comes_from_osm(self):
        # 2026-11-23：屋顶中心曾写死成 (928,-498)，比真实位置偏约 900m（岗厦北）。
        # 现在由 OSM `relation/10837975`（building=civic，name=市民中心）的质心现算，
        # 长轴沿东西（yaw=0）。这条同时挡住"又被人写死回旧值"。
        landmark = next(entry for entry in self.data_of('futian')['landmarks']
                        if entry.get('kind') == 'roofWave')
        roof = landmark['roofWave']
        payload = json.loads((HERE / 'source' / SCENES['futian']['inputs']['osm'])
                             .read_text(encoding='utf-8'))
        feature = next(item for item in payload['features'] if item.get('id') == 'relation/10837975')
        centroid = transform(frame(SCENES['futian']['origin']), shape(feature['geometry'])).centroid
        self.assertLess(math.hypot(roof['center'][0] - centroid.x, roof['center'][1] - centroid.y), 20)
        self.assertEqual(roof['yaw'], 0)
        # 与旧错位值必须拉开距离：>500m 才算"没退回去"。
        self.assertGreater(math.hypot(roof['center'][0] - 928, roof['center'][1] + 498), 500)

    def test_tower_group_pairs_fragments_by_height(self):
        # 机制测试：一条 override 出两栋塔 → 碎片按面积降序 ↔ 塔按高度降序配对。
        # （真实场景里 卓越世纪中心 在 GloBFP 只有 1 个碎片，见下一条，所以机制用 fixture 测。）
        def block(x, size):
            return [[[x, 0], [x + size, 0], [x + size, size], [x, size]]]

        buildings = [
            {'id': 'big', 'name': '测试塔群', 'height': 40, 'heightSource': 'estimate', 'rings': block(0, 30)},
            {'id': 'small', 'name': '测试塔群', 'height': 30, 'heightSource': 'estimate', 'rings': block(60, 10)},
        ]
        payload = {'version': 2, 'buildings': [{
            'scene': 'fixture', 'match': {'name': '测试塔群'}, 'name': '测试塔群',
            'height': 300, 'heightSource': 'override', 'kind': 'office',
            'towerGroup': [{'name': 'A 塔', 'height': 300, 'levels': 70},
                           {'name': 'B 塔', 'height': 180, 'levels': 40}],
        }]}
        path = Path(tempfile.mkdtemp()) / 'overrides.json'
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        stats = build_city.apply_overrides('fixture', buildings, path, scenes=('fixture',))
        self.assertEqual(sorted(building['height'] for building in buildings), [180.0, 300.0])
        self.assertTrue(all(building['heightSource'] == 'override' for building in buildings))
        self.assertEqual(sorted(building['levels'] for building in buildings), [40, 70])
        self.assertEqual(sorted(building['name'] for building in buildings), ['测试塔群·A 塔', '测试塔群·B 塔'])
        self.assertEqual(len(stats['towerGroups']), 1)
        self.assertEqual(stats['towerGroups'][0]['unmatched'], [])

    def test_futian_tower_group_assigns_four_distinct_towers(self):
        # 真实数据：卓越世纪中心 4 塔 = OSM 4 栋真实轮廓（1 号楼 280 / 皇岗商务中心 250 /
        # 3 号楼 185 / 4 号楼 156），GloBFP 原本只在 2 号楼位置有 122m² 碎片。
        # 契约：按 `towerGroup.osmWayId` / ident 别名逐栋配对 → 4 栋高度**两两不同**，
        # 全部 `heightSource='override'`，且没有配不上的塔。
        identity = self.data_of('futian')['provenance'].get('identity', {})
        groups = {group['group']: group for group in identity.get('towerGroups', [])}
        self.assertIn('卓越世纪中心', groups)
        group = groups['卓越世纪中心']
        self.assertEqual(group['unmatched'], [])
        heights = [item['height'] for item in group['assigned']]
        self.assertEqual(heights, [280.0, 250.0, 185.0, 156.0])
        self.assertEqual(len(set(heights)), 4, '塔群高度必须两两不同（同高说明没配对）')
        buildings = {item['id']: item for item in self.data_of('futian')['buildings']}
        for item in group['assigned']:
            building = buildings[item['buildingId']]
            self.assertEqual(building['heightSource'], 'override')
            self.assertEqual(building['height'], item['height'])
        # 塔群不许把同一栋楼复用两次。
        self.assertEqual(len({item['buildingId'] for item in group['assigned']}), 4)

    def test_futian_energy_mansion_uses_osm_height(self):
        # geo-ident 已把深圳能源大厦绑到真实碎片：北塔 globfp:2265:91924:0（OSM 219.1m）、
        # 南塔 globfp:2265:91902:0（111.3m）。overrides 里的 220m 是 `estimate`，
        # **不允许覆盖已量测的 OSM 高度**（否则又是一栋"猜出来的高楼"）。
        buildings = {building['id']: building for building in self.data_of('futian')['buildings']}
        north = buildings['globfp:2265:91924:0']
        south = buildings['globfp:2265:91902:0']
        self.assertEqual((north['height'], north['heightSource']), (219.1, 'osm'))
        self.assertEqual((south['height'], south['heightSource']), (111.3, 'osm'))
        # 112m² 的旧碎片（ident 的 staleSceneNames）不许再带旧名。
        self.assertNotIn('name', buildings['globfp:2265:91918:0'])

    def test_nav_landmarks_cover_tile_scenes(self):
        # v3.3：导航面板清单。单 JSON 场景写 data.navLandmarks；瓦片场景只写 index
        # （tile 场景的 data.buildings 是空的，导航只能靠这份轻量清单）。
        for scene, minimum in (('futian', 20), ('nanshan', 20), ('nanshan-wide', 20)):
            if scene == 'nanshan-wide':
                index = json.loads((ASSETS / scene / 'index.json').read_text(encoding='utf-8'))
                nav = index['navLandmarks']
                self.assertNotIn('navLandmarks', self.data_of(scene), scene)  # tileOnly 单 JSON 不写
            else:
                nav = self.data_of(scene)['navLandmarks']
                if scene == 'nanshan':
                    index = json.loads((ASSETS / scene / 'index.json').read_text(encoding='utf-8'))
                    self.assertEqual(index['navLandmarks'], nav)  # 瓦片与单 JSON 同源
            self.assertGreaterEqual(len(nav), minimum, scene)
            self.assertLessEqual(len(nav), 80, scene)
            heights = [item['height'] for item in nav]
            self.assertEqual(heights, sorted(heights, reverse=True), scene)
            bounds = self.data_of(scene)['bounds']
            ids = set()
            for item in nav:
                self.assertNotIn(item['id'], ids, scene)
                ids.add(item['id'])
                self.assertTrue(bounds[0] <= item['x'] <= bounds[2], (scene, item))
                self.assertTrue(bounds[1] <= item['z'] <= bounds[3], (scene, item))
                self.assertTrue(item['name'], scene)
                self.assertTrue(0 < item['height'] <= 1000, scene)
                if 'kind' in item:
                    self.assertIn(item['kind'], build_city.BUILDING_KINDS, scene)
            # id 必须能在建筑清单里找到（瓦片场景用 tiles 汇总）。
            known = {building['id'] for building in self.data_of(scene)['buildings']}
            if not known:
                for entry in index['tiles']:
                    payload = json.loads((ASSETS / scene / entry['file']).read_text(encoding='utf-8'))
                    known.update(building['id'] for building in payload['buildings'])
            self.assertTrue({item['id'] for item in nav} <= known, scene)
        # x/z 是外轮廓质心：抽 futian 第一条对一遍。
        nav = self.data_of('futian')['navLandmarks']
        buildings = {building['id']: building for building in self.data_of('futian')['buildings']}
        first = nav[0]
        centroid = Polygon(buildings[first['id']]['rings'][0]).centroid
        self.assertAlmostEqual(first['x'], centroid.x, delta=0.02)
        self.assertAlmostEqual(first['z'], centroid.y, delta=0.02)

    def test_zhongshan_reading_room_is_door_anchored(self):
        # W-014（2026-12-09）：75×146（= 内缩框）→ 44×84 阅览区，门锚定。
        # 62 件家具只占门口一带、整层大厅读成空旷展厅，所以把平面收到书架区；
        # 44×32 装不下门（门在旧局部系 (14.2,−63.8)），实测底是 84m 深（书架背板 76.97 + 余量）。
        data = self.data_of('zhongshan')
        interior = next(item for item in data['interiors'] if item['buildingId'] == 'way/639608108')
        room = interior['room']
        self.assertEqual(room['style'], 'reading')
        self.assertEqual(room['height'], 9.0)
        ring = room['rings'][0]
        xs = [p[0] for p in ring]
        zs = [p[1] for p in ring]
        self.assertEqual((min(xs), max(xs), min(zs), max(zs)), (-22, 22, 0, 84))
        # 门是房间局部原点 (0,0)，就落在南边（z=0）上；yaw 仍是朝北的 −π/2，世界坐标不变。
        self.assertEqual(interior['portal']['center'], [-1659.58, 3207.38])
        self.assertAlmostEqual(interior['portal']['yaw'], -math.pi / 2, delta=0.01)
        # 门在局部 (0,0)：落在南边 z=0 这条**边**上（不是顶点；南边 x∈[−22,22]），
        # 所以判"南边穿过 x=0"而不是"顶点存在"。
        south = [(a, b) for a, b in zip(ring, ring[1:] + ring[:1])
                 if abs(a[1]) < 1e-6 and abs(b[1]) < 1e-6]
        self.assertTrue(any(min(a[0], b[0]) <= 0 <= max(a[0], b[0]) for a, b in south),
                        '门必须落在房间边界上（南边 z=0 穿过 x=0）')
        poly = Polygon(ring)
        self.assertTrue(poly.contains(Point(interior['spawn'][0], interior['spawn'][1])))
        self.assertEqual(interior['spawn'], [14.2, 4.0])
        # 家具：62 件（2 书架 + 60 书脊）。门锚定:旧局部 (20, 12.83/13.17) → 新局部 (5.8, 76.63/76.97)。
        furniture = interior['furniture']
        modules = [item['module'] for item in furniture]
        self.assertEqual((modules.count('zsml_stack_tall'), modules.count('zsml_book_row')), (2, 60))
        stacks = [item for item in furniture if item['module'] == 'zsml_stack_tall']
        self.assertEqual([(item['x'], item['z']) for item in stacks], [(5.8, 76.63), (5.8, 76.97)])
        for item in furniture:
            self.assertTrue(poly.contains(Point(item['x'], item['z'])), item)

    def test_nanshan_interior_lobby_is_grounded(self):
        # v3.2 试点：春笋首层大堂。buildingId 必须能对上建筑、门在楼外 ≤10m、
        # 房间是轮廓内缩的矩形（不越出楼体）、spawn 在房间内、尺寸/风格/来源说明齐全。
        data = self.data_of('nanshan')
        interiors = data.get('interiors') or []
        # 2026-11-28 T-139：南山从 1 条（春笋大堂）变成 2 条（+ 腾讯滨海办公层）；
        # 旧 → 新：len==1 → 按 buildingId 选春笋那一条，断言内容不变。
        self.assertEqual(len(interiors), 2)
        interior = next(item for item in interiors if item['buildingId'] == 'way/529272473')
        building = next(item for item in data['buildings'] if item['id'] == interior['buildingId'])
        footprint = Polygon(building['rings'][0])
        portal = interior['portal']
        center = Point(portal['center'][0], portal['center'][1])
        self.assertGreaterEqual(portal['radius'], 5)
        self.assertLessEqual(portal['radius'], 8)
        self.assertLessEqual(abs(portal['yaw']), math.pi)
        # 门在楼外（不在楼体里）且贴墙 ≤10m。
        self.assertFalse(footprint.contains(center))
        self.assertGreater(footprint.distance(center), 0.5)
        self.assertLessEqual(footprint.distance(center), 10)
        # 门朝 spawn 那一侧（春笋的南面 / +z）：法向角与"楼→spawn"方向同侧。
        direction = math.atan2(data['spawn'][2] - footprint.centroid.y,
                               data['spawn'][0] - footprint.centroid.x)
        # yaw 是"从楼指向 spawn"的方向，所以两者夹角应接近 0（同向）。
        self.assertGreater(math.cos(portal['yaw'] - direction), 0.9)
        room = interior['room']
        self.assertEqual(room['style'], 'lobby')
        self.assertGreaterEqual(room['height'], 8)
        self.assertLessEqual(room['height'], 10)
        room_polygon = Polygon(room['rings'][0])
        self.assertTrue(room_polygon.is_valid)
        bounds_w = max(p[0] for p in building['rings'][0]) - min(p[0] for p in building['rings'][0])
        bounds_d = max(p[1] for p in building['rings'][0]) - min(p[1] for p in building['rings'][0])
        width = max(p[0] for p in room['rings'][0]) - min(p[0] for p in room['rings'][0])
        depth = max(p[1] for p in room['rings'][0]) - min(p[1] for p in room['rings'][0])
        self.assertLess(width, bounds_w)
        self.assertLess(depth, bounds_d)
        self.assertTrue(room_polygon.contains(Point(interior['spawn'][0], interior['spawn'][1])))
        # 房间局部坐标：所有点都在 ±5000m 内（schema 上限）。
        for point in room['rings'][0]:
            self.assertLessEqual(abs(point[0]), 5000)
            self.assertLessEqual(abs(point[1]), 5000)
        # 近似说明必须写进 provenance（不是测绘）。
        note = data['provenance']['interiors']['note']
        self.assertIn('not a survey', note)
        # 瓦片 index 也带 interiors（全局层，不按片重复）。
        index = json.loads((ASSETS / 'nanshan' / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index.get('interiors'), interiors)

    def test_nanshan_office_interior_is_grounded(self):
        self.require('futian')
        # T-139：腾讯滨海南塔（way/694152192）一层开放办公区。用户已定"办公室做真实室内"：
        # 门在离车行道最近的西墙外 1m；房间 = 轮廓内缩 6m 的 88×37m 矩形、层高 4.2m（办公层）；
        # 家具是 of_ 组件（66 件：工位 12 / 椅 12 / 会议桌 2 / 茶水间 1 / 电梯厅 1 / 落地窗 38），
        # 坐标在房间局部米制里；2×6 工位的两排净距 16m，椅子朝桌。
        data = self.data_of('nanshan')
        interior = next(item for item in data.get('interiors') or []
                        if item['buildingId'] == 'way/694152192')
        building = next(item for item in data['buildings'] if item['id'] == 'way/694152192')
        footprint = Polygon(building['rings'][0])
        portal = interior['portal']
        center = Point(portal['center'][0], portal['center'][1])
        self.assertFalse(footprint.contains(center))
        # 西墙是斜的（11 点轮廓），门在包围盒 min(x) 外 1m 处离墙 2.02m；生成器要求 0.5–10m。
        self.assertGreater(footprint.distance(center), 0.5)
        self.assertLessEqual(footprint.distance(center), 10)
        min_x = min(point[0] for point in building['rings'][0])
        self.assertAlmostEqual(center.x, min_x - 1.0, delta=0.05)
        self.assertAlmostEqual(portal['yaw'], math.pi, delta=0.01)
        room = interior['room']
        self.assertEqual(room['style'], 'hall')
        self.assertAlmostEqual(room['height'], 4.2, delta=0.01)
        xs = [point[0] for point in room['rings'][0]]
        zs = [point[1] for point in room['rings'][0]]
        self.assertAlmostEqual(max(xs) - min(xs), 88.0, delta=0.5)
        self.assertAlmostEqual(max(zs) - min(zs), 37.0, delta=0.5)
        self.assertTrue(Polygon(room['rings'][0]).contains(
            Point(interior['spawn'][0], interior['spawn'][1])))
        # 家具：模块在 of_ 白名单里、坐标在房间内（离墙 ≥0.5m）、六类都用到。
        furniture = interior.get('furniture') or []
        counts = {}
        for item in furniture:
            counts[item['module']] = counts.get(item['module'], 0) + 1
            self.assertIn(item['module'], ('of_desk', 'of_chair', 'of_meeting', 'of_pantry', 'of_elevator', 'of_window'))
            self.assertGreaterEqual(item['x'], 0.5)
            self.assertLessEqual(item['x'], max(xs) - 0.5)
            self.assertGreaterEqual(item['z'], 0.5)
            self.assertLessEqual(item['z'], max(zs) - 0.5)
        self.assertEqual(counts, {'of_desk': 12, 'of_chair': 12, 'of_meeting': 2,
                                  'of_pantry': 1, 'of_elevator': 1, 'of_window': 38})
        desks = [item for item in furniture if item['module'] == 'of_desk']
        chairs = [item for item in furniture if item['module'] == 'of_chair']
        self.assertEqual(sorted({item['x'] for item in desks}), [26.0, 42.0])
        self.assertEqual(sorted({item['z'] for item in desks}),
                         [4.5, 9.0, 13.5, 18.0, 22.5, 27.0])
        self.assertGreaterEqual(abs(42.0 - 26.0) - 0.75, 2.4)
        for desk in desks:
            chair = next(item for item in chairs
                         if item['z'] == desk['z'] and abs(item['x'] - (desk['x'] - 0.75)) < 1e-6)
            self.assertAlmostEqual(desk['yaw'], -math.pi / 2, delta=0.001)
            self.assertAlmostEqual(chair['yaw'], math.pi / 2, delta=0.001)
        windows = [item for item in furniture if item['module'] == 'of_window']
        self.assertTrue(all(item['z'] == 36.5 and abs(item['yaw'] - math.pi) < 0.001 for item in windows))
        self.assertTrue(all(item['x'] >= 85.5 for item in furniture
                            if item['module'] in ('of_meeting', 'of_pantry')))
        # 家具要真正对应注册表里的 GLB（组件缺失时运行时静默不摆——这条把它挡在数据层）。
        registry = json.loads((ASSETS / 'kit' / 'registry.json').read_text(encoding='utf-8'))
        for module in (*counts, 'of_bed'):
            self.assertIn(module, registry['modules'])
            for file in registry['modules'][module]['file'].values():
                self.assertTrue((ASSETS / 'kit' / file).exists(), file)
        bed_bounds = registry['modules']['of_bed']['bounds']
        self.assertAlmostEqual(bed_bounds['max'][0] - bed_bounds['min'][0], 2.0, delta=0.01)
        self.assertAlmostEqual(bed_bounds['max'][2] - bed_bounds['min'][2], 1.2, delta=0.01)
        self.assertEqual(bed_bounds['min'][1], 0.0)
        # 瓦片 index 与单 JSON 的 interiors 同源。
        index = json.loads((ASSETS / 'nanshan' / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index.get('interiors'), data.get('interiors'))

    def test_futian_pafc_lobby_is_grounded(self):
        # T-051：平安金融中心首层大堂。门在离最近车行道最近的一侧（西边）外 1m，不朝出生点；
        # 房间是楼底面内缩 4m 的矩形（68×68m），12m 两层通高；spawn 在门内 4m。
        data = self.data_of('futian')
        interiors = data.get('interiors') or []
        self.assertEqual(len(interiors), 4)
        interior = next(item for item in interiors if item['buildingId'] == 'way/535860513')
        building = next(item for item in data['buildings'] if item['id'] == 'way/535860513')
        footprint = Polygon(building['rings'][0])
        portal = interior['portal']
        center = Point(portal['center'][0], portal['center'][1])
        self.assertFalse(footprint.contains(center))
        self.assertAlmostEqual(footprint.distance(center), 1.0, delta=0.05)
        self.assertAlmostEqual(portal['yaw'], math.pi, delta=0.01)

        xs = [point[0] for point in building['rings'][0]]
        zs = [point[1] for point in building['rings'][0]]
        cx, cz = (min(xs) + max(xs)) / 2, (min(zs) + max(zs)) / 2
        self.assertAlmostEqual(center.x, min(xs) - 1, delta=0.01)
        self.assertAlmostEqual(center.y, cz, delta=0.01)
        # 四条边的中点外 1m 里，西边离车行道最近（portal 才是"最近路那一侧"）。
        roads = [(LineString(road['points']), road['width'])
                 for road in data['roads'] if len(road['points']) >= 2]
        def clearance(point):
            return min(Point(point).distance(line) - width / 2 for line, width in roads)
        sides = {
            '-x': (min(xs) - 1, cz), '+x': (max(xs) + 1, cz),
            '-z': (cx, min(zs) - 1), '+z': (cx, max(zs) + 1),
        }
        west = clearance(sides['-x'])
        for key, point in sides.items():
            self.assertLessEqual(west, clearance(point) + 0.01, key)

        room = interior['room']
        self.assertEqual(room['style'], 'lobby')
        self.assertEqual(room['height'], 12)
        ring = room['rings'][0]
        self.assertAlmostEqual(max(p[0] for p in ring) - min(p[0] for p in ring), 68, delta=0.01)
        self.assertAlmostEqual(max(p[1] for p in ring) - min(p[1] for p in ring), 68, delta=0.01)
        self.assertTrue(Polygon(ring).contains(Point(interior['spawn'][0], interior['spawn'][1])))
        self.assertAlmostEqual(interior['spawn'][0], 4, delta=0.01)
        self.assertAlmostEqual(interior['spawn'][1], 34, delta=0.01)
        self.assertEqual(data['provenance']['interiors']['items'][0]['face'], '-x')

    def test_futian_gangxia_room_is_grounded(self):
        # T-140：岗厦村 95398（7.7×9.4m、20m 六层楼）里的 6×7×3m 单间；门朝西侧巷子，
        # spawn 在门内 1.5m；家具只透传 of_* 模块（床/桌/椅/窗），坐标在房间内。
        data = self.data_of('futian')
        interior = next(item for item in data['interiors'] if item['buildingId'] == 'globfp:2265:95398:0')
        building = next(item for item in data['buildings'] if item['id'] == 'globfp:2265:95398:0')
        footprint = Polygon(building['rings'][0])
        portal = interior['portal']
        center = Point(portal['center'][0], portal['center'][1])
        self.assertFalse(footprint.contains(center))
        # 小楼不是矩形，bbox 外 1m 到最近墙边的距离会略大于 1m；只要 0.5–10m 且在楼外。
        self.assertGreater(footprint.distance(center), 0.5)
        self.assertLessEqual(footprint.distance(center), 10)
        self.assertAlmostEqual(portal['yaw'], math.pi, delta=0.01)
        room = interior['room']
        self.assertEqual(room['style'], 'hall')
        self.assertEqual(room['height'], 3.0)
        ring = room['rings'][0]
        self.assertAlmostEqual(max(p[0] for p in ring) - min(p[0] for p in ring), 6, delta=0.01)
        self.assertAlmostEqual(max(p[1] for p in ring) - min(p[1] for p in ring), 7, delta=0.01)
        room_polygon = Polygon(ring)
        self.assertTrue(room_polygon.contains(Point(interior['spawn'][0], interior['spawn'][1])))
        self.assertEqual(interior['spawn'], [1.5, 3.5])
        modules = {item['module'] for item in interior['furniture']}
        self.assertTrue({'of_bed', 'of_desk', 'of_chair', 'of_window'} <= modules)
        for item in interior['furniture']:
            self.assertTrue(room_polygon.contains(Point(item['x'], item['z'])), item)

    def test_futian_coco_park_interior_is_grounded(self):
        # T-076：第二个室内 COCO Park（真实商城楼 92254，9.1×20.1m、24.6m）。
        # style 只有 lobby/hall/reading/gallery，没有 mall；按任务卡用 lobby。
        data = self.data_of('futian')
        interior = next(item for item in data['interiors'] if item['buildingId'] == 'globfp:2265:92254:0')
        building = next(item for item in data['buildings'] if item['id'] == 'globfp:2265:92254:0')
        footprint = Polygon(building['rings'][0])
        center = Point(interior['portal']['center'][0], interior['portal']['center'][1])
        self.assertFalse(footprint.contains(center))
        self.assertGreater(footprint.distance(center), 0.5)
        self.assertLessEqual(footprint.distance(center), 10)
        room = interior['room']
        self.assertEqual(room['style'], 'lobby')
        self.assertEqual(room['height'], 4.0)
        ring = room['rings'][0]
        self.assertTrue(Polygon(ring).contains(Point(interior['spawn'][0], interior['spawn'][1])))
        self.assertEqual(interior['spawn'], [11.5, 9.0])
        self.assertLessEqual(max(p[0] for p in ring) - min(p[0] for p in ring), 14)
        self.assertLessEqual(max(p[1] for p in ring) - min(p[1] for p in ring), 19)

    def test_futian_civic_center_interior_is_grounded(self):
        # T-077：市民中心大屋顶下大厅（真实楼 100315，35.8×42.9m、74.3m）。
        # roomInset 4m → 28×35m；净高 18m；南侧 civic-center 候选门，spawn 在门内 1.5m。
        data = self.data_of('futian')
        interior = next(item for item in data['interiors'] if item['buildingId'] == 'globfp:2265:100315:0')
        building = next(item for item in data['buildings'] if item['id'] == 'globfp:2265:100315:0')
        footprint = Polygon(building['rings'][0])
        center = Point(interior['portal']['center'][0], interior['portal']['center'][1])
        self.assertFalse(footprint.contains(center))
        self.assertGreater(footprint.distance(center), 0.5)
        self.assertLessEqual(footprint.distance(center), 10)
        self.assertAlmostEqual(interior['portal']['yaw'], -math.pi / 2, delta=0.01)
        room = interior['room']
        self.assertEqual(room['style'], 'lobby')
        self.assertEqual(room['height'], 18.0)
        ring = room['rings'][0]
        self.assertTrue(Polygon(ring).contains(Point(interior['spawn'][0], interior['spawn'][1])))
        self.assertEqual(interior['spawn'], [14.0, 1.5])
        self.assertAlmostEqual(max(p[0] for p in ring) - min(p[0] for p in ring), 28, delta=0.01)
        self.assertAlmostEqual(max(p[1] for p in ring) - min(p[1] for p in ring), 35, delta=0.01)

    def test_facade_palette_injection_is_landmarks_only(self):
        # 参考图取色只给 override 命中的地标写 `facade`；取不到颜色就不写这个键。
        # 本用例要临时注入一张调色板重跑 futian，没请求 futian 就跳过。
        self.require('futian')
        payload = {'buildings': {
            'way/535860513': {'palette': [0.12, 0.34, 0.56], 'groundband': 5.0},
            '深圳证券交易所': {'palette': [30.6, 86.7, 142.8]},  # 0–255 口径，应归一
        }}
        path = Path(tempfile.mkdtemp()) / 'facade-palette.json'
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        # 2026-12-15 D2 档 A：futian 的前十栋会由 tower-recipes.json 另外补 facade/massing。
        # 本用例只测“palette 注入这一条通路”，关掉 recipe 生成，保持原来的精确集合断言。
        data = build_city.build_scene('futian', palette_path=path, apply_towers=False)
        facaded = {building['id']: building['facade']
                   for building in data['buildings'] if 'facade' in building}
        self.assertEqual(set(facaded), {'way/535860513', 'globfp:2265:100104:0',
                                        'globfp:2265:100105:0', 'globfp:2265:100106:0'})
        ping = facaded['way/535860513']
        self.assertEqual(ping['palette'], [0.12, 0.34, 0.56])
        self.assertEqual(ping['groundband'], 5.0)
        expected_bay = round(3.6 * (0.85 + 0.30 * (build_city.stable_hash('way/535860513') % 1000) / 1000), 2)
        self.assertEqual(ping['bay'], expected_bay)
        # 入口朝向只给"60m 内有路"的楼写：整批里至少一栋有，且角度都合法。
        yaws = [item['entranceYaw'] for item in facaded.values() if 'entranceYaw' in item]
        self.assertTrue(yaws, '朝最近道路的入口朝向应该至少给一栋')
        for yaw in yaws:
            self.assertLessEqual(abs(yaw), math.pi)
        exchange = facaded['globfp:2265:100104:0']
        self.assertAlmostEqual(exchange['palette'][0], 0.12, places=3)
        self.assertNotIn('groundband', exchange)

    def test_facade_bay_variety(self):
        # 验收：幕墙 bay 至少 4 种（按 kind 基数 + building id 抖动）。实测 futian 21 栋 21 种。
        for scene, minimum in (('futian', 8), ('nanshan', 4)):
            facades = [building['facade'] for building in self.data_of(scene)['buildings']
                       if 'facade' in building]
            bays = {facade['bay'] for facade in facades}
            self.assertGreaterEqual(len(bays), minimum, (scene, sorted(bays)))
            for facade in facades:
                self.assertTrue(0.8 <= facade['bay'] <= 12, (scene, facade))
                if 'entranceYaw' in facade:
                    self.assertLessEqual(abs(facade['entranceYaw']), math.pi)

    def test_skyline_landmarks_follow_override_locations(self):
        # 远景层：福田 2 栋（赛格 355.8 / 深业上城 388）、南山 5×5 没有、wide 2 栋
        # （大疆 211 / 前海世茂 294.5）。坐标必须由 overrides.location 投影而来，
        # 且每条都标了 approximated（裁片外没有 OSM 轮廓）。
        # 深业上城是双塔：主塔 388 / 副塔 285，按长轴两侧各偏 45m 排开（照片看不出方位）。
        expected = {'futian': {'skyline/segal', 'skyline/upperhills-main', 'skyline/upperhills-secondary'},
                    'nanshan': set(),
                    'nanshan-wide': {'skyline/dji-skycity', 'skyline/qianhai-shimao'}}
        offsets = {'skyline/upperhills-main': (-45.0, 0.0),
                   'skyline/upperhills-secondary': (45.0, 0.0)}
        for scene, ids in expected.items():
            data = self.data_of(scene)
            skyline = data.get('skylineLandmarks') or []
            self.assertEqual({item['id'] for item in skyline}, ids, scene)
            if not skyline:
                self.assertNotIn('skyline', data.get('provenance', {}), scene)
                continue
            self.assertEqual(set(data['provenance']['skyline']['approximated']), ids, scene)
            to_local = frame(SCENES[scene]['origin'])
            for item in skyline:
                self.assertTrue(item['name'] and item['height'] > 0, scene)
                self.assertTrue(all(abs(value) <= 8000 for point in item['rings'][0]
                                    for value in point), scene)
                # 中心 = 真实经纬度按本场景 origin 投影（误差 <1m）。
                lon, lat = None, None
                for entry in json.loads((HERE / 'overrides' / 'landmarks.json')
                                        .read_text(encoding='utf-8'))['buildings'] +                         json.loads((HERE / 'overrides' / 'nanshan.json')
                                   .read_text(encoding='utf-8'))['buildings']:
                    # 塔群远景的 name 带「·主塔（南塔）」后缀，按 · 前的群名找 override。
                    if entry.get('name') == item['name'].split('·')[0]:
                        lon, lat = entry['location']['lon'], entry['location']['lat']
                self.assertIsNotNone(lon, item['name'])
                x, z = to_local(lon, lat)
                dx, dz = offsets.get(item['id'], (0.0, 0.0))
                self.assertLess(math.hypot(item['center'][0] - (x + dx), item['center'][1] - (z + dz)), 1.0)

    def test_nanshan_photo_review_landmarks(self):
        self.require('futian')
        # 2026-11-23 照片复核落数据：春笋收分曲线换成 suggested（笋根外撇 1.06 / 针尖 0.04），
        # 春茧菱形网格 28 → 40 条/族。
        landmarks = self.data_of('nanshan')['landmarks']
        spring = next(landmark for landmark in landmarks if landmark['id'] == 'way/529272473')
        self.assertEqual(spring['profile'], [[0, 1.06], [24, 1.02], [100, 0.97], [200, 0.88],
                                             [300, 0.72], [360, 0.4], [392.5, 0.04]])
        shell = next(landmark for landmark in landmarks if landmark.get('kind') == 'shell')
        self.assertEqual(shell['shell']['ribs'], 40)

    def test_futian_street_fields_feed_kit(self):
        street = self.data_of('futian')['street']
        self.assertEqual(street['pavingHeight'], 0.12)
        # 福田出生点在铺装上：spawn.y 必须等于铺装顶（硬规则，不许改成 0）。
        self.assertEqual(self.data_of('futian')['spawn'][1], 0.12)
        self.assertEqual(street['canopy'], {'x': -333.1, 'z': 372.08, 'width': 7, 'depth': 16,
                                            'height': 4.2, 'label': '平安金融中心'})
        signs = [placement for placement in street['placements'] if placement['kind'] == 'sign']
        self.assertEqual([placement['label'] for placement in signs], ['福田 / 益田路'])
        # kit.ts 不读 street.signs；福田没有独立路牌，所以不写空数组冒充字段。
        self.assertNotIn('signs', street)
        self.assertEqual(len(street['paving']), 1)
        paving = Polygon(street['paving'][0][0], street['paving'][0][1:])
        self.assertTrue(paving.is_valid)
        self.assertGreater(paving.area, 2)
        for placement in street['placements']:
            point = Point(placement['x'], placement['z'])
            self.assertTrue(paving.covers(point), placement)
            required = 3 if placement['kind'] == 'tree' else 1.8 if placement['kind'] == 'bench' else 0.7
            self.assertGreater(min(point.distance(p) for p in self.polygons['futian']), required, placement)

    def test_futian_artifact_bytes_do_not_change(self):
        # 福田是已完成验收的样板街：任何生成器改动都要在这里留下"字节为什么变"的记录。
        raw = (ASSETS / SCENES['futian']['output']).read_bytes()
        # 2026-11-23 v2 身份注入：ident（assets/city/ident/futian.json，named 439 条里的
        # 397 栋落盘）+ overrides（landmarks.json：平安/深交所/卓越世纪/大百汇/能源/市民中心）
        # 让 buildings[] 多了 name/nameEn/kind/levels/massing；heightSource 多了 'osm'。
        # 同日修正市民中心大屋顶：center 改由 OSM relation/10837975 质心现算（旧值偏 900m）、
        # yaw 归 0，并删除错位置的 heightClamps（岗厦北方塔/圆塔恢复真实高度）。
        # 建筑数仍 1,230、道路仍 809、ctbuh 仍只有平安 1 栋。
        # 2026-11-23 override 名字匹配改进（match.name → entry.name → 去通名简称）：
        # 福田命中 6/12 → 10/12，+33KB（招商银行/中洲/音乐厅图书馆/MOCAPE 的 massing 与高度）。
        # 2026-11-23 双塔远景：深业上城按 towerGroup 出主塔 388 + 副塔 285 两条 skyline
        # （沿 x 各偏 ±45m，记 approximated）；futian 远景层共 3 条。
        # 2026-11-23 塔群：卓越世纪中心按 `towerGroup` + ident altNames 配到 2 号楼
        # （皇岗商务中心 250m / 57 层），1/3/4 号楼在 GloBFP 没有体块 → 只记
        # `provenance.towerGroups.unmatched`，不硬造；massing 因那是 1 号楼(280m)的
        # 形体而跳过（tiers 末段 258+冠 22=280 ≠ 250，宁可不用也不拉伸）。
        # 2026-11-23 v3.1 立面：21 栋地标写 `facade`（参考图取色 palette + kind 基数 bay
        # 的确定性抖动 + 朝最近道路的 entranceYaw）。
        # 2026-11-23 v3.3：加 `navLandmarks`（具名建筑按高度前 80 栋，约 +8.8KB）。
        # 2026-11-23 参考图 provenance 去本机绝对路径（ident/overrides 里的 C:\Users → local:workbuddy）：
        # 只有 provenance.identity.{ident,overrides}.sha256 变，长度不变，其余字段逐字段相同。
        # 2026-11-26 T-030 车道走廊净空：buildings 1233→1132，bytes 406826→391072（只动 buildings[]）。
        # 2026-11-26 T-037 步骤 3：每栋楼新增 `category`（楼型 = 楼高 + 所在分区，来自 zones/futian.json）；
        # buildings 仍 1132，bytes 391072→415382，只动 buildings[] 的 category 字段。
        # 2026-11-28 T-051：加 `interiors[]`（平安金融中心大堂，68×68×12m，西门朝最近车行道）；
        # buildings/roads 不动，bytes 415382→415951（+569 = interiors + provenance.interiors）。
        # 2026-11-28 T-140：加岗厦 6×7×3m 单间（含家具），415951→416516。
        # 2026-11-28 T-076：加 COCO Park 室内，416516→416800。
        # 2026-11-28 T-077：加市民中心 18m 大厅，416800→417089。
        # 2026-12-11 W-036：ident 重生成（734cf67 让 ident 从 1233 条对齐到 1132 栋）+ 人工
        # podium 例外（95407 大百汇裙房碎片不继承塔高）。变化：95407 保持 93.9m/estimate 但
        # 继承名字「深圳中心·大百汇广场」+ OSM rings + kind=office；51602 继承「天元阁」/
        # residential + OSM rings；provenance.identity.ident 的 sha256/entries(1233→1132)/
        # matched(478→474) 变。heightSources 分布不变（estimate 1016/osm 111/ctbuh 1/override 4）。
        # tall(≥100m) 仍 110。bytes 417089→417335（+246，含 95407/51602 名字与 rings、ident provenance）。
        # 2026-12-15 D2 档 A（试点）：前十栋地标级高楼补“配方化” massing/facade（tower-recipes.json）。
        #   只动 buildings[] 的 8 栋（6 栋加 massing、4 栋加 facade，2 栋两者都有）与
        #   provenance.towerRecipe；roads/street/interiors/landmarks/navLandmarks/counts 逐字段不变。
        #   `apply_towers=False` 重烘与 417335 / 53acb85b… 逐字节相同（见 tmp 校验脚本）。
        #   bytes 417335→420421（+3086）。这是设计内变更，不是数据回归。
        self.assertEqual(len(raw), 420421)
        self.assertEqual(hashlib.sha256(raw).hexdigest(),
                         '7e1adf1c82e4c295e54b00aa4ab4d173d6213a909769c9cab3598d81274d97ce')

    def test_futian_buildings_have_zone_category(self):
        # T-037 步骤 3：分区楼型写进每栋楼（楼高 + 所在分区）。
        data = self.data_of('futian')
        allowed = {'tower', 'office', 'residential', 'urban_village', 'industrial', 'civic', 'landmark', 'generic'}
        missing = [building['id'] for building in data['buildings'] if building.get('category') not in allowed]
        self.assertEqual(missing, [])
        counts = {}
        for building in data['buildings']:
            counts[building['category']] = counts.get(building['category'], 0) + 1
        self.assertEqual(counts, {'tower': 217, 'office': 434, 'residential': 260,
                                  'urban_village': 63, 'civic': 6, 'generic': 152})
        # ≥100m 的 110 栋里 106 栋是 tower（另 4 栋在住宅/公园分区，按规则保持住宅/通用）
        tall = [building for building in data['buildings'] if (building.get('height') or 0) >= 100]
        self.assertEqual(len(tall), 110)
        self.assertEqual(sum(1 for building in tall if building['category'] == 'tower'), 106)
        # 平安金融中心（286m）在 CBD，必须是 tower
        pafc = [building for building in data['buildings'] if (building.get('name') or '').startswith('平安金融中心')]
        self.assertTrue(pafc)
        self.assertEqual(pafc[0]['category'], 'tower')

        # 住宅分区里的 ≥65m 楼也保持 residential（用 zones 复算样本）
        import json as _json
        from zones import assign_buildings
        zones = _json.loads((WORLD / 'assets' / 'city' / 'zones' / 'futian.json').read_text(encoding='utf-8'))['zones']
        zone_type = {zone['id']: zone['type'] for zone in zones}
        assignment = assign_buildings({'buildings': data['buildings']}, zones)
        checked = 0
        for index, building in enumerate(data['buildings']):
            zone = zone_type.get(assignment.get(index))
            if zone in ('new_residential', 'old_residential') and (building.get('height') or 0) >= 65:
                self.assertEqual(building['category'], 'residential', building['id'])
                checked += 1
        self.assertGreater(checked, 0)

    def test_nanshan_is_the_5x5_sample(self):
        data = self.data_of('nanshan')
        self.assertEqual(SCENES['nanshan']['bbox'], (113.915, 22.505, 113.965, 22.555))
        self.assertEqual(data['origin'], [113.940, 22.530])
        width = data['bounds'][2] - data['bounds'][0]
        height = data['bounds'][3] - data['bounds'][1]
        # bbox 是 0.05°×0.05°：在这个纬度是 5,143.7m × 5,536.9m，不是几何的 5.0×5.0km。
        self.assertAlmostEqual(width, 5143.7, delta=0.5)
        self.assertAlmostEqual(height, 5536.88, delta=0.5)
        # T-030 车道净空：12202 → 11524（剔除 678 / 裁剪 470 / 保护 318 不动）
        self.assertEqual(len(data['buildings']), 11524)
        self.assertEqual(len(data['roads']), 4558)
        # 扩张而不是换位置：上一版 3.1×4.4km 样区（含更早的 2×2km）必须完整包含。
        to_local = frame(data['origin'])
        for west, south, east, north in ((113.930, 22.512, 113.960, 22.552),
                                         (113.937, 22.533, 113.957, 22.551)):
            for lon in (west, east):
                for lat in (south, north):
                    x, z = to_local(lon, lat)
                    self.assertTrue(data['bounds'][0] < x < data['bounds'][2], (lon, lat))
                    self.assertTrue(data['bounds'][1] < z < data['bounds'][3], (lon, lat))

    def test_nanshan_landmark_is_chun_sun(self):
        data = self.data_of('nanshan')
        # 福田的单数 landmark 字段不属于南山；南山只用 landmarks 列表。
        self.assertNotIn('landmark', data)
        # 顺序是契约：landmarks[0] 是春笋（main.ts 用 landmarks[0] 定出生朝向），
        # 春茧壳体与腾讯滨海连廊只能追加在它后面。
        self.assertEqual(len(data['landmarks']), 3)
        self.assertEqual([landmark['id'] for landmark in data['landmarks']],
                         ['way/529272473', 'shell/spring-cocoon', 'towers/tencent-seafront'])
        landmark = data['landmarks'][0]
        self.assertEqual(landmark['id'], 'way/529272473')
        self.assertEqual(landmark['name'], '春笋（中国华润大厦）')
        self.assertEqual(landmark['height'], 392.5)
        self.assertNotIn('kind', landmark)
        self.assertEqual(landmark['profile'], [[0, 1.06], [24, 1.02], [100, 0.97], [200, 0.88],
                                               [300, 0.72], [360, 0.40], [392.5, 0.04]])
        heights = [point[0] for point in landmark['profile']]
        self.assertEqual(heights, sorted(set(heights)))
        towers = [(building, polygon) for building, polygon in zip(data['buildings'], self.polygons['nanshan'])
                  if building['heightSource'] == 'ctbuh']
        self.assertEqual([building['id'] for building, _ in towers], ['way/529272473'])
        self.assertEqual(towers[0][0]['height'], 392.5)
        tower = towers[0][1]
        for building, polygon in zip(data['buildings'], self.polygons['nanshan']):
            if building['id'] == landmark['id']:
                continue
            self.assertLess(polygon.intersection(tower).area, 0.5, building['id'])

    def test_nanshan_shell_landmark_covers_both_halls(self):
        """春茧壳体：中心/半轴由两馆轮廓算出（不手填），遮住两馆整块矩形。"""
        data = self.data_of('nanshan')
        shell = next(landmark for landmark in data['landmarks'] if landmark.get('kind') == 'shell')
        self.assertEqual(shell['id'], 'shell/spring-cocoon')
        self.assertEqual(shell['height'], 40)
        # 壳体没有楼体：不写 profile、也不对应任何 building（计数不受影响）。
        self.assertNotIn('profile', shell)
        self.assertNotIn(shell['id'], {building['id'] for building in data['buildings']})
        halls = [building for building in data['buildings']
                 if building['id'] in ('way/665408865', 'way/665408866')]
        self.assertEqual(len(halls), 2)
        points = [point for hall in halls for ring in hall['rings'] for point in ring]
        xs = [point[0] for point in points]
        zs = [point[1] for point in points]
        params = shell['shell']
        self.assertEqual(params['height'], 40)
        # 半轴：2 族交叉肋条，条数在任务区间内（2026-11-23 照片复核 28 → 40，
        # data.ts 的 ribs 上限是 64，这里守"比 24 密、不超过 48"的视觉区间）。
        self.assertGreaterEqual(params['ribs'], 24)
        self.assertLessEqual(params['ribs'], 48)
        center = params['center']
        radii = params['radii']
        self.assertAlmostEqual(center[0], (min(xs) + max(xs)) / 2, delta=0.02)
        self.assertAlmostEqual(center[1], (min(zs) + max(zs)) / 2, delta=0.02)
        # 两馆每个轮廓点都在椭圆内（壳"盖住两馆"这个前提不能只写在注释里）。
        for x, z in points:
            dx = (x - center[0]) / radii[0]
            dz = (z - center[1]) / radii[1]
            self.assertLessEqual(dx * dx + dz * dz, 1.0, (x, z))
        # 覆盖整块矩形的最小半轴是 半边长×√2：不能比它小，也不该大出去太多。
        self.assertAlmostEqual(radii[0], (max(xs) - min(xs)) / 2 * math.sqrt(2), delta=2.0)
        self.assertAlmostEqual(radii[1], (max(zs) - min(zs)) / 2 * math.sqrt(2), delta=2.0)
        # 壳内只有这两栋：别的楼一旦落进椭圆，LOD0 隐藏规则就会误伤（city.test.ts 也锁着）。
        for building, polygon in zip(data['buildings'], self.polygons['nanshan']):
            if building['id'] in ('way/665408865', 'way/665408866'):
                continue
            for x, z in (point for ring in building['rings'] for point in ring):
                dx = (x - center[0]) / radii[0]
                dz = (z - center[1]) / radii[1]
                self.assertGreater(dx * dx + dz * dz, 1.0, building['id'])

    def test_nanshan_bridges_follow_the_two_towers(self):
        """腾讯滨海三座连廊：楼层区间来自公开资料，端点/跨度由两塔真实轮廓决定。"""
        data = self.data_of('nanshan')
        towers = next(landmark for landmark in data['landmarks'] if landmark.get('kind') == 'towers')
        self.assertEqual(towers['id'], 'towers/tencent-seafront')
        # 三座桥的名字与楼层来自公开资料（同济院项目页 + 维基百科），不许随手改。
        self.assertEqual([bridge['name'] for bridge in towers['bridges']],
                         ['文化连接层', '健康连接层', '知识连接层'])
        self.assertEqual([bridge['floors'] for bridge in towers['bridges']],
                         [[3, 5], [22, 25], [35, 37]])
        buildings = {building['id']: building for building in data['buildings']}
        ends = {end['id']: end for end in towers['ends']}
        # 两端就是已存在的两栋普通建筑（不是新增体块、不改计数）。
        self.assertEqual(set(ends), {'way/694152192', 'way/694152193'})
        # T-030 车道净空：12202 → 11524（剔除 678 / 裁剪 470 / 保护 318 不动）
        self.assertEqual(len(data['buildings']), 11524)
        for building_id, end in ends.items():
            self.assertEqual(end['rings'], buildings[building_id]['rings'])
            self.assertEqual(end['height'], buildings[building_id]['height'])
            self.assertEqual(end['name'], buildings[building_id]['name'])
        # 楼层数来自 OSM building:levels：桥高按真实层高换算，不能按 4.9m 通用层高反推。
        self.assertEqual(ends['way/694152192']['levels'], 50)
        self.assertEqual(ends['way/694152193']['levels'], 38)
        # 连廊不是建筑、也不是收分塔：没有 profile，不进 landmarks 的"核验塔"口径。
        self.assertNotIn('profile', towers)
        self.assertNotIn(towers['id'], buildings)
        # 两塔中心相距 72.19m、沿中心轴净跨 42.02m（实测），桥必须真的跨在两者之间。
        south = ends['way/694152192']
        north = ends['way/694152193']
        cs = (sum(p[0] for p in south['rings'][0]) / len(south['rings'][0]),
              sum(p[1] for p in south['rings'][0]) / len(south['rings'][0]))
        cn = (sum(p[0] for p in north['rings'][0]) / len(north['rings'][0]),
              sum(p[1] for p in north['rings'][0]) / len(north['rings'][0]))
        distance = math.hypot(cn[0] - cs[0], cn[1] - cs[1])
        self.assertAlmostEqual(distance, 72.19, delta=0.5)

    def test_nanshan_spring_cocoon_is_ordinary_massing(self):
        data = self.data_of('nanshan')
        landmark_ids = {landmark['id'] for landmark in data['landmarks']}
        buildings = {building['id']: building for building in data['buildings']}
        # OSM building=stadium 轮廓 + OSM height=40：当普通体块，绝不进 landmarks
        # （landmark 会按 profile 收分并加竖向构件，体育馆是壳体）。
        for building_id, name, area in (('way/665408865', '深圳湾体育馆', 19275.7),
                                        ('way/665408866', '深圳湾游泳馆', 13176.4)):
            self.assertIn(building_id, buildings)
            building = buildings[building_id]
            self.assertNotIn(building_id, landmark_ids)
            self.assertIn(name, building['name'])
            self.assertEqual(building['height'], 40)
            self.assertEqual(building['heightSource'], 'estimate')
            polygon = Polygon(building['rings'][0], building['rings'][1:])
            self.assertTrue(polygon.is_valid)
            self.assertAlmostEqual(polygon.area, area, delta=1.0)
        footprints = [Polygon(buildings[i]['rings'][0], buildings[i]['rings'][1:])
                      for i in ('way/665408865', 'way/665408866')]
        for building, polygon in zip(data['buildings'], self.polygons['nanshan']):
            if building['id'] in ('way/665408865', 'way/665408866'):
                continue
            for footprint in footprints:
                # 与 GloBFP 无重复：春茧轮廓上不许压着别的体块（GloBFP 本来就没有）。
                self.assertLess(polygon.intersection(footprint).area, 0.5, building['id'])

    def test_nanshan_tencent_towers_are_ordinary_massing(self):
        data = self.data_of('nanshan')
        landmark_ids = {landmark['id'] for landmark in data['landmarks']}
        buildings = {building['id']: building for building in data['buildings']}
        # 任务书按 name~"腾讯|Tencent|滨海" 查不到：OSM 把双塔命名成"南塔/北塔"
        # （way/694152192 / 694152193，场地 way/737149477 name=腾讯滨海大厦）。
        for building_id, tower, height, area in (('way/694152192', '南塔', 245.8, 3043.2),
                                                 ('way/694152193', '北塔', 194.8, 2395.9)):
            self.assertIn(building_id, buildings)
            building = buildings[building_id]
            self.assertNotIn(building_id, landmark_ids)
            self.assertIn('腾讯滨海大厦', building['name'])
            self.assertIn(tower, building['name'])
            self.assertEqual(building['height'], height)
            self.assertEqual(building['heightSource'], 'estimate')
            polygon = Polygon(building['rings'][0], building['rings'][1:])
            self.assertTrue(polygon.is_valid)
            self.assertAlmostEqual(polygon.area, area, delta=1.0)
        footprints = [Polygon(buildings[i]['rings'][0], buildings[i]['rings'][1:])
                      for i in ('way/694152192', 'way/694152193')]
        for building, polygon in zip(data['buildings'], self.polygons['nanshan']):
            if building['id'] in ('way/694152192', 'way/694152193'):
                continue
            for footprint in footprints:
                # GloBFP 在双塔处只给 71–104m 且轮廓错位：重叠部分已替换/裁剪，不许再叠。
                self.assertLess(polygon.intersection(footprint).area, 0.5, building['id'])
        replaced = {'globfp:2265:33960:0', 'globfp:2265:33961:0',
                    'globfp:2265:33962:0', 'globfp:2265:33995:0'}
        self.assertFalse(replaced & set(buildings), '被替换的 GloBFP 体量不该留在数据里')
        cleaning = data['cleaning']
        self.assertEqual(cleaning['globfpFeaturesReplacedByExtraBuildings'], 4)
        self.assertEqual(cleaning['globfpFeaturesClippedByExtraBuildings'], 2)
        # 春笋地标本身没有裁到任何 GloBFP 体量（两条补充建筑线各记各的）。
        self.assertEqual(cleaning['globfpFeaturesClippedByLandmark'], 0)

    def test_nanshan_tiles_match_the_single_json(self):
        data = self.data_of('nanshan')
        tile_dir = ASSETS / 'nanshan'
        index = json.loads((tile_dir / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index['version'], 3)
        self.assertEqual(index['tileSize'], 1000.0)
        self.assertEqual(index['counts'],
                         {'buildings': len(data['buildings']), 'roads': len(data['roads'])})
        self.assertEqual(index['bounds'], data['bounds'])
        self.assertEqual(index['spawn'], data['spawn'])
        self.assertEqual(len(index['tiles']), 32)
        buildings = 0
        roads = 0
        seen_ids = set()
        payloads = {}
        for entry in index['tiles']:
            payload = json.loads((tile_dir / entry['file']).read_text(encoding='utf-8'))
            payloads[entry['id']] = payload
            self.assertEqual(entry['counts'],
                             {'buildings': len(payload['buildings']), 'roads': len(payload['roads'])},
                             entry['id'])
            self.assertTrue(payload['buildings'] or payload['roads'], entry['id'])
            buildings += len(payload['buildings'])
            roads += len(payload['roads'])
            for building in payload['buildings']:
                self.assertNotIn(building['id'], seen_ids, building['id'])
                seen_ids.add(building['id'])
        # 瓦片 counts 相加 = index counts = 单 JSON 的 buildings/roads。
        self.assertEqual(buildings, index['counts']['buildings'])
        self.assertEqual(roads, index['counts']['roads'])
        # 切分只换文件，不丢不复制：瓦片里的建筑 id 集合与单 JSON 完全相同。
        self.assertEqual(seen_ids, {building['id'] for building in data['buildings']})
        single = {building['id']: building for building in data['buildings']}
        for building_id in ('way/665408865', 'way/665408866', 'way/694152192', 'way/694152193'):
            hits = [key for key, payload in payloads.items()
                    if any(building['id'] == building_id for building in payload['buildings'])]
            self.assertEqual(len(hits), 1, building_id)
            tile_building = next(building for building in payloads[hits[0]]['buildings']
                                 if building['id'] == building_id)
            self.assertEqual(tile_building, single[building_id])
        # index 的地标带 rings（瓦片路径靠它建收分塔），与单 JSON 的春笋体块一致。
        self.assertEqual([landmark['id'] for landmark in index['landmarks']],
                         ['way/529272473', 'shell/spring-cocoon', 'towers/tencent-seafront'])
        self.assertEqual(index['landmarks'][0]['rings'], single['way/529272473']['rings'])
        # 壳体没有轮廓（不是建筑）：index 条目与单 JSON 逐字相同，且不带 rings。
        shell = next(landmark for landmark in index['landmarks'] if landmark.get('kind') == 'shell')
        self.assertNotIn('rings', shell)
        self.assertEqual(shell, next(landmark for landmark in data['landmarks'] if landmark.get('kind') == 'shell'))
        # 连廊地标在 index 里必须逐字保留 bridges/ends：瓦片路径没有逐楼清单，
        # 少了 ends 就等于瓦片模式没有桥（`shallowLandmark` 漏字段会静默失效）。
        bridges = next(landmark for landmark in index['landmarks'] if landmark.get('kind') == 'towers')
        self.assertEqual(bridges, next(landmark for landmark in data['landmarks']
                                       if landmark.get('kind') == 'towers'))
        self.assertNotIn('rings', bridges)

    def test_nanshan_water_stays_south_of_the_sample(self):
        data = self.data_of('nanshan')
        water = data['water']
        self.assertEqual(water['level'], -0.1)
        self.assertEqual(len(water['rings']), 1)
        ring = water['rings'][0]
        self.assertGreaterEqual(len(ring), 3)
        self.assertTrue(Polygon(ring).is_valid)
        xmin, _, xmax, zmax = data['bounds']
        # 北沿贴样区南边界：水面不盖住道路/建筑（data.ts 也约定它不参与碰撞）。
        self.assertTrue(all(z >= zmax - 0.01 for _, z in ring), ring)
        self.assertLessEqual(min(x for x, _ in ring), xmin - 2000)
        self.assertGreaterEqual(max(x for x, _ in ring), xmax + 2000)
        self.assertTrue(all(abs(value) <= 5000 for point in ring for value in point), ring)

    def test_nanshan_street_placements_are_trees_and_lamps(self):
        data = self.data_of('nanshan')
        street = data['street']
        self.assertEqual(street['pavingHeight'], 0.12)
        self.assertEqual(street['paving'], [])
        self.assertNotIn('canopy', street)
        self.assertNotIn('signs', street)
        placements = street['placements']
        # autoPlacements.target = 160（2026-11-24 桌面档加密度）：主路候选足够时正好 160。
        self.assertTrue(140 <= len(placements) <= 200, len(placements))
        self.assertEqual({placement['kind'] for placement in placements}, {'tree', 'lamp'})
        self.assertEqual({placement['yaw'] for placement in placements}, {0})
        xmin, zmin, xmax, zmax = data['bounds']
        spawn = Point(data['spawn'][0], data['spawn'][2])
        for placement in placements:
            point = Point(placement['x'], placement['z'])
            self.assertTrue(xmin < point.x < xmax and zmin < point.y < zmax, placement)
            required = 3 if placement['kind'] == 'tree' else 0.7
            self.assertGreater(min(point.distance(polygon) for polygon in self.polygons['nanshan']),
                               required, placement)
            # 沿 spawn 附近主路：autoPlacements.radius=700（2026-11-24 桌面档加密度），
            # 摆放点由道路几何决定（沿道路采样可越过半径端点），最远不超过半径 + 250m。
            self.assertLess(point.distance(spawn), 950, placement)

    def test_nanshan_spawn_follows_the_configured_point(self):
        data = self.data_of('nanshan')
        to_local = frame(SCENES['nanshan']['origin'])
        # 南山 v3 仍用固定点（人才公园北缘）：能同时看到春笋与开阔公园，且离楼墙 442m。
        # 若以后改回 spawnHint 搜索，再走 300m 半径的宽松断言。
        configured = SCENES['nanshan'].get('spawn') or SCENES['nanshan'].get('spawnHint')
        self.assertIsNotNone(configured)
        target_x, target_z = to_local(*configured)
        distance = math.hypot(data['spawn'][0] - target_x, data['spawn'][2] - target_z)
        limit = 5 if SCENES['nanshan'].get('spawn') else 300
        self.assertLess(distance, limit, distance)
        self.assertEqual(data['spawn'][1], 0)

    # --- 南山 wide（8×8 全区，按行政边界裁） ---

    def test_nanshan_wide_is_the_8x8_frame(self):
        self.require('nanshan')
        data = self.data_of(WIDE)
        config = SCENES[WIDE]
        self.assertEqual(config['bbox'], (113.900, 22.490, 113.980, 22.570))
        self.assertEqual(config['origin'], (113.940, 22.530))
        self.assertEqual(data['origin'], [113.940, 22.530])
        # 8×8 外框在这个纬度是 8,229.9m × 8,859.0m（不是几何的 8.0×8.0km）。
        xmin, zmin, xmax, zmax = data['bounds']
        self.assertAlmostEqual(xmax - xmin, 8229.92, delta=0.5)
        self.assertAlmostEqual(zmax - zmin, 8859.0, delta=0.5)
        self.assertEqual(len(data['buildings']), 27311)
        self.assertEqual(len(data['roads']), 7842)
        # 单 JSON 超过 data.ts 的 20k 上限：这一版只作切分输入，不做运行时 fallback。
        self.assertGreater(len(data['buildings']), 20000)
        self.assertTrue(config.get('tileOnly'))
        # 扩张而不是换位置：5×5 样区的 bounds 必须完整落在 8×8 外框内（两者 origin 相同）。
        five = self.data_of('nanshan')
        self.assertLessEqual(xmin, five['bounds'][0])
        self.assertLessEqual(zmin, five['bounds'][1])
        self.assertGreaterEqual(xmax, five['bounds'][2])
        self.assertGreaterEqual(zmax, five['bounds'][3])
        # spawn 仍是 5×5 的同一个经纬度（人才公园北缘），且站在陆地上。
        to_local = frame(config['origin'])
        target_x, target_z = to_local(*config['spawn'])
        self.assertLess(math.hypot(data['spawn'][0] - target_x, data['spawn'][2] - target_z), 5)
        self.assertEqual(data['spawn'][1], 0)
        water = unary_union([Polygon(ring) for ring in data['water']['rings']])
        self.assertFalse(water.contains(Point(data['spawn'][0], data['spawn'][2])))

    def test_nanshan_wide_is_clipped_to_the_district(self):
        data = self.data_of(WIDE)
        admin = boundary_local().buffer(0.5)
        frame_box = box(*data['bounds']).buffer(0.5)
        for building, polygon in zip(data['buildings'], self.polygons[WIDE]):
            # 轮廓在外框内（切瓦片网格与 data.ts 的 5000m 上限都靠它）……
            self.assertTrue(frame_box.covers(polygon), building['id'])
            # ……同时轮廓中心在行政区边界内（宝安一侧被裁掉，不是只裁矩形）。
            self.assertTrue(admin.covers(polygon.centroid), building['id'])
        prepared = prep(admin)
        checked = 0
        for road in data['roads']:
            for x, z in road['points']:
                self.assertTrue(prepared.contains(Point(x, z)), (road['id'], x, z))
                checked += 1
        self.assertGreater(checked, 50000)
        # 边界裁掉多少要能从 cleaning 直接读出来（1,475 栋宝安体量）。
        self.assertEqual(data['cleaning']['globfpFeaturesOutsideBoundary'], 1475)

    def test_nanshan_wide_excludes_baoan_samples(self):
        self.require('nanshan')
        data = self.data_of(WIDE)
        admin = boundary_local()
        frame_box = box(*data['bounds'])
        to_local = frame(SCENES[WIDE]['origin'])
        polygons = self.polygons[WIDE]
        tree = STRtree(polygons)
        for name, (lon, lat) in BAOAN_SAMPLES.items():
            point = Point(*to_local(lon, lat))
            # 前提：样本在 8×8 外框内、但不在南山区边界内（否则这条断言是空转）。
            self.assertTrue(frame_box.contains(point), name)
            self.assertFalse(admin.contains(point), name)
            # 样本点不许压在任何楼底下（边界内 1m 都不行）。
            hits = [polygons[int(index)] for index in tree.query(point.buffer(1.0))]
            self.assertEqual(hits, [], name)
            # 反证：样本 600m 内确实有南山区的楼（距离 160–400m），不是"这片本来没数据"。
            self.assertTrue([polygons[int(index)] for index in tree.query(point.buffer(600.0))], name)

    def test_nanshan_wide_keeps_the_landmarks_and_extra_buildings(self):
        data = self.data_of(WIDE)
        five = self.data_of('nanshan')
        self.assertNotIn('landmark', data)
        self.assertEqual([landmark['id'] for landmark in data['landmarks']],
                         ['way/529272473', 'shell/spring-cocoon', 'towers/tencent-seafront'])
        # 地标配置是同一份常量：两代场景的地标高度/收分曲线（以及壳体参数/连廊）逐点相同。
        self.assertEqual(data['landmarks'][0], five['landmarks'][0])
        self.assertEqual(data['landmarks'][1], five['landmarks'][1])
        self.assertEqual(data['landmarks'][2], five['landmarks'][2])
        buildings = {building['id']: building for building in data['buildings']}
        five_buildings = {building['id']: building for building in five['buildings']}
        # 春笋轮廓没被边界裁到（它在外框内部）：与 5×5 逐点相同。
        # 2026-11-27 T-057：5×5 已注入分区楼型（buildings[].category），wide 按任务要求**不动**
        # （它是切分输入，写楼型另开任务）。所以这条只比几何/高度等字段，category 不进"没被裁"的合同；
        # 旧 → 新：整栋 dict 相等 → 去掉 category 后逐字段相等。
        without_category = lambda building: {key: value for key, value in building.items() if key != 'category'}
        self.assertEqual(without_category(buildings['way/529272473']), without_category(five_buildings['way/529272473']))
        self.assertEqual([building['id'] for building in data['buildings']
                          if building['heightSource'] == 'ctbuh'], ['way/529272473'])
        for building_id, height in (('way/665408865', 40), ('way/665408866', 40),
                                    ('way/694152192', 245.8), ('way/694152193', 194.8)):
            self.assertIn(building_id, buildings)
            self.assertEqual(buildings[building_id]['height'], height)
            self.assertEqual(buildings[building_id]['heightSource'], 'estimate')
        self.assertEqual(data['cleaning']['globfpFeaturesReplacedByExtraBuildings'], 4)
        self.assertEqual(data['cleaning']['globfpFeaturesClippedByExtraBuildings'], 2)

    def test_nanshan_wide_water_follows_the_coastline(self):
        data = self.data_of(WIDE)
        water = data['water']
        self.assertEqual(water['level'], -0.1)
        self.assertEqual(len(water['rings']), 1)
        ring = water['rings'][0]
        polygon = Polygon(ring)
        self.assertTrue(polygon.is_valid)
        # 深圳湾在 8×8 外框内的水面约 11.2km²；5×5 那种矩形板只有外框南沿之外的一条。
        self.assertGreater(polygon.area, 10_000_000)
        xmin, zmin, xmax, zmax = data['bounds']
        self.assertAlmostEqual(max(z for _, z in ring), zmax, delta=0.01)
        self.assertTrue(all(xmin - 0.01 <= x <= xmax + 0.01 for x, _ in ring))
        # 只渲染不碰撞：出生点与任何一栋楼都不在水里。
        self.assertFalse(polygon.contains(Point(data['spawn'][0], data['spawn'][2])))
        self.assertFalse(any(polygon.contains(footprint.centroid) for footprint in self.polygons[WIDE]))

    def test_nanshan_wide_tiles_match_and_check(self):
        data = self.data_of(WIDE)
        tile_dir = ASSETS / WIDE
        index = json.loads((tile_dir / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(index['version'], 3)
        self.assertEqual(index['scene'], WIDE)
        self.assertEqual(index['tileSize'], 1000.0)
        self.assertEqual(index['counts'],
                         {'buildings': len(data['buildings']), 'roads': len(data['roads'])})
        self.assertEqual(index['bounds'], data['bounds'])
        self.assertEqual(index['spawn'], data['spawn'])
        self.assertEqual(len(index['tiles']), 70)
        buildings = 0
        roads = 0
        seen_ids = set()
        payloads = {}
        for entry in index['tiles']:
            payload = json.loads((tile_dir / entry['file']).read_text(encoding='utf-8'))
            payloads[entry['id']] = payload
            self.assertEqual(entry['counts'],
                             {'buildings': len(payload['buildings']), 'roads': len(payload['roads'])},
                             entry['id'])
            self.assertTrue(payload['buildings'] or payload['roads'], entry['id'])
            buildings += len(payload['buildings'])
            roads += len(payload['roads'])
            for building in payload['buildings']:
                self.assertNotIn(building['id'], seen_ids, building['id'])
                seen_ids.add(building['id'])
        self.assertEqual(buildings, index['counts']['buildings'])
        self.assertEqual(roads, index['counts']['roads'])
        self.assertEqual(seen_ids, {building['id'] for building in data['buildings']})
        single = {building['id']: building for building in data['buildings']}
        for building_id in ('way/529272473', 'way/665408865', 'way/665408866',
                            'way/694152192', 'way/694152193'):
            hits = [key for key, payload in payloads.items()
                    if any(building['id'] == building_id for building in payload['buildings'])]
            self.assertEqual(len(hits), 1, building_id)
            tile_building = next(building for building in payloads[hits[0]]['buildings']
                                 if building['id'] == building_id)
            self.assertEqual(tile_building, single[building_id])
        self.assertEqual([landmark['id'] for landmark in index['landmarks']],
                         ['way/529272473', 'shell/spring-cocoon', 'towers/tencent-seafront'])
        self.assertEqual(index['landmarks'][0]['rings'], single['way/529272473']['rings'])
        # 壳体条目在宽区也照旧没有 rings（它不是建筑，8×8 边界裁剪与它无关）。
        self.assertNotIn('rings', index['landmarks'][1])
        self.assertEqual(index['landmarks'][1]['shell'], data['landmarks'][1]['shell'])
        # 连廊条目同样逐字进索引（宽区与 5×5 是同一份地标常量）。
        self.assertEqual(index['landmarks'][2], data['landmarks'][2])
        # 任务书的瓦片自检：--check 必须能在不重建的情况下核对 counts。
        result = subprocess.run([sys.executable, str(HERE / 'split_tiles.py'), '--scene', WIDE, '--check'],
                                cwd=str(HERE), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertTrue(report['ok'])
        self.assertEqual(report['tiles'], 70)
        self.assertEqual(report['buildings'], index['counts']['buildings'])
        self.assertEqual(report['roads'], index['counts']['roads'])

    def test_nanshan_wide_boundary_provenance_and_attribution(self):
        data = self.data_of(WIDE)
        provenance = data['provenance']['boundary']
        path = HERE / 'source' / provenance['file']
        self.assertTrue(path.is_file(), path)
        self.assertEqual(provenance['sha256'], _sha256_lf(path))
        self.assertEqual(provenance['osmRelation'], 'relation/5664195')
        self.assertIn('ODbL', provenance['licence'])
        self.assertIn('boundaryEvidence', data['provenance'])
        labels = ' '.join(entry['label'] for entry in data['attribution'])
        self.assertIn('CC BY 4.0', labels)
        self.assertIn('ODbL', labels)
        self.assertIn('relation/5664195', labels)
        self.assertIn('392.5', labels)
        self.assertIn('南山区行政边界', data['note'])
        self.assertLessEqual(len(data['note']), 200)

    def test_existing_scene_bytes_do_not_change(self):
        # 已验收场景的字节合同：任何改动都要在这里写清"为什么变"。
        # 2026-11-22 春茧壳体：landmarks[] 追加一条 `kind: 'shell'`。
        # 2026-11-22 腾讯滨海连廊：landmarks[] 再追加 `kind: 'towers'`（含 bridges/ends）。
        # 2026-11-23 v2 身份注入：nanshan 的 GloBFP 体块从 ident（12,194 条里命中 4,278）
        # 与 overrides（landmarks.json + nanshan.json，命中 4 条）拿到 name/nameEn/kind/
        # levels/massing；heightSource 新增 'osm'；landmark/extraBuildings 的高度与名字
        # 仍以场景配置为准（override 只补空字段）。瓦片随单 JSON 同一次生成重建。
        # 2026-11-23 照片复核落数据：春笋 profile 换成 suggested（笋根外撇 1.06、针尖 0.04）、
        # 春茧 ribs 28 → 40（菱形网格更密）。landmarks[] 两条因此变长。
        nanshan = (ASSETS / SCENES['nanshan']['output']).read_bytes()
        # 2026-11-23 v3.2：南山加一条 `interiors[]`（春笋首层大堂，口袋房间试点）。
        # 2026-11-23 v3.3：加 `navLandmarks`（+8.4KB；index 同步带同一份）。
        # 2026-11-23 参考图 provenance 去本机绝对路径：ident/*.json 与 overrides/landmarks.json 的
        # `C:\Users\...` 改为 `local:workbuddy/...`（公开快照守卫禁止本机路径）。只有
        # `provenance.identity.{ident,overrides}.sha256` 变，字节长度不变，其余字段逐字段相同。
        # 2026-11-24 春笋显式 massing（spire/fin/roofMast 压掉 hash 附加件）+ 汉京斜冠 30→55m、
        # tiers 顶 320→295、竖肋 10×0.9m：只有这两栋所在瓦片变化，长度 +226B。
        # 2026-11-24 elevated（P1）：nanshan 起输出 120 条高架/隧道（桥面/桥墩纯视觉），
        # 单 JSON + index 同步（瓦片 payload 不带）；这一版 +23.5KB。
        # 2026-11-26 T-030 车道走廊净空：buildings 12202→11524，bytes 3660602→3537172；瓦片同步重建。
        # 2026-11-26 T-045（haiku-1）：出生点从人才公园北缘移到 (-1082.6,1799.5) 的街区路口（spawn 字段 +
        # 顶部 spawn 净空元数据变化；buildings/roads/其它字段逐字段相同），bytes 3537172→3537495；index.json 同步。
        # 2026-11-27 T-057：分区楼型写进南山（zones/nanshan.json 已验收）——**只动 buildings[].category**，
        # 与福田 T-037 同一口径；11,524 栋逐个核对过：id/顺序/其余字段逐字段相同，32 片瓦片同步重建，
        # index.json 的 counts 不变。bytes 3537495→3806090（+268,595 = 每栋一个 category 字符串）。
        # 2026-11-28 T-139：南山 interiors 从 1 条变 2 条（腾讯滨海南塔一层开放办公区：88×37m、
        # 层高 4.2、28 件 of_ 家具），provenance.interiors.note 多一句 furniture[] 说明；
        # buildings/roads/瓦片 payload 逐字段不变，index.json 同步。bytes 3806090→3808003（+1,913）。
        # 2026-11-28 T-139 返工：28→40 件家具（2×6 工位、北墙 12 扇落地窗），只改 interiors；
        # buildings/roads/瓦片 payload 仍逐字段不变。bytes 3808003→3808649（+646）。
        # 同日看图提亮：窗 12→24 扇、家具 40→52 件，仍只改 interiors。bytes 3808649→3809295（+646）。
        # 继续提亮：窗 24→38 扇（电梯厅留空），单窗 10→4 三角；家具 52→66 件。
        # bytes 3809295→3810051（+756），buildings/roads/瓦片 payload 仍逐字段不变。
        # 2026-12-01 跨平台复现：产物里 ident/overrides 路径改 POSIX 相对路径（`world\assets\...` → `assets/...`），且所有 sha256 改为按 LF 归一化；六份单 JSON 的长度与 sha256 因此全部更新（其余字段逐字段不变）。
        self.assertEqual(len(nanshan), 3810192)
        self.assertEqual(hashlib.sha256(nanshan).hexdigest(),
                         '81a2b09667ddc44cb7d274a52a622e5a24bdb55b32d5bc0e590d5d971f58aa7b')
        futian = (ASSETS / SCENES['futian']['output']).read_bytes()
        # 2026-11-23 ident 重生成后 nameSource 统计口径统一（nameEn 140→138），字节随之微调；
        # 同名匹配改进仍然有效（福田 override 命中 10/12，只剩界外的赛格/深业上城）。
        # 2026-11-23 override 名字匹配改进：`match.name` 之外回退 `entry.name` + 去通名简称，
        # 福田命中从 6/12 提到 10/12（招商银行/中洲/音乐厅图书馆/MOCAPE 补上 massing），
        # 只剩赛格广场/深业上城未命中（它们在样区外，属预期）。
        # 塔群改造后这批楼的高度/massing 会随后续改动一起变，字节合同以最新一次为准。
        # 2026-11-23 同上：仅参考图 provenance 的 ident/overrides sha256 变化。
        # 2026-11-26 T-030 同上（futian 单文件字节合同）。
        # 2026-11-26 T-037 步骤 3：futian 每栋楼加 `category`，391072→415382（只动 buildings[]）。
        # 2026-11-28 T-051：futian 加平安大堂 `interiors[]`，415382→415951（只动 interiors/provenance）。
        # 2026-12-11 W-036：ident 重生成 + 95407 人工 podium 例外，417089→417335（+246；
        # 95407/51602 继承名字与 OSM rings、ident provenance sha/entries/matched 变；heightSources 不变）。
        # 2026-12-15 D2 档 A：前十栋补 massing/facade（tower-recipes.json），417335→420421（+3086，
        # 只动 buildings[] 的 8 栋 + provenance.towerRecipe；见 test_futian_artifact_bytes_do_not_change）。
        self.assertEqual(len(futian), 420421)
        # 2026-11-27 T-060：前海新区场景首次入库（GloBFP 体量 + OSM 补 GloBFP 缺的新楼 + OSM 路网/水面），
        # 8,275 栋 / 2,690 路 / 25 片瓦片；字节合同锁定，之后任何改动都要在这里写原因。
        # 2026-11-27 T-060（Lead 20:10 通过分区图）：打开楼型写入，qianhai 每栋楼加 category
        #（office 2202 / residential 4602 / urban_village 740 / industrial 286 / tower 87 / generic 358），
        # 字节 2109183→2304288；与福田 T-037、南山 T-057 同一口径。
        qianhai = (ASSETS / SCENES['qianhai']['output']).read_bytes()
        self.assertEqual(len(qianhai), 2304468)
        self.assertEqual(hashlib.sha256(qianhai).hexdigest(),
                         'ce3c96a18de388d62c61b4ddc962f231f823a3c87af7113eef05b9538a7dfe6e')
        # 2026-11-27 T-062：龙岗中心城场景首次入库（GloBFP 28,116 → 27,322 栋 / 1,247 路 / 30 片瓦片；
        # 内陆水面、无海岸线；看图阶段不写楼型）。字节合同锁定，改动要写原因。
        # 2026-11-28 T-062 步骤 3（Lead 08:20/08:40）：27,322 栋 > data.ts 的 20k 单 JSON 上限 →
        # SCENES['longgang'] 加 tileOnly=True（单 JSON 只作切分输入，不写 navLandmarks）；
        # 同时分区图通过并写 category（generic 18589 / residential 6414 / urban_village 907 /
        # office 736 / industrial 579 / civic 79 / tower 18）。bytes 5034698→5640365，30 片瓦片同步重建。
        longgang = (ASSETS / SCENES['longgang']['output']).read_bytes()
        self.assertTrue(SCENES['longgang'].get('tileOnly'))
        self.assertNotIn('navLandmarks', self.data_of('longgang'))
        self.assertEqual(len(longgang), 5640545)
        self.assertEqual(hashlib.sha256(longgang).hexdigest(),
                         'b7b55aff54f673e5abe0c7a83e3d6557a5d1d245d0e970c3e3a5773accdf6507')
        # 2026-11-27 T-059：宝安中心区 + 西乡首次入库（GloBFP 23,066 栋裁到 bbox，车道净空后 21,420 栋；
        # OSM 4,511 段路 → 3,924 段；海岸线闭合水面 + 146 块绿地 + 36 片瓦片）。分区只写 zones/baoan.json，
        # 本步骤不动 buildings[].category，字节合同锁定当前产物；下一步写 category 时同步更新。
        baoan = (ASSETS / SCENES['baoan']['output']).read_bytes()
        # 2026-11-27 T-059 步骤 2：宝安分区已验收，category 写进 buildings[]（与 zone 统计一致：
        # residential 10,560 / urban_village 4,453 / generic 3,964 / office 1,554 / industrial 813 /
        # tower 48 / civic 28）；只动 category，bytes 4,681,088→5,200,599，瓦片同步重建。
        self.assertEqual(len(baoan), 5200779)
        self.assertEqual(hashlib.sha256(baoan).hexdigest(),
                         'e7e50767c10f25eccd6abda5fd7a92d79f9ed7b48b1512fb292871042510159f')
        # 2026-11-27 T-061：龙华（民治—龙华中心）首次入库。23,988 个原始体量删掉 1 个洞环非法要素，
        # 车道净空后 23,571 栋 / 4,067 路 / 50 绿地 / 36 片瓦片；超过单 JSON 20k 上限，tileOnly=true。
        # 本步骤只出 zone 图，不动 buildings[].category；写 category 时同步更新字节合同。
        longhua = (ASSETS / SCENES['longhua']['output']).read_bytes()
        # 2026-11-28 T-061 步骤 2：龙华分区图已验收，category 写进 buildings[]（residential 8,733 /
        # generic 6,669 / urban_village 4,596 / office 2,499 / industrial 999 / tower 74 / civic 1）；
        # 只动 category，bytes 5,020,450→5,578,297，36 片瓦片同步重建。
        self.assertEqual(len(longhua), 5578477)
        self.assertEqual(hashlib.sha256(longhua).hexdigest(),
                         'dfd3e29ac9d4f8cb0381da41999e4f9a0dcd2f24e90e3393c4bf0ba309fecedc')
        self.assertEqual(hashlib.sha256(futian).hexdigest(),
                         '7e1adf1c82e4c295e54b00aa4ab4d173d6213a909769c9cab3598d81274d97ce')
        # 2026-12-13 W-047：macau 首次纳入冻结字节/sha 合同（此前没有 macau 的硬字节期望；
        # `test_artifacts_are_reproducible` 只比"重烘产物==仓库文件"，不钉具体 sha）。
        # 本次变更的两类原因，都是**设计内变更**、不是数据回归：
        #  1) W-049 优化（greens/buildings 空间索引预筛）：macau 有 1 栋楼（下标 2146）的
        #     洞环顺序不同（同一组洞、环数/面积/总字节相同），单 JSON sha 由
        #     8092d8c6… 变为 564ddc7d…（本卡已用旧 origin 对照重烘复现，26,281 栋/473 绿不变）。
        #  2) W-047 origin 重定 22.175 → 22.1695（裁剪后框中心）：全城局部坐标沿 -z 平移
        #     约 609m，bounds z 收窄为 ±6920.79。平移后：greens 有 473→430——greens 环坐标
        #     受 data.ts 固定 ±5000 上限（不随 coordLimit 放大）约束，框北缘约 600m 的绿地带
        #     落到原点 5km 外被 greens_payload 的 ±5000 过滤剔除；GloBFP 有 1 栋自交轮廓在
        #     新坐标量级下变为 invalid 被 make_valid 修复（repairedInvalid 15→16），
        #     buildings 26,281→26,283（另含北裁剪线处 :index 重编号）；
        #     replacedByExtra/clippedByExtra/discarded 等 cleaning 计数逐项不变。
        # 新值（两遍独立构建 sha 相同，见 docs/world/体检/W-047-澳门origin重定-20261213.md）。
        macau = (ASSETS / SCENES['macau']['output']).read_bytes()
        self.assertEqual(len(macau), 9309517)
        self.assertEqual(hashlib.sha256(macau).hexdigest(),
                         'f64b0ac98a7ba27181793de75d9aa85e2f85316e6be1977a79171bf6f01db749')

    # --- 出生点 ---

    def test_spawn_is_clear_grounded_and_near_a_wall(self):
        for name, data in self.data.items():
            x, y, z = data['spawn']
            # 出生高度 = 脚下真实碰撞面：有铺装 → 铺装顶；没有铺装（地面块顶=0）→ 0。
            expected_y = data['street']['pavingHeight'] if data['street']['paving'] else 0
            self.assertEqual(y, expected_y, name)
            xmin, zmin, xmax, zmax = data['bounds']
            self.assertTrue(xmin < x < xmax and zmin < z < zmax, name)
            # 桥场景整片是海、没有建筑：净空/近墙这条对它没有意义（`polygons` 为空）。
            if SCENES[name].get('bridgeOnly'):
                self.assertEqual(data['buildings'], [], name)
                continue
            clearance = min(p.distance(Point(x, z)) for p in self.polygons[name])
            self.assertGreater(clearance, 2, name)
            self.assertAlmostEqual(clearance, data['cleaning']['spawnClearanceM'], places=1, msg=name)
            prepared = prep(unary_union(self.polygons[name]))
            hits = [wall_hit(prepared, x, z, ux / math.hypot(ux, uz), uz / math.hypot(ux, uz))
                    for ux, uz in DIRECTIONS]
            # 福田样板街必须近墙（浏览器验收从 spawn 找 3–60m 楼墙）；
            # 南山出生在人才公园北缘，最近楼墙约 442m（v3 5×5 实测），不强制近墙，
            # 墙体接触由 city.test.ts 的真实胶囊用例覆盖。
            # 宝安试点还没有地标：没有地标兜底的场景同样要求出生点 60m 内有楼墙。
            if name == 'futian' or not data.get('landmarks'):
                self.assertTrue(any(hit is not None for hit in hits), (name, hits))
            else:
                self.assertIsNotNone(data.get('landmarks'))

    def test_origin_is_the_sample_centre(self):
        # 历史入口的 ORIGIN/BBOX/local 必须仍指向福田，否则 build_futian 兼容层会悄悄漂移。
        self.assertEqual(SCENES['futian']['origin'], ORIGIN)
        self.assertEqual(SCENES['futian']['bbox'], BBOX)
        self.assertEqual(local(114.054, 22.540), (0, 0))
        for name, data in self.data.items():
            xmin, zmin, xmax, zmax = data['bounds']
            self.assertLess(abs(xmin + xmax), 1, name)
            # 2026-12-13 W-047：macau origin 已重定到**裁剪后**框中心 (113.550, 22.1695)
            # 并重烘（见 build_city.py SCENES['macau'] 的 origin 注释）。旧 origin 22.175 是
            # 裁剪前框 (22.107–22.243) 的中心；2026-12-08 北界裁到 22.232 后未重算，局部系
            # 整体偏北 609m（旧 bounds z=[-6311.76, 7529.82]，|zmin+zmax|=1218，本断言曾红）。
            # 重定后 bounds z=[-6920.79, 6920.79]，关于原点对称 → 本断言对 macau 转绿。
            # 断言本身（<1m）不改、不放宽：这是修 origin 换来的真绿，不是放宽阈值。
            self.assertLess(abs(zmin + zmax), 1, name)
            to_local = frame(data['origin'])
            self.assertEqual([round(v, 6) for v in to_local(*data['origin'])], [0, 0], name)

    # --- 坐标与 schema ---

    def test_local_frame_matches_ellipsoid_tangent_plane(self):
        for name, config in SCENES.items():
            origin = config['origin']
            to_local = frame(origin)

            def ecef(lon, lat):
                lon, lat = math.radians(lon), math.radians(lat)
                n = 6378137 / math.sqrt(1 - 0.0066943799901413165 * math.sin(lat) ** 2)
                return (n * math.cos(lat) * math.cos(lon), n * math.cos(lat) * math.sin(lon),
                        n * (1 - 0.0066943799901413165) * math.sin(lat))

            center = ecef(*origin)
            lon0, lat0 = map(math.radians, origin)
            for lon in [config['bbox'][0], config['bbox'][2]]:
                for lat in [config['bbox'][1], config['bbox'][3]]:
                    dx, dy, dz = [a - b for a, b in zip(ecef(lon, lat), center)]
                    east = -math.sin(lon0) * dx + math.cos(lon0) * dy
                    north = (-math.sin(lat0) * math.cos(lon0) * dx
                             - math.sin(lat0) * math.sin(lon0) * dy + math.cos(lat0) * dz)
                    x, z = to_local(lon, lat)
                    # 原点处的椭球切平面是一阶近似，二阶误差 ≈ reach²/(2R)：5×5 角点 ~3.8km
                    # 时 <1.2m，8×8 角点 ~6km 时 ~1.3m（同一次实测）。上限按场景尺寸算，
                    # 不是把 1m 放宽成一个拍出来的常数。
                    reach = math.hypot(x, z)
                    self.assertLess(math.hypot(x - east, z + north),
                                    reach ** 2 / (2 * 6371000) + 0.5, name)
            # 0.001° 对应的米数随纬度变（1° 经度 = scale_x 米）：旧断言把 102–104m 写死，
            # 只对北纬 ~22–23.5 成立；韶关 24.8075°N 实测经度方向约 101.0m，会红。
            # 改成用上面同一套 ECEF 切平面算期望值再比（仍是独立口径，且对各纬度都成立；
            # 容差 0.05m 远小于旧断言的 ±1m 带宽，不是放宽）。
            d_east = [a - b for a, b in zip(ecef(origin[0] + .001, origin[1]), center)]
            d_north = [a - b for a, b in zip(ecef(origin[0], origin[1] + .001), center)]
            expected_east = -math.sin(lon0) * d_east[0] + math.cos(lon0) * d_east[1]
            expected_north = (-math.sin(lat0) * math.cos(lon0) * d_north[0]
                              - math.sin(lat0) * math.sin(lon0) * d_north[1] + math.cos(lat0) * d_north[2])
            east = to_local(origin[0] + .001, origin[1])
            north = to_local(origin[0], origin[1] + .001)
            self.assertAlmostEqual(east[0], expected_east, delta=0.05, msg=name)
            self.assertAlmostEqual(-north[1], expected_north, delta=0.05, msg=name)
            self.assertEqual(east[1], 0, name)
            self.assertEqual(north[0], 0, name)

    def test_payload_respects_frozen_schema_limits(self):
        for name, data in self.data.items():
            self.assertEqual(data['version'], 1, name)
            self.assertIsInstance(data['name'], str, name)
            self.assertEqual(len(data['origin']), 2, name)
            # data.ts 的坐标上限是 5000m（南山 v3 的 z 半宽 2768.44m，旧 2000m 已不适用）。
            # tileOnly 场景（15×15km 省域样区）走瓦片索引，运行时上限由
            # `tiles.ts#indexCoordLimit` = max(5000, max|bounds| + 4000) 按数据推导，
            # 所以这里用同一个口径，而不是继续拿 5000 卡它们（那会让 15km 城必然红）。
            limit = max(5000.0, max(abs(v) for v in data['bounds']) + 4000.0) \
                if SCENES[name].get('tileOnly') else 5000
            self.assertTrue(all(abs(v) <= limit for v in data['bounds']), name)
            # 镜像 data.ts 的 buildings 上限：2026-11-21 从 10,000 提到 20,000
            # （5×5 单 JSON 的 fallback 上限；再大必须瓦片化，不是继续提数字）。
            # tileOnly 场景（nanshan-wide）刻意超过 20k：单 JSON 只作切分输入，
            # 运行时入口是 assets/city/<scene>/index.json，所以不受 fallback 上限约束。
            if not SCENES[name].get('tileOnly'):
                self.assertLessEqual(len(data['buildings']), 20000, name)
            # 10,000 段是 data.ts「单 JSON」fallback 的路网段数上限，与上一行建筑 20,000
            # 属同一档：只约束非 tileOnly 场景。tileOnly 运行时不读单 JSON，读
            # assets/city/<scene>/index.json 瓦片，所以单 JSON 的段数上限对它无意义。
            # 2026-12-12 W-045 实测：macau 17,377 段 / 1,872.9km，路密 8.99km/km²，与珠海
            # 7.0、东莞 8.86 同档——不是路网抓多了，是 15km 级 tileOnly 框(208km²)本身的量级。
            # 同批 tileOnly 城也都超一万（hongkong 65,141 / guangzhou 18,800 / foshan 14,023 /
            # zhuhai 10,455），说明这条上限从来不是给 tileOnly 定的。
            if not SCENES[name].get('tileOnly'):
                self.assertLessEqual(len(data['roads']), 10000, name)
            self.assertLessEqual(len(data['street']['paving']), 100, name)
            self.assertLessEqual(len(data['street']['placements']), 500, name)
            for polygon_rings in data['street']['paving']:
                for ring in polygon_rings:
                    self.assertGreaterEqual(len(ring), 3, name)
            for placement in data['street']['placements']:
                self.assertIn(placement['kind'], ('tree', 'lamp', 'bench', 'sign'), name)
                self.assertEqual(placement['yaw'], 0, name)
                self.assertLessEqual(len(placement.get('label', '')), 40, name)
            # 坐标上限与上面 bounds 的 `limit` 同口径：tileOnly 用 max|bounds|+4000，
            # 非 tileOnly 仍是硬 5000（与 5×5/单 JSON 场景的既有语义逐字一致）。
            # 硬 5000 套到 macau 会整城必红：顶点到 ±7529.8，实测 63,629 个建筑顶点、
            # 33,720 个道路顶点越界（W-045）——它们本就该落在 tileOnly 框内，不是脏数据。
            for building in data['buildings']:
                for ring in building['rings']:
                    self.assertTrue(all(abs(value) <= limit for point in ring for value in point), name)
            for road in data['roads']:
                self.assertTrue(all(abs(value) <= limit for point in road['points'] for value in point), name)
            if 'landmarks' in data:
                self.assertLessEqual(len(data['landmarks']), 20, name)
                for landmark in data['landmarks']:
                    self.assertIsInstance(landmark['id'], str, name)
                    self.assertLessEqual(len(landmark['name']), 80, name)
                    self.assertTrue(0 < landmark['height'] <= 1000, name)
                    if landmark.get('kind') == 'shell':
                        # 壳体没有收分曲线，只校验壳参数（与 data.ts 的 validateCityLandmark 同口径）。
                        shell = landmark['shell']
                        self.assertEqual(shell['height'], landmark['height'], name)
                        self.assertTrue(0 < shell['height'] <= 200, name)
                        self.assertTrue(0 < shell['ribs'] <= 64, name)
                        self.assertGreater(shell['radii'][0], 1, name)
                        self.assertGreater(shell['radii'][1], 1, name)
                        for value in (*shell['center'], *shell['radii']):
                            self.assertLessEqual(abs(value), 5000, name)
                        continue
                    if landmark.get('kind') == 'towers':
                        # 双塔连廊：没有收分曲线，校验桥与两端轮廓（与 data.ts 同口径）。
                        self.assertNotIn('profile', landmark, name)
                        bridges = landmark['bridges']
                        self.assertTrue(1 <= len(bridges) <= 4, name)
                        ends = {end['id']: end for end in landmark['ends']}
                        for bridge in bridges:
                            self.assertNotEqual(bridge['from'], bridge['to'], name)
                            self.assertIn(bridge['from'], ends, name)
                            self.assertIn(bridge['to'], ends, name)
                            self.assertTrue(1 <= bridge['floors'][0] <= bridge['floors'][1] <= 200, name)
                            self.assertTrue(2 <= bridge['width'] <= 60, name)
                        for end in landmark['ends']:
                            self.assertTrue(0 < end['height'] <= 1000, name)
                            if 'levels' in end:
                                self.assertTrue(1 <= end['levels'] <= 200, name)
                            for ring in end['rings']:
                                self.assertGreaterEqual(len(ring), 3, name)
                                self.assertTrue(all(abs(value) <= 5000 for point in ring for value in point), name)
                        continue
                    if landmark.get('kind') == 'roofWave':
                        # 大屋顶（市民中心）：没有收分曲线，校验 roofWave 参数（与 data.ts 同口径）。
                        self.assertNotIn('profile', landmark, name)
                        roof = landmark['roofWave']
                        self.assertGreater(roof['halfLength'], 10, name)
                        self.assertLessEqual(roof['halfLength'], 2000, name)
                        self.assertGreater(roof['halfWidth'], 5, name)
                        self.assertLessEqual(roof['halfWidth'], 1000, name)
                        self.assertGreater(roof['height'], 1, name)
                        self.assertLessEqual(roof['height'], 300, name)
                        self.assertGreaterEqual(roof['eaveHeight'], 0, name)
                        self.assertLess(roof['eaveHeight'], roof['height'], name)
                        for value in roof['center']:
                            self.assertLessEqual(abs(value), 5000, name)
                        continue
                    self.assertNotIn('kind', landmark, name)
                    profile_heights = [point[0] for point in landmark['profile']]
                    self.assertEqual(profile_heights, sorted(set(profile_heights)), name)
                    self.assertTrue(all(0 < scale <= 2 for _, scale in landmark['profile']), name)
            if 'water' in data:
                self.assertLessEqual(len(data['water']['rings']), 20, name)
                # 与 data.ts / tiles.ts#indexCoordLimit 同口径：水环允许铺到 bounds 外，
                # 上限按数据尺度推导（max|bounds| + 4000），不是写死 5000。
                # 15×15km 的省域样区（zhongshan/dongguan/foshan…）水环本来就要越过 bounds 才闭合。
                water_limit = max(5000.0, max(abs(v) for v in data['bounds']) + 4000.0) \
                    if SCENES[name].get('tileOnly') else 5000
                for ring in data['water']['rings']:
                    self.assertGreaterEqual(len(ring), 3, name)
                    self.assertTrue(all(abs(value) <= water_limit for point in ring for value in point), name)
                self.assertTrue(-5 <= data['water'].get('level', -0.1) <= 5, name)
            if 'seaBridge' in data:
                bridge = data['seaBridge']
                self.assertIsInstance(bridge['id'], str, name)
                self.assertGreaterEqual(len(bridge['axis']), 2, name)
                self.assertTrue(all(abs(value) <= 5000 for point in bridge['axis'] for value in point), name)
                self.assertTrue(0 < bridge['deckHeight'] <= 200, name)
                self.assertTrue(2 <= bridge['deckWidth'] <= 200, name)
                if bridge.get('spans'):
                    self.assertTrue(all(20 <= span <= 2000 for span in bridge['spans']), name)
            # 桥场景没有建筑管线，也就没有 `cleaning`（那是 GloBFP 裁切的统计）。
            if 'cleaning' in data:
                self.assertEqual(data['cleaning']['minimumAreaM2'], 4, name)
                self.assertEqual(data['cleaning']['simplifyToleranceM'], 0.25, name)
                self.assertGreater(data['cleaning']['spawnClearanceM'], 2, name)

    def test_attribution_and_note(self):
        self.require('futian')
        nanshan = ' '.join(entry['label'] for entry in self.data_of('nanshan')['attribution'])
        self.assertIn('CC BY 4.0', nanshan)
        self.assertIn('ODbL', nanshan)
        # 春笋 392.5m 的 heightSource='ctbuh' 必须与署名对得上。
        self.assertIn('CTBUH', nanshan)
        self.assertIn('392.5', nanshan)
        # 两处补充体量的来源也要写在署名里（OSM 轮廓 + OSM height 标签）。
        self.assertIn('春茧', nanshan)
        self.assertIn('245.8', nanshan)
        futian = ' '.join(entry['label'] for entry in self.data_of('futian')['attribution'])
        self.assertIn('CTBUH', futian)
        self.assertIn('599.1', futian)
        for name, data in self.data.items():
            for entry in data['attribution']:
                self.assertTrue(entry['url'].startswith('https://'), (name, entry))
            self.assertTrue(0 < len(data['note']) <= 200, name)
        self.assertIn('平地近似', self.data_of('nanshan')['note'])
        self.assertIn('模型估算', self.data_of('nanshan')['note'])
        self.assertIn('599.1', self.data_of('futian')['note'])


if __name__ == '__main__':
    # `--scenes a,b,c`：只跑指定场景。
    #
    # 为什么需要（2026-12-07）：`setUpClass` 会 `build_scene` **全部** SCENE_NAMES。
    # 深圳 11 个场景时全量约 11 分钟；加上 9 个省域 15×15km 城（佛山 19 万栋、
    # 广州 14 万栋）后，全量跑到 45 分钟以上还没结束——一个"改一行就要验"的测试
    # 如果只能全量跑，实际结果是没人跑它。
    #
    # 默认行为不变（不传参数 = 全量），这样 CI 与既有习惯都不受影响。
    import sys as _sys
    if '--scenes' in _sys.argv:
        index = _sys.argv.index('--scenes')
        wanted = [name for name in _sys.argv[index + 1].split(',') if name]
        del _sys.argv[index:index + 2]
        unknown = [name for name in wanted if name not in SCENE_NAMES]
        if unknown:
            raise SystemExit(f'未知场景：{", ".join(unknown)}；可选：{", ".join(SCENE_NAMES)}')
        globals()['SCENE_NAMES'] = tuple(wanted)
        print(f'只跑 {len(wanted)} 个场景：{", ".join(wanted)}')
    unittest.main(verbosity=2)
