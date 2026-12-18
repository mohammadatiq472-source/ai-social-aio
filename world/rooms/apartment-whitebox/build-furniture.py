"""Assemble the apartment furnishing pass in Blender from the shared floor plan."""

import json
import math
import sys
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector


args = sys.argv[sys.argv.index("--") + 1:]
spec_path, asset_path, output_path = map(Path, args)
spec = json.loads(spec_path.read_text(encoding="utf-8"))
walnut_theme = spec.get("theme") == "walnut"
artifact_name = spec.get("artifactName", "apartment-furnished")
provenance = json.loads((asset_path / "provenance.json").read_text(encoding="utf-8"))
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(spec_path.with_name("shell.glb")))
scene = bpy.context.scene
architecture = bpy.data.objects["Apartment_whitebox"]
architecture.name = "Apartment_walnut" if walnut_theme else "Apartment_furnished"


def material(name, color, rough=0.6, metal=0.0, glow=0.0):
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Roughness"].default_value = rough
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Emission Color"].default_value = (*color, 1)
    shader.inputs["Emission Strength"].default_value = glow
    mat.diffuse_color = (*color, 1)
    return mat


def texture(mat, category, colors):
    """Make small deterministic, tileable PBR base-color images for the GLB."""
    side = 512
    z, x = np.mgrid[:side, :side].astype(np.float32) / side
    grain = np.sin(x * math.tau * 37 + 1.2 * np.sin(z * math.tau * 3))
    noise = np.random.default_rng(216).normal(0, 0.009, (side, side))
    if category == "oak":
        row = np.floor(x * 8).astype(int)
        course = (x * 8) % 1
        plank = (z + (row % 4) / 4) % 1
        seams = (course < 0.024) | (plank < 0.007)
        luminance = 1 + 0.031 * grain + 0.055 * np.cos(row * 1.5) + noise - 0.14 * seams
    elif category == "walnut":
        luminance = 1 + 0.034 * grain + 0.019 * np.sin(x * math.tau * 19 + z * 0.7) + noise
    elif category == "stone":
        seams = (x % 0.5 < 0.006) | (z % 0.5 < 0.006)
        vein = np.sin(12 * (z + x) + 0.73 * np.sin(x * math.tau * 4))
        luminance = 1 + 0.021 * grain + 0.055 * vein + noise - 0.11 * seams
    else:
        weave = np.sin(x * math.tau * 122) * np.sin(z * math.tau * 125)
        luminance = 1 + 0.067 * weave + 1.5 * noise
    rgba = np.ones((side, side, 4), dtype=np.float32)
    rgba[:, :, :3] = np.clip(luminance[:, :, None] * colors, 0, 1)
    image = bpy.data.images.new(category + "_" + mat.name, side, side, alpha=False)
    image.pixels.foreach_set(rgba.reshape(-1))
    image.pack()
    node = mat.node_tree.nodes.new("ShaderNodeTexImage")
    node.image = image
    mat.node_tree.links.new(node.outputs["Color"], mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"])


material("shell", (0.77, 0.69, 0.57), 0.87)
material("trim", (0.062, 0.074, 0.083), 0.43, 0.55)
material("graphite", (0.14, 0.16, 0.17), 0.72)
oak = material("oak", (0.46, 0.30, 0.19), 0.55)
stone = material("stone", (0.55, 0.51, 0.43), 0.5)
tile = material("tile", (0.59, 0.56, 0.51), 0.41)
rubber = material("soft", (0.081, 0.095, 0.105), 0.93)
walnut = material("Walnut", (0.28, 0.144, 0.076), 0.44)
ivory = material("Oatmeal fabric", (0.74, 0.625, 0.475), 0.95)
sage = material("Sage textile", (0.28, 0.38, 0.32), 0.92)
blue = material("Fog blue textile", (0.245, 0.31, 0.43), 0.96)
canvas = material("Warm white linen", (0.84, 0.8, 0.70), 0.94)
brass = material("Brushed champagne brass", (0.59, 0.35, 0.15), 0.28, 0.76)
black = material("Graphite powder coat", (0.044, 0.051, 0.056), 0.56, 0.28)
chrome = material("Brushed stainless", (0.49, 0.49, 0.47), 0.26, 0.78)
white = material("Porcelain", (0.89, 0.875, 0.81), 0.22)
quartz = material("Cream quartz", (0.77, 0.73, 0.65), 0.37)
dark_glass = material("Black display glass", (0.036, 0.055, 0.072), 0.3, 0.18)
glass = bpy.data.materials["glass"]
glass.node_tree.nodes.get("Principled BSDF").inputs["Alpha"].default_value = 0.16
bulb = material("Warm frosted diffuser", (1.0, 0.66, 0.33), 0.34, glow=1.6)
mirror = material("Smoked mirror", (0.42, 0.54, 0.58), 0.26, 0.61)
brick = material("Clay accents", (0.45, 0.19, 0.12), 0.88)
book_colors = [sage, blue, brick, walnut, canvas]

for mat, style, brightness in [
    (oak, "oak", (0.68, 0.536, 0.371)),
    (walnut, "walnut", (0.46, 0.314, 0.203)),
    (stone, "stone", (0.73, 0.693, 0.623)),
    (tile, "stone", (0.78, 0.758, 0.724)),
    (ivory, "textile", (0.81, 0.721, 0.594)),
    (rubber, "textile", (0.27, 0.30, 0.32)),
]:
    texture(mat, style, np.array(brightness, dtype=np.float32))

bpy.context.view_layer.update()
for mesh in bpy.data.objects["Floor_and_zones"].children:
    if mesh.type != "MESH":
        continue
    uv = mesh.data.uv_layers.active or mesh.data.uv_layers.new()
    for loop in mesh.data.loops:
        pos = mesh.matrix_world @ mesh.data.vertices[loop.vertex_index].co
        uv.data[loop.index].uv = (pos.x / 2.08, pos.y / 2.44)
if walnut_theme:
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from walnut_materials import apply_walnut_palette, scanned_surface, tactile_material
    from dining_textiles import curtain, wool_rug
    import walnut_furniture as furniture_detail

    ceiling_mat = material("Warm matte ceiling", (0.867, 0.810, 0.73), 0.93)
    apply_walnut_palette(asset_path, (bpy.data.materials["shell"], oak, walnut, stone, tile, quartz, ceiling_mat))
    linen_scan = asset_path / "rough_linen"
    ivory.name = "Undyed linen upholstery"
    scanned_surface(ivory, linen_scan, (0.79, 0.738, 0.65), 0.12, 0.49, 0.86)
    tactile_material(brass, "Satin brushed champagne brass", "brass", (0.54, 0.347, 0.161), 0.56, 0.87, 0.42)
    linen_drape = material("Heavy flax curtain", (0.42, 0.34, 0.259), 0.85)
    scanned_surface(linen_drape, linen_scan, (0.58, 0.505, 0.412), 0.12, 0.56, 0.88)
    linen_drape.use_backface_culling = False
    blackout = material("Opaque warm curtain lining", (0.56, 0.49, 0.41), 0.94)
    primary_earth = material("Primary warm mushroom linen", (0.49, 0.37, 0.28), 0.91)
    scanned_surface(primary_earth, linen_scan, (0.52, 0.41, 0.32), 0.12, 0.48)
    scanned_surface(sage, linen_scan, (0.39, 0.46, 0.36), 0.12, 0.48)
    scanned_surface(blue, linen_scan, (0.35, 0.409, 0.44), 0.12, 0.48)
    sheer_mat = material("Translucent linen voile", (0.93, 0.88, 0.79), 0.86, glow=0.41)
    scanned_surface(sheer_mat, linen_scan, (0.90, 0.854, 0.77), 0.065, 0.23)
    sheer_mat.surface_render_method = "BLENDED"
    sheer_mat.use_backface_culling = False
    sheer_mat.node_tree.nodes.get("Principled BSDF").inputs["Alpha"].default_value = 0.88
    wool = material("Oat short-pile wool", (0.57, 0.49, 0.396), 0.96)
    scanned_surface(wool, asset_path / "poly_wool_herringbone", (0.62, 0.54, 0.453), 0.19, 0.68, 0.91)
    wool_binding = material("Wool rug sewn binding", (0.44, 0.365, 0.293), 0.96)
    seam = material("Warm linen topstitch", (0.63, 0.556, 0.452), 0.9)
    plate = material("Matte ivory stoneware", (0.84, 0.813, 0.735), 0.69)
    tactile_material(plate, "Matte ivory stoneware", "ceramic", (0.85, 0.822, 0.753), 0.72)
    terracotta = material("Unglazed terracotta", (0.35, 0.167, 0.093), 0.92)
    tactile_material(terracotta, "Unglazed terracotta", "ceramic", (0.41, 0.21, 0.127), 0.90)
    detail_materials = dict(wood=walnut, black=black, stone=quartz, brass=brass,
                            fabric=ivory, chrome=chrome, brick=terracotta, bulb=bulb, plate=plate, seam=seam)


def add_empty(name, parent, x=0, z=0, height=0, angle=0):
    item = bpy.data.objects.new(name, None)
    scene.collection.objects.link(item)
    item.parent = parent
    item.location = (x, -z, height)
    item.rotation_euler.z = angle
    return item


furnishing_root = add_empty("Furniture_assets", architecture)
detail_root = add_empty("Interior_details", architecture)
lighting_root = add_empty("Light_fixtures", architecture)


class Asset:
    def __init__(self, name, x=0, z=0, parent=furnishing_root, angle=0):
        self.root = add_empty(name, parent, x, z, angle=angle)
        self.counter = 0

    def mesh(self, bm, name, position, mat, rotation=0, smooth=False):
        self.counter += 1
        mesh = bpy.data.meshes.new(f"{self.root.name}_{self.counter:03d}_{name}")
        bm.to_mesh(mesh)
        bm.free()
        uv = mesh.uv_layers.new()
        for poly in mesh.polygons:
            poly.use_smooth = smooth
            normal = tuple(abs(n) for n in poly.normal)
            axis = normal.index(max(normal))
            first, second = ((1, 2), (0, 2), (0, 1))[axis]
            for index in poly.loop_indices:
                v = mesh.vertices[mesh.loops[index].vertex_index].co
                uv.data[index].uv = (v[first] * 1.5, v[second] * 1.5)
        mesh.materials.append(mat)
        obj = bpy.data.objects.new(mesh.name, mesh)
        scene.collection.objects.link(obj)
        obj.parent = self.root
        x, z, y = position
        obj.location = (x, -z, y)
        obj.rotation_euler.z = rotation
        return obj

    def box(self, x, z, y, w, d, h, mat, bevel=0.012, name="panel", rotation=0):
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1, matrix=Matrix.Diagonal((w, d, h, 1)))
        if bevel:
            bm.normal_update()
            bmesh.ops.bevel(bm, geom=list(bm.edges), offset=min(bevel, min(w, d, h) * 0.42),
                            segments=3, profile=0.5, affect="EDGES", clamp_overlap=True)
        return self.mesh(bm, name, (x, z, y), mat, rotation=rotation)

    def cylinder(self, x, z, y, outer, inner, height, mat, name="cylinder", tilt=0):
        bm = bmesh.new()
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=20, radius1=outer,
                              radius2=inner, depth=height)
        obj = self.mesh(bm, name, (x, z, y), mat, smooth=True)
        obj.rotation_euler.x = tilt
        return obj

    def cushion(self, x, z, y, w, d, h, mat, rotation=0):
        return self.box(x, z, y, w, d, h, mat, 0.11, "upholstery", rotation)

    def hollow(self, x, z, radii, mat, name, rings=48):
        """Revolve an elliptical wall cross-section, including the inner bowl."""
        bm = bmesh.new()
        layers = []
        for rx, rz, y in radii:
            layers.append([
                bm.verts.new((math.cos(i * math.tau / rings) * rx,
                              math.sin(i * math.tau / rings) * rz, y))
                for i in range(rings)
            ])
        bm.faces.new(layers[0][::-1])
        for lower, upper in zip(layers, layers[1:]):
            for i in range(rings):
                j = (i + 1) % rings
                bm.faces.new((lower[i], lower[j], upper[j], upper[i]))
        bm.faces.new(layers[-1])
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        return self.mesh(bm, name, (x, z, 0), mat, smooth=True)

    def feet(self, w, d, height, mat=black):
        for x in [-w * 0.4, w * 0.4]:
            for z in [-d * 0.39, d * 0.39]:
                self.cylinder(x, z, height / 2, 0.021, 0.033, height, mat, "leg")

    def join(self):
        parts = [obj for obj in self.root.children if obj.type == "MESH"]
        if len(parts) < 2:
            return
        bpy.ops.object.select_all(action="DESELECT")
        for part in parts:
            part.select_set(True)
        bpy.context.view_layer.objects.active = parts[0]
        bpy.ops.object.join()
        parts[0].name = self.root.name + "_mesh"


