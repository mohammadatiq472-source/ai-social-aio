"""城市街区运行数据生成器：3D-GloBFP 建筑轮廓 + OSM 路网 → world/assets/city/<scene>.json。

一个场景 = `SCENES` 里的一条配置（原点/bbox/输入文件/地标/街道/署名/说明）。
几何管线只有一份：给某个场景复制粘贴分支会让两个街区各自漂移，也违反
`world/src/city/README.md` 里"参数进数据文件"的约定。

福田样板街的铺装、树/灯/长椅/路牌与入口雨棚是**设计示意**（不是测绘复原），
其中唯一的路牌文字挂在 `placements` 的 sign 上（`label`），雨棚文字挂在
`street.canopy.label`；`street.signs` 只放"独立路牌"，福田没有。

南山第三版扩到 5×5km（113.915–113.965, 22.505–22.555，含前海东/南山中心/后海/深圳湾，
原 3.1×4.4km 样区完整包含）：建筑仍来自 GloBFP，春笋用 OSM 轮廓单独成体块并写入
`landmarks`；南边界以南用 `water` 表达海面（只渲染、不参与碰撞）；`street.paving` 仍为空，
但沿 spawn 附近主路自动生成树/灯（`autoPlacements`），所以街道零件的位置由道路几何决定，
不在配置里写死坐标。春茧（体育馆/游泳馆）与腾讯滨海双塔走 `extraBuildings`：取 OSM
building 轮廓当**普通建筑**（高度用 OSM `height` 标签：春茧 40m、南塔 245.8m、北塔 194.8m），
不写 `landmarks`——地标会按 profile 收分并加竖向构件，体育馆是壳体、双塔是方塔，都不是
平安/春笋那种收分造型。GloBFP 与这两处的关系不同：春茧 0 栋相交（直接加入）；腾讯滨海
GloBFP 只有 71–104m（低估），重叠 ≥45% 的 4 栋整栋被替换、2 栋被差集裁剪，避免两套错位
轮廓叠画。

用法（仓库根目录）：
    python world/tools/build-city/build_city.py --scene futian
    python world/tools/build-city/build_city.py --scene nanshan
    python world/tools/build-city/build_city.py --scene nanshan-wide

南山第四版（`nanshan-wide`）把外框扩到 8×8km `[113.90,22.49,113.98,22.57]`（origin 取外框
中心 (113.94,22.53)，spawn 仍是 5×5 的人才公园北缘），但建筑/道路按 **南山区行政边界** 裁：
外框西北角约 1,475 栋属于宝安（新安/宝体一带）的体量会被丢掉，`bounds` 仍是 8×8 外框
（切瓦片用外框网格）。边界用 Nominatim `relation/5664195`（ODbL）存成
`source/nanshan-wide-boundary.geojson`。8×8 外框南段本来就在深圳湾：水面改由 OSM
coastline 闭合再裁到外框（`coast_water`），不是 5×5 那种南沿之外的矩形背景板。
这一版 27k+ 栋，超过 `data.ts` 的 20,000 上限，所以 `tileOnly=True`：产物只喂
`split_tiles.py`，运行时不读单 JSON（`assets/city/nanshan-wide/index.json` 才是入口）。

兼容：`build_futian.py` 是薄包装，旧测试 `test_futian.py` 的 import 名字仍然有效。
"""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path

from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box, shape
from shapely.ops import linemerge, transform, unary_union
# `make_valid` 在 shapely 2.x 里是顶层函数（1.8 在 shapely.validation 下）。
# 用它修 GloBFP 官方分块里约 0.03% 的自交轮廓；不修会让 GEOS 在 intersection 抛
# TopologyException，整个 build 失败。
from shapely.validation import make_valid
from shapely.prepared import prep
from shapely.strtree import STRtree

HERE = Path(__file__).resolve().parent
WORLD = HERE.parent.parent
DEFAULT_SOURCE = HERE / 'source'

# 福田原点的米制局部坐标。test_futian.py 仍从这里 import，所以这两个常量固定为福田，
# 不要改成"当前场景"——多场景的比例尺由 `frame(origin)` 每次现算。
ORIGIN = (114.054, 22.540)
BBOX = (114.044, 22.531, 114.064, 22.549)

# WGS84 椭球：局部米制换算用原点处的子午圈/卯酉圈曲率半径。
E2 = 0.0066943799901413165
SEMI_MAJOR = 6378137

# OSM highway 类型 → 推定路宽（米）。两个场景共用同一张表；不认识的类型直接丢弃
# （primary_link/secondary_link/steps/construction/corridor 等），这是有意的保守取舍。
WIDTHS = {
    'primary': 14, 'secondary': 12, 'tertiary': 10, 'residential': 7,
    'unclassified': 7, 'service': 4, 'living_street': 5, 'pedestrian': 5,
    'footway': 2, 'cycleway': 2, 'path': 2,
}
WALKWAY_KINDS = {'footway', 'cycleway', 'path', 'pedestrian'}

# 快速路与匝道（宝安大道/广深公路=trunk，沿江高速/机荷高速=motorway）。默认表不含它们，
# 是为了让福田/南山的产物逐字节不变；新场景在配置里写 `'roadWidths': ARTERIAL_WIDTHS`
# 打开，否则这些主干会被整条静默丢弃（南山源数据里就丢了 34 段 trunk、181 段 primary_link）。
ARTERIAL_WIDTHS = {
    **WIDTHS,
    'motorway': 24, 'trunk': 20,
    'motorway_link': 7, 'trunk_link': 7, 'primary_link': 7, 'secondary_link': 6, 'tertiary_link': 6,
}

GLO_BFP_URL = 'https://zenodo.org/records/15487037'
OSM_URL = 'https://www.openstreetmap.org/copyright'
CTBUH_URL = 'https://www.skyscrapercenter.com/shenzhen/ping-an-finance-center/54'
# 春笋（中国华润大厦）：CTBUH 建筑记录 392.5m（2026-11-21 抓取城市页交叉核对）。
CTBUH_CR_URL = 'https://www.skyscrapercenter.com/building/china-resources-tower/14589'
# 南山区行政边界（Nominatim relation/5664195，ODbL）：8×8 外框里宝安一侧靠它排除。
OSM_NANSHAN_URL = 'https://www.openstreetmap.org/relation/5664195'
NOMINATIM_URL = ('https://nominatim.openstreetmap.org/search?q=%E5%8D%97%E5%B1%B1%E5%8C%BA,'
                 '%E6%B7%B1%E5%9C%B3%E5%B8%82&format=json&polygon_geojson=1')

# 南山两代场景（5×5 样区 / 8×8 全区）共用同一批地标与补充体量：抽成常量而不是复制
# 两份配置，否则两个场景的轮廓 id、OSM 高度口径各自漂移，测试也只能各测一套。
NANSHAN_LANDMARKS = [{
    'id': 'way/529272473',
    'input': 'landmarks',
    'name': '春笋（中国华润大厦）',
    'height': 392.5,
    # 只用 OSM 标签做一致性校验，不让 OSM 高度覆盖 CTBUH 的核验值。
    'osmName': '中国华润大厦',
    'osmHeight': '392.5',
    # 收分曲线：照片解析复核后的版本（2026-11-23，overrides/landmarks.json 的
    # `profileReview.suggested`）：① 0–24m 有"笋根"外撇（1.06→1.02），② 最宽的腰在
    # 1/3 高度附近，③ 顶端 30m 几乎收成一条线（0.40→0.04）。旧曲线 1.0 起收、
    # 0.08 收顶，视觉偏"瘦"、针尖偏钝。
    'profile': [[0, 1.06], [24, 1.02], [100, 0.97], [200, 0.88],
                [300, 0.72], [360, 0.40], [392.5, 0.04]],
}]

# 春茧壳体：**没有 OSM 轮廓可收**（壳是视觉层，两个 `building=stadium` 多边形是它下面的
# 两馆）。所以中心/半轴不手填，由 `shell_payload()` 从 `shellFrom` 两栋体量的轮廓算：
# 中心 = 并集包围盒中心，半轴 = 半边长 × √2 × 1.01（遮住整块矩形，留 1% 余量）。
# 高度取 OSM 的 40m（与两馆同高）；ribs 是两族交叉肋条的每条族条数。
# 2026-11-23 照片复核（`shellReview`）：菱形斜交网格实测约 3–4m 边长，28 条/族偏稀，
# 提到 40 条/族（三角从 8,704 → 约 12k，仍在南山 ≤200 万预算内）。
NANSHAN_SHELL = {
    'id': 'shell/spring-cocoon',
    'name': '春茧壳体（深圳湾体育中心）',
    'height': 40.0,
    'kind': 'shell',
    'shellFrom': ['way/665408865', 'way/665408866'],
    'ribs': 40,
}
NANSHAN_LANDMARKS.append(NANSHAN_SHELL)

# 补充建筑：普通 CityBuilding，**不进 `landmarks`**——地标按 `profile` 收分并加竖向构件，
# 体育馆/双塔不该被画成收分塔；高度用 OSM `height` 标签（估高，非测绘）。
NANSHAN_EXTRA_BUILDINGS = [
    {'id': 'way/665408865', 'input': 'landmarks',
     'name': '春茧·深圳湾体育馆', 'height': 40.0, 'heightSource': 'estimate',
     'osmName': '深圳湾体育馆', 'osmHeight': 40},
    {'id': 'way/665408866', 'input': 'landmarks',
     'name': '春茧·深圳湾游泳馆', 'height': 40.0, 'heightSource': 'estimate',
     'osmName': '深圳湾游泳馆', 'osmHeight': 40},
    {'id': 'way/694152192', 'input': 'extra',
     'name': '腾讯滨海大厦·南塔', 'height': 245.8, 'heightSource': 'estimate',
     'osmName': '南塔', 'osmHeight': 245.8, 'levels': 50},
    {'id': 'way/694152193', 'input': 'extra',
     'name': '腾讯滨海大厦·北塔', 'height': 194.8, 'heightSource': 'estimate',
     'osmName': '北塔', 'osmHeight': 194.8, 'levels': 38},
    # 深圳湾1号（2026-11-23）：OSM `way/560519734` 是 landuse=commercial 的**园区多边形**，
    # 园区里 12 条 building way；GloBFP 在这一带是空洞（0 栋相交、最近体块 520–643m），
    # 与春茧同构 → 直接取 OSM 轮廓 + OSM height，不存在裁切冲突。
    # 只收 8 栋有 height 标签的塔；另外 4 条无声裙房（height/levels 缺失）**不收录**，
    # 宁缺勿编（清单见 identify/data/manual-landmarks.json 的 shenzhen-bay-1）。
    {'id': 'way/571169591', 'input': 'bay1', 'name': '深圳湾1号·T7', 'height': 341.4,
     'heightSource': 'osm', 'levels': 71, 'osmName': 'T7', 'osmHeight': 341.4},
    {'id': 'way/571169595', 'input': 'bay1', 'name': '深圳湾1号·T5', 'height': 196.0,
     'heightSource': 'osm', 'levels': 51, 'osmName': 'T5', 'osmHeight': 196},
    {'id': 'way/571169597', 'input': 'bay1', 'name': '深圳湾1号·T6', 'height': 136.0,
     'heightSource': 'osm', 'levels': 35, 'osmName': 'T6', 'osmHeight': 136},
    {'id': 'way/571169593', 'input': 'bay1', 'name': '深圳湾1号·T8', 'height': 125.4,
     'heightSource': 'osm', 'levels': 29, 'osmName': 'T8', 'osmHeight': 125.4},
    {'id': 'way/571169616', 'input': 'bay1', 'name': '深圳湾1号·T2', 'height': 125.4,
     'heightSource': 'osm', 'levels': 32, 'osmName': 'T2', 'osmHeight': 125.4},
    {'id': 'way/571169610', 'input': 'bay1', 'name': '深圳湾1号·T1', 'height': 104.1,
     'heightSource': 'osm', 'levels': 21, 'osmName': 'T1', 'osmHeight': 104.1},
    {'id': 'way/571169614', 'input': 'bay1', 'name': '深圳湾1号·T4', 'height': 84.5,
     'heightSource': 'osm', 'levels': 18, 'osmName': 'T4', 'osmHeight': 84.5},
    {'id': 'way/571169612', 'input': 'bay1', 'name': '深圳湾1号·T3', 'height': 75.6,
     'heightSource': 'osm', 'levels': 18, 'osmName': 'T3', 'osmHeight': 75.6},
]

# 双塔空中连廊（腾讯滨海大厦）：**楼体是普通 extraBuildings**，这里只声明桥。
# 依据（2026-11-22 核对）：
# - 同济大学建筑设计研究院项目页（tjad.cn/project/51）：「"互连"包括三座廊桥」，
#   分别是知识连接层、文化连接层、健康连接层；
# - 维基百科「腾讯滨海大厦」：两座大楼在 3–5 楼、22–25 楼及 35–37 楼连接。
# 桥的跨度/朝向/高度**不在这里写死**：`bridgeSpans()` 用两塔真实轮廓算，
# 生成器只写楼层区间与桥面宽（宽是推定值，公开资料没有给出，取 12m 的双层连廊尺度）。
NANSHAN_BRIDGES = {
    'id': 'towers/tencent-seafront',
    'name': '腾讯滨海大厦·空中连廊',
    # 高度用两塔里较矮的北塔（194.8m）为准，桥不能比矮塔还高。
    'height': 194.8,
    'kind': 'towers',
    'bridges': [
        {'name': '文化连接层', 'from': 'way/694152192', 'to': 'way/694152193',
         'floors': [3, 5], 'width': 12.0},
        {'name': '健康连接层', 'from': 'way/694152192', 'to': 'way/694152193',
         'floors': [22, 25], 'width': 12.0},
        {'name': '知识连接层', 'from': 'way/694152192', 'to': 'way/694152193',
         'floors': [35, 37], 'width': 12.0},
    ],
}
NANSHAN_LANDMARKS.append(NANSHAN_BRIDGES)

# 南山不铺装：树/灯沿 spawn 附近主路自动排（位置由道路几何决定，不写死坐标）。
NANSHAN_STREET = {
    'pavingHeight': 0.12,
    'pavingBoxes': [],
    'placements': [],
    'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                       'lampCycle': 4, 'margin': 5.0},
    'canopy': None,
    'signs': None,
}


def frame(origin):
    """返回 (lon, lat) → (x 东, z 南) 的函数；比例尺取该原点处 WGS84 曲率半径。"""
    latitude = math.radians(origin[1])
    ellipsoid = 1 - E2 * math.sin(latitude) ** 2
    scale_x = SEMI_MAJOR / math.sqrt(ellipsoid) * math.cos(latitude) * math.pi / 180
    scale_z = SEMI_MAJOR * (1 - E2) / ellipsoid ** 1.5 * math.pi / 180

    def to_local(lon, lat):
        return (lon - origin[0]) * scale_x, -(lat - origin[1]) * scale_z

    return to_local


# 福田局部坐标（历史入口）。注意这是模块级唯一实例，只服务于福田。
local = frame(ORIGIN)


def osm_all_buildings(raw, input_key='buildings', metres_per_level=3.3, default_height=10.0):
    """OSM 全部 building=* 轮廓 → extraBuildings 配置（走廊场景没有 GloBFP 时用）。

    为什么不是复用 `osm_tall_buildings`：那个只留 ≥60m 的塔（宝安补高层用），会把
    整片城中村/住宅/厂房的底图丢掉。这里取全部楼，高度优先 `height`、否则
    `building:levels × 3.3`、两者都没有给 `default_height`（标 estimate）。
    """
    specs = []
    for element in raw['elements']:
        tags = element.get('tags') or {}
        if not tags.get('building'):
            continue
        height = None
        source = 'estimate'
        raw_height = tags.get('height')
        if raw_height is not None:
            try:
                height = float(str(raw_height).replace('m', '').strip())
                source = 'osm'
            except (TypeError, ValueError):
                height = None
        if height is None and tags.get('building:levels') is not None:
            try:
                height = round(float(tags['building:levels']) * metres_per_level, 2)
            except (TypeError, ValueError):
                height = None
        if height is None:
            height = default_height
        if height <= 0 or height > 700:
            height = default_height
            source = 'estimate'
        spec = {'id': f"{element['type']}/{element['id']}", 'input': input_key,
                'height': round(height, 2), 'heightSource': source}
        if tags.get('name'):
            spec['name'] = tags['name']
        if tags.get('building:levels') is not None:
            try:
                spec['levels'] = int(float(tags['building:levels']))
            except (TypeError, ValueError):
                pass
        specs.append(spec)
    return sorted(specs, key=lambda spec: spec['id'])

def osm_tall_buildings(raw, input_key='extra', metres_per_level=3.3):
    """把 OSM 高层建筑裁片（Overpass JSON）转成 extraBuildings 配置。

    宝安试点 GloBFP 最高只有 117m，中心区 200–300m 的塔被压成了中层楼；OSM 在这一片有
    height / building:levels 标签（2026-11-22 实测 167 栋 ≥60m）。高度优先取 height 标签，
    没有才用层数 × 3.3m；两者都只是估高，统一标 `estimate`。osmHeight 交叉校验沿用
    landmark_geometry：有 height 标签的楼，配置与裁片对不上就报错。

    在 build_scene 里用**已加载的**输入（`sources[input_key]`）调用，而不是在定义 SCENES 时
    读默认目录：换 `--source` 目录时，几何、高度与 provenance 哈希都来自同一份输入。
    """
    specs = []
    for element in raw['elements']:
        tags = element.get('tags') or {}
        if 'height' in tags:
            height = float(tags['height'])
        else:
            height = round(float(tags['building:levels']) * metres_per_level, 2)
        spec = {'id': f"{element['type']}/{element['id']}", 'input': input_key,
                'name': tags.get('name'), 'height': height, 'heightSource': 'estimate'}
        if 'height' in tags:
            spec['osmHeight'] = tags['height']
        specs.append(spec)
    return sorted(specs, key=lambda spec: spec['id'])


def zhongshan_interiors_furniture():
    """中山纪念图书馆室内的 62 件家具（W-004 资产 / W-006 数据 / W-009 拼装）。

    **为什么用函数而不是字面量**：62 件里 60 件是按 `(c+r) % 8 ∉ {0,3,5}` 规则
    排出来的，写成字面量 60 行既难读又容易和规格脱钩。这里保持规则可读。

    常量来自 GLB 顶点聚类实测（`zsml_stack_tall` / `zsml_book_row`）：
    - `CELL_X`：书架 8 列格心（x 偏移，米）
    - `CELL_Y`：6 层层板顶面（y，米）
    - 书脊件宽 0.378m = 每格净宽 377.5mm，一段书正好填满一格

    **yaw 必须写 `math.pi` 原值**（不是 `round(math.pi, 4)`）：后者是 3.1416，
    比 π 大 7.3e-6，会被 `data.ts` 的 `|yaw| <= π` 校验拒掉。
    """
    cell_x = (-1.38625, -0.99375, -0.59625, -0.19875, 0.19875, 0.59625, 0.99375, 1.38625)
    cell_y = (0.13, 0.5783, 1.0267, 1.475, 1.9233, 2.3717)
    skip_cols = {0, 3, 5}
    items = [
        # 两架背靠背：A 架 yaw=π（面朝 -Z），B 架 yaw=0（面朝 +Z），背板贴 z=13.00
        {'module': 'zsml_stack_tall', 'x': 20.0, 'z': 12.83, 'yaw': math.pi},
        {'module': 'zsml_stack_tall', 'x': 20.0, 'z': 13.17, 'yaw': 0.0},
    ]
    # 顺序必须与 `tmp/_zsml_w6_interior.py` / `verify-zsml-wired.py` 的 EXPECTED 一致：
    # **先铺满 A 架 30 段，再铺 B 架 30 段**（不是逐格交替）。
    # 顺序会影响 `pickKitVariant(module, hash)` 的 hash（= 数组下标），
    # 进而影响书脊用哪个 UV 变体 —— 集合相同但排列不同会让人误以为数据不一致。
    for row in range(6):
        for col in range(8):
            if (col + row) % 8 in skip_cols:
                continue
            items.append({'module': 'zsml_book_row',
                          'x': round(20.0 - cell_x[col], 2), 'z': 12.83,
                          'yaw': math.pi, 'y': cell_y[row]})
    for row in range(6):
        for col in range(8):
            if (col + row) % 8 in skip_cols:
                continue
            items.append({'module': 'zsml_book_row',
                          'x': round(20.0 + cell_x[col], 2), 'z': 13.17,
                          'yaw': 0.0, 'y': cell_y[row]})
    return items


def furnitureInDoorFrame(items, offset_x, offset_z):
    """把 room-local 家具表整体平移到**门锚定**的局部系（2026-12-09 W-014）。

    为什么平移而不是重排：`zhongshan_interiors_furniture()` 的 62 件是按 GLB 顶点聚类
    的（20±格心, 12.83/13.17）规则排的，规则本身不该跟着坐标系变；原点从"内缩框西南角"
    换成"门"，只是整体减一个常量（门 B ∈ (−14.2, −63.8)），家具间相对位置、yaw、y 全不变。
    只平移 x/z 并保留 2 位小数与 yaw 原值（π 不能舍入）。
    """
    return [{**item, 'x': round(item['x'] + offset_x, 2), 'z': round(item['z'] + offset_z, 2)}
            for item in items]


