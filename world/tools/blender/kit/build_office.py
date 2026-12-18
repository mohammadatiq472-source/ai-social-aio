"""中低层办公楼组件（T-056）：7 个模块 / 14 个变体 + 80m 街景样板。

用法：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_office.py

导出：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_office.py \
        -P world/tools/blender/export_kit.py -- --out world/assets/city/kit --only of_

样板图：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_office.py -- --sample

约定：单材质 + 顶点色、哑光、底面 y=0，作者坐标正面 -Z，导出后 glTF 正面 +Z。
facade 统一 3.6m 开间 × 3.8m 层高。
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import KitMesh  # noqa: E402

BAY = 3.6
FLOOR = 3.8

STONE_GREY = 0xC9CBC8
STONE_CREAM = 0xDED5C3
ALUMINIUM = 0xBFC8CD
TRIM = 0xEEEBE3
BAND = 0xA8ADA9
GLASS = 0x435965
GLASS_LIGHT = 0x829CA8
GLASS_PALE = 0xA8BEC5
FRAME = 0x66747B
DARK_FRAME = 0x455158
SHOP_GLASS = 0x405761
SIGN_BLUE = 0x365D75
SIGN_RED = 0x9B5144
SIGN_GREEN = 0x4F7168
AWNING = 0xD7D1C4
ROOF = 0xA7ACA9
ROAD = 0x747A7B
PAVE = 0xC9C5BA
LINE = 0xE7E3D8
TREE = 0x78906D
TRUNK = 0x776957

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800}
OFFICE_FITS = 'office,generic'


def blender_space(point):
    x, y, z = point
    return (-x, z, y)


def matte():
    material = bpy.data.materials.get('CityOffice_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityOffice_MatteVertex')
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.86
        colors = material.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        material.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
    return material


def new_mesh(builder: KitMesh, name: str):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in builder.vertices], [], builder.faces)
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
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = OFFICE_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


def wall_base(mesh, color, depth=0.24):
    mesh.box((0, FLOOR / 2, 0), (BAY, FLOOR, depth), color)


def of_ribbon(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, (STONE_GREY, STONE_CREAM, ALUMINIUM)[variant - 1])
    mesh.box((0, 2.02, -0.14), (3.04, 1.28, 0.05), GLASS if variant != 3 else GLASS_LIGHT)
    mesh.box((0, 1.34, -0.18), (3.28, 0.09, 0.16), TRIM)
    mesh.box((0, 2.7, -0.17), (3.28, 0.1, 0.15), TRIM)
    for x in (-1.02, 0, 1.02):
        mesh.box((x, 2.02, -0.18), (0.06, 1.34, 0.08), FRAME)
    mesh.box((0, 0.18, -0.14), (BAY, 0.2, 0.04), BAND)
    if variant == 2:
        mesh.box((0, 3.56, -0.15), (BAY, 0.16, 0.08), STONE_CREAM)
    return mesh


def of_punch(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, STONE_CREAM if variant == 1 else STONE_GREY)
    x = -0.48 if variant == 1 else 0
    width = 1.55 if variant == 1 else 1.72
    mesh.box((x, 1.98, -0.14), (width, 1.78, 0.05), GLASS)
    mesh.box((x, 1.05, -0.18), (width + 0.2, 0.09, 0.16), TRIM)
    mesh.box((x, 2.91, -0.17), (width + 0.2, 0.09, 0.14), TRIM)
    for side in (-1, 1):
        mesh.box((x + side * (width / 2 + 0.04), 1.98, -0.17), (0.08, 1.94, 0.12), TRIM)
    mesh.box((x, 1.98, -0.18), (0.06, 1.78, 0.07), FRAME)
    if variant == 2:
        mesh.box((1.25, 1.9, -0.13), (0.12, 3.45, 0.05), BAND)
    return mesh


def of_glass_mid(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, ALUMINIUM, 0.18)
    mesh.box((0, 1.92, -0.12), (3.24, 3.3, 0.05), GLASS if variant == 1 else GLASS_PALE)
    for x in (-1.62, -0.81, 0, 0.81, 1.62):
        mesh.box((x, 1.92, -0.16), (0.055, 3.38, 0.08), DARK_FRAME)
    for y in (0.28, 1.9, 3.52):
        mesh.box((0, y, -0.16), (3.3, 0.055, 0.08), DARK_FRAME)
    if variant == 2:
        mesh.box((0, 1.12, -0.2), (3.34, 0.16, 0.08), TRIM)
    return mesh


def of_shop(variant: int) -> KitMesh:
    mesh = KitMesh()
    sign = (SIGN_BLUE, SIGN_RED, SIGN_GREEN)[variant - 1]
    wall_base(mesh, STONE_GREY, 0.3)
    mesh.box((0, 1.28, -0.18), (2.85, 2.35, 0.06), SHOP_GLASS)
    for x in (-0.95, 0, 0.95):
        mesh.box((x, 1.28, -0.22), (0.07, 2.42, 0.08), FRAME)
    mesh.box((0.92, 1.18, -0.25), (0.05, 0.42, 0.04), TRIM)
    mesh.box((0, 2.92, -0.2), (3.18, 0.56, 0.12), sign)
    mesh.box((0, 2.58, -0.48), (3.28, 0.12, 0.78), AWNING)
    mesh.box((0, 0.08, -0.36), (3.1, 0.16, 0.55), BAND)
    if variant == 3:
        mesh.box((0, 3.35, -0.18), (3.28, 0.12, 0.18), TRIM)
    return mesh


def of_bank(_variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, STONE_CREAM, 0.34)
    mesh.box((0, 1.34, -0.2), (2.72, 2.45, 0.06), GLASS)
    for x in (-0.9, 0, 0.9):
        mesh.box((x, 1.34, -0.24), (0.07, 2.5, 0.08), FRAME)
    for x in (-1.52, 1.52):
        mesh.box((x, 1.58, -0.32), (0.28, 3.16, 0.38), TRIM)
    mesh.box((0, 2.96, -0.26), (3.14, 0.62, 0.16), SIGN_BLUE)
    mesh.box((0, 3.48, -0.34), (3.35, 0.16, 0.72), TRIM)
    mesh.box((0, 2.98, -0.36), (0.42, 0.42, 0.04), TRIM)
    mesh.box((0, 0.08, -0.38), (3.12, 0.16, 0.62), BAND)
    return mesh


def of_billboard(variant: int) -> KitMesh:
    mesh = KitMesh()
    for x in (-1.35, 1.35):
        mesh.box((x, 1.3, 0.16), (0.14, 2.6, 0.14), FRAME)
        mesh.box((x, 0.08, 0.16), (0.42, 0.16, 0.42), BAND)
    mesh.box((0, 2.55, 0.02), (3.6, 2.25, 0.18), FRAME)
    if variant == 1:
        mesh.box((0, 2.55, -0.09), (3.32, 1.98, 0.04), SIGN_BLUE)
        mesh.box((-0.55, 2.55, -0.12), (1.15, 0.16, 0.03), TRIM)
        mesh.box((0.55, 2.85, -0.12), (0.82, 0.12, 0.03), GLASS_PALE)
    else:
        for x in (-0.82, 0.82):
            mesh.box((x, 2.55, -0.09), (1.5, 1.98, 0.04), SIGN_GREEN if x < 0 else SIGN_BLUE)
            mesh.box((x, 2.55, -0.12), (0.92, 0.14, 0.03), TRIM)
    mesh.box((0, 3.76, 0.02), (3.76, 0.12, 0.24), TRIM)
    return mesh


def of_parapet(_variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.42, 0), (BAY, 0.84, 0.28), STONE_GREY)
    mesh.box((0, 0.9, 0), (BAY + 0.12, 0.12, 0.4), TRIM)
    mesh.box((0, 0.18, -0.16), (BAY, 0.12, 0.08), BAND)
    return mesh


MODULES = (
    ('of_ribbon', 'facade', of_ribbon, (1, 2, 3)),
    ('of_punch', 'facade', of_punch, (1, 2)),
    ('of_glass_mid', 'facade', of_glass_mid, (1, 2)),
    ('of_shop', 'ground', of_shop, (1, 2, 3)),
    ('of_bank', 'ground', of_bank, (1,)),
    ('of_billboard', 'roof', of_billboard, (1, 2)),
    ('of_parapet', 'roof', of_parapet, (1,)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.vertices)
    target.vertices.extend(tuple(matrix @ Vector(v)) for v in source.vertices)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def office_building(x, front, width, depth, floors, style, seed):
    mesh = KitMesh()
    top = floors * FLOOR
    body_color = (STONE_GREY, STONE_CREAM, ALUMINIUM)[seed % 3]
    mesh.box((x, top / 2, front + depth / 2), (width, top, depth), body_color)
    bays = round(width / BAY)
    for bay in range(bays):
        bx = x - width / 2 + BAY / 2 + bay * BAY
        if style == 0:
            unit = of_ribbon(1 + seed % 3)
        elif style == 1:
            unit = of_punch(1 + (bay + seed) % 2)
        else:
            unit = of_glass_mid(1 + seed % 2)
        ground = of_bank(1) if seed == 1 and bay == bays // 2 else of_shop(1 + (bay + seed) % 3)
        add_translated(mesh, ground, (bx, 0, front - 0.02))
        for floor in range(1, floors):
            add_translated(mesh, unit, (bx, floor * FLOOR, front - 0.02))
        add_translated(mesh, of_parapet(1), (bx, top, front - 0.02))
    for side in (-1, 1):
        sx = x + side * (width / 2 + 0.02)
        for floor in range(1, floors):
            for z in (front + 2.0, front + depth - 2.0):
                mesh.box((sx, floor * FLOOR + 1.9, z), (0.06, 1.45, 1.55), GLASS)
                mesh.box((sx + side * 0.03, floor * FLOOR + 1.13, z), (0.1, 0.08, 1.72), TRIM)
    mesh.box((x, top + 0.08, front + depth / 2), (width + 0.2, 0.16, depth + 0.2), ROOF)
    if seed in (0, 2):
        add_translated(mesh, of_billboard(1 + seed % 2), (x + width * 0.18, top + 0.16, front + 1.4))
    return mesh


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((0, -0.08, -5.5), (80, 0.12, 18), ROAD)
    scene.box((0, 0.02, 4.4), (80, 0.2, 3.6), PAVE)
    scene.box((0, 0.14, 2.72), (80, 0.08, 0.16), LINE)
    for x in range(-36, 40, 8):
        scene.box((x, -0.005, -5.5), (3.6, 0.03, 0.12), LINE)
    floors = (15, 10, 12, 8)
    for index, x in enumerate((-30, -10, 10, 30)):
        add_translated(scene, office_building(x, 7.0, 18.0, 12.0 + (index % 2) * 2.0,
                                              floors[index], index % 3, index), (0, 0.16, 0))
    for x in (-38, -20, 0, 20, 38):
        scene.box((x, 1.7, 3.9), (0.12, 3.4, 0.12), FRAME)
        scene.box((x + 0.35, 3.36, 3.9), (0.82, 0.12, 0.18), TRIM)
        scene.box((x, 0.5, 4.9), (0.18, 1.0, 0.18), TRUNK)
        scene.box((x, 1.75, 4.9), (1.8, 1.7, 1.8), TREE)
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
    scene.render.resolution_x, scene.render.resolution_y = 1500, 1000
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('OfficeWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.68, 0.74, 0.79, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.35
    scene.world = world
    sun = bpy.data.lights.new('OfficeSun', 'SUN')
    sun.energy = 3.2
    sun.angle = math.radians(8)
    sun_obj = bpy.data.objects.new('OfficeSun', sun)
    sun_obj.rotation_euler = Vector((-0.7, 0.9, -0.8)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    mesh = new_mesh(sample_scene(), 'OfficeStreet')
    mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('OfficeStreet', mesh))
    camera = bpy.data.cameras.new('OfficeCam')
    camera.lens = 38
    camera.clip_start = 0.5
    camera.clip_end = 2000
    cam = bpy.data.objects.new('OfficeCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((0.0, -105.0, 25.0)), Vector((0.0, 0.0, 24.0))),
        ('45', Vector((61.0, -61.0, 47.0)), Vector((0.0, 0.0, 24.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'street-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-056')


if __name__ == '__main__':
    main()