def imported(item, source_id, rotate=0):
    name, x, z, w, d, height, _ = item
    source = next(p for p in provenance if p["id"] == source_id)
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(asset_path / source_id / source["gltf"]))
    new = [obj for obj in bpy.data.objects if obj not in before]
    objects = [obj for obj in new if obj.type == "MESH"]
    assert objects, source_id
    turn = Matrix.Rotation(rotate, 4, "Z")
    bpy.context.view_layer.update()
    coords = [turn @ obj.matrix_world @ Vector(corner) for obj in objects for corner in obj.bound_box]
    low = Vector([min(p[i] for p in coords) for i in range(3)])
    high = Vector([max(p[i] for p in coords) for i in range(3)])
    center = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))
    fit = Matrix.Diagonal((*[target / size for target, size in zip((w, d, height), high - low)], 1))
    asset = Asset(name, x, z)
    asset.root["asset_source"] = source["page"]
    asset.root["asset_license"] = source["license"]
    for obj in objects:
        matrix = fit @ Matrix.Translation(-center) @ turn @ obj.matrix_world
        obj.data = obj.data.copy()
        obj.data.transform(matrix, shape_keys=True)
        obj.parent = asset.root
        obj.matrix_parent_inverse = Matrix.Identity(4)
        obj.matrix_basis = Matrix.Identity(4)
    for obj in new:
        if obj.type != "MESH":
            bpy.data.objects.remove(obj, do_unlink=True)
    asset.join()


