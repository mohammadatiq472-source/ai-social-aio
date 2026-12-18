"""Build the street collections with blender -b --factory-startup -P build_street.py.

W-019（2026-12-10）：`bench` / `bin` 改成"贴图 + UV、无顶点色"；其余件仍是顶点色单材质。
用法：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_street.py
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_street.py -- \\
        --export world/assets/city/kit [--no-catalog]

给了 `--export`：生成两张贴图 → 建 4 件（bench / bin v1–v4）→ 导出 GLB → **只覆盖 bench / bin 的
registry 条目** → 渲染 bench__v1 / bin__v1 / bin__v2 + 代表图。其余街道件（lamp/pole/hydrant/tree）
不重导，它们的 GLB 与 registry 条目逐字节不动。
"""

from math import cos, pi, sin, sqrt, tau
from pathlib import Path
import argparse
import json
import shutil
import sys

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit_texture
from kit_mesh import KitMesh


PROP_REFERENCES = {
    'lamp': (56, (-1.875, 0, -0.14), (0.07, 8, 0.14)),
    'pole': (128, (-0.9, 0, -0.16), (0.9, 10, 0.16)),
    'bin': (48, (-0.52, 0, -0.25), (0.52, 0.9, 0.25)),      # W-019：去掉投口条后 z 向 ±0.25
    'hydrant': (86, (-0.22, 0, -0.14), (0.22, 0.75, 0.14)),
    'bench': (72, (-0.9, 0, -0.3), (0.9, 0.93, 0.3)),
}
TREE_REFERENCES = (
    (320, (-2.075, 0, -2.312917), (2.4, 5.445, 2.312917)),
    (240, (-1.49, 0, -1.49), (1.49, 7.30675, 1.49)),
    (240, (-2.71125, 0, -1.575), (2.71125, 4.2765, 1.575)),
)
STREET_BUDGET = 500
STREET_FITS = ['tower', 'office', 'residential', 'urban_village', 'industrial', 'civic', 'landmark', 'generic']
BIN_VARIANTS = (1, 2, 3, 4)
BIN_TONES = (0x4F7FB8, 0x6B7178, 0x4F7FB8, 0x6B7178)     # 与原 4 变体的两色交错一致
# catalog 机位（作者坐标：camera, target）
BENCH_SHOT = ((1.30, 0.80, 1.40), (0.0, 0.50, 0.0))
BIN_SHOTS = (((0.95, 0.85, 1.55), (0.0, 0.48, 0.0)), ((0.95, 0.85, 1.55), (0.0, 0.48, 0.0)))


def cylinder(mesh, center, bottom, top, height, segments, color, *, capped=True, horizontal=False):
    def orient(x, y, z):
        return Vector((-y, x, z) if horizontal else (x, y, z))

    origin = Vector(center)
    circle = [(sin(i * tau / segments), cos(i * tau / segments)) for i in range(segments)]
    slope = (bottom - top) / height
    normals = [orient(x, slope, z).normalized() for x, z in circle]
    rings = [[origin + orient(x * radius, y, z * radius) for x, z in circle]
             for radius, y in ((bottom, -height / 2), (top, height / 2))]
    faces = []
    for i in range(segments):
        j = (i + 1) % segments
        faces.extend([(i + segments, i, j + segments), (i, j, j + segments)])
    mesh.surface(rings[0] + rings[1], faces, color, normals * 2)
    if capped:
        for row, y, sign in ((rings[0], -height / 2, -1), (rings[1], height / 2, 1)):
            fan = [(i, (i + 1) % segments, segments) for i in range(segments)]
            if sign < 0:
                fan = [face[::-1] for face in fan]
            mesh.surface(row + [origin + orient(0, y, 0)], fan, color)


def lamp():
    mesh = KitMesh()
    color = 0x8A9096
    cylinder(mesh, (0, 4, 0), 0.07, 0.06, 8, 8, color)
    mesh.box((0.8, 7.94, 0), (1.6, 0.10, 0.10), color)
    mesh.box((1.6, 7.9, 0), (0.55, 0.10, 0.28), color)
    return mesh


