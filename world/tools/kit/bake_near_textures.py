# -*- coding: utf-8 -*-
"""为近景裸顶点色 kit GLB 烘焙程序化建筑贴图与 TEXCOORD_0（P3 近景贴图覆盖）。

安全规则：
- 只处理未压缩 glTF 2.0 GLB；遇到 EXT_meshopt_compression / KHR_draco_mesh_compression
  或非 FLOAT(5126) POSITION 的文件直接跳过，绝不损坏压缩 bufferView。
- 幂等：默认跳过已有 `images` 的 GLB，避免重复写入。
- 严格遵守 glTF 2.0 4 字节对齐（JSON chunk 用空格 0x20 补齐，BIN chunk 与每个新增
  bufferView 用 0x00 补齐）。

用法（仓库根目录）：
    python world/tools/kit/bake_near_textures.py
    python world/tools/kit/bake_near_textures.py --dry-run
"""
from __future__ import annotations

import argparse
import io
import json
import random
import struct
import sys
import zlib
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
KIT_DIR = ROOT / 'world' / 'assets' / 'city' / 'kit'
REGISTRY_PATH = KIT_DIR / 'registry.json'

JSON_CHUNK_TYPE = 0x4E4F534A
BIN_CHUNK_TYPE = 0x004E4942
FLOAT_COMPONENT_TYPE = 5126
ARRAY_BUFFER_TARGET = 34962
BLOCKED_EXTENSIONS = {'EXT_meshopt_compression', 'KHR_draco_mesh_compression'}

TARGET_MODULES: dict[str, str] = {
    # 沿街商铺（512x512）
    'shopfront_a': 'storefront',
    'uv_shop': 'storefront',
    'of_shop': 'storefront',
    'of_bank': 'storefront',
    # 住宅底层与入户门厅（256x256）
    'rs_base': 'residential_base',
    'rs_entry': 'residential_base',
    # 住宅与商业街上层窗/阳台（256x256）
    'rs_window': 'residential_window',
    'rs_balcony': 'residential_window',
    'cs_upper_window': 'residential_window',
    # 办公立面（256x256）
    'of_glass_mid': 'office_facade',
    'of_punch': 'office_facade',
    'of_ribbon': 'office_facade',
    # 街道设施与轨交（256x256）
    'st2_traffic_light': 'street_metal_caution',
    'st2_railing': 'street_metal_caution',
    'st2_metro_entrance': 'street_metal_caution',
    'st2_bike': 'street_metal',
    # 塔楼/写字楼（tw_*，12 件）
    'tw_curtain': 'tower_curtain',
    'tw_curtain_x3': 'tower_curtain',
    'tw_corner': 'tower_curtain',
    'tw_band': 'tower_curtain',
    'tw_fin_strip': 'tower_fin',
    'tw_vertical': 'tower_fin',
    'tw_balcony_office': 'tower_fin',
    'tw_mech_band': 'tower_mech',
    'tw_spandrel': 'tower_mech',
    'tw_lobby': 'tower_lobby',
    'tw_podium_glass': 'tower_lobby',
    'tw_entrance_canopy': 'tower_lobby',
    # 城中村（uv_*，6 件）
    'uv_blank': 'uv_wall',
    'uv_balcony': 'uv_wall',
    'uv_window': 'uv_window',
    'uv_window_ac': 'uv_window',
    'uv_stair_door': 'uv_stair_door',
    'uv_wire': 'uv_wire',
    # 住宅补齐（rs_*，3 件）
    'rs_ac_louver': 'rs_ac_louver',
    'rs_bay': 'rs_bay',
    'rs_core': 'rs_core',
    # 绿化与乔灌木（gr_* + tree，6 件）
    'gr_banyan': 'greenery',
    'gr_bauhinia': 'greenery',
    'gr_palm': 'greenery',
    'gr_planter': 'greenery',
    'gr_shrub': 'greenery',
    'tree': 'greenery',
    # 通用市政街件（3 件）
    'hydrant': 'street_furniture',
    'lamp': 'street_furniture',
    'pole': 'street_furniture',
    # 中山纪念图书馆（zsml_*，16 件）
    'zsml_atrium_col': 'zsml_stone_col',
    'zsml_floor_wood': 'zsml_wood_floor',
    'zsml_floor_child': 'zsml_child_floor',
    'zsml_book_child': 'zsml_shelf',
    'zsml_stack_child': 'zsml_shelf',
    'zsml_stack_tall': 'zsml_shelf',
    'zsml_locker': 'zsml_locker',
    'zsml_sign_corten': 'zsml_sign',
    'zsml_sign_stand': 'zsml_sign',
    'zsml_curtain_wall': 'zsml_curtain_wall',
    'zsml_railing_glass': 'zsml_railing_glass',
    'zsml_entrance': 'zsml_entrance',
    'zsml_facade_louver': 'zsml_louver',
    'zsml_ceiling_spot': 'zsml_ceiling_spot',
    'zsml_plaza_paving': 'zsml_paving',
    'zsml_stair_big': 'zsml_stair',
    # 办公室内件与窗（of_*，7 件）
    'of_bed': 'of_fabric',
    'of_chair': 'of_fabric',
    'of_desk': 'of_wood',
    'of_meeting': 'of_wood',
    'of_pantry': 'of_pantry',
    'of_elevator': 'of_elevator',
    'of_window': 'of_window',
    # 老旧住宅（or_*，4 件）
    'or_wall': 'or_residential',
    'or_balcony': 'or_residential',
    'or_stair_window': 'or_residential',
    'or_window': 'or_residential',
    # 公共文化建筑（cv_* + crt_portico + facade_fin，6 件）
    'crt_portico': 'civic_stone',
    'cv_steps': 'civic_stone',
    'cv_glass_hall': 'civic_glass',
    'cv_school_window': 'civic_glass',
    'cv_flagpole': 'civic_metal',
    'facade_fin': 'civic_metal',
    # 校 / 医 / 消 / 警 / 公厕（17 件）
    'sch_classroom_wing': 'school_wing',
    'sch_playground_floor': 'school_playground',
    'sch_gate': 'school_gate',
    'sch_flagpole_stand': 'school_gate',
    'hos_facade_block': 'hospital_facade',
    'hos_entrance': 'hospital_entrance',
    'hos_cross_sign': 'hospital_sign',
    'fir_bay': 'fire_bay',
    'fir_facade_block': 'fire_facade',
    'fir_sign': 'fire_sign',
    'pol_light_bar': 'police_light',
    'pol_sign': 'police_sign',
    'tol_public_a': 'toilet_facade',
    'tol_public_b': 'toilet_facade',
    'tol_vent_stack': 'toilet_vent',
    'tol_entrance_sign': 'toilet_sign',
    # 工业厂房（in_*，3 件）
    'in_wall': 'industrial_wall',
    'in_dock': 'industrial_dock',
    'in_window_strip': 'industrial_window',
    # 凉亭 / 遮阳挡雨棚 / 路牌（9 件）
    'gzb_gazebo_hex': 'gazebo',
    'gzb_gazebo_square': 'gazebo',
    'gzb_pavilion_long': 'gazebo',
    'gzb_picnic_shelter': 'gazebo',
    'shl_sun_a': 'shelter_sun',
    'shl_sun_b': 'shelter_sun',
    'shl_weather_a': 'shelter_weather',
    'shl_weather_b': 'shelter_weather',
    'st2_street_sign': 'street_sign',
}


def _seed_for(module_id: str, offset: int = 0) -> int:
    return (zlib.crc32(module_id.encode('utf-8')) + offset) & 0xFFFFFFFF


def _clamp_u8(v: float) -> int:
    return max(0, min(255, int(round(v))))


def _lerp_rgb(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        _clamp_u8(a[0] + (b[0] - a[0]) * t),
        _clamp_u8(a[1] + (b[1] - a[1]) * t),
        _clamp_u8(a[2] + (b[2] - a[2]) * t),
    )


def _add_speckle(img: Image.Image, seed: int, amplitude: int, density: float = 0.2) -> None:
    rng = random.Random(seed)
    px = img.load()
    w, h = img.size
    count = int(w * h * density)
    for _ in range(count):
        x = rng.randrange(w)
        y = rng.randrange(h)
        r, g, b = px[x, y]
        d = rng.randint(-amplitude, amplitude)
        px[x, y] = (_clamp_u8(r + d), _clamp_u8(g + d), _clamp_u8(b + d))


