"""Build unit roof collections with blender -b --factory-startup -P build_crowns.py."""

from math import cos, pi, sin
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import ALL_BUILDINGS, KitMesh


UNIT_MIN = (-0.5, 0, -0.5)
UNIT_MAX = (0.5, 1, 0.5)
TOWERS = 'tower,office,landmark'


def crown_profiles(scale=0.75):
    tip = max(0.08, scale * 0.35)
    dome = [(0, 1)]
    for i in range(1, 5):
        angle = i * pi / 8
        dome.append((sin(angle), max(0.1, scale * cos(angle) + 0.06)))
    return {
        'flat': ([(0, 1), (1, 1)], 10, ALL_BUILDINGS),
        'step': ([(0, 1), (0.32, 1), (0.32, 0.9), (0.66, 0.9), (0.66, scale), (1, scale)],
                 42, TOWERS + ',residential,civic,generic'),
        'slope': ([(0, 1), (0.45, 1 + (scale - 1) * 0.55), (1, scale)], 18, TOWERS + ',residential,generic'),
        'spire': ([(0, 1), (0.6, 0.55), (1, max(0.1, scale * 0.4))], 18, TOWERS),
        'dome': (dome, 34, TOWERS),
        'pyramid': ([(0, 1), (0.5, 1 + (tip - 1) * 0.55), (1, tip)], 18, TOWERS),
    }


def mast_profile(roof_scale):
    # The supporting crown supplies the horizontal shoulder. Only the exposed shaft belongs here.
    return [(0, max(0.02, roof_scale * 0.18)), (1, max(0.015, roof_scale * 0.12))]


def loft(profile):
    mesh = KitMesh()
    vertices = []
    faces = []
    for y, width in profile:
        half = width / 2
        base = len(vertices)
        vertices.extend([(-half, y, -half), (-half, y, half), (half, y, half), (half, y, -half)])
        if base:
            for i in range(4):
                j = (i + 1) % 4
                faces.append((base - 4 + i, base - 4 + j, base + j, base + i))
    # The tower already occupies the underside, including the area under each terrace.
    faces.append(tuple(range(len(vertices) - 4, len(vertices))))
    mesh.surface(vertices, faces, 0xFFFFFF)
    return mesh


def fin():
    mesh = KitMesh()
    vertices = [(x, y, z) for y in (0, 1) for x, z in ((-0.5, 0.5), (0.5, 0.5), (0.5, -0.5), (-0.5, -0.5))]
    mesh.surface(vertices, [(1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)], 0xFFFFFF)
    return mesh


def main():
    for form, (profile, triangles, fits) in crown_profiles().items():
        loft(profile).publish('crown_' + form, 1, 'roof', (triangles, UNIT_MIN, UNIT_MAX), fits=fits)
    loft(mast_profile(1)).publish('crown_mast', 1, 'roof', (10, (-0.09, 0, -0.09), (0.09, 1, 0.09)), fits=TOWERS)
    fin().publish('crown_fin', 1, 'roof', (6, UNIT_MIN, UNIT_MAX), fits=TOWERS)


if __name__ == '__main__':
    main()
