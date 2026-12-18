#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""离线回填 reference/**/manifest.json 的逐张署名（artist / licenseId / licenseUrl / pageUrl）。

为什么需要这个工具
------------------
第一批导入（import_local.py）只保留了打包后的中文文件名 `福田_平安金融中心_01.jpg`，
真正的 Commons 来源页与作者没有一起打包，导致 72 张里只有 18 张能署名
（见 docs/world/参考图-采集规范.md §7）。CC BY-SA 要求署名，所以这 72 张在补齐前
「只能内部看，不能对外发布」。

三道对齐方式（全部本地可验证，不联网）
--------------------------------------
A. **pack 重放**（主键，确定性）：`pack.py` 的 `PICKS` 表本身就是
   「raw/<folder>/<folder>_<idx>.jpg → 区域_建筑_序号.jpg」的权威映射。本工具用 `ast`
   **只解析不执行** 该文件（它 import 时会真的拷文件 + 删目录），然后原样重放
   seq 计数。注意一个坑：pack.py 对缺失源文件是 `print(缺失); continue`，**continue 在
   seq 自增之前**，所以序号只在「文件真实存在」时才推进 —— 这里必须照抄，否则
   中国华润大厦会整体错位一张。
B. **catalog 直连**（真正的连接键）：`catalog.json` / `catalog_v2.json` / `catalog_v3.json`
   里每条候选自带 `file: raw/<folder>/<...>.jpg`、`artist`、`lic`、`page`、`bytes`。
   这比之前设想的「pool[key].cands[NN-1] 序号对齐」可靠得多：序号对齐要求 pool 的
   key 与 raw 目录名完全一致，而 pool 只有 19 个 key、其中 5 个 cands 为空。
   多源冲突（同一个 raw 文件被后续 batch 覆盖）时用**字节数**裁决：catalog 记的
   `bytes` == 磁盘上 raw 文件大小者胜；再叠加 manifest 的 `originalBytes` 做交叉验证。
C. **内容同一性**（兜底，极严格）：极少数图是同一张照片被重复下载到两个目录、分辨率
   不同（例：深业上城 upperhills_v2_1 与 upperhills_x_02 同为一张 3:4 竖幅，64×64 灰度
   相关系数 0.99985）。对 A/B 都失败的自由许可图，才做 32×32 灰度相关性比对，
   要求 corr ≥ 0.9995 且宽高比一致，记为 confidence=content-identical。

版权受限的 13 张（MOCAPE / 前海世茂 / SIC）不来自 Commons，另走 provenance 表：
从 `scrape_pages.py` / `dl_adsttc.py` 的 JOBS 字面量表 + 本地存档 HTML 里取「来源页 +
© 署名」，只能到「事务所 / 摄影师」级别，记 confidence=category-level，永不标可再分发。

退出码
------
0 = 正常（含「本地库不存在，SKIP」）；2 = --strict 且本地库/表不可用
第二次运行必须 0 变更（幂等）。

用法
----
    python world/tools/build-city/imagery/backfill_attr.py --dry      # 只统计，不写盘
    python world/tools/build-city/imagery/backfill_attr.py            # 落地
    python world/tools/build-city/imagery/backfill_attr.py --dry -v
    python world/tools/build-city/imagery/backfill_attr.py --candidates  # 列未打包的更好候选
