"""路边停车的低面数 LOD（T-023 打回后）：sedan / taxi / van 各一版静态停车用模型。

为什么不复用可驾驶的 GLB：taxi 1836 / van 1488 三角在 1010 辆的规模下就把 300k 预算吃穿，
静态停车不需要轮辐、轮毂、内饰、后视镜与车牌。这里按"车壳 + 6 段轮 + 灯"重做：
- sedan ≈ 210 三角、taxi ≈ 225、van ≈ 210（合计约 21.6 万，见 parked 进度里的实测）。

约定与 build_vehicles.py / build_sedan.py 一致：Blender X 左右、+Y 车头、Z 向上、原点在车底中心；
glTF 导出 Y-up 后车头 -Z。每辆车两个材质：`PL_<KIND>_PAINT`（车漆/彩条，吃顶点色）+
`PL_<KIND>_DARK`（玻璃/轮胎/灯罩）。停车层只对**顶点色近白**的车漆网格乘实例色，
所以 sedan 的车漆必须是近白；taxi 的蓝/白/金靠顶点色直接烘进去。

用法：
    blender -b -P world/tools/blender/build_parked_lod.py -- --out world/assets/vehicles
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


def cube(coll, name, size, loc, material, color, bevel=0.0):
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


def cylinder(coll, name, radius, depth, loc, material, color, axis='X', segments=6):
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


WHITE = (0.93, 0.93, 0.91)
BLUE = (0.16, 0.34, 0.58)
GOLD = (0.85, 0.66, 0.28)
DARK = (0.05, 0.06, 0.07)
GLASS = (0.06, 0.09, 0.12)
TIRE = (0.045, 0.05, 0.055)
LIGHT = (1.0, 0.95, 0.78)
RED = (0.62, 0.07, 0.06)


def collection(kind):
    name = f'VEH_parked_{kind}'
    coll = bpy.data.collections.get(name)
    if coll:
        return coll
    coll = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(coll)
    return coll


def wheels(coll, kind, radius, y, dark):
    for x in (-0.83, 0.83):
        for z in (-y, y):
            cylinder(coll, f'{kind}_tire{x}{z}', radius, 0.11, (x, z, radius), dark, TIRE, 'X', 6)


def build_sedan():
    coll = collection('sedan')
    paint_mat = ensure_material('PL_SEDAN_PAINT', roughness=0.34, metallic=0.25)
    dark = ensure_material('PL_SEDAN_DARK', roughness=0.55, metallic=0.1)
    cube(coll, 'sedan_lower', (1.78, 4.30, 0.52), (0, 0, 0.60), paint_mat, WHITE, 0.06)
    cube(coll, 'sedan_glass', (1.56, 2.10, 0.44), (0, -0.10, 1.08), dark, GLASS)
    cube(coll, 'sedan_roof', (1.46, 1.65, 0.09), (0, -0.18, 1.33), paint_mat, WHITE)
    wheels(coll, 'sedan', 0.31, 1.42, dark)
    for x in (-0.58, 0.58):
        cube(coll, f'sedan_head{x}', (0.30, 0.06, 0.12), (x, 2.16, 0.80), dark, LIGHT)
        cube(coll, f'sedan_tail{x}', (0.28, 0.06, 0.10), (x, -2.16, 0.82), dark, RED)
    return coll


def build_taxi():
    coll = collection('taxi')
    paint_mat = ensure_material('PL_TAXI_PAINT', roughness=0.38, metallic=0.2)
    dark = ensure_material('PL_TAXI_DARK', roughness=0.55, metallic=0.1)
    cube(coll, 'taxi_lower', (1.80, 4.50, 0.62), (0, 0, 0.66), paint_mat, BLUE, 0.08)
    cube(coll, 'taxi_cabin', (1.60, 2.60, 0.50), (0, -0.10, 1.12), paint_mat, WHITE, 0.05)
    # 玻璃比座舱宽 2cm：贴在外侧才看得见，也不会多一个材质
    cube(coll, 'taxi_glass', (1.66, 2.15, 0.38), (0, -0.12, 1.14), dark, GLASS)
    cube(coll, 'taxi_sign', (0.60, 0.26, 0.16), (0, -0.12, 1.50), paint_mat, GOLD, 0.02)
    wheels(coll, 'taxi', 0.34, 1.45, dark)
    for x in (-0.58, 0.58):
        cube(coll, f'taxi_head{x}', (0.30, 0.06, 0.14), (x, 2.24, 0.84), dark, LIGHT)
        cube(coll, f'taxi_tail{x}', (0.28, 0.06, 0.12), (x, -2.24, 0.86), dark, RED)
    return coll


def build_van():
    coll = collection('van')
    paint_mat = ensure_material('PL_VAN_PAINT', roughness=0.42, metallic=0.15)
    dark = ensure_material('PL_VAN_DARK', roughness=0.55, metallic=0.1)
    cube(coll, 'van_body', (1.84, 4.35, 1.52), (0, 0, 1.10), paint_mat, WHITE, 0.08)
    cube(coll, 'van_windshield', (1.70, 0.12, 0.52), (0, 2.19, 1.42), dark, GLASS)
    cube(coll, 'van_sideglass', (1.88, 1.05, 0.36), (0, 1.30, 1.46), dark, GLASS)
    wheels(coll, 'van', 0.36, 1.45, dark)
    for x in (-0.58, 0.58):
        cube(coll, f'van_head{x}', (0.30, 0.06, 0.18), (x, 2.20, 0.72), dark, LIGHT)
        cube(coll, f'van_tail{x}', (0.28, 0.06, 0.18), (x, -2.20, 0.92), dark, RED)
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


def export(coll, target: Path):
    objects = [obj for obj in coll.objects if obj.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    target.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(target), export_format='GLB', use_selection=True,
        export_apply=True, export_yup=True,
    )
    return triangles_of(objects)


def main():
    args = parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    build_sedan()
    build_taxi()
    build_van()
    summary = {}
    for kind in ('sedan', 'taxi', 'van'):
        coll = bpy.data.collections.get(f'VEH_parked_{kind}')
        triangles = export(coll, args.out / f'parked-{kind}.glb')
        summary[kind] = triangles
        print(json.dumps({'kind': kind, 'file': f'parked-{kind}.glb', 'triangles': triangles}), flush=True)
    print('SUMMARY ' + json.dumps(summary), flush=True)


main()