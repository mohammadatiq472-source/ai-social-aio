"""街道件第二批（T-106）：6 个模块 / 8 个变体 + 街景样板。"""

from __future__ import annotations

import json
import math
import shutil
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import ALL_BUILDINGS, KitMesh, blender_space, matte_material

BUDGET = 500
FRAME = 0x355F63
FRAME_DARK = 0x29484C
BUS_FRAME = 0x2F5D4F
BUS_DARK = 0x21483D
BUS_ROOF = 0x85918F
GLASS = 0x77979D
GLASS_LIGHT = 0xA9C1C2
METAL = 0xAAB4B2
METAL_DARK = 0x657477
WHITE = 0xECEDE6
RED = 0xB84A42
BLUE = 0x356B93
DARK = 0x354347
ROAD = 0x747A79
PAVE = 0xC7C1B3
LINE = 0xE8E2D5
BUILDING = (0xC9C3B5, 0xD8D1C2, 0xB9C2BC)
BIKE_COLORS = (0xD8AD3E, 0x3F8190, 0xB45D50)
AD_ROOT = Path(__file__).resolve().parents[4] / 'world/assets/city/ads'
AD_VARIANTS = {
    1: 'wage-rights', 2: 'wage-rights', 3: 'civility',
    4: 'waste-sorting', 5: 'wage-rights', 6: 'waste-sorting',
}


def new_mesh(builder: KitMesh, name: str, material=None):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v, False) for v in builder.vertices], [], builder.faces)
    mesh.update()
    colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(builder.colors)}
    for value, rgb in zip(colors.data, builder.colors):
        value.color_srgb = palette[rgb]
    if material is not None:
        uv = mesh.uv_layers.new(name='UVMap')
        white = (0.98, 0.98)
        for layer in uv.data:
            layer.uv = white
        face_index = getattr(builder, 'ad_face_start', None)
        if face_index is not None:
            ad_uv = ((0, 0), (0.96, 0), (0.96, 0.96), (0, 0.96))
            for index, loop_index in enumerate(mesh.polygons[face_index].loop_indices):
                uv.data[loop_index].uv = ad_uv[index]
    mesh.materials.append(material or matte_material(0.9))
    return mesh


def bus_stop_material(variant: int):
    name = f'CityKit_BusStopAd_v{variant}'
    material = bpy.data.materials.get(name)
    if material is not None:
        return material
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    shader = nodes.get('Principled BSDF')
    shader.inputs['Metallic'].default_value = 0.05
    shader.inputs['Roughness'].default_value = 0.58
    colors = nodes.new('ShaderNodeVertexColor')
    colors.layer_name = 'Col'
    uv = nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'
    ad_name = AD_VARIANTS[variant]
    ad_image = bpy.data.images.load(str(AD_ROOT / f'{ad_name}.png'), check_existing=True)
    ad_image.pack()
    ad_image.colorspace_settings.name = 'sRGB'
    ad_texture = nodes.new('ShaderNodeTexImage')
    ad_texture.image = ad_image
    ad_texture.interpolation = 'Linear'
    links.new(uv.outputs['UV'], ad_texture.inputs['Vector'])
    multiply = nodes.new('ShaderNodeMixRGB')
    multiply.blend_type = 'MULTIPLY'
    multiply.inputs[0].default_value = 1
    links.new(colors.outputs['Color'], multiply.inputs[1])
    links.new(ad_texture.outputs['Color'], multiply.inputs[2])
    links.new(multiply.outputs['Color'], shader.inputs['Base Color'])
    mask_image = bpy.data.images.load(str(AD_ROOT / f'{ad_name}-emission.png'), check_existing=True)
    mask_image.pack()
    mask_image.colorspace_settings.name = 'Non-Color'
    emission = nodes.new('ShaderNodeTexImage')
    emission.image = mask_image
    emission.interpolation = 'Linear'
    links.new(uv.outputs['UV'], emission.inputs['Vector'])
    links.new(emission.outputs['Color'], shader.inputs['Emission Color'])
    shader.inputs['Emission Strength'].default_value = 1.1
    return material


