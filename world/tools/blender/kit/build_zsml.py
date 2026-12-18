"""中山纪念图书馆内部两件（W-004）：zsml_stack_tall（通高深褐书架）+ zsml_book_row（书脊 trim sheet）。

用法（Blender 5.2 LTS，**必须串行**：本机 15.2 GB 内存、可用常不足 4 GB，并行两个会爆内存并拖死 dev server）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_zsml.py -- \
        --export world/assets/city/kit

一条命令做完：生成 trim sheet → 建两件网格 → 导出 GLB → 写 registry（只新增 zsml_*）→ 渲染 catalog 预览。

## 为什么 book_row 不能用 kit_mesh.KitMesh.publish()

`world/src/city/kit-gltf.ts` 的 `materialFor()`：

    const hasColor = geometry.getAttribute('color') !== undefined;
    if (hasColor) return new THREE.MeshStandardMaterial({ vertexColors: true, ... });  // ← GLB 贴图在这里被丢掉

**只要 GLB 里有 COLOR_0，运行时就走顶点色材质、丢弃 GLB 自带 map。**
`KitMesh.publish()` 无条件建 `Col` 颜色属性 + `matte_material()`，所以带贴图的 `zsml_book_row`
必须自建 mesh / 自建带 `ShaderNodeTexImage` 的材质（照 `build_street2.py` 的 `new_mesh()` + `bus_stop_material()`）。
`zsml_stack_tall` 是顶点色、无贴图，正常走 `KitMesh.publish()`。

## 尺寸口径（现实依据）

- 书架：8 列 × 6 层格，通高 2.95 m（规格「约 2.8–3.0m」），层高 0.448 m（规格「0.45m 左右」），
  进深 0.32 m，单件宽 3.2 m。**只做柜体**（背板 + 两侧 + 立板 + 层板 + 踢脚 + 顶板 + 层板标牌座），不做书。
  9 块立板（2 侧板 + 7 中间立板）各 20 mm → **每格净宽 = (3.2 − 9×0.02) / 8 = 0.3775 m**。
- 一排书：**0.378 m 宽**（Lead 裁决；任务书原写的 1.0 m 已被覆盖）× 0.26 m 高 × 0.20 m 深，
  单盒体 12 三角。**运行时零缩放**，一段书正好填满一格：378 / 32 = **11.8 mm/本**，
  落在规格「常见 8–15mm」区间。32 本 × 6 层 × 8 列。
  （每格净宽 0.3775 m < 0.378 m，每侧有 0.25 mm 伸进立板内部；立板正面在 z=0.15 / 侧板正面在 z=0.16，
  都比书脊正面 z=0.10 靠前，所以这 0.25 mm 完全被挡住，看不到。）

## 颜色依据

- 书架木色：任务书给定实拍区间 `#4A3526`–`#5C4433`（深褐胡桃木）。背板/踢脚取同色系略暗一档
  `#3F2D20`（柜内阴影），层板取 `#5C4433`，立板/侧板/顶板取 `#4A3526`。
- 层板标牌座：`#C8892F`（实拍 `interior-books-detail.jpg` 左下角那个橙黄色标牌座的色相）。
- 书脊：唯一贴图依据 `world/assets/city/reference/guangdong-libraries/zhongshan-memorial/interior/interior-books-detail.jpg`
  （1280×960）。白 35%（32 本里 11 本）/ 浅蓝 4 / 深蓝 4 / 橙 3 / 黄 3 / 红 3 / 绿 3 / 青 1。
  索书号标签按**实拍**取：全部贴在同一绝对高度、靠近书根（不是规格表写的「70% 高度」——实拍里
  标签在书根往上约 10%–18% 处），白底 + 顶部一道橙色条 + 两行黑/红数字。书高 180–260 mm 明显不齐，
  顶上有系列色带或出版社小方块，中上部是竖排题名（用竖排小方块示意，实拍是竖排汉字）。
"""

from __future__ import annotations

import argparse
import json
import math
import random
import shutil
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import KitMesh, blender_space  # noqa: E402


# ── 书架（zsml_stack_tall）─────────────────────────────────────────────
STACK_BUDGET = 400
STACK_W, STACK_H, STACK_D = 3.2, 2.95, 0.32
COLUMNS, ROWS = 8, 6
SIDE_T = 0.02        # 侧板厚（Lead 裁决口径：9 块立板各 20 mm）
UPRIGHT_T = 0.02     # 中间立板厚
SHELF_T = 0.03       # 层板厚
TOE_H = 0.10         # 踢脚高（正面内缩 2 cm）
CROWN_H = 0.13       # 顶板 + 顶线
BACK_T = 0.02        # 背板厚

WALNUT = 0x4A3526        # 立板 / 侧板 / 顶板：任务书区间下沿
WALNUT_SHELF = 0x5C4433  # 层板：任务书区间上沿
WALNUT_SHADOW = 0x3F2D20  # 背板 / 踢脚：同色系暗一档（柜内阴影）
LABEL_HOLDER = 0xC8892F   # 层板标牌座（实拍左下角橙黄标牌座）


# ── 一排书（zsml_book_row）──────────────────────────────────────────────
BOOK_BUDGET = 12
BOOK_W, BOOK_H, BOOK_D = 0.378, 0.26, 0.20   # 宽 = 每格净宽（Lead 裁决），运行时零缩放
BOOK_VARIANTS = (1, 2, 3, 4, 5, 6)
# 6 个变体靠 U 起点区分（配合 REPEAT 环绕），不重画 6 张图。每档错开 5 本书。
VARIANT_COLUMN_SHIFT = 5

# ── trim sheet atlas 布局（行号从图像顶部算，与 PNG 一致）──────────────
# 横纵**各向同性**（同一个 px/mm），书脊上的字/标签在模型上才不会被拉变形。
ATLAS_W = 2048
COLS = 32                             # 每列一本；宽度不等（书厚 7.8–15.9 mm，均值 11.8 mm）
ROW_MM_W, ROW_MM_H = 378.0, 260.0     # 一排书 = 0.378 m × 0.26 m
PX = ATLAS_W / ROW_MM_W               # 5.4180 px/mm（横纵共用）
PAGE_BAND = 128                       # 行 [0,128)   书顶页口 → 盒体顶面
DARK_BAND = 80                        # 行 [128,208) 柜内暗部 → 盒体背面/侧面/底面
SPINE_TOP = PAGE_BAND + DARK_BAND     # 208
SPINE_H = int(round(ROW_MM_H * PX))   # 1409 行 = 一排书脊
ATLAS_H = SPINE_TOP + SPINE_H         # 1617

SHELF_DARK = (34, 26, 19)             # 柜内暗部 / 书与书之间的缝
PAGE_BASE = (232, 226, 210)           # 书顶页口
LABEL_WHITE = (244, 242, 234)         # 索书号标签白底
LABEL_BAND = (236, 122, 40)           # 标签顶部橙条（实拍）
LABEL_INK = (28, 28, 30)              # 索书号数字：黑
LABEL_INK_RED = (188, 44, 40)         # 索书号数字：红（实拍里有）
TITLE_INK_DARK = (42, 42, 46)
TITLE_INK_LIGHT = (236, 233, 224)
# 顶部系列色带 / 出版社小方块用的点缀色（实拍里有红/蓝/橙色带）
ACCENTS = ((196, 60, 48), (40, 96, 168), (232, 140, 44), (58, 140, 92), (240, 238, 230))
LABEL_MM_BOTTOM, LABEL_MM_TOP = 24.0, 46.0   # 标签离书根的绝对高度（实拍：全部同一高度）
LABEL_W_RATIO = 0.8
ORANGE_BAND_MM = 4.0

# 颜色分布：白 35%（32 本里 11 本），其余按实拍分布
PALETTE = (
    ('white', (238, 236, 229), 11),
    ('light_blue', (122, 182, 222), 4),
    ('dark_blue', (32, 70, 122), 4),
    ('orange', (224, 130, 44), 3),
    ('yellow', (238, 204, 62), 3),
    ('red', (186, 54, 46), 3),
    ('green', (62, 132, 86), 3),
    ('cyan', (52, 168, 212), 1),
)
CLASS_PREFIXES = ('TU', 'TU', 'TU', 'TP', 'TB', 'TV', 'TU')

FONT_5X7 = {
    '0': ('01110', '10001', '10011', '10101', '11001', '10001', '01110'),
    '1': ('00100', '01100', '00100', '00100', '00100', '00100', '01110'),
    '2': ('01110', '10001', '00001', '00010', '00100', '01000', '11111'),
    '3': ('11110', '00001', '00001', '01110', '00001', '00001', '11110'),
    '4': ('00010', '00110', '01010', '10010', '11111', '00010', '00010'),
    '5': ('11111', '10000', '11110', '00001', '00001', '10001', '01110'),
    '6': ('00110', '01000', '10000', '11110', '10001', '10001', '01110'),
    '7': ('11111', '00001', '00010', '00100', '01000', '01000', '01000'),
    '8': ('01110', '10001', '10001', '01110', '10001', '10001', '01110'),
    '9': ('01110', '10001', '10001', '01111', '00001', '00010', '01100'),
    'A': ('01110', '10001', '10001', '11111', '10001', '10001', '10001'),
    'B': ('11110', '10001', '10001', '11110', '10001', '10001', '11110'),
    'C': ('01110', '10001', '10000', '10000', '10000', '10001', '01110'),
    'D': ('11110', '10001', '10001', '10001', '10001', '10001', '11110'),
    'E': ('11111', '10000', '10000', '11110', '10000', '10000', '11111'),
    'F': ('11111', '10000', '10000', '11110', '10000', '10000', '10000'),
    'G': ('01110', '10001', '10000', '10111', '10001', '10001', '01111'),
    'H': ('10001', '10001', '10001', '11111', '10001', '10001', '10001'),
    'I': ('01110', '00100', '00100', '00100', '00100', '00100', '01110'),
    'J': ('00111', '00010', '00010', '00010', '00010', '10010', '01100'),
    'K': ('10001', '10010', '10100', '11000', '10100', '10010', '10001'),
    'L': ('10000', '10000', '10000', '10000', '10000', '10000', '11111'),
    'M': ('10001', '11011', '10101', '10101', '10001', '10001', '10001'),
    'N': ('10001', '11001', '10101', '10011', '10001', '10001', '10001'),
    'O': ('01110', '10001', '10001', '10001', '10001', '10001', '01110'),
    'P': ('11110', '10001', '10001', '11110', '10000', '10000', '10000'),
    'Q': ('01110', '10001', '10001', '10001', '10101', '10010', '01101'),
    'R': ('11110', '10001', '10001', '11110', '10100', '10010', '10001'),
    'S': ('01111', '10000', '10000', '01110', '00001', '00001', '11110'),
    'T': ('11111', '00100', '00100', '00100', '00100', '00100', '00100'),
    'U': ('10001', '10001', '10001', '10001', '10001', '10001', '01110'),
    'V': ('10001', '10001', '10001', '10001', '10001', '01010', '00100'),
    'W': ('10001', '10001', '10001', '10101', '10101', '11011', '10001'),
    'X': ('10001', '10001', '01010', '00100', '01010', '10001', '10001'),
    'Y': ('10001', '10001', '01010', '00100', '00100', '00100', '00100'),
    'Z': ('11111', '00001', '00010', '00100', '01000', '10000', '11111'),
}


def luminance(rgb) -> float:
    r, g, b = rgb
    return 0.299 * r + 0.587 * g + 0.114 * b


# ── trim sheet 画板 ───────────────────────────────────────────────────
class Atlas:
    """行 0 = 图像顶部（与 PNG / PIL 一致）。像素是 sRGB 0–1。"""

    def __init__(self):
        self.rgb = np.zeros((ATLAS_H, ATLAS_W, 3), dtype=np.float32)
        self.rgb[:] = np.array(SHELF_DARK, dtype=np.float32) / 255.0

    def fill(self, x0, y0, x1, y1, color, clip=None):
        if clip is not None:
            x0, y0 = max(x0, clip[0]), max(y0, clip[1])
            x1, y1 = min(x1, clip[2]), min(y1, clip[3])
        x0, x1 = max(0, min(ATLAS_W, int(x0))), max(0, min(ATLAS_W, int(x1)))
        y0, y1 = max(0, min(ATLAS_H, int(y0))), max(0, min(ATLAS_H, int(y1)))
        if x1 <= x0 or y1 <= y0:
            return
        self.rgb[y0:y1, x0:x1] = np.array(color, dtype=np.float32) / 255.0

    def shade(self, x0, y0, x1, y1, factor):
        x0, x1 = max(0, int(x0)), min(ATLAS_W, int(x1))
        y0, y1 = max(0, int(y0)), min(ATLAS_H, int(y1))
        if x1 <= x0 or y1 <= y0:
            return
        self.rgb[y0:y1, x0:x1] = np.clip(self.rgb[y0:y1, x0:x1] * factor, 0.0, 1.0)

    def text(self, value, x, y, scale, color, clip):
        for char in value:
            glyph = FONT_5X7.get(char)
            if glyph is not None:
                for row, bits in enumerate(glyph):
                    for col, bit in enumerate(bits):
                        if bit == '1':
                            self.fill(x + col * scale, y + row * scale,
                                      x + (col + 1) * scale, y + (row + 1) * scale, color, clip)
            x += 6 * scale
        return x


