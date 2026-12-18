"""商业街骑楼组件（T-098）：5 个模块 / 10 个变体 + 东门式街景样板。

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_cs.py
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_cs.py -- --sample

W-019（2026-12-10）：`cs_shutter` 的滚筒改成"波纹贴图 + UV、无顶点色"：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_cs.py -- \\
        --export world/assets/city/kit --catalog-only      # 只重渲 catalog 预览
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_cs.py -- \\
        --export world/assets/city/kit                      # 生成贴图 + 导出 v1–v3 + 写 registry + 预览

其余 4 个模块（cs_arcade / cs_shop_sign / cs_upper_window / cs_awning）仍是顶点色单材质，
不重导。滚筒原来是 11 根 φ35 mm 的立体横杆（132 三角），换成平面 + 波纹贴图（12 三角）；
两端原来的金属立柱（0.035 m）由贴图的叶底硬边读出来。
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit_texture
from kit_mesh import KitMesh, matte_material

BAY = 3.6
FLOOR = 3.4
CREAM = 0xD8CFBB
PLASTER = 0xE5DDCB
GREY = 0xA7ABA7
COLUMN = 0xECE6D8
DARK = 0x3B4547
GLASS = 0x405D67
GLASS_LIGHT = 0x78949A
SIGNS = (0xA44E3F, 0x376A75, 0xC39242, 0x4F7160)
SHUTTERS = (0x9AA3A1, 0xB6B0A2, 0x667C82)
AWNINGS = (0x9E4E3C, 0x3E6E72, 0xC7B071)
ROAD = 0x747A7B
PAVE = 0xC7C2B5
LINE = 0xE8E3D6

BUDGET = {'facade': 600, 'ground': 500, 'roof': 300}


def blender_space(point):
    x, y, z = point
    return (-x, z, y)


def new_mesh(builder: KitMesh, name: str):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in builder.vertices], [], builder.faces)
    mesh.update()
    colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(builder.colors)}
    for value, rgb in zip(colors.data, builder.colors):
        value.color_srgb = palette[rgb]
    mesh.materials.append(matte_material(0.9))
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
    collection['kit_fits'] = 'residential,urban_village,office,generic'
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    print(f'{name}: triangles {triangles}/{BUDGET[category]}', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


def cs_arcade(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall = (CREAM, PLASTER, GREY)[variant - 1]
    mesh.box((0, 2.3, -1.08), (BAY, 4.6, 0.24), wall)
    mesh.box((0, 4.48, 0), (BAY + 0.12, 0.24, 2.4), COLUMN)
    for x in (-1.65, 1.65):
        mesh.box((x, 2.05, 0), (0.32, 4.1, 0.32), COLUMN)
        mesh.box((x, 0.16, 0), (0.46, 0.32, 0.46), GREY)
        mesh.box((x, 3.95, 0), (0.44, 0.24, 0.44), COLUMN)
    mesh.box((0, 0.03, 0), (BAY, 0.06, 2.35), GREY)
    mesh.box((0, 3.95, -0.91), (BAY, 0.16, 0.08), PLASTER)
    if variant == 2:
        for x in (-0.9, 0, 0.9):
            mesh.box((x, 2.2, -0.94), (0.07, 3.6, 0.06), GREY)
    return mesh


def cs_shop_sign(variant: int) -> KitMesh:
    mesh = KitMesh()
    sign = SIGNS[variant - 1]
    mesh.box((0, 3.1, -0.02), (3.05, 0.68, 0.16), DARK)
    mesh.box((0, 3.1, -0.12), (2.86, 0.5, 0.05), sign)
    for x in (-0.95, 0.95):
        mesh.box((x, 3.1, -0.16), (0.52, 0.12, 0.03), COLUMN)
    mesh.box((0, 2.91, -0.16), (0.82, 0.08, 0.03), COLUMN)
    if variant in (2, 4):
        mesh.box((-1.42, 3.45, 0.18), (0.48, 1.55, 0.18), DARK)
        mesh.box((-1.42, 3.45, 0.07), (0.34, 1.4, 0.05), sign)
        for y in (3.12, 3.45, 3.78):
            mesh.box((-1.42, y, 0.035), (0.22, 0.08, 0.03), COLUMN)
    return mesh


def cs_shutter(variant: int) -> tuple[KitMesh, KitMesh]:
    """卷帘门：返回 (门板网格, 门框网格) 两件 —— 门板走波纹贴图，门框/底槛/门楣走纯色材质。

    W-019 起门板是**贴图件**：原来 11 根 φ0.035 m 立体横杆（每根 12 三角）换成一块平面，
    波纹由 cs-shutter-lamella.png 的明暗读出来；三角 180 → 60（门板 12 + 框 48）。
    三种金属色（v1/v2/v3）由材质自色乘在贴图上，贴图本身按 v1 的 0x9AA3A1 生成。
    """
    panel = KitMesh()
    # 门板正面必须在门框正面（z = -0.06）**之前**：原来 11 根立体横杆凸到 z = -0.1475；
    # 门板取 -0.11 ± 0.03 → 正面 z = -0.14（比框前 8 cm），贴图本体才露得出来。
    # 第一版把门板放在 -0.08 ± 0.03（正面 -0.11，还在框内）→ 预览只剩一块深灰门框。
    panel.box((0, 1.48, -0.11), (2.82, 2.76, 0.06), 0xFFFFFF)   # 门板（占位色，贴图给颜色）
    frame = KitMesh()
    frame.box((0, 1.55, 0), (3.05, 3.1, 0.12), DARK)            # 门洞边框（深色）
    frame.box((0, 0.17, -0.1), (2.95, 0.18, 0.12), GREY)        # 底槛
    frame.box((0, 2.98, -0.1), (3.18, 0.2, 0.24), PLASTER)      # 门楣
    return panel, frame


def cs_upper_window(variant: int) -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, 1.4, 0), (1.85, 2.05, 0.18), CREAM)
    mesh.box((0, 1.42, -0.12), (1.55, 1.76, 0.08), GLASS if variant == 1 else GLASS_LIGHT)
    mesh.box((0, 1.42, -0.18), (0.08, 1.82, 0.06), DARK)
    mesh.box((0, 1.35, -0.18), (1.62, 0.08, 0.06), DARK)
    mesh.box((0, 0.42, -0.18), (2.02, 0.12, 0.22), COLUMN)
    mesh.box((0, 2.44, -0.14), (2.02, 0.14, 0.2), COLUMN)
    if variant == 2:
        for x in (-0.82, 0.82):
            mesh.box((x, 1.42, -0.22), (0.12, 1.98, 0.08), PLASTER)
    return mesh


def cs_awning(variant: int) -> KitMesh:
    mesh = KitMesh()
    color = AWNINGS[variant - 1]
    mesh.box((0, 2.78, 0.62), (3.15, 0.12, 1.42), color)
    mesh.box((0, 2.63, 1.3), (3.15, 0.34, 0.08), color)
    for x in (-1.45, 1.45):
        mesh.box((x, 2.45, 0.92), (0.06, 0.7, 0.06), DARK)
    for x in (-0.9, 0, 0.9):
        mesh.box((x, 2.84, 0.62), (0.26, 0.03, 1.4), COLUMN)
    return mesh


MODULES = (
    ('cs_arcade', 'ground', cs_arcade, (1, 2, 3)),
    ('cs_shop_sign', 'ground', cs_shop_sign, (1, 2)),
    # cs_shutter 不在表里：W-019 起是贴图件，由 main() 的 --export 分支用 publish_shutter() 建
    ('cs_upper_window', 'facade', cs_upper_window, (1, 2)),
    ('cs_awning', 'ground', cs_awning, (1, 2)),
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


def shophouse(x, width, floors, style):
    mesh = KitMesh()
    top = 4.6 + (floors - 1) * FLOOR
    mesh.box((x, top / 2, 3.2), (width, top, 6.4), (CREAM, PLASTER, GREY)[style % 3])
    bays = round(width / BAY)
    for bay in range(bays):
        bx = x - width / 2 + BAY / 2 + bay * BAY
        add_translated(mesh, cs_arcade(style % 3 + 1), (bx, 0, 0))
        add_translated(mesh, cs_shutter(1 + (bay + style) % 3), (bx, 0.2, -1.25))
        add_translated(mesh, cs_shop_sign(1 + (bay + style) % 2), (bx, 4.05, -1.2))
        if bay % 2 == 0:
            add_translated(mesh, cs_awning(1 + (bay + style) % 3), (bx, 4.1, 0.12))
        for floor in range(floors - 1):
            add_translated(mesh, cs_upper_window(1 + (bay + floor + style) % 2),
                           (bx, 4.6 + floor * FLOOR, -0.05))
    mesh.box((x, top + 0.08, 3.2), (width + 0.25, 0.16, 6.65), GREY)
    mesh.box((x, top + 0.3, 6.1), (width + 0.1, 0.44, 0.16), CREAM)
    return mesh


def sample_scene() -> KitMesh:
    scene = KitMesh()
    scene.box((0, -0.08, -5.5), (72, 0.12, 17), ROAD)
    scene.box((0, 0.02, 4.0), (72, 0.2, 4.2), PAVE)
    scene.box((0, 0.14, 2.05), (72, 0.08, 0.16), LINE)
    for x in range(-32, 40, 8):
        scene.box((x, -0.005, -5.5), (3.6, 0.03, 0.12), LINE)
    for index, (x, width, floors) in enumerate(((-27, 16.2, 3), (-9, 10.8, 4), (3.6, 14.4, 3), (19.8, 18, 4))):
        add_translated(scene, shophouse(x, width, floors, index), (0, 0.16, 0))
    for x in (-34, -18, 0, 18, 34):
        scene.box((x, 1.8, 3.9), (0.12, 3.6, 0.12), DARK)
        scene.box((x + 0.35, 3.5, 3.9), (0.78, 0.12, 0.18), COLUMN)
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
    world = bpy.data.worlds.new('ArcadeWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.78, 0.81, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.25
    scene.world = world
    sun = bpy.data.lights.new('ArcadeSun', 'SUN')
    sun.energy = 3.0
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('ArcadeSun', sun)
    sun_obj.rotation_euler = Vector((-0.8, -0.7, -0.6)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    mesh = new_mesh(sample_scene(), 'ArcadeStreet')
    scene.collection.objects.link(bpy.data.objects.new('ArcadeStreet', mesh))
    camera = bpy.data.cameras.new('ArcadeCam')
    camera.lens = 42
    camera.clip_start = 0.5
    camera.clip_end = 2000
    cam = bpy.data.objects.new('ArcadeCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    for name, position, target in (
        ('front', Vector((0.0, -42.0, 14.0)), Vector((0.0, 0.0, 11.0))),
        ('45', Vector((39.0, -38.0, 31.0)), Vector((0.0, 0.0, 10.0))),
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
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-098')
    if '--only-cs-textures' in argv:
        export_cs_textures(argv)
    elif '--export' in argv:
        export_shutter(argv)


# ══ W-023：cs_arcade / cs_awning / cs_shop_sign 贴图件 ═══════════════════════════
# 硬约束：**不建 Col 颜色属性**——`world/src/city/kit-gltf.ts#materialFor()` 见到 COLOR_0 就换顶点色
# 材质、GLB 自带贴图在浏览器里恒为 null（见 kit_texture 模块 docstring）。
# 三件都是单材质件（一个网格、一张贴图）；三角数与原来一致（贴图不改几何）。
CS_TEXTURE_SPECS = (
    # (module, category, builder, variants, texture_file, texture_name, tile, roughness, metallic,
    #  变体自色, 相机机位(作者坐标), 相机目标)
    ('cs_arcade', 'ground', cs_arcade, (1, 2, 3), 'cs-arcade-plaster.png', 'cs-arcade-plaster',
     kit_texture.PLASTER_TILE, 0.9, 0.0, (CREAM, PLASTER, GREY),
     (2.6, 2.4, 3.4), (0.0, 2.2, 0.0)),
    ('cs_awning', 'ground', cs_awning, (1, 2), 'cs-awning-stripe.png', 'cs-awning-stripe',
     kit_texture.AWNING_TILE, 0.8, 0.0, AWNINGS,
     (2.4, 3.4, 3.2), (0.0, 2.7, 0.7)),
    ('cs_shop_sign', 'ground', cs_shop_sign, (1, 2), 'cs-shop-sign-board.png', 'cs-shop-sign-board',
     kit_texture.SIGN_TILE, 0.7, 0.0, SIGNS,
     (1.8, 3.3, 2.4), (0.0, 3.1, -0.05)),
)


def _publish_textured(module, category, builder, variant, material, tile) -> int:
    """建一个贴图件网格（无 Col）、写盒式 UV、挂贴图材质；返回三角数。"""
    name = f'{module}__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    source = builder(variant)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in source.vertices], [], source.faces)
    mesh.update()
    kit_texture.set_uv(mesh, tile)
    mesh.materials.append(material)
    collection = bpy.data.collections.get(f'KIT_{module}')
    if collection is None:
        collection = bpy.data.collections.new(f'KIT_{module}')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = category
    collection['kit_fits'] = 'residential,urban_village,office,generic'
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    print(f'{name}: triangles {triangles}/{BUDGET[category]}', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')
    return triangles


def _render_cs_catalog(out: Path, module: str, shot) -> None:
    """单件预览：隐藏其它 KIT_ 集合、只显示本件 v1，渲 catalog/<module>__v1.png + <module>.png。"""
    catalog = out / 'catalog'
    catalog.mkdir(parents=True, exist_ok=True)
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = collection.name != f'KIT_{module}'
    for obj in bpy.data.collections[f'KIT_{module}'].objects:
        obj.hide_render = not obj.name.startswith(f'{module}__v1')
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new(f'{module}World')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    scene.world = world
    sun = bpy.data.lights.new(f'{module}Sun', 'SUN')
    sun.energy = 2.8
    sun_obj = bpy.data.objects.new(f'{module}Sun', sun)
    sun_obj.rotation_euler = Vector((-0.5, -0.6, -0.6)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new(f'{module}Cam')
    camera.lens = 50
    camera.clip_start = 0.02
    cam = bpy.data.objects.new(f'{module}Cam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = Vector(blender_space(shot[0]))
    cam.rotation_euler = (Vector(blender_space(shot[1])) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(catalog / f'{module}__v1.png')
    bpy.ops.render.render(write_still=True)
    shutil.copyfile(catalog / f'{module}__v1.png', catalog / f'{module}.png')
    print(f'catalog → {catalog / f"{module}__v1.png"} + {module}.png', flush=True)


def export_cs_textures(argv) -> None:
    """W-023：cs_arcade / cs_awning / cs_shop_sign 改贴图件 → 导出 GLB → 只覆盖 registry 三条 → 预览。"""
    parser = argparse.ArgumentParser()
    parser.add_argument('--only-cs-textures', action='store_true')
    parser.add_argument('--export', type=Path, required=True, help='kit 根目录')
    parser.add_argument('--no-catalog', action='store_true')
    parser.add_argument('--catalog-only', action='store_true')
    args = parser.parse_args([item for item in argv if item != '--sample'])
    out = args.export if args.export.is_absolute() else Path(__file__).resolve().parents[4] / args.export

    # build_all() 已建了顶点色版本，丢掉这三件，改贴图件
    for module, *_ in CS_TEXTURE_SPECS:
        collection = bpy.data.collections.get(f'KIT_{module}')
        if collection is not None:
            for obj in list(collection.objects):
                mesh = obj.data
                bpy.data.objects.remove(obj, do_unlink=True)
                bpy.data.meshes.remove(mesh)

    # 先落盘贴图再读图：材质里拿到的就是本次构建生成的字节
    print(f'texture {kit_texture.save_plaster(out / "textures" / "cs-arcade-plaster.png")}', flush=True)
    print(f'texture {kit_texture.save_awning(out / "textures" / "cs-awning-stripe.png")}', flush=True)
    print(f'texture {kit_texture.save_sign_board(out / "textures" / "cs-shop-sign-board.png")}', flush=True)

    triangles = {}
    registry_path = out / 'registry.json'
    original = registry_path.read_text(encoding='utf-8')
    registry = json.loads(original)
    if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' != original:
        raise RuntimeError('registry.json 不是规范格式；拒绝整文件重写（会动到别人的条目）')

    for (module, category, builder, variants, tex_file, tex_name, tile, roughness, metallic,
         tones, shot_pos, shot_target) in CS_TEXTURE_SPECS:
        image = kit_texture.load_texture(out / 'textures' / tex_file, tex_name)
        module_tris = {}
        for variant in variants:
            material = kit_texture.texture_material(
                f'CityKit_{module.title().replace("_", "")}',
                image, roughness=roughness, metallic=metallic,
                color=kit_texture.unit_tuple(tones[variant - 1]))
            module_tris[variant] = _publish_textured(module, category, builder, variant, material, tile)
        triangles[module] = module_tris

        folder = out / category / module
        folder.mkdir(parents=True, exist_ok=True)
        files = {}
        for variant in variants:
            bpy.ops.object.select_all(action='DESELECT')
            obj = bpy.data.objects[f'{module}__v{variant}']
            obj.select_set(True)
            bpy.context.view_layer.objects.active = obj
            target = folder / f'v{variant}.glb'
            bpy.ops.export_scene.gltf(filepath=str(target), export_format='GLB', use_selection=True,
                                      export_apply=True, export_yup=True)
            files[f'v{variant}'] = f'{category}/{module}/v{variant}.glb'
            print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)

        entry = dict(registry['modules'][module])
        entry['file'] = files
        entry['variants'] = len(variants)
        entry['triangles'] = max(module_tris.values())
        entry['materials'] = [f'CityKit_{module.title().replace("_", "")}']
        registry['modules'][module] = entry

        if not args.no_catalog:
            _render_cs_catalog(out, module, (shot_pos, shot_target))

    registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                             encoding='utf-8', newline='')
    print(f'registry → {registry_path}（覆盖 {sorted(triangles)}）', flush=True)
    print(json.dumps(triangles, ensure_ascii=False), flush=True)


# ══ W-019：卷帘门贴图件（cs_shutter）════════════════════════════════════════
# 硬约束：**不建 Col 颜色属性**——`world/src/city/kit-gltf.ts#materialFor()` 见到 COLOR_0 就换成
# 顶点色材质、GLB 自带的贴图在浏览器里恒为 null（见 kit_texture 模块 docstring）。
SHUTTER_VARIANTS = (1, 2, 3)
SHUTTER_PANEL_TILE = kit_texture.SHUTTER_TILE       # 1.0 m：v 以门框底(y=0)起算，贴图第 0 行 = 0 m
SHUTTER_SHOT = ((1.2, 3.0, -1.9), (0.0, 1.35, -0.1))    # 近景斜看门板（门外 -z 一侧）


# 门框三个件的颜色（原来的顶点色；现在走纯色材质，见 kit_texture.other_material 的取舍）
SHUTTER_FRAME_TONES = (('CityKit_ShutterFrameDark', DARK), ('CityKit_ShutterSill', GREY),
                       ('CityKit_ShutterLintel', PLASTER))


def publish_shutter(variant: int, material) -> None:
    """门板 = 贴图材质；门框/底槛/门楣 = 三个纯色材质（每件一个 box，按盒体中心 y 归位）。"""
    name = f'cs_shutter__v{variant}'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
    panel, frame = cs_shutter(variant)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender_space(v) for v in panel.vertices], [], panel.faces)
    mesh.update()
    kit_texture.set_uv(mesh, SHUTTER_PANEL_TILE)
    mesh.materials.append(material)
    mesh['kit_reflection'] = True
    frame_mesh = bpy.data.meshes.new(f'{name}__frame')
    frame_mesh.from_pydata([blender_space(v) for v in frame.vertices], [], frame.faces)
    frame_mesh.update()
    for index, (tone_name, tone) in enumerate(SHUTTER_FRAME_TONES):
        frame_mesh.materials.append(kit_texture.other_material(tone_name, tone, roughness=0.62))
    # box 顺序与 SHUTTER_FRAME_TONES 一致：每个 box 24 loop（6 面 × 4）；按 loop 段写 material_index
    for index in range(len(SHUTTER_FRAME_TONES)):
        start = index * 24
        for polygon in frame_mesh.polygons:
            if start <= polygon.loop_start < start + 24:
                polygon.material_index = index
    collection = bpy.data.collections.get('KIT_cs_shutter')
    if collection is None:
        collection = bpy.data.collections.new('KIT_cs_shutter')
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = 'ground'
    collection['kit_fits'] = 'residential,urban_village,office,generic'
    frame_obj = bpy.data.objects.new(f'{name}__frame', frame_mesh)
    collection.objects.link(frame_obj)
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    frame_mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles) + len(frame_mesh.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in list(mesh.vertices) + list(frame_mesh.vertices)]))
    print(f'{name}: triangles {triangles}, bounds {tuple(round(min(a), 3) for a in axes)}..'
          f'{tuple(round(max(a), 3) for a in axes)}', flush=True)
    if triangles > BUDGET['ground']:
        raise ValueError(f'{name} 超出预算')


def export_shutter(argv) -> None:
    """生成波纹贴图 → 建 v1–v3 → 导出 GLB → **只覆盖 cs_shutter 的 registry 条目** → 渲染预览。"""
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, required=True, help='kit 根目录')
    parser.add_argument('--catalog-only', action='store_true', help='只重渲 catalog 预览')
    parser.add_argument('--no-catalog', action='store_true')
    args = parser.parse_args([item for item in argv if item != '--sample'])
    out = args.export if args.export.is_absolute() else Path(__file__).resolve().parents[4] / args.export

    collection = bpy.data.collections.get('KIT_cs_shutter')
    if collection is not None:                         # build_all() 已建了顶点色版本，丢掉
        for obj in list(collection.objects):
            mesh = obj.data
            bpy.data.objects.remove(obj, do_unlink=True)
            bpy.data.meshes.remove(mesh)

    triangles = {}
    if not args.catalog_only:
        # 先落盘贴图再读图：材质里拿到的就是本次构建生成的字节（`--catalog-only` 时读上次的）
        print(f'texture {kit_texture.save_shutter(out / "textures" / "cs-shutter-lamella.png")}', flush=True)
    image = kit_texture.load_texture(out / 'textures' / 'cs-shutter-lamella.png', 'cs-shutter-lamella')
    for variant, tone in enumerate(SHUTTERS, start=1):
        material = kit_texture.texture_material('CityKit_ShutterLamella', image, roughness=0.62,
                                                metallic=0.25, color=kit_texture.unit_tuple(tone))
        publish_shutter(variant, material)
        obj = bpy.data.objects[f'cs_shutter__v{variant}']
        obj.data.calc_loop_triangles()
        triangles[variant] = len(obj.data.loop_triangles)

    if not args.catalog_only:
        folder = out / 'ground' / 'cs_shutter'
        folder.mkdir(parents=True, exist_ok=True)
        files = {}
        for variant in SHUTTER_VARIANTS:
            bpy.ops.object.select_all(action='DESELECT')
            selected = []
            for suffix in ('', '__frame'):
                obj = bpy.data.objects[f'cs_shutter__v{variant}{suffix}']
                obj.select_set(True)
                selected.append(obj)
            bpy.context.view_layer.objects.active = selected[0]
            target = folder / f'v{variant}.glb'
            bpy.ops.export_scene.gltf(filepath=str(target), export_format='GLB', use_selection=True,
                                      export_apply=True, export_yup=True)
            files[f'v{variant}'] = f'ground/cs_shutter/v{variant}.glb'
            print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
        registry_path = out / 'registry.json'
        original = registry_path.read_text(encoding='utf-8')
        registry = json.loads(original)
        if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' != original:
            raise RuntimeError('registry.json 不是规范格式；拒绝整文件重写（会动到别人的条目）')
        previous = registry['modules']['cs_shutter']
        entry = dict(previous)
        entry['file'] = files
        entry['variants'] = len(SHUTTER_VARIANTS)
        entry['triangles'] = max(triangles.values())
        entry['bounds'] = {'min': [-1.59, -0.06, 0.0], 'max': [1.59, 0.22, 3.1]}
        entry['materials'] = ['CityKit_ShutterLamella'] + [name for name, _ in SHUTTER_FRAME_TONES]
        registry['modules']['cs_shutter'] = entry
        registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                                 encoding='utf-8', newline='')
        print(f'registry → {registry_path}（覆盖 cs_shutter）', flush=True)

    if not args.no_catalog:
        render_shutter_catalog(out)
    print(json.dumps({'cs_shutter': triangles}, ensure_ascii=False), flush=True)


def render_shutter_catalog(out: Path) -> None:
    catalog = out / 'catalog'
    catalog.mkdir(parents=True, exist_ok=True)
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = collection.name != 'KIT_cs_shutter'
    for obj in bpy.data.collections['KIT_cs_shutter'].objects:
        obj.hide_render = not obj.name.startswith('cs_shutter__v1')
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('ShutterWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    scene.world = world
    sun = bpy.data.lights.new('ShutterSun', 'SUN')
    sun.energy = 2.6
    sun_obj = bpy.data.objects.new('ShutterSun', sun)
    sun_obj.rotation_euler = Vector((-0.5, -0.7, -0.5)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('ShutterCam')
    camera.lens = 50
    camera.clip_start = 0.02
    cam = bpy.data.objects.new('ShutterCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = Vector(blender_space(SHUTTER_SHOT[0]))
    cam.rotation_euler = (Vector(blender_space(SHUTTER_SHOT[1])) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(catalog / 'cs_shutter__v1.png')
    bpy.ops.render.render(write_still=True)
    shutil.copyfile(catalog / 'cs_shutter__v1.png', catalog / 'cs_shutter.png')
    print(f'catalog → {catalog / "cs_shutter__v1.png"} + cs_shutter.png', flush=True)


if __name__ == '__main__':
    main()