def normalize_anchor(mesh: KitMesh):
    axes = list(zip(*mesh.vertices))
    lows = [min(axis) for axis in axes]
    highs = [max(axis) for axis in axes]
    offset = (-(lows[0] + highs[0]) / 2, -lows[1], -(lows[2] + highs[2]) / 2)
    mesh.vertices = [tuple(v[i] + offset[i] for i in range(3)) for v in mesh.vertices]
    return tuple(highs[i] - lows[i] for i in range(3))


def publish(module, variant, builder: KitMesh):
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    size = normalize_anchor(builder)
    material = bus_stop_material(variant) if module == 'st2_bus_stop' else None
    mesh = new_mesh(builder, name, material)
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = 'street'
    collection['kit_fits'] = ALL_BUILDINGS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    bounds = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    print(f'{name}: triangles {triangles}/{BUDGET}, size {size}, bounds {bounds}', flush=True)
    if triangles > BUDGET:
        raise ValueError(f'{name} 超出街道件预算')
    if abs(bounds[0] + bounds[3]) > 0.001 or abs(bounds[2] + bounds[5]) > 0.001 or abs(bounds[1]) > 0.001:
        raise ValueError(f'{name} 锚点不是底面中心')


def cylinder(mesh: KitMesh, center, radius, height, segments, color, axis='Y'):
    cx, cy, cz = center
    ring = [(math.cos(i * math.tau / segments) * radius,
             math.sin(i * math.tau / segments) * radius) for i in range(segments)]

    def point(x, y, along):
        return (cx + x, cy + y, cz + along) if axis == 'Z' else (cx + x, cy + along, cz + y)

    verts, faces = [], []
    for i in range(segments):
        a, b = ring[i], ring[(i + 1) % segments]
        base = len(verts)
        verts.extend([point(*a, -height / 2), point(*a, height / 2),
                      point(*b, height / 2), point(*b, -height / 2)])
        faces.append((base, base + 1, base + 2, base + 3))
    for along, up in ((-height / 2, False), (height / 2, True)):
        tip = len(verts)
        verts.append(point(0, 0, along))
        for i in range(segments):
            a, b = ring[i], ring[(i + 1) % segments]
            base = len(verts)
            verts.extend([point(*a, along), point(*b, along)])
            faces.append((tip, base + 1, base) if up else (tip, base, base + 1))
    mesh.surface(verts, faces, color)


def beam(mesh: KitMesh, start, end, thickness, color):
    a, b = Vector(start), Vector(end)
    direction = b - a
    matrix = Matrix.Translation((a + b) * 0.5) @ direction.to_track_quat('Y', 'Z').to_matrix().to_4x4()
    half = thickness / 2
    local = [(-half, -direction.length / 2, -half), (half, -direction.length / 2, -half),
             (half, direction.length / 2, -half), (-half, direction.length / 2, -half),
             (-half, -direction.length / 2, half), (half, -direction.length / 2, half),
             (half, direction.length / 2, half), (-half, direction.length / 2, half)]
    mesh.surface([tuple(matrix @ Vector(v)) for v in local],
                 [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                  (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)], color)


def wheel(mesh: KitMesh, x, y):
    segments = 12
    outer, inner = 0.34, 0.265
    verts, tire_faces, rim_faces = [], [], []
    for i in range(segments):
        a, b = i * math.tau / segments, (i + 1) * math.tau / segments
        base = len(verts)
        verts.extend([(x + math.cos(a) * outer, y + math.sin(a) * outer, 0),
                      (x + math.cos(b) * outer, y + math.sin(b) * outer, 0),
                      (x + math.cos(b) * inner, y + math.sin(b) * inner, 0),
                      (x + math.cos(a) * inner, y + math.sin(a) * inner, 0)])
        tire_faces.append((base, base + 1, base + 2, base + 3))
        rim_faces.append((base + 3, base + 2, base + 1, base))
    mesh.surface(verts, tire_faces, DARK)
    mesh.surface(verts, rim_faces, METAL)
    cylinder(mesh, (x, y, 0), 0.045, 0.09, 6, METAL_DARK, axis='Z')
    for angle in (0.0, math.tau / 3, math.tau * 2 / 3):
        beam(mesh, (x, y, 0), (x + math.cos(angle) * 0.25, y + math.sin(angle) * 0.25, 0), 0.012, METAL)