def pole():
    mesh = KitMesh()
    color = 0xB8B2A6
    cylinder(mesh, (0, 5, 0), 0.16, 0.10, 10, 8, color)
    for y in (9.2, 8.55):
        mesh.box((0, y, 0), (1.8, 0.08, 0.08), color)
    for x in (-0.7, 0, 0.7):
        cylinder(mesh, (x, 9.31, 0), 0.05, 0.04, 0.14, 6, color)
    return mesh


def waste_bin():
    """垃圾桶（双桶）：两个 0.5×0.9×0.5 桶身。

    W-019 起**贴图件**（拉丝金属），不导出顶点色。原来的投口条（靠顶点色单独上色的 0.42×0.03×0.02
    小方块）去掉，三角 48 → 24；金属感由贴图 + 材质自色（蓝 / 灰两种变体）承担。
    """
    mesh = KitMesh()
    for x in (-0.27, 0.27):
        mesh.box((x, 0.45, 0), (0.5, 0.9, 0.5), 0xFFFFFF)
    return mesh


# 长椅每根木条 (料面底, 料面顶) 的高度；坐板 0.41–0.49，靠背条 0.57–0.67 / 0.70–0.80 / 0.83–0.93
BENCH_LEDS = ((0.41, 0.49), (0.57, 0.67), (0.70, 0.80), (0.83, 0.93))


def bench():
    """长椅：坐板 + 两条侧腿（x = ±0.8）+ 3 根靠背条。W-019 起**贴图件**（木纹）。"""
    mesh = KitMesh()
    color = 0xFFFFFF                     # 只占位：贴图件不导出顶点色，颜色由木纹贴图给
    mesh.box((0, 0.45, 0), (1.8, 0.08, 0.6), color)
    for x in (-0.8, 0.8):
        mesh.box((x, 0.225, 0), (0.08, 0.45, 0.5), color)
    for y in (0.62, 0.75, 0.88):
        mesh.box((0, y, -0.275), (1.8, 0.10, 0.05), color)
    return mesh


def leaf_sphere():
    # Blender's stock icosphere has a different pole orientation from the runtime tree.
    t = (1 + sqrt(5)) / 2
    points = [Vector(v) for v in [
        (-1,t,0), (1,t,0), (-1,-t,0), (1,-t,0), (0,-1,t), (0,1,t),
        (0,-1,-t), (0,1,-t), (t,0,-1), (t,0,1), (-t,0,-1), (-t,0,1),
    ]]
    base_faces = [
        (0,11,5), (0,5,1), (0,1,7), (0,7,10), (0,10,11), (1,5,9), (5,11,4),
        (11,10,2), (10,7,6), (7,1,8), (3,9,4), (3,4,2), (3,2,6), (3,6,8),
        (3,8,9), (4,9,5), (2,4,11), (6,2,10), (8,6,7), (9,8,1),
    ]
    midpoints = {}

    def midpoint(a, b):
        edge = tuple(sorted((a, b)))
        if edge not in midpoints:
            midpoints[edge] = len(points)
            points.append((points[a] + points[b]) * 0.5)
        return midpoints[edge]

    faces = []
    for a, b, c in base_faces:
        ab, bc, ca = midpoint(a, b), midpoint(b, c), midpoint(c, a)
        faces.extend([(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)])
    return [p.normalized() for p in points], faces


LEAF_POINTS, LEAF_FACES = leaf_sphere()
LEAVES = (0x547A48, 0x6B914E, 0x3B6447)


def foliage(mesh, center, radius, scale, color):
    origin = Vector(center)
    vertices = [origin + Vector(tuple(p[i] * scale[i] * radius for i in range(3))) for p in LEAF_POINTS]
    normals = [Vector(tuple(p[i] / scale[i] for i in range(3))).normalized() for p in LEAF_POINTS]
    mesh.surface(vertices, LEAF_FACES, color, normals)


