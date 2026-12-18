#!/usr/bin/env python3
"""校验 reference/ 目录：manifest 字段齐全、sha256 与实际文件一致、尺寸/体积在限内。

用法：
    python world/tools/build-city/imagery/verify_refs.py            # 全量
    python world/tools/build-city/imagery/verify_refs.py --scene futian
退出码 0 = 全通过；1 = 有问题（逐条打印）。
"""
from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

from PIL import Image

import common
from common import REF_ROOT

REQUIRED_TOP = ["version", "buildingId", "name", "scene", "fetchedAt", "images"]
REQUIRED_IMG = ["file", "sourceUrl", "pageUrl", "author", "license", "width", "height", "bytes", "sha256"]
MAXIMUMS = {"net": 80 * 1024, "local-library": 420 * 1024}


def check_dir(bdir: Path) -> list[str]:
    errs: list[str] = []
    man = common.load_manifest(bdir)
    if man is None:
        return [f"{bdir.name}: manifest.json 缺失或不是合法 JSON"]
    for k in REQUIRED_TOP:
        if k not in man:
            errs.append(f"{bdir.name}: 缺字段 {k}")
    if man.get("buildingId") is not None and not str(man["buildingId"]).startswith(("globfp:", "way/")):
        errs.append(f"{bdir.name}: buildingId 形状可疑 {man.get('buildingId')!r}")
    imgs = man.get("images") or []
    if not imgs:
        errs.append(f"{bdir.name}: images 为空")
    bests = [i for i in imgs if i.get("best")]
    if imgs and not bests:
        errs.append(f"{bdir.name}: 没有 best=true 的图")
    for i in imgs:
        for k in REQUIRED_IMG:
            if i.get(k) in (None, "", 0) and not (k in ("width", "height") and i.get(k) == 0):
                errs.append(f"{bdir.name}/{i.get('file')}: 字段 {k} 为空")
        p = bdir / i.get("file", "")
        if not p.exists():
            errs.append(f"{bdir.name}/{i.get('file')}: 文件不存在")
            continue
        b = p.read_bytes()
        if hashlib.sha256(b).hexdigest() != i.get("sha256"):
            errs.append(f"{bdir.name}/{i['file']}: sha256 不符")
        if len(b) != i.get("bytes"):
            errs.append(f"{bdir.name}/{i['file']}: bytes {len(b)} != manifest {i.get('bytes')}")
        cap = MAXIMUMS.get(i.get("method") or "net", MAXIMUMS["net"])
        if len(b) > cap:
            errs.append(f"{bdir.name}/{i['file']}: {len(b)} 超过上限 {cap}")
        try:
            with Image.open(p) as im:
                if im.format != "WEBP":
                    errs.append(f"{bdir.name}/{i['file']}: 不是 webp ({im.format})")
                if (im.size[0], im.size[1]) != (i.get("width"), i.get("height")):
                    errs.append(f"{bdir.name}/{i['file']}: 尺寸 {im.size} != manifest {(i.get('width'), i.get('height'))}")
                if max(im.size) > 1600:
                    errs.append(f"{bdir.name}/{i['file']}: 长边 {max(im.size)} > 1600")
        except Exception as e:  # noqa: BLE001
            errs.append(f"{bdir.name}/{i['file']}: 打不开 ({e})")
    # 目录里不该有 jpg / 未登记文件
    registered = {i.get("file") for i in imgs} | {common.MANIFEST_FILENAME}
    for p in bdir.iterdir():
        if p.name not in registered:
            errs.append(f"{bdir.name}: 未登记文件 {p.name}")
    return errs


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--scene", default=None)
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    if not REF_ROOT.exists():
        print("reference/ 目录不存在")
        return 0
    scenes = [args.scene] if args.scene else sorted(p.name for p in REF_ROOT.iterdir() if p.is_dir())
    total_dirs = total_imgs = total_bytes = 0
    all_errs: list[str] = []
    for scene in scenes:
        sdir = REF_ROOT / scene
        if not sdir.is_dir():
            continue
        n_dirs = n_imgs = 0
        for bdir in sorted(sdir.iterdir()):
            if not bdir.is_dir():
                continue
            errs = check_dir(bdir)
            all_errs += errs
            total_dirs += 1
            man = common.load_manifest(bdir) or {}
            imgs = man.get("images") or []
            n_dirs += 1
            n_imgs += len(imgs)
            total_imgs += len(imgs)
            total_bytes += sum(i.get("bytes", 0) for i in imgs)
        if not args.quiet:
            print(f"{scene}: {n_dirs} 栋 / {n_imgs} 张")
    print(f"合计 {total_dirs} 栋 / {total_imgs} 张 / {total_bytes / 1024:.0f}KB")
    if all_errs:
        print(f"\n发现 {len(all_errs)} 个问题：")
        for e in all_errs[:80]:
            print("  -", e)
        if len(all_errs) > 80:
            print(f"  …… 其余 {len(all_errs) - 80} 条省略")
        return 1
    print("校验通过：manifest 字段齐全、sha256 与实际文件一致、尺寸/体积在限内")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