def bus_stop(variant: int = 1) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.06, 0), (5.2, 0.12, 1.8), BUS_DARK)
    mesh.box((0, 2.64, 0), (5.4, 0.16, 1.9), BUS_ROOF)
    mesh.box((0, 2.54, 0.9), (5.4, 0.12, 0.08), BUS_FRAME)
    for x in (-2.42, 2.42):
        for z in (-0.76, 0.76):
            mesh.box((x, 1.3, z), (0.1, 2.52, 0.1), BUS_FRAME)
    mesh.box((0, 1.3, -0.8), (4.85, 2.24, 0.05), GLASS)
    for x in (-2.4, -0.8, 0.8, 2.4):
        mesh.box((x, 1.3, -0.76), (0.07, 2.3, 0.07), BUS_DARK)
    for y in (0.24, 2.38):
        mesh.box((0, y, -0.76), (4.9, 0.07, 0.07), BUS_DARK)
    mesh.box((-2.47, 1.3, 0), (0.05, 2.24, 1.42), GLASS_LIGHT)
    mesh.box((0, 0.54, -0.26), (3.55, 0.1, 0.5), METAL)
    for x in (-1.48, 1.48):
        mesh.box((x, 0.26, -0.26), (0.08, 0.5, 0.42), BUS_DARK)
    mesh.box((0.12, 1.43, 0.79), (3.78, 1.98, 0.09), BUS_FRAME)
    mesh.box((0.12, 1.43, 0.842), (3.6, 1.8, 0.025), WHITE)
    mesh.ad_face_start = len(mesh.faces)
    mesh.surface([
        (-1.68, 0.54, 0.858), (1.92, 0.54, 0.858),
        (1.92, 2.32, 0.858), (-1.68, 2.32, 0.858),
    ], [(0, 1, 2, 3)], WHITE)
    cylinder(mesh, (2.27, 1.4, 0.88), 0.045, 2.8, 8, BUS_DARK)
    mesh.box((2.27, 2.2, 0.9), (0.68, 1.0, 0.09), WHITE)
    mesh.box((2.27, 2.2, 0.96), (0.58, 0.9, 0.04), BLUE)
    mesh.box((2.27, 2.28, 0.99), (0.34, 0.18, 0.025), WHITE)
    mesh.box((2.27, 2.04, 0.99), (0.42, 0.07, 0.025), WHITE)
    for x in (2.09, 2.45):
        mesh.box((x, 2.2, 1.0), (0.055, 0.12, 0.025), WHITE)
    return mesh


