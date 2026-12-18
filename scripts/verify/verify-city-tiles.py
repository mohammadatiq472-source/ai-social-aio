#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
verify-city-tiles.py — 城市瓦片静态审计（按**运行时真实口径**）。

背景：2026-12-09 `?scene=zhongshan` 整页「3D 世界启动失败：出生瓦片加载失败
（zhongshan/7_8）」。当时静态验收只读 index.json（等价于 parseCityIndex），
从不按 parseCityTile 的口径打开 tiles/*.json —— 而真正的闸在每片：
parseCityTile 会把索引的全局数据（water/street/landmark/elevated）拼进每片的
CityData 再过 parseCityData(data, indexCoordLimit(index))（tiles.ts:371-392,485），
所以内陆水面环越界会让**每一片**都抛错、出生 3×3 预取先炸。

运行时口径（全部抄自代码，行号为 2026-12-09 工作区版本）：

1. 坐标上限 coordLimit = max(5000, ceil(max|index.bounds|) + 4000)
   [tiles.ts:248-253 indexCoordLimit]。索引/瓦片 bounds 自身只卡 ±1e6
   [tiles.ts:192 vector 默认 limit; 260; 344]。coordLimit 卡的是**每片**
   parseCityData 里的这些字段的 |x|,|z|：
   buildings.rings[data.ts:878] / roads.points[885] / street.paving[891] /
   street.placements[897] / street.canopy[901] / street.signs[910] /
   landmark.shell.center[523] / landmark.ends.rings[566] / landmark.roofWave.center[573] /
   water.rings[974] / elevated.points[827]。
   例外：绿地 rings 固定 5000，不随索引放大 [data.ts:801]；
         索引级 landmark rings / water ring 点 / street placement 点 / seaBridge axis
         只卡 ±1e6 [tiles.ts:227,295,314,323] —— 索引能过、每片会炸，这正是本脚本存在的理由。
2. 水面 water.rings：1..400 环 [data.ts:972]，每环 3..5000 点 [data.ts:974]，
   点坐标 |x|,|z| ≤ coordLimit [data.ts:974]，level ∈ [-5,5] [data.ts:977]。
3. buildings/roads **允许空数组**（海面/空地瓦片）[data.ts:852-856 注释；
   tiles.ts:463 只要求是数组；空 buildings 校验时注入 1m 占位块 tiles.ts:479-481]。
   building 必需：id(str, 片内唯一)/height(0,1000]/heightSource∈{estimate,ctbuh,osm,override}/
   rings(1..100 环, 每环 3..5000 点) [data.ts:859-878]；
   road 必需：id(str)/walkway(bool)/width(0,50]/points(2..5000 点) [data.ts:883-885]。
4. yaw 的真实约束：street.placements[].yaw 必须 ===0 [data.ts:897; tiles.ts:314]。
   sign.yaw 无专项区间（只随 4 维 vector 卡 |yaw|≤coordLimit [data.ts:910]）；
   roofWave.yaw 仅要求有限数 [data.ts:582-583]；建筑/道路/绿地/水面 **无 yaw 字段**；
   massing tier.rotate |·|≤180 [data.ts:640-642]；facade.entranceYaw |·|≤π [data.ts:705-708]。
   → 「所有朝向必须 ±π」这类约束**不存在**，不要发明。
5. 瓦片文件：tile.file 必须匹配 ^(?:\\././[A-Za-z0-9_.-]+/)?tiles/[A-Za-z0-9_.-]+\\.json$
   （tiles.ts:211-213，允许合并世界索引的 ../<scene>/ 前缀），按 index.json 所在目录解析
   [tiles.ts:524 new URL(def.file, baseUrl)]；缺失 → HTTP 404 [tiles.ts:515]。
   tile.id 匹配 ^-?\\d+_-?\\d+$ 且唯一 [tiles.ts:341-342]。
   「文件名==tile.id」运行时**不卡**（只是烘焙约定 tiles/<id>.json）→ 本脚本只 info。
6. 出生链路：spawnTileIds 3×3 [tiles.ts:604-647] 必须 ≥1 片存在 [runtime.ts:3198]；
   任一出生片 fetch/解析失败 → 「出生瓦片加载失败（scene/id）」[tiles.ts:527] →
   「[world] 启动失败」[main.ts:3256]。index.scene ≠ 目录名 → 直接抛 [runtime.ts:3193]。
   非出生片失败 → 流式加载连续 3 次失败后停用 [tiles.ts:886]，该区域缺楼，不阻塞启动。
7. 无此约束（运行时确实不校验，本脚本也不发明）：facilities 透传 [tiles.ts:468-470]；
   index.interiors / index.navLandmarks 在 parseCityIndex 里无校验、tileCityData 不透传
   [tiles.ts:255-362 无这两字段校验；371-392 无透传]；skylineLandmarks 只存在于单 JSON
   [data.ts:922-944]，CityTileIndex 没有该字段；road id 无唯一性要求 [data.ts:882-886]。

用法：
  python scripts/verify/verify-city-tiles.py [scene ...]
  缺省扫 world/assets/city/*/index.json 里所有含 tiles 的场景。
输出：每场景一行 `scene tiles=N fail=K worst=...`；有 FAIL 时逐条明细；
最后一行固定 JSON {"scenes": N, "failed": M}；有 FAIL 时 exit 1。
全程只读。
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

# ─────────────────────────── 常量（来源见行内注释） ───────────────────────────

COORD_LIMIT_BASE = 5000          # tiles.ts:252 max(5000, ...)
COORD_LIMIT_MARGIN = 4000        # tiles.ts:249-252 注释：水面/远景可铺到 bounds 外 4km
IDX_VECTOR_LIMIT = 1e6           # tiles.ts:192-194 vector() 默认 limit（索引级 bounds/file 等）
ORIGIN_LIMIT = 180               # tiles.ts:268 / data.ts:843 vector(origin, 2, 180)
SPAWN_Y_MIN, SPAWN_Y_MAX = 0, 9000   # tiles.ts:269-272（瓦片路径；data.ts:846 的 [0,5] 被
                                 # tiles.ts:380 tileCityData 强制 y=0，索引级这条才是真闸）
TILE_SIZE_MAX = 5000             # tiles.ts:259 tileSize (0,5000]
SCENE_LEN_MAX = 40               # tiles.ts:258
NAME_LEN_MAX = 80                # tiles.ts:275
NOTE_LEN_MAX = 200               # tiles.ts:276 / data.ts:1007
LANDMARKS_INDEX_MAX = 200        # tiles.ts:287
LANDMARKS_PER_TILE_MAX = 20      # data.ts:917（tileCityData 透传后每片仍卡 20）
WATER_RINGS_MAX = 400            # data.ts:972 / tiles.ts:293
WATER_RING_POINTS_MAX = 5000     # data.ts:974（索引级无上限上限卡点数，tiles.ts:295 只卡 ≥3）
WATER_LEVEL_MIN, WATER_LEVEL_MAX = -5, 5   # data.ts:977 / tiles.ts:297
BUILDINGS_MAX = 20000            # data.ts:856
ROADS_MAX = 10000                # data.ts:881
GREENS_MAX = 2000                # data.ts:791
GREEN_COORD_LIMIT_FIXED = 5000   # data.ts:801 —— 固定 5000，不随 coordLimit 放大
RING_POINTS_MAX = 5000           # data.ts:878/885/891/974/801 各环点数上限
BUILDING_RINGS_MAX = 100         # data.ts:876
GREEN_RINGS_MAX = 50             # data.ts:799
BUILDING_HEIGHT_MAX = 1000       # data.ts:870
BUILDING_LEVELS_MAX = 200        # data.ts:868-869
ROAD_WIDTH_MAX = 50              # data.ts:884
HEIGHT_SOURCES = ('estimate', 'ctbuh', 'osm', 'override', 'official')   # data.ts:874-875
BUILDING_KINDS = ('office', 'residential', 'hotel', 'mall', 'civic',
                  'education', 'medical', 'industrial', 'transport', 'other')  # data.ts:8-11
GREEN_KINDS = ('grass', 'forest', 'flowerbed')              # data.ts:797
PLACEMENT_KINDS = ('tree', 'lamp', 'bench', 'sign')         # data.ts:897 / tiles.ts:314
PLACEMENTS_MAX = 6000            # data.ts:895 / tiles.ts:311
PAVING_MAX = 100                 # data.ts:888 / tiles.ts:302
PAVING_HEIGHT_MAX = 0.3          # data.ts:887 / tiles.ts:301
PLACEMENT_LABEL_MAX = 40         # data.ts:897 optionalText(label, 40)（索引级不查）
SIGN_TEXT_MAX = 40               # data.ts:909
SIGNS_MAX = 20                   # data.ts:907
SIGN_WIDTH_MAX = 20              # data.ts:911-912
CANOPY_HEIGHT_MAX = 50           # data.ts:904
ELEVATED_MAX = 2000              # data.ts:812
ELEVATED_DECK_Y_MIN, ELEVATED_DECK_Y_MAX = -30, 60      # data.ts:821-822
ELEVATED_WIDTH_MIN, ELEVATED_WIDTH_MAX = 2, 80          # data.ts:823-824
ELEVATED_POINTS_MAX = 400        # data.ts:826
TILES_MAX = 20000                # tiles.ts:336
TERRAIN_STEPS_MIN, TERRAIN_STEPS_MAX = 2, 512   # tiles.ts:437-438
TERRAIN_GRID_M_MAX = 5000        # tiles.ts:440-442
TERRAIN_H_MIN, TERRAIN_H_MAX = -500, 9000       # tiles.ts:451-456
SHELL_HEIGHT_MAX = 200           # data.ts:524
SHELL_RADIUS_MAX = 2000          # data.ts:528
SHELL_RIBS_MAX = 64              # data.ts:531
BRIDGE_WIDTH_MIN, BRIDGE_WIDTH_MAX = 2, 60   # data.ts:546-547
ROOF_HALF_LEN_MAX = 2000         # data.ts:575
ROOF_HALF_WIDTH_MAX = 1000       # data.ts:577
ROOF_HEIGHT_MAX = 300            # data.ts:579
MAX_TILE_FAILURES = 3            # tiles.ts:886（非出生片连续失败停用）

TILE_ID_RE = re.compile(r'^-?\d+_-?\d+$')                   # tiles.ts:341
TILE_FILE_RE = re.compile(r'^(?:\.\./[A-Za-z0-9_.-]+/)?tiles/[A-Za-z0-9_.-]+\.json$')  # tiles.ts:212

# runtime.ts:152 TILE_ONLY_SCENES（只有瓦片、没有单 JSON 回退的场景）
TILE_ONLY_SCENES = {'nanshan-wide', 'shenzhen-central', 'baoan', 'longhua', 'longgang',
                    'dongguan', 'huizhou', 'guangzhou', 'zhongshan', 'jiangmen', 'foshan',
                    'zhanjiang', 'zhuhai', 'hongkong', 'macau', 'world', 'wutongshan',
                    'luofushan', 'baiyunshan', 'qiniangshan', 'danxiashan', 'xiqueshan',
                    'fenghuangshan', 'shantou', 'shaoguan', 'zhaoqing', 'maoming',
                    'meizhou', 'shanwei', 'heyuan', 'yangjiang',
                    'qingyuan', 'chaozhou', 'jieyang', 'yunfu'}

