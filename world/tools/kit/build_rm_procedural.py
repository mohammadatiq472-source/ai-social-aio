#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build 8 procedural 1:1 meter 1024x1024 PBR interior shell GLB modules (Batch 3: rm_*).

Outputs plain glTF 2.0 binary `.glb` files (NO EXT_meshopt_compression, NO COLOR_0)
with embedded 1024x1024 JPEG textures (baseColorTexture, normalTexture,
metallicRoughnessTexture) and material factors = 1.0 so textures drive PBR.

Convention (1:1 real-world meters for planRmInteriorShell):
  - Exact real-world meter bounds (no max_dim=1.0 normalization)
  - min.y = 0.0, centered in X and Z ((min+max)/2 = 0)
  - Wall panels (rm_of_glass_partition, rm_au_acoustic_panel, rm_th_wall_wainscot)
    are wide along X and thin along Z with decorative front facing +Z, so
    yaw = +-Math.PI/2 places their wide face parallel to minX/maxX walls facing inward.

Usage (repo root):
    python world/tools/kit/build_rm_procedural.py
"""
from __future__ import annotations

import io
import json
import struct
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
INTERIOR_DIR = ROOT / 'world' / 'assets' / 'city' / 'kit' / 'interior'

ARRAY_BUFFER_TARGET = 34962
ELEMENT_ARRAY_BUFFER_TARGET = 34963
FLOAT_TYPE = 5126
USHORT_TYPE = 5123

# 2x2 atlas quadrant UV bounds with 2% (~10px) inner padding to prevent mipmap bleeding
QUADS = [
    (0.02, 0.02, 0.48, 0.48),  # 0: top-left
    (0.52, 0.02, 0.98, 0.48),  # 1: top-right
    (0.02, 0.52, 0.48, 0.98),  # 2: bottom-left
    (0.52, 0.52, 0.98, 0.98),  # 3: bottom-right
]

TileTuple = tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]


# ---------------------------------------------------------------------------
# Procedural 512x512 Tile Generators -> (base_rgb, height_f32, rough_f32, metal_f32)
# ---------------------------------------------------------------------------

def _fbm_noise(rng: np.random.Generator, size: int, octaves: tuple[int, ...]) -> np.ndarray:
    acc = np.zeros((size, size), dtype=np.float32)
    weight_sum = 0.0
    for idx, grid in enumerate(octaves):
        w = 0.5 ** idx
        low = rng.random((grid, grid), dtype=np.float32)
        pil = Image.fromarray((low * 255.0).astype(np.uint8), mode='L')
        up = pil.resize((size, size), resample=Image.Resampling.BICUBIC)
        acc += (np.asarray(up, dtype=np.float32) / 255.0 - 0.5) * w
        weight_sum += w
    return acc / max(weight_sum, 1e-6)


def _height_to_normal(height: np.ndarray, strength: float = 2.5) -> np.ndarray:
    """Convert 2D heightmap [0..1] to tangent-space RGB normal uint8 array."""
    gx = np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)
    gy = np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)
    nx = -gx * strength
    ny = -gy * strength
    nz = np.ones_like(height)
    inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack([
        (nx * inv_len * 0.5 + 0.5),
        (ny * inv_len * 0.5 + 0.5),
        (nz * inv_len * 0.5 + 0.5),
    ], axis=-1)
    return np.clip(rgb * 255.0, 0, 255).astype(np.uint8)


def _tile_terrazzo(seed: int, size: int = 512, base_rgb: tuple[int, int, int] = (223, 211, 190)) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array(base_rgb, dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (5, 14, 32))
    n_vein = _fbm_noise(rng, size, (8, 24))
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    vein = np.sin(xx * 0.045 + yy * 0.02 + n_vein * 10.0) * 0.5 + 0.5

    rgb = base[None, None, :] * (1.0 + n_macro[:, :, None] * 0.09 + (vein[:, :, None] - 0.5) * 0.06)
    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), mode='RGB')
    draw = ImageDraw.Draw(img)
    chip_h = Image.new('L', (size, size), 128)
    chip_draw = ImageDraw.Draw(chip_h)

    chip_colors = [
        (238, 232, 220),
        (194, 174, 146),
        (162, 144, 122),
        (108, 100, 92),
        (210, 186, 152),
    ]
    for _ in range(420):
        cx = int(rng.integers(4, size - 4))
        cy = int(rng.integers(4, size - 4))
        r = int(rng.integers(2, 7))
        col = chip_colors[int(rng.integers(0, len(chip_colors)))]
        pts = []
        n_pts = int(rng.integers(4, 7))
        for k in range(n_pts):
            ang = (2.0 * np.pi * k) / n_pts + float(rng.uniform(-0.3, 0.3))
            rad = r * float(rng.uniform(0.6, 1.15))
            pts.append((cx + np.cos(ang) * rad, cy + np.sin(ang) * rad))
        draw.polygon(pts, fill=col)
        chip_draw.polygon(pts, fill=int(rng.integers(136, 162)))

    rgb_out = np.asarray(img, dtype=np.float32)
    chip_hf = (np.asarray(chip_h, dtype=np.float32) / 255.0 - 0.5) * 0.35
    pores = (rng.random((size, size), dtype=np.float32) < 0.012).astype(np.float32) * 0.14
    height = np.clip(0.52 + n_macro * 0.14 + chip_hf - pores, 0.0, 1.0)
    rough = np.clip(0.35 + n_macro * 0.06 - chip_hf * 0.15 + pores * 0.6, 0.24, 0.54)
    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb_out, 0, 255).astype(np.uint8), height, rough, metal


def _tile_brushed_metal(
    seed: int,
    base_rgb: tuple[int, int, int],
    rough_base: float,
    metal_val: float,
    size: int = 512,
    fluted_grooves: bool = False,
    horizontal: bool = True,
) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array(base_rgb, dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (6, 18))
    if horizontal:
        streak_low = rng.normal(0.0, 1.0, (192, 16)).astype(np.float32)
    else:
        streak_low = rng.normal(0.0, 1.0, (16, 192)).astype(np.float32)
    streak_img = Image.fromarray(np.clip((streak_low * 0.2 + 0.5) * 255.0, 0, 255).astype(np.uint8), mode='L')
    streaks = np.asarray(streak_img.resize((size, size), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0 - 0.5

    lum = 1.0 + streaks * 0.16 + n_macro * 0.08
    height = 0.52 + streaks * 0.16 + n_macro * 0.08
    rough = rough_base + np.abs(streaks) * 0.08 + n_macro * 0.04

    if fluted_grooves:
        yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
        coord = yy if horizontal else xx
        groove = np.sin(coord * (2.0 * np.pi / 24.0))
        lum += groove * 0.08
        height += groove * 0.22
        rough += (groove < 0.0).astype(np.float32) * 0.08

    rgb = np.clip(base[None, None, :] * lum[:, :, None], 0, 255).astype(np.uint8)
    height = np.clip(height, 0.0, 1.0)
    rough = np.clip(rough, 0.16, 0.72)
    metal = np.full((size, size), metal_val, dtype=np.float32)
    return rgb, height, rough, metal


def _tile_wood(
    seed: int,
    dark_rgb: tuple[int, int, int],
    warm_rgb: tuple[int, int, int],
    rough_base: float = 0.48,
    size: int = 512,
    planks: int = 0,
    vertical: bool = True,
) -> TileTuple:
    rng = np.random.default_rng(seed)
    n_macro = _fbm_noise(rng, size, (4, 12, 28))
    if vertical:
        g_low = rng.random((12, 160), dtype=np.float32)
    else:
        g_low = rng.random((160, 12), dtype=np.float32)
    g_img = Image.fromarray((g_low * 255.0).astype(np.uint8), mode='L').resize((size, size), Image.Resampling.BICUBIC)
    grain = np.asarray(g_img, dtype=np.float32) / 255.0 - 0.5

    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    axis_coord = xx if vertical else yy
    rings = np.sin(axis_coord * 0.17 + n_macro * 9.0 + grain * 5.0) * 0.5 + 0.5

    c_dark = np.array(dark_rgb, dtype=np.float32)
    c_warm = np.array(warm_rgb, dtype=np.float32)
    mix = np.clip(rings * 0.65 + grain * 0.35 + 0.22, 0.0, 1.0)
    rgb = c_dark[None, None, :] * (1.0 - mix[:, :, None]) + c_warm[None, None, :] * mix[:, :, None]

    height = np.clip(0.52 + rings * 0.14 + grain * 0.18, 0.0, 1.0)
    rough = np.clip(rough_base - rings * 0.05 + np.abs(grain) * 0.08, 0.28, 0.72)

    if planks > 1:
        step = size // planks
        seam = np.zeros((size, size), dtype=np.float32)
        for p in range(1, planks):
            pos = p * step
            if vertical:
                seam[:, max(0, pos - 2):min(size, pos + 2)] = 1.0
            else:
                seam[max(0, pos - 2):min(size, pos + 2), :] = 1.0
        rgb = rgb * (1.0 - seam[:, :, None] * 0.45)
        height = np.clip(height - seam * 0.35, 0.0, 1.0)
        rough = np.clip(rough + seam * 0.22, 0.28, 0.88)

    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_acoustic_felt(seed: int, base_rgb: tuple[int, int, int] = (46, 49, 54), size: int = 512) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array(base_rgb, dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (8, 24))
    n_fine = _fbm_noise(rng, size, (96, 192))
    fiber = rng.normal(0.0, 1.0, (size, size)).astype(np.float32)
    lum = 1.0 + n_macro * 0.14 + n_fine * 0.12 + fiber * 0.05
    rgb = np.clip(base[None, None, :] * lum[:, :, None], 0, 255).astype(np.uint8)
    height = np.clip(0.5 + n_fine * 0.32 + fiber * 0.08, 0.0, 1.0)
    rough = np.clip(0.92 + n_macro * 0.04, 0.84, 0.98)
    metal = np.zeros((size, size), dtype=np.float32)
    return rgb, height, rough, metal


def _tile_frosted_glass(seed: int, size: int = 512, privacy_band: bool = True) -> TileTuple:
    rng = np.random.default_rng(seed)
    n_macro = _fbm_noise(rng, size, (6, 16, 36))
    n_frost = _fbm_noise(rng, size, (96, 192))
    yy, _ = np.mgrid[0:size, 0:size].astype(np.float32)
    v = yy / size

    c_cool = np.array([204, 222, 224], dtype=np.float32)
    c_frost = np.array([228, 237, 238], dtype=np.float32)
    grad = np.clip(0.35 + 0.35 * (1.0 - v) + n_macro * 0.18, 0.0, 1.0)
    rgb = c_cool[None, None, :] * (1.0 - grad[:, :, None]) + c_frost[None, None, :] * grad[:, :, None]

    band = np.zeros((size, size), dtype=np.float32)
    if privacy_band:
        band = np.exp(-((v - 0.52) / 0.16) ** 2)
        # Subtle architectural frosted pinstripes at band edges
        stripe = np.exp(-((v - 0.34) / 0.008) ** 2) + np.exp(-((v - 0.70) / 0.008) ** 2)
        band = np.clip(band * 0.75 + stripe * 0.5, 0.0, 1.0)
        rgb = rgb * (1.0 - band[:, :, None] * 0.15) + np.array([240, 244, 244], dtype=np.float32) * (band[:, :, None] * 0.15)

    height = np.clip(0.5 + n_frost * (0.12 + 0.18 * band), 0.0, 1.0)
    rough = np.clip(0.14 + band * 0.24 + np.abs(n_frost) * 0.06, 0.10, 0.46)
    metal = np.full((size, size), 0.04, dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_velvet_carpet(seed: int, size: int = 512, border_brocade: bool = False) -> TileTuple:
    rng = np.random.default_rng(seed)
    n_macro = _fbm_noise(rng, size, (5, 14, 32))
    n_pile = _fbm_noise(rng, size, (80, 180))
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)

    # Diagonal woven twill/velvet micro-structure
    weave = np.sin((xx + yy) * 0.9) * np.sin((xx - yy) * 0.9) * 0.08
    base = np.array([108, 22, 34], dtype=np.float32)
    rgb = base[None, None, :] * (1.0 + n_macro[:, :, None] * 0.20 + n_pile[:, :, None] * 0.12 + weave[:, :, None])
    height = np.clip(0.5 + n_pile * 0.26 + weave * 0.4, 0.0, 1.0)
    rough = np.clip(0.84 + n_macro * 0.06 + n_pile * 0.04, 0.72, 0.95)
    metal = np.zeros((size, size), dtype=np.float32)

    if border_brocade:
        # Gold woven double border pinstripes + fretwork motif along U
        u = xx / size
        stripe = np.exp(-((u - 0.16) / 0.025) ** 2) + np.exp(-((u - 0.84) / 0.025) ** 2)
        fret = np.exp(-((u - 0.50) / 0.18) ** 2) * (np.sin(yy * 0.28) > 0.25).astype(np.float32)
        gold_mask = np.clip(stripe + fret * 0.75, 0.0, 1.0)
        gold_col = np.array([204, 162, 74], dtype=np.float32)
        rgb = rgb * (1.0 - gold_mask[:, :, None]) + gold_col[None, None, :] * gold_mask[:, :, None]
        height = np.clip(height + gold_mask * 0.16, 0.0, 1.0)
        rough = np.clip(rough - gold_mask * 0.22, 0.45, 0.95)
        metal = np.clip(gold_mask * 0.35, 0.0, 0.40)

    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_terracotta(seed: int, base_rgb: tuple[int, int, int] = (182, 92, 59), size: int = 512) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array(base_rgb, dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (5, 14, 30))
    n_fine = _fbm_noise(rng, size, (64, 140))
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    # Subtle radial kiln firing gradient
    r = np.sqrt(((xx / size - 0.5) ** 2) + ((yy / size - 0.5) ** 2))
    kiln = -0.10 * np.clip(r * 1.4, 0.0, 1.0)
    lum = 1.0 + n_macro * 0.16 + n_fine * 0.08 + kiln
    rgb = np.clip(base[None, None, :] * lum[:, :, None], 0, 255).astype(np.uint8)
    height = np.clip(0.5 + n_macro * 0.20 + n_fine * 0.26, 0.0, 1.0)
    rough = np.clip(0.74 + n_macro * 0.08 + n_fine * 0.04, 0.60, 0.90)
    metal = np.zeros((size, size), dtype=np.float32)
    return rgb, height, rough, metal


def _tile_granite(seed: int, size: int = 512, ashlar: bool = False) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array([122, 125, 128], dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (6, 16, 36))
    speck = rng.normal(0.0, 1.0, (size, size)).astype(np.float32)
    rgb = np.broadcast_to(base, (size, size, 3)).copy()
    rgb += n_macro[:, :, None] * 26.0
    rgb[speck > 1.35] += 24.0
    rgb[speck < -1.35] -= 26.0
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    chisel = np.sin((xx * 0.65 + yy * 0.35) * 0.45 + n_macro * 6.0) * 0.04
    height = np.clip(0.55 + n_macro * 0.20 + chisel + speck * 0.04, 0.0, 1.0)
    rough = np.clip(0.72 + n_macro * 0.07 + speck * 0.03, 0.56, 0.90)
    if ashlar:
        mask = np.zeros((size, size), dtype=np.float32)
        for y0 in (0, size // 2):
            mask[max(0, y0 - 2):min(size, y0 + 3), :] = 1.0
        rgb = rgb * (1.0 - mask[:, :, None] * 0.35) + np.array([78, 80, 82], dtype=np.float32) * (mask[:, :, None] * 0.35)
        height = np.clip(height - mask * 0.32, 0.0, 1.0)
        rough = np.clip(rough + mask * 0.14, 0.56, 0.95)
    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_plaster(seed: int, size: int = 512, shade: float = 1.0) -> TileTuple:
    rng = np.random.default_rng(seed)
    base = np.array([223, 209, 186], dtype=np.float32) * shade
    n_macro = _fbm_noise(rng, size, (6, 14, 32))
    n_fine = _fbm_noise(rng, size, (64, 128))
    y_grad = np.linspace(0.0, 1.0, size, dtype=np.float32)[:, None]
    patina = -0.04 * np.exp(-((y_grad - 0.08) / 0.10) ** 2) - 0.03 * np.exp(-((y_grad - 0.94) / 0.08) ** 2)
    lum = 1.0 + n_macro * 0.12 + n_fine * 0.06 + patina
    rgb = np.clip(base[None, None, :] * lum[:, :, None], 0, 255).astype(np.uint8)
    height = np.clip(0.5 + n_macro * 0.22 + n_fine * 0.28, 0.0, 1.0)
    rough = np.clip(0.86 + n_macro * 0.06 + n_fine * 0.04, 0.72, 0.96)
    metal = np.zeros((size, size), dtype=np.float32)
    return rgb, height, rough, metal


def _tile_carved_rosewood(seed: int, size: int = 512) -> TileTuple:
    """Dark Lingnan rosewood dado relief with carved fretwork border and center medallion."""
    rgb, height, rough, metal = _tile_wood(seed, (48, 26, 19), (94, 52, 37), rough_base=0.45, size=size, vertical=True)
    relief_img = Image.new('L', (size, size), 110)
    draw = ImageDraw.Draw(relief_img)
    # Recessed inner field
    draw.rectangle([38, 38, size - 38, size - 38], fill=82, outline=190, width=10)
    # Carved Lingnan stepped corner fretwork (回字纹 corners)
    for cx, cy in ((78, 78), (size - 78, 78), (78, size - 78), (size - 78, size - 78)):
        draw.rectangle([cx - 26, cy - 26, cx + 26, cy + 26], outline=210, width=8)
        draw.rectangle([cx - 12, cy - 12, cx + 12, cy + 12], fill=195)
    # Central carved auspicious octagon/floral medallion
    mid = size // 2
    draw.ellipse([mid - 110, mid - 110, mid + 110, mid + 110], outline=220, width=12)
    draw.ellipse([mid - 74, mid - 74, mid + 74, mid + 74], fill=175, outline=230, width=8)
    draw.polygon([(mid, mid - 58), (mid + 58, mid), (mid, mid + 58), (mid - 58, mid)], fill=225)

    rel = np.asarray(relief_img, dtype=np.float32) / 255.0
    rgb_f = rgb.astype(np.float32) * (0.78 + rel[:, :, None] * 0.44)
    height = np.clip(height * 0.45 + rel * 0.55, 0.0, 1.0)
    rough = np.clip(rough - (rel - 0.4) * 0.14, 0.30, 0.68)
    return np.clip(rgb_f, 0, 255).astype(np.uint8), height, rough, metal


def compose_atlas(tiles: list[TileTuple]) -> tuple[bytes, bytes, bytes]:
    """Assemble 4 512x512 tiles into 1024x1024 JPEG bytes (baseColor, normal, metallicRoughness)."""
    assert len(tiles) == 4
    base_full = np.zeros((1024, 1024, 3), dtype=np.uint8)
    norm_full = np.zeros((1024, 1024, 3), dtype=np.uint8)
    mr_full = np.zeros((1024, 1024, 3), dtype=np.uint8)

    positions = [(0, 0), (0, 512), (512, 0), (512, 512)]
    for (y0, x0), (rgb, height, rough, metal) in zip(positions, tiles):
        base_full[y0:y0 + 512, x0:x0 + 512] = rgb
        norm_full[y0:y0 + 512, x0:x0 + 512] = _height_to_normal(height, strength=2.6)
        mr_tile = np.zeros((512, 512, 3), dtype=np.uint8)
        mr_tile[:, :, 0] = 255
        mr_tile[:, :, 1] = np.clip(rough * 255.0, 0, 255).astype(np.uint8)
        mr_tile[:, :, 2] = np.clip(metal * 255.0, 0, 255).astype(np.uint8)
        mr_full[y0:y0 + 512, x0:x0 + 512] = mr_tile

    def encode_jpg(arr: np.ndarray, quality: int, subsampling: int = 2) -> bytes:
        buf = io.BytesIO()
        Image.fromarray(arr, mode='RGB').save(buf, format='JPEG', quality=quality, subsampling=subsampling)
        return buf.getvalue()

    return (
        encode_jpg(base_full, 85, subsampling=2),
        encode_jpg(norm_full, 90, subsampling=0),
        encode_jpg(mr_full, 85, subsampling=2),
    )


# ---------------------------------------------------------------------------
# Geometry Builder Helpers (1:1 real-world meters)
# ---------------------------------------------------------------------------

class MeshBuilder:
    def __init__(self) -> None:
        self.positions: list[list[float]] = []
        self.normals: list[list[float]] = []
        self.uvs: list[list[float]] = []
        self.indices: list[int] = []

    def add_quad(
        self,
        p0: tuple[float, float, float],
        p1: tuple[float, float, float],
        p2: tuple[float, float, float],
        p3: tuple[float, float, float],
        quad_idx: int,
        uv_scale: tuple[float, float] = (1.0, 1.0),
    ) -> None:
        """Add CCW quad (p0->p1->p2->p3) mapped cleanly inside atlas quadrant `quad_idx`."""
        v0 = np.array(p0, dtype=np.float64)
        v1 = np.array(p1, dtype=np.float64)
        v2 = np.array(p2, dtype=np.float64)
        v3 = np.array(p3, dtype=np.float64)
        n = np.cross(v1 - v0, v2 - v0)
        length = np.linalg.norm(n)
        if length < 1e-10:
            return
        n = n / length

        u0, v0_uv, u1, v1_uv = QUADS[quad_idx]
        su = min(1.0, max(0.08, uv_scale[0]))
        sv = min(1.0, max(0.08, uv_scale[1]))
        ua, ub = u0, u0 + (u1 - u0) * su
        va, vb = v0_uv, v0_uv + (v1_uv - v0_uv) * sv

        base = len(self.positions)
        for p, uv in zip((v0, v1, v2, v3), ((ua, vb), (ub, vb), (ub, va), (ua, va))):
            self.positions.append([float(p[0]), float(p[1]), float(p[2])])
            self.normals.append([float(n[0]), float(n[1]), float(n[2])])
            self.uvs.append([float(uv[0]), float(uv[1])])
        self.indices.extend([base, base + 1, base + 2, base, base + 2, base + 3])

    def add_box(
        self,
        x0: float, x1: float,
        y0: float, y1: float,
        z0: float, z1: float,
        quad_idx: int,
        top_quad: int | None = None,
    ) -> None:
        """Axis-aligned box with outward normals (CCW) and aspect-aware UVs."""
        dx, dy, dz = abs(x1 - x0), abs(y1 - y0), abs(z1 - z0)
        m = max(dx, dy, dz, 1e-6)
        tq = quad_idx if top_quad is None else top_quad
        # +X face
        self.add_quad((x1, y0, z1), (x1, y0, z0), (x1, y1, z0), (x1, y1, z1), quad_idx, (dz / m, dy / m))
        # -X face
        self.add_quad((x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0), quad_idx, (dz / m, dy / m))
        # +Z face
        self.add_quad((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1), quad_idx, (dx / m, dy / m))
        # -Z face
        self.add_quad((x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0), quad_idx, (dx / m, dy / m))
        # +Y face
        self.add_quad((x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0), tq, (dx / m, dz / m))
        # -Y face
        self.add_quad((x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1), quad_idx, (dx / m, dz / m))

    def center_ground(self) -> tuple[list[float], list[float]]:
        """Keep exact 1:1 meter scale; center X & Z at 0 and ground min.y = 0."""
        pos = np.array(self.positions, dtype=np.float64)
        pmin = pos.min(axis=0)
        pmax = pos.max(axis=0)
        pos[:, 0] -= 0.5 * (pmin[0] + pmax[0])
        pos[:, 1] -= pmin[1]
        pos[:, 2] -= 0.5 * (pmin[2] + pmax[2])
        self.positions = pos.tolist()
        return pos.min(axis=0).tolist(), pos.max(axis=0).tolist()


# ---------------------------------------------------------------------------
# Module Builders (8 Batch-3 rm_* Interior Shell Modules)
# ---------------------------------------------------------------------------

def build_rm_of_floor_terrazzo() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.2m (X) x 0.04m (Y) x 3.2m (Z) — warm beige travertine/terrazzo floor tile with brushed-brass inlay."""
    tiles = [
        _tile_terrazzo(501, base_rgb=(224, 212, 191)),
        _tile_terrazzo(502, base_rgb=(213, 198, 174)),
        _tile_brushed_metal(503, base_rgb=(202, 166, 94), rough_base=0.28, metal_val=0.92),
        _tile_acoustic_felt(504, base_rgb=(112, 102, 90)),
    ]
    mb = MeshBuilder()
    # Full-footprint mortar backing slab (exact 3.2 x 0.030 x 3.2)
    mb.add_box(-1.60, 1.60, 0.000, 0.030, -1.60, 1.60, 3)

    # 2x2 honed travertine/terrazzo tile quadrants (y = 0.030..0.040)
    coords = [(-1.592, -0.008, 0), (0.008, 1.592, 1)]
    for ix, (x0, x1, qx) in enumerate(coords):
        for iz, (z0, z1, qz) in enumerate(coords):
            mb.add_box(x0, x1, 0.030, 0.040, z0, z1, (ix + iz) % 2)

    # Fine brushed-brass center cross & perimeter half-joint inlay strips (y = 0.030..0.0395)
    mb.add_box(-1.592, 1.592, 0.030, 0.0395, -0.008, 0.008, 2)
    mb.add_box(-0.008, 0.008, 0.030, 0.0395, -1.592, -0.008, 2)
    mb.add_box(-0.008, 0.008, 0.030, 0.0395, 0.008, 1.592, 2)
    # Perimeter half-joints (tile cleanly with adjacent 3.2m modules)
    mb.add_box(-1.600, -1.592, 0.030, 0.0395, -1.600, 1.600, 2)
    mb.add_box(1.592, 1.600, 0.030, 0.0395, -1.600, 1.600, 2)
    mb.add_box(-1.592, 1.592, 0.030, 0.0395, -1.600, -1.592, 2)
    mb.add_box(-1.592, 1.592, 0.030, 0.0395, 1.592, 1.600, 2)

    return mb, tiles


