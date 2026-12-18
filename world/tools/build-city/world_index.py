"""把现有各场景合并成**一个连续世界索引**（不重建任何场景数据）。

为什么可以这么合（2026-12-07 核实）：所有场景的建筑 id 都是 `globfp:<grid>:<record>:<part>`
（同一份 3D-GloBFP），坐标都是 `build_city.py#frame(origin)` 用 WGS84 曲率半径算出的
局部米制，**同一个公式、同一批数据源**。所以只要给每个场景一个整数米 offset
（场景 origin 在世界原点坐标系里的位置），把它的瓦片按 offset 平移挂上去，
接缝处的楼就是同一批楼，不会出现"两个不同来源对不上"。

设计取自 `docs/agents/reports/seamless-design.md`（T-091），并做一处收敛：
**不引入第二种瓦片格式**。世界索引仍然是 `version:3` 的 `index.json`，
只是 `tiles[]` 每项多一个 `offset: [x, z]`，`file` 用相对该场景目录的路径。
这样 `parseCityIndex` 只需接受一个新可选字段，`TileStreamer` 只需在 `ensureGroup`
里读它，其余（LOD/预算/碰撞/卸载）一行不改。

三个必须在这里定死的规则：
1. **世界原点 = 福田 origin**（114.054, 22.540）。选它是因为现有 offset 表最规整，
   且全深圳场景都落在它 ±30km 内，f32 顶点误差 4.8mm 级（见设计文档 §1）。
2. **owner 去重**：同一格被多场景覆盖时只留一个 owner（优先级见 OWNER_ORDER），
   否则同一栋楼会被画两遍、碰撞叠两遍。
3. **缝隙不填**：本工具只合并**已有数据**。场景之间没数据的缝（南山↔宝安 0.51km 等）
   留给后续按城市补数据，不在这里伪造。

用法（仓库根目录）：
    python world/tools/build-city/world_index.py --out world/assets/city/world
    python world/tools/build-city/world_index.py --out world/assets/city/world --check
"""

import argparse
import json
import math
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORLD = HERE.parent.parent
ASSETS = WORLD / 'assets' / 'city'

# 世界原点 = 福田 origin（T-091 §1）。改这里等于改全世界坐标，会牵动所有 offset。
WORLD_ORIGIN = (114.054, 22.540)

SEMI_MAJOR = 6378137.0
E2 = 0.00669437999014

# 同格 owner 优先级（T-091 §2.2）：细分运行场景 > 大场景 > 切分输入。
# 顺序即优先级，前面的赢。
OWNER_ORDER = [
    'baoan-pilot', 'qianhai', 'baoan', 'luohu', 'futian', 'shenzhen-central',
    'nanshan', 'nanshan-wide', 'longhua', 'longgang', 'szbay',
]


def frame(origin):
    """与 build_city.py#frame 逐字一致的局部米制换算。"""
    latitude = math.radians(origin[1])
    ellipsoid = 1 - E2 * math.sin(latitude) ** 2
    scale_x = SEMI_MAJOR / math.sqrt(ellipsoid) * math.cos(latitude) * math.pi / 180
    scale_z = SEMI_MAJOR * (1 - E2) / ellipsoid ** 1.5 * math.pi / 180

    def to_local(lon, lat):
        return (lon - origin[0]) * scale_x, -(lat - origin[1]) * scale_z

    return to_local


def scene_offset(origin):
    """场景 origin → 世界坐标整数米 offset。

    用**世界原点**的 frame 换算（不是场景自己的），因为 offset 表达的是
    "这个场景的原点在世界里哪儿"。同一份 WGS84 公式，所以与场景内部坐标同源。
    """
    to_world = frame(WORLD_ORIGIN)
    x, z = to_world(origin[0], origin[1])
    return [int(round(x)), int(round(z))]


