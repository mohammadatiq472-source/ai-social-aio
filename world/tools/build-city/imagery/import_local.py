#!/usr/bin/env python3
"""把本地 WorkBuddy 参考图库（72 张 / 21 栋）导成仓库内的 webp 参考图集。

不联网。原始 jpg 149MB 不进仓库，只落压缩后的 webp + manifest.json。

用法：
    python world/tools/build-city/imagery/import_local.py --dry
    python world/tools/build-city/imagery/import_local.py
    python world/tools/build-city/imagery/import_local.py --only 平安金融中心

输入目录默认 <AIO_IMAGERY_LIBRARY>/深圳南山福田高楼参考图（默认 shenzhen-refs，可用 --src 覆盖；
不要提交本机绝对路径，公开快照守卫会拦）。清单.md 提供分辨率/视角/授权，文件名提供 区域_建筑名_序号。

落盘结构见 docs/world/建筑识别与重建-总计划.md §2.2：
    world/assets/city/reference/<scene>/<buildingId|name-slug>/{manifest.json,01.webp,…}
`_01` 是最佳建模参考（长边 1600 / q85），排为 `01.webp`。
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, ImageOps

import common
import ident
from common import (
    BEST_LONG_EDGE,
    BEST_MAX_BYTES,
    BEST_QUALITY,
    LOCAL_LONG_EDGE,
    LOCAL_MAX_BYTES,
    LOCAL_QUALITY,
    REF_ROOT,
    name_slug,
    norm_name,
    safe_id,
    write_json,
)

# 默认库路径故意不写死本机绝对路径（仓库会进公开快照，守卫会拦 C:\Users）：
# 需要时用 --src 指定，或用 AIO_IMAGERY_LIBRARY 指向本地 shenzhen-refs 目录。
DEFAULT_SRC = Path(os.environ.get("AIO_IMAGERY_LIBRARY", "shenzhen-refs")) / "深圳南山福田高楼参考图"
ORIGIN = "local:workbuddy"
REGION_TO_SCENE = {"福田": "futian", "南山": "nanshan"}
# manifest 结构版本：升它就等于强制重写（新增字段时用，避免旧 manifest 被当成"已完成"）
MANIFEST_SCHEMA = 2

# 版权受限图中可识别的署名（清单里写的是"© 摄影师或事务所"）
AUTHOR_HINTS = ["Duccio Malagamba", "Gensler", "曾天培", "华阳国际"]


def parse_manifest_md(path: Path) -> list[dict]:
    """解析 清单.md 的 | 文件名 | 区域 | 建筑 | 分辨率 | MB | 视角/备注 | 授权 | 表。"""
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 7 or cells[0] == "文件名" or set(cells[0]) <= {"-"}:
            continue
        fname, region, building, res, mb, view, lic = cells[:7]
        if not fname.lower().endswith(".jpg"):
            continue
        m = re.match(r"(\d+)\s*[x×]\s*(\d+)", res)
        w, h = (int(m.group(1)), int(m.group(2))) if m else (None, None)
        seq_m = re.search(r"_(\d+)\.jpg$", fname)
        rows.append(
            {
                "file": fname,
                "region": region,
                "building": building,
                "width": w,
                "height": h,
                "mb": mb,
                "view": view,
                "license": lic,
                "seq": int(seq_m.group(1)) if seq_m else 0,
            }
        )
    return rows


def license_note(row: dict, prov: dict | None = None) -> str:
    prov = prov or {}
    lid = prov.get("licenseId")
    if row["license"].startswith("版权受限"):
        who = "、".join(AUTHOR_HINTS)
        return (
            "版权受限·仅本地建模参考，禁止再发布或商用（来源：建筑师事务所官网 / ArchDaily；"
            f"清单标注 © {who}）。"
        )
    base = (
        "自由许可（Wikimedia Commons）；公开发布需按许可标注原作者。"
    )
    if lid:
        return f"{lid} — {base} 本图许可：{lid}。"
    return base


def guess_author(row: dict, prov: dict | None = None) -> str:
    prov = prov or {}
    if prov.get("artist"):
        return prov["artist"]
    if row["license"].startswith("版权受限"):
        return "未逐张记录（© 摄影师或事务所：Duccio Malagamba / Gensler / 曾天培 / 华阳国际）"
    return "Wikimedia Commons 贡献者（逐张署名未随包提供）"


def source_url_of(prov: dict, row: dict, src_dir: Path) -> str:
    """自由许可图用 Commons 的 Special:FilePath 直取地址（由文件名可重建，不需要联网）；
    版权受限图没有公开直链，用本地库路径。"""
    title = prov.get("title")
    if title:
        from urllib.parse import quote

        return "https://commons.wikimedia.org/wiki/Special:FilePath/" + quote(
            title.replace(" ", "_"), safe=""
        )
    return f"{ORIGIN}/{src_dir.name}/{row['file']}"


def page_url_of(prov: dict, row: dict, src_dir: Path) -> str:
    return prov.get("page") or f"{ORIGIN}/{src_dir.name}/清单.md#{row['file']}"


def _ast_literal(path: Path, name: str):
    """从源库脚本里静态取一个字面量赋值（不执行 pack.py——它会 rmtree 输出目录）。"""
    import ast

    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError):
        return None
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == name:
                    try:
                        return ast.literal_eval(node.value)
                    except ValueError:
                        return None
    return None


def load_provenance(src_dir: Path) -> dict[str, dict]:
    """本地图库自带两层溯源：pack.py 的 PICKS（命名映射）与 meta_named.json（Commons 元数据）。

    返回 {原文件名: {title,page,artist,licenseId,rawFile}}；任何一层缺失就返回空表，
    调用方回落到"未逐张记录"。
    """
    lib = src_dir.parent
    packs = _ast_literal(lib / "pack.py", "PICKS") or []
    meta: dict[str, dict] = {}
    meta_path = lib / "meta_named.json"
    if meta_path.exists():
        try:
            import json as _json

            for m in _json.loads(meta_path.read_text(encoding="utf-8")):
                if isinstance(m, dict) and m.get("file"):
                    meta[m["file"].replace("\\", "/")] = m
        except Exception:  # noqa: BLE001 溯源缺失不该挡住导入
            meta = {}

    out: dict[str, dict] = {}
    for pack in packs:
        if not (isinstance(pack, (list, tuple)) and len(pack) >= 5):
            continue
        folder, region, name, idxs, _notes = pack[:5]
        for k, idx in enumerate(idxs, start=1):
            dst = f"{region}_{name}_{k:02d}.jpg"
            cand = [f"raw/{folder}/{folder}_{idx:02d}.jpg", f"raw/{folder}/{folder}_{idx}.jpg"]
            raw = next((c for c in cand if c in meta), next((c for c in cand
                       if (lib / c).exists()), cand[0]))
            m = meta.get(raw) or {}
            out[dst] = {
                "rawFile": raw,
                "title": m.get("title"),
                "page": m.get("page"),
                "artist": m.get("artist"),
                "licenseId": m.get("lic"),
            }
    return out


def scan_existing(scene_dir: Path) -> dict[str, Path]:
    """已落盘目录：nameSlug / buildingId -> 目录。用于 ident 到位后重绑目录名。"""
    out: dict[str, Path] = {}
    if not scene_dir.exists():
        return out
    for d in sorted(scene_dir.iterdir()):
        if not d.is_dir():
            continue
        man = common.load_manifest(d)
        if not man:
            continue
        key = man.get("nameSlug") or name_slug(man.get("name") or d.name)
        out[norm_name(key)] = d
        if man.get("buildingId"):
            out[norm_name(man["buildingId"])] = d
    return out


def _now() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def import_one(scene: str, building: str, rows: list[dict], src_dir: Path,
               dry: bool, force: bool, provenance: dict | None = None) -> dict:
    provenance = provenance or {}
    scene_dir = REF_ROOT / scene
    hit = ident.resolve_building(building, scene)
    building_id = (hit or {}).get("buildingId")
    dir_name = safe_id(building_id) if building_id else name_slug(building)
    bdir = scene_dir / dir_name

    # ident 晚到：把旧的 name-slug 目录改名为真实 buildingId
    existing = scan_existing(scene_dir)
    old = existing.get(norm_name(building)) or (
        existing.get(norm_name(building_id)) if building_id else None
    )
    if old and old != bdir and not bdir.exists():
        print(f"  [rebind] {old.name} -> {dir_name} (ident 已就绪)")
        if not dry:
            old.rename(bdir)
        else:
            bdir = old

    # 断点续跑：manifest 齐全、文件都在、来源集合一致就跳过
    man_path = bdir / common.MANIFEST_FILENAME
    if man_path.exists() and not force:
        man = common.load_manifest(bdir) or {}
        imgs = man.get("images") or []
        ok = bool(imgs) and all((bdir / i["file"]).exists() for i in imgs)
        same = {i.get("originalFile") for i in imgs} == {r["file"] for r in rows}
        if ok and same and man.get("schema") == MANIFEST_SCHEMA:
            return {"skipped": True, "dir": bdir, "buildingId": building_id,
                    "name": building, "images": len(imgs),
                    "bytes": sum(i.get("bytes", 0) for i in imgs),
                    "license": man.get("licenseSummary")}

    ordered = sorted(rows, key=lambda r: (0 if r["seq"] == 1 else 1, r["seq"]))
    images: list[dict] = []
    total = 0
    for idx, row in enumerate(ordered, start=1):
        is_best = row["seq"] == 1
        src = src_dir / row["file"]
        if not src.exists():
            print(f"  [missing] {row['file']}")
            continue
        out_name = f"{idx:02d}.webp"
        prov = provenance.get(row["file"]) or {}
        source_url = source_url_of(prov, row, src_dir)
        page_url = page_url_of(prov, row, src_dir)
        if dry:
            images.append({
                "file": out_name, "sourceUrl": source_url, "pageUrl": page_url,
                "author": guess_author(row, prov), "license": row["license"],
                "licenseId": prov.get("licenseId"),
                "licenseNote": license_note(row, prov),
                "redistributable": not row["license"].startswith("版权受限"),
                "origin": ORIGIN, "method": "local-library", "view": row["view"],
                "best": is_best, "originalFile": row["file"],
                "originalWidth": row["width"], "originalHeight": row["height"],
                "originalBytes": src.stat().st_size,
                "width": None, "height": None, "quality": None,
                "bytes": 0, "sha256": "",
            })
            continue
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im)
            ow, oh = im.size
            if is_best:
                data, w, h, q = common.encode_webp(im, BEST_LONG_EDGE, BEST_QUALITY, BEST_MAX_BYTES)
            else:
                data, w, h, q = common.encode_webp(im, LOCAL_LONG_EDGE, LOCAL_QUALITY, LOCAL_MAX_BYTES)
        bdir.mkdir(parents=True, exist_ok=True)
        (bdir / out_name).write_bytes(data)
        total += len(data)
        images.append({
            "file": out_name, "sourceUrl": source_url, "pageUrl": page_url,
            "author": guess_author(row, prov), "license": row["license"],
            "licenseId": prov.get("licenseId"),
            "licenseNote": license_note(row, prov),
            "redistributable": not row["license"].startswith("版权受限"),
            "origin": ORIGIN, "method": "local-library", "view": row["view"],
            "best": is_best, "originalFile": row["file"],
            "originalWidth": ow, "originalHeight": oh,
            "originalBytes": src.stat().st_size,
            "width": w, "height": h, "quality": q,
            "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
        })

    lic = sorted({r["license"] for r in rows})
    license_ids: dict[str, int] = {}
    for row in rows:
        lid = (provenance.get(row["file"]) or {}).get("licenseId") or (
            "版权受限（未公开许可）" if row["license"].startswith("版权受限") else "未知"
        )
        license_ids[lid] = license_ids.get(lid, 0) + 1
    all_free = all(not r["license"].startswith("版权受限") for r in rows)
    manifest = {
        "schema": MANIFEST_SCHEMA,
        "version": 1,
        "buildingId": building_id,
        "name": building,
        "nameEn": (hit or {}).get("nameEn"),
        "nameSlug": name_slug(building),
        "scene": scene,
        "origin": ORIGIN,
        # 只记可移植标签：manifest 会进仓库/公开快照，不能写本机绝对路径。
        "sourceLibrary": f"{ORIGIN}/shenzhen-refs",
        "identMatch": (hit or {}).get("match"),
        "identFile": (hit or {}).get("identFile"),
        "query": {
            "commons": (hit or {}).get("commons"),
            "wikidata": (hit or {}).get("wikidata"),
            "wikipedia": (hit or {}).get("wikipedia"),
        },
        "fetchedAt": _now(),
        "licenseSummary": lic if len(lic) > 1 else (lic[0] if lic else None),
        "licenseIds": license_ids,
        "redistributable": all_free,
        "images": images,
    }
    if not dry:
        write_json(man_path, manifest)
    return {"skipped": False, "dir": bdir, "buildingId": building_id, "name": building,
            "images": len(images), "bytes": total,
            "license": manifest["licenseSummary"], "allFree": all_free}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="导入本地 WorkBuddy 参考图库")
    ap.add_argument("--src", type=Path, default=DEFAULT_SRC)
    ap.add_argument("--dry", action="store_true", help="只打印计划，不写文件")
    ap.add_argument("--force", action="store_true", help="已存在也重压")
    ap.add_argument("--only", default=None, help="只导入名字包含该子串的建筑")
    ap.add_argument("--scene", default=None, choices=["futian", "nanshan"], help="只导一个场景")
    args = ap.parse_args(argv)

    src_dir: Path = args.src
    md = src_dir / "清单.md"
    if not md.exists():
        print(f"找不到清单: {md}", file=sys.stderr)
        return 2
    rows = parse_manifest_md(md)
    print(f"清单解析: {len(rows)} 张 / {len({r['building'] for r in rows})} 栋  (来源 {src_dir})")
    provenance = load_provenance(src_dir)
    known = sum(1 for r in rows if (provenance.get(r["file"]) or {}).get("artist"))
    print(f"溯源: pack.py/meta_named.json 命中 {known}/{len(rows)} 张（含 Commons 作者与许可）")

    by_building: dict[tuple[str, str], list[dict]] = {}
    for r in rows:
        scene = REGION_TO_SCENE.get(r["region"])
        if not scene:
            print(f"  [skip] 未知区域 {r['region']}: {r['file']}")
            continue
        by_building.setdefault((scene, r["building"]), []).append(r)

    results = []
    for (scene, building), brows in sorted(by_building.items()):
        if args.only and args.only not in building:
            continue
        if args.scene and scene != args.scene:
            continue
        print(f"[{scene}] {building}  ({len(brows)} 张)")
        res = import_one(scene, building, brows, src_dir, args.dry, args.force, provenance)
        res["scene"] = scene
        results.append(res)
        state = "SKIP" if res["skipped"] else ("DRY" if args.dry else "OK")
        print(f"  {state} -> {res['dir'].relative_to(common.REPO_DIR).as_posix()}  "
              f"{res['images']} 张 {res['bytes'] / 1024:.0f}KB  bid={res['buildingId']}  lic={res['license']}")

    n = sum(r["images"] for r in results)
    b = sum(r["bytes"] for r in results)
    bound = sum(1 for r in results if r["buildingId"])
    print(f"\n合计: {len(results)} 栋 / {n} 张 / {b / 1024:.0f}KB；已绑 buildingId {bound}/{len(results)}")
    if bound < len(results) and not args.dry:
        print("  未绑定的会在 assets/city/ident/<scene>.json 就绪后自动重绑（再跑一次本脚本）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
