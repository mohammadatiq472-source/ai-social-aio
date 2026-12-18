"""用 Blender 生成三辆可驾驶车辆的 GLB（电单车 / 蓝白出租车 / 厢式车）。

坐标约定（**与之前 kit 的坑相反，这里是标准做法**）：
- Blender 原生：X 左右、**+Y 车头方向**、Z 向上。
- glTF 导出器按 Z-up → Y-up 转换：glTF y = Blender z（高度）、glTF z = -Blender y（车头 → -Z）。
  正好符合 three/车辆运行时的"正面 -Z"约定，不需要再做换轴/翻转。
- 原点在**车底中心**（z=0 是轮胎底）；运行时把 mesh 放到刚体中心下方 halfHeight。

用法：
    blender -b -P world/tools/blender/build_vehicles.py -- --out world/assets/vehicles
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path

import bpy  # type: ignore


def parse_args():
    argv = sys.argv
    argv = argv[argv.index('--') + 1:] if '--' in argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, required=True)
    return parser.parse_args(argv)


def ensure_material():
    mat = bpy.data.materials.get('VEH_MAT')
    if mat:
        return mat
    mat = bpy.data.materials.new('VEH_MAT')
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    bsdf = nodes.get('Principled BSDF')
    attr = nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    mat.node_tree.links.new(attr.outputs['Color'], bsdf.inputs['Base Color'])
    bsdf.inputs['Metallic'].default_value = 0.25
    bsdf.inputs['Roughness'].default_value = 0.42
    return mat


def paint(obj, color):
    mesh = obj.data
    if not mesh.color_attributes:
        mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    attribute = mesh.color_attributes['Col']
    for index in range(len(mesh.vertices)):
        attribute.data[index].color = (*color, 1.0)
    mesh.materials.clear()
    mesh.materials.append(ensure_material())
    obj.name = obj.name  # keep


def cube(coll, name, size, loc, color, bevel=0.0):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    obj = bpy.context.active_object
    obj.name = name
    # primitive_cube_add(size=1) 的边长就是 1m；scale 直接给全尺寸，half 由 Blender 自己处理。
    obj.scale = (size[0], size[1], size[2])
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if bevel > 0:
        modifier = obj.modifiers.new('bevel', 'BEVEL')
        modifier.width = bevel
        modifier.segments = 2
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=modifier.name)
    paint(obj, color)
    for old in list(obj.users_collection):
        old.objects.unlink(obj)
    coll.objects.link(obj)
    return obj


def cylinder(coll, name, radius, depth, loc, color, axis='X', segments=16):
    rotation = (0, 0, 0)
    if axis == 'X':
        rotation = (0, math.pi / 2, 0)
    elif axis == 'Y':
        rotation = (math.pi / 2, 0, 0)
    bpy.ops.mesh.primitive_cylinder_add(vertices=segments, radius=radius, depth=depth,
                                        location=loc, rotation=rotation)
    obj = bpy.context.active_object
    obj.name = name
    paint(obj, color)
    for old in list(obj.users_collection):
        old.objects.unlink(obj)
    coll.objects.link(obj)
    return obj


def wheel(coll, name, x, y, z, radius, width, tire_color, hub_color, spokes=5):
    cylinder(coll, f'{name}_tire', radius, width, (x, y, z), tire_color, 'X', 20)
    cylinder(coll, f'{name}_hub', radius * 0.42, width * 1.15, (x, y, z), hub_color, 'X', 12)
    for index in range(spokes):
        angle = index * math.pi * 2 / spokes
        loc = (x, y + math.cos(angle) * radius * 0.25, z + math.sin(angle) * radius * 0.25)
        cube(coll, f'{name}_spoke{index}', (width * 1.1, radius * 0.55, 0.03), loc, hub_color)


def collection(name):
    coll = bpy.data.collections.get(name)
    if coll:
        return coll
    coll = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(coll)
    return coll


BLUE = (0.16, 0.34, 0.58)
WHITE = (0.86, 0.88, 0.90)
GLASS = (0.06, 0.10, 0.13)
DARK = (0.07, 0.08, 0.09)
TEAL = (0.13, 0.52, 0.47)
GOLD = (0.85, 0.66, 0.28)
RED = (0.75, 0.09, 0.07)
LIGHT = (1.0, 0.95, 0.78)


def build_ebike():
    coll = collection('VEH_ebike')
    wheel(coll, 'ebike_front', 0, 0.72, 0.3, 0.3, 0.09, DARK, TEAL)
    wheel(coll, 'ebike_rear', 0, -0.72, 0.3, 0.3, 0.09, DARK, TEAL)
    cube(coll, 'ebike_deck', (0.26, 0.62, 0.12), (0, 0.05, 0.42), TEAL)
    cube(coll, 'ebike_battery', (0.28, 0.4, 0.3), (0, -0.05, 0.62), DARK)
    cube(coll, 'ebike_seat', (0.24, 0.44, 0.09), (0, -0.35, 0.86), DARK, 0.03)
    cube(coll, 'ebike_seatpost', (0.07, 0.07, 0.32), (0, -0.35, 0.7), DARK)
    cube(coll, 'ebike_stem', (0.07, 0.08, 0.46), (0, 0.62, 0.78), DARK)
    cube(coll, 'ebike_handlebar', (0.48, 0.05, 0.05), (0, 0.62, 0.98), DARK)
    cube(coll, 'ebike_head', (0.32, 0.24, 0.24), (0, 0.6, 0.72), WHITE, 0.05)
    cube(coll, 'ebike_lamp', (0.14, 0.06, 0.1), (0, 0.73, 0.68), LIGHT)
    cube(coll, 'ebike_fender', (0.12, 0.34, 0.04), (0, 0.72, 0.62), WHITE)
    cube(coll, 'ebike_rack', (0.22, 0.3, 0.04), (0, -0.62, 0.62), DARK)


def build_taxi():
    coll = collection('VEH_taxi')
    for x in (-0.82, 0.82):
        for y in (-1.45, 1.45):
            wheel(coll, f'taxi_w{x}{y}', x, y, 0.34, 0.34, 0.12, DARK, WHITE)
    cube(coll, 'taxi_lower', (1.8, 4.5, 0.62), (0, 0, 0.66), BLUE, 0.12)
    cube(coll, 'taxi_cabin', (1.7, 2.9, 0.52), (0, -0.1, 1.15), WHITE, 0.1)
    cube(coll, 'taxi_glass', (1.62, 2.4, 0.46), (0, -0.1, 1.2), GLASS, 0.08)
    cube(coll, 'taxi_roof', (1.5, 1.7, 0.12), (0, -0.2, 1.44), WHITE, 0.04)
    cube(coll, 'taxi_sign', (0.66, 0.3, 0.2), (0, -0.2, 1.6), GOLD, 0.03)
    cube(coll, 'taxi_hood', (1.8, 0.9, 0.34), (0, 1.9, 0.88), BLUE, 0.08)
    for x in (-0.62, 0.62):
        cube(coll, f'taxi_head{x}', (0.32, 0.1, 0.16), (x, 2.3, 0.86), LIGHT, 0.03)
        cube(coll, f'taxi_tail{x}', (0.3, 0.08, 0.14), (x, -2.3, 0.86), RED, 0.02)
    for x in (-0.94, 0.94):
        cube(coll, f'taxi_mirror{x}', (0.16, 0.1, 0.1), (x, 1.15, 1.24), DARK)
    cube(coll, 'taxi_plate', (0.5, 0.02, 0.14), (0, -2.32, 0.58), WHITE)


def build_van():
    coll = collection('VEH_van')
    for x in (-0.84, 0.84):
        for y in (-1.45, 1.45):
            wheel(coll, f'van_w{x}{y}', x, y, 0.36, 0.36, 0.13, DARK, WHITE)
    cube(coll, 'van_body', (1.84, 4.35, 1.52), (0, 0, 1.1), WHITE, 0.1)
    cube(coll, 'van_glass', (1.68, 0.9, 0.52), (0, 2.0, 1.42), GLASS, 0.06)
    cube(coll, 'van_sidewindow', (1.86, 1.1, 0.4), (0, 1.25, 1.45), GLASS, 0.05)
    for x in (-0.6, 0.6):
        cube(coll, f'van_head{x}', (0.3, 0.1, 0.18), (x, 2.2, 0.7), LIGHT, 0.03)
        cube(coll, f'van_tail{x}', (0.28, 0.08, 0.2), (x, -2.2, 0.9), RED, 0.02)
    cube(coll, 'van_bumper', (1.9, 0.16, 0.26), (0, 2.15, 0.36), DARK)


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
    return triangles_of(objects), bounds_of(objects)


def main():
    args = parse_args()
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    build_ebike()
    build_taxi()
    build_van()
    registry = {'version': 1, 'generatedBy': 'build_vehicles.py', 'models': {}}
    for kind in ('ebike', 'taxi', 'van'):
        coll = bpy.data.collections.get(f'VEH_{kind}')
        if not coll:
            continue
        triangles, bounds = export(coll, out / f'{kind}.glb')
        registry['models'][kind] = {
            'file': f'{kind}.glb', 'triangles': triangles, 'bounds': bounds,
        }
        print(json.dumps({'kind': kind, 'triangles': triangles, 'bounds': bounds}), flush=True)
    (out / 'registry.json').write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'registry → {out / "registry.json"}', flush=True)


main()