# 后果一句话（对应运行时抛错点）
C_BOOT_INDEX = 'parseCityIndex 抛错→loadCity中断(runtime.ts:3192)→[world]启动失败(main.ts:3256)'
C_SCENE_MISMATCH = 'index.scene≠目录名→loadCity直接抛(runtime.ts:3193)→启动失败'
C_SPAWN_EMPTY = '出生3×3无一片→抛「瓦片索引缺少出生点附近的瓦片」(runtime.ts:3198)→启动失败'
C_GLOBAL = '全局数据随每片进parseCityData(tiles.ts:374-389,485)→所有片抛错→出生预取失败(tiles.ts:527)→启动失败'
C_SPAWN_TILE = '出生片parseCityTile抛错→「出生瓦片加载失败」(tiles.ts:527)→启动失败'
C_LAZY_TILE = '该片流式加载抛错，连续3次失败后停用(tiles.ts:886)→该区域楼/路缺失(不阻塞启动)'
C_HTTP = 'fetch 404(tiles.ts:515)→出生片=启动失败(tiles.ts:527)；其它片=停用(tiles.ts:886)'

SEV_INDEX, SEV_GLOBAL, SEV_SPAWN, SEV_LAZY = 3, 2, 1, 0


def is_num(v) -> bool:
    # data.ts:489-493 / tiles.ts:188-190：typeof number 且 Number.isFinite（bool 不是 number）
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def is_int(v) -> bool:
    # JS Number.isInteger：1.0 也算整数
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return True
    return isinstance(v, float) and math.isfinite(v) and v.is_integer()


def vec(value, size: int, limit: float) -> bool:
    # tiles.ts:192-194 / data.ts:489-493：数组、长度、每个元素有限且 |v| ≤ limit
    return (isinstance(value, list) and len(value) == size
            and all(is_num(x) and abs(x) <= limit for x in value))


def pts_ok(ring, limit: float) -> bool:
    """热路径：每点 [x, z]，数字且 |v| ≤ limit（NaN/Inf 拒绝）。

    与逐点 vec(p, 2, limit)（tiles.ts:192-194 / data.ts:489-493）语义逐条等价，
    但不做任何函数调用——全量瓦片有几百万个坐标点，函数调用是主要开销。
    json.loads 只会产生 int/float/str/bool/None/list/dict，且 bool 的 type 是 bool
    不是 int，所以 `type(x) is float or type(x) is int` 天然排除布尔；
    `x != x` 拦 NaN，abs(inf) > limit 拦 ±Inf。
    """
    for p in ring:
        if type(p) is not list or len(p) != 2:
            return False
        x = p[0]
        z = p[1]
        tx = type(x)
        tz = type(z)
        if (tx is not float and tx is not int) or (tz is not float and tz is not int):
            return False
        if x != x or z != z or abs(x) > limit or abs(z) > limit:
            return False
    return True


def opt_text(value, limit: int) -> bool:
    # data.ts:495-497：undefined 或 非空字符串且长度 ≤ limit
    return value is None or (isinstance(value, str) and 0 < len(value) <= limit)


def js_round(x: float) -> float:
    # JS Math.round（.5 向 +∞），Python round 是银行家舍入，不能直接用
    return math.floor(x + 0.5)


def fmt(v) -> str:
    if isinstance(v, float):
        return f'{v:g}'
    return str(v)


class Audit:
    """收集一个场景的 FAIL；sev 决定 worst 的严重度排序。"""

    def __init__(self, scene: str):
        self.scene = scene
        self.fails: list[dict] = []
        self.infos: list[str] = []

    def fail(self, sev: int, tile: str, field: str, measured: str, limit: str,
             cite: str, consequence: str) -> None:
        self.fails.append({'sev': sev, 'tile': tile, 'field': field, 'measured': measured,
                           'limit': limit, 'cite': cite, 'consequence': consequence})

    def info(self, msg: str) -> None:
        self.infos.append(msg)

    def worst(self) -> str:
        if not self.fails:
            return '-'
        best = max(self.fails, key=lambda f: f['sev'])
        head = 'boot:' if best['sev'] >= SEV_SPAWN else 'lazy:'
        return f"{head}{best['field']} {best['measured']} (>{best['limit']})" \
            if best['limit'] and best['measured'] else f"{head}{best['field']} {best['measured']}"


# ─────────────────────────── 索引级校验（parseCityIndex, tiles.ts:255-362） ───────────────────────────

def audit_landmark(a: Audit, lm, field: str, max_coord: float) -> None:
    # data.ts:514-596 validateCityLandmark（tiles.ts:215-230 以 coordLimit 调用）
    if not isinstance(lm, dict):
        a.fail(SEV_INDEX, 'index.json', field, '非对象', '对象', 'data.ts:515', C_BOOT_INDEX)
        return
    lm_id, name, height = lm.get('id'), lm.get('name'), lm.get('height')
    if not (isinstance(lm_id, str) and len(lm_id) <= 120 and isinstance(name, str)
            and len(name) <= 80 and is_num(height) and 0 < height <= 1000):
        a.fail(SEV_INDEX, 'index.json', f'{field}(id/name/height)',
               f'id={lm_id!r} name={name!r} height={fmt(height) if is_num(height) else type(height).__name__}',
               'id≤120,name≤80,0<height≤1000', 'data.ts:515-517', C_BOOT_INDEX)
    kind = lm.get('kind')
    if kind is not None and kind not in ('taper', 'shell', 'towers', 'roofWave'):
        a.fail(SEV_INDEX, 'index.json', f'{field}.kind', str(kind),
               'taper|shell|towers|roofWave', 'data.ts:518-519', C_BOOT_INDEX)
    if kind == 'shell':
        shell = lm.get('shell')
        radii = shell.get('radii') if isinstance(shell, dict) else None
        if not (isinstance(shell, dict) and vec(shell.get('center'), 2, max_coord)
                and vec(radii, 2, 5000) and is_num(shell.get('height'))
                and 0 < shell['height'] <= SHELL_HEIGHT_MAX):
            a.fail(SEV_INDEX, 'index.json', f'{field}.shell', 'center/radii/height 不合法',
                   f'center≤{fmt(max_coord)},radii≤5000,0<h≤200', 'data.ts:523-524', C_BOOT_INDEX)
        if isinstance(radii, list) and len(radii) == 2 and all(is_num(x) for x in radii):
            rx, rz = radii
            if not (rx > 1 and rz > 1 and rx <= SHELL_RADIUS_MAX and rz <= SHELL_RADIUS_MAX):
                a.fail(SEV_INDEX, 'index.json', f'{field}.shell.radii',
                       f'{fmt(rx)},{fmt(rz)}', '1<rx,rz≤2000', 'data.ts:528', C_BOOT_INDEX)
        ribs = shell.get('ribs') if isinstance(shell, dict) else None
        if ribs is not None and not (is_int(ribs) and 4 <= ribs <= SHELL_RIBS_MAX):
            a.fail(SEV_INDEX, 'index.json', f'{field}.shell.ribs', fmt(ribs),
                   '4..64 整数', 'data.ts:530-531', C_BOOT_INDEX)
    if kind == 'towers':
        bridges = lm.get('bridges')
        if not (isinstance(bridges, list) and 1 <= len(bridges) <= 4):
            a.fail(SEV_INDEX, 'index.json', f'{field}.bridges', fmt(len(bridges) if isinstance(bridges, list) else type(bridges).__name__),
                   '1..4', 'data.ts:535', C_BOOT_INDEX)
        else:
            for i, br in enumerate(bridges):
                if not (isinstance(br, dict) and isinstance(br.get('name'), str)
                        and 0 < len(br['name']) <= 40 and isinstance(br.get('from'), str)
                        and 0 < len(br['from']) <= 120 and isinstance(br.get('to'), str)
                        and 0 < len(br['to']) <= 120 and br['from'] != br['to']):
                    a.fail(SEV_INDEX, 'index.json', f'{field}.bridges[{i}]', 'name/from/to 不合法',
                           'name≤40,from≠to,≤120', 'data.ts:537-542', C_BOOT_INDEX)
                floors = br.get('floors') if isinstance(br, dict) else None
                if not (isinstance(floors, list) and len(floors) == 2
                        and all(is_int(x) and 1 <= x <= 200 for x in floors) and floors[0] <= floors[1]):
                    a.fail(SEV_INDEX, 'index.json', f'{field}.bridges[{i}].floors', str(floors),
                           '2 个整数 1..200 且升序', 'data.ts:543-545', C_BOOT_INDEX)
                w = br.get('width') if isinstance(br, dict) else None
                if not (is_num(w) and BRIDGE_WIDTH_MIN <= w <= BRIDGE_WIDTH_MAX):
                    a.fail(SEV_INDEX, 'index.json', f'{field}.bridges[{i}].width', fmt(w) if is_num(w) else '?',
                           '2..60', 'data.ts:546-547', C_BOOT_INDEX)
        ends = lm.get('ends')
        if ends is not None:
            if not (isinstance(ends, list) and 2 <= len(ends) <= 8):
                a.fail(SEV_INDEX, 'index.json', f'{field}.ends', fmt(len(ends) if isinstance(ends, list) else '?'),
                       '2..8', 'data.ts:552', C_BOOT_INDEX)
            else:
                for i, end in enumerate(ends):
                    if not (isinstance(end, dict) and isinstance(end.get('id'), str)
                            and 0 < len(end['id']) <= 120):
                        a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].id', '?', '1..120',
                               'data.ts:554-555', C_BOOT_INDEX)
                        continue
                    if end.get('name') is not None and not (isinstance(end['name'], str) and len(end['name']) <= 80):
                        a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].name', '?', '≤80', 'data.ts:556-557', C_BOOT_INDEX)
                    eh = end.get('height')
                    if not (is_num(eh) and 0 < eh <= 1000):
                        a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].height', fmt(eh) if is_num(eh) else '?',
                               '0..1000', 'data.ts:558-559', C_BOOT_INDEX)
                    lv = end.get('levels')
                    if lv is not None and not (is_int(lv) and 1 <= lv <= 200):
                        a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].levels', fmt(lv),
                               '1..200 整数', 'data.ts:560-562', C_BOOT_INDEX)
                    er = end.get('rings')
                    if not (isinstance(er, list) and 1 <= len(er) <= 100):
                        a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].rings', '?', '1..100 环',
                               'data.ts:563', C_BOOT_INDEX)
                    else:
                        for j, ring in enumerate(er):
                            if not (isinstance(ring, list) and 3 <= len(ring) <= 5000
                                    and all(vec(p, 2, max_coord) for p in ring)):
                                a.fail(SEV_INDEX, 'index.json', f'{field}.ends[{i}].rings[{j}]',
                                       f'{len(ring) if isinstance(ring, list) else "?"}点',
                                       f'3..5000点, |x|,|z|≤{fmt(max_coord)}', 'data.ts:565-566', C_BOOT_INDEX)
    if kind == 'roofWave':
        roof = lm.get('roofWave')
        if not (isinstance(roof, dict) and vec(roof.get('center'), 2, max_coord)):
            a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.center', '?',
                   f'|x|,|z|≤{fmt(max_coord)}', 'data.ts:573', C_BOOT_INDEX)
        elif isinstance(roof, dict):
            hl, hw, rh, eh = roof.get('halfLength'), roof.get('halfWidth'), roof.get('height'), roof.get('eaveHeight')
            if not (is_num(hl) and 10 < hl <= ROOF_HALF_LEN_MAX):
                a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.halfLength', fmt(hl) if is_num(hl) else '?',
                       '10..2000', 'data.ts:574-575', C_BOOT_INDEX)
            if not (is_num(hw) and 5 < hw <= ROOF_HALF_WIDTH_MAX):
                a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.halfWidth', fmt(hw) if is_num(hw) else '?',
                       '5..1000', 'data.ts:576-577', C_BOOT_INDEX)
            if not (is_num(rh) and 1 < rh <= ROOF_HEIGHT_MAX):
                a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.height', fmt(rh) if is_num(rh) else '?',
                       '1..300', 'data.ts:578-579', C_BOOT_INDEX)
            if not (is_num(eh) and 0 <= eh < rh):
                a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.eaveHeight', fmt(eh) if is_num(eh) else '?',
                       '0≤e<height', 'data.ts:580-581', C_BOOT_INDEX)
            # data.ts:582-583：roofWave.yaw 只要求有限数——「无 ±π 区间此约束」
            if roof.get('yaw') is not None and not is_num(roof['yaw']):
                a.fail(SEV_INDEX, 'index.json', f'{field}.roofWave.yaw', str(roof['yaw']),
                       '有限数（无区间约束）', 'data.ts:582-583', C_BOOT_INDEX)
    # profile：shell/towers/roofWave 可省；其它必填（data.ts:586-595）
    if (kind in ('shell', 'towers', 'roofWave')) and lm.get('profile') is None:
        return
    prof = lm.get('profile')
    if not (isinstance(prof, list) and 2 <= len(prof) <= 100):
        a.fail(SEV_INDEX, 'index.json', f'{field}.profile', fmt(len(prof) if isinstance(prof, list) else '?'),
               '2..100 点', 'data.ts:587', C_BOOT_INDEX)
        return
    prev = -1.0
    for i, pt in enumerate(prof):
        if not (isinstance(pt, list) and len(pt) == 2 and is_num(pt[0]) and is_num(pt[1])):
            a.fail(SEV_INDEX, 'index.json', f'{field}.profile[{i}]', str(pt), '[height, scale]',
                   'data.ts:590-591', C_BOOT_INDEX)
            return
        h, sc = pt
        if not (h > prev and h <= 1000 and 0 < sc <= 2):
            a.fail(SEV_INDEX, 'index.json', f'{field}.profile[{i}]', f'h={fmt(h)},scale={fmt(sc)}',
                   'height 严格递增≤1000, scale(0,2]', 'data.ts:593', C_BOOT_INDEX)
            return
        prev = h


