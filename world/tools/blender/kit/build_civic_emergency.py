"""CIVIC 消防站 + 医院 组件包 7 件（W-012）：fir_* 四件 + hos_* 三件。

用法（Blender 5.2，**必须串行**：本机内存余量小，并行必爆）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_civic_emergency.py -- \
        --export world/assets/city/kit

一条命令做完：建 7 件网格（顶点色、零贴图）→ 按 facade/ground/structure/street/ 目录导出 GLB →
registry 只 append fir_*/hos_* 7 个条目（LF）→ 渲染 catalog 预览。

## 形制依据（通用件，不照抄具体建筑；细节见 docs/world/规格-CIVIC应急建筑.md）

铺点量级：fire_station 384 + hospital 1,397（省域，`tmp/_fire_station_scan.json`），
全部按中国消防站/综合医院的**标准化形制**做通用款：

- 车库门段：16.4 m 宽单层大空间（消防车库净高 4.2 m）+ 3 樘红色卷帘大门（门框深灰 +
  3 道深红卷帘肋条）+ 门间/端头白色壁柱 + 通宽红色门楣（白字站号牌位）+ 灰屋面 +
  四周女儿墙 + 混凝土引道（白边线）——红色大门 + 红门楣是全国消防站的统一识别色。
- 主体段：2 层 × 3.6 m × 5 开间（开间 2.8 m），米白墙 + **红色层间腰带 + 檐口红带（白字带）**
  + 底部红裙带 + 白色竖壁柱，首层中开间玻璃门 + 红雨棚，东端出屋面楼梯间 +
  女儿墙红字牌位——红白配色是消防站主体（含执勤楼）的通用形制。
- 训练塔：6 × 6 m 方形塔 × 5 层（层高 3.2 m），每面每层一个深灰窗洞位（首层正面为门洞），
  红色基座裙带 + 顶部红箍 + 灰色檐口盖，+x 面外爬梯（双轨 16 m + 8 档横杆）+
  各层窗下外挑训练阳台板——方形训练塔 + 外爬梯是消防站特征构筑物。
- 立式标识牌：单立柱 + 红底牌（两道白字带）+ 深灰顶帽——门口站名牌位。
- 急诊入口：10 × 6 m 沥青车道（白车道线 + 4 道斑马线 + 两侧路缘石）+ 7 m 宽蓝色雨棚
  （双圆柱 + 石材柱础 + 前后檐口带）+ 玻璃门墙（深灰门框 + 蓝色门楣带）+
  雨棚檐口左**红十字圆盘**（白盘 + 双箱红十字）+ 右红底「急诊」牌位（白字带）+
  4 颗防护矮柱 + 车道边蓝色指示牌立杆——白色/浅蓝 + 红十字 + 急诊雨棚是医院急诊入口
  的通用形制。
- 医院主体段：5 层 × 3.5 m × 5 开间（15 m 宽），白墙 + **每层通长横向窗带**（浅蓝玻璃，
  首层让位中开间入口）+ 前墙白竖窗棂 × 3 + 窗下深蓝窗台带 + 山墙竖窗带 +
  蓝色勒脚裙带 + 中开间玻璃门 + 深蓝雨棚 + 屋面设备房 + 女儿墙——白墙横窗带 +
  浅蓝玻璃是综合医院住院楼/门诊楼的通用形制。
- 红十字标识牌：单立柱 + 白底牌 + 双箱红十字 + 深蓝顶帽——门口导医/急诊指示位。

颜色：消防红 #B02A22 / 深红 #8C1F18 / 米白墙 #EDEAE4 / 医院白墙 #F2F4F5 /
浅蓝 #9FBDD4 / 深蓝 #6E96B5 / 红十字红 #D23B2E。全部顶点色（KitMesh.publish → COLOR_0 +
CityKit_MatteVertex 材质），零贴图——kit-gltf.ts 的 materialFor() 见 COLOR_0 即走顶点色
材质，所以绝不加 map。

## 结构约定（照 build_civic_buildings.py / kit_mesh.py）

- design 空间 y-up（publish 内部 blender_space 转 Blender z-up），正面 = +z。
- 绕向（面法线 = (B−A)×(C−A)，three.js FrontSide 剔除背面）：
  +Y 水平面 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)；−Y 相反；
  圆柱侧面 (k_low, k_high, k1_high, k1_low) 朝外；8 段圆环顶盖反排朝 +Y；
  竖向扁圆盘（红十字，轴 = z）：xy 平面 θ 递增从 +z 看逆时针 → 端盖 (0..n-1) 朝 +z，
  侧面朝外。
- kit_category 显式写（fir_facade_block/hos_facade_block → 'facade'，
  fir_bay/hos_entrance → 'ground'，fir_tower → 'structure'，fir_sign/hos_cross_sign →
  'street'）；budget 一律写 W-012 规格值（500/700/600/80/600/900/80），放 registry 条目里。
- registry bounds 不手抄：design_bounds() 直接从 KitMesh 顶点取 min/max（与
  kit_mesh.check_bounds 的 design x,y,z 直排口径逐轴一致，避免手算 ±0.02 m 容差炸掉）。
- GLB 落 <category>/<module>/v1.glb（kit-registry.test.ts：file 必须在 <category>/ 下）。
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
FIR_RED = 0xB02A22        # 消防红（大门/门楣/腰带/塔箍）
FIR_RED_D = 0x8C1F18      # 深红（卷帘肋条）
FIR_WALL = 0xEDEAE4       # 消防站米白外墙
FIR_TRIM = 0xF4F1EB       # 白壁柱/阳台板
FIR_GLASS = 0xA9C4D4      # 淡蓝玻璃
FIR_ROOF = 0xABA69B       # 屋面/女儿墙灰
FIR_DARK = 0x4A4E52       # 深灰（门框/立柱/塔窗洞位）
SIGN_WHITE = 0xF2EFE9     # 字带白
TOWER_STEEL = 0xBFC4C9    # 爬梯/立杆不锈钢
STAND_STONE = 0xB6B2AA    # 柱础/台阶石材
HOS_WALL = 0xF2F4F5       # 医院白墙
HOS_BLUE = 0x9FBDD4       # 浅蓝（窗带玻璃）
HOS_BLUE_D = 0x6E96B5     # 深蓝（雨棚/窗台带/勒脚/门楣）
HOS_GLASS = 0xAECBD9      # 门玻璃
HOS_ROOF = 0xB4B9BC       # 屋面/设备房灰
CROSS_RED = 0xD23B2E      # 红十字红
APRON_ASPHALT = 0x5A5E63  # 车道/引道沥青
LINE_WHITE = 0xECEAE4     # 标线白


# ── 小工具（与 build_civic_buildings.py 同一套绕向约定）──────────────
def _prism(mesh: KitMesh, radius: float, y0: float, y1: float, segments: int,
           side_color: int, top_color: int | None = None, cx: float = 0.0, cz: float = 0.0):
    """实心圆柱（雨棚圆柱、立杆）：侧面 + 可选顶盖（底面落地不封）。圆心 (cx, cz)。"""
    low = [(cx + radius * math.cos(2 * math.pi * k / segments), y0,
            cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    high = [(cx + radius * math.cos(2 * math.pi * k / segments), y1,
             cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    mesh.surface(low + high, [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
                              for k in range(segments)], side_color)
    if top_color is not None:
        mesh.surface(high, [tuple(range(segments - 1, -1, -1))], top_color)    # 朝 +Y


def _disc_z(mesh: KitMesh, cx: float, cy: float, cz: float, radius: float,
            depth: float, segments: int, color: int):
    """竖向扁圆盘（红十字白盘，轴 = z，正面朝 +z）：端盖 ×2 + 侧面。"""
    back = [(cx + radius * math.cos(2 * math.pi * k / segments),
             cy + radius * math.sin(2 * math.pi * k / segments),
             cz - depth / 2) for k in range(segments)]
    front = [(x, y, cz + depth / 2) for x, y, _ in back]
    mesh.surface(back + front, [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
                                for k in range(segments)], color)
    mesh.surface(front, [tuple(range(segments))], color)                       # 朝 +z
    mesh.surface(back, [tuple(range(segments - 1, -1, -1))], color)            # 朝 −z


def _rect_line(mesh: KitMesh, x0: float, x1: float, z0: float, z1: float, y: float, color: int):
    """水平矩形标线（+Y 朝上）。"""
    mesh.surface([(x0, y, z0), (x0, y, z1), (x1, y, z1), (x1, y, z0)], [(0, 1, 2, 3)], color)


def design_bounds(mesh: KitMesh):
    """design 空间 min/max（与 kit_mesh.check_bounds 的 x, y, -z 口径一致，免手算）。"""
    axes = list(zip(*mesh.vertices))
    return ([round(min(axis), 3) for axis in axes], [round(max(axis), 3) for axis in axes])


# ══ 1. fir_bay 消防站车库门段（预算 500，ground）════════════════════════
def fir_bay_mesh() -> KitMesh:
    mesh = KitMesh()
    # 车库大空间：16.4 m 宽（3 车位 × 4.0 + 2 壁柱 1.0）× 5.6 高 × 5.2 深，前脸 z=0
    mesh.box((0.0, 2.8, -2.6), (16.4, 5.6, 5.2), FIR_WALL)
    # 混凝土引道（车库门前坪）+ 白边线
    mesh.box((0.0, 0.05, 1.7), (16.4, 0.1, 2.6), APRON_ASPHALT)
    for x0 in (-6.0, 6.0):
        _rect_line(mesh, x0 - 0.08, x0 + 0.08, 0.5, 2.9, 0.105, LINE_WHITE)
    # 3 樘红色卷帘大门：门扇 + 3 道深红肋条 + 深灰门框（双门梃 + 门过梁）
    for cx in (-5.0, 0.0, 5.0):
        mesh.box((cx, 2.1, 0.05), (3.8, 4.2, 0.3), FIR_RED)
        for ry in (1.05, 2.1, 3.15):
            mesh.box((cx, ry, 0.05), (3.6, 0.14, 0.36), FIR_RED_D)
        for sx in (-1.95, 1.95):
            mesh.box((cx + sx, 2.15, 0.05), (0.22, 4.3, 0.34), FIR_DARK)
        mesh.box((cx, 4.28, 0.05), (4.12, 0.22, 0.34), FIR_DARK)
    # 门间壁柱（白，×2）+ 端头壁柱（白，×2）
    for px in (-2.5, 2.5):
        mesh.box((px, 2.15, 0.05), (1.0, 4.3, 0.36), FIR_TRIM)
    for px in (-7.7, 7.7):
        mesh.box((px, 2.15, 0.05), (0.9, 4.3, 0.36), FIR_TRIM)
    # 通宽红色门楣 + 白字站号牌位
    mesh.box((0.0, 4.85, 0.1), (16.4, 0.7, 0.4), FIR_RED)
    mesh.box((0.0, 4.85, 0.31), (2.6, 0.42, 0.02), SIGN_WHITE)
    # 屋面 + 四周女儿墙
    mesh.box((0.0, 5.7, -2.6), (16.6, 0.2, 5.4), FIR_ROOF)
    mesh.box((0.0, 6.0, 0.05), (16.6, 0.6, 0.3), FIR_WALL)
    mesh.box((0.0, 6.0, -5.15), (16.6, 0.6, 0.3), FIR_WALL)
    for sx in (-8.15, 8.15):
        mesh.box((sx, 6.0, -2.6), (0.3, 0.6, 5.6), FIR_WALL)
    return mesh


# ══ 2. fir_facade_block 消防站主体段（预算 700，facade）════════════════
def fir_facade_mesh() -> KitMesh:
    mesh = KitMesh()
    # 体量：14 m 宽（5 开间 × 2.8）× 8 m 深 × 7.8 m（2 层 × 3.6 + 檐藏）
    mesh.box((0.0, 3.9, -4.0), (14.0, 7.8, 8.0), FIR_WALL)
    bay = (-5.6, -2.8, 0.0, 2.8, 5.6)
    # 前墙窗：2 层 × 5 开间 − 中开间首层（改入口）
    for cx in bay:
        mesh.box((cx, 5.6, 0.0), (1.8, 1.8, 0.2), FIR_GLASS)
        if cx != 0.0:
            mesh.box((cx, 2.0, 0.0), (1.8, 1.8, 0.2), FIR_GLASS)
    # 中开间入口：深灰玻璃门 + 红雨棚 + 石台阶
    mesh.box((0.0, 1.3, 0.1), (2.2, 2.6, 0.2), FIR_DARK)
    mesh.box((0.0, 3.0, 0.9), (3.4, 0.25, 1.8), FIR_RED)
    mesh.box((0.0, 0.08, 0.9), (2.8, 0.16, 1.0), STAND_STONE)
    # 后墙窗 + 山墙窗
    for cx in bay:
        for fy in (2.0, 5.6):
            mesh.box((cx, fy, -8.0), (1.8, 1.8, 0.2), FIR_GLASS)
    for sx in (-7.0, 7.0):
        for fy in (2.0, 5.6):
            mesh.box((sx, fy, -4.0), (0.2, 1.8, 2.2), FIR_GLASS)
    # 白色竖壁柱（开间分隔 ×4）
    for px in (-5.6, -2.8, 2.8, 5.6):
        mesh.box((px, 3.9, 0.05), (0.5, 7.6, 0.3), FIR_TRIM)
    # 红色层间腰带 + 檐口红带（白字带）+ 底部红裙带
    mesh.box((0.0, 3.75, 0.075), (14.0, 0.3, 0.15), FIR_RED)
    mesh.box((0.0, 7.25, 0.1), (14.0, 0.7, 0.2), FIR_RED)
    mesh.box((0.0, 7.25, 0.225), (8.0, 0.3, 0.05), SIGN_WHITE)
    mesh.box((0.0, 0.35, 0.05), (14.0, 0.7, 0.1), FIR_RED)
    # 女儿墙红字牌位
    mesh.box((0.0, 8.5, 0.05), (6.0, 0.6, 0.2), FIR_RED)
    # 屋面 + 四周女儿墙 + 东端出屋面楼梯间
    mesh.box((0.0, 7.9, -4.0), (14.0, 0.2, 8.0), FIR_ROOF)
    mesh.box((0.0, 8.4, 0.0), (14.0, 0.8, 0.2), FIR_ROOF)
    mesh.box((0.0, 8.4, -7.9), (14.0, 0.8, 0.2), FIR_ROOF)
    for sx in (-6.9, 6.9):
        mesh.box((sx, 8.4, -4.0), (0.2, 0.8, 8.0), FIR_ROOF)
    mesh.box((3.4, 8.55, -4.6), (2.6, 1.1, 2.8), FIR_WALL)
    return mesh


# ══ 3. fir_tower 训练塔（预算 600，structure）══════════════════════════
def fir_tower_mesh() -> KitMesh:
    mesh = KitMesh()
    # 方形塔：6 × 6 m × 16 m（5 层 × 3.2），前脸 z=0
    mesh.box((0.0, 8.0, -3.0), (6.0, 16.0, 6.0), FIR_WALL)
    # 红色基座裙带 + 顶部红箍 + 灰檐口盖
    mesh.box((0.0, 0.4, -3.0), (6.3, 0.8, 6.3), FIR_RED)
    mesh.box((0.0, 15.2, -3.0), (6.3, 1.6, 6.3), FIR_RED)
    mesh.box((0.0, 16.45, -3.0), (6.5, 0.5, 6.5), FIR_ROOF)
    # 窗洞位：每面每层 1 个深灰洞位（正面首层为门洞）；storey 中心 1.6/4.8/8.0/11.2/14.4
    for fy in (4.8, 8.0, 11.2, 14.4):                       # 正面
        mesh.box((0.0, fy, -0.02), (1.6, 2.0, 0.25), FIR_DARK)
    mesh.box((0.0, 1.3, -0.02), (1.8, 2.6, 0.25), FIR_DARK)  # 正面首层门洞
    for fy in (1.6, 4.8, 8.0, 11.2, 14.4):                   # 背面 + 左右山墙
        mesh.box((0.0, fy, -5.98), (1.6, 2.0, 0.25), FIR_DARK)
        mesh.box((2.98, fy, -3.0), (0.25, 2.0, 1.6), FIR_DARK)
        mesh.box((-2.98, fy, -3.0), (0.25, 2.0, 1.6), FIR_DARK)
    # 训练阳台板：正面各层窗下外挑（首层不挑）
    for by in (3.8, 7.0, 10.2, 13.4):
        mesh.box((0.0, by, 0.65), (3.0, 0.12, 1.5), FIR_TRIM)
    # 外爬梯（+x 面）：双轨 16 m + 8 档横杆
    for rz in (-0.7, 0.7):
        mesh.box((3.05, 8.0, rz), (0.12, 16.0, 0.12), TOWER_STEEL)
    for ry in (0.8, 2.7, 4.6, 6.5, 8.4, 10.3, 12.2, 14.1):
        mesh.box((3.06, ry, 0.0), (0.1, 0.08, 1.5), TOWER_STEEL)
    return mesh


# ══ 4. fir_sign 立式标识牌（预算 80，street）═══════════════════════════
def fir_sign_mesh() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0.0, 0.85, 0.0), (0.14, 1.7, 0.14), FIR_DARK)   # 立柱
    mesh.box((0.0, 1.85, 0.0), (1.3, 0.9, 0.08), FIR_RED)     # 红底牌
    mesh.box((0.0, 2.0, 0.05), (1.0, 0.22, 0.04), SIGN_WHITE)  # 白字带 ×2（深过柱头防穿模）
    mesh.box((0.0, 1.72, 0.05), (0.8, 0.14, 0.04), SIGN_WHITE)
    mesh.box((0.0, 2.35, 0.0), (1.4, 0.1, 0.12), FIR_DARK)    # 顶帽
    return mesh


# ══ 5. hos_entrance 急诊入口（预算 600，ground）═════════════════════════
def hos_entrance_mesh() -> KitMesh:
    mesh = KitMesh()
    # 沥青车道（10 × 6，接急诊门墙）+ 白车道线 + 斑马线 ×4 + 两侧路缘石
    mesh.box((0.0, 0.05, 3.2), (10.0, 0.1, 6.0), APRON_ASPHALT)
    for x0 in (-4.3, 4.3):
        _rect_line(mesh, x0 - 0.08, x0 + 0.08, 0.9, 6.0, 0.105, LINE_WHITE)
    for i in range(4):
        _rect_line(mesh, -1.7 + 1.0 * i, -1.2 + 1.0 * i, 0.6, 1.0, 0.105, LINE_WHITE)
    for kx in (-5.15, 5.15):
        mesh.box((kx, 0.075, 3.2), (0.3, 0.15, 6.0), STAND_STONE)
    # 玻璃门墙 + 深灰门框 ×2 + 蓝色门楣带
    mesh.box((0.0, 1.8, 0.0), (7.0, 3.6, 0.2), HOS_GLASS)
    for dx in (-0.9, 0.9):
        mesh.box((dx, 1.1, 0.12), (1.6, 2.2, 0.1), FIR_DARK)
    mesh.box((0.0, 3.0, 0.13), (7.0, 0.5, 0.08), HOS_BLUE_D)
    # 蓝色雨棚：顶板 + 前檐口带 + 两侧封边 + 双圆柱（石材柱础）
    mesh.box((0.0, 3.75, 1.2), (7.0, 0.25, 3.4), HOS_BLUE_D)
    mesh.box((0.0, 3.6, 2.9), (7.0, 0.45, 0.14), HOS_BLUE)
    for sx in (-3.55, 3.55):
        mesh.box((sx, 3.6, 1.3), (0.14, 0.45, 3.3), HOS_BLUE)
    for px in (-2.8, 2.8):
        _prism(mesh, 0.18, 0.0, 3.62, 8, HOS_BLUE_D, HOS_BLUE_D, cx=px, cz=2.4)
        mesh.box((px, 0.2, 2.4), (0.5, 0.4, 0.5), STAND_STONE)
    # 檐口左：红十字位（白盘 + 双箱红十字）；檐口右：红底「急诊」牌位（白字带）
    _disc_z(mesh, -2.3, 3.6, 2.95, 0.34, 0.1, 8, SIGN_WHITE)
    mesh.box((-2.3, 3.6, 3.0), (0.5, 0.18, 0.04), CROSS_RED)
    mesh.box((-2.3, 3.6, 3.0), (0.18, 0.5, 0.04), CROSS_RED)
    mesh.box((2.2, 3.6, 2.95), (2.6, 0.45, 0.1), CROSS_RED)
    mesh.box((2.2, 3.6, 3.01), (2.0, 0.2, 0.03), SIGN_WHITE)
    # 两侧低翼墙 + 4 颗防护矮柱
    for wx in (-3.9, 3.9):
        mesh.box((wx, 1.0, 0.6), (0.8, 2.0, 1.6), HOS_WALL)
    for bx in (-1.9, -0.9, 0.9, 1.9):
        mesh.box((bx, 0.55, 1.9), (0.25, 1.0, 0.25), FIR_DARK)
    # 车道边蓝色指示牌立杆（杆 + 蓝牌 + 白字带）
    mesh.box((4.6, 1.6, 4.6), (0.12, 3.0, 0.12), TOWER_STEEL)
    mesh.box((4.6, 3.15, 4.6), (0.9, 0.5, 0.06), HOS_BLUE_D)
    mesh.box((4.6, 3.15, 4.64), (0.7, 0.16, 0.02), SIGN_WHITE)
    return mesh


# ══ 6. hos_facade_block 医院主体段（预算 900，facade）═══════════════════
def hos_facade_mesh() -> KitMesh:
    mesh = KitMesh()
    # 体量：15 m 宽（5 开间 × 3.0）× 8 m 深 × 17.5 m（5 层 × 3.5）
    mesh.box((0.0, 8.75, -4.0), (15.0, 17.5, 8.0), HOS_WALL)
    band_y = (2.0, 5.5, 9.0, 12.5, 16.0)
    # 前墙横向窗带：2–5 层通长 + 首层让位入口（两侧短带）
    for fy in band_y[1:]:
        mesh.box((0.0, fy, 0.0), (12.6, 1.9, 0.25), HOS_BLUE)
    for fx in (-4.5, 4.5):
        mesh.box((fx, 2.0, 0.0), (4.2, 1.9, 0.25), HOS_BLUE)
        mesh.box((fx, 0.85, 0.05), (4.2, 0.28, 0.2), HOS_BLUE_D)      # 首层窗台带
    # 前墙白竖窗棂（2–5 层 × 3）+ 窗台带（2–5 层）
    for fy in band_y[1:]:
        for mx in (-3.15, 0.0, 3.15):
            mesh.box((mx, fy, 0.05), (0.5, 2.0, 0.35), HOS_WALL)
        mesh.box((0.0, fy - 1.15, 0.05), (13.0, 0.28, 0.2), HOS_BLUE_D)
    # 中开间入口：深蓝门套 + 玻璃门 + 门楣亮子 + 深蓝雨棚
    mesh.box((0.0, 1.45, 0.1), (3.6, 2.9, 0.24), HOS_BLUE_D)
    mesh.box((0.0, 1.2, 0.24), (2.6, 2.4, 0.06), HOS_GLASS)
    mesh.box((0.0, 3.0, 0.24), (2.6, 0.5, 0.06), HOS_GLASS)
    mesh.box((0.0, 3.6, 0.9), (5.0, 0.22, 1.8), HOS_BLUE_D)
    # 后墙横向窗带 ×5 + 竖窗棂 ×2（2–5 层）
    for fy in band_y:
        mesh.box((0.0, fy, -8.0), (12.6, 1.9, 0.25), HOS_BLUE)
    for fy in band_y[1:]:
        for mx in (-3.15, 3.15):
            mesh.box((mx, fy, -8.05), (0.5, 2.0, 0.35), HOS_WALL)
    # 山墙竖窗带 ×2 面 × 5 层
    for sx in (-7.4, 7.4):
        for fy in band_y:
            mesh.box((sx, fy, -4.0), (0.25, 1.9, 5.6), HOS_BLUE)
    # 蓝色勒脚裙带
    mesh.box((0.0, 0.35, 0.05), (15.0, 0.7, 0.15), HOS_BLUE_D)
    # 屋面 + 四周女儿墙 + 设备房
    mesh.box((0.0, 17.6, -4.0), (15.0, 0.2, 8.0), HOS_ROOF)
    mesh.box((0.0, 18.0, 0.0), (15.0, 0.7, 0.2), HOS_ROOF)
    mesh.box((0.0, 18.0, -7.9), (15.0, 0.7, 0.2), HOS_ROOF)
    for sx in (-7.4, 7.4):
        mesh.box((sx, 18.0, -4.0), (0.2, 0.7, 8.0), HOS_ROOF)
    mesh.box((2.8, 18.0, -4.6), (3.2, 1.0, 3.0), HOS_ROOF)
    return mesh


# ══ 7. hos_cross_sign 红十字标识牌（预算 80，street）═══════════════════
def hos_cross_mesh() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0.0, 0.8, 0.0), (0.14, 1.6, 0.14), FIR_DARK)    # 立柱
    mesh.box((0.0, 1.8, 0.0), (1.2, 0.8, 0.08), SIGN_WHITE)   # 白底牌
    mesh.box((0.0, 1.8, 0.05), (0.56, 0.2, 0.06), CROSS_RED)  # 双箱红十字（深过柱头防穿模）
    mesh.box((0.0, 1.8, 0.05), (0.2, 0.56, 0.06), CROSS_RED)
    mesh.box((0.0, 2.25, 0.0), (1.3, 0.1, 0.12), HOS_BLUE_D)  # 深蓝顶帽
    return mesh


# （组件 id, 规格预算, 类别, 构建函数, 粗糙度）—— bounds 由 design_bounds() 从顶点取
EMERGENCY_BUILDERS = (
    ('fir_bay', 500, 'ground', fir_bay_mesh, 0.8),
    ('fir_facade_block', 700, 'facade', fir_facade_mesh, 0.85),
    ('fir_tower', 600, 'structure', fir_tower_mesh, 0.8),
    ('fir_sign', 80, 'street', fir_sign_mesh, 0.6),
    ('hos_entrance', 600, 'ground', hos_entrance_mesh, 0.8),
    ('hos_facade_block', 900, 'facade', hos_facade_mesh, 0.85),
    ('hos_cross_sign', 80, 'street', hos_cross_mesh, 0.6),
)

SHOTS = [
    ('fir_bay', 1, (20.0, 9.0, 18.0), (0.0, 2.8, 0.0)),
    ('fir_facade_block', 1, (22.0, 10.0, 24.0), (0.0, 3.9, 0.0)),
    ('fir_tower', 1, (26.0, 17.0, 32.0), (0.0, 8.2, 0.0)),
    ('fir_sign', 1, (3.2, 2.6, 4.4), (0.0, 1.7, 0.0)),
    ('hos_entrance', 1, (14.0, 7.0, 14.0), (0.0, 2.2, 1.5)),
    ('hos_facade_block', 1, (26.0, 15.0, 32.0), (0.0, 9.0, 0.0)),
    ('hos_cross_sign', 1, (3.2, 2.6, 4.4), (0.0, 1.7, 0.0)),
]


def export_glb(out: Path, category: str, module: str) -> dict[str, str]:
    """<category>/<module>/v1.glb（kit-registry.test.ts：file 必须在 category/ 目录下）。"""
    folder = out / category / module
    folder.mkdir(parents=True, exist_ok=True)
    obj = bpy.data.objects[f'{module}__v1']
    bpy.ops.object.select_all(action='DESELECT')
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    target = folder / 'v1.glb'
    bpy.ops.export_scene.gltf(
        filepath=str(target), export_format='GLB', use_selection=True,
        export_apply=True, export_yup=True,
    )
    print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return {'v1': f'{category}/{module}/v1.glb'}


def write_registry(out: Path, entries: dict) -> None:
    """只新增/覆盖 fir_*/hos_* 条目；其余条目逐字节不动。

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
            raise RuntimeError('registry.json 不是规范格式且已存在 fir_*/hos_* 条目，'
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
    world = bpy.data.worlds.new('CivicEmergencyWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.0
    scene.world = world
    sun = bpy.data.lights.new('EmergencySun', 'SUN')
    sun.energy = 2.4
    sun.angle = math.radians(10)
    sun_obj = bpy.data.objects.new('EmergencySun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('EmergencyCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 200
    cam = bpy.data.objects.new('EmergencyCam', camera)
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
    """构建 7 件（各 1 变体，顶点色、无贴图，kit_category 显式）。返回 registry 条目。"""
    entries = {}
    for module, budget, category, builder, roughness in EMERGENCY_BUILDERS:
        mesh = builder()
        lo, hi = design_bounds(mesh)
        mesh.publish(module, 1, category, (budget, lo, hi),
                     fits='civic,generic', roughness=roughness)
        obj = bpy.data.objects[f'{module}__v1']
        obj.data.calc_loop_triangles()
        tris = len(obj.data.loop_triangles)
        entry = {
            'category': category,
            'fits': ['civic', 'generic'],
            'budget': budget,
            'preview': f'catalog/{module}.png',
            'variants': 1,
            'triangles': tris,
            'bounds': {'min': lo, 'max': hi},
            'materials': [slot.material.name for slot in obj.material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        if out is not None:
            entry['file'] = export_glb(out, category, module)
        entries[module] = entry
        print(f'{module}: triangles {tris}/{budget}, category {category}, bounds {lo}..{hi}',
              flush=True)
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

    print(json.dumps({'civicEmergencyTriangles': {name: e['triangles'] for name, e in entries.items()}},
                     ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