def tree(variant):
    mesh = KitMesh()
    height, radius = ((2.8, 0.16), (4.2, 0.144), (2.4, 0.16))[variant - 1]
    cylinder(mesh, (0, height / 2, 0), radius, radius, height, 8, 0x72634C)
    if variant == 1:
        for i, color in enumerate(LEAVES):
            angle = i * tau / 3
            foliage(mesh, (cos(angle) * 0.65, 3.8 + i * 0.14, sin(angle) * 0.65),
                    1.75, (1, 0.78, 1), color)
    elif variant == 2:
        for i in range(2):
            foliage(mesh, (0, 4.5 + i * 1.3, 0), 1.75 * 0.82, (0.82, 1.05, 0.82), LEAVES[i])
    else:
        for side in (-1, 1):
            foliage(mesh, (side * 0.9, 3.3, 0), 1.75 * 0.9, (1.15, 0.62, 1), LEAVES[(side + 3) % 3])
    for side in (-1, 1):
        mesh.box((side * 1.4, 0.12, 0), (0.18, 0.24, 2.9), 0xB7B9B7)
        mesh.box((0, 0.12, side * 1.4), (2.9, 0.24, 0.18), 0xB7B9B7)
    return mesh


# ══ W-019 贴图件：发布 + UV ═════════════════════════════════════════════════
# 硬约束：**不建 Col 颜色属性**——`world/src/city/kit-gltf.ts#materialFor()` 见到 COLOR_0 就换成
# 顶点色材质，GLB 自带的贴图在浏览器里恒为 null（见 kit_texture 模块 docstring）。

def publish_textured(module, variant, category, builder: KitMesh, material, reference, *, tile: float):
    """自建 mesh（无颜色属性）+ UV + 贴图材质 → 对象挂进 `KIT_<module>`。

    `reference` 与 `KitMesh.publish()` 同口径：不达标就抛错 —— "贴图不改三角/边界"由脚本自己守。
    """
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in builder.vertices], [], builder.faces)
    mesh.update()
    kit_texture.set_uv(mesh, tile)
    refit_uv(mesh, module, tile)
    mesh.materials.append(material)
    collection_name = f'KIT_{module}'
    collection = bpy.data.collections.get(collection_name)
    if collection is None:
        collection = bpy.data.collections.new(collection_name)
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = ','.join(STREET_FITS)
    collection.objects.link(bpy.data.objects.new(name, mesh))
    check_bounds(mesh, reference)


def blender_space(point):
    """作者坐标（y 上、z 前）→ Blender（Z 上）。与 kit_mesh.blender_space(turn=False) 同一映射。

    **必须 turn=False**：turn=True 的映射是 (-x, z, y)，在 y/z 之间多翻了一次，同一组包围盒
    期望常数下会量出 2 cm 级偏差（W-019 首版 bin 就是 11 mm，超过了 2 mm 公差）。
    """
    x, y, z = point
    return (x, -z, y)


def refit_uv(mesh, module: str, tile: float) -> None:
    """把通用盒式投影里"从整件底面 0 米起算"的 v 改成实物位置。

    为什么必须改（W-019 首版预览实测）：坐板料面 v≈0.41–0.49 m，侧腿竖面 v 从 0 米起算、
    在 UV 恒定线 y=0.35 与 y=0.55 处与料面相交；mip 跨 tile 边界抽样，交界处叠出横条纹。
    做法：同一根料（同一个盒体）的所有面共用一个 v 原点（料面底），交界处两侧取同一行像素，
    并用 `tile_edge()` 挪半像素对齐硬件抽样的像素中心。
    """
    uv = mesh.uv_layers.active.data
    vertices = kit_texture.author_coords(mesh)
    for polygon in mesh.polygons:
        indices = list(polygon.vertices)
        normal = kit_texture.face_normal(vertices, indices)
        axis = max(range(3), key=lambda i: abs(normal[i]))
        centro = [sum(vertices[i][k] for i in indices) / len(indices) for k in range(3)]
        low = min(vertices[i][1] for i in indices)
        high = max(vertices[i][1] for i in indices)
        origin_y = low
        if module == 'bench':
            # 靠背条在背侧（z ≈ -0.275）：三根条的料面顶 = 条顶，竖面也从条顶这一行起
            if abs(centro[2] + 0.275) < 0.001:
                origin_y = min(BENCH_LEDS, key=lambda led: abs(led[1] - high))[0]
            elif centro[1] > 0.2 and axis != 1:
                origin_y = low                     # 侧腿：从 0 米起算
        for loop_index in polygon.loop_indices:
            u = uv[loop_index].uv[0]
            uv[loop_index].uv = (u, kit_texture.tile_edge(origin_y / tile))