def audit_index_rings(a: Audit, rings, field: str) -> None:
    # tiles.ts:223-229（索引级 landmark.rings）：1..100 环，每环 ≥3 点，点卡 ±1e6
    if not isinstance(rings, list) or len(rings) == 0 or len(rings) > 100:
        a.fail(SEV_INDEX, 'index.json', field, fmt(len(rings) if isinstance(rings, list) else '?'),
               '1..100 环', 'tiles.ts:225', C_BOOT_INDEX)
        return
    for i, ring in enumerate(rings):
        if not (isinstance(ring, list) and len(ring) >= 3 and all(vec(p, 2, IDX_VECTOR_LIMIT) for p in ring)):
            a.fail(SEV_INDEX, 'index.json', f'{field}[{i}]',
                   f'{len(ring) if isinstance(ring, list) else "?"}点', '≥3点, |x|,|z|≤1e6',
                   'tiles.ts:227', C_BOOT_INDEX)


def audit_index(a: Audit, idx, scene_key: str, coord_limit: float) -> dict | None:
    """逐条复刻 parseCityIndex（tiles.ts:255-362）+ loadCity 的两条闸（runtime.ts:3193,3198）。
    返回规范化后的 index dict；结构性失败时返回 None。"""
    if not isinstance(idx, dict):
        a.fail(SEV_INDEX, 'index.json', 'root', type(idx).__name__, '对象', 'tiles.ts:256', C_BOOT_INDEX)
        return None
    if idx.get('version') != 3:
        a.fail(SEV_INDEX, 'index.json', 'version', str(idx.get('version')), '3',
               'tiles.ts:257', C_BOOT_INDEX)
    scene = idx.get('scene')
    if not (isinstance(scene, str) and 0 < len(scene) <= SCENE_LEN_MAX):
        a.fail(SEV_INDEX, 'index.json', 'scene', repr(scene), f'1..{SCENE_LEN_MAX} 字符',
               'tiles.ts:258', C_BOOT_INDEX)
    elif scene != scene_key:
        a.fail(SEV_INDEX, 'index.json', 'scene vs 目录名', f'{scene} ≠ {scene_key}', '相等',
               'runtime.ts:3193', C_SCENE_MISMATCH)
    ts = idx.get('tileSize')
    if not (is_num(ts) and 0 < ts <= TILE_SIZE_MAX):
        a.fail(SEV_INDEX, 'index.json', 'tileSize', fmt(ts) if is_num(ts) else '?',
               f'(0,{TILE_SIZE_MAX}]', 'tiles.ts:259', C_BOOT_INDEX)
        ts = None
    bounds = idx.get('bounds')
    if not vec(bounds, 4, IDX_VECTOR_LIMIT):
        a.fail(SEV_INDEX, 'index.json', 'bounds', str(bounds), '4 个数, |v|≤1e6', 'tiles.ts:260', C_BOOT_INDEX)
        bounds = None
    elif not (bounds[0] < bounds[2] and bounds[1] < bounds[3]):
        a.fail(SEV_INDEX, 'index.json', 'bounds order', str(bounds), 'x0<x2 且 z0<z3',
               'tiles.ts:261', C_BOOT_INDEX)
        bounds = None
    if not vec(idx.get('origin'), 2, ORIGIN_LIMIT):
        a.fail(SEV_INDEX, 'index.json', 'origin', str(idx.get('origin')),
               f'2 个数, |v|≤{ORIGIN_LIMIT}', 'tiles.ts:268', C_BOOT_INDEX)
    spawn = idx.get('spawn')
    if not (vec(spawn, 3, IDX_VECTOR_LIMIT) and SPAWN_Y_MIN <= spawn[1] <= SPAWN_Y_MAX):
        a.fail(SEV_INDEX, 'index.json', 'spawn', str(spawn),
               f'3 个数, |x|,|z|≤1e6, y∈[{SPAWN_Y_MIN},{SPAWN_Y_MAX}]', 'tiles.ts:272', C_BOOT_INDEX)
        spawn = None
    elif bounds is not None and (spawn[0] <= bounds[0] or spawn[0] >= bounds[2]
                                 or spawn[2] <= bounds[1] or spawn[2] >= bounds[3]):
        a.fail(SEV_INDEX, 'index.json', 'spawn bounds', f'({fmt(spawn[0])},{fmt(spawn[2])})',
               f'严格位于 bounds({bounds}) 内', 'tiles.ts:273-274', C_BOOT_INDEX)
    name = idx.get('name')
    if not (isinstance(name, str) and 0 < len(name) <= NAME_LEN_MAX):
        a.fail(SEV_INDEX, 'index.json', 'name', repr(name), f'1..{NAME_LEN_MAX} 字符', 'tiles.ts:275', C_BOOT_INDEX)
    note = idx.get('note')
    if note is not None and not (isinstance(note, str) and len(note) <= NOTE_LEN_MAX):
        a.fail(SEV_INDEX, 'index.json', 'note', f'{len(note)}字符' if isinstance(note, str) else '?',
               f'≤{NOTE_LEN_MAX}', 'tiles.ts:276', C_BOOT_INDEX)
    attribution = idx.get('attribution')
    if not (isinstance(attribution, list) and len(attribution) > 0):
        a.fail(SEV_INDEX, 'index.json', 'attribution', '?', '非空数组', 'tiles.ts:277', C_BOOT_INDEX)
    else:
        for i, entry in enumerate(attribution):
            url_ok = False
            if isinstance(entry, dict) and isinstance(entry.get('label'), str) and isinstance(entry.get('url'), str):
                try:
                    parsed = urlparse(entry['url'])
                    url_ok = parsed.scheme == 'https' and parsed.netloc and '@' not in parsed.netloc
                except ValueError:
                    url_ok = False
            if not url_ok:
                a.fail(SEV_INDEX, 'index.json', f'attribution[{i}].url', str(entry.get('url') if isinstance(entry, dict) else entry),
                       'https URL 且无 userinfo', 'tiles.ts:278-282', C_BOOT_INDEX)
    if idx.get('landmark') is not None:
        lm = idx['landmark']
        audit_landmark(a, lm, 'landmark', coord_limit)
        # tiles.ts:223：rings 仅在存在时才校验（shell/towers 地标可以没有 rings）
        if isinstance(lm, dict) and lm.get('rings') is not None:
            audit_index_rings(a, lm['rings'], 'landmark.rings')
    if idx.get('landmarks') is not None:
        lms = idx['landmarks']
        if not (isinstance(lms, list) and 1 <= len(lms) <= LANDMARKS_INDEX_MAX):
            a.fail(SEV_INDEX, 'index.json', 'landmarks', fmt(len(lms) if isinstance(lms, list) else '?'),
                   f'1..{LANDMARKS_INDEX_MAX}', 'tiles.ts:287', C_BOOT_INDEX)
        else:
            for i, lm in enumerate(lms):
                audit_landmark(a, lm, f'landmarks[{i}]', coord_limit)
                if isinstance(lm, dict) and lm.get('rings') is not None:
                    audit_index_rings(a, lm['rings'], f'landmarks[{i}].rings')
    if idx.get('water') is not None:
        water = idx['water']
        rings = water.get('rings') if isinstance(water, dict) else None
        # 索引级（tiles.ts:293-296）：环数 1..400、每环 ≥3 点、点卡 ±1e6。
        # 注意索引级**不卡 coordLimit**——coordLimit 的闸在每片 parseCityData（data.ts:974）。
        if not (isinstance(water, dict) and isinstance(rings, list) and 1 <= len(rings) <= WATER_RINGS_MAX):
            a.fail(SEV_INDEX, 'index.json', 'water', '?', f'对象且 rings 1..{WATER_RINGS_MAX} 环',
                   'tiles.ts:293', C_BOOT_INDEX)
        else:
            for i, ring in enumerate(rings):
                if not (isinstance(ring, list) and len(ring) >= 3 and all(vec(p, 2, IDX_VECTOR_LIMIT) for p in ring)):
                    a.fail(SEV_INDEX, 'index.json', f'water.rings[{i}]',
                           f'{len(ring) if isinstance(ring, list) else "?"}点', '≥3点, |x|,|z|≤1e6',
                           'tiles.ts:295', C_BOOT_INDEX)
        level = water.get('level') if isinstance(water, dict) else None
        if level is not None and not (is_num(level) and WATER_LEVEL_MIN <= level <= WATER_LEVEL_MAX):
            a.fail(SEV_INDEX, 'index.json', 'water.level', fmt(level) if is_num(level) else '?',
                   f'[{WATER_LEVEL_MIN},{WATER_LEVEL_MAX}]', 'tiles.ts:297', C_BOOT_INDEX)
    if idx.get('street') is not None:
        street = idx['street']
        if not (isinstance(street, dict) and is_num(street.get('pavingHeight'))
                and 0 < street['pavingHeight'] <= PAVING_HEIGHT_MAX):
            a.fail(SEV_INDEX, 'index.json', 'street.pavingHeight', '?',
                   f'(0,{PAVING_HEIGHT_MAX}]', 'tiles.ts:301', C_BOOT_INDEX)
        paving = street.get('paving') if isinstance(street, dict) else None
        if not (isinstance(paving, list) and len(paving) <= PAVING_MAX):
            a.fail(SEV_INDEX, 'index.json', 'street.paving', '?', f'数组 ≤{PAVING_MAX}', 'tiles.ts:302', C_BOOT_INDEX)
        else:
            for i, poly in enumerate(paving):
                if not isinstance(poly, list) or len(poly) == 0:
                    a.fail(SEV_INDEX, 'index.json', f'street.paving[{i}]', '?', '非空多边形', 'tiles.ts:304', C_BOOT_INDEX)
                    continue
                for j, ring in enumerate(poly):
                    if not (isinstance(ring, list) and len(ring) >= 3 and all(vec(p, 2, IDX_VECTOR_LIMIT) for p in ring)):
                        a.fail(SEV_INDEX, 'index.json', f'street.paving[{i}][{j}]', '?', '≥3点, |x|,|z|≤1e6',
                               'tiles.ts:306', C_BOOT_INDEX)
        placements = street.get('placements') if isinstance(street, dict) else None
        if not (isinstance(placements, list) and len(placements) <= PLACEMENTS_MAX):
            a.fail(SEV_INDEX, 'index.json', 'street.placements', '?', f'数组 ≤{PLACEMENTS_MAX}',
                   'tiles.ts:311', C_BOOT_INDEX)
        else:
            for i, pl in enumerate(placements):
                ok = (isinstance(pl, dict) and pl.get('kind') in PLACEMENT_KINDS
                      and vec([pl.get('x'), pl.get('z'), pl.get('yaw')], 3, IDX_VECTOR_LIMIT)
                      and pl.get('yaw') == 0)
                if not ok:
                    a.fail(SEV_INDEX, 'index.json', f'street.placements[{i}]',
                           f"kind={pl.get('kind') if isinstance(pl, dict) else '?'}, yaw={fmt(pl.get('yaw')) if isinstance(pl, dict) and is_num(pl.get('yaw')) else '?'}",
                           f'kind∈{PLACEMENT_KINDS}, |x|,|z|≤1e6, yaw===0', 'tiles.ts:313-314', C_BOOT_INDEX)
    if idx.get('seaBridge') is not None:
        bridge = idx['seaBridge']
        axis = bridge.get('axis') if isinstance(bridge, dict) else None
        if not (isinstance(bridge, dict) and isinstance(bridge.get('id'), str)
                and isinstance(bridge.get('name'), str) and isinstance(axis, list)
                and len(axis) >= 2 and all(vec(p, 2, IDX_VECTOR_LIMIT) for p in axis)
                and is_num(bridge.get('deckHeight')) and is_num(bridge.get('deckWidth'))):
            a.fail(SEV_INDEX, 'index.json', 'seaBridge', '?',
                   'id/name str, axis≥2点(≤1e6), deckHeight/deckWidth 有限数',
                   'tiles.ts:321-324', C_BOOT_INDEX)
        spans = bridge.get('spans') if isinstance(bridge, dict) else None
        if spans is not None and not (isinstance(spans, list) and all(is_num(s) and 20 <= s <= 2000 for s in spans)):
            a.fail(SEV_INDEX, 'index.json', 'seaBridge.spans', str(spans), '每个 20..2000',
                   'tiles.ts:325-326', C_BOOT_INDEX)
    if idx.get('elevated') is not None:
        audit_elevated(a, idx['elevated'], 'elevated', coord_limit, SEV_INDEX, 'index.json', C_BOOT_INDEX)
    counts = idx.get('counts')
    if counts is not None:
        ok = (isinstance(counts, dict) and is_int(counts.get('buildings')) and counts['buildings'] >= 0
              and is_int(counts.get('roads')) and counts['roads'] >= 0
              and (counts.get('greens') is None or (is_int(counts['greens']) and counts['greens'] >= 0)))
        if not ok:
            a.fail(SEV_INDEX, 'index.json', 'counts', str(counts), 'buildings/roads 非负整数(greens 可选)',
                   'tiles.ts:332-335', C_BOOT_INDEX)
    tiles = idx.get('tiles')
    if not (isinstance(tiles, list) and 1 <= len(tiles) <= TILES_MAX):
        a.fail(SEV_INDEX, 'index.json', 'tiles', fmt(len(tiles) if isinstance(tiles, list) else '?'),
               f'1..{TILES_MAX} 条', 'tiles.ts:336', C_BOOT_INDEX)
        return None
    seen_ids: set[str] = set()
    name_mismatch = 0
    for i, tile in enumerate(tiles):
        tid = tile.get('id') if isinstance(tile, dict) else None
        label = f'tiles[{i}]' if not isinstance(tid, str) else f'tile {tid}'
        if not (isinstance(tile, dict) and isinstance(tid, str) and TILE_ID_RE.match(tid)):
            a.fail(SEV_INDEX, 'index.json', f'{label}.id', repr(tid), r'^-?\d+_-?\d+$',
                   'tiles.ts:341', C_BOOT_INDEX)
            continue
        if tid in seen_ids:
            a.fail(SEV_INDEX, 'index.json', f'{label} 重复', tid, '唯一', 'tiles.ts:342', C_BOOT_INDEX)
        seen_ids.add(tid)
        tb = tile.get('bounds')
        if not vec(tb, 4, IDX_VECTOR_LIMIT):
            a.fail(SEV_INDEX, 'index.json', f'{label}.bounds', str(tb), '4 个数, |v|≤1e6',
                   'tiles.ts:344', C_BOOT_INDEX)
        elif not (tb[0] < tb[2] and tb[1] < tb[3]):
            a.fail(SEV_INDEX, 'index.json', f'{label}.bounds order', str(tb), 'x0<x2 且 z0<z3',
                   'tiles.ts:345', C_BOOT_INDEX)
        f = tile.get('file')
        if not (isinstance(f, str) and '\\' not in f and TILE_FILE_RE.match(f)):
            a.fail(SEV_INDEX, 'index.json', f'{label}.file', repr(f),
                   r'tiles/<name>.json（可选前缀 ../<scene>/）', 'tiles.ts:211-213', C_BOOT_INDEX)
        else:
            if Path(f).stem != tid:
                # 运行时不校验「文件名==id」（只用 tile.id 查表 + def.file 取文件），
                # 这是烘焙约定；不一致只做 info，不算 FAIL（合并世界逐条太多，聚合输出）。
                name_mismatch += 1
        off = tile.get('offset')
        if off is not None and not (vec(off, 2, IDX_VECTOR_LIMIT) and all(is_int(x) for x in off)):
            a.fail(SEV_INDEX, 'index.json', f'{label}.offset', str(off), '2 个整数, |v|≤1e6',
                   'tiles.ts:349-353', C_BOOT_INDEX)
        tc = tile.get('counts')
        if tc is not None:
            ok = (isinstance(tc, dict) and is_int(tc.get('buildings')) and tc['buildings'] >= 0
                  and is_int(tc.get('roads')) and tc['roads'] >= 0
                  and (tc.get('greens') is None or (is_int(tc['greens']) and tc['greens'] >= 0)))
            if not ok:
                a.fail(SEV_INDEX, 'index.json', f'{label}.counts', str(tc),
                       'buildings/roads 非负整数(greens 可选)', 'tiles.ts:354-359', C_BOOT_INDEX)
    if name_mismatch:
        a.info(f'{name_mismatch} 处 tile file 名≠tile.id（运行时不卡，tiles.ts:341/346/524 仅烘焙约定）')
    return idx


