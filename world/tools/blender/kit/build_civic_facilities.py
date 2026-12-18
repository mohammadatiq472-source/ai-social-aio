"""CIVIC 亭子 + 公厕组件包 8 件（W-010）：gzb_* 四件 + tol_* 四件。

用法（Blender 5.2，**必须串行**：本机内存余量小，并行必爆）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_civic_facilities.py -- \
        --export world/assets/city/kit

一条命令做完：建 8 件网格（顶点色、零贴图）→ 按 street/ 目录导出 GLB →
registry 只 append gzb_*/tol_* 8 个条目（LF）→ 渲染 catalog 预览。

## 形制依据（通用件，不照抄具体建筑）

铺点量级：gazebo 796 + pavilion 247 + picnic_shelter 416 + toilets 5,061（省域），
所以全部按中式园林/市政**标准形制**做通用款：

- 六角亭：台基六角 R 2.3 m（对边距约 4.0 m），6 根圆柱（8 段，φ0.34 m，高 2.6 m），
  柱头六角环形枋，内侧连续环形座凳（深 0.6 m）+ 矮栏背，
  六角攒尖顶：檐口挑出至 R 2.75（挑檐约 1.0 m，典型 0.8–1.2 m）+ 宝顶。
- 四角亭：台基 3.4 m 见方，4 方柱 0.26 m，方锥顶挑出至半宽 2.1（挑檐 0.67 m）+ 宝顶。
- 长廊亭：8 m 通长、进深 2.2 m，双排 5 柱（柱距 1.6 m），坡屋顶（檐 2.95 / 脊 3.6），
  两侧美人靠（座凳 + 竖棂 + 顶扶手）。
- 野餐棚：4.8×3.6 m，6 根方钢柱，单坡平顶（2.85 → 2.55，坡约 1:13），2 张野餐桌。
- 公厕 A：矩形体量 5.6×2.4×2.7 m，3 门 + 男女标识牌 + 高窗 + 挑檐雨棚 +
  无障碍坡道（升 0.15 m / 跑 1.8 m = 1:12，符合 GB 50763 / CJJ 14 上限）。
- 公厕 B：L 形（5.0 m + 2.4 m 两翼），平屋顶 + 屋顶绿化（种植带 + 灌木 + 女儿墙）。
- 指示牌：立柱 + 蓝底牌（GB/T 10001 公共信息图形符号的蓝底白字惯例）+ 两道白色字带。
- 通风格栅：0.42 m 方柱 + 挑帽 + 3 道百叶（公厕屋面通风立管通用做法）。

颜色：柱朱红（中式亭通用）、瓦青灰、木暖褐、公厕米白/灰绿、牌蓝 #1E60AA。
全部顶点色（KitMesh.publish → COLOR_0 + CityKit_MatteVertex 材质），零贴图——
kit-gltf.ts 的 materialFor() 见 COLOR_0 即走顶点色材质，所以绝不加 map。

## 结构约定（照 build_zsml.py / kit_mesh.py）

- design 空间 y-up（publish 内部 blender_space 转 Blender z-up）。
- 绕向（面法线 = (B−A)×(C−A)，three.js FrontSide 剔除背面）：
  +Y 水平面 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)；−Y 相反；
  θ 递增圆环多边形法线朝 −Y，反排朝 +Y；
  圆柱侧面 (k_low, k_high, k1_high, k1_low) 法线朝外，环内壁反排朝内；
  锥顶外皮 (v_k, apex, v_k1)，内皮 (v_k, v_k1, apex2)；
  环形顶面 (内 k, 内 k1, 外 k1, 外 k) 朝 +Y，环形底面 (外 k, 外 k1, 内 k1, 内 k) 朝 −Y。
- kit_category 显式写 'street'（gzb/tol 名字里没有类别关键词，靠推断必错）；
  budget 一律写 W-010 规格值（street 类别默认 500 不适用），放 registry 条目里。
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
STONE = 0x9A9690          # 台基
STONE_DARK = 0x84817C     # 台基侧/柱础/踏步
PILLAR_RED = 0x9E3B25     # 朱红柱（中式亭通用）
WOOD = 0x8A5A34           # 梁/座凳/栏杆
WOOD_TOP = 0xA8733F       # 座面（亮一档）
WOOD_DARK = 0x5F3D22      # 底面暗部
ROOF_TILE = 0x3E4652      # 青灰瓦
ROOF_UNDERSIDE = 0x333A44 # 檐下望板（暗）
FASCIA = 0x2F3540         # 檐口封板/脊
FINIAL = 0x39404B         # 宝顶
STEEL = 0x6E747C          # 钢柱（野餐棚/牌）
ROOF_METAL = 0x5A6570     # 野餐棚金属顶
CONCRETE = 0xC5C3BE       # 混凝土压顶/雨棚
WALL_A = 0xDDD8CE         # 公厕 A 米白外墙
WALL_B = 0x8E9B7C         # 公厕 B 灰绿外墙（景区款）
DOOR_DARK = 0x3A4046      # 门
GLASS = 0xA9BECB          # 高窗
SIGN_WHITE = 0xF5F5F3     # 牌面白（字带）
SIGN_BLUE = 0x1E60AA      # 公厕牌蓝底
GRASS = 0x5C8A44          # 屋顶绿化草坪
SHRUB = 0x47702F          # 屋顶灌木
VENT_LOUVER = 0x4A4741    # 通风格栅百叶
RAMP_STONE = 0xB0ACA4     # 坡道面


# ── 小工具（与 build_zsml.py 同一套绕向约定）──────────────────────────
def _ring(radius: float, y: float, segments: int) -> list:
    """水平圆环顶点（design 空间 y-up）；θ 递增排列的多边形法线朝 −Y。"""
    return [(radius * math.cos(2 * math.pi * k / segments), y,
             radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]


def _cylinder_sides(low, high, segments: int) -> list:
    """侧面四边形（低环在前、高环在后）→ 法线朝外（锥台同样成立）。"""
    return [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
            for k in range(segments)]


def _annulus_top(inner_start: int, outer_start: int, segments: int) -> list:
    """环形水平面，顶点序 = 内环…外环… → 朝 +Y。"""
    return [(inner_start + k, inner_start + (k + 1) % segments,
             outer_start + (k + 1) % segments, outer_start + k) for k in range(segments)]


def _annulus_bottom(outer_start: int, inner_start: int, segments: int) -> list:
    """环形水平面，顶点序 = 外环…内环… → 朝 −Y。"""
    return [(outer_start + k, outer_start + (k + 1) % segments,
             inner_start + (k + 1) % segments, inner_start + k) for k in range(segments)]


def _prism(mesh: KitMesh, radius: float, y0: float, y1: float, segments: int,
           side_color: int, top_color: int | None = None, bottom_color: int | None = None):
    """实心棱柱/锥台（柱/台基/宝顶）：侧面 + 可选底盖 + 可选顶盖。"""
    low = _ring(radius, y0, segments)
    high = _ring(radius, y1, segments)
    mesh.surface(low + high, _cylinder_sides(low, high, segments), side_color)
    if bottom_color is not None:
        mesh.surface(low, [tuple(range(segments))], bottom_color)              # 朝 −Y
    if top_color is not None:
        mesh.surface(high, [tuple(range(segments - 1, -1, -1))], top_color)    # 朝 +Y


def _ring_beam(mesh: KitMesh, r_out: float, r_in: float, y0: float, y1: float,
               segments: int, side_color: int, top_color: int, bottom_color: int):
    """环形梁/座凳：外壁 + 内壁 + 顶环 + 底环。顶点序 = 外低(0..n) 外高(n..2n) 内低(2n..3n) 内高(3n..4n)。"""
    n = segments
    outer = _ring(r_out, y0, segments) + _ring(r_out, y1, segments)
    inner = _ring(r_in, y0, segments) + _ring(r_in, y1, segments)
    mesh.surface(outer, [(k, n + k, n + (k + 1) % n, (k + 1) % n) for k in range(n)], side_color)
    # 内壁：面索引必须写本调用自己的局部索引（0..2n-1）；写绝对索引会被 surface() 再偏移一次，
    # 指到下一个 surface 调用的顶点（= 顶环坐标），结果是顶环被复制、内壁丢失（本次踩坑）。
    mesh.surface(inner, [(k, (k + 1) % n, n + (k + 1) % n, n + k) for k in range(n)], side_color)
    mesh.surface(_ring(r_in, y1, segments) + _ring(r_out, y1, segments),
                 _annulus_top(0, n, segments), top_color)
    mesh.surface(_ring(r_out, y0, segments) + _ring(r_in, y0, segments),
                 _annulus_bottom(0, n, segments), bottom_color)


def _pyramid_outer(mesh: KitMesh, base_pts: list, apex: tuple, color: int):
    """锥顶外皮 (v_k, apex, v_k1) → 法线朝外朝上。"""
    n = len(base_pts)
    mesh.surface(base_pts + [apex], [(k, n, (k + 1) % n) for k in range(n)], color)


def _pyramid_inner(mesh: KitMesh, inner_pts: list, inner_apex: tuple, color: int):
    """锥顶内皮 (v_k, v_k1, apex2) → 法线朝内朝下（亭内抬头能看见檐下望板）。"""
    n = len(inner_pts)
    mesh.surface(inner_pts + [inner_apex], [(k, (k + 1) % n, n) for k in range(n)], color)


def _fascia_band(mesh: KitMesh, base_pts: list, y_top: float, y_bottom: float, color: int):
    """檐口竖向封板：上环 = base_pts（y_top），下环同 xy、y_bottom → 面朝外。"""
    n = len(base_pts)
    top = [(x, y_top, z) for x, _, z in base_pts]
    bottom = [(x, y_bottom, z) for x, _, z in base_pts]
    mesh.surface(top + bottom, [(k, (k + 1) % n, n + (k + 1) % n, n + k) for k in range(n)], color)


def _finial(mesh: KitMesh, y0: float, y1: float, color: int):
    """宝顶：6 段锥台（r 0.14 → 0.09）+ 顶盖，16 三角。"""
    low = _ring(0.14, y0, 6)
    high = _ring(0.09, y1, 6)
    mesh.surface(low + high, _cylinder_sides(low, high, 6), color)
    mesh.surface(high, [tuple(range(5, -1, -1))], color)


# ══ 1. gzb_gazebo_hex 六角亭（预算 600）══════════════════════════════════
HEX_BUDGET = 600

def gazebo_hex_mesh() -> KitMesh:
    """六角攒尖亭，目标 336 三角：
    台基 20 + 6 柱 132 + 环枋 48 + 座凳环 48 + 矮栏环 48 + 攒尖顶 24 + 宝顶 16。"""
    mesh = KitMesh()
    _prism(mesh, 2.3, 0.0, 0.4, 6, STONE_DARK, STONE, STONE_DARK)          # 台基
    for k in range(6):                                                     # 6 根圆柱（8 段）
        a = 2 * math.pi * k / 6
        cx, cz = 1.75 * math.cos(a), 1.75 * math.sin(a)
        col = KitMesh()
        _prism(col, 0.17, 0.4, 3.0, 8, PILLAR_RED, PILLAR_RED)
        start = len(mesh.vertices)                                          # 平移并入主 mesh
        mesh.vertices.extend([(x + cx, y, z + cz) for x, y, z in col.vertices])
        mesh.faces.extend(tuple(start + i for i in f) for f in col.faces)
        mesh.colors.extend(col.colors)
        mesh.normals.extend(col.normals)
    _ring_beam(mesh, 2.05, 1.45, 2.82, 3.0, 6, PILLAR_RED, WOOD, WOOD_DARK)   # 环形枋
    _ring_beam(mesh, 2.0, 1.4, 0.40, 0.46, 6, WOOD, WOOD_TOP, WOOD_DARK)      # 座凳环
    _ring_beam(mesh, 1.98, 1.86, 0.50, 0.95, 6, PILLAR_RED, WOOD, WOOD_DARK)  # 矮栏背
    base = _ring(2.75, 3.0, 6)
    _pyramid_outer(mesh, base, (0.0, 4.3, 0.0), ROOF_TILE)                     # 攒尖顶外皮
    _pyramid_inner(mesh, _ring(2.72, 2.95, 6), (0.0, 4.25, 0.0), ROOF_UNDERSIDE)  # 内皮
    _fascia_band(mesh, base, 3.0, 2.94, FASCIA)                                # 檐口封板
    _finial(mesh, 4.15, 4.5, FINIAL)                                           # 宝顶
    return mesh


# ══ 2. gzb_gazebo_square 四角亭（预算 500）════════════════════════════════
SQUARE_BUDGET = 500

def gazebo_square_mesh() -> KitMesh:
    """四角方锥亭，目标 236 三角：台基 12 + 柱础 48 + 4 柱 48 + 枋 48 + 座凳 48
    + 方锥顶（外 4 + 内 4 + 檐口 8）16 + 宝顶 16。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.2, 0.0), (3.4, 0.4, 3.4), STONE)                       # 台基
    for sx in (-1.3, 1.3):
        for sz in (-1.3, 1.3):
            mesh.box((sx, 0.46, sz), (0.36, 0.12, 0.36), STONE_DARK)        # 柱础
            mesh.box((sx, 1.86, sz), (0.26, 2.68, 0.26), PILLAR_RED)        # 柱（顶=屋顶基 3.2）
    for sz in (-1.3, 1.3):
        mesh.box((0.0, 3.01, sz), (2.92, 0.18, 0.16), WOOD)                 # 枋（X 向）
    for sx in (-1.3, 1.3):
        mesh.box((sx, 3.01, 0.0), (0.16, 0.18, 2.92), WOOD)                 # 枋（Z 向）
    for sz in (-0.95, 0.95):
        mesh.box((0.0, 0.525, sz), (1.9, 0.25, 0.42), WOOD)                 # 座凳（X 向）
    for sx in (-0.95, 0.95):
        mesh.box((sx, 0.525, 0.0), (0.42, 0.25, 1.9), WOOD)                 # 座凳（Z 向）
    # 方锥顶：外皮 4 三角 + 内皮 4 三角 + 檐口封板 4 四边形（绕向按方形环逐边硬编码）
    half, half_i = 2.1, 2.06
    v = [(-half, 3.2, -half), (half, 3.2, -half), (half, 3.2, half), (-half, 3.2, half)]
    vi = [(-half_i, 3.16, -half_i), (half_i, 3.16, -half_i),
          (half_i, 3.16, half_i), (-half_i, 3.16, half_i)]
    apex, apex_i = (0.0, 4.2, 0.0), (0.0, 4.15, 0.0)
    mesh.surface(v + [apex], [(1, 0, 4), (3, 2, 4), (2, 1, 4), (0, 3, 4)], ROOF_TILE)
    mesh.surface(vi + [apex_i], [(0, 1, 4), (1, 2, 4), (2, 3, 4), (3, 0, 4)], ROOF_UNDERSIDE)
    band_top = [(x, 3.2, z) for x, _, z in v]
    band_bot = [(x, 3.14, z) for x, _, z in v]
    mesh.surface(band_top + band_bot,
                 [(0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)], FASCIA)
    _finial(mesh, 4.18, 4.5, FINIAL)                                        # 宝顶
    return mesh


