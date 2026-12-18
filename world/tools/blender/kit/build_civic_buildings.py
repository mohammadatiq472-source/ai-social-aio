"""CIVIC 学校 + 警察局 + 法院 组件包 9 件（W-011）：sch_* 四件 + pol_* 三件 + crt_* 两件。

用法（Blender 5.2，**必须串行**：本机内存余量小，并行必爆）：

    blender -b --factory-startup --python-exit-code 1 -P world/tools/blender/kit/build_civic_buildings.py -- \
        --export world/assets/city/kit

一条命令做完：建 9 件网格（顶点色、零贴图）→ 按 facade/ground/street/ 目录导出 GLB →
registry 只 append sch_*/pol_*/crt_* 9 个条目（LF）→ 渲染 catalog 预览。

## 形制依据（通用件，不照抄具体建筑；细节见 docs/world/规格-CIVIC建筑.md）

铺点量级：school 8,827 + police 756 + courthouse 211（省域，`tmp/_shelter_full_scan_out.json`），
全部按中国公立学校/派出所/基层法院的**标准化形制**做通用款：

- 校门：双门柱（柱身 + 台基 + 帽石 + 红色柱饰）+ 主横梁（红底名牌 + 白色字带）+
  下横梁 + 门槛 + 右侧门卫房（坡檐顶 + 玻璃窗 + 门）——红白配色是中小学大门的通用形制。
- 教学楼标准段：3 层 × 4 开间（开间 4.0 m、层高 3.6 m），**外廊式**（廊深 2.4 m，
  全高方柱 + 每层走廊板 + 1.0 m 实体栏板 + 白色压顶），教室进深 7.2 m，
  前/后/山墙竖向窗带，东端出屋面楼梯间（+1.1 m 女儿墙）——外廊式是南方公立中小学主流。
- 操场地面：31 × 19 m 整块砖红塑胶（板厚 0.05 m），内嵌 22 × 10 m 绿色硅PU球场区，
  4 条跑道分道线 + 2 条端线（白，抬 0.01 m 防 z-fight），篮球场边线 + 中线 +
  8 段中圈 + 两个 3 秒区（罚球线收进避开交叠）。
- 旗杆台：2.4 m 方形两层台（台 + 压顶 + 两级踏步）+ 8 段不锈钢旗杆（高 9.5 m，
  顶罩 + 杆箍）+ 双面红旗（2 四边形 × 正反绕向）——高度对齐 `cv_flagpole`（顶 9.36 m）。
- 警察局主体段：3 层 × 5 开间（开间 2.8 m），白墙 + **警蓝色**檐口带（白字带）+
  底部蓝裙带，中开间入口（玻璃门 + 蓝色雨棚 + 台阶），门上方 **警徽位**
  （蓝圆盘 r 0.45 + 金徽芯 r 0.28，双层 8 段扁圆盘）——蓝白配色 + 圆形警徽位是
  公安基层所队的统一形象（公安部派出所外观标准）。
- 警灯条：2.0 m 深灰底座 + 红/蓝/红三个发光段（屋顶安装位）。
- 警徽标识牌：单立柱 + 蓝底牌（上金徽扁圆盘 + 两道白字带）。
- 法院门廊：6 根 8 段圆柱（r 0.45，柱础 + 柱头）+ 双层檐部（檐壁 + 檐口）+
  三角山花（半宽 5.5、高 1.5，坡度约 15°）+ 1.2 m 高台基 + 4 级台阶 + 两侧挡墙 +
  铜色大门（门框 + 过梁）——柱廊 + 山花 + 高台阶是法院（审判机关威仪）通用形制。
- 法院主体段：3 层 + 檐部，5 开间**竖向长窗**（首层窗收短避开门套线脚），
  中央凸出入口廊（配小山花），层间石材线脚 + 角部扶壁，米黄石材色、左右对称。

颜色：校门红 #A83226 / 教学楼米白 / 跑道砖红 / 警蓝 #1D5C9C + 警徽金 #C9A227 /
法院米黄石材 #C8C1B0。全部顶点色（KitMesh.publish → COLOR_0 + CityKit_MatteVertex
材质），零贴图——kit-gltf.ts 的 materialFor() 见 COLOR_0 即走顶点色材质，所以绝不加 map。

## 结构约定（照 build_civic_facilities.py / kit_mesh.py）

- design 空间 y-up（publish 内部 blender_space 转 Blender z-up），正面 = +z。
- 绕向（面法线 = (B−A)×(C−A)，three.js FrontSide 剔除背面）：
  +Y 水平面 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)；−Y 相反；
  θ 递增水平圆环多边形法线朝 −Y，反排朝 +Y；圆柱侧面 (k_low, k_high, k1_high, k1_low) 朝外；
  竖向扁圆盘（警徽，轴 = z）：xy 平面 θ 递增从 +z 看逆时针 → 端盖 (0..n-1) 朝 +z，
  侧面 (back_k, back_k1, front_k1, front_k) 朝外；
  山花棱柱：前三角 (左下, 右下, 顶点) 朝 +z，坡顶 (A,C,C',A')/(B,B',C',C) 朝上外，底面朝 −Y。
- kit_category 显式写（sch_classroom_wing/pol_facade_block/crt_facade_block → 'facade'，
  sch_gate/pol_light_bar/pol_sign → 'street'，sch_playground_floor/sch_flagpole_stand/
  crt_portico → 'ground'）；budget 一律写 W-011 规格值（覆盖类别默认），放 registry 条目里。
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
import kit_texture  # noqa: E402


# ── 颜色（顶点色，0xRRGGBB）────────────────────────────────────────────
SCH_RED = 0xA83226        # 校门红（柱饰/名牌底）
SCH_WALL = 0xE7E3DA       # 教学楼米白外墙
SCH_CORRIDOR = 0xD9D3C7   # 外廊板/柱/栏板 灰白
SCH_GLASS = 0xA9C4D4      # 窗玻璃淡蓝
SCH_RAIL = 0xEFEBE2       # 栏板压顶白
SCH_ROOF = 0xABA69B       # 屋面/女儿墙灰
TRACK_TERRA = 0xB0523C    # 塑胶跑道砖红
FIELD_GREEN = 0x4E8A3C    # 球场硅PU绿
LINE_WHITE = 0xECEAE4     # 场地标线白
POLE_STEEL = 0xBFC4C9     # 旗杆不锈钢
STAND_STONE = 0xB6B2AA    # 旗杆台石材
FLAG_RED = 0xC9342B       # 红旗
POL_BLUE = 0x1D5C9C       # 警蓝（檐口带/雨棚/裙带/徽底）
POL_WALL = 0xEEEEEA       # 警察局白墙
POL_GOLD = 0xC9A227       # 警徽金
POL_GLASS = 0x9FB8C8      # 警察局窗玻璃
POL_BASE_D = 0x3A4046     # 警灯底座深灰
LAMP_RED = 0xC0392B       # 警灯红
LAMP_BLUE = 0x2E6DB4      # 警灯蓝
CRT_STONE = 0xC8C1B0      # 法院米黄石材
CRT_STONE_D = 0xB0A894    # 檐口/线脚深石材
CRT_WHITE = 0xE3DDCF      # 山花/柱头白
CRT_GLASS = 0x9DB0B5      # 竖窗玻璃
CRT_BRONZE = 0x6E5B3A     # 大门铜色


# ── 小工具（与 build_civic_facilities.py 同一套绕向约定）──────────────
def _ring(radius: float, y: float, segments: int) -> list:
    """水平圆环顶点（design 空间 y-up）；θ 递增排列的多边形法线朝 −Y。"""
    return [(radius * math.cos(2 * math.pi * k / segments), y,
             radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]


def _cyl_sides(low, high, segments: int) -> list:
    """圆柱侧面（低环在前、高环在后）→ 法线朝外。"""
    return [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
            for k in range(segments)]


def _prism(mesh: KitMesh, radius: float, y0: float, y1: float, segments: int,
           side_color: int, top_color: int | None = None, cx: float = 0.0, cz: float = 0.0):
    """实心圆柱/棱柱（旗杆、法院柱）：侧面 + 可选顶盖（底面落地不封）。圆心 (cx, cz)。"""
    low = [(cx + radius * math.cos(2 * math.pi * k / segments), y0,
            cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    high = [(cx + radius * math.cos(2 * math.pi * k / segments), y1,
             cz + radius * math.sin(2 * math.pi * k / segments)) for k in range(segments)]
    mesh.surface(low + high, _cyl_sides(low, high, segments), side_color)
    if top_color is not None:
        mesh.surface(high, [tuple(range(segments - 1, -1, -1))], top_color)    # 朝 +Y


def _disc_z(mesh: KitMesh, cx: float, cy: float, cz: float, radius: float,
            depth: float, segments: int, color: int):
    """竖向扁圆盘（警徽位，轴 = z，正面朝 +z）：端盖 ×2 + 侧面。"""
    back = [(cx + radius * math.cos(2 * math.pi * k / segments),
             cy + radius * math.sin(2 * math.pi * k / segments),
             cz - depth / 2) for k in range(segments)]
    front = [(x, y, cz + depth / 2) for x, y, _ in back]
    mesh.surface(back + front, [(k, segments + k, segments + (k + 1) % segments, (k + 1) % segments)
                                for k in range(segments)], color)
    mesh.surface(front, [tuple(range(segments))], color)                       # 朝 +z
    mesh.surface(back, [tuple(range(segments - 1, -1, -1))], color)            # 朝 −z


def _quad(mesh: KitMesh, pts: list, color: int):
    """单片平面（操场标线）：4 顶点 1 四边形（2 三角）。pts 按 +Y 绕向 (x0,z0)→(x0,z1)→(x1,z1)→(x1,z0)。"""
    mesh.surface(pts, [(0, 1, 2, 3)], color)


def _rect_line(mesh: KitMesh, x0: float, x1: float, z0: float, z1: float, y: float, color: int):
    """水平矩形标线（+Y 朝上）。"""
    _quad(mesh, [(x0, y, z0), (x0, y, z1), (x1, y, z1), (x1, y, z0)], color)


# ══ 1. sch_gate 校门（预算 400，street）═════════════════════════════════
def sch_gate_mesh() -> KitMesh:
    mesh = KitMesh()
    # 双门柱：柱身 + 台基 + 帽石 + 红色柱饰（前脸）
    for sx in (-3.6, 3.6):
        mesh.box((sx, 1.7, 0.0), (0.8, 3.4, 0.8), SCH_WALL)
        mesh.box((sx, 0.2, 0.0), (1.0, 0.4, 1.0), STAND_STONE)
        mesh.box((sx, 3.5, 0.0), (1.0, 0.2, 1.0), STAND_STONE)
        mesh.box((sx, 1.7, 0.42), (0.5, 3.0, 0.05), SCH_RED)
    # 主横梁 + 红底名牌 + 白色字带 + 下横梁
    mesh.box((0.0, 3.25, 0.0), (8.4, 0.5, 0.6), SCH_WALL)
    mesh.box((0.0, 3.25, 0.325), (6.8, 0.42, 0.05), SCH_RED)
    mesh.box((0.0, 3.25, 0.355), (5.4, 0.2, 0.03), LINE_WHITE)
    mesh.box((0.0, 2.6, 0.0), (6.8, 0.35, 0.5), SCH_WALL)
    # 门槛（缓坡带）
    mesh.box((0.0, 0.075, 0.55), (6.0, 0.15, 0.9), STAND_STONE)
    # 门卫房（右侧）：房体 + 挑檐顶 + 前窗 + 门 + 山墙窗
    mesh.box((5.6, 1.15, 0.0), (2.4, 2.3, 2.2), SCH_WALL)
    mesh.box((5.6, 2.4, 0.0), (2.8, 0.2, 2.6), SCH_ROOF)
    mesh.box((5.6, 1.5, 1.12), (1.4, 0.8, 0.06), SCH_GLASS)
    mesh.box((4.75, 0.9, 1.12), (0.7, 1.8, 0.06), POL_BASE_D)
    mesh.box((6.8, 1.5, 0.0), (0.12, 0.8, 1.0), SCH_GLASS)
    return mesh


# ══ 2. sch_classroom_wing 教学楼标准段（预算 900，facade）═══════════════
def classroom_wing_mesh() -> KitMesh:
    mesh = KitMesh()
    # 教室体量：16 m 宽（4 开间 × 4.0）× 7.2 m 深 × 10.8 m（3 层 × 3.6）
    mesh.box((0.0, 5.4, -3.6), (16.0, 10.8, 7.2), SCH_WALL)
    bay = (-6.0, -2.0, 2.0, 6.0)
    corridor_y = (1.9, 5.6, 9.1)     # 外廊侧窗心（层板顶 0.25/3.85/7.45 之上）
    rear_y = (1.8, 5.4, 9.0)         # 后墙窗心（层高 3.6 整分）
    # 廊侧（+z）竖向窗带：4 开间 × 3 层
    for cx in bay:
        for fy in corridor_y:
            mesh.box((cx, fy, 0.0), (2.6, 2.0, 0.2), SCH_GLASS)
    # 后墙（−z）窗带
    for cx in bay:
        for fy in rear_y:
            mesh.box((cx, fy, -7.2), (2.6, 2.0, 0.2), SCH_GLASS)
    # 山墙窗（每侧每层 1 条）
    for sx in (-8.0, 8.0):
        for fy in rear_y:
            mesh.box((sx, fy, -4.2), (0.2, 2.0, 2.4), SCH_GLASS)
    # 外廊：3 块走廊板 + 5 根全高方柱 + 3 段实体栏板 + 白色压顶
    for top in (0.25, 3.85, 7.45):
        mesh.box((0.0, top - 0.125, 1.2), (16.0, 0.25, 2.4), SCH_CORRIDOR)
        mesh.box((0.0, top + 0.5, 2.2), (16.0, 1.0, 0.12), SCH_CORRIDOR)
        mesh.box((0.0, top + 1.04, 2.2), (16.0, 0.08, 0.2), SCH_RAIL)
    for cx in (-8.0, -4.0, 0.0, 4.0, 8.0):
        mesh.box((cx, 5.4, 2.0), (0.4, 10.8, 0.4), SCH_CORRIDOR)
    # 屋面 + 四周女儿墙
    mesh.box((0.0, 10.9, -2.4), (16.0, 0.2, 9.6), SCH_ROOF)
    mesh.box((0.0, 11.3, 2.3), (16.0, 0.6, 0.2), SCH_ROOF)
    mesh.box((0.0, 11.3, -7.1), (16.0, 0.6, 0.2), SCH_ROOF)
    for sx in (-7.9, 7.9):
        mesh.box((sx, 11.3, -2.4), (0.2, 0.6, 9.6), SCH_ROOF)
    # 东端楼梯间：出屋面 0.3 m + 女儿墙，门 + 2 条高窗 + 山墙窗
    mesh.box((9.0, 5.55, -1.2), (2.0, 11.1, 3.6), SCH_WALL)
    mesh.box((9.0, 11.25, -1.2), (2.0, 0.3, 3.6), SCH_ROOF)
    mesh.box((9.0, 1.1, 0.6), (1.4, 2.2, 0.12), POL_BASE_D)
    for fy in (5.4, 9.2):
        mesh.box((9.0, fy, 0.6), (1.2, 1.6, 0.12), SCH_GLASS)
    mesh.box((10.0, 5.4, -1.2), (0.12, 1.6, 1.6), SCH_GLASS)
    return mesh


# ══ 3. sch_playground_floor 操场地面（预算 120，ground）═════════════════
def playground_floor_mesh() -> KitMesh:
    mesh = KitMesh()
    # 塑胶跑道整块（31 × 19，厚 0.05）+ 内嵌球场区（22 × 10，顶 0.08）
    mesh.box((0.0, 0.025, 0.0), (31.0, 0.05, 19.0), TRACK_TERRA)
    mesh.box((0.0, 0.055, 0.0), (22.0, 0.05, 10.0), FIELD_GREEN)
    lane_y = 0.06                     # 跑道标线（抬 0.01 防 z-fight）
    for z in (-6.7, -5.8, 5.8, 6.7):  # 4 条分道线
        _rect_line(mesh, -11.0, 11.0, z - 0.06, z + 0.06, lane_y, LINE_WHITE)
    for x in (-11.9, 11.9):           # 2 条端线
        _rect_line(mesh, x - 0.06, x + 0.06, -5.0, 5.0, lane_y, LINE_WHITE)
    court_y = 0.09                    # 球场标线（场区顶 0.08 之上）
    _rect_line(mesh, -7.5, 7.5, -4.0, -3.88, court_y, LINE_WHITE)   # 边线 ×4（角部让位）
    _rect_line(mesh, -7.5, 7.5, 3.88, 4.0, court_y, LINE_WHITE)
    _rect_line(mesh, -7.5, -7.38, -4.0, 4.0, court_y, LINE_WHITE)
    _rect_line(mesh, 7.38, 7.5, -4.0, 4.0, court_y, LINE_WHITE)
    _rect_line(mesh, -0.06, 0.06, -4.0, -1.75, court_y, LINE_WHITE)  # 中线（让开中圈）
    _rect_line(mesh, -0.06, 0.06, 1.75, 4.0, court_y, LINE_WHITE)
    # 中圈：8 段环形（r 1.5–1.7）
    seg = 8
    outer = _ring(1.7, court_y, seg)
    inner = _ring(1.5, court_y, seg)
    mesh.surface(inner + outer, [(k, (k + 1) % seg, seg + (k + 1) % seg, seg + k)
                                 for k in range(seg)], LINE_WHITE)
    # 两个 3 秒区：两侧边线 + 罚球线（罚球线收进避开边线交叠）
    for sx, x0, x1, xf in ((-1, -7.5, -4.2, -4.2), (1, 4.2, 7.5, 4.2)):
        _rect_line(mesh, x0, x1, 1.64, 1.76, court_y, LINE_WHITE)
        _rect_line(mesh, x0, x1, -1.76, -1.64, court_y, LINE_WHITE)
        _rect_line(mesh, xf - 0.06, xf + 0.06, -1.64, 1.64, court_y, LINE_WHITE)
    return mesh


# ══ 4. sch_flagpole_stand 旗杆台 + 旗杆（预算 150，ground）══════════════
def flagpole_stand_mesh() -> KitMesh:
    mesh = KitMesh()
    # 台：基层 + 压顶 + 两级踏步
    mesh.box((0.0, 0.2, 0.0), (2.4, 0.4, 2.4), STAND_STONE)
    mesh.box((0.0, 0.45, 0.0), (2.6, 0.1, 2.6), STAND_STONE)
    mesh.box((0.0, 0.1, 1.6), (2.0, 0.2, 0.8), STAND_STONE)
    mesh.box((0.0, 0.3, 1.0), (2.0, 0.2, 0.4), STAND_STONE)
    # 旗杆：8 段圆柱 + 顶罩 + 杆箍
    _prism(mesh, 0.07, 0.5, 9.5, 8, POLE_STEEL, POLE_STEEL)
    mesh.box((0.0, 9.56, 0.0), (0.16, 0.12, 0.16), POLE_STEEL)
    mesh.box((0.0, 0.6, 0.0), (0.28, 0.2, 0.28), POLE_STEEL)
    # 红旗（双面，两片四边形各正反绕向）
    flag = [(0.07, 9.3, 0.02), (0.6, 9.28, 0.06), (1.1, 9.24, 0.03),
            (1.1, 8.74, 0.03), (0.6, 8.72, 0.06), (0.07, 8.7, 0.02)]
    mesh.surface(flag, [(0, 1, 4, 5), (1, 2, 3, 4)], FLAG_RED)
    mesh.surface(flag, [(5, 4, 1, 0), (4, 3, 2, 1)], FLAG_RED)
    return mesh


# ══ 5. pol_facade_block 警察局主体段（预算 700，facade）═════════════════
def police_block_mesh() -> KitMesh:
    mesh = KitMesh()
    # 体量：14 m 宽（5 开间 × 2.8）× 8 m 深 × 10.8 m（3 层 × 3.6）
    mesh.box((0.0, 5.4, -4.0), (14.0, 10.8, 8.0), POL_WALL)
    bay = (-5.6, -2.8, 0.0, 2.8, 5.6)
    floor_y = (1.9, 5.5, 9.1)
    # 前墙窗带：5 开间 × 3 层 − 中开间首层（改入口）
    for cx in bay:
        for fy in floor_y:
            if cx == 0.0 and fy == 1.9:
                continue
            mesh.box((cx, fy, 0.0), (1.8, 1.8, 0.2), POL_GLASS)
    # 后墙窗带 + 山墙窗带
    for cx in bay:
        for fy in floor_y:
            mesh.box((cx, fy, -8.0), (1.8, 1.8, 0.2), POL_GLASS)
    for sx in (-7.0, 7.0):
        for fy in floor_y:
            mesh.box((sx, fy, -4.0), (0.2, 1.8, 2.2), POL_GLASS)
    # 中开间入口：玻璃门 + 蓝色雨棚 + 台阶
    mesh.box((0.0, 1.35, 0.1), (2.6, 2.7, 0.2), POL_BASE_D)
    mesh.box((0.0, 3.0, 0.9), (4.0, 0.25, 1.8), POL_BLUE)
    mesh.box((0.0, 0.075, 0.9), (3.4, 0.15, 1.0), STAND_STONE)
    # 檐口警蓝色带 + 白字带（屋面下）
    mesh.box((0.0, 10.4, 0.1), (14.0, 0.8, 0.2), POL_BLUE)
    mesh.box((0.0, 10.4, 0.225), (9.0, 0.35, 0.05), LINE_WHITE)
    # 警徽位：蓝圆盘 + 金徽芯（门上方墙面）
    _disc_z(mesh, 0.0, 3.9, 0.05, 0.45, 0.1, 8, POL_BLUE)
    _disc_z(mesh, 0.0, 3.9, 0.11, 0.28, 0.1, 8, POL_GOLD)
    # 底部蓝裙带 + 屋面 + 四周女儿墙
    mesh.box((0.0, 0.3, 0.05), (14.0, 0.6, 0.1), POL_BLUE)
    mesh.box((0.0, 10.9, -4.0), (14.0, 0.2, 8.0), SCH_ROOF)
    mesh.box((0.0, 11.4, 0.0), (14.0, 0.8, 0.2), SCH_ROOF)
    mesh.box((0.0, 11.4, -7.9), (14.0, 0.8, 0.2), SCH_ROOF)
    for sx in (-6.9, 6.9):
        mesh.box((sx, 11.4, -4.0), (0.2, 0.8, 8.0), SCH_ROOF)
    return mesh


# ══ 6. pol_light_bar 屋顶警灯条（预算 60，street）═══════════════════════
def light_bar_mesh() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0.0, 0.1, 0.0), (2.0, 0.2, 0.4), POL_BASE_D)
    for cx, color in ((-0.6, LAMP_RED), (0.0, LAMP_BLUE), (0.6, LAMP_RED)):
        mesh.box((cx, 0.29, 0.0), (0.5, 0.18, 0.3), color)
    return mesh


# ══ 7. pol_sign 立式警徽标识牌（预算 80，street）════════════════════════
def police_sign_mesh() -> KitMesh:
    mesh = KitMesh()
    mesh.box((0.0, 0.9, 0.0), (0.14, 1.8, 0.14), POL_BASE_D)       # 立柱
    mesh.box((0.0, 1.9, 0.0), (1.3, 0.9, 0.08), POL_BLUE)          # 蓝底牌
    _disc_z(mesh, 0.0, 2.05, 0.05, 0.2, 0.06, 6, POL_GOLD)         # 金徽位
    mesh.box((0.0, 1.7, 0.05), (1.0, 0.22, 0.02), LINE_WHITE)      # 白字带 ×2
    mesh.box((0.0, 1.52, 0.05), (0.8, 0.12, 0.02), LINE_WHITE)
    return mesh


# ══ 8. crt_portico 法院门廊（预算 800，ground）══════════════════════════
def portico_mesh() -> KitMesh:
    mesh = KitMesh()
    # 高台基 + 4 级台阶（每级宽 10.8，落在临街 +z 侧）+ 两侧挡墙
    mesh.box((0.0, 0.6, 2.25), (12.0, 1.2, 4.5), CRT_STONE)
    for i, top in enumerate((0.96, 0.72, 0.48, 0.24)):
        mesh.box((0.0, top / 2, 4.75 + 0.5 * i), (10.8, top, 0.5), CRT_STONE)
    for sx in (-5.7, 5.7):
        mesh.box((sx, 0.5, 5.5), (0.6, 1.0, 1.8), CRT_STONE)
    mesh.box((0.0, 1.28, 2.25), (12.3, 0.16, 4.6), CRT_STONE_D)    # 台基压顶线脚
    # 6 根圆柱（8 段，r 0.45，柱础 + 柱头）
    for cx in (-5.0, -3.0, -1.0, 1.0, 3.0, 5.0):
        _prism(mesh, 0.45, 1.2, 5.4, 8, CRT_WHITE, CRT_WHITE, cx=cx, cz=2.6)
        mesh.box((cx, 1.35, 2.6), (1.1, 0.3, 1.1), CRT_STONE)
        mesh.box((cx, 5.25, 2.6), (1.1, 0.3, 1.1), CRT_WHITE)
    # 檐部：檐壁 + 檐口 + 三角山花（半宽 5.5，高 1.5，坡约 15°）
    mesh.box((0.0, 5.7, 2.6), (11.6, 0.6, 3.0), CRT_STONE)
    mesh.box((0.0, 6.15, 2.6), (12.4, 0.3, 3.4), CRT_STONE_D)
    zf, zb, hw = 3.0, 2.2, 5.5
    verts = [(-hw, 6.3, zf), (hw, 6.3, zf), (0.0, 7.8, zf),
             (-hw, 6.3, zb), (hw, 6.3, zb), (0.0, 7.8, zb)]
    mesh.surface(verts, [(0, 1, 2), (4, 3, 5), (0, 2, 5, 3), (1, 4, 5, 2), (0, 3, 4, 1)],
                 CRT_WHITE)
    # 铜色大门 + 门框（贴台基后缘，供整栋拼装时对位；门廊临街面保持全开）
    mesh.box((0.0, 2.7, 0.11), (3.0, 3.0, 0.22), CRT_BRONZE)
    for sx in (-1.7, 1.7):
        mesh.box((sx, 2.7, 0.12), (0.25, 3.0, 0.24), CRT_STONE_D)
    mesh.box((0.0, 4.35, 0.12), (3.65, 0.3, 0.24), CRT_STONE_D)
    return mesh


# ══ 9. crt_facade_block 法院主体段（预算 700，facade）═══════════════════
def court_block_mesh() -> tuple[KitMesh, KitMesh]:
    """法院主体段。W-019 起返回 (石墙网格, 玻璃窗网格)：石墙走砌块贴图，窗走纯色材质。

    形制与尺寸不变（15 × 8 × 11.4 m、5 开间、线脚/扶壁/檐部/入口山花）。
    原来整件一个顶点色材质，现在拆两件只是为了"窗玻璃不能被石材贴图印上砌缝"。
    """
    mesh = KitMesh()
    glass = KitMesh()
    # 体量：15 m 宽（5 开间 × 3.0）× 8 m 深 × 11.4 m（3 层 × 3.6 + 檐藏）
    mesh.box((0.0, 5.7, -4.0), (15.0, 11.4, 8.0), CRT_STONE)
    bay = (-6.0, -3.0, 0.0, 3.0, 6.0)
    # 竖向长窗：前墙 4 开间 × 3 层 + 中开间顶层（下两层被入口廊遮住）
    for cx in bay:
        for fy, h in ((2.0, 2.2), (5.4, 2.6), (9.0, 2.6)):
            if cx == 0.0 and fy == 2.0:
                continue
            if cx == 0.0 and fy == 5.4:
                continue
            glass.box((cx, fy, 0.0), (1.4, h, 0.2), CRT_GLASS)
    # 后墙竖窗 + 山墙竖窗
    for cx in bay:
        for fy, h in ((2.0, 2.2), (5.4, 2.6), (9.0, 2.6)):
            glass.box((cx, fy, -8.0), (1.4, h, 0.2), CRT_GLASS)
    for sx in (-7.5, 7.5):
        for fy in (2.0, 5.4, 9.0):
            glass.box((sx, fy, -4.0), (0.2, 2.2, 1.6), CRT_GLASS)
    # 中央入口廊：凸出体 + 门 + 廊窗 + 檐口 + 小山花
    mesh.box((0.0, 3.0, 0.5), (4.6, 6.0, 1.0), CRT_STONE_D)
    mesh.box((0.0, 1.5, 1.05), (2.0, 3.0, 0.1), CRT_BRONZE)
    for sx in (-1.0, 1.0):
        glass.box((sx, 4.2, 1.05), (1.2, 2.4, 0.1), CRT_GLASS)
    mesh.box((0.0, 6.15, 0.5), (5.0, 0.3, 1.3), CRT_STONE_D)
    zf, zb, hw = 0.85, 0.15, 2.3
    verts = [(-hw, 6.3, zf), (hw, 6.3, zf), (0.0, 7.4, zf),
             (-hw, 6.3, zb), (hw, 6.3, zb), (0.0, 7.4, zb)]
    mesh.surface(verts, [(0, 1, 2), (4, 3, 5), (0, 2, 5, 3), (1, 4, 5, 2), (0, 3, 4, 1)],
                 CRT_WHITE)
    # 层间石材线脚 + 底部勒脚 + 角部扶壁
    # 扶壁必须比线脚（正面 z 0.15）再凸出 0.01 m：原来两者正面都在 z = 0.15，正好共面 →
    # W-019 预览里 8 个交点（4 道线脚 × 2 根内侧扶壁）各出现一个闪烁黑方块。
    for fy in (3.6, 7.2):
        mesh.box((0.0, fy, 0.075), (15.0, 0.25, 0.15), CRT_STONE_D)
    mesh.box((0.0, 0.4, 0.05), (15.0, 0.8, 0.1), CRT_STONE_D)
    for sx in (-4.5, 4.5, -7.1, 7.1):
        mesh.box((sx, 5.4, 0.08), (0.35, 10.8, 0.16), CRT_STONE_D)
    # 檐藏 + 女儿墙 + 入口台阶
    mesh.box((0.0, 11.1, 0.05), (15.0, 0.6, 0.1), CRT_STONE_D)
    mesh.box((0.0, 11.7, 0.0), (15.0, 0.6, 0.2), CRT_STONE_D)
    mesh.box((0.0, 11.5, -4.0), (15.0, 0.2, 8.0), SCH_ROOF)
    mesh.box((0.0, 0.09, 1.6), (3.4, 0.18, 0.6), CRT_STONE)
    mesh.box((0.0, 0.27, 1.15), (3.4, 0.18, 0.3), CRT_STONE)
    return mesh, glass


# （组件 id, 规格预算, 类别, 构建函数, 粗糙度, 期望 min, 期望 max）
CIVIC_BUILDERS = (
    ('sch_gate', 400, 'street', sch_gate_mesh, 0.7,
     (-4.2, 0.0, -1.3), (7.0, 3.6, 1.3)),
    ('sch_classroom_wing', 900, 'facade', classroom_wing_mesh, 0.85,
     (-8.2, 0.0, -7.3), (10.06, 11.6, 2.4)),
    ('sch_playground_floor', 120, 'ground', playground_floor_mesh, 0.9,
     (-15.5, 0.0, -9.5), (15.5, 0.09, 9.5)),
    ('sch_flagpole_stand', 150, 'ground', flagpole_stand_mesh, 0.5,
     (-1.3, 0.0, -1.3), (1.3, 9.62, 2.0)),
    ('pol_facade_block', 700, 'facade', police_block_mesh, 0.85,
     (-7.1, 0.0, -8.1), (7.1, 11.8, 1.8)),
    ('pol_light_bar', 60, 'street', light_bar_mesh, 0.5,
     (-1.0, 0.0, -0.2), (1.0, 0.38, 0.2)),
    ('pol_sign', 80, 'street', police_sign_mesh, 0.5,
     (-0.65, 0.0, -0.07), (0.65, 2.35, 0.08)),
    ('crt_portico', 800, 'ground', portico_mesh, 0.75,
     (-6.2, 0.0, -0.05), (6.2, 7.8, 6.5)),
    ('crt_facade_block', 700, 'facade', court_block_mesh, 0.85,
     (-7.6, 0.0, -8.1), (7.6, 12.0, 1.9)),
)

SHOTS = [
    ('sch_gate', 1, (12.0, 5.5, 13.0), (1.4, 1.6, 0.0)),
    ('sch_classroom_wing', 1, (24.0, 13.0, 30.0), (1.0, 5.2, 0.0)),
    ('sch_playground_floor', 1, (28.0, 26.0, 32.0), (0.0, 0.0, 0.0)),
    ('sch_flagpole_stand', 1, (12.0, 9.0, 18.0), (0.0, 4.6, 0.0)),
    ('pol_facade_block', 1, (22.0, 12.0, 26.0), (0.0, 5.4, 0.0)),
    ('pol_light_bar', 1, (3.0, 1.5, 3.2), (0.0, 0.2, 0.0)),
    ('pol_sign', 1, (3.0, 2.4, 4.0), (0.0, 1.7, 0.0)),
    ('crt_portico', 1, (15.0, 7.5, 19.0), (0.0, 3.6, 2.6)),
    ('crt_facade_block', 1, (23.0, 13.0, 28.0), (0.0, 5.8, 0.0)),
]


def author_bounds(mesh: bpy.types.Mesh):
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y) for v in mesh.vertices]))
    return ([round(min(axis), 3) for axis in axes], [round(max(axis), 3) for axis in axes])


def export_glb(out: Path, category: str, module: str, variants=(1,)) -> dict[str, str]:
    """<category>/<module>/vN.glb（kit-registry.test.ts：file 必须在 category/ 目录下）。"""
    folder = out / category / module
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
        files[f'v{variant}'] = f'{category}/{module}/v{variant}.glb'
        print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return files


def write_registry(out: Path, entries: dict) -> None:
    """只新增/覆盖 sch_*/pol_*/crt_* 条目；其余条目逐字节不动。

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
            raise RuntimeError('registry.json 不是规范格式且已存在 sch_*/pol_*/crt_* 条目，'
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
    world = bpy.data.worlds.new('CivicBuildingsWorld')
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
    camera.clip_end = 200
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
    """构建 9 件（各 1 变体，顶点色、无贴图，kit_category 显式）。返回 registry 条目。"""
    entries = {}
    for module, budget, category, builder, roughness, lo, hi in CIVIC_BUILDERS:
        builder().publish(module, 1, category, (budget, list(lo), list(hi)),
                          fits='civic,generic', roughness=roughness)
        obj = bpy.data.objects[f'{module}__v1']
        obj.data.calc_loop_triangles()
        tris = len(obj.data.loop_triangles)
        lo_actual, hi_actual = author_bounds(obj.data)
        entry = {
            'category': category,
            'fits': ['civic', 'generic'],
            'budget': budget,
            'preview': f'catalog/{module}.png',
            'variants': 1,
            'triangles': tris,
            'bounds': {'min': lo_actual, 'max': hi_actual},
            'materials': [slot.material.name for slot in obj.material_slots if slot.material],
            'source': f'KIT_{module}',
        }
        if out is not None:
            entry['file'] = export_glb(out, category, module, (1,))
        entries[module] = entry
        print(f'{module}: triangles {tris}/{budget}, category {category}, bounds {lo_actual}..{hi_actual}',
              flush=True)
    return entries


# ══ W-019：crt_facade_block 贴图件（石墙砌块 + UV）════════════════════════════
# 硬约束：**石墙不建 Col 颜色属性**——`world/src/city/kit-gltf.ts#materialFor()` 见到 COLOR_0 就换成
# 顶点色材质、GLB 自带的贴图在浏览器里恒为 null（见 kit_texture 模块 docstring）。
# 两件对象：crt_facade_block__v1（石墙，贴图）+ crt_facade_block__v1__glass（窗，纯色）。
CRT_ASHLAR_TILE = kit_texture.ASHLAR_TILE       # 1.2 m tile：v 以整件底面 0 m 起算，砌缝按 0.3 m 分层
CRT_SHOT = ((17.0, 9.0, 22.0), (0.0, 5.6, 0.0))


def publish_court_block(material) -> tuple[int, list, list]:
    """建两件网格、写 UV、挂材质；返回 (合计三角, 最小角点, 最大角点)。"""
    walls, glass = court_block_mesh()
    for name, builder, mats, uv in (
        ('crt_facade_block__v1', walls, [material], True),
        ('crt_facade_block__v1__glass', glass, [
            kit_texture.other_material('CityKit_CourtGlass', CRT_GLASS, roughness=0.35)], False),
    ):
        if name in bpy.data.objects:
            raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([blender_space(v, False) for v in builder.vertices], [], builder.faces)
        mesh.update()
        if uv:
            kit_texture.set_uv(mesh, CRT_ASHLAR_TILE)
        for item in mats:
            mesh.materials.append(item)
        collection = bpy.data.collections.get('KIT_crt_facade_block')
        if collection is None:
            collection = bpy.data.collections.new('KIT_crt_facade_block')
            bpy.context.scene.collection.children.link(collection)
        collection['kit_category'] = 'facade'
        collection['kit_fits'] = 'civic,generic'
        collection.objects.link(bpy.data.objects.new(name, mesh))
    triangles = 0
    low, high = [], [None, None, None]
    for obj in bpy.data.collections['KIT_crt_facade_block'].objects:
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y)
                      for obj in bpy.data.collections['KIT_crt_facade_block'].objects
                      for v in obj.data.vertices]))
    low = [round(min(axis), 3) for axis in axes]
    high = [round(max(axis), 3) for axis in axes]
    print(f'crt_facade_block: triangles {triangles}/700, bounds {low}..{high}', flush=True)
    if triangles > 700:
        raise ValueError(f'crt_facade_block: {triangles} 三角超过预算 700')
    return triangles, low, high


