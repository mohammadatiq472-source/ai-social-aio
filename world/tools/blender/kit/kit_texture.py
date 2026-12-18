"""W-019 贴图件公共件：**程序生成贴图** + **按米盒式投影的 UV** + **只接贴图的材质**。

## 为什么单独一个模块

`kit_mesh.KitMesh.publish()` 对每个网格都做三件事、正好都和贴图件冲突：

1. 无条件建 `Col` 颜色属性 → 导出成 COLOR_0；
2. 材质 `matte_material()` 的 Base Color 只接 `ShaderNodeVertexColor`；
3. 没有 UV。

而 `world/src/city/kit-gltf.ts#materialFor()` 的规则是：

    const hasColor = geometry.getAttribute('color') !== undefined;
    if (hasColor) return new THREE.MeshStandardMaterial({ vertexColors: true, ... });  // GLB 材质 map 在这里被丢掉

**只要 GLB 里有 COLOR_0，运行时就走顶点色材质、GLB 自带的贴图永远为 null**。
所以贴图件必须：自建 mesh（不建颜色属性）+ 自建 `ShaderNodeTexImage` 材质 + 自己写 UV。
先例是 `build_zsml.py` 的 `zsml_book_row` / `zsml_facade_louver_panel`（W-004 / W-018）。

## UV 口径：按米盒式投影

单张贴图代表一个 **tile 米 × tile 米** 的实物区域（木纹 0.6 m、砌块 1.2 m……）。
每个面按它自己的外法线主轴选投影面，UV = 投影面上的米坐标 / tile —— 所有方向密度一致。
不做 per-flat（每面 0..1）：那样 1.8 m 的坐板与 0.08 m 的侧面密度差 20 倍，近景一眼看出拉伸。

## 贴图的"像素方向"

生成函数按 **row 0 = 图像底部 = v 0** 写像素（行号即"从下往上第几像素"）。
调用方按实物高度换算 v（并用 `tile_edge()` 把接缝落在像素中心），不需要翻转整张图。

## 平铺（REPEAT）的抽样坑：`tile_edge`

`tile_edge(k, n=256)` 把第 k 条 tile 边界挪半像素（(k·256+0.5)/256），
让硬件双线性抽样正好落在"第 0 行像素"或"分缝暗像素"的中心。
用在**接缝所在的 UV 恒定线**上（坐板料面与侧腿竖面之间、砌块分缝上下）。
W-019 第一版没对齐：侧腿竖面从 0 米起算，与坐板料面在 UV 恒定线 y≈0.49 处相交，
跨 tile 边界抽样叠出横条纹。

## 坐标

- 作者坐标：x 右、**y 上**、z 前；`KitMesh.box()` 是 8 顶点 6 面（x ±(w/2)、z ±(d/2)、y ±(h/2)）。
- `kit_mesh.blender_space()` 把作者坐标换成 Blender 坐标（Z 上）：(x, y, z) → (x, -z, y)，
  `author_coords()` 做逆变换再进盒式投影。
"""
import math
import struct
import zlib
from pathlib import Path

import bpy


