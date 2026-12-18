"""W-004 + W-007 + W-008 验收：中山纪念图书馆 20 件 zsml_*。

用法：python scripts/verify/verify-zsml-interior.py [--url http://127.0.0.1:5200/]
输出最后一行 {"passed": N, "total": N, "skipped": K}。

断言：
  1. registry 有全部 20 个 zsml_*（2 旧 + W-007 新 8 件 + W-008 新 10 件），
     category/fits/budget/preview/file/triangles/bounds 齐全且路径 forward-slash；
  2. 每件 `budget` 是该件的规格值（不是类别默认 600/1200/800/500），三角 ≤ 预算，文件真实存在；
  3. GLB 容器合法（magic glTF / version 2 / 长度自洽 / chunk 4 字节对齐 / JSON 可解析）；
  4. zsml_book_row 每个变体：无 COLOR_0、有 TEXCOORD_0、images ≥ 1
     （world/src/city/kit-gltf.ts 的 materialFor()：几何带 color 就走顶点色材质并丢 GLB 贴图）；
  5. zsml_stack_tall：有 COLOR_0、三角在 260–400；
  6. 其余 18 件（W-007 8 件 + W-008 10 件，全顶点色）每个变体：有 COLOR_0、无 images；
  7. W-008 每件 category 按规格（facade/structure/roof/ground/street），外观件 file 落类别目录、儿童区 3 件落 interior/；
  8. trim sheet atlas：宽 ≥ 1024、不是纯色（PIL 灰度 stddev > 5）、书脊列数 ≥ 32；
  9. catalog/zsml_*.png：20 个组件每个变体都有且不是纯色；
  10. 行尾：registry.json 的 CRLF 必须 0（W-004 子代理与 Lead 各踩过一次）。

三角数一律用 `accessors[indices].count / 3`（不是 POSITION.count，那是顶点数）。
浏览器验收：5200 可达就真开浏览器跑（BR1–BR6：场景能进、零 pageerror、家具 mesh=7、
书脊 6 变体各 10 实例、书架 2 实例）；不可达/无 playwright 则 SKIP，计入 skipped、不计入 passed/total。
"""

import json
import math
import struct
import sys
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image, ImageStat

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / 'world' / 'assets' / 'city' / 'kit'
CATALOG = KIT / 'catalog'
ATLAS = KIT / 'textures' / 'zsml-book-spines.png'

STACK_BUDGET = 400
STACK_MIN_TRIS = 260
BOOK_BUDGET = 12
MIN_ATLAS_WIDTH = 1024
MIN_SPINE_COLUMNS = 32
DARK_LUMINANCE = 40.0     # 书与书之间的暗缝亮度上限；书脊本体最暗的一档（深蓝）约 65

# 规格三角预算（《规格-中山纪念图书馆.md》§3 第二批 · 内部，W-007 任务书同值）
W007_MODULES = {
    'zsml_floor_wood': 60,
    'zsml_ceiling_spot': 80,
    'zsml_atrium_col': 600,
    'zsml_stair_big': 500,
    'zsml_railing_glass': 120,
    'zsml_curtain_wall': 200,
    'zsml_locker': 200,
    'zsml_sign_stand': 40,
}
# W-008（第三批）：外观 7 件 + 儿童区 3 件。值 = (规格三角预算, kit_category, GLB 落目录)
W008_MODULES = {
    'zsml_facade_louver': (300, 'facade', 'facade'),
    'zsml_podium_stone': (400, 'structure', 'structure'),
    'zsml_corner_curve': (250, 'structure', 'structure'),
    'zsml_roof_garden': (600, 'roof', 'roof'),
    'zsml_entrance': (200, 'ground', 'ground'),
    'zsml_plaza_paving': (300, 'ground', 'ground'),
    'zsml_sign_corten': (100, 'street', 'street'),
    'zsml_stack_child': (350, 'ground', 'interior'),
    'zsml_book_child': (12, 'ground', 'interior'),
    'zsml_floor_child': (60, 'ground', 'interior'),
}
# H3.5 两件（2026-12-09）：走 Tripo image_to_model v3.5-20261108，原始约 500 万面，
# 用 tripo_remesh_model 压到可用面数。**预算 = 实际面数**（用户 2026-12-09 指示「动态计算」）。
# 为什么不按规格 350/250：500 万压到 350 是 1.4 万倍，圆几实测 2000 面桌面就崩成尖顶；
# 12000 面才恢复金钱纹透雕。圈椅 2000 面形体保住（形体比圆几简单）。
H35_MODULES = {
    'zsml_chair_round': 2000,
    'zsml_table_drum': 12000,
}
# H3.5 件的期望：category=ground、落 interior/、必须有贴图（PBR）、必须有 TEXCOORD_0
H35_EXPECT_IMAGES = {'zsml_chair_round': 3, 'zsml_table_drum': 3}