def check_bounds(mesh, reference):
    """与 kit_mesh.check_bounds 同口径（三角、包围盒、2 mm 公差）。"""
    expected_tris, expected_min, expected_max = reference
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    actual = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    expected = expected_min + expected_max
    delta = max(abs(a - b) for a, b in zip(actual, expected))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    print(f'{mesh.name}: triangles {triangles}/{expected_tris}, '
          f'min/max XYZ {tuple(round(v, 6) for v in actual)}, max delta {delta * 1000:.4f} mm', flush=True)
    if delta > 0.02 or not 0 < triangles <= expected_tris * 1.5:
        raise ValueError(f'{mesh.name} exceeds the migration tolerance')


# ══ 导出 + registry ════════════════════════════════════════════════════════
def export_glb(out: Path, module: str, variants) -> dict[str, str]:
    folder = out / 'street' / module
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
        files[f'v{variant}'] = f'street/{module}/v{variant}.glb'
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return files


def write_registry(out: Path, entries: dict) -> None:
    """只覆盖给出的条目；其余逐字节不动。registry 必须 LF（`newline=''`）。"""
    path = out / 'registry.json'
    original = path.read_text(encoding='utf-8')
    registry = json.loads(original)
    if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' != original:
        raise RuntimeError('registry.json 不是规范格式；拒绝整文件重写（会动到别人的条目）')
    for module_id, entry in entries.items():
        registry['modules'][module_id] = entry
    path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='')
    print(f'registry → {path}（覆盖 {sorted(entries)}）', flush=True)


