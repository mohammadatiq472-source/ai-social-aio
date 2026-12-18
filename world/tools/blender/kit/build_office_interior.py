"""腾讯滨海一层开放办公区的家具组件（T-139）：
of_desk / of_chair / of_meeting / of_pantry / of_elevator / of_window / of_bed。

用法（Blender 4.5，本机 /d/blender_portable/blender.exe）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_office_interior.py

    # 生成集合并直接导出 GLB + 登记 registry（只新增 of_ 条目）：
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_office_interior.py -- \
        --export world/assets/city/kit

约定（与 kit_mesh.py 一致）：
- 作者坐标 = glTF 坐标（Y 上、**正面 +Z**、原点在占地中心的地面）；导出前换成 Blender (x, -z, y)。
- 一个模块 = 一个 `KIT_of_xxx` 集合、一个 `of_xxx__v1` 对象、单材质 + 顶点色。
- 锚点在**底面中心**，尺寸用米；颜色是 sRGB 直觉值（写进 color_srgb，渲染时才是这个颜色）。
- 三角预算：每个模块 ≤ 600（v2 的 ground 目录口径）；办公室里靠"少量模块 + 多实例"凑出工位，
  办公室用 6 个模块 = 6 个 InstancedMesh；床是独立家具，不在办公室实例化。

尺寸口径（现实办公室）：
- 工位 1.5×0.75m、桌面高 0.74m，显示器朝 +Z（坐的人面向 +Z 看屏幕）；
- 办公椅座高 0.45m、靠背在 -Z（人的背在 -Z，正面 +Z）；
- 会议桌 2.4×1.1m，四把椅子朝桌心；
- 茶水间台面 2.2×0.65m，正面 +Z（人站在 +Z 侧操作），旁边一台冰箱；
- 电梯厅三樘门贴墙，正面 +Z；
- 落地窗 1.6×2.8m（比批注的 1.6×1.6 略高，才能从地面读到落地窗），正面 +Z；
- 出租屋床 2.0×1.2m，底面中心锚点，床头在 -Z。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import bpy


# ── 配色（sRGB 直觉值）────────────────────────────────────────────────
TOP = 0xEFE3CC          # 桌面：浅木色
LEG = 0x9AA0A6          # 桌腿/柜体：浅铝灰
PARTITION = 0xCDD2D6    # 工位矮隔断：浅灰
MONITOR = 0x2B2F36      # 显示器外壳：深灰
SCREEN = 0x4D7799       # 屏幕：浅蓝
KEYBOARD = 0x3A3E44     # 键盘：深灰
CHAIR = 0x5B6670        # 椅子布面：中灰
CHAIR_FRAME = 0x565B61  # 椅子脚/柱：金属灰
MEETING_TOP = 0xE4D8C2  # 会议桌面
WHITEBOARD = 0xF7F8F5   # 白板
PANTRY_TOP = 0xE8DECC   # 茶水台面
CABINET = 0xD5D7D8      # 吊柜
SINK = 0x8A9096         # 水槽
FRIDGE = 0xC9CDD1       # 冰箱
ELEVATOR_DOOR = 0x8E959C  # 电梯门：金属灰
ELEVATOR_FRAME = 0x6E747A  # 门套
ELEVATOR_PANEL = 0x3A3E44  # 呼梯面板
WINDOW_FRAME = 0xF7FAFA   # 窗框：近白金属
WINDOW_GLASS = 0xE8FAFF   # 玻璃：高亮浅蓝日光
BED_FRAME = 0x9AA0A6      # 床架
BED_LINEN = 0xE8E3D8      # 床品
PILLOW = 0xF4F1EA        # 枕头

BUDGET = 600


def to_blender(point):
    """作者坐标（Y 上、+Z 前）→ Blender（Z 上）。与 kit_mesh.blender_space(turn=False) 同一映射。"""
    x, y, z = point
    return (x, -z, y)


class KitMesh:
    """作者坐标下的三角网格；图元都是闭合盒体，绕序由面表保证。"""

    def __init__(self):
        self.vertices: list[tuple[float, float, float]] = []
        self.faces: list[tuple[int, ...]] = []
        self.colors: list[int] = []

    def _push(self, verts, faces, color):
        start = len(self.vertices)
        self.vertices.extend(verts)
        self.faces.extend(tuple(start + i for i in face) for face in faces)
        self.colors.extend([color] * len(verts))

    def box(self, center, size, color):
        x, y, z = center
        hx, hy, hz = (v / 2 for v in size)
        verts = [
            (x - hx, y - hy, z - hz), (x + hx, y - hy, z - hz),
            (x + hx, y + hy, z - hz), (x - hx, y + hy, z - hz),
            (x - hx, y - hy, z + hz), (x + hx, y - hy, z + hz),
            (x + hx, y + hy, z + hz), (x - hx, y + hy, z + hz),
        ]
        faces = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                 (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)]
        self._push(verts, faces, color)

    def quad(self, points, color):
        start = len(self.vertices)
        self.vertices.extend(points)
        self.colors.extend([color] * len(points))
        self.faces.append(tuple(start + i for i in range(len(points))))

    def triangle(self, points, color):
        start = len(self.vertices)
        self.vertices.extend(points)
        self.colors.extend([color] * len(points))
        self.faces.append((start, start + 1, start + 2))

    def bounds(self):
        axes = list(zip(*self.vertices))
        return ([round(min(axis), 3) for axis in axes], [round(max(axis), 3) for axis in axes])


def material(roughness=0.9):
    name = f'CityKit_MatteVertex_{roughness:.2f}'
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        shader = mat.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = roughness
        colors = mat.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        mat.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
    return mat


def window_material():
    name = 'CityKit_WindowVertex'
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        shader = mat.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = 0.55
        colors = mat.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        mat.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
        mat.node_tree.links.new(colors.outputs['Color'], shader.inputs['Emission Color'])
        shader.inputs['Emission Strength'].default_value = 1.2
    return mat


def publish(module: str, mesh: KitMesh, mat=None):
    name = f'{module}__v1'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；请在全新的 Blender 场景里构建')
    blender = bpy.data.meshes.new(name)
    blender.from_pydata([to_blender(v) for v in mesh.vertices], [], mesh.faces)
    blender.update()
    colors = blender.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(mesh.colors)}
    for value, rgb in zip(colors.data, mesh.colors):
        value.color_srgb = palette[rgb]
    blender.materials.append(mat or material())
    collection_name = f'KIT_{module}'
    collection = bpy.data.collections.get(collection_name)
    if collection is None:
        collection = bpy.data.collections.new(collection_name)
        bpy.context.scene.collection.children.link(collection)
    # v2 目录口径：办公室家具归 ground（首层室内）；运行时不靠 category 选件，只用 of_ 前缀。
    collection['kit_category'] = 'ground'
    collection['kit_fits'] = ''
    obj = bpy.data.objects.new(name, blender)
    collection.objects.link(obj)
    blender.calc_loop_triangles()
    triangles = len(blender.loop_triangles)
    lo, hi = mesh.bounds()
    if triangles > BUDGET:
        raise ValueError(f'{name}: {triangles} 三角超过预算 {BUDGET}')
    print(f'{name}: triangles {triangles}/{BUDGET}, bounds {lo}..{hi}', flush=True)
    return triangles, lo, hi


# ── 模块 ─────────────────────────────────────────────────────────────

def desk():
    """工位：1.5×0.75m 桌面 + 两侧板 + 显示器 + 键盘 + 矮隔断；坐的人面向 +Z。"""
    mesh = KitMesh()
    mesh.box((0, 0.74, 0), (1.5, 0.05, 0.75), TOP)
    for x in (-0.7, 0.7):
        mesh.box((x, 0.36, 0), (0.05, 0.72, 0.7), LEG)
    # 矮隔断在 -Z（柜台侧），挡住对面的视线
    mesh.box((0, 1.0, -0.36), (1.5, 0.45, 0.04), PARTITION)
    # 显示器：外壳在 -Z，屏幕面朝 +Z（人坐在 +Z 侧）
    mesh.box((0, 1.12, -0.24), (0.64, 0.38, 0.04), MONITOR)
    mesh.quad([(-0.28, 1.12, -0.215), (0.28, 1.12, -0.215),
               (0.28, 1.29, -0.215), (-0.28, 1.29, -0.215)], SCREEN)
    mesh.box((0, 0.86, -0.26), (0.1, 0.22, 0.06), LEG)
    mesh.box((0, 0.77, 0.14), (0.4, 0.02, 0.14), KEYBOARD)
    return mesh


def chair():
    """办公椅：座 0.45m + 靠背在 -Z + 中柱 + 十字脚；正面 +Z。"""
    mesh = KitMesh()
    mesh.box((0, 0.45, 0), (0.46, 0.06, 0.46), CHAIR)
    mesh.box((0, 0.72, -0.21), (0.44, 0.5, 0.06), CHAIR)
    mesh.box((0, 0.22, 0), (0.09, 0.4, 0.09), CHAIR_FRAME)
    mesh.box((0, 0.03, 0), (0.62, 0.05, 0.08), CHAIR_FRAME)
    mesh.box((0, 0.03, 0), (0.08, 0.05, 0.62), CHAIR_FRAME)
    return mesh


def meeting():
    """会议桌 2.4×1.1m + 四把简化椅（各朝桌心）；正面 +Z。"""
    mesh = KitMesh()
    mesh.box((0, 0.74, 0), (2.4, 0.06, 1.1), MEETING_TOP)
    for x in (-1.0, 1.0):
        mesh.box((x, 0.36, 0), (0.08, 0.72, 0.9), LEG)
    # 白板立在桌头的 -Z 一侧，读得出"会议室"
    mesh.box((0, 1.25, -1.1), (1.6, 0.9, 0.05), WHITEBOARD)
    for x in (-0.62, 0.62):
        for z, yaw in ((0.85, 0.0), (-0.85, 3.14159)):
            _baked_chair(mesh, x, z, yaw)
    return mesh


def _baked_chair(mesh: KitMesh, cx: float, cz: float, yaw: float):
    """把一把椅子按 yaw 烘进模块（yaw=0 朝 +Z；π 朝 -Z）。"""
    import math
    cos, sin = math.cos(yaw), math.sin(yaw)

    def put(local, size, color):
        lx, ly, lz = local
        w, h, d = size
        mesh.box((cx + lx * cos + lz * sin, ly, cz - lx * sin + lz * cos),
                 (abs(w * cos) + abs(d * sin), h, abs(w * sin) + abs(d * cos)), color)

    put((0, 0.45, 0), (0.46, 0.06, 0.46), CHAIR)
    put((0, 0.72, -0.21), (0.44, 0.5, 0.06), CHAIR)
    put((0, 0.22, 0), (0.09, 0.4, 0.09), CHAIR_FRAME)
    put((0, 0.03, 0), (0.5, 0.05, 0.08), CHAIR_FRAME)


def pantry():
    """茶水间：2.2m 台面 + 两侧板 + 吊柜 + 水槽 + 冰箱；人站在 +Z 侧。"""
    mesh = KitMesh()
    mesh.box((0, 0.9, 0), (2.2, 0.06, 0.65), PANTRY_TOP)
    for x in (-1.07, 1.07):
        mesh.box((x, 0.45, 0), (0.06, 0.9, 0.62), CABINET)
    mesh.box((0, 0.45, -0.3), (2.14, 0.9, 0.04), CABINET)
    mesh.box((0, 1.62, -0.22), (2.2, 0.62, 0.36), CABINET)
    mesh.box((0, 0.94, 0.02), (0.5, 0.03, 0.36), SINK)
    # 冰箱在台面右侧（+X），正面朝 +Z
    mesh.box((1.62, 0.92, 0), (0.6, 1.84, 0.6), FRIDGE)
    return mesh


def elevator():
    """电梯厅：三樘电梯门 + 门套 + 呼梯面板，贴墙放置；正面 +Z。"""
    mesh = KitMesh()
    for x in (-1.35, 0.0, 1.35):
        mesh.box((x, 1.2, 0), (1.05, 2.4, 0.08), ELEVATOR_DOOR)
        mesh.box((x, 2.48, 0.01), (1.2, 0.16, 0.12), ELEVATOR_FRAME)
    for x in (-1.99, -0.68, 0.68, 1.99):
        mesh.box((x, 1.28, 0.01), (0.1, 2.56, 0.12), ELEVATOR_FRAME)
    mesh.box((2.24, 1.2, 0.02), (0.16, 0.3, 0.05), ELEVATOR_PANEL)
    return mesh


def window():
    """落地窗：1.6×2.8m 高亮浅蓝玻璃 + 近白外框，正面 +Z。"""
    mesh = KitMesh()
    mesh.quad([(-0.8, 0.0, 0.0), (0.8, 0.0, 0.0),
               (0.8, 2.8, 0.0), (-0.8, 2.8, 0.0)], WINDOW_FRAME)
    mesh.quad([(-0.68, 0.12, 0.001), (0.68, 0.12, 0.001),
               (0.68, 2.68, 0.001), (-0.68, 2.68, 0.001)], WINDOW_GLASS)
    return mesh


def bed():
    """出租屋双人床 2.0×1.2m，底面中心锚点，床头在 -Z。"""
    mesh = KitMesh()
    mesh.box((0, 0.25, 0), (2.0, 0.5, 1.2), BED_FRAME)
    mesh.box((0, 0.55, 0), (1.9, 0.2, 1.1), BED_LINEN)
    mesh.box((0, 0.75, -0.55), (2.0, 0.9, 0.1), BED_FRAME)
    mesh.box((0, 0.7, -0.35), (0.8, 0.12, 0.3), PILLOW)
    return mesh


MODULES = {
    'of_desk': desk,
    'of_chair': chair,
    'of_meeting': meeting,
    'of_pantry': pantry,
    'of_elevator': elevator,
    'of_window': window,
    'of_bed': bed,
}


# ── 导出 + registry ─────────────────────────────────────────────────

def export(out: Path, triangles: dict[str, int], bounds: dict[str, tuple]):
    registry_path = out / 'registry.json'
    registry = json.loads(registry_path.read_text(encoding='utf-8'))
    for module, (lo, hi) in bounds.items():
        collection = bpy.data.collections[f'KIT_{module}']
        objects = [obj for obj in collection.objects if obj.type == 'MESH']
        bpy.ops.object.select_all(action='DESELECT')
        for obj in objects:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = objects[0]
        folder = out / 'interior' / module
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / 'v1.glb'
        bpy.ops.export_scene.gltf(
            filepath=str(target), export_format='GLB', use_selection=True,
            export_apply=True, export_yup=True,
        )
        registry['modules'][module] = {
            'category': 'ground',
            'fits': [],
            'budget': BUDGET,
            'preview': f'catalog/{module}.png',
            'file': {'v1': f'interior/{module}/v1.glb'},
            'variants': 1,
            'triangles': triangles[module],
            'bounds': {'min': lo, 'max': hi},
            'materials': [slot.material.name for slot in objects[0].material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'registry → {registry_path}', flush=True)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None, help='kit 根目录；给了就导出 GLB 并登记 registry')
    args = parser.parse_args(argv)

    triangles, bounds = {}, {}
    for module, build in MODULES.items():
        mesh = build()
        mat = window_material() if module == 'of_window' else None
        tris, lo, hi = publish(module, mesh, mat)
        triangles[module] = tris
        bounds[module] = (lo, hi)
    total = sum(triangles.values())
    print(json.dumps({'modules': triangles, 'totalSingleInstance': total}, ensure_ascii=False), flush=True)
    if args.export:
        export(args.export, triangles, bounds)


if __name__ == '__main__':
    main()