def cabinet(a, w, d, h, exterior=walnut, facing=0, fronts=3):
    long_axis = d > w
    a.box(0, 0, h * 0.51, w - 0.035, d - 0.035, h * 0.91, exterior, name="casework")
    a.box(0, 0, h - 0.024, w, d, 0.048, quartz if h < 1 else exterior, name="counter")
    a.box(0, 0, 0.05, w - 0.09, d - 0.09, 0.1, black, name="toe_kick")
    sign = 1 if facing >= 0 else -1
    span = d if long_axis else w
    for i in range(fronts):
        pos = (i + 0.5) * span / fronts - span / 2
        if long_axis:
            a.box(sign * (w / 2 - 0.009), pos, h * 0.51, 0.018, span / fronts - 0.021, h - 0.14, exterior)
            a.box(sign * (w / 2 + 0.006), pos, h * 0.77, 0.012, 0.115, 0.012, brass, name="handle")
        else:
            a.box(pos, sign * (d / 2 - 0.009), h * 0.51, span / fronts - 0.021, 0.018, h - 0.14, exterior)
            a.box(pos, sign * (d / 2 + 0.006), h * 0.77, 0.115, 0.012, 0.012, brass, name="handle")


def lamp(a, x, z, base, scale=1):
    a.cylinder(x, z, base + 0.019, 0.087 * scale, 0.087 * scale, 0.038, brass, "lamp_foot")
    a.cylinder(x, z, base + 0.16 * scale, 0.012, 0.012, 0.3 * scale, brass, "lamp_stem")
    a.cylinder(x, z, base + 0.38 * scale, 0.129 * scale, 0.105 * scale, 0.16 * scale, bulb, "lamp_shade")


def books(a, x, z, y, count, axis=0):
    for i in range(count):
        height = 0.17 + (i * 13 % 8) / 100
        p = (i - count * 0.5) * 0.054
        a.box(x + (p if axis == 0 else 0), z + (p if axis else 0), y + height / 2,
              0.043 if axis == 0 else 0.135, 0.135 if axis == 0 else 0.043,
              height, book_colors[i % len(book_colors)], 0.003, "book")


def taps(a, positions, y):
    for x, z in positions:
        a.cylinder(x, z, y + 0.09, 0.018, 0.016, 0.18, chrome, "faucet_stem")
        a.box(x, z - 0.038, y + 0.17, 0.031, 0.091, 0.026, chrome, name="faucet_spout")


