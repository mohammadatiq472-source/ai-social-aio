"""用 Blender 程序化生成第一批可复用 KIT 模块（店面 / 立面鳍片 / 屋顶设备）。

为什么先程序化生成而不是手搓：这一步要验证的是**管线**（集合命名 → 变体 → GLB →
registry → three.js InstancedMesh），不是雕刻精度。模块本身用盒子拼（每个变体
30–60 个盒子，远低于 600/900/1200 的三角预算），带顶点色（glTF COLOR_0），
运行时一个材质 + InstancedMesh 就能上色。

用法（本机 Blender 5.2）：
    blender -b -P world/tools/blender/build_kit_demo.py -- --out world/assets/city/kit

约定与 export_kit.py 一致：一个模块 = 一个 `KIT_<id>` 集合；变体用对象名 `__vN` 后缀；
原点锚在模块底面中心，正面朝 -Z，单位米。
"""
from __future__ import annotations

import argparse
import math
import sys

import bpy


def parse_args():
    argv = sys.argv
    argv = argv[argv.index('--') + 1:] if '--' in argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', default=None, help='若给路径，生成完直接导出 GLB + registry')
    parser.add_argument('--draco', action='store_true')
    return parser.parse_args(argv)


def to_gltf(point):
    """Blender(x, y, z) → three/glTF(x, z, y)：本机 Blender 5.2 的导出器实测**不做**
    Y-up 旋转（导出的 GLB 里高度仍在 -Z），所以在生成端直接换轴。
    这是镜像（行列式 -1），面的绕序要在 `make_object()` 里翻转一次，否则全部背面朝外。
    """
    x, y, z = point
    return (x, z, y)


