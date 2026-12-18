"""渲染 kit 预览图（512x512，背景 220/225/231），补 lm_chunsun / qilou 缺的两张。

用法：blender.exe -b --python render_preview.py -- <glb> <out.png>
"""
import math
import sys

import bpy
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:]
glb, out = argv[0], argv[1]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=glb)
scene = bpy.context.scene

meshes = [o for o in scene.objects if o.type == 'MESH']
mn = Vector((1e18, 1e18, 1e18))
mx = Vector((-1e18, -1e18, -1e18))
for o in meshes:
    for corner in o.bound_box:
        w = o.matrix_world @ Vector(corner)
        mn = Vector((min(mn[i], w[i]) for i in range(3)))
        mx = Vector((max(mx[i], w[i]) for i in range(3)))
center = (mn + mx) / 2
size = mx - mn
radius = max(size.x, size.y, size.z) / 2 or 1.0

cam_data = bpy.data.cameras.new('preview-cam')
cam_data.lens = 55
cam = bpy.data.objects.new('preview-cam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
dist = radius * 3.4
cam.location = center + Vector((dist * 0.85, -dist * 0.95, dist * 0.6))
cam.rotation_euler = (center - cam.location).to_track_quat('-Z', 'Y').to_euler()

sun = bpy.data.lights.new('sun', 'SUN')
sun.energy = 3.2
sun.angle = math.radians(8)
sun_obj = bpy.data.objects.new('sun', sun)
sun_obj.rotation_euler = (math.radians(55), 0, math.radians(35))
scene.collection.objects.link(sun_obj)

fill = bpy.data.lights.new('fill', 'AREA')
fill.energy = 1200
fill.size = radius * 4
fill_obj = bpy.data.objects.new('fill', fill)
fill_obj.location = center + Vector((-dist, dist * 0.4, dist * 0.5))
fill_obj.rotation_euler = (center - fill_obj.location).to_track_quat('-Z', 'Y').to_euler()
scene.collection.objects.link(fill_obj)

world = bpy.data.worlds.new('preview-world')
world.use_nodes = True
bg = world.node_tree.nodes['Background']
# 220/225/231 sRGB -> 线性
bg.inputs[0].default_value = (0.71, 0.74, 0.79, 1.0)
bg.inputs[1].default_value = 0.8
scene.world = world

scene.render.resolution_x = 512
scene.render.resolution_y = 512
scene.render.resolution_percentage = 100
scene.render.film_transparent = False
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = out
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'

try:
    scene.render.engine = 'BLENDER_EEVEE_NEXT'
except TypeError:
    scene.render.engine = 'BLENDER_EEVEE'
if scene.render.engine.startswith('CYCLES'):
    scene.cycles.samples = 32
else:
    scene.eevee.taa_render_samples = 32

bpy.ops.render.render(write_still=True)
print('wrote', out)