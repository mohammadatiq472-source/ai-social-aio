"""平安金融中心地标专用件（T-068）：lm_pafc_pillar / lm_pafc_taper / lm_pafc_mullion / lm_pafc_spire。

用法（Blender 4.5，本机 /d/blender_portable/blender.exe）：

    # 只建集合并渲染整塔预览（正面 / 3/4 / 仰视 → tmp/agents/T-068/）
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_landmark_pafc.py -- --render

    # 建集合 + 导出 GLB + 登记 registry（只新增 lm_pafc_ 条目）+ 渲染
    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_landmark_pafc.py -- \
        --export world/assets/city/kit --render

约定（与 build_tower.py 相同，因为要和 tw_ 件拼在一栋楼里）：
- 作者坐标 = glTF 坐标（X 右、Y 上、**正面 -Z**）；`new_mesh()` 再换成 Blender (x, -z → -Y, y → Z)；
  导出 yup 后挑出几何落在 glTF +Z，与 `tower-kit.ts` 的「模块本地 +Z 对准外法线」一致。
- 锚点在底面中心，尺寸用米，单材质 + 顶点色；landmark 预算 40 万三角/件（实际 60–160）。
- 整塔预览读 `landmark/pafc/recipe.json`，用 **build_tower.py 的同一批函数**拼装（幕墙/裙楼/设备带），
  摆放规则与 `world/src/city/landmark-recipe.ts` 一一对应；这里只为画三张图，不产出运行时文件。
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

KIT_DIR = Path(__file__).resolve().parent
if str(KIT_DIR) not in sys.path:
    sys.path.insert(0, str(KIT_DIR))

import build_tower  # noqa: E402 —— 同目录；复用 KitMesh/new_mesh/幕墙件，保证和 tw_ 同一套几何

KitMesh = build_tower.KitMesh
add_translated = build_tower.add_translated
matte_material = build_tower.matte_material
new_mesh = build_tower.new_mesh

BAY = 3.6
FLOOR = 4.2
BUDGET = 400_000
LM_FITS = 'landmark'

SILVER = 0xC9CED4        # 不锈钢巨柱
SILVER_DARK = 0x9AA1A8   # 柱面凹槽 / 拼缝
GLASS = 0x5A6B7A         # 与 tw_curtain 同一块蓝灰玻璃
GLASS_DARK = 0x46545F
FRAME = 0xC9CCD0


def render_targets(folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    return folder


# ── 三件地标专用件（作者坐标，正面 -Z）────────────────────────────────

def orient_outward(mesh: KitMesh, first_face: int, first_vert: int):
    """手写面片的绕序不可靠：对给定区间按"面法线背离本批顶点质心"统一翻正（凸体足够）。"""
    points = mesh.verts[first_vert:]
    if not points:
        return
    center = tuple(sum(point[axis] for point in points) / len(points) for axis in range(3))
    for index in range(first_face, len(mesh.faces)):
        face = mesh.faces[index]
        a, b, c = (mesh.verts[face[0]], mesh.verts[face[1]], mesh.verts[face[2]])
        u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
        v = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
        normal = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        middle = tuple(sum(mesh.verts[i][axis] for i in face) / len(face) - center[axis] for axis in range(3))
        if sum(normal[axis] * middle[axis] for axis in range(3)) < 0:
            mesh.faces[index] = tuple(reversed(face))


def prism_x(mesh: KitMesh, section, x0, x1, color):
    """把 (y, z) 截面沿 X 拉伸成实体：4 个侧面 + 两端封口。"""
    count = len(section)
    first_vert, first_face = len(mesh.verts), len(mesh.faces)
    start = len(mesh.verts)
    for x in (x0, x1):
        mesh.verts.extend((x, y, z) for y, z in section)
    mesh.colors.extend([color] * (count * 2))
    faces = []
    for index in range(count):
        nxt = (index + 1) % count
        faces.append((start + index, start + nxt, start + count + nxt, start + count + index))
    faces.append(tuple(start + index for index in range(count)))
    faces.append(tuple(start + count + index for index in reversed(range(count))))
    mesh.faces.extend(faces)
    orient_outward(mesh, first_face, first_vert)


def pillar() -> KitMesh:
    """3.6×3.6 切角不锈钢巨柱的一段（一层高）；柱面凹槽与楼层拼缝朝外（-Z）。"""
    mesh = KitMesh()
    half, chamfer = 1.8, 0.5
    ring = [(-half + chamfer, -half), (half - chamfer, -half), (half, -half + chamfer), (half, half - chamfer),
            (half - chamfer, half), (-half + chamfer, half), (-half, half - chamfer), (-half, -half + chamfer)]
    # 第 0 条边是正面（z=-half）：换成深一档的银灰，读得出柱子的竖向分面。
    mesh.prism(ring, 0.0, FLOOR, SILVER, {0: SILVER_DARK})
    mesh.box((0, 0.30, -1.80), (1.0, 0.60, 0.06), SILVER_DARK)
    mesh.box((0, FLOOR - 0.10, 0.0), (3.66, 0.20, 3.66), FRAME)
    return mesh


def taper() -> KitMesh:
    """收分转换段（一个开间宽）：上段墙皮在 z=0，楔形底面伸到下一段外墙（z=-3.6）。"""
    mesh = KitMesh()
    # (y, z) 截面：外斜面 0→4.2 从 -3.6 收到 -0.35，内面几乎是竖的（-0.75 → -0.05）。
    prism_x(mesh, [(0.0, -3.6), (0.0, -0.75), (FLOOR, -0.05), (FLOOR, -0.45)], -1.8, 1.8, GLASS)
    mesh.box((0, 0.16, -3.46), (3.6, 0.32, 0.28), FRAME)
    mesh.box((0, FLOOR - 0.12, -0.24), (3.6, 0.24, 0.5), FRAME)
    return mesh


def mullion() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0, FLOOR / 2, -0.18), (0.12, FLOOR, 0.24), FRAME)
    return mesh


def spire(base_width: float = 43.2) -> KitMesh:
    """塔冠：约 50m 高的四段收分棱台，顶宽收至 1.5m。"""
    mesh = KitMesh()

    def frustum(y0, y1, w0, w1, color):
        first_vert, first_face = len(mesh.verts), len(mesh.faces)
        start = len(mesh.verts)
        for y, w in ((y0, w0 / 2), (y1, w1 / 2)):
            mesh.verts.extend([(-w, y, -w), (w, y, -w), (w, y, w), (-w, y, w)])
        mesh.colors.extend([color] * 8)
        for index in range(4):
            nxt = (index + 1) % 4
            mesh.faces.append((start + index, start + nxt, start + 4 + nxt, start + 4 + index))
        mesh.faces.append((start + 4, start + 5, start + 6, start + 7))
        mesh.faces.append((start, start + 3, start + 2, start + 1))
        orient_outward(mesh, first_face, first_vert)

    stages = ((0.0, 7.0, base_width, base_width * 0.965), (7.0, 30.0, base_width * 0.965, base_width * 0.48),
              (30.0, 43.0, base_width * 0.48, base_width * 0.15), (43.0, 50.0, base_width * 0.15, 1.5))
    for y0, y1, w0, w1 in stages:
        frustum(y0, y1, w0, w1, GLASS_DARK if y0 < 30 else FRAME)
        if y1 < 50:
            mesh.box((0, y1, 0), (w1 + 0.5, 0.4, w1 + 0.5), FRAME)
    return mesh


MODULES = {
    'lm_pafc_pillar': pillar,
    'lm_pafc_taper': taper,
    'lm_pafc_mullion': mullion,
    'lm_pafc_spire': spire,
}


def publish(module: str, mesh: KitMesh):
    name = f'{module}__v1'
    if name in bpy.data.objects:
        raise ValueError(f'{name} 已存在；请在全新的 Blender 场景里构建')
    blender = new_mesh(mesh, name)
    blender.materials.append(matte_material())
    collection_name = f'KIT_{module}'
    collection = bpy.data.collections.get(collection_name)
    if collection is None:
        collection = bpy.data.collections.new(collection_name)
        bpy.context.scene.collection.children.link(collection)
    collection['kit_category'] = 'landmark'
    collection['kit_fits'] = LM_FITS
    collection.objects.link(bpy.data.objects.new(name, blender))
    blender.calc_loop_triangles()
    triangles = len(blender.loop_triangles)
    if triangles > BUDGET:
        raise ValueError(f'{name}: {triangles} 三角超过 landmark 预算 {BUDGET}')
    # registry 的 bounds 与 export_kit.py 同一口径（Blender 坐标：X 宽 / Y 进深 / Z 高），
    # 这样挂载时与 tw_ 件用同一套轴解释。
    axes = list(zip(*[(x, -z, y) for x, y, z in mesh.verts]))
    bounds = {'min': [round(min(axis), 3) for axis in axes], 'max': [round(max(axis), 3) for axis in axes]}
    print(f'{name}: triangles {triangles}/{BUDGET}, bounds {bounds["min"]}..{bounds["max"]}', flush=True)
    return triangles, bounds


def export(out: Path, modules: dict[str, dict]):
    """导出到 landmark/pafc/<module>/v1.glb 并更新 registry（只写 lm_pafc_ 条目）。"""
    registry_path = out / 'registry.json'
    registry = json.loads(registry_path.read_text(encoding='utf-8'))
    before = set(registry['modules'])
    for module, info in modules.items():
        collection = bpy.data.collections[f'KIT_{module}']
        objects = [obj for obj in collection.objects if obj.type == 'MESH']
        bpy.ops.object.select_all(action='DESELECT')
        for obj in objects:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = objects[0]
        folder = out / 'landmark' / 'pafc' / module
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / 'v1.glb'
        bpy.ops.export_scene.gltf(
            filepath=str(target), export_format='GLB', use_selection=True,
            export_apply=True, export_yup=True,
        )
        registry['modules'][module] = {
            'category': 'landmark',
            'fits': ['landmark'],
            'budget': BUDGET,
            'preview': f'catalog/{module}.png',
            # 任务写域要求落在 landmark/pafc/；类别目录前缀（landmark/）也保留，
            # 这样 kit-registry 的「file 以 category/ 开头」契约不用放宽。
            'file': {'v1': f'landmark/pafc/{module}/v1.glb'},
            'variants': 1,
            'triangles': info['triangles'],
            'bounds': info['bounds'],
            'materials': ['CityTower_MatteVertex'],
            'source': f'KIT_{module}',
        }
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    removed = before - set(registry['modules'])
    if removed:
        raise RuntimeError(f'registry 条目被删了：{sorted(removed)}（本任务只许新增 lm_pafc_）')
    registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'registry → {registry_path}（新增 {len(modules)} 条，删除 0）', flush=True)


# ── 整塔预览（读 recipe.json，摆放规则对齐 landmark-recipe.ts）────────

def load_recipe(root: Path) -> dict:
    path = root / 'world/assets/city/kit/landmark/pafc/recipe.json'
    return json.loads(path.read_text(encoding='utf-8'))


def piece_of(recipe: dict, key: str) -> KitMesh:
    """按模块 id 取一份几何：地标件本地建，通用件复用 build_tower 的函数。"""
    family, variant = key.rsplit('#', 1)
    if family == 'lm_pafc_pillar':
        return pillar()
    if family == 'lm_pafc_taper':
        return taper()
    if family == 'lm_pafc_mullion':
        return mullion()
    if family == 'lm_pafc_spire':
        return spire(recipe['crown']['baseWidth'])
    number = int(variant[1:])
    if family == 'tw_curtain':
        return build_tower.curtain(number)
    if family == 'tw_spandrel':
        return build_tower.spandrel(number)
    if family == 'tw_lobby':
        return build_tower.lobby(number)
    if family == 'tw_setback':
        return build_tower.setback(number)
    if family == 'tw_parapet':
        return build_tower.parapet(number)
    raise ValueError(f'预览不认识模块 {key}')


def assemble(recipe: dict) -> tuple[KitMesh, float]:
    """runtime 坐标（X/Z 平面、Y 高、+Z 外法线）→ 作者坐标（translation 取反 X/Z，yaw 不变）。"""
    bay = recipe['bay']
    floor = recipe['floor']
    corner = recipe['corner']
    band = recipe.get('band')
    sides = ((0, 1, 1, 0), (0, -1, -1, 0), (1, 0, 0, -1), (-1, 0, 0, 1))
    tower = KitMesh()
    cache: dict[str, KitMesh] = {}
    count = 0

    def put(key: str, along_side: int, distance: float, along: float, y: float, scale_x: float = 1.0):
        nonlocal count
        side = sides[along_side]
        x = side[0] * distance + side[2] * along
        z = side[1] * distance + side[3] * along
        yaw = math.atan2(side[0], side[1])
        if key not in cache:
            cache[key] = piece_of(recipe, key)
        matrix = Matrix.Translation(Vector((-x, y, -z))) @ Matrix.Rotation(yaw, 4, 'Y') @ Matrix.Scale(scale_x, 4, Vector((1, 0, 0)))
        start = len(tower.verts)
        tower.verts.extend(tuple(matrix @ Vector(v)) for v in cache[key].verts)
        tower.colors.extend(cache[key].colors)
        tower.faces.extend(tuple(start + i for i in face) for face in cache[key].faces)
        count += 1

    def corner_line(y: float):
        distance = base_width / 2
        along = base_width / 2 - corner['size'] / 2
        key = f"{corner['module']}#{corner['variant']}"
        for side in range(4):
            for sign in (-1, 1):
                put(key, side, distance, sign * along, y)

    widths = [(tier['bays'] + 1) * bay for tier in recipe['tiers']]
    base_width = widths[0]
    podium_width = base_width + bay * 2
    y = 0.0
    # 裙楼外扩一个开间；塔身巨柱仍留在塔身角点。
    lobby_length = podium_width - corner['size']
    lobby_count = max(1, round(lobby_length / (bay * 2)))
    lobby_step = lobby_length / lobby_count
    lobby_key = f"{recipe['lobby']['module']}#{recipe['lobby']['variant']}"
    for _ in range(0, recipe['lobby']['floors'], 2):
        for side in range(4):
            for index in range(lobby_count):
                put(lobby_key, side, podium_width / 2, (index - (lobby_count - 1) / 2) * lobby_step, y)
        corner_line(y)
        corner_line(y + floor)
        y += floor * 2

    floors = 0
    for tier_index, tier in enumerate(recipe['tiers']):
        bottom_width = widths[tier_index]
        top_width = (tier['topBays'] + 1) * bay
        for level in range(tier['floors']):
            width = bottom_width + (top_width - bottom_width) * level / max(1, tier['floors'] - 1)
            use_band = band and (floors + 1) % band['every'] == 0
            key = (f"{band['module']}#{band['variant']}" if use_band
                   else f"{tier['facade']['module']}#{tier['facade']['variant']}")
            for side in range(4):
                for index in range(tier['bays']):
                    along = -width / 2 + width / tier['bays'] * (index + 0.5)
                    put(key, side, width / 2, along, y, scale_x=width / bottom_width)
                mullion_key = f"{recipe['mullion']['module']}#{recipe['mullion']['variant']}"
                for index in range(tier['bays'] + 1):
                    along = -width / 2 + width / tier['bays'] * index
                    put(mullion_key, side, width / 2 + 0.09, along, y)
            corner_line(y)
            y += floor
            floors += 1

    # 塔冠肩部：楔形件贴着塔冠外皮摆，底面外张到塔身外皮（宽度差正好一个开间）。
    crown = recipe['crown']
    shoulder_width = (recipe['tiers'][-1]['topBays'] + 1) * bay
    if crown['baseWidth'] < shoulder_width:
        taper_key = f"{recipe['taper']['module']}#{recipe['taper']['variant']}"
        crown_half = crown['baseWidth'] / 2
        bays = round(crown['baseWidth'] / bay) - 1
        for side in range(4):
            for index in range(bays):
                put(taper_key, side, crown_half, -crown_half + bay / 2 + bay * index, y)
        corner_line(y)
        y += floor

    add_translated(tower, piece_of(recipe, f"{crown['module']}#{crown['variant']}"), (0, y, 0))
    count += 1
    height = y + crown['height']
    print(f'preview assembly: {count} pieces, height {height:.1f}m', flush=True)
    return tower, height


def render_previews(root: Path):
    recipe = load_recipe(root)
    tower, height = assemble(recipe)
    folder = render_targets(root / 'tmp/agents/T-068')
    build_tower._setup_scene((1100, 1400))
    build_tower._render(tower, 'PafcTower')
    cam = bpy.context.scene.camera
    cam.data.clip_end = 8000
    shots = (
        ('front', 22, Vector((0, -430, 275)), Vector((0, 0, height * 0.5))),
        ('three-quarter', 22, Vector((-360, -400, 330)), Vector((0, 0, height * 0.5))),
        ('looking-up', 12, Vector((30, -170, 1.7)), Vector((0, 0, 220))),
    )
    for name, lens, position, target in shots:
        cam.data.lens = lens
        cam.location = position
        cam.rotation_euler = (target - position).to_track_quat('-Z', 'Y').to_euler()
        bpy.context.scene.render.filepath = str(folder / f'{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'render → {bpy.context.scene.render.filepath}', flush=True)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None)
    parser.add_argument('--render', action='store_true')
    args = parser.parse_args(argv)

    modules = {}
    for module, build in MODULES.items():
        triangles, bounds = publish(module, build())
        modules[module] = {'triangles': triangles, 'bounds': bounds}
    print(json.dumps({'modules': {k: v['triangles'] for k, v in modules.items()}}, ensure_ascii=False), flush=True)
    if args.export:
        export(args.export, modules)
    if args.render:
        render_previews(Path(__file__).resolve().parents[4])


if __name__ == '__main__':
    main()