for item in spec["furniture"]:
    name, x, z, w, d, h, kind = item
    if kind == "plant":
        imported(item, "potted_plant_04")
        continue
    if name == "living-coffee-table":
        imported(item, "modern_coffee_table_01", math.pi / 2)
        continue
    if name == "living-armchair":
        imported(item, "modern_arm_chair_01", -math.pi / 6)
        continue
    angle = -math.pi / 2 if name.startswith("study-chair") else math.pi if name in ("dining-chair-1", "dining-chair-2") else 0
    a = Asset(name, x, z, angle=angle)
    a.root["asset_source"] = "Original Blender modelling"
    if walnut_theme:
        if name == "dining-table":
            furniture_detail.dining_table(a, w, d, h, detail_materials)
        elif name.startswith("dining-chair-"):
            furniture_detail.dining_chair(a, w, d, h, detail_materials)
        elif kind == "stool":
            furniture_detail.counter_stool(a, w, h, detail_materials)
        elif name.startswith("study-chair-"):
            furniture_detail.task_chair(a, h, detail_materials)
        elif kind == "desk-drawers":
            furniture_detail.drawer_unit(a, w, d, h, detail_materials)
        elif kind == "fridge":
            satin_steel = material("Fridge satin graphite steel", (0.24, 0.25, 0.25), 0.46, 0.59)
            furniture_detail.fridge(a, w, d, h, white, satin_steel, black, chrome)
        elif kind == "display-dock":
            furniture_detail.display_dock(a, w, d, h, detail_materials)
            a.root["design_revision"] = "walnut-detail"
            continue
        if a.counter:
            a.root["design_revision"] = "walnut-detail"
            a.join()
            continue
    if kind == "rolling-display":
        a.root["rolling_cart"] = True
        a.box(0, 0, 0.134, 0.82, 0.49, 0.054, black, 0.025, "low_cart_base")
        for px in [-0.348, 0.348]:
            for pz in [-0.186, 0.186]:
                a.cylinder(px, pz, 0.093, 0.032, 0.028, 0.058, chrome, "swivel")
                a.cylinder(px, pz, 0.041, 0.041, 0.041, 0.042, black, "rubber_castor", math.pi / 2)
        for px in [-0.215, 0.215]:
            a.cylinder(px, -0.035, 0.729, 0.025, 0.023, 1.177, black, "upright")
        a.box(0, -0.051, 1.23, 0.43, 0.096, 0.29, black, 0.021, "vesa_mount")
        a.box(0, 0.021, 1.424, w, 0.061, 0.677, black, 0.032, "display_bezel")
        a.box(0, 0.018, 0.82, 0.44, 0.268, 0.028, walnut, 0.013, "accessory_tray")
        a.join()
        face_width, face_height = w - 0.053, 0.620
        surface = a.box(0, 0.054, 1.428, face_width, 0.005, face_height, dark_glass, 0, "display_surface")
        surface.name = "rolling_display_surface"
        uv = surface.data.uv_layers.active
        for loop in surface.data.loops:
            v = surface.data.vertices[loop.vertex_index].co
            uv.data[loop.index].uv = (v.x / face_width + 0.5, v.z / face_height + 0.5)
        continue
    if kind == "side-table":
        a.cylinder(0, 0, 0.055, 0.171, 0.148, 0.08, black, "weighted_foot")
        a.cylinder(0, 0, 0.238, 0.03, 0.024, 0.39, brass, "pedestal")
        a.cylinder(0, 0, h - 0.02, w / 2, w / 2 - 0.007, 0.041, quartz, "stone_round_top")
    elif kind == "sofa":
        a.feet(w, d, 0.105)
        a.box(0, 0, 0.207, w - 0.025, d, 0.24, ivory, 0.055, "sofa_base")
        for i in [-1, 0, 1]:
            a.cushion(0.069, i * 0.84, 0.373, 0.72, 0.822, 0.18, ivory)
            a.cushion(-0.323, i * 0.84, 0.596, 0.206, 0.826, 0.45, ivory)
        for z_offset in [-1.39, 1.39]:
            a.cushion(0.015, z_offset, 0.407, 0.88, 0.246, 0.455, ivory)
        a.cushion(-0.22, -0.91, 0.646, 0.241, 0.48, 0.34, sage, 0.19)
        a.cushion(-0.18, 0.92, 0.607, 0.22, 0.42, 0.30, brick, -0.22)
    elif kind == "bed":
        a.feet(w, d, 0.12, walnut)
        a.box(0, 0, 0.24, w, d, 0.255, walnut, 0.057, "bed_plinth")
        a.cushion(0, 0.04, h - 0.105, w - 0.07, d - 0.12, 0.235, canvas)
        a.cushion(0, -d / 2 + 0.066, h, w, 0.132, h * 1.62, ivory)
        accent = primary_earth if walnut_theme and name == "primary-bed" else (blue if name == "bed-b-bed" else sage)
        a.cushion(0, d * 0.17, h + 0.035, w - 0.09, d * 0.62, 0.086, accent)
        a.cushion(0, d * 0.365, h + 0.084, w - 0.105, d * 0.14, 0.035, ivory)
        for px in [-w * 0.228, w * 0.228] if w > 1.6 else [0]:
            a.cushion(px, -d * 0.27, h + 0.074, 0.629, 0.402, 0.142, canvas, 0.05)
    elif kind == "chair":
        a.feet(w, d, 0.435, walnut)
        a.cushion(0, 0, 0.455, w - 0.012, d - 0.031, 0.08, sage if name.startswith("study") else ivory)
        a.box(0, d * 0.38, 0.671, w - 0.028, 0.063, 0.45, walnut, 0.025, "chair_back_frame")
        a.cushion(0, d * 0.324, h - 0.155, w - 0.048, 0.082, 0.265, sage if name.startswith("study") else ivory)
    elif kind == "stool":
        a.feet(w, d, h - 0.056)
        a.cylinder(0, 0, h - 0.039, 0.198, 0.194, 0.078, walnut, "stool_seat")
        a.box(0, d * 0.35, 0.25, w * 0.8, 0.032, 0.032, brass, name="footrest")
    elif kind == "table" or kind == "desk" or kind == "bench":
        if walnut_theme and kind == "desk":
            for leg_z in [-1.22, 1.22]:
                a.box(0.336, leg_z, (h - 0.058) / 2, 0.050, 0.055, h - 0.058, black, name="rear_steel_column")
                a.box(0.166, leg_z, 0.028, 0.39, 0.086, 0.056, black, name="steel_base")
                a.box(0.136, leg_z, h - 0.092, 0.50, 0.076, 0.057, black, name="under_desk_crossbar")
        else:
            a.feet(w, d, h - 0.05, walnut if kind == "table" else black)
        a.box(0, 0, h - 0.031, w, d, 0.062, black if kind == "bench" else walnut, 0.073, "work_surface")
        if kind == "desk":
            for q in [-1.0, 1.0]:
                a.box(0.258, q, h + 0.016, 0.205, 0.264, 0.032, black, name="monitor_base")
                a.box(0.28, q, h + 0.132, 0.055, 0.061, 0.234, black, name="monitor_arm")
                a.box(0.235, q, h + 0.36, 0.048, 0.677, 0.397, black, 0.021, "monitor_body")
                a.box(0.208, q, h + 0.373, 0.009, 0.643, 0.346, dark_glass, 0.004, "display")
                a.box(-0.186, q, h + 0.021, 0.143, 0.406, 0.035, black, name="keyboard")
                for key in range(9):
                    a.box(-0.189, q - 0.166 + key * 0.041, h + 0.041, 0.113, 0.025, 0.004, sage, 0.001, "key_row")
                a.cushion(-0.184, q + 0.31, h + 0.025, 0.092, 0.059, 0.044, black)
                lamp(a, 0.265, q - 0.456, h, 0.67)
                if walnut_theme:
                    a.cylinder(0.283, q + 0.42, h + 0.005, 0.032, 0.032, 0.011, black, "cable_grommet")
                    a.box(0.24, q, h - 0.12, 0.228, 0.92, 0.079, black, name="under_desk_cable_tray")
        elif kind == "table":
            for p in [-0.62, 0.62]:
                for q in [-0.35, 0.35]:
                    a.cylinder(p, q, h + 0.014, 0.127, 0.116, 0.026, white, "dinner_plate")
                    a.box(p + 0.155, q, h + 0.012, 0.015, 0.17, 0.013, brass, name="flatware")
            a.cylinder(0, 0, h + 0.09, 0.085, 0.056, 0.18, brick, "ceramic_centerpiece")
    elif kind == "tub":
        a.hollow(0, 0, [(w * 0.35, d * 0.37, 0.08), (w * 0.43, d * 0.47, 0.26),
                        (w * 0.50, d * 0.50, h - 0.04), (w * 0.48, d * 0.49, h),
                        (w * 0.43, d * 0.46, h - 0.012), (w * 0.306, d * 0.34, 0.14)], white, "oval_tub")
        taps(a, [(w * 0.34, -d * 0.37)], h)
    elif kind == "vanity" or name == "bath-vanity":
        cabinet(a, w, d, h, walnut, -1, fronts=2)
        for px, pz in [(-w * 0.24, 0), (w * 0.24, 0)] if kind == "vanity" else [(0, 0)]:
            a.hollow(px, pz, [(0.14, 0.12, h), (0.17, 0.146, h + 0.07),
                             (0.151, 0.128, h + 0.07), (0.09, 0.061, h + 0.018)], white, "vessel_basin")
            taps(a, [(px + 0.115 if kind != "vanity" else px, pz + 0.11)], h + 0.03)
        a.box(0, d * 0.46, 1.466, w - 0.065, 0.026, 0.79, mirror, 0.017, "mirror")
        if walnut_theme:
            a.box(0, d * 0.40, 1.89, w - 0.09, 0.025, 0.028, bulb, 0.004, "vanity_diffuser")
    elif kind == "shower":
        a.box(0, 0, 0.022, w, d, 0.044, tile, name="shower_tray")
        a.box(-w * 0.15, -d / 2 + 0.012, 1.03, w * 0.67, 0.019, 1.98, glass, 0.004, "glass_screen")
        a.box(-w * 0.15, -d / 2, 2.02, w * 0.67, 0.03, 0.036, chrome, name="glass_trim")
        a.cylinder(w * 0.39, d * 0.39, 1.41, 0.014, 0.014, 1.23, chrome, "shower_rail")
        a.box(w * 0.20, d * 0.39, 2.02, w * 0.45, 0.025, 0.025, chrome, name="shower_arm")
        a.cylinder(w * 0.02, d * 0.39, 2.0, 0.11, 0.11, 0.031, chrome, "rain_head")
    elif kind == "toilet":
        a.hollow(0, d * 0.06, [(w * 0.28, d * 0.184, 0.0), (w * 0.43, d * 0.32, h * 0.96),
                                   (w * 0.49, d * 0.37, h), (w * 0.38, d * 0.27, h + 0.003),
                                   (w * 0.24, d * 0.19, h * 0.55)], white, "porcelain_bowl")
        a.box(0, -d * 0.3, h * 0.925, w, d * 0.34, 0.51, white, 0.046, "cistern")
        a.cylinder(0, -d * 0.3, h * 0.925 + 0.26, 0.032, 0.032, 0.012, chrome, "flush_button")
    elif kind == "treadmill":
        a.box(0, 0, 0.168, w, d, 0.221, black, 0.075, "motor_housing")
        a.box(0, 0.09, 0.291, w * 0.77, d * 0.74, 0.035, rubber, 0.013, "rubber_belt")
        for px in [-w * 0.42, w * 0.42]:
            a.cylinder(px, -d * 0.328, 0.668, 0.035, 0.035, 0.96, chrome, "support", 0.14)
            a.box(px, -d * 0.202, 1.093, 0.078, d * 0.36, 0.067, black, name="grip")
        a.box(0, -d * 0.42, 1.21, w * 0.83, 0.279, 0.096, black, 0.030, "display_housing")
        a.box(0, -d * 0.42, 1.266, w * 0.37, 0.139, 0.027, dark_glass, name="display")
    elif kind == "rack":
        a.feet(w, d, h - 0.077)
        a.box(0, 0, h - 0.081, w, d, 0.075, black, name="weight_shelf")
        for px in [-0.34, -0.12, 0.12, 0.34]:
            a.cylinder(px, 0, h + 0.014, 0.019, 0.019, 0.166, chrome, "dumbbell_grip", math.pi / 2)
            for pz in [-0.071, 0.071]:
                a.cylinder(px, pz, h + 0.016, 0.066, 0.066, 0.051, black, "dumbbell_weight", math.pi / 2)
    elif name == "study-bookshelf":
        for px in [-w * 0.45, w * 0.45]:
            a.box(px, 0, h / 2, 0.048, d, h, walnut, name="bookcase_frame")
        a.box(0, 0, h - 0.024, w, d, 0.048, walnut, name="bookcase_top")
        for y in [0.16, 0.51, 0.9, 1.27, 1.65]:
            a.box(0, 0, y, w, d, 0.044, walnut, name="shelf")
            books(a, -w * 0.14, 0.1, y + 0.024, 10, 1)
    else:
        facing = -1 if name in ("kitchen-counter", "living-media-console", "primary-wardrobe") else 1
        cabinet(a, w, d, h, oak if name.startswith("bed-") else walnut, facing)
        if name == "kitchen-counter":
            a.hollow(0, -0.64, [(0.126, 0.165, h - 0.026), (0.257, 0.237, h + 0.012),
                                  (0.224, 0.20, h + 0.014), (0.158, 0.142, h - 0.011)], chrome, "kitchen_sink")
            taps(a, [(0.238, -0.64)], h)
            a.box(-0.01, 0.68, h + 0.013, 0.555, 0.59, 0.028, dark_glass, name="cooktop")
            for px in [-0.139, 0.133]:
                for pz in [0.54, 0.82]:
                    a.cylinder(px, pz, h + 0.031, 0.086, 0.086, 0.017, black, "burner")
            a.box(-w * 0.5, 0.68, 0.49, 0.045, 0.52, 0.534, black, name="oven")
            a.box(-w * 0.54, 0.68, 0.498, 0.016, 0.452, 0.395, dark_glass, name="oven_door")
            a.box(-w * 0.57, 0.68, 0.752, 0.035, 0.446, 0.034, chrome, name="oven_handle")
        if name == "kitchen-island":
            a.box(0.35, -0.04, h + 0.033, 0.32, 0.25, 0.064, walnut, name="chopping_board")
            a.cylinder(-0.65, 0.04, h + 0.058, 0.14, 0.12, 0.115, white, "ceramic_bowl")
        if name == "living-media-console":
            a.box(0, 0, h + 0.26, 0.065, d * 0.81, 0.94, black, name="tv_back")
            a.box(-0.035, 0, h + 0.26, 0.012, d * 0.79, 0.907, dark_glass, name="tv_glass")
        if name.startswith("primary-nightstand"):
            lamp(a, 0.04, -0.04, h)
        if name == "entry-cabinet":
            a.box(-w * 0.18, 0.45, h + 0.018, 0.20, 0.30, 0.036, brick, name="key_tray")
    a.join()