# ─────────────────────────── 全局数据 × coordLimit（每片都会再验一遍的部分） ───────────────────────────

def audit_elevated(a: Audit, value, field: str, max_coord: float, sev: int, tile: str, cons: str) -> None:
    # data.ts:811-829 validateCityElevated（tiles.ts:330 以 coordLimit 调用）
    if not (isinstance(value, list) and len(value) <= ELEVATED_MAX):
        a.fail(sev, tile, field, fmt(len(value) if isinstance(value, list) else '?'),
               f'数组 ≤{ELEVATED_MAX}', 'data.ts:812', cons)
        return
    ids: set[str] = set()
    for i, item in enumerate(value):
        if not (isinstance(item, dict) and isinstance(item.get('id'), str)
                and 0 < len(item['id']) <= 120):
            a.fail(sev, tile, f'{field}[{i}].id', '?', '1..120', 'data.ts:815', cons)
            continue
        if item['id'] in ids:
            a.fail(sev, tile, f'{field}[{i}] 重复', item['id'], '唯一', 'data.ts:816', cons)
        ids.add(item['id'])
        if item.get('kind') not in ('bridge', 'tunnel'):
            a.fail(sev, tile, f'{field}[{item["id"]}].kind', str(item.get('kind')), 'bridge|tunnel',
                   'data.ts:818', cons)
        nm = item.get('name')
        if nm is not None and not (isinstance(nm, str) and 0 < len(nm) <= 80):
            a.fail(sev, tile, f'{field}[{item["id"]}].name', '?', '≤80', 'data.ts:819-820', cons)
        dy = item.get('deckY')
        if not (is_num(dy) and ELEVATED_DECK_Y_MIN <= dy <= ELEVATED_DECK_Y_MAX):
            a.fail(sev, tile, f'{field}[{item["id"]}].deckY', fmt(dy) if is_num(dy) else '?',
                   f'[{ELEVATED_DECK_Y_MIN},{ELEVATED_DECK_Y_MAX}]', 'data.ts:821-822', cons)
        w = item.get('width')
        if not (is_num(w) and ELEVATED_WIDTH_MIN <= w <= ELEVATED_WIDTH_MAX):
            a.fail(sev, tile, f'{field}[{item["id"]}].width', fmt(w) if is_num(w) else '?',
                   f'[{ELEVATED_WIDTH_MIN},{ELEVATED_WIDTH_MAX}]', 'data.ts:823-824', cons)
        pts = item.get('points')
        if not (isinstance(pts, list) and 2 <= len(pts) <= ELEVATED_POINTS_MAX
                and all(vec(p, 2, max_coord) for p in pts)):
            a.fail(sev, tile, f'{field}[{item["id"]}].points',
                   f'{len(pts) if isinstance(pts, list) else "?"}点',
                   f'2..{ELEVATED_POINTS_MAX}点, |x|,|z|≤{fmt(max_coord)}', 'data.ts:826-827', cons)


def max_abs_pt(rings) -> tuple[float, int, int, int, int]:
    """返回 (最大|x|或|z|, 环号, 点号, 轴号0=x1=z, 该轴值)；用于水面/铺装越界定位。"""
    worst = (0.0, 0, 0, 0, 0.0)
    count = 0
    for ri, ring in enumerate(rings or []):
        if not isinstance(ring, list):
            continue
        for pi, pt in enumerate(ring):
            if not isinstance(pt, list) or len(pt) != 2:
                continue
            count += 1
            for axis in (0, 1):
                v = pt[axis]
                if is_num(v) and abs(v) > worst[0]:
                    worst = (abs(v), ri, pi, axis, v)
    return (*worst, count)  # type: ignore[return-value]


