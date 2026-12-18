"""T-108 车辆第二批：深圳绿色电动公交（12m）+ 第二款私家车 SUV，静态停车 LOD。

约定与 build_parked_lod.py / build_vehicles.py 一致：Blender X 左右、+Y 车头、Z 向上，
**轴对齐盒 + 圆柱轮**，每车两个材质（`V2_<KIND>_PAINT` 号顶点色，`V2_<KIND>_DARK` 玻璃/轮胎/灯），
导出 Y-up 后车头 -Z、原点在车底中心。静态停车层**不可驾驶**，不进 registry 的 `models`
（那一段被可驾驶加载器整段读走），只登记到 `parkedModels`。

为什么这里不用 `obj.bound_box` 算贴地（T-108 前一版三次自检失败的根因）：
`bound_box` 是**物体局部包围盒**，把它的 8 个角点乘上世界矩阵得到的是"旋转后包围盒的包围盒"，
对斜放的圆柱是**保守放大**的——轮心放在 z=radius 时它算出 minz 恰好 0，而真实顶点最低点
在 z=radius-r*cos(pi/n)。n=6 时 r*(1-cos30°)=0.134r：0.48m 轮 -> 离地 0.064m，正是卡上那个数。
所以本脚本两件事一起做：
  1. 车轮 8 段并把一个**平面**朝下（8 边形顶点在 22.5°+45°k 时，轮底是一段弦而不是尖点）；
  2. 贴地用**真实顶点**（`mesh.vertices` × `matrix_world`）算最低点，再把整车按这个量下移，
     导出后再用 Blender 自己的 glTF **导入器**回读一遍量真实顶点 —— 两条独立路径都不许 >1e-4；
  3. 贴地判据分开看轮胎与其它件（`grounded_parts`）：轮胎最低点必须贴地、且是全场最低件，
     其它件离地 >0.2m —— 否则"把车壳压到地上"也会让整车 minY=0 蒙混过关（Lead 19:50 批注）。

用法（仓库根目录）：
    /d/blender_portable/blender.exe -b --factory-startup --python-exit-code 1 \
        -P world/tools/blender/build_vehicles2.py -- \
        --out world/assets/vehicles --preview tmp/agents/T-108/vehicles2.png
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import bpy  # type: ignore

# 停车 LOD 预算（卡上 <=300 三角/辆）；导出后按真实三角数断言，超了就砍件不要放宽。
TRIANGLE_BUDGET = 300
GROUND_TOLERANCE = 1e-4
WHEEL_SEGMENTS = 8


def parse_args():
    argv = sys.argv
    argv = argv[argv.index('--') + 1:] if '--' in argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--preview', type=Path)
    return parser.parse_args(argv)


def material(name, color, roughness=0.5, metallic=0.15):
    mat = bpy.data.materials.get(name)
    if mat:
        return mat
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.diffuse_color = (*color, 1.0)
    nodes = mat.node_tree.nodes
    bsdf = nodes.get('Principled BSDF')
    attr = nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    mat.node_tree.links.new(attr.outputs['Color'], bsdf.inputs['Base Color'])
    bsdf.inputs['Metallic'].default_value = metallic
    bsdf.inputs['Roughness'].default_value = roughness
    return mat


def paint(obj, color, mat):
    mesh = obj.data
    if not mesh.color_attributes:
        mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    attribute = mesh.color_attributes['Col']
    for index in range(len(mesh.vertices)):
        attribute.data[index].color = (*color, 1.0)
    mesh.materials.clear()
    mesh.materials.append(mat)


def move_to(obj, coll):
    for old in list(obj.users_collection):
        old.objects.unlink(obj)
    coll.objects.link(obj)


def box(coll, name, size, loc, mat, color):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    paint(obj, color, mat)
    move_to(obj, coll)
    return obj


def wheel(coll, name, x, y, radius, mat, tire):
    """轮轴沿世界 X；先把截面绕自身轴转 pi/8 让**一个平面**朝下，再摆到轮心。"""
    bpy.ops.mesh.primitive_cylinder_add(vertices=WHEEL_SEGMENTS, radius=radius, depth=0.22,
                                        location=(x, y, radius))
    obj = bpy.context.active_object
    obj.name = name
    obj.rotation_euler = (0, 0, math.pi / WHEEL_SEGMENTS)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
    obj.rotation_euler = (0, math.pi / 2, 0)
    paint(obj, tire, mat)
    move_to(obj, coll)
    return obj


def collection(name):
    coll = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(coll)
    return coll


GREEN = (0.10, 0.42, 0.30)
GREEN_DARK = (0.07, 0.28, 0.20)
WHITE = (0.93, 0.93, 0.91)
GLASS = (0.055, 0.09, 0.12)
TIRE = (0.04, 0.045, 0.05)
LIGHT = (1.0, 0.95, 0.78)
RED = (0.65, 0.07, 0.06)
TRIM = (0.16, 0.18, 0.19)


def build_bus():
    """12m 城市公交：低地板、前挡整幅、两侧长窗、车顶空调；绿色车身 + 浅色腰线。"""
    coll = collection('VEH_parked_bus')
    body = material('V2_BUS_PAINT', GREEN, 0.42, 0.2)
    stripe = material('V2_BUS_STRIPE', WHITE, 0.45, 0.1)
    dark = material('V2_BUS_DARK', TRIM, 0.55, 0.1)
    box(coll, 'bus_body', (2.55, 12.00, 2.02), (0, 0, 1.55), body, GREEN)
    box(coll, 'bus_belt', (2.57, 11.90, 0.16), (0, 0, 1.24), stripe, WHITE)
    box(coll, 'bus_roof', (2.44, 11.60, 0.14), (0, -0.05, 2.63), body, GREEN_DARK)
    box(coll, 'bus_front_glass', (2.30, 0.10, 1.08), (0, 6.02, 1.98), dark, GLASS)
    box(coll, 'bus_rear_glass', (2.18, 0.10, 0.80), (0, -6.02, 1.88), dark, GLASS)
    # 侧窗必须贴在车体外侧（|x| > 车身半宽 1.275），否则会被车体吞掉，看起来像集装箱。
    for x in (-1.284, 1.284):
        box(coll, f'bus_side_glass{x}', (0.03, 10.40, 0.92), (x, -0.15, 1.98), dark, GLASS)
    box(coll, 'bus_roof_ac', (1.50, 2.10, 0.22), (0, -1.10, 2.81), dark, TRIM)
    box(coll, 'bus_front_bumper', (2.56, 0.16, 0.28), (0, 5.99, 0.60), dark, TRIM)
    box(coll, 'bus_rear_bumper', (2.56, 0.16, 0.28), (0, -5.99, 0.60), dark, TRIM)
    for x in (-0.86, 0.86):
        box(coll, f'bus_head{x}', (0.34, 0.06, 0.18), (x, 6.07, 0.96), dark, LIGHT)
        box(coll, f'bus_tail{x}', (0.30, 0.06, 0.20), (x, -6.07, 0.98), dark, RED)
    for x in (-1.20, 1.20):
        for y in (-4.10, 4.10):
            wheel(coll, f'bus_tire{x}_{y}', x, y, 0.48, dark, TIRE)
    return coll


def build_suv():
    """第二款私家车（SUV）：车漆近白 -> 停车层按实例色乘成白/银/深蓝/黑。"""
    coll = collection('VEH_parked_sedan2')
    body = material('V2_SEDAN2_PAINT', WHITE, 0.34, 0.25)
    dark = material('V2_SEDAN2_DARK', TRIM, 0.55, 0.1)
    box(coll, 'sedan2_lower', (1.96, 4.70, 0.62), (0, 0, 0.76), body, WHITE)
    box(coll, 'sedan2_cabin', (1.80, 2.70, 0.66), (0, -0.26, 1.40), body, WHITE)
    box(coll, 'sedan2_glass', (1.86, 2.40, 0.46), (0, -0.28, 1.48), dark, GLASS)
    box(coll, 'sedan2_roof', (1.70, 2.44, 0.09), (0, -0.30, 1.82), body, WHITE)
    box(coll, 'sedan2_hood', (1.88, 1.14, 0.12), (0, 1.66, 1.12), body, WHITE)
    box(coll, 'sedan2_front_bumper', (1.98, 0.16, 0.24), (0, 2.35, 0.58), dark, TRIM)
    box(coll, 'sedan2_rear_bumper', (1.98, 0.16, 0.24), (0, -2.35, 0.58), dark, TRIM)
    for x in (-0.62, 0.62):
        box(coll, f'sedan2_head{x}', (0.32, 0.06, 0.16), (x, 2.37, 0.90), dark, LIGHT)
        box(coll, f'sedan2_tail{x}', (0.30, 0.06, 0.16), (x, -2.37, 0.94), dark, RED)
        box(coll, f'sedan2_mirror{x}', (0.16, 0.14, 0.11), (x * 1.52, 0.68, 1.40), dark, TRIM)
    for x in (-0.93, 0.93):
        for y in (-1.48, 1.48):
            wheel(coll, f'sedan2_tire{x}_{y}', x, y, 0.38, dark, TIRE)
    return coll


def triangles_of(coll):
    total = 0
    for obj in coll.objects:
        if obj.type != 'MESH':
            continue
        obj.data.calc_loop_triangles()
        total += len(obj.data.loop_triangles)
    return total


def vertex_bounds(coll, gltf_space=True):
    """真实顶点包围盒（不是 bound_box 的包围盒，那对斜放圆柱是保守放大的）。"""
    minimum = [math.inf] * 3
    maximum = [-math.inf] * 3
    for obj in coll.objects:
        if obj.type != 'MESH':
            continue
        matrix = obj.matrix_world
        for vertex in obj.data.vertices:
            world = matrix @ vertex.co
            values = (world.x, world.z, -world.y) if gltf_space else (world.x, world.y, world.z)
            for axis in range(3):
                minimum[axis] = min(minimum[axis], values[axis])
                maximum[axis] = max(maximum[axis], values[axis])
    return {
        'min': [round(value, 4) for value in minimum],
        'max': [round(value, 4) for value in maximum],
    }


def snap_to_ground(coll):
    """按真实顶点最低点整体下移到 z=0；返回下移量（约等于 r*(1-cos(pi/n)) 之外仍需补的量）。"""
    lowest = vertex_bounds(coll)['min'][1]  # glTF y 轴 = Blender z 轴（上方向）
    if abs(lowest) <= GROUND_TOLERANCE:
        return 0.0
    for obj in coll.objects:
        if obj.type == 'MESH':
            obj.location.z -= lowest
    return lowest


def grounded_parts(coll):
    """Lead 19:50 批注的判据：**车轮**最低点贴地，而不是把车壳整体压到地上。

    只断"整车 minY=0"会被两种错误糊过去：车壳穿地、或轮子悬空后车壳落地。
    所以这里分开统计——轮胎最低点贴地、其它件必须还在 0.2m 以上、且轮胎是全场最低件。
    """
    tire_lowest = math.inf
    other_lowest = math.inf
    tires = 0
    for obj in coll.objects:
        if obj.type != 'MESH':
            continue
        matrix = obj.matrix_world
        lowest = min((matrix @ vertex.co).z for vertex in obj.data.vertices)
        if 'tire' in obj.name:
            tires += 1
            tire_lowest = min(tire_lowest, lowest)
        else:
            other_lowest = min(other_lowest, lowest)
    if tires == 0:
        raise ValueError(f'{coll.name}: 没有轮胎件，贴地判据无从谈起')
    if abs(tire_lowest) > GROUND_TOLERANCE:
        raise ValueError(f'{coll.name}: 轮胎最低点 {tire_lowest:.4f} 没贴地')
    if tire_lowest >= other_lowest:
        raise ValueError(f'{coll.name}: 最低件不是轮胎（轮胎 {tire_lowest:.4f} / 其它 {other_lowest:.4f}）')
    if other_lowest < 0.2:
        raise ValueError(f'{coll.name}: 其它件离地只有 {other_lowest:.4f}m，车壳被压到地上')
    return {'tires': tires, 'tireLowest': round(tire_lowest, 4), 'otherLowest': round(other_lowest, 4)}


def export(coll, path, expected_length):
    objects = [obj for obj in coll.objects if obj.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(path), export_format='GLB', use_selection=True,
        export_apply=True, export_yup=True,
    )
    triangles = triangles_of(coll)
    bounds = vertex_bounds(coll)
    if triangles > TRIANGLE_BUDGET:
        raise ValueError(f'{path.name}: {triangles} triangles exceeds {TRIANGLE_BUDGET}')
    if abs(bounds['min'][1]) > GROUND_TOLERANCE:
        raise ValueError(f'{path.name}: 导出前最低点不在 y=0：{bounds}')
    length = bounds['max'][2] - bounds['min'][2]
    if not (expected_length[0] <= length <= expected_length[1]):
        raise ValueError(f'{path.name}: 车长 {length:.2f}m 不在 {expected_length} 内')
    return {'file': path.name, 'triangles': triangles, 'bounds': bounds, 'ground': grounded_parts(coll)}


def verify_glb_by_import(path, expected_length):
    """用 Blender 自己的 glTF 导入器回读：真实顶点最低点与三角数（与导出器不同代码路径）。"""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    imported = [obj for obj in bpy.data.objects if obj not in before]
    minimum = [math.inf] * 3
    maximum = [-math.inf] * 3
    triangles = 0
    for obj in imported:
        if obj.type != 'MESH':
            continue
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
        matrix = obj.matrix_world
        for vertex in obj.data.vertices:
            world = matrix @ vertex.co
            for axis, value in enumerate((world.x, world.y, world.z)):
                minimum[axis] = min(minimum[axis], value)
                maximum[axis] = max(maximum[axis], value)
    for obj in imported:
        bpy.data.objects.remove(obj, do_unlink=True)
    gltf_bounds = {'min': [round(value, 4) for value in minimum], 'max': [round(value, 4) for value in maximum]}
    if abs(gltf_bounds['min'][2]) > GROUND_TOLERANCE:
        raise ValueError(f'{path.name}: 回读最低点 z={gltf_bounds["min"][2]}（{gltf_bounds}）')
    if triangles > TRIANGLE_BUDGET:
        raise ValueError(f'{path.name}: 回读 {triangles} 三角 > {TRIANGLE_BUDGET}')
    length = gltf_bounds['max'][1] - gltf_bounds['min'][1]
    if not (expected_length[0] <= length <= expected_length[1]):
        raise ValueError(f'{path.name}: 回读车长 {length:.2f}m 不在 {expected_length} 内')
    return {'triangles': triangles, 'bounds': gltf_bounds}


def render_preview(bus, suv, path):
    # 侧目 3/4 机位：公交沿 +Y 停在原点，SUV 并排靠右前（x=+4.0、y=-1.5），避免两者重叠。
    for obj in suv.objects:
        obj.location.x += 4.0
        obj.location.y += -1.5
    bpy.ops.mesh.primitive_plane_add(size=240, location=(0, 0, -0.02))
    floor = bpy.context.active_object
    floor.name = 'preview_floor'
    floor_mat = bpy.data.materials.new('PREVIEW_FLOOR')
    floor_mat.diffuse_color = (0.72, 0.75, 0.78, 1.0)
    floor.data.materials.append(floor_mat)
    target = (1.2, -0.6, 1.1)
    location = (20.0, 17.0, 12.5)
    bpy.ops.object.camera_add(location=location)
    camera = bpy.context.active_object
    bpy.ops.object.empty_add(location=target)
    aim = bpy.context.active_object
    constraint = camera.constraints.new('TRACK_TO')
    constraint.target = aim
    constraint.track_axis = 'TRACK_NEGATIVE_Z'
    constraint.up_axis = 'UP_Y'
    # 约束要等依赖图求值后才写进 matrix_world；ortho 相机只看朝向，直接算四元数最稳。
    direction = aim.location - camera.location
    camera.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 24
    scene = bpy.context.scene
    scene.camera = camera
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.light = 'STUDIO'
    scene.display.shading.color_type = 'MATERIAL'
    scene.display.shading.show_shadows = True
    scene.display.shading.show_cavity = True
    scene.render.resolution_x = 1600
    scene.render.resolution_y = 900
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.world.color = (0.82, 0.86, 0.90)
    path.parent.mkdir(parents=True, exist_ok=True)
    # 必须绝对路径：render.filepath 里的相对路径是相对 .blend 位置（-b --factory-startup 没有
    # blend 文件，会落到盘符根目录 C:\tmp\...），预览图会被写到仓库外面。
    scene.render.filepath = str(path.resolve())
    bpy.ops.render.render(write_still=True)


def main():
    args = parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    bus = build_bus()
    suv = build_suv()
    for coll, name in ((bus, 'bus'), (suv, 'sedan2')):
        lowered = snap_to_ground(coll)
        print(f'SNAP {name}: -{lowered:.4f}m', flush=True)
    entries = {
        'bus': export(bus, args.out / 'parked-bus.glb', (11.5, 12.8)),
        'sedan2': export(suv, args.out / 'parked-sedan2.glb', (4.4, 5.2)),
    }
    for kind, file, expected in (('bus', 'parked-bus.glb', (11.5, 12.8)),
                                 ('sedan2', 'parked-sedan2.glb', (4.4, 5.2))):
        entries[kind]['readback'] = verify_glb_by_import(args.out / file, expected)
    if args.preview:
        render_preview(bus, suv, args.preview)
    print('PARKED_MODELS ' + json.dumps(entries, ensure_ascii=False), flush=True)


main()