def column_widths(rng: random.Random) -> list[int]:
    """32 本书厚度不等（实测 7.7–15.9 mm，均值 11.8 mm = 377.5/32），总宽正好 ATLAS_W。"""
    raw = [rng.uniform(0.66, 1.34) for _ in range(COLS)]
    scale = ATLAS_W / sum(raw)
    widths = [int(round(value * scale)) for value in raw]
    diff = ATLAS_W - sum(widths)
    index = 0
    while diff != 0:
        slot = index % COLS
        if diff > 0:
            widths[slot] += 1
            diff -= 1
        elif widths[slot] > 24:
            widths[slot] -= 1
            diff += 1
        index += 1
    assert sum(widths) == ATLAS_W, sum(widths)
    assert min(widths) >= 24, min(widths)
    return widths


def build_atlas() -> tuple[Atlas, dict]:
    rng = random.Random(20261209)
    atlas = Atlas()

    # 1) 书顶页口带（盒体顶面用）：米白 + 细竖线示意书页
    atlas.rgb[0:PAGE_BAND, :] = np.array(PAGE_BASE, dtype=np.float32) / 255.0
    for x in range(ATLAS_W):
        if rng.random() < 0.30:
            atlas.rgb[0:PAGE_BAND, x] *= rng.uniform(0.86, 0.95)
    atlas.rgb[0:PAGE_BAND, :] *= np.linspace(1.0, 0.90, PAGE_BAND, dtype=np.float32)[:, None, None]

    # 2) 柜内暗部带（盒体背面/侧面/底面用）
    atlas.rgb[PAGE_BAND:SPINE_TOP, :] = np.array(SHELF_DARK, dtype=np.float32) / 255.0
    atlas.rgb[PAGE_BAND:SPINE_TOP, :] *= np.linspace(1.25, 0.85, DARK_BAND, dtype=np.float32)[:, None, None]

    # 3) 书脊带
    atlas.rgb[SPINE_TOP:ATLAS_H, :] = np.array(SHELF_DARK, dtype=np.float32) / 255.0

    widths = column_widths(rng)
    names = [name for name, _, count in PALETTE for _ in range(count)]
    assert len(names) == COLS, len(names)
    rng.shuffle(names)
    colors = {name: rgb for name, rgb, _ in PALETTE}
    heights = [rng.uniform(226.0, 260.0) if rng.random() < 0.68 else rng.uniform(180.0, 225.0)
               for _ in range(COLS)]

    label_top = ATLAS_H - int(round(LABEL_MM_TOP * PX))
    label_bot = ATLAS_H - int(round(LABEL_MM_BOTTOM * PX))
    band_h = int(round(ORANGE_BAND_MM * PX))
    text_top = label_top + band_h
    text_h = label_bot - text_top

    x = 0
    for index in range(COLS):
        width = widths[index]
        bx0, bx1 = x + 1, x + width - 1          # 左右各留 1 px 暗缝（书与书之间）
        body_w = bx1 - bx0
        body = colors[names[index]]
        top = max(SPINE_TOP, ATLAS_H - int(round(heights[index] * PX)))
        atlas.fill(bx0, top, bx1, ATLAS_H, body)
        atlas.shade(bx0, top, bx0 + 1, ATLAS_H, 1.10)   # 书脊左缘高光
        atlas.shade(bx1 - 1, top, bx1, ATLAS_H, 0.88)   # 书脊右缘暗边
        light = luminance(body) > 130
        ink = TITLE_INK_DARK if light else TITLE_INK_LIGHT
        accent = rng.choice(ACCENTS)
        if abs(luminance(accent) - luminance(body)) < 40:
            accent = ink

        # 顶部：系列色带 或 出版社小方块（实拍：部分书有）
        roll = rng.random()
        if roll < 0.45:
            y0 = top + int(round(rng.uniform(6.0, 12.0) * PX))
            atlas.fill(bx0 + 1, y0, bx1 - 1, y0 + int(round(rng.uniform(2.0, 4.0) * PX)), accent)
        elif roll < 0.70:
            size = min(body_w - 4, int(round(rng.uniform(5.0, 8.0) * PX)))
            centre = (bx0 + bx1) // 2
            y0 = top + int(round(rng.uniform(8.0, 14.0) * PX))
            atlas.fill(centre - size // 2, y0, centre + (size - size // 2), y0 + size, accent)

        # 中上部：竖排题名（实拍是竖排汉字，这里用竖排小方块示意）
        if rng.random() < 0.82:
            block_w = min(body_w - 6, max(4, int(round(5.0 * PX))))
            block_h = max(3, int(round(3.6 * PX)))
            gap = max(2, int(round(1.4 * PX)))
            limit = label_top - int(round(4.0 * PX))
            y = top + int(round(24.0 * PX))
            centre = (bx0 + bx1) // 2
            for _ in range(rng.randint(5, 12)):
                if y + block_h > limit:
                    break
                atlas.fill(centre - block_w // 2, y, centre + (block_w - block_w // 2), y + block_h, ink)
                y += block_h + gap
            if width >= 72 and rng.random() < 0.40:   # 第二列（作者名），更窄
                narrow = max(3, int(round(2.4 * PX)))
                y = top + int(round(24.0 * PX))
                for _ in range(rng.randint(3, 7)):
                    if y + block_h > limit:
                        break
                    atlas.fill(bx0 + 4, y, bx0 + 4 + narrow, y + block_h, ink)
                    y += block_h + gap

        # 索书号标签：白底 + 顶部橙条 + 两行数字（黑/红）
        label_w = max(6, int(round(body_w * LABEL_W_RATIO)))
        lx0 = bx0 + (body_w - label_w) // 2
        lx1 = lx0 + label_w
        atlas.fill(lx0, label_top, lx1, label_bot, LABEL_WHITE)
        atlas.fill(lx0, label_top, lx1, label_top + band_h, LABEL_BAND)
        clip = (lx0, text_top, lx1, label_bot)
        # 标签只有 9.4 mm 宽：宽标签排 4 字（TU76），窄标签排 3 字（TU7），字号按标签宽自适应
        scale = 2 if label_w >= 50 else 1
        digits = LABEL_INK_RED if rng.random() < 0.20 else LABEL_INK
        line1 = rng.choice(CLASS_PREFIXES) + f'{rng.randint(10, 99) if scale == 2 else rng.randint(1, 9)}'
        line2 = f'{rng.randint(100, 999)}'
        line_h = 7 * scale
        line_gap = 2 * scale
        y1 = text_top + max(1, (text_h - (line_h * 2 + line_gap)) // 2)
        atlas.text(line1, lx0 + (label_w - (6 * len(line1) - 1) * scale) // 2, y1, scale, digits, clip)
        atlas.text(line2, lx0 + (label_w - (6 * len(line2) - 1) * scale) // 2,
                   y1 + line_h + line_gap, scale, digits, clip)

        x += width

    stats = {
        'size': [ATLAS_W, ATLAS_H],
        'columns': COLS,
        'pxPerMm': round(PX, 4),
        'widthsPx': widths,
        'thicknessMm': [round(w / PX, 1) for w in widths],
        'heightsMm': [round(h, 1) for h in heights],
        'colorHistogram': {name: names.count(name) for name, _, _ in PALETTE},
        'spineRows': [SPINE_TOP, ATLAS_H],
        'pageRows': [0, PAGE_BAND],
        'darkRows': [PAGE_BAND, SPINE_TOP],
    }
    return atlas, stats


def count_spine_columns(atlas: Atlas) -> int:
    """与 verify-zsml-interior.py 同一口径：最后一行（书根那一行）上的非暗色连续段数。"""
    row = atlas.rgb[ATLAS_H - 1]
    lum = row[:, 0] * 0.299 + row[:, 1] * 0.587 + row[:, 2] * 0.114
    runs, inside = 0, False
    for value in lum:
        if value >= 40 / 255.0:
            if not inside:
                runs += 1
                inside = True
        else:
            inside = False
    return runs


def save_atlas(path: Path) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    atlas, stats = build_atlas()
    rgba = np.ones((ATLAS_H, ATLAS_W, 4), dtype=np.float32)
    rgba[:, :, :3] = atlas.rgb[::-1]          # Blender 像素行 0 = 图像底部
    generated = bpy.data.images.new('zsml-book-spines-generated', ATLAS_W, ATLAS_H, alpha=False)
    generated.pixels.foreach_set(rgba.ravel())
    generated.filepath_raw = str(path)
    generated.file_format = 'PNG'
    generated.save()
    bpy.data.images.remove(generated)
    stats['columnsMeasured'] = count_spine_columns(atlas)
    stats['bytes'] = path.stat().st_size
    print(f'atlas → {path} ({stats["bytes"]} bytes) {ATLAS_W}×{ATLAS_H}, '
          f'书脊 {stats["columnsMeasured"]} 列, 直方图 {stats["colorHistogram"]}', flush=True)
    return stats


def load_packed_atlas(path: Path):
    image = bpy.data.images.load(str(path), check_existing=False)
    image.name = 'zsml-book-spines'
    image.colorspace_settings.name = 'sRGB'
    image.pack()
    return image


# ── 材质 ──────────────────────────────────────────────────────────────
def book_material(image):
    """**不建顶点色**：base color 只接贴图，导出的 GLB 才不会有 COLOR_0。"""
    name = 'CityKit_ZsmlBookSpines'
    material = bpy.data.materials.get(name)
    if material is not None:
        return material
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    shader = nodes.get('Principled BSDF')
    shader.inputs['Metallic'].default_value = 0.0
    shader.inputs['Roughness'].default_value = 0.78
    uv = nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'
    texture = nodes.new('ShaderNodeTexImage')
    texture.image = image
    texture.interpolation = 'Linear'
    texture.extension = 'REPEAT'      # 变体靠 U 偏移 + 环绕区分
    links.new(uv.outputs['UV'], texture.inputs['Vector'])
    links.new(texture.outputs['Color'], shader.inputs['Base Color'])
    return material


# ── 书架几何 ──────────────────────────────────────────────────────────
def stack_layout() -> dict:
    inner_w = STACK_W - 2 * SIDE_T
    clear_w = (inner_w - (COLUMNS - 1) * UPRIGHT_T) / COLUMNS
    clear_h = (STACK_H - CROWN_H - TOE_H - (ROWS + 1) * SHELF_T) / ROWS
    return {
        'inner_w': inner_w,
        'clear_w': clear_w,
        'clear_h': clear_h,
        'pitch_x': clear_w + UPRIGHT_T,
        'pitch_y': clear_h + SHELF_T,
        'x_start': -STACK_W / 2 + SIDE_T,
        'body_top': STACK_H - CROWN_H,
        'front': STACK_D / 2,
        'back': -STACK_D / 2,
    }


def stack_mesh() -> KitMesh:
    """8 列 × 6 层格柜体。28 个闭合盒体 = 336 三角（预算 400）。"""
    layout = stack_layout()
    mesh = KitMesh()
    front, back = layout['front'], layout['back']
    body_top = layout['body_top']

    # 背板：夹在两侧板之间，避免与侧板背面共面
    mesh.box((0.0, (TOE_H + body_top) / 2, back + BACK_T / 2),
             (layout['inner_w'], body_top - TOE_H, BACK_T), WALNUT_SHADOW)
    # 两侧板：落地到顶板底
    for sign in (-1, 1):
        mesh.box((sign * (STACK_W / 2 - SIDE_T / 2), body_top / 2, 0.0),
                 (SIDE_T, body_top, STACK_D), WALNUT)
    # 7 块中间立板：正面比层板内缩 1 cm，避免与层板正面共面闪烁
    for index in range(1, COLUMNS):
        centre = layout['x_start'] + index * layout['pitch_x'] - UPRIGHT_T / 2
        mesh.box((centre, (TOE_H + body_top) / 2, (back + BACK_T + front - 0.01) / 2),
                 (UPRIGHT_T, body_top - TOE_H, STACK_D - BACK_T - 0.01), WALNUT)
    # 7 块层板（底板 + 5 块中间 + 顶板）
    for index in range(ROWS + 1):
        bottom = TOE_H + index * layout['pitch_y']
        mesh.box((0.0, bottom + SHELF_T / 2, (back + BACK_T + front) / 2),
                 (layout['inner_w'], SHELF_T, STACK_D - BACK_T), WALNUT_SHELF)
    # 踢脚：正面内缩 2 cm
    mesh.box((0.0, TOE_H / 2, (back + BACK_T + front - 0.02) / 2),
             (layout['inner_w'], TOE_H, STACK_D - BACK_T - 0.02), WALNUT_SHADOW)
    # 顶板：顶线（正面薄带）+ 顶盖（略外挑）
    mesh.box((0.0, (body_top + STACK_H) / 2, front - 0.01),
             (STACK_W, CROWN_H, 0.02), WALNUT)
    mesh.box((0.0, STACK_H - 0.015, 0.0), (STACK_W + 0.04, 0.03, STACK_D + 0.02), WALNUT)
    # 8 个层板标牌座：贴在踢脚正面，每列一个（实拍左下角那种橙黄标牌座）
    for index in range(COLUMNS):
        centre = layout['x_start'] + index * layout['pitch_x'] + layout['clear_w'] / 2
        mesh.box((centre, 0.062, front - 0.02 + 0.003),
                 (0.16, 0.065, 0.006), LABEL_HOLDER)
    return mesh


# ── 一排书几何 ────────────────────────────────────────────────────────
def book_row_mesh(variant: int, material) -> bpy.types.Mesh:
    """单盒体 12 三角；只有正面（+Z，书脊）用 trim sheet，其余面取暗部带。

    **不建颜色属性** —— 见模块 docstring 的 materialFor() 硬约束。
    """
    name = f'zsml_book_row__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    builder = KitMesh()
    builder.box((0.0, BOOK_H / 2, 0.0), (BOOK_W, BOOK_H, BOOK_D), 0xFFFFFF)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v, False) for v in builder.vertices], [], builder.faces)
    mesh.update()

    uv = mesh.uv_layers.new(name='UVMap')
    inset = 0.5 / ATLAS_H
    v_spine_top = 1.0 - (SPINE_TOP + 0.5) / ATLAS_H
    v_spine_bot = inset
    v_page_top = 1.0 - inset
    v_page_bot = 1.0 - (PAGE_BAND - 0.5) / ATLAS_H
    v_dark_top = 1.0 - (PAGE_BAND + 0.5) / ATLAS_H
    v_dark_bot = 1.0 - (SPINE_TOP - 0.5) / ATLAS_H
    dark_u0, dark_u1 = 0.10, 0.14
    u0 = (variant - 1) * VARIANT_COLUMN_SHIFT / COLS

    # KitMesh.box 的面序：0 背(-Z) 1 正(+Z) 2 底(-Y) 3 顶(+Y) 4 右(+X) 5 左(-X)
    face_uvs = (
        ((dark_u0, v_dark_bot), (dark_u0, v_dark_top), (dark_u1, v_dark_top), (dark_u1, v_dark_bot)),
        ((u0, v_spine_bot), (u0 + 1.0, v_spine_bot), (u0 + 1.0, v_spine_top), (u0, v_spine_top)),
        ((dark_u0, v_dark_bot), (dark_u1, v_dark_bot), (dark_u1, v_dark_top), (dark_u0, v_dark_top)),
        ((u0, v_page_top), (u0, v_page_bot), (u0 + 1.0, v_page_bot), (u0 + 1.0, v_page_top)),
        ((dark_u0, v_dark_bot), (dark_u0, v_dark_top), (dark_u1, v_dark_top), (dark_u1, v_dark_bot)),
        ((dark_u0, v_dark_bot), (dark_u1, v_dark_bot), (dark_u1, v_dark_top), (dark_u0, v_dark_top)),
    )
    for polygon, values in zip(mesh.polygons, face_uvs):
        for loop_index, value in zip(polygon.loop_indices, values):
            uv.data[loop_index].uv = value

    mesh.materials.append(material)
    return mesh


def link_to_kit_collection(module: str, name: str, mesh: bpy.types.Mesh, category: str = 'ground'):
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    # 坑 #3：名字里没有 ground 类关键词，category_of() 会推断成 street，必须显式写
    collection['kit_category'] = category
    collection['kit_fits'] = ''
    collection.objects.link(bpy.data.objects.new(name, mesh))


def author_bounds(mesh: bpy.types.Mesh):
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    return ([round(min(axis), 3) for axis in axes], [round(max(axis), 3) for axis in axes])


# ── 导出 + registry ───────────────────────────────────────────────────
def export_glb(out: Path, module: str, variants) -> dict[str, str]:
    folder = out / 'interior' / module
    folder.mkdir(parents=True, exist_ok=True)
    files = {}
    for variant in variants:
        obj = bpy.data.objects[f'{module}__v{variant}']
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        target = folder / f'v{variant}.glb'
        bpy.ops.export_scene.gltf(
            filepath=str(target), export_format='GLB', use_selection=True,
            export_apply=True, export_yup=True,
        )
        files[f'v{variant}'] = f'interior/{module}/v{variant}.glb'
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return files


def write_registry(out: Path, entries: dict) -> None:
    """只新增/覆盖 zsml_* 条目；其余条目逐字节不动。

    先验证整文件就是 `json.dumps(indent=2, ensure_ascii=False)` 的规范形式——是的话直接
    round-trip（dict 赋值不会移动已有键的位置）；不是的话退化成纯文本插入，绝不重排别人的条目。
    """
    path = out / 'registry.json'
    original = path.read_text(encoding='utf-8')
    registry = json.loads(original)
    if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' == original:
        for module_id, entry in entries.items():
            registry['modules'][module_id] = entry
        # newline=''：Windows 上 write_text 默认会把 \n 翻成 \r\n，registry 必须 LF（W-004 两次踩坑）
        path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                        encoding='utf-8', newline='')
        mode = 'round-trip'
    else:
        if any(key in registry['modules'] for key in entries):
            raise RuntimeError('registry.json 不是规范格式且已存在 zsml_* 条目，拒绝整文件重写（会动到别人的条目）')
        marker = '\n  }\n}'
        index = original.rindex(marker)
        body = ',\n'.join(
            f'    {json.dumps(key, ensure_ascii=False)}: '
            + json.dumps(value, ensure_ascii=False, indent=2).replace('\n', '\n    ')
            for key, value in entries.items()
        )
        updated = original[:index] + ',\n' + body + original[index:]
        json.loads(updated)
        path.write_text(updated, encoding='utf-8', newline='')  # 同上：registry 必须 LF
        mode = 'textual-insert'
    print(f'registry → {path}（{mode}，新增/覆盖 {sorted(entries)}）', flush=True)