def audit_globals_vs_coord_limit(a: Audit, idx: dict, coord_limit: float) -> None:
    """parseCityTile 把索引的全局数据拼进每片 CityData（tiles.ts:374-389）再过
    parseCityData(data, coordLimit)（tiles.ts:485）。索引级只卡 ±1e6 的字段在这里用
    coordLimit 复检——任何一条失败 = 每一片都会抛错（zhongshan/7_8 事故形态）。"""
    # 1) water：data.ts:970-979 —— 索引级没卡的 coordLimit / 环点数 ≤5000 在这里
    water = idx.get('water')
    if isinstance(water, dict):
        rings = water.get('rings')
        if isinstance(rings, list):
            mx, ri, pi, axis, val, pts = max_abs_pt(rings)
            if mx > coord_limit:
                a.fail(SEV_GLOBAL, '全部瓦片(全局 water)',
                       f'water.rings[{ri}] pts[{pi}].{"x" if axis == 0 else "z"}',
                       f'{fmt(val)}', f'|v|≤{fmt(coord_limit)}', 'data.ts:974', C_GLOBAL)
            if pts and pts < 3:
                a.fail(SEV_GLOBAL, '全部瓦片(全局 water)', 'water.rings 点数',
                       f'{pts}点', '每环 ≥3 点', 'data.ts:974', C_GLOBAL)
            for ri2, ring in enumerate(rings):
                if isinstance(ring, list) and len(ring) > WATER_RING_POINTS_MAX:
                    a.fail(SEV_GLOBAL, '全部瓦片(全局 water)', f'water.rings[{ri2}] 点数',
                           f'{len(ring)}点', f'≤{WATER_RING_POINTS_MAX}点', 'data.ts:974', C_GLOBAL)
    # 2) street：data.ts:887-914 —— 索引级只卡 ±1e6，coordLimit/label/canopy/signs 在这里
    street = idx.get('street') if isinstance(idx.get('street'), dict) else {
        'pavingHeight': 0.12, 'paving': [], 'placements': []}  # tiles.ts:374 缺省
    paving = street.get('paving')
    if isinstance(paving, list):
        for i, poly in enumerate(paving):
            if isinstance(poly, list) and len(poly) > PAVING_MAX:
                a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.paving[{i}] 多边形数',
                       f'{len(poly)}', f'≤{PAVING_MAX}', 'data.ts:890', C_GLOBAL)
            for j, ring in enumerate(poly if isinstance(poly, list) else []):
                if isinstance(ring, list):
                    if len(ring) > RING_POINTS_MAX:
                        a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.paving[{i}][{j}] 点数',
                               f'{len(ring)}点', f'≤{RING_POINTS_MAX}点', 'data.ts:891', C_GLOBAL)
                    mx, ri, pi, axis, val, _ = max_abs_pt([ring])
                    if mx > coord_limit:
                        a.fail(SEV_GLOBAL, '全部瓦片(全局 street)',
                               f'street.paving[{i}][{j}][{ri}].pts[{pi}].{"x" if axis == 0 else "z"}',
                               f'{fmt(val)}', f'|v|≤{fmt(coord_limit)}', 'data.ts:891', C_GLOBAL)
    placements = street.get('placements')
    if isinstance(placements, list):
        for i, pl in enumerate(placements):
            if not isinstance(pl, dict):
                continue
            x, z, yaw = pl.get('x'), pl.get('z'), pl.get('yaw')
            if is_num(x) and abs(x) > coord_limit or is_num(z) and abs(z) > coord_limit:
                a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.placements[{i}].x/z',
                       f'x={fmt(x)}, z={fmt(z)}', f'|v|≤{fmt(coord_limit)}', 'data.ts:897', C_GLOBAL)
            lbl = pl.get('label')
            if lbl is not None and not opt_text(lbl, PLACEMENT_LABEL_MAX):
                a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.placements[{i}].label',
                       f'{len(lbl)}字符' if isinstance(lbl, str) else '?',
                       f'≤{PLACEMENT_LABEL_MAX}', 'data.ts:897', C_GLOBAL)
    canopy = street.get('canopy')
    if canopy is not None:
        c = canopy
        if not (isinstance(c, dict) and vec([c.get('x'), c.get('z'), c.get('width'), c.get('depth'), c.get('height')],
                                            5, coord_limit) and opt_text(c.get('label'), PLACEMENT_LABEL_MAX)):
            a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', 'street.canopy', '?',
                   f'5 个数 |v|≤{fmt(coord_limit)}, label≤{PLACEMENT_LABEL_MAX}', 'data.ts:901-902', C_GLOBAL)
        elif isinstance(c, dict):
            if not (c.get('width', 0) > 0 and c.get('depth', 0) > 0
                    and is_num(c.get('height')) and 0 < c['height'] <= CANOPY_HEIGHT_MAX):
                a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', 'street.canopy 尺寸',
                       f"w={fmt(c.get('width'))},d={fmt(c.get('depth'))},h={fmt(c.get('height'))}",
                       f'>0 且 h≤{CANOPY_HEIGHT_MAX}', 'data.ts:903-904', C_GLOBAL)
    signs = street.get('signs')
    if signs is not None:
        if not (isinstance(signs, list) and len(signs) <= SIGNS_MAX):
            a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', 'street.signs', '?', f'数组 ≤{SIGNS_MAX}',
                   'data.ts:907', C_GLOBAL)
        else:
            for i, sg in enumerate(signs):
                if not (isinstance(sg, dict) and isinstance(sg.get('text'), str)
                        and 0 < len(sg['text']) <= SIGN_TEXT_MAX
                        and vec([sg.get('x'), sg.get('z'), sg.get('yaw'), sg.get('width')], 4, coord_limit)):
                    a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.signs[{i}]', '?',
                           f'text≤{SIGN_TEXT_MAX}, |x|,|z|,|yaw|,|width|≤{fmt(coord_limit)}（yaw 无专项区间）',
                           'data.ts:909-910', C_GLOBAL)
                elif isinstance(sg, dict):
                    wv = sg.get('width')
                    if not (is_num(wv) and 0 < wv <= SIGN_WIDTH_MAX):
                        a.fail(SEV_GLOBAL, '全部瓦片(全局 street)', f'street.signs[{i}].width',
                               fmt(wv) if is_num(wv) else '?', f'(0,{SIGN_WIDTH_MAX}]', 'data.ts:911-912', C_GLOBAL)
    # 3) landmarks 每片仍卡 ≤20（data.ts:917）；内容校验与索引级同一 coordLimit，不重复报
    lms = idx.get('landmarks')
    if lms is not None and isinstance(lms, list) and len(lms) > LANDMARKS_PER_TILE_MAX:
        a.fail(SEV_GLOBAL, '全部瓦片(全局 landmarks)', 'landmarks 条数', f'{len(lms)}',
               f'≤{LANDMARKS_PER_TILE_MAX}（每片 parseCityData 仍卡 20）', 'data.ts:917', C_GLOBAL)


# ─────────────────────────── 单片 payload 校验（parseCityTile, tiles.ts:463-501） ───────────────────────────

def audit_massing(fails: list, m, height: float, field: str) -> None:
    # data.ts:610-680 validateCityMassing（问题以 (field, measured, limit, cite) 追加）
    if not isinstance(m, dict):
        fails.append((field, '?', '对象', 'data.ts:611'))
        return
    src = m.get('source')
    if src is not None and not (isinstance(src, str) and 0 < len(src) <= 40):
        fails.append((f'{field}.source', '?', '1..40', 'data.ts:612-613'))
    crown_h = 0.0
    crown = m.get('crown')
    if crown is not None:
        if not (isinstance(crown, dict) and isinstance(crown.get('form'), str)
                and 0 < len(crown['form']) <= 24 and is_num(crown.get('height'))
                and 0 <= crown['height'] <= 300 and is_num(crown.get('scale'))
                and 0 < crown['scale'] <= 2):
            fails.append((f'{field}.crown', '?', 'form≤24, height[0,300], scale(0,2]', 'data.ts:619-624'))
        elif isinstance(crown, dict):
            crown_h = crown['height']
    tiers = m.get('tiers')
    if tiers is not None:
        if not (isinstance(tiers, list) and 1 <= len(tiers) <= 32):
            fails.append((f'{field}.tiers', fmt(len(tiers) if isinstance(tiers, list) else '?'),
                          '1..32', 'data.ts:629'))
        else:
            prev = 0.0
            for i, tier in enumerate(tiers):
                if not (isinstance(tier, dict) and is_num(tier.get('bottom')) and is_num(tier.get('top'))
                        and is_num(tier.get('scale')) and 0.3 <= tier['scale'] <= 2):
                    fails.append((f'{field}.tiers[{i}]', '?',
                                  'bottom/top/scale 有限数, scale[0.3,2]', 'data.ts:632-635'))
                    return
                if not tier['top'] > tier['bottom']:
                    fails.append((f'{field}.tiers[{i}] order',
                                  f'bottom={fmt(tier["bottom"])},top={fmt(tier["top"])}', 'top>bottom',
                                  'data.ts:638'))
                if abs(tier['bottom'] - prev) > 0.05:
                    fails.append((f'{field}.tiers[{i}] gap',
                                  f'bottom={fmt(tier["bottom"])}, 上段顶={fmt(prev)}', '段间 |gap|≤0.05',
                                  'data.ts:639'))
                rot = tier.get('rotate')
                if rot is not None and not (is_num(rot) and abs(rot) <= 180):
                    fails.append((f'{field}.tiers[{i}].rotate', fmt(rot),
                                  '|rotate|≤180（度）', 'data.ts:640-642'))
                prev = tier['top']
            body_top = height - crown_h
            first_bottom = tiers[0].get('bottom') if isinstance(tiers[0], dict) else None
            last_top = tiers[-1].get('top') if isinstance(tiers[-1], dict) else None
            if not (is_num(first_bottom) and abs(first_bottom) <= 0.5):
                fails.append((f'{field}.tiers 首段底', fmt(first_bottom), '|bottom|≤0.5',
                              'data.ts:648'))
            if not (is_num(last_top) and abs(last_top - body_top) <= 0.5):
                fails.append((f'{field}.tiers 覆盖高度',
                              f'末段顶={fmt(last_top)}, 塔身应为 {fmt(body_top)}',
                              f'|差|≤0.5 (height={fmt(height)}, crown={fmt(crown_h)})',
                              'data.ts:649-650'))
    spire = m.get('spire')
    if spire is not None:
        if not (isinstance(spire, dict) and is_num(spire.get('height')) and 0 <= spire['height'] <= 300
                and is_num(spire.get('radius')) and 0 < spire['radius'] <= 20):
            fails.append((f'{field}.spire', '?', 'height[0,300], radius(0,20]',
                          'data.ts:654-657'))
    twist = m.get('twist')
    if twist is not None:
        if not (isinstance(twist, dict) and is_num(twist.get('totalDeg')) and abs(twist['totalDeg']) <= 360):
            fails.append((f'{field}.twist.totalDeg', '?', '|totalDeg|≤360', 'data.ts:661-662'))
        ft = twist.get('fromTier') if isinstance(twist, dict) else None
        if ft is not None and not (is_int(ft) and 0 <= ft <= 31):
            fails.append((f'{field}.twist.fromTier', fmt(ft), '0..31 整数', 'data.ts:664-666'))
    rm = m.get('roofMast')
    if rm is not None and not isinstance(rm, bool):
        fails.append((f'{field}.roofMast', str(rm), 'boolean', 'data.ts:668'))
    fin = m.get('fin')
    if fin is not None:
        if not (isinstance(fin, dict) and is_int(fin.get('count')) and 0 <= fin['count'] <= 64
                and is_num(fin.get('depth')) and 0 <= fin['depth'] <= 20):
            fails.append((f'{field}.fin', '?', 'count 0..64, depth 0..20', 'data.ts:671-674'))
        elif isinstance(fin, dict) and fin['count'] != 0 and not fin['depth'] > 0:
            fails.append((f'{field}.fin.depth', fmt(fin['depth']), 'count>0 时 depth>0', 'data.ts:676'))
    notes = m.get('notes')
    if notes is not None and not (isinstance(notes, str) and len(notes) <= 1000):
        fails.append((f'{field}.notes', '?', '≤1000', 'data.ts:678-679'))