SCENES = {
    # 深圳湾公路大桥（跨海大桥专场景）：**没有建筑**，只有海面 + 桥 + 两岸岸线。
    #
    # 为什么不并进 `nanshan-wide`：桥全长 3,473m（OSM 上下行两条主线的实测长度），
    # 最南端在 nanshan 局部坐标 z=8599 —— 超出 `data.ts` 的 5000m 坐标上限
    # （那是"参数写错一位"的保护，为一条桥放开它不值得）。新原点把桥放到场景中心，
    # 所有坐标落在 ±2304m 内，校验不用改。
    #
    # 数据来源：OSM `深圳灣公路大橋 Shenzhen Bay Bridge` 的 way 几何（ODbL）。
    # 公开事实（香港运输及物流局 / 深圳百科）：全长 5545m、双向六车道、桥面宽 38.6m、
    # 南/北两个通航孔主跨 210m 与 180m、双塔高近 140m、桥轴线呈 S 形。
    # 场景只框住桥的主体（约 3.5km），两端引道在框外——**不伪造延伸段**。
    'szbay': {
        'name': '深圳湾 · 公路大桥（跨海段）',
        # 原点 = 桥的 OSM 包围盒中心（113.958257, 22.473150），由 tmp/pick-origin.py 算出。
        'origin': (113.958257, 22.473150),
        'bbox': (113.935388, 22.446026, 113.981127, 22.500275),
        'output': 'szbay.json',
        'bridgeOnly': True,
        'inputs': {
            # 只用 OSM：桥的几何 + 海岸线/水面。**没有 globfp**（这一带是海）。
            'roads': 'szbay-osm.json',
        },
        'landmark': None,
        'landmarks': [],
        # 跨海大桥：同名 way 收成一条连续轴线，运行时沿轴线铺桥面 + 架双塔。
        'seaBridge': {
            'id': 'bridge/shenzhen-bay',
            'name': '深圳湾公路大桥',
            'input': 'szbay-osm.json',
            'namePattern': '深圳灣公路大橋|Shenzhen Bay Bridge',
            # 主线是 3 车道（上下行各一条）；口岸互通是 1–2 车道，不能混进轴线。
            'lanes': 3,
            'minLength': 3000,
            # 桥面中心线高度（米）：公开资料只给通航净高，不给桥面绝对高程；
            # 取"高于水面 12m"的常见跨海桥口径，与塔高 140m 的比例也合理。
            'deckHeight': 12.0,
            # 单幅车行道宽（米）：双向六车道总宽 38.6m → 单幅约 19.3m。
            # 桥面总宽 = 上下行中心距（实测 19.67m）+ 单幅宽，落在公开的 38.6m 附近。
            'carriagewayWidth': 19.3,
            # 主桥是双向六车道双幅桥：桥面总宽 = 上下行中心距 + 单幅宽（≈38.97m，公开 38.6m）。
            'dualCarriageway': True,
            # 通航孔主跨（米）：公开资料「设南、北两个通航口，主跨 210m 与 180m」。
            # 桩号资料没给 → 运行时居中排布，provenance 里标注为推定。
            'spans': [210.0, 180.0],
            # 塔顶高出桥面（米）：公开资料「两座塔高近 140m」，桥面离水面 12m → 约 128m。
            'towerHeight': 128.0,
        },
        'spawn': None,
        # 出生点定在桥北端桥头外 250m 的岸上：首帧朝南就能看到整座桥的 S 形。
        'spawnHint': (113.945915, 22.496211),
        'street': {'pavingHeight': 0.12, 'pavingBoxes': [], 'placements': [],
                   'autoPlacements': None, 'canopy': None, 'signs': None},
        # 整片是海：水面用矩形背景板（桥下与四周都是水），只渲染不碰撞。
        'water': {'extendX': 300.0, 'depth': 300.0, 'level': -0.1},
        'attribution': [
            {'label': '大桥轴线与岸线：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
            {'label': '桥长 5545m / 双向六车道 / 桥面宽 38.6m：香港运输及物流局与深圳百科公开资料', 'url': 'https://www.tlb.gov.hk/tc/policy/transport/issues/cbt_1.html'},
            {'label': '南/北通航孔主跨 210m 与 180m、双塔高近 140m：公开工程资料', 'url': 'https://www.hyd.gov.hk/en/information_corner/hyd_factsheets/doc/e_Shenzhen_Bay_Bridge.pdf'},
        ],
        'note': '跨海段示意：桥面沿 OSM 真实轴线生成，双塔按公开资料（主跨 210/180m、塔高近 140m）布置；桥面绝对高程与塔位为推定值，非施工图；两岸引道在场景框外，未伪造延伸段。',
        'provenance': {
            'note': ('Bridge deck follows the OSM centreline of the named Shenzhen Bay Bridge ways (ODbL). '
                     'Total length, six lanes and 38.6m deck width come from the Hong Kong Transport and '
                     'Logistics Bureau fact sheet; the two navigation spans (210m / 180m) and ~140m towers '
                     'come from published engineering descriptions. Absolute deck elevation and exact tower '
                     'stations are inferred, not surveyed. Approach viaducts outside the scene frame are not '
                     'invented. Water is render-only.'),
        },
    },
    # ── 深圳中央走廊（2026-11-24，P1「区与区之间连通」）────────────────────────
    # 后海 ↔ 福田中心区之间（香蜜湖/车公庙/竹子林一带）没有现成街区数据：
    # 用 Overpass 现抓的真实 OSM（道路 + 全部 building=*）铺这块地，让南山 wide 的东缘
    # （113.98）与福田样区的西缘（114.044）接上。**没有 GloBFP**：高度用 OSM
    # height/building:levels，都没有则 10m（标 estimate）——真实轮廓、估高。
    'shenzhen-central': {
        'name': '深圳 · 中央走廊（后海—福田）',
        'origin': (114.011, 22.539),
        # 8.2km × 5.1km：西接 nanshan-wide(113.98)、北接福田(114.044..)。
        'bbox': (113.974, 22.516, 114.048, 22.562),
        'output': 'shenzhen-central.json',
        'tileOnly': True,
        'tilesByDefault': True,
        'inputs': {
            # 空的 GloBFP（走廊暂未下载分块）：管线允许空要素集合，建筑全部来自 OSM。
            'globfp': 'central-globfp.geojson',
            'roads': 'central-osm.json',
            'buildings': 'central-buildings.json',
        },
        'extraBuildings': [],
        'extraBuildingsFromOsmAll': 'buildings',
        # 2 万栋级：跳过 O(n²) 的重叠去重（那是给 100 栋级地标补充用的）。
        'extraBuildingDedupe': False,
        # OSM 批量楼的少量自交/退化为 0 面积的轮廓：跳过并计数（不整场景报错）。
        'extraBuildingSkipInvalid': True,
        'landmark': None,
        'landmarks': [],
        'roadWidths': ARTERIAL_WIDTHS,
        'spawn': None,
        'spawnHint': None,
        'street': {'pavingBoxes': [], 'pavingHeight': 0.12, 'placements': [],
                   'autoPlacements': {'radius': 1500.0, 'spacing': 14.0, 'target': 300,
                                      'lampCycle': 4, 'margin': 5.0}},  
        'attribution': [{'label': '© OpenStreetMap contributors · ODbL 1.0',
                         'url': 'https://www.openstreetmap.org/copyright'}],
        'note': '深圳中央走廊：OSM 真实建筑轮廓（高楼按 height 标签，其余按层数/10m 估高）；'
                'GloBFP 体量待补。街区数据为简化示意，非实景复刻。',
        'provenance': {
            'note': 'OSM Overpass 2026-11-24 分块抓取（6 块，带 UA，可按 bbox 重跑）；'
                    '高度缺失按 10m 估；无 GloBFP。',
        },
    },
    # 前海（前海湾—桂湾，T-060）：4.1km × 4.4km。GloBFP 体量 + OSM 补「GloBFP 缺的新楼」+
    # OSM 路网/海岸线/水面；分区图另见 zones/qianhai.json（同一任务，先出图等 Lead 看）。
    'qianhai': {
        'name': '前海 · 桂湾—前海湾',
        'origin': (113.900, 22.530),
        'bbox': (113.880, 22.510, 113.920, 22.550),
        'output': 'qianhai.json',
        # 运行场景：同 futian/nanshan，生成期开车道走廊净空。
        'roadClearance': True,
        'tilesByDefault': True,
        'inputs': {
            'globfp': 'qianhai-globfp.geojson',
            'roads': 'qianhai-osm.json',
            # 只含与 GloBFP 轮廓都不相交的 OSM 楼（前海 2015 后新楼），vendored pyshp 过滤后入库。
            'buildings': 'qianhai-buildings.json',
        },
        'landmark': None,
        'landmarks': [],
        'extraBuildings': [],
        'extraBuildingsFromOsmAll': 'buildings',
        # T-060：前海 OSM 新楼按 building:levels × 3.5m 估（height 标签优先；都没有按 10m）。
        'extraBuildingMetresPerLevel': 3.5,
        # 232 栋级：保留默认 O(n²) 去重（远小于走廊的 2 万栋）。
        'extraBuildingSkipInvalid': True,
        'roadWidths': ARTERIAL_WIDTHS,
        # T-060：分区图 Lead 20:10 已通过 → 打开楼型写入（build_scene 里同名开关）。
        'applyZoneCategories': True,
        'street': NANSHAN_STREET,
        # 前海湾在东/南两侧：水面按 OSM 海岸线方向闭合（同宝安试点），内陆水面取 OSM natural=water。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'spawn': None,
        # T-060 临时脚本按「250m 格内楼最多」算出（317 栋/格，局部 (1116.6, 877.6)；
        # test_no_tmp_dependency 不许源码里出现 tmp 路径，所以不写脚本路径），
        # find_spawn 再从最近的可行走路中点挑真实落点，不手填坐标。
        'spawnHint': (113.910854, 22.522075),
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': 'GloBFP 缺的新楼轮廓与层数、路网、海岸线、水面：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': ('平地近似；GloBFP 建筑高度为模型估算（该区新建超高层多半被低估），GloBFP 缺的新楼取 OSM 轮廓、'
                 '高度按 OSM height 或 building:levels×3.5m（都没有按 10m 估）；前海湾水面由 OSM 海岸线闭合，只渲染不碰撞；'
                 '道路宽度为推定值。'),
        'provenance': {
            'note': ('Extruded massing only. GloBFP grid 2265 supplies most building footprints and model-estimated heights; '
                     'OSM building ways that do not intersect any GloBFP footprint are added with OSM height tags, '
                     'building:levels x 3.5m, or a 10m default (estimates, not surveys). '
                     'Surface roads use inferred widths including trunk/motorway links. '
                     'Sea water is closed from OSM coastline orientation; inland water from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # 龙岗中心城（T-062）：5.1×4.4km，GloBFP 体量 + OSM 路网/水系；无 OSM 补楼（Overpass 建筑轮廓持续 502，
    # 而本区 28,116 栋 GloBFP 已覆盖，任务书也没要求补楼）。分区图先出、看图通过后再写楼型。
    'longgang': {
        'name': '龙岗 · 中心城—龙城',
        'origin': (114.255, 22.720),
        'bbox': (114.230, 22.700, 114.280, 22.740),
        'output': 'longgang.json',
        'roadClearance': True,
        'tilesByDefault': True,
        # 2026-11-28 Lead 08:20：27,322 栋超过 data.ts 的 20k 单 JSON 上限 → 只作切分输入，
        # 运行时入口是 assets/city/longgang/index.json；runtime 的 TILE_ONLY_SCENES 同步加 longgang。
        'tileOnly': True,
        'inputs': {
            'globfp': 'longgang-globfp.geojson',
            'roads': 'longgang-osm.json',
        },
        'landmark': None,
        'landmarks': [],
        'extraBuildings': [],
        'roadWidths': ARTERIAL_WIDTHS,
        # 2026-11-28 Lead 08:40 通过新分区图（21 片城中村）→ 打开楼型写入。
        'applyZoneCategories': True,
        'street': NANSHAN_STREET,
        # 龙岗在内陆，没有海岸线 → 只出内陆水面（build 的 coastline 分支要求海岸线存在）。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'spawn': None,
        # T-062 临时脚本按「250m 格内楼最多」算出（298 栋/格，局部 (2374.9, -1631.5)），
        # find_spawn 再从最近的可行走路中点挑真实落点，不手填坐标（源码里不写 tmp 路径）。
        'spawnHint': (114.278118, 22.734732),
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线与水面：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': ('平地近似；建筑高度为 3D-GloBFP 模型估算（该区最高约 95m，无超高层）；'
                 '水面取 OSM natural=water/海岸线，只渲染不碰撞；道路宽度为推定值。'),
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP grid 2265 model estimates, not surveys; '
                     'the 5x5km sample tops out near 95m. Surface roads use inferred widths including trunk links. '
                     'Water is render-only (OSM natural=water / coastline orientation). Street furniture is procedural. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    # 宝安试点（3×3km）：以宝安中心区·湾区之光为中心，含欢乐港湾、宝安中心区西侧滨海。
    # 海在西侧（珠江口/前海湾北段），不能用南沿闭合，水面走 coastline side='osm'。
    'baoan-pilot': {
        'name': '宝安 · 中心区试点 3×3km（欢乐港湾）',
        # bbox 中心 = 湾区之光（OSM node/7851738804，22.5440539, 113.8830265）附近。
        'origin': (113.8830, 22.5441),
        'bbox': (113.8684, 22.5306, 113.8976, 22.5576),
        'output': 'baoan-pilot.json',
        'inputs': {
            'globfp': 'baoan-pilot-globfp.geojson',
            'roads': 'baoan-pilot-osm.json',
            # OSM 里 height ≥ 60m 或 building:levels ≥ 20 的建筑轮廓（Overpass 2026-11-22）。
            'extra': 'baoan-pilot-extra-buildings.json',
        },
        'landmark': None,
        'landmarks': [],
        # 中心区/前海北的高层：GloBFP 体量被替换成 OSM 轮廓 + OSM 高度（见 osm_tall_buildings）。
        'extraBuildingsFromOsm': 'extra',
        'extraBuildingOverlapRatio': 0.45,
        # 宝安是新区：快速路/匝道（宝安大道、沿江高速支线）默认表会整段丢掉，这里打开。
        'roadWidths': ARTERIAL_WIDTHS,
        'spawn': None,
        # 出生点找在欢乐港湾东岸陆上，首帧朝西能看到海与湾区之光。
        'spawnHint': (113.8862, 22.5460),
        'street': NANSHAN_STREET,
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        # 绿地（OSM landuse=grass/forest/flowerbed、natural=scrub、leisure=garden）：只有写了
        # 这一项的场景才输出 greens，其它场景产物逐字节不变。
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        # 高架桥/隧道（P1，2026-11-24）：只保留外框内 ≥40m 的 bridge/tunnel 段。
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线与水面：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算（该区最高仅 117m，超高层被低估，地标待补）；海面由 OSM 海岸线按方向闭合、内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2265, '
                     'figshare article 28904453 linked from Zenodo 15487037, MD5 90588c1dab8e88cccedd98464155d41c); '
                     'the pilot maximum is about 117m, so high-rises are underestimated and landmarks are not yet added. '
                     'Surface roads use inferred widths including trunk/motorway links; bridges and tunnels are dropped; '
                     'no terrain. Sea is closed from OSM coastline orientation and inland water from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    'futian': {
        'name': '福田 CBD · 街区原型',
        'origin': ORIGIN,
        'bbox': BBOX,
        'output': 'futian.json',
        # T-030：生成期车道走廊净空（剔除/裁剪压车道的估算楼）。只对运行场景开；
        # nanshan-wide / shenzhen-central 是切分输入，等它们重生成时再开，避免无谓改字节。
        'roadClearance': True,
        'inputs': {
            'globfp': 'futian-globfp.geojson',
            'osm': 'futian-osm.geojson',
            'roads': 'futian-roads.json',
        },
        # 地标：先从 GloBFP 裁掉与 OSM 轮廓重叠的部分，再把 OSM 塔楼轮廓加回来。
        'landmark': {
            'id': 'way/535860513',
            'wikidata': 'Q1077308',
            'name': '平安金融中心',
            'height': 599.1,
            # 收分曲线与 world/src/city/landmark.ts 的 PING_AN_PROFILE 逐点一致。
            'profile': [[0, 1], [12, 1], [60, 0.985], [400, 0.86],
                        [540, 0.76], [565, 0.66], [599.1, 0.025]],
        },
        # 市民中心大屋顶（「大鹏展翅」）：2026-11-22 新增，2026-11-23 修正中心位置。
        #
        # 事实来源：
        # - 屋盖长 486m、面积 6.3 万㎡、重约 9000 吨，全国最大异形曲面钢结构大屋盖（人民网 2018-11-24）
        # - 建筑总长 435m、最大宽 145m、分西/中/东三区（维基百科「市民中心(深圳)」）
        # - 设计寓意：黄/红塔楼取国旗主色，**蓝色屋顶象征天空**，擎天巨柱支撑（深圳福田市民中心案例资料）
        #
        # ⚠ 2026-11-23 修正：旧配置把中心写成 (928, -498)（≈114.0631/22.5445，岗厦北），
        # 并把长轴转成南北"装进样区"。实际 OSM `relation/10837975`（building=civic,
        # name=市民中心）质心在局部 ≈ (54, -700)：屋盖 x∈[-164,271]、z∈[-772,-627]，
        # 长轴**东西向**（yaw=0）完全在 bounds 内 —— 两个妥协（转南北、西移 60m）都不需要。
        # 中心由下面 `SCENES` 之后的代码按 OSM 质心现算，不写死；换 OSM 快照屋顶跟着动，
        # `test_city.py` 里有"与 OSM 质心误差 ≤20m"的断言。
        #
        # 连带删除 `heightClamps`：旧 clamp 的旋转矩形也挂在错位置 (928,-498)，压的是岗厦北
        # 那片**真实存在**的 24.8–123.1m 方塔/圆塔。中心修正后，屋顶覆盖区里最近的楼
        # 58–74m（市民中心自己的方塔/圆塔），本就该露在屋顶上方，不需要压到 24m。
        'roofWaves': [{
            'id': 'roofwave/civic-center',
            'name': '市民中心大屋顶',
            'height': 62.0,
            'kind': 'roofWave',
            'roofWave': {
                # center 在 `SCENES` 之后按 OSM relation/10837975 的质心写入。
                'center': [0.0, 0.0],
                # 建筑主体 435m → 半长 217.5（不是屋盖出檐的 243，减少覆盖）
                'halfLength': 217.5,
                # 最大宽 145m → 半宽 72.5
                'halfWidth': 72.5,
                # 拱顶 62m（真实屋盖量级）；檐口 24m（主体屋面高度）
                'height': 62.0,
                'eaveHeight': 24.0,
                # 长轴沿东西：yaw = 0（默认 0 就是沿 +x）
                'yaw': 0,
            },
        }],
        # 卓越世纪中心塔群（2026-11-23）：OSM 有 4 栋真实轮廓（280/250/185/156m、
        # 66/57/45/37 层），而 GloBFP 在这个街区只有 2 号楼位置一个 122m² 碎片、
        # 1/3/4 号楼完全没有体块。按 `extraBuildings` 把 4 栋 OSM 轮廓加进来（与春茧/
        # 腾讯滨海同一机制）：2 号楼碎片被同位置的 OSM 轮廓整栋替换（overlap=100% ≥ 45%），
        # 最终恰好 4 栋塔，高度/层数由 `overrides` 的 `towerGroup` 逐栋赋值。
        'extraBuildings': [
            {'id': 'way/546581818', 'input': 'osm', 'name': '卓越世纪中心·1 号楼',
             'height': 280.0, 'heightSource': 'osm', 'osmName': '1号楼', 'osmHeight': 280, 'levels': 66},
            {'id': 'way/546581820', 'input': 'osm', 'name': '皇岗商务中心',
             'height': 250.0, 'heightSource': 'osm', 'osmName': '皇岗商务中心', 'osmHeight': 250, 'levels': 57},
            {'id': 'way/546581821', 'input': 'osm', 'name': '卓越世纪中心·3 号楼',
             'height': 185.0, 'heightSource': 'osm', 'osmName': '3号楼', 'osmHeight': 185, 'levels': 45},
            {'id': 'way/546581823', 'input': 'osm', 'name': '卓越世纪中心·4 号楼',
             'height': 156.0, 'heightSource': 'osm', 'osmName': '4号楼', 'osmHeight': 156, 'levels': 37},
        ],
        # 出界远景层（纯视觉、不碰撞、坐标可到 ±8000m）：赛格广场与深业上城在 2km 样区外，
        # 但站在福田看得见。坐标从 `overrides` 的 `location`（真实经纬度）投影，不手填。
        # 深业上城是双塔（overrides.towerGroup：主塔 388 / 副塔 285）：照片看不出方位，
        # 按"长轴两侧各一"沿 x 各偏 ±45m（间距 90m），两栋都记 approximated。
        'skylineFrom': [{'name': '赛格广场', 'id': 'skyline/segal'},
                        {'name': '深业上城', 'id': 'skyline/upperhills-main',
                         'tower': '主塔（南塔）', 'offset': [-45.0, 0.0]},
                        {'name': '深业上城', 'id': 'skyline/upperhills-secondary',
                         'tower': '副塔（北塔）', 'offset': [45.0, 0.0]}],
        # D2 档 A 试点（2026-12-15）：给前十栋地标级高楼补“配方化”massing/facade。
        # 选择集 = height>=150 且具名，按名字去重取主片、按高度降序前 topN；
        # 参数表见 `build-city/tower-recipes.json`。只动 futian；其它场景没有这个键 → 零改动。
        'towerRecipe': {'minHeight': 150, 'topN': 10},
        'spawn': (114.05094, 22.53664),
        # v3.2 福田第一个可进入室内（T-051）：平安金融中心首层大堂。
        # 门开在离最近车行道最近的一侧（西边），不在朝出生点那一侧；房间是楼底面内缩 4m 的矩形，
        # 12m 两层通高（生成器上限从 10m 放宽到 12m，南山 9m 配置不变）。
        'interiors': [{
            'id': 'way/535860513',
            'style': 'lobby',
            'height': 12.0,
            'roomInset': 4.0,
            'portalRadius': 6.0,
            'portalOffset': 1.0,
            'spawnOffset': 4.0,
            'face': '-x',
        }, {
            # T-140：主线起点岗厦村 6F 单间（真实楼 95398，7.7×9.4m，20m 约 6 层）。
            # 单间 6×7m、3.0m 层高；门朝西侧巷子；家具按房间局部坐标记录。
            'id': 'globfp:2265:95398:0',
            'style': 'hall',
            'height': 3.0,
            'roomInset': 1.0,
            'minRoomSide': 5.0,
            'portalRadius': 5.0,
            'portalOffset': 1.0,
            'spawnOffset': 1.5,
            'face': '-x',
            'furniture': [
                {'module': 'of_bed', 'x': 4.2, 'z': 1.3, 'yaw': 3.1415},
                {'module': 'of_desk', 'x': 1.5, 'z': 5.6, 'yaw': 3.1415},
                {'module': 'of_chair', 'x': 1.5, 'z': 4.7, 'yaw': 0.0},
                {'module': 'of_window', 'x': 5.4, 'z': 3.5, 'yaw': -1.5708},
            ],
        }, {
            # T-076：第二个室内 COCO Park。真实商城楼 92254（9.1×20.1m、24.6m）；
            # style 只有 lobby/hall/reading/gallery，没有 mall，按任务卡用 lobby 并在此说明。
            'id': 'globfp:2265:92254:0',
            'style': 'lobby',
            'height': 4.0,
            'roomInset': 1.0,
            'minRoomSide': 6.0,
            'portalRadius': 5.0,
            'portalOffset': 1.0,
            'spawnOffset': 1.5,
            # 西侧紧贴 92255 楼（门会落进别楼）；东侧离车道 13.9m、邻居 15m，走东门。
            'face': '+x',
        }, {
            # T-077：第三个室内——市民中心大屋顶下的大厅。真实楼 100315（35.8×42.9m、74.3m），
            # 大厅按任务书做 18m 净高；门朝南侧候选点（ civic-center ），roomInset 4m。
            'id': 'globfp:2265:100315:0',
            'style': 'lobby',
            'height': 18.0,
            'maxHeight': 18.0,
            'roomInset': 4.0,
            'minRoomSide': 12.0,
            'portalRadius': 6.0,
            'portalOffset': 1.0,
            'spawnOffset': 1.5,
            'face': '-z',
        }],
        'street': {
            'pavingHeight': 0.12,
            'autoPlacements': {'radius': 350.0, 'spacing': 12.0, 'target': 80, 'lampCycle': 4, 'margin': 5.0},
            # 样板街两块矩形铺装，减去建筑外扩 0.4m，避免铺装穿进楼体。
            'pavingBoxes': [(-334, 343, -291, 430), (-299, 300, -291, 500)],
            'placements': [
                ('tree', -324, [351, 398, 423]),
                ('tree', -296, [313, 357, 409, 455, 487]),
                ('lamp', -294, [329, 379, 439, 479]),
                ('bench', -319, [352, 410]),
                ('sign', -302, [353]),
            ],
            'signLabel': '福田 / 益田路',
            'canopy': {'x': -333.1, 'z': 372.08, 'width': 7, 'depth': 16,
                       'height': 4.2, 'label': '平安金融中心'},
            # 福田没有"独立路牌"：唯一一块 3.1m 路牌挂在 sign 立柱上（见 signLabel），
            # 所以不写 street.signs（kit.ts 也不读它），diff 只多真正被消费的字段。
            'signs': None,
        },
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合', 'url': GLO_BFP_URL},
            {'label': '路网及地标轮廓：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
            {'label': '平安金融中心建筑高度：CTBUH 599.1m', 'url': CTBUH_URL},
        ],
        # 与 runtime.ts#cityInfoText 的拼接口径一致：地标句由 landmark 生成，note 只写街道与地形局限。
        'note': '地标与街道设施为简化示意，非实景复刻；平安金融中心 599.1m，其余高度为模型估算。',
        'provenance': {
            'landmarkEvidence': ('CTBUH indexed building record + OSM wikidata Q1077308; '
                                 'page fetch returned 403. Architectural height, not an exact roof model.'),
            'note': ('Extruded massing only. Estimates outside the named landmark are not surveyed heights. '
                     'Surface roads use inferred widths; no terrain or grade separation. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    'nanshan': {
        'name': '南山 · 街区原型',
        # bbox 中心：bounds 关于原点对称（test_origin_is_the_sample_centre）。
        'origin': (113.940, 22.530),
        # 5.14km 东西 × 5.54km 南北（bbox 0.05°×0.05°）：前海东/南山中心/后海/深圳湾，
        # 上一版 3.1×4.4km 样区完整包含；仍避开宝安。
        # 南边界 22.505 落在深圳湾水面：海面由 water 背景多边形表达，不切开阔海面做建筑。
        'bbox': (113.915, 22.505, 113.965, 22.555),
        'output': 'nanshan.json',
        # T-030：同 futian，运行场景开车道走廊净空。
        'roadClearance': True,
        # 单 JSON 与瓦片必须同源同版本：`--tiles`/tilesByDefault 让一次生成同时重建两者。
        'tilesByDefault': True,
        # 输入是 8×8km 原始裁片按上面 bbox 裁过的仓库小裁片（crop_inputs.py 生成），
        # 不依赖 tmp/；8×8 原文件只在下载暂存区，不入库。
        'inputs': {
            'globfp': 'nanshan-5x5-globfp.geojson',
            'roads': 'nanshan-5x5-osm.json',
            'landmarks': 'nanshan-5x5-landmarks.json',
            # 腾讯滨海双塔（OSM way/694152192 南塔、way/694152193 北塔）单独一个裁片：
            # tasks 要求先按 name~"腾讯|Tencent|滨海" 查，OSM 把塔命名成"南塔/北塔"，
            # 按名字查不到；这两条是**具名** building 轮廓，场地由 way/737149477
            # （landuse=commercial，name=腾讯滨海大厦，alt_name=Tencent Seafront Towers）圈定。
            'extra': 'nanshan-5x5-extra-buildings.json',
            # 深圳湾1号 8 栋塔的 OSM 轮廓（GloBFP 在园区里是空洞，塔楼取 OSM 轮廓 + height）。
            'bay1': 'nanshan-5x5-buildings-osm.json',
        },
        # 不写单数 landmark（福田在用）：南山用 landmarks 列表，春笋一条。
        'landmark': None,
        'landmarks': NANSHAN_LANDMARKS,
        # 补充建筑：普通 CityBuilding，**不进 `landmarks`**——地标按 `profile` 收分并加
        # 竖向构件，体育馆/双塔不该被画成收分塔；高度用 OSM `height` 标签（估高，非测绘）。
        # 春茧两馆 GloBFP 完全没体量（2026-11-21 实测 0 栋相交）；腾讯滨海的 GloBFP 体量
        # 只有 71–104m（实测低估），双塔 OSM 标签 245.8/194.8m 更接近公开记录。
        'extraBuildings': NANSHAN_EXTRA_BUILDINGS,
        # GloBFP 与补充轮廓大幅重叠时，说明同一块地两套体量错位：重叠 ≥45% 的 GloBFP
        # 整栋丢弃（用 OSM 轮廓替换），小于阈值才做差集（保留与之相邻的另一段）。
        # 实测腾讯滨海 4 栋被替换、2 栋被裁剪；春茧 0 栋（本来就没有 GloBFP 体量）。
        'extraBuildingOverlapRatio': 0.45,
        # 高架桥/隧道（P1，2026-11-24）：只保留外框内 ≥40m 的 bridge/tunnel 段；
        # 桥面纯视觉、不碰撞（桥面碰撞单独 bake 是下一步）。
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        # T-045（haiku-1）：出生点从人才公园北缘（113.941, 22.5135）移到 (-1082.6, 1799.5) 的街区路口——
        # 这是 T-042 用函数算出的「500m 半径内楼最多的路口」（371 栋；旧位 0 栋、最近楼 350m），
        # 经纬度由 origin(113.940,22.530) 的 WGS84 比例尺反算，改坐标后 spawn 周围 50m 无楼无水由 test_city 守住。
        'spawn': (113.929476, 22.51375),
        'spawnHint': None,
        # v3.2 试点：春笋首层大堂（口袋房间）。门开在朝 spawn（人才公园）那一侧的外墙外，
        # 房间 = OSM 轮廓内缩 3m 的矩形近似（不是测绘，见 provenance.interiors）。
        # T-139：腾讯滨海南塔一层开放办公区（真实室内，不是通用房间）。门开在离车行道最近的
        # 西墙外 1m；房间 = 轮廓内缩 6m 的 88×37m 矩形；层高 4.2m（办公层，不是大堂的双层通高）。
        # 家具是 Blender 组件（of_ 前缀，正面 +Z），`furniture[]` 记房间局部米制坐标；
        # 运行时按模块实例化，办公室 6 个模块 = 6 个 InstancedMesh。
        'interiors': [{
            'id': 'way/529272473',
            'style': 'lobby',
            'height': 9.0,
            'roomInset': 3.0,
            'portalRadius': 6.0,
            'portalOffset': 4.0,
            'spawnOffset': 4.0,
        }, {
            'id': 'way/694152192',
            'style': 'hall',
            'height': 4.2,
            'roomInset': 6.0,
            'portalRadius': 6.0,
            'portalOffset': 1.0,
            'spawnOffset': 4.0,
            'face': '-x',
            'furniture': [
                # 工位 2 排 × 6 列：两排 x=26/42（净距 16m），每排沿 z 铺开；
                # 显示器朝 -x，椅子在工位 -x 侧、面朝 +x 看屏幕。
                *[{'module': 'of_desk', 'x': row, 'z': col, 'yaw': -1.5708}
                  for row in (26.0, 42.0) for col in (4.5, 9.0, 13.5, 18.0, 22.5, 27.0)],
                *[{'module': 'of_chair', 'x': row - 0.75, 'z': col, 'yaw': 1.5708}
                  for row in (26.0, 42.0) for col in (4.5, 9.0, 13.5, 18.0, 22.5, 27.0)],
                # 会议区贴东墙，茶水间独立在东墙中段，电梯厅贴北墙。
                {'module': 'of_meeting', 'x': 86.0, 'z': 8.0, 'yaw': 1.5708},
                {'module': 'of_meeting', 'x': 86.0, 'z': 29.0, 'yaw': 1.5708},
                {'module': 'of_pantry', 'x': 86.0, 'z': 18.5, 'yaw': -1.5708},
                {'module': 'of_elevator', 'x': 60.0, 'z': 36.2, 'yaw': 3.1415},
                # 北墙大部铺落地窗（电梯厅位置留空）：高亮浅蓝玻璃，从门口平视即见采光面。
                *[{'module': 'of_window', 'x': x, 'z': 36.5, 'yaw': 3.1415}
                  for x in range(2, 55, 2)],
                *[{'module': 'of_window', 'x': x, 'z': 36.5, 'yaw': 3.1415}
                  for x in range(66, 87, 2)],
            ],
        }],
        'street': NANSHAN_STREET,
        # 南边界以南的海面：远景背景板，只渲染，不参与碰撞。
        'water': {'extendX': 2000.0, 'depth': 2000.0, 'level': -0.1},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线与地标轮廓：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
            {'label': '春茧（深圳湾体育中心）轮廓与 40m 高度：OSM way/665408865、way/665408866', 'url': OSM_URL},
            {'label': '腾讯滨海大厦（南塔 245.8m / 北塔 194.8m）轮廓与高度：OSM way/694152192、way/694152193', 'url': OSM_URL},
            {'label': '腾讯滨海大厦三座空中连廊（文化 3–5F / 健康 22–25F / 知识 35–37F）：同济大学建筑设计研究院项目页与维基百科，桥面宽为推定值', 'url': 'https://www.tjad.cn/project/51'},
            {'label': '春笋（中国华润大厦）建筑高度：CTBUH 392.5m', 'url': CTBUH_CR_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算，春茧两馆取 OSM 40m、腾讯滨海双塔取 OSM 245.8/194.8m；双塔间三座连廊的楼层区间取公开资料、跨度由两塔真实轮廓推算；后海/深圳湾水面为远景示意，春笋 392.5m；道路宽度为推定值。',
        'provenance': {
            'landmarkEvidence': ('CTBUH building record lists China Resources Tower at 392.5m; '
                                 'OSM way/529272473 supplies the 37-point outline (building:levels 68). '
                                 'Architectural height, not an exact roof model.'),
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates, not surveyed heights. '
                     'The two Spring Cocoon stadium outlines come from OSM building=stadium with the OSM height tag '
                     '(40m). The two Tencent Seafront Towers come from OSM way/694152192 (South Tower, 245.8m) and '
                     'way/694152193 (North Tower, 194.8m), both OSM height tags, not surveys. '
                     'Surface roads use inferred widths; no terrain or grade separation. '
                     'Street furniture is procedural, not a surveyed layout. '
                     'Water is a background plane and is not collidable. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    # 南山全区（8×8km）：5×5 样区的上一级。外框 [113.90,22.49,113.98,22.57] 里只有
    # ~96% 属于南山区，其余是宝安（西北角新安/宝体一带）与海面，所以建筑/道路不是按矩形裁，
    # 而是 **矩形 ∩ 南山区行政边界**（`boundary`）；`bounds` 仍是 8×8 外框，切瓦片用外框网格。
    # 这里刻意不把它当运行时单 JSON：>20,000 栋超过 data.ts 的 20k 上限，只作为
    # split_tiles.py 的输入（`tileOnly`），运行时不读 assets/city/nanshan-wide.json。
    'nanshan-wide': {
        'name': '南山 · 全区 8×8km（行政边界裁剪）',
        'origin': (113.940, 22.530),
        'bbox': (113.900, 22.490, 113.980, 22.570),
        'output': 'nanshan-wide.json',
        'tileOnly': True,
        'tilesByDefault': True,
        'boundary': 'nanshan-wide-boundary.geojson',
        # 地标/补充体量沿用 5×5 配置（同一批 OSM 轮廓、同一套高度口径，见模块常量）。
        'inputs': {
            'globfp': 'nanshan-wide-globfp.geojson',
            'roads': 'nanshan-wide-osm.json',
            'landmarks': 'nanshan-5x5-landmarks.json',
            'extra': 'nanshan-5x5-extra-buildings.json',
            # 深圳湾1号 8 栋塔的 OSM 轮廓（GloBFP 在这一带是空洞，见 extraBuildings 注释）。
            'bay1': 'nanshan-wide-buildings-osm.json',
        },
        'landmark': None,
        'landmarks': NANSHAN_LANDMARKS,
        'extraBuildings': NANSHAN_EXTRA_BUILDINGS,
        'extraBuildingOverlapRatio': 0.45,
        # 5×5 与 wide 是同一片区（wide 只是外框更大）：地标 overrides 按场景名写成了
        # `nanshan`，wide 必须继承，否则同一栋春笋在 5×5 有名字/层数、在 wide 没有，
        # `test_nanshan_wide_keeps_the_landmarks_and_extra_buildings` 会逐字段对不上。
        'inheritOverridesFrom': ('nanshan',),
        # 高架/隧道（P1）：wide 也出，索引整城透传（瓦片 payload 不带）。
        'elevated': {'maxWays': 200, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        # 出界远景层：大疆天空之城（西丽，外框北约 6.7km）与前海世茂（外框西约 5.2km）都
        # 不在 8×8 外框里，只作纯视觉背景（不碰撞、不进 buildings[]）。
        'skylineFrom': [{'name': '大疆天空之城', 'id': 'skyline/dji-skycity'},
                        {'name': '前海世茂金融中心', 'id': 'skyline/qianhai-shimao'}],
        # 出生点与 5×5 相同（人才公园北缘）：两代场景在同一世界坐标下可无缝对比。
        'spawn': (113.941, 22.5135),
        'spawnHint': None,
        'street': NANSHAN_STREET,
        # 8×8 外框的南段本来就在深圳湾里：矩形背景板会盖住陆地，所以用 OSM coastline
        # 闭合出"海岸线以南"的海面再裁到外框（顶点全在 ±5000m 内）。只渲染、不碰撞。
        'water': {'coastline': {'marginDeg': 0.02, 'simplifyM': 1.0, 'minAreaM2': 50000.0,
                                'maxRings': 4, 'level': -0.1}},
        # 深圳湾公路大桥的**口岸互通段**（场景南沿外 39m 处就出框了）。
        # 这一段是 lanes 2/3、layer 1–3 的分层匝道，不是主桥——主桥在框外 4.5km，
        # 单独放在 `szbay` 场景（见 SCENES['szbay']）。这里只画框内真实存在的那几段，
        # 不为了"桥看起来完整"而伪造延伸段。
        'seaBridge': {
            'id': 'bridge/shenzhen-bay-port',
            'name': '深圳湾公路大桥 · 口岸互通段',
            'input': 'nanshan-wide-osm.json',
            'namePattern': '深圳灣公路大橋|Shenzhen Bay Bridge',
            # 框内没有 3 车道主线，取 2 车道那组（实际存在的就是 2/3 车道混合的匝道）。
            'lanes': 2,
            'minLength': 150,
            'deckHeight': 12.0,
            # 匝道是单幅：桥面宽直接用单幅宽，不套主桥的"双幅中心距"公式。
            'carriagewayWidth': 19.3,
            'dualCarriageway': False,
            # 口岸互通段没有通航孔：不写 spans → 不画塔（不猜）。
            'spans': [],
            'spawnOffset': 250.0,
        },
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线与地标轮廓：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
            {'label': '南山区行政边界（8×8 外框内排除宝安一侧）：OSM relation/5664195 · ODbL 1.0',
             'url': OSM_NANSHAN_URL},
            {'label': '春茧（深圳湾体育中心）轮廓与 40m 高度：OSM way/665408865、way/665408866', 'url': OSM_URL},
            {'label': '腾讯滨海大厦（南塔 245.8m / 北塔 194.8m）轮廓与高度：OSM way/694152192、way/694152193', 'url': OSM_URL},
            {'label': '腾讯滨海大厦三座空中连廊（文化 3–5F / 健康 22–25F / 知识 35–37F）：同济大学建筑设计研究院项目页与维基百科，桥面宽为推定值', 'url': 'https://www.tjad.cn/project/51'},
            {'label': '春笋（中国华润大厦）建筑高度：CTBUH 392.5m', 'url': CTBUH_CR_URL},
        ],
        'note': '平地近似；8×8 外框按南山区行政边界裁（宝安一侧不纳入）；建筑高度为 3D-GloBFP 模型估算，春笋 392.5m；双塔间三座连廊的楼层区间取公开资料、跨度由两塔真实轮廓推算；海面由 OSM 海岸线闭合，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'landmarkEvidence': ('CTBUH building record lists China Resources Tower at 392.5m; '
                                 'OSM way/529272473 supplies the 37-point outline (building:levels 68). '
                                 'Architectural height, not an exact roof model.'),
            'boundaryEvidence': ('Nominatim polygon_geojson for relation/5664195 (南山区, boundary=administrative, '
                                 'admin_level=6), fetched 2026-11-21. Used only to clip buildings/roads to the '
                                 'district; it is not a survey-grade boundary.'),
            'note': ('Extruded massing only. The 8x8 km frame is clipped to the Nanshan district polygon, so the '
                     'Bao\'an side of the frame is excluded. Building heights are 3D-GloBFP model estimates; the '
                     'two Spring Cocoon outlines use the OSM height tag (40m) and the two Tencent Seafront Towers '
                     'use OSM 245.8m/194.8m. Water is reconstructed by closing the OSM coastline south of the shore '
                     'and is not collidable. Surface roads use inferred widths; street furniture is procedural. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    'luohu': {
        'name': '罗湖 · 东门—蔡屋围—口岸',
        'origin': (114.1175, 22.5475),
        'bbox': (114.095, 22.530, 114.140, 22.565),
        'output': 'luohu.json',
        'tilesByDefault': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'luohu-globfp.geojson',
            'roads': 'luohu-osm.json',
        },
        # 500m 内楼最多的道路顶点；within 限制在场景中心 1.2km，避免出生点落到边缘。
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 南侧是深圳河与香港方向：只铺远景水面，不让楼撒过河。
        'water': {'extendX': 2000.0, 'depth': 1000.0, 'level': -0.1},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合', 'url': GLO_BFP_URL},
            {'label': '路网、水面与地标轮廓：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；南侧深圳河与香港方向只作远景水面；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates, not surveyed heights. '
                     'Surface roads use inferred widths; the Shenzhen River / Hong Kong side is background water only. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    'baoan': {
        'name': '宝安 · 中心区与西乡',
        'origin': (113.8850, 22.5650),
        'bbox': (113.860, 22.540, 113.910, 22.590),
        'output': 'baoan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'baoan-globfp.geojson',
            'roads': 'baoan-osm.json',
        },
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；海面由 OSM 海岸线闭合，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2265, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Sea is closed from the OSM coastline and inland water comes from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. Combined derived data retains ODbL '
                     'obligations.'),
        },
    },
    'longhua': {
        'name': '龙华 · 民治—龙华中心',
        'origin': (114.0350, 22.6250),
        'bbox': (114.010, 22.600, 114.060, 22.650),
        'output': 'longhua.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'longhua-globfp.geojson',
            'roads': 'longhua-osm.json',
        },
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；观澜河等内陆水系为 OSM 真实几何，场景无海岸线、不伪造海面；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2265, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The scene has no coastline; inland waterways come from OSM and no sea plane is invented. '
                     'Street furniture is procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # 省域扩样（2026-12-07）：15×15km 标准样区（225 km²），与 guangzhou/foshan 等同一口径。
    # 东莞/惠州共用 GloBFP grid 2265 官方分块，一次扫描裁出两城（shp_to_globfp.py --cities）。
    # 两城都是内陆场景：东莞无海岸线，惠州只有东江/西湖等内陆水面 → water 只开 inland 分支。
    # 楼数都远超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly，运行时入口是 assets/city/<scene>/index.json。
    'dongguan': {
        'name': '东莞 · 中心城区（南城—东城—莞城）',
        'origin': (113.800, 23.025),
        'bbox': (113.727, 22.957, 113.873, 23.093),
        'output': 'dongguan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'dongguan-globfp.geojson',
            'buildings': 'dongguan-osm.json', 'roads': 'dongguan-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        # 500m 内楼最多的道路顶点；within 限制在场景中心 1.2km，避免出生点落到边缘。
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；东莞为内陆场景（东江干流在东侧框外），水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2265, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Dongguan frame has no coastline; inland water comes from OSM natural=water '
                     'and is render-only. Street furniture is procedural. Combined derived data retains ODbL '
                     'obligations.'),
        },
    },
    'huizhou': {
        'name': '惠州 · 惠城（江北—桥东—西湖）',
        'origin': (114.450, 23.125),
        'bbox': (114.377, 23.057, 114.523, 23.193),
        'output': 'huizhou.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'huizhou-globfp.geojson',
            'buildings': 'huizhou-osm.json', 'roads': 'huizhou-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 惠州有东江（江北/桥东之间）与西湖：都走 OSM natural=water 的内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、东江/西湖水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；东江与西湖水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2265, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Huizhou frame has no coastline; the Dongjiang river and West Lake come from '
                     'OSM natural=water and are render-only. Street furniture is procedural. Combined derived data '
                     'retains ODbL obligations.'),
        },
    },
    # A 批 1（2026-12-14）：粤东汕头、粤北韶关。bbox 由数据子代理按城区裁好（汕头 ~8.7×8.8km、
    # 韶关 ~9×10.5km，不是 15km 样区口径），origin 一律取 bbox 中心——W-047 的教训是
    # origin 与裁剪后框中心不一致会让整个局部系偏框，test_origin_is_the_sample_centre 的
    # |xmin+xmax| / |zmin+zmax| < 1 断言就是抓这个的。
    # 两城 GloBFP 已分别 30,163 / 21,573 栋，超过 data.ts 的 20,000 栋单 JSON 上限 → tileOnly，
    # 运行时入口是 assets/city/<scene>/index.json。
    'shantou': {
        'name': '汕头 · 金平—龙湖',
        'origin': (116.685, 23.360),
        'bbox': (116.640, 23.320, 116.730, 23.400),
        'output': 'shantou.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'shantou-globfp.geojson',
            'buildings': 'shantou-osm.json', 'roads': 'shantou-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 汕头临汕头湾/榕江口（海在东、南，框内含海湾）：side='osm' 按 OSM 岸线方向闭合，
        # 不假设海在正南。榕江等内河在 OSM 里是关系摊平后的**开口** outer way，
        # 所以内陆分支必须开 assembleRelations，否则只收闭合环会把整条江丢掉
        # （详见 stitched_water_relations 的注释；这是本轮对既有模板的唯一偏离）。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20, 'assembleRelations': True}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2273 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；汕头湾海面由 OSM 海岸线闭合，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2273, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Shantou Bay is closed from the OSM coastline and inland water (Rongjiang and '
                     'others) comes from OSM natural=water; water is render-only. Street furniture is procedural. '
                     'Combined derived data retains ODbL obligations.'),
        },
    },
    'shaoguan': {
        'name': '韶关 · 武江—浈江',
        'origin': (113.600, 24.8075),
        'bbox': (113.555, 24.760, 113.645, 24.855),
        'output': 'shaoguan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'shaoguan-globfp.geojson',
            'buildings': 'shaoguan-osm.json', 'roads': 'shaoguan-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 武江/浈江在框内（两江在市区汇成北江）：只开内陆水面分支，不伪造海面。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2262 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；武江/浈江水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2262, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The Wujiang and Zhenjiang rivers come from OSM natural=water and are render-only. '
                     'Street furniture is procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # A 批 2（2026-12-14）：肇庆端州—鼎湖、茂名茂南。GloBFP 29,471 / 45,776 栋，
    # 只算 GloBFP 就超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly。
    # origin 一律取 bbox 中心（W-047）：bounds 关于原点对称由 test_origin_is_the_sample_centre 守。
    'zhaoqing': {
        'name': '肇庆 · 端州—鼎湖',
        'origin': (112.470, 23.045),
        'bbox': (112.420, 23.000, 112.520, 23.090),
        'output': 'zhaoqing.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'zhaoqing-globfp.geojson',
            'buildings': 'zhaoqing-osm.json', 'roads': 'zhaoqing-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 西江横穿端州南缘；框内 OSM 只有 natural=water，没有 coastline → 只开内陆分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2261/2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；西江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grids 2261/2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    'maoming': {
        'name': '茂名 · 茂南',
        'origin': (110.9325, 21.665),
        'bbox': (110.880, 21.620, 110.985, 21.710),
        'output': 'maoming.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'maoming-globfp.geojson',
            'buildings': 'maoming-osm.json', 'roads': 'maoming-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 茂南城区的小东江等内陆水面；这个 bbox 在海岸线以北，框内没有 OSM coastline。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2266 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2266, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # A 批 3（2026-12-14）：梅州梅江、汕尾城区。GloBFP 40,402 / 18,898 栋。
    # 梅州只算 GloBFP 就超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly。
    # 汕尾 18,898 + 144 OSM = 19,042 未超上限，但 bbox 跨度 0.09°≈10km，局部坐标正好压
    # ±5km 上限（data.ts 单 JSON 限制），边缘会脆 → 统一走瓦片，不保留单 JSON 回退。
    # origin 一律取 bbox 中心（W-047）：bounds 关于原点对称由 test_origin_is_the_sample_centre 守。
    'meizhou': {
        'name': '梅州 · 梅江',
        'origin': (116.120, 24.290),
        'bbox': (116.075, 24.245, 116.165, 24.335),
        'output': 'meizhou.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'meizhou-globfp.geojson',
            'buildings': 'meizhou-osm.json', 'roads': 'meizhou-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 梅江在框内；框内 OSM 没有 coastline → 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2270 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；梅江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2270, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    'shanwei': {
        'name': '汕尾 · 城区',
        'origin': (115.375, 22.790),
        'bbox': (115.330, 22.745, 115.420, 22.835),
        'output': 'shanwei.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'shanwei-globfp.geojson',
            'buildings': 'shanwei-osm.json', 'roads': 'shanwei-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        # 汕尾 OSM 很稀（624 条路），radius=500 的打分会挑中湖岸空地（净空 56m，
        # 8 向 60m 内打不到墙，test_city 的近墙断言会红）。收小到 200m 让打分偏向
        # 真正的密街，出生点回到楼群里。
        'spawnAuto': {'radius': 200.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 汕尾城区围着品清湖：湖是 OSM natural=water(lagoon)，由 6 条**开口** outer way 组成，
        # 内陆分支必须开 assembleRelations 才拼得回整块（逐条补首尾会把 4,595 栋楼画进湖里）。
        # 框内 3 条 natural=coastline 都在西缘 lon≈115.34（品清湖出海口），side='osm' 按岸线方向
        # 闭合出那一带海面，不假设海在正南。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20, 'assembleRelations': True}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2272 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；西南侧海面由 OSM 海岸线闭合，内陆水面（品清湖等）取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2272, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The sea south-west of the city is closed from the OSM coastline and inland water '
                     '(including the Pinqing lagoon) comes from OSM natural=water; water is render-only. Street '
                     'furniture is procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # A 批 4（2026-12-14）：河源源城、阳江江城。GloBFP 36,080 / 53,094 栋（阳江是目前最大新城）。
    # 只算 GloBFP 就远超 data.ts 的 20,000 栋单 JSON 上限 → 两城都 tileOnly，不保留单 JSON 回退。
    # origin 一律取 bbox 中心（W-047）：bounds 关于原点对称由 test_origin_is_the_sample_centre 守。
    'heyuan': {
        'name': '河源 · 源城',
        'origin': (114.700, 23.745),
        'bbox': (114.655, 23.700, 114.745, 23.790),
        'output': 'heyuan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'heyuan-globfp.geojson',
            'buildings': 'heyuan-osm.json', 'roads': 'heyuan-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 东江/新丰江在框内；框内 OSM 没有 coastline（实测 0 条）→ 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2263/2265 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；东江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2263/2265, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    'yangjiang': {
        'name': '阳江 · 江城',
        'origin': (111.975, 21.860),
        'bbox': (111.930, 21.815, 112.020, 21.905),
        'output': 'yangjiang.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'yangjiang-globfp.geojson',
            'buildings': 'yangjiang-osm.json', 'roads': 'yangjiang-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 阳江靠海，但城区 bbox 在漠阳江下游城区、不含海：框内实测 0 条 coastline，
        # 只有 36 个 natural=water 内陆水面 → 只开 inland 分支，不是"缺了整片海"。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2267 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；漠阳江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2267, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # A 批 5（2026-12-14）：清远清城、潮州湘桥。GloBFP 21,969 / 57,802 栋。
    # 两城只算 GloBFP 就超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly，不保留单 JSON 回退。
    # origin 一律取 bbox 中心（W-047）：bounds 关于原点对称由 test_origin_is_the_sample_centre 守。
    'qingyuan': {
        'name': '清远 · 清城',
        'origin': (113.055, 23.6825),
        'bbox': (113.010, 23.640, 113.100, 23.725),
        'output': 'qingyuan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'qingyuan-globfp.geojson',
            'buildings': 'qingyuan-osm.json', 'roads': 'qingyuan-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 北江/大燕河在框内；框内 OSM 没有 coastline（实测 0 条）→ 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；北江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    'chaozhou': {
        'name': '潮州 · 湘桥',
        'origin': (116.6215, 23.6575),
        'bbox': (116.578, 23.615, 116.665, 23.700),
        'output': 'chaozhou.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'chaozhou-globfp.geojson',
            'buildings': 'chaozhou-osm.json', 'roads': 'chaozhou-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 韩江在框内；框内 OSM 没有 coastline（实测 0 条）→ 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2273 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；韩江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2273, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # A 批 6（2026-12-14）：揭阳榕城、云浮云城（广东收官两城）。GloBFP 44,113 / 14,071。
    # 揭阳只算 GloBFP 就超 data.ts 的 20,000 栋单 JSON 上限；云浮 17,164（未去重）虽在 2 万内，
    # 但 bbox 跨度 0.088°≈9.8km，局部坐标贴 ±5km 上限 → 两城统一 tileOnly，不保留单 JSON 回退。
    # origin 一律取 bbox 中心（W-047）：bounds 关于原点对称由 test_origin_is_the_sample_centre 守。
    'jieyang': {
        'name': '揭阳 · 榕城',
        'origin': (116.3715, 23.5525),
        'bbox': (116.328, 23.510, 116.415, 23.595),
        'output': 'jieyang.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'jieyang-globfp.geojson',
            'buildings': 'jieyang-osm.json', 'roads': 'jieyang-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 榕江在框内；框内 OSM 没有 coastline（实测 0 条）→ 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2273 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；榕江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2273, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    'yunfu': {
        'name': '云浮 · 云城',
        'origin': (112.044, 22.930),
        'bbox': (112.000, 22.888, 112.088, 22.972),
        'output': 'yunfu.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'yunfu-globfp.geojson',
            'buildings': 'yunfu-osm.json', 'roads': 'yunfu-osm.json',
        },
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 南江/新兴江在框内；框内 OSM 没有 coastline（实测 0 条）→ 只开内陆水面分支。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2261 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；南江等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2261, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Inland water comes from OSM natural=water and is render-only. Street furniture is '
                     'procedural. Combined derived data retains ODbL obligations.'),
        },
    },
    # 省域扩样（2026-12-07）：15×15km 标准样区（225 km²），与 dongguan/huizhou 同一口径。
    # 广州用 GloBFP grid 2264 官方分块（与深圳各场景同块）。
    # 内陆场景：珠江前后航道在框内，但没有 OSM coastline → water 只开 inland 分支。
    # 楼数远超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly，运行时入口是 assets/city/guangzhou/index.json。
    'guangzhou': {
        'name': '广州 · 天河—越秀—海珠',
        'origin': (113.350, 23.125),
        'bbox': (113.277, 23.057, 113.423, 23.193),
        'output': 'guangzhou.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'guangzhou-globfp.geojson',
            'buildings': 'guangzhou-osm.json', 'roads': 'guangzhou-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        # 500m 内楼最多的道路顶点；within 限制在场景中心 1.2km，避免出生点落到边缘。
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 珠江前后航道是 OSM natural=water 的内陆水面（广州段没有 coastline 标签）。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、珠江前后航道与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；广州为内陆场景，珠江前后航道水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Guangzhou frame has no coastline; the Pearl River channels come from OSM '
                     'natural=water and are render-only. Street furniture is procedural. Combined derived data '
                     'retains ODbL obligations.'),
        },
    },
    # 珠江口西岸三城 + 湛江（2026-12-07）：同一套 15×15km 标准样区口径。
    # 中山/江门/佛山在 GloBFP grid 2264（与广州同块），湛江在 grid 2266（单独一块）。
    # 中山/江门临珠江口、湛江临海 → coastline 分支（照抄 baoan，side='osm' 不假设海在正南）；
    # 佛山是内陆（无海岸线）→ 只开 inland 分支，不伪造海面。
    # 四城楼数都远超 data.ts 的 20,000 栋单 JSON 上限 → tileOnly，运行时入口是
    # assets/city/<scene>/index.json。
    'zhongshan': {
        'name': '中山 · 石岐—东区—火炬',
        'origin': (113.400, 22.550),
        'bbox': (113.327, 22.482, 113.473, 22.618),
        'output': 'zhongshan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'zhongshan-globfp.geojson',
            'buildings': 'zhongshan-osm.json', 'roads': 'zhongshan-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        # 2026-12-09 W-009：中山纪念图书馆的室内（22 件 zsml_* 里的内部件）。
        # **必须写在 spec 里**：手改 zhongshan.json 会在每次重烘时被清空（本轮丢过一次）。
        # 房间几何由 `interiors_payload()` 从 OSM 轮廓内缩 6m 现算（75×146m），
        # 2026-12-09 W-014 收成 **44×84m** 的阅览区，**门锚定**（anchor='portal'）：
        # 门（portal.center=[-1659.58, 3207.38]，楼南墙、朝向场景 spawn）不动，落在房间局部
        # z=0 那条边界（南墙）上；房间往楼内收 84m 深、东西各 22m，x∈[-22,22]、z∈[0,84]。
        # 84 是实测底：书架背板 z=76.97 + 见方 0.5 余量 + 内缩框可用的 77.1m 留 7m 门口缓冲区
        # 与 3.6m 书架后墙。44×32 装不下门（门在旧局部西南角系 (14.2,−63.8)，W-014 实测），
        # 硬凑 32 得把门搬到东墙（20.25m 离墙，生成器拒）或把书架搬回门口——二者都不许。
        # 为什么不能只改 roomInset：内缩框 75×146 缩 21.5m 后剩 44×115，门从南墙翻到东墙。
        # 所以换原点：局部坐标 = 门锚定系 —— 书架 (20,13)→(5.8,76.8)、站位 (20,9)→(5.8,72.8)，
        # 家具相互位置与朝向一点没动（同一平移 −14.2 / +63.8），只是坐标系换了。
        # 62 件家具（2 书架 + 60 书脊）由 `zhongshan_interiors_furniture()` 按规则生成，
        # 以 `furnitureInDoorFrame()` 平移到门锚定系。
        'interiors': [
            {
                'id': 'way/639608108',
                'style': 'reading',
                'height': 9.0,
                'roomInset': 6,
                'roomSize': [44, 84],
                # portalOffset 必须是 1.0（W-006 实测值）：2.0 会让门口中心沿法向外移 1m，
                # 与 `verify-zsml-wired.py` 的 EXPECTED 和 `tmp/_zsml_w6_interior.py` 的
                # 重推导对不上（差 1.0m）。
                'portalOffset': 1.0,
                'portalRadius': 6.0,
                # 门锚定：房间局部原点 = 门；spawn 就是"门内 4m"在新坐标系里的位置
                # （门局 (14.2,0) → 新局 (14.2,4.0)）。写成显式坐标而不是 spawnOffset，
                # 是因为原点换了、offset 语义也跟着变，写死一个数比藏在算法里可读。
                'anchor': 'portal',
                'spawn': [14.2, 4.0],
                # 旧局部坐标 = 世界 − 内缩框西南角；新坐标 = 世界 − 门 = 旧 − (门局部)。书架在原原点
                # 系 (20,13) → 门局 (5.8,76.8)：减门局 (14.2,0) 的 x、加 63.8 的 z。
                'furniture': furnitureInDoorFrame(zhongshan_interiors_furniture(), -14.2, 63.8),
            },
        ],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 中山北临珠江口（横门水道/洪奇沥），但 **bbox 内 OSM 没有 natural=coastline 元素**
        # （实测 12,623 个要素里 coastline=0，原始未裁文件里也是 0），所以不能走 coastline 分支
        # —— 那会在 `coast_side_water` 里抛「海岸线缺失」。这里只开 inland：横门水道/洪奇沥
        # 在 OSM 里是 natural=water 的 river 多边形（214 个 ≥300m² 的水面），真实几何照画。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；中山为内陆场景（框内 OSM 无海岸线），横门水道/洪奇沥等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Zhongshan frame has no OSM coastline; the Hengmen waterway comes from OSM '
                     'natural=water and is render-only. Street furniture is procedural. Combined derived data '
                     'retains ODbL obligations.'),
        },
    },
    'jiangmen': {
        'name': '江门 · 蓬江—江海',
        'origin': (113.100, 22.600),
        'bbox': (113.027, 22.532, 113.173, 22.668),
        'output': 'jiangmen.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'jiangmen-globfp.geojson',
            'buildings': 'jiangmen-osm.json', 'roads': 'jiangmen-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 江门东临西江/江门水道，同样 **bbox 内没有 natural=coastline**（7,648 个要素里 0 个）。
        # 西江干流（way/171062735，810 万 m²）、江门河、天沙河在 OSM 里都是 natural=water，
        # 走 inland 分支画真实几何；不伪造海面。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、西江/江门河水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；江门为内陆场景（框内 OSM 无海岸线），西江/江门河/天沙河水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Jiangmen frame has no OSM coastline; the West River and Jiangmen River come '
                     'from OSM natural=water and are render-only. Street furniture is procedural. Combined derived '
                     'data retains ODbL obligations.'),
        },
    },
    'foshan': {
        'name': '佛山 · 禅城—南海',
        'origin': (113.175, 23.075),
        'bbox': (113.102, 23.007, 113.248, 23.143),
        'output': 'foshan.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'foshan-globfp.geojson',
            'buildings': 'foshan-osm.json', 'roads': 'foshan-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 佛山是内陆（无海岸线）：只开 inland 分支，不伪造海面。
        'water': {'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2264 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、水系与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；佛山为内陆场景（无海岸线），汾江/东平水道等水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2264, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. The 15x15km Foshan frame has no coastline; inland waterways come from OSM '
                     'natural=water and are render-only. Street furniture is procedural. Combined derived data '
                     'retains ODbL obligations.'),
        },
    },
    'zhanjiang': {
        'name': '湛江 · 赤坎—霞山',
        'origin': (110.375, 21.250),
        'bbox': (110.302, 21.182, 110.448, 21.318),
        'output': 'zhanjiang.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'zhanjiang-globfp.geojson',
            'buildings': 'zhanjiang-osm.json', 'roads': 'zhanjiang-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 湛江临湛江湾（海在东/南，且框内含海湾）：side='osm' 不假设海在正南。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2266 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；湛江湾海面由 OSM 海岸线闭合，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2266, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Zhanjiang Bay is closed from the OSM coastline and inland water comes from OSM '
                     'natural=water; water is render-only. Street furniture is procedural. Combined derived data '
                     'retains ODbL obligations.'),
        },
    },
    # —— 港澳珠三城（2026-12-07）：同属 GloBFP 分块 2269（HKMacauCN_guangdongCN，914,265 栋），
    # 三城一次扫描裁出。15×15km 统一口径（bbox 中心 = origin），本地 bounds ±7530m，
    # 因此都是 `tileOnly`：运行时入口是 assets/city/<scene>/index.json，不读单 JSON。
    # 三面是海，`water` 必须走 coastline 分支（照抄 baoan 的 `side='osm'`，不假设海在正南）：
    # 香港/澳门都是岛屿+半岛，岸线走向各不相同，用南沿闭合会把陆地判成海。
    'zhuhai': {
        'name': '珠海 · 香洲—拱北—情侣路',
        'origin': (113.600, 22.300),
        'bbox': (113.527, 22.232, 113.673, 22.368),
        'output': 'zhuhai.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'zhuhai-globfp.geojson',
            'buildings': 'zhuhai-osm.json', 'roads': 'zhuhai-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        # `within` 放宽到 3000m（其余城照抄 luohu 的 1200m）：珠海建成区沿海岸线呈长条，
        # 框中心 113.60,22.30 落在情侣路外侧的海面上，1200m 内一个道路顶点都没有
        # （实测最近顶点 1693m），照抄 1200 会直接抛「场景内没有可用道路顶点」。
        'spawnAuto': {'radius': 500.0, 'within': 3000.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 珠海三面是海（东侧伶仃洋、南侧拱北对澳门）：照抄 baoan 的 coastline 分支。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2269 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；海面由 OSM 海岸线闭合，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2269, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Sea is closed from the OSM coastline and inland water comes from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. Combined derived data retains ODbL '
                     'obligations.'),
        },
    },
    'hongkong': {
        'name': '香港 · 港岛北岸—九龙—维港',
        'origin': (114.175, 22.300),
        'bbox': (114.102, 22.232, 114.248, 22.368),
        'output': 'hongkong.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'hongkong-globfp.geojson',
            'buildings': 'hongkong-osm.json', 'roads': 'hongkong-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 香港：维多利亚港横穿框内，港岛北岸与九龙半岛隔海相望。必须 `side='osm'`
        # （南沿闭合会把九龙整个判成海）；海面只渲染不碰撞。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2269 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；海面由 OSM 海岸线闭合，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2269, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Sea is closed from the OSM coastline and inland water comes from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. Combined derived data retains ODbL '
                     'obligations.'),
        },
    },
    'macau': {
        'name': '澳门 · 半岛—氹仔—路环',
        # 2026-12-13 W-047：origin 由**裁剪前**对称框中心 22.175 改为**裁剪后**框中心
        # (22.107+22.232)/2 = 22.1695。2026-12-08 北京界为消重叠从 22.243 裁到 22.232
        # （见下 bbox 注释）后 origin 没有跟着重算，导致局部系整体比框中心偏北约 609 m
        # （旧 bounds z=[-6311.76, 7529.82]，|zmin+zmax|=1218，test_origin_is_the_sample_centre
        # 因此红）。重定后 bounds 关于原点对称，该断言转绿；全城局部坐标沿 -z 平移约 609 m，
        # 需同步重烘单 JSON + 瓦片（W-047）。
        'origin': (113.550, 22.1695),
        # 北界 22.232 而不是 22.243：与珠海 bbox 的南界（22.232）对齐，
        # 消除两城 12km² 的重叠（重叠区会被 `world_index.py` 判成同一批全局格，
        # 后到的一方整片被丢——实测珠海丢了 14 片）。
        # 澳门最北是关闸 22.216，22.232 仍高于它，不损失任何澳门陆地。
        'bbox': (113.477, 22.107, 113.623, 22.232),
        'output': 'macau.json',
        'tilesByDefault': True,
        'tileOnly': True,
        'roadClearance': True,
        'roadWidths': ARTERIAL_WIDTHS,
        'inputs': {
            'globfp': 'macau-globfp.geojson',
            'buildings': 'macau-osm.json', 'roads': 'macau-osm.json',
        },
        # 2026-12-08：把 OSM 的建筑接进来（楼名/层数/真实高度）。
        # 广东 PBF 里有 54.7 万个建筑 way，其中 10.9 万带 name、9.7 万带 building:levels。
        # 不接的话这些城市全是 GloBFP 的无名灰盒子（实测 9 城 name=0、levels=0）。
        # `extraBuildingSkipInvalid`：OSM 批量楼常有自交/极细碎轮廓，
        # 跳过并计入 cleaning 比整城构建失败有用（地标仍保持'宁报错不静默'）。
        'extraBuildingsFromOsmAll': 'buildings',
        'extraBuildingSkipInvalid': True,
        'extraBuildingMetresPerLevel': 3.5,
        'landmark': None,
        'landmarks': [],
        'spawnAuto': {'radius': 500.0, 'within': 1200.0, 'margin': 20.0},
        'street': {
            'pavingHeight': 0.12,
            'pavingBoxes': [],
            'placements': [],
            'autoPlacements': {'radius': 700.0, 'spacing': 12.0, 'target': 160,
                               'lampCycle': 4, 'margin': 5.0},
            'canopy': None,
            'signs': None,
        },
        # 澳门由半岛+氹仔+路环组成，三块都被海隔开，框内海面占比很高。
        # 只有 `side='osm'` 能按岸线走向判海陆；用矩形背景板会把半岛之外全画成陆地。
        # `islandHoles`（2026-12-12，W-044）：OSM 海岸线把氹仔/路环/机场等画成闭合环，
        # split 后它们是海面的 inner ring（18 个孔、约 26km²）；旧代码只取外环 → 2,944 栋楼、
        # 23.9% 建筑面积泡在水里（docs/world/体检/macau-20261212.md §9）。运行时水面格式
        # 没有 holes（world/src/city/geometry.ts#waterGeometry 逐环填充），所以用"钥匙孔"
        # 单环表达孔洞，见 keyhole_ring。只有本场景开，其它城的 water 字节不变。
        'water': {'coastline': {'side': 'osm', 'simplifyM': 1.0, 'minAreaM2': 20000.0,
                                'maxRings': 4, 'level': -0.1,
                                'islandHoles': {'minAreaM2': 10000.0}},
                  'inland': {'minAreaM2': 300.0, 'maxRings': 20}},
        'greens': {'minAreaM2': 50.0, 'simplifyM': 0.5, 'roadClearanceM': 0.3, 'buildingClearanceM': 0.5},
        'elevated': {'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0, 'minLengthM': 40.0},
        'attribution': [
            {'label': '建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374, doi:10.5194/essd-16-5357-2024）· CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）· 已修改：轮廓裁剪/简化、高度按镜头聚合（grid 2269 官方分块）', 'url': GLO_BFP_URL},
            {'label': '路网、海岸线、水面与 landuse：OpenStreetMap 贡献者 · ODbL 1.0', 'url': OSM_URL},
        ],
        'note': '平地近似；建筑高度为 3D-GloBFP 模型估算；海面由 OSM 海岸线闭合并为岛屿挖孔，内陆水面取 OSM natural=water，只渲染不碰撞；道路宽度为推定值。',
        'provenance': {
            'note': ('Extruded massing only. Building heights are 3D-GloBFP model estimates (grid 2269, '
                     'CC BY 4.0), not surveyed heights. Surface roads use inferred widths including trunk/motorway '
                     'links. Sea is closed from the OSM coastline and inland water comes from OSM natural=water; '
                     'water is render-only. Street furniture is procedural. Combined derived data retains ODbL '
                     'obligations.'),
        },
    },
}