def build_rm_of_ceiling_baffle() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.6m (X) x 0.28m (Y) x 3.6m (Z) — suspended vertical warm-oak acoustic slat baffle grid."""
    tiles = [
        _tile_wood(511, (162, 118, 72), (212, 168, 114), rough_base=0.54, vertical=False),
        _tile_wood(512, (148, 106, 64), (198, 152, 98), rough_base=0.56, vertical=False),
        _tile_brushed_metal(513, base_rgb=(36, 40, 45), rough_base=0.48, metal_val=0.84),
        _tile_acoustic_felt(514, base_rgb=(50, 54, 60)),
    ]
    mb = MeshBuilder()

    # 3 primary matte-black carrier rails running along Z (y = 0.220..0.280)
    for rx in (-1.26, 0.0, 1.26):
        mb.add_box(rx - 0.025, rx + 0.025, 0.220, 0.280, -1.80, 1.80, 2)

    # 2 transverse matte-black perimeter tie rails along X (y = 0.228..0.276)
    for rz in (-1.775, 1.775):
        mb.add_box(-1.80, 1.80, 0.228, 0.276, rz - 0.025, rz + 0.025, 2)

    # 4 dark charcoal acoustic PET felt absorber strips above slats (y = 0.198..0.232)
    for fz in (-1.12, -0.37, 0.37, 1.12):
        mb.add_box(-1.74, 1.74, 0.198, 0.232, fz - 0.14, fz + 0.14, 3)

    # 2 side perimeter oak baffle end-trim rails along Z (reaches x = +-1.80)
    for sx in (-1.78, 1.78):
        mb.add_box(sx - 0.020, sx + 0.020, 0.045, 0.220, -1.80, 1.80, 1)

    # 14 suspended vertical warm-oak acoustic baffle slats along X (y = 0.000..0.224)
    n_slats = 14
    z_positions = np.linspace(-1.66, 1.66, n_slats)
    for idx, sz in enumerate(z_positions):
        mb.add_box(-1.76, 1.76, 0.000, 0.224, float(sz) - 0.018, float(sz) + 0.018, idx % 2)

    # 6 top suspension hanger collar brackets along the carrier rails
    for rx in (-1.26, 0.0, 1.26):
        for hz in (-1.05, 1.05):
            mb.add_box(rx - 0.04, rx + 0.04, 0.258, 0.280, hz - 0.04, hz + 0.04, 2)

    return mb, tiles


def build_rm_of_glass_partition() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.4m (X) x 3.2m (Y) x 0.14m (Z) — matte-black & brushed-bronze frame with frosted pale-tinted glass."""
    tiles = [
        _tile_brushed_metal(521, base_rgb=(36, 39, 44), rough_base=0.46, metal_val=0.82),
        _tile_brushed_metal(522, base_rgb=(146, 114, 76), rough_base=0.30, metal_val=0.90, horizontal=False),
        _tile_frosted_glass(523, privacy_band=True),
        _tile_frosted_glass(524, privacy_band=False),
    ]
    mb = MeshBuilder()

    # Matte-black outer perimeter frame (x in [-1.7, 1.7], y in [0.0, 3.2], z in [-0.07, 0.07])
    mb.add_box(-1.70, 1.70, 0.00, 0.10, -0.07, 0.07, 0)    # bottom floor kickplate
    mb.add_box(-1.70, 1.70, 3.10, 3.20, -0.07, 0.07, 0)    # top ceiling track
    mb.add_box(-1.70, -1.62, 0.10, 3.10, -0.07, 0.07, 0)   # left stile
    mb.add_box(1.62, 1.70, 0.10, 3.10, -0.07, 0.07, 0)     # right stile

    # 2 interior matte-black vertical mullions dividing into 3 architectural bays
    for mx in (-0.56, 0.56):
        mb.add_box(mx - 0.032, mx + 0.032, 0.10, 3.10, -0.056, 0.056, 0)

    # Horizontal transom rail & ceiling shadow-gap trim
    mb.add_box(-1.62, 1.62, 2.26, 2.33, -0.056, 0.056, 0)
    mb.add_box(-1.62, 1.62, 3.07, 3.10, -0.050, 0.050, 0)

    # Brushed-bronze architectural reveal inlays (horizontal + vertical)
    mb.add_box(-1.62, 1.62, 0.10, 0.125, -0.062, 0.062, 1)
    mb.add_box(-1.62, 1.62, 2.33, 2.355, -0.062, 0.062, 1)
    for bx in (-1.62, -0.56, 0.56, 1.62):
        w = 0.012 if abs(bx) > 1.0 else 0.014
        mb.add_box(bx - w, bx + w, 0.125, 3.07, -0.062, 0.062, 1)

    # Center-bay brushed-bronze architectural cross-rail & boss mounts (y ~ 1.04)
    mb.add_box(-0.528, 0.528, 1.025, 1.055, -0.048, 0.048, 1)
    for hx in (-0.42, 0.42):
        mb.add_box(hx - 0.025, hx + 0.025, 1.005, 1.075, -0.058, 0.058, 1)

    # Frosted pale-tinted architectural glass panes (3 lower + 3 upper transom)
    bays = [(-1.608, -0.592), (-0.528, 0.528), (0.592, 1.608)]
    for x0, x1 in bays:
        mb.add_box(x0, x1, 0.125, 2.26, -0.018, 0.018, 2)
        mb.add_box(x0, x1, 2.355, 3.07, -0.018, 0.018, 3)

    return mb, tiles