def load_scenes(assets):
    """扫描 assets/city/*/index.json，返回可合并的场景表。

    **必须排除输出目录自己**（`world/`）：否则第二次运行会把上一次的世界索引
    当成一个"场景"再合并进去，栋数翻倍、格 id 冲突。这是最容易踩的坑，
    所以按输出目录名 + `scene == 'world'` 双重排除。
    """
    scenes = {}
    for path in sorted(assets.glob('*/index.json')):
        if path.parent.name == 'world':
            continue
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except Exception as error:
            print(f'跳过 {path.parent.name}：{error}', file=sys.stderr)
            continue
        if data.get('version') != 3 or 'tiles' not in data or 'bounds' not in data:
            print(f'跳过 {path.parent.name}：不是 v3 瓦片索引', file=sys.stderr)
            continue
        name = data.get('scene') or path.parent.name
        if name == 'world':
            continue
        if name not in OWNER_ORDER:
            # 新场景（省域城市）默认排在已知场景之后，不抢现有 owner。
            OWNER_ORDER.append(name)
        scenes[name] = {
            'name': name,
            'dir': path.parent.name,
            'index': data,
            'offset': scene_offset(data['origin']),
        }
    return scenes


def cell_of(bounds, tile_size, origin_x, origin_z):
    """瓦片左下角 → 全局格 id。用整数米避免浮点漂移。

    bounds 是**场景本地**坐标，所以必须加 offset 才能得到全局格。
    这就是合并的判重依据：南山/前海/宝安的重叠区会算出同一个格 id。
    """
    ix = int(math.floor((bounds[0] + origin_x) / tile_size))
    iz = int(math.floor((bounds[1] + origin_z) / tile_size))
    return f'{ix}_{iz}'


def merge(scenes):
    """按 owner 优先级把各场景的瓦片摊到全局格表上。"""
    priority = {name: rank for rank, name in enumerate(OWNER_ORDER)}
    cells = {}
    conflicts = []
    for name, scene in sorted(scenes.items(), key=lambda kv: priority.get(kv[0], 999)):
        index = scene['index']
        ox, oz = scene['offset']
        size = index['tileSize']
        for tile in index['tiles']:
            key = cell_of(tile['bounds'], size, ox, oz)
            entry = {
                'cell': key,
                'scene': name,
                'sceneDir': scene['dir'],
                'file': tile['file'],
                'offset': [ox, oz],
                'tile': tile['id'],
                'counts': tile.get('counts', {}),
            }
            if key in cells:
                conflicts.append((key, cells[key]['scene'], name))
                continue
            cells[key] = entry
    return cells, conflicts


def shift_points(points, ox, oz):
    """[[x,z], ...] → 平移后的新数组（不改输入）。"""
    return [[p[0] + ox, p[1] + oz] for p in points]


def shift_rings(rings, ox, oz):
    return [shift_points(ring, ox, oz) for ring in rings]


def ring_bbox(ring):
    """一个环的 (xmin, xmax, zmin, zmax)。水面环可能几百个点，只取极值。"""
    xs = [point[0] for point in ring]
    zs = [point[1] for point in ring]
    return (min(xs), max(xs), min(zs), max(zs))


def _overlaps_any(box, boxes):
    """包围盒是否与任一个已有包围盒相交。"""
    for other in boxes:
        if not (box[1] < other[0] or other[1] < box[0] or box[3] < other[2] or other[3] < box[2]):
            return True
    return False


