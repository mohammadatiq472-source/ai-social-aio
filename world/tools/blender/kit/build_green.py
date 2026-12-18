"""深圳绿化组件（T-107）：3 种行道树、灌木带与花坛。"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import ALL_BUILDINGS, KitMesh, blender_space, matte_material

TREE_BUDGET = 400
STREET_BUDGET = 500
GREEN_FITS = 'tower,office,residential,urban_village,civic,landmark,generic'

BARK = (0x716654, 0x655B4D)
LEAF = (0x53785B, 0x486D50)
LEAF_LIGHT = (0x648767, 0x577A5C)
BLOSSOM = (0xB7658F, 0xC783A4)
BLOSSOM_LIGHT = 0xE2A0B9
SOIL = 0x625B4B
CONCRETE = 0xC8C2B3
CONCRETE_LIGHT = 0xDED8C9
ROAD = 0x747A79
PAVE = 0xC7C1B3
LINE = 0xE8E2D5
BUILDING = (0xC9C3B5, 0xD8D1C2, 0xB9C2BC)
FLOWERS = ((0xD88A68, 0xE6B654), (0xC783A4, 0xE0A2BB))

T = (1.0 + math.sqrt(5.0)) / 2.0
ICO_VERTICES = (
    (-1, T, 0), (1, T, 0), (-1, -T, 0), (1, -T, 0),
    (0, -1, T), (0, 1, T), (0, -1, -T), (0, 1, -T),
    (T, 0, -1), (T, 0, 1), (-T, 0, -1), (-T, 0, 1),
)
ICO_FACES = (
    (0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11),
    (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6), (7, 1, 8),
    (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9),
    (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1),
)


def ico(subdivisions: int = 1):
    vertices = [Vector(v).normalized() for v in ICO_VERTICES]
    faces = list(ICO_FACES)
    for _ in range(subdivisions):
        midpoint_cache = {}
        next_faces = []
        for a, b, c in faces:
            mids = []
            for start, end in ((a, b), (b, c), (c, a)):
                key = tuple(sorted((start, end)))
                if key not in midpoint_cache:
                    midpoint_cache[key] = len(vertices)
                    vertices.append((vertices[start] + vertices[end]).normalized())
                mids.append(midpoint_cache[key])
            ab, bc, ca = mids
            next_faces.extend(((a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)))
        faces = next_faces
    return vertices, faces


ICO0 = ico(0)
ICO1 = ico(1)


def blob(mesh: KitMesh, center, scale, color, *, subdivisions=1):
    vertices, faces = ICO1 if subdivisions else ICO0
    cx, cy, cz = center
    sx, sy, sz = scale
    mesh.surface([(cx + v.x * sx, cy + v.y * sy, cz + v.z * sz) for v in vertices], faces, color)


def cylinder(mesh: KitMesh, center, radius, height, segments, color, top_radius=None):
    cx, cy, cz = center
    top_radius = radius if top_radius is None else top_radius
    vertices, faces = [], []
    for index in range(segments):
        angle = index * math.tau / segments
        next_angle = (index + 1) * math.tau / segments
        lower = math.cos(angle) * radius, math.sin(angle) * radius
        lower_next = math.cos(next_angle) * radius, math.sin(next_angle) * radius
        upper = math.cos(angle) * top_radius, math.sin(angle) * top_radius
        upper_next = math.cos(next_angle) * top_radius, math.sin(next_angle) * top_radius
        base = len(vertices)
        vertices.extend(((cx + lower[0], cy - height / 2, cz + lower[1]),
                         (cx + lower_next[0], cy - height / 2, cz + lower_next[1]),
                         (cx + upper_next[0], cy + height / 2, cz + upper_next[1]),
                         (cx + upper[0], cy + height / 2, cz + upper[1])))
        faces.append((base, base + 3, base + 2, base + 1))
    for y, up in ((cy - height / 2, False), (cy + height / 2, True)):
        tip = len(vertices)
        vertices.append((cx, y, cz))
        for index in range(segments):
            angle = index * math.tau / segments
            next_angle = (index + 1) * math.tau / segments
            base = len(vertices)
            vertices.extend(((cx + math.cos(angle) * (radius if not up else top_radius), y,
                              cz + math.sin(angle) * (radius if not up else top_radius)),
                             (cx + math.cos(next_angle) * (radius if not up else top_radius), y,
                              cz + math.sin(next_angle) * (radius if not up else top_radius))))
            faces.append((tip, base + 1, base) if up else (tip, base, base + 1))
    mesh.surface(vertices, faces, color)


def beam(mesh: KitMesh, start, end, thickness, color):
    a, b = Vector(start), Vector(end)
    direction = b - a
    matrix = Matrix.Translation((a + b) * 0.5) @ direction.to_track_quat('Y', 'Z').to_matrix().to_4x4()
    half = thickness / 2
    length = direction.length / 2
    local = [(-half, -length, -half), (half, -length, -half),
             (half, length, -half), (-half, length, -half),
             (-half, -length, half), (half, -length, half),
             (half, length, half), (-half, length, half)]
    mesh.surface([tuple(matrix @ Vector(v)) for v in local],
                 [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                  (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)], color)


def banyan(variant: int) -> KitMesh:
    mesh = KitMesh()
    spread = 1.0 if variant == 1 else 0.92
    cylinder(mesh, (0, 1.5, 0), 0.34, 3.0, 8, BARK[variant - 1], 0.23)
    for x, z in ((-0.52, 0.15), (0.52, -0.1)):
        mesh.box((x, 0.14, z), (0.16, 0.28, 1.3), BARK[variant - 1])
    for angle in (0.0, math.tau / 3):
        end = (math.cos(angle) * 1.55 * spread, 4.15, math.sin(angle) * 1.55 * spread)
        beam(mesh, (0, 2.55, 0), end, 0.22, BARK[variant - 1])
    blob(mesh, (0, 4.75, 0), (2.5 * spread, 1.55, 2.25 * spread), LEAF[variant - 1])
    for angle in (math.tau / 3, math.pi, math.tau * 5 / 3):
        blob(mesh, (math.cos(angle) * 1.65 * spread, 4.45, math.sin(angle) * 1.65 * spread),
             (1.95 * spread, 1.35, 1.85 * spread), LEAF_LIGHT[variant - 1] if variant == 2 else LEAF[variant - 1])
    return mesh


def palm(variant: int) -> KitMesh:
    mesh = KitMesh()
    height = 8.2 if variant == 1 else 7.7
    cylinder(mesh, (0, height / 2, 0), 0.24, height, 10, BARK[variant - 1], 0.14)
    for index in range(6):
        y = 0.45 + index * (height - 0.9) / 5
        mesh.box((0, y, 0), (0.37 + (1 - y / height) * 0.12, 0.07, 0.37 + (1 - y / height) * 0.12),
                 0x897A62)
    blob(mesh, (0, height, 0), (0.38, 0.34, 0.38), LEAF[variant - 1], subdivisions=0)
    frond_height = height - 0.05
    centers = ((0.0, frond_height), (0.9, frond_height + 0.57), (1.85, frond_height + 0.27),
               (2.75, frond_height - 0.67))
    widths = (0.12, 0.48, 0.38, 0.02)
    for index in range(8):
        angle = index * math.tau / 8 + (0.12 if variant == 2 else 0)
        radial = Vector((math.cos(angle), 0, math.sin(angle)))
        side = Vector((-math.sin(angle), 0, math.cos(angle)))
        vertices = []
        for pair, (distance, y) in enumerate(centers):
            center = radial * distance + Vector((0, y, 0))
            vertices.extend((tuple(center - side * widths[pair]), tuple(center + side * widths[pair])))
        vertices.extend([(x, y - 0.02, z) for x, y, z in vertices])
        faces = []
        for pair in range(3):
            base = pair * 2
            faces.extend(((base, base + 1, base + 3, base + 2),
                          (8 + base + 2, 8 + base + 3, 8 + base + 1, 8 + base)))
        mesh.surface(vertices, faces, LEAF[variant - 1] if index % 2 else LEAF_LIGHT[variant - 1])
        beam(mesh, (0, frond_height, 0), tuple(radial * 2.45 + Vector((0, frond_height - 0.53, 0))),
             0.06, LEAF[variant - 1])
    for angle in (0.0, math.tau / 3, math.tau * 2 / 3):
        blob(mesh, (math.cos(angle) * 0.22, height - 0.24, math.sin(angle) * 0.22),
             (0.13, 0.16, 0.13), 0x8B7650, subdivisions=0)
    return mesh


def bauhinia(variant: int) -> KitMesh:
    mesh = KitMesh()
    cylinder(mesh, (0, 1.45, 0), 0.22, 2.9, 8, BARK[variant - 1], 0.12)
    for angle in (0.0, math.pi):
        end = (math.cos(angle) * 1.05, 3.75, math.sin(angle) * 1.05)
        beam(mesh, (0, 2.3, 0), end, 0.15, BARK[variant - 1])
    for index, (x, z, sx, sy, sz) in enumerate(((-1.0, 0.1, 1.5, 1.2, 1.45),
                                                (1.0, -0.1, 1.5, 1.2, 1.45),
                                                (0, 0.2, 1.65, 1.3, 1.5))):
        blob(mesh, (x, 4.05, z), (sx, sy, sz), LEAF[variant - 1])
        angle = index * math.tau / 3
        blob(mesh, (x + math.cos(angle) * 0.65, 4.55 + index * 0.12, z + math.sin(angle) * 0.65),
             (0.72, 0.55, 0.72), BLOSSOM[variant - 1], subdivisions=0)
    for x, z in ((-1.6, 0.65), (1.55, 0.55)):
        blob(mesh, (x, 4.18, z), (0.5, 0.42, 0.5), BLOSSOM_LIGHT, subdivisions=0)
    return mesh


def shrub(variant: int) -> KitMesh:
    mesh = KitMesh()
    centers = ((-2.35, 0.55, 0), (-1.2, 0.68, 0.06), (0, 0.62, -0.04),
               (1.2, 0.7, 0.04), (2.35, 0.54, 0))
    for index, center in enumerate(centers):
        blob(mesh, center, (0.92, center[1], 0.7), LEAF[variant - 1], subdivisions=0)
        if index % 2:
            blob(mesh, (center[0], center[1] + 0.35, center[2] - 0.05),
                 (0.62, 0.48, 0.52), LEAF_LIGHT[variant - 1], subdivisions=0)
    return mesh


def planter(variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 0.38, 0), (6.0, 0.76, 1.6), CONCRETE if variant == 1 else CONCRETE_LIGHT)
    mesh.box((0, 0.78, 0), (5.7, 0.08, 1.3), SOIL)
    for z in (-0.73, 0.73):
        mesh.box((0, 0.82, z), (6.08, 0.16, 0.14), CONCRETE_LIGHT)
    for x in (-2.97, 2.97):
        mesh.box((x, 0.82, 0), (0.14, 0.16, 1.6), CONCRETE_LIGHT)
    for index, x in enumerate((-2.35, -1.18, 0, 1.18, 2.35)):
        blob(mesh, (x, 1.0, 0), (0.72, 0.46, 0.58), LEAF[variant - 1], subdivisions=0)
        for z in (-0.28, 0.28):
            color = FLOWERS[variant - 1][(index + (z > 0)) % 2]
            mesh.box((x + 0.12, 1.23 + (index % 2) * 0.08, z), (0.3, 0.24, 0.3), color)
    return mesh


MODULES = (
    ('gr_banyan', banyan, (1, 2), TREE_BUDGET),
    ('gr_palm', palm, (1, 2), TREE_BUDGET),
    ('gr_bauhinia', bauhinia, (1, 2), TREE_BUDGET),
    ('gr_shrub', shrub, (1, 2), STREET_BUDGET),
    ('gr_planter', planter, (1, 2), STREET_BUDGET),
)


def normalize_anchor(mesh: KitMesh):
    axes = list(zip(*mesh.vertices))
    lows = [min(axis) for axis in axes]
    highs = [max(axis) for axis in axes]
    offset = (-(lows[0] + highs[0]) / 2, -lows[1], -(lows[2] + highs[2]) / 2)
    mesh.vertices = [tuple(v[i] + offset[i] for i in range(3)) for v in mesh.vertices]
    return tuple(highs[i] - lows[i] for i in range(3))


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


def publish(module: str, variant: int, builder: KitMesh, budget: int):
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    size = normalize_anchor(builder)
    mesh = new_mesh(builder, name)
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = 'street'
    collection['kit_fits'] = GREEN_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    bounds = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    print(f'{name}: triangles {triangles}/{budget}, size {size}, bounds {bounds}', flush=True)
    if triangles > budget:
        raise ValueError(f'{name} 超出预算')
    if abs(bounds[0] + bounds[3]) > 0.001 or abs(bounds[2] + bounds[5]) > 0.001 or abs(bounds[1]) > 0.001:
        raise ValueError(f'{name} 锚点不是底面中心')


def build_all():
    for module, builder, variants, budget in MODULES:
        for variant in variants:
            publish(module, variant, builder(variant), budget)


def normalize_registry():
    root = Path(__file__).resolve().parents[4]
    path = root / 'world/assets/city/kit/registry.json'
    registry = json.loads(path.read_text(encoding='utf-8'))
    for module_id, entry in registry['modules'].items():
        if not module_id.startswith('gr_'):
            continue
        low, high = entry['bounds']['min'], entry['bounds']['max']
        entry['bounds'] = {
            'min': [low[0], low[2], -high[1]],
            'max': [high[0], high[2], -low[1]],
        }
        if abs(entry['bounds']['min'][1]) > 0.001:
            raise ValueError(f'{module_id} 规范化后底面不在 Y=0')
    path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'normalized gr_ bounds → {path}', flush=True)


def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.vertices)
    target.vertices.extend(tuple(matrix @ Vector(v)) for v in source.vertices)
    target.colors.extend(source.colors)
    target.normals.extend(source.normals)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((0, -0.08, -6.0), (62, 0.14, 12), ROAD)
    scene.box((0, 0.03, 3.4), (62, 0.2, 8.8), PAVE)
    scene.box((0, 0.16, -0.25), (62, 0.26, 0.2), CONCRETE_LIGHT)
    for x in range(-28, 36, 8):
        scene.box((x, 0.005, -6), (3.6, 0.025, 0.12), LINE)
    for index, (x, width, height) in enumerate(((-23, 15, 10), (-6, 18, 13), (14, 16, 11), (29, 12, 8))):
        scene.box((x, height / 2 + 0.16, 11.0), (width, height, 7), BUILDING[index % len(BUILDING)])
        scene.box((x, 2.2, 7.46), (width - 1, 3.2, 0.08), 0x78969A)
        scene.box((x, height + 0.3, 11), (width + 0.2, 0.28, 7.2), 0xA7B0AA)
    add_translated(scene, banyan(1), (-20, 0.16, 2.7))
    add_translated(scene, banyan(2), (-7, 0.16, 3.1), 0.35)
    add_translated(scene, bauhinia(1), (5, 0.16, 2.7))
    add_translated(scene, bauhinia(2), (20, 0.16, 3.0), -0.2)
    for index, x in enumerate((-26, -13, 0, 13, 26)):
        add_translated(scene, palm(index % 2 + 1), (x, 0.16, -1.2))
    for x in (-17.0, -2.5, 12.0, 25.0):
        add_translated(scene, shrub((int(x) % 2) + 1), (x, 0.16, 5.7))
    for x in (-10.0, 8.0):
        add_translated(scene, planter(1 if x < 0 else 2), (x, 0.16, 5.5))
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
    world = bpy.data.worlds.new('GreenWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.79, 0.84, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.15
    scene.world = world
    sun = bpy.data.lights.new('GreenSun', 'SUN')
    sun.energy = 2.7
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('GreenSun', sun)
    sun_obj.rotation_euler = Vector((-0.7, -0.5, -0.6)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    sample = new_mesh(sample_scene(), 'GreenSample')
    scene.collection.objects.link(bpy.data.objects.new('GreenSample', sample))
    camera = bpy.data.cameras.new('GreenCam')
    camera.lens = 44
    camera.clip_start = 0.5
    camera.clip_end = 2000
    cam = bpy.data.objects.new('GreenCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((0, 42, 15)), Vector((0, 1.5, 5.2))),
        ('45', Vector((38, 39, 23)), Vector((0, 1.0, 5.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'gr_sample-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--normalize-registry' in argv:
        normalize_registry()
        return
    build_all()
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'world/assets/city/kit/catalog')


if __name__ == '__main__':
    main()
