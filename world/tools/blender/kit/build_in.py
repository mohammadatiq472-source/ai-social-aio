"""工业厂房组件（T-096）：6 个模块 / 9 个变体 + 厂房物流园样板图。

用法：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_in.py

导出（同一次 Blender 会话里接着跑 export_kit）：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_in.py \
        -P world/tools/blender/export_kit.py -- --out world/assets/city/kit --only in_

样板图：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_in.py -- --sample

约定照 T-038/T-047/T-053：单材质 + 顶点色、哑光、抓地底边中心、作者坐标正面 -Z
（导出前经 (-x, z, y) 映射，glTF +Z 正面）。工业开间比住宅大：**6.0m 开间 × 6.0m 层高**，
色板是彩钢板 + 混凝土 + 深色玻璃，不用住宅的米白暖色。
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

BAY = 6.0
FLOOR = 6.0

STEEL_WHITE = 0xE6E9E7
STEEL_GREY = 0xC9CFD2
STEEL_BLUE = 0xAEC3CD
GIRT = 0xBFC7CB
PLINTH = 0x9C9A93
TRIM = 0xEFF1F0
GLASS = 0x4A5A64
GLASS_LIGHT = 0xAEBDC2
FRAME = 0x7F888D
SHUTTER = 0x949C9F
RUBBER = 0x3F4446
CONCRETE = 0xB4B0A7
CONCRETE_PALE = 0xC5C1B7
YELLOW = 0xD5B64C
ROOF_METAL = 0xA6ACAF
ROOF_DARK = 0x8B9194
VENT = 0xD3D7D8
SIGN_BOARD = 0x2E4753
SIGN_TEXT = 0xE9EEF0
ACCENT = 0x9C5B45

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800, 'structure': 1200}
INDUSTRIAL_FITS = 'industrial,generic'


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
    material = bpy.data.materials.get('CityIndustrial_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityIndustrial_MatteVertex')
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.88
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
    collection['kit_fits'] = INDUSTRIAL_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = (min(axes[0]), min(axes[1]), min(axes[2]), max(axes[0]), max(axes[1]), max(axes[2]))
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


# ── facade 件（6.0 × 6.0）────────────────────────────────────────────

def wall_panel(mesh, color, depth=0.18):
    mesh.box((0, FLOOR / 2, 0.0), (BAY, FLOOR, depth), color)


def wall_plinth(mesh):
    mesh.box((0, 0.25, -0.02), (BAY, 0.5, 0.3), PLINTH)
    mesh.box((0, FLOOR - 0.08, -0.01), (BAY, 0.16, 0.26), TRIM)


def in_wall(variant: int) -> KitMesh:
    """彩钢板墙：竖向压型肋 + 两道水平檩条线 + 混凝土勒脚。"""
    mesh = KitMesh()
    wall_panel(mesh, (STEEL_WHITE, STEEL_GREY, STEEL_BLUE)[variant - 1])
    wall_plinth(mesh)
    for i in range(11):
        x = -2.75 + i * 0.55
        mesh.box((x, FLOOR / 2 + 0.1, -0.12), (0.07, FLOOR - 0.7, 0.06), GIRT)
    for y in (2.9, 5.5):
        mesh.box((0, y, -0.13), (BAY, 0.09, 0.07), GIRT)
    return mesh


def in_window_strip(variant: int) -> KitMesh:
    """横向长窗：窗下墙 + 窗上墙 + 两侧墙垛，玻璃带分格（v2 加一排翻窗）。"""
    mesh = KitMesh()
    opening_w = 4.8
    sill, head = 3.0, 4.6
    base = STEEL_WHITE if variant == 1 else STEEL_GREY
    mesh.box((0, sill / 2, 0.0), (BAY, sill, 0.18), base)
    mesh.box((0, (head + FLOOR) / 2, 0.0), (BAY, FLOOR - head, 0.18), base)
    for x in (-(BAY / 2 - (BAY - opening_w) / 4), BAY / 2 - (BAY - opening_w) / 4):
        mesh.box((x, (sill + head) / 2, 0.0), ((BAY - opening_w) / 2, head - sill, 0.18), base)
    mesh.box((0, (sill + head) / 2, -0.06), (opening_w, head - sill, 0.05), GLASS)
    mesh.box((0, sill - 0.05, -0.13), (opening_w + 0.16, 0.12, 0.16), TRIM)
    mesh.box((0, head + 0.05, -0.13), (opening_w + 0.16, 0.1, 0.16), TRIM)
    for x in (-1.8, -0.6, 0.6, 1.8):
        mesh.box((x, (sill + head) / 2, -0.1), (0.06, head - sill - 0.1, 0.06), FRAME)
    if variant == 2:
        for x in (-1.2, 0.0, 1.2):
            mesh.box((x, head - 0.32, -0.11), (1.1, 0.16, 0.05), GLASS_LIGHT)
    wall_plinth(mesh)
    return mesh


# ── ground 件 ────────────────────────────────────────────────────────

def in_dock(_variant: int) -> KitMesh:
    """卸货口：卷帘门 + 门套 + 混凝土坡台 + 雨棚 + 防撞垫。"""
    mesh = KitMesh()
    opening_w, opening_h = 3.6, 4.4
    pier = (BAY - opening_w) / 2
    mesh.box((-(BAY - pier) / 2, FLOOR / 2, 0.0), (pier, FLOOR, 0.2), STEEL_WHITE)
    mesh.box(((BAY - pier) / 2, FLOOR / 2, 0.0), (pier, FLOOR, 0.2), STEEL_WHITE)
    mesh.box((0, (opening_h + FLOOR) / 2, 0.0), (opening_w, FLOOR - opening_h, 0.2), STEEL_GREY)
    wall_plinth(mesh)
    # 卷帘门（略缩进门洞）
    mesh.box((0, opening_h / 2, 0.24), (opening_w - 0.2, opening_h - 0.15, 0.06), SHUTTER)
    for k in range(7):
        mesh.box((0, 0.35 + k * 0.6, 0.2), (opening_w - 0.26, 0.06, 0.04), FRAME)
    mesh.box((0, opening_h + 0.14, 0.2), (opening_w + 0.24, 0.18, 0.24), FRAME)
    # 门套 + 防撞垫
    for x in (-(opening_w / 2 + 0.1), opening_w / 2 + 0.1):
        mesh.box((x, opening_h / 2, 0.12), (0.2, opening_h, 0.24), FRAME)
    for x in (-1.55, 1.55):
        mesh.box((x, 0.9, 0.18), (0.35, 0.5, 0.16), RUBBER)
    # 雨棚 + 两根钢柱 + 前缘色条（厂房识别色）
    mesh.box((0, 5.1, -0.95), (5.0, 0.14, 2.2), ROOF_METAL)
    mesh.box((0, 5.0, -0.95), (5.0, 0.06, 2.2), TRIM)
    mesh.box((0, 5.04, -2.0), (5.0, 0.2, 0.1), ACCENT)
    for x in (-2.3, 2.3):
        mesh.box((x, 2.45, -1.9), (0.16, 4.9, 0.16), FRAME)
    # 坡台 + 黄色边线
    mesh.box((0, 0.14, -1.05), (4.6, 0.28, 1.9), CONCRETE)
    mesh.box((0, 0.3, -1.86), (4.6, 0.04, 0.22), RUBBER)
    for x in (-1.5, 1.5):
        mesh.box((x, 0.29, -0.9), (0.12, 0.03, 1.7), YELLOW)
    return mesh


# ── structure 件 ─────────────────────────────────────────────────────

def in_stair_tower(_variant: int) -> KitMesh:
    """外挂楼梯塔：3.4m 见方、三层 12.6m，层间小窗 + 休息平台 + 顶部女儿墙。"""
    mesh = KitMesh()
    size = 3.4
    height = 12.6
    half = size / 2
    mesh.box((0, height / 2, half - 0.12), (size, height, 0.24), STEEL_GREY)      # 后墙
    mesh.box((half - 0.12, height / 2, 0.0), (0.24, height, size), STEEL_GREY)    # 右墙
    mesh.box((-(half - 0.12), height / 2, 0.0), (0.24, height, size), STEEL_GREY)  # 左墙
    for x in (-half + 0.08, half - 0.08):
        for z in (-half + 0.08, half - 0.08):
            mesh.box((x, height / 2, z), (0.26, height, 0.26), STEEL_WHITE)       # 角柱
    # 前面逐层小窗 + 平台
    for floor in range(3):
        y0 = floor * 4.2
        mesh.box((0, y0 + 2.1, -half + 0.06), (1.1, 1.5, 0.12), GLASS)
        mesh.box((0, y0 + 1.3, -half + 0.02), (1.3, 0.1, 0.14), TRIM)
        mesh.box((0, y0 + 2.9, -half + 0.02), (1.3, 0.1, 0.14), TRIM)
        mesh.box((0, y0 + 0.06, -half + 0.1), (size - 0.2, 0.12, 0.5), CONCRETE_PALE)
        for x in (-1.2, 0.0, 1.2):
            mesh.box((x, y0 + 1.05, -half - 0.04), (0.06, 0.05, 0.06), FRAME)
        mesh.box((0, y0 + 1.05, -half - 0.04), (2.6, 0.05, 0.05), FRAME)
    mesh.box((0, height + 0.1, 0.0), (size + 0.24, 0.2, size + 0.24), ROOF_METAL)
    mesh.box((1.0, height + 0.45, 0.6), (0.5, 0.5, 0.5), VENT)
    return mesh


# ── roof 件 ──────────────────────────────────────────────────────────

def in_roof_vent(_variant: int) -> KitMesh:
    """屋顶通风器：方形基座 + 圆筒脖 + 蘑菇帽 + 四根拉杆。"""
    mesh = KitMesh()
    mesh.box((0, 0.2, 0), (1.7, 0.4, 1.7), ROOF_DARK)
    mesh.cylinder((0, 1.15, 0), 0.56, 1.5, 12, VENT)
    mesh.cylinder((0, 2.0, 0), 0.86, 0.28, 12, ROOF_METAL)
    mesh.cylinder((0, 2.2, 0), 0.42, 0.18, 12, ROOF_METAL)
    for i in range(4):
        angle = i * math.tau / 4 + math.pi / 4
        mesh.box((math.cos(angle) * 0.66, 0.85, math.sin(angle) * 0.66), (0.06, 1.3, 0.06), FRAME)
    return mesh


def in_signboard(_variant: int) -> KitMesh:
    """厂名招牌：深色底板 + 白字条 + 钢框 + 两根墙面支架 + 三盏射灯。"""
    mesh = KitMesh()
    width, tall = 7.2, 1.9
    cy = 5.0
    mesh.box((0, cy, -0.16), (width, tall, 0.18), SIGN_BOARD)
    for y in (cy - tall / 2, cy + tall / 2):
        mesh.box((0, y, -0.18), (width + 0.16, 0.12, 0.22), FRAME)
    for x in (-width / 2, width / 2):
        mesh.box((x, cy, -0.18), (0.12, tall, 0.22), FRAME)
    for i, w in enumerate((1.15, 0.95, 1.15, 0.95, 1.15)):
        mesh.box((-2.5 + i * 1.25, cy + 0.18, -0.27), (w, 0.62, 0.05), SIGN_TEXT)
    mesh.box((0, cy - 0.52, -0.27), (5.4, 0.1, 0.04), SIGN_TEXT)
    for x in (-2.4, 0.0, 2.4):
        mesh.box((x, cy - 0.1, -0.36), (0.24, 0.14, 0.3), ACCENT)
        mesh.box((x, cy + 0.28, -0.4), (0.14, 0.1, 0.06), FRAME)
    return mesh


MODULES = (
    ('in_wall', 'facade', in_wall, (1, 2, 3)),
    ('in_window_strip', 'facade', in_window_strip, (1, 2)),
    ('in_dock', 'ground', in_dock, (1,)),
    ('in_stair_tower', 'structure', in_stair_tower, (1,)),
    ('in_roof_vent', 'roof', in_roof_vent, (1,)),
    ('in_signboard', 'roof', in_signboard, (1,)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


# ── 厂房 + 物流园样板（仅 --sample）───────────────────────────────────

DEPTH = 24.0


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.verts)
    target.verts.extend(tuple(matrix @ Vector(v)) for v in source.verts)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def hall(bays: int, floors: int, depth: float, front_plan: tuple[str, ...], side_seed: int) -> KitMesh:
    """一栋厂房：正面按用途排（卸货口/长窗/彩钢板），侧面与背面全彩钢板。"""
    mesh = KitMesh()
    width = bays * BAY
    half = width / 2
    front_z = -depth / 2 + 0.1
    for floor in range(floors):
        y = floor * FLOOR
        for bay, kind in enumerate(front_plan):
            x = -half + BAY / 2 + bay * BAY
            if floor == 0:
                unit = in_dock(1) if kind == 'dock' else in_wall(1 + (bay + side_seed) % 3)
            else:
                unit = in_window_strip(1 + (bay + floor) % 2) if kind == 'win' else in_wall(1 + (bay + side_seed) % 3)
            add_translated(mesh, unit, (x, y, front_z))
        for side in (-1, 1):
            for d in range(int(depth / BAY)):
                z = -depth / 2 + BAY / 2 + d * BAY
                add_translated(mesh, in_wall(1 + (d + floor + side_seed) % 3),
                               (side * (half - 0.1), y, z), yaw=side * math.pi / 2)
    top = floors * FLOOR
    mesh.box((0, top / 2, 0), (width - 0.4, top, depth - 0.4), STEEL_GREY)
    mesh.box((0, top + 0.2, 0), (width + 0.3, 0.4, depth + 0.3), ROOF_METAL)
    # 女儿墙是薄薄一圈，不是再摞一层立面组件（否则屋顶像多出一层）。
    for side in (-1, 1):
        mesh.box((0, top + 0.55, side * (depth / 2 - 0.05)), (width + 0.2, 0.7, 0.18), STEEL_GREY)
        mesh.box((side * (half - 0.05), top + 0.55, 0), (0.18, 0.7, depth + 0.2), STEEL_GREY)
    return mesh


def sample_scene() -> KitMesh:
    scene = KitMesh()
    main = hall(8, 3, DEPTH, ('dock', 'wall', 'win', 'wall', 'dock', 'wall', 'win', 'wall'), 0)
    add_translated(scene, main, (0, 0, 0))
    add_translated(scene, in_stair_tower(1), (-8 * BAY / 2 - 2.2, 0, -DEPTH / 2 + 1.8))
    add_translated(scene, in_signboard(1), (-13.0, 8.0, -DEPTH / 2 + 0.1))
    for x in (-15.0, -9.0, -3.0, 3.0, 9.0, 15.0):
        add_translated(scene, in_roof_vent(1), (x, 18.4, 1.5))
    for x in (-13.0, 0.0, 13.0):
        add_translated(scene, in_roof_vent(1), (x, 18.4, 8.0))
    # 后方一栋小的仓储厂房，给 45° 机位一点纵深
    annex = hall(5, 2, 18.0, ('dock', 'wall', 'wall', 'win', 'wall'), 2)
    add_translated(scene, annex, (44.0, 0, 34.0))
    for x in (-6.0, 0.0, 6.0):
        add_translated(scene, in_roof_vent(1), (44.0 + x, 12.4, 36.0))
    # 厂区地坪 + 车道线 + 停车位
    scene.box((20, -0.04, 10), (170, 0.1, 80), CONCRETE)
    for i in range(9):
        scene.box((-31.0 + i * 6.2, 0.02, -14.0), (3.6, 0.02, 0.14), YELLOW)
    scene.box((60, 0.02, 8.0), (0.14, 0.02, 44.0), YELLOW)
    for x in (-20.0, -10.0, 0.0, 10.0, 20.0):
        scene.box((x, 0.02, -20.0), (0.12, 0.03, 4.2), CONCRETE_PALE)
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
    world = bpy.data.worlds.new('IndustrialWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.63, 0.69, 0.75, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.35
    scene.world = world
    sun = bpy.data.lights.new('IndustrialSun', 'SUN')
    sun.energy = 3.6
    sun.angle = math.radians(8)
    sun_obj = bpy.data.objects.new('IndustrialSun', sun)
    sun_obj.rotation_euler = Vector((-0.7, 1.0, -0.8)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    ground = KitMesh()
    ground.box((20, -0.16, 10), (220, 0.1, 170), CONCRETE_PALE)
    ground_mesh = new_mesh(ground, 'IndustrialGround')
    ground_mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('IndustrialGround', ground_mesh))
    mesh = new_mesh(sample_scene(), 'IndustrialPark')
    mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('IndustrialPark', mesh))
    camera = bpy.data.cameras.new('IndustrialCam')
    camera.lens = 35
    camera.clip_start = 0.5
    camera.clip_end = 4000
    cam = bpy.data.objects.new('IndustrialCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    # 相机在 Blender 坐标：作者 (x, y, z) → (-x, z, y)。
    for name, position, target in (
        ('front', Vector((0.0, -105.0, 30.0)), Vector((0.0, 0.0, 15.0))),
        ('45', Vector((96.0, -88.0, 58.0)), Vector((6.0, 0.0, 15.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'factory-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-096')


if __name__ == '__main__':
    main()