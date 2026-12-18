"""路边停车的私家车 GLB（T-023）：低面数轿车，≤ 2,000 三角，无贴图。

坐标约定与 `build_vehicles.py` 完全一致（照抄，不改那个脚本）：
- Blender 原生：X 左右、+Y 车头、Z 向上；原点在车底中心。
- glTF 导出 Y-up 后：车头 → -Z（three 车辆运行时的"正面 -Z"约定）。

材质拆成两个：`SEDAN_BODY`（近白顶点色，运行时用实例色乘成 白/银灰/深蓝/黑）
与 `SEDAN_DARK`（轮胎/玻璃/灯罩，不参与实例着色）。一个材质一个 InstancedMesh。

用法：
    blender -b -P world/tools/blender/build_sedan.py -- --out world/assets/vehicles
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import bpy  # type: ignore


def parse_args():
    argv = sys.argv
    argv = argv[argv.index('--') + 1:] if '--' in argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, required=True)
    return parser.parse_args(argv)


def ensure_material(name: str, roughness: float = 0.5, metallic: float = 0.15):
    mat = bpy.data.materials.get(name)
    if mat:
        return mat
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    bsdf = nodes.get('Principled BSDF')
    attr = nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    mat.node_tree.links.new(attr.outputs['Color'], bsdf.inputs['Base Color'])
    bsdf.inputs['Metallic'].default_value = metallic
    bsdf.inputs['Roughness'].default_value = roughness
    return mat


def paint(obj, color, material):
    mesh = obj.data
    if not mesh.color_attributes:
        mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    attribute = mesh.color_attributes['Col']
    for index in range(len(mesh.vertices)):
        attribute.data[index].color = (*color, 1.0)
    mesh.materials.clear()
    mesh.materials.append(material)


def cube(coll, name, size, loc, color, material, bevel=0.0):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = (size[0], size[1], size[2])
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if bevel > 0:
        modifier = obj.modifiers.new('bevel', 'BEVEL')
        modifier.width = bevel
        modifier.segments = 1
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=modifier.name)
    paint(obj, color, material)
    for old in list(obj.users_collection):
        old.objects.unlink(obj)
    coll.objects.link(obj)
    return obj


def cylinder(coll, name, radius, depth, loc, color, material, axis='X', segments=10):
    rotation = (0, math.pi / 2, 0) if axis == 'X' else (0, 0, 0)
    bpy.ops.mesh.primitive_cylinder_add(vertices=segments, radius=radius, depth=depth,
                                        location=loc, rotation=rotation)
    obj = bpy.context.active_object
    obj.name = name
    paint(obj, color, material)
    for old in list(obj.users_collection):
        old.objects.unlink(obj)
    coll.objects.link(obj)
    return obj


WHITE_BODY = (0.93, 0.93, 0.91)
GLASS = (0.05, 0.07, 0.09)
TIRE = (0.045, 0.05, 0.055)
HUB = (0.62, 0.64, 0.66)
LIGHT = (1.0, 0.95, 0.78)
RED = (0.62, 0.07, 0.06)


def build_sedan():
    coll = bpy.data.collections.get('VEH_sedan')
    if coll:
        return coll
    coll = bpy.data.collections.new('VEH_sedan')
    bpy.context.scene.collection.children.link(coll)
    body = ensure_material('SEDAN_BODY', roughness=0.34, metallic=0.25)
    dark = ensure_material('SEDAN_DARK', roughness=0.55, metallic=0.1)

    # 车身：一个带倒角的长方体（倒角 1 段，剪影不呆板，也不吃三角）
    cube(coll, 'sedan_lower', (1.78, 4.30, 0.52), (0, 0, 0.60), WHITE_BODY, body, 0.07)
    # 前舱盖与尾箱：两块薄板，让侧面读得出轿车轮廓
    cube(coll, 'sedan_hood', (1.70, 1.05, 0.10), (0, 1.55, 0.90), WHITE_BODY, body)
    cube(coll, 'sedan_trunk', (1.70, 0.75, 0.10), (0, -1.72, 0.90), WHITE_BODY, body)
    # 座舱：深色玻璃整块 + 车顶盖一条（车顶用漆色，玻璃才不会像一整块黑盒）
    cube(coll, 'sedan_glass', (1.58, 2.15, 0.48), (0, -0.10, 1.10), GLASS, dark, 0.05)
    cube(coll, 'sedan_roof', (1.48, 1.70, 0.10), (0, -0.18, 1.36), WHITE_BODY, body, 0.03)
    # 灯
    for x in (-0.58, 0.58):
        cube(coll, f'sedan_head{x}', (0.32, 0.08, 0.12), (x, 2.16, 0.80), LIGHT, dark)
        cube(coll, f'sedan_tail{x}', (0.30, 0.07, 0.11), (x, -2.16, 0.82), RED, dark)
    # 轮：10 段轮胎 + 8 段轮毂（没有轮辐：停车看远景，轮辐只会烧三角）
    for x in (-0.83, 0.83):
        for y in (-1.42, 1.42):
            cylinder(coll, f'sedan_tire{x}{y}', 0.31, 0.11, (x, y, 0.31), TIRE, dark, 'X', 10)
            cylinder(coll, f'sedan_hub{x}{y}', 0.13, 0.125, (x, y, 0.31), HUB, dark, 'X', 8)
    return coll


def triangles_of(objects):
    total = 0
    for obj in objects:
        if obj.type != 'MESH':
            continue
        mesh = obj.data
        mesh.calc_loop_triangles()
        total += len(mesh.loop_triangles)
    return total


def bounds_of(objects):
    from mathutils import Vector
    minimum = [math.inf] * 3
    maximum = [-math.inf] * 3
    for obj in objects:
        for corner in obj.bound_box:
            world = obj.matrix_world @ Vector(corner)
            for axis in range(3):
                minimum[axis] = min(minimum[axis], world[axis])
                maximum[axis] = max(maximum[axis], world[axis])
    return {'min': [round(value, 3) for value in minimum], 'max': [round(value, 3) for value in maximum]}


def main():
    args = parse_args()
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    coll = build_sedan()
    objects = [obj for obj in coll.objects if obj.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    target = out / 'sedan.glb'
    bpy.ops.export_scene.gltf(
        filepath=str(target), export_format='GLB', use_selection=True,
        export_apply=True, export_yup=True,
    )
    triangles = triangles_of(objects)
    bounds = bounds_of(objects)
    print(json.dumps({'kind': 'sedan', 'triangles': triangles, 'bounds': bounds}, flush=True))
    # 不写 registry.json：`vehicles/bike.ts` 会加载 registry 里**所有**模型，
    # 多一个 sedan 会让 `verify-vehicles.py` 的「恰好三种车型」断言变红（那是可驾驶三车的语义）。
    # 停放层按固定文件名加载 sedan.glb；要进 registry 得同时改 bike.ts 的过滤与那条断言（Lead 定）。
    entry = {'file': 'sedan.glb', 'triangles': triangles, 'bounds': bounds}
    print(json.dumps({'registryEntry': {'sedan': entry}}, ensure_ascii=False), flush=True)


main()