# ── catalog 预览 ─────────────────────────────────────────────────────
def render_catalog(out: Path, shots) -> None:
    catalog = out / 'catalog'
    catalog.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 16
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('ZsmlWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    sun = bpy.data.lights.new('ZsmlSun', 'SUN')
    sun.energy = 2.4
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('ZsmlSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('ZsmlCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 100
    cam = bpy.data.objects.new('ZsmlCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam

    for module, variant, position, target in shots:
        for collection in bpy.data.collections:
            if collection.name.startswith('KIT_'):
                collection.hide_render = collection.name != f'KIT_{module}'
        for obj in bpy.data.collections[f'KIT_{module}'].objects:
            obj.hide_render = obj.name != f'{module}__v{variant}'
        cam.location = Vector(blender_space(position, False))
        cam.rotation_euler = (Vector(blender_space(target, False)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(catalog / f'{module}__v{variant}.png')
        bpy.ops.render.render(write_still=True)
        print(f'catalog → {scene.render.filepath}', flush=True)
    for module in {shot[0] for shot in shots}:
        shutil.copyfile(catalog / f'{module}__v1.png', catalog / f'{module}.png')
        print(f'catalog → {catalog / f"{module}.png"}（代表图）', flush=True)


def reset_scene():
    """`--factory-startup` 的默认场景自带一个 2 m 的 Cube / Light / Camera。

    不清掉的话：预览渲染里会多出一个白色大方块（book_row 的机位甚至直接被它挡死），
    默认点光还会污染布光。kit 导出本身不受影响，但预览图必须干净。
    """
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for block in (bpy.data.meshes, bpy.data.lights, bpy.data.cameras):
        for item in list(block):
            block.remove(item)


# ── main ─────────────────────────────────────────────────────────────
def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None, help='kit 根目录；给了就导出 GLB + 写 registry + 渲染预览')
    parser.add_argument('--no-catalog', action='store_true', help='跳过 catalog 预览渲染（只导出）')
    args = parser.parse_args(argv)
    out = args.export
    if out is not None and not out.is_absolute():
        out = ROOT / out

    reset_scene()
    atlas_path = (out or ROOT / 'world/assets/city/kit') / 'textures' / 'zsml-book-spines.png'
    atlas_stats = save_atlas(atlas_path)
    image = load_packed_atlas(atlas_path)

    # 第 1 件：书架（顶点色、无贴图）→ 正常走 KitMesh.publish()
    layout = stack_layout()
    stack_reference = (STACK_BUDGET, [-STACK_W / 2 - 0.02, 0.0, -STACK_D / 2 - 0.01],
                       [STACK_W / 2 + 0.02, STACK_H, STACK_D / 2 + 0.01])
    builder = stack_mesh()
    builder.publish('zsml_stack_tall', 1, 'ground', stack_reference, fits='')
    stack_obj = bpy.data.objects['zsml_stack_tall__v1']
    stack_obj.data.calc_loop_triangles()
    stack_tris = len(stack_obj.data.loop_triangles)
    stack_lo, stack_hi = author_bounds(stack_obj.data)
    print(f'zsml_stack_tall__v1: triangles {stack_tris}/{STACK_BUDGET}, bounds {stack_lo}..{stack_hi}, '
          f'格净宽 {layout["clear_w"]:.4f} m / 净高 {layout["clear_h"]:.4f} m / 层距 {layout["pitch_y"]:.4f} m', flush=True)

    # 第 2 件：一排书（贴图、无顶点色）→ 自建 mesh + 材质
    material = book_material(image)
    book_tris = None
    book_lo = book_hi = None
    for variant in BOOK_VARIANTS:
        mesh = book_row_mesh(variant, material)
        link_to_kit_collection('zsml_book_row', mesh.name, mesh)
        mesh.calc_loop_triangles()
        book_tris = len(mesh.loop_triangles)
        book_lo, book_hi = author_bounds(mesh)
        print(f'{mesh.name}: triangles {book_tris}/{BOOK_BUDGET}, bounds {book_lo}..{book_hi}, '
              f'U 起点 {(variant - 1) * VARIANT_COLUMN_SHIFT / COLS:.5f}', flush=True)

    # 第 3 批（W-007）：内部程序化件 8 件（顶点色、无贴图，build_interior_batch 见文件尾）
    batch_entries = build_interior_batch(out)

    # 第 4 批（W-008）：外观 7 件 + 儿童区 3 件（顶点色、无贴图，build_outer_batch 见文件尾）
    outer_entries = build_outer_batch(out)

    # 第 6 批（W-018）：贴图平面百叶 zsml_facade_louver_panel（2 三角、TEXCOORD_0、无 COLOR_0）
    panel_entries = build_louver_panel(out)

    if out is None:
        print('未给 --export：只建集合，不导出。', flush=True)
        return

    entries = {
        'zsml_stack_tall': {
            'category': 'ground',
            'fits': [],
            'budget': STACK_BUDGET,
            'preview': 'catalog/zsml_stack_tall.png',
            'file': export_glb(out, 'zsml_stack_tall', (1,)),
            'variants': 1,
            'triangles': stack_tris,
            'bounds': {'min': stack_lo, 'max': stack_hi},
            'materials': [slot.material.name for slot in stack_obj.material_slots if slot.material],
            'source': 'KIT_zsml_stack_tall',
        },
        'zsml_book_row': {
            'category': 'ground',
            'fits': [],
            'budget': BOOK_BUDGET,
            'preview': 'catalog/zsml_book_row.png',
            'file': export_glb(out, 'zsml_book_row', BOOK_VARIANTS),
            'variants': len(BOOK_VARIANTS),
            'triangles': book_tris,
            'bounds': {'min': book_lo, 'max': book_hi},
            'materials': [material.name],
            'source': 'KIT_zsml_book_row',
        },
    }
    entries.update(batch_entries)
    entries.update(outer_entries)
    entries.update(panel_entries)
    write_registry(out, entries)

    if not args.no_catalog:
        shots = [('zsml_stack_tall', 1, (3.6, 2.0, 5.6), (0.0, 1.45, 0.0))]
        shots += [('zsml_book_row', v, (0.55, 0.28, 0.95), (0.0, 0.13, 0.0)) for v in BOOK_VARIANTS]
        shots += interior_shots()
        shots += outer_shots()
        render_catalog(out, shots)

    print(json.dumps({'atlas': atlas_stats, 'stackTriangles': stack_tris, 'bookTriangles': book_tris,
                      'batchTriangles': {name: entry['triangles'] for name, entry in batch_entries.items()},
                      'outerTriangles': {name: entry['triangles'] for name, entry in outer_entries.items()},
                      'panelTriangles': {name: entry['triangles'] for name, entry in panel_entries.items()}},
                     ensure_ascii=False), flush=True)


# ══ W-007 第二批：内部程序化件 8 件（zsml-inner8，2026-12-09）═════════════
# 依据：docs/world/规格-中山纪念图书馆.md §2.1–2.2 + 实拍
#   reading-main.jpg（地板暖黄橡木大板 + 深棕清晰接缝；平顶嵌筒灯）
#   interior-stairs.jpg（圆柱深灰金属横向分缝；台阶木踏面/白踢面；
#     无框玻璃栏板 + 木扶手；幕墙深色细框横向分格；灰底竖排字立牌）
# 全部顶点色、零贴图（本批都是纯色件，不吃 materialFor() 的 COLOR_0/贴图互斥坑）。
# 硬约束：kit_category 必须显式 'ground'（名字里没有 ground 关键词，
# category_of() 会误判 street → 预算错成 500），publish() 已带 category 参数。
# 自定义面（surface()）绕向规则（design 空间 y-up，blender_space 不翻绕向语义）：
#   +Y 面（朝上）四边形按 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)；−Y 面（朝下）相反；
#   圆环顶点 θ 递增排列的多边形法线朝 −Y（朝下），反排朝 +Y；
#   圆柱侧面四边形 (i_low, i_high, j_high, j_low) 法线朝外。

FLOOR_BUDGET = 60        # ① 浅黄木地板：大板 0.9×0.15 m，接缝清晰
CEILING_BUDGET = 80      # ② 平顶 + 嵌入式筒灯（暖白，间距约 2.5 m）
COL_BUDGET = 600         # ③ 银灰金属包覆圆柱 φ0.8 m，通高 2 层，横向分缝
STAIR_BUDGET = 500       # ④ 大台阶 4 m 宽 × 20 级，木踏面 + 白踢面
RAILING_BUDGET = 120     # ⑤ 无框玻璃栏板 + 木扶手
CURTAIN_BUDGET = 200     # ⑥ 落地玻璃幕墙，深色细框，横向分格
LOCKER_BUDGET = 200      # ⑦ 存包柜 6×4 格，灰色金属
SIGN_BUDGET = 40         # ⑧ 立式指示牌，灰底白字（顶点色示意，不写字）

# ① 地板：模数 1.8×1.2 m（板长 0.9×2、板宽 0.15×8），错缝铺贴
FLOOR_TILE = (1.8, 1.2)
FLOOR_THICK = 0.02
FLOOR_SEAM_W = 0.008                       # 接缝条宽（贴在板面上方的深色细条）
FLOOR_WOOD = 0xC9A469                      # 板面：实拍暖黄橡木
FLOOR_EDGE = 0xA9895B                      # 板侧/底箱（模数边缘看到的板厚）
FLOOR_SEAM_COL = 0x8F6C44                  # 接缝：实拍深棕缝

# ② 天花：模数 2.5 m 一块一个灯（间距 2.5 m）
CEILING_TILE = 2.5
CEILING_T = 0.06
CEILING_WHITE = 0xF1EDE6
SPOT_TRIM = 0x4A4741                       # 筒灯饰圈
SPOT_GLOW = 0xFFF3DC                       # 暖白发光片

# ③ 圆柱：φ0.8 m、通高 6.0 m（按 3.0 m 层高 ×2 估；规格未给层高数值）
COL_R = 0.40
COL_H = 6.0
COL_SEG = 16
COL_SEAM_PITCH = 1.0                       # 横向分缝间距
COL_METAL = 0x6B7178                       # 实拍深灰金属（规格写「银灰」，实拍偏深）
COL_SEAM_COL = 0x3B3F44

# ④ 大台阶：4 m 宽 × 20 级，踏面深 0.30、踢面高 0.155 → 总升 3.1 m、总进深 6.0 m
STAIR_W = 4.0
STAIR_STEPS = 20
STAIR_RISE = 0.155
STAIR_TREAD = 0.30
STAIR_WOOD = 0xC58447                      # 实拍踏面：暖橙棕木
STAIR_WHITE = 0xF1EFEA                     # 实拍踢面：白
STAIR_SIDE = 0xE8E5DF                      # 实拍侧板：白

# ⑤ 栏板：1.6 m 一段，无框玻璃 + 木扶手 + 底部金属槽
RAIL_LEN = 1.6
RAIL_GLASS = 0xBCCBD6
RAIL_WOOD = 0x8A5427                       # 实拍扶手偏暖橙棕、规格写「深色」→ 取中
RAIL_SHOE = 0x3B3F44

# ⑥ 幕墙：一个分格单元 3.0×3.6 m，横向分格（2 道横栊）+ 竖梃
WALL_W, WALL_H = 3.0, 3.6
WALL_GLASS = 0xA9BECB
WALL_FRAME = 0x3E4348

# ⑦ 存包柜：6×4 格，每格 0.32 m
LOCK_COLS, LOCK_ROWS, LOCK_CELL = 6, 4, 0.32
LOCK_BODY = 0x7E858C
LOCK_PLINTH = 0x565C63
LOCK_DOOR = 0x99A0A7
LOCK_SEAM = 0x4E545B
LOCK_SLOT = 0x2E3237                       # 每行门顶的投包口/拉手暗条

# ⑧ 立式指示牌：灰底 + 两列竖排「白字」色条（不写字）
SIGN_W, SIGN_H = 0.52, 1.48
SIGN_PANEL = 0x8D939A
SIGN_TEXT = 0xF5F5F3


def _ring(radius: float, y: float, segments: int) -> list:
    """水平圆环顶点（design 空间 y-up）；θ 递增排列的多边形法线朝 −Y。"""
    return [(radius * math.cos(2 * math.pi * k / segments), y,
             radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]


def _cylinder_side_faces(segments: int) -> list:
    """侧面四边形 (i_low, i_high, j_high, j_low)，法线朝外；顶点 = 低环+高环。"""
    seg = segments
    return [(k, seg + k, seg + (k + 1) % seg, (k + 1) % seg) for k in range(seg)]


def floor_mesh() -> KitMesh:
    """① 浅黄木地板模数 1.8×1.2 m。板 0.9×0.15 m 错缝铺贴，接缝 = 板面上方
    8 mm 深棕细条（纵缝 7 条 + 横缝 12 处，横缝比纵缝高 0.5 mm 防共面闪烁）。

    52 三角：底箱 12 + 板面 2 + 纵缝 14 + 横缝 24（预算 60）。
    """
    w, d = FLOOR_TILE
    mesh = KitMesh()
    mesh.box((0.0, FLOOR_THICK / 2, 0.0), (w, FLOOR_THICK, d), FLOOR_EDGE)
    top = FLOOR_THICK + 0.001
    # 整块板面（同一木色，缝用细条盖出来，不逐板建盒）
    mesh.surface([(-w / 2, top, -d / 2), (-w / 2, top, d / 2),
                  (w / 2, top, d / 2), (w / 2, top, -d / 2)],
                 [(0, 1, 2, 3)], FLOOR_WOOD)
    rows = int(round(d / 0.15))  # 0.15 m 板宽 → 8 行
    row_w = d / rows
    y_long = top + 0.0005
    y_cross = top + 0.0010
    # 纵缝（板与板之间的长缝，沿 X 通长）
    for k in range(1, rows):
        z = -d / 2 + k * row_w
        mesh.surface([(-w / 2, y_long, z - FLOOR_SEAM_W / 2), (-w / 2, y_long, z + FLOOR_SEAM_W / 2),
                      (w / 2, y_long, z + FLOOR_SEAM_W / 2), (w / 2, y_long, z - FLOOR_SEAM_W / 2)],
                     [(0, 1, 2, 3)], FLOOR_SEAM_COL)
    # 横缝（板端头）：偶数行接缝在 x=0，奇数行错缝到 x=±0.45（错缝 0.45 = 半板长）
    half = w / 4
    for k in range(rows):
        z0 = -d / 2 + k * row_w + FLOOR_SEAM_W
        z1 = -d / 2 + (k + 1) * row_w - FLOOR_SEAM_W
        joints = (0.0,) if k % 2 == 0 else (-half, half)
        for x in joints:
            mesh.surface([(x - FLOOR_SEAM_W / 2, y_cross, z0), (x - FLOOR_SEAM_W / 2, y_cross, z1),
                          (x + FLOOR_SEAM_W / 2, y_cross, z1), (x + FLOOR_SEAM_W / 2, y_cross, z0)],
                         [(0, 1, 2, 3)], FLOOR_SEAM_COL)
    return mesh


def ceiling_mesh() -> KitMesh:
    """② 平顶模数 2.5×2.5 m + 居中 1 只嵌入式筒灯（8 段饰圈 + 暖白发光片，
    都朝下 —— 天花在头顶，房间在 −Y）。34 三角：顶板 12 + 饰圈 16 + 发光片 6。"""
    tile = CEILING_TILE
    mesh = KitMesh()
    mesh.box((0.0, CEILING_T / 2, 0.0), (tile, CEILING_T, tile), CEILING_WHITE)
    outer = _ring(0.10, -0.002, 8)
    inner = _ring(0.062, -0.002, 8)
    ring_faces = [(k, (k + 1) % 8, 8 + (k + 1) % 8, 8 + k) for k in range(8)]
    mesh.surface(outer + inner, ring_faces, SPOT_TRIM)
    mesh.surface(_ring(0.062, -0.004, 8), [tuple(range(8))], SPOT_GLOW)
    return mesh


def column_mesh() -> KitMesh:
    """③ 通高金属包覆圆柱 φ0.8 m × 6.0 m，横向分缝每 1.0 m 一道（凸 4 mm 细环）。

    220 三角：筒身 16 段 32 + 顶/底盖 28 + 5 道缝环 160（预算 600）。
    """
    seg = COL_SEG
    mesh = KitMesh()
    low = _ring(COL_R, 0.0, seg)
    high = _ring(COL_R, COL_H, seg)
    mesh.surface(low + high, _cylinder_side_faces(seg), COL_METAL)
    mesh.surface(low, [tuple(range(seg))], COL_SEAM_COL)              # 底盖朝下
    mesh.surface(high, [tuple(range(seg - 1, -1, -1))], COL_METAL)    # 顶盖朝上
    for band in range(1, int(round(COL_H / COL_SEAM_PITCH))):
        y = band * COL_SEAM_PITCH
        b0 = _ring(COL_R + 0.004, y - 0.01, seg)
        b1 = _ring(COL_R + 0.004, y + 0.01, seg)
        mesh.surface(b0 + b1, _cylinder_side_faces(seg), COL_SEAM_COL)
    return mesh


def stair_mesh() -> KitMesh:
    """④ 大台阶：20 级 ×（踏面 0.30 深 + 踢面 0.155 高），4 m 宽，整体实心剖面。

    用「踢面竖板 + 踏面横板 + 两侧实心轮廓」三组面拼（不逐级建盒）：
    160 三角 = 踢面 20×2 + 踏面 20×2 + 两侧 42 点轮廓 2×40（预算 500）。
    """
    h, d, n, w = STAIR_RISE, STAIR_TREAD, STAIR_STEPS, STAIR_W
    z0, z1 = -w / 2, w / 2
    mesh = KitMesh()
    risers, treads = [], []
    for i in range(n):
        x, y0, y1 = i * d, i * h, (i + 1) * h
        # 踢面：x=x_i 处的竖板，法线朝 −X（爬楼方向迎面）
        risers += [(x, y0, z0), (x, y0, z1), (x, y1, z1), (x, y1, z0)]
        # 踏面：y=y_i 处的横板，法线朝 +Y
        treads += [(x, y1, z0), (x, y1, z1), (x + d, y1, z1), (x + d, y1, z0)]
    mesh.surface(risers, [tuple(range(4 * i, 4 * i + 4)) for i in range(n)], STAIR_WHITE)
    mesh.surface(treads, [tuple(range(4 * i, 4 * i + 4)) for i in range(n)], STAIR_WOOD)
    # 侧板实心轮廓（含背面竖边，闭合到起点）
    profile = [(0.0, 0.0)]
    for i in range(n):
        profile += [(i * d, (i + 1) * h), ((i + 1) * d, (i + 1) * h)]
    profile += [(n * d, 0.0)]
    side0 = [(px, py, z0) for px, py in profile]                 # 轮廓原序 → 法线 −Z
    side1 = [(px, py, z1) for px, py in reversed(profile)]       # 反序 → 法线 +Z
    mesh.surface(side0, [tuple(range(len(profile)))], STAIR_SIDE)
    mesh.surface(side1, [tuple(range(len(profile)))], STAIR_SIDE)
    return mesh


def railing_mesh() -> KitMesh:
    """⑤ 无框玻璃栏板一段 1.6 m：底槽 + 玻璃板（上下端伸进槽/扶手内防共面）
    + 木扶手。36 三角。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.03, 0.0), (RAIL_LEN, 0.06, 0.10), RAIL_SHOE)
    # 玻璃宽 1.59（端面缩进底槽 5 mm）、高 y 0.05–1.06（底进槽、顶进扶手实体）
    mesh.box((0.0, 0.555, 0.0), (RAIL_LEN - 0.01, 1.01, 0.016), RAIL_GLASS)
    mesh.box((0.0, 1.0775, 0.0), (RAIL_LEN + 0.06, 0.055, 0.055), RAIL_WOOD)
    return mesh


def curtain_mesh() -> KitMesh:
    """⑥ 落地玻璃幕墙分格单元 3.0×3.6 m：玻璃芯 + 深色细框
    （下槛/上樘 0.10 厚最凸，边梃/中梃 0.08，横栊 0.07 逐层内退防共面）。
    108 三角：玻璃 12 + 框 8 件×12（预算 200）。"""
    mesh = KitMesh()
    # 玻璃四周缩进框料内 1 cm（x ±1.47 / y 0.07–3.53），端面全藏在框料实体里防共面
    mesh.box((0.0, WALL_H / 2, 0.0), (WALL_W - 0.06, WALL_H - 0.14, 0.012), WALL_GLASS)
    mesh.box((0.0, 0.04, 0.0), (WALL_W + 0.06, 0.08, 0.10), WALL_FRAME)
    mesh.box((0.0, WALL_H - 0.04, 0.0), (WALL_W + 0.06, 0.08, 0.10), WALL_FRAME)
    for x in (-WALL_W / 2 + 0.03, -0.5, 0.5, WALL_W / 2 - 0.03):
        mesh.box((x, WALL_H / 2, 0.0), (0.06 if abs(x) > 1.0 else 0.05, WALL_H - 0.08, 0.08), WALL_FRAME)
    for y in (WALL_H / 3, 2 * WALL_H / 3):
        mesh.box((0.0, y, 0.0), (WALL_W - 0.12, 0.05, 0.07), WALL_FRAME)
    return mesh


def locker_mesh() -> KitMesh:
    """⑦ 存包柜 6×4 格（每格 0.32 m，柜体 1.92×1.28×0.45 + 踢脚）：门面整板，
    5 竖缝 + 3 横缝 + 每行门顶投包口暗条分出 24 格。180 三角（预算 200）。

    门/缝/条 z 向逐层外凸（0.216–0.236 / 0.2365–0.2425 / 0.2385–0.2445）防共面。
    """
    w = LOCK_COLS * LOCK_CELL
    h = LOCK_ROWS * LOCK_CELL
    body_cy = 0.10 + h / 2
    mesh = KitMesh()
    mesh.box((0.0, body_cy, 0.0), (w, h, 0.45), LOCK_BODY)
    mesh.box((0.0, 0.05, 0.0), (w - 0.08, 0.10, 0.40), LOCK_PLINTH)
    mesh.box((0.0, body_cy, 0.226), (w - 0.01, h - 0.02, 0.02), LOCK_DOOR)
    for col in range(1, LOCK_COLS):
        x = -w / 2 + col * LOCK_CELL
        mesh.box((x, body_cy, 0.2395), (0.008, h, 0.006), LOCK_SEAM)
    for row in range(1, LOCK_ROWS):
        mesh.box((0.0, 0.10 + row * LOCK_CELL, 0.2395), (w, 0.008, 0.006), LOCK_SEAM)
    for row in range(LOCK_ROWS):
        mesh.box((0.0, 0.10 + (row + 1) * LOCK_CELL - 0.06, 0.2415),
                 (w - 0.02, 0.012, 0.006), LOCK_SLOT)
    return mesh


def sign_mesh() -> KitMesh:
    """⑧ 立式指示牌：灰底牌体落地 + 两列竖排白条示意「存包取书柜」字样
    （顶点色，不写字）。36 三角（预算 40）。"""
    mesh = KitMesh()
    mesh.box((0.0, SIGN_H / 2, 0.0), (SIGN_W, SIGN_H, 0.04), SIGN_PANEL)
    for x in (-0.075, 0.075):
        mesh.box((x, 1.02, 0.0235), (0.075, 0.50, 0.006), SIGN_TEXT)
    return mesh


# publish() 的 reference 是（三角预算, 期望 min, 期望 max），bounds 容差 2 cm；
# 期望 bounds 按上面各 build 函数的设计尺寸解析算出。
INTERIOR_BUILDERS = (
    ('zsml_floor_wood', FLOOR_BUDGET, floor_mesh, 0.35,
     (-0.9, 0.0, -0.6), (0.9, 0.022, 0.6)),
    ('zsml_ceiling_spot', CEILING_BUDGET, ceiling_mesh, 0.9,
     (-CEILING_TILE / 2, -0.004, -CEILING_TILE / 2), (CEILING_TILE / 2, CEILING_T, CEILING_TILE / 2)),
    ('zsml_atrium_col', COL_BUDGET, column_mesh, 0.45,
     (-(COL_R + 0.004), 0.0, -(COL_R + 0.004)), (COL_R + 0.004, COL_H, COL_R + 0.004)),
    ('zsml_stair_big', STAIR_BUDGET, stair_mesh, 0.6,
     (0.0, 0.0, -STAIR_W / 2), (STAIR_STEPS * STAIR_TREAD, STAIR_STEPS * STAIR_RISE, STAIR_W / 2)),
    ('zsml_railing_glass', RAILING_BUDGET, railing_mesh, 0.25,
     (-(RAIL_LEN + 0.06) / 2, 0.0, -0.05), ((RAIL_LEN + 0.06) / 2, 1.105, 0.05)),
    ('zsml_curtain_wall', CURTAIN_BUDGET, curtain_mesh, 0.2,
     (-(WALL_W + 0.06) / 2, 0.0, -0.05), ((WALL_W + 0.06) / 2, WALL_H, 0.05)),
    ('zsml_locker', LOCKER_BUDGET, locker_mesh, 0.5,
     (-LOCK_COLS * LOCK_CELL / 2, 0.0, -0.225),
     (LOCK_COLS * LOCK_CELL / 2, 0.10 + LOCK_ROWS * LOCK_CELL, 0.2445)),
    ('zsml_sign_stand', SIGN_BUDGET, sign_mesh, 0.6,
     (-SIGN_W / 2, 0.0, -0.02), (SIGN_W / 2, SIGN_H, 0.0265)),
)


def build_interior_batch(out) -> dict:
    """构建 W-007 的 8 件内部件（各 1 个变体，顶点色、无贴图，category=ground）。

    out 给了就顺路导出 GLB（export_glb 只导本模块对象）。返回 registry 条目。
    """
    entries = {}
    for module, budget, builder, roughness, lo, hi in INTERIOR_BUILDERS:
        builder().publish(module, 1, 'ground', (budget, list(lo), list(hi)),
                          fits='', roughness=roughness)
        obj = bpy.data.objects[f'{module}__v1']
        obj.data.calc_loop_triangles()
        tris = len(obj.data.loop_triangles)
        lo_actual, hi_actual = author_bounds(obj.data)
        entry = {
            'category': 'ground',
            'fits': [],
            'budget': budget,
            'preview': f'catalog/{module}.png',
            'variants': 1,
            'triangles': tris,
            'bounds': {'min': lo_actual, 'max': hi_actual},
            'materials': [slot.material.name for slot in obj.material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        if out is not None:
            entry['file'] = export_glb(out, module, (1,))
        entries[module] = entry
    return entries


def interior_shots() -> list:
    """8 件新模块的 catalog 机位（design 空间 y-up，render_catalog 会转 blender）。"""
    return [
        ('zsml_floor_wood', 1, (1.1, 2.4, 1.1), (0.0, 0.0, 0.0)),
        ('zsml_ceiling_spot', 1, (1.3, -2.9, 1.3), (0.0, 0.03, 0.0)),
        ('zsml_atrium_col', 1, (5.6, 3.0, 6.6), (0.0, 3.0, 0.0)),
        ('zsml_stair_big', 1, (-3.0, 4.2, 5.6), (3.0, 1.3, 0.0)),
        ('zsml_railing_glass', 1, (1.5, 1.1, 1.7), (0.0, 0.6, 0.0)),
        ('zsml_curtain_wall', 1, (2.8, 2.0, 4.8), (0.0, 1.7, 0.0)),
        ('zsml_locker', 1, (1.7, 1.15, 2.5), (0.0, 0.75, 0.0)),
        ('zsml_sign_stand', 1, (1.0, 1.0, 1.6), (0.0, 0.85, 0.0)),
    ]


# ══ W-008 第三批：外观 7 件 + 儿童区 3 件（zsml-outer10，2026-12-09）═════════
# 依据 docs/world/规格-中山纪念图书馆.md §3 第二批/第三批 + 实拍：
#   exterior-2024.jpg（百叶幕墙 / 石材基座 / 入口挑檐）   aerial-202609.jpg（屋顶花园 / 广场铺装）
#   exterior-1.jpg（耐候钢指示牌 + 总平面图）             interior/children-07.jpg（儿童区）
# 全部顶点色、零贴图（kit-gltf.ts materialFor()：有 COLOR_0 走顶点色材质，本批不需要贴图）。
# kit_category 显式写（facade/structure/roof/ground/street——export_kit 的类别默认预算
# facade 1200 / structure 1200 / roof 800 / ground 600 / street 500 不适用于本批，
# budget 一律写规格值，直接放在 build_outer_batch 生成的 registry 条目里，与 W-007 同法）。
# GLB 落目录：外观件按类别目录（facade/…），儿童区按 W-004 约定 interior/
# （kit-registry.test.ts 对 zsml_ 前缀放行 interior/）。
#
# 绕向规则（design 空间 y-up；面法线 = (B−A)×(C−A)，three.js FrontSide 会剔除背面）：
#   +Y 水平面 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)；−Y 相反；
#   +Z 竖直面 (x0,y0)→(x1,y0)→(x1,y1)→(x0,y1)；−X 竖直面 (y0,z−)→(y0,z+)→(y1,z+)→(y1,z−)；
#   弧段板（顶点 = 内弧 0..n + 外弧 n+1..2n+1）朝上：(i, i+1, n+2+i, n+1+i)；
#   竖向弧墙（顶点 = 低弧 0..n + 高弧 n+1..2n+1）朝外：(i, n+1+i, n+2+i, i+1)，朝内反排；
#   弧起点径向端板（顶点 [内低,内高,外低,外高]）朝 −θ：(1,3,2,0)；弧终点朝 +θ：(0,2,3,1)。

LOUVER_BUDGET = 300        # ① 深灰近黑横向百叶幕墙单元（一层一道，可平铺）
PODIUM_BUDGET = 400        # ② 白/浅灰石材基座两层 + 横向长窗带
CURVE_BUDGET = 250         # ③ 圆弧转角（1/4 圆柱角部，R 4.0 m）
ROOF_BUDGET = 600          # ④ 屋顶花园（草坪/种植池/灌木/光伏阵列）
ENTRANCE_BUDGET = 200      # ⑤ 入口（石材框 + 深色玻璃门 + 木色挑檐）
PLAZA_BUDGET = 300         # ⑥ 浅灰花岗岩广场铺装 + 长条树池
CORTEN_BUDGET = 100        # ⑦ 锈红色耐候钢指示牌（带总平面图）
CHILD_STACK_BUDGET = 350   # ⑧ 白色弧形书架（转角半径 1.5 m，6 层）
CHILD_BOOK_BUDGET = 12     # ⑨ 儿童大开本彩色书脊块
CHILD_FLOOR_BUDGET = 60    # ⑩ 米色瓷砖 + 橙色菱形拼块

# ① 百叶幕墙：单元 3.0×1.2 m（X 向两端是竖梃中线，可平铺；Y 向一层一道）
LOUVER_W, LOUVER_H = 3.0, 1.2
LOUVER_DARK = 0x30353A      # 百叶：实拍阳面中灰、阴面近黑，取中间深灰
CURTAIN_GLASS = 0x6E8499    # 百叶背后玻璃：实拍蓝灰（天光反射）
FRAME_DARK = 0x3A3F44       # 竖梃 / 底梁

# ② 石材基座：平面 6.0×2.4 m，两层每层 3.7 m，总高 7.54 m（含压顶）
PODIUM_W, PODIUM_D, PODIUM_STOREY = 6.0, 2.4, 3.7
STONE_WHITE = 0xDDD9D2      # 一层石材：实拍白偏暖
STONE_GREY = 0xD6D2CB       # 二层石材：略灰一档
STONE_JOINT = 0xBDB9B1      # 石材横缝 / 层间揭线
STONE_COPING = 0xC8C4BC     # 顶部压顶
RIBBON_GLASS = 0x46505A     # 横向长窗带：深灰蓝玻璃

# ③ 圆弧转角：R 4.0 m、16 段、高 6.0 m，弧占 +X+Z 象限（两平面侧壁贴直墙段）
CURVE_R, CURVE_H, CURVE_SEG = 4.0, 6.0, 16

# ④ 屋顶花园：6×6 m 模块
LAWN_GREEN = 0x4E7A3A       # 草坪
PLANTER_DARK = 0x3A3430     # 深色种植池（实拍深灰褐）
SHRUB_GREENS = (0x5C8A44, 0x6E9A50, 0x47702F)
PV_BLUE = 0x24406E          # 光伏板：实拍深蓝
PV_POST = 0x4A5058
SKYLIGHT_GLASS = 0x9FC4D8   # 屋顶天窗蓝玻璃
ROOF_PAVE = 0xC5C3BE        # 屋面走道 / 转角顶盖
BOLLARD_WHITE = 0xE8E5DF

# ⑤ 入口：门洞 3.4 m 宽，总高 4.7 m（含横梁），挑檐木色
ENTRANCE_STONE = 0xDDD9D2
ENTRANCE_GLASS = 0x2C343C   # 深色玻璃门
ENTRANCE_MULLION = 0x1E242A
CANOPY_WOOD = 0xB98A5A      # 挑檐底板木色（实拍檐口暖木色）
ENTRANCE_STEP = 0xC8C4BC

# ⑥ 广场铺装：6×6 m 模块，1.5 m 分格
PLAZA_PAVE = 0xC9C7C2       # 浅灰花岗岩
PLAZA_JOINT = 0xA9A6A0      # 分格缝
PLAZA_BAND = 0xB3B0AA       # 深一档石材带
POOL_DARK = 0x3C3A36        # 长条树池池壁
SOIL_BROWN = 0x4A3E30
GRAVEL_GREY = 0x8F8578
TRUNK_BROWN = 0x6B5236
CANOPY_GREEN = 0x4E6E32

# ⑦ 耐候钢指示牌：牌体 1.7×1.3 m，正面总平面图（浅图版 + 路径线 + 红点）
CORTEN = 0x9A5433           # 锈红耐候钢（实拍 exterior-1.jpg）
CORTEN_DARK = 0x6E3A24
MAP_CREAM = 0xD8CFC0        # 刻出的总平面图浅色版
MAP_LINE = 0x7A4530
MARK_RED = 0xC23B2A

# ⑧ 弧形书架：背板 R 1.5 m / 前缘 R 1.82 m（进深 0.32），弧 60°–120°（凸向 +Z），
#    6 层：层板 y = 0.08 + k×0.37（0.08/0.45/0.82/1.19/1.56/1.93/2.30，共 7 块板）
CHILD_R_BACK, CHILD_R_FRONT = 1.5, 1.82
CHILD_R_PLINTH = 1.44
CHILD_ARC = (60.0, 120.0)
CHILD_SEG = 12
CHILD_LEVELS = 6
CHILD_H_BOTTOM, CHILD_H_TOP = 0.08, 2.30
CHILD_TIER = (CHILD_H_TOP - CHILD_H_BOTTOM) / CHILD_LEVELS   # 0.37
CHILD_WHITE = 0xF2F0EB
CHILD_PLINTH_COL = 0xD8D5CF

# ⑨ 儿童书：比成人书大（0.46×0.34×0.25 vs 0.378×0.26×0.20），正面 3 条色条
CHILD_BOOK_W, CHILD_BOOK_H, CHILD_BOOK_D = 0.46, 0.34, 0.25
CHILD_BOOK_COLS = (0xC94F3D, 0xE0A02F, 0x3E7AA8)   # 实拍红 / 橙 / 蓝系
CHILD_BOOK_PAGE = 0xE8E2D4
CHILD_BOOK_SIDE = 0x7A4530

# ⑩ 儿童区地砖：1.8×1.8 m 模数 = 3×3 块 0.6 m 米色砖 + 4 块橙色菱形（对角线 = 砖宽）
CHILD_FLOOR_SIZE = 1.8
CHILD_TILE_SIZE = 0.6
CHILD_TILE_COL = 0xD9CDB8
CHILD_GROUT_COL = 0xB5A88F
CHILD_DIAMOND_COL = 0xD97B2E
CHILD_DIAMOND_CELLS = ((-0.6, -0.6), (0.6, -0.6), (0.0, 0.0), (-0.6, 0.6))


def _arc(radius: float, y: float, start_deg: float, end_deg: float, segments: int) -> list:
    """水平弧段顶点（design 空间 y-up），segments+1 个点，θ 从 start 到 end 递增。"""
    return [(radius * math.cos(math.radians(start_deg + (end_deg - start_deg) * k / segments)), y,
             radius * math.sin(math.radians(start_deg + (end_deg - start_deg) * k / segments)))
            for k in range(segments + 1)]


def louver_mesh() -> KitMesh:
    """① 深灰近黑横向百叶幕墙单元 3.0×1.2 m（一层一道、可平铺）：倾斜百叶板
    （外低内仰雨水坡向）+ 背后玻璃 + 两端竖梃 + 底梁/顶收边。
    72 三角 = 玻璃 12 + 百叶斜板 12 + 竖梃 2×12 + 底梁 12 + 顶收边 12（预算 300）。"""
    w, h = LOUVER_W, LOUVER_H
    mesh = KitMesh()
    mesh.box((0.0, h / 2, -0.06), (w - 0.14, h - 0.06, 0.02), CURTAIN_GLASS)
    # 百叶斜板：底缘 z 0.10–0.26（y 0.62），顶缘后收 0.04（y 1.06）→ 外低内仰
    low = [(-w / 2, 0.62, 0.10), (w / 2, 0.62, 0.10), (w / 2, 0.62, 0.26), (-w / 2, 0.62, 0.26)]
    high = [(-w / 2, 1.06, 0.06), (w / 2, 1.06, 0.06), (w / 2, 1.06, 0.22), (-w / 2, 1.06, 0.22)]
    mesh.surface(low + high, [(0, 1, 2, 3), (4, 7, 6, 5), (3, 2, 6, 7),
                              (1, 0, 4, 5), (1, 5, 6, 2), (0, 3, 7, 4)], LOUVER_DARK)
    for x in (-w / 2 + 0.03, w / 2 - 0.03):
        mesh.box((x, h / 2, 0.02), (0.06, h, 0.16), FRAME_DARK)
    mesh.box((0.0, 0.07, 0.02), (w - 0.14, 0.14, 0.12), FRAME_DARK)
    mesh.box((0.0, h - 0.03, 0.02), (w - 0.14, 0.06, 0.10), FRAME_DARK)
    return mesh


# ── ①b 贴图平面百叶（zsml_facade_louver_panel，W-018）────────────────────
# 把立体百叶（72 三角）换成 3.0×1.2 m 平面 + 条纹贴图（2 三角），观感靠贴图明暗代替凹凸。
# **必须无 COLOR_0**：kit-gltf#materialFor 在几何带顶点色时丢 GLB 贴图（见模块 docstring）。
# 贴图横纵各向异性：U 沿 3.0 m 宽平铺、V 沿 1.2 m 高一道（5 条百叶）。
PANEL_BUDGET = 2
PANEL_TEX_W, PANEL_TEX_H = 256, 128
PANEL_BANDS = 5                    # 一道 1.2 m 内 5 条百叶（≈0.24 m 一条，与旧立体百叶节奏一致）
PANEL_DEPTH = 0.02                 # 薄板厚度（贴外墙面，正面朝外）


def _louver_band_rgb(row: int, col: int) -> tuple:
    """生成 zsml-louver-band.png 的单像素（sRGB 0..255）。

    底色 LOUVER_DARK #30353A；一道 1.2 m 内 5 条百叶，每条：上缘提亮（受光叶片顶面）、
    下缘压暗（叶下阴影 + 叶间缝）。横向（col）加极轻的竖向梃分格微差，避免完全平涂。
    """
    base = ((LOUVER_DARK >> 16) & 0xFF, (LOUVER_DARK >> 8) & 0xFF, LOUVER_DARK & 0xFF)
    band_px = PANEL_TEX_H / PANEL_BANDS
    phase = (row % band_px) / band_px          # 0..1，一条百叶内从上到下
    # 亮度系数：顶 0.15 提亮到 +38%，中段回落，底 0.85 压到 −45%（叶下阴影/缝）
    if phase < 0.18:
        gain = 0.38 * (1.0 - phase / 0.18)     # 上缘亮
    elif phase > 0.82:
        gain = -0.45 * ((phase - 0.82) / 0.18)  # 下缘暗
    else:
        gain = 0.06 * math.sin(math.pi * (phase - 0.18) / 0.64)  # 中段轻微弧面高光
    # 竖向梃分格：每 1/4 宽一条极细暗线（模拟竖梃，几乎不可见，只为打破平涂）
    mullion = -0.10 if (col % (PANEL_TEX_W // 4)) < 2 else 0.0
    factor = 1.0 + gain + mullion
    return tuple(max(0, min(255, int(round(c * factor)))) for c in base)


def save_louver_band(path: Path) -> dict:
    """Blender 内生成条纹贴图 PNG（256×128），底色 LOUVER_DARK，横向 5 道百叶明暗。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    rgba = np.ones((PANEL_TEX_H, PANEL_TEX_W, 4), dtype=np.float32)
    for row in range(PANEL_TEX_H):
        # Blender 像素行 0 = 图像底部；这里按图像顶部算相位，写入时翻转
        src_row = PANEL_TEX_H - 1 - row
        for col in range(PANEL_TEX_W):
            r, g, b = _louver_band_rgb(src_row, col)
            rgba[row, col, :3] = (r / 255.0, g / 255.0, b / 255.0)
    generated = bpy.data.images.new('zsml-louver-band-generated', PANEL_TEX_W, PANEL_TEX_H, alpha=False)
    generated.pixels.foreach_set(rgba.ravel())
    generated.filepath_raw = str(path)
    generated.file_format = 'PNG'
    generated.save()
    bpy.data.images.remove(generated)
    stats = {'bytes': path.stat().st_size, 'width': PANEL_TEX_W, 'height': PANEL_TEX_H,
             'bands': PANEL_BANDS}
    print(f'louver band → {path} ({stats["bytes"]} bytes) {PANEL_TEX_W}×{PANEL_TEX_H}, '
          f'{PANEL_BANDS} 道百叶', flush=True)
    return stats


def load_louver_band(path: Path):
    image = bpy.data.images.load(str(path), check_existing=False)
    image.name = 'zsml-louver-band'
    image.colorspace_settings.name = 'sRGB'
    image.pack()
    return image


def louver_panel_material(image):
    """**不建顶点色**：base color 只接贴图，导出的 GLB 才不会有 COLOR_0（见 materialFor 硬约束）。"""
    name = 'CityKit_ZsmlLouverBand'
    material = bpy.data.materials.get(name)
    if material is not None:
        return material
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    shader = nodes.get('Principled BSDF')
    shader.inputs['Metallic'].default_value = 0.0
    shader.inputs['Roughness'].default_value = 0.62
    uv = nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'
    texture = nodes.new('ShaderNodeTexImage')
    texture.image = image
    texture.interpolation = 'Linear'
    texture.extension = 'REPEAT'
    links.new(uv.outputs['UV'], texture.inputs['Vector'])
    links.new(texture.outputs['Color'], shader.inputs['Base Color'])
    return material


def louver_panel_mesh(material) -> bpy.types.Mesh:
    """3.0×1.2 m 平面（2 三角）+ UV 0..1，正面朝 +Z（与旧 louver 正面同向）。

    **不建颜色属性** —— 见模块 docstring 的 materialFor() 硬约束。
    平面放在 z=PANEL_DEPTH/2，正面在 z=PANEL_DEPTH，与旧 louver 正面 z 0.26 不同：
    旧件是立体（正面凸到 0.26），新件是薄板贴外墙，recipe moduleOrigin 已按薄板改。
    """
    name = 'zsml_facade_louver_panel__v1'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    w, h, d = LOUVER_W, LOUVER_H, PANEL_DEPTH
    z0, z1 = 0.0, d
    verts = [(-w / 2, 0.0, z0), (w / 2, 0.0, z0), (w / 2, h, z0), (-w / 2, h, z0),
             (-w / 2, 0.0, z1), (w / 2, 0.0, z1), (w / 2, h, z1), (-w / 2, h, z1)]
    # 正面(+Z) 2 三角；背面(−Z) 2 三角；四边封口各 2 三角 → 共 12 三角（盒体）。
    # 但预算只给 2 三角：只保留正面 + 背面（两面各 2 三角 = 4 三角，超预算）。
    # 单面平面：只做正面 2 三角（背面朝墙不可见），与旧件"薄板贴外墙"口径一致。
    faces = [(4, 5, 6, 7)]   # 正面 +Z（法线朝外）
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v, False) for v in verts], [], faces)
    mesh.update()

    uv = mesh.uv_layers.new(name='UVMap')
    # 正面四边形 4 个 loop 对应 (4,5,6,7)：左下→右下→右上→左上
    face_uvs = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))
    for polygon in mesh.polygons:
        for loop_index, value in zip(polygon.loop_indices, face_uvs):
            uv.data[loop_index].uv = value

    mesh.materials.append(material)
    return mesh