def metro_entrance() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.08, 0), (6.2, 0.16, 4.2), METAL_DARK)
    mesh.box((0, 3.34, 0), (6.0, 0.18, 4.0), WHITE)
    mesh.box((0, 3.22, 0), (5.7, 0.06, 3.7), METAL)
    for z in (-2.0, 2.0):
        mesh.box((0, 3.34, z), (6.0, 0.34, 0.1), RED)
    for x in (-2.72, 2.72):
        for z in (-1.68, 1.68):
            mesh.box((x, 1.66, z), (0.16, 3.3, 0.16), RED)
    for x in (-2.5, 2.5):
        mesh.box((x, 1.28, 0), (0.18, 2.4, 3.35), WHITE)
        mesh.box((x, 1.28, 1.7), (0.22, 2.5, 0.12), RED)
    mesh.box((0, 1.25, 0.15), (3.8, 2.4, 0.16), DARK)
    for x in (-1.25, 0, 1.25):
        mesh.box((x, 1.22, 0.27), (0.07, 2.3, 0.06), METAL)
    for x in (-0.63, 0.63):
        mesh.box((x, 1.22, 0.29), (1.16, 2.18, 0.035), GLASS)
    for index in range(3):
        mesh.box((0, 0.12 + index * 0.08, 1.28 - index * 0.42), (3.9, 0.16 + index * 0.16, 0.5), METAL)
    mesh.box((0, 0.23, 1.73), (3.9, 0.035, 0.18), 0xC7AD62)
    for x in (-1.85, 1.85):
        beam(mesh, (x, 0.42, 0.82), (x, 1.18, 0.18), 0.055, METAL)
    mesh.box((0, 2.72, 1.83), (2.5, 0.7, 0.12), RED)
    mesh.box((0, 2.72, 1.91), (2.32, 0.54, 0.04), WHITE)
    mesh.box((0, 2.77, 1.95), (0.62, 0.11, 0.03), RED)
    mesh.box((-0.2, 2.55, 1.95), (0.11, 0.42, 0.03), RED)
    mesh.box((0.2, 2.55, 1.95), (0.11, 0.42, 0.03), RED)
    for x in (-1.8, -0.6, 0.6, 1.8):
        mesh.box((x, 3.13, 0), (0.08, 0.08, 3.7), METAL_DARK)
    return mesh


def traffic_light() -> KitMesh:
    mesh = KitMesh()
    cylinder(mesh, (-1.5, 2.7, 0), 0.09, 5.4, 8, METAL_DARK)
    cylinder(mesh, (-1.5, 0.14, 0), 0.2, 0.28, 8, METAL_DARK)
    mesh.box((-1.5, 0.04, 0), (0.48, 0.08, 0.48), DARK)
    beam(mesh, (-1.5, 5.25, 0), (0.72, 5.25, 0), 0.11, METAL_DARK)
    beam(mesh, (0.72, 5.25, 0), (0.72, 5.02, 0.25), 0.09, METAL_DARK)
    mesh.box((0.72, 4.91, 0.3), (1.62, 0.54, 0.42), DARK)
    mesh.box((0.72, 4.91, 0.525), (1.46, 0.4, 0.035), 0x222B2D)
    for index, color in enumerate((RED, 0xD7A940, 0x4E9464)):
        x = 0.22 + index * 0.5
        cylinder(mesh, (x, 4.91, 0.57), 0.135, 0.06, 8, color, axis='Z')
        mesh.box((x, 5.17, 0.6), (0.34, 0.07, 0.24), DARK)
    mesh.box((-1.5, 1.42, 0.12), (0.34, 0.62, 0.24), METAL)
    mesh.box((-1.5, 1.42, 0.25), (0.26, 0.5, 0.025), METAL_DARK)
    mesh.box((-1.5, 3.55, 0.1), (0.2, 0.16, 0.04), 0xD7A940)
    return mesh


def street_sign() -> KitMesh:
    mesh = KitMesh()
    cylinder(mesh, (0, 2.9, 0), 0.065, 5.8, 8, METAL_DARK)
    mesh.box((0, 0.04, 0), (0.34, 0.08, 0.34), DARK)
    mesh.box((0, 4.72, 0.08), (3.4, 0.86, 0.12), BLUE)
    for y in (4.34, 5.1):
        mesh.box((0, y, 0.15), (3.24, 0.045, 0.025), WHITE)
    for x in (-1.62, 1.62):
        mesh.box((x, 4.72, 0.15), (0.045, 0.72, 0.025), WHITE)
    mesh.box((-0.36, 4.72, 0.16), (1.25, 0.12, 0.03), WHITE)
    mesh.box((0.46, 4.87, 0.16), (0.46, 0.12, 0.03), WHITE)
    mesh.box((0.46, 4.57, 0.16), (0.46, 0.12, 0.03), WHITE)
    mesh.box((0, 3.98, 0.07), (1.8, 0.46, 0.1), BLUE)
    mesh.box((0, 3.98, 0.13), (1.42, 0.08, 0.025), WHITE)
    mesh.box((0, 5.84, 0), (0.18, 0.08, 0.18), METAL)
    return mesh