ALL_ZSML = {'zsml_stack_tall': STACK_BUDGET, 'zsml_book_row': BOOK_BUDGET, **W007_MODULES,
            **{name: spec[0] for name, spec in W008_MODULES.items()},
            **H35_MODULES}
# 每件期望 kit_category：旧 10 件室内家具 = ground（W-004/W-007 显式写过），
# W-008 外观件按规格（facade/structure/roof/ground/street）。
EXPECTED_CATEGORY = {**{name: 'ground' for name in
                        ['zsml_stack_tall', 'zsml_book_row', *W007_MODULES, *H35_MODULES]},
                     **{name: spec[1] for name, spec in W008_MODULES.items()}}
# W-008 每件期望 GLB 目录（外观件按类别目录；儿童区按 W-004 约定 interior/）
EXPECTED_DIR = {name: spec[2] for name, spec in W008_MODULES.items()}
EXPECTED_DIR.update({name: 'interior' for name in H35_MODULES})

results = []
# W-016：SKIP 的条目单独计数，不计入 passed/total；末行输出带 skipped。
skipped = 0


def check(name, ok, detail=''):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def skip(name, reason):
    """记一条 SKIP：计数 + 打印，绝不进 results（所以不会算成 PASS）。"""
    global skipped
    skipped += 1
    print(f'SKIP {name}: {reason}', flush=True)


def read_glb(path: Path):
    """返回 (gltf_json, 文件字节数)；容器不合法直接抛 ValueError。"""
    data = path.read_bytes()
    if len(data) < 20:
        raise ValueError('文件太短')
    if data[:4] != b'glTF':
        raise ValueError(f'magic 不是 glTF：{data[:4]!r}')
    version, total = struct.unpack_from('<II', data, 4)
    if version != 2:
        raise ValueError(f'version={version}，应为 2')
    if total != len(data):
        raise ValueError(f'header 长度 {total} != 实际 {len(data)}')
    offset = 12
    chunks = []
    while offset < len(data):
        if offset + 8 > len(data):
            raise ValueError('chunk header 越界')
        length, kind = struct.unpack_from('<II', data, offset)
        if length % 4:
            raise ValueError(f'chunk 长度 {length} 没有 4 字节对齐')
        offset += 8
        if offset + length > len(data):
            raise ValueError('chunk 数据越界')
        chunks.append((kind, data[offset:offset + length]))
        offset += length
    if offset != len(data):
        raise ValueError('chunk 之后还有残留字节')
    if not chunks or chunks[0][0] != 0x4E4F534A:
        raise ValueError('第一个 chunk 不是 JSON')
    payload = chunks[0][1]
    # glTF 规定 JSON chunk 用 0x20 补齐到 4 字节；本来就对齐时不需要补，所以只看「去掉尾部空格后是不是完整的 JSON」
    if not payload.strip(b' '):
        raise ValueError('JSON chunk 是空的')
    if not payload.rstrip(b' ').endswith(b'}'):
        raise ValueError('JSON chunk 尾部不是空格（0x20）补齐')
    gltf = json.loads(payload.decode('utf-8'))
    if len(chunks) > 1 and chunks[1][0] != 0x004E4942:
        raise ValueError('第二个 chunk 不是 BIN')
    return gltf, len(data)


def triangle_count(gltf) -> int:
    total = 0
    for mesh in gltf.get('meshes', []):
        for primitive in mesh['primitives']:
            index = primitive.get('indices')
            if index is None:
                raise ValueError('primitive 没有 indices')
            count = gltf['accessors'][index]['count']
            if count % 3:
                raise ValueError(f'indices count {count} 不是 3 的倍数')
            total += count // 3
    return total


def attribute_names(gltf) -> set[str]:
    names = set()
    for mesh in gltf.get('meshes', []):
        for primitive in mesh['primitives']:
            names.update(primitive.get('attributes', {}).keys())
    return names