class MeshBuilder:
    def __init__(self):
        self.verts: list[tuple[float, float, float]] = []
        self.faces: list[tuple[int, int, int, int]] = []
        self.colors: list[tuple[float, float, float]] = []

    def box(self, cx, cy, cz, sx, sy, sz, color):
        x0, x1 = cx - sx / 2, cx + sx / 2
        y0, y1 = cy - sy / 2, cy + sy / 2
        z0, z1 = cz - sz / 2, cz + sz / 2
        base = len(self.verts)
        self.verts += [to_gltf(point) for point in [
            (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
            (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
        ]]
        self.colors += [color] * 8
        self.faces += [
            (base + 0, base + 3, base + 2, base + 1),  # -z（正面）
            (base + 4, base + 5, base + 6, base + 7),  # +z
            (base + 0, base + 1, base + 5, base + 4),  # -y
            (base + 2, base + 3, base + 7, base + 6),  # +y
            (base + 1, base + 2, base + 6, base + 5),  # +x
            (base + 3, base + 0, base + 4, base + 7),  # -x
        ]

    def quad(self, points, color):
        base = len(self.verts)
        self.verts += [to_gltf(point) for point in points]
        self.colors += [color] * len(points)
        self.faces.append(tuple(base + i for i in range(len(points))))


def material(name, color, metallic=0.0, roughness=0.7):
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    if bsdf:
        # 必须**真的把顶点色接到 Base Color**：否则 glTF 导出器会跳过 COLOR_0
        # （Blender 的警告 "active Vertex Color will not be exported"），
        # three.js 侧就只能拿到单色材质，所有部件糊成一个颜色。
        attribute = mat.node_tree.nodes.new('ShaderNodeVertexColor')
        attribute.layer_name = 'Col'
        mat.node_tree.links.new(attribute.outputs['Color'], bsdf.inputs['Base Color'])
        bsdf.inputs['Metallic'].default_value = metallic
        bsdf.inputs['Roughness'].default_value = roughness
    mat.diffuse_color = (*color, 1.0)
    return mat


def make_object(name, builder, color):
    mesh = bpy.data.meshes.new(name)
    # 镜像换轴后绕序反了：统一翻转，保证法线朝外（FrontSide 才看得见）。
    faces = [tuple(reversed(face)) for face in builder.faces]
    mesh.from_pydata(builder.verts, [], faces)
    mesh.update()
    attribute = mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    for index, value in enumerate(builder.colors):
        attribute.data[index].color = (*value, 1.0)
    mesh.materials.append(material(f'MAT_{color[0]:.2f}_{color[1]:.2f}_{color[2]:.2f}',
                                   color, roughness=0.62))
    obj = bpy.data.objects.new(name, mesh)
    return obj


def collection(name):
    existing = bpy.data.collections.get(name)
    if existing:
        return existing
    coll = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(coll)
    return coll


DARK = (0.09, 0.10, 0.11)
STONE = (0.24, 0.24, 0.23)
ALUMINUM = (0.62, 0.64, 0.64)
GLASS = (0.06, 0.10, 0.13)
GOLD = (0.72, 0.52, 0.24)
AWNING = (0.42, 0.16, 0.14)
SHUTTER = (0.26, 0.27, 0.29)
WARM = (0.55, 0.40, 0.24)
TEAL = (0.18, 0.30, 0.33)
TANK = (0.70, 0.71, 0.70)
STAIR = (0.58, 0.59, 0.60)
AC = (0.46, 0.48, 0.50)
SOLAR = (0.16, 0.24, 0.34)


def shop_common(b, awning=False, shutter=False, door=False):
    w, h = 4.2, 3.5
    b.box(0, h / 2, 0.05, w, h, 0.10, DARK)              # 背板
    b.box(0, 0.32, -0.02, w, 0.64, 0.20, STONE)          # 踢脚
    if shutter:
        b.box(0, 1.62, -0.10, w - 0.5, 2.24, 0.06, SHUTTER)
        for rib in range(8):
            y = 0.62 + rib * (2.1 / 7)
            b.box(0, y, -0.15, w - 0.56, 0.05, 0.035, (0.16, 0.17, 0.19))
        b.box(0, 2.86, -0.10, w - 0.34, 0.24, 0.18, STONE)  # 卷帘盒
    else:
        # 两片橱窗 + 每个窗后暖色内衬
        for side in (-1, 1):
            b.box(side * 1.02, 1.78, -0.06, 1.92, 2.20, 0.03, WARM if side < 0 else TEAL)
            b.box(side * 1.02, 1.78, -0.12, 1.86, 2.14, 0.02, GLASS)
    if door:
        b.box(0, 1.28, -0.20, 1.30, 2.40, 0.08, DARK)
        b.box(0, 1.24, -0.24, 1.10, 2.20, 0.04, GLASS)

    # 铝框：三竖三横
    for x in (-2.06, 0, 2.06):
        b.box(x, 1.80, -0.18, 0.09, 2.5, 0.10, ALUMINUM)
    for y in (0.66, 1.95, 2.94):
        b.box(0, y, -0.18, w - 0.06, 0.09, 0.10, ALUMINUM)

    b.box(0, 3.12, -0.14, 2.70, 0.62, 0.20, GOLD)        # 店招
    b.box(0, 3.49, -0.05, w, 0.14, 0.30, STONE)          # 檐口

    if awning:
        # 斜雨棚：用一块倾斜薄板近似（顶点直接给）
        front_y, back_y = 2.72, 3.02
        b.quad([(-1.9, back_y, -0.10), (1.9, back_y, -0.10), (1.9, front_y, -1.05), (-1.9, front_y, -1.05)], AWNING)
        b.box(0, front_y - 0.10, -1.05, 3.8, 0.20, 0.06, AWNING)


def build_shopfront():
    coll = collection('KIT_shopfront_a')
    variants = [
        ('v1', dict(awning=True)),
        ('v2', dict(shutter=True)),
        ('v3', dict(door=True, awning=True)),
        ('v4', dict()),
    ]
    for variant, flags in variants:
        b = MeshBuilder()
        shop_common(b, **flags)
        obj = make_object(f'shop_body__{variant}', b, DARK)
        coll.objects.link(obj)
        obj.select_set(False)


def build_facade():
    coll = collection('KIT_facade_fin')
    for variant, count, depth in (('v1', 4, 0.65), ('v2', 6, 0.45)):
        b = MeshBuilder()
        b.box(0, 4.5, 0, 9.0, 9.0, 0.12, (0.20, 0.22, 0.24))
        for i in range(count):
            x = -3.6 + i * (7.2 / (count - 1))
            b.box(x, 4.5, -depth / 2, 0.22, 8.6, depth, (0.36, 0.37, 0.38))
        b.box(0, 1.0, -depth / 2, 9.0, 0.35, depth, (0.30, 0.31, 0.32))
        obj = make_object(f'facade_fins__{variant}', b, (0.24, 0.25, 0.26))
        coll.objects.link(obj)
        obj.select_set(False)


def build_roof():
    # 屋顶五件各自一个模块（`roof_tank` / `roof_stair` / …）：运行时按件挑选，
    # 塞进一个 `roof_unit` 的同一变体里会把 5 个几何合并、再也拆不开。
    coll = collection('KIT_roof_tank')
    b = MeshBuilder()
    for lx in (-0.7, 0.7):
        for lz in (-0.7, 0.7):
            b.box(lx, 0.25, lz, 0.14, 0.5, 0.14, AC)
    b.box(0, 1.15, 0, 2.0, 1.3, 2.0, TANK)
    b.box(0, 1.86, 0, 2.1, 0.14, 2.1, STAIR)
    b.box(0, 0.62, 0, 1.4, 0.12, 1.4, AC)
    export_roof(coll, 'roof_tank_body', b, TANK)

    coll = collection('KIT_roof_stair')
    b = MeshBuilder()
    b.box(0, 1.4, 0, 3.0, 2.8, 2.6, STAIR)
    b.box(0, 2.92, 0, 3.3, 0.22, 2.9, AC)
    b.box(-0.35, 0.95, -1.32, 0.9, 1.9, 0.05, DARK)
    export_roof(coll, 'roof_stair_body', b, STAIR)

    coll = collection('KIT_roof_ac')
    b = MeshBuilder()
    for i in range(3):
        x = (i - 1) * 1.5
        b.box(x, 0.5, 0, 1.25, 1.0, 1.7, AC)
        b.box(x, 0.95, -0.35, 1.0, 0.08, 0.9, (0.32, 0.34, 0.36))
    b.box(0, 1.15, 0.55, 4.6, 0.28, 0.5, STAIR)
    export_roof(coll, 'roof_ac_body', b, AC)

    coll = collection('KIT_roof_sign')
    b = MeshBuilder()
    b.box(0, 2.3, 0, 5.4, 1.5, 0.16, GOLD)
    for x in (-2.2, 2.2):
        b.box(x, 1.0, 0.1, 0.16, 2.0, 0.16, AC)
    b.box(2.9, 1.2, 0.9, 0.1, 2.4, 0.5, AC)
    export_roof(coll, 'roof_sign_body', b, GOLD)

    coll = collection('KIT_roof_solar')
    b = MeshBuilder()
    for row in (-1, 1):
        z = row * 1.1
        b.quad([(-1.7, 0.55, z - 0.9), (1.7, 0.55, z - 0.9), (1.7, 1.0, z + 0.9), (-1.7, 1.0, z + 0.9)], SOLAR)
        b.box(0, 0.35, z, 3.4, 0.2, 0.16, AC)
    export_roof(coll, 'roof_solar_body', b, SOLAR)


def export_roof(coll, name, builder, color):
    obj = make_object(name, builder, color)
    coll.objects.link(obj)
    obj.select_set(False)


def main():
    args = parse_args()
    build_shopfront()
    build_facade()
    build_roof()
    print('collections:', [c.name for c in bpy.data.collections], flush=True)
    if args.out:
        # 复用 export_kit.py 的导出逻辑（同一 Blender 进程内执行其 main）
        script = (bpy.path.abspath('//export_kit.py'))
        import os
        if not os.path.exists(script):
            # 路径兜底：按命令行传入的 -P 脚本目录推断
            script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'export_kit.py')
        sys.argv = ['blender', '--', '--out', args.out] + (['--draco'] if args.draco else [])
        namespace = {'__name__': '__main__', '__file__': script}
        exec(compile(open(script, encoding='utf-8').read(), script, 'exec'), namespace)


main()