def export_court_block(out: Path) -> tuple[int, list, list]:
    folder = out / 'facade' / 'crt_facade_block'
    folder.mkdir(parents=True, exist_ok=True)
    triangles, low, high = publish_court_block(
        kit_texture.texture_material('CityKit_CourtAshlar',
                                    kit_texture.load_texture(out / 'textures' / 'crt-ashlar.png',
                                                             'crt-ashlar'),
                                    roughness=0.88))
    bpy.ops.object.select_all(action='DESELECT')
    for obj in bpy.data.collections['KIT_crt_facade_block'].objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = bpy.data.collections['KIT_crt_facade_block'].objects[0]
    target = folder / 'v1.glb'
    bpy.ops.export_scene.gltf(filepath=str(target), export_format='GLB', use_selection=True,
                              export_apply=True, export_yup=True)
    print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return triangles, low, high


def render_court_catalog(out: Path) -> None:
    catalog = out / 'catalog'
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = collection.name != 'KIT_crt_facade_block'
    for obj in bpy.data.collections['KIT_crt_facade_block'].objects:
        obj.hide_render = False
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('CourtWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    scene.world = world
    sun = bpy.data.lights.new('CourtSun', 'SUN')
    sun.energy = 3.0
    sun_obj = bpy.data.objects.new('CourtSun', sun)
    sun_obj.rotation_euler = Vector((-0.7, -0.4, -0.6)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('CourtCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 200
    cam = bpy.data.objects.new('CourtCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = Vector(blender_space(CRT_SHOT[0], False))
    cam.rotation_euler = (Vector(blender_space(CRT_SHOT[1], False)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(catalog / 'crt_facade_block__v1.png')
    bpy.ops.render.render(write_still=True)
    shutil.copyfile(catalog / 'crt_facade_block__v1.png', catalog / 'crt_facade_block.png')
    print(f'catalog → {catalog / "crt_facade_block__v1.png"} + crt_facade_block.png', flush=True)


# ══ W-023：pol_facade_block 贴图件（白墙抹灰 + 窗玻璃纯色）════════════════════════
# 硬约束：**墙不建 Col 颜色属性**（见 kit_texture 模块 docstring）。
# 两件对象：pol_facade_block__v1（墙，贴图）+ pol_facade_block__v1__glass（窗，纯色）。
# 墙用 cs-arcade-plaster 同款抹灰贴图（白墙 POL_WALL 自色乘）；三角与原来一致。
POL_PLASTER_TILE = kit_texture.PLASTER_TILE
POL_SHOT = ((22.0, 12.0, 26.0), (0.0, 5.4, 0.0))


def publish_pol_facade(material) -> tuple[int, list, list]:
    """建两件网格（墙贴图 + 窗纯色）、写 UV；返回 (合计三角, 最小角点, 最大角点)。"""
    source = police_block_mesh()
    # 只把玻璃窗拆出来单独走纯色材质（否则窗玻璃会被抹灰贴图印上勒脚暗带/颗粒，读成"脏玻璃"）。
    # 其余色块（白墙/警蓝带/金徽/屋面）留在墙网格里整体贴抹灰：抹灰是中性白底 + 极轻颗粒，
    # 乘在蓝/金色块上只带一点墙面质感，近景仍读作警蓝/金徽——可接受（W-023 实测）。
    # KitMesh 不记录 box 分组，只能按"面所属顶点的颜色"拆分：每个 box 8 顶点同色。
    glass = KitMesh()
    wall = KitMesh()
    for face in source.faces:
        color = source.colors[face[0]]
        target = glass if color == POL_GLASS else wall
        remap = {}
        for index in face:
            if index not in remap:
                remap[index] = len(target.vertices)
                target.vertices.append(source.vertices[index])
                target.colors.append(source.colors[index])
        target.faces.append(tuple(remap[index] for index in face))
    for name, builder, mats, uv in (
        ('pol_facade_block__v1', wall, [material], True),
        ('pol_facade_block__v1__glass', glass, [
            kit_texture.other_material('CityKit_PolGlass', POL_GLASS, roughness=0.35)], False),
    ):
        if name in bpy.data.objects:
            raise ValueError(f'{name} 已存在；每次构建请用新的 Blender 场景')
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([blender_space(v, False) for v in builder.vertices], [], builder.faces)
        mesh.update()
        if uv:
            kit_texture.set_uv(mesh, POL_PLASTER_TILE)
        for item in mats:
            mesh.materials.append(item)
        collection = bpy.data.collections.get('KIT_pol_facade_block')
        if collection is None:
            collection = bpy.data.collections.new('KIT_pol_facade_block')
            bpy.context.scene.collection.children.link(collection)
        collection['kit_category'] = 'facade'
        collection['kit_fits'] = 'civic,generic'
        collection.objects.link(bpy.data.objects.new(name, mesh))
    triangles = 0
    for obj in bpy.data.collections['KIT_pol_facade_block'].objects:
        obj.data.calc_loop_triangles()
        triangles += len(obj.data.loop_triangles)
    axes = list(zip(*[(v.co.x, v.co.z, -v.co.y)
                      for obj in bpy.data.collections['KIT_pol_facade_block'].objects
                      for v in obj.data.vertices]))
    low = [round(min(axis), 3) for axis in axes]
    high = [round(max(axis), 3) for axis in axes]
    print(f'pol_facade_block: triangles {triangles}/700, bounds {low}..{high}', flush=True)
    if triangles > 700:
        raise ValueError(f'pol_facade_block: {triangles} 三角超过预算 700')
    return triangles, low, high


def export_pol_facade(out: Path) -> tuple[int, list, list]:
    folder = out / 'facade' / 'pol_facade_block'
    folder.mkdir(parents=True, exist_ok=True)
    triangles, low, high = publish_pol_facade(
        kit_texture.texture_material('CityKit_PolPlaster',
                                    kit_texture.load_texture(out / 'textures' / 'cs-arcade-plaster.png',
                                                             'cs-arcade-plaster'),
                                    roughness=0.9, color=kit_texture.unit_tuple(POL_WALL)))
    bpy.ops.object.select_all(action='DESELECT')
    for obj in bpy.data.collections['KIT_pol_facade_block'].objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = bpy.data.collections['KIT_pol_facade_block'].objects[0]
    target = folder / 'v1.glb'
    bpy.ops.export_scene.gltf(filepath=str(target), export_format='GLB', use_selection=True,
                              export_apply=True, export_yup=True)
    print(f'export → {target} ({target.stat().st_size} bytes)', flush=True)
    return triangles, low, high


def render_pol_facade_catalog(out: Path) -> None:
    catalog = out / 'catalog'
    for collection in bpy.data.collections:
        if collection.name.startswith('KIT_'):
            collection.hide_render = collection.name != 'KIT_pol_facade_block'
    for obj in bpy.data.collections['KIT_pol_facade_block'].objects:
        obj.hide_render = False
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('PolWorld')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.72, 0.76, 0.80, 1)
    scene.world = world
    sun = bpy.data.lights.new('PolSun', 'SUN')
    sun.energy = 3.0
    sun_obj = bpy.data.objects.new('PolSun', sun)
    sun_obj.rotation_euler = Vector((-0.6, -0.5, -0.7)).to_track_quat('-Z', 'Y').to_euler()
    scene.collection.objects.link(sun_obj)
    camera = bpy.data.cameras.new('PolCam')
    camera.lens = 50
    camera.clip_start = 0.05
    camera.clip_end = 200
    cam = bpy.data.objects.new('PolCam', camera)
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = Vector(blender_space(POL_SHOT[0], False))
    cam.rotation_euler = (Vector(blender_space(POL_SHOT[1], False)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(catalog / 'pol_facade_block__v1.png')
    bpy.ops.render.render(write_still=True)
    shutil.copyfile(catalog / 'pol_facade_block__v1.png', catalog / 'pol_facade_block.png')
    print(f'catalog → {catalog / "pol_facade_block__v1.png"} + pol_facade_block.png', flush=True)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument('--export', type=Path, default=None,
                        help='kit 根目录；给了就导出 GLB + 写 registry + 渲染预览')
    parser.add_argument('--no-catalog', action='store_true', help='跳过 catalog 预览渲染（只导出）')
    parser.add_argument('--only-court', action='store_true',
                        help='W-019：只重做 crt_facade_block（贴图 + GLB + 只覆盖它的 registry 条目 + 预览）')
    parser.add_argument('--only-pol-facade', action='store_true',
                        help='W-023：只重做 pol_facade_block（贴图 + GLB + 只覆盖它的 registry 条目 + 预览）')
    args = parser.parse_args(argv)
    out = args.export
    if out is not None and not out.is_absolute():
        out = ROOT / out

    reset_scene()
    if args.only_pol_facade:
        if out is None:
            raise SystemExit('--only-pol-facade 需要 --export <kit 目录>')
        # 抹灰贴图由 build_cs.py --only-cs-textures 先落盘；这里只读（不重写，避免字节漂移）
        if not (out / 'textures' / 'cs-arcade-plaster.png').is_file():
            print(f'plaster texture → {kit_texture.save_plaster(out / "textures" / "cs-arcade-plaster.png")}',
                  flush=True)
        triangles, low, high = export_pol_facade(out)
        registry_path = out / 'registry.json'
        original = registry_path.read_text(encoding='utf-8')
        registry = json.loads(original)
        if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' != original:
            raise RuntimeError('registry.json 不是规范格式；拒绝整文件重写（会动到别人的条目）')
        entry = dict(registry['modules']['pol_facade_block'])
        entry['file'] = {'v1': 'facade/pol_facade_block/v1.glb'}
        entry['triangles'] = triangles
        entry['bounds'] = {'min': low, 'max': high}
        entry['materials'] = ['CityKit_PolPlaster', 'CityKit_PolGlass']
        registry['modules']['pol_facade_block'] = entry
        registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                                 encoding='utf-8', newline='')
        print(f'registry → {registry_path}（覆盖 pol_facade_block）', flush=True)
        if not args.no_catalog:
            render_pol_facade_catalog(out)
        print(json.dumps({'pol_facade_block': triangles}, ensure_ascii=False), flush=True)
        return

    if args.only_court:
        if out is None:
            raise SystemExit('--only-court 需要 --export <kit 目录>')
        print(f'ashlar texture → {kit_texture.save_ashlar(out / "textures" / "crt-ashlar.png")}', flush=True)
        triangles, low, high = export_court_block(out)
        registry_path = out / 'registry.json'
        original = registry_path.read_text(encoding='utf-8')
        registry = json.loads(original)
        if json.dumps(registry, ensure_ascii=False, indent=2) + '\n' != original:
            raise RuntimeError('registry.json 不是规范格式；拒绝整文件重写（会动到别人的条目）')
        entry = dict(registry['modules']['crt_facade_block'])
        entry['file'] = {'v1': 'facade/crt_facade_block/v1.glb'}
        entry['triangles'] = triangles
        entry['bounds'] = {'min': low, 'max': high}
        entry['materials'] = ['CityKit_CourtAshlar', 'CityKit_CourtGlass']
        registry['modules']['crt_facade_block'] = entry
        registry_path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + '\n',
                                 encoding='utf-8', newline='')
        print(f'registry → {registry_path}（覆盖 crt_facade_block）', flush=True)
        if not args.no_catalog:
            render_court_catalog(out)
        print(json.dumps({'crt_facade_block': triangles}, ensure_ascii=False), flush=True)
        return

    entries = build_batch(out)

    if out is None:
        print('未给 --export：只建集合，不导出。', flush=True)
        return

    write_registry(out, entries)
    if not args.no_catalog:
        render_catalog(out, SHOTS)

    print(json.dumps({'civicBuildingsTriangles': {name: e['triangles'] for name, e in entries.items()}},
                     ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
