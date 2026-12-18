"""80–90 年代老住宅组件（T-099）：5 个模块 / 10 个变体 + 街景样板。"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import KitMesh, blender_space, matte_material

BAY = 3.0
FLOOR = 3.0

MOSAIC = (0x94A3A2, 0xAAB6B1, 0xC1C8BF, 0x819294)
STONE = 0xD7CEBA
STONE_LIGHT = 0xE4DAC5
STONE_DARK = 0xBDB39D
GROUT = 0xAAA99F
WALL = 0xD4CCB9
GLASS = 0x40545B
GLASS_LIGHT = 0x708A90
GLASS_WARM = 0x8B8067
FRAME = 0xB7C1C1
GRILLE = 0x879597
DARK = 0x56676B
SLAB = 0xB8B09F
TRIM = 0xE0D7C4
TANK = 0xA9B5B5
TANK_DARK = 0x77898A
PIPE = 0x7F9194
CONCRETE = 0xBDB6A7
ROAD = 0x747A79
PAVE = 0xC5BDAE
LINE = 0xE6DED0
SHOP = (0x9B5B49, 0x52766C, 0xA88950)
SHUTTER = 0x8F9B99

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800}
OLD_FITS = 'residential,urban_village,generic'


def new_mesh(builder: KitMesh, name: str):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v, False) for v in builder.vertices], [], builder.faces)
    mesh.update()
    colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(builder.colors)}
    for value, rgb in zip(colors.data, builder.colors):
        value.color_srgb = palette[rgb]
    mesh.materials.append(matte_material(0.94))
    return mesh


def publish(module, variant, category, builder: KitMesh):
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    mesh = new_mesh(builder, name)
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = OLD_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    bounds = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


def rotated_box(mesh: KitMesh, center, size, color, rot=(0.0, 0.0, 0.0)):
    x, y, z = center
    hx, hy, hz = (value / 2 for value in size)
    local = [(-hx, -hy, -hz), (hx, -hy, -hz), (hx, hy, -hz), (-hx, hy, -hz),
             (-hx, -hy, hz), (hx, -hy, hz), (hx, hy, hz), (-hx, hy, hz)]
    matrix = Matrix.Translation((x, y, z)) @ Euler(rot, 'XYZ').to_matrix().to_4x4()
    mesh.surface([tuple(matrix @ Vector(point)) for point in local],
                 [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                  (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)], color)


def cylinder(mesh: KitMesh, center, radius, height, segments, color):
    cx, cy, cz = center
    half = height / 2
    ring = [(math.cos(i * math.tau / segments) * radius,
             math.sin(i * math.tau / segments) * radius) for i in range(segments)]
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
            verts.extend([(cx + a[0], cy + along, cz + a[1]),
                          (cx + b[0], cy + along, cz + b[1])])
            faces.append((tip, base + 1, base) if up else (tip, base, base + 1))
    mesh.surface(verts, faces, color)


def wall_base(mesh: KitMesh, color=WALL):
    mesh.box((0, FLOOR / 2, 0), (BAY, FLOOR, 0.24), color)


def security_grille(mesh: KitMesh, width, height, center_y, z):
    for index in range(5):
        x = -width / 2 + index * width / 4
        mesh.box((x, center_y, z), (0.028, height, 0.028), GRILLE)
    for index in range(5):
        y = center_y - height / 2 + index * height / 4
        mesh.box((0, y, z), (width, 0.028, 0.028), GRILLE)
    for x in (-width / 2, width / 2):
        mesh.box((x, center_y, z), (0.045, height + 0.06, 0.045), DARK)
    for y in (center_y - height / 2, center_y + height / 2):
        mesh.box((0, y, z), (width + 0.06, 0.045, 0.045), DARK)


def or_window(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, WALL if variant == 1 else STONE)
    width = 1.34 if variant == 1 else 1.18
    height = 1.46
    center_y = 1.72
    mesh.box((0, center_y, 0.145), (width, height, 0.055), GLASS if variant == 1 else GLASS_LIGHT)
    for x in (-width / 2, width / 2):
        mesh.box((x, center_y, 0.19), (0.065, height + 0.12, 0.08), FRAME)
    for y in (center_y - height / 2, center_y + height / 2):
        mesh.box((0, y, 0.19), (width + 0.12, 0.065, 0.08), FRAME)
    dividers = (0.0,) if variant == 1 else (-width / 6, width / 6)
    for x in dividers:
        mesh.box((x, center_y, 0.205), (0.045, height, 0.06), FRAME)
    mesh.box((0, center_y - height / 2 - 0.09, 0.22), (width + 0.3, 0.12, 0.24), TRIM)
    security_grille(mesh, width + 0.02, height + 0.02, center_y, 0.27)
    mesh.box((0, 0.16, 0.15), (BAY, 0.18, 0.04), GROUT)
    return mesh


def or_balcony(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, STONE if variant == 1 else WALL)
    depth = 0.78 if variant == 1 else 0.9
    front = 0.12 + depth
    mesh.box((0, 0.12, 0.12 + depth / 2), (2.64, 0.24, depth), SLAB)
    mesh.box((0, 1.25, 0.16), (1.5, 1.95, 0.06), GLASS)
    for x in (-0.79, 0.79):
        mesh.box((x, 1.25, 0.21), (0.06, 2.02, 0.08), FRAME)
    mesh.box((0, 2.27, 0.21), (1.64, 0.07, 0.08), FRAME)
    if variant == 1:
        mesh.box((0, 0.53, front), (2.66, 0.78, 0.14), STONE)
        mesh.box((0, 0.96, front), (2.76, 0.1, 0.2), TRIM)
        for x in (-1.27, -0.64, 0.0, 0.64, 1.27):
            mesh.box((x, 1.43, front), (0.035, 0.9, 0.035), GRILLE)
        mesh.box((0, 1.89, front), (2.7, 0.055, 0.07), DARK)
    else:
        mesh.box((0, 0.55, front), (2.66, 0.82, 0.12), WALL)
        security_grille(mesh, 2.58, 1.62, 1.38, front + 0.02)
    for x in (-1.3, 1.3):
        mesh.box((x, 0.62, 0.12 + depth / 2), (0.09, 1.04, depth), SLAB)
    return mesh


def or_wall(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, STONE if variant == 1 else WALL)
    if variant == 1:
        tile_w, tile_h = 0.47, 0.45
        for row in range(6):
            for col in range(6):
                x = -1.25 + col * 0.5
                y = 0.28 + row * 0.48
                color = MOSAIC[(row * 3 + col * 5 + (row * col) % 3) % len(MOSAIC)]
                mesh.box((x, y, 0.14), (tile_w, tile_h, 0.035), color)
        mesh.box((0, 0.14, 0.17), (BAY, 0.12, 0.06), GROUT)
        mesh.box((0, 2.87, 0.16), (BAY, 0.1, 0.07), TRIM)
    else:
        patches = (
            (-1.05, 0.55, 0.62, 0.42), (-0.35, 0.48, 0.48, 0.55), (0.48, 0.62, 0.72, 0.38),
            (1.12, 0.4, 0.4, 0.58), (-1.12, 1.2, 0.42, 0.7), (-0.55, 1.08, 0.58, 0.48),
            (0.18, 1.25, 0.52, 0.72), (0.92, 1.12, 0.62, 0.5), (-0.92, 1.95, 0.7, 0.58),
            (-0.18, 1.9, 0.46, 0.66), (0.58, 2.02, 0.58, 0.48), (1.16, 2.28, 0.36, 0.82),
            (-1.15, 2.58, 0.38, 0.44), (-0.52, 2.62, 0.58, 0.4), (0.22, 2.68, 0.52, 0.36),
        )
        for index, (x, y, width, height) in enumerate(patches):
            color = STONE_LIGHT if index % 3 else STONE_DARK
            rotated_box(mesh, (x, y, 0.145), (width, height, 0.028), color,
                        rot=(0.0, 0.0, ((index % 5) - 2) * 0.018))
        for x in (-1.28, 1.24):
            mesh.box((x, 1.42, 0.15), (0.1, 1.5, 0.025), 0xC2B7A1)
        mesh.box((0, 0.14, 0.16), (BAY, 0.14, 0.06), CONCRETE)
    return mesh


def or_stair_window(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, WALL)
    width, height, center_y = 1.18, 1.42, 1.82
    glass = GLASS_LIGHT if variant == 1 else GLASS_WARM
    mesh.box((0, center_y, 0.15), (width, height, 0.06), glass)
    for x in (-width / 2, width / 2):
        mesh.box((x, center_y, 0.2), (0.09, height + 0.18, 0.1), TRIM)
    for y in (center_y - height / 2, center_y + height / 2):
        mesh.box((0, y, 0.2), (width + 0.18, 0.09, 0.1), TRIM)
    for x in (-0.39, 0.0, 0.39):
        mesh.box((x, center_y, 0.245), (0.035, height, 0.04), DARK)
    for y in (center_y - 0.47, center_y, center_y + 0.47):
        mesh.box((0, y, 0.245), (width, 0.035, 0.04), DARK)
    for x in (-0.2, 0.2):
        for y in (center_y - 0.24, center_y + 0.24):
            rotated_box(mesh, (x, y, 0.27), (0.26, 0.035, 0.035), GRILLE, rot=(0, 0, math.pi / 4))
            rotated_box(mesh, (x, y, 0.27), (0.26, 0.035, 0.035), GRILLE, rot=(0, 0, -math.pi / 4))
    mesh.box((0, center_y - height / 2 - 0.11, 0.22), (width + 0.34, 0.14, 0.22), SLAB)
    return mesh


def or_roof_tank(variant: int) -> KitMesh:
    mesh = KitMesh()
    for x in (-0.52, 0.52):
        for z in (-0.52, 0.52):
            mesh.box((x, 0.23, z), (0.1, 0.46, 0.1), PIPE)
    if variant == 1:
        cylinder(mesh, (0, 1.12, 0), 0.66, 1.28, 12, TANK)
        cylinder(mesh, (0, 1.79, 0), 0.7, 0.09, 12, TANK_DARK)
        cylinder(mesh, (0, 0.91, 0), 0.675, 0.045, 12, TANK_DARK)
        cylinder(mesh, (0, 1.45, 0), 0.675, 0.045, 12, TANK_DARK)
        cylinder(mesh, (0.42, 0.62, 0.1), 0.045, 0.7, 6, PIPE)
    else:
        mesh.box((0, 1.13, 0), (1.42, 1.3, 1.36), TANK)
        mesh.box((0, 1.82, 0), (1.52, 0.1, 1.46), TANK_DARK)
        for x in (-0.48, 0.48):
            mesh.box((x, 1.13, 0.7), (0.07, 1.34, 0.06), TANK_DARK)
        for y in (0.76, 1.48):
            mesh.box((0, y, 0.7), (1.46, 0.06, 0.06), TANK_DARK)
        cylinder(mesh, (-0.42, 0.58, 0.42), 0.045, 0.66, 6, PIPE)
    return mesh


MODULES = (
    ('or_window', 'facade', or_window, (1, 2)),
    ('or_balcony', 'facade', or_balcony, (1, 2)),
    ('or_wall', 'facade', or_wall, (1, 2)),
    ('or_stair_window', 'facade', or_stair_window, (1, 2)),
    ('or_roof_tank', 'roof', or_roof_tank, (1, 2)),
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


def facade_unit(kind: str, variant: int) -> KitMesh:
    if kind == 'window':
        return or_window(variant)
    if kind == 'balcony':
        return or_balcony(variant)
    if kind == 'stair':
        return or_stair_window(variant)
    return or_wall(variant)


def old_building(x, width_bays, floors, seed: int) -> KitMesh:
    mesh = KitMesh()
    width = width_bays * BAY
    depth = 7.8
    top = floors * FLOOR
    front_z = depth / 2 - 0.1
    mesh.box((x, top / 2, 0), (width, top, depth), STONE if seed % 2 else WALL)
    plans = (
        ('stair', 'wall', 'window', 'balcony', 'wall'),
        ('wall', 'window', 'balcony', 'wall', 'stair'),
        ('stair', 'window', 'wall', 'balcony', 'window'),
    )
    plan = plans[seed % len(plans)]
    for floor in range(floors):
        y = floor * FLOOR
        for bay, kind in enumerate(plan):
            bx = x - width / 2 + BAY / 2 + bay * BAY
            if floor == 0:
                mesh.box((bx, 1.35, front_z + 0.15), (2.68, 2.7, 0.12), SHOP[(bay + seed) % len(SHOP)])
                mesh.box((bx, 1.32, front_z + 0.23), (2.42, 2.35, 0.06), SHUTTER)
                for line in range(7):
                    mesh.box((bx, 0.36 + line * 0.31, front_z + 0.28), (2.38, 0.035, 0.035), DARK)
                mesh.box((bx, 2.83, front_z + 0.22), (2.9, 0.42, 0.18), SHOP[(bay + seed) % len(SHOP)])
            else:
                variant = 1 + (bay + floor + seed) % 2
                add_translated(mesh, facade_unit(kind, variant), (bx, y, front_z))
        mesh.box((x, y + 0.04, front_z + 0.02), (width, 0.1, 0.16), GROUT)
    mesh.box((x, top + 0.12, 0), (width + 0.2, 0.24, depth + 0.2), SLAB)
    mesh.box((x, top + 0.42, front_z - 0.05), (width, 0.6, 0.18), WALL)
    mesh.box((x - width / 2 + 1.5, top + 1.05, -1.2), (2.2, 1.9, 2.4), WALL)
    mesh.box((x - width / 2 + 1.5, top + 2.04, -1.2), (2.36, 0.14, 2.56), SLAB)
    add_translated(mesh, or_roof_tank(1 + seed % 2), (x + width / 2 - 1.6, top + 0.24, -1.4))
    for side in (-1, 1):
        for floor in range(2, floors, 2):
            add_translated(mesh, or_window(1 + (floor + seed) % 2),
                           (x + side * (width / 2 - 0.08), floor * FLOOR, -1.4), yaw=side * math.pi / 2)
    return mesh


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((0, -0.08, -7.5), (76, 0.14, 16), ROAD)
    scene.box((0, 0.02, 3.2), (76, 0.2, 6.4), PAVE)
    scene.box((0, 0.14, 0.15), (76, 0.08, 0.16), LINE)
    for index, (x, bays, floors) in enumerate(((-25.5, 5, 7), (-8.1, 5, 6), (9.6, 5, 8))):
        add_translated(scene, old_building(x, bays, floors, index), (0, 0.16, 5.2))
    for x in range(-34, 40, 8):
        scene.box((x, -0.005, -7.5), (3.6, 0.03, 0.12), LINE)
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
    world = bpy.data.worlds.new('OldResidentialWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.66, 0.73, 0.78, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.25
    scene.world = world
    sun = bpy.data.lights.new('OldResidentialSun', 'SUN')
    sun.energy = 2.8
    sun.angle = math.radians(9)
    sun_obj = bpy.data.objects.new('OldResidentialSun', sun)
    sun_obj.rotation_euler = Vector((-0.8, -0.6, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    fill = bpy.data.lights.new('OldResidentialFill', 'AREA')
    fill.shape = 'RECTANGLE'
    fill.size, fill.size_y = 55.0, 18.0
    fill.energy = 1500
    fill_obj = bpy.data.objects.new('OldResidentialFill', fill)
    fill_obj.location = (0.0, -24.0, 28.0)
    scene.collection.objects.link(fill_obj)
    mesh = new_mesh(sample_scene(), 'OldResidentialStreet')
    scene.collection.objects.link(bpy.data.objects.new('OldResidentialStreet', mesh))
    camera = bpy.data.cameras.new('OldResidentialCam')
    camera.lens = 40
    camera.clip_start = 0.5
    camera.clip_end = 2000
    cam = bpy.data.objects.new('OldResidentialCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((0.0, -62.0, 15.0)), Vector((0.0, 0.0, 13.0))),
        ('45', Vector((44.0, -54.0, 34.0)), Vector((0.0, 0.0, 14.0))),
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
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-099')


if __name__ == '__main__':
    main()