# ══ 3. gzb_pavilion_long 长廊亭（预算 800）════════════════════════════════
PAVILION_BUDGET = 800

def pavilion_long_mesh() -> KitMesh:
    """长廊亭（pavilion），目标 666 三角：台基 12 + 10 柱 120 + 10 柱础 120 + 枋 48
    + 美人靠座凳 96 + 顶扶手 24 + 竖棂 216 + 坡屋顶 30。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.075, 0.0), (8.6, 0.15, 3.0), STONE)                    # 台基
    for x in (-3.2, -1.6, 0.0, 1.6, 3.2):                                   # 双排 5 柱
        for sz in (-1.1, 1.1):
            mesh.box((x, 0.21, sz), (0.3, 0.12, 0.3), STONE_DARK)           # 柱础
            mesh.box((x, 1.57, sz), (0.2, 2.6, 0.2), PILLAR_RED)            # 柱
    for sz in (-1.1, 1.1):
        mesh.box((0.0, 2.96, sz), (7.6, 0.18, 0.14), WOOD)                  # 枋（长向）
    for sx in (-3.7, 3.7):
        mesh.box((sx, 2.96, 0.0), (0.14, 0.18, 2.34), WOOD)                 # 枋（端头）
    for cx, w in ((-2.4, 1.34), (-0.8, 1.34), (0.8, 1.34), (2.4, 1.34)):    # 座凳（每跨一段）
        for sz in (-0.92, 0.92):
            mesh.box((cx, 0.62, sz), (w, 0.06, 0.3), WOOD_TOP)
    for sz in (-0.98, 0.98):
        mesh.box((0.0, 1.02, sz), (7.4, 0.07, 0.09), WOOD)                  # 顶扶手
        for i in range(9):                                                  # 竖棂 9 × 2 侧
            mesh.box((-3.2 + i * 0.8, 0.825, sz), (0.05, 0.34, 0.05), WOOD)
    # 坡屋顶（脊沿 X）：外皮 2 坡 + 内皮 2 坡 + 山墙 2 三角 + 檐口封板 4 + 脊条
    xo, zo, ye, yr = 4.5, 1.85, 2.95, 3.6
    xi, zi, ye_i, yr_i = 4.45, 1.82, 2.90, 3.55
    mesh.surface([(-xo, ye, zo), (xo, ye, zo), (xo, yr, 0.0), (-xo, yr, 0.0)],
                 [(0, 1, 2, 3)], ROOF_TILE)                                 # +Z 坡外皮
    mesh.surface([(-xo, ye, -zo), (-xo, yr, 0.0), (xo, yr, 0.0), (xo, ye, -zo)],
                 [(0, 1, 2, 3)], ROOF_TILE)                                 # −Z 坡外皮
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
    mesh.box((0.0, 3.62, 0.0), (9.0, 0.08, 0.24), FASCIA)                   # 脊条
    return mesh


# ══ 4. gzb_picnic_shelter 野餐棚（预算 400）═══════════════════════════════
PICNIC_BUDGET = 400

def picnic_shelter_mesh() -> KitMesh:
    """野餐棚（单坡平顶），目标 228 三角：6 柱 72 + 顶梁 24 + 单坡顶板 12 + 2 野餐桌 120。"""
    mesh = KitMesh()
    for x in (-2.0, 0.0, 2.0):
        mesh.box((x, 1.325, -1.55), (0.16, 2.65, 0.16), STEEL)              # 高侧柱
        mesh.box((x, 1.175, 1.55), (0.16, 2.35, 0.16), STEEL)               # 低侧柱
    mesh.box((0.0, 2.6, -1.55), (4.4, 0.12, 0.14), STEEL)                   # 高侧顶梁
    mesh.box((0.0, 2.3, 1.55), (4.4, 0.12, 0.14), STEEL)                    # 低侧顶梁
    # 单坡顶板（厚 0.10，顶面 2.85 → 2.55）
    t = 0.10
    hi, lo, xo, zo = 2.85, 2.55, 2.5, 2.0
    mesh.surface([(-xo, hi, -zo), (-xo, lo, zo), (xo, lo, zo), (xo, hi, -zo)],
                 [(0, 1, 2, 3)], ROOF_METAL)                                # 顶面（朝上）
    mesh.surface([(-xo, hi - t, -zo), (xo, hi - t, -zo), (xo, lo - t, zo), (-xo, lo - t, zo)],
                 [(0, 1, 2, 3)], ROOF_UNDERSIDE)                            # 底面（朝下）
    mesh.surface([(-xo, hi, -zo), (xo, hi, -zo), (xo, hi - t, -zo), (-xo, hi - t, -zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # 高端封板
    mesh.surface([(xo, lo, zo), (-xo, lo, zo), (-xo, lo - t, zo), (xo, lo - t, zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # 低端封板
    mesh.surface([(-xo, hi, -zo), (-xo, hi - t, -zo), (-xo, lo - t, zo), (-xo, lo, zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # −X 侧
    mesh.surface([(xo, hi, -zo), (xo, lo, zo), (xo, lo - t, zo), (xo, hi - t, -zo)],
                 [(0, 1, 2, 3)], FASCIA)                                    # +X 侧
    for tx in (-1.2, 1.2):                                                  # 野餐桌 ×2
        mesh.box((tx, 0.78, 0.0), (1.8, 0.06, 0.8), WOOD_TOP)               # 桌面
        for lx in (tx - 0.6, tx + 0.6):
            mesh.box((lx, 0.39, 0.0), (0.08, 0.78, 1.44), WOOD_DARK)        # A 腿（连到两凳）
        for bz in (-0.62, 0.62):
            mesh.box((tx, 0.45, bz), (1.8, 0.06, 0.24), WOOD)               # 两凳
    return mesh


# ══ 5. tol_public_a 独立公厕（矩形体量，预算 500）════════════════════════
TOILET_A_BUDGET = 500

def _wedge_ramp(mesh: KitMesh, x_top: float, x_ground: float, z0: float, z1: float,
                rise: float, surface_color: int, kerb_color: int):
    """无障碍坡道楔体：顶坡 2 + 两侧 1+1 + 背墙 2 + 2 道缘石 = 30 三角。坡 1:12。"""
    mesh.surface([(x_ground, 0.0, z0), (x_top, rise, z0), (x_top, rise, z1), (x_ground, 0.0, z1)],
                 [(0, 1, 2, 3)], surface_color)                             # 顶坡（朝上）
    mesh.surface([(x_ground, 0.0, z0), (x_top, 0.0, z0), (x_top, rise, z0)],
                 [(0, 1, 2)], surface_color)                                # z0 侧三角
    mesh.surface([(x_ground, 0.0, z1), (x_top, rise, z1), (x_top, 0.0, z1)],
                 [(0, 1, 2)], surface_color)                                # z1 侧三角
    mesh.surface([(x_top, 0.0, z0), (x_top, 0.0, z1), (x_top, rise, z1), (x_top, rise, z0)],
                 [(0, 1, 2, 3)], kerb_color)                                # 背墙（朝 +X）
    cx = (x_top + x_ground) / 2
    run = x_ground - x_top
    for kz in (z0 + 0.02, z1 - 0.02):
        mesh.box((cx, rise / 2, kz), (run, rise, 0.05), kerb_color)         # 缘石


def toilets_a_mesh() -> KitMesh:
    """独立公厕 A（公园款），目标 150 三角：体量 12 + 屋顶 12 + 3 门 36 + 男女牌 24
    + 高窗 12 + 坡道 30 + 入口平台 12 + 雨棚 12。"""
    mesh = KitMesh()
    mesh.box((0.0, 1.35, 0.0), (5.6, 2.7, 2.4), WALL_A)                     # 体量
    mesh.box((0.0, 2.85, 0.0), (6.0, 0.3, 2.8), CONCRETE)                   # 平屋顶
    for dx in (-1.6, 0.0, 1.6):
        mesh.box((dx, 1.05, 1.235), (0.75, 1.8, 0.05), DOOR_DARK)           # 3 门
        mesh.box((dx, 2.15, 1.24), (0.3, 0.3, 0.03), SIGN_WHITE)            # 男女标识牌
    mesh.box((0.0, 2.2, -1.22), (4.4, 0.5, 0.04), GLASS)                    # 背面高窗
    _wedge_ramp(mesh, 2.2, 4.0, 1.25, 1.75, 0.15, RAMP_STONE, STONE_DARK)   # 无障碍坡道 1:12
    mesh.box((-1.6, 0.075, 1.45), (1.2, 0.15, 0.7), STONE_DARK)             # 入口平台
    mesh.box((0.0, 2.6, 1.45), (4.6, 0.08, 0.9), CONCRETE)                  # 雨棚
    return mesh


# ══ 6. tol_public_b 独立公厕（L 形 + 屋顶绿化，预算 600）═════════════════
TOILET_B_BUDGET = 600

def toilets_b_mesh() -> KitMesh:
    """独立公厕 B（景区款），目标 306 三角：两翼体量 24 + 平顶 24 + 绿化带 24 + 灌木 36
    + 女儿墙 84 + 4 门 48 + 高窗 12 + 坡道 30 + 入口平台 12 + 标识牌 12。"""
    mesh = KitMesh()
    mesh.box((-0.5, 1.3, 0.0), (5.0, 2.6, 2.6), WALL_B)                     # A 翼
    mesh.box((1.4, 1.3, 2.1), (1.6, 2.6, 2.4), WALL_B)                      # B 翼（L）
    mesh.box((-0.5, 2.75, 0.0), (5.4, 0.3, 3.0), CONCRETE)                  # A 顶
    mesh.box((1.4, 2.75, 2.1), (2.0, 0.3, 2.8), CONCRETE)                   # B 顶
    mesh.box((-0.5, 2.94, 0.0), (5.0, 0.08, 2.6), GRASS)                    # A 屋顶绿化
    mesh.box((1.4, 2.94, 2.1), (1.8, 0.08, 2.6), GRASS)                     # B 屋顶绿化
    for sx, sz in ((-2.2, -0.6), (-0.5, 0.5), (0.8, -0.7)):
        mesh.box((sx, 2.96, sz), (0.5, 0.12, 0.5), SHRUB)                   # 屋顶灌木
    for px, pz, w, d in ((-0.5, 1.46, 5.4, 0.08), (-0.5, -1.46, 5.4, 0.08),
                         (-3.16, 0.0, 0.08, 3.0), (2.16, -0.4, 0.08, 2.2)):  # A 女儿墙
        mesh.box((px, 2.91, pz), (w, 0.22, d), CONCRETE)
    for px, pz, w, d in ((2.36, 2.1, 0.08, 2.8), (1.4, 3.46, 2.0, 0.08),
                         (1.4, 0.74, 2.0, 0.08)):                            # B 女儿墙
        mesh.box((px, 2.91, pz), (w, 0.22, d), CONCRETE)
    for dx in (-2.4, -1.0, 0.4):
        mesh.box((dx, 1.05, 1.315), (0.7, 1.8, 0.05), DOOR_DARK)            # A 翼 3 门
    mesh.box((2.225, 1.05, 2.4), (0.05, 1.8, 0.7), DOOR_DARK)               # B 翼东门
    mesh.box((-1.0, 2.1, -1.315), (3.6, 0.5, 0.04), GLASS)                  # A 翼背面高窗
    _wedge_ramp(mesh, 2.2, 4.0, 2.15, 2.65, 0.15, RAMP_STONE, STONE_DARK)   # 无障碍坡道 1:12
    mesh.box((-2.4, 0.075, 1.6), (1.0, 0.15, 0.6), STONE_DARK)              # 入口平台
    mesh.box((1.2, 2.2, 1.33), (0.5, 0.35, 0.03), SIGN_BLUE)                # 标识牌
    return mesh


# ══ 7. tol_entrance_sign 公厕指示牌（预算 60）════════════════════════════
SIGN_BUDGET = 60

def entrance_sign_mesh() -> KitMesh:
    """立式指示牌（蓝底白字），60 三角：底座 12 + 立柱 12 + 蓝牌 12 + 2 白字带 24。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.06, 0.0), (0.24, 0.12, 0.24), STONE_DARK)              # 底座
    mesh.box((0.0, 0.6, 0.0), (0.08, 1.2, 0.08), STEEL)                     # 立柱（顶 1.2 ≥ 牌底 1.15）
    mesh.box((0.0, 1.35, 0.0), (0.52, 0.4, 0.05), SIGN_BLUE)                # 蓝底牌
    mesh.box((0.0, 1.43, 0.031), (0.34, 0.07, 0.012), SIGN_WHITE)           # 字带（上行）
    mesh.box((0.0, 1.28, 0.031), (0.34, 0.07, 0.012), SIGN_WHITE)           # 字带（下行）
    return mesh


