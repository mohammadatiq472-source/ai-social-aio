"""Photographic PBR surfaces and their scale for the walnut apartment."""

import math

import bpy
import numpy as np


def scanned_image(directory, suffix, non_color=False):
    image = bpy.data.images.load(str(directory / f"{directory.name}_{suffix}_1k.jpg"), check_existing=True)
    if non_color:
        image.colorspace_settings.name = "Non-Color"
    return image


def source_pixels(image):
    pixels = np.empty(len(image.pixels), dtype=np.float32)
    image.pixels.foreach_get(pixels)
    return pixels.reshape((image.size[1], image.size[0], 4))


def pixels_image(name, pixels, non_color=False):
    height, width = pixels.shape[:2]
    image = bpy.data.images.new(name, width, height, alpha=False)
    if non_color:
        image.colorspace_settings.name = "Non-Color"
    rgba = np.ones((height, width, 4), dtype=np.float32)
    rgba[:, :, :3] = np.clip(pixels, 0, 1)
    image.pixels.foreach_set(rgba.reshape(-1))
    image.pack()
    return image


def photo_grain(pixels):
    gray = pixels[:, :, :3].mean(axis=2)
    low, middle, high = np.percentile(gray, [6, 50, 94])
    return np.clip((gray - middle) / max(0.025, high - low), -0.85, 0.85)


def tinted(grain, color, strength):
    return np.array(color, dtype=np.float32) + grain[:, :, None] * strength


def attach(mat, base, rough, normal, strength):
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    for node in list(tree.nodes):
        if node.type in ("TEX_IMAGE", "NORMAL_MAP"):
            tree.nodes.remove(node)

    def sampler(image):
        node = tree.nodes.new("ShaderNodeTexImage")
        node.image = image
        return node.outputs["Color"]

    tree.links.new(sampler(base), shader.inputs["Base Color"])
    tree.links.new(sampler(rough), shader.inputs["Roughness"])
    nm = tree.nodes.new("ShaderNodeNormalMap")
    nm.inputs["Strength"].default_value = strength
    tree.links.new(sampler(normal), nm.inputs["Color"])
    tree.links.new(nm.outputs["Normal"], shader.inputs["Normal"])


def height_normal(height, strength):
    dy, dx = np.gradient(height)
    normals = np.stack((-dx * strength, -dy * strength, np.ones_like(height)), axis=2)
    return normals / np.linalg.norm(normals, axis=2, keepdims=True)


def scanned_surface(mat, directory, color, contrast, normal_strength, roughness=None):
    base = scanned_image(directory, "diff")
    rough = scanned_image(directory, "rough", True)
    normal = scanned_image(directory, "nor_gl", True)
    if color is not None:
        grain = photo_grain(source_pixels(base))
        base = pixels_image(f"{directory.name} · {mat.name} color", tinted(grain, color, contrast))
    if roughness is not None:
        variation = photo_grain(source_pixels(rough)) * 0.22
        rough = pixels_image(f"{directory.name} · {mat.name} roughness", (roughness + variation)[:, :, None], True)
    mat["texture_source"] = f"https://polyhaven.com/a/{directory.name}"
    attach(mat, base, rough, normal, normal_strength)


def tactile_material(mat, name, style, color, roughness, metallic=0, anisotropic=0):
    side = 256
    y, x = np.mgrid[:side, :side].astype(np.float32) / side
    random = np.random.default_rng(108)
    noise = random.normal(0, 1, (side, side)).astype(np.float32)
    if style == "brass":
        height = 0.40 * np.sin(math.tau * (91 * y + 0.15 * np.sin(math.tau * x))) + 0.11 * noise
        contrast, normal_power = 0.031, 0.22
    elif style == "ceramic":
        height = 0.26 * np.sin(math.tau * (2 * x + 3 * y)) + 0.17 * noise
        contrast, normal_power = 0.066, 0.17
    else:
        threads = np.cos(math.tau * 46 * x) * np.cos(math.tau * 41 * y)
        interlace = np.sin(math.tau * 23 * x) * np.cos(math.tau * 20 * y)
        slub = np.sin(math.tau * (9 * x + y)) * np.cos(math.tau * (3 * x - 5 * y))
        height = 0.51 * threads + 0.22 * interlace + 0.21 * slub + noise * (0.36 if style == "wool" else 0.105)
        contrast, normal_power = (0.145, 0.78) if style == "wool" else (0.075, 0.49)
    mat.name = name
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Anisotropic"].default_value = anisotropic
    attach(
        mat,
        pixels_image(name + " base", tinted(height, color, contrast)),
        pixels_image(name + " roughness", (roughness + height * 0.084)[:, :, None], True),
        pixels_image(name + " normal", height_normal(height, normal_power) * 0.5 + 0.5, True),
        0.8 if style == "brass" else 0.67,
    )


def project_surface(obj, width, height):
    uv = obj.data.uv_layers.active or obj.data.uv_layers.new()
    matrix = obj.matrix_world
    for face in obj.data.polygons:
        normal = matrix.to_3x3() @ face.normal
        first, second = ((1, 2), (0, 2), (0, 1))[max(range(3), key=lambda i: abs(normal[i]))]
        for index in face.loop_indices:
            pos = matrix @ obj.data.vertices[obj.data.loops[index].vertex_index].co
            uv.data[index].uv = (pos[first] / width, pos[second] / height)


def apply_walnut_palette(asset_path, mats):
    wall, floor, walnut, foyer, tile, worktop, ceiling = mats
    wall.name = "Cream mineral plaster"
    walnut.name = "Natural walnut veneer"
    floor.name = "Continuous wide plank floor"
    foyer.name = "Honed ivory stone"
    tile.name = "Warm mineral bathroom tile"
    worktop.name = "Brushed ivory quartz"
    scanned_surface(wall, asset_path / "white_stucco_02", (0.86, 0.815, 0.75), 0.045, 0.32, 0.83)
    scanned_surface(walnut, asset_path / "black_walnut_veneer_01", (0.34, 0.23, 0.158), 0.22, 0.59, 0.54)
    scanned_surface(floor, asset_path / "oak_wood_planks", (0.71, 0.623, 0.51), 0.21, 0.47, 0.66)
    scanned_surface(foyer, asset_path / "terrazzo_tiles", (0.74, 0.701, 0.646), 0.16, 0.32, 0.63)
    scanned_surface(tile, asset_path / "interior_tiles", (0.77, 0.746, 0.705), 0.11, 0.43, 0.56)
    scanned_surface(worktop, asset_path / "terrazzo_tiles", (0.87, 0.833, 0.769), 0.13, 0.21, 0.46)

    for obj in bpy.data.objects["Walls"].children:
        if obj.type == "MESH":
            project_surface(obj, 1.32, 1.28)
    for obj in bpy.data.objects["Ceilings"].children:
        if obj.type == "MESH":
            obj.data.materials[0] = ceiling
    floor_group = bpy.data.objects["Floor_and_zones"]
    for obj in floor_group.children:
        if obj.type != "MESH":
            continue
        if obj.name == "floor_kitchen":
            obj.data.materials[0] = floor
        project_surface(obj, 2.10, 2.10)
