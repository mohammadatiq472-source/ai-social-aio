"""Reopen the delivered Blender assets and check portable textures and ground pivots."""
import json
import sys
from pathlib import Path

import bpy
from mathutils import Vector


output = Path(sys.argv[sys.argv.index("--") + 1])
for item in json.loads((output / "catalog.json").read_text(encoding="utf-8")):
    bpy.ops.wm.open_mainfile(filepath=str(output / item["blend"]), load_ui=False)
    objects = list(bpy.context.scene.objects)
    meshes = [obj for obj in objects if obj.type == "MESH"]
    assert len(meshes) == item["meshes"], item["id"]
    roots = [obj for obj in objects if obj.parent is None]
    assert len(roots) == 1 and roots[0].name == item["id"], item["id"]
    assert roots[0].location.length < 0.00001, item["id"]
    points = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
    assert abs(min(point.z for point in points)) < 0.0001, item["id"]
    for i in range(2):
        assert abs(min(p[i] for p in points) + max(p[i] for p in points)) < 0.0001, item["id"]
    textures = [image for image in bpy.data.images if image.source == "FILE" and image.users]
    assert textures and all(image.packed_file and min(image.size) for image in textures), item["id"]
    print(f"PASS Blender reopen {item['id']}: origin, floor, {len(textures)} embedded maps", flush=True)
