#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build 4 procedural 1024x1024 PBR kit GLB modules for Lingnan Qilou (Batch 2B).

Outputs plain glTF 2.0 binary `.glb` files (NO EXT_meshopt_compression, NO COLOR_0)
with embedded 1024x1024 JPEG textures (baseColorTexture, normalTexture,
metallicRoughnessTexture) and material factors = 1.0 so textures drive PBR.

Convention:
  - Front faces +X (width along Z, height along Y, depth along X)
  - min.y = 0.0, centered in X and Z ((min+max)/2 = 0), normalized max_dim = 1.0

Usage (repo root):
    python world/tools/kit/build_lq_procedural.py
"""
from __future__ import annotations

import io
import json
import math
import struct
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
KIT_DIR = ROOT / 'world' / 'assets' / 'city' / 'kit'

ARRAY_BUFFER_TARGET = 34962
ELEMENT_ARRAY_BUFFER_TARGET = 34963
FLOAT_TYPE = 5126
USHORT_TYPE = 5123

# Lingnan Qilou Sheets A-C palette
PALETTE = {
    'plaster': (223, 209, 186),     # #DFD1BA warm cream plaster
    'granite': (122, 125, 128),     # #7A7D80 blue-grey chiselled granite
    'rosewood': (74, 43, 32),       # #4A2B20 dark rosewood
    'cast_iron': (52, 56, 60),      # #34383C dark matte cast iron
    'galv_iron': (98, 104, 110),    # #62686E galvanized iron
    'cobalt': (30, 77, 140),        # #1E4D8C Manchurian cobalt blue
    'amber': (201, 138, 34),        # #C98A22 Manchurian amber gold
    'emerald': (30, 107, 71),       # #1E6B47 Manchurian emerald
    'ruby': (154, 35, 43),          # #9A232B Manchurian ruby
    'soil': (63, 50, 40),           # #3F3228 damp dark planter soil
    'foliage_dark': (53, 94, 52),   # #355E34 subtropical foliage dark
    'foliage_light': (74, 122, 66), # #4A7A42 subtropical foliage light
}

# 2x2 atlas quadrant UV bounds with 2% (~10px) inner padding to prevent mipmap bleeding
QUADS = [
    (0.02, 0.02, 0.48, 0.48),  # 0: top-left
    (0.52, 0.02, 0.98, 0.48),  # 1: top-right
    (0.02, 0.52, 0.48, 0.98),  # 2: bottom-left
    (0.52, 0.52, 0.98, 0.98),  # 3: bottom-right
]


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


def _height_to_normal(height: np.ndarray, strength: float = 2.4) -> np.ndarray:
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


def _tile_plaster(seed: int, size: int = 512, shade: float = 1.0) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    base = np.array(PALETTE['plaster'], dtype=np.float32) * shade
    n_macro = _fbm_noise(rng, size, (6, 14, 32))
    n_fine = _fbm_noise(rng, size, (64, 128))
    # Vertical rain-wash streaks
    streak_1d = rng.normal(0.0, 1.0, (1, 64)).astype(np.float32)
    streak_img = Image.fromarray(np.clip((streak_1d * 0.15 + 0.5) * 255.0, 0, 255).astype(np.uint8), mode='L')
    streaks = np.asarray(streak_img.resize((size, size), Image.Resampling.BICUBIC), dtype=np.float32) / 255.0 - 0.5
    # Subtle top/bottom aging gradient
    y_grad = np.linspace(0.0, 1.0, size, dtype=np.float32)[:, None]
    patina = -0.05 * np.exp(-((y_grad - 0.08) / 0.10) ** 2) - 0.04 * np.exp(-((y_grad - 0.94) / 0.08) ** 2)

    lum = 1.0 + n_macro * 0.14 + n_fine * 0.08 + streaks * 0.10 + patina
    rgb = np.clip(base[None, None, :] * lum[:, :, None], 0, 255).astype(np.uint8)
    height = np.clip(0.5 + n_macro * 0.25 + n_fine * 0.35, 0.0, 1.0)
    rough = np.clip(0.86 + n_macro * 0.06 + n_fine * 0.04, 0.72, 0.96)
    metal = np.zeros((size, size), dtype=np.float32)
    return rgb, height, rough, metal


def _tile_granite(seed: int, size: int = 512, ashlar: bool = True) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    base = np.array(PALETTE['granite'], dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (6, 16, 36))
    speck = rng.normal(0.0, 1.0, (size, size)).astype(np.float32)
    # Mineral flecks (light quartz & dark biotite)
    rgb = np.broadcast_to(base, (size, size, 3)).copy()
    rgb += n_macro[:, :, None] * 28.0
    rgb[speck > 1.35] += 26.0
    rgb[speck < -1.35] -= 28.0

    # Diagonal chisel marks
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    chisel = np.sin((xx * 0.65 + yy * 0.35) * 0.45 + n_macro * 6.0) * 0.04
    height = np.clip(0.55 + n_macro * 0.20 + chisel + speck * 0.04, 0.0, 1.0)
    rough = np.clip(0.80 + n_macro * 0.07 + speck * 0.03, 0.65, 0.94)

    if ashlar:
        # Ashlar mortared stone block joints
        mask = np.zeros((size, size), dtype=np.float32)
        rows = 4
        row_h = size // rows
        for r in range(rows):
            y0 = r * row_h
            mask[max(0, y0 - 2):min(size, y0 + 3), :] = 1.0
            cols = 2 if r % 2 == 0 else 3
            offset = 0 if r % 2 == 0 else size // 6
            for c in range(cols + 1):
                x0 = (c * (size // cols) + offset) % size
                mask[y0:min(size, y0 + row_h), max(0, x0 - 2):min(size, x0 + 3)] = 1.0
        rgb = rgb * (1.0 - mask[:, :, None] * 0.35) + np.array([78, 80, 82], dtype=np.float32) * (mask[:, :, None] * 0.35)
        height = np.clip(height - mask * 0.35, 0.0, 1.0)
        rough = np.clip(rough + mask * 0.12, 0.65, 0.98)

    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_rosewood(seed: int, size: int = 512) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    base = np.array(PALETTE['rosewood'], dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (4, 12))
    # Stretched vertical/longitudinal wood grain
    grain_low = rng.random((8, 128), dtype=np.float32)
    grain_img = Image.fromarray((grain_low * 255.0).astype(np.uint8), mode='L').resize((size, size), Image.Resampling.BICUBIC)
    grain = np.asarray(grain_img, dtype=np.float32) / 255.0 - 0.5
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    rings = np.sin(xx * 0.16 + n_macro * 10.0 + grain * 5.0) * 0.5 + 0.5

    dark = np.array([48, 26, 19], dtype=np.float32)
    warm = np.array([98, 56, 40], dtype=np.float32)
    mix = np.clip(rings * 0.65 + grain * 0.35 + 0.2, 0.0, 1.0)
    rgb = dark[None, None, :] * (1.0 - mix[:, :, None]) + warm[None, None, :] * mix[:, :, None]
    rgb = rgb * 0.72 + base[None, None, :] * 0.28

    height = np.clip(0.5 + rings * 0.16 + grain * 0.18, 0.0, 1.0)
    rough = np.clip(0.48 - rings * 0.06 + np.abs(grain) * 0.08, 0.36, 0.62)
    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_iron(seed: int, size: int = 512, galvanized: bool = False) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    base = np.array(PALETTE['galv_iron'] if galvanized else PALETTE['cast_iron'], dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (8, 24, 64))
    n_fine = _fbm_noise(rng, size, (96, 192))

    if galvanized:
        # Crystalline zinc spangle patches via coarse nearest/Voronoi-like cells + fine brush
        sp_grid = rng.random((24, 24), dtype=np.float32)
        sp_img = Image.fromarray((sp_grid * 255.0).astype(np.uint8), mode='L').resize((size, size), Image.Resampling.NEAREST)
        spangle = np.asarray(sp_img, dtype=np.float32) / 255.0 - 0.5
        # Soften cell edges slightly
        sp_soft = np.asarray(Image.fromarray(((spangle + 0.5) * 255).astype(np.uint8)).resize((size // 2, size // 2), Image.Resampling.BILINEAR).resize((size, size), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0 - 0.5
        rgb = base[None, None, :] * (1.0 + sp_soft[:, :, None] * 0.22 + n_macro[:, :, None] * 0.14 + n_fine[:, :, None] * 0.08)
        height = np.clip(0.5 + sp_soft * 0.08 + n_fine * 0.12, 0.0, 1.0)
        rough = np.clip(0.42 + sp_soft * 0.07 + n_macro * 0.06, 0.30, 0.56)
        metal = np.full((size, size), 0.88, dtype=np.float32)
    else:
        # Matte sand-cast iron with subtle pitting & edge wear
        pit = rng.normal(0.0, 1.0, (size, size)).astype(np.float32)
        rgb = base[None, None, :] * (1.0 + n_macro[:, :, None] * 0.16 + n_fine[:, :, None] * 0.10)
        rgb[pit < -1.8] -= 10.0
        height = np.clip(0.52 + n_macro * 0.15 + n_fine * 0.22 - (pit < -1.5) * 0.15, 0.0, 1.0)
        rough = np.clip(0.58 + n_macro * 0.08 + n_fine * 0.05, 0.45, 0.72)
        metal = np.full((size, size), 0.82, dtype=np.float32)

    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_stained_glass(seed: int, size: int = 512, mode: str = 'transom') -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    jewel_colors = [
        PALETTE['cobalt'],
        PALETTE['amber'],
        PALETTE['emerald'],
        PALETTE['ruby'],
    ]
    img = Image.new('RGB', (size, size), PALETTE['cobalt'])
    draw = ImageDraw.Draw(img)
    came_mask = Image.new('L', (size, size), 0)
    came_draw = ImageDraw.Draw(came_mask)

    if mode == 'transom':
        # Xiguan Manchurian transom mosaic: octagonal/diamond & quatrefoil jewel panes
        cols, rows = 6, 3
        cw, rh = size / cols, size / rows
        for r in range(rows):
            for c in range(cols):
                col = jewel_colors[(r * 2 + c + seed) % len(jewel_colors)]
                x0, y0 = int(c * cw), int(r * rh)
                x1, y1 = int((c + 1) * cw), int((r + 1) * rh)
                draw.rectangle([x0, y0, x1, y1], fill=col)
                # Inner diamond contrasting jewel accent
                accent = jewel_colors[(r + c * 3 + 1) % len(jewel_colors)]
                mx, my = (x0 + x1) // 2, (y0 + y1) // 2
                rx, ry = int(cw * 0.34), int(rh * 0.34)
                pts = [(mx, my - ry), (mx + rx, my), (mx, my + ry), (mx - rx, my)]
                draw.polygon(pts, fill=accent)
                came_draw.polygon(pts, outline=255, width=6)
                came_draw.rectangle([x0, y0, x1, y1], outline=255, width=7)
    else:
        # Lower Manchurian geometric stepped-diamond grid
        cols, rows = 4, 6
        cw, rh = size / cols, size / rows
        for r in range(rows):
            for c in range(cols):
                col = jewel_colors[(r + c * 2) % len(jewel_colors)]
                x0, y0 = int(c * cw), int(r * rh)
                x1, y1 = int((c + 1) * cw), int((r + 1) * rh)
                draw.rectangle([x0, y0, x1, y1], fill=col)
                # Subtle brighter center diamond
                mx, my = (x0 + x1) // 2, (y0 + y1) // 2
                rx, ry = int(cw * 0.28), int(rh * 0.28)
                bright = tuple(min(255, int(v * 1.22 + 12)) for v in jewel_colors[(r * 3 + c + 1) % len(jewel_colors)])
                pts = [(mx, my - ry), (mx + rx, my), (mx, my + ry), (mx - rx, my)]
                draw.polygon(pts, fill=bright)
                came_draw.polygon(pts, outline=255, width=5)
                came_draw.rectangle([x0, y0, x1, y1], outline=255, width=6)

    rgb = np.asarray(img, dtype=np.float32)
    came = np.asarray(came_mask, dtype=np.float32) / 255.0
    # Antique seeded/hammered glass ripples
    ripple = _fbm_noise(rng, size, (10, 22, 48))
    rgb *= (1.0 + ripple[:, :, None] * 0.16)
    came_col = np.array([38, 24, 18], dtype=np.float32)
    rgb = rgb * (1.0 - came[:, :, None]) + came_col[None, None, :] * came[:, :, None]

    height = np.clip(0.45 + ripple * 0.25 + came * 0.42, 0.0, 1.0)
    rough = np.clip(0.12 + np.abs(ripple) * 0.04 + came * 0.65, 0.08, 0.85)
    metal = np.clip(0.05 * (1.0 - came) + 0.20 * came, 0.0, 0.30)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_soil(seed: int, size: int = 512) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    base = np.array(PALETTE['soil'], dtype=np.float32)
    n_macro = _fbm_noise(rng, size, (8, 20, 48))
    n_fine = _fbm_noise(rng, size, (64, 160))
    clump = rng.normal(0.0, 1.0, (size, size)).astype(np.float32)
    rgb = base[None, None, :] * (1.0 + n_macro[:, :, None] * 0.30 + n_fine[:, :, None] * 0.20)
    # Lighter bark / pebble crumbs
    peb = clump > 1.7
    rgb[peb] = np.array([104, 88, 74], dtype=np.float32)
    rgb[clump < -1.5] *= 0.72

    height = np.clip(0.5 + n_macro * 0.30 + n_fine * 0.35 + peb * 0.20, 0.0, 1.0)
    rough = np.clip(0.93 + n_macro * 0.05, 0.82, 0.99)
    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def _tile_foliage(seed: int, size: int = 512, bright: bool = False) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    c_dark = np.array(PALETTE['foliage_dark'], dtype=np.float32)
    c_light = np.array(PALETTE['foliage_light'], dtype=np.float32)
    if bright:
        c_dark = c_dark * 1.08 + 6
        c_light = c_light * 1.14 + 10
    n_macro = _fbm_noise(rng, size, (6, 16, 40))

    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    u = xx / size
    v = yy / size
    # Leaf gradient along V + central midrib + pinnate veins
    t = np.clip(1.0 - v * 0.75 + n_macro * 0.25, 0.0, 1.0)
    rgb = c_dark[None, None, :] * (1.0 - t[:, :, None]) + c_light[None, None, :] * t[:, :, None]

    # Central midrib along u = 0.5
    midrib = np.exp(-((u - 0.5) / 0.025) ** 2)
    # Lateral veins angling outward from midrib
    vein_phase = (v * 14.0 - np.abs(u - 0.5) * 16.0)
    veins = np.exp(-((vein_phase - np.round(vein_phase)) / 0.14) ** 2) * (1.0 - midrib * 0.5)
    vein_col = np.array([96, 146, 82], dtype=np.float32)
    rgb = rgb * (1.0 - midrib[:, :, None] * 0.40) + vein_col[None, None, :] * (midrib[:, :, None] * 0.40)
    rgb = rgb * (1.0 - veins[:, :, None] * 0.22) + vein_col[None, None, :] * (veins[:, :, None] * 0.22)

    height = np.clip(0.5 + midrib * 0.28 + veins * 0.14 + n_macro * 0.12, 0.0, 1.0)
    rough = np.clip(0.65 - midrib * 0.08 + n_macro * 0.08, 0.50, 0.80)
    metal = np.zeros((size, size), dtype=np.float32)
    return np.clip(rgb, 0, 255).astype(np.uint8), height, rough, metal


def compose_atlas(tiles: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]) -> tuple[bytes, bytes, bytes]:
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
# Geometry Builder Helpers (flat-shaded or smooth indexed triangles + UVs)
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

    def add_tri(
        self,
        p0: tuple[float, float, float],
        p1: tuple[float, float, float],
        p2: tuple[float, float, float],
        quad_idx: int,
        uvs: tuple[tuple[float, float], tuple[float, float], tuple[float, float]] | None = None,
    ) -> None:
        v0 = np.array(p0, dtype=np.float64)
        v1 = np.array(p1, dtype=np.float64)
        v2 = np.array(p2, dtype=np.float64)
        n = np.cross(v1 - v0, v2 - v0)
        length = np.linalg.norm(n)
        if length < 1e-10:
            return
        n = n / length
        u0, v0_uv, u1, v1_uv = QUADS[quad_idx]
        if uvs is None:
            uvs = ((0.0, 1.0), (1.0, 1.0), (0.5, 0.0))
        base = len(self.positions)
        for p, (lu, lv) in zip((v0, v1, v2), uvs):
            self.positions.append([float(p[0]), float(p[1]), float(p[2])])
            self.normals.append([float(n[0]), float(n[1]), float(n[2])])
            self.uvs.append([u0 + (u1 - u0) * lu, v0_uv + (v1_uv - v0_uv) * lv])
        self.indices.extend([base, base + 1, base + 2])

    def add_box(
        self,
        x0: float, x1: float,
        y0: float, y1: float,
        z0: float, z1: float,
        quad_idx: int,
    ) -> None:
        """Axis-aligned box with outward normals (CCW) and aspect-aware UVs."""
        dx, dy, dz = abs(x1 - x0), abs(y1 - y0), abs(z1 - z0)
        m = max(dx, dy, dz, 1e-6)
        # +X face
        self.add_quad((x1, y0, z1), (x1, y0, z0), (x1, y1, z0), (x1, y1, z1), quad_idx, (dz / m, dy / m))
        # -X face
        self.add_quad((x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0), quad_idx, (dz / m, dy / m))
        # +Z face
        self.add_quad((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1), quad_idx, (dx / m, dy / m))
        # -Z face
        self.add_quad((x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0), quad_idx, (dx / m, dy / m))
        # +Y face
        self.add_quad((x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0), quad_idx, (dx / m, dz / m))
        # -Y face
        self.add_quad((x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1), quad_idx, (dx / m, dz / m))

    def add_tapered_prism(
        self,
        y0: float, y1: float,
        x0_bot: float, x1_bot: float, z0_bot: float, z1_bot: float,
        x0_top: float, x1_top: float, z0_top: float, z1_top: float,
        quad_idx: int,
    ) -> None:
        """Tapered 4-sided frustum/corbel block along Y."""
        b00 = (x0_bot, y0, z0_bot)
        b10 = (x1_bot, y0, z0_bot)
        b11 = (x1_bot, y0, z1_bot)
        b01 = (x0_bot, y0, z1_bot)
        t00 = (x0_top, y1, z0_top)
        t10 = (x1_top, y1, z0_top)
        t11 = (x1_top, y1, z1_top)
        t01 = (x0_top, y1, z1_top)
        self.add_quad(b11, b10, t10, t11, quad_idx)  # +X
        self.add_quad(b00, b01, t01, t00, quad_idx)  # -X
        self.add_quad(b01, b11, t11, t01, quad_idx)  # +Z
        self.add_quad(b10, b00, t00, t10, quad_idx)  # -Z
        self.add_quad(t01, t11, t10, t00, quad_idx)  # +Y
        self.add_quad(b00, b10, b11, b01, quad_idx)  # -Y

    def add_lathe_baluster(
        self,
        cx: float,
        cz: float,
        profile: list[tuple[float, float]],
        sides: int,
        quad_idx: int,
    ) -> None:
        """Turned stone baluster from (y, radius) profile rings."""
        rings: list[list[tuple[float, float, float]]] = []
        for y, r in profile:
            ring = []
            for s in range(sides):
                ang = (2.0 * math.pi * s) / sides + (math.pi / sides)
                ring.append((cx + math.cos(ang) * r, y, cz + math.sin(ang) * r))
            rings.append(ring)

        for i in range(len(rings) - 1):
            r_lo = rings[i]
            r_hi = rings[i + 1]
            v_lo = i / max(1, len(rings) - 1)
            v_hi = (i + 1) / max(1, len(rings) - 1)
            for s in range(sides):
                sn = (s + 1) % sides
                u_a = s / sides
                u_b = (s + 1) / sides
                p0, p1, p2, p3 = r_lo[s], r_lo[sn], r_hi[sn], r_hi[s]
                # Outward normal check: ring goes +angle around +Y (cos, sin) ->
                # p0->p1 is +theta, p1->p2 is +Y; cross(+theta, +Y) points INWARD!
                # So CCW outward is (p1, p0, p3, p2).
                self.add_quad(p1, p0, p3, p2, quad_idx, (abs(u_b - u_a) * 2.0, abs(v_hi - v_lo)))

    def add_diagonal_bar(
        self,
        a: tuple[float, float, float],
        b: tuple[float, float, float],
        half_x: float,
        half_y: float,
        quad_idx: int,
    ) -> None:
        """3D rectangular bar connecting point a to point b (with thickness in X and perpendicular in YZ)."""
        ax, ay, az = a
        bx, by, bz = b
        dy = by - ay
        dz = bz - az
        seg_len = math.hypot(dy, dz)
        if seg_len < 1e-8:
            return
        # Perpendicular in YZ plane
        py = -dz / seg_len * half_y
        pz = dy / seg_len * half_y

        a00 = (ax - half_x, ay - py, az - pz)
        a10 = (ax + half_x, ay - py, az - pz)
        a11 = (ax + half_x, ay + py, az + pz)
        a01 = (ax - half_x, ay + py, az + pz)

        b00 = (bx - half_x, by - py, bz - pz)
        b10 = (bx + half_x, by - py, bz - pz)
        b11 = (bx + half_x, by + py, bz + pz)
        b01 = (bx - half_x, by + py, bz + pz)

        # 4 long faces (8 tris per bar; ends sit inside pickets)
        self.add_quad(a10, b10, b11, a11, quad_idx, (0.9, 0.25))  # +X side
        self.add_quad(b00, a00, a01, b01, quad_idx, (0.9, 0.25))  # -X side
        self.add_quad(a01, a11, b11, b01, quad_idx, (0.9, 0.25))  # +perp
        self.add_quad(b00, b10, a10, a00, quad_idx, (0.9, 0.25))  # -perp

    def normalize(self) -> tuple[list[float], list[float]]:
        """Normalize geometry: min.y = 0, centered X & Z, max_dim = 1.0."""
        pos = np.array(self.positions, dtype=np.float64)
        pmin = pos.min(axis=0)
        pmax = pos.max(axis=0)
        cx = 0.5 * (pmin[0] + pmax[0])
        cz = 0.5 * (pmin[2] + pmax[2])
        min_y = pmin[1]
        pos[:, 0] -= cx
        pos[:, 1] -= min_y
        pos[:, 2] -= cz

        span = pos.max(axis=0) - pos.min(axis=0)
        max_dim = float(span.max())
        scale = 1.0 / max_dim
        pos *= scale

        # Re-center X/Z precisely after scaling
        pmin2 = pos.min(axis=0)
        pmax2 = pos.max(axis=0)
        pos[:, 0] -= 0.5 * (pmin2[0] + pmax2[0])
        pos[:, 1] -= pmin2[1]
        pos[:, 2] -= 0.5 * (pmin2[2] + pmax2[2])

        self.positions = pos.tolist()
        fmin = pos.min(axis=0).tolist()
        fmax = pos.max(axis=0).tolist()
        return fmin, fmax


# ---------------------------------------------------------------------------
# Module Builders
# ---------------------------------------------------------------------------

def build_lq_balcony_upper() -> tuple[MeshBuilder, list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]:
    """2nd-floor cantilevered Lingnan balcony (~450-510 tris, max_dim=1.0: dz=1.0, dy=0.36, dx=0.34)."""
    # Atlas tiles: 0=plaster, 1=granite, 2=cast_iron, 3=plaster_soffit
    tiles = [
        _tile_plaster(101, shade=1.0),
        _tile_granite(102, ashlar=True),
        _tile_iron(103, galvanized=False),
        _tile_plaster(104, shade=0.90),
    ]
    mb = MeshBuilder()

    # Main cantilevered balcony floor slab (plaster)
    mb.add_box(-0.17, 0.16, 0.06, 0.105, -0.49, 0.49, 0)
    # Moulded upper cornice fillet (overhanging front & sides)
    mb.add_box(-0.17, 0.17, 0.045, 0.06, -0.50, 0.50, 0)
    # Lower tapered ogee soffit cornice
    mb.add_tapered_prism(0.025, 0.045, -0.17, 0.12, -0.45, 0.45, -0.17, 0.16, -0.49, 0.49, 3)

    # 2 stepped/tapered corbel brackets underneath (grounded at y=0.0 at back wall)
    for cz in (-0.36, 0.36):
        mb.add_tapered_prism(0.00, 0.025, -0.17, -0.02, cz - 0.032, cz + 0.032, -0.17, 0.07, cz - 0.036, cz + 0.036, 3)
        mb.add_box(-0.17, -0.06, 0.00, 0.025, cz - 0.035, cz + 0.035, 0)

    # Top granite coping curb along front and side edges
    mb.add_box(0.09, 0.16, 0.105, 0.125, -0.495, 0.495, 1)
    mb.add_box(-0.17, 0.09, 0.105, 0.125, -0.495, -0.425, 1)
    mb.add_box(-0.17, 0.09, 0.105, 0.125, 0.425, 0.495, 1)

    # Front corner stone piers (plinth + shaft + cap) & back pilasters
    for sz in (-0.455, 0.455):
        mb.add_box(0.09, 0.155, 0.125, 0.155, sz - 0.035, sz + 0.035, 1)
        mb.add_box(0.095, 0.15, 0.155, 0.305, sz - 0.03, sz + 0.03, 0)
        mb.add_box(0.088, 0.157, 0.305, 0.325, sz - 0.036, sz + 0.036, 1)
        # Back wall return pilasters
        mb.add_box(-0.17, -0.11, 0.125, 0.325, sz - 0.03, sz + 0.03, 0)

    # Turned stone balusters: 5 along front + 2 on side returns = 7 balusters (36 tris each = 252 tris)
    profile = [
        (0.125, 0.024),
        (0.165, 0.014),
        (0.235, 0.028),
        (0.325, 0.021),
    ]
    for fz in (-0.29, -0.145, 0.0, 0.145, 0.29):
        mb.add_lathe_baluster(0.122, fz, profile, sides=6, quad_idx=1)
    for sz in (-0.455, 0.455):
        mb.add_lathe_baluster(-0.01, sz, profile, sides=6, quad_idx=1)

    # Dark matte cast-iron top handrail + side return rails + subtle crest posts
    mb.add_box(0.092, 0.153, 0.325, 0.360, -0.492, 0.492, 2)
    mb.add_box(-0.17, 0.092, 0.325, 0.358, -0.482, -0.428, 2)
    mb.add_box(-0.17, 0.092, 0.325, 0.358, 0.428, 0.482, 2)
    mb.add_box(0.11, 0.14, 0.125, 0.325, -0.012, 0.012, 2)

    return mb, tiles


def build_lq_window_manchu() -> tuple[MeshBuilder, list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]:
    """Xiguan Manchurian stained-glass window (~320-360 tris, max_dim=1.0: dy=1.0, dz=0.72, dx=0.14)."""
    # Atlas tiles: 0=rosewood, 1=granite, 2=transom_stained_glass, 3=lower_stained_glass
    tiles = [
        _tile_rosewood(201),
        _tile_granite(202, ashlar=False),
        _tile_stained_glass(203, mode='transom'),
        _tile_stained_glass(204, mode='lower'),
    ]
    mb = MeshBuilder()

    # Granite window sill with projecting drip edge (+X)
    mb.add_box(-0.07, 0.07, 0.022, 0.068, -0.36, 0.36, 1)
    mb.add_box(0.025, 0.07, 0.00, 0.022, -0.36, 0.36, 1)

    # Dark rosewood outer frame jambs & lintel header
    mb.add_box(-0.055, 0.042, 0.068, 0.945, -0.34, -0.27, 0)
    mb.add_box(-0.055, 0.042, 0.068, 0.945, 0.27, 0.34, 0)
    mb.add_box(-0.058, 0.056, 0.945, 1.00, -0.355, 0.355, 0)
    # Raised relief cornice trim along header & side jambs
    mb.add_box(0.042, 0.068, 0.962, 0.992, -0.345, 0.345, 0)
    mb.add_box(0.042, 0.054, 0.085, 0.935, -0.322, -0.288, 0)
    mb.add_box(0.042, 0.054, 0.085, 0.935, 0.288, 0.322, 0)

    # Transom rail & bottom sill rail
    mb.add_box(-0.04, 0.036, 0.71, 0.75, -0.27, 0.27, 0)
    mb.add_box(-0.04, 0.036, 0.068, 0.108, -0.27, 0.27, 0)

    # Jewel-toned stained glass panes (recessed slightly inside frame)
    # Upper transom glass (3 bays)
    mb.add_box(-0.022, 0.004, 0.75, 0.945, -0.27, -0.095, 2)
    mb.add_box(-0.022, 0.004, 0.75, 0.945, -0.085, 0.085, 2)
    mb.add_box(-0.022, 0.004, 0.75, 0.945, 0.095, 0.27, 2)
    # Main lower stained glass (3 bays)
    mb.add_box(-0.022, 0.004, 0.108, 0.71, -0.27, -0.095, 3)
    mb.add_box(-0.022, 0.004, 0.108, 0.71, -0.085, 0.085, 3)
    mb.add_box(-0.022, 0.004, 0.108, 0.71, 0.095, 0.27, 3)

    # Rosewood vertical mullions
    mb.add_box(-0.028, 0.026, 0.108, 0.945, -0.098, -0.082, 0)
    mb.add_box(-0.028, 0.026, 0.108, 0.945, 0.082, 0.098, 0)

    # Horizontal lattice muntin bars across lower window (like Sheet B)
    for hy in (0.22, 0.34, 0.46, 0.58):
        mb.add_box(-0.015, 0.024, hy - 0.01, hy + 0.01, -0.27, 0.27, 0)

    # Upper transom diamond lattice ribs
    for cz in (-0.182, 0.0, 0.182):
        mb.add_diagonal_bar((0.012, 0.755, cz - 0.08), (0.012, 0.94, cz + 0.08), 0.010, 0.009, 0)
        mb.add_diagonal_bar((0.012, 0.94, cz - 0.08), (0.012, 0.755, cz + 0.08), 0.010, 0.009, 0)

    return mb, tiles


def build_lq_shutter_fold() -> tuple[MeshBuilder, list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]:
    """Half-open Guangdong accordion folding security gate (~440 tris, max_dim=1.0: dz=1.0, dy=0.82, dx=0.16)."""
    # Atlas tiles: 0=galvanized_iron, 1=cast_iron, 2=granite, 3=plaster
    tiles = [
        _tile_iron(301, galvanized=True),
        _tile_iron(302, galvanized=False),
        _tile_granite(303, ashlar=False),
        _tile_plaster(304, shade=0.96),
    ]
    mb = MeshBuilder()

    # Granite threshold step
    mb.add_box(-0.08, 0.08, 0.00, 0.042, -0.50, 0.50, 2)

    # Left & right dark iron jamb posts + subtle plaster lintel trim
    mb.add_box(-0.06, 0.055, 0.042, 0.79, -0.495, -0.455, 1)
    mb.add_box(-0.06, 0.055, 0.042, 0.79, 0.455, 0.495, 1)
    # Top steel guide track + hood valence
    mb.add_box(-0.065, 0.070, 0.765, 0.82, -0.50, 0.50, 1)
    mb.add_box(-0.075, 0.078, 0.795, 0.82, -0.50, 0.50, 3)
    # Bottom floor guide track
    mb.add_box(-0.032, 0.032, 0.042, 0.058, -0.46, 0.46, 1)

    # Retracted accordion leaves on left (-0.445..-0.205) and right (+0.205..+0.445)
    # Leaving center z in [-0.20, +0.20] clearly open!
    left_z = [-0.445, -0.365, -0.285, -0.205]
    right_z = [0.445, 0.365, 0.285, 0.205]
    # Accordion X-zig-zag offsets
    x_pattern = [-0.028, 0.028, -0.028, 0.028]

    for z_list in (left_z, right_z):
        for idx, (pz, px) in enumerate(zip(z_list, x_pattern)):
            # Vertical galvanized iron picket
            w = 0.015 if idx == 3 else 0.011
            mb.add_box(px - w, px + w, 0.058, 0.765, pz - w, pz + w, 0)
        # Leading lock-stile latch box
        lz = z_list[-1]
        lx = x_pattern[-1]
        mb.add_box(lx - 0.020, lx + 0.024, 0.34, 0.46, lz - 0.018, lz + 0.018, 1)

        # Zig-zag diamond-lattice scissor bars across the 3 bays (2 tiers of X-scissors per bay)
        for b in range(len(z_list) - 1):
            za, xa = z_list[b], x_pattern[b]
            zb, xb = z_list[b + 1], x_pattern[b + 1]
            for y_lo, y_hi in ((0.14, 0.40), (0.43, 0.69)):
                mb.add_diagonal_bar((xa, y_lo, za), (xb, y_hi, zb), 0.007, 0.007, 0)
                mb.add_diagonal_bar((xa, y_hi, za), (xb, y_lo, zb), 0.007, 0.007, 0)

    return mb, tiles


def build_lq_curb_planter() -> tuple[MeshBuilder, list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]:
    """Chiselled granite raised street curb planter (~390 tris, max_dim=1.0: dz=1.0, dy=0.62, dx=0.58)."""
    # Atlas tiles: 0=granite_ashlar, 1=soil, 2=foliage_dark, 3=foliage_light
    tiles = [
        _tile_granite(401, ashlar=True),
        _tile_soil(402),
        _tile_foliage(403, bright=False),
        _tile_foliage(404, bright=True),
    ]
    mb = MeshBuilder()

    # Stepped granite base plinth (min.y = 0.0)
    mb.add_box(-0.29, 0.29, 0.00, 0.048, -0.50, 0.50, 0)
    mb.add_box(-0.272, 0.272, 0.048, 0.075, -0.482, 0.482, 0)

    # Mortared ashlar side panels + 4 corner granite pilasters
    mb.add_box(-0.255, 0.255, 0.075, 0.285, -0.465, 0.465, 0)
    for cx in (-0.232, 0.232):
        for cz in (-0.442, 0.442):
            mb.add_box(cx - 0.032, cx + 0.032, 0.075, 0.285, cz - 0.032, cz + 0.032, 0)

    # Chamfered coping lip (4 rim beams framing recessed soil bed)
    mb.add_box(0.185, 0.285, 0.285, 0.335, -0.495, 0.495, 0)
    mb.add_box(-0.285, -0.185, 0.285, 0.335, -0.495, 0.495, 0)
    mb.add_box(-0.185, 0.185, 0.285, 0.335, -0.495, -0.395, 0)
    mb.add_box(-0.185, 0.185, 0.285, 0.335, 0.395, 0.495, 0)

    # Slightly mounded damp soil bed (3x5 grid = 16 quads = 32 tris)
    nx, nz = 3, 5
    xs = np.linspace(-0.188, 0.188, nx)
    zs = np.linspace(-0.398, 0.398, nz)
    soil_pts = {}
    for ix, xv in enumerate(xs):
        for iz, zv in enumerate(zs):
            r2 = (xv / 0.19) ** 2 + (zv / 0.40) ** 2
            yv = 0.275 + 0.038 * max(0.0, 1.0 - r2)
            soil_pts[(ix, iz)] = (float(xv), float(yv), float(zv))
    for ix in range(nx - 1):
        for iz in range(nz - 1):
            p00 = soil_pts[(ix, iz)]
            p10 = soil_pts[(ix + 1, iz)]
            p11 = soil_pts[(ix + 1, iz + 1)]
            p01 = soil_pts[(ix, iz + 1)]
            # CCW looking from +Y
            mb.add_quad(p01, p11, p10, p00, 1)

    # Clustered low-poly subtropical fern / shrub fronds (3 clumps)
    def add_frond(ox: float, oy: float, oz: float, yaw: float, pitch: float, length: float, width: float, quad_idx: int) -> None:
        cy, sy = math.cos(yaw), math.sin(yaw)
        cp, sp = math.cos(pitch), math.sin(pitch)

        def pt(s: float, lat: float, arch_drop: float) -> tuple[float, float, float]:
            lx = s * length
            ly = s * length * sp - arch_drop * (s ** 1.8) + abs(lat) * 0.12 * width
            lz = lat * width
            # Rotate by yaw around Y
            rx = lx * cy - lz * sy
            rz = lx * sy + lz * cy
            return (ox + rx, oy + ly, oz + rz)

        # V-folded 2-segment arched blade (upper + lower tris = 12 tris, zero backface issues)
        b_l = pt(0.0, -0.38, 0.0)
        b_c = pt(0.0, 0.0, 0.0)
        b_r = pt(0.0, 0.38, 0.0)
        m_l = pt(0.55, -1.0, 0.05 * length)
        m_c = pt(0.55, 0.0, 0.025 * length)
        m_r = pt(0.55, 1.0, 0.05 * length)
        tip = pt(1.0, 0.0, 0.18 * length)

        # Upper faces (+Y normal)
        mb.add_quad(b_l, b_c, m_c, m_l, quad_idx, (0.5, 0.55))
        mb.add_quad(b_c, b_r, m_r, m_c, quad_idx, (0.5, 0.55))
        mb.add_tri(m_l, m_c, tip, quad_idx, ((0.15, 0.75), (0.5, 0.75), (0.5, 0.05)))
        mb.add_tri(m_c, m_r, tip, quad_idx, ((0.5, 0.75), (0.85, 0.75), (0.5, 0.05)))
        # Underside faces (-Y normal) so visible from street/low angles
        mb.add_quad(m_l, m_c, b_c, b_l, 2, (0.5, 0.55))
        mb.add_quad(m_c, m_r, b_r, b_c, 2, (0.5, 0.55))
        mb.add_tri(tip, m_c, m_l, 2, ((0.5, 0.05), (0.5, 0.75), (0.15, 0.75)))
        mb.add_tri(tip, m_r, m_c, 2, ((0.5, 0.05), (0.85, 0.75), (0.5, 0.75)))

    clumps = [
        # (ox, oy, oz, n_fronds, base_len, base_pitch, yaw_offset)
        (0.0, 0.305, 0.0, 7, 0.26, 1.15, 0.2),
        (0.01, 0.295, -0.24, 5, 0.22, 0.92, 0.6),
        (-0.01, 0.295, 0.24, 5, 0.22, 0.94, 0.9),
    ]
    for ci, (ox, oy, oz, nf, blen, bpitch, yoff) in enumerate(clumps):
        for fi in range(nf):
            yaw = yoff + (2.0 * math.pi * fi) / nf
            pitch = bpitch + (0.20 if fi % 2 == 0 else -0.08)
            length = blen * (0.92 + 0.16 * ((fi + ci) % 3) / 2.0)
            width = 0.054 if ci == 0 else 0.048
            q = 3 if (fi + ci) % 2 == 0 else 2
            add_frond(ox, oy, oz, yaw, pitch, length, width, q)

    # Tall central upright sprig reaching dy ~ 0.62 (while staying strictly within x in [-0.29, +0.29])
    add_frond(0.0, 0.31, 0.0, 0.35, 1.45, 0.35, 0.045, 3)

    return mb, tiles


# ---------------------------------------------------------------------------
# glTF 2.0 GLB Serialization
# ---------------------------------------------------------------------------

def write_glb(
    out_path: Path,
    name: str,
    mb: MeshBuilder,
    textures: tuple[bytes, bytes, bytes],
) -> dict:
    mb.normalize()

    pos_arr = np.array(mb.positions, dtype='<f4')
    fmin = [float(v) for v in pos_arr.min(axis=0)]
    fmax = [float(v) for v in pos_arr.max(axis=0)]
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
        'asset': {'version': '2.0', 'generator': 'qqmini-lq-procedural-pbr'},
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
    }


def main() -> int:
    specs: list[tuple[str, Path, Callable[[], tuple[MeshBuilder, list]]]] = [
        ('lq_balcony_upper', KIT_DIR / 'facade' / 'lq_balcony_upper' / 'v1.glb', build_lq_balcony_upper),
        ('lq_window_manchu', KIT_DIR / 'facade' / 'lq_window_manchu' / 'v1.glb', build_lq_window_manchu),
        ('lq_shutter_fold', KIT_DIR / 'ground' / 'lq_shutter_fold' / 'v1.glb', build_lq_shutter_fold),
        ('lq_curb_planter', KIT_DIR / 'street' / 'lq_curb_planter' / 'v1.glb', build_lq_curb_planter),
    ]

    results = []
    for name, out_path, builder in specs:
        mb, tiles = builder()
        textures = compose_atlas(tiles)
        meta = write_glb(out_path, name, mb, textures)
        results.append(meta)
        print(
            f"[build_lq_procedural] {meta['name']}: "
            f"tris={meta['triangles']}, mats={meta['materials']}, imgs={meta['images']}, "
            f"bytes={meta['bytes']}, bounds={meta['bounds']}"
        )

    print(json.dumps(results, indent=2, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