def bounds_of(gltf):
    low = [float('inf')] * 3
    high = [float('-inf')] * 3
    for mesh in gltf.get('meshes', []):
        for primitive in mesh['primitives']:
            accessor = gltf['accessors'][primitive['attributes']['POSITION']]
            for axis in range(3):
                low[axis] = min(low[axis], accessor['min'][axis])
                high[axis] = max(high[axis], accessor['max'][axis])
    return [round(v, 4) for v in low], [round(v, 4) for v in high]


def deviation(path: Path) -> float:
    return ImageStat.Stat(Image.open(path).convert('L')).stddev[0]


def spine_columns(path: Path) -> int:
    """书脊列数 = 图像最后一行（书根那一行）上的非暗色连续段数。

    atlas 底部就是书脊带的底边（书立在层板上），这一行只有「书脊本体 + 书与书之间的暗缝」，
    没有文字/标签干扰，所以段数就是书脊本数。左右两条半缝在 REPEAT 环绕时拼成一条完整暗缝。
    """
    image = Image.open(path).convert('RGB')
    width, height = image.size
    runs, inside = 0, False
    for x in range(width):
        r, g, b = image.getpixel((x, height - 1))
        if 0.299 * r + 0.587 * g + 0.114 * b >= DARK_LUMINANCE:
            if not inside:
                runs += 1
                inside = True
        else:
            inside = False
    return runs


# ── 1) registry ──────────────────────────────────────────────────────
registry_path = KIT / 'registry.json'
registry = json.loads(registry_path.read_text(encoding='utf-8'))
modules = registry.get('modules', {})
missing = [name for name in ALL_ZSML if name not in modules]
check(f'registry 有全部 {len(ALL_ZSML)} 个 zsml_*（2 旧 + W-007 新 8 件 + W-008 新 10 件）', not missing,
      missing or 'ok')

fields_bad = []
budget_bad = []
dir_bad = []
for name, budget in ALL_ZSML.items():
    entry = modules.get(name)
    if entry is None:
        continue
    for field in ('category', 'fits', 'budget', 'preview', 'file', 'triangles', 'bounds'):
        if field not in entry:
            fields_bad.append(f'{name}.{field} 缺')
    if not isinstance(entry.get('file'), dict) or not entry['file']:
        fields_bad.append(f'{name}.file 为空')
    for path in list((entry.get('file') or {}).values()) + [entry.get('preview', '')]:
        if not isinstance(path, str) or '\\' in path or not path:
            fields_bad.append(f'{name} 路径不是 forward-slash：{path!r}')
    expected_category = EXPECTED_CATEGORY[name]
    if entry.get('category') != expected_category:
        fields_bad.append(f'{name}.category={entry.get("category")!r}，规格应为 {expected_category}')
    if entry.get('fits') != []:
        fields_bad.append(f'{name}.fits={entry.get("fits")!r}，zsml_* 应为 []')
    if name in EXPECTED_DIR:
        for path in (entry.get('file') or {}).values():
            if isinstance(path, str) and not path.startswith(f'{EXPECTED_DIR[name]}/'):
                dir_bad.append(f'{name}.file={path!r}，应落在 {EXPECTED_DIR[name]}/ 目录')
    # 预算必须是该件规格值（category_of() 对无 ground 关键词的名字会误判成 street/500）
    if entry.get('budget') != budget:
        budget_bad.append(f'{name}.budget={entry.get("budget")!r}，规格应为 {budget}')
check('category / fits / preview / file 齐全且 forward-slash', not fields_bad,
      fields_bad or 'ok')
check('W-008 每件 file 落在规格类别目录（外观件 facade/structure/roof/ground/street，儿童区 interior/）',
      not dir_bad, dir_bad or 'ok')
check('每件 budget = 该件规格值（W-007 8 件 + W-008 10 件 + 旧 2 件，逐件规格表见脚本头部 W007/W008_MODULES）',
      not budget_bad, budget_bad or 'ok')