def finish(asset):
    asset.root["asset_source"] = "Original Blender modelling"
    asset.join()

_, dining_x, dining_z, *_ = next(item for item in spec["furniture"] if item[0] == "dining-table")
if walnut_theme:
    handling = spec["interaction"]["plateHandling"]
    rack_x, rack_y, rack_z = handling["rack"]["origin"]
    rack = Asset(handling["rack"]["node"], rack_x, rack_z, detail_root)
    rack.root.location.z = rack_y
    rack.root["asset_source"] = "Original Blender modelling"
    furniture_detail.plate_rack(rack, walnut, black)
    anchor_root = add_empty("Dining_interaction_anchors", detail_root)

    def make_anchor(record, parent, prefix=""):
        ax, ay, az = record["position"]
        obj = add_empty(prefix + record["id"], parent, ax, az, ay, record["yaw"])
        obj.empty_display_type = "ARROWS"
        obj.empty_display_size = 0.11
        return obj

    make_anchor(handling["rack"]["stand"], anchor_root)
    for record in handling["plates"]:
        for key in ("rack", "table", "sink", "stand", "seat"):
            make_anchor(record[key], anchor_root)
        px, py, pz = record["rack"]["position"]
        movable_plate = Asset(record["id"], px, pz, detail_root, record["rack"]["yaw"])
        movable_plate.root.location.z = py
        movable_plate.root["asset_source"] = "Original Blender modelling"
        furniture_detail.stoneware_plate(movable_plate, plate)
        for grip in handling["grip"].values():
            make_anchor(grip, movable_plate.root, record["id"] + "-")

    rug = Asset("Dining_short_pile_wool_rug", dining_x, dining_z + 0.19, detail_root)
    wool_rug(rug, 3.02, 2.48, wool, wool_binding)
    finish(rug)

