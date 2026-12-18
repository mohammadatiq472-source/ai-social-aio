#!/usr/bin/env python3
"""从本地实景参考图抽每栋地标的立面参数，写 world/assets/city/facade-palette.json。

算四件事（每栋一张代表图，默认 `01.webp` = 最佳建模参考）：
  1. palette   立面主色（sRGB 0–1，去天空/植被/地面后的**逐通道中位数**）
  2. groundband 首层高度：地面到第一条明显水平分隔线的占比 × 已知总高（米）；总高未知则 null
  3. ribs      竖肋 / 横带（列/行剖面的高频能量对比）
  4. style     glass / metal / stone

为什么是中位数：照片里有天空反光、玻璃高光、树影，均值会被几块过曝像素拉偏；
中位数只要求"一半以上像素比它亮"，抗高光与抗局部遮挡。

为什么不能编：读不出来的字段一律 null，并降 confidence。宁可让下游回落到
`kind + stableHash` 的默认值，也不要给一个假色。

用法：
    python world/tools/build-city/imagery/facade_palette.py --dry
    python world/tools/build-city/imagery/facade_palette.py --only 平安金融中心
    python world/tools/build-city/imagery/facade_palette.py
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

import common
from common import REF_ROOT, REPO_DIR, WORLD_DIR, norm_name, write_json

OUT_PATH = WORLD_DIR / "assets" / "city" / "facade-palette.json"
SCENE_JSONS = ["futian", "nanshan", "nanshan-wide"]

# 中央裁切比例：去掉天空（上）与地面/铺装（下）
CROP = 0.60
# 判定阈值（调过一版，见 docs/world/参考图-采集规范.md §8）
SKY_V, SKY_S = 0.72, 0.12
VEG_HUE = (70.0, 170.0)
VEG_S = 0.18
DARK_V = 0.10
ROW_FRAC = 0.45          # 一行里 ≥45% 是建筑像素才算"楼的行"
RIBS_VERT = 1.15         # 列/行高频能量比 ≥1.15 判竖肋
RIBS_HORZ = 0.87
GROUND_MIN_PX = 3        # 首层带至少 3 像素高才算读出来
GROUND_RANGE = (0.010, 0.30)
GROUND_SEARCH = 0.30     # 只在楼底往上 30% 的可视高度里找那条线
GROUND_COLOR_DELTA = 0.020  # 线上下两侧平均色至少要差这么多（L1），否则当噪声

# 已知总高（米）。只用仓库内已核验的数据，不猜：
#   - 场景 JSON 的 landmarks（构建链已经在用，见 docs/world/深圳地标-分区清单.md）
#   - 该清单里写明 CTBUH/官方记录的地标
DOC_HEIGHTS = {
    "平安金融中心": (599.1, "doc:深圳地标-分区清单"),
    "中国华润大厦-春笋": (392.5, "doc:深圳地标-分区清单"),
    "腾讯滨海大厦": (245.8, "doc:深圳地标-分区清单"),
    "深圳湾体育中心-春茧": (40.0, "doc:深圳地标-分区清单"),
}
# 场景 landmarks 的名字 -> 参考图库的楼名
LANDMARK_ALIASES = {
    "春笋（中国华润大厦）": "中国华润大厦-春笋",
    "春茧壳体（深圳湾体育中心）": "深圳湾体育中心-春茧",
    "市民中心大屋顶": "深圳市民中心",
    "腾讯滨海大厦·空中连廊": "腾讯滨海大厦",
}


def _heights() -> dict[str, tuple[float, str]]:
    out: dict[str, tuple[float, str]] = dict(DOC_HEIGHTS)
    for scene in SCENE_JSONS:
        p = WORLD_DIR / "assets" / "city" / f"{scene}.json"
        if not p.exists():
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        for lm in data.get("landmarks") or []:
            name = lm.get("name")
            h = lm.get("height")
            if not name or not isinstance(h, (int, float)) or h <= 0:
                continue
            key = LANDMARK_ALIASES.get(name, name)
            out.setdefault(key, (float(h), f"scene:{scene}#landmarks"))
    return out


def _hsv(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """rgb: (H,W,3) float 0–1 -> h(0–360), s, v。手写避免额外依赖。"""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = rgb.max(axis=-1)
    mn = rgb.min(axis=-1)
    diff = mx - mn
    v = mx
    s = np.where(mx > 1e-6, diff / np.maximum(mx, 1e-6), 0.0)
    h = np.zeros_like(mx)
    nz = diff > 1e-6
    # 三个扇区分别算，避免除零
    idx = nz & (mx == r)
    h[idx] = (60.0 * ((g[idx] - b[idx]) / diff[idx])) % 360.0
    idx = nz & (mx == g) & (mx != r)
    h[idx] = 60.0 * ((b[idx] - r[idx]) / diff[idx]) + 120.0
    idx = nz & (mx == b) & (mx != r) & (mx != g)
    h[idx] = 60.0 * ((r[idx] - g[idx]) / diff[idx]) + 240.0
    return h, s, v


def _load(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        im = im.convert("RGB")
        # 长边压到 1024：竖肋/层线是高频，压太狠会被混叠成"横带"（第一版压到 768 就吃了这个亏）
        w, h = im.size
        scale = 1024.0 / max(w, h)
        if scale < 1:
            im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
        return np.asarray(im, dtype=np.float32) / 255.0


def analyse(path: Path) -> dict:
    rgb = _load(path)
    H, W, _ = rgb.shape
    y0, y1 = int(H * (0.5 - CROP / 2)), int(H * (0.5 + CROP / 2))
    x0, x1 = int(W * (0.5 - CROP / 2)), int(W * (0.5 + CROP / 2))
    crop = rgb[y0:y1, x0:x1]
    h, s, v = _hsv(crop)

    sky = ((v > SKY_V) & (s < SKY_S)) | (v > 0.90)
    veg = (h > VEG_HUE[0]) & (h < VEG_HUE[1]) & (s > VEG_S) & (v < 0.80)
    dark = v < DARK_V
    mask = ~(sky | veg | dark)

    coverage = float(mask.mean())
    out = {
        "palette": None,
        "groundband": None,
        "groundbandRatio": None,
        "ribs": None,
        "style": None,
        "confidence": "low",
        "stats": {"coverage": round(coverage, 4), "size": [int(W), int(H)]},
    }
    if coverage < 0.05 or mask.sum() < 500:
        out["stats"]["reason"] = "建筑像素太少（天空/植被/地面占比过高）"
        return out

    px = crop[mask]
    # 逐通道中位数：抗高光，且比均值稳定
    med = np.median(px, axis=0)
    out["palette"] = [round(float(c), 4) for c in med]

    mean_s = float(s[mask].mean())
    mean_v = float(v[mask].mean())
    contrast = float(v[mask].std())
    blue_cast = float(np.median(px[:, 2] - px[:, 0]))
    spec = float(((v > 0.78) & mask).sum() / max(mask.sum(), 1))
    out["stats"].update(
        {
            "meanS": round(mean_s, 4),
            "meanV": round(mean_v, 4),
            "contrast": round(contrast, 4),
            "blueCast": round(blue_cast, 4),
            "specular": round(spec, 4),
        }
    )

    # ---- 竖肋 / 横带 ----
    # 用二维功率谱判各向异性，比一维剖面稳：
    #   竖肋 = 能量集中在 |fx| 大、|fy|≈0 的竖条带；横带 = 反过来。
    # 只取"整列/整行几乎都是立面"的内部区域，避免塔楼轮廓边缘制造单根巨大阶跃。
    gray = 0.299 * crop[..., 0] + 0.587 * crop[..., 1] + 0.114 * crop[..., 2]
    col_ok = mask.mean(axis=0) >= 0.85
    row_ok = mask.mean(axis=1) >= 0.85
    sub = gray[np.ix_(row_ok, col_ok)] if (col_ok.sum() >= 24 and row_ok.sum() >= 24) else gray
    fft_score = _anisotropy(sub)
    if fft_score is not None:
        out["stats"]["ribsScore"] = round(float(fft_score), 4)
        if fft_score >= RIBS_VERT:
            out["ribs"] = "vertical"
        elif fft_score <= RIBS_HORZ:
            out["ribs"] = "horizontal"
    # 一维剖面比作为旁证（可读、方便人核对，但不参与判决）
    col_hf = _hf_energy(sub.mean(axis=0))
    row_hf = _hf_energy(sub.mean(axis=1))
    if col_hf is not None and row_hf is not None and row_hf > 1e-6:
        out["stats"]["ribsProfile"] = round(float(col_hf / row_hf), 4)

    # ---- 首层高度：从楼底往上找"最强且伴随颜色变化"的水平线 ----
    band = slice(int((x1 - x0) * 0.30), int((x1 - x0) * 0.70))
    row_frac = mask[:, band].mean(axis=1)
    rows = np.where(row_frac > ROW_FRAC)[0]
    if rows.size >= 10:
        top, bottom = int(rows[0]), int(rows[-1])
        visible = bottom - top + 1
        if visible >= 40:
            edges = np.abs(np.diff(gray[:, band], axis=0)).mean(axis=1)
            edges = np.convolve(edges, np.ones(3) / 3.0, mode="same")  # 3 抽头平滑，抗单像素噪声
            lo = max(top + 2, bottom - int(visible * GROUND_SEARCH))
            win = edges[lo:bottom - 1]
            if win.size >= 6:
                med = float(np.median(win))
                cand = int(lo + int(np.argmax(win)))
                if med > 1e-6 and edges[cand] >= 1.6 * med:
                    below = gray[max(0, bottom - 6):bottom, band].mean(axis=0)
                    above = gray[max(0, cand - 6):cand + 1, band].mean(axis=0)
                    if float(np.abs(below - above).mean()) >= GROUND_COLOR_DELTA:
                        ratio = (bottom - cand) / float(visible)
                        if GROUND_RANGE[0] <= ratio <= GROUND_RANGE[1]:
                            out["groundbandRatio"] = round(float(ratio), 4)
                            out["stats"]["groundbandPx"] = int(bottom - cand)

    # ---- glass / metal / stone ----
    out["style"] = _style(mean_s, mean_v, blue_cast, spec, med)

    # ---- confidence ----
    strong_ribs = out["ribs"] is not None and abs(
        out["stats"].get("ribsScore", 1.0) - 1.0
    ) >= 0.12
    if coverage >= 0.30 and strong_ribs and out["style"]:
        out["confidence"] = "high"
    elif coverage >= 0.12 and (strong_ribs or out["style"]):
        out["confidence"] = "medium"
    else:
        out["confidence"] = "low"
    # 灰霾/远景/逆光会让中位色发灰：这时方向仍可读，但颜色不可信，压一档
    if out["stats"].get("contrast", 1.0) < 0.09 and out["confidence"] == "high":
        out["confidence"] = "medium"
        out["stats"]["haze"] = True
    return out


def _anisotropy(gray: np.ndarray) -> float | None:
    """二维功率谱各向异性：竖条带能量 / 横条带能量。

    - 加 Hann 窗抑制边界泄漏；去均值去掉整体明暗。
    - 只看中频带（0.04–0.35 cycles/px）：太低是建筑轮廓与光照渐变，太高是压缩噪声。
    - 返回 None 表示样本太小、不可判。
    """
    h, w = gray.shape
    if h < 64 or w < 64:
        return None
    win = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)
    g = (gray - gray.mean()) * win
    f = np.fft.fftshift(np.abs(np.fft.fft2(g)) ** 2)
    fy = np.fft.fftshift(np.fft.fftfreq(h))[:, None]
    fx = np.fft.fftshift(np.fft.fftfreq(w))[None, :]
    band = (np.abs(fx) >= 0.04) | (np.abs(fy) >= 0.04)
    mid = (np.abs(fx) <= 0.35) & (np.abs(fy) <= 0.35)
    sel = band & mid
    vert = sel & (np.abs(fx) >= 0.04) & (np.abs(fy) < 0.03)   # 竖条带（沿 x 变化）
    horz = sel & (np.abs(fy) >= 0.04) & (np.abs(fx) < 0.03)   # 横条带（沿 y 变化）
    ev, eh = float(f[vert].sum()), float(f[horz].sum())
    if eh <= 1e-9 or ev <= 1e-9:
        return None
    return ev / eh


def _hf_energy(profile: np.ndarray) -> float | None:
    """剖面的高频能量：去掉 NaN 后取一阶差分的**中位数**绝对值。

    立面模块（竖梃/层线）在剖面上表现为周期起伏；用中位数而不是均值，
    是为了让"一根本不该算进来的大阶跃"（楼边、天空缺口）只占一票。
    """
    p = profile[np.isfinite(profile)]
    if p.size < 16:
        return None
    p = p - np.convolve(p, np.ones(9) / 9.0, mode="same")  # 去低频（整体明暗渐变）
    d = np.abs(np.diff(p[4:-4]))
    if d.size < 8:
        return None
    return float(np.median(d))


def _style(mean_s: float, mean_v: float, blue_cast: float, spec: float, med: np.ndarray) -> str | None:
    """玻璃幕墙 / 金属板 / 石材。

    关键坑：反射天空的玻璃**饱和度并不低**（平安的中位色 #6796ce 饱和度约 0.5），
    所以不能用"低饱和"当玻璃判据，要看**蓝色偏移**（b-r）与镜面高光占比。
    """
    if mean_v < 0.12:
        return None
    if blue_cast >= 0.030 and mean_v >= 0.18:
        return "glass"
    if mean_s >= 0.28 and blue_cast > 0.0:
        return "glass"
    if mean_v >= 0.48 and mean_s < 0.16 and blue_cast <= 0.012:
        return "stone"
    if mean_s < 0.13 and 0.20 <= mean_v <= 0.66:
        return "metal"
    if spec > 0.06 and mean_s < 0.30:
        return "glass"
    return None


def _sources() -> list[tuple[str, str, Path, dict]]:
    """[(scene, 楼名, 代表图路径, manifest)]，按 (scene, name) 排序保证确定性。"""
    out = []
    if not REF_ROOT.exists():
        return out
    for sdir in sorted(p for p in REF_ROOT.iterdir() if p.is_dir()):
        for bdir in sorted(p for p in sdir.iterdir() if p.is_dir()):
            man = common.load_manifest(bdir)
            if not man:
                continue
            imgs = man.get("images") or []
            if not imgs:
                continue
            best = next((i for i in imgs if i.get("best")), imgs[0])
            p = bdir / best["file"]
            if p.exists():
                out.append((sdir.name, man.get("name") or bdir.name, p, {"manifest": man, "image": best}))
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="抽立面参数")
    ap.add_argument("--dry", action="store_true", help="只打印统计，不写文件")
    ap.add_argument("--only", default=None, help="只算名字包含该子串的楼")
    ap.add_argument("--out", type=Path, default=OUT_PATH)
    args = ap.parse_args(argv)

    heights = _heights()
    srcs = _sources()
    if not srcs:
        print("没有参考图（先跑 import_local.py）", file=sys.stderr)
        return 2

    buildings: dict[str, dict] = {}
    digest = hashlib.sha256()
    rows = []
    for scene, name, path, meta in srcs:
        if args.only and args.only not in name:
            continue
        res = analyse(path)
        img = meta["image"]
        man = meta["manifest"]
        digest.update(f"{scene}\t{name}\t{img['file']}\t{img.get('sha256')}\n".encode("utf-8"))

        h = heights.get(name) or heights.get(man.get("nameSlug") or "")
        if res["groundbandRatio"] is not None and h:
            res["groundband"] = round(res["groundbandRatio"] * h[0], 2)
            res["groundbandSource"] = h[1]
            res["groundbandTotalHeight"] = h[0]
        elif res["groundbandRatio"] is not None:
            res["groundbandSource"] = None
            res["stats"]["reason"] = "首层占比已读出，但总高未核验 -> 不换算成米"
        if res["groundbandRatio"] is not None and not (GROUND_RANGE[0] <= res["groundbandRatio"] <= GROUND_RANGE[1]):
            res["groundbandRatio"] = None
            res["groundband"] = None
            res["stats"]["reason"] = "首层占比超出合理区间（多半是拍到了邻楼/树影）"

        res.update(
            {
                "name": name,
                "scene": scene,
                "source": img.get("originalFile") or img["file"],
                "sourcePath": path.relative_to(WORLD_DIR).as_posix(),
                "sourceLicense": img.get("license"),
                "sourceSha256": img.get("sha256"),
            }
        )
        buildings[name] = res
        rows.append(res)

    ordered = {k: buildings[k] for k in sorted(buildings)}
    data = {
        "version": 1,
        "generatedBy": "world/tools/build-city/imagery/facade_palette.py",
        "note": "从本地参考图取色；只覆盖地标，其余楼走 kind+hash 默认值。null = 读不出，不要猜。",
        "inputsDigest": digest.hexdigest(),
        "stats": {
            "buildings": len(ordered),
            "palette": sum(1 for b in ordered.values() if b["palette"]),
            "groundband": sum(1 for b in ordered.values() if b["groundbandRatio"] is not None),
            "groundbandMeters": sum(1 for b in ordered.values() if b["groundband"] is not None),
            "ribs": sum(1 for b in ordered.values() if b["ribs"]),
            "style": sum(1 for b in ordered.values() if b["style"]),
            "confidence": {
                k: sum(1 for b in ordered.values() if b["confidence"] == k)
                for k in ("high", "medium", "low")
            },
        },
        "buildings": ordered,
    }

    print(f"{'楼':24s} {'palette':22s} {'ribs':10s} {'style':6s} {'gb(m)':6s} conf")
    for b in ordered.values():
        pal = "-" if not b["palette"] else "#" + "".join(f"{int(round(c * 255)):02x}" for c in b["palette"])
        gb = "-" if b["groundband"] is None else f"{b['groundband']:.1f}"
        print(
            f"{b['name'][:22]:24s} {pal:22s} {str(b['ribs'] or '-'):10s} {str(b['style'] or '-'):6s} "
            f"{gb:6s} {b['confidence']}"
        )
    st = data["stats"]
    print(
        f"\n{st['buildings']} 栋：palette {st['palette']}、ribs {st['ribs']}、style {st['style']}、"
        f"首层占比 {st['groundband']}（换算成米 {st['groundbandMeters']}）；confidence {st['confidence']}"
    )
    if args.dry:
        print("--dry：未写文件")
        return 0
    write_json(args.out, data)
    print(f"-> {args.out.relative_to(REPO_DIR).as_posix()}  (inputsDigest {digest.hexdigest()[:12]})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