SCENE_NAMES = tuple(sorted(SCENES))


def osm_feature_centroid(config, identify):
    """从场景的 OSM 输入里取一个要素的质心（场景局部米制）。

    为什么现算而不是写死：屋顶中心手填过一次就错位了约 900m（2026-11-23 修正）。
    复用 `frame(config['origin'])`，与建筑/道路同一套投影；换 OSM 快照时中心跟着动。
    找不到要素直接抛错——静默退回 (0,0) 会把屋顶放到原点上。
    """
    source = DEFAULT_SOURCE / config['inputs']['osm']
    payload = json.loads(source.read_text(encoding='utf-8'))
    for feature in payload['features']:
        if not identify(feature):
            continue
        local = transform(frame(config['origin']), shape(feature['geometry']))
        centroid = local.centroid
        return [round(centroid.x, 2), round(centroid.y, 2)]
    raise ValueError(f'{source.name} 里找不到用于定位地标的要素')


# 市民中心大屋顶：中心 = OSM relation/10837975（building=civic，name=市民中心）的质心，
# 长轴沿东西（yaw=0）。旧值 (928,-498) 错位约 900m，见 futian 配置里的说明。
for _spec in SCENES['futian']['roofWaves']:
    _spec['roofWave']['center'] = osm_feature_centroid(
        SCENES['futian'],
        lambda feature: feature.get('id') == 'relation/10837975'
        or (feature.get('properties') or {}).get('name') == '市民中心')
    _spec['roofWave']['yaw'] = 0


def polygons(geometry):
    """Polygon / MultiPolygon / 空几何 → 只含 Polygon 的列表。"""
    if geometry.geom_type == 'Polygon':
        return [geometry]
    return [p for p in getattr(geometry, 'geoms', []) if p.geom_type == 'Polygon']


def ring(coordinates):
    """Shapely 闭合环 → 数据里的 2 位小数开放环（末点重复，去掉）。"""
    return [[round(x, 2), round(z, 2)] for x, z in list(coordinates)[:-1]]


def wall_distance(prepared_buildings, x, z, ux, uz, minimum=3.0, maximum=60.0, step=0.5):
    """沿单位方向 (ux, uz) 从 (x, z) 采样，返回第一次进入建筑的距离；打不到返回 None。

    与 scripts/verify/verify-nanshan-city.py 的 8 向 raycast 判定口径对齐
    （3m < 墙距 < 60m），保证数据生成时"出生点附近有墙可冲撞"。
    """
    distance = minimum
    while distance <= maximum:
        if prepared_buildings.contains(Point(x + ux * distance, z + uz * distance)):
            return distance
        distance += step
    return None