def bike(variant: int) -> KitMesh:
    mesh = KitMesh()
    color = BIKE_COLORS[variant - 1]
    wheel(mesh, -0.55, 0.34)
    wheel(mesh, 0.55, 0.34)
    for start, end in (
        ((-0.55, 0.34, 0), (-0.08, 0.34, 0)),
        ((-0.55, 0.34, 0), (-0.2, 0.82, 0)),
        ((-0.08, 0.34, 0), (-0.2, 0.82, 0)),
        ((-0.08, 0.34, 0), (0.36, 0.8, 0)),
        ((-0.2, 0.82, 0), (0.36, 0.8, 0)),
        ((0.36, 0.8, 0), (0.55, 0.34, 0)),
    ):
        beam(mesh, start, end, 0.055, color)
    beam(mesh, (-0.2, 0.82, 0), (-0.24, 0.98, 0), 0.045, METAL_DARK)
    mesh.box((-0.27, 1.0, 0), (0.3, 0.07, 0.18), DARK)
    beam(mesh, (0.36, 0.8, 0), (0.31, 1.04, 0), 0.045, METAL_DARK)
    beam(mesh, (0.31, 1.04, -0.22), (0.31, 1.04, 0.22), 0.04, METAL_DARK)
    for z in (-0.22, 0.22):
        mesh.box((0.31, 1.04, z), (0.12, 0.055, 0.1), DARK)
    for z in (-0.11, 0.11):
        beam(mesh, (-0.08, 0.34, z), (-0.02, 0.28, z), 0.035, METAL_DARK)
    mesh.box((-0.08, 0.35, 0), (0.24, 0.16, 0.08), METAL_DARK)
    mesh.box((0.55, 0.86, 0), (0.34, 0.26, 0.34), METAL)
    for z in (-0.18, 0.18):
        mesh.box((0.55, 1.01, z), (0.4, 0.045, 0.045), METAL_DARK)
    for x in (0.39, 0.71):
        mesh.box((x, 0.86, 0.18), (0.035, 0.26, 0.035), METAL_DARK)
        mesh.box((x, 0.86, -0.18), (0.035, 0.26, 0.035), METAL_DARK)
    matrix = Matrix.Rotation(-math.pi / 2, 4, 'Y')
    mesh.vertices = [tuple(matrix @ Vector(v)) for v in mesh.vertices]
    return mesh


def railing() -> KitMesh:
    mesh = KitMesh()
    for x in (-2.0, -1.0, 0.0, 1.0, 2.0):
        mesh.box((x, 0.56, 0), (0.08, 1.12, 0.08), METAL)
        mesh.box((x, 0.04, 0), (0.24, 0.08, 0.2), METAL_DARK)
    for y in (0.52, 1.04):
        mesh.box((0, y, 0), (4.12, 0.075, 0.075), METAL)
    for x in (-1.5, -0.5, 0.5, 1.5):
        beam(mesh, (x - 0.42, 0.14, 0), (x + 0.42, 0.94, 0), 0.045, METAL_DARK)
    for x in (-2.06, 2.06):
        mesh.box((x, 1.04, 0), (0.12, 0.12, 0.12), METAL_DARK)
    for x in (-1.3, 0.0, 1.3):
        mesh.box((x, 0.86, 0.047), (0.18, 0.055, 0.02), WHITE)
    return mesh


MODULES = (
    ('st2_bus_stop', bus_stop, (1, 2, 3, 4, 5, 6)),
    ('st2_metro_entrance', metro_entrance, (1,)),
    ('st2_traffic_light', traffic_light, (1,)),
    ('st2_street_sign', street_sign, (1,)),
    ('st2_bike', bike, (1, 2, 3)),
    ('st2_railing', railing, (1,)),
)