# ══ 8. tol_vent_stack 屋顶通风格栅（预算 40）══════════════════════════════
VENT_BUDGET = 40

def vent_stack_mesh() -> KitMesh:
    """屋顶通风管 + 格栅，30 三角：立管 12 + 挑帽 12 + 3 道百叶 6。"""
    mesh = KitMesh()
    mesh.box((0.0, 0.4, 0.0), (0.42, 0.8, 0.42), CONCRETE)                  # 立管
    mesh.box((0.0, 0.86, 0.0), (0.52, 0.06, 0.52), STONE_DARK)              # 挑帽
    louvers = []
    for i in range(3):
        y = 0.50 + i * 0.14
        louvers += [(-0.15, y, 0.215), (0.15, y, 0.215),
                    (0.15, y + 0.07, 0.215), (-0.15, y + 0.07, 0.215)]
    mesh.surface(louvers, [tuple(range(4 * i, 4 * i + 4)) for i in range(3)], VENT_LOUVER)
    return mesh


# （组件 id, 规格预算, 构建函数, 粗糙度, 期望 min, 期望 max）——全部 street 类
CIVIC_BUILDERS = (
    ('gzb_gazebo_hex', HEX_BUDGET, gazebo_hex_mesh, 0.8,
     (-2.75, 0.0, -2.382), (2.75, 4.5, 2.382)),
    ('gzb_gazebo_square', SQUARE_BUDGET, gazebo_square_mesh, 0.8,
     (-2.1, 0.0, -2.1), (2.1, 4.5, 2.1)),
    ('gzb_pavilion_long', PAVILION_BUDGET, pavilion_long_mesh, 0.8,
     (-4.5, 0.0, -1.85), (4.5, 3.66, 1.85)),
    ('gzb_picnic_shelter', PICNIC_BUDGET, picnic_shelter_mesh, 0.7,
     (-2.5, 0.0, -2.0), (2.5, 2.85, 2.0)),
    ('tol_public_a', TOILET_A_BUDGET, toilets_a_mesh, 0.85,
     (-3.0, 0.0, -1.4), (4.0, 3.0, 1.9)),
    ('tol_public_b', TOILET_B_BUDGET, toilets_b_mesh, 0.85,
     (-3.2, 0.0, -1.5), (4.0, 3.02, 3.5)),
    ('tol_entrance_sign', SIGN_BUDGET, entrance_sign_mesh, 0.5,
     (-0.26, 0.0, -0.12), (0.26, 1.55, 0.12)),
    ('tol_vent_stack', VENT_BUDGET, vent_stack_mesh, 0.85,
     (-0.26, 0.0, -0.26), (0.26, 0.89, 0.26)),
)

