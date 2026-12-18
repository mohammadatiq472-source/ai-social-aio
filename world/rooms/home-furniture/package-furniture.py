"""Package original furniture as individually placeable .blend and .glb assets."""
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector


spec_arg, output_arg, asset_id = sys.argv[sys.argv.index("--") + 1:]
spec_path, output = Path(spec_arg), Path(output_arg)
record = next(item for item in json.loads(spec_path.read_text(encoding="utf-8")) if item["id"] == asset_id)


def bounds(meshes):
    points = [obj.matrix_world @ Vector(corner) for obj in meshes for corner in obj.bound_box]
    return (
        Vector(tuple(min(p[i] for p in points) for i in range(3))),
        Vector(tuple(max(p[i] for p in points) for i in range(3))),
    )


def import_source(record):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    path = Path(record["input"])
    scene = bpy.context.scene
    if record["kind"] == "blend":
        with bpy.data.libraries.load(str(path), link=False) as (source, target):
            target.objects = source.objects
        objects = [obj for obj in target.objects if obj.type in {"MESH", "EMPTY"}]
        for obj in objects:
            scene.collection.objects.link(obj)
        for obj in objects:
            if obj.parent and obj.parent not in objects:
                matrix = obj.matrix_world.copy()
                obj.parent = None
                obj.matrix_world = matrix
        bpy.data.orphans_purge(do_recursive=True)
        for image in bpy.data.images:
            if image.source == "FILE" and not image.packed_file:
                image.filepath = bpy.path.abspath(image.filepath, start=str(path.parent))
    else:
        bpy.ops.import_scene.gltf(filepath=str(path))
        objects = list(scene.objects)
    meshes = [obj for obj in objects if obj.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh in {path.name}")
    bpy.context.view_layer.update()
    low, high = bounds(meshes)
    if any(not math.isfinite(n) for n in (*low, *high)) or min(high - low) <= 0:
        raise RuntimeError(f"Invalid dimensions in {path.name}")
    source_root = bpy.data.objects.get(record["id"])
    if source_root:
        source_root.name = record["id"] + " geometry"
    root = bpy.data.objects.new(record["id"], None)
    scene.collection.objects.link(root)
    offset = Vector((-(low.x + high.x) / 2, -(low.y + high.y) / 2, -low.z))
    for obj in objects:
        if obj.parent is None:
            obj.parent = root
            obj.location += offset
    root["source"] = record["page"]
    root["license"] = record["license"]
    scene.unit_settings.system = "METRIC"
    bpy.context.view_layer.update()
    missing = [img.name for img in bpy.data.images if img.source == "FILE" and not img.packed_file and
               not Path(img.filepath).is_file()]
    if missing:
        raise RuntimeError(f"Missing textures in {path.name}: {missing}")
    bpy.ops.file.pack_all()
    return meshes, high - low


def aim(obj, at):
    obj.rotation_euler = (Vector(at) - obj.location).to_track_quat("-Z", "Y").to_euler()


def area(name, position, color, power, size, at):
    light = bpy.data.lights.new(name, "AREA")
    light.energy = power
    light.color = color
    light.shape = "DISK"
    light.size = size
    obj = bpy.data.objects.new(name, light)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = position
    aim(obj, at)


def preview(record, meshes, dims, path):
    scene = bpy.context.scene
    scale = max(dims)
    center = Vector((0, 0, dims.z * 0.48))
    # Tall props benefit from a lower angle than soft furnishings.
    elevation = 0.60 if dims.z > max(dims.x, dims.y) else 0.92
    direction = Vector((1.22, -1.64, elevation)).normalized()
    if record["id"] in {"single-bed", "double-bed", "rumpled-single-bed", "floor-lamp"}:
        direction.x *= -1
    camera = bpy.data.objects.new("Catalogue camera", bpy.data.cameras.new("Catalogue camera"))
    scene.collection.objects.link(camera)
    camera.location = center + direction * (scale * 3.6)
    aim(camera, center)
    camera.data.type = "ORTHO"
    bpy.context.view_layer.update()
    inverse = camera.matrix_world.inverted()
    projected = [inverse @ mesh.matrix_world @ vertex.co for mesh in meshes for vertex in mesh.data.vertices]
    min_x, max_x = min(v.x for v in projected), max(v.x for v in projected)
    min_y, max_y = min(v.y for v in projected), max(v.y for v in projected)
    center_offset = Vector(((min_x + max_x) / 2, (min_y + max_y) / 2, 0))
    camera.location += camera.matrix_world.to_3x3() @ center_offset
    camera.data.ortho_scale = max(max_x - min_x, (max_y - min_y) * 640 / 480) * 1.18
    camera.data.clip_start = max(0.001, scale * 0.01)
    scene.camera = camera
    bpy.ops.mesh.primitive_plane_add(size=scale * 180, location=(0, 0, -scale * 0.002))
    ground = bpy.data.materials.new("Studio limestone")
    ground.diffuse_color = (0.24, 0.213, 0.182, 1)
    ground.use_nodes = True
    shader = ground.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (0.25, 0.225, 0.191, 1)
    shader.inputs["Roughness"].default_value = 0.92
    bpy.context.object.data.materials.append(ground)
    area("Warm softbox", (-2.2 * scale, -1.8 * scale, 3.0 * scale), (1.0, 0.88, 0.75),
         460 * scale ** 2, 2.5 * scale, center)
    area("Cool fill", (2.1 * scale, -0.8 * scale, 2 * scale), (0.78, 0.89, 1.0),
         170 * scale ** 2, 2.35 * scale, center)
    area("Edge light", (0.9 * scale, 2 * scale, 2.2 * scale), (1.0, 0.91, 0.80),
         230 * scale ** 2, 1.5 * scale, center)
    scene.world = bpy.data.worlds.new("Catalogue world")
    scene.world.color = (0.22, 0.22, 0.22)
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 12
    scene.cycles.use_denoising = True
    scene.render.resolution_x = 640
    scene.render.resolution_y = 480
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "JPEG"
    scene.render.image_settings.quality = 92
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)


folder = output / "assets" / asset_id
folder.mkdir(parents=True, exist_ok=True)
meshes, dims = import_source(record)
for mesh in meshes:
    mesh.data.calc_loop_triangles()
triangles = sum(len(mesh.data.loop_triangles) for mesh in meshes)
materials = {slot.material.name for mesh in meshes for slot in mesh.material_slots if slot.material}
bpy.context.preferences.filepaths.save_version = 0
blend_file = folder / f"{asset_id}.blend"
glb_file = folder / f"{asset_id}.glb"
image_file = folder / "preview.jpg"
bpy.ops.wm.save_as_mainfile(filepath=str(blend_file), compress=True)
bpy.ops.export_scene.gltf(filepath=str(glb_file), export_format="GLB", export_materials="EXPORT",
                         export_cameras=False, export_lights=False, export_image_format="AUTO")
preview(record, meshes, dims, image_file)
item = {key: record[key] for key in ("id", "name", "category", "author", "provider", "page", "license", "kind")}
item.update(
    triangles=triangles, meshes=len(meshes), materials=len(materials),
    dimensions_m={"x": round(dims.x, 4), "y": round(dims.z, 4), "z": round(dims.y, 4)},
    blend=blend_file.relative_to(output).as_posix(), glb=glb_file.relative_to(output).as_posix(),
    preview=image_file.relative_to(output).as_posix(),
    sources=[{**file, "file": Path(file["file"]).relative_to(output).as_posix()} for file in record["files"]],
)
(folder / "asset.json").write_text(json.dumps(item, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"PACKED {asset_id} triangles={triangles} materials={len(materials)}", flush=True)