for name, x, z, w, d, mat in [
    *(([("window_reading_rug", 7.7, 1.59, 1.55, 1.26, ivory)]) if walnut_theme
      else [("living_woven_rug", 9.41, 2.7, 3.38, 3.29, ivory)]),
    ("primary_bed_rug", 2.65, 2.01, 3.75, 3.02, ivory),
    ("guest_rug_a", 1.96, 11.68, 1.36, 2.12, sage),
    ("guest_rug_b", 5.7, 11.74, 1.4, 2.12, blue),
    ("front_door_mat", 8.34, 12.92, 1.31, 0.66, rubber),
]:
    a = Asset(name, x, z, detail_root)
    a.box(0, 0, 0.007, w, d, 0.014, mat, 0.007, "woven_surface")
    finish(a)


def picture(name, x, z, frame_width, frame_height, y=1.57, angle=0, tone=sage):
    a = Asset(name, x, z, detail_root, angle)
    a.box(0, 0, y, frame_width, 0.042, frame_height, walnut, name="walnut_picture_frame")
    a.box(0, 0.026, y, frame_width - 0.05, 0.012, frame_height - 0.05, canvas, name="mat_board")
    a.box(-frame_width * 0.115, 0.034, y + frame_height * 0.069,
          frame_width * 0.34, 0.005, frame_height * 0.43, tone, rotation=0)
    a.box(frame_width * 0.105, 0.037, y - frame_height * 0.11,
          frame_width * 0.32, 0.006, frame_height * 0.152, brick)
    finish(a)


if not walnut_theme:
    picture("living_abstract_art", 6.321, 2.4, 1.47, 0.73, angle=math.pi / 2)
picture("primary_art", 0.117, 2.4, 1.08, 0.78, angle=math.pi / 2, tone=ivory)
picture("guest_a_reading_art", 0.115, 11.75, 0.64, 0.57, angle=math.pi / 2)
picture("guest_b_blue_art", 3.562, 11.71, 0.6, 0.51, angle=math.pi / 2, tone=blue)
picture("corridor_gallery", 2.85, 7.407, 0.95, 0.58)

for name, x, z, span, h, mat, facing in [
    ("entry_full_mirror", 7.02, 12.65, 0.68, 1.66, mirror, 1),
    ("gym_full_mirror", 14.479, 11.45, 1.91, 1.72, mirror, -1),
]:
    a = Asset(name, x, z, detail_root)
    a.box(0, 0, 1.5, 0.04, span + 0.071, h + 0.061, black, name="mirror_frame")
    a.box(0.025 * facing, 0, 1.5, 0.021, span, h, mat, name="mirror_panel")
    finish(a)