def audit_facade(fails: list, f, field: str) -> None:
    # data.ts:686-709 validateCityFacade
    if not isinstance(f, dict):
        fails.append((field, '?', '对象', 'data.ts:687'))
        return
    pal = f.get('palette')
    if pal is not None and not (isinstance(pal, list) and len(pal) == 3
                                and all(is_num(c) and 0 <= c <= 1 for c in pal)):
        fails.append((f'{field}.palette', str(pal), '3 个数 [0,1]', 'data.ts:689-691'))
    bay = f.get('bay')
    if bay is not None and not (is_num(bay) and 0.8 <= bay <= 12):
        fails.append((f'{field}.bay', fmt(bay), '0.8..12', 'data.ts:694-695'))
    fins = f.get('fins')
    if fins is not None and not (is_int(fins) and 0 <= fins <= 12):
        fails.append((f'{field}.fins', fmt(fins), '0..12 整数', 'data.ts:698-699'))
    gb = f.get('groundband')
    if gb is not None and not (is_num(gb) and 0 <= gb <= 12):
        fails.append((f'{field}.groundband', fmt(gb), '0..12', 'data.ts:702-703'))
    ey = f.get('entranceYaw')
    if ey is not None and not (is_num(ey) and abs(ey) <= math.pi):
        fails.append((f'{field}.entranceYaw', fmt(ey), '|yaw|≤π', 'data.ts:705-708'))


def scan_payload(payload, coord_limit: float, fails: list) -> dict:
    """单片 payload 的 parseCityTile 口径（tiles.ts:463-501 + parseCityData data.ts:840-1015 片内部分）。

    问题以 (field, measured, limit, cite) 元组追加进 fails（是否出生片/文件名等
    归属信息由调用方拼装）；返回 {'ok', 'buildings', 'roads', 'greens'}。
    注意：本函数与具体瓦片无关（tile.bounds 的检查在 apply 阶段逐片做），
    所以同一份文件在多场景/合并世界索引下只需验一次。
    """
    if not isinstance(payload, dict):
        fails.append(('root', type(payload).__name__, '对象', 'tiles.ts:463'))
        return {'ok': False, 'buildings': 0, 'roads': 0, 'greens': 0}
    buildings = payload.get('buildings')
    roads = payload.get('roads')
    if not isinstance(buildings, list) or not isinstance(roads, list):
        fails.append(('buildings/roads',
                      f"buildings={type(buildings).__name__}, roads={type(roads).__name__}",
                      '两者都必须是数组（可为空）', 'tiles.ts:463-465'))
        return {'ok': False, 'buildings': 0, 'roads': 0, 'greens': 0}
    ok = True
    greens = payload.get('greens')
    if greens is not None and not isinstance(greens, list):
        fails.append(('greens', type(greens).__name__, '数组或缺省', 'tiles.ts:466'))
        ok = False
        greens = None
    terrain = payload.get('terrain')
    if terrain is not None:
        t = terrain
        if not isinstance(t, dict):
            fails.append(('terrain', type(t).__name__, '对象', 'tiles.ts:435'))
            ok = False
        else:
            steps = t.get('steps')
            if not (is_int(steps) and TERRAIN_STEPS_MIN <= steps <= TERRAIN_STEPS_MAX):
                fails.append(('terrain.steps', fmt(steps),
                              f'{TERRAIN_STEPS_MIN}..{TERRAIN_STEPS_MAX} 整数', 'tiles.ts:437-438'))
                ok = False
                steps = None
            gm = t.get('gridM')
            if not (is_num(gm) and 0 < gm <= TERRAIN_GRID_M_MAX):
                fails.append(('terrain.gridM', fmt(gm) if is_num(gm) else '?',
                              f'(0,{TERRAIN_GRID_M_MAX}]', 'tiles.ts:440-442'))
                ok = False
            if not (is_num(t.get('originX')) and is_num(t.get('originZ'))):
                fails.append(('terrain.originX/Z', '?', '有限数', 'tiles.ts:443-445'))
                ok = False
            heights = t.get('heights')
            if steps is not None:
                if not (isinstance(heights, list) and len(heights) == steps * steps):
                    fails.append(('terrain.heights',
                                  f'{len(heights) if isinstance(heights, list) else "?"}个',
                                  f'{steps * steps} 个（steps²）', 'tiles.ts:446-448'))
                    ok = False
                else:
                    # 快速且可靠：fsum 遇 NaN/Inf 返回 NaN/Inf（任一元素非数字则 TypeError）
                    try:
                        total = math.fsum(heights)
                    except TypeError:
                        total = float('nan')
                    if not math.isfinite(total):
                        fails.append(('terrain.heights', '含 NaN/Inf/非数字',
                                      f'[{TERRAIN_H_MIN},{TERRAIN_H_MAX}] 的有限数', 'tiles.ts:451-456'))
                        ok = False
                    else:
                        mn, mx = min(heights), max(heights)
                        if mn < TERRAIN_H_MIN or mx > TERRAIN_H_MAX:
                            fails.append(('terrain.heights', f'min={fmt(mn)}, max={fmt(mx)}',
                                          f'[{TERRAIN_H_MIN},{TERRAIN_H_MAX}]', 'tiles.ts:451-456'))
                            ok = False
    # facilities：运行时透传不校验（tiles.ts:468-470）→ 无此约束，不检查。
    # buildings（data.ts:856-880）
    if len(buildings) > BUILDINGS_MAX:
        fails.append(('buildings 条数', len(buildings), f'≤{BUILDINGS_MAX}', 'data.ts:856'))
        ok = False
    ids: set[str] = set()
    bad = False
    for i, b in enumerate(buildings):
        label = f'buildings[{i}]'
        if not isinstance(b, dict):
            fails.append((label, type(b).__name__, '对象', 'data.ts:859'))
            bad = True
            continue
        bid = b.get('id')
        if not isinstance(bid, str):
            fails.append((f'{label}.id', repr(bid), '字符串', 'data.ts:859'))
            bad = True
        elif bid in ids:
            fails.append((f'{label} 重复', bid, '片内唯一', 'data.ts:860'))
            bad = True
        ids.add(bid if isinstance(bid, str) else '?')
        if b.get('name') is not None and not isinstance(b['name'], str):
            fails.append((f'{label}.name', type(b['name']).__name__, '字符串或缺省', 'data.ts:862'))
            bad = True
        if b.get('nameEn') is not None and not (isinstance(b['nameEn'], str) and 0 < len(b['nameEn']) <= 120):
            fails.append((f'{label}.nameEn', '?', '1..120', 'data.ts:864-865'))
            bad = True
        if b.get('kind') is not None and b['kind'] not in BUILDING_KINDS:
            fails.append((f'{label}.kind', str(b['kind']), '|'.join(BUILDING_KINDS), 'data.ts:866-867'))
            bad = True
        # 2026-12-09 Lead：`levels: -1` 是生成器给"OSM 没写楼层"的哨兵值。
        # data.ts 已改成"非法值当没有"（不再整片拒载），脚本必须同口径，
        # 否则报的是假 FAIL（本轮 foshan/guangzhou 4 处就是这么来的）。
        if b.get('levels') is not None and (not isinstance(b['levels'], int)
                                            or not (1 <= b['levels'] <= BUILDING_LEVELS_MAX)):
            b['levels'] = None
        h = b.get('height')
        if not (is_num(h) and 0 < h <= BUILDING_HEIGHT_MAX):
            fails.append((f'{label}.height', fmt(h) if is_num(h) else '?',
                          f'(0,{BUILDING_HEIGHT_MAX}]', 'data.ts:870'))
            bad = True
            h = None
        if b.get('massing') is not None and h is not None:
            before = len(fails)
            audit_massing(fails, b['massing'], h, f'{label}.massing')
            bad = bad or len(fails) != before
        if b.get('facade') is not None:
            before = len(fails)
            audit_facade(fails, b['facade'], f'{label}.facade')
            bad = bad or len(fails) != before
        if b.get('heightSource') not in HEIGHT_SOURCES:
            fails.append((f'{label}.heightSource', str(b.get('heightSource')),
                          '|'.join(HEIGHT_SOURCES), 'data.ts:874-875'))
            bad = True
        rings = b.get('rings')
        if not (isinstance(rings, list) and 1 <= len(rings) <= BUILDING_RINGS_MAX):
            fails.append((f'{label}.rings', fmt(len(rings) if isinstance(rings, list) else '?'),
                          f'1..{BUILDING_RINGS_MAX} 环', 'data.ts:876'))
            bad = True
        else:
            for j, ring in enumerate(rings):
                if not (type(ring) is list and 3 <= len(ring) <= RING_POINTS_MAX
                        and pts_ok(ring, coord_limit)):
                    fails.append((f'{label}.rings[{j}]',
                                  f'{len(ring) if isinstance(ring, list) else "?"}点',
                                  f'3..{RING_POINTS_MAX}点, |x|,|z|≤{fmt(coord_limit)}', 'data.ts:878'))
                    bad = True
    # roads（data.ts:881-886；road id 无唯一性要求 → 不查）
    if len(roads) > ROADS_MAX:
        fails.append(('roads 条数', len(roads), f'≤{ROADS_MAX}', 'data.ts:881'))
        ok = False
    for i, r in enumerate(roads):
        label = f'roads[{i}]'
        if not (isinstance(r, dict) and isinstance(r.get('id'), str) and isinstance(r.get('walkway'), bool)):
            fails.append((label, '?', 'id 字符串 + walkway 布尔', 'data.ts:883'))
            bad = True
            continue
        w = r.get('width')
        if not (is_num(w) and 0 < w <= ROAD_WIDTH_MAX):
            fails.append((f'{label}.width', fmt(w) if is_num(w) else '?',
                          f'(0,{ROAD_WIDTH_MAX}]', 'data.ts:884'))
            bad = True
        pts = r.get('points')
        if not (type(pts) is list and 2 <= len(pts) <= RING_POINTS_MAX
                and pts_ok(pts, coord_limit)):
            fails.append((f'{label}.points', f'{len(pts) if isinstance(pts, list) else "?"}点',
                          f'2..{RING_POINTS_MAX}点, |x|,|z|≤{fmt(coord_limit)}', 'data.ts:885'))
            bad = True
    # greens（data.ts:790-804；坐标固定 5000，不随 coordLimit 放大）
    if isinstance(greens, list):
        if len(greens) > GREENS_MAX:
            fails.append(('greens 条数', len(greens), f'≤{GREENS_MAX}', 'data.ts:791'))
            ok = False
        gids: set[str] = set()
        for i, g in enumerate(greens):
            label = f'greens[{i}]'
            if not (isinstance(g, dict) and isinstance(g.get('id'), str) and 0 < len(g['id']) <= 120):
                fails.append((f'{label}.id', '?', '1..120', 'data.ts:794'))
                bad = True
                continue
            if g['id'] in gids:
                fails.append((f'{label} 重复', g['id'], '片内唯一', 'data.ts:795'))
                bad = True
            gids.add(g['id'])
            if g.get('kind') not in GREEN_KINDS:
                fails.append((f'{label}.kind', str(g.get('kind')), '|'.join(GREEN_KINDS),
                              'data.ts:797'))
                bad = True
            gr = g.get('rings')
            if not (isinstance(gr, list) and 1 <= len(gr) <= GREEN_RINGS_MAX):
                fails.append((f'{label}.rings', fmt(len(gr) if isinstance(gr, list) else '?'),
                              f'1..{GREEN_RINGS_MAX} 环', 'data.ts:799'))
                bad = True
            else:
                for j, ring in enumerate(gr):
                    if not (type(ring) is list and 3 <= len(ring) <= RING_POINTS_MAX
                            and pts_ok(ring, GREEN_COORD_LIMIT_FIXED)):
                        fails.append((f'{label}.rings[{j}]',
                                      f'{len(ring) if isinstance(ring, list) else "?"}点',
                                      f'3..{RING_POINTS_MAX}点, |x|,|z|≤{GREEN_COORD_LIMIT_FIXED}（固定值，data.ts:801）',
                                      'data.ts:801'))
                        bad = True
    return {'ok': ok and not bad, 'buildings': len(buildings), 'roads': len(roads),
            'greens': len(greens) if isinstance(greens, list) else 0}