def merge_globals(scenes, cells):
    """合并各场景的**全局字段**（地标/水面/街道家具/导航/室内/高架）。

    为什么必须一起合：这些字段是"整城一份、不属于任何瓦片"的东西（见 city/README）。
    世界索引如果不带它们，合并世界就只剩楼和路——南山湾的海、福田的平安金融中心、
    街道上的树和灯全部消失，看起来像"楼都浮在空白里"。

    每条坐标都要加该场景的 offset（与瓦片同一套整数米平移），否则：
    南山的海会被画到福田、平安金融中心会立在原点。
    """
    landmarks, nav, interiors, elevated, placements = [], [], [], [], []
    water_rings = []
    water_level = -0.1
    # 水面去重：记录已收下的环包围盒，按场景分组（用于报告）。
    water_boxes = {}
    water_dropped = 0
    canopy = None
    signs = []

    # 按 owner 优先级遍历：先到的场景占住它覆盖的水面，后到的重叠环被丢。
    # 这与瓦片 owner 规则同一个顺序，避免"楼归 A、海归 B"的口径分裂。
    priority = {name: rank for rank, name in enumerate(OWNER_ORDER)}
    ordered = sorted(scenes.items(), key=lambda kv: priority.get(kv[0], 999))
    for name, scene in ordered:
        index = scene['index']
        ox, oz = scene['offset']
        for landmark in ([index['landmark']] if index.get('landmark') else []) + (index.get('landmarks') or []):
            entry = dict(landmark)
            if entry.get('rings'):
                entry['rings'] = shift_rings(entry['rings'], ox, oz)
            # 壳体地标的 center 也是本地坐标。
            if entry.get('shell') and entry['shell'].get('center'):
                entry['shell'] = dict(entry['shell'])
                entry['shell']['center'] = shift_points([entry['shell']['center']], ox, oz)[0]
            landmarks.append(entry)
        for item in index.get('navLandmarks') or []:
            entry = dict(item)
            entry['x'] = item['x'] + ox
            entry['z'] = item['z'] + oz
            nav.append(entry)
        water = index.get('water')
        if water and water.get('rings'):
            # 水面也要按 owner 去重：前海/宝安/宝安试点三者的水面在珠江口重叠
            # （实测 76 对包围盒相交），全并进来会让同一片海被画 2–3 遍，
            # 半透明材质叠在一起颜色发白、法线动画互相打架。
            # 规则与瓦片一致：场景按 OWNER_ORDER 排好序，先到先得——
            # 但**不是**整块丢弃：只丢"已被更高优先级场景覆盖"的环。
            for ring in shift_rings(water['rings'], ox, oz):
                box = ring_bbox(ring)
                covered = any(_overlaps_any(box, existing) for existing in water_boxes.values())
                if covered:
                    water_dropped += 1
                    continue
                water_rings.append(ring)
                water_boxes.setdefault(name, []).append(box)
            water_level = water.get('level', water_level)
        street = index.get('street') or {}
        for item in street.get('placements') or []:
            entry = dict(item)
            entry['x'] = item['x'] + ox
            entry['z'] = item['z'] + oz
            placements.append(entry)
        if street.get('canopy'):
            entry = dict(street['canopy'])
            entry['x'] = entry['x'] + ox
            entry['z'] = entry['z'] + oz
            # 福田入口雨棚是世界主入口，取第一个出现的（后到的会顶掉反而随机）。
            if canopy is None:
                canopy = entry
        for item in street.get('signs') or []:
            entry = dict(item)
            entry['x'] = entry['x'] + ox
            entry['z'] = entry['z'] + oz
            signs.append(entry)
        for item in index.get('interiors') or []:
            entry = dict(item)
            if entry.get('portal') and entry['portal'].get('center'):
                entry['portal'] = dict(entry['portal'])
                entry['portal']['center'] = shift_points([entry['portal']['center']], ox, oz)[0]
            interiors.append(entry)
        for item in index.get('elevated') or []:
            entry = dict(item)
            if entry.get('points'):
                entry['points'] = shift_points(entry['points'], ox, oz)
            elevated.append(entry)
    # 地标去重：nanshan 与 nanshan-wide 有同一批地标（同 id），只留第一个。
    seen = set()
    unique_landmarks = []
    for entry in landmarks:
        if entry['id'] in seen:
            continue
        seen.add(entry['id'])
        unique_landmarks.append(entry)

    seen_nav = set()
    unique_nav = []
    for entry in nav:
        key = (entry.get('id'), round(entry.get('x', 0)), round(entry.get('z', 0)))
        if key in seen_nav:
            continue
        seen_nav.add(key)
        unique_nav.append(entry)

    # 高架/隧道按 id 去重：同一个 OSM way 会被多个场景各自收录
    # （qianhai∩baoan 共享 598 个 id），`validateCityElevated` 对重复 id 直接报错。
    # 保留第一个（owner 优先级顺序已排好），几何取先到的那份。
    seen_elevated = set()
    unique_elevated = []
    for entry in elevated:
        if entry['id'] in seen_elevated:
            continue
        seen_elevated.add(entry['id'])
        unique_elevated.append(entry)

    return {
        'landmarks': unique_landmarks,
        'navLandmarks': unique_nav,
        'water': {'rings': water_rings, 'level': water_level} if water_rings else None,
        'street': {
            'pavingHeight': 0.12,
            'paving': [],
            'placements': placements,
            **({'canopy': canopy} if canopy else {}),
            **({'signs': signs} if signs else {}),
        },
        'interiors': interiors,
        'elevated': unique_elevated,
    }


