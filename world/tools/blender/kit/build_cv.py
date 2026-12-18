"""政务 / 文化组件（T-097）：5 个模块 / 10 个变体 + 市民中心样板图。

用法：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_cv.py

导出：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_cv.py \
        -P world/tools/blender/export_kit.py -- --out world/assets/city/kit --only cv_

样板图：
    blender -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/kit/build_cv.py -- --sample
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

BAY = 6.0
HALL_HEIGHT = 5.4
SCHOOL_HEIGHT = 3.6

STONE = 0xD8D2C4
STONE_LIGHT = 0xE7E1D3
STONE_DARK = 0xBDB5A5
STONE_SHADOW = 0xA89F8F
GLASS_BLUE = 0x6F94A6
GLASS_DARK = 0x496878
GLASS_LIGHT = 0xA9C4CF
FRAME = 0x59656A
FRAME_LIGHT = 0x7C878A
METAL = 0x8C9699
FLAG_RED = 0xB84A3C
FLAG_BLUE = 0x3E6687
FLAG_GOLD = 0xD0AA4A
PAVING = 0xC9C4B8
PAVING_LINE = 0xAAA397
ROOF = 0xB7B0A2

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800, 'structure': 1200, 'street': 500}
CIVIC_FITS = 'civic,generic'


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
    material = bpy.data.materials.get('CityCivic_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityCivic_MatteVertex')
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.86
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
    collection['kit_fits'] = CIVIC_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = (min(axes[0]), min(axes[1]), min(axes[2]), max(axes[0]), max(axes[1]), max(axes[2]))
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


def cv_colonnade(variant: int) -> KitMesh:
    mesh = KitMesh()
    stone = STONE_LIGHT if variant == 1 else STONE
    for x in (-2.55, 0.0, 2.55):
        mesh.box((x, 0.12, 0), (0.62, 0.24, 0.62), STONE_DARK)
        mesh.box((x, 0.31, 0), (0.48, 0.14, 0.48), STONE_LIGHT)
        mesh.cylinder((x, 2.55, 0), 0.22, 4.35, 12, stone)
        mesh.box((x, 4.79, 0), (0.56, 0.18, 0.56), STONE_LIGHT)
    mesh.box((0, 5.02, 0), (BAY, 0.34, 0.92), stone)
    mesh.box((0, 5.27, -0.02), (BAY + 0.18, 0.14, 1.08), STONE_LIGHT)
    mesh.box((0, 5.43, 0.08), (BAY + 0.32, 0.18, 0.82), STONE_DARK)
    return mesh


def cv_steps(variant: int) -> KitMesh:
    mesh = KitMesh()
    stone = STONE_LIGHT if variant == 1 else STONE
    for i in range(5):
        height = (i + 1) * 0.24
        mesh.box((0, height / 2, -1.6 + i * 0.8), (BAY, height, 0.82), stone)
    for x in (-2.86, 2.86):
        mesh.box((x, 0.42, 0), (0.28, 0.84, 4.0), STONE_DARK)
    return mesh


def cv_glass_hall(variant: int) -> KitMesh:
    mesh = KitMesh()
    stone = STONE_LIGHT if variant == 1 else STONE
    glass = GLASS_BLUE if variant == 1 else GLASS_DARK
    mesh.box((0, 0.18, 0), (BAY, 0.36, 0.42), STONE_DARK)
    mesh.box((0, HALL_HEIGHT - 0.22, 0), (BAY, 0.44, 0.42), stone)
    for x in (-2.78, 2.78):
        mesh.box((x, HALL_HEIGHT / 2, 0), (0.44, HALL_HEIGHT, 0.42), stone)
    for i in range(4):
        x = -2.1 + i * 1.4
        mesh.box((x, 2.72, -0.08), (1.31, 4.55, 0.07), glass)
    for x in (-2.8, -1.4, 0.0, 1.4, 2.8):
        mesh.box((x, 2.72, -0.15), (0.07, 4.62, 0.12), FRAME)
    mesh.box((0, 3.55, -0.16), (BAY - 0.5, 0.08, 0.12), FRAME)
    mesh.box((0, 1.12, -0.17), (BAY - 0.5, 0.1, 0.12), FRAME)
    for x in (-0.16, 0.16):
        mesh.box((x, 2.15, -0.23), (0.05, 0.55, 0.06), METAL)
    mesh.box((0, 5.16, -0.26), (BAY + 0.12, 0.1, 0.18), STONE_LIGHT)
    return mesh


def cv_flagpole(variant: int) -> KitMesh:
    mesh = KitMesh()
    flag_colors = (FLAG_RED, FLAG_GOLD, FLAG_BLUE) if variant == 1 else (FLAG_BLUE, FLAG_RED, FLAG_GOLD)
    for i, x in enumerate((-2.0, 0.0, 2.0)):
        height = 9.2 if i == 1 else 8.4
        mesh.box((x, 0.12, 0), (0.52, 0.24, 0.52), STONE_DARK)
        mesh.cylinder((x, height / 2, 0), 0.055, height, 8, METAL)
        mesh.cylinder((x, height + 0.08, 0), 0.09, 0.16, 6, STONE_LIGHT)
        mesh.box((x + 0.52, height - 0.52, -0.01), (1.04, 0.62, 0.035), flag_colors[i])
    return mesh


def cv_school_window(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall = STONE_LIGHT if variant == 1 else STONE
    frame = FRAME if variant == 1 else FRAME_LIGHT
    glass = GLASS_LIGHT if variant == 1 else GLASS_BLUE
    mesh.box((0, 0.48, 0), (BAY, 0.96, 0.24), wall)
    mesh.box((0, SCHOOL_HEIGHT - 0.3, 0), (BAY, 0.6, 0.24), wall)
    for x in (-2.8, 2.8):
        mesh.box((x, SCHOOL_HEIGHT / 2, 0), (0.4, SCHOOL_HEIGHT, 0.24), wall)
    for i in range(4):
        x = -2.1 + i * 1.4
        mesh.box((x, 1.92, -0.08), (1.28, 1.62, 0.06), glass)
    for x in (-2.8, -1.4, 0.0, 1.4, 2.8):
        mesh.box((x, 1.92, -0.15), (0.07, 1.72, 0.12), frame)
    for y in (1.04, 1.92, 2.8):
        mesh.box((0, y, -0.16), (BAY - 0.4, 0.07, 0.12), frame)
    mesh.box((0, 0.94, -0.22), (BAY + 0.12, 0.14, 0.32), STONE_DARK)
    return mesh


MODULES = (
    ('cv_colonnade', 'structure', cv_colonnade, (1, 2)),
    ('cv_steps', 'ground', cv_steps, (1, 2)),
    ('cv_glass_hall', 'ground', cv_glass_hall, (1, 2)),
    ('cv_flagpole', 'street', cv_flagpole, (1, 2)),
    ('cv_school_window', 'facade', cv_school_window, (1, 2)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.verts)
    target.verts.extend(tuple(matrix @ Vector(v)) for v in source.verts)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((2, 6.5, 0), (30, 11.0, 16), STONE)
    scene.box((20, 4.4, 1), (12, 8.8, 14), STONE_LIGHT)
    scene.box((2, 12.15, 0), (30.6, 0.3, 16.6), ROOF)
    scene.box((20, 8.95, 1), (12.6, 0.3, 14.6), ROOF)

    for x in (-9, -3, 3, 9):
        add_translated(scene, cv_glass_hall(1 if x < 0 else 2), (x, 0, -8.15))
        add_translated(scene, cv_school_window(1 if x < 0 else 2), (x, 6.0, -8.15))
    for x in (-6, 0, 6):
        add_translated(scene, cv_colonnade(1 if x <= 0 else 2), (x, 0, -9.55))
        add_translated(scene, cv_steps(1 if x <= 0 else 2), (x, 0, -11.65))
    for x in (15, 19, 23):
        add_translated(scene, cv_school_window(1 if x != 19 else 2), (x, 0.5, -6.15))
        add_translated(scene, cv_school_window(2 if x != 19 else 1), (x, 4.1, -6.15))
    add_translated(scene, cv_flagpole(1), (-17, 0, -14.5))

    scene.box((2, -0.12, -5), (66, 0.16, 44), PAVING)
    for x in range(-28, 34, 4):
        scene.box((x, -0.025, -5), (0.035, 0.015, 44), PAVING_LINE)
    for z in range(-26, 18, 4):
        scene.box((2, -0.02, z), (66, 0.015, 0.035), PAVING_LINE)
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
    scene.render.resolution_x, scene.render.resolution_y = 1600, 1000
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('CivicWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.66, 0.72, 0.78, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.25
    scene.world = world
    sun = bpy.data.lights.new('CivicSun', 'SUN')
    sun.energy = 3.4
    sun.angle = math.radians(7)
    sun_obj = bpy.data.objects.new('CivicSun', sun)
    sun_obj.rotation_euler = Vector((-0.65, 0.9, -0.75)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    mesh = new_mesh(sample_scene(), 'CivicSample')
    mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('CivicSample', mesh))
    camera = bpy.data.cameras.new('CivicCam')
    camera.lens = 38
    camera.clip_start = 0.5
    camera.clip_end = 4000
    cam = bpy.data.objects.new('CivicCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((2.0, -78.0, 27.0)), Vector((2.0, 0.0, 6.0))),
        ('45', Vector((58.0, -66.0, 39.0)), Vector((2.0, 0.0, 6.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'civic-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-097')


if __name__ == '__main__':
    main()
