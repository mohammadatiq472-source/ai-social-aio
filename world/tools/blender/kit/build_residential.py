"""新住宅小区组件（T-053）：9 个模块 / 15 个变体 + 两栋 26 层板楼样板图。

用法：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_residential.py

导出（同一次 Blender 会话里接着跑 export_kit）：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_residential.py \
        -P world/tools/blender/export_kit.py -- --out world/assets/city/kit

样板图：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_residential.py -- --sample

约定照 T-038/T-047/T-041：单材质 + 顶点色、哑光、抓地底边中心、作者坐标正面 -Z
（导出前经 (-x, z, y) 映射，glTF +Z 正面），facade 统一 3.3m 开间 × 3.0m 层高。
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

BAY = 3.3
FLOOR = 3.0

WALL_CREAM = 0xEDE8DD
WALL_GREY = 0xD3D4D1
WALL_BRICK = 0xC8A79B
TRIM = 0xF4F1EA
BAND = 0xC5BFB3
GLASS = 0x46545E
GLASS_LIGHT = 0xAAB6BA
FRAME = 0x8E959A
STEEL = 0xC2C7CB
STONE = 0xBEB8AC
STONE_DARK = 0x9C968A
SLAB = 0xD9D3C7
AC = 0xDCDEDD
AC_DARK = 0x6C7378
GRILLE = 0xA9AFB3
ROOF_DARK = 0xB9B3A7
CANOPY = 0xE4DFD4
PLATE = 0x4F5A63
LAWN = 0x93AB81
PAVE = 0xB8B3A9
TREE = 0x6F8A63
TRUNK = 0x7A6A58

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800}
RESIDENTIAL_FITS = 'residential,office,generic'


def blender_space(point):
    x, y, z = point
    return (-x, z, y)


class KitMesh:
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

    def cylinder(self, center, radius, height, segments, color):
        cx, cy, cz = center
        ring = [(math.cos(i * math.tau / segments) * radius, math.sin(i * math.tau / segments) * radius)
                for i in range(segments)]
        half = height / 2
        verts, faces = [], []
        for i in range(segments):
            a, b = ring[i], ring[(i + 1) % segments]
            base = len(verts)
            verts.extend([(cx + a[0], cy - half, cz + a[1]), (cx + a[0], cy + half, cz + a[1]),
                          (cx + b[0], cy + half, cz + b[1]), (cx + b[0], cy - half, cz + b[1])])
            faces.append((base, base + 1, base + 2, base + 3))
        for along, up in ((-half, False), (half, True)):
            tip = len(verts)
            verts.append((cx, cy + along, cz))
            for i in range(segments):
                a, b = ring[i], ring[(i + 1) % segments]
                base = len(verts)
                verts.extend([(cx + a[0], cy + along, cz + a[1]), (cx + b[0], cy + along, cz + b[1])])
                faces.append((tip, base + 1, base) if up else (tip, base, base + 1))
        self._push(verts, faces, color)


def matte():
    material = bpy.data.materials.get('CityResidential_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityResidential_MatteVertex')
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.9
        colors = material.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        material.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
    return material


def new_mesh(builder: KitMesh, name: str) -> bpy.types.Mesh:
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in builder.verts], [], builder.faces)
    mesh.update()
    colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(builder.colors)}
    for value, rgb in zip(colors.data, builder.colors):
        value.color_srgb = palette[rgb]
    return mesh


def publish(module, variant, category, builder: KitMesh):
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    mesh = new_mesh(builder, name)
    mesh.materials.append(matte())
    collection_name = f'KIT_{module}'
    collection = bpy.data.collections.get(collection_name)
    if collection is None:
        collection = bpy.data.collections.new(collection_name)
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = RESIDENTIAL_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = (min(axes[0]), min(axes[1]), min(axes[2]), max(axes[0]), max(axes[1]), max(axes[2]))
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


# ── facade 件（3.3 × 3.0）──────────────────────────────────────────

def wall_base(mesh, color, depth=0.24):
    mesh.box((0, FLOOR / 2, 0.0), (BAY, FLOOR, depth), color)


def rs_window(variant: int) -> KitMesh:
    """普通窗 + 窗套：窗台/窗楣/侧套，层间一条线脚。"""
    mesh = KitMesh()
    wall_base(mesh, (WALL_CREAM, WALL_GREY, WALL_BRICK)[variant - 1])
    mesh.box((0, 1.7, -0.13), (1.5, 1.5, 0.04), GLASS)
    mesh.box((0, 0.92, -0.18), (1.72, 0.09, 0.16), TRIM)
    mesh.box((0, 2.49, -0.16), (1.72, 0.07, 0.12), TRIM)
    for x in (-0.82, 0.82):
        mesh.box((x, 1.7, -0.16), (0.08, 1.62, 0.12), TRIM)
    mesh.box((0, 1.7, -0.15), (0.06, 1.5, 0.05), FRAME)
    mesh.box((0, 0.16, -0.13), (BAY, 0.18, 0.03), BAND)
    return mesh


def rs_bay(variant: int) -> KitMesh:
    """凸窗：外挑 0.6m 的窗盒，正面 + 两侧玻璃。"""
    mesh = KitMesh()
    wall_base(mesh, WALL_CREAM if variant == 1 else WALL_GREY)
    width = 2.2 if variant == 1 else 1.9
    half = width / 2
    depth = 0.6
    mesh.box((0, 0.92, -0.12 - depth / 2), (width + 0.2, 0.16, depth + 0.1), TRIM)
    mesh.box((0, 2.52, -0.12 - depth / 2), (width + 0.2, 0.14, depth + 0.1), TRIM)
    mesh.box((0, 1.72, -0.12 - depth - 0.02), (width - 0.1, 1.5, 0.05), GLASS)
    for x in (-half + 0.02, half - 0.02):
        mesh.box((x, 1.72, -0.12 - depth / 2), (0.05, 1.5, depth), GLASS)
    for x in (-half + 0.06, half - 0.06):
        mesh.box((x, 1.72, -0.12 - depth), (0.07, 1.6, 0.08), FRAME)
    mesh.box((0, 1.72, -0.12 - depth), (0.06, 1.5, 0.05), FRAME)
    mesh.box((0, 0.62, -0.12 - depth / 2), (width + 0.3, 0.06, depth + 0.2), BAND)
    if variant == 2:
        mesh.box((0, 2.66, -0.12 - depth / 2), (width + 0.3, 0.06, depth + 0.2), TRIM)
    return mesh


def rs_balcony(variant: int) -> KitMesh:
    """开放阳台：外挑 0.95m 的板 + 玻璃栏板（v2 实体栏板 + 压顶）。"""
    mesh = KitMesh()
    wall_base(mesh, WALL_CREAM if variant == 1 else WALL_BRICK)
    width = 2.6 if variant == 1 else 2.2
    half = width / 2
    depth = 0.95
    front = -0.12 - depth
    mesh.box((0, 0.09, -0.12 - depth / 2), (width + 0.2, 0.18, depth), SLAB)
    mesh.box((0, 1.72, -0.14), (width - 0.2, 2.3, 0.05), GLASS)
    for x in (-0.55, 0.55):
        mesh.box((x, 1.72, -0.17), (0.06, 2.3, 0.06), FRAME)
    if variant == 1:
        mesh.box((0, 0.62, front + 0.02), (width + 0.1, 1.05, 0.03), GLASS_LIGHT)
        mesh.box((0, 1.16, front + 0.02), (width + 0.15, 0.05, 0.07), STEEL)
        for x in (-half - 0.02, half + 0.02):
            mesh.box((x, 0.62, -0.12 - depth / 2), (0.03, 1.05, depth), GLASS_LIGHT)
    else:
        mesh.box((0, 0.55, front + 0.06), (width + 0.1, 0.9, 0.14), WALL_GREY)
        mesh.box((0, 1.04, front + 0.06), (width + 0.18, 0.08, 0.22), STONE)
        mesh.box((0, 0.62, -0.16), (width - 0.3, 0.5, 0.04), BAND)
    return mesh


def rs_ac_louver(_variant: int) -> KitMesh:
    """空调机位 + 百叶，旁边配一扇小窗。"""
    mesh = KitMesh()
    wall_base(mesh, WALL_GREY)
    mesh.box((-0.85, 1.8, -0.13), (1.0, 1.2, 0.04), GLASS)
    mesh.box((-0.85, 1.17, -0.17), (1.2, 0.08, 0.12), TRIM)
    for x in (-1.37, -0.33):
        mesh.box((x, 1.8, -0.16), (0.07, 1.3, 0.1), TRIM)
    mesh.box((0.55, 1.0, -0.38), (1.4, 0.12, 0.55), SLAB)
    mesh.box((0.55, 1.32, -0.34), (0.95, 0.55, 0.5), AC)
    mesh.box((0.55, 1.32, -0.6), (0.85, 0.45, 0.02), AC_DARK)
    for k in range(4):
        mesh.box((0.55, 1.08 + k * 0.14, -0.62), (1.25, 0.04, 0.03), GRILLE)
    for x in (0.08, 1.02):
        mesh.box((x, 1.3, -0.62), (0.05, 0.5, 0.05), GRILLE)
    return mesh


def rs_core(_variant: int) -> KitMesh:
    """楼梯间：每层一个小窗（磨砂分格）+ 竖窗套。"""
    mesh = KitMesh()
    wall_base(mesh, WALL_CREAM)
    mesh.box((0, 1.85, -0.13), (0.85, 1.35, 0.04), GLASS)
    mesh.box((0, 1.85, -0.16), (0.06, 1.3, 0.06), FRAME)
    mesh.box((0, 1.12, -0.17), (1.05, 0.08, 0.12), TRIM)
    for x in (-0.47, 0.47):
        mesh.box((x, 1.85, -0.16), (0.06, 1.42, 0.1), TRIM)
    mesh.box((0, 0.18, -0.13), (BAY, 0.2, 0.03), BAND)
    return mesh


# ── ground 件 ────────────────────────────────────────────────────────

def rs_entry(variant: int) -> KitMesh:
    """单元门厅：v1 玻璃门 + 双柱雨棚，v2 内凹门厅 + 浅雨棚。"""
    mesh = KitMesh()
    wall_base(mesh, WALL_CREAM, 0.3)
    if variant == 1:
        mesh.box((0, 1.2, -0.18), (1.7, 2.4, 0.06), GLASS)
        mesh.box((0, 1.2, -0.22), (0.06, 2.3, 0.05), FRAME)
        for x in (-0.9, 0.9):
            mesh.box((x, 1.2, -0.2), (0.1, 2.4, 0.1), FRAME)
        mesh.box((0, 2.62, -0.2), (2.0, 0.1, 0.12), FRAME)
        mesh.box((0, 2.62, -0.78), (3.4, 0.14, 1.35), CANOPY)
        for x in (-1.5, 1.5):
            mesh.box((x, 1.31, -1.34), (0.14, 2.62, 0.14), STEEL)
        mesh.box((0, 0.03, -0.55), (2.6, 0.06, 0.7), STONE)
        mesh.box((1.15, 2.0, -0.2), (0.5, 0.42, 0.05), PLATE)
    else:
        mesh.box((0, 1.2, 0.02), (1.9, 2.4, 0.06), GLASS)
        mesh.box((0, 1.2, -0.02), (0.06, 2.3, 0.05), FRAME)
        for x in (-0.98, 0.98):
            mesh.box((x, 1.2, -0.08), (0.12, 2.44, 0.2), TRIM)
        mesh.box((0, 2.5, -0.08), (2.1, 0.2, 0.3), TRIM)
        mesh.box((0, 2.7, -0.34), (2.8, 0.1, 0.55), CANOPY)
        mesh.box((0, 0.04, -0.3), (2.2, 0.08, 0.4), STONE)
        mesh.box((1.1, 1.95, -0.17), (0.5, 0.42, 0.05), PLATE)
    return mesh


def rs_base(variant: int) -> KitMesh:
    """v1 石材勒脚 + 压顶，v2 架空层（两柱 + 大梁 + 退后墙）。"""
    mesh = KitMesh()
    if variant == 1:
        wall_base(mesh, WALL_CREAM)
        mesh.box((0, 0.6, -0.15), (BAY, 1.2, 0.08), STONE)
        for y in (0.4, 0.8):
            mesh.box((0, y, -0.19), (BAY, 0.02, 0.02), STONE_DARK)
        mesh.box((0, 1.22, -0.16), (BAY, 0.06, 0.1), STONE)
    else:
        for x in (-1.35, 1.35):
            mesh.box((x, 1.3, 0.0), (0.4, 2.6, 0.4), SLAB)
        mesh.box((0, 2.78, 0.0), (BAY, 0.44, 0.5), SLAB)
        mesh.box((0, 1.5, 0.55), (BAY, 3.0, 0.14), BAND)
        mesh.box((0, 0.06, 0.2), (BAY, 0.12, 1.1), STONE)
    return mesh


# ── roof 件 ──────────────────────────────────────────────────────────

def rs_roof_frame(variant: int) -> KitMesh:
    """楼顶装饰构架：v1 四柱 + 顶梁 + 横档，v2 四柱 + 格栅条。"""
    mesh = KitMesh()
    if variant == 1:
        for x in (-1.5, 1.5):
            for z in (-1.3, 1.3):
                mesh.box((x, 1.1, z), (0.1, 2.2, 0.1), FRAME)
        for z in (-1.3, 1.3):
            mesh.box((0, 2.2, z), (3.2, 0.12, 0.12), FRAME)
        for x in (-1.5, 1.5):
            mesh.box((x, 2.2, 0), (0.12, 0.12, 2.8), FRAME)
        for x in (-0.75, 0.75):
            mesh.box((x, 2.2, 0), (0.08, 0.08, 2.6), FRAME)
    else:
        for x in (-1.5, 1.5):
            for z in (-1.3, 1.3):
                mesh.box((x, 1.0, z), (0.12, 2.0, 0.12), FRAME)
        for z in (-1.3, 1.3):
            mesh.box((0, 2.0, z), (3.3, 0.14, 0.14), FRAME)
        for k in range(6):
            mesh.box((0, 2.14, -1.3 + k * 0.52), (3.3, 0.1, 0.16), FRAME)
    return mesh


def rs_lift_room(_variant: int) -> KitMesh:
    """电梯机房：方正小体块 + 挑檐 + 检修门 + 通风百叶。"""
    mesh = KitMesh()
    mesh.box((0, 1.4, 0.2), (2.8, 2.8, 2.6), WALL_GREY)
    mesh.box((0, 2.86, 0.2), (3.0, 0.14, 2.8), ROOF_DARK)
    mesh.box((0, 0.95, -1.12), (1.1, 1.9, 0.06), 0x5C656C)
    for k in range(4):
        mesh.box((1.0, 2.15 + k * 0.14, -1.12), (0.7, 0.08, 0.04), GRILLE)
    mesh.box((0, 0.06, 0.2), (2.9, 0.12, 2.7), STONE_DARK)
    return mesh


MODULES = (
    ('rs_window', 'facade', rs_window, (1, 2, 3)),
    ('rs_bay', 'facade', rs_bay, (1, 2)),
    ('rs_balcony', 'facade', rs_balcony, (1, 2)),
    ('rs_ac_louver', 'facade', rs_ac_louver, (1,)),
    ('rs_core', 'facade', rs_core, (1,)),
    ('rs_entry', 'ground', rs_entry, (1, 2)),
    ('rs_base', 'ground', rs_base, (1, 2)),
    ('rs_roof_frame', 'roof', rs_roof_frame, (1, 2)),
    ('rs_lift_room', 'roof', rs_lift_room, (1,)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


# ── 两栋 26 层板楼样板（仅 --sample）───────────────────────────────────

DEPTH = 12.0


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.verts)
    target.verts.extend(tuple(matrix @ Vector(v)) for v in source.verts)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


# 板楼开间清单：每列固定一种户型，竖向成节奏（真实板楼不是逐层随机）。
COLUMN_PLANS = (
    ('core', 'balcony', 'window', 'bay', 'ac', 'balcony', 'window'),
    ('window', 'balcony', 'bay', 'core', 'window', 'balcony', 'bay'),
)


def facade_unit(kind: str, seed: int, bay: int, accent: int):
    if kind == 'window':
        return rs_window(3 if bay == accent else 1 + seed)
    if kind == 'bay':
        return rs_bay(1 + seed % 2)
    if kind == 'balcony':
        return rs_balcony(1)
    if kind == 'ac':
        return rs_ac_louver(1)
    return rs_core(1)


def slab_building(floors: int, plan: tuple[str, ...], accent: int, seed: int) -> KitMesh:
    """一栋板楼：底层门厅/勒脚 + 上层按列一致的窗/凸窗/阳台/空调/楼梯间 + 楼顶构架与机房。"""
    mesh = KitMesh()
    bays = len(plan)
    half = bays * BAY / 2
    front_z = -DEPTH / 2 + 0.12
    for floor in range(floors):
        y = floor * FLOOR
        for bay, kind in enumerate(plan):
            x = -half + BAY / 2 + bay * BAY
            if floor == 0:
                unit = rs_entry(1 + seed % 2) if bay == bays // 2 else rs_base(1 + (bay + seed) % 2)
            else:
                unit = facade_unit(kind, seed, bay, accent)
            add_translated(mesh, unit, (x, y, front_z))
        mesh.box((0, y + 0.04, front_z - 0.02), (half * 2, 0.1, 0.16), BAND)
    top = floors * FLOOR
    mesh.box((0, top / 2, 0.28), (half * 2 - 0.2, top, DEPTH - 0.6), WALL_GREY)
    mesh.box((0, top + 0.12, 0.2), (half * 2 + 0.2, 0.24, DEPTH), BAND)
    for x in (-half + 0.1, half - 0.1):
        mesh.box((x, top / 2, front_z + 0.02), (0.2, top, 0.3), BAND)      # 山墙边柱
    for side in (-1, 1):                                                    # 山墙楼梯间小窗
        for floor in range(2, floors, 4):
            mesh.box((side * (half - 0.04), floor * FLOOR + 1.8, -3.0), (0.1, 1.15, 0.9), GLASS)
            mesh.box((side * (half - 0.06), floor * FLOOR + 1.16, -3.0), (0.14, 0.08, 1.05), TRIM)
    add_translated(mesh, rs_roof_frame(1 + seed % 2), (-half + 2.2, top + 0.2, 0.2))
    add_translated(mesh, rs_lift_room(1), (half - 3.0, top + 0.2, 1.6))
    return mesh


def sample_scene() -> KitMesh:
    scene = KitMesh()
    bays = len(COLUMN_PLANS[0])
    width = bays * BAY
    gap = 20.0
    offset = width / 2 + gap / 2
    for side, seed in ((-1, 0), (1, 1)):
        add_translated(scene, slab_building(26, COLUMN_PLANS[seed], 2 + 2 * seed, seed), (side * offset, 0, 0))
    # 中间小区绿地 + 步道
    scene.box((0, 0.01, 0), (gap - 1, 0.06, 10.5), LAWN)
    scene.box((0, 0.03, 0), (3.2, 0.05, 11.0), PAVE)
    for x in (-6.0, 0.0, 6.0):
        for z in (-3.6, 3.6):
            scene.cylinder((x, 0.9, z), 0.16, 1.8, 6, TRUNK)
            scene.box((x, 2.7, z), (2.4, 1.4, 2.4), TREE, rot=(0, 0, 0.6))
            scene.box((x, 3.4, z), (1.6, 1.0, 1.6), TREE, rot=(0, 0.5, 0.3))
    return scene


def render_sample(folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = True
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.resolution_x, scene.render.resolution_y = 1400, 1000
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('ResidentialWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.66, 0.72, 0.78, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.4
    scene.world = world
    sun = bpy.data.lights.new('ResidentialSun', 'SUN')
    sun.energy = 3.4
    sun.angle = math.radians(8)
    sun_obj = bpy.data.objects.new('ResidentialSun', sun)
    sun_obj.rotation_euler = Vector((-0.8, 1.1, -0.9)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    ground = KitMesh()
    ground.box((0, -0.06, 0), (240, 0.1, 240), PAVE)
    ground_mesh = new_mesh(ground, 'ResidentialGround')
    ground_mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('ResidentialGround', ground_mesh))
    mesh = new_mesh(sample_scene(), 'ResidentialBlock')
    mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('ResidentialBlock', mesh))
    camera = bpy.data.cameras.new('ResidentialCam')
    camera.lens = 35
    camera.clip_start = 0.5
    camera.clip_end = 4000
    cam = bpy.data.objects.new('ResidentialCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    # 相机在 Blender 坐标：作者 (x, y, z) → (-x, z, y)。
    for name, position, target in (
        ('front', Vector((0.0, -150.0, 34.0)), Vector((0.0, 0.0, 36.0))),
        ('45', Vector((110.0, -110.0, 68.0)), Vector((0.0, 0.0, 32.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'block-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-053')


if __name__ == '__main__':
    main()