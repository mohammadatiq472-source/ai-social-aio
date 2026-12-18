"""CIVIC 避雨棚 + 遮阳棚组件包 4 件（W-013）：shl_weather_a/b + shl_sun_a/b。

用法（Blender 5.2，**必须串行**：本机可用内存常不足 3 GB，并行必爆）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_civic_shelters.py -- \
        --export world/assets/city/kit

一条命令做完：建 4 件网格（顶点色、零贴图）→ 按 street/ 目录导出 GLB →
registry 只 append shl_* 4 个条目（LF）→ 渲染 catalog 预览。

## 形制依据（通用件，不照抄具体建筑）

铺点量级：`shelter_type=weather_shelter` 159 + `sun_shelter` 102（省域，见
`docs/world/CIVIC清点-2026-12-09.md` §四），OSM 只有类型标签没有尺寸，
全部按公园/市政**标准形制**做通用款（详细依据见 `docs/world/规格-CIVIC设施-棚.md`）：

- `shl_weather_a` 避雨棚（公园款）：3.8×2.4 m 平台 + 4 方钢柱 + 双坡顶（脊沿 X，
  檐 2.50 / 脊 3.00，挑檐至 ±2.15×±1.45）+ 双层皮 + 山墙 + 檐口封板 + 脊帽 +
  4 道檩条（檐下可见）+ 靠背长椅（座面 + 靠背 + 凳腿 + 扶手）+ 4 柱脚墩。
- `shl_weather_b` 避雨棚（现代简约款）：3.2×1.9 m 基座 + 盲道条 + 2 钢柱 +
  单坡悬挑顶（后 2.85 → 前 2.42，厚 0.07）+ 通顶玻璃背板（带 2 玻璃肋）+ 座凳。
- `shl_sun_a` 遮阳棚（张拉膜）：4.2×4.2 m 膜面四角起翘（角 3.30 / 边中 2.92 /
  心 2.72 的鞍形），顶/底各 8 三角表达曲面（任务书：8–12 三角足够），
  4 根 6 段细柱到 3.28 + 膜角连接件 + 中心膜毂 + 柱脚垫。
- `shl_sun_b` 遮阳棚（木格栅）：3.6 m 双柱 + 2 主梁 + 12 条木格栅（百叶，间距 0.28）
  + 2 花箱（箱体 + 土面 + 灌木）。

颜色：钢顶蓝灰 #46586B、钢柱深灰 #565B63、木暖褐 #8A5A34 系、膜米白 #D9D3C4、
盲道黄 #C9A227。全部顶点色（KitMesh.publish → COLOR_0 + CityKit_MatteVertex 材质），
零贴图——kit-gltf.ts 的 materialFor() 见 COLOR_0 即走顶点色材质，所以绝不加 map。

## 结构约定（照 build_civic_facilities.py / kit_mesh.py，W-010 验收框架）

- design 空间 y-up（publish 内部 blender_space 转 Blender z-up）。
- 绕向（面法线 = (B−A)×(C−A)，three.js FrontSide 剔除背面）：
  水平面 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0) 朝 +Y，反排朝 −Y；
  双坡顶外皮/内皮/山墙/檐口的顶点序照抄 build_civic_facilities.pavilion_long（已验收）；
  张拉膜环 θ 递增时 (center, ring[k], ring[k+1]) 法线朝 −Y，(center, ring[k+1], ring[k]) 朝 +Y。
- `KitMesh.surface()` 的面索引是**调用局部索引**，跨调用复用必须以局部索引书写
  （W-010 踩坑：绝对索引会被 start+i 二次偏移）。
- kit_category 显式写 'street'（shl_ 名字里没有类别关键词，靠推断必错）；
  budget 写 W-013 规格值（street 类别默认 500 不适用），放 registry 条目里。
- GLB 落 street/<module>/v1.glb（kit-registry.test.ts：file 必须在 <category>/ 下）。
"""
from __future__ import annotations

import argparse
import json
import math
import shutil
import sys
from pathlib import Path

import bpy
from mathutils import Vector

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from kit_mesh import KitMesh, blender_space  # noqa: E402