def build_all():
    for module, builder, variants in MODULES:
        for variant in variants:
            mesh = builder(variant) if module in ('st2_bike', 'st2_bus_stop') else builder()
            publish(module, variant, mesh)


def normalize_registry(only_bus_stop=False):
    root = Path(__file__).resolve().parents[4]
    path = root / 'world/assets/city/kit/registry.json'
    registry = json.loads(path.read_text(encoding='utf-8'))
    for module_id, entry in registry['modules'].items():
        if only_bus_stop and module_id != 'st2_bus_stop':
            continue
        if not only_bus_stop and not module_id.startswith('st2_'):
            continue
        low, high = entry['bounds']['min'], entry['bounds']['max']
        entry['bounds'] = {
            'min': [low[0], low[2], -high[1]],
            'max': [high[0], high[2], -low[1]],
        }
        if abs(entry['bounds']['min'][1]) > 0.001:
            raise ValueError(f'{module_id} 规范化后底面不在 Y=0')
    path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'normalized st2_ bounds → {path}', flush=True)


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.vertices)
    target.vertices.extend(tuple(matrix @ Vector(v)) for v in source.vertices)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((0, -0.08, -6.5), (68, 0.14, 15), ROAD)
    scene.box((0, 0.03, 4.0), (68, 0.2, 7.0), PAVE)
    scene.box((0, 0.16, 0.55), (68, 0.26, 0.18), METAL_DARK)
    for x in range(-30, 38, 8):
        scene.box((x, 0.005, -6.5), (3.6, 0.025, 0.12), LINE)
    for x in range(-4, 5):
        scene.box((x * 0.72, 0.015, -1.1), (0.42, 0.03, 4.2), LINE)
    for index, (x, width, height) in enumerate(((-23, 14, 8), (-6, 18, 11), (14, 16, 9), (29, 12, 7))):
        scene.box((x, height / 2 + 0.16, 11.5), (width, height, 7), BUILDING[index % len(BUILDING)])
        scene.box((x, 2.0, 7.93), (width - 1.0, 2.8, 0.08), GLASS)
        scene.box((x, height + 0.3, 11.5), (width + 0.2, 0.28, 7.2), METAL_DARK)
    add_translated(scene, bus_stop(), (-17, 0.16, 5.1), math.pi)
    add_translated(scene, metro_entrance(), (8.5, 0.16, 6.0), math.pi)
    add_translated(scene, traffic_light(), (-4.5, 0.16, -0.2), math.pi)
    add_translated(scene, street_sign(), (22.5, 0.16, 1.0), math.pi)
    for index, x in enumerate((-9.0, -6.6, 18.5), start=1):
        add_translated(scene, bike(index), (x, 0.16, 2.4), math.pi / 2 - 0.12)
    for x in (-27.0, -22.0, 15.5, 20.5):
        add_translated(scene, railing(), (x, 0.16, 0.95))
    return scene