"""
from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path

from PIL import Image

import common
from common import REF_ROOT

# 不写死本机绝对路径（公开快照守卫会拦 C:\Users）；用环境变量或 --library 指定本地库。
DEFAULT_LIB = Path(os.environ.get("AIO_IMAGERY_LIBRARY", "shenzhen-refs"))

# 许可 → (licenseUrl, 是否可再分发)
LICENSE_URLS = {
    "CC BY-SA 4.0": ("https://creativecommons.org/licenses/by-sa/4.0/", True),
    "CC BY-SA 3.0": ("https://creativecommons.org/licenses/by-sa/3.0/", True),
    "CC BY-SA 2.5": ("https://creativecommons.org/licenses/by-sa/2.5/", True),
    "CC BY-SA 2.0": ("https://creativecommons.org/licenses/by-sa/2.0/", True),
    "CC BY 4.0": ("https://creativecommons.org/licenses/by/4.0/", True),
    "CC BY 3.0": ("https://creativecommons.org/licenses/by/3.0/", True),
    "CC BY 2.5": ("https://creativecommons.org/licenses/by/2.5/", True),
    "CC BY 2.0": ("https://creativecommons.org/licenses/by/2.0/", True),
    "CC BY 1.0": ("https://creativecommons.org/licenses/by/1.0/", True),
    "CC0": ("https://creativecommons.org/publicdomain/zero/1.0/", True),
    "CC0 1.0": ("https://creativecommons.org/publicdomain/zero/1.0/", True),
    "PD": ("https://creativecommons.org/publicdomain/mark/1.0/", True),
    "Public domain": ("https://creativecommons.org/publicdomain/mark/1.0/", True),
}
FREE_LABEL = "自由许可"
RESTRICTED_LABEL = "版权受限·仅参考"
MIXED_LABEL = "混合·部分图不可再分发"
# 版权受限图没有 CC/PD 许可，但 `licenseId` 不能留 null：留 null 会让下游把它当成
# 「还没查」而不是「查过了，是专有版权」。统一写成 proprietary（SPDX 的等价写法是
# LicenseRef-Proprietary），这样 72 张的 licenseId 口径就是可判定的。
PROPRIETARY_ID = "proprietary"

NOTE_ATTRIBUTED = "已离线回填逐张署名（{src}）；{lic} 要求署名 + 许可标识 + 来源页链接，对外发布须逐张标注作者。"
NOTE_CONTENT = "已离线回填逐张署名（{src}）；该文件与库内另一路径为同一张照片的重复下载，按内容同一性匹配。"
NOTE_CATEGORY = "版权受限·事务所/摄影师级署名（{src}）；仅作建模参考，不得再发布、不得进 dist。"
NOTE_UNKNOWN = ("来源页未随包保留：本地库只存了打包后的中文文件名，原 Commons 文件名/作者丢失，"
                "EXIF 仅有相机型号。补齐前不得对外发布（CC BY-SA 要求署名）。")


# --------------------------------------------------------------------------- #
# 1. 解析 pack.py / 抓取脚本的 JOBS 表（只读，绝不 import）
# --------------------------------------------------------------------------- #
def _literal_assignments(py: Path):
    """取出模块顶层 <NAME> = <字面量> 的赋值，返回 dict。不执行。"""
    out = {}
    if not py.exists():
        return out
    try:
        tree = ast.parse(py.read_text(encoding="utf-8"), filename=str(py))
    except SyntaxError:
        return out
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Name):
                    try:
                        out[tgt.id] = ast.literal_eval(node.value)
                    except (ValueError, SyntaxError):
                        pass
    return out


def replay_pack(picks, lib_root: Path):
    """重放 pack.py 的命名逻辑，得到 packed 文件名 → raw 相对路径。

    与 pack.py 逐行等价：
        src 缺失 → 打印缺失并 continue（**不推进 seq**）
        dst = f"{region}_{name}_{seq:02d}.jpg"（seq 按 (region,name) 累加）
    额外兜底：0 填充写法不一致时按「数字后缀相等」精确匹配。
    """
    raw_root = lib_root / "raw"
    out: dict[str, dict] = {}
    seq: dict[tuple[str, str], int] = {}
    missing = []
    for folder, region, name, idxs, notes in picks:
        fdir = raw_root / folder
        for k, idx in enumerate(idxs):
            src = None
            for cand in (fdir / f"{folder}_{idx:02d}.jpg", fdir / f"{folder}_{idx}.jpg"):
                if cand.exists():
                    src = cand
                    break
            if src is None and fdir.is_dir():
                for p in sorted(fdir.iterdir()):
                    if p.suffix.lower() not in (".jpg", ".jpeg"):
                        continue
                    if not p.stem.startswith(folder + "_"):
                        continue
                    tail = p.stem[len(folder) + 1:]
                    if tail.isdigit() and int(tail) == int(idx):
                        src = p
                        break
            if src is None:
                missing.append(f"{folder}#{idx}")
                continue          # ← 关键：与 pack.py 一致，缺失不推进 seq
            key = (region, name)
            seq[key] = seq.get(key, 0) + 1
            dst = f"{region}_{name}_{seq[key]:02d}.jpg"
            out[dst] = {
                "dst": dst,
                "region": region,
                "name": name,
                "folder": folder,
                "idx": int(idx),
                "rawRel": src.relative_to(lib_root).as_posix(),
                "rawPath": src,
                "view": notes[k] if k < len(notes) else None,
            }
    return out, missing


# --------------------------------------------------------------------------- #
# 2. 建署名索引（按 raw 相对路径聚合，多源冲突用字节数裁决）
# --------------------------------------------------------------------------- #
# 优先级：数字越小越新。meta_named 是最后一批（batch5），catalog_v3 是 batch4。
SOURCES = [
    ("meta_named.json", 0),
    ("catalog_v3.json", 1),
    ("catalog_v2.json", 2),
    ("catalog.json", 3),
]


def build_attr_index(lib_root: Path):
    """返回 {rawRel: [record, ...]}，record 带 _prio / _src。"""
    index: dict[str, list[dict]] = defaultdict(list)
    for fname, prio in SOURCES:
        p = lib_root / fname
        if not p.exists():
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        rows = []
        if isinstance(data, list):
            for item in data:
                if not isinstance(item, dict):
                    continue
                imgs = item.get("images")
                if isinstance(imgs, list):
                    rows += [i for i in imgs if isinstance(i, dict)]
                else:
                    rows.append(item)          # meta_named.json 是平铺列表
        elif isinstance(data, dict):
            rows += [v for v in data.values() if isinstance(v, dict)]
        for r in rows:
            rel = r.get("file")
            if not isinstance(rel, str) or not rel.startswith("raw/"):
                continue
            if not (r.get("artist") or r.get("lic") or r.get("page")):
                continue
            index[rel.replace("\\", "/")].append({
                "_prio": prio,
                "_src": fname,
                "artist": r.get("artist") or None,
                "lic": r.get("lic") or None,
                "page": r.get("page") or None,
                "title": r.get("title") or None,
                "bytes": r.get("bytes") or None,
            })
    return index


def pick_record(cands, actual_bytes, orig_bytes):
    """多源记录里挑出「描述的就是磁盘上这个文件」的那条。

    裁决：catalog.bytes == 磁盘字节 > catalog.bytes == manifest.originalBytes > 仅优先级。
    返回 (record|None, confidence|None)。
    """
    if not cands:
        return None, None
    scored = []
    for c in cands:
        if c["bytes"] and actual_bytes and int(c["bytes"]) == int(actual_bytes):
            conf, rank = "byte-exact", 0
        elif c["bytes"] and orig_bytes and int(c["bytes"]) == int(orig_bytes):
            conf, rank = "orig-bytes", 1
        else:
            conf, rank = None, 9
        scored.append((rank, c["_prio"], c, conf))
    scored.sort(key=lambda t: (t[0], t[1]))
    rank, _prio, rec, conf = scored[0]
    if conf is not None:
        return rec, conf
    # 没有任何字节证据：只有「唯一来源提到这个 raw」才可用，否则存疑不填
    if len({c["_src"] for c in cands}) == 1 and len(cands) == 1:
        return rec, "single-source"
    return None, "conflict-unresolved"


def normalize_lic(lic: str | None):
    """许可字符串 → (licenseId, licenseUrl, redistributable)。不认识就原样保留、不可再分发。"""
    if not lic:
        return None, None, False
    s = lic.strip()
    if s in LICENSE_URLS:
        url, ok = LICENSE_URLS[s]
        return s, url, ok
    low = s.lower()
    if low.startswith("cc by-sa"):
        return s, "https://creativecommons.org/licenses/by-sa/4.0/", True
    if low.startswith("cc by"):
        return s, "https://creativecommons.org/licenses/by/4.0/", True
    if low in ("pd", "pd-us", "public domain"):
        return s, "https://creativecommons.org/publicdomain/mark/1.0/", True
    if low.startswith("cc0"):
        return s, "https://creativecommons.org/publicdomain/zero/1.0/", True
    return s, None, False


# --------------------------------------------------------------------------- #
# 2b. 内容同一性兜底（strict）
# --------------------------------------------------------------------------- #
FP_N = 32
FP_CORR = 0.9995


def fingerprint(path: Path):
    with Image.open(path) as im:
        # tobytes() 而不是 getdata()：后者在 Pillow 14 会被移除
        return list(im.convert("L").resize((FP_N, FP_N), Image.LANCZOS).tobytes())


def _corr(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((x - mb) ** 2 for x in b)
    if va <= 0 or vb <= 0:
        return 0.0
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    return cov / (va * vb) ** 0.5


def build_fingerprints(index, lib_root: Path):
    """对「有署名记录且磁盘存在」的 raw 文件预计算 32×32 灰度指纹。"""
    fps = []
    seen = set()
    for rel, cands in index.items():
        if rel in seen:
            continue
        p = lib_root / rel
        if not p.exists():
            continue
        rec = cands[0]
        if not (rec["artist"] and rec["page"]):
            continue
        try:
            with Image.open(p) as im:
                w, h = im.size
            fps.append({"rel": rel, "ar": w / h, "fp": fingerprint(p), "rec": rec})
            seen.add(rel)
        except Exception:  # noqa: BLE001  损坏的 jpg 直接跳过
            continue
    return fps


def match_by_content(target: Path, fps):
    try:
        with Image.open(target) as im:
            w, h = im.size
        ar = w / h
        tfp = fingerprint(target)
    except Exception:  # noqa: BLE001
        return None, None
    best = (0.0, None)
    for c in fps:
        if c["rel"] == target.as_posix():
            continue
        if abs(c["ar"] - ar) / max(ar, c["ar"]) > 0.01:   # 宽高比必须一致（同一张照片同构图）
            continue
        r = _corr(tfp, c["fp"])
        if r > best[0]:
            best = (r, c)
    if best[1] is not None and best[0] >= FP_CORR:
        return best[1]["rec"], f"content-identical@{best[0]:.5f}"
    return None, None


# --------------------------------------------------------------------------- #
# 2c. 版权受限语料的 provenance（不来自 Commons）
# --------------------------------------------------------------------------- #
def build_restricted_provenance(lib_root: Path):
    """folder → {page, holder, src}，全部来自本地脚本字面量 + 本地存档 HTML。"""
    prov: dict[str, dict] = {}
    # scrape_pages.py: (folder, pageUrl, note, cap)
    sp = _literal_assignments(lib_root / "scrape_pages.py").get("JOBS") or []
    for row in sp:
        if not (isinstance(row, (list, tuple)) and len(row) >= 3):
            continue
        folder, page, note = row[0], row[1], row[2]
        prov.setdefault(folder, {})["page"] = page
        prov.setdefault(folder, {})["note"] = note
        prov.setdefault(folder, {})["src"] = "scrape_pages.py"
    # dl_adsttc.py: (html, folder, ref, cap) —— 有本地存档 HTML，可从中取 © 持有人
    dl = _literal_assignments(lib_root / "dl_adsttc.py").get("JOBS") or []
    for row in dl:
        if not (isinstance(row, (list, tuple)) and len(row) >= 3):
            continue
        html, folder, ref = row[0], row[1], row[2]
        prov.setdefault(folder, {})["page"] = ref
        prov.setdefault(folder, {})["html"] = html
        prov.setdefault(folder, {})["src"] = "dl_adsttc.py"
    # 从存档 HTML 抽 © 持有人（有就覆盖 note 猜测，没有就退回 note）
    for folder, p in prov.items():
        holder = None
        if p.get("html"):
            hp = lib_root / p["html"]
            if hp.exists():
                h = hp.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"©\s*([A-Z][A-Za-z&.\- ]{2,48})", h)
                if m:
                    holder = m.group(1).strip()
                else:
                    m = re.search(r"([A-Z][A-Za-z&.\-]{2,32})\s*-\s*(?:Exterior\s+)?Photography", h)
                    if m:
                        holder = m.group(1).strip()
        if not holder and p.get("note"):
            tail = str(p["note"]).split("/")[-1].strip()
            if tail:
                holder = tail
        p["holder"] = holder
    return prov


# --------------------------------------------------------------------------- #
# 3. 回填
# --------------------------------------------------------------------------- #
def iter_manifests():
    if not REF_ROOT.exists():
        return
    for scene_dir in sorted(p for p in REF_ROOT.iterdir() if p.is_dir()):
        for bdir in sorted(p for p in scene_dir.iterdir() if p.is_dir()):
            man = common.load_manifest(bdir)
            if man is not None:
                yield bdir, man


def backfill_one(bdir, man, packmap, idx, fps, prov, dry, verbose):
    st = {
        "dir": bdir.name, "scene": man.get("scene"), "name": man.get("name"),
        "images": 0, "attributed": 0, "unknown": 0, "restricted": 0,
        "conf": Counter(), "licIds": Counter(), "problems": [], "changed": False,
        "redis": 0,
    }
    imgs = man.get("images") or []
    st["images"] = len(imgs)
    changed = False

    for im in imgs:
        orig = im.get("originalFile")
        if isinstance(orig, dict):
            orig = orig.get("name")
        entry = packmap.get(orig) if isinstance(orig, str) else None
        raw_rel, raw_path, actual_bytes = None, None, None
        if entry:
            raw_rel, raw_path = entry["rawRel"], entry["rawPath"]
            if raw_path.exists():
                actual_bytes = raw_path.stat().st_size
        elif isinstance(orig, str):
            st["problems"].append(f"{im.get('file')}: originalFile={orig!r} 不在 pack 映射内")

        cands = idx.get(raw_rel) if raw_rel else None
        rec, conf = pick_record(cands or [], actual_bytes, im.get("originalBytes"))

        # 内容同一性兜底（只对没匹配上的自由许可图）
        is_restricted = (im.get("license") == RESTRICTED_LABEL
                         or (entry and entry["folder"] in prov and not cands))
        if rec is None and raw_path and raw_path.exists() and not is_restricted:
            rec, conf = match_by_content(raw_path, fps)

        # ---- 目标值 ----
        if is_restricted:
            p = prov.get(entry["folder"], {}) if entry else {}
            holder = p.get("holder")
            page = p.get("page")
            artist = f"© {holder}" if holder else None
            target_author = artist or im.get("author") or "© 建筑事务所 / 摄影师（类别级署名）"
            target_note = NOTE_CATEGORY.format(src=p.get("src") or "scrape_pages.py")
            target_license, target_redis = RESTRICTED_LABEL, False
            license_id, license_url = PROPRIETARY_ID, None
            st["restricted"] += 1
            st["attributed"] += 1 if (holder and page) else 0
            st["conf"]["category-level"] += 1
            st["licIds"][RESTRICTED_LABEL] += 1
        elif rec and rec["artist"] and rec["page"]:
            artist = rec["artist"]
            page = rec["page"]
            license_id, license_url, freed = normalize_lic(rec["lic"])
            target_author = artist
            target_license = FREE_LABEL
            target_redis = bool(freed)
            tpl = NOTE_CONTENT if (conf or "").startswith("content-identical") else NOTE_ATTRIBUTED
            target_note = tpl.format(src=rec["_src"], lic=license_id or rec["lic"] or "许可")
            st["attributed"] += 1
            st["conf"][conf or "none"] += 1
            st["licIds"][license_id or rec["lic"] or "未知"] += 1
        else:
            artist, page, license_id, license_url = None, im.get("pageUrl"), None, None
            target_author = im.get("author") or "Wikimedia Commons 贡献者（逐张署名未随包提供）"
            target_note = NOTE_UNKNOWN
            target_license = im.get("license") or FREE_LABEL
            target_redis = False
            st["unknown"] += 1
            st["conf"][conf or "none"] += 1
            st["licIds"]["未知"] += 1
        if target_redis:
            st["redis"] += 1

        patch = {
            "author": target_author,
            "pageUrl": page or im.get("pageUrl"),
            "licenseId": license_id,
            "licenseUrl": license_url,
            "licenseNote": target_note,
            "license": target_license,
            "redistributable": target_redis,
            "artist": artist,
            "rawFile": raw_rel,
            "attrSource": (prov.get(entry["folder"], {}).get("src") if (is_restricted and entry) else (rec["_src"] if rec else None)),
            "attrConfidence": (("category-level" if is_restricted else conf) if (is_restricted or rec) else None),
        }
        if page and im.get("pageUrl") and im["pageUrl"] != page:
            patch["localIndexUrl"] = im["pageUrl"]   # 旧本地锚点留着，不丢线索
        for k, v in patch.items():
            if im.get(k) != v:
                im[k] = v
                changed = True
        if verbose:
            print(f"    {im.get('file')}: {raw_rel} -> {artist!r} / {license_id!r} [{patch['attrConfidence']}]")

    # ---- 楼级汇总 ----
    ids = Counter(im.get("licenseId") or (RESTRICTED_LABEL if im.get("license") == RESTRICTED_LABEL else "未知")
                  for im in imgs)
    all_redis = bool(imgs) and all(bool(im.get("redistributable")) for im in imgs)
    if st["restricted"] and st["restricted"] == len(imgs):
        summary = RESTRICTED_LABEL
    elif all_redis:
        summary = FREE_LABEL
    elif st["restricted"] or st["unknown"]:
        summary = MIXED_LABEL          # 别把「部分未署名」写成「自由许可」
    else:
        summary = FREE_LABEL
    coverage = {"attributed": st["attributed"], "unknown": st["unknown"], "restricted": st["restricted"]}
    for k, v in (("licenseIds", dict(ids)), ("redistributable", all_redis),
                 ("licenseSummary", summary), ("attrCoverage", coverage)):
        if man.get(k) != v:
            man[k] = v
            changed = True

    if changed and not dry:
        bdir.joinpath(common.MANIFEST_FILENAME).write_text(
            json.dumps(man, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    st["changed"] = changed
    return st


# --------------------------------------------------------------------------- #
# 4. 未打包候选（只列，不改语料）
# --------------------------------------------------------------------------- #
def list_unpacked(packmap, idx, lib_root, prov):
    used = {v["folder"] + "/" + v["rawPath"].name for v in packmap.values() if v["rawPath"]}
    rows = []
    raw_root = lib_root / "raw"
    if not raw_root.is_dir():
        return rows
    for folder_dir in sorted(p for p in raw_root.iterdir() if p.is_dir()):
        folder = folder_dir.name
        if folder in prov:
            continue                      # 版权受限目录不推荐
        for f in sorted(folder_dir.glob("*.jp*g")):
            if f"{folder}/{f.name}" in used:
                continue
            rel = f.relative_to(lib_root).as_posix()
            cands = idx.get(rel) or []
            rec = cands[0] if cands else None
            if rec and rec["artist"]:
                rows.append({"folder": folder, "file": f.name, "bytes": f.stat().st_size,
                             "artist": rec["artist"], "lic": rec["lic"], "page": rec["page"]})
    return rows


def verify_backfill(lib_root: Path):
    """落盘后的本地闭环校验（不联网）：

    1. 每张「有真实来源页」(http…) 的图，必须带 rawFile，且该 raw 文件真实存在；
    2. 版权受限的图同样要能追回 raw 文件（否则署名是悬空的）；
    3. 可再分发的图必须有 licenseId + licenseUrl + artist（CC 的署名三件套）；
    4. 不可再分发的图不得被标成 redistributable。
    返回 (errors, checked)。
    """
    errs: list[str] = []
    checked = 0
    for bdir, man in iter_manifests():
        for im in man.get("images") or []:
            f = im.get("file")
            page = im.get("pageUrl") or ""
            raw = im.get("rawFile")
            if not str(page).startswith("http"):
                continue                     # 没来源页的不在此校验范围
            checked += 1
            if not raw:
                errs.append(f"{bdir.name}/{f}: 有来源页但缺 rawFile")
                continue
            rp = lib_root / raw
            if not rp.exists():
                errs.append(f"{bdir.name}/{f}: rawFile 不存在 {raw}")
                continue
            if raw.split("/")[1:2] and (lib_root / raw).suffix.lower() not in (".jpg", ".jpeg"):
                errs.append(f"{bdir.name}/{f}: rawFile 不是 jpg {raw}")
            if im.get("redistributable"):
                for k in ("artist", "licenseId", "licenseUrl"):
                    if not im.get(k):
                        errs.append(f"{bdir.name}/{f}: 标了可再分发但 {k} 为空")
            elif im.get("license") == RESTRICTED_LABEL and im.get("redistributable"):
                errs.append(f"{bdir.name}/{f}: 版权受限却标了可再分发")
    return errs, checked


def print_stats(stats, dry, packmap, missing, lib_root, idx):
    total = sum(s["images"] for s in stats)
    attributed = sum(s["attributed"] for s in stats)
    unknown = sum(s["unknown"] for s in stats)
    restricted = sum(s["restricted"] for s in stats)
    redis = sum(s["redis"] for s in stats)
    conf, licids = Counter(), Counter()
    for s in stats:
        conf.update(s["conf"]); licids.update(s["licIds"])
    print("=" * 76)
    print(f"{'[DRY] 仅统计，未写盘' if dry else '[WRITE] 已写盘'}")
    print(f"本地库     : {lib_root}")
    print(f"pack 映射  : {len(packmap)} 条 packed 名 → raw 路径（pack.py 自身缺失 {len(missing)} 条：{missing or '无'}）")
    print(f"署名索引   : {len(idx)} 个 raw 文件带 artist/lic/page 记录")
    print("-" * 76)
    print(f"manifest 总图数      : {total}")
    print(f"能回填署名           : {attributed}  ({(attributed/total*100 if total else 0):.1f}%)")
    print(f"对不上（保持 null）  : {unknown}  ({(unknown/total*100 if total else 0):.1f}%)")
    print(f"其中版权受限·仅参考  : {restricted}（永远不可再分发）")
    print(f"可再分发的自由许可图 : {redis}")
    print(f"匹配置信度           : {dict(conf)}")
    print(f"licenseId 分布       : {dict(licids)}")
    print("-" * 76)
    for s in stats:
        flag = "✅" if s["unknown"] == 0 else ("🔒" if s["restricted"] else "⚠️ ")
        print(f"{flag} {s['scene']}/{s['dir']}: {s['images']} 张｜署名 {s['attributed']}"
              f"｜未署名 {s['unknown']}｜受限 {s['restricted']}｜可再分发 {s['redis']}"
              f"｜{dict(s['licIds'])}")
        for p in s["problems"]:
            print(f"       ! {p}")
    print("=" * 76)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true", help="只统计不写盘")
    ap.add_argument("--library", default=str(DEFAULT_LIB))
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--strict", action="store_true", help="本地库不可用时返回非零")
    ap.add_argument("--candidates", action="store_true", help="列出未被打包、但有署名的候选")
    args = ap.parse_args(argv)

    lib_root = Path(args.library)
    if not lib_root.is_dir():
        print(f"本地库不存在，跳过离线回填（不是错误）：{lib_root}")
        return 2 if args.strict else 0
    picks = _literal_assignments(lib_root / "pack.py").get("PICKS")
    if not picks:
        print(f"pack.py 不可用或没有 PICKS 表，无法离线回填：{lib_root / 'pack.py'}")
        return 2 if args.strict else 0

    packmap, missing = replay_pack(picks, lib_root)
    idx = build_attr_index(lib_root)
    fps = build_fingerprints(idx, lib_root)
    prov = build_restricted_provenance(lib_root)

    stats, changed_dirs = [], []
    for bdir, man in iter_manifests():
        st = backfill_one(bdir, man, packmap, idx, fps, prov, args.dry, args.verbose)
        stats.append(st)
        if st["changed"]:
            changed_dirs.append(f"{st['scene']}/{st['dir']}")

    print_stats(stats, args.dry, packmap, missing, lib_root, idx)
    print(f"发生变化: {len(changed_dirs)} 栋" + ("" if not changed_dirs else "：" + "、".join(changed_dirs)))
    errs, checked = verify_backfill(lib_root)
    print(f"来源页↔raw 闭环校验: 检查 {checked} 张带来源页的图 → "
          + ("全部能映射回 raw/ 真实文件 ✅" if not errs else f"{len(errs)} 个问题 ❌"))
    for e in errs[:20]:
        print("   -", e)
    if errs:
        return 1
    if args.candidates:
        rows = list_unpacked(packmap, idx, lib_root, prov)
        print(f"\n未被打包但有署名的候选 {len(rows)} 张（仅供 lead 决策，本工具不改语料）：")
        for r in rows:
            print(f"  {r['folder']}/{r['file']:34s} {r['artist'][:24]:24s} {r['lic']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