# ── 颜色（顶点色，0xRRGGBB）────────────────────────────────────────────
SLAB = 0xB7B3AC           # 平台/基座混凝土
TACTILE = 0xC9A227        # 盲道黄
STEEL = 0x6E747C          # 钢柱（weather_a）
STEEL_DARK = 0x565B63     # 深灰钢（weather_b 柱/玻璃肋、sun_a 柱/连接件）
ROOF = 0x46586B           # 避雨棚蓝灰钢顶
ROOF_UNDERSIDE = 0x39434E # 檐下望板
FASCIA = 0x333E49         # 檐口封板/脊帽
WOOD = 0x8A5A34           # 靠背
WOOD_TOP = 0xA8733F       # 座面（亮一档）
WOOD_DARK = 0x5F3D22      # 凳腿暗部
GLASS = 0xA9BECB          # 玻璃背板
MEMBRANE = 0xD9D3C4       # 张拉膜顶面（米白）
MEMBRANE_UNDERSIDE = 0xB5AFA0  # 膜底面（暗）
STONE_DARK = 0x84817C     # 柱脚垫
WOOD_POST = 0x7A5230      # sun_b 柱
WOOD_BEAM = 0x6B4A28      # sun_b 主梁
WOOD_SLAT = 0x9A6A3C      # sun_b 格栅条
WOOD_PLANTER = 0x5F4126   # 花箱
SOIL = 0x3E2F20           # 花箱土面
SHRUB = 0x47702F          # 灌木


def _cylinder_sides(low, high, segments: int) -> list:
    """侧面四边形（低环在前、高环在后）→ 法线朝外。"""
    return [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
            for k in range(segments)]