def build_world(scenes, cells, report=None):
    """合成世界索引（保持 v3 契约，只多 offset 字段）。

    `counts` 口径（2026-12-15 改动）：写**合并后保留瓦片之和**，不是各场景
    `counts` 声明之和。原因：同一格被多场景覆盖时会按 OWNER_ORDER 丢掉一片，
    声明之和把被丢的也算进去了，导致同一份文档里"声明栋数"和瓦片实际合计对不上
    （2026-12-14 实测差 38,403 栋 / 11,848 路，来自 104 格冲突丢弃），
    后续逐城验收就没有可信基线。被丢的瓦片本来就不进世界，故不应计数。
    旧的"声明之和"仍通过 `report` 回传给 main()，在 `--check` 的 stderr 里
    与保留之和并排打印，便于审计（只落盘后者）。
    """
    xs, zs = [], []
    # 各场景 counts 声明之和（仅观测/审计用，不写入 index.json）。
    declared_buildings = declared_roads = 0
    for name, scene in scenes.items():
        index = scene['index']
        ox, oz = scene['offset']
        b = index['bounds']
        xs.extend([b[0] + ox, b[2] + ox])
        zs.extend([b[1] + oz, b[3] + oz])
        declared_buildings += (index.get('counts') or {}).get('buildings') or 0
        declared_roads += (index.get('counts') or {}).get('roads') or 0

    bounds = [int(math.floor(min(xs))), int(math.floor(min(zs))),
              int(math.ceil(max(xs))), int(math.ceil(max(zs)))]

    # 世界出生点：沿用福田（主入口），用它的场景坐标 + offset。
    spawn_scene = scenes.get('futian') or next(iter(scenes.values()))
    spawn = spawn_scene['index']['spawn']
    spawn_world = [spawn[0] + spawn_scene['offset'][0], spawn[1], spawn[2] + spawn_scene['offset'][1]]

    tiles = []
    for key in sorted(cells, key=lambda k: (int(k.split('_')[0]), int(k.split('_')[1]))):
        entry = cells[key]
        scene = scenes[entry['scene']]
        tile = next(t for t in scene['index']['tiles'] if t['id'] == entry['tile'])
        ox, oz = entry['offset']
        tiles.append({
            'id': key,
            # bounds **保持场景本地**：顶点是片本地坐标，`tileCityData()` 用它做
            # "楼在 bounds 内 / spawn 夹取"的校验。若这里写成世界坐标，
            # 校验会把 19000m 外的真实楼当成越界（或把 spawn 夹到错误位置）。
            'bounds': tile['bounds'],
            # `file` 相对 `world/index.json` 所在目录解析（`new URL(file, baseUrl)`）。
            # 世界索引在 `assets/city/world/`，各场景在 `assets/city/<scene>/`，
            # 所以必须用 `../<scene>/tiles/...` 往回走一层。
            # 写成 `futian/tiles/0_0.json` 会解析到 `assets/city/world/futian/...`（404，
            # 浏览器实测踩到：出生瓦片加载失败 world/-2_0）。
            'file': f"../{entry['sceneDir']}/{tile['file']}",
            'counts': tile.get('counts', {}),
            'offset': [ox, oz],
            'scene': entry['scene'],
            'sceneTile': tile['id'],
        })

    globals_merged = merge_globals(scenes, cells)

    # 合并后保留瓦片之和：tiles 已按 owner 去重，被格冲突丢弃的瓦片不在这里，
    # 所以这就是真正进入世界的量。用它写 counts（见函数 docstring）。
    kept_buildings = sum((t.get('counts') or {}).get('buildings') or 0 for t in tiles)
    kept_roads = sum((t.get('counts') or {}).get('roads') or 0 for t in tiles)
    if report is not None:
        report['declared'] = {'buildings': declared_buildings, 'roads': declared_roads}
        report['kept'] = {'buildings': kept_buildings, 'roads': kept_roads}

    return {
        'version': 3,
        'scene': 'world',
        'name': '深圳 · 连续世界（现有场景合并）',
        'tileSize': 1000,
        'bounds': bounds,
        'origin': list(WORLD_ORIGIN),
        'spawn': spawn_world,
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, '
                      'doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）'
                      '· 已修改：轮廓裁剪/简化、高度按镜头聚合', 'url': 'https://zenodo.org/records/15487037'},
            {'label': '路网、海岸线与水面：OpenStreetMap 贡献者 · ODbL 1.0',
             'url': 'https://www.openstreetmap.org/copyright'},
        ],
        'note': ('现有各场景按世界原点（福田）平移后合并；场景之间没有数据的缝保留为空，'
                 '不伪造填充。同一格被多场景覆盖时只保留一个 owner。'
                 '`counts` = 合并后保留瓦片之和（格冲突丢弃的瓦片不计入；'
                 '与各场景声明之和的差额即冲突丢弃量）。'),
        'counts': {'buildings': kept_buildings, 'roads': kept_roads, 'tiles': len(tiles)},
        **({'landmarks': globals_merged['landmarks']} if globals_merged['landmarks'] else {}),
        **({'navLandmarks': globals_merged['navLandmarks']} if globals_merged['navLandmarks'] else {}),
        **({'water': globals_merged['water']} if globals_merged['water'] else {}),
        'street': globals_merged['street'],
        **({'interiors': globals_merged['interiors']} if globals_merged['interiors'] else {}),
        **({'elevated': globals_merged['elevated']} if globals_merged['elevated'] else {}),
        'tiles': tiles,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description='合并现有场景为连续世界索引')
    parser.add_argument('--out', type=Path, default=ASSETS / 'world')
    parser.add_argument('--check', action='store_true', help='只报告，不写文件')
    args = parser.parse_args(argv)

    scenes = load_scenes(ASSETS)
    if not scenes:
        raise SystemExit('没有找到任何 v3 瓦片场景')

    cells, conflicts = merge(scenes)
    report = {}
    world = build_world(scenes, cells, report)

    print(f'场景 {len(scenes)} 个，全局格 {len(cells)} 个，冲突丢弃 {len(conflicts)} 个', file=sys.stderr)
    for name in sorted(scenes):
        scene = scenes[name]
        used = sum(1 for c in cells.values() if c['scene'] == name)
        print(f'  {name:18} offset=({scene["offset"][0]:8},{scene["offset"][1]:8}) '
              f'瓦片 {used}/{len(scene["index"]["tiles"])}', file=sys.stderr)
    if conflicts:
        print(f'  冲突样例（后到被丢）：{conflicts[:5]}', file=sys.stderr)
    print(f'世界 bounds={world["bounds"]} 片={len(world["tiles"])}', file=sys.stderr)
    # 口径对照：旧的"各场景声明之和"仍在，与写入 index.json 的"保留瓦片之和"并排打印。
    # --check 时用来审计两者差额 = 格冲突丢弃量。
    print(f'  counts 各场景声明之和：栋={report["declared"]["buildings"]} '
          f'路={report["declared"]["roads"]}', file=sys.stderr)
    print(f'  counts 保留瓦片之和（写入 index.json）：栋={report["kept"]["buildings"]} '
          f'路={report["kept"]["roads"]}', file=sys.stderr)

    if args.check:
        return 0
    args.out.mkdir(parents=True, exist_ok=True)
    path = args.out / 'index.json'
    path.write_text(json.dumps(world, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(f'写出 {path} ({path.stat().st_size / 1024:.1f} KB)', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