# ── 2~6) GLB ─────────────────────────────────────────────────────────
glb_report = {}
problems = []
for name, budget in ALL_ZSML.items():
    entry = modules.get(name)
    if entry is None:
        continue
    minimum = STACK_MIN_TRIS if name == 'zsml_stack_tall' else None
    for variant, relative in sorted((entry.get('file') or {}).items()):
        path = KIT / relative
        key = f'{name}.{variant}'
        if not path.exists():
            problems.append(f'{key}: 文件不存在 {relative}')
            continue
        try:
            gltf, size = read_glb(path)
            triangles = triangle_count(gltf)
            attributes = attribute_names(gltf)
            low, high = bounds_of(gltf)
        except (ValueError, KeyError, IndexError, struct.error) as error:
            problems.append(f'{key}: GLB 不合法 {error}')
            continue
        glb_report[key] = {
            'file': relative, 'bytes': size, 'triangles': triangles,
            'attributes': sorted(attributes), 'images': len(gltf.get('images', [])),
            'bounds': [low, high],
        }
        if triangles > budget:
            problems.append(f'{key}: {triangles} 三角 > 预算 {budget}')
        if minimum is not None and triangles < minimum:
            problems.append(f'{key}: {triangles} 三角 < 规格下限 {minimum}')
        if name == 'zsml_book_row':
            if 'COLOR_0' in attributes:
                problems.append(f'{key}: 有 COLOR_0 → materialFor() 会丢弃 GLB 贴图')
            if 'TEXCOORD_0' not in attributes:
                problems.append(f'{key}: 缺 TEXCOORD_0')
            if len(gltf.get('images', [])) < 1:
                problems.append(f'{key}: images < 1（贴图没 pack 进 GLB）')
            for image in gltf.get('images', []):
                if 'bufferView' not in image:
                    problems.append(f'{key}: image 不是内嵌的（缺 bufferView）')
        elif name == 'zsml_stack_tall':
            if 'COLOR_0' not in attributes:
                problems.append(f'{key}: 缺 COLOR_0（顶点色件）')
        elif name in H35_MODULES:
            # H3.5 件（Tripo 生成）：**PBR 贴图件，规则与顶点色件相反**
            # —— 必须有 TEXCOORD_0 + 内嵌 image，且不应有 COLOR_0
            # （kit-gltf.ts#materialFor() 见到 COLOR_0 会丢弃贴图，PBR 就白做了）
            if 'TEXCOORD_0' not in attributes:
                problems.append(f'{key}: 缺 TEXCOORD_0（PBR 贴图件必须有 UV）')
            if 'COLOR_0' in attributes:
                problems.append(f'{key}: 有 COLOR_0（会让 materialFor 丢弃贴图）')
            if len(gltf.get('images', [])) < 1:
                problems.append(f'{key}: images < 1（PBR 贴图没 pack 进 GLB）')
        else:
            # 其余 18 件（W-007 新 8 件 + W-008 新 10 件）：纯顶点色、零贴图
            if 'COLOR_0' not in attributes:
                problems.append(f'{key}: 缺 COLOR_0（顶点色件必须带 COLOR_0）')
            if gltf.get('images'):
                problems.append(f'{key}: 顶点色件不应带 images（纯色材质，不加 image）')
        # registry.triangles 的语义：**模块级最大值**（`export_kit.py` 契约：单变体上限取最大）。
        # 单变体模块可以直接比对；多档 LOD（H3.5 两件有 v1/v2/v3）要按 lod 字段逐档比。
        lod = entry.get('lod')
        if lod and variant in lod:
            if lod[variant] != triangles:
                problems.append(
                    f'{key}: registry.lod.{variant}={lod[variant]} != 实测 {triangles}')
        elif entry.get('triangles') != triangles:
            problems.append(f'{key}: registry.triangles={entry.get("triangles")} != 实测 {triangles}')

check('GLB 容器合法 / 三角 ≤ 预算 / 文件存在 / registry.triangles 与实测一致', not problems,
      problems or f'{len(glb_report)} 个变体全部通过')

book_keys = [k for k in glb_report if k.startswith('zsml_book_row')]
check('zsml_book_row 每个变体：无 COLOR_0、有 TEXCOORD_0、images ≥ 1',
      len(book_keys) == len((modules.get('zsml_book_row') or {}).get('file') or {})
      and all('COLOR_0' not in glb_report[k]['attributes']
              and 'TEXCOORD_0' in glb_report[k]['attributes']
              and glb_report[k]['images'] >= 1 for k in book_keys),
      f'{len(book_keys)} 个变体：' + ', '.join(
          f"{k.split('.')[1]} attrs={glb_report[k]['attributes']} images={glb_report[k]['images']}"
          for k in sorted(book_keys)) or '无变体')