def _make_storefront_texture(module_id: str) -> bytes:
    """512x512 沿街商铺：上部檐口铝板 + 中部暖光橱窗与深色铝框竖梃 + 底部花岗岩勒脚。"""
    w = h = 512
    img = Image.new('RGB', (w, h), (225, 220, 210))
    draw = ImageDraw.Draw(img)

    is_bank = module_id == 'of_bank'
    top_tint = (212, 222, 232) if is_bank else (232, 224, 212)
    glow_top = (224, 236, 246) if is_bank else (252, 234, 198)
    glow_bot = (196, 214, 230) if is_bank else (244, 212, 160)

    # 上部 0..136：看板/檐口拉丝饰面带
    for y in range(136):
        t = y / 135.0
        col = _lerp_rgb(top_tint, (top_tint[0] - 18, top_tint[1] - 18, top_tint[2] - 16), t)
        draw.line([(0, y), (w - 1, y)], fill=col)
    for x in range(0, w, 64):
        draw.line([(x, 0), (x, 136)], fill=(178, 176, 172), width=2)
    draw.rectangle([0, 130, w - 1, 139], fill=(150, 154, 158))

    # 中部 140..444：暖色内透陈列橱窗 + 内架剪影 + 铝框竖梃/横档
    for y in range(140, 444):
        t = (y - 140) / 303.0
        col = _lerp_rgb(glow_top, glow_bot, t)
        draw.line([(0, y), (w - 1, y)], fill=col)

    # 内透陈列架与灯光层板
    for shelf_y in (238, 316, 392):
        draw.rectangle([16, shelf_y, w - 16, shelf_y + 8], fill=(198, 176, 146) if not is_bank else (172, 188, 204))
    # 玻璃斜向高光带
    draw.polygon([(40, 150), (125, 150), (65, 435), (10, 435)], fill=(255, 252, 244))
    draw.polygon([(295, 150), (355, 150), (305, 435), (255, 435)], fill=(255, 250, 240))

    # 深色铝框横梁与竖梃（亮度保持 >=125，避免乘上暗 COLOR_0 后发黑）
    frame_col = (138, 144, 150)
    draw.rectangle([0, 140, w - 1, 154], fill=frame_col)
    draw.rectangle([0, 206, w - 1, 216], fill=frame_col)
    draw.rectangle([0, 432, w - 1, 444], fill=frame_col)
    for mx in (0, 124, 252, 380, 502):
        draw.rectangle([mx, 140, min(w - 1, mx + 10), 444], fill=frame_col)

    # 底部 445..511：花岗岩/水磨石勒脚与灰缝
    draw.rectangle([0, 445, w - 1, h - 1], fill=(192, 190, 186))
    for gy in (466, 488):
        draw.line([(0, gy), (w - 1, gy)], fill=(154, 152, 148), width=2)
    for gx in range(0, w, 64):
        draw.line([(gx, 445), (gx, h - 1)], fill=(158, 156, 152), width=2)

    _add_speckle(img, hash(module_id) & 0xFFFF, 6)
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _make_residential_base_texture(module_id: str) -> bytes:
    """256x256 住宅基座/门厅：上部外墙面砖工字缝 + 下部花岗岩台基。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 216, 206))
    draw = ImageDraw.Draw(img)
    rng = random.Random(hash(module_id) & 0xFFFF)

    # 上部 0..176：外墙面砖
    tile_h = 16
    tile_w = 32
    for row, y in enumerate(range(0, 174, tile_h)):
        offset = (tile_w // 2) if (row % 2) else 0
        y1 = min(174, y + tile_h - 2)
        if y1 < y + 1:
            continue
        for x in range(-tile_w, w + tile_w, tile_w):
            v = rng.randint(-10, 10)
            col = (_clamp_u8(224 + v), _clamp_u8(218 + v), _clamp_u8(208 + v))
            draw.rectangle([x + offset + 1, y + 1, x + offset + tile_w - 2, y1], fill=col)

    # 中腰线
    draw.rectangle([0, 174, w - 1, 182], fill=(166, 162, 156))

    # 下部 183..255：石材勒脚块
    for row, y in enumerate(range(183, h - 2, 24)):
        offset = 32 if (row % 2) else 0
        y1 = min(h - 1, y + 22)
        if y1 < y + 1:
            continue
        for x in range(-64, w + 64, 64):
            v = rng.randint(-8, 8)
            col = (_clamp_u8(186 + v), _clamp_u8(184 + v), _clamp_u8(180 + v))
            draw.rectangle([x + offset + 1, y + 1, x + offset + 62, y1], fill=col)

    _add_speckle(img, (hash(module_id) + 17) & 0xFFFF, 5)
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _make_residential_window_texture(module_id: str) -> bytes:
    """256x256 住宅/商街上层窗：窗框分格 + 暖色窗帘褶皱 + 窗台线。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (226, 222, 214))
    draw = ImageDraw.Draw(img)

    # 墙面微层理与水平批荡缝
    for y in range(0, h, 32):
        draw.line([(0, y), (w - 1, y)], fill=(206, 202, 194), width=1)

    # 窗洞区域（双联窗）
    for wx0, wx1 in ((28, 118), (138, 228)):
        draw.rectangle([wx0 - 4, 34, wx1 + 4, 212], fill=(154, 158, 162))
        for y in range(38, 208):
            t = (y - 38) / 169.0
            col = _lerp_rgb((210, 224, 236), (176, 198, 218), t)
            draw.line([(wx0, y), (wx1, y)], fill=col)
        # 暖色半拉窗帘竖褶
        curtain_w = int((wx1 - wx0) * 0.42)
        for dx in range(curtain_w):
            fold = 10 if (dx // 5) % 2 == 0 else -8
            col = (_clamp_u8(232 + fold), _clamp_u8(216 + fold), _clamp_u8(188 + fold))
            draw.line([(wx0 + dx, 40), (wx0 + dx, 206)], fill=col)
        # 玻璃斜向高光与竖向中梃
        draw.line([(wx0 + 12, 46), (wx0 + 36, 196)], fill=(246, 250, 254), width=5)
        mid_x = (wx0 + wx1) // 2
        draw.rectangle([mid_x - 3, 38, mid_x + 3, 208], fill=(148, 152, 158))
        draw.rectangle([wx0, 122, wx1, 128], fill=(152, 156, 162))
        # 窗台滴水线
        draw.rectangle([wx0 - 6, 208, wx1 + 6, 218], fill=(192, 190, 184))

    _add_speckle(img, (hash(module_id) + 31) & 0xFFFF, 4)
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _make_office_facade_texture(module_id: str) -> bytes:
    """256x256 办公幕墙/带形窗/穿孔墙：铝框分格 + 天空反射渐变 + 层间百叶。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (208, 218, 228))
    draw = ImageDraw.Draw(img)

    # 层间腰带（上下各一段 spandrel 铝板百叶）
    for y in range(44):
        col = (182, 190, 198) if (y % 6 < 2) else (198, 204, 212)
        draw.line([(0, y), (w - 1, y)], fill=col)
    for y in range(214, h):
        col = (182, 190, 198) if (y % 6 < 2) else (198, 204, 212)
        draw.line([(0, y), (w - 1, y)], fill=col)

    # 玻璃反射渐变
    for y in range(44, 214):
        t = (y - 44) / 169.0
        col = _lerp_rgb((228, 238, 248), (186, 206, 226), t)
        draw.line([(0, y), (w - 1, y)], fill=col)
    draw.polygon([(18, 48), (74, 48), (38, 210), (4, 210)], fill=(246, 250, 255))
    draw.polygon([(148, 48), (192, 48), (160, 210), (126, 210)], fill=(242, 248, 254))

    # 阳极氧化铝框网格
    mullion = (146, 154, 162)
    for mx in (0, 62, 126, 190, 250):
        draw.rectangle([mx, 0, min(w - 1, mx + 6), h - 1], fill=mullion)
    for my in (0, 42, 126, 210, 250):
        draw.rectangle([0, my, w - 1, min(h - 1, my + 5)], fill=mullion)

    _add_speckle(img, (hash(module_id) + 53) & 0xFFFF, 3)
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _make_street_metal_texture(module_id: str, caution: bool) -> bytes:
    """256x256 街道设施金属：拉丝不锈钢肌理 + 接缝铆钉；可选底部警示斜纹带。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (218, 222, 226))
    draw = ImageDraw.Draw(img)
    rng = random.Random(hash(module_id) & 0xFFFF)

    # 纵向拉丝不锈钢丝纹
    for x in range(w):
        d = rng.randint(-12, 12)
        col = (_clamp_u8(218 + d), _clamp_u8(222 + d), _clamp_u8(226 + d))
        draw.line([(x, 0), (x, h - 1)], fill=col)

    # 面板分段缝与螺栓点
    for sy in (64, 148):
        draw.line([(0, sy), (w - 1, sy)], fill=(166, 172, 178), width=2)
        for bx in range(16, w, 48):
            draw.ellipse([bx - 2, sy + 6, bx + 2, sy + 10], fill=(160, 166, 172))

    if caution:
        # 底部黄灰斜向警示带（保持较高基准亮度，避免乘暗顶点色变黑）
        draw.rectangle([0, 216, w - 1, h - 1], fill=(236, 206, 120))
        for sx in range(-64, w + 64, 32):
            draw.polygon(
                [(sx, h - 1), (sx + 16, h - 1), (sx + 36, 216), (sx + 20, 216)],
                fill=(152, 156, 160),
            )
        draw.line([(0, 216), (w - 1, 216)], fill=(160, 164, 168), width=2)

    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _encode_png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format='PNG', optimize=True)
    return buf.getvalue()