def build_rm_au_stage_riser() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.6m (X) x 0.45m (Y) x 4.6m (Z) — dark walnut auditorium stage with stepped molding & brass nosing."""
    tiles = [
        _tile_wood(531, (54, 34, 24), (96, 62, 43), rough_base=0.40, planks=6, vertical=True),
        _tile_wood(532, (42, 26, 18), (76, 48, 34), rough_base=0.48, vertical=True),
        _tile_brushed_metal(533, base_rgb=(204, 166, 90), rough_base=0.28, metal_val=0.92, fluted_grooves=True),
        _tile_acoustic_felt(534, base_rgb=(32, 25, 21)),
    ]
    mb = MeshBuilder()

    # Lower step tier (symmetrical front/back Z edges so audience faces either minZ or maxZ cleanly)
    mb.add_box(-1.80, 1.80, 0.000, 0.210, -2.30, 2.30, 1, top_quad=0)
    # Brushed-brass stair nosing along both lower step edges
    mb.add_box(-1.80, 1.80, 0.194, 0.218, -2.30, -2.255, 2)
    mb.add_box(-1.80, 1.80, 0.194, 0.218, 2.255, 2.30, 2)

    # Recessed upper stage riser waist & ebonized shadow reveal
    mb.add_box(-1.80, 1.80, 0.210, 0.360, -2.01, 2.01, 3)
    # Stepped walnut fascia molding
    mb.add_box(-1.80, 1.80, 0.360, 0.415, -2.055, 2.055, 1)

    # Main dark walnut stage deck split into 4 planked sections along X (tiles seamlessly at +-1.8m)
    deck_xs = np.linspace(-1.80, 1.80, 5)
    for i in range(4):
        mb.add_box(float(deck_xs[i]), float(deck_xs[i + 1]), 0.415, 0.450, -2.045, 2.045, 0)

    # Upper stage edge brushed-brass nosings
    mb.add_box(-1.80, 1.80, 0.430, 0.450, -2.085, -2.045, 2)
    mb.add_box(-1.80, 1.80, 0.430, 0.450, 2.045, 2.085, 2)

    # Vertical fluted walnut front apron molding pilasters on both -Z and +Z risers
    for px in (-1.44, -0.72, 0.0, 0.72, 1.44):
        mb.add_box(px - 0.05, px + 0.05, 0.218, 0.360, -2.045, -2.01, 1)
        mb.add_box(px - 0.05, px + 0.05, 0.218, 0.360, 2.01, 2.045, 1)

    return mb, tiles


def build_rm_au_carpet_aisle() -> tuple[MeshBuilder, list[TileTuple]]:
    """2.6m (X) x 0.025m (Y) x 3.2m (Z) — deep burgundy velvet aisle runner with gold-brass side borders."""
    tiles = [
        _tile_velvet_carpet(541, border_brocade=False),
        _tile_velvet_carpet(542, border_brocade=True),
        _tile_brushed_metal(543, base_rgb=(204, 164, 86), rough_base=0.28, metal_val=0.92, horizontal=False),
        _tile_acoustic_felt(544, base_rgb=(42, 34, 32)),
    ]
    mb = MeshBuilder()

    # Rubberized felt underlay pad
    mb.add_box(-1.29, 1.29, 0.000, 0.008, -1.60, 1.60, 3)

    # Center deep burgundy velvet pile runner (3 longitudinal weave strips)
    for x0, x1 in ((-1.06, -0.35), (-0.35, 0.35), (0.35, 1.06)):
        mb.add_box(x0, x1, 0.008, 0.025, -1.60, 1.60, 0)

    # Woven burgundy-gold brocade side border strips
    mb.add_box(-1.20, -1.06, 0.008, 0.023, -1.60, 1.60, 1)
    mb.add_box(1.06, 1.20, 0.008, 0.023, -1.60, 1.60, 1)

    # Outer gold-brass edge binder trim + stepped inner lip (reaches exact x = +-1.30)
    mb.add_box(-1.30, -1.20, 0.000, 0.018, -1.60, 1.60, 2)
    mb.add_box(1.20, 1.30, 0.000, 0.018, -1.60, 1.60, 2)
    mb.add_box(-1.24, -1.20, 0.018, 0.023, -1.60, 1.60, 2)
    mb.add_box(1.20, 1.24, 0.018, 0.023, -1.60, 1.60, 2)

    return mb, tiles


def build_rm_au_acoustic_panel() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.4m (X) x 3.8m (Y) x 0.14m (Z) — dark walnut vertical fluted acoustic wall with satin brass reveals."""
    tiles = [
        _tile_wood(551, (54, 34, 24), (96, 62, 43), rough_base=0.44, vertical=True),
        _tile_wood(552, (40, 24, 17), (72, 44, 31), rough_base=0.50, vertical=True),
        _tile_brushed_metal(553, base_rgb=(198, 162, 89), rough_base=0.30, metal_val=0.90),
        _tile_acoustic_felt(554, base_rgb=(28, 30, 34)),
    ]
    mb = MeshBuilder()

    # Dark acoustic felt backing core (front faces +Z)
    mb.add_box(-1.70, 1.70, 0.00, 3.80, -0.07, 0.015, 3)

    # Dark walnut plinth baseboard & top cornice frieze
    mb.add_box(-1.70, 1.70, 0.00, 0.24, 0.015, 0.070, 1)
    mb.add_box(-1.70, 1.70, 3.56, 3.80, 0.015, 0.070, 1)

    # Satin brass horizontal shadow reveals (above plinth, mid-divider, below cornice)
    for ry0, ry1 in ((0.24, 0.275), (1.88, 1.92), (3.525, 3.56)):
        mb.add_box(-1.70, 1.70, ry0, ry1, 0.015, 0.056, 2)

    # Left & right walnut outer stiles + 2 interior satin brass bay dividers
    mb.add_box(-1.70, -1.61, 0.275, 3.525, 0.015, 0.068, 1)
    mb.add_box(1.61, 1.70, 0.275, 3.525, 0.015, 0.068, 1)
    for vx in (-0.56, 0.56):
        mb.add_box(vx - 0.016, vx + 0.016, 0.275, 3.525, 0.015, 0.060, 2)

    # 12 evenly spaced vertical fluted dark walnut acoustic slats per tier (4 per bay across 3 bays)
    bay_slats = [
        -1.44, -1.21, -0.98, -0.75,
        -0.38, -0.13, 0.13, 0.38,
        0.75, 0.98, 1.21, 1.44,
    ]
    for sx in bay_slats:
        mb.add_box(sx - 0.044, sx + 0.044, 0.275, 1.88, 0.015, 0.070, 0)
        mb.add_box(sx - 0.044, sx + 0.044, 1.92, 3.525, 0.015, 0.070, 0)

    return mb, tiles


