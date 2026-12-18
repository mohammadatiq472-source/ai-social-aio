#!/usr/bin/env python3
"""Slice Batch 2A Lingnan Qilou reference sheets A/B/C into 10 clean 768x768 #FFFFFF PNG crops."""

from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
REFS_DIR = ROOT / "world" / "tools" / "kit" / "refs" / "lq"
CROPS_DIR = REFS_DIR / "crops"
PREVIEW_PATH = ROOT / "tmp" / "lq-crops-preview.png"

CANVAS_SIZE = 768
MARGIN_RATIO = 0.09
WHITE_THRESH = 246


def find_subject_bbox(cell: Image.Image) -> tuple[int, int, int, int]:
    """Find bounding box of non-white subject pixels inside a cell."""
    rgb = cell.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
    # Ignore a thin 4px strip on interior split seams to avoid tiny neighbor anti-aliasing specks
    min_x, min_y = w, h
    max_x, max_y = -1, -1
    for y in range(2, h - 2):
        for x in range(2, w - 2):
            r, g, b = px[x, y]
            if r < WHITE_THRESH or g < WHITE_THRESH or b < WHITE_THRESH:
                if x < min_x:
                    min_x = x
                if y < min_y:
                    min_y = y
                if x > max_x:
                    max_x = x
                if y > max_y:
                    max_y = y
    if max_x < min_x or max_y < min_y:
        return (0, 0, w, h)
    pad = 6
    return (
        max(0, min_x - pad),
        max(0, min_y - pad),
        min(w, max_x + 1 + pad),
        min(h, max_y + 1 + pad),
    )


def center_on_square_white(subject: Image.Image, size: int = CANVAS_SIZE) -> Image.Image:
    sw, sh = subject.size
    avail = int(round(size * (1.0 - 2.0 * MARGIN_RATIO)))
    scale = min(avail / max(1, sw), avail / max(1, sh))
    nw = max(1, int(round(sw * scale)))
    nh = max(1, int(round(sh * scale)))
    resized = subject.convert("RGB").resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (size, size), (255, 255, 255))
    ox = (size - nw) // 2
    oy = (size - nh) // 2
    canvas.paste(resized, (ox, oy))
    return canvas


def main() -> None:
    CROPS_DIR.mkdir(parents=True, exist_ok=True)
    PREVIEW_PATH.parent.mkdir(parents=True, exist_ok=True)

    sheet_a = Image.open(REFS_DIR / "lq-ref-sheet-a.png").convert("RGB")
    wa, ha = sheet_a.size
    mx, my = wa // 2, ha // 2

    sheet_b = Image.open(REFS_DIR / "lq-ref-sheet-b.png").convert("RGB")
    wb, hb = sheet_b.size
    b1, b2 = wb // 3, (2 * wb) // 3

    sheet_c = Image.open(REFS_DIR / "lq-ref-sheet-c.png").convert("RGB")
    wc, hc = sheet_c.size
    c1, c2 = wc // 3, (2 * wc) // 3

    specs: list[tuple[str, Image.Image]] = [
        ("lq_bay_mid", sheet_a.crop((0, 0, mx, my))),
        ("lq_bay_corner", sheet_a.crop((mx, 0, wa, my))),
        ("lq_pier_end", sheet_a.crop((0, my, mx, ha))),
        ("lq_arch_fascia", sheet_a.crop((mx, my, wa, ha))),
        ("lq_door_wood", sheet_b.crop((0, 0, b1, hb))),
        ("lq_awning_cloth", sheet_b.crop((b1, 0, b2, hb))),
        ("lq_sign_plaque", sheet_b.crop((b2, 0, wb, hb))),
        ("lq_lamp_retro", sheet_c.crop((0, 0, c1, hc))),
        ("lq_ac_utility", sheet_c.crop((c1, 0, c2, hc))),
        ("lq_lantern_hang", sheet_c.crop((c2, 0, wc, hc))),
    ]

    thumbs: list[tuple[str, Image.Image]] = []
    for name, cell in specs:
        bbox = find_subject_bbox(cell)
        subject = cell.crop(bbox)
        out = center_on_square_white(subject)
        out_path = CROPS_DIR / f"{name}.png"
        out.save(out_path, format="PNG")
        thumbs.append((name, out))
        print(f"{name}: cell={cell.size} bbox={bbox} subject={subject.size} -> {out_path.name} {out.size}")

    # 2x5 preview contact sheet
    tile = 320
    pad = 16
    sheet = Image.new("RGB", (5 * tile + 6 * pad, 2 * (tile + 28) + 3 * pad), (242, 240, 236))
    draw = ImageDraw.Draw(sheet)
    for idx, (name, im) in enumerate(thumbs):
        row = idx // 5
        col = idx % 5
        x0 = pad + col * (tile + pad)
        y0 = pad + row * (tile + 28 + pad)
        sheet.paste(im.resize((tile, tile), Image.Resampling.LANCZOS), (x0, y0))
        draw.rectangle([x0, y0, x0 + tile - 1, y0 + tile - 1], outline=(180, 175, 168), width=1)
        draw.text((x0 + 6, y0 + tile + 6), name, fill=(30, 30, 30))
    sheet.save(PREVIEW_PATH, format="PNG")
    print(f"Saved preview contact sheet -> {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