# ── 像素工具 ──────────────────────────────────────────────────────────────
def save_rgb(path: Path, name: str, width: int, height: int, pixel_at) -> dict:
    """`pixel_at(row, col) -> (r, g, b)`（row 0 = 图像底部，0..255 的 sRGB）→ 8 位 RGB PNG。

    **为什么不用 `bpy.data.images.save()`**（2026-12-10 W-019 实测，四种组合全试过）：

      | 像素值 | 图像 colorspace | 存出的 PNG（按 Non-Color 读回） |
      |---|---|---|
      | sRGB 值 0.5/0.25/0.75 | sRGB | 0.502/0.251/0.749 ✔ |
      | sRGB→线性 | sRGB | 0.216/0.051/0.522（二次编码，整体偏暗） |
      | sRGB→线性 | **Non-Color** | **0.0/0.0/0.0（整张全黑）** |

    Non-Color 的 generated 图一律存成黑图——第一版贴图就是这样 1 KB 全黑、预览里长椅是黑的。
    直接按 PNG 二进制写：完全绕开色彩管理，字节 = 生成函数算出的颜色，也不依赖 Blender 版本。
    """
    rows = []
    for row in range(height):
        line = bytearray()
        for col in range(width):
            r, g, b = pixel_at(row, col)
            line.extend((r, g, b))
        rows.append(b'\x00' + bytes(line))          # 每行首字节 = filter type 0 (None)

    def header(kind, data):
        return (struct.pack('>I', len(data)) + kind + data
                + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF))

    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'wb') as handle:
        handle.write(b'\x89PNG\r\n\x1a\n')
        handle.write(header(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)))
        handle.write(header(b'IDAT', zlib.compress(b''.join(rows), 9)))
        handle.write(header(b'IEND', b''))
    return {'bytes': path.stat().st_size, 'width': width, 'height': height, 'file': str(path)}


def load_texture(path: Path, name: str):
    """读回 PNG 并打包进 GLB（`pack()` 之后导出器把图像写进 bufferView，而不是外部 URI）。"""
    image = bpy.data.images.load(str(path), check_existing=False)
    image.name = name
    image.colorspace_settings.name = 'sRGB'
    image.pack()
    return image


def texture_material(name: str, image, *, roughness: float = 0.9, metallic: float = 0.0,
                     color: tuple = (1.0, 1.0, 1.0)):
    """**不建顶点色**：Base Color = 贴图 × 自色。GLB 里 ≡ baseColorFactor × baseColorTexture。

    `color` 给"同一张贴图、不同变体靠自色调色"用（卷帘门 v1/v2/v3 三种金属色、垃圾桶蓝/灰）。
    """
    material = bpy.data.materials.get(name)
    if material is not None:
        return material
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    shader = nodes.get('Principled BSDF')
    shader.inputs['Metallic'].default_value = metallic
    shader.inputs['Roughness'].default_value = roughness
    uv = nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'
    texture = nodes.new('ShaderNodeTexImage')
    texture.image = image
    texture.interpolation = 'Linear'
    texture.extension = 'REPEAT'
    links.new(uv.outputs['UV'], texture.inputs['Vector'])
    if tuple(color) == (1.0, 1.0, 1.0):
        links.new(texture.outputs['Color'], shader.inputs['Base Color'])
    else:
        mix = nodes.new('ShaderNodeMix')
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs['Factor'].default_value = 1.0
        mix.inputs['A'].default_value = (*color, 1.0)
        links.new(texture.outputs['Color'], mix.inputs['B'])
        links.new(mix.outputs['Result'], shader.inputs['Base Color'])
        shader.inputs['Base Color'].default_value = (*color, 1.0)
    return material


def srgb_tuple(hex_value: int) -> tuple:
    return ((hex_value >> 16) & 0xFF, (hex_value >> 8) & 0xFF, hex_value & 0xFF)


def unit_tuple(hex_value: int) -> tuple:
    return tuple(channel / 255.0 for channel in srgb_tuple(hex_value))


def shift_rgb(value: tuple, gain: float, weights=(1.0, 0.8, 0.6)) -> tuple:
    return tuple(max(0, min(255, int(round(channel * (1.0 + gain * weight)))))
                 for channel, weight in zip(value, weights))


def other_material(name: str, color: int, *, roughness: float = 0.9):
    """单一纯色材质（非贴图面用：卷帘门的深色门框、底槛、门楣）。

    代价：每处非贴图面多一个材质槽 → GLB primitive 多一个（运行时多 1–2 个 drawCall）。
    替代方案是把这些面也塞进同一张贴图（顶条纹理），但那会把门框颜色压在同一张 256² 里
    且叶纹被拉伸——近景读起来更差。3.76 m 开间的骑楼件本身挑近看，这点 drawCall 值得。
    """
    material = bpy.data.materials.get(name)
    if material is not None:
        return material
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    shader = material.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = tuple(srgb_to_unit(color)) + (1.0,)
    shader.inputs['Metallic'].default_value = 0.0
    shader.inputs['Roughness'].default_value = roughness
    return material


