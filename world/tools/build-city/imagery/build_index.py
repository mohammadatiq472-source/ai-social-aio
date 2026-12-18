#!/usr/bin/env python3
"""汇总 reference/ 成 index.json。

`buildings[]` 每项字段是 landmark-shape agent 直接消费的契约，**字段名不要改**：
    buildingId / name / scene / imageCount / bestImage / hasLocalRefs / licenseMix
额外带 `dir`（相对 world/ 的目录，方便直接读图）与 `sources`（用了哪些来源）。

用法：
    python world/tools/build-city/imagery/build_index.py
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
from pathlib import Path

import common
from common import INDEX_FILENAME, REF_ROOT, WORLD_DIR, write_json


def _now() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def collect() -> tuple[list[dict], dict]:
    buildings: list[dict] = []
    scenes: dict[str, dict] = {}
    if not REF_ROOT.exists():
        return buildings, scenes
    for sdir in sorted(p for p in REF_ROOT.iterdir() if p.is_dir()):
        scene = sdir.name
        stat = {
            "buildings": 0,
            "images": 0,
            "bytes": 0,
            "withBuildingId": 0,
            "licenseMix": {},
            "sources": {},
        }
        for bdir in sorted(p for p in sdir.iterdir() if p.is_dir()):
            man = common.load_manifest(bdir)
            if not man:
                continue
            imgs = man.get("images") or []
            if not imgs:
                continue
            best = next((i["file"] for i in imgs if i.get("best")), imgs[0]["file"])
            license_mix: dict[str, int] = {}
            sources: dict[str, int] = {}
            for i in imgs:
                lic = i.get("license") or "unknown"
                license_mix[lic] = license_mix.get(lic, 0) + 1
                src = (i.get("method") or i.get("origin") or "unknown").split(":")[0]
                sources[src] = sources.get(src, 0) + 1
                stat["licenseMix"][lic] = stat["licenseMix"].get(lic, 0) + 1
                stat["sources"][src] = stat["sources"].get(src, 0) + 1
            nbytes = sum(i.get("bytes", 0) for i in imgs)
            entry = {
                "buildingId": man.get("buildingId"),
                "name": man.get("name"),
                "scene": man.get("scene") or scene,
                "imageCount": len(imgs),
                "bestImage": f"{bdir.relative_to(WORLD_DIR).as_posix()}/{best}",
                "hasLocalRefs": any(str(i.get("origin", "")).startswith("local:") for i in imgs),
                "licenseMix": license_mix,
                "dir": bdir.relative_to(WORLD_DIR).as_posix(),
                "sources": sorted(sources),
                "bytes": nbytes,
            }
            buildings.append(entry)
            stat["buildings"] += 1
            stat["images"] += len(imgs)
            stat["bytes"] += nbytes
            if man.get("buildingId"):
                stat["withBuildingId"] += 1
        scenes[scene] = stat
    buildings.sort(key=lambda e: (e["scene"], e["name"] or ""))
    return buildings, scenes


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=REF_ROOT / INDEX_FILENAME)
    args = ap.parse_args(argv)

    buildings, scenes = collect()
    total_imgs = sum(e["imageCount"] for e in buildings)
    total_bytes = sum(e["bytes"] for e in buildings)
    total_lic: dict[str, int] = {}
    for s in scenes.values():
        for k, v in s["licenseMix"].items():
            total_lic[k] = total_lic.get(k, 0) + v
    data = {
        "version": 1,
        "generatedAt": _now(),
        "generatedBy": "world/tools/build-city/imagery/build_index.py",
        "note": "参考图仅供取色/形体核对/验收对照；版权受限的图不得再发布，也不得打进 world/public 或 dist。",
        "totals": {
            "buildings": len(buildings),
            "images": total_imgs,
            "bytes": total_bytes,
            "licenseMix": total_lic,
        },
        "scenes": scenes,
        "buildings": buildings,
    }
    write_json(args.out, data)
    for scene, st in sorted(scenes.items()):
        print(f"{scene}: {st['buildings']} 栋 / {st['images']} 张 / {st['bytes'] / 1024:.0f}KB "
              f"(已绑 buildingId {st['withBuildingId']}) {st['licenseMix']}")
    print(f"总计: {len(buildings)} 栋 / {total_imgs} 张 / {total_bytes / 1024:.0f}KB -> {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