def podium_mesh() -> KitMesh:
    """② 白/浅灰石材基座两层（每层 3.7 m，总高 7.54 m 含压顶）+ 每层一条横向长窗带
    + 6 根窗间石柱（略凸出玻璃）+ 层间揭线 + 4 道石材横缝。
    264 三角 = 石块 2×12 + 压顶 12 + 窗带 2×12 + 石柱 12×12 + 揭线 12 + 横缝 4×12（预算 400）。"""
    w, d, s = PODIUM_W, PODIUM_D, PODIUM_STOREY
    mesh = KitMesh()
    mesh.box((0.0, s / 2, 0.0), (w, s, d), STONE_WHITE)
    mesh.box((0.0, s * 1.5, 0.0), (w, s, d), STONE_GREY)
    mesh.box((0.0, 2 * s + 0.07, 0.0), (w + 0.12, 0.14, d + 0.12), STONE_COPING)
    mesh.box((0.0, s + 0.07, 0.0), (w + 0.02, 0.06, d + 0.02), STONE_JOINT)   # 层间揭线
    for storey in range(2):
        cy = s / 2 + storey * s
        mesh.box((0.0, cy, d / 2 + 0.005), (5.2, 1.9, 0.03), RIBBON_GLASS)
        for px in (-2.6, -1.56, -0.52, 0.52, 1.56, 2.6):
            mesh.box((px, cy, d / 2 + 0.035), (0.16, 1.94, 0.05), STONE_WHITE)
    for jy in (0.35, 3.2, 4.25, 6.55):   # 石材横缝（避窗带 0.6–2.5 / 4.3–6.2）
        mesh.box((0.0, jy, d / 2 + 0.005), (w + 0.01, 0.03, 0.02), STONE_JOINT)
    return mesh