stack_keys = [k for k in glb_report if k.startswith('zsml_stack_tall')]
check('zsml_stack_tall：有 COLOR_0、三角在 260–400',
      bool(stack_keys) and all('COLOR_0' in glb_report[k]['attributes']
                               and STACK_MIN_TRIS <= glb_report[k]['triangles'] <= STACK_BUDGET
                               for k in stack_keys),
      ', '.join(f"{k}: {glb_report[k]['triangles']} 三角" for k in sorted(stack_keys)) or '无')

w007_keys = [k for k in glb_report if k.rsplit('.', 1)[0] in W007_MODULES]
w007_bad = []
for key in sorted(w007_keys):
    report = glb_report[key]
    if 'COLOR_0' not in report['attributes'] or report['images'] != 0:
        w007_bad.append(f"{key}: attrs={report['attributes']} images={report['images']}")
check(f'W-007 新 8 件每个变体：有 COLOR_0、images = 0（{len(w007_keys)} 个变体实测）',
      len(w007_keys) == sum(len((modules.get(n) or {}).get('file') or {}) for n in W007_MODULES)
      and not w007_bad, w007_bad or 'ok')

w008_keys = [k for k in glb_report if k.rsplit('.', 1)[0] in W008_MODULES]
w008_bad = []
for key in sorted(w008_keys):
    report = glb_report[key]
    if 'COLOR_0' not in report['attributes'] or report['images'] != 0:
        w008_bad.append(f"{key}: attrs={report['attributes']} images={report['images']}")
check(f'W-008 新 10 件每个变体：有 COLOR_0、images = 0（{len(w008_keys)} 个变体实测）',
      len(w008_keys) == sum(len((modules.get(n) or {}).get('file') or {}) for n in W008_MODULES)
      and not w008_bad, w008_bad or 'ok')

# ── 7) trim sheet atlas ──────────────────────────────────────────────
if not ATLAS.exists():
    check('trim sheet atlas 存在', False, f'{ATLAS} 缺失')
else:
    image = Image.open(ATLAS)
    sigma = deviation(ATLAS)
    columns = spine_columns(ATLAS)
    check('atlas 宽 ≥ 1024', image.width >= MIN_ATLAS_WIDTH, f'{image.width}×{image.height}')
    check('atlas 不是纯色（灰度 stddev > 5）', sigma > 5, f'σ={sigma:.1f}')
    check('atlas 书脊列数 ≥ 32', columns >= MIN_SPINE_COLUMNS, f'{columns} 列')

# ── 8) catalog 预览（10 个组件）───────────────────────────────────────
shots_missing, shots_flat = [], []
shot_total = 0
for name in ALL_ZSML:
    entry = modules.get(name)
    if entry is None:
        continue
    for variant in sorted((entry.get('file') or {})):
        shot_total += 1
        shot = CATALOG / f'{name}__{variant}.png'
        if not shot.exists():
            shots_missing.append(str(shot.relative_to(ROOT)))
        elif deviation(shot) <= 5:
            shots_flat.append(f'{shot.name} σ={deviation(shot):.1f}')
    alias = CATALOG / f'{name}.png'
    if not alias.exists():
        shots_missing.append(str(alias.relative_to(ROOT)))
    elif deviation(alias) <= 5:
        shots_flat.append(f'{alias.name} σ={deviation(alias):.1f}')
check(f'catalog/zsml_*.png 每个变体都有（20 个组件共 {shot_total} 个变体 + 20 张代表图）',
      not shots_missing, shots_missing or 'ok')
check('catalog 预览不是纯色', not shots_flat, shots_flat or 'ok')

# ── 9) registry.json 行尾（CRLF 必须 0）──────────────────────────────
crlf = registry_path.read_bytes().count(b'\r\n')
check('registry.json 行尾 CRLF = 0（必须 LF）', crlf == 0, f'CRLF {crlf} 处')