def render_catalog(out: Path, shots) -> None:
    """预览口径同 build_zsml（512²、Cycles CPU、Standard），机位拉近到 1.5–2 m 才看得清材质。"""
    catalog = out / 'catalog'
    catalog.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('StreetWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    sun = bpy.data.lights.new('StreetSun', 'SUN')
    sun.energy = 3.0
    sun.angle = 0.17
    sun_obj = bpy.data.objects.new('StreetSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('StreetCam')
    camera.lens = 50
    camera.clip_start = 0.02
    camera.clip_end = 100
    cam = bpy.data.objects.new('StreetCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = True
    for module, variant, position, target in shots:
        for collection in bpy.data.collections:
            if collection.name.startswith('KIT_'):
                collection.hide_render = collection.name != f'KIT_{module}'
        for obj in bpy.data.collections[f'KIT_{module}'].objects:
            obj.hide_render = obj.name != f'{module}__v{variant}'
        cam.location = Vector(blender_space(position))
        cam.rotation_euler = (Vector(blender_space(target)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(catalog / f'{module}__v{variant}.png')
        bpy.ops.render.render(write_still=True)
        print(f'catalog → {scene.render.filepath}', flush=True)
    for module in {shot[0] for shot in shots}:
        shutil.copyfile(catalog / f'{module}__v1.png', catalog / f'{module}.png')
        print(f'catalog → {catalog / f"{module}.png"}（代表图）', flush=True)


def reset_scene():
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for block in (bpy.data.meshes, bpy.data.lights, bpy.data.cameras):
        for item in list(block):
            block.remove(item)


def build_textured(out: Path) -> tuple[dict, dict]:
    """4 件贴图件：生成贴图 → 建网格 → 导出 GLB。返回 (registry 条目, 贴图统计)。"""
    textures = {
        'bench-wood': kit_texture.save_wood(out / 'textures' / 'bench-wood.png'),
        'bin-brushed': kit_texture.save_brush(out / 'textures' / 'bin-brushed.png'),
    }
    entries = preview_objects(out)
    entries['bench']['file'] = export_glb(out, 'bench', (1,))
    entries['bin']['file'] = export_glb(out, 'bin', BIN_VARIANTS)
    return entries, textures


def preview_objects(out: Path) -> dict:
    """建贴图件的网格与集合（贴图从磁盘读）；不碰 GLB / registry。"""
    wood = kit_texture.load_texture(out / 'textures' / 'bench-wood.png', 'bench-wood')
    brush = kit_texture.load_texture(out / 'textures' / 'bin-brushed.png', 'bin-brushed')
    wood_material = kit_texture.texture_material('CityKit_BenchWood', wood, roughness=0.82)
    entries = {}

    publish_textured('bench', 1, 'street', bench(), wood_material, PROP_REFERENCES['bench'],
                     tile=kit_texture.WOOD_TILE)
    obj = bpy.data.objects['bench__v1']
    obj.data.calc_loop_triangles()
    entries['bench'] = {
        'category': 'street',
        'fits': STREET_FITS,
        'budget': STREET_BUDGET,
        'preview': 'catalog/bench.png',
        'variants': 1,
        'triangles': len(obj.data.loop_triangles),
        'bounds': {'min': [-0.9, -0.3, 0.0], 'max': [0.9, 0.3, 0.93]},
        'materials': ['CityKit_BenchWood'],
        'source': 'KIT_bench',
    }
    print(f"bench: triangles {entries['bench']['triangles']}, tile {kit_texture.WOOD_TILE} m", flush=True)

    triangles = 0
    for variant, tone in enumerate(BIN_TONES, start=1):
        material = kit_texture.texture_material(
            'CityKit_BinBrushed', brush, roughness=0.55, metallic=0.35, color=kit_texture.unit_tuple(tone))
        publish_textured('bin', variant, 'street', waste_bin(), material, PROP_REFERENCES['bin'],
                         tile=kit_texture.BRUSH_TILE)
        mesh = bpy.data.objects[f'bin__v{variant}'].data
        mesh.calc_loop_triangles()
        triangles = len(mesh.loop_triangles)
    entries['bin'] = {
        'category': 'street',
        'fits': STREET_FITS,
        'budget': STREET_BUDGET,
        'preview': 'catalog/bin.png',
        'variants': len(BIN_VARIANTS),
        'triangles': triangles,
        # 贴图后整件只有两个 0.5 m 桶身：z 向 ±0.25（原来的 0.261 来自投口条，那条已去掉）
        'bounds': {'min': [-0.52, -0.25, 0.0], 'max': [0.52, 0.25, 0.9]},
        'materials': ['CityKit_BinBrushed'],
        'source': 'KIT_bin',
    }
    print(f'bin: triangles {triangles}, tile {kit_texture.BRUSH_TILE} m', flush=True)
    return entries


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None, help='kit 根目录；给了才生成贴图 / 导出 GLB')
    parser.add_argument('--no-catalog', action='store_true', help='跳过 catalog 预览渲染')
    parser.add_argument('--catalog-only', action='store_true',
                        help='只重渲 catalog 预览（从磁盘读贴图与 GLB 源网格，不重写 GLB / registry）')
    args = parser.parse_args(argv)
    out = args.export
    if out is not None and not out.is_absolute():
        out = Path(__file__).resolve().parents[4] / out

    reset_scene()
    if out is None:
        print('未给 --export：只建顶点色集合（lamp/pole/hydrant/bin/tree），贴图件与导出全部跳过。', flush=True)
        for module, build in (('lamp', lamp), ('pole', pole), ('hydrant', hydrant), ('bin', waste_bin)):
            build().publish(module, 1, 'street', PROP_REFERENCES[module], turn=True)
        for variant, reference in enumerate(TREE_REFERENCES, start=1):
            tree(variant).publish('tree', variant, 'street', reference, roughness=0.88)
        return

    if args.catalog_only:
        entries, textures = preview_objects(out), {}
    else:
        entries, textures = build_textured(out)
        write_registry(out, entries)
    if not args.no_catalog:
        shots = [('bench', 1, *BENCH_SHOT)] + [('bin', v, *BIN_SHOTS[v - 1]) for v in (1, 2)]
        render_catalog(out, shots)
    print(json.dumps({'textures': textures,
                      'triangles': {key: value['triangles'] for key, value in entries.items()}},
                     ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()