def srgb_to_unit(hex_value: int) -> tuple:
    """sRGB 直觉值 → 线性（Principled 的 Base Color / 导出器的 baseColorFactor 都是线性的）。

    不换算的话 0x3B4547 会被当成线性值导出，浏览器里亮一大截（W-019 实测门框发白）。
    """
    out = []
    for channel in srgb_tuple(hex_value):
        value = channel / 255.0
        out.append(value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4)
    return tuple(out)


# ── 盒式投影 ──────────────────────────────────────────────────────────────
def face_normal(vertices, indices) -> tuple:
    v0, v1, v2 = (vertices[i] for i in indices[:3])
    ux, uy, uz = (v1[i] - v0[i] for i in range(3))
    wx, wy, wz = (v2[i] - v0[i] for i in range(3))
    nx, ny, nz = (uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx)
    length = (nx * nx + ny * ny + nz * nz) ** 0.5 or 1.0
    return (nx / length, ny / length, nz / length)


def box_uv(vertices, indices, tile: float) -> list:
    """一个面的全部 loop 的 UV（按米投影 / tile）。顶点是作者坐标（y 上、z 前）。"""
    normal = face_normal(vertices, indices)
    axis = max(range(3), key=lambda i: abs(normal[i]))
    sign = 1.0 if normal[axis] >= 0 else -1.0
    first, second = {0: (2, 1), 1: (0, 2), 2: (0, 1)}[axis]
    out = []
    for index in indices:
        point = vertices[index]
        a, b = point[first] / tile, point[second] / tile
        out.append((a * sign, b) if axis != 1 else (b, a * sign))
    return out


