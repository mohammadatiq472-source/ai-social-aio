"""城中村握手楼组件（T-047）：9 个模块 / 17 个变体 + 30m 小巷样板图。

用法：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_village.py
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_village.py -- --sample

约定照 T-038/T-041：单材质 + 顶点色、哑光、抓地底边中心、glTF +Z 正面（作者坐标正面 -Z，
导出前经 (-x, z, y) 映射，与既有 kit 一致）。
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

BAY = 3.0
FLOOR = 3.0
TILE = 0xE9E6DE
CEMENT = 0xB9B5AC
PALE = 0xE7DDB8
GRILLE = 0xA9AFB3
AC = 0xD8DAD9
AC_DARK = 0x6E757B
CLOTH_RED = 0xC9553F
CLOTH_BLUE = 0x4C6E9E
SHUTTER = 0xB4B8BA
SIGN_RED = 0xC0392B
SIGN_YELLOW = 0xE0B341
SIGN_BLUE = 0x2F6AA8
SHED = 0x8E969C
SHED_BLUE = 0x5C7180
STEEL = 0xC9CED2
PIPE = 0x9AA0A4
WIRE = 0x3A3F43

BUDGET = {'facade': 1200, 'ground': 600, 'roof': 800, 'street': 500}
VILLAGE_FITS = 'urban_village,residential,generic'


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

    def cylinder(self, center, radius, height, segments, color, axis='y'):
        """圆柱：axis='y' 竖直（水塔/排水管），axis='x' 横放（晾衣杆）。"""
        cx, cy, cz = center
        ring = [(math.cos(i * math.tau / segments) * radius, math.sin(i * math.tau / segments) * radius)
                for i in range(segments)]

        def at(point, along):
            u, v = point
            return (cx + u, cy + along, cz + v) if axis == 'y' else (cx + along, cy + u, cz + v)

        verts = []
        faces = []
        half = height / 2
        for i in range(segments):
            a, b = ring[i], ring[(i + 1) % segments]
            base = len(verts)
            verts.extend([at(a, -half), at(a, half), at(b, half), at(b, -half)])
            faces.append((base, base + 1, base + 2, base + 3))
        for along, up in ((-half, False), (half, True)):
            tip = len(verts)
            verts.append(at((0.0, 0.0), along))
            for i in range(segments):
                a, b = ring[i], ring[(i + 1) % segments]
                base = len(verts)
                verts.extend([at(a, along), at(b, along)])
                faces.append((tip, base + 1, base) if up else (tip, base, base + 1))
        self._push(verts, faces, color)


def matte():
    material = bpy.data.materials.get('CityVillage_MatteVertex')
    if material is None:
        material = bpy.data.materials.new('CityVillage_MatteVertex')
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
    collection['kit_fits'] = VILLAGE_FITS
    collection.objects.link(bpy.data.objects.new(name, mesh))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    axes = list(zip(*[(-v.co.x, v.co.z, v.co.y) for v in mesh.vertices]))
    bounds = (min(axes[0]), min(axes[1]), min(axes[2]), max(axes[0]), max(axes[1]), max(axes[2]))
    print(f'{name}: triangles {triangles}/{BUDGET[category]}, bounds '
          f'({", ".join(f"{v:.3f}" for v in bounds)})', flush=True)
    if triangles > BUDGET[category]:
        raise ValueError(f'{name} 超出预算')


# ── facade 件（3.0 × 3.0）────────────────────────────────────────────

def wall_base(mesh, color, depth=0.24):
    mesh.box((0, 1.5, 0.02), (3.0, 3.0, depth), color)


def window_unit(wall, variant, with_ac):
    mesh = KitMesh()
    wall_base(mesh, wall)
    mesh.box((0, 1.62, -0.13), (1.15, 1.15, 0.06), 0x3D4750)       # 窗洞深色玻璃
    mesh.box((0, 1.62, -0.155), (1.3, 0.07, 0.08), GRILLE)         # 窗台
    # 防盗网：竖 5 + 横 5，凸出 0.15（相对墙面）
    gz = -0.225
    for x in (-0.5, -0.25, 0.0, 0.25, 0.5):
        mesh.box((x, 1.62, gz), (0.03, 1.2, 0.03), GRILLE)
    for y in (1.05, 1.32, 1.62, 1.92, 2.19):
        mesh.box((0, y, gz), (1.15, 0.03, 0.03), GRILLE)
    for x in (-0.6, 0.6):
        mesh.box((x, 1.62, gz + 0.02), (0.04, 1.2, 0.05), GRILLE)
    if with_ac:
        ac_y = 0.72 if variant == 1 else 0.78
        mesh.box((0.35, ac_y, -0.22), (0.72, 0.5, 0.34), AC)
        mesh.box((0.35, ac_y, -0.395), (0.56, 0.36, 0.02), AC_DARK)
        mesh.box((0.35, ac_y - 0.26, -0.2), (0.76, 0.05, 0.42), STEEL)
    return mesh


def uv_window(variant: int) -> KitMesh:
    wall = (TILE, CEMENT, PALE)[variant - 1]
    return window_unit(wall, variant, False)


def uv_window_ac(variant: int) -> KitMesh:
    wall = CEMENT if variant == 1 else TILE
    return window_unit(wall, variant, True)


def uv_balcony(variant: int) -> KitMesh:
    """封闭小阳台：出挑 0.45m 的铝合金窗盒 + 晾衣杆 + 两件衣服。"""
    mesh = KitMesh()
    wall_base(mesh, TILE if variant == 1 else CEMENT)
    mesh.box((0, 1.75, -0.34), (2.6, 1.6, 0.45), 0xBFC4C6)         # 阳台盒
    mesh.box((0, 1.75, -0.575), (2.3, 1.45, 0.03), 0x46525C)       # 阳台玻璃
    for x in (-1.25, -0.42, 0.42, 1.25):
        mesh.box((x, 1.75, -0.57), (0.06, 1.6, 0.06), GRILLE)
    mesh.box((0, 2.62, -0.34), (2.7, 0.08, 0.5), STEEL)            # 顶檐
    mesh.cylinder((0, 2.15, -0.75), 0.02, 2.4, 6, STEEL, axis='x')  # 晾衣杆
    cloth = CLOTH_RED if variant == 1 else CLOTH_BLUE
    for x in (-0.5, 0.45):
        mesh.box((x, 1.85, -0.75), (0.5, 0.6, 0.02), cloth)
    return mesh


def uv_blank(variant: int) -> KitMesh:
    mesh = KitMesh()
    wall = CEMENT if variant == 1 else TILE
    wall_base(mesh, wall)
    side = -1 if variant == 1 else 1
    mesh.cylinder((side * 1.3, 1.5, -0.16), 0.055, 3.0, 8, PIPE)   # 排水管
    for y in (0.4, 2.6):
        mesh.box((side * 1.3, y, -0.13), (0.18, 0.08, 0.1), PIPE)
    mesh.box((0, 2.85, -0.13), (3.0, 0.12, 0.05), 0xA8A49B)        # 墙顶压条
    return mesh


# ── ground 件 ────────────────────────────────────────────────────────

def uv_shop(variant: int) -> KitMesh:
    """卷帘门小店：卷帘 + 顶部招牌（红/黄/蓝）+ 门槛。"""
    mesh = KitMesh()
    sign = (SIGN_RED, SIGN_YELLOW, SIGN_BLUE)[variant - 1]
    wall_base(mesh, CEMENT, 0.24)
    mesh.box((0, 1.3, -0.135), (2.7, 2.6, 0.05), SHUTTER)          # 卷帘门
    for k in range(9):
        mesh.box((0, 0.2 + k * 0.28, -0.165), (2.6, 0.05, 0.02), 0x94989A)
    mesh.box((0, 2.72, -0.15), (2.9, 0.45, 0.1), sign)             # 招牌板
    mesh.box((0, 2.52, -0.17), (2.7, 0.08, 0.06), 0xE8E6E0)        # 招牌下沿
    mesh.box((0, 0.06, -0.2), (2.8, 0.12, 0.24), 0x8A8781)         # 门槛台阶
    mesh.box((1.15, 0.5, -0.17), (0.1, 0.9, 0.04), 0x6A6E70)       # 侧门框
    return mesh


def uv_stair_door(_variant: int) -> KitMesh:
    mesh = KitMesh()
    wall_base(mesh, TILE, 0.3)
    mesh.box((0, 1.15, -0.18), (1.3, 2.25, 0.06), 0x55595C)        # 铁门
    for x in (-0.45, 0, 0.45):
        mesh.box((x, 1.15, -0.22), (0.05, 2.1, 0.03), 0x8E9295)    # 门板竖筋
    mesh.box((0, 2.28, -0.2), (1.5, 0.1, 0.1), STEEL)              # 门楣
    mesh.box((0.45, 1.05, -0.24), (0.1, 0.18, 0.04), 0xC8B25A)     # 门锁
    mesh.box((0, 0.05, -0.26), (1.5, 0.1, 0.22), 0x8A8781)         # 门槛
    mesh.box((1.2, 0.9, -0.2), (0.35, 0.5, 0.06), 0x6E7275)        # 电表箱
    return mesh


# ── roof 件 ──────────────────────────────────────────────────────────

def uv_roof_shed(variant: int) -> KitMesh:
    """楼顶铁皮加建棚：坡屋顶 + 波纹 + 门洞。"""
    mesh = KitMesh()
    color = SHED if variant == 1 else SHED_BLUE
    mesh.box((0, 1.1, 0.1), (3.0, 2.2, 2.2), color)
    mesh.box((0, 2.3, 0.1), (3.15, 0.12, 2.35), 0x767C80)          # 檐口
    for k in range(7):
        mesh.box((0, 2.26, -0.55 + k * 0.22), (3.1, 0.05, 0.06), 0x767C80)
    mesh.box((0, 0.95, -1.02), (0.9, 1.9, 0.05), 0x4E5559)         # 门
    mesh.box((1.05, 1.6, -1.02), (0.6, 0.6, 0.04), 0x9FB3BE)       # 小窗
    return mesh


def uv_roof_tank(_variant: int) -> KitMesh:
    mesh = KitMesh()
    for x in (-0.45, 0.45):
        for z in (-0.45, 0.45):
            mesh.box((x, 0.2, z), (0.08, 0.4, 0.08), STEEL)
    mesh.cylinder((0, 1.25, 0), 0.7, 1.5, 12, STEEL)               # 不锈钢水塔
    mesh.box((0, 2.04, 0), (1.5, 0.08, 1.5), 0xB6BBBE)             # 顶盖
    mesh.cylinder((0, 0.55, 0), 0.06, 0.6, 6, PIPE)                # 进水管
    return mesh


# ── street 件 ────────────────────────────────────────────────────────

def uv_wire(_variant: int) -> KitMesh:
    """3m 跨度的电线束：4 根下垂 0.15m 的线（可缩放）。"""
    mesh = KitMesh()
    for index, (dy, dz, sag) in enumerate(((-0.06, -0.05, 0.15), (0.0, 0.0, 0.18),
                                           (0.06, 0.05, 0.12), (0.12, 0.1, 0.2))):
        for segment in range(4):
            x0 = -1.5 + segment * 0.75
            x1 = x0 + 0.75
            t0, t1 = segment / 4, (segment + 1) / 4
            y0 = dy + math.sin(t0 * math.pi) * sag * -1
            y1 = dy + math.sin(t1 * math.pi) * sag * -1
            mid = (x0 + x1) / 2
            length = math.hypot(x1 - x0, y1 - y0)
            angle = math.atan2(y1 - y0, x1 - x0)
            mesh.box((mid, (y0 + y1) / 2, dz), (length, 0.02, 0.02), WIRE, rot=(0, 0, angle))
    return mesh


MODULES = (
    ('uv_window', 'facade', uv_window, (1, 2, 3)),
    ('uv_window_ac', 'facade', uv_window_ac, (1, 2)),
    ('uv_balcony', 'facade', uv_balcony, (1, 2)),
    ('uv_blank', 'facade', uv_blank, (1, 2)),
    ('uv_shop', 'ground', uv_shop, (1, 2, 3)),
    ('uv_stair_door', 'ground', uv_stair_door, (1,)),
    ('uv_roof_shed', 'roof', uv_roof_shed, (1, 2)),
    ('uv_roof_tank', 'roof', uv_roof_tank, (1,)),
    ('uv_wire', 'street', uv_wire, (1,)),
)


def build_all():
    for module, category, builder, variants in MODULES:
        for variant in variants:
            publish(module, variant, category, builder(variant))


# ── 30m 小巷样板（仅 --sample）──────────────────────────────────────

def add_translated(target: KitMesh, source: KitMesh, offset, yaw=0.0):
    matrix = Matrix.Translation(Vector(offset)) @ Matrix.Rotation(yaw, 4, 'Y')
    start = len(target.verts)
    target.verts.extend(tuple(matrix @ Vector(v)) for v in source.verts)
    target.colors.extend(source.colors)
    target.faces.extend(tuple(start + i for i in face) for face in source.faces)


def building(width_bays: int, floors: int, facade_wall: int, variant_shift: int) -> KitMesh:
    """一栋握手楼：底层店铺 + 上层窗/空调/阳台/实墙 + 屋顶加建/水塔。"""
    mesh = KitMesh()
    half = width_bays * BAY / 2
    for floor in range(floors):
        y = floor * FLOOR
        if floor == 0:
            for bay in range(width_bays):
                x = -half + BAY / 2 + bay * BAY
                add_translated(mesh, uv_shop(1 + (bay + variant_shift) % 3), (x, y, -4.0))
            mesh.box((0, 0.1, 4.0), (half * 2, 0.2, 8.0), CEMENT)      # 底板
        else:
            for bay in range(width_bays):
                x = -half + BAY / 2 + bay * BAY
                pick = (bay * 3 + floor + variant_shift) % 7
                if pick in (0, 1):
                    unit = uv_window_ac(1 + pick % 2)
                elif pick == 2:
                    unit = uv_balcony(1 + pick % 2)
                elif pick == 3:
                    unit = uv_blank(1 + pick % 2)
                else:
                    unit = uv_window(facade_wall)
                add_translated(mesh, unit, (x, y, -4.0))
        mesh.box((0, y, 0.3), (half * 2 + 0.1, 0.08 if floor else 0.2, 7.6), CEMENT)  # 楼板/檐
    top = floors * FLOOR
    mesh.box((0, top / 2, 0.05), (half * 2, top, 7.6), TILE)            # 背体（关掉内腔）
    add_translated(mesh, uv_roof_shed(1 if width_bays % 2 else 2), (0, top, 1.2))
    add_translated(mesh, uv_roof_tank(1), (half - 1.2, top, -2.2))
    add_translated(mesh, uv_roof_tank(1), (-half + 1.0, top, 2.6))
    mesh.box((-half + 1.1, top + 1.2, -0.6), (2.0, 2.4, 1.6), CEMENT)   # 屋顶楼梯间
    for x in (-half + 2.6, half - 2.6):
        mesh.box((x, top + 0.35, -2.8), (0.9, 0.7, 0.6), AC)             # 屋顶机组
    return mesh


def alley() -> KitMesh:
    scene = KitMesh()
    # 楼体局部 z ∈ [-3.8, 3.8]，露面在局部 z=-4；两排各退到巷外，
    # 使墙面正好落在 z=∓1（巷宽 2m），楼体不再侵进巷子。
    yaw_front, yaw_back = math.pi, 0.0
    z_front, z_back = -4.8, 4.8
    for row, (z, yaw) in enumerate(((z_front, yaw_front), (z_back, yaw_back))):
        for index in range(4):
            x = -9.0 + index * 8.0                                     # 4 栋 × 6m + 3 个 2m 间隙 = 30m
            add_translated(scene, building(2, 8, 1 + (index + row) % 3, index + row),
                           (x, 0, z), yaw=yaw)
    for index in range(5):                                             # 巷上空电线（沿 30m 每 7m 一束）
        x = -12.0 + index * 7.5
        for dz in (-0.5, 0.5):
            add_translated(scene, uv_wire(1), (x, 7.2 + dz * 0.3, 0))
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
    world = bpy.data.worlds.new('VillageWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.63, 0.70, 0.76, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.5
    scene.world = world
    # 巷子宽 2m、楼高 24m，只靠太阳会让两面墙全进阴影；补一盏从天而降的面光当天光。
    fill = bpy.data.lights.new('AlleyFill', 'AREA')
    fill.shape = 'RECTANGLE'
    fill.size, fill.size_y = 34.0, 6.0
    fill.energy = 420
    fill_obj = bpy.data.objects.new('AlleyFill', fill)
    fill_obj.location = (-3.0, 0.0, 14.0)                                # 作者 x=3 → Blender -3
    fill_obj.rotation_euler = (0.0, 0.0, 0.0)                        # 面光默认沿 -Z 朝下
    scene.collection.objects.link(fill_obj)
    sun = bpy.data.lights.new('VillageSun', 'SUN')
    sun.energy = 3.5
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('VillageSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, 0.9, -1.4)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    ground = KitMesh()
    ground.box((3, -0.05, 0), (100, 0.1, 100), 0x9B9C99)               # 地面
    ground.box((3, 0.0, 0), (34, 0.04, 2.0), 0x8A8B88)                 # 巷子路面（沿 X 30m、宽 2m）
    ground_mesh = new_mesh(ground, 'AlleyGround')
    ground_mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('AlleyGround', ground_mesh))
    mesh = new_mesh(alley(), 'Alley')
    mesh.materials.append(matte())
    scene.collection.objects.link(bpy.data.objects.new('Alley', mesh))
    camera = bpy.data.cameras.new('AlleyCam')
    camera.lens = 20
    camera.clip_start = 0.1
    camera.clip_end = 2000
    cam = bpy.data.objects.new('AlleyCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    # 街道视角：人在巷子里朝 +X 看（楼在 z=±3）；俯视 45°。
    # 相机在 Blender 坐标：作者 (x, y, z) → (-x, z, y)。
    for name, position, target in (
        ('street', Vector((9.0, 0.0, 2.2)), Vector((-20.0, 0.0, 4.2))),
        ('top', Vector((-3.0, 10.0, 36.0)), Vector((-3.0, 0.0, 8.0))),
    ):
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(folder / f'alley-{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {scene.render.filepath}', flush=True)


def main():
    build_all()
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    if '--sample' in argv:
        render_sample(Path(__file__).resolve().parents[4] / 'tmp/agents/T-047')


if __name__ == '__main__':
    main()