for name, x, z, span, angle, y in ([] if walnut_theme else [
    ("living_drapes", 7.015, 0.158, 0.48, 0, 1.46),
    ("living_drapes_east", 11.395, 0.158, 0.42, 0, 1.46),
    ("primary_drapes", 0.901, 0.158, 0.28, 0, 1.46),
    ("dining_drapes", 17.75, 0.158, 0.39, 0, 1.46),
]):
    a = Asset(name, x, z, detail_root, angle)
    for i in range(8):
        a.cylinder((i - 3.5) * span / 8, 0.021 * (i % 2), y, span / 17, span / 17, 2.62, canvas, "drape_fold")
    finish(a)

if walnut_theme:
    window_names = ["Primary_window", "Living_window", "Dining_north", "Guest_a_window", "Guest_b_window",
                    "Bath_window", "Gym_window", "Study_south", "Dining_corner", "Study_east"]
    assert len(spec["windows"]) == len(window_names)
    for name, opening in zip(window_names, spec["windows"]):
        extent = opening["b"] - opening["a"]
        midpoint = (opening["a"] + opening["b"]) / 2
        if opening["axis"] == "z":
            x, z, along, inward, heading = opening["fixed"], midpoint, (0, -1), (-1, 0), math.pi / 2
        else:
            north = opening["fixed"] == 0
            x, z = midpoint, opening["fixed"]
            along, inward, heading = ((1, 0), (0, 1), 0) if north else ((-1, 0), (0, -1), math.pi)
        group = Asset(name + "_closed_window", x, z, detail_root, heading)
        group.root["window_closed"] = True
        behind_desk = name == "Study_east"
        group.box(0, 0.091, 1.43, extent + 0.05, 0.019, 2.62, blackout, 0, "opaque_lining")
        group.box(0, 0.143 if behind_desk else 0.239, 2.755, extent + 0.31, 0.11, 0.071, walnut, 0.008, "curtain_pelmet")
        veil_inset = 0.065 if behind_desk else 0.139
        veil = Asset(name + "_voile", x + inward[0] * veil_inset, z + inward[1] * veil_inset, detail_root, heading)
        pane = curtain(veil, "fine_voile", extent + 0.07, 0.016, sheer_mat, sheer=True)
        pane.name = name + "_voile_mesh"
        for sign in [-1, 1]:
            offset = sign * extent / 4
            inset = (0.139 if behind_desk else 0.252) + sign * 0.01
            px = x + inward[0] * inset + along[0] * offset
            pz = z + inward[1] * inset + along[1] * offset
            outer = Asset(name + ("_linen_left" if sign < 0 else "_linen_right"), px, pz, detail_root, heading)
            cloth = curtain(outer, "closed_heavy_flax", extent * 0.60 + 0.20,
                            0.034 if behind_desk else 0.050, linen_drape, seed=0.82 * sign)
            hem = cloth.modifiers.new("Thick linen edge", "SOLIDIFY")
            hem.thickness = 0.004
            hem.offset = 0

    for name, x, z, w, d, mat in [
        ("Ensuite_stone_wainscot", 1.92, 7.20, 3.65, 0.037, tile),
        ("Bath_a_stone_wainscot", 11.845, 11.78, 0.037, 3.15, tile),
    ]:
        a = Asset(name, x, z, detail_root)
        a.box(0, 0, 0.61, w, d, 1.21, mat, 0.007, "honed_mineral_tile")
        a.box(0, 0, 1.222, w, d + 0.020, 0.025, quartz, 0.003, "stone_cap")
        finish(a)

for name, x, z in [
    ("corridor", 4.4, 8.18), ("elevator", 8.3, 14.7), ("entry", 8.4, 11.4),
    ("bed_a", 1.8, 11.25), ("bed_b", 5.18, 11.25), ("ensuite", 1.93, 5.95),
    ("bath_a", 10.77, 11.2), ("gym", 13.18, 11.4), ("primary", 3.07, 2.26),
]:
    if walnut_theme and name == "corridor":
        continue
    a = Asset(name + "_ceiling_fixture", x, z, lighting_root)
    a.cylinder(0, 0, 2.847, 0.115, 0.115, 0.058, black, "recessed_trim")
    a.cylinder(0, 0, 2.813, 0.094, 0.094, 0.016, bulb, "recessed_diffuser")
    finish(a)

for name, x, z, count, step in [
    ("dining_pendant", dining_x, dining_z, 3, 0.53),
    ("island_pendant", 15.92, 5.49, 2, 0.77),
]:
    a = Asset(name, x, z, lighting_root)
    a.box(0, 0, 2.85, 1.48, 0.065, 0.045, black, name="ceiling_mount")
    for i in range(count):
        px = (i - (count - 1) / 2) * step
        y = 2.16 + 0.038 * (i % 2)
        a.cylinder(px, 0, (y + 2.85) / 2, 0.009, 0.009, 2.85 - y, black, "suspension")
        if walnut_theme:
            a.hollow(px, 0, [(0.076, 0.076, y + 0.112), (0.084, 0.084, y + 0.082),
                             (0.114, 0.114, y - 0.04), (0.162, 0.162, y - 0.106),
                             (0.155, 0.155, y - 0.111), (0.145, 0.145, y - 0.098),
                             (0.073, 0.073, y + 0.082)], brass, "spun_brass_shade")
            a.cylinder(px, 0, y - 0.065, 0.123, 0.123, 0.012, bulb, "recessed_diffuser")
        else:
            a.cylinder(px, 0, y, 0.16, 0.084, 0.193, brass, "pendant_shade")
            a.cylinder(px, 0, y - 0.101, 0.141, 0.14, 0.015, bulb, "pendant_diffuser")
    finish(a)

