"""Single-material city kit meshes, authored in metres in the runtime's Y-up space."""

import bpy


ALL_BUILDINGS = 'tower,office,residential,urban_village,industrial,civic,landmark,generic'


def blender_space(point, turn):
    x, y, z = point
    return (-x, z, y) if turn else (x, -z, y)


def matte_material(roughness):
    name = f'CityKit_MatteVertex_{roughness:.2f}'
    material = bpy.data.materials.get(name)
    if material is None:
        material = bpy.data.materials.new(name)
        material.use_nodes = True
        shader = material.node_tree.nodes.get('Principled BSDF')
        shader.inputs['Metallic'].default_value = 0
        shader.inputs['Roughness'].default_value = roughness
        colors = material.node_tree.nodes.new('ShaderNodeVertexColor')
        colors.layer_name = 'Col'
        material.node_tree.links.new(colors.outputs['Color'], shader.inputs['Base Color'])
    return material


class KitMesh:
    def __init__(self):
        self.vertices = []
        self.faces = []
        self.colors = []
        self.normals = []

    def surface(self, vertices, faces, color, normals=None):
        start = len(self.vertices)
        self.vertices.extend(vertices)
        self.faces.extend(tuple(start + i for i in face) for face in faces)
        self.colors.extend([color] * len(vertices))
        self.normals.extend(normals if normals is not None else [None] * len(vertices))

    def box(self, center, size, color):
        x, y, z = center
        w, h, d = (value / 2 for value in size)
        self.surface([
            (x-w, y-h, z-d), (x+w, y-h, z-d), (x+w, y+h, z-d), (x-w, y+h, z-d),
            (x-w, y-h, z+d), (x+w, y-h, z+d), (x+w, y+h, z+d), (x-w, y+h, z+d),
        ], [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
            (3, 7, 6, 2), (1, 2, 6, 5), (0, 4, 7, 3)], color)

    def publish(self, module, variant, category, reference, *, turn=False, fits=ALL_BUILDINGS, roughness=0.9):
        name = f'{module}__v{variant}'
        if name in bpy.data.objects:
            raise ValueError(f'{name} already exists; build in a fresh Blender scene')
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([blender_space(v, turn) for v in self.vertices], [], self.faces)
        mesh.update()
        if any(n is not None for n in self.normals):
            for face in mesh.polygons:
                face.use_smooth = self.normals[face.vertices[0]] is not None
            custom = [blender_space(n, turn) if n is not None else (0, 0, 0) for n in self.normals]
            mesh.normals_split_custom_set([custom[loop.vertex_index] for loop in mesh.loops])
        colors = mesh.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
        palette = {rgb: tuple(c / 255 for c in rgb.to_bytes(3, 'big')) + (1,) for rgb in set(self.colors)}
        for value, rgb in zip(colors.data, self.colors):
            value.color_srgb = palette[rgb]
        mesh.materials.append(matte_material(roughness))
        collection_name = f'KIT_{module}'
        collection = bpy.data.collections.get(collection_name)
        if collection is None:
            collection = bpy.data.collections.new(collection_name)
            bpy.context.scene.collection.children.link(collection)
        collection['kit_category'] = category
        collection['kit_fits'] = fits
        collection.objects.link(bpy.data.objects.new(name, mesh))
        check_bounds(mesh, reference)


def check_bounds(mesh, reference):
    expected_tris, expected_min, expected_max = reference
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    actual = tuple(min(axis) for axis in axes) + tuple(max(axis) for axis in axes)
    expected = expected_min + expected_max
    delta = max(abs(a - b) for a, b in zip(actual, expected))
    mesh.calc_loop_triangles()
    triangles = len(mesh.loop_triangles)
    print(f'{mesh.name}: triangles {triangles}/{expected_tris}, min/max XYZ {tuple(round(v, 6) for v in actual)}, '
          f'reference {expected}, max delta {delta * 1000:.4f} mm', flush=True)
    if delta > 0.02 or not 0 < triangles <= expected_tris * 1.5:
        raise ValueError(f'{mesh.name} exceeds the migration tolerance')