# ── 10) H3.5 两件（Tripo 生成）专属断言 ─────────────────────────────
# 背景：Tripo 出的是 PBR 高模，与程序化件的差异要单独守：
#   a) 必须有贴图（PBR 是它唯一的价值，丢贴图就退化成灰模）
#   b) 必须贴地（min.y == 0）—— Tripo 模型原本居中在原点，不贴地会陷进地板
#   c) bounds 尺寸要像家具（圈椅高 0.8–1.0m、圆几高 0.5–0.7m），防止轴向搞错
h35_bounds = {}
for name, budget in H35_MODULES.items():
    module = modules.get(name)
    if not module:
        continue
    h35_bounds[name] = module.get('bounds') or {}
    lo = h35_bounds[name].get('min') or [0, 0, 0]
    hi = h35_bounds[name].get('max') or [0, 0, 0]
    # 贴地
    check(f'{name} 贴地（bounds.min.y == 0）', abs(lo[1]) < 0.002, f'min.y={lo[1]}')
    # 高度轴是 Y（不是 Z）：Y 跨度应是三轴里最大的或接近最大
    dy = hi[1] - lo[1]
    dx = hi[0] - lo[0]
    dz = hi[2] - lo[2]
    check(f'{name} 高度在 Y 轴（Y 跨度 ≥ X/Z 跨度）',
          dy >= max(dx, dz) * 0.85, f'X={dx:.3f} Y={dy:.3f} Z={dz:.3f}')

# 贴图：H3.5 件的 GLB 必须内嵌 image
h35_no_image = []
for name in H35_MODULES:
    entry = glb_report.get(f'{name}.v1')
    if not entry:
        continue
    if entry.get('images', 0) < 1:
        h35_no_image.append(f'{name} images={entry.get("images")}')
check('H3.5 两件都内嵌 PBR 贴图（images ≥ 1，丢贴图就退化成灰模）',
      not h35_no_image, h35_no_image or 'ok')

# 家具尺寸合理性（防止轴向/缩放搞错）
SIZE_RANGES = {
    'zsml_chair_round': {'height': (0.80, 1.00), 'width': (0.55, 0.75)},
    'zsml_table_drum': {'height': (0.45, 0.75), 'width': (0.50, 0.70)},
}
size_bad = []
for name, spec in SIZE_RANGES.items():
    b = h35_bounds.get(name) or {}
    lo = b.get('min') or [0, 0, 0]
    hi = b.get('max') or [0, 0, 0]
    h = hi[1] - lo[1]
    w = max(hi[0] - lo[0], hi[2] - lo[2])
    hlo, hhi = spec['height']
    wlo, whi = spec['width']
    if not (hlo <= h <= hhi):
        size_bad.append(f'{name} 高 {h:.3f} 不在 [{hlo},{hhi}]')
    if not (wlo <= w <= whi):
        size_bad.append(f'{name} 宽 {w:.3f} 不在 [{wlo},{whi}]')
check('H3.5 家具尺寸符合现实（圈椅高约 0.9m、圆几约 φ0.6m）',
      not size_bad, size_bad or 'ok')

# ── 浏览器（5200 可达就真跑；不可达/无 playwright → SKIP 计入 skipped）──────────
# W-016：旧版即使 5200 可达也永远 SKIP，21/21 是纯静态。现在 5200 可达时真的开浏览器，
# 断言「?scene=zhongshan 能进、零 pageerror、city-interior-furniture-* 的 mesh 数=7、
# 书脊 6 变体各 10 实例、书架 2 实例」——与静态段声明的 62 件家具一致。
# 5200 不可达 / 缺 playwright 时 SKIP（计入 skipped，不计入 passed/total）。
URL = 'http://127.0.0.1:5200/'
EXPECT_FURNITURE_MESHES = 7          # 书架 1 + 书脊 6 变体
EXPECT_BOOK_VARIANTS = 6
EXPECT_BOOK_INSTANCES_EACH = 10
EXPECT_STACK_INSTANCES = 2

reachable = False
try:
    with urllib.request.urlopen(URL, timeout=3) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

if not reachable:
    skip('浏览器验收', f'{URL} 不可达（按规则不重启、不换端口起第二个）')
else:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        skip('浏览器验收', '本机没有 playwright（pip install playwright）')
        sync_playwright = None
    if sync_playwright is not None:
        import subprocess
        launch = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
            cwd=ROOT / 'world', text=True))

        def wait_js(page, expr, timeout_ms=120000, step_ms=300):
            elapsed = 0
            while elapsed < timeout_ms:
                try:
                    if page.evaluate(expr):
                        return True
                except Exception:
                    pass
                page.wait_for_timeout(step_ms)
                elapsed += step_ms
            return False

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                        args=[a for a in launch['args'] if 'swiftshader' not in a]
                                        + ['--use-angle=d3d11'])
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(f'{URL}?scene=zhongshan&time=day', wait_until='networkidle', timeout=180000)
            probes_ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
            check('BR1 ?scene=zhongshan 加载且世界/交互探针就绪', probes_ready, None)
            if not probes_ready:
                skip('浏览器剩余断言', '__worldDebug/__interactDebug 未就绪（页面没加载完或 dev 构建没挂探针）')
                browser.close()
            else:
                count = page.evaluate('__worldDebug.read().interior?.count ?? -1')
                check('BR2 zhongshan interior.count == 1', count == 1, {'count': count})

                # 家具只在**进入口袋房间后**才挂载（runtime.mountInteriorFurnitureAt）。
                # 所以先照 wired 脚本的做法：传送到门口 6.2m 外 → 按 W 走进门 → 落到口袋房间。
                # portal 从 zhongshan/index.json 的 interior 条目取（不是 registry 模块条目）。
                _index = json.loads((ROOT / 'world' / 'assets' / 'city' / 'zhongshan' / 'index.json')
                                    .read_text(encoding='utf-8'))
                _interior = next((it for it in (_index.get('interiors') or [])
                                  if it.get('buildingId') == 'way/639608108'), None)
                portal = _interior['portal']
                yaw = portal['yaw']
                outside = [portal['center'][0] + math.cos(yaw) * 6.2,
                           portal['center'][1] + math.sin(yaw) * 6.2]

                def aim(target):
                    hero = page.evaluate('__interactDebug.read().heroPos')
                    page.evaluate('(y) => __worldDebug.setYaw(y)',
                                  math.atan2(-(target[0] - hero[0]), -(target[1] - hero[2])))

                def walk_until(predicate, target, timeout_ms=12000):
                    started = 0
                    page.keyboard.down('w')
                    try:
                        while started < timeout_ms:
                            page.wait_for_timeout(200)
                            started += 200
                            aim(target)
                            try:
                                if page.evaluate(predicate):
                                    return True
                            except Exception:
                                pass
                        return False
                    finally:
                        page.keyboard.up('w')

                page.evaluate('([x, z]) => __cityTeleport(x, z)', outside)
                page.wait_for_timeout(1500)
                entered = walk_until('__worldDebug.read().interior?.active === true',
                                     portal['center'], 15000)
                if not entered:
                    # 没进去就再续一段（headless ~2fps 走不完时）
                    entered = walk_until('__worldDebug.read().interior?.active === true',
                                         portal['center'], 15000)
                wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
                page.wait_for_timeout(1200)
                check('BR2b 按 W 走进门并落到口袋房间', entered, None)

                # 家具 mesh：走 __cityThreeScene（dev 构建才挂）。与 wired 脚本同一探针路径。
                info = page.evaluate("""() => {
                  const scene = window.__cityThreeScene;
                  const out = [];
                  scene.traverse(o => {
                    if (o.isMesh && o.name && o.name.startsWith('city-interior-furniture-')) {
                      out.push({name: o.name, count: o.count});
                    }
                  });
                  return out;
                }""")
                stack_meshes = [m for m in info if 'zsml_stack_tall' in m['name']]
                row_meshes = [m for m in info if 'zsml_book_row' in m['name']]
                row_counts = {m['name'].split('#')[1]: m['count'] for m in row_meshes}
                check(f'BR3 city-interior-furniture-* mesh 数 == {EXPECT_FURNITURE_MESHES}（书架 1 + 书脊 6 变体）',
                      len(info) == EXPECT_FURNITURE_MESHES,
                      {'meshes': [m['name'] for m in info], 'total': len(info)})
                check(f'BR4 书脊 {EXPECT_BOOK_VARIANTS} 变体各 {EXPECT_BOOK_INSTANCES_EACH} 实例（合计 60）',
                      len(row_meshes) == EXPECT_BOOK_VARIANTS
                      and sorted(row_counts.values()) == [EXPECT_BOOK_INSTANCES_EACH] * EXPECT_BOOK_VARIANTS,
                      {'rows': row_counts})
                check(f'BR5 书架 {EXPECT_STACK_INSTANCES} 实例',
                      len(stack_meshes) == 1 and stack_meshes[0]['count'] == EXPECT_STACK_INSTANCES,
                      {'stack': [(m['name'], m['count']) for m in stack_meshes]})
                check('BR6 零 pageerror', not errors, errors[:2])
                browser.close()

# ── 实测数字（复算用）───────────────────────────────────────────────
print(json.dumps({'glb': glb_report}, ensure_ascii=False), flush=True)

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
