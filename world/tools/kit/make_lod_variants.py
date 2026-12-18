# -*- coding: utf-8 -*-
"""Generate lower-poly LOD GLBs (`v2`, `v3`, optional capped `v1`) from a raw GLB via Blender 4.5.

Usage:
  blender.exe -b --factory-startup --python-exit-code 1 --python world/tools/kit/make_lod_variants.py -- <raw_v1.glb> <out_dir> <v1_max_tris_or_0> <v2_tris> <v3_tris>
"""

import os
import sys
import bpy


def parse_args():
    if "--" not in sys.argv:
        raise SystemExit("Expected `-- <raw_v1.glb> <out_dir> <v1_max_tris_or_0> <v2_tris> <v3_tris>`")
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) != 5:
        raise SystemExit(f"Expected 5 args after `--`, got {len(args)}: {args}")
    return args[0], args[1], int(args[2]), int(args[3]), int(args[4])


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def total_evaluated_tris(objs):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total = 0
    for obj in objs:
        if obj.type != "MESH":
            continue
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        mesh.calc_loop_triangles()
        total += len(mesh.loop_triangles)
        eval_obj.to_mesh_clear()
    return total


def export_decimated(raw_glb: str, out_glb: str, target_tris: int | None):
    reset_scene()
    bpy.ops.import_scene.gltf(filepath=raw_glb)
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No meshes imported from {raw_glb}")

    cur_tris = total_evaluated_tris(meshes)
    if target_tris is not None and target_tris > 0 and cur_tris > target_tris:
        ratio = max(0.02, min(1.0, float(target_tris) / float(cur_tris)))
        for obj in meshes:
            mod = obj.modifiers.new(name="LODDecimate", type="DECIMATE")
            mod.decimate_type = "COLLAPSE"
            mod.ratio = ratio
            mod.use_collapse_triangulate = True
            bpy.context.view_layer.objects.active = obj
            obj.select_set(True)
            bpy.ops.object.modifier_apply(modifier=mod.name)
            obj.select_set(False)

    final_tris = total_evaluated_tris(meshes)
    os.makedirs(os.path.dirname(os.path.abspath(out_glb)), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format="GLB",
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
    )
    print(f"[make_lod_variants] {os.path.basename(out_glb)}: {cur_tris} -> {final_tris} tris", flush=True)


def main():
    raw_glb, out_dir, v1_max, v2_tris, v3_tris = parse_args()
    reset_scene()
    bpy.ops.import_scene.gltf(filepath=raw_glb)
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    cur_tris = total_evaluated_tris(meshes)
    print(f"[make_lod_variants] raw={raw_glb} cur_tris={cur_tris}", flush=True)

    if v1_max > 0 and cur_tris > v1_max:
        export_decimated(raw_glb, os.path.join(out_dir, "v1_raw.glb"), v1_max)
    export_decimated(raw_glb, os.path.join(out_dir, "v2_raw.glb"), v2_tris)
    export_decimated(raw_glb, os.path.join(out_dir, "v3_raw.glb"), v3_tris)


if __name__ == "__main__":
    main()
