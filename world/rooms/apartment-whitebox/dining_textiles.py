"""Close-up geometry for the dining room textile surfaces."""

import math
import bmesh


def curtain(asset, name, span, depth, mat, *, sheer=False, seed=0.0):
    bm = bmesh.new()
    count = max(24, math.ceil(span * (13 if sheer else 45)))
    rows = 5 if sheer else 8
    verts = []
    folds = max(3, span * (3.1 if sheer else 6.5))
    for j in range(rows):
        v = j / (rows - 1)
        row = []
        for i in range(count + 1):
            u = i / count
            phase = math.tau * (folds * u + 0.052 * math.sin(u * 18 + seed) + 0.029 * (1 - v) * math.sin(u * 9))
            wave = math.cos(phase) + 0.22 * math.cos(phase * 2 + 0.32)
            gather = (0.88 + 0.16 * (1 - v) ** 2) if not sheer else 0.98 + 0.02 * v
            hem = (0.014 if sheer else 0.036) * (0.5 + 0.5 * math.sin(phase)) * (1 - v) ** 6
            x = (u - 0.5) * span * gather
            y = depth * wave * (0.82 + 0.18 * math.sin(math.pi * v)) + 0.012 * math.sin(u * 17 + v * 2 + seed)
            row.append(bm.verts.new((x, y, 0.022 + 2.685 * v + hem)))
        verts.append(row)
    for j in range(rows - 1):
        for i in range(count):
            bm.faces.new((verts[j][i], verts[j][i + 1], verts[j + 1][i + 1], verts[j + 1][i]))
    panel = asset.mesh(bm, name, (0, 0, 0), mat, smooth=True)
    uv = panel.data.uv_layers.active
    for loop in panel.data.loops:
        j, i = divmod(loop.vertex_index, count + 1)
        uv.data[loop.index].uv = (i / count * span * 4.5, j / (rows - 1) * 12.0)
    return panel


def wool_rug(asset, w, d, wool, edge):
    mesh = asset.box(0, 0, 0.006, w, d, 0.012, wool, 0.005, "short_wool_pile")
    uv = mesh.data.uv_layers.active
    for loop in mesh.data.loops:
        vertex = mesh.data.vertices[loop.vertex_index].co
        uv.data[loop.index].uv = (vertex.x * 3.2, vertex.y * 3.2)
    for sign in [-1, 1]:
        asset.box(0, sign * (d / 2 - 0.017), 0.0118, w - 0.035, 0.026, 0.004, edge, 0.001, "bound_long_edge")
        asset.box(sign * (w / 2 - 0.015), 0, 0.0118, 0.026, d - 0.032, 0.004, edge, 0.001, "bound_short_edge")
