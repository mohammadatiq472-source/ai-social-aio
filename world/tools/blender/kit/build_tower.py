"""CBD 玻璃幕墙塔组件（T-038 / T-049）：16 个模块 / 44 个变体 + 样板楼渲染。

用法：
    # 只生成集合（导出交给 export_kit.py）
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_tower.py
    # 额外渲染样板楼（Lead 判审美的主要依据）
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_tower.py -- --sample

约定（与 export_kit.py 一致）：
- 一个模块 = 一个 `KIT_tw_xxx` 集合，变体用对象名 `__vN`；
- 作者坐标 = glTF 坐标（X 右、Y 上、正面 -Z），导出前换成 Blender 坐标 (x, -z, y)；
- 锚点在底边中心，尺寸用米，单材质 + 顶点色（COLOR_0），哑光（roughness 0.9 / metallic 0）。
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

# ── 尺寸与配色（任务给定）────────────────────────────────────────────
BAY = 3.6
FLOOR = 4.2
GLASS = 0x5A6B7A
GLASS_DARK = 0x46545F
GLASS_GREEN = 0x5F7A6B
GLASS_WARM = 0x7A6F5F
STONE = 0xCFC8BC
ALU = 0xB9BDC2
PLANT = 0x6F8F5E
PAD = 0x4A4F52
FRAME = 0xC9CCD0
FRAME_DARK = 0x9AA0A6
WALL = 0xD8D3CA
WALL_DARK = 0xC9C2B6
LOUVER = 0x8F979E

BUDGET = {'facade': 1200, 'ground': 600, 'structure': 1200, 'roof': 800}
TOWER_FITS = 'tower,office'


def blender_space(point):
    # 作者坐标（Y 上、正面 -Z）→ Blender（Z 上）。绕竖轴转 180°：细节落到 Blender -Y，
    # 与既有 kit（shopfront/facade_fin 的挑檐/鳍都在 -Y）和 catalog 的 +Z 机位一致。
    x, y, z = point
    return (-x, z, y)


class KitMesh:
    """作者坐标下的三角网格；所有图元都是闭合体，绕序由面法线朝外保证。"""

    def __init__(self):
        self.verts: list[tuple[float, float, float]] = []
        self.faces: list[tuple[int, ...]] = []
        self.colors: list[int] = []

    def _push(self, verts, faces, color):
        start = len(self.verts)
        self.verts.extend(verts)
        self.faces.extend(tuple(start + i for i in face) for face in faces)
        self.colors.extend([color] * len(verts))

    def box(self, center, size, color, rot: tuple[float, float, float] = (0, 0, 0)):
        x, y, z = center
        hx, hy, hz = (v / 2 for v in size)
        local = [(-hx, -hy, -hz), (hx, -hy, -hz), (hx, hy, -hz), (-hx, hy, -hz),
                 (-hx, -hy, hz), (hx, -hy, hz), (hx, hy, hz), (-hx, hy, hz)]
        matrix = Matrix.Translation((x, y, z)) @ Euler(rot, 'XYZ').to_matrix().to_4x4()
        verts = [tuple(matrix @ Vector(p)) for p in local]
        faces = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)]
        self._push(verts, faces, color)

    def prism(self, points, bottom, top, color, edge_colors=None):
        """竖直棱柱；每个侧面独立顶点，让切角玻璃与框色边界清晰（不串色）。"""
        area = sum(points[i][0] * points[(i + 1) % len(points)][1] - points[(i + 1) % len(points)][0] * points[i][1]
                   for i in range(len(points)))
        ring = list(points) if area > 0 else list(reversed(points))
        cx = sum(p[0] for p in ring) / len(ring)
        cz = sum(p[1] for p in ring) / len(ring)
        for i in range(len(ring)):
            j = (i + 1) % len(ring)
            ax, az = ring[i]
            bx, bz = ring[j]
            quad = [(ax, bottom, az), (bx, bottom, bz), (bx, top, bz), (ax, top, az)]
            nx, nz = az - bz, bx - ax
            mx, mz = (ax + bx) / 2 - cx, (az + bz) / 2 - cz
            if nx * mx + nz * mz < 0:
                quad.reverse()
            self._push(quad, [(0, 1, 2, 3)], (edge_colors or {}).get(i, color))
        for y, up in ((bottom, False), (top, True)):
            quad = [(cx, y, cz), (ring[0][0], y, ring[0][1]), (ring[-1][0], y, ring[-1][1])]
            for k in range(1, len(ring) - 1):
                self._push([(cx, y, cz), (ring[k][0], y, ring[k][1]), (ring[k + 1][0], y, ring[k + 1][1])],
                           [(0, 1, 2) if up else (0, 2, 1)], color)


def new_mesh(builder: KitMesh, name: str) -> bpy.types.Mesh:
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in builder.verts], [], builder.faces)
    mesh.update()
    colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(builder.colors)}
    for value, rgb in zip(colors.data, builder.colors):
        value.color_srgb = palette[rgb]
    return mesh


def matte_material():
    material = bpy.data.materials.get('CityTower_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityTower_MatteVertex')
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.9
        colors = material.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        material.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
    return material


def publish(module, variant, category, builder: KitMesh):
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    mesh = new_mesh(builder, name)
    mesh.materials.append(matte_material())
    collection_name = f'KIT_{module}'
    collection = bpy.data.collections.get(collection_name)
    if collection is None:
        collection = bpy.data.collections.new(collection_name)
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = TOWER_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = (min(axes[0]), min(axes[1]), min(axes[2]), max(axes[0]), max(axes[1]), max(axes[2]))
    budget = BUDGET[category]
    print(f'{name}: triangles {triangles}/{budget}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > budget:
        raise ValueError(f'{name} 超出 {category} 预算：{triangles} > {budget}')


# ── 各组件 ────────────────────────────────────────────────────────────

def tint(color: int, factor: float) -> int:
    return sum(min(255, max(0, round(((color >> shift) & 0xFF) * factor))) << shift for shift in (16, 8, 0))


def flat_quad(mesh: KitMesh, x0, y0, x1, y1, z, color):
    mesh._push([(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)], [(0, 3, 2, 1)], color)


def flat_frame_panel(width, height, glass, frame, verticals=(), transoms=(), border=0.06):
    """LOD 面板：玻璃与框线共面，框线只由顶点色区分，不建框体几何。"""
    mesh = KitMesh()
    half_width, half_height = width / 2, height / 2
    flat_quad(mesh, -half_width, 0, half_width, height, 0, glass)
    z = -0.004
    flat_quad(mesh, -half_width, 0, -half_width + border, height, z, frame)
    flat_quad(mesh, half_width - border, 0, half_width, height, z, frame)
    flat_quad(mesh, -half_width, 0, half_width, border, z, frame)
    flat_quad(mesh, -half_width, height - border, half_width, height, z, frame)
    for x in verticals:
        flat_quad(mesh, x - border / 2, 0, x + border / 2, height, z, frame)
    for y in transoms:
        flat_quad(mesh, -half_width, y - border / 2, half_width, y + border / 2, z, frame)
    return mesh


def curtain(variant: int) -> KitMesh:
    """v1–v3 窄/宽/隐框（深蓝灰）；v4–v6 同三款偏绿灰；v7–v9 同三款偏暖灰。"""
    if variant == 10:
        return curtain_lod(variant)
    style = (variant - 1) % 3 + 1
    way = (variant - 1) // 3
    glass = (GLASS, GLASS_GREEN, GLASS_WARM)[way]
    back = tint(glass, 0.78)
    mesh = KitMesh()
    if style == 3:                         # 隐框：玻璃几乎齐平，只有细边
        mesh.box((0, 2.1, -0.125), (3.56, 4.16, 0.03), glass)
        for x in (-1.79, 1.79):
            mesh.box((x, 2.1, -0.075), (0.02, 4.2, 0.15), FRAME)
        for y in (0.02, 4.18):
            mesh.box((0, y, -0.075), (3.6, 0.04, 0.15), FRAME)
        mesh.box((0, 2.1, 0.14), (3.6, 4.2, 0.02), back)
        return mesh
    mullion, transom = (0.06, 0.05) if style == 1 else (0.14, 0.10)
    mesh.box((0, 2.1, -0.07), (3.4 - (mullion - 0.06) * 2, 4.04, 0.04), glass)
    for x in (-1.8 + mullion / 2, 1.8 - mullion / 2):
        mesh.box((x, 2.1, -0.075), (mullion, 4.2, 0.15), FRAME)
    for y in (mullion / 2, 4.2 - mullion / 2):
        mesh.box((0, y, -0.075), (3.6, mullion, 0.15), FRAME)
    rows = (2.1,) if style == 1 else (1.4, 2.8)
    for y in rows:
        mesh.box((0, y, -0.075), (3.6, transom, 0.15), FRAME)
    mesh.box((0, 2.1, 0.14), (3.6, 4.2, 0.02), back)
    return mesh


def curtain_lod(_variant: int) -> KitMesh:
    return flat_frame_panel(BAY, FLOOR, GLASS, FRAME, transoms=(2.1,))


def curtain_x3(variant: int) -> KitMesh:
    style = (variant - 1) % 3 + 1
    border = (0.06, 0.14, 0.02)[style - 1]
    transoms = (2.1,) if style != 2 else (1.4, 2.8)
    return flat_frame_panel(BAY * 3, FLOOR, GLASS, FRAME,
                            verticals=(-BAY, BAY), transoms=transoms, border=border)


def band(variant: int) -> KitMesh:
    """横向窗带：上下实墙带 + 中间通长玻璃（老写字楼）。"""
    mesh = KitMesh()
    low, high = (0.9, 3.3) if variant == 1 else (0.6, 3.9)
    wall = WALL if variant == 1 else STONE
    mesh.box((0, low / 2, -0.02), (3.6, low, 0.3), wall)
    mesh.box((0, (high + 4.2) / 2, -0.02), (3.6, 4.2 - high, 0.3), wall)
    mesh.box((0, (low + high) / 2, -0.05), (3.4, high - low, 0.04), GLASS)
    for x in (-1.77, 0.0, 1.77):
        mesh.box((x, (low + high) / 2, -0.07), (0.06 if x else 0.05, high - low, 0.14), FRAME)
    for y in (low, high):
        mesh.box((0, y, -0.06), (3.6, 0.1, 0.16), FRAME)
    mesh.box((0, (low + high) / 2, 0.14), (3.6, high - low, 0.02), GLASS_DARK)
    return mesh


def vertical(variant: int) -> KitMesh:
    """竖向线条外挑，窗在线条之间。v1 铝板双线 / v2 石材三线。"""
    mesh = KitMesh()
    mesh.box((0, 2.1, 0.0), (3.4, 4.0, 0.04), GLASS)
    mesh.box((0, 2.1, 0.14), (3.6, 4.2, 0.02), GLASS_DARK)
    if variant == 1:
        for x in (-1.15, 1.15):
            mesh.box((x, 2.1, -0.325), (0.28, 4.2, 0.35), ALU)
        for y in (0.04, 4.16):
            mesh.box((0, y, -0.04), (3.6, 0.08, 0.24), ALU)
    else:
        for x in (-1.35, 0.0, 1.35):
            mesh.box((x, 2.1, -0.29), (0.18, 4.2, 0.28), STONE)
        for y in (0.05, 4.15):
            mesh.box((0, y, -0.02), (3.6, 0.1, 0.3), STONE)
    return mesh


def spandrel(variant: int) -> KitMesh:
    if variant == 10:
        return spandrel_lod(variant)
    mesh = KitMesh()
    wall = WALL if variant == 1 else WALL_DARK
    mesh.box((0, 0.7, -0.035), (3.6, 1.4, 0.33), wall)
    mesh.box((0, 2.8, -0.06), (3.4, 2.72, 0.04), GLASS if variant == 1 else GLASS_DARK)
    mesh.box((0, 1.4, -0.175), (3.6, 0.10, 0.02), FRAME_DARK)
    for x in (-1.765, 1.765):
        mesh.box((x, 2.1, -0.075), (0.07, 4.2, 0.15), FRAME)
    for y in (0.03, 4.17):
        mesh.box((0, y, -0.075), (3.6, 0.06, 0.15), FRAME)
    mesh.box((0, 2.1, 0.14), (3.6, 4.2, 0.02), GLASS_DARK)
    return mesh


def spandrel_lod(_variant: int) -> KitMesh:
    mesh = KitMesh()
    flat_quad(mesh, -1.8, 0, 1.8, 1.4, 0, WALL)
    flat_quad(mesh, -1.8, 1.4, 1.8, 4.2, 0, GLASS)
    flat_quad(mesh, -1.8, 1.35, 1.8, 1.45, -0.004, FRAME_DARK)
    flat_quad(mesh, -1.8, 0, -1.74, 4.2, -0.004, FRAME)
    flat_quad(mesh, 1.74, 0, 1.8, 4.2, -0.004, FRAME)
    return mesh


def fin_strip(variant: int) -> KitMesh:
    if variant == 10:
        return fin_strip_lod(variant)
    mesh = curtain(1)
    sides = (1,) if variant == 1 else (-1, 1)
    for side in sides:
        mesh.box((side * 1.76, 2.1, -0.45), (0.08, 4.2, 0.6), FRAME_DARK)
        mesh.box((side * 1.72, 2.1, -0.13), (0.16, 4.2, 0.06), FRAME)
    return mesh


def fin_strip_lod(_variant: int) -> KitMesh:
    return flat_frame_panel(BAY, FLOOR, GLASS, FRAME_DARK,
                            verticals=(-1.76, 1.76), transoms=(2.1,), border=0.08)


def corner(variant: int) -> KitMesh:
    if variant == 10:
        return corner_lod(variant)
    if variant == 11:
        return corner_wedge(variant)
    mesh = KitMesh()
    if variant == 1:                       # 切角：外角切一刀，切面是玻璃
        points = [(-0.3, -0.15), (-0.3, 0.3), (0.3, 0.3), (0.3, -0.3), (-0.15, -0.3)]
        chamfer = 0                        # A(-0.3,-0.15) → E(-0.15,-0.3)
        mesh.prism(points, 0, 4.2, FRAME, {chamfer: GLASS})
    else:                                  # 直角：两面外皮玻璃
        points = [(-0.3, -0.3), (-0.3, 0.3), (0.3, 0.3), (0.3, -0.3)]
        # 边顺序：0(-X 面) 1(+Z 面) 2(+X 面) 3(-Z 面)
        mesh.prism(points, 0, 4.2, FRAME, {0: GLASS, 3: GLASS})
    for y in (0.06, 4.14):
        mesh.box((0, y, 0), (0.6, 0.12, 0.6), FRAME_DARK)
    return mesh


def corner_lod(_variant: int) -> KitMesh:
    mesh = KitMesh()
    points = [(-0.3, -0.3), (-0.3, 0.3), (0.3, 0.3), (0.3, -0.3)]
    mesh.prism(points, 0, 4.2, FRAME, {0: GLASS, 3: GLASS})
    return mesh


def corner_wedge(_variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.prism([(0, 0), (-1, 0), (0, -1)], 0, 4.2, FRAME, {0: GLASS, 2: GLASS})
    return mesh


def mech_band(_variant: int) -> KitMesh:
    if _variant == 10:
        return mech_band_lod(_variant)
    mesh = KitMesh()
    mesh.box((0, 2.1, 0.18), (3.6, 4.2, 0.04), LOUVER)
    for k in range(12):
        mesh.box((0, 0.35 + k * 0.30, -0.02), (3.4, 0.10, 0.12), FRAME_DARK)
    for x in (-1.77, 1.77):
        mesh.box((x, 2.1, 0), (0.06, 4.2, 0.4), FRAME)
    for y in (0.06, 4.14):
        mesh.box((0, y, 0), (3.6, 0.12, 0.4), FRAME)
    return mesh


def mech_band_lod(_variant: int) -> KitMesh:
    return flat_frame_panel(BAY, FLOOR, LOUVER, FRAME_DARK,
                            verticals=(-1.5, -0.9, -0.3, 0.3, 0.9, 1.5), border=0.04)


def lobby(variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 4.2, -0.32), (7.0, 8.0, 0.06), GLASS)
    mesh.box((0, 4.2, 0.03), (7.2, 8.4, 0.04), GLASS_DARK)
    for x in (-3.54, -1.2, 1.2, 3.54):
        mesh.box((x, 4.2, -0.18), (0.1, 8.4, 0.36), FRAME)
    for y in (0.08, 4.2, 8.32):
        mesh.box((0, y, -0.18), (7.2, 0.14, 0.36), FRAME)
    for x in (-2.4, 2.4):
        mesh.box((x, 4.2, -0.22), (0.4, 8.4, 0.44), WALL)
    mesh.box((0, 1.5, -0.38), (2.4, 3.0, 0.06), GLASS_DARK)
    mesh.box((0, 1.55, -0.41), (0.08, 3.1, 0.08), FRAME)
    if variant == 1:
        mesh.box((0, 4.4, -1.05), (7.0, 0.2, 0.9), FRAME_DARK)
    else:
        mesh.box((0, 4.6, -1.0), (7.0, 0.26, 1.0), FRAME_DARK)
        for x in (-3.4, 3.4):
            mesh.box((x, 4.2, -0.45), (0.3, 8.4, 0.9), WALL)
    return mesh


def podium_glass(variant: int) -> KitMesh:
    if variant == 10:
        return podium_glass_lod(variant)
    mesh = KitMesh()
    mesh.box((0, 0.7, -0.06), (3.6, 1.4, 0.4), WALL)
    mesh.box((0, 3.2, -0.13), (3.5, 3.6, 0.05), GLASS if variant == 1 else GLASS_DARK)
    for x in (-1.76, 1.76):
        mesh.box((x, 3.2, -0.12), (0.06, 3.6, 0.2), FRAME)
    mesh.box((0, 3.2, -0.12), (3.5, 0.06, 0.2), FRAME)
    mesh.box((0, 4.75, -0.16), (3.6, 0.5, 0.26), FRAME_DARK)
    mesh.box((0, 4.95, 0.16), (3.6, 0.1, 0.1), FRAME)
    if variant == 2:
        mesh.box((0, 4.4, -0.55), (3.4, 0.12, 0.8), WALL_DARK)
    return mesh


def podium_glass_lod(_variant: int) -> KitMesh:
    mesh = KitMesh()
    flat_quad(mesh, -1.8, 0, 1.8, 1.4, 0, WALL)
    flat_quad(mesh, -1.8, 1.4, 1.8, 5.0, 0, GLASS)
    flat_quad(mesh, -1.8, 1.35, 1.8, 1.45, -0.004, FRAME)
    flat_quad(mesh, -1.8, 0, -1.74, 5.0, -0.004, FRAME)
    flat_quad(mesh, 1.74, 0, 1.8, 5.0, -0.004, FRAME)
    return mesh


def setback(variant: int) -> KitMesh:
    if variant == 10:
        return setback_lod(variant)
    mesh = KitMesh()
    ledge = 0.6 if variant == 1 else 0.46
    mesh.box((0, ledge / 2, -1.0), (3.6, ledge, 2.0), WALL)
    mesh.box((0, ledge * 0.7, -1.97), (3.6, ledge * 0.36, 0.12), FRAME)
    mesh.box((0, 0.10, -0.5), (3.3, 0.2, 1.0), WALL_DARK)
    if variant == 2:
        mesh.box((0, 0.53, -0.6), (3.6, 0.14, 1.2), FRAME)
    return mesh


def setback_lod(_variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.3, -1.0), (3.6, 0.6, 2.0), WALL)
    return mesh


def parapet(_variant: int) -> KitMesh:
    if _variant == 10:
        return parapet_lod(_variant)
    mesh = KitMesh()
    mesh.box((0, 0.2, -0.02), (3.6, 0.4, 0.4), WALL)
    mesh.box((0, 0.95, -0.02), (3.56, 0.9, 0.05), GLASS)
    for x in (-1.77, 1.77):
        mesh.box((x, 0.95, -0.02), (0.05, 1.3, 0.12), FRAME)
    mesh.box((0, 1.55, -0.02), (3.6, 0.1, 0.16), FRAME)
    return mesh


def parapet_lod(_variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.8, -0.02), (3.6, 1.6, 0.4), WALL)
    return mesh


def crown_frame(_variant: int) -> KitMesh:
    mesh = KitMesh()
    for x in (-1.72, 1.72):
        mesh.box((x, 3.0, -0.0), (0.16, 6.0, 0.8), FRAME)
    for y in (0.1, 2.0, 4.0, 5.9):
        mesh.box((0, y, 0), (3.6, 0.16, 0.8), FRAME)
    for angle in (-0.42, 0.42):
        mesh.box((0, 3.0, 0), (0.12, 6.0, 0.5), FRAME_DARK, rot=(0, 0, angle))
    return mesh


def balcony_office(_variant: int) -> KitMesh:
    """空中花园凹口：整层通高内凹 1.5m，内侧玻璃 + 种植槽。"""
    mesh = KitMesh()
    for x in (-1.65, 1.65):
        mesh.box((x, 2.1, 0.6), (0.3, 4.2, 1.5), WALL)
    mesh.box((0, 2.1, 1.3), (3.0, 4.2, 0.1), GLASS)
    mesh.box((0, 0.075, 0.6), (3.6, 0.15, 1.5), WALL)
    mesh.box((0, 4.05, 0.6), (3.6, 0.15, 1.5), WALL)
    mesh.box((0, 4.12, -0.1), (3.6, 0.16, 0.12), FRAME)
    mesh.box((0, 0.38, 1.05), (2.6, 0.46, 0.4), PLANT)
    for x in (-1.0, 0.0, 1.0):
        mesh.box((x, 0.75, 1.05), (0.7, 0.5, 0.38), tint(PLANT, 0.85))
    return mesh


def entrance_canopy(_variant: int) -> KitMesh:
    """独立大雨棚：悬挑 4m 的薄板 + 两根后柱 + 斜撑。"""
    mesh = KitMesh()
    mesh.box((0, 4.2, -1.85), (7.2, 0.3, 4.0), FRAME)
    mesh.box((0, 3.98, -3.8), (7.2, 0.5, 0.18), FRAME_DARK)
    for x in (-2.8, 2.8):
        mesh.box((x, 2.05, 0.06), (0.28, 4.1, 0.28), FRAME_DARK)
        mesh.box((x, 2.8, -1.2), (0.14, 3.4, 0.14), FRAME_DARK, rot=(0.55, 0, 0))
    return mesh


def helipad(_variant: int) -> KitMesh:
    """屋顶停机坪：直径 18m 圆盘 + 白环 + H。"""
    mesh = KitMesh()
    circle = [(math.cos(i * math.tau / 32) * 9.0, math.sin(i * math.tau / 32) * 9.0) for i in range(32)]
    mesh.prism(circle, 0.0, 0.3, PAD)
    mesh.prism([(x / 9 * 8.7, z / 9 * 8.7) for x, z in circle], 0.3, 0.34, 0xE8E9E6)
    mesh.prism([(x / 9 * 8.45, z / 9 * 8.45) for x, z in circle], 0.34, 0.36, PAD)
    for x in (-1.1, 1.1):
        mesh.box((x, 0.4, 0.0), (0.5, 0.08, 3.6), 0xE8E9E6)
    mesh.box((0, 0.4, 0.0), (2.7, 0.08, 0.5), 0xE8E9E6)
    return mesh


MODULES = (
    ('tw_curtain', 'facade', curtain, (1, 2, 3, 4, 5, 6, 7, 8, 9, 10)),
    ('tw_curtain_x3', 'facade', curtain_x3, (1, 2, 3, 10)),
    ('tw_band', 'facade', band, (1, 2)),
    ('tw_vertical', 'facade', vertical, (1, 2)),
    ('tw_balcony_office', 'facade', balcony_office, (1,)),
    ('tw_spandrel', 'facade', spandrel, (1, 2, 10)),
    ('tw_fin_strip', 'facade', fin_strip, (1, 2, 10)),
    ('tw_corner', 'facade', corner, (1, 2, 10, 11)),
    ('tw_mech_band', 'facade', mech_band, (1, 10)),
    ('tw_lobby', 'ground', lobby, (1, 2)),
    ('tw_entrance_canopy', 'ground', entrance_canopy, (1,)),
    ('tw_podium_glass', 'ground', podium_glass, (1, 2, 10)),
    ('tw_setback', 'structure', setback, (1, 2, 10)),
    ('tw_parapet', 'roof', parapet, (1, 10)),
    ('tw_crown_frame', 'roof', crown_frame, (1,)),
    ('tw_helipad', 'roof', helipad, (1,)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


# ── 30 层样板楼（仅 --sample）────────────────────────────────────────

def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.verts)
    target.verts.extend(tuple(matrix @ Vector(v)) for v in source.verts)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def assemble(floors: int, main_unit: KitMesh, bays: int = 6, crown: bool = True, pad: bool = False) -> KitMesh:
    """把组件拼成一栋（bays 开间宽，floors 层）。"""
    tower = KitMesh()
    half = bays * 1.8
    xs = [-half + 1.8 + 3.6 * i for i in range(bays)]
    top = 8.4 + (floors - 2) * FLOOR
    if bays >= 4:
        add_translated(tower, lobby(2), (0, 0, -half))
        front_bays = [x for x in xs if abs(x) > 1.9]
    else:
        front_bays = xs
    for x in front_bays:
        add_translated(tower, podium_glass(1), (x, 0, -half))
        tower.box((x, 6.7, -half + 0.2), (3.6, 3.4, 0.4), WALL_DARK)
    for x, yaw in ((-half, math.pi / 2), (half, -math.pi / 2)):
        for z in xs:
            add_translated(tower, podium_glass(2), (x, 0, z), yaw=yaw)
            tower.box((x + (0.2 if x < 0 else -0.2), 6.7, z), (0.4, 3.4, 3.6), WALL_DARK)
    for x in xs:
        add_translated(tower, podium_glass(1), (x, 0, half), yaw=math.pi)
        tower.box((x, 6.7, half - 0.2), (3.6, 3.4, 0.4), WALL_DARK)
    for floor in range(2, floors):
        y = 8.4 + (floor - 2) * FLOOR
        unit = mech_band(1) if floor == 14 else spandrel(1) if floor % 5 == 0 else main_unit
        for x in xs:
            add_translated(tower, unit, (x, y, -half))
            add_translated(tower, unit, (x, y, half), yaw=math.pi)
        for side, yaw in ((-half, math.pi / 2), (half, -math.pi / 2)):
            for z in xs:
                add_translated(tower, unit, (side, y, z), yaw=yaw)
        for cx, cz in ((-half, -half), (-half, half), (half, -half), (half, half)):
            add_translated(tower, corner(1), (cx, y, cz))
    for x in xs:
        add_translated(tower, setback(1), (x, top, -half))
        add_translated(tower, parapet(1), (x, top + 0.6, -half))
        add_translated(tower, setback(1), (x, top, half), yaw=math.pi)
        add_translated(tower, parapet(1), (x, top + 0.6, half), yaw=math.pi)
    for side, yaw in ((-half, math.pi / 2), (half, -math.pi / 2)):
        for z in xs:
            add_translated(tower, setback(2), (side, top, z), yaw=yaw)
            add_translated(tower, parapet(1), (side, top + 0.6, z), yaw=yaw)
    if crown:
        y = top + 1.6
        for x in xs:
            add_translated(tower, crown_frame(1), (x, y, -half + 0.4))
            add_translated(tower, crown_frame(1), (x, y, half - 0.4), yaw=math.pi)
        for z in xs:
            add_translated(tower, crown_frame(1), (-half + 0.4, y, z), yaw=math.pi / 2)
            add_translated(tower, crown_frame(1), (half - 0.4, y, z), yaw=-math.pi / 2)
    tower.box((0, top + 0.35, 0), (2 * half, 0.7, 2 * half), WALL_DARK)
    if pad:
        add_translated(tower, helipad(1), (0, top + 0.7, 0))
    return tower


def _setup_scene(resolution):
    # 组件原型（KIT_* 集合）留在场景里只用于导出；样板图不能把它们渲染进来
    # （否则 helipad 的 18m 圆盘会露在原点）。
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = True
    bpy.context.scene.render.engine = 'CYCLES'
    bpy.context.scene.cycles.device = 'CPU'
    bpy.context.scene.cycles.samples = 24
    bpy.context.scene.cycles.use_denoising = True
    bpy.context.scene.render.resolution_x, bpy.context.scene.render.resolution_y = resolution
    bpy.context.scene.view_settings.view_transform = 'Standard'
    bpy.context.scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('SampleWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.62, 0.69, 0.76, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.1
    bpy.context.scene.world = world
    sun = bpy.data.lights.new('SampleSun', 'SUN')
    sun.energy = 3.2
    sun.angle = math.radians(8)
    sun_obj = bpy.data.objects.new('SampleSun', sun)
    sun_obj.rotation_euler = Vector((-1.0, 1.2, 0.6)).to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.collection.objects.link(sun_obj)
    ground = KitMesh()
    ground.box((0, -0.05, 60), (2000, 0.1, 2000), 0x9aa1a5)
    ground_mesh = new_mesh(ground, 'SampleGround')
    ground_mesh.materials.append(matte_material())
    bpy.context.scene.collection.objects.link(bpy.data.objects.new('SampleGround', ground_mesh))
    camera = bpy.data.cameras.new('SampleCam')
    camera.lens = 30
    camera.clip_start = 0.5
    camera.clip_end = 6000
    cam = bpy.data.objects.new('SampleCam', camera)
    bpy.context.scene.collection.objects.link(cam)
    bpy.context.scene.camera = cam
    return cam


def _render(tower: KitMesh, name: str):
    mesh = new_mesh(tower, name)
    mesh.materials.append(matte_material())
    bpy.context.scene.collection.objects.link(bpy.data.objects.new(name, mesh))


def render_sample(folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    _setup_scene((1200, 1400))
    _render(assemble(30, curtain(1)), 'SampleTower')
    cam = bpy.context.scene.camera
    target = Vector((0, 0, 70))
    for name, position in (('front', Vector((0, -178, 66))), ('34', Vector((-120, -150, 92)))):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        bpy.context.scene.render.filepath = str(folder / f'sample-tower-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {bpy.context.scene.render.filepath}', flush=True)


def render_block(folder: Path):
    """T-041：同一街区并排 4 栋，主立面分别 curtain / band / vertical / fin_strip。"""
    folder.mkdir(parents=True, exist_ok=True)
    _setup_scene((1800, 1000))
    block = KitMesh()
    plan = ((curtain(2), 80, 6, False), (band(1), 120, 6, False),
            (vertical(2), 160, 8, False), (fin_strip(2), 220, 10, True))
    widths = [bays * 3.6 for _, _, bays, _ in plan]
    centers, cursor = [], -((sum(widths) + 30 * (len(plan) - 1)) / 2)
    for width in widths:
        centers.append(cursor + width / 2)
        cursor += width + 30
    for (unit, height, bays, pad), center in zip(plan, centers):
        floors = round((height - 8.4) / FLOOR) + 2
        add_translated(block, assemble(floors, unit, bays=bays, pad=pad), (center, 0, 0))
    _render(block, 'BlockTowers')
    cam = bpy.context.scene.camera
    target = Vector((0, 0, 105))
    cam.location = Vector((0, -450, 250))
    cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.render.filepath = str(folder / 'block.png')
    bpy.ops.render.render(write_still=True)
    print(f'render → {bpy.context.scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-038')
    if '--block' in argv:
        render_block(Path(__file__).resolve().parents[4] / 'tmp/agents/T-041')


if __name__ == '__main__':
    main()