if walnut_theme:
    wall_trim = Asset("Continuous_walnut_baseboards", 0, 0, detail_root)
    for x, z, w, d, bottom, top in spec["walls"]:
        if bottom != 0 or top < 1.1:
            continue
        for sign in [-1, 1]:
            horizontal = w > d
            wall_trim.box(x if horizontal else x + sign * (w / 2 + 0.007),
                          z + sign * (d / 2 + 0.007) if horizontal else z,
                          0.046, w if horizontal else 0.013, 0.013 if horizontal else d,
                          0.091, walnut, 0, "skirting")
    finish(wall_trim)
    accent = Asset("Walnut_slat_wall", 6.32, 2.75, detail_root)
    accent.box(-0.025, 0, 1.38, 0.022, 4.06, 2.73, black, 0.004, "recess")
    for n in range(48):
        accent.box(0, (n - 23.5) * 0.0837, 1.38, 0.039, 0.059, 2.7, walnut, 0.005, "veneered_slat")
    accent.box(0.023, 0, 2.736, 0.036, 4.03, 0.017, bulb, 0.003, "concealed_wash_diffuser")
    finish(accent)
    track = Asset("Common_area_linear_light", 11.8, 4.32, lighting_root)
    track.box(0, 0, 2.864, 7.4, 0.067, 0.05, black, 0.006, "profile")
    for offset in [-2.42, 0, 2.42]:
        track.box(offset, 0, 2.834, 2.18, 0.024, 0.014, bulb, 0.003, "opal_strip")
    finish(track)
    for name, x, z, w, d in [
        ("Corridor_flush_strip_west", 4.2, 8.15, 6.9, 0.055),
        ("Corridor_flush_strip_east", 14.32, 8.15, 6.9, 0.055),
        ("Study_linear_task_light", 17.08, 11.26, 0.075, 3.1),
        ("Gym_diffuse_panel", 13.22, 11.4, 1.37, 0.51),
        ("Kitchen_counter_task_strip", 17.73, 5.65, 0.065, 2.38),
    ]:
        a = Asset(name, x, z, lighting_root)
        a.box(0, 0, 2.857, w + 0.024, d + 0.024, 0.048, black, 0.008, "flush_light_frame")
        a.box(0, 0, 2.827, w, d, 0.014, bulb, 0.003, "diffuser")
        finish(a)

a = Asset("guest_reading_shelf", 0.382, 12.91, detail_root)
a.box(0, 0, 1.42, 0.56, 0.29, 0.045, walnut, name="floating_shelf")
books(a, 0.02, 0, 1.447, 7)
finish(a)

for name, x, z in [("guest_a_reading_light", 0.146, 10.85), ("guest_b_reading_light", 3.611, 10.85)]:
    a = Asset(name, x, z, lighting_root)
    a.box(0, 0, 1.57, 0.077, 0.135, 0.195, brass, name="sconce_body")
    a.box(0.051, 0, 1.57, 0.042, 0.104, 0.151, bulb, name="sconce_diffuser")
    finish(a)


# Blender cameras and light rigs stay in .blend. The web scene has its own light rig.
def camera(name, x, z, y, target, lens):
    data = bpy.data.cameras.new(name)
    data.lens = lens
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    obj.location = (x, -z, y)
    tx, tz, ty = target
    obj.rotation_euler = (Vector((tx, -tz, ty)) - obj.location).to_track_quat("-Z", "Y").to_euler()
    return obj


def area_light(name, x, z, h, look, size, energy, color):
    data = bpy.data.lights.new(name, "AREA")
    data.energy, data.shape, data.size, data.color = energy, "DISK", size, color
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    obj.location = (x, -z, h)
    lx, lz, ly = look
    obj.rotation_euler = (Vector((lx, -lz, ly)) - obj.location).to_track_quat("-Z", "Y").to_euler()


scene.camera = (camera("Open living dining kitchen", 7.85, 6.28, 1.66, (12.9, 2.2, 1.26), 19) if walnut_theme
                else camera("Living room review", 11.13, 5.21, 1.65, (8.9, 2.27, 1.08), 21))
camera("Study review", 15.15, 11.3, 1.64, (17.82, 11.3, 1.1), 22)
camera("Main suite review", 4.72, 3.61, 1.59, (2.41, 1.18, 0.99), 23)
if walnut_theme:
    def linear_rgb(rgb):
        srgb = [(rgb >> shift & 255) / 255 for shift in (16, 8, 0)]
        return tuple(c / 12.92 if c < 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb)

    for name, tint, strength, w, d, (x, y, z), (tx, ty, tz) in spec["lighting"]:
        area_light(name, x, z, y, (tx, tz, ty), w, 18 * strength * math.sqrt(w * d), linear_rgb(tint))
        data = bpy.data.lights[name]
        data.shape, data.size_y = "RECTANGLE", d
else:
    for room in spec["rooms"]:
        x1, z1, x2, z2 = room["bounds"]
        cx, cz = (x1 + x2) / 2, (z1 + z2) / 2
        area_light(room["id"] + " fill", cx, cz, 2.71, (cx, cz, 0), 2.08, 70, (1.0, 0.84, 0.66))
    area_light("North window daylight", 12, -0.7, 2.2, (10, 4.12, 1.3), 7, 540, (0.72, 0.84, 1.0))
scene.render.resolution_x, scene.render.resolution_y = 1280, 800
scene.world = bpy.data.worlds.new("Indoor bounce" if walnut_theme else "Pale sky")
scene.world.use_nodes = True
scene.world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.32, 0.26, 0.20, 1) if walnut_theme else (0.42, 0.54, 0.67, 1)
scene.world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.4

scene.unit_settings.system = "METRIC"
bpy.context.view_layer.update()
bpy.ops.object.select_all(action="DESELECT")
for obj in [architecture, *architecture.children_recursive]:
    obj.select_set(True)
bpy.context.view_layer.objects.active = architecture
bpy.ops.file.pack_all()
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=str(output_path / (artifact_name + ".blend")))
bpy.ops.export_scene.gltf(filepath=str(output_path / (artifact_name + ".glb")),
                         export_format="GLB", use_selection=True, export_extras=True,
                         export_cameras=False, export_lights=False, export_apply=walnut_theme, export_image_format="JPEG",
                         export_jpeg_quality=86)
print(f"Furnished apartment, {len(furnishing_root.children)} assets")