def corner_mesh() -> KitMesh:
    """③ 圆弧转角：1/4 圆柱实心角部（R 4.0 m，16 段，高 6.0 m，弧占 +X+Z 象限，
    两平面侧壁贴直墙段）+ 每层一道凸出百叶环带（y 1.2–6.0 共 5 道，凸 0.02 m）。
    228 三角 = 弧墙 32 + 平墙 4 + 上下盖 32 + 环带 5×32（预算 250）。"""
    seg, r, h = CURVE_SEG, CURVE_R, CURVE_H
    mesh = KitMesh()
    low = _arc(r, 0.0, 0.0, 90.0, seg)             # 0..seg
    high = _arc(r, h, 0.0, 90.0, seg)              # seg+1..2*seg+1
    mesh.surface(low + high + [(0.0, 0.0, 0.0), (0.0, h, 0.0)],
                 [(i, seg + 1 + i, seg + 2 + i, i + 1) for i in range(seg)]      # 弧墙朝外
                 + [(2 * seg + 2, 2 * seg + 3, seg + 1, 0)]                        # θ=0 平墙朝 −Z
                 + [(2 * seg + 2, seg, 2 * seg + 1, 2 * seg + 3)]                  # θ=90 平墙朝 −X
                 + [tuple(range(seg + 1)) + (2 * seg + 2,)],                       # 底盖朝 −Y
                 CURTAIN_GLASS)
    mesh.surface([(0.0, h, 0.0)] + list(reversed(low)),
                 [tuple(range(seg + 2))], ROOF_PAVE)                               # 顶盖朝 +Y
    for band in range(1, 6):                                                       # 每层一道百叶环带
        y = band * 1.2
        y0, y1 = (y - 0.02, y + 0.06) if band < 5 else (h - 0.08, h)
        b_low = _arc(r + 0.02, y0, 0.0, 90.0, seg)
        b_high = _arc(r + 0.02, y1, 0.0, 90.0, seg)
        mesh.surface(b_low + b_high,
                     [(i, seg + 1 + i, seg + 2 + i, i + 1) for i in range(seg)], LOUVER_DARK)
    return mesh


