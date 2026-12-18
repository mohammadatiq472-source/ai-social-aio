"""调试：把几栋争议楼的代表图中央裁切拼成一张，人工核对竖肋/横带与色。"""
from pathlib import Path

from PIL import Image

REF = Path("world/assets/city/reference")
PICK = [
    ("futian", "平安金融中心"),
    ("futian", "招商银行大厦"),
    ("futian", "深业上城"),
    ("nanshan", "深圳湾1号"),
    ("futian", "赛格广场"),
    ("nanshan", "腾讯滨海大厦"),
]
TILE = (260, 420)
tiles = []
for scene, name in PICK:
    p = REF / scene / name / "01.webp"
    im = Image.open(p).convert("RGB")
    w, h = im.size
    im = im.crop((int(w * 0.2), int(h * 0.2), int(w * 0.8), int(h * 0.8)))
    im.thumbnail(TILE, Image.LANCZOS)
    canvas = Image.new("RGB", TILE, (20, 20, 20))
    canvas.paste(im, ((TILE[0] - im.size[0]) // 2, (TILE[1] - im.size[1]) // 2))
    tiles.append(canvas)

out = Image.new("RGB", (TILE[0] * len(tiles), TILE[1]), (0, 0, 0))
for i, t in enumerate(tiles):
    out.paste(t, (i * TILE[0], 0))
Path("tmp").mkdir(exist_ok=True)
out.save("tmp/facade_debug.png")
print("saved tmp/facade_debug.png", out.size, "顺序:", " | ".join(n for _, n in PICK))
