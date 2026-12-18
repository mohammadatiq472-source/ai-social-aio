# -*- coding: utf-8 -*-
"""Batch baker for distributable L2 ground POI assets (`world/assets/city/ground-l2/*.json`).

Fetches/reuses open-license OSM + Wikidata L2 inputs under `tmp/poi-pilot/`,
runs `solve_ground` with `forbid_commercial=True`, verifies zero commercial
license leakage, writes compact deterministic JSONs to
`world/assets/city/ground-l2/<scene>.json`, and runs `verify-ground-poi.py`
on every generated file.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
WORLD_DIR = BUILD_CITY_DIR.parent.parent
REPO_ROOT = WORLD_DIR.parent

if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

from poi import schema, solve_ground  # noqa: E402

DEFAULT_SCENES: tuple[str, ...] = (
    "futian",
    "chaozhou",
    "nanshan",
    "guangzhou",
    "macau",
    "zhaoqing",
)

PILOT_DIR = REPO_ROOT / "tmp" / "poi-pilot"
OUTPUT_DIR = WORLD_DIR / "assets" / "city" / "ground-l2"
VERIFY_SCRIPT = REPO_ROOT / "scripts" / "verify" / "verify-ground-poi.py"
FETCH_OSM_SCRIPT = HERE / "fetch_osm_poi.py"
FETCH_WIKIDATA_SCRIPT = HERE / "fetch_wikidata_archways.py"

CONTRACT_KEYS: tuple[str, ...] = (
    "version",
    "scene",
    "bounds",
    "corridorRadiusM",
    "stats",
    "licenseAudit",
    "archways",
    "groundShops",
    "directoryBoards",
    "towerInferences",
    "streetSigns",
    "houseNumbers",
)


def _repo_rel_posix(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT.resolve()).as_posix()
    except ValueError:
        try:
            rel = os.path.relpath(os.path.abspath(path), os.path.abspath(REPO_ROOT))
            if not rel.startswith(".."):
                return rel.replace("\\", "/")
        except ValueError:
            pass
        return path.as_posix()


def _run_subprocess(cmd: list[str], timeout_s: int = 420) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_s,
    )


def ensure_wikidata_archways(wiki_path: Path, refresh: bool) -> str:
    if wiki_path.is_file() and not refresh:
        return "reused"
    proc = _run_subprocess(
        [sys.executable, str(FETCH_WIKIDATA_SCRIPT), "--out", str(wiki_path)],
        timeout_s=180,
    )
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise RuntimeError(f"Wikidata fetch failed: {msg}")
    return "fetched"


def ensure_scene_osm_poi(
    scene: str,
    osm_path: Path,
    refresh: bool,
    fallback_radius_m: float,
) -> tuple[str, str | None]:
    """Ensure `<scene>-osm-poi.json` exists; try full bbox first, then --radius-m fallback."""
    if osm_path.is_file() and not refresh:
        return "reused", None

    full_cmd = [
        sys.executable,
        str(FETCH_OSM_SCRIPT),
        "--scene",
        scene,
        "--out",
        str(osm_path),
    ]
    full_err: str | None = None
    try:
        proc = _run_subprocess(full_cmd, timeout_s=420)
        if proc.returncode == 0 and osm_path.is_file():
            return "full_bbox", None
        full_err = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
    except subprocess.TimeoutExpired as exc:
        full_err = f"full_bbox timeout after {exc.timeout}s"

    # Fallback to core radius around scene origin
    radius_arg = str(int(fallback_radius_m)) if float(fallback_radius_m).is_integer() else str(fallback_radius_m)
    fb_cmd = [
        sys.executable,
        str(FETCH_OSM_SCRIPT),
        "--scene",
        scene,
        "--radius-m",
        radius_arg,
        "--out",
        str(osm_path),
    ]
    try:
        fb_proc = _run_subprocess(fb_cmd, timeout_s=360)
        if fb_proc.returncode == 0 and osm_path.is_file():
            return f"fallback_radius_{radius_arg}m", full_err
        fb_err = (fb_proc.stderr or fb_proc.stdout or f"exit {fb_proc.returncode}").strip()
    except subprocess.TimeoutExpired as exc:
        fb_err = f"fallback timeout after {exc.timeout}s"

    raise RuntimeError(f"full_bbox failed ({full_err}); fallback({radius_arg}m) failed ({fb_err})")


def _assert_distributable(result: dict[str, Any], scene: str) -> None:
    audit = result.get("licenseAudit") or {}
    if audit.get("distributable") is not True or audit.get("hasNonDistributable"):
        raise PermissionError(
            f"Scene {scene!r} failed distributable license check: {audit}"
        )
    non_dist = set(schema.NON_DISTRIBUTABLE_LICENSES)
    for lic in audit.get("licenses") or []:
        if lic in non_dist:
            raise PermissionError(f"Scene {scene!r} has non-distributable license: {lic!r}")


def _compact_contract_doc(result: dict[str, Any]) -> dict[str, Any]:
    doc: dict[str, Any] = {}
    for key in CONTRACT_KEYS:
        if key not in result:
            raise KeyError(f"Missing contract key {key!r} in solved result")
        doc[key] = result[key]
    stats = dict(doc["stats"])
    if isinstance(stats.get("inputFiles"), list):
        stats["inputFiles"] = [_repo_rel_posix(Path(p)) for p in stats["inputFiles"]]
    doc["stats"] = stats
    return doc


def bake_scene(
    scene: str,
    wiki_path: Path,
    refresh: bool,
    fallback_radius_m: float,
    min_shops: int = 1,
    min_street_signs: int = 1,
) -> dict[str, Any]:
    osm_path = PILOT_DIR / f"{scene}-osm-poi.json"
    tmp_solved_path = PILOT_DIR / f"{scene}-ground-l2.json"
    final_path = OUTPUT_DIR / f"{scene}.json"

    fetch_mode, fallback_reason = ensure_scene_osm_poi(
        scene=scene,
        osm_path=osm_path,
        refresh=refresh,
        fallback_radius_m=fallback_radius_m,
    )

    result = solve_ground.solve_ground(
        scene_name=scene,
        input_paths=[osm_path, wiki_path],
        output_path=tmp_solved_path,
        forbid_commercial=True,
    )
    _assert_distributable(result, scene)

    compact_doc = _compact_contract_doc(result)
    final_path.parent.mkdir(parents=True, exist_ok=True)
    final_text = json.dumps(compact_doc, ensure_ascii=False, separators=(",", ":")) + "\n"
    with final_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(final_text)

    verify_proc = _run_subprocess(
        [
            sys.executable,
            str(VERIFY_SCRIPT),
            "--input",
            str(final_path),
            "--scene",
            scene,
            "--min-shops",
            str(min_shops),
            "--min-street-signs",
            str(min_street_signs),
        ],
        timeout_s=120,
    )
    verify_out = (verify_proc.stdout or "").strip()
    verify_err = (verify_proc.stderr or "").strip()
    if verify_proc.returncode != 0:
        raise RuntimeError(
            f"verify-ground-poi failed for {scene}: {verify_err or verify_out}"
        )

    st = compact_doc["stats"]
    named_shop_count = sum(1 for s in compact_doc["groundShops"] if (s.get("name") or "").strip())
    return {
        "scene": scene,
        "file": _repo_rel_posix(final_path),
        "bytes": final_path.stat().st_size,
        "fetchMode": fetch_mode,
        "fallbackReason": fallback_reason,
        "groundShopCount": st["groundShopCount"],
        "namedGroundShopCount": named_shop_count,
        "directoryBoardCount": st["directoryBoardCount"],
        "directoryEntryCount": st["directoryEntryCount"],
        "archwayCount": st["archwayCount"],
        "crossRoadArchwayCount": st["crossRoadArchwayCount"],
        "plazaArchwayCount": st["plazaArchwayCount"],
        "towerInferenceCount": st["towerInferenceCount"],
        "streetSignCount": st.get("streetSignCount", len(compact_doc.get("streetSigns") or [])),
        "houseNumberCount": st.get("houseNumberCount", len(compact_doc.get("houseNumbers") or [])),
        "matchedRatio": st["matchedRatio"],
        "skippedUnnamedEntrances": st["skippedUnnamedEntrances"],
        "licenseCounts": compact_doc["licenseAudit"]["licenseCounts"],
        "verifyOutput": verify_out,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Bake open-source distributable L2 ground POI assets for multiple cities."
    )
    parser.add_argument(
        "--scenes",
        nargs="+",
        default=list(DEFAULT_SCENES),
        help="Target scenes (default: futian chaozhou nanshan guangzhou macau zhaoqing)",
    )
    parser.add_argument(
        "--refresh",
        action="store_true",
        default=False,
        help="Force re-fetching OSM/Wikidata inputs even if cached in tmp/poi-pilot/",
    )
    parser.add_argument(
        "--fallback-radius-m",
        type=float,
        default=3000.0,
        help="Radius (m) around origin to retry if full-bbox Overpass fetch fails (default: 3000)",
    )
    parser.add_argument(
        "--min-shops",
        type=int,
        default=1,
        help="Minimum groundShops count passed to verify-ground-poi (default: 1)",
    )
    parser.add_argument(
        "--min-street-signs",
        type=int,
        default=1,
        help="Minimum streetSigns count passed to verify-ground-poi (default: 1)",
    )
    parser.add_argument(
        "--sleep-s",
        type=float,
        default=1.5,
        help="Seconds to sleep between consecutive scenes to avoid Overpass 429 (default: 1.5)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    PILOT_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    wiki_path = PILOT_DIR / "gd-wikidata-archways.json"
    try:
        wiki_mode = ensure_wikidata_archways(wiki_path, refresh=args.refresh)
        print(f"[WIKIDATA] {wiki_mode}: {_repo_rel_posix(wiki_path)}")
    except Exception as exc:
        print(f"[ERROR] Wikidata step failed: {exc}", file=sys.stderr)
        return 1

    summaries: list[dict[str, Any]] = []
    failures: list[dict[str, str]] = []

    for idx, scene in enumerate(args.scenes):
        if idx > 0 and args.sleep_s > 0:
            time.sleep(args.sleep_s)
        print(f"[BAKE] starting scene={scene} ...", flush=True)
        try:
            summary = bake_scene(
                scene=scene,
                wiki_path=wiki_path,
                refresh=args.refresh,
                fallback_radius_m=args.fallback_radius_m,
                min_shops=args.min_shops,
                min_street_signs=args.min_street_signs,
            )
            summaries.append(summary)
            print(f"[OK] {summary['verifyOutput']}", flush=True)
            if summary["fallbackReason"]:
                print(
                    f"[WARN] scene={scene} used {summary['fetchMode']} after full_bbox error: "
                    f"{summary['fallbackReason']}",
                    flush=True,
                )
        except Exception as exc:
            failures.append({"scene": scene, "error": str(exc)})
            print(f"[FAIL] scene={scene}: {exc}", file=sys.stderr, flush=True)

    print("\n=== L2 Ground Bake Summary ===")
    print(json.dumps({"ok": summaries, "failed": failures}, ensure_ascii=False, indent=2))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