def build_rm_th_floor_tile() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.2m (X) x 0.04m (Y) x 3.2m (Z) — Lingnan warm terracotta clay tiles & blue-grey granite border."""
    tiles = [
        _tile_terracotta(561, base_rgb=(184, 93, 59)),
        _tile_terracotta(562, base_rgb=(166, 80, 50)),
        _tile_granite(563, ashlar=True),
        _tile_acoustic_felt(564, base_rgb=(90, 82, 74)),
    ]
    mb = MeshBuilder()

    # Aged lime-mortar backing bed (exact 3.2 x 0.030 x 3.2)
    mb.add_box(-1.60, 1.60, 0.000, 0.030, -1.60, 1.60, 3)

    # Blue-grey granite perimeter border frame (0.24m wide, y = 0.030..0.040)
    mb.add_box(-1.592, 1.592, 0.030, 0.040, -1.592, -1.352, 2)
    mb.add_box(-1.592, 1.592, 0.030, 0.040, 1.352, 1.592, 2)
    mb.add_box(-1.592, -1.352, 0.030, 0.040, -1.344, 1.344, 2)
    mb.add_box(1.352, 1.592, 0.030, 0.040, -1.344, 1.344, 2)

    # 3x3 inner Lingnan warm terracotta clay tiles (大阶砖)
    spans = [(-1.336, -0.452), (-0.436, 0.436), (0.452, 1.336)]
    for ix, (x0, x1) in enumerate(spans):
        for iz, (z0, z1) in enumerate(spans):
            mb.add_box(x0, x1, 0.030, 0.040, z0, z1, (ix + iz) % 2)

    return mb, tiles


def build_rm_th_wall_wainscot() -> tuple[MeshBuilder, list[TileTuple]]:
    """3.4m (X) x 2.8m (Y) x 0.14m (Z) — carved dark-rosewood dado + warm cream plaster + timber cornice."""
    tiles = [
        _tile_wood(571, (48, 26, 19), (98, 56, 40), rough_base=0.44, vertical=True),
        _tile_plaster(572, shade=1.0),
        _tile_carved_rosewood(573),
        _tile_wood(574, (36, 20, 15), (68, 38, 27), rough_base=0.52, vertical=False),
    ]
    mb = MeshBuilder()

    # Upper warm cream plaster backing panel & lower dark-rosewood dado core (front faces +Z)
    mb.add_box(-1.70, 1.70, 0.98, 2.66, -0.07, 0.015, 1)
    mb.add_box(-1.70, 1.70, 0.00, 0.98, -0.07, 0.025, 3)

    # Rosewood skirting baseboard & chair-rail dado cap
    mb.add_box(-1.70, 1.70, 0.00, 0.16, 0.025, 0.060, 0)
    mb.add_box(-1.70, 1.70, 0.94, 1.02, 0.025, 0.068, 0)

    # Moulded timber top cornice (2 stepped profiles reaching y = 2.80, z = +-0.07)
    mb.add_box(-1.70, 1.70, 2.62, 2.71, 0.015, 0.056, 3)
    mb.add_box(-1.70, 1.70, 2.71, 2.80, -0.07, 0.070, 0)

    # 4 vertical rosewood pilaster stiles framing 3 bays (lower dado + upper plaster frieze)
    for sx0, sx1 in ((-1.70, -1.58), (-0.61, -0.51), (0.51, 0.61), (1.58, 1.70)):
        mb.add_box(sx0, sx1, 0.16, 0.94, 0.025, 0.058, 0)
        mb.add_box(sx0, sx1, 1.02, 2.62, 0.015, 0.048, 0)

    # 3 carved dark-rosewood lower dado panels + 3 upper timber-framed plaster picture panels
    bays = [(-1.54, -0.65), (-0.47, 0.47), (0.65, 1.54)]
    for x0, x1 in bays:
        # Carved rosewood dado relief plaque
        mb.add_box(x0, x1, 0.22, 0.88, 0.025, 0.052, 2)
        # Upper bay moulded rosewood frieze & sill accent trim framing the cream plaster
        mb.add_box(x0 + 0.04, x1 - 0.04, 2.46, 2.52, 0.015, 0.042, 3)
        mb.add_box(x0 + 0.04, x1 - 0.04, 1.12, 1.18, 0.015, 0.042, 3)

    return mb, tiles


# ---------------------------------------------------------------------------
# glTF 2.0 GLB Serialization
# ---------------------------------------------------------------------------

def write_glb(
    out_path: Path,
    name: str,
    mb: MeshBuilder,
    textures: tuple[bytes, bytes, bytes],
    expected_size: tuple[float, float, float],
) -> dict:
    fmin_list, fmax_list = mb.center_ground()

    pos_arr = np.array(mb.positions, dtype='<f4')
    fmin = [float(v) for v in pos_arr.min(axis=0)]
    fmax = [float(v) for v in pos_arr.max(axis=0)]
    actual_size = (fmax[0] - fmin[0], fmax[1] - fmin[1], fmax[2] - fmin[2])
    for axis, exp, act in zip(('X', 'Y', 'Z'), expected_size, actual_size):
        if abs(exp - act) > 1e-4:
            raise ValueError(f'{name} {axis} size mismatch: expected {exp}, got {act}')

    pos_bytes = pos_arr.tobytes()
    norm_bytes = np.array(mb.normals, dtype='<f4').tobytes()
    uv_bytes = np.array(mb.uvs, dtype='<f4').tobytes()
    idx_bytes = np.array(mb.indices, dtype='<u2').tobytes()
    base_jpg, norm_jpg, mr_jpg = textures

    blobs = [pos_bytes, norm_bytes, uv_bytes, idx_bytes, base_jpg, norm_jpg, mr_jpg]
    targets = [
        ARRAY_BUFFER_TARGET,
        ARRAY_BUFFER_TARGET,
        ARRAY_BUFFER_TARGET,
        ELEMENT_ARRAY_BUFFER_TARGET,
        None,
        None,
        None,
    ]

    buffer_views = []
    bin_parts = []
    cursor = 0
    for blob, target in zip(blobs, targets):
        pad = (4 - (cursor % 4)) % 4
        if pad:
            bin_parts.append(b'\x00' * pad)
            cursor += pad
        bv = {'buffer': 0, 'byteOffset': cursor, 'byteLength': len(blob)}
        if target is not None:
            bv['target'] = target
        buffer_views.append(bv)
        bin_parts.append(blob)
        cursor += len(blob)

    end_pad = (4 - (cursor % 4)) % 4
    if end_pad:
        bin_parts.append(b'\x00' * end_pad)
        cursor += end_pad

    v_count = len(mb.positions)
    i_count = len(mb.indices)

    gltf = {
        'asset': {'version': '2.0', 'generator': 'qqmini-rm-procedural-pbr'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0, 'name': name}],
        'meshes': [{
            'name': name,
            'primitives': [{
                'attributes': {
                    'POSITION': 0,
                    'NORMAL': 1,
                    'TEXCOORD_0': 2,
                },
                'indices': 3,
                'material': 0,
            }],
        }],
        'materials': [{
            'name': f'{name}_pbr',
            'pbrMetallicRoughness': {
                'baseColorFactor': [1.0, 1.0, 1.0, 1.0],
                'baseColorTexture': {'index': 0},
                'metallicFactor': 1.0,
                'roughnessFactor': 1.0,
                'metallicRoughnessTexture': {'index': 2},
            },
            'normalTexture': {'index': 1, 'scale': 1.0},
        }],
        'samplers': [{
            'magFilter': 9729,
            'minFilter': 9987,
            'wrapS': 10497,
            'wrapT': 10497,
        }],
        'textures': [
            {'sampler': 0, 'source': 0},
            {'sampler': 0, 'source': 1},
            {'sampler': 0, 'source': 2},
        ],
        'images': [
            {'bufferView': 4, 'mimeType': 'image/jpeg', 'name': f'{name}_baseColor'},
            {'bufferView': 5, 'mimeType': 'image/jpeg', 'name': f'{name}_normal'},
            {'bufferView': 6, 'mimeType': 'image/jpeg', 'name': f'{name}_metallicRoughness'},
        ],
        'accessors': [
            {
                'bufferView': 0,
                'componentType': FLOAT_TYPE,
                'count': v_count,
                'type': 'VEC3',
                'min': fmin,
                'max': fmax,
            },
            {
                'bufferView': 1,
                'componentType': FLOAT_TYPE,
                'count': v_count,
                'type': 'VEC3',
            },
            {
                'bufferView': 2,
                'componentType': FLOAT_TYPE,
                'count': v_count,
                'type': 'VEC2',
            },
            {
                'bufferView': 3,
                'componentType': USHORT_TYPE,
                'count': i_count,
                'type': 'SCALAR',
            },
        ],
        'bufferViews': buffer_views,
        'buffers': [{'byteLength': cursor}],
    }

    json_raw = json.dumps(gltf, separators=(',', ':'), ensure_ascii=True).encode('utf-8')
    json_pad = (4 - (len(json_raw) % 4)) % 4
    json_chunk = json_raw + b' ' * json_pad
    bin_chunk = b''.join(bin_parts)

    total_len = 12 + 8 + len(json_chunk) + 8 + len(bin_chunk)
    header = struct.pack('<III', 0x46546C67, 2, total_len)
    json_hdr = struct.pack('<II', len(json_chunk), 0x4E4F534A)
    bin_hdr = struct.pack('<II', len(bin_chunk), 0x004E4942)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(header + json_hdr + json_chunk + bin_hdr + bin_chunk)

    return {
        'name': name,
        'path': str(out_path.relative_to(ROOT)).replace('\\', '/'),
        'bytes': total_len,
        'triangles': i_count // 3,
        'vertices': v_count,
        'materials': len(gltf['materials']),
        'images': len(gltf['images']),
        'bounds': {
            'min': [round(v, 6) for v in fmin],
            'max': [round(v, 6) for v in fmax],
        },
        'size': [round(v, 6) for v in actual_size],
    }


def main() -> int:
    specs: list[tuple[str, tuple[float, float, float], Callable[[], tuple[MeshBuilder, list[TileTuple]]]]] = [
        ('rm_of_floor_terrazzo', (3.2, 0.04, 3.2), build_rm_of_floor_terrazzo),
        ('rm_of_ceiling_baffle', (3.6, 0.28, 3.6), build_rm_of_ceiling_baffle),
        ('rm_of_glass_partition', (3.4, 3.2, 0.14), build_rm_of_glass_partition),
        ('rm_au_stage_riser', (3.6, 0.45, 4.6), build_rm_au_stage_riser),
        ('rm_au_carpet_aisle', (2.6, 0.025, 3.2), build_rm_au_carpet_aisle),
        ('rm_au_acoustic_panel', (3.4, 3.8, 0.14), build_rm_au_acoustic_panel),
        ('rm_th_floor_tile', (3.2, 0.04, 3.2), build_rm_th_floor_tile),
        ('rm_th_wall_wainscot', (3.4, 2.8, 0.14), build_rm_th_wall_wainscot),
    ]

    results = []
    for name, expected_size, builder in specs:
        out_path = INTERIOR_DIR / name / 'v1.glb'
        mb, tiles = builder()
        textures = compose_atlas(tiles)
        meta = write_glb(out_path, name, mb, textures, expected_size)
        results.append(meta)
        print(
            f"[build_rm_procedural] {meta['name']}: "
            f"tris={meta['triangles']}, mats={meta['materials']}, imgs={meta['images']}, "
            f"bytes={meta['bytes']}, size={meta['size']}, bounds={meta['bounds']}"
        )

    print(json.dumps(results, indent=2, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
