#!/usr/bin/env python3
"""Slice Batch 3 interior reference sheets D/E/F into 14 clean 768x768 #FFFFFF PNG crops."""

from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
REFS_DIR = ROOT / "world" / "tools" / "kit" / "refs" / "rm"
CROPS_DIR = REFS_DIR / "crops"
PREVIEW_PATH = ROOT / "tmp" / "rm-crops-preview.png"

CANVAS_SIZE = 768
MARGIN_RATIO = 0.085
WHITE_THRESH = 246


def find_subject_bbox(cell: Image.Image) -> tuple[int, int, int, int]:
    rgb = cell.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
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
    canvas.paste(resized, ((size - nw) // 2, (size - nh) // 2))
    return canvas


def main() -> None:
    CROPS_DIR.mkdir(parents=True, exist_ok=True)
    PREVIEW_PATH.parent.mkdir(parents=True, exist_ok=True)

    sd = Image.open(REFS_DIR / "rm-ref-sheet-d.png").convert("RGB")
    wd, hd = sd.size
    dmx, dmy = wd // 2, hd // 2

    se = Image.open(REFS_DIR / "rm-ref-sheet-e.png").convert("RGB")
    we, he = se.size
    emx, emy = we // 2, he // 2

    sf = Image.open(REFS_DIR / "rm-ref-sheet-f.png").convert("RGB")
    wf, hf = sf.size
    fc1, fc2, fmy = wf // 3, (2 * wf) // 3, hf // 2

    specs: list[tuple[str, Image.Image]] = [
        ("rm_of_reception", sd.crop((0, 0, dmx, dmy))),
        ("rm_of_sofa_lounge", sd.crop((dmx, 0, wd, dmy))),
        ("rm_of_workstation", sd.crop((0, dmy, dmx, hd))),
        ("rm_of_potted_ficus", sd.crop((dmx, dmy, wd, hd))),
        ("rm_au_podium", se.crop((0, 0, emx, emy))),
        ("rm_au_presidium_table", se.crop((emx, 0, we, emy))),
        ("rm_au_seat_row", se.crop((0, emy, emx, he))),
        ("rm_au_chandelier", se.crop((emx, emy, we, he))),
        ("rm_th_round_table", sf.crop((0, 0, fc1, fmy))),
        ("rm_th_chair_rosewood", sf.crop((fc1, 0, fc2, fmy))),
        ("rm_th_dimsum_cart", sf.crop((fc2, 0, wf, fmy))),
        ("rm_th_screen_carved", sf.crop((0, fmy, fc1, hf))),
        ("rm_th_tea_counter", sf.crop((fc1, fmy, fc2, hf))),
        ("rm_th_lantern_pendant", sf.crop((fc2, fmy, wf, hf))),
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

    # 3x5 preview contact sheet
    tile = 260
    pad = 14
    sheet = Image.new("RGB", (5 * tile + 6 * pad, 3 * (tile + 26) + 4 * pad), (242, 240, 236))
    draw = ImageDraw.Draw(sheet)
    for idx, (name, im) in enumerate(thumbs):
        row = idx // 5
        col = idx % 5
        x0 = pad + col * (tile + pad)
        y0 = pad + row * (tile + 26 + pad)
        sheet.paste(im.resize((tile, tile), Image.Resampling.LANCZOS), (x0, y0))
        draw.rectangle([x0, y0, x0 + tile - 1, y0 + tile - 1], outline=(180, 175, 168), width=1)
        draw.text((x0 + 6, y0 + tile + 5), name, fill=(30, 30, 30))
    sheet.save(PREVIEW_PATH, format="PNG")
    print(f"Saved preview -> {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