def roof_garden_mesh() -> KitMesh:
    """④ 屋顶花园 6×6 m 模块：草坪 + 2 座深色种植池（共 5 丛灌木）+ 草坪灌木 3 丛
    + 光伏板阵列（2 行 × 3 列深蓝板 + 中柱）+ 天窗 + 浅灰走道（十字）+ 2 只矮柱灯。
    336 三角 = 草坪 12 + 种植池 24 + 灌木 96 + 光伏板 72 + 立柱 72 + 天窗 12 + 走道 24 + 灯 24
    （预算 600）。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.05, 0.0), (6.0, 0.10, 6.0), LAWN_GREEN)
    mesh.box((-1.6, 0.30, -1.6), (2.0, 0.50, 2.0), PLANTER_DARK)    # A：后左
    mesh.box((1.7, 0.30, 1.7), (1.8, 0.50, 1.8), PLANTER_DARK)      # B：前右
    shrubs = (
        ((-2.1, 0.76, -2.0), (0.50, 0.42, 0.50), 0), ((-1.5, 0.80, -1.4), (0.62, 0.50, 0.62), 1),
        ((-0.95, 0.75, -2.1), (0.44, 0.40, 0.44), 2),                 # 池 A
        ((1.15, 0.78, 1.25), (0.50, 0.46, 0.50), 0), ((2.15, 0.79, 2.1), (0.56, 0.48, 0.56), 2),
        ((-2.55, 0.30, 2.6), (0.55, 0.50, 0.55), 1), ((-0.2, 0.30, -2.7), (0.55, 0.50, 0.55), 1),
        ((2.55, 0.28, -0.55), (0.55, 0.46, 0.55), 2),                 # 草坪
    )
    for center, size, kind in shrubs:
        mesh.box(center, size, SHRUB_GREENS[kind])
    for row_y in (-2.25, -1.45):
        for col_x in (0.65, 1.55, 2.45):
            mesh.box((col_x, 0.42, row_y), (0.80, 0.05, 0.70), PV_BLUE)
            mesh.box((col_x, 0.20, row_y), (0.08, 0.40, 0.08), PV_POST)
    mesh.box((-1.6, 0.14, 1.6), (1.6, 0.08, 1.4), SKYLIGHT_GLASS)
    mesh.box((0.0, 0.11, 0.2), (6.0, 0.02, 0.7), ROOF_PAVE)         # 横走道
    mesh.box((0.0, 0.11, 1.8), (0.7, 0.02, 2.4), ROOF_PAVE)         # 纵走道
    mesh.box((-2.6, 0.25, 0.9), (0.12, 0.50, 0.12), BOLLARD_WHITE)
    mesh.box((2.7, 0.25, 0.9), (0.12, 0.50, 0.12), BOLLARD_WHITE)
    return mesh


def entrance_mesh() -> KitMesh:
    """⑤ 入口：白色石材门框（双柱 0.7×4.2×0.6 + 横梁）+ 深色玻璃门扇（3 竖梃 + 门头横梃
    + 上亮窗）+ 木色挑檐雨棚 + 2 级台阶。144 三角（预算 200）。"""
    mesh = KitMesh()
    for x in (-2.05, 2.05):
        mesh.box((x, 2.1, 0.0), (0.7, 4.2, 0.6), ENTRANCE_STONE)
    mesh.box((0.0, 4.45, 0.0), (4.8, 0.5, 0.6), ENTRANCE_STONE)
    mesh.box((0.0, 1.95, 0.0), (3.36, 3.9, 0.05), ENTRANCE_GLASS)   # 门扇玻璃（缩进柱内 2 cm）
    mesh.box((0.0, 4.06, 0.0), (3.36, 0.24, 0.05), ENTRANCE_GLASS)  # 上亮窗
    for x in (-0.85, 0.0, 0.85):
        mesh.box((x, 1.95, 0.05), (0.06, 3.9, 0.04), ENTRANCE_MULLION)
    mesh.box((0.0, 3.91, 0.05), (3.36, 0.06, 0.04), ENTRANCE_MULLION)
    mesh.box((0.0, 4.42, 0.85), (4.7, 0.18, 1.7), CANOPY_WOOD)
    mesh.box((0.0, 0.05, 0.45), (3.0, 0.10, 0.70), ENTRANCE_STEP)
    mesh.box((0.0, 0.155, 0.24), (3.0, 0.13, 0.32), ENTRANCE_STEP)
    return mesh


def plaza_mesh() -> KitMesh:
    """⑥ 浅灰花岗岩广场铺装 6×6 m 模块（1.5 m 分格缝 + 两条深一档石材带）
    + 长条树池（深色池壁 + 土面 + 碎石带）+ 小树（干 + 方冠）+ 2 丛灌木。
    88 三角 = 底板 12 + 缝 8 + 石材带 4 + 树池 12 + 土 2 + 碎石 2 + 树 24 + 灌木 24（预算 300）。"""
    w = 6.0
    mesh = KitMesh()
    mesh.box((0.0, 0.03, 0.0), (w, 0.06, w), PLAZA_PAVE)
    # 两组缝/带交叉处高度逐层抬高 0.5–1 mm 防共面闪烁（W-007 地板同法）：
    # X 向缝 0.0610 < Z 向缝 0.0615 < X 向带 0.0625 < Z 向带 0.0635
    seams = []
    for z in (-1.5, 1.5):    # 沿 X 通长缝
        seams.append([(-w / 2, 0.0610, z - 0.01), (-w / 2, 0.0610, z + 0.01),
                      (w / 2, 0.0610, z + 0.01), (w / 2, 0.0610, z - 0.01)])
    for x in (-1.5, 1.5):    # 沿 Z 通长缝
        seams.append([(x - 0.01, 0.0615, -w / 2), (x - 0.01, 0.0615, w / 2),
                      (x + 0.01, 0.0615, w / 2), (x + 0.01, 0.0615, -w / 2)])
    mesh.surface([v for quad in seams for v in quad],
                 [tuple(range(4 * i, 4 * i + 4)) for i in range(len(seams))], PLAZA_JOINT)
    mesh.surface([(-w / 2, 0.0625, 1.0), (-w / 2, 0.0625, 1.3), (w / 2, 0.0625, 1.3), (w / 2, 0.0625, 1.0)],
                 [(0, 1, 2, 3)], PLAZA_BAND)
    mesh.surface([(2.2, 0.0635, -w / 2), (2.2, 0.0635, w / 2), (2.5, 0.0635, w / 2), (2.5, 0.0635, -w / 2)],
                 [(0, 1, 2, 3)], PLAZA_BAND)
    mesh.box((0.0, 0.13, -2.2), (4.0, 0.16, 0.9), POOL_DARK)        # 长条树池（埋深 1 cm 防共面）
    mesh.surface([(-1.96, 0.211, -2.61), (-1.96, 0.211, -1.79), (1.96, 0.211, -1.79), (1.96, 0.211, -2.61)],
                 [(0, 1, 2, 3)], SOIL_BROWN)
    mesh.surface([(-1.0, 0.212, -2.45), (-1.0, 0.212, -1.95), (1.0, 0.212, -1.95), (1.0, 0.212, -2.45)],
                 [(0, 1, 2, 3)], GRAVEL_GREY)
    mesh.box((0.0, 0.45, -2.2), (0.14, 0.5, 0.14), TRUNK_BROWN)
    mesh.box((0.0, 1.0, -2.2), (1.0, 0.7, 1.0), CANOPY_GREEN)
    mesh.box((1.9, 0.26, 1.7), (0.55, 0.42, 0.55), SHRUB_GREENS[0])
    mesh.box((-2.1, 0.25, 1.2), (0.50, 0.40, 0.50), SHRUB_GREENS[2])
    return mesh


def corten_mesh() -> KitMesh():
    """⑦ 锈红色耐候钢指示牌：两只撑脚 + 牌体 1.7×1.3×0.07 + 顶压条 + 正面总平面图
    （浅色图版 + 3 道路径线 + 2 个红点标记，逐层外凸 1 mm 防共面）+ 底部说明暗条。
    62 三角 = 脚 24 + 牌体 12 + 压条 12 + 图面 2 + 线 6 + 点 4 + 暗条 2（预算 100）。"""
    mesh = KitMesh()
    for x in (-0.55, 0.55):
        mesh.box((x, 0.07, 0.0), (0.14, 0.14, 0.5), CORTEN_DARK)
    mesh.box((0.0, 0.78, 0.0), (1.7, 1.3, 0.07), CORTEN)
    mesh.box((0.0, 1.45, 0.0), (1.74, 0.06, 0.09), CORTEN_DARK)
    z = 0.0365
    mesh.surface([(-0.72, 0.40, z), (0.72, 0.40, z), (0.72, 1.10, z), (-0.72, 1.10, z)],
                 [(0, 1, 2, 3)], MAP_CREAM)
    # 3 道路径线（轴对齐矩形，x0<x1 保证 +Z 绕向；竖线从横线顶边 y=0.562 起，避免共面重叠）
    rects = [(-0.62, 0.538, 0.30, 0.562), (0.288, 0.562, 0.312, 0.95), (-0.35, 0.968, 0.55, 0.992)]
    verts, faces = [], []
    for x0, y0, x1, y1 in rects:
        start = len(verts)
        verts += [(x0, y0, z + 0.001), (x1, y0, z + 0.001), (x1, y1, z + 0.001), (x0, y1, z + 0.001)]
        faces.append(tuple(range(start, start + 4)))
    mesh.surface(verts, faces, MAP_LINE)
    dots = []
    for dx in (-0.45, 0.42):
        dots += [(dx - 0.03, 0.72, z + 0.002), (dx + 0.03, 0.72, z + 0.002),
                 (dx + 0.03, 0.78, z + 0.002), (dx - 0.03, 0.78, z + 0.002)]
    mesh.surface(dots, [(0, 1, 2, 3), (4, 5, 6, 7)], MARK_RED)
    mesh.surface([(-0.72, 0.22, z), (0.72, 0.22, z), (0.72, 0.30, z), (-0.72, 0.30, z)],
                 [(0, 1, 2, 3)], CORTEN_DARK)
    return mesh


def stack_child_mesh() -> KitMesh:
    """⑧ 白色弧形书架：背板 R 1.5 m / 前缘 R 1.82 m（进深 0.32 m），弧 60°–120°
    （凸向 +Z，转角半径 1.5 m），6 层 7 块弧形层板 + 弧形背板 + 内收踢脚弧板
    + 弧终点/起点径向端板 + 前缘顶饰条。
    244 三角 = 背板 24 + 踢脚 24 + 层板 7×24 + 端板 4 + 顶饰 24（预算 350）。"""
    seg = CHILD_SEG
    a0, a1 = CHILD_ARC
    y0, y1 = CHILD_H_BOTTOM, CHILD_H_TOP
    mesh = KitMesh()
    # 弧形背板（法线朝 +R，站在书架前看得见的面）
    mesh.surface(_arc(CHILD_R_BACK, y0, a0, a1, seg) + _arc(CHILD_R_BACK, y1, a0, a1, seg),
                 [(i, seg + 1 + i, seg + 2 + i, i + 1) for i in range(seg)], CHILD_WHITE)
    # 踢脚（内收 6 cm，法线朝 +R）
    mesh.surface(_arc(CHILD_R_PLINTH, 0.0, a0, a1, seg) + _arc(CHILD_R_PLINTH, y0, a0, a1, seg),
                 [(i, seg + 1 + i, seg + 2 + i, i + 1) for i in range(seg)], CHILD_PLINTH_COL)
    # 7 块弧形层板（朝上）
    for level in range(CHILD_LEVELS + 1):
        y = y0 + level * CHILD_TIER
        mesh.surface(_arc(CHILD_R_BACK, y, a0, a1, seg) + _arc(CHILD_R_FRONT, y, a0, a1, seg),
                     [(i, i + 1, seg + 2 + i, seg + 1 + i) for i in range(seg)], CHILD_WHITE)
    # 径向端板：起点（60°）朝 −θ，终点（120°）朝 +θ（顶点 [内低,内高,外低,外高] 在弧端实际位置）
    c0, s0 = math.cos(math.radians(a0)), math.sin(math.radians(a0))
    c1, s1 = math.cos(math.radians(a1)), math.sin(math.radians(a1))
    mesh.surface([(CHILD_R_BACK * c0, y0, CHILD_R_BACK * s0), (CHILD_R_BACK * c0, y1, CHILD_R_BACK * s0),
                  (CHILD_R_FRONT * c0, y0, CHILD_R_FRONT * s0), (CHILD_R_FRONT * c0, y1, CHILD_R_FRONT * s0)],
                 [(1, 3, 2, 0)], CHILD_WHITE)
    mesh.surface([(CHILD_R_BACK * c1, y0, CHILD_R_BACK * s1), (CHILD_R_BACK * c1, y1, CHILD_R_BACK * s1),
                  (CHILD_R_FRONT * c1, y0, CHILD_R_FRONT * s1), (CHILD_R_FRONT * c1, y1, CHILD_R_FRONT * s1)],
                 [(0, 2, 3, 1)], CHILD_WHITE)
    # 前缘顶饰条（法线朝 +R）
    mesh.surface(_arc(CHILD_R_FRONT, y1 - 0.06, a0, a1, seg) + _arc(CHILD_R_FRONT, y1, a0, a1, seg),
                 [(i, seg + 1 + i, seg + 2 + i, i + 1) for i in range(seg)], CHILD_WHITE)
    return mesh


def book_child_mesh() -> KitMesh:
    """⑨ 儿童大开本彩色书脊块 0.46×0.34×0.25 m（比成人书大）：正面 3 条竖排色条
    （实拍红/橙/蓝系）+ 顶面页口 + 两侧。12 三角（预算 12，恰好用满）。
    背面/底面不封口：按 W-004 约定放入书架时贴背板、立于层板，两面均不可见
    （12 三角封不了 6 个面还要 3 色，这是唯一解，报告里已注明）。"""
    w, h, d = CHILD_BOOK_W, CHILD_BOOK_H, CHILD_BOOK_D
    mesh = KitMesh()
    verts, faces = [], []
    stripe = w / 3
    for k in range(3):
        x0, x1 = -w / 2 + k * stripe, -w / 2 + (k + 1) * stripe
        start = len(verts)
        verts += [(x0, 0.0, d / 2), (x1, 0.0, d / 2), (x1, h, d / 2), (x0, h, d / 2)]
        mesh.surface(verts[start:start + 4], [(0, 1, 2, 3)], CHILD_BOOK_COLS[k])
    mesh.surface([(-w / 2, h, -d / 2), (-w / 2, h, d / 2), (w / 2, h, d / 2), (w / 2, h, -d / 2)],
                 [(0, 1, 2, 3)], CHILD_BOOK_PAGE)
    mesh.surface([(w / 2, 0.0, d / 2), (w / 2, 0.0, -d / 2), (w / 2, h, -d / 2), (w / 2, h, d / 2)],
                 [(0, 1, 2, 3)], CHILD_BOOK_SIDE)
    mesh.surface([(-w / 2, 0.0, -d / 2), (-w / 2, 0.0, d / 2), (-w / 2, h, d / 2), (-w / 2, h, -d / 2)],
                 [(0, 1, 2, 3)], CHILD_BOOK_SIDE)
    return mesh


def floor_child_mesh() -> KitMesh:
    """⑩ 儿童区地砖 1.8×1.8 m 模数：米色 0.6 m 方砖 + 砖缝 + 4 块橙色菱形拼块
    （对角线 = 砖宽，角点触邻砖边中点，浮高 1.5 mm 防共面）。
    36 三角 = 底板 12 + 缝 8×2 + 菱形 4×2（预算 60）。"""
    w = CHILD_FLOOR_SIZE
    t = CHILD_TILE_SIZE
    mesh = KitMesh()
    mesh.box((0.0, 0.02, 0.0), (w, 0.04, w), CHILD_TILE_COL)
    # 砖缝：内部缝在 ±0.3；模块边界缝中心内收半个缝宽（±0.892）——平铺时相邻两块的
    # 边界缝首尾相接拼成一条整缝，既不共面重叠（z-fighting）也不留缝隙。
    # X 向缝 0.0405 / Z 向缝 0.0410，交叉处不共面（菱形 0.0415 更高，压住缝的角点）。
    seams = []
    for z in (-w / 2 + 0.008, -w / 2 + t, w / 2 - t, w / 2 - 0.008):
        seams.append([(-w / 2, 0.0405, z - 0.008), (-w / 2, 0.0405, z + 0.008),
                      (w / 2, 0.0405, z + 0.008), (w / 2, 0.0405, z - 0.008)])
    for x in (-w / 2 + 0.008, -w / 2 + t, w / 2 - t, w / 2 - 0.008):
        seams.append([(x - 0.008, 0.0410, -w / 2), (x - 0.008, 0.0410, w / 2),
                      (x + 0.008, 0.0410, w / 2), (x + 0.008, 0.0410, -w / 2)])
    mesh.surface([v for quad in seams for v in quad],
                 [tuple(range(4 * i, 4 * i + 4)) for i in range(len(seams))], CHILD_GROUT_COL)
    verts, faces = [], []
    for cx, cz in CHILD_DIAMOND_CELLS:
        start = len(verts)
        half = t / 2
        verts += [(cx - half, 0.0415, cz), (cx, 0.0415, cz + half),
                  (cx + half, 0.0415, cz), (cx, 0.0415, cz - half)]
        faces.append(tuple(range(start, start + 4)))
    mesh.surface(verts, faces, CHILD_DIAMOND_COL)
    return mesh


def _outer_child_bounds() -> tuple[tuple, tuple]:
    """⑧ 弧形书架的期望包围盒（与 _arc 同一公式解析算出，容差内）。"""
    x_half = CHILD_R_FRONT * math.cos(math.radians(CHILD_ARC[0]))
    z_min = CHILD_R_PLINTH * math.sin(math.radians(CHILD_ARC[0]))
    return (-x_half, 0.0, z_min), (x_half, CHILD_H_TOP, CHILD_R_FRONT)


# （组件 id, 规格预算, kit_category, GLB 目录, 构建函数, 粗糙度, 期望 min, 期望 max）
# GLB 目录：外观件 = 类别目录；儿童区 3 件类别记 ground 但文件按 W-004 约定落 interior/
# （kit-registry.test.ts 对 zsml_ 前缀放行 interior/，运行时按 id 前缀选件、目录不参与）。
OUTER_BUILDERS = (
    ('zsml_facade_louver', LOUVER_BUDGET, 'facade', 'facade', louver_mesh, 0.55,
     (-LOUVER_W / 2, 0.0, -0.07), (LOUVER_W / 2, LOUVER_H, 0.26)),
    ('zsml_podium_stone', PODIUM_BUDGET, 'structure', 'structure', podium_mesh, 0.75,
     (-(PODIUM_W + 0.12) / 2, 0.0, -(PODIUM_D + 0.12) / 2),
     ((PODIUM_W + 0.12) / 2, PODIUM_STOREY * 2 + 0.14, (PODIUM_D + 0.12) / 2)),
    ('zsml_corner_curve', CURVE_BUDGET, 'structure', 'structure', corner_mesh, 0.55,
     (0.0, 0.0, 0.0), (CURVE_R + 0.02, CURVE_H, CURVE_R + 0.02)),
    ('zsml_roof_garden', ROOF_BUDGET, 'roof', 'roof', roof_garden_mesh, 0.9,
     (-3.0, 0.0, -3.0), (3.0, 1.05, 3.0)),
    ('zsml_entrance', ENTRANCE_BUDGET, 'ground', 'ground', entrance_mesh, 0.5,
     (-2.4, 0.0, -0.3), (2.4, 4.7, 1.7)),
    ('zsml_plaza_paving', PLAZA_BUDGET, 'ground', 'ground', plaza_mesh, 0.95,
     (-3.0, 0.0, -3.0), (3.0, 1.35, 3.0)),
    ('zsml_sign_corten', CORTEN_BUDGET, 'street', 'street', corten_mesh, 0.6,
     (-0.87, 0.0, -0.25), (0.87, 1.48, 0.25)),
    ('zsml_stack_child', CHILD_STACK_BUDGET, 'ground', 'interior', stack_child_mesh, 0.6,
     list(_outer_child_bounds()[0]), list(_outer_child_bounds()[1])),
    ('zsml_book_child', CHILD_BOOK_BUDGET, 'ground', 'interior', book_child_mesh, 0.55,
     (-CHILD_BOOK_W / 2, 0.0, -CHILD_BOOK_D / 2), (CHILD_BOOK_W / 2, CHILD_BOOK_H, CHILD_BOOK_D / 2)),
    ('zsml_floor_child', CHILD_FLOOR_BUDGET, 'ground', 'interior', floor_child_mesh, 0.85,
     (-CHILD_FLOOR_SIZE / 2, 0.0, -CHILD_FLOOR_SIZE / 2),
     (CHILD_FLOOR_SIZE / 2, 0.0415, CHILD_FLOOR_SIZE / 2)),
)


def export_glb_category(out: Path, module: str, category: str, variants) -> dict[str, str]:
    """按类别子目录导出 GLB（export_glb 固定 interior/，本批外观件按 facade/structure/… 落目录）。"""
    folder = out / category / module
    folder.mkdir(parents=True, exist_ok=True)
    files = {}
    for variant in variants:
        obj = bpy.data.objects[f'{module}__v{variant}']
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        target = folder / f'v{variant}.glb'
        bpy.ops.export_scene.gltf(
            filepath=str(target), export_format='GLB', use_selection=True,
            export_apply=True, export_yup=True,
        )
        files[f'v{variant}'] = f'{category}/{module}/v{variant}.glb'
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return files


def build_outer_batch(out) -> dict:
    """构建 W-008 的 10 件（外观 7 + 儿童区 3，各 1 变体，顶点色、无贴图）。

    kit_category 显式写（facade/structure/roof/ground/street——facade_louver/podium_stone 等
    名字里没有 ground 关键词，靠 category_of() 推断必错）；budget 直接写规格值
    （export_kit 的类别默认值不适用，见文件头 W-008 说明）。out 给了就按类别目录导出 GLB。
    """
    entries = {}
    for module, budget, category, dirname, builder, roughness, lo, hi in OUTER_BUILDERS:
        builder().publish(module, 1, category, (budget, list(lo), list(hi)),
                          fits='', roughness=roughness)
        obj = bpy.data.objects[f'{module}__v1']
        obj.data.calc_loop_triangles()
        tris = len(obj.data.loop_triangles)
        lo_actual, hi_actual = author_bounds(obj.data)
        entry = {
            'category': category,
            'fits': [],
            'budget': budget,
            'preview': f'catalog/{module}.png',
            'variants': 1,
            'triangles': tris,
            'bounds': {'min': lo_actual, 'max': hi_actual},
            'materials': [slot.material.name for slot in obj.material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        if out is not None:
            entry['file'] = export_glb_category(out, module, dirname, (1,))
        entries[module] = entry
    return entries


def build_louver_panel(out) -> dict:
    """W-018：贴图平面百叶 zsml_facade_louver_panel（2 三角，TEXCOORD_0，无 COLOR_0）。

    自建 mesh + 材质（照 book_row），不走 KitMesh.publish()（那会无条件建 Col 顶点色 → 丢贴图）。
    """
    tex_path = (out or ROOT / 'world/assets/city/kit') / 'textures' / 'zsml-louver-band.png'
    tex_stats = save_louver_band(tex_path)
    image = load_louver_band(tex_path)
    material = louver_panel_material(image)
    mesh = louver_panel_mesh(material)
    link_to_kit_collection('zsml_facade_louver_panel', mesh.name, mesh, category='facade')
    mesh.calc_loop_triangles()
    tris = len(mesh.loop_triangles)
    lo_actual, hi_actual = author_bounds(mesh)
    entry = {
        'category': 'facade',
        'fits': [],
        'budget': PANEL_BUDGET,
        'preview': 'catalog/zsml_facade_louver_panel.png',
        'variants': 1,
        'triangles': tris,
        'bounds': {'min': lo_actual, 'max': hi_actual},
        'materials': [material.name],
        'source': 'KIT_zsml_facade_louver_panel',
    }
    if out is not None:
        entry['file'] = export_glb_category(out, 'zsml_facade_louver_panel', 'facade', (1,))
    print(f'zsml_facade_louver_panel__v1: triangles {tris}/{PANEL_BUDGET}, '
          f'bounds {lo_actual}..{hi_actual}, texture {tex_stats["bytes"]} bytes', flush=True)
    return {'zsml_facade_louver_panel': entry}


def outer_shots() -> list:
    """W-008 10 件的 catalog 机位（design 空间 y-up，render_catalog 会转 blender）。"""
    return [
        ('zsml_facade_louver', 1, (2.4, 1.7, 2.9), (0.0, 0.6, 0.0)),
        ('zsml_facade_louver_panel', 1, (2.4, 1.7, 2.9), (0.0, 0.6, 0.0)),
        ('zsml_podium_stone', 1, (8.5, 5.0, 11.0), (0.0, 3.4, 0.0)),
        ('zsml_corner_curve', 1, (7.5, 5.8, 8.2), (1.8, 2.8, 1.8)),
        ('zsml_roof_garden', 1, (7.0, 7.5, 8.5), (0.0, 0.3, 0.0)),
        ('zsml_entrance', 1, (5.5, 3.0, 6.5), (0.0, 2.0, 0.4)),
        ('zsml_plaza_paving', 1, (6.5, 5.0, 7.5), (0.0, 0.3, 0.0)),
        ('zsml_sign_corten', 1, (1.9, 1.3, 2.6), (0.0, 0.8, 0.0)),
        ('zsml_stack_child', 1, (2.8, 1.8, 4.6), (0.0, 1.1, 1.7)),
        ('zsml_book_child', 1, (0.62, 0.35, 0.72), (0.0, 0.17, 0.0)),
        ('zsml_floor_child', 1, (1.6, 2.0, 1.8), (0.0, 0.0, 0.0)),
    ]


if __name__ == '__main__':
    main()
