"""把 Blender 里的 kit 集合导出成运行时 GLB，并登记到 kit 资产注册表（v2）。

在 Blender 里运行（不是本项目的 node 运行时）：

    blender -b path/to/kit.blend -P world/tools/blender/export_kit.py -- \
        --out world/assets/city/kit --draco

约定（团队统一，避免"下一个 agent 猜命名"）：
- 一个模块 = 一个 Collection，名字 `KIT_<id>`（例如 `KIT_shopfront_a`）。
- Collection 里的对象必须以原点为锚、朝 **-Z 为正面**（three.js 习惯），尺寸用米。
- Collection 可以有 1–8 个变体：对象名 `…__v1`、`…__v2`…；导出时按变体名各出一个 GLB
  （运行时按 hash 选变体）。
- **v2 目录与字段**（`docs/agents/PLAN.md` §1）：组件按类别放 `facade/ ground/ roof/ structure/
  street/ landmark/`，类别由 Collection 自定义属性 `kit_category` 决定；没写就按名字推断。
  适用建筑类别写在 `kit_fits`（逗号分隔，取值见 `world/src/city/facade-grammar.ts` 的
  BUILDING_CATEGORIES），缺省为空数组（未知）。
- 三角预算（单个变体，写进 registry 供门禁检查）：立面 ≤ 1,200 / 首层 ≤ 600 / 屋顶 ≤ 800 /
  街道 ≤ 500 / 体块 ≤ 1,200 / 地标件 ≤ 40 万。
- 贴图：每个模块只允许 1 张 2K atlas（albedo+normal+ORM 打包）；不要在模块里用多材质，
  否则合并时每模块多一个 drawCall。

产物：
    <out>/<category>/<id>/<variant>.glb
    <out>/registry.json   ← version 2：id → { category, fits, budget, preview, file, triangles, bounds, … }
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path

import bpy  # type: ignore  # noqa: F401 —— 只在 Blender 里存在

CATEGORIES = ('facade', 'ground', 'roof', 'structure', 'street', 'landmark')
# 与 world/src/city/kit-registry.ts 的 KIT_BUDGET 保持一致（单变体上限）。
KIT_BUDGET = {
    'facade': 1_200,
    'ground': 600,
    'roof': 800,
    'structure': 1_200,
    'street': 500,
    'landmark': 400_000,
}
# 没写 kit_category 时按名字推断（与 v1 kitCategory 的换算一致）。
CATEGORY_RULES = (
    ('facade', ('facade', 'mullion', 'fin', 'ledge')),
    ('ground', ('shop', 'store', 'front', 'cafe', 'bank', 'lobby', 'arcade')),
    ('roof', ('roof', 'tank', 'stair', 'ac', 'solar', 'sign')),
    ('structure', ('tier', 'podium', 'bridge', 'core', 'structure')),
    ('street', ('bench', 'lamp', 'pole', 'bin', 'hydrant', 'tree', 'busstop', 'kiosk', 'rail')),
    ('landmark', ('hero', 'landmark', 'crown', 'spire', 'cocoon')),
)


def category_of(collection) -> str:
    """Collection 的 `kit_category` 优先；否则按 id 子串推断；再不行按 street。"""
    explicit = collection.get('kit_category')
    if explicit:
        if explicit not in CATEGORIES:
            raise SystemExit(f'{collection.name}: kit_category「{explicit}」不合法（只能是 {CATEGORIES}）')
        return explicit
    name = collection.name.lower()
    for category, words in CATEGORY_RULES:
        if any(word in name for word in words):
            return category
    return 'street'


def fits_of(collection) -> list[str]:
    raw = collection.get('kit_fits')
    if not raw:
        return []
    return [item.strip() for item in str(raw).split(',') if item.strip()]


def parse_args():
    argv = sys.argv
    argv = argv[argv.index('--') + 1:] if '--' in argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--draco', action='store_true', help='用 glTF Draco 压缩（需 Blender 自带 draco）')
    parser.add_argument('--only', default=None, help='只导出名字包含该子串的 KIT_ 集合')
    return parser.parse_args(argv)


def triangles_of(objects) -> int:
    total = 0
    for obj in objects:
        if obj.type != 'MESH' or obj.data is None:
            continue
        mesh = obj.data
        mesh.calc_loop_triangles()
        total += len(mesh.loop_triangles)
    return total


def bounds_of(objects):
    from mathutils import Vector  # noqa: PLC0415 —— Blender 内置模块

    min_v = [math.inf] * 3
    max_v = [-math.inf] * 3
    for obj in objects:
        if obj.type != 'MESH':
            continue
        for corner in obj.bound_box:
            world = obj.matrix_world @ Vector(corner)
            for axis in range(3):
                min_v[axis] = min(min_v[axis], world[axis])
                max_v[axis] = max(max_v[axis], world[axis])
    return {'min': [round(v, 3) for v in min_v], 'max': [round(v, 3) for v in max_v]}


def variant_objects(collection):
    """按对象名里的 `__vN` 分组；没有后缀的算 v1。"""
    groups = {}
    for obj in collection.objects:
        if obj.type != 'MESH':
            continue
        name = obj.name
        token = '__v'
        if token in name:
            suffix = name.split(token)[-1]
            key = f'v{suffix}'
        else:
            key = 'v1'
        groups.setdefault(key, []).append(obj)
    return groups


def export_variant(collection_name: str, objects, target: Path, draco: bool):
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    kwargs = dict(
        filepath=str(target),
        export_format='GLB',
        use_selection=True,
        export_apply=True,
        export_yup=True,
    )
    if draco:
        kwargs.update(export_draco_mesh_compression_enable=True)
    bpy.ops.export_scene.gltf(**kwargs)


def main():
    args = parse_args()
    out = args.out
    out.mkdir(parents=True, exist_ok=True)
    registry_path = out / 'registry.json'
    registry = json.loads(registry_path.read_text(encoding='utf-8')) if registry_path.exists() else {
        'version': 2, 'generatedBy': 'export_kit.py', 'modules': {},
    }
    registry['version'] = 2

    collections = [c for c in bpy.data.collections if c.name.startswith('KIT_')]
    if args.only:
        collections = [c for c in collections if args.only in c.name]
    if not collections:
        raise SystemExit('没有找到 KIT_* 集合；请按命名约定建集合')

    for collection in collections:
        module_id = collection.name[len('KIT_'):]
        groups = variant_objects(collection)
        if not groups:
            print(f'跳过 {collection.name}（没有 mesh）', flush=True)
            continue
        category = category_of(collection)
        all_objects = [obj for items in groups.values() for obj in items]
        # 契约：`triangles` 是**单个变体**的上限（kit-registry.ts 的预算按变体检），
        # 不是所有变体之和。这里取最大值，避免 4 个变体把预算"加"爆。
        triangles = max(triangles_of(objects) for objects in groups.values())
        budget = KIT_BUDGET[category]
        if triangles > budget:
            # 不静默：超预算的模块导出后会被门禁拦下，这里先喊一声。
            print(f'超出预算 {module_id}: {triangles} > {budget}（{category}）', flush=True)
        bounds = bounds_of(all_objects)
        materials = sorted({slot.material.name for obj in all_objects if obj.type == 'MESH'
                            for slot in obj.material_slots if slot.material})
        folder = out / category / module_id
        folder.mkdir(parents=True, exist_ok=True)
        files = {}
        for variant, objects in sorted(groups.items()):
            target = folder / f'{variant}.glb'
            export_variant(collection.name, objects, target, args.draco)
            files[variant] = str(target.relative_to(out)).replace(os.sep, '/')
        registry['modules'][module_id] = {
            'category': category,
            'fits': fits_of(collection),
            'budget': budget,
            'preview': f'catalog/{module_id}.png',
            'file': files,
            'variants': len(files),
            'triangles': triangles,
            'bounds': bounds,
            'materials': materials,
            'source': collection.name,
        }
        print(json.dumps({'module': module_id, 'category': category, 'variants': len(files),
                          'triangles': triangles, 'budget': budget}), flush=True)

    # 清理陈旧模块：旧导出留下的条目（文件夹已删）会让运行时对 404 发请求并 JSON.parse 失败。
    stale = [module_id for module_id, entry in registry['modules'].items()
             if not any((out / file).exists() for file in entry.get('file', {}).values())]
    for module_id in stale:
        print(f'清理陈旧模块 {module_id}（文件已不存在）', flush=True)
        registry['modules'].pop(module_id, None)

    registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'registry → {registry_path}', flush=True)


if __name__ == '__main__':
    main()