def _tile_job(path: str, coord_limit: float) -> dict:
    """进程池工作单元：读一个瓦片文件并按 parseCityTile 口径校验（只读）。

    错误分类对应运行时：文件缺失 → fetch 404（tiles.ts:515）；JSON 坏 →
    response.json() 抛错（tiles.ts:516）；payload 问题 → parseCityTile 抛
    「瓦片内容不合法」（tiles.ts:486-488）。
    """
    fails: list = []
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return {'error': 'missing', 'message': '缺失(404)', 'ok': False, 'fails': fails,
                'buildings': 0, 'roads': 0, 'greens': 0}
    except OSError as exc:
        return {'error': 'io', 'message': str(exc)[:120], 'ok': False, 'fails': fails,
                'buildings': 0, 'roads': 0, 'greens': 0}
    try:
        payload = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as exc:
        return {'error': 'json', 'message': str(exc)[:120], 'ok': False, 'fails': fails,
                'buildings': 0, 'roads': 0, 'greens': 0}
    res = scan_payload(payload, coord_limit, fails)
    res['fails'] = fails
    return res


# ─────────────────────────── spawnTileIds（tiles.ts:604-647 的忠实移植） ───────────────────────────

def tile_world_bounds(tile: dict) -> tuple[float, float, float, float]:
    b = tile['bounds']
    off = tile.get('offset') if isinstance(tile.get('offset'), list) else [0, 0]
    return b[0] + off[0], b[1] + off[1], b[2] + off[0], b[3] + off[1]


def center_dist(spawn: list, tile: dict) -> float:
    x0, z0, x1, z1 = tile_world_bounds(tile)
    return math.hypot((x0 + x1) / 2 - spawn[0], (z0 + z1) / 2 - spawn[2])


def spawn_tile_ids(idx: dict) -> list[str]:
    tiles = idx.get('tiles')
    if not isinstance(tiles, list):
        return []
    b, ts, sp = idx.get('bounds'), idx.get('tileSize'), idx.get('spawn')
    if not (isinstance(b, list) and len(b) == 4 and is_num(ts) and ts > 0
            and isinstance(sp, list) and len(sp) == 3):
        return []
    tiles = [t for t in tiles if isinstance(t, dict) and isinstance(t.get('id'), str)
             and isinstance(t.get('bounds'), list) and len(t['bounds']) == 4]
    present = {t['id']: t for t in tiles}
    merged = any(t.get('offset') for t in tiles)
    ids: list[str] = []
    if not merged:
        cx = math.floor((sp[0] - b[0]) / ts)   # tiles.ts:616-617
        cz = math.floor((sp[2] - b[1]) / ts)
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                tid = f'{cx + dx}_{cz + dz}'
                if tid in present:
                    ids.append(tid)
    else:
        center = next((t for t in tiles
                       if (lambda w: sp[0] >= w[0] and sp[0] <= w[2] and sp[2] >= w[1] and sp[2] <= w[3])(
                           tile_world_bounds(t))), None)     # tiles.ts:625-628
        if center is None:
            ids = [t['id'] for t in sorted(tiles, key=lambda t: center_dist(sp, t))[:9]]  # tiles.ts:631-634
        else:
            wx0, wz0, _, _ = tile_world_bounds(center)
            cx = int(js_round(wx0 / ts))       # tiles.ts:637-638（JS Math.round）
            cz = int(js_round(wz0 / ts))
            for dx in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    tid = f'{cx + dx}_{cz + dz}'
                    if tid in present:
                        ids.append(tid)
    ids.sort(key=lambda tid: center_dist(sp, present[tid]))   # tiles.ts:646
    return ids


# ─────────────────────────── 场景审计 ───────────────────────────

def coord_limit_of(idx: dict) -> float:
    # tiles.ts:248-253 indexCoordLimit
    bounds = idx.get('bounds')
    if not (isinstance(bounds, list) and len(bounds) == 4 and all(is_num(v) for v in bounds)):
        return COORD_LIMIT_BASE
    return max(COORD_LIMIT_BASE, math.ceil(max(abs(v) for v in bounds) + COORD_LIMIT_MARGIN))


class ScenePrep:
    """prepare_scene 的产物：索引级审计（含全局数据×coordLimit）+ 逐片取文件的元数据。"""

    def __init__(self, scene: str):
        self.scene = scene
        self.a = Audit(scene)
        self.coord_limit = COORD_LIMIT_BASE
        self.n_tiles = 0
        self.tile_metas: list[dict] = []   # {tid, file, path, counts, bounds, spawn}


def prepare_scene(scene: str, city_root: Path) -> ScenePrep:
    """顺序阶段：索引级校验（parseCityIndex + loadCity 两条闸 + 全局数据×coordLimit）。
    逐片 payload 校验不在这里做——收集元数据交给进程池并行跑。"""
    prep = ScenePrep(scene)
    a = prep.a
    scene_dir = city_root / scene
    index_path = scene_dir / 'index.json'
    if not index_path.is_file():
        # runtime.ts:3171,3217-3226：索引 404 → 回退单 JSON；TILE_ONLY 场景直接抛。
        has_fallback = (city_root / f'{scene}.json').is_file()
        if scene in TILE_ONLY_SCENES:
            a.fail(SEV_INDEX, 'index.json', 'index.json 缺失', '文件不存在',
                   'TILE_ONLY 场景必须有索引（无单 JSON 回退）', 'runtime.ts:3222-3224',
                   'loadCity 抛「只有瓦片索引，没有单 JSON fallback」→ 启动失败')
        elif has_fallback:
            a.info('无瓦片索引：运行时回退单 JSON（runtime.ts:3171），瓦片口径不适用')
        else:
            a.fail(SEV_INDEX, 'index.json', 'index.json 缺失', '文件不存在', 'index 或 <scene>.json 至少一个',
                   'runtime.ts:3226', '索引与单 JSON 都 404 → 抛「街区数据加载失败」→ 启动失败')
        return prep
    try:
        idx = json.loads(index_path.read_text(encoding='utf-8'))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        # 索引存在但不是合法 JSON：content-type 仍是 json → response.json() 抛错（runtime.ts:3191-3192）
        a.fail(SEV_INDEX, 'index.json', 'JSON 解析', str(exc)[:120], '合法 JSON',
               'runtime.ts:3192', C_BOOT_INDEX)
        return prep
    coord_limit = coord_limit_of(idx)
    prep.coord_limit = coord_limit
    idx = audit_index(a, idx, scene, coord_limit)
    if idx is None:
        return prep
    tiles = idx.get('tiles')
    prep.n_tiles = len(tiles) if isinstance(tiles, list) else 0
    spawn_ids = spawn_tile_ids(idx)
    if not spawn_ids:
        a.fail(SEV_INDEX, 'index.json', '出生 3×3 瓦片', '0 片', '≥1 片（spawnTileIds）',
               'runtime.ts:3198', C_SPAWN_EMPTY)
    # 全局数据 × coordLimit（每片都会再验，越界=全部片抛错=出生预取失败）
    audit_globals_vs_coord_limit(a, idx, coord_limit)
    # 水面信息行（事故主因，绿了也给数字）
    water = idx.get('water')
    if isinstance(water, dict) and isinstance(water.get('rings'), list):
        mx, _ri, _pi, _ax, _val, pts = max_abs_pt(water['rings'])
        a.info(f'water: {len(water["rings"])} 环 / {pts} 点 / 最远 |coord| = {fmt(mx)} (coordLimit={fmt(coord_limit)})')
    # 逐片元数据（文件本体交给 _tile_job 打开；tiles.ts:524 new URL(def.file, baseUrl)）
    for tile in tiles:
        tid = tile.get('id') if isinstance(tile, dict) else '?'
        f = tile.get('file') if isinstance(tile, dict) else None
        if not (isinstance(f, str) and TILE_FILE_RE.match(f) and '\\' not in f):
            continue  # file 不合法已在 audit_index 报过
        tc = tile.get('counts')
        prep.tile_metas.append({
            'tid': tid, 'file': f,
            'path': str((scene_dir / f).resolve()),   # 等价 new URL(f, indexUrl)
            'counts': tc if isinstance(tc, dict) else None,
            'bounds': tile.get('bounds'),
            'spawn': tid in spawn_ids,
        })
    return prep


_ERROR_FIELD = {'missing': '瓦片文件', 'io': '瓦片读取', 'json': 'JSON 解析'}
_ERROR_CITE = {'missing': 'tiles.ts:515', 'io': 'tiles.ts:515', 'json': 'tiles.ts:516'}