def _column(mesh: KitMesh, cx: float, cz: float, radius: float, y0: float, y1: float,
            segments: int, color: int):
    """带圆心偏移的实心圆柱：侧面 + 顶盖（底在地面/被垫块遮住，不封底）。"""
    low = [(cx + radius * math.cos(2 * math.pi * k / segments), y0,
            cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    high = [(cx + radius * math.cos(2 * math.pi * k / segments), y1,
             cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    mesh.surface(low + high, _cylinder_sides(low, high, segments), color)
    mesh.surface(high, [tuple(range(segments - 1, -1, -1))], color)   # 顶盖朝 +Y


# ══ 1. shl_weather_a 避雨棚·公园款（预算 320）════════════════════════════
WEATHER_A_BUDGET = 320

def weather_a_mesh() -> KitMesh:
    """双坡小顶 + 4 柱 + 靠背长椅，目标 258 三角：
    平台 12 + 4 柱 48 + 双坡顶 30 + 檩条 48 + 长椅 48 + 柱脚墩 48 + 扶手 24。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.06, 0.0), (3.8, 0.12, 2.4), SLAB)                     # 平台
    for sx in (-1.6, 1.6):
        for sz in (-0.85, 0.85):
            mesh.box((sx, 0.16, sz), (0.24, 0.08, 0.24), STONE_DARK)       # 柱脚墩
            mesh.box((sx, 1.385, sz), (0.14, 2.53, 0.14), STEEL)           # 柱（顶 2.65 没入顶内皮）
    # 双坡顶（脊沿 X）：外皮 2 + 内皮 2 + 山墙 2 + 檐口 8 + 脊帽 12 = 30（照 pavilion_long）
    xo, zo, ye, yr = 2.15, 1.45, 2.50, 3.00
    xi, zi, ye_i, yr_i = 2.12, 1.42, 2.44, 2.94
    mesh.surface([(-xo, ye, zo), (xo, ye, zo), (xo, yr, 0.0), (-xo, yr, 0.0)],
                 [(0, 1, 2, 3)], ROOF)                                      # +Z 坡外皮
    mesh.surface([(-xo, ye, -zo), (-xo, yr, 0.0), (xo, yr, 0.0), (xo, ye, -zo)],
                 [(0, 1, 2, 3)], ROOF)                                      # −Z 坡外皮
    mesh.surface([(-xi, ye_i, zi), (xi, ye_i, zi), (xi, yr_i, 0.0), (-xi, yr_i, 0.0)],
                 [(0, 3, 2, 1)], ROOF_UNDERSIDE)                            # +Z 坡内皮
    mesh.surface([(-xi, ye_i, -zi), (xi, ye_i, -zi), (xi, yr_i, 0.0), (-xi, yr_i, 0.0)],
                 [(0, 1, 2, 3)], ROOF_UNDERSIDE)                            # −Z 坡内皮
    mesh.surface([(-xo, ye, -zo), (-xo, ye, zo), (-xo, yr, 0.0)], [(0, 1, 2)], FASCIA)   # −X 山墙
    mesh.surface([(xo, ye, zo), (xo, ye, -zo), (xo, yr, 0.0)], [(0, 1, 2)], FASCIA)      # +X 山墙
    mesh.surface([(xo, ye, zo), (-xo, ye, zo), (-xo, ye - 0.08, zo), (xo, ye - 0.08, zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # +Z 檐口
    mesh.surface([(-xo, ye, -zo), (xo, ye, -zo), (xo, ye - 0.08, -zo), (-xo, ye - 0.08, -zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # −Z 檐口
    mesh.surface([(-xo, ye, zo), (-xo, ye, -zo), (-xo, ye - 0.08, -zo), (-xo, ye - 0.08, zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # −X 檐下
    mesh.surface([(xo, ye, -zo), (xo, ye, zo), (xo, ye - 0.08, zo), (xo, ye - 0.08, -zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # +X 檐下
    mesh.box((0.0, yr + 0.03, 0.0), (4.3, 0.06, 0.26), FASCIA)              # 脊帽
    for sz, purlin_y in ((-1.0, 2.548), (-0.4, 2.759), (0.4, 2.759), (1.0, 2.548)):
        # 檩条顶面贴住内皮：内皮 y(z)=2.94−0.3521·|z|（2.94 檐脊、2.44 檐口、跨 1.42）
        mesh.box((0.0, purlin_y, sz), (4.1, 0.08, 0.06), STEEL)             # 檩条 ×4
    mesh.box((0.0, 0.50, -0.88), (3.2, 0.06, 0.38), WOOD_TOP)               # 座面
    mesh.box((0.0, 0.78, -1.10), (3.2, 0.34, 0.05), WOOD)                   # 靠背
    for lx in (-1.3, 1.3):
        mesh.box((lx, 0.295, -0.88), (0.08, 0.35, 0.30), WOOD_DARK)         # 凳腿
        mesh.box((lx, 0.69, -0.86), (0.06, 0.32, 0.34), WOOD)               # 扶手
    return mesh


# ══ 2. shl_weather_b 避雨棚·现代简约款（预算 240）════════════════════════
WEATHER_B_BUDGET = 240

def weather_b_mesh() -> KitMesh:
    """单坡悬挑顶 + 玻璃背板 + 2 柱，目标 156 三角：
    基座 12 + 盲道 12 + 2 柱 24 + 柱脚板 24 + 玻璃 12 + 玻璃肋 24 + 顶 12 + 座凳 36。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.04, 0.0), (3.2, 0.08, 1.9), SLAB)                     # 基座
    mesh.box((0.0, 0.09, 0.55), (2.8, 0.02, 0.30), TACTILE)                # 盲道条
    for sx in (-1.35, 1.35):
        mesh.box((sx, 1.405, -0.55), (0.12, 2.65, 0.12), STEEL_DARK)       # 柱（顶 2.73 没入顶板）
        mesh.box((sx, 0.10, -0.55), (0.22, 0.04, 0.22), STEEL_DARK)        # 柱脚板
    mesh.box((0.0, 1.423, -0.78), (3.0, 2.686, 0.04), GLASS)               # 玻璃背板（顶接顶内皮 2.766）
    for mx in (-0.95, 0.95):
        mesh.box((mx, 1.423, -0.795), (0.05, 2.686, 0.05), STEEL_DARK)     # 玻璃肋
    # 单坡悬挑顶：后高 2.85 → 前低 2.42，厚 0.07，挑出 x ±1.75
    xo, zb, zf, yb, yf, t = 1.75, -0.85, 1.30, 2.85, 2.42, 0.07
    mesh.surface([(-xo, yb, zb), (-xo, yf, zf), (xo, yf, zf), (xo, yb, zb)],
                 [(0, 1, 2, 3)], ROOF)                                      # 顶面（朝上）
    mesh.surface([(-xo, yb - t, zb), (xo, yb - t, zb), (xo, yf - t, zf), (-xo, yf - t, zf)],
                 [(0, 1, 2, 3)], ROOF_UNDERSIDE)                            # 底面（朝下）
    mesh.surface([(-xo, yb - t, zb), (-xo, yb, zb), (xo, yb, zb), (xo, yb - t, zb)],
                 [(0, 1, 2, 3)], FASCIA)                                    # 后檐口（−Z）
    mesh.surface([(xo, yf - t, zf), (xo, yf, zf), (-xo, yf, zf), (-xo, yf - t, zf)],
                 [(0, 1, 2, 3)], FASCIA)                                    # 前檐口（+Z）
    mesh.surface([(-xo, yb, zb), (-xo, yb - t, zb), (-xo, yf - t, zf), (-xo, yf, zf)],
                 [(0, 1, 2, 3)], FASCIA)                                    # −X 侧
    mesh.surface([(xo, yb - t, zb), (xo, yb, zb), (xo, yf, zf), (xo, yf - t, zf)],
                 [(0, 1, 2, 3)], FASCIA)                                    # +X 侧
    mesh.box((0.0, 0.485, -0.28), (2.6, 0.05, 0.36), WOOD_TOP)              # 座凳面
    for lx in (-1.05, 1.05):
        mesh.box((lx, 0.27, -0.28), (0.07, 0.38, 0.28), WOOD_DARK)          # 凳腿
    return mesh


# ══ 3. shl_sun_a 遮阳棚·张拉膜（预算 220）════════════════════════════════
SUN_A_BUDGET = 220

def sun_a_mesh() -> KitMesh:
    """张拉膜四角起翘 + 4 细柱，目标 188 三角：
    膜顶面 8 + 膜底面 8 + 4 细柱 64 + 膜角连接件 48 + 柱脚垫 48 + 中心膜毂 12。"""
    mesh = KitMesh()
    # 鞍形膜面：角 3.30 / 边中 2.92 / 心 2.72；环按 θ 递增排列
    ring = [(2.1, 2.92, 0.0), (2.1, 3.30, 2.1), (0.0, 2.92, 2.1), (-2.1, 3.30, 2.1),
            (-2.1, 2.92, 0.0), (-2.1, 3.30, -2.1), (0.0, 2.92, -2.1), (2.1, 3.30, -2.1)]
    center = (0.0, 2.72, 0.0)
    n = len(ring)
    # θ 递增环：(center, ring[k], ring[k+1]) 朝 −Y → 顶面反排朝 +Y，底面正排朝 −Y
    mesh.surface(ring + [center],
                 [(n, (k + 1) % n, k) for k in range(n)], MEMBRANE)         # 顶面 8 tri
    ring_b = [(x, y - 0.03, z) for x, y, z in ring]
    center_b = (0.0, 2.69, 0.0)
    mesh.surface(ring_b + [center_b],
                 [(n, k, (k + 1) % n) for k in range(n)], MEMBRANE_UNDERSIDE)  # 底面 8 tri
    for sx in (-2.1, 2.1):
        for sz in (-2.1, 2.1):
            _column(mesh, sx, sz, 0.07, 0.0, 3.28, 6, STEEL_DARK)           # 细柱（顶 3.28 贴膜角）
            mesh.box((sx, 0.05, sz), (0.30, 0.10, 0.30), STONE_DARK)        # 柱脚垫
            mesh.box((sx, 3.33, sz), (0.16, 0.10, 0.16), STEEL_DARK)        # 膜角连接件
    mesh.box((0.0, 2.64, 0.0), (0.30, 0.16, 0.30), STEEL_DARK)              # 中心膜毂
    return mesh


# ══ 4. shl_sun_b 遮阳棚·木格栅（预算 280）════════════════════════════════
SUN_B_BUDGET = 280

def sun_b_mesh() -> KitMesh:
    """木格栅顶（百叶）+ 2 柱 + 2 花箱，目标 264 三角：
    2 柱 24 + 2 主梁 24 + 12 格栅 144 + 2 花箱 72。"""
    mesh = KitMesh()
    for sx in (-1.5, 1.5):
        mesh.box((sx, 1.25, 0.0), (0.16, 2.5, 0.16), WOOD_POST)             # 柱（顶 2.5 接主梁底）
    for sz in (-0.85, 0.85):
        mesh.box((0.0, 2.55, sz), (3.6, 0.10, 0.14), WOOD_BEAM)             # 主梁
    for i in range(12):
        mesh.box((-1.54 + i * 0.28, 2.62, 0.0), (0.07, 0.04, 2.3), WOOD_SLAT)  # 格栅条
    for sx in (-1.5, 1.5):
        mesh.box((sx, 0.275, 0.75), (0.72, 0.55, 0.55), WOOD_PLANTER)       # 花箱
        mesh.box((sx, 0.51, 0.75), (0.62, 0.06, 0.45), SOIL)                # 土面
        mesh.box((sx, 0.62, 0.75), (0.44, 0.24, 0.30), SHRUB)               # 灌木
    return mesh


# （组件 id, 规格预算, 构建函数, 粗糙度, 期望 min, 期望 max）——全部 street 类
CIVIC_SHELTERS = (
    ('shl_weather_a', WEATHER_A_BUDGET, weather_a_mesh, 0.75,
     (-2.15, 0.0, -1.45), (2.15, 3.06, 1.45)),
    ('shl_weather_b', WEATHER_B_BUDGET, weather_b_mesh, 0.6,
     (-1.75, 0.0, -0.95), (1.75, 2.85, 1.30)),
    ('shl_sun_a', SUN_A_BUDGET, sun_a_mesh, 0.65,
     (-2.25, 0.0, -2.25), (2.25, 3.38, 2.25)),
    ('shl_sun_b', SUN_B_BUDGET, sun_b_mesh, 0.8,
     (-1.86, 0.0, -1.15), (1.86, 2.64, 1.15)),
)

SHOTS = [
    ('shl_weather_a', 1, (4.8, 3.0, 5.4), (0.0, 1.3, 0.0)),
    ('shl_weather_b', 1, (4.2, 2.6, 4.6), (0.0, 1.2, 0.0)),
    ('shl_sun_a', 1, (6.0, 3.4, 6.4), (0.0, 1.6, 0.0)),
    ('shl_sun_b', 1, (4.8, 2.8, 5.0), (0.0, 1.3, 0.0)),
]


def author_bounds(mesh: bpy.types.Mesh):
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    return ([round(min(axis), 3) for axis in axes], [round(max(axis), 3) for axis in axes])


def export_glb_street(out: Path, module: str, variants=(1,)) -> dict[str, str]:
    """street/<module>/vN.glb（kit-registry.test.ts：file 必须在 category/ 目录下）。"""
    folder = out / 'street' / module
    folder.mkdir(parents=True, exist_ok=True)
    files = {}
    for variant in variants:
        obj = bpy.data.objects[f'{module}__v{variant}']
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        target = folder / f'v{variant}.glb'
        bpy.ops.export_scene.gltf(
            filepath=str(target), export_format='GLB', use_selection=True,
            export_apply=True, export_yup=True,
        )
        files[f'v{variant}'] = f'street/{module}/v{variant}.glb'
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return files


def write_registry(out: Path, entries: dict) -> None:
    """只新增/覆盖 shl_* 条目；其余条目逐字节不动。

    先验证整文件就是 `json.dumps(indent=2, ensure_ascii=False)` 的规范形式——是的话直接
    round-trip（dict 赋值不会移动已有键的位置，新键追加在 modules 末尾）；不是的话退化成
    纯文本插入，绝不重排别人的条目。
    """
    path = out / 'registry.json'
    original = path.read_text(encoding='utf-8')
    registry = json.loads(original)
    if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' == original:
        for module_id, entry in entries.items():
            registry['modules'][module_id] = entry
        # newline=''：Windows 上 write_text 默认会把 \n 翻成 \r\n，registry 必须 LF（W-004 两次踩坑）
        path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                        encoding='utf-8', newline='')
        mode = 'round-trip'
    else:
        if any(key in registry['modules'] for key in entries):
            raise RuntimeError('registry.json 不是规范格式且已存在 shl_* 条目，'
                               '拒绝整文件重写（会动到别人的条目）')
        marker = '\n  }\n}'
        index = original.rindex(marker)
        body = ',\n'.join(
            f'    {json.dumps(key, ensure_ascii=False)}: '
            + json.dumps(value, ensure_ascii=False, indent=2).replace('\n', '\n    ')
            for key, value in entries.items()
        )
        updated = original[:index] + ',\n' + body + original[index:]
        json.loads(updated)
        path.write_text(updated, encoding='utf-8', newline='')  # 同上：registry 必须 LF
        mode = 'textual-insert'
    print(f'registry → {path}（{mode}，新增/覆盖 {sorted(entries)}）', flush=True)


def render_catalog(out: Path, shots) -> None:
    catalog = out / 'catalog'
    catalog.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 16
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('ShelterWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    sun = bpy.data.lights.new('ShelterSun', 'SUN')
    sun.energy = 2.4
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('ShelterSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('ShelterCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 100
    cam = bpy.data.objects.new('ShelterCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam

    for module, variant, position, target in shots:
        for collection in bpy.data.collections:
            if collection.name.startswith('KIT_'):
                collection.hide_render = collection.name != f'KIT_{module}'
        for obj in bpy.data.collections[f'KIT_{module}'].objects:
            obj.hide_render = obj.name != f'{module}__v{variant}'
        cam.location = Vector(blender_space(position, False))
        cam.rotation_euler = (Vector(blender_space(target, False)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(catalog / f'{module}__v{variant}.png')
        bpy.ops.render.render(write_still=True)
        print(f'catalog → {scene.render.filepath}', flush=True)
    for module in {shot[0] for shot in shots}:
        shutil.copyfile(catalog / f'{module}__v1.png', catalog / f'{module}.png')
        print(f'catalog → {catalog / f"{module}.png"}（代表图）', flush=True)


def reset_scene():
    """`--factory-startup` 的默认场景自带一个 2 m 的 Cube / Light / Camera，全部清掉。"""
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for block in (bpy.data.meshes, bpy.data.lights, bpy.data.cameras):
        for item in list(block):
            block.remove(item)


def build_batch(out) -> dict:
    """构建 4 件（各 1 变体，顶点色、无贴图，kit_category 显式 street）。返回 registry 条目。"""
    entries = {}
    for module, budget, builder, roughness, lo, hi in CIVIC_SHELTERS:
        builder().publish(module, 1, 'street', (budget, list(lo), list(hi)),
                          fits='', roughness=roughness)
        obj = bpy.data.objects[f'{module}__v1']
        obj.data.calc_loop_triangles()
        tris = len(obj.data.loop_triangles)
        lo_actual, hi_actual = author_bounds(obj.data)
        entry = {
            'category': 'street',
            'fits': [],
            'budget': budget,
            'preview': f'catalog/{module}.png',
            'variants': 1,
            'triangles': tris,
            'bounds': {'min': lo_actual, 'max': hi_actual},
            'materials': [slot.material.name for slot in obj.material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        if out is not None:
            entry['file'] = export_glb_street(out, module, (1,))
        entries[module] = entry
        print(f'{module}: triangles {tris}/{budget}, bounds {lo_actual}..{hi_actual}', flush=True)
    return entries


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None,
                        help='kit 根目录；给了就导出 GLB + 写 registry + 渲染预览')
    parser.add_argument('--no-catalog', action='store_true', help='跳过 catalog 预览渲染（只导出）')
    args = parser.parse_args(argv)
    out = args.export
    if out is not None and not out.is_absolute():
        out = ROOT / out

    reset_scene()
    entries = build_batch(out)

    if out is None:
        print('未给 --export：只建集合，不导出。', flush=True)
        return

    write_registry(out, entries)
    if not args.no_catalog:
        render_catalog(out, SHOTS)

    print(json.dumps({'civicShelterTriangles': {name: e['triangles'] for name, e in entries.items()}},
                     ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