SHOTS = [
    ('gzb_gazebo_hex', 1, (4.6, 3.0, 5.6), (0.0, 1.4, 0.0)),
    ('gzb_gazebo_square', 1, (3.8, 2.6, 4.4), (0.0, 1.3, 0.0)),
    ('gzb_pavilion_long', 1, (8.5, 4.2, 6.5), (0.0, 1.4, 0.0)),
    ('gzb_picnic_shelter', 1, (5.2, 2.8, 4.8), (0.0, 1.1, 0.0)),
    ('tol_public_a', 1, (6.0, 2.8, 6.5), (0.4, 1.3, 0.2)),
    ('tol_public_b', 1, (6.5, 3.4, 6.0), (0.0, 1.4, 0.8)),
    ('tol_entrance_sign', 1, (1.3, 1.0, 1.5), (0.0, 0.8, 0.0)),
    ('tol_vent_stack', 1, (0.85, 0.8, 0.95), (0.0, 0.45, 0.0)),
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
    """只新增/覆盖 gzb_* / tol_* 条目；其余条目逐字节不动。

    先验证整文件就是 `json.dumps(indent=2, ensure_ascii=False)` 的规范形式——是的话直接
    round-trip（dict 赋值不会移动已有键的位置）；不是的话退化成纯文本插入，绝不重排别人的条目。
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
            raise RuntimeError('registry.json 不是规范格式且已存在 gzb_*/tol_* 条目，'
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
    world = bpy.data.worlds.new('CivicWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    sun = bpy.data.lights.new('CivicSun', 'SUN')
    sun.energy = 2.4
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('CivicSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('CivicCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 100
    cam = bpy.data.objects.new('CivicCam', camera)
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
    """构建 8 件（各 1 变体，顶点色、无贴图，kit_category 显式 street）。返回 registry 条目。"""
    entries = {}
    for module, budget, builder, roughness, lo, hi in CIVIC_BUILDERS:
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

    print(json.dumps({'civicTriangles': {name: e['triangles'] for name, e in entries.items()}},
                     ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