def render_sample(folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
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
    world = bpy.data.worlds.new('Street2World')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.7, 0.77, 0.82, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.2
    scene.world = world
    sun = bpy.data.lights.new('Street2Sun', 'SUN')
    sun.energy = 2.8
    sun.angle = math.radians(9)
    sun_obj = bpy.data.objects.new('Street2Sun', sun)
    sun_obj.rotation_euler = Vector((-0.7, -0.5, -0.6)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    mesh = new_mesh(sample_scene(), 'Street2Sample')
    scene.collection.objects.link(bpy.data.objects.new('Street2Sample', mesh))
    camera = bpy.data.cameras.new('Street2Cam')
    camera.lens = 43
    camera.clip_start = 0.5
    camera.clip_end = 2000
    cam = bpy.data.objects.new('Street2Cam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((0.0, 49.0, 18.0)), Vector((0.0, -4.0, 7.0))),
        ('45', Vector((43.0, 48.0, 31.0)), Vector((0.0, -4.0, 8.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'street-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def render_bus_stop_preview(folder: Path, catalog_only=False):
    folder.mkdir(parents=True, exist_ok=True)
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = True
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.render.resolution_x, scene.render.resolution_y = 1400, 1000
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('BusStopWorld')
    world.use_nodes = True
    scene.world = world
    sun = bpy.data.lights.new('BusStopSun', 'SUN')
    sun.angle = math.radians(12)
    sun_obj = bpy.data.objects.new('BusStopSun', sun)
    sun_obj.rotation_euler = Vector((-0.8, -0.35, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    ground = KitMesh()
    ground.box((0, -0.08, 0), (14, 0.16, 8), PAVE)
    ground.box((0, 2.4, -3.4), (14, 4.8, 0.2), BUILDING[0])
    ground_obj = bpy.data.objects.new('BusStopGround', new_mesh(ground, 'BusStopGround'))
    scene.collection.objects.link(ground_obj)
    material = bus_stop_material(1)
    shelter = bus_stop(1)
    shelter_obj = bpy.data.objects.new('BusStopShelter', new_mesh(shelter, 'BusStopShelter', material))
    scene.collection.objects.link(shelter_obj)
    camera = bpy.data.cameras.new('BusStopCam')
    camera.lens = 52
    camera.clip_start = 0.1
    camera.clip_end = 100
    cam = bpy.data.objects.new('BusStopCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    position = Vector(blender_space((7.2, 4.4, 8.5), False))
    target = Vector(blender_space((0, 1.3, 0), False))
    cam.location = position
    cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
    background = world.node_tree.nodes['Background']
    if catalog_only:
        catalog = Path(__file__).resolve().parents[4] / 'world/assets/city/kit/catalog'
        catalog.mkdir(parents=True, exist_ok=True)
        scene.render.resolution_x, scene.render.resolution_y = 512, 512
        scene.cycles.samples = 16
        background.inputs['Color'].default_value = (0.68, 0.77, 0.84, 1)
        background.inputs['Strength'].default_value = 0.85
        sun.energy = 2.6
        for variant in range(1, 7):
            variant_material = bus_stop_material(variant)
            variant_material.node_tree.nodes.get('Principled BSDF').inputs['Emission Strength'].default_value = 0.15
            shelter_obj.data = new_mesh(bus_stop(variant), f'BusStopCatalog{variant}', variant_material)
            scene.render.filepath = str(catalog / f'st2_bus_stop__v{variant}.png')
            bpy.ops.render.render(write_still=True)
            print(f'catalog → {scene.render.filepath}', flush=True)
        shutil.copyfile(catalog / 'st2_bus_stop__v1.png', catalog / 'st2_bus_stop.png')
        return
    shader = material.node_tree.nodes.get('Principled BSDF')
    for name, strength, sun_energy, emission in (
        ('day', 0.85, 2.6, 0.15),
        ('night', 0.12, 0.08, 0.55),
    ):
        background.inputs['Color'].default_value = (0.68, 0.77, 0.84, 1) if name == 'day' else (0.025, 0.045, 0.08, 1)
        background.inputs['Strength'].default_value = strength
        sun.energy = sun_energy
        shader.inputs['Emission Strength'].default_value = emission
        scene.render.filepath = str(folder / f'bus-stop-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--normalize-registry' in argv:
        normalize_registry()
        return
    if '--normalize-bus-stop-registry' in argv:
        normalize_registry(only_bus_stop=True)
        return
    build_all()
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-106')
    if '--preview' in argv:
        render_bus_stop_preview(Path(__file__).resolve().parents[4] / 'tmp/agents/T-122')
    if '--catalog' in argv:
        render_bus_stop_preview(Path(__file__).resolve().parents[4] / 'tmp/agents/T-122', catalog_only=True)


if __name__ == '__main__':
    main()