def author_coords(mesh) -> list:
    """Blender 坐标 → 作者坐标（`blender_space` 的逆：(x, y, z) → (x, z, -y)）。"""
    return [(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]


def set_uv(mesh, tile: float) -> None:
    """把盒式投影 UV 写进 `mesh` 的 `UVMap` 层。`tile` 单位是米。

    同时给网格打自定义属性 `kit_reflection`：`world/src/city/runtime.ts` 的 `mountStyleB()`
    用 `group.traverse` 找带这个属性的网格，给它们的材质单独挂环境反射（B 风格会把街面/立面件
    换成 style-b 材质，这是把贴图件从换色里摘出来的挂钩）。
    """
    uv = mesh.uv_layers.new(name='UVMap')
    vertices = author_coords(mesh)
    for polygon in mesh.polygons:
        indices = list(polygon.vertices)
        values = box_uv(vertices, indices, tile)
        for loop_index, value in zip(polygon.loop_indices, values):
            uv.data[loop_index].uv = value
    mesh['kit_reflection'] = True


def tile_edge(k: float, n: int = 256) -> float:
    """第 k 条 tile 边界挪半像素，让硬件双线性抽样落在像素中心（见模块 docstring）。

    `k` 可以是小数（例如 0.35/0.6）；`k // 1` 进 `REPEAT` 后仍是第 k 格，观感不变。
    """
    return (k * n + 0.5) / n


# ── 贴图 1：长椅木纹 bench-wood.png（256×256，tile 0.6 m，4 块板 + 缝）──────────
WOOD_W = WOOD_H = 256
WOOD_TILE = 0.6
WOOD_BOARDS = 4                 # 0.6 m 内 4 块板 → 板宽 150 mm（接近 145 mm 实木坐板）
WOOD_BRIGHT = 0xB08759          # 原顶点色 0xA58A6A 偏亮的实木色
WOOD_DARK = 0x89684A            # 相邻板暗一档（同一批料的色差）


def wood_rgb(row: int, col: int) -> tuple:
    """row 0 = 图像底部 = v=0；料面从 v0 向上，所以 v 小的一端受光、v 大的一端收暗。

    纹理口径（近景 1 m 内要能读出来）：每块板一道**清楚的深色板缝**（凹槽 2 px + 缝口 2 px），
    板上 5 道**疏密不定的深色年轮线**（跨板连续）+ 纵向细纤维，板间色差一档亮/暗。
    第一版只看正负向的细正弦，1.2 m 处预览里整片是一块平滑的棕色——近景读不出木纹。
    """
    board_h = WOOD_H / WOOD_BOARDS
    local = row % board_h
    board = int(row // board_h)
    base = srgb_tuple(WOOD_BRIGHT if board % 2 == 0 else WOOD_DARK)
    # 年轮：5 道主纹（位置不均匀，像切开的管孔环），深的是线、浅的是间隔
    ring = 0.0
    for index, center in enumerate((10.0, 24.0, 40.0, 56.0, 62.0)):
        distance = (local - center) / (board_h - 1)
        ring += -0.26 * math.exp(-(distance / 0.06) ** 2) if local >= 3 and local < board_h - 2 else 0.0
        ring += 0.05 * math.exp(-((distance - 0.12) / 0.08) ** 2)
    # 纵向纤维：短尺度的细纹（沿板长方向拉长，col 变化远慢于另外两项）
    fibre = 0.045 * math.sin(2 * math.pi * (row * 23.0 / WOOD_H + 0.15 * math.sin(col * 0.9)))
    # 板的 3D 转折：v 小的一端（外棱）受光、v 大的一端（背侧收进）暗
    bevel = 0.12 * (1.0 - 2.0 * local / board_h)
    if local < 2:
        seam = -0.72                     # 板缝：2 px 深缝（≈4.7 mm）
    elif local < 4:
        seam = -0.26                     # 缝口
    elif local > board_h - 2:
        seam = 0.20                      # 料面高光边
    else:
        seam = 0.0
    end = -0.08 if min(col, WOOD_W - 1 - col) < 2 else 0.0     # 两端收头
    return shift_rgb(base, ring + fibre + bevel + seam + end, weights=(1.0, 0.72, 0.5))


def save_wood(path: Path) -> dict:
    stats = save_rgb(path, 'bench-wood', WOOD_W, WOOD_H, wood_rgb)
    stats.update({'tile': WOOD_TILE, 'boards': WOOD_BOARDS})
    print(f'wood → {path} ({stats["bytes"]} bytes) {WOOD_W}x{WOOD_H}, tile {WOOD_TILE} m, {WOOD_BOARDS} 板',
          flush=True)
    return stats


# ── 贴图 2：垃圾桶 拉丝金属 bin-brushed.png（256×256，tile 0.4 m，竖丝 + 焊缝）──
BRUSH_W = BRUSH_H = 256
BRUSH_TILE = 0.4
BRUSH_BASE = 0x767E84           # 中性冷灰；蓝桶 / 灰桶由材质自色乘出来（与原来两种变体色一致）


def brush_rgb(row: int, col: int) -> tuple:
    # 拉丝：每一列一条细竖线；每列再细分 2 个"丝"
    fibre = 0.055 * math.sin(2 * math.pi * (13.0 * col / BRUSH_W))
    hair = 0.022 * math.sin(2 * math.pi * (71.0 * col / BRUSH_W + 0.05 * row / BRUSH_H))
    # 桶身柱面：贴图里不带光照，只留极轻的色相起伏，避免平涂
    slow = 0.03 * math.sin(2 * math.pi * col / BRUSH_W)
    # 竖向焊缝：每 1/2 tile（0.2 m）一道：2 px 亮线 + 两侧压暗
    phase = col % (BRUSH_W // 2)
    if phase < 2:
        seam = 0.17
    elif phase < 5:
        seam = -0.12
    elif phase >= BRUSH_W // 2 - 3:
        seam = -0.09
    else:
        seam = 0.0
    return shift_rgb(srgb_tuple(BRUSH_BASE), slow + fibre + hair + seam, weights=(1.0, 1.0, 0.9))


def save_brush(path: Path) -> dict:
    stats = save_rgb(path, 'bin-brushed', BRUSH_W, BRUSH_H, brush_rgb)
    stats.update({'tile': BRUSH_TILE})
    print(f'brushed → {path} ({stats["bytes"]} bytes) {BRUSH_W}x{BRUSH_H}, tile {BRUSH_TILE} m', flush=True)
    return stats


# ── 贴图 3：卷帘门 波纹 cs-shutter-lamella.png（256×256，tile 1.0 m，32 道波纹）──
SHUTTER_W = SHUTTER_H = 256
SHUTTER_TILE = 1.0
SHUTTER_LAMELLAS = 32           # 每 1.0 m 32 道 → 31.25 mm 一道（实拍 30–40 mm）
SHUTTER_BASE = 0x9AA3A1         # v1 的原色；v2/v3 由材质自色（浅米 / 蓝灰）乘出来
SHUTTER_BITS = (-66, -52, -38, -10, 12, 24, 8, -30)   # 一道 8 行：下部叶底暗、上部叶面亮


def shutter_rgb(row: int, col: int) -> tuple:
    lamella = SHUTTER_H // SHUTTER_LAMELLAS        # 8 px
    level = SHUTTER_BITS[row % lamella]
    crease = -9 if col % (SHUTTER_W // 3) < 1 else 0      # 竖向握把折痕（每 1/3 tile 一道）
    return shift_rgb(srgb_tuple(SHUTTER_BASE), (level + crease) / 150.0, weights=(1.0, 0.9, 0.85))


def save_shutter(path: Path) -> dict:
    stats = save_rgb(path, 'cs-shutter-lamella', SHUTTER_W, SHUTTER_H, shutter_rgb)
    stats.update({'tile': SHUTTER_TILE, 'lamellas': SHUTTER_LAMELLAS})
    print(f'shutter → {path} ({stats["bytes"]} bytes) {SHUTTER_W}x{SHUTTER_H}, '
          f'tile {SHUTTER_TILE} m, {SHUTTER_LAMELLAS} 道波纹', flush=True)
    return stats


# ── 贴图 4：法院石材砌块 crt-ashlar.png（256×256，tile 1.2 m，错缝砌块）────────
ASHLAR_N = 256
ASHLAR_TILE = 1.2
ASHLAR_COURSES = 4              # 0.3 m 一层 × 4 = 1.2 m
ASHLAR_BLOCKS = 4               # 0.3 m 一块，奇数层错半块
ASHLAR_LIGHT = 0xC8C1B0         # CRT_STONE 法院米黄石材
ASHLAR_DARK = 0xB0A894          # CRT_STONE_D 深石材（勾缝）


def _hash(a: int, b: int) -> float:
    """确定性伪随机 [0,1)：块与块的色差每次重建必须一致（字节稳定，可复验）。"""
    value = (a * 73856093) ^ (b * 19349663)
    value = (value ^ (value >> 13)) * 1274126177
    return ((value ^ (value >> 16)) & 0xFFFF) / 65536.0


def ashlar_rgb(row: int, col: int) -> tuple:
    course_h = ASHLAR_N // ASHLAR_COURSES          # 64 px = 0.3 m
    block_w = ASHLAR_N // ASHLAR_BLOCKS            # 64 px = 0.3 m
    course = row // course_h
    offset = block_w // 2 if course % 2 else 0     # 错缝
    col_shift = (col + offset) % ASHLAR_N
    block = col_shift // block_w
    local_row = row % course_h
    local_col = col_shift % block_w
    if local_row < 3 or local_col < 3:             # 勾缝 3 px（≈14 mm）
        return shift_rgb(srgb_tuple(ASHLAR_DARK), -0.22, weights=(1.0, 0.9, 0.8))
    grain = 0.035 * _hash(course, block) - 0.0175  # 块间色差
    speck = 0.02 * math.sin(2 * math.pi * (row * 37.0 + col * 53.0) / 256.0)   # 石面颗粒
    bevel = 0.0
    if local_row < 6 or local_row > course_h - 4 or local_col < 6 or local_col > block_w - 4:
        bevel = -0.06                              # 块边倒角阴影
    return shift_rgb(srgb_tuple(ASHLAR_LIGHT), grain + speck + bevel, weights=(1.0, 0.96, 0.88))


def save_ashlar(path: Path) -> dict:
    stats = save_rgb(path, 'crt-ashlar', ASHLAR_N, ASHLAR_N, ashlar_rgb)
    stats.update({'tile': ASHLAR_TILE, 'courses': ASHLAR_COURSES, 'blocks': ASHLAR_BLOCKS})
    print(f'ashlar → {path} ({stats["bytes"]} bytes) {ASHLAR_N}x{ASHLAR_N}, tile {ASHLAR_TILE} m, '
          f'{ASHLAR_COURSES} 层 × {ASHLAR_BLOCKS} 块（错缝）', flush=True)
    return stats


# ── 贴图 5：骑楼墙面 抹灰 cs-arcade-plaster.png（256×256，tile 1.5 m）────────────
# W-023：cs_arcade 的墙板原来是纯色顶点色。近景 1 m 内要读出"抹灰墙"——细颗粒 + 极轻的
# 抹刀痕 + 底部一圈勒脚暗带（贴图 v 小的一端 = 墙脚）。三种变体色（米/浅米/灰）由材质自色乘。
PLASTER_W = PLASTER_H = 256
PLASTER_TILE = 1.5
PLASTER_BASE = 0xD8CFBB         # v1 原墙色 CREAM；v2/v3 由材质自色（PLASTER/GREY）乘出来


def plaster_rgb(row: int, col: int) -> tuple:
    # 抹灰颗粒：两向细正弦叠加，尺度短（近景可见的砂粒感），幅度很小避免脏
    grain = (0.028 * math.sin(2 * math.pi * (row * 61.0 + col * 47.0) / 256.0)
             + 0.018 * math.sin(2 * math.pi * (row * 17.0 - col * 29.0) / 256.0))
    # 抹刀痕：极低频的横向明暗（每 1/2 tile 一道），像批刀压过的宽浅痕
    trowel = 0.022 * math.sin(2 * math.pi * (row / (PLASTER_H / 2.0)))
    # 竖向雨痕：稀疏的暗条（每 1/3 tile 一道，很淡）
    streak = -0.03 if (col % (PLASTER_W // 3)) < 2 else 0.0
    # 墙脚勒脚：贴图最下 12 px（≈7 cm）压暗一档，读作踢脚/勒脚
    plinth = -0.10 if row < 12 else 0.0
    return shift_rgb(srgb_tuple(PLASTER_BASE), grain + trowel + streak + plinth, weights=(1.0, 0.97, 0.9))


def save_plaster(path: Path) -> dict:
    stats = save_rgb(path, 'cs-arcade-plaster', PLASTER_W, PLASTER_H, plaster_rgb)
    stats.update({'tile': PLASTER_TILE})
    print(f'plaster → {path} ({stats["bytes"]} bytes) {PLASTER_W}x{PLASTER_H}, tile {PLASTER_TILE} m',
          flush=True)
    return stats


# ── 贴图 6：布篷条纹 cs-awning-stripe.png（256×256，tile 1.2 m，竖条纹）─────────
# W-023：cs_awning 的篷布原来是纯色顶点色。布篷的辨识特征是**竖条纹**（遮阳篷经典款）。
# v1/v2/v3 三种篷布色由材质自色乘在条纹上（红/青/黄）；条纹本身是同一张明暗。
AWNING_W = AWNING_H = 256
AWNING_TILE = 1.2
AWNING_BASE = 0xFFFFFF          # 白底，颜色全交给材质自色（三变体各乘自己的篷布色）
AWNING_STRIPES = 8              # 1.2 m 内 8 道 → 15 cm 一道（遮阳篷常见幅宽）


def awning_rgb(row: int, col: int) -> tuple:
    stripe_w = AWNING_W // AWNING_STRIPES        # 32 px
    band = (col // stripe_w) % 2
    # 交替明暗：亮条 +0，暗条 −0.30（乘在自色上 → 同色深浅两档，条纹才读得出来）
    tone = 0.0 if band == 0 else -0.30
    # 布纹：沿条纹方向（竖向）拉长的细纤维，横向（col）变化快 → 织物质感
    weave = 0.03 * math.sin(2 * math.pi * (col * 40.0 / AWNING_W))
    # 条缝：条纹交界 2 px 压暗（缝线）
    seam = -0.18 if (col % stripe_w) < 2 else 0.0
    # 篷布下垂：v 方向（row）轻微明暗，模拟布面在骨架之间的松弛
    sag = 0.02 * math.sin(2 * math.pi * row / AWNING_H)
    return shift_rgb(srgb_tuple(AWNING_BASE), tone + weave + seam + sag, weights=(1.0, 1.0, 1.0))


def save_awning(path: Path) -> dict:
    stats = save_rgb(path, 'cs-awning-stripe', AWNING_W, AWNING_H, awning_rgb)
    stats.update({'tile': AWNING_TILE, 'stripes': AWNING_STRIPES})
    print(f'awning → {path} ({stats["bytes"]} bytes) {AWNING_W}x{AWNING_H}, tile {AWNING_TILE} m, '
          f'{AWNING_STRIPES} 道条纹', flush=True)
    return stats


# ── 贴图 7：招牌板 木纹底 cs-shop-sign-board.png（256×256，tile 1.0 m）──────────
# W-023：cs_shop_sign 的招牌面板原来是纯色顶点色。招牌板辨识特征：木纹底 + 边框压条。
# 面板色（红/青）由材质自色乘在木纹上；木纹本身是中性木色明暗。
SIGN_W = SIGN_H = 256
SIGN_TILE = 1.0
SIGN_BASE = 0xC9A46E            # 中性木色底（乘上自色后成红/青招牌板）
SIGN_PLANKS = 3                 # 1.0 m 内 3 块拼板（每块 ≈33 cm）


def sign_rgb(row: int, col: int) -> tuple:
    plank_h = SIGN_H // SIGN_PLANKS
    local = row % plank_h
    plank = int(row // plank_h)
    # 木纹：沿板长（col）方向拉长的年轮线，板间色差一档
    grain = 0.05 * math.sin(2 * math.pi * (local * 3.0 / plank_h + 0.4 * math.sin(col * 0.12)))
    tone = 0.04 if plank % 2 == 0 else -0.04
    # 拼板缝：每块板交界 2 px 深缝
    seam = -0.35 if local < 2 else 0.0
    # 边框：贴图四周 10 px 压暗（招牌板的包边压条）
    edge = -0.22 if (row < 10 or row >= SIGN_H - 10 or col < 10 or col >= SIGN_W - 10) else 0.0
    return shift_rgb(srgb_tuple(SIGN_BASE), grain + tone + seam + edge, weights=(1.0, 0.85, 0.6))


def save_sign_board(path: Path) -> dict:
    stats = save_rgb(path, 'cs-shop-sign-board', SIGN_W, SIGN_H, sign_rgb)
    stats.update({'tile': SIGN_TILE, 'planks': SIGN_PLANKS})
    print(f'sign-board → {path} ({stats["bytes"]} bytes) {SIGN_W}x{SIGN_H}, tile {SIGN_TILE} m, '
          f'{SIGN_PLANKS} 块拼板', flush=True)
    return stats