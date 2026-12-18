"""参考图管线的共用件：命名、webp 编码、manifest 读写、sha256。

两条入口都用它：
- import_local.py  本地 WorkBuddy 参考图库（不联网）
- fetch_refs.py    Wikimedia（Commons/Wikidata/Wikipedia）补齐

契约见 docs/world/建筑识别与重建-总计划.md §2.2。
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from pathlib import Path

from PIL import Image

# 仓库根：.../world/tools/build-city/imagery/common.py -> parents[3] = world/../ => repo root
IMAGERY_DIR = Path(__file__).resolve().parent
BUILD_CITY_DIR = IMAGERY_DIR.parent
WORLD_DIR = BUILD_CITY_DIR.parent.parent
REPO_DIR = WORLD_DIR.parent
REF_ROOT = WORLD_DIR / "assets" / "city" / "reference"
IDENT_ROOT = WORLD_DIR / "assets" / "city" / "ident"

MANIFEST_FILENAME = "manifest.json"
INDEX_FILENAME = "index.json"

# 文档 §2.2：长边 512 / q80 / ≤80KB（外网补齐档）
NET_LONG_EDGE = 512
NET_QUALITY = 80
NET_MAX_BYTES = 80 * 1024
# lead 2026-11-23 追加：本地参考图库给大一点，便于看形体
LOCAL_LONG_EDGE = 1024
LOCAL_QUALITY = 82
LOCAL_MAX_BYTES = 180 * 1024
# `_01` 是最佳建模参考，保留更高的解析度
BEST_LONG_EDGE = 1600
BEST_QUALITY = 85
BEST_MAX_BYTES = 400 * 1024


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def safe_id(raw: str) -> str:
    """buildingId -> 目录名。globfp:2265:51272:0 -> globfp-2265-51272-0"""
    s = raw.strip().replace(":", "-").replace("/", "-").replace("\\", "-")
    s = re.sub(r"[^0-9A-Za-z._-]+", "-", s)
    return s.strip("-") or "unknown"


def name_slug(name: str) -> str:
    """中文建筑名 -> 目录名。保留中文（Windows 与 git 都按 UTF-8 处理），
    但去掉不能出现在路径里的字符；同名不同楼由调用方加后缀。"""
    s = unicodedata.normalize("NFKC", name).strip()
    s = s.replace("·", "-").replace(" ", "").replace("/", "-").replace("\\", "-")
    s = re.sub(r'[<>:"|?*\x00-\x1f]', "", s)
    s = re.sub(r"-{2,}", "-", s).strip("-.")
    return s or "unknown"


def encode_webp(
    img: Image.Image,
    long_edge: int,
    quality: int,
    max_bytes: int,
) -> tuple[bytes, int, int, int]:
    """按长边缩放并压成 webp；超出 max_bytes 就降质量再降尺寸。

    返回 (bytes, width, height, quality)。缩小时保留 EXIF 方位（照片多为竖幅）。
    """
    img = img.convert("RGB")
    w, h = img.size
    scale = long_edge / max(w, h)
    if scale < 1:
        size = (max(1, round(w * scale)), max(1, round(h * scale)))
        img = img.resize(size, Image.LANCZOS)

    q = quality
    best = b""
    while True:
        buf = _encode_once(img, q)
        if len(buf) <= max_bytes or q <= 55:
            best = buf
            break
        # 先降质量，仍然不够就缩尺寸，直到满足上限
        if q > 70:
            q = max(70, q - 5)
            continue
        nw, nh = img.size
        if max(nw, nh) <= 320:
            best = buf
            break
        img = img.resize((max(1, round(nw * 0.85)), max(1, round(nh * 0.85))), Image.LANCZOS)
    return best, img.size[0], img.size[1], q


def _encode_once(img: Image.Image, quality: int) -> bytes:
    import io

    out = io.BytesIO()
    img.save(out, format="WEBP", quality=quality, method=5)
    return out.getvalue()


def load_manifest(bdir: Path) -> dict | None:
    p = bdir / MANIFEST_FILENAME
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def write_json(path: Path, data) -> None:
    """确定性写法：2 空格缩进、保留中文、末尾换行、按 key 排序（除数组）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(
        json.dumps(data, ensure_ascii=False, indent=2, sort_keys=False) + "\n",
        encoding="utf-8",
    )
    tmp.replace(path)


def norm_name(s: str | None) -> str:
    """名字归一：去空格/标点/大小写、全半角统一，用于名称匹配。"""
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", s).lower()
    return re.sub(r"[\s·\-—_/()（）\[\]【】,.。:：&'\"·]+", "", s)


def pick_scene_dir(scene: str) -> Path:
    return REF_ROOT / scene