def apply_tile_results(prep: ScenePrep, results: dict, job_limit: dict) -> None:
    """把工作单元结果按瓦片顺序装回场景 Audit：出生片归属（boot/lazy）、counts 对账
    （tiles.ts:489-499）、片 bounds×coordLimit（data.ts:844），以及「本场景口径比
    任务口径（min limit）更宽时的重验」——FAIL 可能只是被更严的 limit 误伤。"""
    a = prep.a
    for tm in prep.tile_metas:
        tid, f = tm['tid'], tm['file']
        sev = SEV_SPAWN if tm['spawn'] else SEV_LAZY
        cons = C_SPAWN_TILE if tm['spawn'] else C_LAZY_TILE
        tb = tm['bounds']
        if isinstance(tb, list) and len(tb) == 4 and not all(is_num(v) and abs(v) <= prep.coord_limit for v in tb):
            a.fail(sev, f, 'tile.bounds', str(tb), f'|v|≤{fmt(prep.coord_limit)}', 'data.ts:844', cons)
        res = results[tm['path']]
        if res.get('error'):
            # 缺文件 → fetch 404（tiles.ts:515）；JSON 坏 → response.json() 抛错（tiles.ts:516）
            if res['error'] == 'missing':
                cons_e = C_SPAWN_TILE if tm['spawn'] else C_HTTP
            else:
                cons_e = cons
            a.fail(sev, f, _ERROR_FIELD.get(res['error'], '瓦片文件'), res['message'],
                   '存在且为合法 JSON', _ERROR_CITE.get(res['error'], 'tiles.ts:515'), cons_e)
            continue
        if not res['ok'] and prep.coord_limit > job_limit[tm['path']]:
            # 任务用的是全请求方里最严的口径；本场景更宽 → 真打开按本场景口径重验
            retry = _tile_job(tm['path'], prep.coord_limit)
            if retry.get('error'):
                a.fail(sev, f, _ERROR_FIELD.get(retry['error'], '瓦片文件'), retry['message'],
                       '存在且为合法 JSON', _ERROR_CITE.get(retry['error'], 'tiles.ts:515'), cons)
                res = {'ok': False, 'buildings': 0, 'roads': 0, 'greens': 0}
            else:
                res = retry
        if not res['ok']:
            for (field, measured, limit, cite) in res['fails']:
                a.fail(sev, f, field, measured, limit, cite, cons)
        tc = tm['counts']
        if tc is not None:
            if tc.get('greens') is not None and res['greens'] != tc['greens']:
                a.fail(sev, f, 'counts.greens 对账', f'payload {res["greens"]} 块',
                       f'索引期望 {tc["greens"]}', 'tiles.ts:490-492', cons)
            if res['buildings'] != tc.get('buildings') or res['roads'] != tc.get('roads'):
                a.fail(sev, f, 'counts 对账', f'{res["buildings"]} 栋/{res["roads"]} 路',
                       f"索引期望 {tc.get('buildings')} 栋/{tc.get('roads')} 路（空片也必须精确为 0/0）",
                       'tiles.ts:493-498', cons)


def run_tile_jobs(preps: list[ScenePrep]) -> tuple[dict, dict]:
    """收集全部去重后的瓦片任务（同一文件被场景与合并世界索引共同引用 → 只验一次，
    limit 取各请求方 coordLimit 的最小值；PASS 结果对更宽的口径自动成立）。
    进程池并行（瓦片有几千份、纯 Python 校验 ~30s，不并行压不进 30s）；
    进程池不可用时退回串行（结果一致，只是慢）。返回 (results, job_limit)。"""
    job_limit: dict[str, float] = {}
    for prep in preps:
        for tm in prep.tile_metas:
            p = tm['path']
            cur = job_limit.get(p)
            job_limit[p] = prep.coord_limit if cur is None else min(cur, prep.coord_limit)
    paths = list(job_limit)
    results: dict[str, dict] = {}
    workers = min(8, os.cpu_count() or 2)
    if len(paths) >= 16 and workers > 1:
        try:
            from concurrent.futures import ProcessPoolExecutor
            chunk = max(1, len(paths) // (workers * 4))
            with ProcessPoolExecutor(max_workers=workers) as ex:
                for path, res in zip(paths, ex.map(_tile_job, paths,
                                                   [job_limit[p] for p in paths],
                                                   chunksize=chunk)):
                    results[path] = res
        except Exception:
            results = {}
    if len(results) != len(paths):   # 池失败/不可用 → 串行兜底
        for p in paths:
            if p not in results:
                results[p] = _tile_job(p, job_limit[p])
    return results, job_limit


# ─────────────────────────── main ───────────────────────────

def print_brief() -> None:
    print('口径说明（约束抄自运行时代码；行号 = 2026-12-09 工作区版本；「无此约束」= 运行时确实不卡）：')
    print(' 1. coordLimit = max(5000, ceil(max|index.bounds|)+4000) [tiles.ts:248-253]；索引/片 bounds 自身只卡 ±1e6 [tiles.ts:192,260,344]')
    print('    coordLimit 卡每片 parseCityData 的 |x|,|z|：buildings.rings/roads.points/street.*/landmark.*/water.rings/elevated.points')
    print('    [data.ts:844,878,885,891,897,901,910,523,566,573,974,827]；绿地固定 5000 不随索引放大 [data.ts:801]')
    print(' 2. water.rings：1..400 环 [data.ts:972]，每环 3..5000 点 [data.ts:974]，点 |x|,|z|≤coordLimit [data.ts:974]，level∈[-5,5] [data.ts:977]')
    print('    索引级 water 只卡 ±1e6 [tiles.ts:293-296] —— 索引能过、每片 parseCityTile 会炸（zhongshan/7_8 事故形态）')
    print(' 3. buildings/roads 允许空数组（海面/空地片）[data.ts:852-856; tiles.ts:463]；building 必需 id/height(0,1000]/heightSource/rings(1..100环,3..5000点)')
    print('    [data.ts:859-878]；road 必需 id/walkway(bool)/width(0,50]/points(2..5000点) [data.ts:883-885]；road id 无唯一性要求（无此约束）')
    print(' 4. yaw：street.placements[].yaw 必须 ===0 [data.ts:897; tiles.ts:314]；sign.yaw/roofWave.yaw 无专项区间（仅有限数/随坐标上限）')
    print('    [data.ts:910,582-583]；massing.rotate |·|≤180 [data.ts:640-642]；facade.entranceYaw |·|≤π [data.ts:705-708]；建筑/道路/绿地/水面无 yaw 字段（无此约束）')
    print(' 5. tile.file 匹配 tiles/<name>.json（可 ../<scene>/ 前缀）[tiles.ts:211-213]，按 index.json 目录解析 [tiles.ts:524]；')
    print('    tile.id ^-?\\d+_-?\\d+$ 且唯一 [tiles.ts:341-342]；「文件名==id」运行时不卡（无此约束，仅 info）')
    print(' 6. 出生链路：spawn 3×3 [tiles.ts:604-647] 需 ≥1 片 [runtime.ts:3198]；任一出生片失败→「出生瓦片加载失败」[tiles.ts:527]→启动失败 [main.ts:3256]；')
    print('    非出生片失败→连续 3 次停用 [tiles.ts:886]，区域缺楼不阻塞启动；index.scene≠目录名直接抛 [runtime.ts:3193]')
    print(' 7. facilities 透传不校验 [tiles.ts:468-470]；index.interiors/navLandmarks 索引不校验、瓦片路径不透传 [tiles.ts:255-362,371-392]（无此约束）；')
    print('    skylineLandmarks 仅单 JSON 有 [data.ts:922-944]，瓦片索引无此字段（无此约束）')
    print('复算: python scripts/verify/verify-city-tiles.py [scene ...]   （缺省扫 world/assets/city/*/index.json 含 tiles 的场景）')
    print('')


def parity_check(repo: Path) -> list[str]:
    """脚本里的口径 vs `world/src/city/data.ts`：对不上就红。

    为什么需要：这套规则是从 TS 里抄成常量的（coordLimit / 白名单 / 上限）。
    抄本迟早和代码分叉，而分叉的后果是**脚本比运行时更严 → 报假 FAIL**，
    或者更松 → 假绿。2026-12-09 两种都出现过（official / levels:-1）。
    """
    problems: list[str] = []
    data_ts = repo / 'world' / 'src' / 'city' / 'data.ts'
    if not data_ts.is_file():
        return [f'找不到 {data_ts}，无法对账']
    text = data_ts.read_text(encoding='utf-8', errors='replace')
    found = set(re.findall(r"b\.heightSource === '([a-z]+)'", text))
    if found and found != set(HEIGHT_SOURCES):
        problems.append(f'HEIGHT_SOURCES 分叉：脚本={sorted(HEIGHT_SOURCES)} 代码={sorted(found)}')
    if "b.levels = undefined" not in text:
        problems.append('data.ts 已不再把非法 levels 降级为 undefined，脚本的"不判 FAIL"口径过期')
    limits = re.search(r"b\.levels >= (\d+) && b\.levels <= (\d+)", text)
    if limits and int(limits.group(2)) != BUILDING_LEVELS_MAX:
        problems.append(f'BUILDING_LEVELS_MAX 分叉：脚本={BUILDING_LEVELS_MAX} 代码={limits.group(2)}')
    return problems


def main(argv: list[str]) -> int:
    if sys.stdout.encoding and sys.stdout.encoding.lower() not in ('utf-8', 'utf8'):
        try:
            sys.stdout.reconfigure(encoding='utf-8')
        except Exception:
            pass
    repo = Path(__file__).resolve().parents[2]
    city_root = repo / 'world' / 'assets' / 'city'
    print_brief()
    drift = parity_check(repo)
    if drift:
        for msg in drift:
            print(f'FAIL 口径对账：{msg}')
        print('  → 先改脚本常量（或改 data.ts），否则后面的 PASS 都不可信')
        print('{"scenes": 0, "failed": 1}')
        return 1
    scenes: list[str]
    skipped_note: list[str] = []
    if argv[1:]:
        scenes = list(dict.fromkeys(argv[1:]))
    else:
        scenes = []
        if not city_root.is_dir():
            print(f'FAIL 未找到 {city_root}')
            print('{"scenes": 0, "failed": 1}')
            return 1
        for d in sorted(p for p in city_root.iterdir() if p.is_dir()):
            index_path = d / 'index.json'
            if not index_path.is_file():
                continue
            try:
                raw = json.loads(index_path.read_text(encoding='utf-8'))
            except (OSError, ValueError, UnicodeDecodeError):
                scenes.append(d.name)   # 坏索引也是一种场景，audit_scene 里会报
                continue
            if isinstance(raw, dict) and isinstance(raw.get('tiles'), list):
                scenes.append(d.name)
            else:
                skipped_note.append(d.name)
    if skipped_note:
        print(f'跳过（无 tiles 的单 JSON 场景，瓦片口径不适用）: {", ".join(skipped_note)}')
        print('')
    total_failed = 0
    preps = [prepare_scene(scene, city_root) for scene in scenes]
    results, job_limit = run_tile_jobs(preps)
    for prep in preps:
        a = prep.a
        scene = prep.scene
        apply_tile_results(prep, results, job_limit)
        k = len(a.fails)
        print(f'{scene} tiles={prep.n_tiles} fail={k} worst={a.worst()}')
        for msg in a.infos:
            print(f'  info {msg}')
        for f in a.fails[:12]:
            tag = 'boot' if f['sev'] >= SEV_SPAWN else 'lazy'
            print(f"  FAIL [{tag}] {scene} {f['tile']} {f['field']} 实测={f['measured']} 上限={f['limit']}"
                  f" ({f['cite']}) → {f['consequence']}")
        if len(a.fails) > 12:
            print(f'  … 其余 {len(a.fails) - 12} 条同类 FAIL 略（复算见上）')
        if a.fails:
            print('')
            total_failed += 1
    print(f'{{"scenes": {len(scenes)}, "failed": {total_failed}}}')
    return 1 if total_failed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