def _make_tower_curtain_texture(module_id: str) -> bytes:
    """超高层玻璃幕墙：阳极铝框分格 + 双层内透灯带 + 天空高光反射。"""
    is_wide = module_id == 'tw_curtain_x3'
    w = h = 512 if is_wide else 256
    img = Image.new('RGB', (w, h), (212, 224, 236))
    draw = ImageDraw.Draw(img)

    # 层间上/下铝板带
    spandrel_top = int(h * 0.14)
    spandrel_bot = int(h * 0.84)
    for y in range(spandrel_top):
        c = 194 if (y % 6 < 2) else 208
        draw.line([(0, y), (w - 1, y)], fill=(c, c + 6, c + 12))
    for y in range(spandrel_bot, h):
        c = 188 if (y % 6 < 2) else 202
        draw.line([(0, y), (w - 1, y)], fill=(c, c + 6, c + 12))

    # 主玻璃天空渐变与双层内透（顶部办公灯带与微百叶）
    for y in range(spandrel_top, spandrel_bot):
        t = (y - spandrel_top) / max(1, spandrel_bot - spandrel_top - 1)
        col = _lerp_rgb((232, 242, 250), (192, 212, 232), t)
        if t < 0.24:
            # 内透暖白吸顶灯区
            col = _lerp_rgb(col, (246, 238, 220), 0.45)
        elif t < 0.42 and (y % 5 == 0):
            # 半降内遮阳微百叶丝纹
            col = _lerp_rgb(col, (218, 224, 230), 0.5)
        draw.line([(0, y), (w - 1, y)], fill=col)

    # 斜向玻璃高光带
    bays = 6 if is_wide else 3
    bay_w = w // bays
    for bi in range(bays):
        bx = bi * bay_w
        if bi % 2 == 0:
            draw.polygon(
                [(bx + 8, spandrel_top + 4), (bx + bay_w // 2, spandrel_top + 4),
                 (bx + bay_w // 3, spandrel_bot - 4), (bx + 2, spandrel_bot - 4)],
                fill=(244, 250, 255),
            )

    # 单元式铝框竖梃与横梁（亮度 >= 146）
    mullion = (148, 156, 166)
    hi = (212, 220, 228)
    mw = 6 if is_wide else 4
    for bi in range(bays + 1):
        mx = min(w - mw, bi * bay_w)
        draw.rectangle([mx, 0, mx + mw - 1, h - 1], fill=mullion)
        if mx + mw < w:
            draw.line([(mx + mw, 0), (mx + mw, h - 1)], fill=hi, width=1)
    for my in (0, spandrel_top, h // 2, spandrel_bot, h - mw):
        draw.rectangle([0, my, w - 1, min(h - 1, my + mw - 1)], fill=mullion)

    if module_id == 'tw_band':
        band_y0, band_y1 = int(h * 0.44), int(h * 0.56)
        draw.rectangle([0, band_y0, w - 1, band_y1], fill=(224, 230, 236))
        draw.line([(0, band_y0), (w - 1, band_y0)], fill=(156, 164, 172), width=2)
        draw.line([(0, band_y1), (w - 1, band_y1)], fill=(156, 164, 172), width=2)

    _add_speckle(img, _seed_for(module_id, 11), 4, density=0.15)
    return _encode_png(img)


def _make_tower_fin_texture(module_id: str) -> bytes:
    """256x256 塔楼竖向翅片/办公阳台：拉丝铝翅片 +  recessed 幕墙玻璃 + 栏杆挑板线。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (214, 222, 230))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 23))

    # 竖向拉丝铝材底纹
    for x in range(w):
        d = rng.randint(-8, 8)
        draw.line([(x, 0), (x, h - 1)], fill=(_clamp_u8(216 + d), _clamp_u8(222 + d), _clamp_u8(228 + d)))

    # 竖向翅片与凹槽玻璃带交替
    bays = 4 if module_id == 'tw_fin_strip' else 3
    bay_w = w // bays
    for bi in range(bays):
        gx0 = bi * bay_w + 14
        gx1 = (bi + 1) * bay_w - 10
        for y in range(28, 224):
            t = (y - 28) / 195.0
            col = _lerp_rgb((228, 238, 248), (186, 206, 226), t)
            draw.line([(gx0, y), (gx1, y)], fill=col)
        draw.line([(gx0 + 6, 34), (gx0 + 20, 214)], fill=(246, 250, 255), width=4)
        # 翅片侧边高光与暗缘（>= 146）
        draw.rectangle([bi * bay_w, 0, bi * bay_w + 10, h - 1], fill=(236, 240, 244))
        draw.rectangle([bi * bay_w + 10, 0, gx0 - 1, h - 1], fill=(152, 160, 168))

    if module_id == 'tw_balcony_office':
        # 玻璃护栏扶手与楼板边梁
        draw.rectangle([0, 128, w - 1, 136], fill=(154, 162, 170))
        draw.rectangle([0, 136, w - 1, 212], fill=(226, 236, 246))
        draw.rectangle([0, 212, w - 1, 232], fill=(198, 202, 208))
    else:
        for fy in (0, 28, 224, 250):
            draw.rectangle([0, fy, w - 1, min(h - 1, fy + 5)], fill=(156, 162, 170))

    _add_speckle(img, _seed_for(module_id, 29), 3, density=0.12)
    return _encode_png(img)


def _make_tower_mech_texture(module_id: str) -> bytes:
    """256x256 塔楼设备层百叶/层间裙墙板：高密百叶格栅或铝板接缝。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (204, 210, 216))
    draw = ImageDraw.Draw(img)

    if module_id == 'tw_mech_band':
        for y in range(h):
            phase = y % 6
            if phase < 2:
                col = (232, 236, 240)
            elif phase < 4:
                col = (196, 202, 210)
            else:
                col = (146, 152, 160)
            draw.line([(0, y), (w - 1, y)], fill=col)
        for mx in range(0, w, 64):
            draw.rectangle([mx, 0, min(w - 1, mx + 5), h - 1], fill=(158, 164, 172))
            draw.line([(mx + 6, 0), (mx + 6, h - 1)], fill=(224, 228, 234), width=1)
        draw.rectangle([0, 0, w - 1, 10], fill=(182, 188, 196))
        draw.rectangle([0, h - 10, w - 1, h - 1], fill=(176, 182, 190))
    else:
        # tw_spandrel 彩釉/铝板拼缝 + 微百叶条纹
        rng = random.Random(_seed_for(module_id, 37))
        for row in range(4):
            y0, y1 = row * 64, (row + 1) * 64 - 3
            for col_idx in range(4):
                x0, x1 = col_idx * 64, (col_idx + 1) * 64 - 3
                v = rng.randint(-8, 8)
                fill = (_clamp_u8(208 + v), _clamp_u8(216 + v), _clamp_u8(224 + v))
                draw.rectangle([x0, y0, x1, y1], fill=fill)
                for fy in range(y0 + 10, y1 - 8, 8):
                    draw.line([(x0 + 4, fy), (x1 - 4, fy)], fill=(184, 192, 200), width=1)
        for g in range(0, w, 64):
            draw.rectangle([g, 0, min(w - 1, g + 2), h - 1], fill=(148, 154, 162))
            draw.rectangle([0, g, w - 1, min(h - 1, g + 2)], fill=(148, 154, 162))

    _add_speckle(img, _seed_for(module_id, 41), 4, density=0.14)
    return _encode_png(img)


def _make_tower_lobby_texture(module_id: str) -> bytes:
    """512x512 塔楼挑空大堂/裙房玻璃/雨棚：高透玻璃 + 暖白内庭光晕 + 钢框爪件。"""
    w = h = 512
    img = Image.new('RGB', (w, h), (224, 228, 234))
    draw = ImageDraw.Draw(img)

    if module_id == 'tw_entrance_canopy':
        # 钢结构玻璃雨棚：拉丝金属边框 + 采光玻璃肋网格
        for y in range(h):
            t = y / (h - 1.0)
            col = _lerp_rgb((236, 244, 250), (206, 218, 230), t)
            draw.line([(0, y), (w - 1, y)], fill=col)
        draw.polygon([(40, 24), (160, 24), (96, 488), (12, 488)], fill=(250, 253, 255))
        draw.polygon([(310, 24), (390, 24), (336, 488), (270, 488)], fill=(246, 250, 255))
        for gx in range(0, w, 128):
            draw.rectangle([gx, 0, min(w - 1, gx + 10), h - 1], fill=(154, 160, 168))
            draw.line([(gx + 10, 0), (gx + 10, h - 1)], fill=(228, 232, 238), width=2)
        for gy in range(0, h, 128):
            draw.rectangle([0, gy, w - 1, min(h - 1, gy + 8)], fill=(154, 160, 168))
        draw.rectangle([0, 0, w - 1, 20], fill=(178, 184, 190))
        draw.rectangle([0, h - 22, w - 1, h - 1], fill=(172, 178, 184))
        _add_speckle(img, _seed_for(module_id, 47), 3, density=0.1)
        return _encode_png(img)

    # tw_lobby / tw_podium_glass：上部天空反光渐变 + 下部暖色内庭大堂照明
    for y in range(460):
        t = y / 459.0
        sky = _lerp_rgb((228, 240, 250), (194, 214, 232), t)
        warm = _lerp_rgb((236, 224, 200), (252, 234, 194), t)
        col = _lerp_rgb(sky, warm, 0.35 + 0.45 * t)
        draw.line([(0, y), (w - 1, y)], fill=col)

    # 大堂内柱与吊顶灯槽轮廓
    for cx in (96, 360):
        draw.rectangle([cx, 48, cx + 38, 460], fill=(214, 204, 190))
    for cy in (52, 148):
        draw.rectangle([16, cy, w - 16, cy + 10], fill=(252, 244, 222))

    # 玻璃大斜反射带
    draw.polygon([(28, 18), (118, 18), (64, 452), (8, 452)], fill=(248, 252, 255))
    draw.polygon([(268, 18), (338, 18), (294, 452), (242, 452)], fill=(244, 249, 254))

    # 不锈钢细竖梃与爪件点
    frame = (146, 152, 160)
    for mx in (0, 124, 252, 380, 502):
        draw.rectangle([mx, 0, min(w - 1, mx + 8), 462], fill=frame)
    for my in (0, 114, 232, 348, 456):
        draw.rectangle([0, my, w - 1, min(h - 1, my + 7)], fill=frame)
        for mx in (124, 252, 380):
            draw.ellipse([mx - 3, my - 2, mx + 11, my + 10], fill=(224, 228, 234))

    # 底部石材勒脚
    draw.rectangle([0, 462, w - 1, h - 1], fill=(196, 194, 190))
    for gx in range(0, w, 64):
        draw.line([(gx, 462), (gx, h - 1)], fill=(158, 156, 152), width=2)

    _add_speckle(img, _seed_for(module_id, 59), 4, density=0.12)
    return _encode_png(img)


def _draw_mosaic_tiles(img: Image.Image, rng: random.Random, tile_w: int = 16, tile_h: int = 12) -> None:
    """绘制城中村外墙小瓷砖/马赛克铺贴纹理（高基准亮度 >= 170）。"""
    draw = ImageDraw.Draw(img)
    w, h = img.size
    draw.rectangle([0, 0, w - 1, h - 1], fill=(172, 170, 164))
    for y in range(0, h, tile_h):
        for x in range(0, w, tile_w):
            v = rng.randint(-14, 12)
            # 偶见发旧微黄或微青瓷砖变化
            tint = rng.randint(-4, 6)
            col = (
                _clamp_u8(226 + v + tint),
                _clamp_u8(224 + v),
                _clamp_u8(218 + v - tint // 2),
            )
            draw.rectangle([x + 1, y + 1, min(w - 1, x + tile_w - 2), min(h - 1, y + tile_h - 2)], fill=col)
    # 细微竖向雨渍痕迹
    for _ in range(10):
        sx = rng.randrange(w)
        sy0 = rng.randrange(h // 2)
        sy1 = min(h - 1, sy0 + rng.randint(40, 140))
        draw.line([(sx, sy0), (sx, sy1)], fill=(196, 194, 188), width=2)


def _make_uv_wall_texture(module_id: str) -> bytes:
    """256x256 城中村墙面/阳台：马赛克瓷砖 + 雨渍 +（阳台）铁艺防盗栏杆。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 220, 214))
    rng = random.Random(_seed_for(module_id, 71))
    _draw_mosaic_tiles(img, rng, tile_w=16, tile_h=12)
    draw = ImageDraw.Draw(img)

    if module_id == 'uv_balcony':
        # 阳台栏杆/防盗格栅带
        draw.rectangle([0, 108, w - 1, 118], fill=(160, 166, 172))
        draw.rectangle([0, 198, w - 1, 210], fill=(184, 182, 176))
        for rx in range(8, w, 18):
            draw.rectangle([rx, 118, rx + 3, 198], fill=(154, 160, 166))
            draw.line([(rx + 1, 118), (rx + 1, 198)], fill=(224, 228, 232), width=1)

    _add_speckle(img, _seed_for(module_id, 73), 5, density=0.2)
    return _encode_png(img)


def _make_uv_window_texture(module_id: str) -> bytes:
    """256x256 城中村窗/外挂空调窗：马赛克墙面 + 推拉窗 + 不锈钢防盗网 + 空调百叶。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 220, 214))
    rng = random.Random(_seed_for(module_id, 83))
    _draw_mosaic_tiles(img, rng, tile_w=16, tile_h=12)
    draw = ImageDraw.Draw(img)

    # 窗洞
    wx0, wy0, wx1, wy1 = 38, 42, 218, 196
    draw.rectangle([wx0 - 4, wy0 - 4, wx1 + 4, wy1 + 4], fill=(156, 160, 164))
    for y in range(wy0, wy1):
        t = (y - wy0) / max(1, wy1 - wy0 - 1)
        col = _lerp_rgb((206, 222, 236), (178, 198, 218), t)
        draw.line([(wx0, y), (wx1, y)], fill=col)

    # 右侧暖色窗帘
    for dx in range(132, wx1):
        fold = 8 if ((dx - 132) // 6) % 2 == 0 else -8
        draw.line([(dx, wy0 + 2), (dx, wy1 - 2)],
                  fill=(_clamp_u8(232 + fold), _clamp_u8(218 + fold), _clamp_u8(192 + fold)))

    # 铝窗中梃与高光
    draw.line([(wx0 + 14, wy0 + 8), (wx0 + 40, wy1 - 8)], fill=(246, 250, 255), width=4)
    draw.rectangle([126, wy0, 132, wy1], fill=(152, 158, 164))

    # 不锈钢防盗网横竖格栅（高亮边增强近景辨识度）
    for gx in range(wx0 + 18, wx1, 22):
        draw.line([(gx, wy0 - 2), (gx, wy1 + 2)], fill=(154, 160, 166), width=3)
        draw.line([(gx + 1, wy0 - 2), (gx + 1, wy1 + 2)], fill=(236, 240, 244), width=1)
    for gy in (wy0 + 36, wy0 + 78, wy0 + 120):
        draw.line([(wx0 - 2, gy), (wx1 + 2, gy)], fill=(154, 160, 166), width=3)
        draw.line([(wx0 - 2, gy + 1), (wx1 + 2, gy + 1)], fill=(236, 240, 244), width=1)

    if module_id == 'uv_window_ac':
        # 空调外机百叶格栅与风扇圈
        ax0, ay0, ax1, ay1 = 148, 154, 232, 228
        draw.rectangle([ax0, ay0, ax1, ay1], fill=(224, 226, 228), outline=(150, 156, 162), width=2)
        draw.ellipse([ax0 + 8, ay0 + 10, ax0 + 60, ay0 + 62], fill=(182, 188, 194), outline=(146, 152, 158), width=2)
        for ly in range(ay0 + 14, ay1 - 8, 6):
            draw.line([(ax0 + 10, ly), (ax1 - 8, ly)], fill=(150, 154, 160), width=2)

    _add_speckle(img, _seed_for(module_id, 89), 4, density=0.16)
    return _encode_png(img)


def _make_uv_stair_door_texture(module_id: str) -> bytes:
    """256x256 城中村楼梯防盗铁门：马赛克门框 + 铁栅门 + 门禁牌与台阶。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 220, 214))
    rng = random.Random(_seed_for(module_id, 97))
    _draw_mosaic_tiles(img, rng, tile_w=16, tile_h=12)
    draw = ImageDraw.Draw(img)

    # 门框与不锈钢/灰漆防盗铁门
    dx0, dy0, dx1, dy1 = 44, 34, 212, 236
    draw.rectangle([dx0 - 6, dy0 - 6, dx1 + 6, dy1], fill=(166, 170, 174))
    draw.rectangle([dx0, dy0, dx1, dy1], fill=(184, 190, 196))

    # 上部铁栅格透出楼道暖光
    draw.rectangle([dx0 + 14, dy0 + 14, dx1 - 14, 134], fill=(238, 224, 194))
    for gx in range(dx0 + 26, dx1 - 16, 18):
        draw.line([(gx, dy0 + 14), (gx, 134)], fill=(148, 154, 160), width=3)
        draw.line([(gx + 1, dy0 + 14), (gx + 1, 134)], fill=(230, 234, 238), width=1)
    for gy in (dy0 + 44, dy0 + 74):
        draw.line([(dx0 + 14, gy), (dx1 - 14, gy)], fill=(148, 154, 160), width=3)

    # 下部冲压防盗门板 + 门禁刷卡盒
    draw.rectangle([dx0 + 14, 144, dx1 - 14, dy1 - 10], fill=(198, 204, 210), outline=(150, 156, 162), width=2)
    draw.rectangle([dx1 + 10, 118, dx1 + 26, 146], fill=(236, 226, 196), outline=(152, 156, 160), width=1)
    # 门槛水泥台阶
    draw.rectangle([0, 236, w - 1, h - 1], fill=(192, 190, 186))

    _add_speckle(img, _seed_for(module_id, 101), 4, density=0.15)
    return _encode_png(img)


def _make_uv_wire_texture(module_id: str) -> bytes:
    """256x256 城中村架空线缆：多股平行线束高光 + 扎带捆扎套管。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (192, 196, 202))
    draw = ImageDraw.Draw(img)

    for y in range(h):
        band = (y % 32) / 31.0
        # 圆柱体明暗弧面，亮度保持 168..236
        lum = int(172 + 62 * (1.0 - abs(band * 2.0 - 1.0)))
        draw.line([(0, y), (w - 1, y)], fill=(lum, lum + 2, lum + 5))

    # 捆扎扎带与接线套管环
    for x in range(24, w, 48):
        draw.rectangle([x, 0, x + 7, h - 1], fill=(156, 162, 168))
        draw.line([(x + 2, 0), (x + 2, h - 1)], fill=(234, 238, 242), width=2)

    _add_speckle(img, _seed_for(module_id, 109), 5, density=0.2)
    return _encode_png(img)


def _make_rs_ac_louver_texture(module_id: str) -> bytes:
    """256x256 住宅空调百叶：暖色外墙面砖 + 密集斜向铝合金百叶格栅。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (226, 220, 210))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 113))

    # 外墙面砖底
    for row, y in enumerate(range(0, h, 16)):
        off = 16 if (row % 2) else 0
        for x in range(-32, w + 32, 32):
            v = rng.randint(-8, 8)
            draw.rectangle([x + off + 1, y + 1, x + off + 30, min(h - 1, y + 14)],
                           fill=(_clamp_u8(226 + v), _clamp_u8(220 + v), _clamp_u8(210 + v)))

    # 空调百叶格栅框（30..226）
    lx0, ly0, lx1, ly1 = 26, 32, 230, 224
    draw.rectangle([lx0 - 4, ly0 - 4, lx1 + 4, ly1 + 4], fill=(154, 160, 166))
    for y in range(ly0, ly1):
        phase = (y - ly0) % 7
        if phase < 2:
            col = (234, 238, 242)
        elif phase < 5:
            col = (200, 206, 212)
        else:
            col = (148, 154, 162)
        draw.line([(lx0, y), (lx1, y)], fill=col)
    draw.rectangle([125, ly0, 131, ly1], fill=(154, 160, 166))

    _add_speckle(img, _seed_for(module_id, 127), 4, density=0.14)
    return _encode_png(img)


def _make_rs_bay_texture(module_id: str) -> bytes:
    """256x256 住宅飘窗/凸窗：三联铝框玻璃 + 暖光窗帘褶皱 + 石材飘窗台。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (226, 222, 214))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 131))

    for row, y in enumerate(range(0, h, 16)):
        off = 16 if (row % 2) else 0
        for x in range(-32, w + 32, 32):
            v = rng.randint(-6, 6)
            draw.rectangle([x + off + 1, y + 1, x + off + 30, min(h - 1, y + 14)],
                           fill=(_clamp_u8(228 + v), _clamp_u8(222 + v), _clamp_u8(214 + v)))

    # 飘窗三联玻璃区
    wx0, wy0, wx1, wy1 = 20, 36, 236, 206
    draw.rectangle([wx0 - 4, wy0 - 4, wx1 + 4, wy1 + 4], fill=(152, 158, 166))
    for y in range(wy0, wy1):
        t = (y - wy0) / max(1, wy1 - wy0 - 1)
        col = _lerp_rgb((216, 230, 242), (182, 204, 224), t)
        draw.line([(wx0, y), (wx1, y)], fill=col)

    # 两侧暖色调窗帘褶皱
    for dx in list(range(wx0, wx0 + 48)) + list(range(wx1 - 48, wx1)):
        fold = 10 if (dx // 6) % 2 == 0 else -8
        draw.line([(dx, wy0 + 2), (dx, wy1 - 2)],
                  fill=(_clamp_u8(236 + fold), _clamp_u8(220 + fold), _clamp_u8(194 + fold)))

    draw.line([(wx0 + 58, wy0 + 10), (wx0 + 90, wy1 - 10)], fill=(248, 252, 255), width=5)
    for mx in (92, 164):
        draw.rectangle([mx, wy0, mx + 5, wy1], fill=(150, 156, 162))
    draw.rectangle([wx0, 118, wx1, 124], fill=(150, 156, 162))
    draw.rectangle([wx0 - 8, wy1, wx1 + 8, wy1 + 14], fill=(198, 194, 188))

    _add_speckle(img, _seed_for(module_id, 137), 4, density=0.14)
    return _encode_png(img)


def _make_rs_core_texture(module_id: str) -> bytes:
    """256x256 住宅核心筒：工字拼外墙面砖 + 楼层预制缝 + 中部楼梯间竖向磨砂窄窗。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 218, 210))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 149))

    for row, y in enumerate(range(0, h, 16)):
        off = 16 if (row % 2) else 0
        for x in range(-32, w + 32, 32):
            v = rng.randint(-9, 9)
            draw.rectangle([x + off + 1, y + 1, x + off + 30, min(h - 1, y + 14)],
                           fill=(_clamp_u8(222 + v), _clamp_u8(218 + v), _clamp_u8(210 + v)))

    # 水平伸缩缝
    for sy in (64, 192):
        draw.rectangle([0, sy, w - 1, sy + 3], fill=(168, 166, 160))

    # 楼梯间竖向磨砂采光窄窗
    draw.rectangle([106, 20, 150, 236], fill=(156, 160, 166))
    for y in range(24, 232):
        t = (y - 24) / 207.0
        col = _lerp_rgb((228, 236, 242), (206, 218, 228), t)
        draw.line([(110, y), (146, y)], fill=col)
    for gy in (76, 128, 180):
        draw.rectangle([110, gy, 146, gy + 4], fill=(158, 162, 168))

    _add_speckle(img, _seed_for(module_id, 151), 4, density=0.16)
    return _encode_png(img)


def _make_greenery_texture(module_id: str) -> bytes:
    """256x256 绿化/乔灌木/花坛：高基准亮度（170..252）叶簇、花簇、树皮与石材花池砌块。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (218, 226, 214))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 163))

    def draw_leaf_clusters(y_start: int, y_end: int, count: int, with_blossoms: bool = False) -> None:
        for _ in range(count):
            cx = rng.randint(0, w - 1)
            cy = rng.randint(y_start, y_end)
            rx = rng.randint(6, 15)
            ry = rng.randint(5, 13)
            v = rng.randint(-38, 28)
            col = (_clamp_u8(216 + v), _clamp_u8(226 + v), _clamp_u8(210 + v))
            draw.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=col)
            # 叶片边缘微高光
            if v > 6:
                draw.arc([cx - rx, cy - ry, cx + rx, cy + ry], 200, 340, fill=(246, 250, 240), width=1)
        if with_blossoms:
            for _ in range(count // 6):
                cx = rng.randint(6, w - 7)
                cy = rng.randint(y_start + 4, max(y_start + 8, y_end - 4))
                for _ in range(3):
                    ox = cx + rng.randint(-6, 6)
                    oy = cy + rng.randint(-6, 6)
                    r = rng.randint(3, 6)
                    draw.ellipse([ox - r, oy - r, ox + r, oy + r], fill=(252, 224, 240))

    if module_id == 'gr_planter':
        # 上部 y<142 为灌木花丛叶簇，下部 y>=142 为花岗岩砌块花池
        draw_leaf_clusters(0, 140, 260, with_blossoms=True)
        draw.rectangle([0, 140, w - 1, 152], fill=(208, 204, 198))
        draw.line([(0, 140), (w - 1, 140)], fill=(172, 168, 162), width=2)
        for row, y in enumerate(range(152, h, 26)):
            off = 24 if (row % 2) else 0
            for x in range(-48, w + 48, 48):
                v = rng.randint(-10, 10)
                draw.rectangle([x + off + 1, y + 1, x + off + 46, min(h - 1, y + 24)],
                               fill=(_clamp_u8(214 + v), _clamp_u8(210 + v), _clamp_u8(202 + v)))
        _add_speckle(img, _seed_for(module_id, 167), 6, density=0.22)
        return _encode_png(img)

    if module_id == 'gr_palm':
        # 棕榈羽状叶脉斜纹 + 下部树干纤维节环
        for i in range(-128, w + 128, 8):
            col = (234, 242, 226) if ((i // 8) % 2 == 0) else (190, 202, 184)
            draw.line([(i, 0), (i + 72, 184)], fill=col, width=4)
        for _ in range(180):
            cx = rng.randint(0, w - 1)
            cy = rng.randint(0, 184)
            rx = rng.randint(4, 10)
            v = rng.randint(-18, 20)
            draw.ellipse([cx - rx, cy - 3, cx + rx, cy + 3], fill=(_clamp_u8(218 + v), _clamp_u8(226 + v), _clamp_u8(210 + v)))
        for y in range(184, h, 12):
            v = rng.randint(-8, 8)
            draw.rectangle([0, y, w - 1, min(h - 1, y + 9)], fill=(_clamp_u8(214 + v), _clamp_u8(208 + v), _clamp_u8(198 + v)))
            draw.line([(0, y + 10), (w - 1, y + 10)], fill=(176, 170, 162), width=2)
        _add_speckle(img, _seed_for(module_id, 173), 5, density=0.2)
        return _encode_png(img)

    if module_id == 'gr_shrub':
        draw_leaf_clusters(0, h - 1, 520, with_blossoms=False)
        _add_speckle(img, _seed_for(module_id, 179), 5, density=0.18)
        return _encode_png(img)

    # gr_banyan / gr_bauhinia / tree：上部茂密叶簇 + 下部纵向树皮纵纹（全部保持高亮度）
    draw_leaf_clusters(0, 198, 420, with_blossoms=(module_id == 'gr_bauhinia'))
    for x in range(0, w, 6):
        v = rng.randint(-14, 14)
        draw.rectangle([x, 192, min(w - 1, x + 5), h - 1],
                       fill=(_clamp_u8(206 + v), _clamp_u8(200 + v), _clamp_u8(192 + v)))
    _add_speckle(img, _seed_for(module_id, 181), 6, density=0.22)
    return _encode_png(img)


def _make_street_furniture_texture(module_id: str) -> bytes:
    """256x256 市政消防栓/路灯/电线杆：高亮度铸铁红漆/拉丝镀锌钢/混凝土柱环箍。"""
    w = h = 256
    base = (238, 228, 226) if module_id == 'hydrant' else (220, 224, 228)
    img = Image.new('RGB', (w, h), base)
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 193))

    if module_id == 'hydrant':
        # 铸铁圆柱反光 + 法兰盘接缝与六角螺栓（高亮度暖白底，保留强红顶点色）
        for x in range(w):
            t = abs((x / (w - 1.0)) * 2.0 - 1.0)
            lum = int(248 - 44 * t)
            draw.line([(x, 0), (x, h - 1)], fill=(lum, lum - 8, lum - 10))
        for fy in (86, 208):
            draw.rectangle([0, fy, w - 1, fy + 14], fill=(214, 204, 202))
            draw.line([(0, fy), (w - 1, fy)], fill=(182, 172, 170), width=2)
            for bx in range(16, w, 40):
                draw.ellipse([bx - 4, fy + 3, bx + 4, fy + 11], fill=(246, 238, 236), outline=(176, 166, 164))
        _add_speckle(img, _seed_for(module_id, 197), 6, density=0.25)
        return _encode_png(img)

    # lamp / pole：纵向拉丝镀锌或离心混凝土肌理 + 检修门/抱箍环
    for x in range(w):
        d = rng.randint(-10, 10)
        draw.line([(x, 0), (x, h - 1)], fill=(_clamp_u8(220 + d), _clamp_u8(224 + d), _clamp_u8(228 + d)))

    if module_id == 'lamp':
        for fy in (54, 140):
            draw.rectangle([0, fy, w - 1, fy + 6], fill=(176, 182, 188))
        # 下部检修门板与螺栓
        draw.rectangle([88, 168, 168, 228], fill=(204, 210, 216), outline=(160, 166, 172), width=2)
        for bx, by in ((98, 178), (158, 178), (98, 218), (158, 218)):
            draw.ellipse([bx - 2, by - 2, bx + 2, by + 2], fill=(162, 168, 174))
    else:
        # pole：铁抱箍环与反光警示环带
        for fy in (48, 128, 204):
            draw.rectangle([0, fy, w - 1, fy + 10], fill=(174, 180, 186))
            for bx in range(20, w, 56):
                draw.ellipse([bx - 3, fy + 2, bx + 3, fy + 8], fill=(236, 240, 244))
        draw.rectangle([0, 224, w - 1, 240], fill=(238, 226, 176))

    _add_speckle(img, _seed_for(module_id, 199), 5, density=0.18)
    return _encode_png(img)


def _draw_running_bond(
    img: Image.Image,
    rng: random.Random,
    *,
    y0: int = 0,
    y1: int | None = None,
    tile_w: int = 32,
    tile_h: int = 16,
    base: tuple[int, int, int] = (226, 224, 218),
    grout: tuple[int, int, int] = (178, 176, 170),
    jitter: int = 8,
    stagger: bool = True,
) -> None:
    """绘制工字/齐缝石材或面砖铺贴底纹（高基准亮度）。"""
    draw = ImageDraw.Draw(img)
    w, h = img.size
    end_y = h if y1 is None else min(h, y1)
    draw.rectangle([0, y0, w - 1, end_y - 1], fill=grout)
    for row, y in enumerate(range(y0, end_y, tile_h)):
        off = (tile_w // 2) if (stagger and row % 2) else 0
        ty1 = min(end_y - 1, y + tile_h - 2)
        if ty1 < y + 1:
            continue
        for x in range(-tile_w, w + tile_w, tile_w):
            v = rng.randint(-jitter, jitter)
            col = (_clamp_u8(base[0] + v), _clamp_u8(base[1] + v), _clamp_u8(base[2] + v))
            draw.rectangle([x + off + 1, y + 1, x + off + tile_w - 2, ty1], fill=col)


def _draw_wood_planks(
    img: Image.Image,
    rng: random.Random,
    *,
    y0: int = 0,
    y1: int | None = None,
    plank_h: int = 24,
    plank_w: int = 96,
    base: tuple[int, int, int] = (232, 220, 204),
    seam: tuple[int, int, int] = (182, 168, 150),
) -> None:
    """绘制高基准亮度木饰面/实木地板条纹（避免压暗木色 COLOR_0）。"""
    draw = ImageDraw.Draw(img)
    w, h = img.size
    end_y = h if y1 is None else min(h, y1)
    draw.rectangle([0, y0, w - 1, end_y - 1], fill=seam)
    for row, y in enumerate(range(y0, end_y, plank_h)):
        off = (plank_w // 2) if (row % 2) else 0
        py1 = min(end_y - 1, y + plank_h - 2)
        for x in range(-plank_w, w + plank_w, plank_w):
            v = rng.randint(-10, 10)
            col = (_clamp_u8(base[0] + v), _clamp_u8(base[1] + v - 1), _clamp_u8(base[2] + v - 2))
            px0, px1 = max(0, x + off + 1), min(w - 1, x + off + plank_w - 2)
            if px1 <= px0 or py1 <= y:
                continue
            draw.rectangle([px0, y + 1, px1, py1], fill=col)
            # 木纤维细丝
            for gy in range(y + 3, py1, 4):
                gd = rng.randint(-8, 6)
                gcol = (_clamp_u8(col[0] + gd), _clamp_u8(col[1] + gd), _clamp_u8(col[2] + gd))
                draw.line([(px0 + 2, gy), (px1 - 2, gy)], fill=gcol, width=1)


def _draw_glass_bays(
    img: Image.Image,
    *,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    cols: int,
    rows: int,
    sky_top: tuple[int, int, int] = (232, 242, 250),
    sky_bot: tuple[int, int, int] = (196, 216, 234),
    mullion: tuple[int, int, int] = (158, 166, 174),
    mullion_w: int = 5,
    warm_glow: bool = False,
) -> None:
    """绘制带天空渐变、斜向高光与铝框分格的玻璃幕墙/采光窗。"""
    draw = ImageDraw.Draw(img)
    span_y = max(1, y1 - y0 - 1)
    for y in range(y0, y1):
        t = (y - y0) / span_y
        col = _lerp_rgb(sky_top, sky_bot, t)
        if warm_glow:
            col = _lerp_rgb(col, (248, 234, 206), 0.25 + 0.35 * t)
        draw.line([(x0, y), (x1, y)], fill=col)
    bay_w = max(8, (x1 - x0) // max(1, cols))
    for bi in range(cols):
        if bi % 2 == 0:
            bx = x0 + bi * bay_w
            draw.polygon(
                [(bx + 6, y0 + 4), (bx + bay_w // 2, y0 + 4),
                 (bx + bay_w // 3, y1 - 4), (bx + 2, y1 - 4)],
                fill=(248, 252, 255),
            )
    for bi in range(cols + 1):
        mx = min(x1 - mullion_w, x0 + bi * bay_w)
        draw.rectangle([mx, y0, mx + mullion_w - 1, y1], fill=mullion)
        if mx + mullion_w < x1:
            draw.line([(mx + mullion_w, y0), (mx + mullion_w, y1)], fill=(224, 230, 236), width=1)
    bay_h = max(8, (y1 - y0) // max(1, rows))
    for ri in range(rows + 1):
        my = min(y1 - mullion_w, y0 + ri * bay_h)
        draw.rectangle([x0, my, x1, my + mullion_w - 1], fill=mullion)


def _draw_brushed_panel(
    img: Image.Image,
    rng: random.Random,
    *,
    vertical: bool = True,
    base: tuple[int, int, int] = (224, 228, 232),
    amp: int = 10,
) -> None:
    """绘制拉丝金属底纹。"""
    draw = ImageDraw.Draw(img)
    w, h = img.size
    if vertical:
        for x in range(w):
            d = rng.randint(-amp, amp)
            draw.line([(x, 0), (x, h - 1)], fill=(_clamp_u8(base[0] + d), _clamp_u8(base[1] + d), _clamp_u8(base[2] + d)))
    else:
        for y in range(h):
            d = rng.randint(-amp, amp)
            draw.line([(0, y), (w - 1, y)], fill=(_clamp_u8(base[0] + d), _clamp_u8(base[1] + d), _clamp_u8(base[2] + d)))


def _draw_louver_slats(
    img: Image.Image,
    *,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    pitch: int = 7,
) -> None:
    """绘制高亮度金属百叶格栅片。"""
    draw = ImageDraw.Draw(img)
    for y in range(y0, y1):
        phase = (y - y0) % pitch
        if phase < 2:
            col = (240, 244, 248)
        elif phase < pitch - 2:
            col = (210, 216, 222)
        else:
            col = (162, 168, 176)
        draw.line([(x0, y), (x1, y)], fill=col)


def _make_zsml_texture(module_id: str, style: str) -> bytes:
    """中山纪念图书馆内外部 16 件模块程序化贴图（高基准亮度适配深色/饱和顶点色）。"""
    rng = random.Random(_seed_for(module_id, 211))

    if style in ('zsml_paving', 'zsml_stair', 'zsml_entrance', 'zsml_curtain_wall'):
        w = h = 512
    else:
        w = h = 256
    img = Image.new('RGB', (w, h), (228, 226, 222))
    draw = ImageDraw.Draw(img)

    if style == 'zsml_stone_col':
        # 中庭柱石材：竖向凹槽线 + 大理石微脉 + 水平干挂分缝
        _draw_running_bond(img, rng, tile_w=64, tile_h=64, base=(228, 230, 232), grout=(184, 188, 194), jitter=7, stagger=False)
        for vx in range(16, w, 32):
            draw.line([(vx, 0), (vx, h - 1)], fill=(208, 212, 218), width=2)
            draw.line([(vx + 2, 0), (vx + 2, h - 1)], fill=(244, 246, 248), width=1)
        for _ in range(14):
            y0 = rng.randrange(h)
            draw.line([(0, y0), (w - 1, min(h - 1, y0 + rng.randint(-18, 18)))], fill=(242, 244, 246), width=1)
        _add_speckle(img, _seed_for(module_id, 213), 6, density=0.22)
        return _encode_png(img)

    if style == 'zsml_wood_floor':
        # 图书馆木地板拼花
        _draw_wood_planks(img, rng, plank_h=20, plank_w=84, base=(236, 224, 206), seam=(186, 170, 148))
        _add_speckle(img, _seed_for(module_id, 217), 4, density=0.14)
        return _encode_png(img)

    if style == 'zsml_child_floor':
        # 少儿区彩拼地胶：高亮度柔彩几何拼块 + 微防滑点
        palette = [(248, 238, 212), (222, 238, 248), (248, 226, 220), (226, 242, 226)]
        draw.rectangle([0, 0, w - 1, h - 1], fill=(206, 204, 200))
        for row, y in enumerate(range(0, h, 42)):
            for col_i, x in enumerate(range(0, w, 42)):
                base_c = palette[(row * 3 + col_i) % len(palette)]
                v = rng.randint(-6, 6)
                c = (_clamp_u8(base_c[0] + v), _clamp_u8(base_c[1] + v), _clamp_u8(base_c[2] + v))
                draw.rectangle([x + 1, y + 1, min(w - 1, x + 40), min(h - 1, y + 40)], fill=c)
        for y in range(6, h, 14):
            for x in range(6, w, 14):
                draw.point((x, y), fill=(252, 252, 250))
        _add_speckle(img, _seed_for(module_id, 223), 3, density=0.1)
        return _encode_png(img)

    if style == 'zsml_shelf':
        # 书架木纹框 + 精装/绘本彩脊序列
        _draw_wood_planks(img, rng, plank_h=32, plank_w=128, base=(236, 224, 208), seam=(184, 168, 150))
        spine_palette = [(242, 224, 218), (222, 236, 246), (244, 238, 212), (226, 240, 226), (236, 228, 240)]
        for sy in (14, 78, 142, 206):
            draw.rectangle([8, sy, w - 9, sy + 44], fill=(214, 204, 192))
            bx = 12
            while bx < w - 18:
                bw = rng.randint(6, 12)
                bh = rng.randint(32, 42)
                sc = spine_palette[rng.randrange(len(spine_palette))]
                draw.rectangle([bx, sy + (44 - bh), bx + bw - 1, sy + 43], fill=sc, outline=(176, 170, 162))
                draw.line([(bx + 1, sy + (44 - bh) + 6), (bx + bw - 2, sy + (44 - bh) + 6)], fill=(250, 246, 236), width=2)
                bx += bw + 1
            draw.rectangle([0, sy + 44, w - 1, sy + 52], fill=(238, 226, 210), outline=(178, 166, 150))
        _add_speckle(img, _seed_for(module_id, 227), 3, density=0.1)
        return _encode_png(img)

    if style == 'zsml_locker':
        # 寄存柜：拉丝柜门阵列 + 透气百叶槽 + 编号锁牌
        _draw_brushed_panel(img, rng, vertical=True, base=(226, 230, 234), amp=8)
        for row in range(4):
            y0, y1 = row * 64 + 3, (row + 1) * 64 - 4
            for col_i in range(4):
                x0, x1 = col_i * 64 + 3, (col_i + 1) * 64 - 4
                draw.rectangle([x0, y0, x1, y1], fill=(234, 238, 242), outline=(168, 174, 180), width=2)
                for ly in range(y0 + 8, y0 + 20, 4):
                    draw.line([(x0 + 10, ly), (x1 - 10, ly)], fill=(176, 182, 188), width=1)
                draw.rectangle([x1 - 14, y0 + 24, x1 - 7, y0 + 38], fill=(180, 186, 192))
                draw.rectangle([x0 + 8, y0 + 26, x0 + 26, y0 + 36], fill=(246, 248, 250), outline=(178, 182, 186))
        _add_speckle(img, _seed_for(module_id, 229), 3, density=0.12)
        return _encode_png(img)

    if style == 'zsml_sign':
        if module_id == 'zsml_sign_corten':
            # 耐候钢立牌：高亮度暖铜锈蚀斑驳肌理 + 导视细横线与铆钉
            _draw_brushed_panel(img, rng, vertical=False, base=(232, 214, 198), amp=12)
            for _ in range(180):
                cx = rng.randrange(w)
                cy = rng.randrange(h)
                rx = rng.randint(4, 16)
                ry = rng.randint(3, 12)
                d = rng.randint(-20, 14)
                draw.ellipse([cx - rx, cy - ry, cx + rx, cy + ry],
                             fill=(_clamp_u8(228 + d), _clamp_u8(208 + d), _clamp_u8(192 + d)))
            for sy in (44, 88, 132, 176):
                draw.line([(24, sy), (w - 24, sy)], fill=(248, 240, 228), width=2)
            draw.rectangle([6, 6, w - 7, h - 7], outline=(180, 164, 152), width=3)
        else:
            # 室内导视立牌
            _draw_brushed_panel(img, rng, vertical=True, base=(236, 238, 242), amp=6)
            draw.rectangle([16, 18, w - 17, 56], fill=(214, 220, 228), outline=(172, 178, 186), width=2)
            for sy in (84, 114, 144, 174, 204):
                draw.rectangle([28, sy, w - 48, sy + 10], fill=(208, 214, 220))
                draw.ellipse([w - 38, sy, w - 28, sy + 10], fill=(246, 248, 250), outline=(176, 180, 186))
        _add_speckle(img, _seed_for(module_id, 233), 4, density=0.14)
        return _encode_png(img)

    if style == 'zsml_curtain_wall':
        _draw_glass_bays(img, x0=0, y0=0, x1=w - 1, y1=h - 1, cols=4, rows=4, mullion_w=8, warm_glow=True)
        _add_speckle(img, _seed_for(module_id, 239), 3, density=0.1)
        return _encode_png(img)

    if style == 'zsml_railing_glass':
        # 磨砂夹胶玻璃栏杆 + 顶部不锈钢扶手 + 底部驳接点
        _draw_brushed_panel(img, rng, vertical=False, base=(228, 232, 236), amp=6)
        draw.rectangle([0, 0, w - 1, 22], fill=(206, 212, 218))
        draw.line([(0, 4), (w - 1, 4)], fill=(248, 250, 252), width=3)
        for y in range(24, 222):
            t = (y - 24) / 197.0
            col = _lerp_rgb((236, 244, 250), (212, 226, 238), t)
            draw.line([(0, y), (w - 1, y)], fill=col)
        draw.polygon([(20, 28), (78, 28), (44, 218), (6, 218)], fill=(248, 252, 255))
        draw.rectangle([0, 222, w - 1, h - 1], fill=(196, 202, 208))
        for bx in (42, 128, 214):
            draw.ellipse([bx - 8, 204, bx + 8, 220], fill=(236, 240, 244), outline=(162, 168, 174), width=2)
        _add_speckle(img, _seed_for(module_id, 241), 3, density=0.1)
        return _encode_png(img)

    if style == 'zsml_entrance':
        # 512x512 主入口：上部金属格栅雨棚 + 中部通透门厅玻璃 + 底部石材台阶基座
        _draw_louver_slats(img, x0=0, y0=0, x1=w - 1, y1=112, pitch=8)
        draw.rectangle([0, 112, w - 1, 126], fill=(176, 182, 188))
        _draw_glass_bays(img, x0=0, y0=126, x1=w - 1, y1=444, cols=4, rows=3, mullion_w=8, warm_glow=True)
        # 入口双开门中框与推拉门把手线
        for dx in (190, 322):
            draw.rectangle([dx, 260, dx + 6, 420], fill=(238, 242, 246), outline=(162, 168, 174))
        _draw_running_bond(img, rng, y0=444, y1=h, tile_w=64, tile_h=22, base=(218, 216, 210), grout=(172, 170, 164), jitter=6)
        _add_speckle(img, _seed_for(module_id, 251), 4, density=0.12)
        return _encode_png(img)

    if style == 'zsml_louver':
        _draw_louver_slats(img, x0=0, y0=0, x1=w - 1, y1=h - 1, pitch=8)
        for mx in (0, 64, 128, 192, 250):
            draw.rectangle([mx, 0, min(w - 1, mx + 4), h - 1], fill=(170, 176, 184))
        for y in range(4, h, 8):
            for x in range(8, w, 8):
                draw.point((x, y), fill=(182, 188, 196))
        _add_speckle(img, _seed_for(module_id, 257), 3, density=0.1)
        return _encode_png(img)

    if style == 'zsml_ceiling_spot':
        # 铝扣板吊顶网格 + 嵌入式筒灯反光环
        _draw_running_bond(img, rng, tile_w=64, tile_h=64, base=(236, 238, 240), grout=(188, 192, 198), jitter=4, stagger=False)
        for cy in (32, 96, 160, 224):
            for cx in (32, 96, 160, 224):
                draw.ellipse([cx - 14, cy - 14, cx + 14, cy + 14], fill=(214, 218, 224), outline=(176, 180, 186), width=2)
                draw.ellipse([cx - 9, cy - 9, cx + 9, cy + 9], fill=(252, 248, 236))
        _add_speckle(img, _seed_for(module_id, 263), 3, density=0.08)
        return _encode_png(img)

    if style == 'zsml_paving':
        # 512x512 广场花岗岩铺装 + 盲道导引条
        _draw_running_bond(img, rng, tile_w=64, tile_h=32, base=(224, 222, 216), grout=(178, 176, 170), jitter=9)
        # 盲道条纹带
        draw.rectangle([0, 224, w - 1, 268], fill=(238, 230, 206))
        for bx in range(8, w, 16):
            draw.rectangle([bx, 228, bx + 6, 264], fill=(216, 208, 184))
        _add_speckle(img, _seed_for(module_id, 269), 7, density=0.24)
        return _encode_png(img)

    # zsml_stair：512x512 水磨石大台阶踏步 + 防滑铜条
    _draw_running_bond(img, rng, tile_w=128, tile_h=42, base=(234, 230, 222), grout=(184, 180, 174), jitter=7)
    for y in range(42, h, 42):
        draw.rectangle([0, y - 8, w - 1, y - 5], fill=(198, 186, 162))
        draw.rectangle([0, y - 3, w - 1, y], fill=(176, 172, 166))
    _add_speckle(img, _seed_for(module_id, 271), 8, density=0.26)
    return _encode_png(img)


def _make_office_interior_texture(module_id: str, style: str) -> bytes:
    """256x256 办公室内件与窗（of_* 7 件）。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (232, 230, 226))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 281))

    if style == 'of_fabric':
        if module_id == 'of_bed':
            # 床品亚麻织纹 + 绗缝方格 + 床边木饰
            for y in range(0, 216, 2):
                for x in range(0, w, 2):
                    d = rng.randint(-6, 6)
                    draw.rectangle([x, y, x + 1, y + 1], fill=(_clamp_u8(236 + d), _clamp_u8(234 + d), _clamp_u8(228 + d)))
            for g in range(32, 216, 48):
                draw.line([(0, g), (w - 1, g)], fill=(208, 206, 200), width=2)
                draw.line([(g, 0), (g, 216)], fill=(208, 206, 200), width=2)
            _draw_wood_planks(img, rng, y0=216, y1=h, plank_h=20, plank_w=128, base=(230, 218, 202), seam=(182, 168, 152))
        else:
            # of_chair 透气网布蜂窝格 + 金属支撑条
            for y in range(0, h, 6):
                off = 3 if (y // 6) % 2 else 0
                for x in range(0, w, 6):
                    draw.ellipse([x + off, y, x + off + 3, y + 3], fill=(198, 204, 210))
            draw.rectangle([0, 214, w - 1, h - 1], fill=(214, 218, 224))
        _add_speckle(img, _seed_for(module_id, 283), 3, density=0.12)
        return _encode_png(img)

    if style == 'of_wood':
        # of_desk / of_meeting 实木办公桌/会议桌贴面 + 走线槽与金属边框
        _draw_wood_planks(img, rng, plank_h=28, plank_w=128, base=(236, 224, 208), seam=(186, 172, 154))
        if module_id == 'of_meeting':
            draw.rectangle([56, 108, 200, 148], fill=(212, 218, 224), outline=(168, 174, 180), width=2)
        else:
            draw.rectangle([96, 24, 160, 42], fill=(204, 210, 216), outline=(166, 172, 178), width=1)
        draw.rectangle([0, 232, w - 1, h - 1], fill=(216, 220, 226))
        _add_speckle(img, _seed_for(module_id, 293), 4, density=0.14)
        return _encode_png(img)

    if style == 'of_pantry':
        # 茶水间：上部小白砖墙 + 中部石英石台面 + 下部柜门
        _draw_running_bond(img, rng, y0=0, y1=118, tile_w=32, tile_h=16, base=(242, 242, 240), grout=(196, 198, 200), jitter=4)
        draw.rectangle([0, 118, w - 1, 148], fill=(230, 228, 224))
        draw.line([(0, 118), (w - 1, 118)], fill=(180, 182, 184), width=2)
        draw.rectangle([0, 148, w - 1, h - 1], fill=(224, 222, 216))
        for cx in range(0, w, 64):
            draw.rectangle([cx + 2, 152, min(w - 1, cx + 61), h - 4], fill=(234, 232, 226), outline=(182, 180, 176), width=2)
            draw.rectangle([cx + 20, 160, cx + 44, 164], fill=(172, 176, 182))
        _add_speckle(img, _seed_for(module_id, 307), 5, density=0.16)
        return _encode_png(img)

    if style == 'of_elevator':
        # 电梯拉丝不锈钢双开门 + 中缝 + 呼梯盒与楼层指示灯
        _draw_brushed_panel(img, rng, vertical=True, base=(224, 228, 232), amp=10)
        draw.rectangle([0, 0, w - 1, 24], fill=(198, 204, 210))
        draw.rectangle([104, 5, 152, 20], fill=(176, 182, 190))
        draw.rectangle([118, 8, 138, 17], fill=(248, 236, 202))
        draw.rectangle([16, 28, 240, 244], outline=(164, 170, 176), width=4)
        draw.rectangle([126, 28, 130, 244], fill=(154, 160, 168))
        draw.rectangle([240, 116, 253, 164], fill=(210, 214, 220), outline=(162, 168, 174), width=1)
        draw.ellipse([244, 126, 250, 132], fill=(248, 242, 216))
        draw.ellipse([244, 144, 250, 150], fill=(248, 242, 216))
        _add_speckle(img, _seed_for(module_id, 311), 3, density=0.12)
        return _encode_png(img)

    # of_window
    _draw_glass_bays(img, x0=0, y0=0, x1=w - 1, y1=h - 1, cols=2, rows=2, mullion_w=6, warm_glow=False)
    for y in range(12, 86, 6):
        draw.line([(8, y), (w - 9, y)], fill=(238, 244, 250), width=1)
    _add_speckle(img, _seed_for(module_id, 313), 3, density=0.08)
    return _encode_png(img)


def _make_or_residential_texture(module_id: str) -> bytes:
    """256x256 老旧住宅（or_* 4 件）：水刷石/马赛克外墙 + 阳台铁艺/窄窗/老式推拉窗。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (222, 220, 214))
    rng = random.Random(_seed_for(module_id, 317))
    _draw_mosaic_tiles(img, rng, tile_w=16, tile_h=12)
    draw = ImageDraw.Draw(img)

    if module_id == 'or_balcony':
        draw.rectangle([0, 96, w - 1, 106], fill=(176, 180, 184))
        draw.rectangle([0, 198, w - 1, 212], fill=(196, 194, 188))
        for rx in range(10, w, 18):
            draw.rectangle([rx, 106, rx + 3, 198], fill=(166, 172, 178))
            draw.line([(rx + 1, 106), (rx + 1, 198)], fill=(232, 236, 240), width=1)
    elif module_id == 'or_stair_window':
        _draw_glass_bays(img, x0=76, y0=16, x1=180, y1=240, cols=2, rows=4, mullion_w=5, warm_glow=True)
    elif module_id == 'or_window':
        _draw_glass_bays(img, x0=30, y0=36, x1=226, y1=206, cols=2, rows=2, mullion_w=5, warm_glow=True)
        for gx in range(44, 220, 24):
            draw.line([(gx, 36), (gx, 206)], fill=(174, 180, 186), width=2)
        draw.rectangle([24, 206, 232, 218], fill=(196, 194, 188))

    _add_speckle(img, _seed_for(module_id, 331), 5, density=0.18)
    return _encode_png(img)


def _make_civic_texture(module_id: str, style: str) -> bytes:
    """公共文化建筑（cv_* / crt_portico / facade_fin 6 件）。"""
    rng = random.Random(_seed_for(module_id, 337))
    is_large = module_id in ('crt_portico', 'cv_glass_hall')
    w = h = 512 if is_large else 256
    img = Image.new('RGB', (w, h), (226, 224, 220))
    draw = ImageDraw.Draw(img)

    if style == 'civic_stone':
        if module_id == 'crt_portico':
            _draw_running_bond(img, rng, tile_w=64, tile_h=32, base=(230, 226, 218), grout=(184, 180, 174), jitter=8)
            for cx in range(24, w, 48):
                draw.line([(cx, 64), (cx, h - 48)], fill=(204, 200, 194), width=3)
                draw.line([(cx + 3, 64), (cx + 3, h - 48)], fill=(246, 244, 238), width=1)
            draw.rectangle([0, 0, w - 1, 54], fill=(214, 210, 202))
            draw.rectangle([0, 54, w - 1, 64], fill=(178, 174, 168))
        else:
            # cv_steps：石阶踏步 + 前缘三条防滑槽
            _draw_running_bond(img, rng, tile_w=64, tile_h=32, base=(226, 222, 216), grout=(182, 178, 172), jitter=7)
            for sy in range(32, h + 1, 32):
                for g in (sy - 9, sy - 6, sy - 3):
                    draw.line([(0, g), (w - 1, g)], fill=(174, 172, 166), width=1)
        _add_speckle(img, _seed_for(module_id, 347), 7, density=0.24)
        return _encode_png(img)

    if style == 'civic_glass':
        cols, rows, mw = (4, 4, 8) if is_large else (4, 2, 5)
        _draw_glass_bays(img, x0=0, y0=0, x1=w - 1, y1=h - 1, cols=cols, rows=rows, mullion_w=mw, warm_glow=(module_id == 'cv_glass_hall'))
        if module_id == 'cv_glass_hall':
            for gx in range(128, w, 128):
                for gy in range(128, h, 128):
                    draw.ellipse([gx - 8, gy - 8, gx + 8, gy + 8], fill=(236, 240, 244), outline=(168, 174, 180), width=2)
        _add_speckle(img, _seed_for(module_id, 349), 3, density=0.1)
        return _encode_png(img)

    # civic_metal：cv_flagpole / facade_fin
    _draw_brushed_panel(img, rng, vertical=True, base=(226, 230, 236), amp=10)
    if module_id == 'cv_flagpole':
        for fy in (36, 180, 224):
            draw.rectangle([0, fy, w - 1, fy + 8], fill=(184, 190, 196))
    else:
        for fx in range(0, w, 32):
            draw.rectangle([fx, 0, fx + 8, h - 1], fill=(240, 244, 248))
            draw.rectangle([fx + 8, 0, fx + 12, h - 1], fill=(168, 174, 182))
    _add_speckle(img, _seed_for(module_id, 353), 3, density=0.12)
    return _encode_png(img)


def _make_public_facility_texture(module_id: str, style: str) -> bytes:
    """校 / 医 / 消 / 警 / 公厕 17 件模块程序化贴图。"""
    rng = random.Random(_seed_for(module_id, 359))
    large_ids = {'sch_classroom_wing', 'sch_playground_floor', 'sch_gate', 'hos_facade_block', 'hos_entrance', 'fir_bay', 'fir_facade_block'}
    w = h = 512 if module_id in large_ids else 256
    img = Image.new('RGB', (w, h), (230, 228, 224))
    draw = ImageDraw.Draw(img)

    if style == 'school_wing':
        _draw_running_bond(img, rng, tile_w=48, tile_h=24, base=(230, 226, 218), grout=(184, 180, 174), jitter=8)
        _draw_glass_bays(img, x0=24, y0=120, x1=w - 25, y1=372, cols=6, rows=2, mullion_w=6, warm_glow=False)
        draw.rectangle([18, 372, w - 19, 388], fill=(208, 206, 200))
        _add_speckle(img, _seed_for(module_id, 367), 4, density=0.14)
        return _encode_png(img)

    if style == 'school_playground':
        # 512x512 操场跑道/球场塑胶颗粒 + 白色标线
        draw.rectangle([0, 0, w - 1, h - 1], fill=(228, 224, 218))
        for y in range(64, h, 64):
            draw.rectangle([0, y - 3, w - 1, y + 3], fill=(250, 250, 248))
        draw.rectangle([0, 250, w - 1, 262], fill=(248, 248, 244))
        _add_speckle(img, _seed_for(module_id, 373), 12, density=0.35)
        return _encode_png(img)

    if style == 'school_gate':
        _draw_running_bond(img, rng, tile_w=64, tile_h=32, base=(228, 226, 222), grout=(180, 178, 174), jitter=7)
        draw.rectangle([0, 0, w - 1, int(h * 0.28)], fill=(216, 220, 226))
        for sy in range(16, int(h * 0.28), 16):
            draw.line([(0, sy), (w - 1, sy)], fill=(180, 186, 192), width=2)
        _add_speckle(img, _seed_for(module_id, 379), 5, density=0.16)
        return _encode_png(img)

    if style == 'hospital_facade':
        _draw_running_bond(img, rng, tile_w=64, tile_h=32, base=(238, 240, 242), grout=(194, 198, 204), jitter=4)
        _draw_glass_bays(img, x0=32, y0=128, x1=w - 33, y1=368, cols=4, rows=2, mullion_w=6, warm_glow=False)
        _add_speckle(img, _seed_for(module_id, 383), 3, density=0.1)
        return _encode_png(img)

    if style == 'hospital_entrance':
        _draw_brushed_panel(img, rng, vertical=False, base=(232, 236, 240), amp=5)
        _draw_glass_bays(img, x0=64, y0=120, x1=w - 65, y1=450, cols=4, rows=3, mullion_w=8, warm_glow=True)
        _draw_running_bond(img, rng, y0=450, y1=h, tile_w=64, tile_h=24, base=(226, 228, 230), grout=(184, 186, 190), jitter=4)
        _add_speckle(img, _seed_for(module_id, 389), 3, density=0.1)
        return _encode_png(img)

    if style == 'hospital_sign':
        # 医院十字灯箱标牌（保持高亮度白底与边框）
        draw.rectangle([0, 0, w - 1, h - 1], fill=(246, 248, 250))
        draw.rectangle([8, 8, w - 9, h - 9], outline=(186, 192, 198), width=4)
        draw.rectangle([104, 48, 152, 208], fill=(236, 224, 224), outline=(196, 184, 184), width=2)
        draw.rectangle([48, 104, 208, 152], fill=(236, 224, 224), outline=(196, 184, 184), width=2)
        _add_speckle(img, _seed_for(module_id, 397), 3, density=0.08)
        return _encode_png(img)

    if style == 'fire_bay':
        # 512x512 消防站车库卷帘门 + 门框警戒斜纹
        _draw_louver_slats(img, x0=44, y0=56, x1=w - 45, y1=h - 36, pitch=14)
        draw.rectangle([0, 0, w - 1, 56], fill=(224, 226, 228))
        draw.rectangle([0, 56, 44, h - 1], fill=(238, 220, 170))
        draw.rectangle([w - 44, 56, w - 1, h - 1], fill=(238, 220, 170))
        for sy in range(60, h, 36):
            draw.polygon([(0, sy), (44, sy - 20), (44, sy - 6), (0, sy + 14)], fill=(180, 176, 168))
            draw.polygon([(w - 44, sy), (w - 1, sy - 20), (w - 1, sy - 6), (w - 44, sy + 14)], fill=(180, 176, 168))
        draw.rectangle([0, h - 36, w - 1, h - 1], fill=(208, 206, 202))
        _add_speckle(img, _seed_for(module_id, 401), 4, density=0.14)
        return _encode_png(img)

    if style == 'fire_facade':
        _draw_running_bond(img, rng, tile_w=64, tile_h=64, base=(232, 230, 228), grout=(180, 182, 186), jitter=6, stagger=False)
        _draw_glass_bays(img, x0=48, y0=128, x1=w - 49, y1=320, cols=4, rows=2, mullion_w=6, warm_glow=False)
        _add_speckle(img, _seed_for(module_id, 409), 4, density=0.12)
        return _encode_png(img)

    if style in ('fire_sign', 'police_sign', 'toilet_sign'):
        _draw_brushed_panel(img, rng, vertical=True, base=(234, 236, 240), amp=7)
        draw.rectangle([8, 8, w - 9, h - 9], outline=(176, 182, 188), width=3)
        if style == 'police_sign':
            # 反光斜纹条带（高亮度中性底，兼容蓝/红/白 COLOR_0）
            for sx in range(-64, w + 64, 36):
                draw.polygon([(sx, 204), (sx + 18, 204), (sx + 34, 244), (sx + 16, 244)], fill=(192, 198, 206))
        elif style == 'fire_sign':
            draw.rectangle([16, 196, w - 17, 232], fill=(244, 234, 208), outline=(186, 182, 174), width=2)
        else:
            draw.line([(24, 128), (w - 24, 128)], fill=(182, 188, 194), width=3)
        for bx, by in ((20, 20), (w - 21, 20), (20, h - 21), (w - 21, h - 21)):
            draw.ellipse([bx - 4, by - 4, bx + 4, by + 4], fill=(246, 248, 250), outline=(168, 174, 180))
        _add_speckle(img, _seed_for(module_id, 419), 3, density=0.1)
        return _encode_png(img)

    if style == 'police_light':
        # 警灯棱镜肋纹 + 不锈钢底座
        _draw_brushed_panel(img, rng, vertical=False, base=(218, 222, 228), amp=6)
        for x in range(0, w, 8):
            c = 246 if (x // 8) % 2 == 0 else 206
            draw.rectangle([x, 0, min(w - 1, x + 7), 184], fill=(c, c + 2, min(255, c + 5)))
        draw.rectangle([108, 0, 148, 184], fill=(236, 240, 244), outline=(170, 176, 182), width=2)
        draw.rectangle([0, 0, w - 1, 184], outline=(172, 178, 184), width=2)
        _add_speckle(img, _seed_for(module_id, 421), 3, density=0.08)
        return _encode_png(img)

    if style == 'toilet_vent':
        _draw_louver_slats(img, x0=0, y0=0, x1=w - 1, y1=h - 1, pitch=8)
        for mx in (0, 124, 250):
            draw.rectangle([mx, 0, min(w - 1, mx + 5), h - 1], fill=(172, 178, 184))
        _add_speckle(img, _seed_for(module_id, 431), 3, density=0.1)
        return _encode_png(img)

    # toilet_facade
    _draw_running_bond(img, rng, y0=0, y1=h, tile_w=32, tile_h=16, base=(234, 232, 226), grout=(188, 186, 180), jitter=5)
    _draw_louver_slats(img, x0=24, y0=20, x1=w - 25, y1=80, pitch=7)
    draw.rectangle([24, 20, w - 25, 80], outline=(170, 176, 182), width=2)
    _add_speckle(img, _seed_for(module_id, 433), 4, density=0.12)
    return _encode_png(img)


def _make_industrial_texture(module_id: str, style: str) -> bytes:
    """工业厂房（in_* 3 件）：波纹彩钢板、装卸月台、工业高窗带。"""
    rng = random.Random(_seed_for(module_id, 439))
    is_large = module_id in ('in_wall', 'in_dock')
    w = h = 512 if is_large else 256
    img = Image.new('RGB', (w, h), (222, 226, 230))
    draw = ImageDraw.Draw(img)

    if style == 'industrial_wall':
        # 512x512 垂直压型波纹彩钢板 + 水平搭接缝与自攻钉
        for x in range(w):
            phase = x % 16
            if phase < 4:
                c = 240
            elif phase < 8:
                c = 218
            elif phase < 12:
                c = 186
            else:
                c = 212
            draw.line([(x, 0), (x, h - 1)], fill=(c, c + 3, min(255, c + 6)))
        for sy in (128, 256, 384):
            draw.rectangle([0, sy, w - 1, sy + 4], fill=(172, 178, 184))
            for bx in range(8, w, 32):
                draw.ellipse([bx - 2, sy + 8, bx + 2, sy + 12], fill=(244, 246, 248), outline=(168, 174, 180))
        _add_speckle(img, _seed_for(module_id, 443), 4, density=0.14)
        return _encode_png(img)

    if style == 'industrial_dock':
        # 512x512 拉毛混凝土地坪 + 伸缩缝 + 防撞警戒斜纹条
        for y in range(0, h, 128):
            draw.line([(0, y), (w - 1, y)], fill=(176, 178, 180), width=3)
        for x in range(0, w, 128):
            draw.line([(x, 0), (x, h - 1)], fill=(176, 178, 180), width=3)
        draw.rectangle([0, h - 56, w - 1, h - 1], fill=(240, 214, 134))
        for sx in range(-64, w + 64, 48):
            draw.polygon([(sx, h - 1), (sx + 24, h - 1), (sx + 48, h - 56), (sx + 24, h - 56)], fill=(166, 168, 170))
        _add_speckle(img, _seed_for(module_id, 449), 9, density=0.28)
        return _encode_png(img)

    # industrial_window：波纹彩钢裙板 + 连续钢窗带
    for x in range(w):
        c = 232 if (x % 12) < 6 else 196
        draw.line([(x, 0), (x, h - 1)], fill=(c, c + 2, c + 4))
    _draw_glass_bays(img, x0=0, y0=56, x1=w - 1, y1=196, cols=6, rows=2, mullion_w=4, warm_glow=False)
    _add_speckle(img, _seed_for(module_id, 457), 3, density=0.12)
    return _encode_png(img)


def _make_gazebo_shelter_sign_texture(module_id: str, style: str) -> bytes:
    """256x256 凉亭 / 遮阳挡雨棚 / 市政路牌（9 件）。"""
    w = h = 256
    img = Image.new('RGB', (w, h), (228, 224, 218))
    draw = ImageDraw.Draw(img)
    rng = random.Random(_seed_for(module_id, 461))

    if style == 'gazebo':
        # 岭南凉亭：上部筒瓦垄槽 + 中部木构枋椽 + 下部石材栏板/柱础
        for x in range(w):
            phase = x % 14
            lum = 238 - int(42 * abs((phase / 13.0) * 2.0 - 1.0))
            draw.line([(x, 0), (x, 108)], fill=(lum, lum - 2, lum - 4))
        for y in range(18, 108, 22):
            draw.line([(0, y), (w - 1, y)], fill=(178, 172, 166), width=2)
        _draw_wood_planks(img, rng, y0=108, y1=186, plank_h=18, plank_w=96, base=(232, 216, 196), seam=(180, 164, 146))
        _draw_running_bond(img, rng, y0=186, y1=h, tile_w=48, tile_h=24, base=(220, 218, 212), grout=(176, 174, 168), jitter=6)
        _add_speckle(img, _seed_for(module_id, 463), 5, density=0.18)
        return _encode_png(img)

    if style == 'shelter_sun':
        # 遮阳帆布/膜布经纬织纹 + 张拉压条与立柱拉丝
        for y in range(0, 196, 4):
            draw.line([(0, y), (w - 1, y)], fill=(238, 236, 232) if (y // 4) % 2 == 0 else (224, 222, 218), width=2)
        for x in range(0, w, 4):
            if (x // 4) % 2 == 0:
                draw.line([(x, 0), (x, 196)], fill=(234, 232, 228), width=1)
        for sx in (0, 84, 170, 250):
            draw.rectangle([sx, 0, min(w - 1, sx + 5), 196], fill=(176, 180, 186))
        _draw_wood_planks(img, rng, y0=196, y1=h, plank_h=20, plank_w=128, base=(230, 218, 204), seam=(180, 168, 152))
        _add_speckle(img, _seed_for(module_id, 467), 4, density=0.14)
        return _encode_png(img)

    if style == 'shelter_weather':
        # 玻璃雨棚：钢肋网格 + 夹胶采光玻璃高光
        _draw_glass_bays(img, x0=0, y0=0, x1=w - 1, y1=210, cols=4, rows=2, mullion_w=6, warm_glow=False)
        draw.rectangle([0, 210, w - 1, h - 1], fill=(214, 220, 226))
        for rx in range(16, w, 64):
            draw.ellipse([rx - 3, 224, rx + 3, 230], fill=(246, 248, 250), outline=(168, 174, 180))
        _add_speckle(img, _seed_for(module_id, 479), 3, density=0.1)
        return _encode_png(img)

    # street_sign：微棱镜反光底纹 + 铝框边 + 抱箍环
    _draw_brushed_panel(img, rng, vertical=True, base=(220, 224, 230), amp=8)
    draw.rectangle([0, 0, w - 1, 196], fill=(232, 236, 240))
    for y in range(6, 190, 8):
        off = 4 if (y // 8) % 2 else 0
        for x in range(6, w - 6, 8):
            draw.point((x + off, y), fill=(250, 252, 254))
    draw.rectangle([6, 6, w - 7, 190], outline=(176, 182, 188), width=4)
    draw.rectangle([24, 48, 176, 68], fill=(248, 250, 252))
    draw.rectangle([24, 88, 140, 102], fill=(242, 246, 250))
    _add_speckle(img, _seed_for(module_id, 487), 3, density=0.1)
    return _encode_png(img)


def generate_texture_png(module_id: str, style: str) -> bytes:
    if style == 'storefront':
        return _make_storefront_texture(module_id)
    if style == 'residential_base':
        return _make_residential_base_texture(module_id)
    if style == 'residential_window':
        return _make_residential_window_texture(module_id)
    if style == 'office_facade':
        return _make_office_facade_texture(module_id)
    if style == 'street_metal_caution':
        return _make_street_metal_texture(module_id, caution=True)
    if style == 'tower_curtain':
        return _make_tower_curtain_texture(module_id)
    if style == 'tower_fin':
        return _make_tower_fin_texture(module_id)
    if style == 'tower_mech':
        return _make_tower_mech_texture(module_id)
    if style == 'tower_lobby':
        return _make_tower_lobby_texture(module_id)
    if style == 'uv_wall':
        return _make_uv_wall_texture(module_id)
    if style == 'uv_window':
        return _make_uv_window_texture(module_id)
    if style == 'uv_stair_door':
        return _make_uv_stair_door_texture(module_id)
    if style == 'uv_wire':
        return _make_uv_wire_texture(module_id)
    if style == 'rs_ac_louver':
        return _make_rs_ac_louver_texture(module_id)
    if style == 'rs_bay':
        return _make_rs_bay_texture(module_id)
    if style == 'rs_core':
        return _make_rs_core_texture(module_id)
    if style == 'greenery':
        return _make_greenery_texture(module_id)
    if style == 'street_furniture':
        return _make_street_furniture_texture(module_id)
    if style.startswith('zsml_'):
        return _make_zsml_texture(module_id, style)
    if style.startswith('of_'):
        return _make_office_interior_texture(module_id, style)
    if style == 'or_residential':
        return _make_or_residential_texture(module_id)
    if style.startswith('civic_'):
        return _make_civic_texture(module_id, style)
    if style in (
        'school_wing', 'school_playground', 'school_gate',
        'hospital_facade', 'hospital_entrance', 'hospital_sign',
        'fire_bay', 'fire_facade', 'fire_sign',
        'police_light', 'police_sign',
        'toilet_facade', 'toilet_vent', 'toilet_sign',
    ):
        return _make_public_facility_texture(module_id, style)
    if style.startswith('industrial_'):
        return _make_industrial_texture(module_id, style)
    if style in ('gazebo', 'shelter_sun', 'shelter_weather', 'street_sign'):
        return _make_gazebo_shelter_sign_texture(module_id, style)
    return _make_street_metal_texture(module_id, caution=False)


def parse_glb(data: bytes) -> tuple[dict[str, Any], bytearray]:
    if len(data) < 20 or data[:4] != b'glTF':
        raise ValueError('not a valid GLB header')
    _magic, version, _length = struct.unpack_from('<III', data, 0)
    if version != 2:
        raise ValueError(f'unsupported GLB version {version}')

    offset = 12
    gltf: dict[str, Any] | None = None
    bin_chunk = bytearray()
    while offset < len(data):
        chunk_len, chunk_type = struct.unpack_from('<II', data, offset)
        offset += 8
        chunk_data = data[offset:offset + chunk_len]
        offset += chunk_len
        if chunk_type == JSON_CHUNK_TYPE:
            gltf = json.loads(chunk_data.decode('utf-8'))
        elif chunk_type == BIN_CHUNK_TYPE:
            bin_chunk = bytearray(chunk_data)

    if gltf is None:
        raise ValueError('missing JSON chunk')
    return gltf, bin_chunk


def pad_to_4(buf: bytearray, fill: bytes = b'\x00') -> None:
    rem = len(buf) % 4
    if rem:
        buf.extend(fill * (4 - rem))


def serialize_glb(gltf: dict[str, Any], bin_buf: bytearray) -> bytes:
    pad_to_4(bin_buf, b'\x00')
    if gltf.get('buffers'):
        gltf['buffers'][0]['byteLength'] = len(bin_buf)

    json_bytes = bytearray(json.dumps(gltf, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    pad_to_4(json_bytes, b' ')

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    out = bytearray()
    out.extend(struct.pack('<III', 0x46546C67, 2, total_len))
    out.extend(struct.pack('<II', len(json_bytes), JSON_CHUNK_TYPE))
    out.extend(json_bytes)
    out.extend(struct.pack('<II', len(bin_buf), BIN_CHUNK_TYPE))
    out.extend(bin_buf)
    return bytes(out)


def _read_vec3_float_accessor(gltf: dict[str, Any], bin_buf: bytearray, acc_idx: int) -> list[tuple[float, float, float]]:
    acc = gltf['accessors'][acc_idx]
    if acc.get('componentType') != FLOAT_COMPONENT_TYPE or acc.get('type') != 'VEC3':
        raise ValueError(f'accessor {acc_idx} is not uncompressed FLOAT VEC3')
    bv_idx = acc.get('bufferView')
    if bv_idx is None:
        raise ValueError(f'accessor {acc_idx} missing bufferView')
    bv = gltf['bufferViews'][bv_idx]
    if 'extensions' in bv and any(k in BLOCKED_EXTENSIONS for k in bv['extensions']):
        raise ValueError(f'bufferView {bv_idx} uses compressed extension')
    stride = bv.get('byteStride', 12)
    base = bv.get('byteOffset', 0) + acc.get('byteOffset', 0)
    count = int(acc['count'])
    return [
        struct.unpack_from('<fff', bin_buf, base + i * stride)
        for i in range(count)
    ]


def _triplanar_uvs(
    positions: list[tuple[float, float, float]],
    normals: list[tuple[float, float, float]] | None,
    pmin: list[float],
    pmax: list[float],
) -> list[tuple[float, float]]:
    sx = max(pmax[0] - pmin[0], 1e-4)
    sy = max(pmax[1] - pmin[1], 1e-4)
    sz = max(pmax[2] - pmin[2], 1e-4)
    uvs: list[tuple[float, float]] = []
    for i, (x, y, z) in enumerate(positions):
        nx = (x - pmin[0]) / sx
        ny = (y - pmin[1]) / sy
        nz = (z - pmin[2]) / sz
        if normals and i < len(normals):
            ax, ay, az = abs(normals[i][0]), abs(normals[i][1]), abs(normals[i][2])
            if ax >= ay and ax >= az:
                uvs.append((nz, 1.0 - ny))
                continue
            if ay >= ax and ay >= az:
                uvs.append((nx, nz))
                continue
        uvs.append((nx, 1.0 - ny))
    return uvs


def bake_glb(path: Path, module_id: str, png_bytes: bytes, *, force: bool = False, dry_run: bool = False) -> str:
    gltf, bin_buf = parse_glb(path.read_bytes())
    used_exts = set(gltf.get('extensionsUsed') or []) | set(gltf.get('extensionsRequired') or [])
    if used_exts & BLOCKED_EXTENSIONS:
        return f'skip-compressed ({sorted(used_exts & BLOCKED_EXTENSIONS)})'

    if gltf.get('images') and not force:
        return 'skip-already-textured'

    buffers = gltf.get('buffers') or []
    if not buffers or 'uri' in buffers[0]:
        return 'skip-external-buffer'

    buffer_views = gltf.setdefault('bufferViews', [])
    accessors = gltf.setdefault('accessors', [])

    uv_added = 0
    for mesh in gltf.get('meshes') or []:
        for prim in mesh.get('primitives') or []:
            attrs = prim.get('attributes') or {}
            if 'TEXCOORD_0' in attrs:
                continue
            if 'POSITION' not in attrs:
                return 'skip-no-position'
            pos_acc_idx = attrs['POSITION']
            pos_acc = accessors[pos_acc_idx]
            if pos_acc.get('componentType') != FLOAT_COMPONENT_TYPE or pos_acc.get('type') != 'VEC3':
                return f'skip-non-float-pos ({pos_acc.get("componentType")})'

            positions = _read_vec3_float_accessor(gltf, bin_buf, pos_acc_idx)
            if not positions:
                continue
            normals: list[tuple[float, float, float]] | None = None
            if 'NORMAL' in attrs:
                n_acc = accessors[attrs['NORMAL']]
                if n_acc.get('componentType') == FLOAT_COMPONENT_TYPE and n_acc.get('type') == 'VEC3':
                    normals = _read_vec3_float_accessor(gltf, bin_buf, attrs['NORMAL'])

            pmin = pos_acc.get('min') or [min(p[k] for p in positions) for k in range(3)]
            pmax = pos_acc.get('max') or [max(p[k] for p in positions) for k in range(3)]
            uvs = _triplanar_uvs(positions, normals, pmin, pmax)

            pad_to_4(bin_buf, b'\x00')
            uv_offset = len(bin_buf)
            for u, v in uvs:
                bin_buf.extend(struct.pack('<ff', u, v))
            uv_len = len(bin_buf) - uv_offset

            uv_bv_idx = len(buffer_views)
            buffer_views.append({
                'buffer': 0,
                'byteOffset': uv_offset,
                'byteLength': uv_len,
                'target': ARRAY_BUFFER_TARGET,
            })
            uv_acc_idx = len(accessors)
            accessors.append({
                'bufferView': uv_bv_idx,
                'componentType': FLOAT_COMPONENT_TYPE,
                'count': len(uvs),
                'type': 'VEC2',
                'min': [min(u for u, _ in uvs), min(v for _, v in uvs)],
                'max': [max(u for u, _ in uvs), max(v for _, v in uvs)],
            })
            attrs['TEXCOORD_0'] = uv_acc_idx
            uv_added += 1

    pad_to_4(bin_buf, b'\x00')
    img_offset = len(bin_buf)
    bin_buf.extend(png_bytes)
    img_len = len(png_bytes)
    pad_to_4(bin_buf, b'\x00')

    img_bv_idx = len(buffer_views)
    buffer_views.append({
        'buffer': 0,
        'byteOffset': img_offset,
        'byteLength': img_len,
    })

    samplers = gltf.setdefault('samplers', [])
    sampler_idx = len(samplers)
    samplers.append({
        'magFilter': 9729,
        'minFilter': 9987,
        'wrapS': 10497,
        'wrapT': 10497,
    })

    images = gltf.setdefault('images', [])
    image_idx = len(images)
    images.append({
        'bufferView': img_bv_idx,
        'mimeType': 'image/png',
        'name': f'{module_id}_albedo',
    })

    textures = gltf.setdefault('textures', [])
    tex_idx = len(textures)
    textures.append({
        'sampler': sampler_idx,
        'source': image_idx,
    })

    materials = gltf.setdefault('materials', [])
    if not materials:
        materials.append({'name': f'{module_id}_mat', 'pbrMetallicRoughness': {}})
    for mat in materials:
        pbr = mat.setdefault('pbrMetallicRoughness', {})
        if 'baseColorTexture' not in pbr:
            pbr['baseColorTexture'] = {'index': tex_idx, 'texCoord': 0}

    out_bytes = serialize_glb(gltf, bin_buf)
    if not dry_run:
        path.write_bytes(out_bytes)
    return f'baked (uv+{uv_added}, img={img_len}B, total={len(out_bytes)}B)'


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Bake procedural architectural textures into bare near-field kit GLBs')
    parser.add_argument('--dry-run', action='store_true', help='Inspect and build in memory without modifying GLBs')
    parser.add_argument('--force', action='store_true', help='Re-bake even if GLB already contains images')
    args = parser.parse_args(argv)

    registry = json.loads(REGISTRY_PATH.read_text(encoding='utf-8'))
    modules = registry.get('modules') or {}

    updated = 0
    skipped = 0
    for module_id, style in TARGET_MODULES.items():
        entry = modules.get(module_id)
        if not entry:
            print(f'WARN missing in registry: {module_id}')
            continue
        files = entry.get('file') or {}
        if isinstance(files, str):
            files = {'v1': files}
        png_bytes = generate_texture_png(module_id, style)
        for variant, rel in sorted(files.items()):
            glb_path = KIT_DIR / rel
            if not glb_path.is_file():
                print(f'WARN missing GLB: {glb_path}')
                continue
            status = bake_glb(glb_path, module_id, png_bytes, force=args.force, dry_run=args.dry_run)
            print(f'{module_id}/{variant}: {status}')
            if status.startswith('baked'):
                updated += 1
            else:
                skipped += 1

    print(f'Done: {updated} GLBs baked, {skipped} skipped (dry_run={args.dry_run})')
    return 0


if __name__ == '__main__':
    sys.exit(main())