def find_spawn(roads, building_polygons, boundary, ground_y, margin=20.0, hint=None):
    """沿道路中线找可复现的清水出生点：距建筑 >3m，且 8 个方向 3–60m 内能打到楼墙。

    `ground_y` 是出生点的 y：有铺装时传铺装顶（0.12），没有铺装时传 0（脚下真实碰撞面）。
    不写死经纬度：南山道路与福田完全不同，写死一个点等于把一处坐标搬过来。
    `hint` 是局部米制的取样偏好（场景里的 spawnHint）：候选按"离 hint 近"排序，
    否则第一个可用的点常常落在样区边角，镜头一进场就到城市边缘。
    排序键全是确定值，重跑结果一致。
    """
    prepared_buildings = prep(unary_union(building_polygons))
    tree = STRtree(building_polygons)
    minx, minz, maxx, maxz = boundary.bounds
    hint_point = Point(hint[0], hint[1]) if hint else Point(0.0, 0.0)
    directions = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)]
    candidates = []
    for index, road in enumerate(roads):
        points = road['points']
        for (ax, az), (bx, bz) in zip(points, points[1:]):
            length = math.hypot(bx - ax, bz - az)
            steps = max(1, int(length // 5))
            for step in range(steps):
                t = step / steps
                candidates.append((ax + (bx - ax) * t, az + (bz - az) * t, index, road['walkway']))
    candidates.sort(key=lambda c: (round(math.hypot(c[0] - hint_point.x, c[1] - hint_point.y), 6),
                                   not c[3], c[2]))
    for x, z, _, _ in candidates:
        if not (minx + margin <= x <= maxx - margin and minz + margin <= z <= maxz - margin):
            continue
        point = Point(x, z)
        nearest = building_polygons[int(tree.nearest(point))]
        clearance = point.distance(nearest)
        # 净空要 >2m（硬规则），但墙体又要在 60m 内可达，太远就换下一个点。
        if not 3.0 <= clearance <= 60.0:
            continue
        for dx, dz in directions:
            norm = math.hypot(dx, dz)
            if wall_distance(prepared_buildings, x, z, dx / norm, dz / norm) is not None:
                return [round(x, 2), ground_y, round(z, 2)], clearance
    raise RuntimeError('在南山样区找不到满足净空与近墙条件的出生点')


def suggest_spawn(roads, buildings, boundary, ground_y, radius=500.0, within=1200.0, margin=20.0):
    """沿道路顶点找 `radius` 内楼最多的点（T-058，T-042 suggestSpawn 的 Python 同口径）。

    候选只取距场景中心 `within` 内的道路顶点；评分用楼底质心网格，平手取离中心更近的，
    保证确定性。找到后仍按硬规则校验净空 >2m，避不开时抛错而不是悄悄落点。
    """
    minx, minz, maxx, maxz = boundary.bounds
    center = ((minx + maxx) / 2, (minz + maxz) / 2)
    cell = 100.0
    grid = {}
    centroids = []
    for building in buildings:
        ring = (building.get('rings') or [[]])[0]
        if len(ring) < 3:
            continue
        point = (sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring))
        centroids.append(point)
        key = (math.floor(point[0] / cell), math.floor(point[1] / cell))
        grid.setdefault(key, []).append(point)

    def count_near(x, z):
        reach = int(math.ceil(radius / cell))
        base_x, base_z = math.floor(x / cell), math.floor(z / cell)
        total = 0
        for ix in range(base_x - reach, base_x + reach + 1):
            for iz in range(base_z - reach, base_z + reach + 1):
                for cx, cz in grid.get((ix, iz), ()):
                    if (cx - x) ** 2 + (cz - z) ** 2 <= radius * radius:
                        total += 1
        return total

    seen = set()
    best = None
    # 候选先收集，再挑"楼最多且净空够"的那个。
    #
    # 为什么不能只看 count_near（2026-12-07 珠海实测）：原来的打分是"半径内楼最多"，
    # 那恰好是**市中心最密处**——珠海把 within 放宽到 3000 之后挑中的点净空只有 0.07m，
    # 直接抛错。放宽搜索范围反而更容易挑到密的点，这个打分函数在 15km 尺度下是反的。
    #
    # 改成两段：先按 count_near 排序取前 N 个候选，再按"净空是否 >2m"筛。
    # 既有场景（福田/南山/罗湖…）的第一个候选净空本来就够，所以结果不变；
    # 只有"最密点贴着楼"的场景才会退到第二、第三候选。
    candidates = []
    for road in roads:
        for x, z in road['points']:
            if math.hypot(x - center[0], z - center[1]) > within:
                continue
            if not (minx + margin <= x <= maxx - margin and minz + margin <= z <= maxz - margin):
                continue
            key = (round(x), round(z))
            if key in seen:
                continue
            seen.add(key)
            score = count_near(x, z)
            distance = math.hypot(x - center[0], z - center[1])
            candidates.append((score, x, z, distance))
    if not candidates:
        raise RuntimeError('场景内没有可用道路顶点')
    # 同分按距离近优先，与改造前同一个排序键。
    candidates.sort(key=lambda item: (-item[0], item[3]))
    building_polygons = [Polygon(building['rings'][0], building['rings'][1:]) for building in buildings]
    # 只要"最近建筑的距离"，不需要把 14 万栋并成一个几何。
    #
    # 为什么（2026-12-08 广州实测）：`unary_union(144,208 个多边形)` 是重活，
    # 而结果只用于 `Point.distance(merged)`。距离查询用 STRtree 的 nearest 更快，
    # 且**语义等价**：点到"所有多边形的并集"的距离 == 点到"最近那个多边形"的距离
    # （并集不会让距离更小，也不会更大——最近点必在某个多边形上）。
    # 唯一差异：点在某个多边形**内部**时 distance 返回 0，nearest 也返回距离 0 的几何，
    # 下面 `clearance > 2` 的判定对两者一致。
    building_tree = STRtree(building_polygons) if building_polygons else None

    def clearance_of(point):
        if building_tree is None:
            return float('inf')
        nearest = building_tree.nearest(point)
        return point.distance(building_polygons[int(nearest)])

    # 只试前 200 个候选：再多说明这个场景几乎没有空地，报错比慢慢扫更有用。
    for score, x, z, distance in candidates[:200]:
        clearance = clearance_of(Point(x, z))
        if clearance > 2:
            return [round(x, 2), ground_y, round(z, 2)], clearance, score
        if best is None:
            best = (score, x, z, distance, clearance)
    clearance = best[4] if best else 0.0
    raise RuntimeError(f'建议出生点净空只有 {clearance:.2f}m')


def landmark_specs(config):
    """福田的单数 landmark 与南山/后续场景的复数 landmarks 合成一份有序清单。"""
    specs = []
    if config.get('landmark'):
        specs.append(config['landmark'])
    specs.extend(config.get('landmarks') or [])
    return specs


def is_shell_spec(spec):
    """壳体地标（春茧）：没有楼体、没有 OSM 轮廓，只有程序化壳体参数。"""
    return spec.get('kind') == 'shell'


def is_towers_spec(spec):
    """双塔连廊地标（腾讯滨海）：楼体是普通建筑，这里只声明桥。"""
    return spec.get('kind') == 'towers'


def bridge_payload(spec, buildings, extra_specs):
    """双塔连廊条目：桥的参数 + **两端楼的真实轮廓**。

    为什么把两端轮廓也写进地标（而不是让运行时自己找）：
    - 单 JSON 里两端就是 `buildings[]` 的普通条目，按 id 一查就有；
    - 瓦片模式下 `CityScene.data` 由索引拼出、没有逐楼清单，查不到两端 → 没有桥。
    索引带上这两栋（各 11 点）即可让两条路径共用同一份几何推导（`bridgeSpans()`），
    不必在运行时写两套逻辑，也不会出现"单 JSON 有桥、瓦片没桥"的漂移。

    轮廓取**已写进 buildings 的那一份**（`extraBuildings` 取整后的环），保证逐字节一致。
    """
    ends = []
    for building_id in dict.fromkeys(
            [bridge['from'] for bridge in spec['bridges']] +
            [bridge['to'] for bridge in spec['bridges']]):
        building = next((b for b in buildings if b['id'] == building_id), None)
        if building is None:
            raise ValueError(f"连廊端点建筑缺失：{building_id}")
        # 楼层数来自 extraBuildings 的 `levels`（OSM building:levels）：桥高按真实层高换算，
        # 不按 4.9m 通用层高反推（那样会把北塔 38 层算成 40 层，三座桥全部偏高）。
        spec_for_end = next((item for item in extra_specs if item['id'] == building_id), None)
        end = {
            'id': building['id'],
            'name': building.get('name'),
            'height': building['height'],
            'rings': [[[round(x, 2), round(z, 2)] for x, z in ring] for ring in building['rings']],
        }
        if spec_for_end and spec_for_end.get('levels'):
            end['levels'] = spec_for_end['levels']
        ends.append(end)
    return {
        'id': spec['id'],
        'name': spec['name'],
        'height': spec['height'],
        'kind': 'towers',
        'bridges': [{
            'name': bridge['name'],
            'from': bridge['from'],
            'to': bridge['to'],
            'floors': list(bridge['floors']),
            'width': bridge['width'],
        } for bridge in spec['bridges']],
        'ends': ends,
    }


def shell_payload(spec, buildings):
    """壳体条目：中心/半轴由 `shellFrom` 里那些真实体量的轮廓算出来，不手填坐标。

    覆盖整块矩形的椭圆半轴 = 半边长 × √2（矩形的角落在椭圆上），再留 1% 余量——
    不留余量的话 `shellCoveredBuildingIds()` 的"轮廓完全在壳内"判定会在角上跟浮点打平。
    """
    points = []
    for building_id in spec['shellFrom']:
        building = next((b for b in buildings if b['id'] == building_id), None)
        if building is None:
            raise ValueError(f"壳体覆盖的体量缺失：{building_id}")
        for ring_points in building['rings']:
            points.extend(ring_points)
    xs = [point[0] for point in points]
    zs = [point[1] for point in points]
    margin = 1.01
    return {
        'id': spec['id'],
        'name': spec['name'],
        'height': spec['height'],
        'kind': 'shell',
        'shell': {
            'center': [round((min(xs) + max(xs)) / 2, 2), round((min(zs) + max(zs)) / 2, 2)],
            'radii': [round((max(xs) - min(xs)) / 2 * math.sqrt(2) * margin, 2),
                      round((max(zs) - min(zs)) / 2 * math.sqrt(2) * margin, 2)],
            'height': spec['height'],
            'ribs': spec.get('ribs', 28),
        },
    }


def landmark_payload(spec, buildings, extra_specs=()):
    """一个 landmarks[] 条目：收分塔写 `profile`，壳体写 `kind/shell`，双塔写 `kind/bridges`。"""
    if is_shell_spec(spec):
        return shell_payload(spec, buildings)
    if is_towers_spec(spec):
        return bridge_payload(spec, buildings, extra_specs)
    return {
        'id': spec['id'],
        'name': spec['name'],
        'height': spec['height'],
        'profile': [list(point) for point in spec['profile']],
    }


def element_index(raw):
    """Overpass JSON / GeoJSON 的 id → 元素 索引（带缓存）。

    为什么必须建索引（2026-12-08 香港实测）：`landmark_geometry()` 原来用
    `next((e for e in raw['elements'] if ...), None)` 线性查找，而省域城的
    OSM 裁片有 1.3–12.7 万个元素、要查 1.8–3.7 万次（每栋 OSM 楼一次）——
    香港是 3.66 万 × 12.7 万 ≈ **46 亿次比较**，构建跑到 7 分钟以上还没转完几何。
    建索引后是 O(1) 查表，同一份数据秒级完成。

    索引挂在 `raw` 对象本身上（`id()` 做键的弱引用不可靠，直接存属性）：
    同一份裁片在一次构建里只解析一次，天然复用。
    """
    cached = getattr(raw, '_aio_element_index', None) if not isinstance(raw, dict) else raw.get('_aio_element_index')
    if cached is not None:
        return cached
    index = {}
    if 'features' in raw:
        for feature in raw['features']:
            index[feature.get('id')] = feature
    else:
        for element in raw.get('elements', []):
            element_type = element.get('type', 'way')
            index[f"{element_type}/{element.get('id')}"] = element
            # 同时登记裸 id：配置里有时只写数字（`extraBuildings` 的旧写法）。
            index.setdefault(element.get('id'), element)
    if isinstance(raw, dict):
        raw['_aio_element_index'] = index
    return index


def landmark_geometry(spec, sources, to_local):
    """从输入裁片里取出一个核验地标/补充建筑在局部米制下的轮廓（Polygon）。

    也服务于 `extraBuildings`：那一档不需要 `profile`，但同样按 id 精确取 OSM 轮廓，
    并可选地用 `osmName` / `osmHeight` 做一致性校验（对不上就报错，不静默用别处的几何）。

    兼容两种输入：OSM GeoJSON（`features[].id` 形如 `way/535860513`）与
    Overpass JSON（`elements[].type/id` 是分开的字段）。只按 id 精确匹配，
    不拿"最近的一栋楼"冒充；wikidata / OSM 名称与高度只是可选的交叉校验。
    """
    raw = sources[spec.get('input', 'osm')]
    index = element_index(raw)
    if 'features' in raw:
        feature = index.get(spec['id'])
        if feature is None:
            raise ValueError(f"地标轮廓缺失：{spec['id']}")
        properties = feature.get('properties') or {}
        geometry = shape(feature['geometry'])
    else:
        feature = index.get(spec['id'])
        if feature is None:
            element_type, _, element_id = str(spec['id']).partition('/')
            feature = index.get(int(element_id or spec['id']))
        if feature is None:
            raise ValueError(f"地标轮廓缺失：{spec['id']}")
        properties = feature.get('tags') or {}
        geometry = Polygon([(point['lon'], point['lat']) for point in feature['geometry']])
    if spec.get('wikidata') and properties.get('wikidata') != spec['wikidata']:
        raise ValueError(f"{spec['id']} 的 wikidata 与配置不一致")
    if spec.get('osmName') and properties.get('name') != spec['osmName']:
        raise ValueError(f"{spec['id']} 的 name 与配置不一致：{properties.get('name')!r}")
    if spec.get('osmHeight') is not None and properties.get('height') != str(spec['osmHeight']):
        raise ValueError(f"{spec['id']} 的 OSM height 与配置不一致：{properties.get('height')!r}")
    tower = transform(to_local, geometry)
    if tower.geom_type != 'Polygon' or not tower.is_valid or tower.area < 4:
        raise ValueError(f"{spec['id']} 的轮廓不是有效多边形")
    return tower


def bridge_axis_payload(spec, source, to_local):
    """跨海大桥（深圳湾公路大桥）：把 OSM 里同名 way 收成**一条连续轴线**。

    为什么单独一个函数而不是走 `extraBuildings`：大桥不是"体块"，它是一条 3.4km 的
    弯曲轴线 + 主跨/桥墩/塔。走建筑路径会被画成一个巨大的挤出盒子（和把春茧画成收分塔
    同一个错误）。运行时由 `bridgeAxisGeometry()` 沿轴线铺桥面 + 架塔。

    拼接规则：同名 way 可能被 OSM 拆成很多段（上下行各一条、口岸互通若干），
    按端点最近贪心串成折线；**接不上的段直接报错**，不静默丢——丢了桥就断成几截，
    而断口在 3km 外根本看不出来。
    """
    raw = json.loads((Path(source) / spec['input']).read_text(encoding='utf-8'))
    name_pattern = spec['namePattern']
    ways = []
    for element in raw['elements']:
        tags = element.get('tags') or {}
        if element.get('type') != 'way' or not re.search(name_pattern, tags.get('name', '')):
            continue
        points = [to_local(p['lon'], p['lat']) for p in element.get('geometry') or []]
        if len(points) < 2:
            continue
        ways.append({'id': element['id'], 'tags': tags, 'points': points})

    if not ways:
        raise ValueError(f"大桥轴线缺失：没有任何 way 匹配 {name_pattern!r}")

    # 只保留"主线"：车道数最多、layer 最低的那一组。口岸互通（lanes 1–2、layer 2–3）
    # 与主线并行且交错，混进来会把轴线拧成一团。
    lanes = [int(w['tags'].get('lanes', 0) or 0) for w in ways]
    max_lanes = max(lanes)
    main = [w for w in ways if int(w['tags'].get('lanes', 0) or 0) == max_lanes]
    if spec.get('lanes') is not None:
        main = [w for w in ways if int(w['tags'].get('lanes', 0) or 0) == int(spec['lanes'])]

    def length(points):
        return sum(math.dist(points[i], points[i + 1]) for i in range(len(points) - 1))

    main.sort(key=lambda w: -length(w['points']))
    # 上下行是两条几乎重合的长 way：取最长的一条当轴线基准，另一条用来核对**双幅总宽**。
    # 但只有"长主线"才配得上这个公式：匝道（几百米、与主线交错）的"最近点"会跳到主线
    # 另一侧，量出 88m 这种离谱宽度。所以只有 `dualCarriageway` 为真时才做双幅推算。
    primary = main[0]['points']
    secondary = None
    if spec.get('dualCarriageway') and len(main) > 1:
        secondary = main[1]['points']
        gaps = []
        for point in primary[::max(1, len(primary) // 20)]:
            gaps.append(min(math.dist(point, other) for other in secondary))
        # 两条中心线之间的距离 = 双幅中心距；桥面总宽 ≈ 中心距 + 单幅宽。
        # 公开资料：桥面宽 38.6m、双向六车道 → 单幅约 19.3m（中心距 19.67m 与它对得上）。
        centre_gap = sum(gaps) / len(gaps)
        width = centre_gap + float(spec.get('carriagewayWidth', 19.3))
    else:
        # 匝道/单幅：直接用配置的单幅宽（公开资料给的是主桥总宽，不能套到匝道上）。
        width = float(spec.get('deckWidth', spec.get('carriagewayWidth', 19.3)))

    # 轴线方向统一成"从北往南"（z 递增），便于按里程定位主跨。
    axis = list(primary)
    if axis[0][1] > axis[-1][1]:
        axis.reverse()
    total = length(axis)

    if total < float(spec.get('minLength', 1000)):
        raise ValueError(f"大桥轴线过短（{total:.0f}m）：way 拼接失败")
    if any(abs(value) > coord_limit([v for point in axis for v in point]) for point in axis for value in point):
        raise ValueError(f'大桥轴线超出坐标上限 {coord_limit([v for point in axis for v in point]):.0f}m')

    return {
        'id': spec['id'],
        'name': spec['name'],
        # 桥面中心线高度（米）：主跨通航净空 + 桥面结构厚度的近似值，
        # 公开资料只给通航净高，不给桥面绝对高程，这里取"高于水面 12m"的常见跨海桥口径。
        'deckHeight': float(spec.get('deckHeight', 12.0)),
        'deckWidth': round(width, 2),
        'axis': [[round(x, 2), round(z, 2)] for x, z in axis],
        'length': round(total, 1),
        # 通航孔主跨（米）：公开资料「设南、北两个通航口，主跨 210m 与 180m」。
        # 桩号资料没给，运行时按"居中排布"放置，并在 provenance 里标注为推定。
        'spans': [float(span) for span in spec.get('spans') or []],
        # 塔顶高出桥面（米）：公开资料「两座塔高近 140m」，桥面离水面 12m → 约 128m。
        'towerHeight': float(spec.get('towerHeight', 128.0)),
        'ways': [{'id': w['id'], 'lanes': w['tags'].get('lanes'), 'layer': w['tags'].get('layer'),
                  'length': round(length(w['points']), 1)} for w in sorted(ways, key=lambda w: -length(w['points']))],
    }


def inland_only_water(roads_source, to_local, config, boundary):
    """只出内陆水面（OSM natural=water / waterway=riverbank），不铺任何海面板。

    为什么需要这个函数（2026-12-07）：内陆城市（龙岗、东莞、惠州、佛山）的
    SCENES 配置写的是 `'water': {'inland': {...}}`——注释也明说"只出内陆水面"，
    但原来的分支逻辑是 `if coastline: ... elif coastline: ... else: water_payload(...)`，
    而 `water_payload` 是"南边界以南的海面背景板"。于是**没有海岸线的内陆城也被
    铺了一块假海**：龙岗当年能过只是因为 5×5km 的框够小（最远 4568m < 5000m 上限），
    不是因为这个分支正确。15×15km 的东莞/惠州一上来就撞上限（9531m），
    把"假海"这个既有 bug 暴露出来了。

    海面只在真的配了 `coastline` 或显式 `extendX`/`depth` 时才铺。
    """
    minimum_area = float((config['water'].get('inland') or {}).get('minAreaM2', 300.0))
    max_rings = int((config['water'].get('inland') or {}).get('maxRings', 20))
    simplify = float((config['water'].get('inland') or {}).get('simplifyM', 1.0))
    candidates = []
    for item in roads_source['elements']:
        tags = item.get('tags') or {}
        if tags.get('natural') != 'water' or tags.get('aio:role') == 'inner':
            continue
        geometry = item.get('geometry') or []
        if len(geometry) < 4:
            continue
        points = [to_local(point['lon'], point['lat']) for point in geometry]
        if points[0] != points[-1]:
            points.append(points[0])
        try:
            polygon = Polygon(points)
        except Exception:
            continue
        if not polygon.is_valid:
            polygon = make_valid(polygon)
        if polygon.is_empty:
            continue
        # 裁到外框：OSM 的水面 relation 常横跨整个珠三角，坐标能到框外十几公里。
        # 不裁的话 `tiles.ts#indexCoordLimit`（bounds + 4000m 余量）会拒掉整片索引，
        # 浏览器里表现为「出生瓦片加载失败」。coast_water/coast_side_water 一直都裁，
        # 只有这个内陆分支漏了（boundary 参数传了却没用）。
        clipped = polygon.intersection(boundary)
        if clipped.is_empty:
            continue
        for piece in polygons(clipped):
            if piece.area < minimum_area:
                continue
            simplified = piece.simplify(simplify, preserve_topology=True)
            if simplified.is_empty or simplified.area < minimum_area:
                continue
            candidates.append((simplified.area,
                               [[round(x, 2), round(z, 2)] for x, z in simplified.exterior.coords[:-1]]))
    candidates.sort(key=lambda item: (-item[0], len(item[1])))
    rings = [ring_points for _, ring_points in candidates[:max_rings]]
    if not rings:
        return None
    return {'rings': rings, 'level': float(config['water'].get('level', -0.1))}


def coord_limit(bounds):
    """场景允许的平面坐标上限（米），按**数据自身尺度**推导。

    为什么不再写死 5000（2026-12-07）：那 6 处 `> 5000` 的注释都写"受 data.ts 的
    5000m 校验约束"，但那个 5000 只对**单 JSON**成立。瓦片路径走
    `tiles.ts#indexCoordLimit` = `max(5000, max|bounds| + 4000)`，本来就是自适应的
    （宝安 −17384 / 龙岗 +20676 就是靠它过的）。

    15×15km 省域样区的本地 bounds 是 ±7530m，水面板再往外铺一点就到 ±9500m。
    这些场景都是 `tileOnly`（运行时只读 index.json，不读单 JSON），所以
    ±9500 的水面环对运行时完全合法——是这条守卫的旧假设过期了，不是数据错。

    口径与 `indexCoordLimit` 对齐（bounds + 4000 余量），保证生成器与运行时
    用的是同一个边界：5km/8km 既有场景 bounds 都 <5000 → 返回 5000，数字不变。
    """
    values = [abs(float(value)) for value in bounds]
    return max(5000.0, max(values) + 4000.0)


def water_payload(boundary, options):
    """南边界以南的海面：从样区南沿向南铺一块矩形背景板，东西各延 `extendX`。

    只给远景用，不参与碰撞；刻意与样区地面不重叠（z 从 bounds 南沿开始），
    避免水面盖住道路/建筑。坐标上限仍受 data.ts 的 5000m 校验约束。
    """
    xmin, _, xmax, zmax = boundary.bounds
    extend = float(options.get('extendX', 2000.0))
    depth = float(options.get('depth', 2000.0))
    level = float(options.get('level', -0.1))
    ring = [[round(xmin - extend, 2), round(zmax, 2)],
            [round(xmax + extend, 2), round(zmax, 2)],
            [round(xmax + extend, 2), round(zmax + depth, 2)],
            [round(xmin - extend, 2), round(zmax + depth, 2)]]
    if max(abs(value) for point in ring for value in point) > coord_limit(boundary.bounds):
        raise ValueError(f'水面超出坐标上限 {coord_limit(boundary.bounds):.0f}m')
    return {'rings': [ring], 'level': level}


def place_furniture(roads, building_polygons, boundary, spawn, options):
    """沿 spawn 附近主路自动生成树/灯（确定性，不写死坐标）。

    规则与 README 的零件净空一致：树距建筑 >3m、灯 >0.7m；另外保持 6m 以上间距，
    避免一棵树压着另一盏灯。主路 = 宽度 ≥7m 且不是人行道/步道；位置从道路中线
    向两侧偏移"半条路宽 + 人行道余量"，采样间隔固定，所以重跑结果一致。
    """
    radius = float(options.get('radius', 300.0))
    spacing = float(options.get('spacing', 14.0))
    target = int(options.get('target', 40))
    lamp_cycle = max(2, int(options.get('lampCycle', 4)))
    margin = float(options.get('margin', 5.0))
    required = {'tree': 3.0, 'lamp': 0.7}
    offsets = {'tree': 1.6, 'lamp': 0.9}
    spawn_point = Point(spawn[0], spawn[2])
    minx, minz, maxx, maxz = boundary.bounds
    tree = STRtree(building_polygons)
    main_roads = []
    for road in roads:
        if road['walkway'] or road['width'] < 7:
            continue
        line = LineString(road['points'])
        distance = line.distance(spawn_point)
        if distance <= radius:
            main_roads.append((round(distance, 6), road['id'], road))
    main_roads.sort(key=lambda item: (item[0], item[1]))
    placements = []
    for _, _, road in main_roads:
        line = LineString(road['points'])
        length = line.length
        if length < 1:
            continue
        samples = max(1, int(length // spacing))
        for index in range(samples + 1):
            t = index / samples
            center = line.interpolate(t, normalized=True)
            kind = 'lamp' if index % lamp_cycle == lamp_cycle - 1 else 'tree'
            before = line.interpolate(max(0.0, t - 0.5 / length), normalized=True)
            after = line.interpolate(min(1.0, t + 0.5 / length), normalized=True)
            ux, uz = after.x - before.x, after.y - before.y
            norm = math.hypot(ux, uz)
            if norm < 1e-9:
                continue
            nx, nz = -uz / norm, ux / norm
            for side in (1, -1):
                offset = road['width'] / 2 + offsets[kind]
                x, z = center.x + nx * offset * side, center.y + nz * offset * side
                if not (minx + margin <= x <= maxx - margin and minz + margin <= z <= maxz - margin):
                    continue
                point = Point(x, z)
                if point.distance(building_polygons[int(tree.nearest(point))]) <= required[kind]:
                    continue
                if any(math.hypot(x - item['x'], z - item['z']) < spacing * 0.45 for item in placements):
                    continue
                placements.append({'kind': kind, 'x': round(x, 2), 'z': round(z, 2), 'yaw': 0})
                break
            if len(placements) >= target:
                return placements
    if len(placements) < 30:
        raise ValueError(f'沿 spawn 附近主路只放下 {len(placements)} 个街道零件（需要 30–50）')
    return placements


def coast_water(roads_source, to_local, config, boundary):
    """用 OSM coastline 闭合出"海岸线以南"的海面，再裁到外框（只渲染，不参与碰撞）。

    为什么不用矩形背景板（5×5 的做法）：8×8 外框的南段本来就在深圳湾里，矩形板要么
    从外框南沿才开始（海湾里 1.4km 被画成地面），要么往北铺就会盖住后海的陆地。
    OSM coastline 是有向折线（陆地靠左），取与外框外扩区相交的最长一条链，用外扩区
    南沿把两端连起来，得到"海岸线以南"的面；再与外框求交，顶点自然都在 ±5000m 内，
    满足 data.ts 的坐标上限。链断开（海岸线没接上）时宁可报错，也不画一块假海。
    """
    options = config['water']['coastline']
    margin = float(options.get('marginDeg', 0.02))
    simplify = float(options.get('simplifyM', 1.0))
    minimum_area = float(options.get('minAreaM2', 50000.0))
    max_rings = int(options.get('maxRings', 4))
    level = float(options.get('level', -0.1))
    west, south, east, north = config['bbox']
    region = transform(to_local, box(west - margin, south - margin, east + margin, north + margin))

    lines = []
    for item in roads_source['elements']:
        if (item.get('tags') or {}).get('natural') != 'coastline':
            continue
        points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
        if len(points) < 2:
            continue
        clipped = LineString(points).intersection(region)
        if clipped.is_empty:
            continue
        if clipped.geom_type == 'LineString':
            lines.append(clipped)
        else:
            lines.extend(part for part in getattr(clipped, 'geoms', []) if part.geom_type == 'LineString')
    if not lines:
        raise ValueError('海岸线缺失：无法闭合水面')

    merged = linemerge(unary_union(lines))
    parts = [merged] if merged.geom_type == 'LineString' else list(getattr(merged, 'geoms', []))
    if not parts:
        raise ValueError('海岸线无法合并成折线')
    # 最长的一条链就是深圳湾岸线；短的小环（礁石/围合水面）不参与闭合。
    path = max(parts, key=lambda part: part.length)
    coords = list(path.coords)
    if coords[0][0] > coords[-1][0]:  # 统一成西→东，闭合时"外侧"始终是南边
        coords.reverse()
    # 局部坐标 z 向南为正：外框"南沿"是 zmax（不是 zmin），闭合线必须走南边，
    # 否则闭合出来的面会落在陆地上（spawn 与上万栋楼会被判进水里）。
    south_edge = region.bounds[3]
    sea = Polygon([*coords, (coords[-1][0], south_edge), (coords[0][0], south_edge)])
    if not sea.is_valid:
        sea = sea.buffer(0)
    if sea.is_empty or sea.geom_type not in ('Polygon', 'MultiPolygon'):
        raise ValueError('海岸线闭合失败：水面不是多边形')
    sea = sea.intersection(boundary)  # 裁到外框：不让水面溢出 bounds

    rings = []
    for polygon in polygons(sea):
        if polygon.area < minimum_area:
            continue
        simplified = polygon.simplify(simplify, preserve_topology=True)
        ring = [[round(x, 2), round(z, 2)] for x, z in simplified.exterior.coords[:-1]]
        if len(ring) < 3:
            continue
        rings.append((simplified.area, ring))
    if not rings:
        raise ValueError('海岸线闭合出的水面为空')
    rings.sort(key=lambda item: (-item[0], len(item[1])))
    rings = [ring for _, ring in rings[:max_rings]]
    if any(abs(value) > coord_limit(boundary.bounds) for ring in rings for point in ring for value in point):
        raise ValueError(f'水面超出坐标上限 {coord_limit(boundary.bounds):.0f}m')
    return {'rings': rings, 'level': level}


def keyhole_ring(polygon, minimum_hole_area=0.0):
    """把带孔多边形写成**一个**环（"钥匙孔"）：外环 + 每个孔用零宽缝隙接回外环或已连通的孔。

    为什么不用多环表达孔洞（2026-12-12，W-044）：运行时 `water.rings` 是一串
    **各自独立填充**的环（`world/src/city/geometry.ts#waterGeometry` 逐环
    `new THREE.Shape(points)`，没有 holes 概念），而 `world/src/**` 不在本任务的写域里。
    钥匙孔是这套格式下唯一能表达"面减去孔"的写法，且现有消费者全都读得对：
    - earcut（ShapeGeometry）按简单多边形三角化：外环逆时针、孔洞顺时针，实测三角面积
      等于"外环减孔洞"（1999 点、6 个孔：83.4909 vs 83.4809 km²，差值是 0.01m 取整）；
    - canvas 非零环绕（小地图/导航）与 horizon 的奇偶射线法都把孔判成外部。
    缝隙走"孔到最近边界"的最短连线（生成一棵树），所以每条缝只有几十到一百多米。
    """
    from shapely.geometry import LinearRing
    from shapely.ops import nearest_points

    def ring_points(ring):
        return [tuple(point) for point in list(ring.coords)[:-1]]

    exterior = ring_points(polygon.exterior)
    if len(exterior) < 3:
        return []
    if not LinearRing(exterior).is_ccw:
        exterior.reverse()
    holes = []
    for interior in polygon.interiors:
        if Polygon(interior).area < minimum_hole_area:
            continue
        points = ring_points(interior)
        if len(points) < 3:
            continue
        if LinearRing(points).is_ccw:  # 孔必须与外环反向，canvas 非零环绕才挖得掉
            points.reverse()
        holes.append(points)
    if not holes:
        return exterior

    # 孔洞之间（以及孔到外环）连一棵最小生成树：每条边就是一条零宽缝隙。
    nodes = ['exterior'] + list(range(len(holes)))
    shapes = {'exterior': polygon.exterior}
    for index, points in enumerate(holes):
        shapes[index] = Polygon(points).exterior
    nearest = {}
    for left in nodes:
        for right in nodes:
            if left == right:
                continue
            nearest[(left, right)] = nearest_points(shapes[left], shapes[right])
    connected = {'exterior'}
    tree = {node: [] for node in nodes}
    while len(connected) < len(nodes):
        best = None
        for parent in connected:
            for child in nodes:
                if child in connected:
                    continue
                begin, end = nearest[(parent, child)]
                distance = begin.distance(end)
                if best is None or distance < best[0]:
                    best = (distance, parent, child)
        _, parent, child = best
        begin, end = nearest[(parent, child)]
        tree[parent].append((child, begin, end))
        connected.add(child)

    def nearest_index(points, point):
        return min(range(len(points)), key=lambda i: (points[i][0] - point.x) ** 2 + (points[i][1] - point.y) ** 2)

    def walk(points, node, start):
        out = []
        attachments = {}
        for child, begin, end in tree[node]:
            attachments.setdefault(nearest_index(points, begin), []).append((child, begin, end))
        for step in range(len(points)):
            index = (start + step) % len(points)
            out.append(points[index])
            for child, begin, end in attachments.get(index, []):
                out.append((begin.x, begin.y))
                out.append((end.x, end.y))
                out.extend(walk(holes[child], child, nearest_index(holes[child], end)))
                out.append((end.x, end.y))
                out.append((begin.x, begin.y))
        return out

    return walk(exterior, 'exterior', 0)


def stitched_water_relations(roads_source, to_local):
    """把 OSM 水面 multipolygon 摊平后的 outer way 按 `aio:relation` 拼回整块面。

    为什么需要（2026-12-14，汕头/汕尾）：品清湖是一条 `natural=water`(lagoon) 关系，
    导出摊平后是 6 条**开口** outer way（首点≠末点）+ 岛屿 inner way。`coast_side_water`
    的内陆分支原来只收"已闭合"的 way，整片约 21 km² 的湖会一条不剩（实测汕尾水面
    19.5→1.3 km²）；反过来照 `inland_only_water` 那样逐条首尾相接，又会把弧线的弦
    当岸边（实测 4,595 栋楼、19.2% 建筑面积被画进湖里）。按关系拼回才有正确的岸线。
    成员被裁片丢掉、链首尾差几百米时，`Polygon(chain)` 按弦闭合（与逐 way 补首尾
    同口径），不会因为缺一段就整块丢水。inner 环（湖中岛）不参与：`water.rings`
    没有 holes 概念，岛屿只能被填成水，见 `keyhole_ring` 的说明。
    """
    groups = {}
    for item in roads_source['elements']:
        tags = item.get('tags') or {}
        if tags.get('natural') != 'water' or tags.get('aio:role') == 'inner':
            continue
        relation = tags.get('aio:relation')
        if relation is None:
            continue
        points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
        if len(points) < 2:
            continue
        groups.setdefault(relation, []).append(LineString(points))
    out = []
    for relation in sorted(groups):
        lines = groups[relation]
        if len(lines) == 1:
            chains = [lines[0]]
        else:
            merged = linemerge(unary_union(lines))
            chains = [merged] if merged.geom_type == 'LineString' else list(getattr(merged, 'geoms', []))
        for chain in chains:
            if chain.geom_type != 'LineString' or chain.length < 1.0:
                continue
            polygon = Polygon(chain)
            if not polygon.is_valid:
                polygon = polygon.buffer(0)
            for piece in polygons(polygon):
                if not piece.is_empty:
                    out.append((int(relation), piece))
    return out


def coast_side_water(roads_source, to_local, config, boundary):
    """按 OSM coastline 的方向闭合海面（陆地在走向左侧），适用于海不在正南的场景（宝安：海在西）。

    `coast_water` 假定海在外框南边，用南沿闭合；宝安中心区的岸线南北走向、海在西侧，
    那样闭合会把陆地判成海。这里不假设方位：把外框沿海岸线切开，每一块用"离它最近的
    岸线段在哪一侧"判海陆。局部坐标 z 朝南，相对经纬度是镜像的，所以 OSM 的"陆地在左"
    在局部坐标里是"陆地在右、海在左"。另可并入 OSM natural=water 内陆水面（inland）。
    """
    from shapely.ops import nearest_points, split
    options = config['water']['coastline']
    simplify = float(options.get('simplifyM', 1.0))
    minimum_area = float(options.get('minAreaM2', 50000.0))
    max_rings = int(options.get('maxRings', 4))
    level = float(options.get('level', -0.1))

    lines = []
    for item in roads_source['elements']:
        if (item.get('tags') or {}).get('natural') != 'coastline':
            continue
        points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
        if len(points) >= 2:
            lines.append(LineString(points))
    if not lines:
        raise ValueError('海岸线缺失：无法闭合水面')
    merged = linemerge(unary_union(lines))
    chains = [merged] if merged.geom_type == 'LineString' else list(merged.geoms)
    cutter = unary_union([chain.intersection(boundary) for chain in chains])
    pieces = polygons(split(boundary, cutter)) if not cutter.is_empty else [boundary]

    sea_parts = []
    for piece in pieces:
        probe = piece.representative_point()
        best = None
        for chain in chains:
            distance = chain.distance(probe)
            if best is None or distance < best[0]:
                best = (distance, chain)
        chain = best[1]
        at = chain.project(nearest_points(chain, probe)[0])
        a = chain.interpolate(max(at - 1.0, 0.0))
        b = chain.interpolate(min(at + 1.0, chain.length))
        cross = (b.x - a.x) * (probe.y - a.y) - (b.y - a.y) * (probe.x - a.x)
        if cross > 0:  # 局部坐标里在岸线走向左侧 = 海
            sea_parts.append(piece)
    if not sea_parts:
        raise ValueError('海岸线闭合出的水面为空')
    sea = unary_union(sea_parts)

    rings = []
    # `islandHoles`（2026-12-12，W-044，只有 macau 开）：海面多边形 split 后本来就带
    # inner ring（岛屿闭合岸线 = 孔），旧代码只取 exterior，把氹仔/路环/机场整片画成海。
    island_holes = options.get('islandHoles')
    for polygon in polygons(sea):
        if polygon.area < minimum_area:
            continue
        simplified = polygon.simplify(simplify, preserve_topology=True)
        if island_holes is not None:
            ring = keyhole_ring(simplified, float(island_holes.get('minAreaM2', 0.0)))
            ring = [[round(x, 2), round(z, 2)] for x, z in ring]
            # 取整后缝隙两端可能重合（<0.01m）：去掉连续重复点，否则 earcut 会多出退化边。
            ring = [point for index, point in enumerate(ring) if index == 0 or point != ring[index - 1]]
            if len(ring) < 3:
                continue
            rings.append((simplified.area, ring))
            continue
        rings.append((simplified.area, [[round(x, 2), round(z, 2)] for x, z in simplified.exterior.coords[:-1]]))
    rings.sort(key=lambda item: (-item[0], len(item[1])))
    rings = [ring for _, ring in rings[:max_rings]]

    inland = config['water'].get('inland')
    if inland:
        inland_min_area = float(inland.get('minAreaM2', 200.0))
        candidates = []

        def record(shape_, item_id):
            shape_ = shape_.intersection(boundary).difference(sea)
            for polygon in polygons(shape_):
                if polygon.area >= inland_min_area:
                    simplified = polygon.simplify(simplify, preserve_topology=True)
                    candidates.append((simplified.area, item_id,
                                       [[round(x, 2), round(z, 2)] for x, z in simplified.exterior.coords[:-1]]))

        # `assembleRelations`（只汕头/汕尾开，见 stitched_water_relations 的注释）：
        # 这两个城的内河/泻湖在 OSM 里是关系摊平后的开口 outer way，只收闭合环会整片丢掉。
        assemble = bool(inland.get('assembleRelations'))
        if assemble:
            for relation, piece in stitched_water_relations(roads_source, to_local):
                record(piece, relation)
        for item in roads_source['elements']:
            tags = item.get('tags') or {}
            if tags.get('natural') != 'water' or tags.get('aio:role') == 'inner':
                continue
            if assemble and tags.get('aio:relation') is not None:
                continue  # 该 way 已随关系拼回，别再逐 way 重复一遍
            points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
            if len(points) < 4 or points[0] != points[-1]:
                continue
            shape_ = Polygon(points)
            if not shape_.is_valid:
                shape_ = shape_.buffer(0)
            record(shape_, item['id'])
        candidates.sort(key=lambda item: (-item[0], item[1]))
        rings.extend(ring for _, _, ring in candidates[:int(inland.get('maxRings', 20)) - len(rings)])
    rings = [ring for ring in rings if len(ring) >= 3]
    if any(abs(value) > coord_limit(boundary.bounds) for ring in rings for point in ring for value in point):
        raise ValueError(f'水面超出坐标上限 {coord_limit(boundary.bounds):.0f}m')
    return {'rings': rings, 'level': level}


def apply_height_clamp(buildings, clamp):
    """把某个旋转矩形地块内、超过阈值的高度压到 `maxHeight`。

    为什么需要这个：GloBFP 是**模型估算**，个别片区会把周边高楼的高度错赋到
    低层片区（实测市民中心片区给出 123m，而真实世界是书城/音乐厅/图书馆等低层建筑）。
    直接在生成时按地块裁剪，比"把屋顶抬高去迁就错误数据"诚实得多，
    也比改 GloBFP 原始输入更可追溯（原始文件不动，裁剪记录进 provenance）。

    判定用**旋转矩形**（与屋顶同一套 center/halfLength/halfWidth/yaw），
    保证"压掉的楼"正好是"屋顶会穿模的楼"，两者不会各自漂移。

    返回被裁剪的记录（id/原高度/新高度），供 provenance 使用。
    """
    cx, cz = clamp['center']
    half_length = float(clamp['halfLength'])
    half_width = float(clamp['halfWidth'])
    yaw = float(clamp.get('yaw', 0.0))
    cos_y, sin_y = math.cos(yaw), math.sin(yaw)
    max_height = float(clamp['maxHeight'])
    only_above = float(clamp.get('onlyAbove', 0.0))

    log = []
    for building in buildings:
        ring = building['rings'][0]
        bx = sum(point[0] for point in ring) / len(ring)
        bz = sum(point[1] for point in ring) / len(ring)
        # 世界 → 地块局部（与屋顶几何同一套旋转）
        dx, dz = bx - cx, bz - cz
        local_x = dx * cos_y - dz * sin_y
        local_z = dx * sin_y + dz * cos_y
        if abs(local_x) > half_length or abs(local_z) > half_width:
            continue
        if building['height'] <= only_above:
            continue
        log.append({'id': building['id'], 'from': building['height'], 'to': max_height})
        building['height'] = max_height
        # 高度被改过就不再是"模型原始估算"：标成 estimate 且保留可追溯性。
        building['heightSource'] = 'estimate'
    return log


# --- 车道走廊净空（T-030，2026-11-26）----------------------------------------
#
# 背景：T-029 实测福田 138 栋楼压在车行道上（最严重的被 37–56m 路面中心线穿过）。
# 原因在数据层：GloBFP 是模型估算轮廓，个别楼底与 OSM 路网冲突。
#
# 规则（任务给定）：
#   走廊 = 车行道中心线 ± (width/2 + 1m)；
#   · 重叠面积占楼底 ≥ 30%，或楼底包含路面中心线 ≥ 10m → 剔除；
#   · 重叠 > 4m² 且在 30% 以下 → 楼底减去走廊，剩最大一块 ≥ 40m² 就保留，否则剔除；
#   · 有名字、或 heightSource ≠ 'estimate' 的楼一律不动（人工/官方数据优先），只计数上报。
#
# 只改 buildings[]，不碰其它字段：统计只进 main() 的 evidence（stdout），不写进 CityData。
ROAD_CLEARANCE_STATS = {}


def apply_road_clearance(buildings, roads, *, corridor_extra=1.0, drop_ratio=0.30,
                         drop_centerline=10.0, min_overlap=4.0, cut_keep_area=40.0):
    """生成期车道走廊净空：剔除/裁剪压车道的估算楼；返回 (kept_buildings, stats)。"""
    # W-049：只为"附近有楼"的路段建走廊带。
    #
    # 为什么：原实现给每段道路建一个 buffer（macau 11.4 万段）。`bands` 的唯一用途
    # 是被下面 `tree.query(楼底)` 命中；某段外扩 (half + corridor_extra) 后若与所有
    # 楼底的 bbox 都不相交，任何楼都不会查到它，建它就是纯浪费。
    # 语义完全等价：STRtree.query 用的是 bbox 相交，预筛用的也是 bbox；而楼底在
    # 查询前可能 buffer(0)/取最大块，其结果不会超出原始 rings[0] 的 bbox（子集）。
    building_boxes = []
    for building in buildings:
        rings = building.get('rings') or []
        if not rings or len(rings[0]) < 3:
            continue
        xs = [point[0] for point in rings[0]]
        ys = [point[1] for point in rings[0]]
        building_boxes.append(box(min(xs), min(ys), max(xs), max(ys)))
    building_tree = STRtree(building_boxes) if building_boxes else None
    segment_specs, segment_boxes = [], []
    for road in roads:
        if road.get('walkway'):
            continue
        radius = float(road.get('width') or 6) / 2 + corridor_extra
        pts = road.get('points') or []
        for a, b in zip(pts, pts[1:]):
            if a[0] == b[0] and a[1] == b[1]:
                continue
            segment_specs.append((road['id'], a, b, radius))
            segment_boxes.append(box(min(a[0], b[0]) - radius, min(a[1], b[1]) - radius,
                                     max(a[0], b[0]) + radius, max(a[1], b[1]) + radius))
    if building_tree is None or not segment_boxes:
        needed = range(len(segment_specs))
    else:
        segment_tree = STRtree(segment_boxes)
        needed_set = set()
        for building_box in building_boxes:
            needed_set.update(int(index) for index in segment_tree.query(building_box))
        needed = sorted(needed_set)
    bands, meta = [], []
    for index in needed:
        road_id, a, b, radius = segment_specs[index]
        line = LineString([a, b])
        bands.append(line.buffer(radius, cap_style='flat', join_style='mitre'))
        meta.append({'road': road_id, 'line': line})
    tree = STRtree(bands) if bands else None

    kept, dropped, cut, protected = [], [], [], []
    for building in buildings:
        rings = building.get('rings') or []
        if not tree or not rings or len(rings[0]) < 3:
            kept.append(building)
            continue
        poly = Polygon(rings[0], rings[1:])
        if not poly.is_valid:
            poly = poly.buffer(0)
            if poly.is_empty:
                kept.append(building)
                continue
            if poly.geom_type == 'MultiPolygon':
                poly = max(poly.geoms, key=lambda part: part.area)
        if poly.geom_type != 'Polygon':
            kept.append(building)
            continue

        candidates = tree.query(poly)
        if len(candidates) == 0:
            kept.append(building)
            continue
        # 只在"真的有多条走廊"时才 unary_union。
        #
        # 为什么（2026-12-08 实测）：原来无条件 `unary_union([...])`，而省域城的
        # 建筑绝大多数只命中 1–3 条走廊。huizhou 的 cProfile 显示这个 union
        # 被调用 22,931 次、耗时 96s（占该城 30%）；广州 14.4 万栋 × 1.9 万条路更慢。
        # 单条时直接取那条 buffer，两条时用 `union` 二元运算，
        # 结果与 unary_union 完全一致（unary_union 本身就是逐次并集）。
        if len(candidates) == 1:
            corridor = bands[int(candidates[0])]
        elif len(candidates) == 2:
            corridor = bands[int(candidates[0])].union(bands[int(candidates[1])])
        else:
            corridor = unary_union([bands[int(index)] for index in candidates])
        overlap = poly.intersection(corridor).area
        if overlap <= min_overlap:
            kept.append(building)
            continue

        name = (building.get('name') or '').strip()
        source = building.get('heightSource')
        if name or source != 'estimate':
            protected.append({'id': building.get('id'), 'name': name, 'area': round(overlap, 1)})
            kept.append(building)
            continue

        per_road = {}
        for index in candidates:
            length = meta[int(index)]['line'].intersection(poly).length
            if length > 0:
                per_road[meta[int(index)]['road']] = per_road.get(meta[int(index)]['road'], 0.0) + length
        max_centerline = max(per_road.values(), default=0.0)
        ratio = overlap / poly.area if poly.area > 0 else 0.0

        if ratio >= drop_ratio or max_centerline >= drop_centerline:
            dropped.append({'id': building.get('id'), 'area': round(overlap, 1),
                            'ratio': round(ratio, 3), 'centerline': round(max_centerline, 1)})
            continue

        remainder = poly.difference(corridor)
        parts = [part for part in polygons(remainder) if part.area >= cut_keep_area]
        if not parts:
            dropped.append({'id': building.get('id'), 'area': round(overlap, 1),
                            'ratio': round(ratio, 3), 'reason': 'remainder < 40m²'})
            continue
        largest = max(parts, key=lambda part: part.area)
        # 切完再 buffer(0) 修一次拓扑：2 位小数舍入偶尔会把细长缺口弄成自交，
        # 后续 unary_union(occupied) 会直接抛 GEOSException（南山实测）。
        cleaned = largest.buffer(0) if not largest.is_valid else largest
        cleaned_parts = polygons(cleaned) if not cleaned.is_empty else []
        if cleaned_parts:
            cleaned = max(cleaned_parts, key=lambda part: part.area)
        if cleaned.is_empty or cleaned.geom_type != 'Polygon' or cleaned.area < cut_keep_area:
            dropped.append({'id': building.get('id'), 'area': round(overlap, 1),
                            'ratio': round(ratio, 3), 'reason': 'invalid after cut'})
            continue
        rebuilt = dict(building)
        rebuilt['rings'] = [ring(cleaned.exterior.coords), *[ring(hole.coords) for hole in cleaned.interiors]]
        # 舍入后的环必须仍是合法多边形，否则后面的 unary_union(occupied) 会炸；不合法就整栋丢。
        rounded = Polygon(rebuilt['rings'][0], rebuilt['rings'][1:])
        if not rounded.is_valid or rounded.area < cut_keep_area:
            dropped.append({'id': building.get('id'), 'area': round(overlap, 1),
                            'ratio': round(ratio, 3), 'reason': 'invalid after round'})
            continue
        cut.append({'id': building.get('id'), 'area': round(overlap, 1),
                    'ratio': round(ratio, 3), 'keptArea': round(cleaned.area, 1)})
        kept.append(rebuilt)

    stats = {
        'dropped': len(dropped), 'cut': len(cut), 'protected': len(protected),
        'droppedList': dropped[:50], 'cutList': cut[:50], 'protectedList': protected[:50],
    }
    return kept, stats


# --- 建筑身份（ident + overrides，2026-11-23 / T3b）--------------------------
#
# 数据流（docs/world/建筑识别与重建-总计划.md §1/§2.1/§2.3）：
#
#   assets/city/ident/<scene>.json        ─┐
#   tools/build-city/overrides/landmarks.json ┤→ 合并进 buildings[]
#   GloBFP 原始值                          ─┘
#
# 优先级：**overrides > ident > GloBFP**。高度来源（`heightSource`）：
#   ident 给了 height        → 'osm'（OSM `height` 标签）
#   override 显式给 heightSource → 用它（v2 样例里平安金融中心是 'ctbuh'）
#   override 只给 height     → 'override'
#   其余                     → 不动（'estimate' / 'ctbuh' 保持原值）
#
# `--no-ident` 关掉整段（ident + overrides 都不读），用来证明"没注入时字节不变"。
# ident 未产出时**不是错误**：geo-ident 是独立任务，生成器不能因此阻塞。
IDENT_DIR = WORLD / 'assets' / 'city' / 'ident'
OVERRIDES_DIR = HERE / 'overrides'
OVERRIDES_PATH = OVERRIDES_DIR / 'landmarks.json'
# 参考图取色产物（imagery 侧生成）：{buildings: {<name 或 way/id>: {palette:[r,g,b], groundband?}}}
FACADE_PALETTE_PATH = WORLD / 'assets' / 'city' / 'facade-palette.json'
# D2 档 A「配方化立面」数据表（试点）：build-city/tower-recipes.json，逐城 towerRecipe 配置生效。
TOWER_RECIPES_PATH = HERE / 'tower-recipes.json'

# `kind` → 幕墙 bay 缺省值（几何侧拿到后还会按 stableHash 抖动）。
FACADE_BAY_BY_KIND = {
    'office': 3.6, 'residential': 4.2, 'mall': 7.5, 'civic': 5.0, 'hotel': 3.6,
    'education': 5.0, 'medical': 4.5, 'industrial': 6.0, 'transport': 6.0, 'other': 4.0,
}

HEIGHT_SOURCES = ('estimate', 'ctbuh', 'osm', 'override',
                  # 2026-12-09：官方馆介/规划公示的高度（不是 CTBUH 也不是 OSM）。
                  # 首个使用者：中山纪念图书馆（馆方官网 地上 7 层 → 31.5m）。
                  'official')
BUILDING_KINDS = ('office', 'residential', 'hotel', 'mall', 'civic', 'education',
                  'medical', 'industrial', 'transport', 'other')

# scene JSON 里一栋楼的键顺序。注入后按这个顺序重建：**没被注入字段的楼**
# 序列化结果与改造前逐字节相同（`--no-ident` 的字节对比才有意义）。
BUILDING_FIELDS = ('id', 'name', 'nameEn', 'height', 'heightSource', 'kind', 'levels',
                   'massing', 'facade', 'rings')

# OSM 标签 → 用途。只映射有把握的值；不认识就落到下一张表，最后 'other'（不猜）。
OSM_BUILDING_KINDS = {
    'office': 'office', 'commercial': 'office', 'retail': 'mall', 'supermarket': 'mall',
    'hotel': 'hotel', 'residential': 'residential', 'apartments': 'residential',
    'dormitory': 'residential', 'house': 'residential', 'terrace': 'residential',
    'civic': 'civic', 'public': 'civic', 'government': 'civic', 'municipal': 'civic',
    'school': 'education', 'university': 'education', 'college': 'education',
    'kindergarten': 'education', 'hospital': 'medical', 'clinic': 'medical',
    'industrial': 'industrial', 'warehouse': 'industrial', 'factory': 'industrial',
    'transportation': 'transport', 'train_station': 'transport', 'airport': 'transport',
}
OSM_AMENITY_KINDS = {
    'exhibition_centre': 'civic', 'theatre': 'civic', 'arts_centre': 'civic',
    'conference_centre': 'civic', 'library': 'civic', 'community_centre': 'civic',
    'townhall': 'civic', 'courthouse': 'civic', 'place_of_worship': 'civic',
    'school': 'education', 'college': 'education', 'university': 'education',
    'kindergarten': 'education', 'hospital': 'medical', 'clinic': 'medical',
    'doctors': 'medical', 'parking': 'transport', 'marketplace': 'mall',
}
OSM_TOURISM_KINDS = {
    'hotel': 'hotel', 'hostel': 'hotel', 'guest_house': 'hotel',
    'museum': 'civic', 'gallery': 'civic', 'attraction': 'civic',
}


def _number(value):
    """OSM 标签多半是字符串（"38"），这里两种都收；不是数字返回 None。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value.strip())
        except ValueError:
            return None
    else:
        return None
    return number if math.isfinite(number) else None


def _text(value, limit):
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if 0 < len(text) <= limit else None


def kind_from_osm(entry):
    """ident 条目 → 用途。ident 显式给 `kind` 时优先；否则按 OSM 标签推，推不出 'other'。"""
    kind = entry.get('kind')
    if kind in BUILDING_KINDS:
        return kind
    for table, key in ((OSM_BUILDING_KINDS, entry.get('building')),
                       (OSM_AMENITY_KINDS, entry.get('amenity')),
                       (OSM_TOURISM_KINDS, entry.get('tourism'))):
        mapped = table.get(key)
        if mapped:
            return mapped
    if entry.get('office'):
        return 'office'
    return 'other'


def ident_fields(entry):
    """ident 的一条 → scene JSON 字段（只取 v2 契约的 5 个；osmid/iou 等溯源留在 ident 文件里）。"""
    fields = {}
    name = _text(entry.get('name'), 80)
    if name:
        fields['name'] = name
    name_en = _text(entry.get('nameEn') or entry.get('name:en'), 120)
    if name_en:
        fields['nameEn'] = name_en
    kind = kind_from_osm(entry)
    # 不知道用途就不写：渲染层的缺省语义就是 'other'，逐楼写 `"kind":"other"`
    # 只会把 27k 栋的 scene JSON 白撑十几 KB。
    if kind and kind != 'other':
        fields['kind'] = kind
    levels = _number(entry.get('levels'))
    if levels is not None and levels.is_integer() and 1 <= levels <= 200:
        fields['levels'] = int(levels)
    # OSM `height` 标签：真实量测值比 GloBFP 模型估高可信，写进去并标 'osm'。
    height = _number(entry.get('height'))
    if height is not None and 0.5 <= height <= 1000:
        fields['height'] = round(height, 2)
        fields['heightSource'] = 'osm'
    return fields


def validate_massing(value, height, field):
    """镜像 `data.ts#validateCityMassing`：生成时先拦，不要等运行时 parseCityData 抛。"""
    if not isinstance(value, dict):
        raise ValueError(f'{field} 必须是对象')
    # override 里用 `null` 表示"没有这个构件"（`spire: null`、`crown: null`）：写盘前剔除，
    # 不要留 `"spire":null` 进 scene JSON（TS 侧的联合类型不接受 null）。
    value = {key: item for key, item in value.items() if item is not None}
    if 'source' in value and _text(value.get('source'), 40) is None:
        raise ValueError(f'{field} source')
    # 塔冠先校验：它计在总高 height 之内，tiers（塔身）覆盖 [0, height - crown.height]。
    crown_height = 0.0
    if 'crown' in value:
        crown = value['crown']
        if not isinstance(crown, dict) or _text(crown.get('form'), 24) is None:
            raise ValueError(f'{field} crown form')
        crown_height, crown_scale = _number(crown.get('height')), _number(crown.get('scale'))
        if crown_height is None or not 0 <= crown_height <= 300:
            raise ValueError(f'{field} crown height')
        if crown_scale is None or not 0 < crown_scale <= 2:
            raise ValueError(f'{field} crown scale')
    if 'tiers' in value:
        tiers = value['tiers']
        if not isinstance(tiers, list) or not 1 <= len(tiers) <= 32:
            raise ValueError(f'{field} tiers')
        previous = 0.0
        for tier in tiers:
            if not isinstance(tier, dict):
                raise ValueError(f'{field} tier')
            bottom, top, scale = (_number(tier.get('bottom')), _number(tier.get('top')),
                                  _number(tier.get('scale')))
            if None in (bottom, top, scale) or not 0.3 <= scale <= 2:
                raise ValueError(f'{field} tier scale')
            if top <= bottom:
                raise ValueError(f'{field} tier order')
            if abs(bottom - previous) > 0.05:
                raise ValueError(f'{field} tier gap')
            if 'rotate' in tier:
                rotate = _number(tier.get('rotate'))
                if rotate is None or abs(rotate) > 180:
                    raise ValueError(f'{field} tier rotate')
            previous = top
        last_top = tiers[-1]['top']
        body_top = height - crown_height
        if abs(tiers[0]['bottom']) > 0.5:
            raise ValueError(f'{field} tiers bottom')
        if abs(last_top - body_top) > 0.5:
            raise ValueError(f'{field} tiers cover height（末段 {last_top}m / 楼高 {height}m / '
                             f'crown {crown_height}m → 塔身应为 {round(body_top, 2)}m）')
    if 'spire' in value:
        spire = value['spire']
        spire_height = _number(spire.get('height')) if isinstance(spire, dict) else None
        radius = _number(spire.get('radius')) if isinstance(spire, dict) else None
        # `height: 0` = 没有桅杆（照片分析这么写），此时半径无意义但要求给了。
        if spire_height is None or not 0 <= spire_height <= 300:
            raise ValueError(f'{field} spire height')
        if radius is None or not 0 < radius <= 20:
            raise ValueError(f'{field} spire radius')
    if 'twist' in value:
        twist = value['twist']
        total = _number(twist.get('totalDeg')) if isinstance(twist, dict) else None
        from_tier = twist.get('fromTier') if isinstance(twist, dict) else None
        if total is None or abs(total) > 360:
            raise ValueError(f'{field} twist totalDeg')
        # `totalDeg: 0` 的数据不写 fromTier（没有"从第几段开始扭"这回事）。
        if from_tier is not None and (not isinstance(from_tier, int) or isinstance(from_tier, bool)
                                      or not 0 <= from_tier <= 31):
            raise ValueError(f'{field} twist fromTier')
    if 'fin' in value:
        fin = value['fin']
        count = fin.get('count') if isinstance(fin, dict) else None
        depth = _number(fin.get('depth')) if isinstance(fin, dict) else None
        if not isinstance(count, int) or isinstance(count, bool) or not 0 <= count <= 64:
            raise ValueError(f'{field} fin count')
        if depth is None or not 0 <= depth <= 20:
            raise ValueError(f'{field} fin depth')
        # `count: 0` = 没有翼片；有翼片就必须给挑出深度。
        if count and depth <= 0:
            raise ValueError(f'{field} fin depth')
    if 'notes' in value and not (isinstance(value['notes'], str) and len(value['notes']) <= 1000):
        raise ValueError(f'{field} notes')


def load_ident(scene, ident_dir=None):
    """读 `assets/city/ident/<scene>.json`；文件不存在返回 (None, path)，不算错误。"""
    path = Path(ident_dir or IDENT_DIR) / f'{scene}.json'
    if not path.is_file():
        return None, path
    payload = json.loads(path.read_text(encoding='utf-8'))
    if payload.get('scene') not in (None, scene):
        raise ValueError(f"{path.name} 的 scene 是 {payload.get('scene')!r}，与 {scene!r} 不符")
    buildings = payload.get('buildings')
    if not isinstance(buildings, dict):
        raise ValueError(f'{path.name} 缺少 buildings 映射（v1 识别输出）')
    return buildings, path


def load_overrides(scene, overrides_path=None, scenes=None):
    """读 overrides（人工/照片分析，v1/v2），只取本场景条目。

    `overrides_path` 缺省是 `overrides/` **整个目录**：目录下所有 `*.json` 按文件名排序
    合并（`landmarks.json` + 后续拆出来的 `nanshan.json` …）。同一个 `match` 出现在多个
    文件里时**排序靠后的文件覆盖前面的**，冲突记进 provenance（否则两处地标数据谁生效
    看不出来）。`--overrides` 指到单个文件时只读那一个。

    `scenes` 是本场景 + 继承来源（`nanshan-wide` 继承 `nanshan` 的条目：wide 只是同一片
    区的外框更大，5×5 里的地标在 wide 里还是同一栋楼）。
    """
    selected_scenes = tuple(scenes or (scene,))
    path = Path(overrides_path or OVERRIDES_DIR)
    if path.is_file():
        files = [path]
    elif path.is_dir():
        files = sorted(path.glob('*.json'))
    else:
        # 目录/文件都不存在（tempdir fixture、或还没写 overrides）：当作没有，不算错误。
        return [], {'path': str(path), 'files': [], 'conflicts': []}
    selected = []
    index_by_match = {}
    files_meta = []
    conflicts = []
    for file in files:
        payload = json.loads(file.read_text(encoding='utf-8'))
        version = payload.get('version')
        if version not in (1, 2):
            raise ValueError(f'{file.name} 的 version 是 {version!r}，只认 1/2')
        entries = payload.get('buildings')
        if not isinstance(entries, list):
            raise ValueError(f'{file.name} 缺少 buildings 数组')
        kept = 0
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError(f'{file.name} 的 buildings 条目必须是对象')
            if entry.get('scene') not in selected_scenes:
                continue
            if not isinstance(entry.get('match'), dict):
                raise ValueError(f"{file.name}: {entry.get('name')!r} 缺少 match")
            key = json.dumps(entry['match'], ensure_ascii=False, sort_keys=True)
            if key in index_by_match:
                previous = selected[index_by_match[key]]
                conflicts.append({'match': entry['match'],
                                  'replaced': previous.get('name'),
                                  'by': entry.get('name'),
                                  'file': file.name})
                selected[index_by_match[key]] = entry
            else:
                index_by_match[key] = len(selected)
                selected.append(entry)
            kept += 1
        files_meta.append({'path': str(file.resolve()), 'file': _display_path(file), 'entries': kept})
    return selected, {'path': str(path), 'files': files_meta, 'conflicts': conflicts}


def override_fields(entry):
    """override 的一条 → scene JSON 字段（massing 单独校验，要用最终楼高）。"""
    fields = {}
    for key, limit in (('name', 80), ('nameEn', 120)):
        text = _text(entry.get(key), limit)
        if text:
            fields[key] = text
    if entry.get('kind') in BUILDING_KINDS:
        fields['kind'] = entry['kind']
    levels = _number(entry.get('levels'))
    if levels is not None and levels.is_integer() and 1 <= levels <= 200:
        fields['levels'] = int(levels)
    height = _number(entry.get('height'))
    if height is not None and 0.5 <= height <= 1000:
        fields['height'] = round(height, 2)
        source = entry.get('heightSource')
        # 显式 heightSource 优先（平安金融中心仍标 ctbuh）；只给高度才归 'override'。
        fields['heightSource'] = source if source in HEIGHT_SOURCES else 'override'
    if isinstance(entry.get('massing'), dict):
        # 剔除 `null` 构件（overrides 用 null 表示"没有"）：scene JSON 里不写这个键。
        fields['massing'] = {key: item for key, item in entry['massing'].items() if item is not None}
    return fields


def _normalize_name(text):
    """名字匹配的兜底：去掉空白与常见分隔符再比（"深圳中心·大百汇广场" vs "深圳中心大百汇广场"）。"""
    return re.sub(r'[\s·・\-—_()（）\[\]【】「」]', '', text or '')


def _footprint_area(building):
    return Polygon(building['rings'][0], building['rings'][1:]).area


def _name_core(text):
    """去掉「××大厦/中心/广场」这类通名，只留可区分部分（用于简称匹配）。

    「招商银行大厦」→「招商银行」；「招商银行深圳分行大厦」→「招商银行深圳分行」；
    「中洲大厦」→「中洲」；「中洲控股金融中心」→「中洲控股金融」。
    这样「招商银行」是后者前缀 → 可以判为同一栋；而「大厦」「中心」这类词不会
    单独参与比较（否则 12k 栋里会乱配）。
    """
    core = _normalize_name(text)
    for suffix in ('金融中心', '中心', '大厦', '大楼', '广场', '花园', '公寓', '城'):
        if core.endswith(suffix) and len(core) - len(suffix) >= 2:
            return core[: -len(suffix)]
    return core


def _match_one_name(buildings, name):
    """按单个名字找楼（返回 `(matches, how)`；没找到返回 `([], 'none')`）。"""
    exact = [building for building in buildings if building.get('name') == name]
    if exact:
        return exact, 'exact'
    target = _normalize_name(name)
    normalized = [building for building in buildings
                  if building.get('name') and _normalize_name(building['name']) == target]
    if normalized:
        return normalized, 'normalized'
    if not target:
        return [], 'none'
    short = _name_core(name)
    best = None
    for building in buildings:
        other = _normalize_name(building.get('name'))
        if not other:
            continue
        inside = target in other or other in target
        # 简称：只比"通名去掉后的主干"，要求主干长度 ≥3 且互为前缀（招商银行 / 招商银行深圳分行）。
        long_core = _name_core(building['name'])
        prefix = bool(short) and len(short) >= 3 and len(long_core) >= 3 and (
            long_core.startswith(short) or short.startswith(long_core))
        if not inside and not prefix:
            continue
        if inside and abs(len(other) - len(target)) < 2:
            continue
        key = (0 if inside else 1, abs(len(other) - len(target)), -_footprint_area(building), building['id'])
        if best is None or key < best[0]:
            best = (key, building)
    return ([best[1]] if best else []), ('contains' if best else 'none')


def match_buildings(buildings, entry):
    """按 overrides 的 `match` 找目标楼，返回 `(matches, how)`。

    匹配顺序（`how`）：`id` → `osmWayId`（最可靠的地标锚）→ 名字（依次试
    `match.name`、`entry.name`、`entry.altNames[]`，每个名字内部再走
    `exact` → `normalized` → `contains`）。

    为什么必须试多个名字（2026-11-23 实测的坑）：overrides 的 `match.name` 写的是 **OSM 名**
    （「招商银行深圳分行大厦」「中洲大厦」「深圳图书馆」），而 ident 对这几栋用了
    **人工锚点名**（「招商银行大厦」「中洲控股金融中心」「深圳音乐厅·图书馆」）。
    只按 `match.name` 比，6 栋在界内的地标里会白丢 4 栋（当时 `unmatchedOverrides` 就是这么来的）。
    回退到显示名 + 别名后这 4 栋都能命中，且 `how` 会记成 `contains`/`exact` 便于复核。

    `contains` 只取**最接近的一个**候选（长度差最小 → 面积最大 → id），不铺给所有碎片；
    另加"去通名后互为前缀"的简称匹配（招商银行 ↔ 招商银行深圳分行）。
    """
    match = entry['match']
    if 'id' in match:
        return [building for building in buildings if building['id'] == match['id']], 'id'
    referenced = match.get('name')
    if not isinstance(referenced, str) or not referenced.strip():
        raise ValueError(f'override 的 match 需要 id 或 name：{match!r}')
    way = entry.get('osmWayId')
    if isinstance(way, str):
        by_way = [building for building in buildings if building['id'] == way]
        if by_way:
            return by_way, 'osmWayId'
    names = []
    for candidate in [referenced, entry.get('name'), *(entry.get('altNames') or [])]:
        if isinstance(candidate, str) and candidate.strip() and candidate not in names:
            names.append(candidate)
    for candidate in names:
        found, how = _match_one_name(buildings, candidate)
        if found:
            return found, how
    return [], 'none'


def _display_path(path):
    """产物里记录的路径：**POSIX、相对 world 根**，跨平台与跨机器都必须一致。

    为什么不能再 `relative_to(WORLD.parent)`：那样会写出 `world\\assets\\...`（Windows 分隔符 + 仓库前缀），
    产物一提交就变成"机器/系统相关"，Linux CI 重建时必然对不上（T-119/CI 实测：
    `aio-shenzhen-world/assets/...` ≠ `world\\assets\\...`）。
    """
    try:
        return Path(path).resolve().relative_to(WORLD.resolve()).as_posix()
    except ValueError:
        pass
    try:
        return Path(path).resolve().relative_to(WORLD.parent.resolve()).as_posix()
    except ValueError:
        return str(Path(path).resolve())


def inject_ident(scene, buildings, ident_dir=None, protected_ids=(), ident=None, path=None):
    """ident 注入（clamp 之前）：GloBFP 体块继承真实名字/用途/层数/OSM 高度。

    `protected_ids`（landmarks[]/extraBuildings/landmark）的高度与来源由场景配置定
    （OSM height 标签 / CTBUH），ident 只许补身份字段——否则平安金融中心会被 ident 的
    OSM height 标成 'osm'，`heightSource='ctbuh'` 的断言就没了。

    `ident`/`path` 可由调用方传入（build_scene 只解析一次 ident JSON，塔群配对还要用它）。
    """
    if ident is None:
        ident, path = load_ident(scene, ident_dir)
    stats = {'path': str(path.resolve()), 'file': _display_path(path) if path.is_file() else None,
             'entries': len(ident) if ident else 0, 'matched': 0}
    if not ident:
        return stats
    protected = set(protected_ids)
    by_id = {building['id']: building for building in buildings}
    for building_id, entry in ident.items():
        building = by_id.get(building_id)
        if building is None or not isinstance(entry, dict):
            continue
        fields = ident_fields(entry)
        if building['id'] in protected:
            fields = {key: value for key, value in fields.items()
                      if key not in ('height', 'heightSource')}
            fields = {key: value for key, value in fields.items()
                      if key not in ('name', 'nameEn') or not building.get(key)}
        if fields:
            building.update(fields)
            stats['matched'] += 1
    return stats


IDENTITY_FIELDS = ('name', 'nameEn', 'kind', 'levels')


def _ident_names(ident_entries, building_id):
    """ident 里这栋楼的可用名字（name / officialName / altNames），给塔群配对用。"""
    entry = (ident_entries or {}).get(building_id) or {}
    names = [entry.get('name'), entry.get('officialName'), *(entry.get('altNames') or [])]
    return [name for name in names if isinstance(name, str) and name]


def apply_tower_group(buildings, entry, matches, fields, ident_entries=None, protected=()):
    """一个 override 出多栋建筑（卓越世纪中心 4 塔、深业上城 2 塔、深圳湾1号 3 塔）。

    配对规则（Lead 2026-11-23 定）：`towerGroup[].height` 降序 ↔ GloBFP 碎片面积降序一一配对；
    **但优先按名字锁定**——ident 的 `officialName`/`altNames` 里出现塔名就用那栋
    （卓越世纪中心的 2 号楼碎片在 ident 里 altNames 含「皇岗商务中心」，按面积硬配会把它
    配成最高的 1 号楼，语义就错了）。

    碎片不够就记 `unmatched`，**不硬造体块**：GloBFP 没画的塔不能凭空长出来。
    多出来的碎片只继承身份字段，高度不动。
    """
    group = str(entry.get('name') or entry['match'].get('name'))
    towers = [tower for tower in entry['towerGroup'] if isinstance(tower, dict)]
    towers.sort(key=lambda tower: (-(_number(tower.get('height')) or 0.0), str(tower.get('name'))))

    def label_of(tower, index):
        return str(tower.get('name') or tower.get('role') or f'{index + 1} 号楼')

    # 候选碎片 = 名字命中的 + 名字里带群名/塔名的（extraBuildings 里的 OSM 轮廓就属于后者，
    # 它们不在 ident 里，也不叫「卓越世纪中心」全名）。
    labels = {_normalize_name(label_of(tower, index)) for index, tower in enumerate(towers)}
    group_core = _normalize_name(group)
    fragments = list(matches)
    for building in buildings:
        if building in fragments:
            continue
        own = _normalize_name(building.get('name'))
        if own and (group_core in own or any(label in own for label in labels)):
            fragments.append(building)
    fragments.sort(key=lambda building: (-_footprint_area(building), building['id']))
    assigned, unmatched, used = [], [], set()

    # 第一遍：按 `osmWayId`（最可靠）或 ident 的 officialName/altNames 锁定塔与碎片。
    # 卓越世纪中心的 2 号楼碎片在 ident 里 altNames 含「皇岗商务中心」，按面积硬配会把它
    # 配成 1 号楼；OSM 轮廓加入后按 way id 直接锁定。
    pairing = {}
    for index, tower in enumerate(towers):
        label = label_of(tower, index)
        way = str(tower.get('osmWayId') or '')
        chosen = next((building for building in fragments if building['id'] not in used and (
            (way and building['id'] == way) or label in _ident_names(ident_entries, building['id']))), None)
        if chosen is None:
            chosen = next((building for building in fragments if building['id'] not in used
                           and _normalize_name(label) and _normalize_name(label) in _normalize_name(building.get('name'))),
                          None)
        if chosen is not None:
            used.add(chosen['id'])
            pairing[index] = chosen
    # 第二遍：剩下的塔按高度降序 ↔ 剩余碎片按面积降序一一配对（Lead 定的规则）。
    remaining = [index for index in range(len(towers)) if index not in pairing]
    spare = [building for building in fragments if building['id'] not in used]
    for index, building in zip(remaining, spare):
        pairing[index] = building
        used.add(building['id'])
    for index, tower in enumerate(towers):
        label = label_of(tower, index)
        height = _number(tower.get('height'))
        if height is None or not 0.5 <= height <= 1000:
            unmatched.append({'tower': label, 'reason': 'height'})
            continue
        chosen = pairing.get(index)
        if chosen is None:
            unmatched.append({'tower': label, 'reason': 'no-fragment'})
            continue
        # 保护名单（landmarks[]/extraBuildings）的高度以配置/OSM 为准：towerGroup 里的旧估算
        # 与实测差 >0.5m 时就不改高度（深圳湾1号的 towerGroup 是 342/240/200 旧估算，
        # OSM 实测 341.4/125.4/75.6，硬套会把 T2/T3 抬高一倍）。
        if chosen['id'] in set(protected) and abs(float(chosen['height']) - height) > 0.5:
            unmatched.append({'tower': label, 'reason': 'protected-height-mismatch'})
            continue
        names = _ident_names(ident_entries, chosen['id'])
        name = label if label in names else (f'{group}·{label}' if group not in label else label)
        chosen['name'] = name
        chosen['height'] = round(height, 2)
        chosen['heightSource'] = 'override'
        levels = _number(tower.get('levels'))
        if levels is not None and levels.is_integer() and 1 <= levels <= 200:
            chosen['levels'] = int(levels)
        if 'kind' in fields:
            chosen['kind'] = fields['kind']
        if 'nameEn' in fields and 'nameEn' not in chosen:
            chosen['nameEn'] = fields['nameEn']
        assigned.append({'buildingId': chosen['id'], 'tower': label, 'name': name,
                         'height': chosen['height']})
    for building in fragments:
        if building['id'] in used:
            continue
        for key in IDENTITY_FIELDS:
            # 只补空字段：塔群条目上的 levels 是**群主**的层数，摊给每栋碎楼会把 51F/35F
            # 的塔写成 68F（2026-11-23 实测踩到）。
            if key in fields and not building.get(key):
                building[key] = fields[key]
    # massing 只给配上的最高那栋，且 tiers 必须盖得住**这栋塔**的高度（不是群主高度）。
    note = None
    massing = fields.get('massing')
    if massing and assigned:
        top = next(building for building in fragments if building['id'] == assigned[0]['buildingId'])
        try:
            validate_massing(massing, top['height'], f"{top['id']} massing")
            top['massing'] = massing
        except ValueError as exc:
            note = f'massing skipped: {exc}'
    return {'group': group, 'assigned': assigned, 'unmatched': unmatched, 'massing': note}


def skyline_payload(config, scene, overrides_path=None, scenes=None):
    """出界远景层：坐标从 `overrides[].location`（真实经纬度）投影，rings 用 OSM 轮廓；
    没有轮廓就按楼高给方形近似，并逐条记进 `provenance.skyline.approximated`。

    只把"在这个场景看得见"的楼放进来（配置 `skylineFrom` 决定），不是把全部出界地标
    塞给每个场景。远景层**只渲染、不碰撞**，坐标上限 8000m。
    """
    specs = config.get('skylineFrom') or []
    if not specs:
        return [], None
    entries, _ = load_overrides(scene, overrides_path, scenes=scenes)
    by_name = {str(entry.get('name')): entry for entry in entries}
    to_local = frame(config['origin'])
    items, approximated = [], []
    for spec in specs:
        entry = by_name.get(str(spec.get('name')))
        if entry is None:
            raise ValueError(f"skyline 条目 {spec.get('name')!r} 在 overrides 里没有同名记录")
        location = entry.get('location') or {}
        lon, lat = _number(location.get('lon')), _number(location.get('lat'))
        height = _number(entry.get('height'))
        # 双塔/塔群：`spec.tower` 指到 `towerGroup[].name`，那条塔用自己的高度；
        # 两栋中心按 `spec.offset`（米，场景局部坐标）排开，默认 0。
        tower_label = spec.get('tower')
        if tower_label:
            tower = next((item for item in (entry.get('towerGroup') or [])
                          if str(item.get('name')) == str(tower_label)), None)
            if tower is None:
                raise ValueError(f"skyline 条目 {entry.get('name')!r} 没有塔 {tower_label!r}")
            height = _number(tower.get('height'))
        if lon is None or lat is None or height is None or height <= 0:
            raise ValueError(f"skyline 条目 {entry.get('name')!r} 缺少 location/height")
        x, z = to_local(lon, lat)
        offset = spec.get('offset') or [0.0, 0.0]
        x, z = x + float(offset[0]), z + float(offset[1])
        # 这些楼都在裁片外，OSM 输入里没有它们的轮廓：方形近似，边长 0.22×H（限制 30–90m）。
        # 这是**近似**，逐条记 provenance，别当成测绘。
        side = round(min(max(height * 0.22, 30.0), 90.0), 2)
        ring = [[round(x - side / 2, 2), round(z - side / 2, 2)],
                [round(x + side / 2, 2), round(z - side / 2, 2)],
                [round(x + side / 2, 2), round(z + side / 2, 2)],
                [round(x - side / 2, 2), round(z + side / 2, 2)]]
        item = {'id': str(spec.get('id') or f"skyline/{entry.get('name')}"),
                'name': (f"{entry.get('name')}·{tower_label}" if tower_label else str(entry.get('name'))),
                'height': round(height, 2),
                'center': [round(x, 2), round(z, 2)], 'rings': [ring]}
        if isinstance(entry.get('massing'), dict):
            massing = {key: value for key, value in entry['massing'].items() if value is not None}
            # 塔群的 massing 只描述群主：套到副塔（388 → 285）上 tiers 就盖不住单塔高度。
            # 对不上就不挂 massing（远景层只渲染轮廓，比写错形体好）。
            try:
                validate_massing(massing, height, f"{item['id']} massing")
                item['massing'] = massing
            except ValueError:
                pass
        items.append(item)
        approximated.append(item['id'])
    provenance = {
        'source': 'overrides.location',
        'approximated': approximated,
        'note': ('Out-of-frame skyline layer: render-only, no collision. Footprints are square '
                 'approximations (0.22xH, clamped 30-90m) because these towers sit outside the '
                 'clipped OSM inputs.'),
    }
    return items, provenance


def load_facade_palette(path=None):
    """读 `assets/city/facade-palette.json`（imagery 侧产物），读不到就返回空表——不阻塞。

    返回 `(palette_by_key, file, sha256)`；结构按 `{buildings: {<name 或 osmWayId>: {...}}}`，
    键先按楼 id、再按 override 名、再按 match 名依次尝试（imagery 用哪种键都能对上）。
    """
    file = Path(path or FACADE_PALETTE_PATH)
    if not file.is_file():
        return {}, None, None
    payload = json.loads(file.read_text(encoding='utf-8'))
    buildings = payload.get('buildings') if isinstance(payload, dict) else None
    if not isinstance(buildings, dict):
        raise ValueError(f'{file.name} 缺少 buildings 映射')
    return buildings, _display_path(file), _sha256_lf(file)


def _sha256_lf(path):
    """跨平台稳定的文件哈希：先把 CRLF 归一成 LF 再算 sha256。

    为什么必须归一：同一份 JSON 在 Windows 工作树是 CRLF、在 Linux/CI 是 LF，
    直接 `read_bytes()` 会得到两个不同的哈希，产物里的 provenance 就变成"机器相关"，
    跨平台重建永远对不上（2026-12-01 CI 实测）。
    """
    data = Path(path).read_bytes().replace(b'\r\n', b'\n')
    return hashlib.sha256(data).hexdigest()
def stable_hash(text):
    """确定性整数哈希（`hash()` 每进程加盐，不能用于写进数据的值）。"""
    return int.from_bytes(hashlib.sha1(str(text).encode('utf-8')).digest()[:8], 'big')


def facade_from_palette(building, entry, palette_by_key):
    """override 命中的地标 → `facade` 字段；取不到颜色就只写 kind 推出的 bay。"""
    keys = [building['id'], str(entry.get('name') or ''),
            str((entry.get('match') or {}).get('name') or '')]
    record = next((palette_by_key[key] for key in keys
                   if key and isinstance(palette_by_key.get(key), dict)), None)
    facade = {}
    if record:
        palette = record.get('palette')
        if isinstance(palette, list) and len(palette) == 3:
            channels = [_number(channel) for channel in palette]
            if all(channel is not None for channel in channels):
                # 参考图取色可能是 0–255，schema 要 0..1：>1 就按 255 归一。
                scale = 255.0 if max(channels) > 1 else 1.0
                facade['palette'] = [round(channel / scale, 4) for channel in channels]
        groundband = _number(record.get('groundband'))
        if groundband is not None and 0 <= groundband <= 12:
            facade['groundband'] = round(groundband, 2)
    # 一个键都没取到时也只写 bay？不：没颜色、没首层带的楼不写 facade（省字节，旧行为不变）。
    if 'palette' not in facade and 'groundband' not in facade:
        return None
    # 幕墙节奏：base 按 kind，再按 building id 做确定性 ±15% 抖动——同一栋楼每次同值，
    # 一屏里能看出窗格大小不一样（验收要求 bay 种类 ≥4）。
    kind = building.get('kind') or entry.get('kind') or 'other'
    base = FACADE_BAY_BY_KIND.get(kind, FACADE_BAY_BY_KIND['other'])
    jitter = 0.85 + 0.30 * (stable_hash(building['id']) % 1000) / 1000
    facade['bay'] = round(base * jitter, 2)
    return facade


def attach_entrance_yaw(buildings, roads, maximum=60.0):
    """给带 `facade` 的楼写 `entranceYaw`：指向最近道路点（0 = +x，|yaw| ≤ π）。

    几何侧也能自己算，但"朝哪条路"取决于场景数据里的真实路网；写进数据后渲染与验收
    用的是同一份角度。60m 内没有道路（广场中央/大型地块内部）就不写，让几何侧兜底。
    """
    segments = []
    for road in roads:
        points = road['points']
        for (x1, z1), (x2, z2) in zip(points, points[1:]):
            segments.append((x1, z1, x2, z2))
    if not segments:
        return 0
    written = 0
    for building in buildings:
        facade = building.get('facade')
        if not isinstance(facade, dict):
            continue
        ring = building['rings'][0]
        cx = sum(point[0] for point in ring) / len(ring)
        cz = sum(point[1] for point in ring) / len(ring)
        best = None
        for x1, z1, x2, z2 in segments:
            dx, dz = x2 - x1, z2 - z1
            length2 = dx * dx + dz * dz
            t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((cx - x1) * dx + (cz - z1) * dz) / length2))
            px, pz = x1 + t * dx, z1 + t * dz
            distance2 = (px - cx) ** 2 + (pz - cz) ** 2
            if best is None or distance2 < best[0]:
                best = (distance2, px, pz)
        if best is None or best[0] > maximum * maximum:
            continue
        dx, dz = best[1] - cx, best[2] - cz
        if dx == 0 and dz == 0:
            continue
        # 保留 2 位小数：round(π, 3)=3.142 会越过 data.ts 的 |yaw| ≤ π 校验。
        facade['entranceYaw'] = round(math.atan2(dz, dx), 2)
        written += 1
    return written


def apply_overrides(scene, buildings, overrides_path=None, protected_ids=(), scenes=None,
                    ident_entries=None, palette_by_key=None):
    """overrides 注入（clamp 之后）。三条优先级规则（Lead 2026-11-23 定）：

    1. 人工核验 overrides > ident > GloBFP（本函数只管 overrides 这一段）。
    2. `existingLandmark` 条目（大屋顶/壳体/连廊这类已有 `CityLandmark` 的楼）**只注入
       name/nameEn/kind/levels**：高度归 `heightClamps` 管、形体归 landmark 自己管，
       否则会出现"84.7m 的楼顶着 24m 檐口"的错位。
    3. `landmarks[]` / `extraBuildings` 里的楼用配置里的**权威名**：override 只补空字段，
       不覆盖已有 name/nameEn，否则春笋会被改名、既有断言跟着红。

    匹配不到的条目跳过并记进 `unmatched`（写进 provenance）：样区外的地标是正常情况。
    """
    entries, meta = load_overrides(scene, overrides_path, scenes=scenes)
    stats = {'path': meta['path'], 'files': meta['files'], 'entries': len(entries),
             'matched': 0, 'unmatched': [], 'conflicts': meta['conflicts'], 'matches': [],
             'towerGroups': [], 'facade': 0}
    palette_by_key = palette_by_key or {}
    protected = set(protected_ids)
    for entry in entries:
        matches, how = match_buildings(buildings, entry)
        if not matches:
            stats['unmatched'].append(str(entry.get('name') or entry['match']))
            continue
        fields = override_fields(entry)
        if entry.get('existingLandmark'):
            for key in ('height', 'heightSource', 'massing'):
                fields.pop(key, None)
        if not fields:
            continue
        # 塔群：一个 override 出多栋建筑（见 apply_tower_group 的配对规则）。
        if entry.get('towerGroup'):
            group = apply_tower_group(buildings, entry, matches, fields, ident_entries,
                                      protected=protected)
            for item in group['assigned']:
                building = next(one for one in buildings if one['id'] == item['buildingId'])
                facade = facade_from_palette(building, entry, palette_by_key)
                if facade:
                    building['facade'] = facade
                    stats['facade'] += 1
            stats['towerGroups'].append(group)
            stats['matched'] += len(group['assigned'])
            for item in group['assigned']:
                stats['matches'].append({'override': group['group'], 'buildingId': item['buildingId'],
                                         'tower': item['tower'], 'how': how})
            continue
        # 一个 OSM 建筑常被切成几块 GloBFP 碎片：身份字段可以全部继承，但**高度与形体
        # 只落在面积最大的那块**，否则一片楼变成一排同高同形的塔。面积最大者用
        # (area, id) 保证确定性。
        primary = max(matches, key=lambda building: (_footprint_area(building), building['id']))
        for building in matches:
            applied = dict(fields) if building is primary else {
                key: value for key, value in fields.items() if key in IDENTITY_FIELDS
                # 碎片只补**空**字段：ident 给每块碎片自己的 name/levels 时不能被群主字段覆盖
                # （能源大厦南塔 ident 20 层，覆盖成 44 层就是错数据）。
                and not building.get(key)}
            if building['id'] in protected:
                # 场景配置对 landmarks[]/extraBuildings 的**高度与来源**有最终解释权
                # （OSM height 标签 / CTBUH 值写在配置里），override 只补身份字段。
                applied = {key: value for key, value in applied.items()
                           if key not in ('height', 'heightSource')}
                # 权威名优先：已有 name/nameEn 就不让 override 改，只补空字段。
                applied = {key: value for key, value in applied.items()
                           if key not in ('name', 'nameEn') or not building.get(key)}
            # 估算高度不能覆盖已经量测过的 OSM 高度（override 说 220m estimate，ident 有 219.1m
            # 的 OSM 标签时以 219.1 为准；massing 随之跳过，否则 tiers 与楼高对不上）。
            if (applied.get('heightSource') == 'estimate'
                    and building.get('heightSource') == 'osm' and 'height' in applied):
                for key in ('height', 'heightSource', 'massing'):
                    applied.pop(key, None)
            building.update(applied)
            if 'massing' in applied:
                validate_massing(applied['massing'], building['height'],
                                 f"{building['id']} massing")
            # 立面参数（v3.1）：参考图取色只给 override 命中的地标，普通 12k 栋不注入。
            facade = facade_from_palette(building, entry, palette_by_key)
            if facade:
                building['facade'] = facade
                stats['facade'] += 1
            stats['matched'] += 1
        stats['matches'].append({'override': str(entry.get('name') or entry['match'].get('name')),
                                 'buildingId': primary['id'], 'how': how})
    return stats


# ───────────────────── D2 档 A：“配方化”地标立面（规则 + 数据表） ─────────────────────
#
# 背景：`massing`/`facade` 是冻结 schema 里的两个可选字段，运行时由
# `massing.ts#massingPlan()` / `geometry.ts#buildingGeometry()` 消费：
#   - `massing`（tiers/crown/spire/twist/fin）决定形体（退台/冠/桅杆/竖鳍）的几何；
#   - `facade`（palette/bay/fins/groundband/entranceYaw）决定幕墙节奏与取色。
# 以前只有 overrides/landmarks.json 里照片分析过的个别地标会写这两个字段，其余全城走
# `stableHash(id)` 兜底的 hash 形体。本步把“配方”推广到前十栋地标级高楼：每栋只写
# “退台数/冠型/冠高比/裙房/幕墙密度”几个参数（tower-recipes.json），由下面的规则拼出
# 合法的 tiers+crown。**不逐栋手工建模，也不改 world/src/city/**。
MASSING_CROWN_FORMS = ('flat', 'step', 'slope', 'pyramid', 'dome', 'spire')


def validate_facade(value, field):
    """镜像 `data.ts#validateCityFacade`：生成时先拦，别等运行时 parseCityData 抛。"""
    if not isinstance(value, dict):
        raise ValueError(f'{field} 必须是对象')
    if 'palette' in value:
        palette = value['palette']
        if not (isinstance(palette, list) and len(palette) == 3
                and all(isinstance(channel, (int, float)) and not isinstance(channel, bool)
                        and math.isfinite(channel) and 0 <= channel <= 1 for channel in palette)):
            raise ValueError(f'{field} palette')
    if 'bay' in value:
        bay = _number(value.get('bay'))
        if bay is None or not 0.8 <= bay <= 12:
            raise ValueError(f'{field} bay')
    if 'fins' in value:
        fins = value['fins']
        if not isinstance(fins, int) or isinstance(fins, bool) or not 0 <= fins <= 12:
            raise ValueError(f'{field} fins')
    if 'groundband' in value:
        groundband = _number(value.get('groundband'))
        if groundband is None or not 0 <= groundband <= 12:
            raise ValueError(f'{field} groundband')
    if 'entranceYaw' in value:
        yaw = _number(value.get('entranceYaw'))
        if yaw is None or abs(yaw) > math.pi:
            raise ValueError(f'{field} entranceYaw')


def load_tower_recipes(path=None):
    """读 `build-city/tower-recipes.json`；缺文件返回空表（不阻塞主链）。"""
    file = Path(path or TOWER_RECIPES_PATH)
    if not file.is_file():
        return {}, None
    payload = json.loads(file.read_text(encoding='utf-8'))
    scenes = payload.get('scenes') if isinstance(payload, dict) else None
    if not isinstance(scenes, dict):
        raise ValueError(f'{file.name} 缺少 scenes 映射')
    return scenes, _display_path(file)


def _recipe_primary_towers(buildings, min_height, top_n):
    """named & height>=min_height 的楼按名字分组，取面积最大的主片，按高度降序取前 top_n。

    同名碎片（GloBFP 把一栋楼切成的多片）只算一座塔：主片定义见 apply_overrides 的同一取舍。
    """
    groups = {}
    for building in buildings:
        name = building.get('name')
        if not isinstance(name, str) or not name.strip() or (building.get('height') or 0) < min_height:
            continue
        groups.setdefault(name, []).append(building)
    primaries = [max(items, key=lambda b: (_footprint_area(b), b['id'])) for items in groups.values()]
    primaries.sort(key=lambda b: (-b['height'], b.get('name') or '', b['id']))
    return primaries[:top_n]


def _recipe_massing(building, row):
    """按 (最终楼高, 行参数) 拼出可校验的 massing：裙房 + 若干退台 + 塔冠。

    约定与 overrides 的 massing 完全一致（data.ts#validateCityMassing）：tiers 从 0 起、
    相邻段 top==下一段 bottom、末段 top==height-crown.height；塔冠计在 height 之内。
    """
    height = float(building['height'])
    crown_form = str(row.get('crown') or 'flat')
    if crown_form not in MASSING_CROWN_FORMS:
        crown_form = 'flat'
    crown_ratio = _number(row.get('crownRatio'))
    if crown_ratio is None or not 0 < crown_ratio <= 0.15:
        crown_ratio = 0.04 if height < 250 else 0.05
    crown_height = round(min(height * 0.4, height * crown_ratio), 1)
    body_top = round(height - crown_height, 1)
    podium_height = _number(row.get('podiumHeight'))
    if podium_height is None:
        podium_height = min(24.0, body_top * 0.10)
    podium_height = round(min(podium_height, body_top - 6.0), 1)
    podium_scale = _number(row.get('podiumScale')) or 1.0
    tiers = []
    if podium_height >= 6.0 and podium_scale > 1.001:
        tiers.append({'bottom': 0.0, 'top': podium_height, 'scale': round(podium_scale, 3)})
    body_bottom = tiers[-1]['top'] if tiers else 0.0
    rest = round(body_top - body_bottom, 1)
    if rest <= 0:
        raise ValueError(f'配方楼高太小无法退台：{building["id"]}')
    levels = row.get('setbacks')
    if not isinstance(levels, int) or isinstance(levels, bool) or levels < 1:
        levels = 3 if height >= 200 else 2
    levels = max(1, min(6, levels))
    top_scale = _number(row.get('topScale'))
    if top_scale is None or not 0.3 <= top_scale <= 1.0:
        top_scale = 0.86 if height >= 200 else 0.9
    step = rest / levels
    y = body_bottom
    for index in range(levels):
        top = body_top if index == levels - 1 else round(y + step, 1)
        fraction = index / (levels - 1) if levels > 1 else 1.0
        scale = round(1.0 + (top_scale - 1.0) * fraction, 3)
        tiers.append({'bottom': round(y, 1), 'top': top, 'scale': max(0.3, min(2.0, scale))})
        y = top
    crown_scale = _number(row.get('crownScale'))
    if crown_scale is None or not 0 < crown_scale <= 2:
        crown_scale = 0.9
    massing = {
        'source': 'rule:D2-tower-recipe',
        'tiers': tiers,
        'crown': {'form': crown_form, 'height': crown_height, 'scale': round(crown_scale, 3)},
    }
    spire = row.get('spire')
    if isinstance(spire, dict):
        massing['spire'] = {'height': float(spire.get('height', 0)), 'radius': float(spire.get('radius', 1))}
    fin = row.get('fin')
    if isinstance(fin, dict):
        massing['fin'] = {'count': int(fin.get('count', 0)), 'depth': float(fin.get('depth', 0))}
    return massing


def _recipe_facade(building, row):
    """按 kind 基数 + id 抖动给 bay；行里给了 palette/groundband 就带上。"""
    kind = building.get('kind') or 'office'
    base = FACADE_BAY_BY_KIND.get(kind, FACADE_BAY_BY_KIND['other'])
    bay = _number(row.get('bay'))
    if bay is None:
        bay = round(base * (0.85 + 0.30 * (stable_hash(building['id']) % 1000) / 1000), 2)
    facade = {'bay': round(max(0.8, min(12.0, bay)), 2)}
    palette = row.get('palette')
    if isinstance(palette, list) and len(palette) == 3:
        facade['palette'] = [round(float(channel), 4) for channel in palette]
    groundband = _number(row.get('groundband'))
    if groundband is not None:
        facade['groundband'] = round(groundband, 2)
    return facade


def apply_tower_recipes(scene, buildings, config, path=None):
    """D2 档 A：给本场景“前十栋”地标级高楼补 massing/facade（规则 + 数据表）。

    只对 `config['towerRecipe']`（目前仅 futian）生效；其它场景零改动（返回空 stats）。
    选择集 = named & height>=minHeight 按名字去重取主片、按高度降序前 topN。
    massing 只给主片（同名碎片给会变成一排同形塔，与 apply_overrides 同一取舍）；
    facade 给主片 + 同名碎片（只改窗格密度/取色，不新增体块）。
    """
    spec = (config or {}).get('towerRecipe')
    stats = {'path': None, 'configured': bool(spec), 'applied': [], 'skipped': []}
    if not spec:
        return stats
    scenes, display = load_tower_recipes(path)
    scene_spec = scenes.get(scene)
    if not scene_spec:
        return stats
    stats['path'] = display
    min_height = _number(scene_spec.get('minHeight')) or 150.0
    top_n = int(scene_spec.get('topN') or 10)
    rows = scene_spec.get('towers') or []
    rows_by_id = {str(row.get('id')): row for row in rows if isinstance(row, dict) and row.get('id')}
    rows_by_name = {str(row.get('name')): row for row in rows if isinstance(row, dict) and row.get('name')}
    for primary in _recipe_primary_towers(buildings, min_height, top_n):
        row = rows_by_id.get(primary['id']) or rows_by_name.get(primary.get('name')) or {}
        entry = {'id': primary['id'], 'name': primary.get('name'), 'height': primary['height'],
                 'massing': False, 'facade': 0}
        # massing：只给主片；已有照片 massing / keepMassing 都不覆盖。
        if not row.get('keepMassing') and 'massing' not in primary:
            try:
                massing = _recipe_massing(primary, row)
                validate_massing(massing, primary['height'], f"{primary['id']} recipe massing")
                primary['massing'] = massing
                entry['massing'] = True
            except ValueError as exc:
                stats['skipped'].append({'id': primary['id'], 'reason': f'massing: {exc}'})
        # facade：主片 + 同名碎片（只补没有 facade 的）。
        if not row.get('keepFacade'):
            facade = _recipe_facade(primary, row)
            try:
                validate_facade(facade, f"{primary['id']} recipe facade")
            except ValueError as exc:
                stats['skipped'].append({'id': primary['id'], 'reason': f'facade: {exc}'})
                facade = None
            if facade:
                for building in buildings:
                    if building.get('name') == primary.get('name') and 'facade' not in building:
                        building['facade'] = dict(facade)
                        entry['facade'] += 1
        stats['applied'].append(entry)
    return stats


def finalize_building_order(buildings):
    """按 `BUILDING_FIELDS` 重建每栋楼：没注入字段的楼序列化结果与改造前逐字节相同。"""
    for index, building in enumerate(buildings):
        unknown = set(building) - set(BUILDING_FIELDS)
        if unknown:
            raise ValueError(f"建筑 {building['id']} 有未知字段 {sorted(unknown)}，"
                             '先加进 BUILDING_FIELDS 再写数据')
        buildings[index] = {key: building[key] for key in BUILDING_FIELDS if key in building}
    for building in buildings:
        if building.get('kind') is not None and building['kind'] not in BUILDING_KINDS:
            raise ValueError(f"建筑 {building['id']} 的 kind 非法：{building['kind']!r}")
        if building['heightSource'] not in HEIGHT_SOURCES:
            raise ValueError(f"建筑 {building['id']} 的 heightSource 非法：{building['heightSource']!r}")


def identity_summary(data):
    """报告/证据用的身份覆盖率（写进 main 的 stdout JSON）。"""
    buildings = data.get('buildings') or []
    summary = {'buildings': len(buildings)}
    for field in ('name', 'nameEn', 'kind', 'levels', 'massing', 'facade'):
        summary[field] = sum(1 for building in buildings if field in building)
    sources = {}
    for building in buildings:
        source = building.get('heightSource')
        sources[source] = sources.get(source, 0) + 1
    summary['heightSources'] = dict(sorted(sources.items()))
    return summary


def nav_landmark_payload(buildings, limit=80):
    """导航面板清单（v3.3）：具名建筑按高度降序取前 `limit` 栋。

    为什么需要：瓦片场景（南山/wide）的 `data.buildings` 是空的——楼在 tiles 里，
    索引没有逐楼清单，导航面板只能读到 2 条（春笋 + 室内入口）。
    只收 `buildings[]` 里 `name` 非空的（ident 注入的即可）；skyline / landmarks 已有
    别的入口，不混进来。`x/z` 用楼体外轮廓质心（局部米制）。
    """
    rows = []
    for building in buildings:
        name = building.get('name')
        if not isinstance(name, str) or not name.strip():
            continue
        centroid = Polygon(building['rings'][0], building['rings'][1:]).centroid
        row = {'id': building['id'], 'name': name, 'height': building['height']}
        if building.get('kind'):
            row['kind'] = building['kind']
        row['x'] = round(centroid.x, 2)
        row['z'] = round(centroid.y, 2)
        rows.append(row)
    rows.sort(key=lambda row: (-row['height'], row['id']))
    return rows[:limit]


def interiors_payload(config, buildings, spawn):
    """v3.2 口袋房间：给人指定的大堂生成 `interiors[]`（进门 → 淡入房间）。

    房间是**矩形近似**（OSM 轮廓内缩 `roomInset` 米，取整），门开在"朝 spawn 那一侧"的
    外墙外 `portalOffset` 米，房间内出生点在门内侧 `spawnOffset` 米。

    `roomSize`（2026-12-09 W-014）：显式给房间平面 `[side_x, side_z]`，**只许往里缩**——
    矩形先在"轮廓包围盒的内缩框"里落定（保证房间在楼内、门还贴着楼墙），再收成给定尺寸。
    默认从内缩框中心收，房间局部原点 (0,0) 不变。
    配 `anchor: 'portal'` 时改用**门锚定**：房间局部原点落在门本身 (0,0)，西/东墙由门所在
    那一侧起算（门在 -x 墙 → x∈[0,side_x]；门在 +x 墙 → x∈[-side_x,0]），门始终在边界上、
    永远在房间里。为什么要有这条：zhongshan 的门在世界 z=3207.38（楼南墙），房间原点
    (0,0) 却是内缩框西南角、门在局部 (14.2,−63.8) —— 用 44×32 装不下门（W-014 实测），
    而原点一换，局部坐标系的家具必须整体平移（见 `furnitureOffset`）。

    写库前把 data.ts 的约束先断言一遍（buildingId 存在 / radius / height 8–12m / spawn 在房间内 /
    portal 离墙 ≤10m），不要等运行时 parseCityData 才发现。

    返回 `(interiors, provenance)`；没有配置返回 `([], None)`。
    """
    specs = config.get('interiors') or []
    if not specs:
        return [], None
    by_id = {building['id']: building for building in buildings}
    space = Polygon([[spawn[0] - 5000, spawn[2] - 5000], [spawn[0] + 5000, spawn[2] - 5000],
                     [spawn[0] + 5000, spawn[2] + 5000], [spawn[0] - 5000, spawn[2] + 5000]])
    items, notes = [], []
    for spec in specs:
        building = by_id.get(spec['id'])
        if building is None:
            raise ValueError(f"interiors: buildings 里没有 {spec['id']}")
        ring = building['rings'][0]
        footprint = Polygon(ring)
        xs = [point[0] for point in ring]
        zs = [point[1] for point in ring]
        inset = float(spec.get('roomInset', 3.0))
        side_x = round(max(xs) - min(xs) - 2 * inset)
        side_z = round(max(zs) - min(zs) - 2 * inset)
        room_size = spec.get('roomSize')
        if room_size is not None:
            if len(room_size) != 2 or not all(float(v) > 0 for v in room_size):
                raise ValueError(f"interiors: {spec['id']} roomSize 需为两个正数 [x, z]")
            want_x, want_z = float(room_size[0]), float(room_size[1])
            if want_x > side_x or want_z > side_z:
                raise ValueError(f"interiors: {spec['id']} roomSize {want_x:g}×{want_z:g}m "
                                 f"超出轮廓内缩框 {side_x}×{side_z}m（只能往小收，不能造墙面）")
            side_x, side_z = round(want_x), round(want_z)
        # T-140：岗厦村单间只有 6×7m；默认仍要求 12m（大堂），场景可显式放宽小房间。
        min_side = float(spec.get('minRoomSide', 12))
        if min(side_x, side_z) < min_side:
            raise ValueError(f"interiors: {spec['id']} 轮廓内缩（或 roomSize）后只剩 {side_x}×{side_z}m，放不下房间")
        height = float(spec.get('height', 9.0))
        radius = float(spec.get('portalRadius', 6.0))
        offset = float(spec.get('portalOffset', 4.0))
        spawn_offset = float(spec.get('spawnOffset', 4.0))
        # T-139：办公层是 4.2m，不是大堂的双层通高；下限从 8 放宽到 3.5（data.ts 本来允许 ≥3）。
        max_height = float(spec.get('maxHeight', 12))
        if not 3.0 <= height <= max_height:
            raise ValueError(f"interiors: room.height={height} 超出 3.0–{max_height:g}m")
        if not 5 <= radius <= 8:
            raise ValueError(f"interiors: portal.radius={radius} 超出 5–8m")
        # 门默认朝 spawn 那一侧：取"质心 → spawn"方向里绝对分量更大的坐标轴（近似取正南/北/东/西）。
        # 场景可以显式写 `face` 覆盖（福田平安大堂按"离最近车行道最近的边"开门，不朝出生点）。
        cx = (min(xs) + max(xs)) / 2
        cz = (min(zs) + max(zs)) / 2
        configured = spec.get('face')
        if configured in ('+x', '-x', '+z', '-z'):
            face = configured
        else:
            dx, dz = spawn[0] - cx, spawn[2] - cz
            if abs(dz) >= abs(dx):
                face = '+z' if dz >= 0 else '-z'
            else:
                face = '+x' if dx >= 0 else '-x'
        if face == '+z':
            center = [round(cx, 2), round(max(zs) + offset, 2)]
            spawn_local = [round(side_x / 2, 2), round(side_z - spawn_offset, 2)]
        elif face == '-z':
            center = [round(cx, 2), round(min(zs) - offset, 2)]
            spawn_local = [round(side_x / 2, 2), round(spawn_offset, 2)]
        elif face == '+x':
            center = [round(max(xs) + offset, 2), round(cz, 2)]
            spawn_local = [round(side_x - spawn_offset, 2), round(side_z / 2, 2)]
        else:
            center = [round(min(xs) - offset, 2), round(cz, 2)]
            spawn_local = [round(spawn_offset, 2), round(side_z / 2, 2)]
        yaw = {'+z': math.pi / 2, '-z': -math.pi / 2,
               '+x': 0.0, '-x': math.pi}[face]
        # 房间矩形：默认从内缩框中心收（局部原点 = 内缩框西南角，逐位与旧字节一致）；
        # `anchor: 'portal'` 时门本身是房间局部原点 (0,0)：门所在的那条墙贴在房间边界上，
        # 另一侧按 roomSize 向内（-z 门 → z∈[0,side_z]；-x 门 → x∈[0,side_x]），
        # 横穿的轴以门为中心。这样"门不动、家具局部坐标不重排"能同时成立。
        rect = [[0, 0], [side_x, 0], [side_x, side_z], [0, side_z]]
        door_anchored = spec.get('anchor') == 'portal'
        if door_anchored:
            half_x, half_z = side_x / 2, side_z / 2
            rect = {
                '+z': [[-half_x, -side_z], [half_x, -side_z], [half_x, 0], [-half_x, 0]],
                # 顶点显式写 0.0：JSON 里 0.0 与 0 是同一个数，但"门在原点"是验收断言，读出来必须是 0.0。
                '-z': [[-half_x, 0.0], [half_x, 0.0], [half_x, side_z], [-half_x, side_z]],
                '+x': [[-side_x, -half_z], [0, -half_z], [0, half_z], [-side_x, half_z]],
                '-x': [[0, -half_z], [side_x, -half_z], [side_x, half_z], [0, half_z]],
            }[face]
            rect = [[round(x_, 2), round(z_, 2)] for x_, z_ in rect]
        room = {'rings': [rect],
                'height': round(height, 1), 'style': str(spec.get('style', 'lobby'))}
        if door_anchored:
            # spawn 与家具由"离门"或"离内缩框西南角"的偏移给出（都是房间局部米制）。
            # 门锚定时"内缩框西南角"= (-14.2, -63.8)，旧家具局部坐标减这个偏移才是新坐标；
            # spec 里写的是**新坐标系**的值，并断言它落在房间矩形内（见下方 furniture 校验）。
            spawn_xy = spec.get('spawn')
            if not spawn_xy:
                raise ValueError(f"interiors: {spec['id']} anchor=portal 时必须显式写 spawn=[x, z]"
                                 "（房间局部；门锚定后原点已换）")
            spawn_local = [round(float(spawn_xy[0]), 2), round(float(spawn_xy[1]), 2)]
        # 断言（与 data.ts 同一套约束）。
        room_poly = Polygon(room['rings'][0])
        if door_anchored:
            # spawn / 家具的"在房间内"用缓冲 1m 判：门锚定时本来就在门口的矩形内几米，
            # 缓冲是为了在墙脚留出生位置余量（旧默认路径逐位不变）。
            room_poly = room_poly.buffer(1.0)
        if not room_poly.contains(Point(spawn_local)):
            raise ValueError(f"interiors: {spec['id']} 的 spawn 不在房间内")
        distance = footprint.distance(Point(center))
        if not 0.5 <= distance <= 10:
            raise ValueError(f"interiors: {spec['id']} 的 portal 离墙 {distance:.2f}m，应在 0.5–10m")
        if not space.contains(Point(center)):
            raise ValueError(f"interiors: {spec['id']} 的 portal 超出 ±5000m")
        # T-139：房间局部米制的家具摆放（Blender 组件）。只透传形状，不解释模块语义；
        # 没有 `furniture` 的场景不写这个字段（其它场景字节不变）。
        furniture = []
        for index, item in enumerate(spec.get('furniture') or []):
            module = item.get('module')
            fx, fz = float(item.get('x', 0.0)), float(item.get('z', 0.0))
            fyaw = float(item.get('yaw', 0.0))
            if not isinstance(module, str) or not module.startswith(('of_', 'zsml_')):
                raise ValueError(f"interiors: {spec['id']} furniture[{index}] module 需为 of_* 或 zsml_*")
            # 门锚定时矩形有负坐标（门在原点），改按矩形包围盒判定；默认路径与旧字节同一口径。
            fx_min, fx_max, fz_min, fz_max = (
                (min(p_[0] for p_ in rect), max(p_[0] for p_ in rect),
                 min(p_[1] for p_ in rect), max(p_[1] for p_ in rect)) if door_anchored
                else (0.0, float(side_x), 0.0, float(side_z)))
            if not (fx_min + 0.5 <= fx <= fx_max - 0.5 and fz_min + 0.5 <= fz <= fz_max - 0.5):
                raise ValueError(f"interiors: {spec['id']} furniture[{index}] 越出房间")
            if not -math.pi <= fyaw <= math.pi:
                raise ValueError(f"interiors: {spec['id']} furniture[{index}] yaw 超出 ±π")
            # yaw 的舍入策略（2026-12-09）：
            # `of_*` 家具（futian/nanshan）保持 4 位舍入 —— 它们的 yaw 是 0 / ±π/2 这类整数角度，
            #   舍入无损，且已烘焙进字节合同，改了会破坏 `test_city.py` 的可重现性。
            # `zsml_*` 家具（zhongshan）**保留全精度** —— `round(math.pi, 4)` = 3.1416
            #   比 π 大 7.3e-6，会被 `data.ts` 的 `|yaw| <= π` 与下游 1e-6 比对拒掉。
            yaw_value = fyaw if module.startswith('zsml_') else round(fyaw, 4)
            placed = {'module': module, 'x': round(fx, 2), 'z': round(fz, 2),
                      'yaw': yaw_value}
            # 2026-12-09 W-005：y 是房间局部高度（层板）。缺省不写，其它场景字节逐字不变。
            if item.get('y') is not None:
                fy = float(item['y'])
                # 上限用房间净高 `height`（本函数里已校验 3.0 ≤ height ≤ max_height）。
                if not 0.0 <= fy <= height:
                    raise ValueError(f"interiors: {spec['id']} furniture[{index}] y 超出房间净高")
                placed['y'] = round(fy, 4)
            furniture.append(placed)
        entry = {'buildingId': spec['id'],
                 'portal': {'center': center, 'radius': radius, 'yaw': round(yaw, 2)},
                 'room': room, 'spawn': spawn_local}
        if furniture:
            entry['furniture'] = furniture
        items.append(entry)
        notes.append({'buildingId': spec['id'], 'face': face, 'roomSize': [side_x, side_z],
                      'portalDistance': round(distance, 2)})
    configured_face = any(spec.get('face') in ('+x', '-x', '+z', '-z') for spec in specs)
    has_furniture = any(spec.get('furniture') for spec in specs)
    note = (('Lobby rooms are axis-aligned rectangles inset from the OSM footprint '
             '(not a survey); the door faces the scene spawn by default (or the face named '
             'in the scene config) and sits 0.5-5m outside the wall.')
            if configured_face else
            ('Lobby rooms are axis-aligned rectangles inset from the OSM footprint '
             '(not a survey); the door faces the scene spawn and sits 3-5m outside the wall.'))
    if has_furniture:
        # T-139：办公室层的家具是 Blender 组件（of_*），位置记在房间局部米制坐标里。
        note += ' Office floors record Blender furniture kit placements (of_*) in furniture[].'
    if any(spec.get('roomSize') is not None for spec in specs):
        # 2026-12-09 W-014：显式 roomSize 的房间不是"内缩框"本身，而是它中心的一个收口。
        note += (' Rooms with a roomSize spec are shrunk inside the inset rectangle '
                 '(centred there, or anchored on the door when anchor=portal).')
    if any(spec.get('anchor') == 'portal' for spec in specs):
        # 2026-12-09 W-014：门锚定——房间局部原点就是门，门在边界上。
        note += (' Door-anchored rooms put the portal at the room-local origin (0,0) on its '
                 'boundary; spawn and furniture are recorded in that frame.')
    provenance = {
        'source': 'landmark outline inset approximation',
        # 有显式 face 的场景用新说明；没有的场景保持旧字节（春笋场景逐字不变）。
        'note': note,
        'items': notes,
    }
    return items, provenance


def build_bridge_scene(scene, config, roads_source, to_local, boundary, source):
    """桥场景：只有海面 + 跨海大桥 + 岸线，没有建筑。

    与 `build_scene()` 分开的原因：那一条管线的每一步都围着 GloBFP 建筑转
    （地标裁剪、补充体量替换、道路与建筑求净空）。桥场景里这些全是空转，
    硬塞进去只会让"桥"变成"建筑管线的特殊分支"。这里只做三件事：
    1. 水面：整片海（矩形背景板，只渲染不碰撞）；
    2. 大桥：OSM 真实轴线（`bridge_axis_payload`）；
    3. 出生点：桥北端桥头外 250m，首帧朝南看到整座桥。
    """
    to_local = to_local  # 保持签名一致，便于将来加岸线裁剪
    xmin, zmin, xmax, zmax = boundary.bounds
    if any(abs(value) > coord_limit((xmin, zmin, xmax, zmax)) for value in (xmin, zmin, xmax, zmax)):
        raise ValueError(f'桥场景 bounds 超出坐标上限 {coord_limit((xmin, zmin, xmax, zmax)):.0f}m')

    water_config = config['water']
    level = float(water_config.get('level', -0.1))
    extend = float(water_config.get('extendX', 300.0))
    depth = float(water_config.get('depth', 300.0))
    # 海面包住整个外框（桥四面都是水），再向外各延 extend/depth 当远景。
    ring = [[round(xmin - extend, 2), round(zmin - depth, 2)],
            [round(xmax + extend, 2), round(zmin - depth, 2)],
            [round(xmax + extend, 2), round(zmax + depth, 2)],
            [round(xmin - extend, 2), round(zmax + depth, 2)]]
    if max(abs(value) for point in ring for value in point) > coord_limit((xmin, zmin, xmax, zmax)):
        raise ValueError(f'桥场景水面超出坐标上限 {coord_limit((xmin, zmin, xmax, zmax)):.0f}m')

    bridge_spec = config['seaBridge']
    bridge = bridge_axis_payload(bridge_spec, source, to_local)

    # 出生点：桥北端（z 最小处）往北 250m，站在桥头外看桥。
    # 注意"桥头"是**轴线北端**，不是桥的中心：第三人称相机在角色背后 6m，
    # 站得太远（>1km）桥会缩成一条线，用户第一眼以为场景是空的。
    axis = bridge['axis']
    north = min(axis, key=lambda p: p[1])
    offset = float(bridge_spec.get('spawnOffset', 250.0))
    spawn = [round(north[0], 2), 0.0, round(north[1] - offset, 2)]
    if not (xmin < spawn[0] < xmax and zmin < spawn[2] < zmax):
        raise ValueError(f'桥场景出生点落在外框外：{spawn}')

    street_config = config['street']
    data = {
        'version': 1,
        'name': config['name'],
        'origin': list(config['origin']),
        'bounds': [round(v, 2) for v in boundary.bounds],
        'spawn': spawn,
        # 桥场景没有建筑：空数组是合法状态（data.ts 已允许）。
        'buildings': [],
        # 道路也留空：桥面由 `seaBridge` 生成，不走 roadGeometry（那是地面道路）。
        'roads': [],
        'street': {'pavingHeight': street_config['pavingHeight'], 'paving': [], 'placements': []},
        'attribution': config['attribution'],
        'water': {'rings': [ring], 'level': level},
        'seaBridge': bridge,
        'note': config['note'],
        'provenance': {
            'osmSnapshot': (roads_source.get('osm3s') or {}).get('timestamp_osm_base', 'merged-chunks'),
            'inputsSha256': {Path(config['inputs']['roads']).name:
                             _sha256_lf(source / config['inputs']['roads'])},
            'note': config['provenance']['note'],
        },
    }
    return data


ELEVATED_DEFAULTS = {
    'maxWays': 120, 'bridgeHeightM': 6.5, 'tunnelDepthM': 6.0,
    'minLengthM': 40.0, 'laneWidthM': 3.5, 'simplifyM': 1.0,
}


def elevated_payload(roads_source, to_local, config, boundary):
    """OSM 的 bridge/tunnel way → data['elevated']（高架桥/隧道，P1 2026-11-24）。

    为什么单独收集：贴地车道在 `roads` 里被裁掉 `layer≠0 / bridge / tunnel`，这层把
    那部分真实结构保留下来。桥面高度用 layer 粗推（layer 1 = 6.5m，每层 +3m）；
    隧道记负数、本轮只落数据不渲染。宽度优先 OSM `width`，否则 lanes × 3.5m。
    只保留外框内、长度 ≥ minLength 的段，按长度取前 maxWays 条（避免全城 460 条匝道）。
    """
    options = {**ELEVATED_DEFAULTS, **(config.get('elevated') or {})}
    candidates = []
    for item in roads_source['elements']:
        tags = item.get('tags') or {}
        if not tags.get('highway'):
            continue
        kind = 'bridge' if tags.get('bridge') == 'yes' else ('tunnel' if tags.get('tunnel') == 'yes' else None)
        if kind is None:
            continue
        points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
        if len(points) < 2:
            continue
        geometry = LineString(points).intersection(boundary)
        parts = [geometry] if geometry.geom_type == 'LineString' else list(getattr(geometry, 'geoms', []))
        for index, part in enumerate(parts):
            if part.geom_type != 'LineString' or part.length < float(options['minLengthM']):
                continue
            simplified = part.simplify(float(options['simplifyM']), preserve_topology=False)
            coords = [(round(x, 2), round(z, 2)) for x, z in simplified.coords]
            deduped = [coords[0]]
            for point in coords[1:]:
                if point != deduped[-1]:
                    deduped.append(point)
            if len(deduped) < 2 or len(deduped) > 400:
                continue
            try:
                lanes = max(1, min(8, int(tags.get('lanes') or 2)))
            except (TypeError, ValueError):
                lanes = 2
            raw_width = tags.get('width')
            try:
                width = float(str(raw_width).replace('m', '').strip()) if raw_width else lanes * float(options['laneWidthM'])
            except (TypeError, ValueError):
                width = lanes * float(options['laneWidthM'])
            width = max(3.0, min(60.0, width))
            deck = float(options['bridgeHeightM']) if kind == 'bridge' else -float(options['tunnelDepthM'])
            if kind == 'bridge':
                try:
                    layer = int(tags.get('layer') or 1)
                except (TypeError, ValueError):
                    layer = 1
                deck = max(4.0, min(30.0, float(options['bridgeHeightM']) + (layer - 1) * 3.0))
            candidates.append({
                'id': f"{item['type']}/{item['id']}" + (f':{index}' if len(parts) > 1 else ''),
                'name': tags.get('name'), 'kind': kind, 'deckY': round(deck, 2),
                'width': round(width, 2), 'points': [[x, z] for x, z in deduped],
                'length': float(part.length),
            })
    candidates.sort(key=lambda entry: (-entry['length'], entry['id']))
    kept = candidates[:int(options['maxWays'])]
    kept.sort(key=lambda entry: entry['id'])
    result = []
    for entry in kept:
        item = {'id': entry['id'], 'kind': entry['kind'], 'deckY': entry['deckY'],
                'width': entry['width'], 'points': entry['points']}
        if entry.get('name'):
            item['name'] = entry['name']
        result.append(item)
    return result

GREEN_KINDS = {
    ('landuse', 'grass'): 'grass', ('landuse', 'forest'): 'forest', ('landuse', 'flowerbed'): 'flowerbed',
    ('natural', 'scrub'): 'forest', ('leisure', 'garden'): 'flowerbed',
}


def greens_payload(roads_source, to_local, config, boundary, buildings, roads, water):
    """OSM 绿地多边形 → data['greens']（局部米、裁到外框、让出建筑/车行道/水面）。

    outer 环取自 `aio:role != inner` 的 way，inner 环（多边形关系摊平后的洞）从同一
    `aio:relation` 的 outer 里挖掉。id = OSM way id（被切成多块时加 `:n`），重跑稳定。
    """
    options = config['greens']
    minimum_area = float(options.get('minAreaM2', 50.0))
    simplify = float(options.get('simplifyM', 0.5))
    carve = [Polygon(b['rings'][0], b['rings'][1:]).buffer(float(options.get('buildingClearanceM', 0.5)))
             for b in buildings]
    for road in roads:
        if road['walkway'] or len(road['points']) < 2:
            continue
        carve.append(LineString(road['points']).buffer(road['width'] / 2 + float(options.get('roadClearanceM', 0.3)),
                                                       cap_style=2))
    for water_ring in (water or {}).get('rings', []):
        water_shape = Polygon(water_ring)
        if not water_shape.is_valid:
            # 钥匙孔环（W-044 的 macau 海面，见 keyhole_ring）：绿地沿用改动前的口径，
            # 按外环整片让出（buffer(0) 解出孔后只留外轮廓）。不这样的话，原先被海面
            # 盖掉的 473 块岛上绿地会一起回来，而 world 合并索引
            # （world/assets/city/world/index.json，不在 W-044 写域）的 counts.greens
            # 是按旧瓦片生成的 → verify-city-tiles 对账会红。
            # 岛上绿地要恢复是另一件事，需连 world 索引一起重建。
            resolved = water_shape.buffer(0)
            water_shape = unary_union([Polygon(part.exterior) for part in polygons(resolved)])
        if not water_shape.is_empty:
            carve.append(water_shape)
    # W-049：不再让每块绿地都对着"上万块的巨型并集"做一次差集。
    #
    # 为什么（macau 实测）：`carved` 是 2.6 万栋楼 + 1.7 万条路 + 海面并出来的巨型
    # MultiPolygon（11,520 块），每块绿地做一次差集，GEOS 都要对整个巨型几何建一次
    # 索引 → greens 段 529.7 s。这里保留**一次**全局并集（约 70 s，它同时是后面
    # 逐块差集的正确性基准），再把并集拆成互不相交的块建 STRtree：每块绿地只取
    # bbox 相交的那几块拼成 MultiPolygon 做差集。
    # 语义完全等价：MultiPolygon 的块互不相交，box 不相交的块对差集没有贡献，
    # 所以"局部几块"与"整个 carved"在差集里是同一份几何（顶点结构也相同，因为
    # 用的就是全局并集自己的块）→ 输出逐字节不变。
    carved = unary_union(carve) if carve else None
    carved_parts = []
    carved_tree = None
    if carved is not None:
        carved_parts = polygons(carved)
        carved_tree = STRtree(carved_parts) if len(carved_parts) > 1 else None
    outers, inners = {}, {}
    for item in roads_source['elements']:
        tags = item.get('tags') or {}
        kind = next((GREEN_KINDS[(k, tags[k])] for k in ('landuse', 'natural', 'leisure')
                     if (k, tags.get(k)) in GREEN_KINDS), None)
        if kind is None:
            continue
        points = [to_local(point['lon'], point['lat']) for point in item.get('geometry') or []]
        if len(points) < 4 or points[0] != points[-1]:
            continue
        entry = (item['id'], kind, Polygon(points), tags.get('aio:relation'))
        (inners if tags.get('aio:role') == 'inner' else outers)[item['id']] = entry
    # 洞按 relation 分组：原来是"每个 outer 遍历全部 inner"，O(outer×inner) 次
    # relation 比较；分组后只遍历同 relation 的洞，组内顺序仍是 OSM 元素顺序，
    # 所以逐洞 difference 的次序与原来完全一致（纯查找优化，字节不变）。
    inners_by_relation = {}
    for _, _, hole, hole_relation in inners.values():
        inners_by_relation.setdefault(hole_relation, []).append(hole)
    result = []
    for way_id in sorted(outers):
        _, kind, shape_, relation = outers[way_id]
        if not shape_.is_valid:
            shape_ = shape_.buffer(0)
        if relation is not None:
            for hole in inners_by_relation.get(relation, ()):
                shape_ = shape_.difference(hole)
        shape_ = shape_.intersection(boundary)
        if carved is not None and not shape_.is_empty:
            if carved_tree is None:
                shape_ = shape_.difference(carved)
            else:
                hits = sorted(int(index) for index in carved_tree.query(shape_))
                if hits:
                    local = (carved_parts[hits[0]] if len(hits) == 1
                             else MultiPolygon([carved_parts[index] for index in hits]))
                    shape_ = shape_.difference(local)
        parts = []
        for polygon in polygons(shape_):
            polygon = polygon.simplify(simplify, preserve_topology=True)
            if polygon.is_empty or polygon.area < minimum_area:
                continue
            parts.append(polygon)
        parts.sort(key=lambda p: (round(p.centroid.x, 2), round(p.centroid.y, 2)))
        for index, polygon in enumerate(parts):
            rings = [ring(polygon.exterior.coords), *[ring(h.coords) for h in polygon.interiors if len(h.coords) >= 4]]
            if any(len(r) < 3 for r in rings) or any(abs(v) > 5000 for r in rings for p in r for v in p):
                continue
            result.append({'id': f'way/{way_id}' + (f':{index}' if len(parts) > 1 else ''),
                           'kind': kind, 'rings': rings})
    return result


def apply_zone_categories(scene, buildings):
    """把 `assets/city/zones/<scene>.json` 的分区楼型写进每栋楼的 `category`（T-037 步骤 3）。

    规则来自 `zones.py#building_category()`（楼型 = 楼高 + 所在分区，用户 2026-11-26 确认）：
    - 没被分区覆盖的楼按高度推断（与 `facade-grammar.ts#categoryOf()` 同口径）；
    - 场景没有 zones 文件时什么都不做（字节合同不受影响）。
    返回写了 category 的栋数；0 表示该场景没有分区数据。
    """
    zones_path = WORLD / 'assets' / 'city' / 'zones' / f'{scene}.json'
    if not zones_path.exists() or not buildings:
        return 0
    import json as _json
    try:
        # 延迟导入：zones.py 在模块级 import build_city，直接顶部互导会形成循环。
        from zones import assign_buildings, building_category
    except Exception as error:  # pragma: no cover
        print(f'[zones] 跳过楼型注入：{error}', flush=True)
        return 0
    zones = (_json.loads(zones_path.read_text(encoding='utf-8')) or {}).get('zones') or []
    if not zones:
        return 0
    assignment = assign_buildings({'buildings': buildings}, zones)
    zone_type_by_id = {zone['id']: zone['type'] for zone in zones}
    for index, building in enumerate(buildings):
        zone_type = zone_type_by_id.get(assignment.get(index))
        building['category'] = building_category(zone_type, building.get('height') or 0)
    return len(buildings)


def build_scene(scene, source=DEFAULT_SOURCE, *, use_ident=True, ident_dir=None,
                overrides_path=None, palette_path=None, apply_towers=True):
    """按 SCENES[scene] 生成一份 CityData（与 world/src/city/data.ts 的冻结 schema 对齐）。

    `use_ident=False` 关掉 ident/overrides 注入（`--no-ident`）：输出与改造前逐字节相同，
    用来证明"没注入时数据不变"。
    `apply_towers=False` 关掉 D2 地标“配方化”立面（tower-recipes.json）：palette 注入等
    单元测试用它保持"只测 palette 这一条通路"的语义，不掺入 recipe 生成。
    """
    if scene not in SCENES:
        raise SystemExit(f"未知场景 {scene!r}，可选：{', '.join(SCENE_NAMES)}")
    config = SCENES[scene]
    source = Path(source)
    to_local = frame(config['origin'])
    # boundary = bbox 外框：data['bounds']、spawn 边界余量、水面裁切都用它，
    # 所以 8×8 的外框网格（切瓦片）与几何裁剪是两件事。
    boundary = transform(to_local, box(*config['bbox']))

    files = {key: source / name for key, name in config['inputs'].items()}
    sources = {key: json.loads(path.read_text(encoding='utf-8')) for key, path in files.items()}
    roads_source = sources['roads']
    if roads_source.get('remark'):
        raise ValueError(roads_source['remark'])

    # 桥场景（`bridgeOnly`）没有 GloBFP 建筑：整条建筑管线跳过，只出海面 + 桥 + 岸线。
    # 为什么不做成"空 buildings 数组"：data.ts 要求 buildings 非空（>=1），塞占位体块
    # 会在渲染里凭空多一栋楼。桥场景走独立的 `build_bridge_scene()`。
    if config.get('bridgeOnly'):
        return build_bridge_scene(scene, config, roads_source, to_local, boundary, source)

    globfp = sources['globfp']

    # clip = 建筑/道路真正的裁剪面：默认就是外框；配了 boundary 的场景再与外框求交，
    # 这样 8×8 外框里宝安一侧的建筑不会进来（行政区边界只裁几何，不改 bounds/原点）。
    clip = boundary
    boundary_file = config.get('boundary')
    if boundary_file:
        path = source / boundary_file
        admin = json.loads(path.read_text(encoding='utf-8'))
        admin_union = unary_union([shape(feature['geometry']) for feature in admin['features']])
        clip = boundary.intersection(transform(to_local, admin_union))
        if clip.is_empty or clip.geom_type not in ('Polygon', 'MultiPolygon'):
            raise ValueError(f'{boundary_file} 与外框没有交集')


    landmarks = [spec for spec in landmark_specs(config)
                 if not is_shell_spec(spec) and not is_towers_spec(spec)]
    towers = [landmark_geometry(spec, sources, to_local) for spec in landmarks]
    # 补充建筑（春茧两馆、腾讯滨海双塔）：普通 CityBuilding，不进 landmarks（见场景注释）。
    extra_specs = config.get('extraBuildings') or []
    if config.get('extraBuildingsFromOsmAll'):
        # T-060：前海 OSM 新楼按层数 × 3.5m 估（管线里 shenzhen-central 仍用默认 3.3，不传就不变）。
        extra_specs = [*extra_specs, *osm_all_buildings(
            sources[config['extraBuildingsFromOsmAll']], config['extraBuildingsFromOsmAll'],
            metres_per_level=config.get('extraBuildingMetresPerLevel', 3.3))]
    if config.get('extraBuildingsFromOsm'):
        extra_specs = [*extra_specs, *osm_tall_buildings(sources[config['extraBuildingsFromOsm']],
                                                         config['extraBuildingsFromOsm'])]
    # 逐个转几何，而不是一次性列表推导：OSM 批量楼里有自交/退化轮廓
    # （香港实测 way/700676616），`landmark_geometry()` 对无效几何是**硬抛错**，
    # 列表推导会让一个坏轮廓炸掉整座城。开了 `extraBuildingSkipInvalid` 的场景
    # 跳过并计数，没开的仍保持"宁报错不静默"（地标路径不变）。
    skip_invalid_extras = bool(config.get('extraBuildingSkipInvalid'))
    extras = []
    extra_specs_ok = []
    skipped_invalid_extras = 0
    for spec in extra_specs:
        try:
            extras.append(landmark_geometry(spec, sources, to_local))
            extra_specs_ok.append(spec)
        except ValueError:
            if skip_invalid_extras:
                skipped_invalid_extras += 1
                continue
            raise
    extra_specs = extra_specs_ok
    # 宝安一次补上百栋 OSM 轮廓：越过外框的裁到外框（只在越界时裁，南山既有字节不变），
    # 同一栋楼被 OSM 画了两条轮廓时（重叠 ≥ 较小者的 45%）只留更高的那条。
    kept_specs, kept_extras = [], []
    dedupe = bool(config.get('extraBuildingDedupe', True))
    # 去重必须用空间索引，不能 `any(... for other in kept_extras)`。
    #
    # 为什么（2026-12-08 香港实测）：那个写法是 O(n²)——3.6 万栋 OSM 楼逐栋与
    # 已保留的全部楼做 `intersection()`，最坏 6.5 亿次几何相交，构建跑到 900s+
    # 还没结束。省域城每座都有 1–3.6 万栋 OSM 楼，全量 10 城会跑到几小时。
    #
    # 换成 STRtree 后每次只查包围盒相交的少数几个候选（通常 0–3 个），
    # 复杂度从 O(n²) 降到 O(n log n)。判定条件（重叠 ≥ 较小者的 45%）逐字不变。
    #
    # 注意 shapely 2.x 的 STRtree **不可增量插入**（没有 `.insert`），
    # 所以先把全部候选几何裁好，一次建索引，再逐栋查"是否有更高优先级的楼已占了它"。
    candidates = []
    for spec, extra in sorted(zip(extra_specs, extras), key=lambda pair: -pair[0]['height']):
        if not boundary.contains(extra):
            parts = polygons(extra.intersection(boundary))
            if not parts:
                continue
            extra = max(parts, key=lambda part: part.area)
        candidates.append((spec, extra))
    kept_specs, kept_extras = [], []
    if dedupe and len(candidates) > 1:
        geometries = [extra for _, extra in candidates]
        tree = STRtree(geometries)
        # 按高度从高到低决定"谁留下"：高的先占位，矮的若与已留的重叠 ≥45% 就让位。
        # 用 `query` 拿到包围盒候选（含自身），再精确判重叠。
        taken = [False] * len(candidates)
        for index, (spec, extra) in enumerate(candidates):
            if taken[index]:
                continue
            for other_index in tree.query(extra):
                other_index = int(other_index)
                if other_index <= index or taken[other_index]:
                    continue
                other = geometries[other_index]
                if extra.intersection(other).area >= 0.45 * min(extra.area, other.area):
                    taken[other_index] = True
            kept_specs.append(spec)
            kept_extras.append(extra)
    else:
        kept_specs = [spec for spec, _ in candidates]
        kept_extras = [extra for _, extra in candidates]
    if len(kept_specs) != len(extra_specs) or any(a is not b for a, b in zip(kept_specs, extra_specs)):
        order = {id(spec): index for index, spec in enumerate(extra_specs)}
        pairs = sorted(zip(kept_specs, kept_extras), key=lambda pair: order[id(pair[0])])
        extra_specs = [spec for spec, _ in pairs]
        extras = [extra for _, extra in pairs]
    # 重叠 ≥ 该比例就把整栋 GloBFP 当成错位的同一体量丢掉；小于比例才做差集。
    replace_ratio = float(config.get('extraBuildingOverlapRatio', 0.45))
    # 单地标走原路径（福田必须逐字节可复现）：只有地标+补充建筑合计多于一个几何时
    # 才合并成一份裁切几何，避免同一块地面画两层体块。
    tower_cut = towers[0] if len(towers) == 1 else (unary_union(towers) if towers else None)
    cut_parts = [*towers, *extras]
    # W-049：大输入（macau 15,694 块 OSM 补充楼）不再拿两份上万块的巨型并集
    # 逐栋做 intersects/intersection/difference。
    #
    # 为什么（macau 实测）：`cut_geometry` 与 `extra_union` 是同一批 1.57 万块
    # 多边形各并一次（两次全局 unary_union），然后每栋 GloBFP 都对着巨型几何做
    # `intersects` / `intersection` / `difference`，GEOS 每次都要重建索引 →
    # buildings 段 315.6 s。改成对每块建一次 STRtree，每栋只取 bbox 相交的
    # 少数块做局部并集：不相交的块对交集/差集没有贡献，局部并集与全局并集
    # 在该栋邻域内是同一个点集，所以结果语义不变（用
    # scripts/verify/verify-build-equivalence.py 对 macau/futian 的两次构建产物逐栋核对）。
    # 小块数（≤32，福田 1 塔 + 4 补充楼）仍走原来的全局并集路径：索引的建树
    # 开销在那种规模下没有收益，而且福田的字节合同要求逐字节可复现。
    cut_tree = STRtree(cut_parts) if len(cut_parts) > 32 else None
    extra_tree = STRtree(extras) if len(extras) > 32 else None
    if cut_tree is not None:
        cut_geometry = None
    elif not cut_parts:
        cut_geometry = None
    elif len(cut_parts) == 1:
        cut_geometry = cut_parts[0]
    else:
        cut_geometry = unary_union(cut_parts)
    if extra_tree is not None:
        extra_union = None
        extra_prepared = None
    else:
        extra_union = unary_union(extras) if extras else None
        extra_prepared = prep(extra_union) if extra_union is not None else None

    buildings = []
    rejected = 0
    cut = 0
    extra_replaced = 0
    extra_trimmed = 0
    outside_boundary = 0
    # 自交轮廓修复计数（GloBFP 官方分块里约 0.03%）：报告里要能读出修了几栋，
    # 不能静默吞掉。
    repaired_invalid = 0
    seen = set()
    for feature in globfp['features']:
        # 仓库既有裁片用 height_m；3D-GloBFP 官方分块的字段名是 Height（宝安直接取自官方分块）。
        height = feature['properties'].get('height_m', feature['properties'].get('Height'))
        if not isinstance(height, (int, float)) or not math.isfinite(height) or height <= 0:
            raise ValueError(f"Invalid height: {feature['id']}")
        source_geometry = transform(to_local, shape(feature['geometry']))
        # GloBFP 官方分块里极少数轮廓自交（实测 huizhou 62,690 栋里 16 个，0.026%）。
        # 自交多边形与 clip 求交时 GEOS 会抛 TopologyException，整个 build 失败。
        # 用 `make_valid()` 修形而不是丢弃：修完还是一栋楼（可能变成 MultiPolygon，
        # 下面按 polygon 逐个处理），比丢掉 16 栋更能保数据。
        # 只在真的 invalid 时才调，合法轮廓一个字节都不变。
        if not source_geometry.is_valid:
            repaired = make_valid(source_geometry)
            repaired_invalid += 1
            if repaired.is_empty:
                rejected += 1
                continue
            source_geometry = repaired
        geometry = source_geometry.intersection(clip)
        if config.get('boundary') and geometry.is_empty:
            # 行政区边界之外的 GloBFP 体量（8×8 外框西北角的宝安）。单列计数：
            # 它和"面积太小/重复被丢"不是一回事，报告里要能直接读出边界裁掉多少。
            outside_boundary += 1
            continue
        # W-049：有索引时只取 bbox 相交的块做局部并集；没有索引（小块数）时
        # 与原来完全一样地用全局并集，保证福田逐字节可复现。
        if extra_tree is not None:
            extra_hits = sorted(int(index) for index in extra_tree.query(geometry))
            target_extra = None
            if extra_hits:
                target_extra = (extras[extra_hits[0]] if len(extra_hits) == 1
                                else unary_union([extras[index] for index in extra_hits]))
                if not target_extra.intersects(geometry):
                    target_extra = None
        elif extra_prepared is not None and extra_prepared.intersects(geometry):
            target_extra = extra_union
        else:
            target_extra = None
        if target_extra is not None:
            overlap = geometry.intersection(target_extra).area
            if geometry.area > 0 and overlap / geometry.area >= replace_ratio:
                # 同一体量、两套轮廓错位：整栋让位给 OSM 轮廓，别留下被切剩的碎块。
                extra_replaced += 1
                continue
            extra_trimmed += 1
        if tower_cut is not None and geometry.intersects(tower_cut):
            cut += 1
        if cut_tree is not None:
            cut_hits = sorted(int(index) for index in cut_tree.query(geometry))
            if cut_hits:
                local_cut = (cut_parts[cut_hits[0]] if len(cut_hits) == 1
                             else unary_union([cut_parts[index] for index in cut_hits]))
                if geometry.intersects(local_cut):
                    geometry = geometry.difference(local_cut)
        elif cut_geometry is not None and geometry.intersects(cut_geometry):
            geometry = geometry.difference(cut_geometry)
        for index, polygon in enumerate(polygons(geometry)):
            polygon = polygon.simplify(0.25, preserve_topology=True)
            if polygon.area < 4:
                rejected += 1
                continue
            rings = [ring(polygon.exterior.coords), *[ring(h.coords) for h in polygon.interiors]]
            rounded = Polygon(rings[0], rings[1:])
            # 取整到 2 位小数会带来两类退化，都是"同一栋楼"的问题，不是数据错误：
            #   1. 面积刚好卡在 4m² 门槛上，取整后掉到 3.99x（实测 4.009 → 3.993）；
            #   2. 顶点取整后多边形自交（实测佛山 152m² 的 7 顶点楼）。
            # 以前这里 `raise ValueError`，导致十几万栋的样区必然因为十几栋楼整个 build 失败。
            #
            # 处理顺序：先试修复（只对"面积够、但自交"这一类有效），修不好再按
            # "太小/退化"丢弃并计入 rejected。修复用 buffer(0)，它同时能清掉自交，
            # 且不改变面积量级（152.316 → 152.425 是同量级，不是形变）。
            if not rounded.is_valid and polygon.area >= 4:
                repaired_polygon = rounded.buffer(0)
                if repaired_polygon.geom_type == 'Polygon' and repaired_polygon.area >= 4:
                    rounded = repaired_polygon
                    rings = [ring(rounded.exterior.coords),
                             *[ring(h.coords) for h in rounded.interiors]]
                    repaired_invalid += 1
            if not rounded.is_valid or rounded.area < 4:
                rejected += 1
                continue
            key = rounded.normalize().wkb
            if key in seen:
                rejected += 1
                continue
            seen.add(key)
            # 3D-GloBFP 有亚厘米估高（实测汕头 grid2273/556517:0 = 0.0029m）：取整到 2 位
            # 小数会变成 0，而运行时 data.ts:870 要求 height ∈ (0,1000]（tiles 加载会抛）。
            # 这不是一栋楼，按退化轮廓丢弃并计入 rejected；其它城没有这种值，字节合同不变。
            rounded_height = round(height, 2)
            if rounded_height <= 0:
                rejected += 1
                continue
            buildings.append({'id': f"{feature['id']}:{index}", 'height': rounded_height,
                              'heightSource': 'estimate', 'rings': rings})
    for spec, tower in zip(landmarks, towers):
        buildings.append({'id': spec['id'], 'name': spec['name'], 'height': spec['height'],
                          'heightSource': 'ctbuh', 'rings': [ring(tower.exterior.coords)]})
    skipped_invalid = 0
    # id 重复检查用 set 查表，不能用 `any(building['id'] == spec['id'] for building in buildings)`。
    #
    # 为什么（2026-12-08 实测）：那是 O(n²)——每栋 OSM 楼都把整个 GloBFP 列表线性扫一遍。
    # cProfile 在 huizhou 上测到这一个 genexpr 被调用 **7,290 万次、耗时 35.9s**（占该城 10%）；
    # 按楼数外推到 10 城，仅这一项就约 64 分钟。改成 set 后是 O(1)，10 城合计省约 1 小时。
    #
    # 语义不变：`seen_building_ids` 在循环前从已有 buildings 建一次，
    # 循环里新增的 id 也加进去（原来线性扫描同样能看到刚 append 的那栋）。
    seen_building_ids = {building['id'] for building in buildings}
    for spec, extra in zip(extra_specs, extras):
        extra_ring = ring(extra.exterior.coords)
        rounded = Polygon(extra_ring)
        if not rounded.is_valid or rounded.area < 4:
            # OSM 批量楼常有自交/极细碎轮廓：走廊场景按"跳过"处理（计数进 cleaning），
            # 地标/补充建筑仍保持"宁报错不静默"。
            if config.get('extraBuildingSkipInvalid'):
                skipped_invalid += 1
                continue
            raise ValueError(f"{spec['id']} 取整后不是有效多边形")
        if spec['id'] in seen_building_ids:
            raise ValueError(f"{spec['id']} 与已有建筑 id 重复")
        seen_building_ids.add(spec['id'])
        # 高度与 heightSource 由配置显式给出（春茧=OSM height 40，仍标注 estimate）：
        # 不拿 GloBFP 的估高覆盖 OSM 标签，也不把体育馆标成 ctbuh。
        buildings.append({'id': spec['id'], **({'name': spec['name']} if spec.get('name') else {}),
                          'height': round(spec['height'], 2),
                          'heightSource': spec['heightSource'],
                          # OSM `building:levels`：有就写（塔群/双塔的层数靠它，别丢）。
                          **({'levels': int(spec['levels'])} if spec.get('levels') else {}),
                          'rings': [extra_ring]})

    # 身份注入（ident）：放在高度裁剪**之前**。clamp 表达的是"整片地块的数据修正"
    # （市民中心片区 GloBFP 错赋高度），应当在真实 OSM 高度进来之后再压；
    # overrides 则在 clamp 之后写（人工核验的优先级最高）。
    identity = {'ident': None, 'overrides': None}
    # 权威 id：单数 landmark + landmarks[] + extraBuildings 都来自场景配置。
    # 它们的名字/高度/来源以配置为准（ident/override 只补空字段），见两个 inject 函数。
    protected_ids = {spec['id'] for spec in landmark_specs(config)}
    protected_ids |= {spec['id'] for spec in (config.get('extraBuildings') or [])}
    ident_entries = None
    if use_ident:
        # ident 只解析一次：塔群配对还要用它的 officialName/altNames。
        ident_entries, ident_path = load_ident(scene, ident_dir)
        identity['ident'] = inject_ident(scene, buildings, protected_ids=protected_ids,
                                         ident=ident_entries, path=ident_path)
        if identity['ident']['entries'] and not identity['ident']['matched']:
            # 全部没匹配上说明 id 口径对不上（ident 用 GloBFP id 作键），静默零覆盖比报错更糟。
            raise ValueError(f"ident 文件 {identity['ident']['file']} 有 "
                             f"{identity['ident']['entries']} 条，但没有一条匹配到场景 {scene} 的建筑 id")

    # 高度裁剪（`heightClamps`）：把某地块内明显不合理的 GloBFP 体量压到指定高度。
    # 为什么放在 buildings 定稿后：要按最终几何判断"哪些楼在这个地块里"，
    # 而不是按原始 GloBFP 要素（它们可能被裁剪/替换过）。
    clamp_log = []
    for clamp in config.get('heightClamps') or []:
        clamp_log.extend(apply_height_clamp(buildings, clamp))

    if use_ident:
        # 权威名：单数 landmark + landmarks[] + extraBuildings 的 id 都来自场景配置，
        # override 只许补空字段、不许改名（见 apply_overrides 规则 3）。
        # wide 只是同一片区的更大外框：5×5 的地标在 wide 里是同一栋楼，条目要继承。
        override_scenes = (scene, *(config.get('inheritOverridesFrom') or ()))
        # 参考图取色（imagery 侧产物）：读不到就空表，不阻塞主链。
        palette_by_key, palette_file, palette_sha = load_facade_palette(palette_path)
        identity['overrides'] = apply_overrides(scene, buildings, overrides_path,
                                                protected_ids=protected_ids,
                                                scenes=override_scenes,
                                                ident_entries=ident_entries,
                                                palette_by_key=palette_by_key)
        if identity['ident']['matched'] or identity['overrides']['matched']:
            finalize_building_order(buildings)

    roads = []
    widths = config.get('roadWidths') or WIDTHS
    for item in roads_source['elements']:
        tags = item.get('tags', {})
        kind = tags.get('highway')
        if (kind not in widths or tags.get('layer', '0') != '0'
                or tags.get('tunnel', 'no') != 'no' or tags.get('bridge', 'no') != 'no'):
            continue
        points = [to_local(p['lon'], p['lat']) for p in item.get('geometry', [])]
        if len(points) < 2:
            continue
        geometry = LineString(points).intersection(clip)
        lines = [geometry] if geometry.geom_type == 'LineString' else list(getattr(geometry, 'geoms', []))
        for index, line in enumerate(lines):
            if line.geom_type != 'LineString' or line.length < 1:
                continue
            roads.append({'id': f"way/{item['id']}:{index}", 'width': widths[kind],
                          'walkway': kind in WALKWAY_KINDS,
                          'points': [[round(x, 2), round(z, 2)] for x, z in line.coords]})

    # T-030：车道走廊净空。放在 roads 之后、铺装/出生点/室内之前——
    # 这样铺装、出生点净空、室内 portal 都基于"最终楼群"，不会给已剔除的楼留坑。
    # 只在运行场景开（config.roadClearance）；切分输入场景保持原字节。
    if config.get('roadClearance'):
        buildings, road_clearance = apply_road_clearance(buildings, roads)
        ROAD_CLEARANCE_STATS[scene] = road_clearance

    # D2 档 A：地标“配方化”立面（tower-recipes.json）。放在车道净空之后（不给被剔除的楼
    # 加形体）、`attach_entrance_yaw` 之前（新 facade 也要写入口朝向）。
    tower_recipe_stats = apply_tower_recipes(scene, buildings, config) if apply_towers else None
    if tower_recipe_stats and tower_recipe_stats.get('applied'):
        # 重新按 BUILDING_FIELDS 归位：massing/facade 的键顺序与 canonical 一致（字节可复现）。
        finalize_building_order(buildings)

    # 立面入口朝向（v3.1）：带 `facade` 的楼朝最近道路开入口（60m 内没有路网就不写）。
    entrance_yaw = attach_entrance_yaw(buildings, roads)

    occupied = unary_union([Polygon(b['rings'][0], b['rings'][1:]) for b in buildings])
    street_config = config['street']
    if street_config['pavingBoxes']:
        design = unary_union([box(*limits) for limits in street_config['pavingBoxes']])
        paving_geometry = design.difference(occupied.buffer(0.4))
        paving = [[ring(p.exterior.coords), *[ring(h.coords) for h in p.interiors]]
                  for p in polygons(paving_geometry) if p.area > 2]
    else:
        paving_geometry = None
        paving = []

    paving_height = street_config['pavingHeight']
    # 出生高度 = 脚下真实碰撞面：有铺装时是铺装顶（硬规则，福田 0.12）；
    # 没有铺装时可见地面与碰撞顶都在 0.0（CityScene 的地面块），沿用原房间 spawn.y=0，
    # 否则玩家会从 0.12 落到 0.0 —— 视觉悬空，浏览器验收的落地断言也会红。
    ground_height = paving_height if paving else 0.0
    building_polygons = [Polygon(b['rings'][0], b['rings'][1:]) for b in buildings]
    if config.get('spawnAuto'):
        spawn, clearance, _ = suggest_spawn(roads, buildings, boundary, ground_height,
                                            **config['spawnAuto'])
    elif config.get('spawn'):
        sx, sz = to_local(*config['spawn'])
        spawn = [round(sx, 2), ground_height, round(sz, 2)]
        clearance = min(Point(spawn[0], spawn[2]).distance(polygon) for polygon in building_polygons)
    else:
        hint = to_local(*config['spawnHint']) if config.get('spawnHint') else None
        spawn, clearance = find_spawn(roads, building_polygons, boundary, ground_height, hint=hint)
    if clearance <= 2:
        raise ValueError(f'Spawn clearance is only {clearance} m')

    # v3.2 口袋房间：房间/门的位置依赖"朝 spawn 的那一面"，所以放在 spawn 定稿之后。
    interiors, interiors_provenance = interiors_payload(config, buildings, spawn)

    placements = []
    if street_config.get('autoPlacements'):
        # 南山/宝安/wide/中央：树/灯沿 spawn 附近主路自动排，位置由道路几何与净空筛选决定。
        placements = place_furniture(roads, building_polygons, boundary, spawn,
                                     street_config['autoPlacements'])
    # 手工摆放（福田）：有 auto 时也合并进来，不因为"开了自动"丢掉手摆坐标。
    for kind, x, zs in street_config.get('placements') or []:
            for z in zs:
                clearance_needed = 3 if kind == 'tree' else 1.8 if kind == 'bench' else 0.7
                point = Point(x, z)
                if point.distance(occupied) > clearance_needed and paving_geometry is not None \
                        and paving_geometry.covers(point):
                    placement = {'kind': kind, 'x': x, 'z': z, 'yaw': 0}
                    if kind == 'sign' and street_config.get('signLabel'):
                        placement['label'] = street_config['signLabel']
                    placements.append(placement)
    # 有铺装的场景（福田）：自动摆放也必须落在铺装内并满足净空，否则树会种到马路/楼里。
    if paving_geometry is not None and placements:
        kept = []
        for placement in placements:
            point = Point(placement['x'], placement['z'])
            required = 3 if placement['kind'] == 'tree' else 1.8 if placement['kind'] == 'bench' else 0.7
            if paving_geometry.covers(point) and point.distance(occupied) > required:
                kept.append(placement)
        placements = kept
    street = {'pavingHeight': street_config['pavingHeight'], 'paving': paving,
              'placements': placements}
    if street_config.get('canopy'):
        street['canopy'] = street_config['canopy']
    if street_config.get('signs') is not None:
        street['signs'] = street_config['signs']

    # T-037 步骤 3：分区楼型写进每栋楼（没有 zones 文件的场景零改动）。
    # T-060：前海的流程是「出分区图 → Lead/用户看图 → 通过后才写楼型」，看图阶段先把
    # 本场景关掉（默认 True，其它场景逐字节不变）；批注通过后把它改回 True 重跑即可。
    if config.get('applyZoneCategories', True):
        apply_zone_categories(scene, buildings)
    data = {
        'version': 1,
        'name': config['name'],
        'origin': list(config['origin']),
        'bounds': [round(v, 2) for v in boundary.bounds],
        'spawn': spawn,
        'buildings': buildings,
        'roads': roads,
        'street': street,
        'attribution': config['attribution'],
    }
    if config.get('landmark'):
        landmark = config['landmark']
        data['landmark'] = {
            'id': landmark['id'],
            'name': landmark['name'],
            'height': landmark['height'],
            'profile': [list(point) for point in landmark['profile']],
        }
    if config.get('landmarks'):
        data['landmarks'] = [landmark_payload(spec, buildings, extra_specs)
                             for spec in config['landmarks']]
    # 大屋顶（市民中心）也是地标形态：与 landmarks 合并写进同一个数组，
    # 这样 `landmarkProfiles()` / `shellSpecs()` / `roofWaveParts()` 共用同一份声明。
    if config.get('roofWaves'):
        data.setdefault('landmarks', []).extend(config['roofWaves'])
    if config.get('water'):
        water_config = config['water']
        if (water_config.get('coastline') or {}).get('side') == 'osm':
            data['water'] = coast_side_water(roads_source, to_local, config, boundary)
        elif water_config.get('coastline'):
            data['water'] = coast_water(roads_source, to_local, config, boundary)
        elif water_config.get('extendX') or water_config.get('depth'):
            # 显式配了海面板尺寸 → 按配置铺（既有 luohu/szbay 等走这条）。
            data['water'] = water_payload(boundary, water_config)
        elif water_config.get('inland'):
            # 只配 inland 的内陆城：只出内陆水面，**不铺假海**（见 inland_only_water 的注释）。
            inland = inland_only_water(roads_source, to_local, config, boundary)
            if inland:
                data['water'] = inland
        else:
            data['water'] = water_payload(boundary, water_config)
    if config.get('greens'):
        data['greens'] = greens_payload(roads_source, to_local, config, boundary, buildings, roads, data.get('water'))
    if config.get('elevated'):
        elevated = elevated_payload(roads_source, to_local, config, boundary)
        if elevated:
            data['elevated'] = elevated
    data['note'] = config['note']
    data['provenance'] = {
        'globfpNominalYear': 2020,
        'osmSnapshot': (roads_source.get('osm3s') or {}).get('timestamp_osm_base', 'merged-chunks'),
        'inputsSha256': {path.name: _sha256_lf(path)
                         for path in sorted(files.values())},
        'note': config['provenance']['note'],
    }
    # 身份来源只记"读了哪些文件、多少条、命中多少"；逐楼的 osmid/iou/nameSource
    # 留在 `assets/city/ident/` 里（27k 栋逐楼写会把 scene JSON 撑大一倍）。
    # **只在真的命中了才写**：overrides 文件存在但本场景没有条目时不写 provenance，
    # 否则宝安/南山这些没地标的场景会凭空多一段"读了 0 条"的噪音（也破坏字节合同）。
    ident_record = identity['ident'] or {}
    overrides_record = identity['overrides'] or {}
    if ident_record.get('matched') or overrides_record.get('matched'):
        record = {}
        if ident_record.get('file') and ident_record.get('matched'):
            record['ident'] = {
                'file': ident_record['file'],
                'sha256': _sha256_lf(Path(ident_record['path'])),
                'entries': ident_record['entries'], 'matched': ident_record['matched'],
            }
        if overrides_record.get('matched'):
            # overrides 是目录下多个文件合并的：逐文件记 sha256，换一个文件也能看出来。
            record['overrides'] = {
                'files': [{'file': entry['file'],
                           'sha256': _sha256_lf(Path(entry['path'])),
                           'entries': entry['entries']} for entry in overrides_record['files']],
                'entries': overrides_record['entries'],
                'matchedCount': overrides_record['matched'],
                # 逐条记"哪条地标数据落到了哪栋楼、怎么匹配上的"（exact/osmWayId/...），
                # 否则 contains 匹配是黑箱，人工核验无法复核。
                'matched': overrides_record.get('matches', [])[:40],
            }
            if overrides_record.get('conflicts'):
                record['overrides']['conflicts'] = overrides_record['conflicts'][:20]
        if overrides_record.get('towerGroups'):
            # 塔群配对结果必须可见：哪条 override 出了几栋、哪几栋塔在 GloBFP 里没有体块
            # （配不上的**不硬造**，只记录）。
            record['towerGroups'] = overrides_record['towerGroups'][:20]
        if overrides_record.get('facade') and palette_file:
            # 立面取色来源（imagery 产物）：换图/换调色板时字节跟着变，可追溯。
            record['facadePalette'] = {'file': palette_file, 'sha256': palette_sha,
                                       'matched': overrides_record['facade'],
                                       'entranceYaw': entrance_yaw}
        unmatched = overrides_record.get('unmatched') or []
        if unmatched:
            # "写了但没匹配到"必须是可见数据，否则人工核验会被静默丢弃。
            record['unmatchedOverrides'] = unmatched[:40]
        record['heightSources'] = identity_summary(data)['heightSources']
        data['provenance']['identity'] = record
    # D2 档 A：把“配方化立面”落到哪几栋、加了什么，逐条记进 provenance（可追溯/可复核）。
    if tower_recipe_stats and tower_recipe_stats.get('applied'):
        data['provenance']['towerRecipe'] = {
            'file': tower_recipe_stats.get('path'),
            'applied': tower_recipe_stats.get('applied'),
            'skipped': tower_recipe_stats.get('skipped', []),
        }
    # 出界远景层（render-only，不碰撞）：只从 overrides.location 投影，不手填坐标。
    if use_ident:
        skyline, skyline_provenance = skyline_payload(config, scene, overrides_path,
                                                      override_scenes)
        if skyline:
            data['skylineLandmarks'] = skyline
            data['provenance']['skyline'] = skyline_provenance
    if boundary_file:
        # 行政边界是裁剪合同的一部分：文件、sha256、OSM relation 与许可都写进数据，        # 换边界就会同时改字节与署名，测试也能发现"数据没换但边界换了"。
        boundary_path = source / boundary_file
        relation = next((feature for feature in admin['features']
                         if feature.get('id', '').startswith('relation/')), None)
        data['provenance']['boundary'] = {
            'file': boundary_file,
            'sha256': _sha256_lf(boundary_path),
            'osmRelation': relation['id'] if relation else None,
            'licence': (relation or {}).get('properties', {}).get('licence'),
            'usedFor': 'buildings and roads clipped to the district inside the bounding box',
        }
        data['provenance']['boundaryEvidence'] = config['provenance']['boundaryEvidence']
    if 'landmarkEvidence' in config['provenance']:
        data['provenance']['landmarkEvidence'] = config['provenance']['landmarkEvidence']
    # 普通场景也能挂跨海大桥（`nanshan-wide` 的口岸互通段）。
    # 与 szbay 共用同一套 `seaBridge` 契约：轴线来自 OSM 同名 way，不手填坐标。
    if config.get('seaBridge'):
        data['seaBridge'] = bridge_axis_payload(config['seaBridge'], source, to_local)
    if 'named' in sources:
        data['provenance']['osmNamedBuildingReference'] = (
            f"{len(sources['named'].get('elements', []))} named OSM buildings retained as reference; "
            'massing comes from 3D-GloBFP only.')
    if 'landmarks' in sources and not config.get('landmark'):
        reference = (f"{len(sources['landmarks'].get('elements', []))} OSM landmark outlines retained as reference "
                     f"({', '.join(spec['id'] for spec in landmarks)} added as ctbuh massing).")
        if extra_specs:
            reference += (f" {len(extra_specs)} OSM building outlines added as ordinary estimate massing "
                          f"({', '.join(spec['id'] for spec in extra_specs)}, OSM height tags).")
        data['provenance']['osmLandmarkReference'] = reference
    data['cleaning'] = {
        'minimumAreaM2': 4,
        'simplifyToleranceM': 0.25,
        'discardedSmallOrDuplicateParts': rejected,
        'globfpFeaturesClippedByLandmark': cut,
        'spawnClearanceM': round(clearance, 2),
    }
    if extra_specs:
        # 只在配置了补充建筑的场景追加：福田的 cleaning 字段顺序/内容不能变（字节合同）。
        data['cleaning']['globfpFeaturesReplacedByExtraBuildings'] = extra_replaced
        data['cleaning']['globfpFeaturesClippedByExtraBuildings'] = extra_trimmed
        if config.get('extraBuildingSkipInvalid'):
            # 两段计数合并：`skipped_invalid` 是"取整后失效"，
            # `skipped_invalid_extras` 是"源轮廓本身就无效"（landmark_geometry 抛错）。
            # 分开数没有意义——对读报告的人来说都是"这批 OSM 楼里丢了几个"。
            data['cleaning']['skippedInvalidExtras'] = skipped_invalid + skipped_invalid_extras
    if config.get('boundary'):
        data['cleaning']['globfpFeaturesOutsideBoundary'] = outside_boundary
    if repaired_invalid:
        # 只在真的修过才写这个字段：没修过的场景（福田/南山等既有产物）
        # `cleaning` 的键与顺序一个字节都不变（字节合同）。
        data['cleaning']['globfpFeaturesRepairedInvalid'] = repaired_invalid
    if clamp_log:
        # 高度裁剪必须可追溯：原始 GloBFP 值不改文件，但这里逐条记下"哪栋、从多少压到多少"。
        data['provenance']['heightClamps'] = [{
            'id': clamp['id'],
            'reason': clamp['reason'],
            'maxHeight': clamp['maxHeight'],
            'affected': clamp_log,
        } for clamp in config['heightClamps'] if clamp_log]
    if interiors:
        # v3.2：可进入的大堂（口袋房间）。房间坐标是**房间局部**，portal 是世界米制。
        data['interiors'] = interiors
        data['provenance']['interiors'] = interiors_provenance
    if not config.get('tileOnly'):
        # v3.3 导航清单：单 JSON 场景写顶层；tileOnly 场景只写进 index（见 split_tiles）。
        # 一栋具名建筑都没有的场景（宝安试点）不写这个键，避免凭空多一个空数组。
        nav_landmarks = nav_landmark_payload(buildings)
        if nav_landmarks:
            data['navLandmarks'] = nav_landmarks
    return data


def build(source=DEFAULT_SOURCE):
    """历史入口（福田）；test_futian.py 仍按这个名字 import。"""
    return build_scene('futian', source)


def payload_bytes(data):
    """与 `main()` 写盘一致的序列化（紧凑分隔符、不转义中文、不写 NaN）。

    `test_city.py` 用同一函数算"`--no-ident` 是否逐字节等于改造前"，避免测试自带一份
    序列化口径（两份口径必然漂移，而且漂移时字节合同会给出假绿）。
    """
    return json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


# ── T-122：公交站 sidecar（Overpass 节点 → 场景本地坐标） ──────────────────
# 只做"经纬度 → 本地 x,z + 范围过滤"，不重建场景、不改 SCENES；供
# `--bus-stops` 一次性导出 `world/assets/city/metro/bus-stops-<scene>.json`。
# 坐标口径与建筑/道路**同一套** `frame(origin)`（不要另写投影）。

def bus_stops_payload(overpass_path, scene='futian', scene_data_path=None):
    """把 Overpass `highway=bus_stop` / `public_transport=platform` 节点换算成场景本地坐标。

    过滤口径：只保留落在场景 `bounds`（futian.json 的 [minX,minZ,maxX,maxZ]）内的站点；
    范围外的（抓取 bbox 通常比场景大得多）不写进 sidecar，但会在 `fetched` 里计数。
    字段：`id`(node/<osm id>) / `name` / `x` / `z`（+ 标签存在时的 `shelter` / `local_ref`）。
    """
    overpass_path = Path(overpass_path)
    overpass = json.loads(overpass_path.read_text(encoding='utf-8'))
    config = SCENES[scene]
    data_path = Path(scene_data_path) if scene_data_path else WORLD / 'assets/city' / config['output']
    if data_path.exists():
        scene_data = json.loads(data_path.read_text(encoding='utf-8'))
        origin = tuple(scene_data.get('origin') or config['origin'])
        bounds = list(scene_data['bounds'])
    else:
        # 场景 JSON 还没生成时退回配置里的 bbox（futian 的 bounds 正好是 frame(BBOX) 四角）。
        origin = tuple(config['origin'])
        bbox = config['bbox']
        frame_fn = frame(origin)
        minx, minz = frame_fn(bbox[0], bbox[3])
        maxx, maxz = frame_fn(bbox[2], bbox[1])
        bounds = [round(minx, 2), round(minz, 2), round(maxx, 2), round(maxz, 2)]
    minx, minz, maxx, maxz = bounds
    to_local = frame(origin)

    nodes = [element for element in overpass.get('elements') or []
             if element.get('type') == 'node'
             and (element.get('tags', {}).get('highway') == 'bus_stop'
                  or element.get('tags', {}).get('public_transport') == 'platform')]
    stops = []
    for element in nodes:
        tags = element.get('tags') or {}
        lon, lat = element.get('lon'), element.get('lat')
        if not isinstance(lon, (int, float)) or not isinstance(lat, (int, float)):
            continue
        x, z = to_local(lon, lat)
        if not (minx <= x <= maxx and minz <= z <= maxz):
            continue
        stop = {
            'id': f"node/{element['id']}",
            'name': tags.get('name:zh') or tags.get('name') or tags.get('name:en') or f"公交站 {element['id']}",
            'x': round(x, 2),
            'z': round(z, 2),
        }
        if tags.get('shelter') in ('yes', 'no'):
            stop['shelter'] = tags['shelter'] == 'yes'
        if tags.get('local_ref'):
            stop['local_ref'] = str(tags['local_ref'])
        stops.append(stop)
    stops.sort(key=lambda stop: int(stop['id'].split('/', 1)[1]))
    return {
        'version': 1,
        'scene': scene,
        'origin': list(origin),
        'bounds': bounds,
        'source': ('OpenStreetMap Overpass API · highway=bus_stop & public_transport=platform；'
                   '© OpenStreetMap contributors · ODbL 1.0'),
        'osmTimestamp': (overpass.get('osm3s') or {}).get('timestamp_osm_base'),
        'fetched': len(nodes),
        'count': len(stops),
        'stops': stops,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description='生成城市街区运行数据（GloBFP 建筑 + OSM 路网）')
    parser.add_argument('--scene', choices=SCENE_NAMES, default='futian',
                        help='futian=福田样板街；nanshan=南山 5×5 样区；'
                             'nanshan-wide=南山 8×8 全区（按行政边界裁，只作切分输入）')
    parser.add_argument('--source', type=Path, default=DEFAULT_SOURCE,
                        help='裁片输入目录（默认 world/tools/build-city/source）')
    parser.add_argument('--output', type=Path,
                        help='输出文件（默认 world/assets/city/<scene>.json）')
    parser.add_argument('--no-ident', action='store_true',
                        help='不读 ident / overrides（复现改造前的输出，字节对比用）')
    parser.add_argument('--ident-dir', type=Path,
                        help=f'建筑识别输出目录（默认 {IDENT_DIR.relative_to(WORLD)}）')
    parser.add_argument('--overrides', type=Path,
                        help=f'人工核验覆盖（默认 {OVERRIDES_DIR.relative_to(WORLD)} 整个目录；'
                             '指到单个文件时只读那一个）')
    parser.add_argument('--no-tiles', action='store_true',
                        help='即使 tilesByDefault 也不重建 <scene>/ 瓦片（只写单 JSON，用于批量对比/测量，避免改仓库资产）')
    parser.add_argument('--tiles', action='store_true',
                        help='写完单 JSON 后立刻重建 <scene>/ 瓦片（tilesByDefault 场景默认开）')
    parser.add_argument('--facade-palette', type=Path,
                        help=f'参考图取色（默认 {FACADE_PALETTE_PATH.relative_to(WORLD)}，缺失则跳过）')
    parser.add_argument('--bus-stops', type=Path,
                        help='T-122：从 Overpass JSON 导出公交站 sidecar（只换算坐标，不重建场景）')
    parser.add_argument('--bus-stops-output', type=Path,
                        help='公交站输出（默认 world/assets/city/metro/bus-stops-<scene>.json）')
    args = parser.parse_args(argv)
    if args.bus_stops:
        # T-122：纯数据导出路径，提前返回，完全不碰下面的场景构建。
        payload = bus_stops_payload(args.bus_stops, args.scene)
        output = args.bus_stops_output or (WORLD / 'assets/city/metro' / f'bus-stops-{args.scene}.json')
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(payload_bytes(payload))
        try:
            shown = str(output.resolve().relative_to(WORLD.parent.resolve()))
        except ValueError:
            shown = str(output.resolve())
        print(json.dumps({
            'scene': payload['scene'], 'output': shown,
            'origin': payload['origin'], 'bounds': payload['bounds'],
            'fetched': payload['fetched'], 'count': payload['count'],
            'uniqueNames': len({stop['name'] for stop in payload['stops']}),
            'shelterYes': sum(1 for stop in payload['stops'] if stop.get('shelter') is True),
            'bytes': output.stat().st_size,
        }, ensure_ascii=False))
        return
    output = args.output or WORLD / 'assets/city' / SCENES[args.scene]['output']
    data = build_scene(args.scene, args.source, use_ident=not args.no_ident,
                       ident_dir=args.ident_dir, overrides_path=args.overrides,
                       palette_path=args.facade_palette)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(payload_bytes(data))
    # 单 JSON 与瓦片同源：切分逻辑只有 split_tiles.build_tiles 一份，避免"单 JSON 有新
    # 字段、瓦片还是旧的"（2026-11-23 就是因此红过 tile/单 JSON 逐字段一致性断言）。
    tiles = None
    if (args.tiles or SCENES[args.scene].get('tilesByDefault')) and not args.no_tiles:
        from split_tiles import build_tiles
        tiles = build_tiles(data, args.scene, WORLD / 'assets/city' / args.scene)
    try:
        shown = str(output.resolve().relative_to(WORLD.parent.resolve()))
    except ValueError:  # --output 指向仓库外（例如 tmp 或另一个 clone）时就给绝对路径
        shown = str(output.resolve())
    evidence = {'scene': args.scene, 'output': shown,
                'buildings': len(data['buildings']), 'roads': len(data['roads']),
                'landmarks': [entry['id'] for entry in data.get('landmarks', [])],
                'extraBuildings': [spec['id'] for spec in SCENES[args.scene].get('extraBuildings') or []],
                'extraBuildingsFromOsm': sum(1 for building in data['buildings'] if building['id'].startswith('way/'))
                if SCENES[args.scene].get('extraBuildingsFromOsm') else 0,
                'waterRings': len(data['water']['rings']) if data.get('water') else 0,
                **({'greens': len(data['greens'])} if 'greens' in data else {}),
                **({'elevated': len(data['elevated'])} if 'elevated' in data else {}),
                'boundary': data['provenance'].get('boundary'),
                'tileOnly': bool(SCENES[args.scene].get('tileOnly')),
                'placements': len(data['street']['placements']),
                'spawn': data['spawn'],
                'bytes': output.stat().st_size,
                'identity': identity_summary(data)}
    if ROAD_CLEARANCE_STATS.get(args.scene) is not None:
        # T-030 只改 buildings[]；统计只印到 stdout，不写进 CityData（其余字段字节合同不变）。
        evidence['roadClearance'] = ROAD_CLEARANCE_STATS[args.scene]
    # 桥场景没有建筑管线，也就没有 `cleaning`（那是 GloBFP 裁切的统计）。
    if 'cleaning' in data:
        evidence['cleaning'] = data['cleaning']
    if 'seaBridge' in data:
        bridge = data['seaBridge']
        evidence['seaBridge'] = {'id': bridge['id'], 'length': bridge['length'],
                                 'axisPoints': len(bridge['axis']), 'deckWidth': bridge['deckWidth'],
                                 'deckHeight': bridge['deckHeight'],
                                 'ways': len(bridge.get('ways') or [])}
    if tiles:
        evidence['tiles'] = tiles
    print(json.dumps(evidence, ensure_ascii=False))


if __name__ == '__main__':
    main()
