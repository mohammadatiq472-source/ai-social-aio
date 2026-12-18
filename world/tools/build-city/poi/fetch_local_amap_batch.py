# -*- coding: utf-8 -*-
"""Resumable 32-city local AMap POI fetcher & L2 ground solver.

Security & compliance:
- API key is read ONLY from `os.environ.get("AMAP_KEY")` and NEVER written to any
  file, summary, or stdout/stderr.
- All outputs stay strictly inside `world/tools/build-city/local-poi/` (gitignored)
  and NEVER touch `world/assets/city/ground-l2/`.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
WORLD_DIR = BUILD_CITY_DIR.parent.parent
REPO_ROOT = WORLD_DIR.parent
LOCAL_POI_DIR = BUILD_CITY_DIR / "local-poi"
PILOT_DIR = REPO_ROOT / "tmp" / "poi-pilot"
VERIFY_SCRIPT = REPO_ROOT / "scripts" / "verify" / "verify-ground-poi.py"
META_PATH = LOCAL_POI_DIR / "_meta.json"
SUMMARY_PATH = LOCAL_POI_DIR / "_batch_summary.json"

if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

import build_city  # noqa: E402
from poi import fetch_local_commercial as flc  # noqa: E402
from poi import schema, solve_ground  # noqa: E402

ORDERED_32_CITIES: tuple[str, ...] = (
    "futian",
    "chaozhou",
    "guangzhou",
    "nanshan",
    "foshan",
    "dongguan",
    "zhuhai",
    "zhongshan",
    "huizhou",
    "shantou",
    "zhaoqing",
    "jiangmen",
    "zhanjiang",
    "maoming",
    "meizhou",
    "shaoguan",
    "qingyuan",
    "heyuan",
    "shanwei",
    "yangjiang",
    "jieyang",
    "yunfu",
    "luohu",
    "baoan",
    "longgang",
    "longhua",
    "qianhai",
    "shenzhen-central",
    "nanshan-wide",
    "baoan-pilot",
    "macau",
    "hongkong",
)

QUOTA_INFOCODES = frozenset({"10003", "10004", "10044"})
_RE_INFOCODE = re.compile(r"infocode=([0-9]+)")

DENSIFY_EXCLUDED_SCENES: frozenset[str] = frozenset({"macau", "hongkong"})
DENSIFY_WAVE1_SCENES: tuple[str, ...] = (
    "zhuhai",
    "guangzhou",
    "foshan",
    "dongguan",
    "zhongshan",
    "jiangmen",
    "huizhou",
)
# Verified against local-poi/_meta.json: all 15 mainland cities still at radiusM=1000.0
DENSIFY_WAVE2_SCENES: tuple[str, ...] = (
    "zhanjiang",
    "maoming",
    "meizhou",
    "shaoguan",
    "qingyuan",
    "heyuan",
    "shanwei",
    "yangjiang",
    "jieyang",
    "yunfu",
    "longgang",
    "longhua",
    "qianhai",
    "nanshan-wide",
    "baoan-pilot",
)
DENSIFY_DEFAULT_RADIUS_M = 2500.0
DENSIFY_DEFAULT_GRID_M = 500.0
DENSIFY_DEFAULT_MAX_PAGES = 3
DENSIFY_DEDUP_FACTOR = 0.65
DENSIFY_DAILY_CALL_LIMIT = 15000
DENSIFY_WAVE_SPLIT_THRESHOLD = 12000


def _redact(text: str, key: str) -> str:
    return text.replace(key, "***REDACTED***") if key else text


def _is_quota_error(exc: Exception) -> str | None:
    m = _RE_INFOCODE.search(str(exc))
    if m and m.group(1) in QUOTA_INFOCODES:
        return m.group(1)
    return None


def _load_meta() -> dict[str, Any]:
    if not META_PATH.is_file():
        return {}
    try:
        data = json.loads(META_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_meta(meta: dict[str, Any]) -> None:
    LOCAL_POI_DIR.mkdir(parents=True, exist_ok=True)
    with META_PATH.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(meta, ensure_ascii=False, indent=2) + "\n")


def _scene_asset_exists(scene: str) -> bool:
    return (
        (solve_ground.ASSETS_CITY_DIR / f"{scene}.json").is_file()
        or (solve_ground.ASSETS_CITY_DIR / scene / "index.json").is_file()
    )


def _count_existing_amap_records(amap_path: Path) -> int:
    try:
        doc = json.loads(amap_path.read_text(encoding="utf-8"))
        return len(doc.get("records") or [])
    except Exception:
        return 0


def _centers_match(prev_centers: Any, target_centers: list[tuple[float, float, float]]) -> bool:
    if not isinstance(prev_centers, list) or len(prev_centers) != len(target_centers):
        return False
    for prev, tgt in zip(prev_centers, target_centers):
        if not isinstance(prev, (list, tuple)) or len(prev) < 2:
            return False
        plon, plat = float(prev[0]), float(prev[1])
        prad = float(prev[2]) if len(prev) >= 3 else 0.0
        if abs(plon - tgt[0]) > 1e-4 or abs(plat - tgt[1]) > 1e-4:
            return False
        if prad > 0 and prad + 1e-6 < tgt[2]:
            return False
    return True


def _resolve_scene_scan_spec(
    scene: str,
    profile: str,
    radius_m: float,
    grid_m: float,
    dedup_factor: float,
    explicit_radius: bool = False,
) -> dict[str, Any]:
    if profile == "densify":
        centers = flc.resolve_amap_centers(
            scene,
            radius_m,
            multi_center=True,
            use_preset_radius=not explicit_radius,
        )
        wave = 1 if scene in DENSIFY_WAVE1_SCENES else (2 if scene in DENSIFY_WAVE2_SCENES else 1)
    else:
        centers = flc.resolve_amap_centers(scene, radius_m, multi_center=False)
        wave = None
    eff_radius = max(float(c[2]) for c in centers)
    return {
        "centers": centers,
        "radiusM": eff_radius,
        "gridM": float(grid_m),
        "dedupFactor": float(dedup_factor),
        "wave": wave,
    }


def _should_fetch_amap(
    scene: str,
    amap_path: Path,
    meta: dict[str, Any],
    target_radius_m: float,
    upgrade_small: bool,
    force: bool,
    *,
    profile: str = "default",
    target_grid_m: float = 350.0,
    target_centers: list[tuple[float, float, float]] | None = None,
) -> tuple[bool, str]:
    if force:
        return True, "forced"
    if not amap_path.is_file():
        return True, "missing"
    entry = meta.get(scene)
    if profile == "densify":
        if not isinstance(entry, dict):
            return True, "densify_no_meta"
        prev_radius = float(entry.get("radiusM") or 0.0)
        prev_grid = float(entry.get("gridM") or 0.0)
        if prev_radius + 1e-6 < target_radius_m:
            return True, f"upgrade_radius_{prev_radius}m_to_{target_radius_m}m"
        if target_centers and len(target_centers) > 1:
            prev_centers = entry.get("centers")
            if not _centers_match(prev_centers, target_centers):
                return True, f"densify_multi_center_{len(target_centers)}"
        elif target_centers and scene in flc.CALIBRATED_AMAP_ORIGINS:
            if not _centers_match(entry.get("centers"), target_centers):
                return True, "densify_calibrated_centers"
        if prev_grid <= 0.0 or prev_grid - 1e-6 > target_grid_m:
            return True, f"densify_grid_{prev_grid}m_to_{target_grid_m}m"
        return False, "reused"

    if upgrade_small:
        existing_count = _count_existing_amap_records(amap_path)
        if not isinstance(entry, dict):
            return True, "upgrade_no_meta"
        prev_radius = float(entry.get("radiusM") or 0.0)
        if prev_radius + 1e-6 < target_radius_m:
            return True, f"upgrade_radius_{prev_radius}m_to_{target_radius_m}m"
        if existing_count < 100 and prev_radius + 1e-6 < target_radius_m:
            return True, "upgrade_small_count"
    return False, "reused"


def _fetch_amap_scene(
    scene: str,
    amap_path: Path,
    radius_m: float,
    grid_m: float,
    max_pages: int,
    key: str,
    *,
    scan_centers: list[tuple[float, float, float]] | None = None,
    dedup_factor: float = DENSIFY_DEDUP_FACTOR,
    profile: str = "default",
    wave: int | None = None,
) -> dict[str, Any]:
    if scan_centers is None:
        origin = flc.resolve_amap_origin(scene)
        scan_centers = [(origin[0], origin[1], float(radius_m))]

    grid_points, raw_grid_cells = flc.build_multi_grid_centers(
        scan_centers, grid_m, dedup_factor=dedup_factor
    )
    cell_radius_m = max(50, math.ceil(grid_m * math.sqrt(2.0) / 2.0))
    snapshot = _dt.date.today().isoformat()

    # Incremental merge: load existing <scene>-amap.json records by id first so old cached POIs are never lost.
    by_id: dict[str, dict[str, Any]] = flc.load_existing_records_by_id(amap_path)
    previous_count = len(by_id)

    for lon, lat in grid_points:
        raw_items = flc._fetch_amap_cell(lon, lat, cell_radius_m, key, max_pages=max_pages)
        for item in raw_items:
            rec = flc._normalize_provider_item("amap", item, snapshot)
            if rec is not None:
                by_id[rec["id"]] = rec

    records = [by_id[k] for k in sorted(by_id)]
    doc = schema.build_l2_document(
        scene=scene,
        source="amap",
        license_name="LOCAL_NON_DISTRIBUTABLE",
        records=records,
        snapshot=snapshot,
    )
    amap_path.parent.mkdir(parents=True, exist_ok=True)
    with amap_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    return {
        "profile": profile,
        "wave": wave,
        "centers": [[round(float(c[0]), 6), round(float(c[1]), 6), float(c[2])] for c in scan_centers],
        "radiusM": max(float(c[2]) for c in scan_centers),
        "gridM": grid_m,
        "dedupFactor": dedup_factor,
        "maxPages": max_pages,
        "rawGridCells": raw_grid_cells,
        "gridCells": len(grid_points),
        "previousRecordCount": previous_count,
        "recordCount": len(records),
        "snapshot": snapshot,
    }


def _collect_inputs(scene: str, amap_path: Path) -> list[Path]:
    inputs: list[Path] = []
    osm_path = PILOT_DIR / f"{scene}-osm-poi.json"
    if osm_path.is_file():
        inputs.append(osm_path)
    wiki_path = PILOT_DIR / "gd-wikidata-archways.json"
    if wiki_path.is_file():
        inputs.append(wiki_path)
    inputs.append(amap_path)
    return inputs


def _verify_ground_l2(scene: str, ground_l2_path: Path) -> str:
    proc = subprocess.run(
        [
            sys.executable,
            str(VERIFY_SCRIPT),
            "--input",
            str(ground_l2_path),
            "--scene",
            scene,
            "--allow-commercial",
        ],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
    )
    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    if proc.returncode != 0:
        raise RuntimeError(f"verify-ground-poi failed for {scene}: {err or out}")
    return out


def _build_city_summary(
    scene: str,
    fetch_reason: str,
    amap_records: int,
    solved_doc: dict[str, Any],
    verify_out: str,
) -> dict[str, Any]:
    st = solved_doc["stats"]
    return {
        "scene": scene,
        "fetchAction": fetch_reason,
        "amapRecordCount": amap_records,
        "groundShops": st["groundShopCount"],
        "directoryBoards": st["directoryBoardCount"],
        "directoryEntries": st.get("directoryEntryCount", 0),
        "archways": st["archwayCount"],
        "streetSigns": st.get("streetSignCount", len(solved_doc.get("streetSigns") or [])),
        "houseNumbers": st.get("houseNumberCount", len(solved_doc.get("houseNumbers") or [])),
        "towerInferences": st["towerInferenceCount"],
        "matchedRatio": st.get("matchedRatio"),
        "verify": verify_out,
    }


def _default_scenes() -> list[str]:
    known = set(build_city.SCENES) - {"szbay"}
    ordered = [s for s in ORDERED_32_CITIES if s in known]
    extras = sorted(known - set(ordered))
    return ordered + extras


def _densify_scenes(wave: str) -> list[str]:
    if wave == "1":
        return list(DENSIFY_WAVE1_SCENES)
    if wave == "2":
        return list(DENSIFY_WAVE2_SCENES)
    return list(DENSIFY_WAVE1_SCENES + DENSIFY_WAVE2_SCENES)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Resumable 32-city local AMap POI batch fetcher and ground-L2 solver."
    )
    parser.add_argument(
        "--profile",
        choices=("default", "densify"),
        default="default",
        help="Scan profile: 'default' (single-center) or 'densify' (multi-center + 2500m inland upgrade, excludes macau/hongkong)",
    )
    parser.add_argument(
        "--wave",
        choices=("1", "2", "all"),
        default="all",
        help="Batch wave selector for --profile densify: '1' (zhuhai + 6 big cities), '2' (15 1000m->2500m inland cities), or 'all'",
    )
    parser.add_argument(
        "--radius-m",
        type=float,
        default=None,
        help="Search radius in meters (default: 1000.0 for default profile, 2500.0 for densify profile)",
    )
    parser.add_argument(
        "--grid-m",
        type=float,
        default=None,
        help="Grid cell spacing in meters (default: 350.0 for default profile, 500.0 for densify profile)",
    )
    parser.add_argument(
        "--dedup-factor",
        type=float,
        default=DENSIFY_DEDUP_FACTOR,
        help="Multi-center spatial grid deduplication threshold as fraction of grid_m (default: 0.65)",
    )
    parser.add_argument(
        "--max-pages",
        type=int,
        default=3,
        help="Max AMap API pages per grid cell (default: 3)",
    )
    parser.add_argument(
        "--scenes",
        nargs="+",
        default=None,
        help="Optional subset of scene names (default: all 32 city scenes excluding szbay)",
    )
    parser.add_argument(
        "--upgrade-radius",
        action="store_true",
        default=False,
        help="Re-fetch existing <scene>-amap.json if metadata radiusM < --radius-m or missing",
    )
    parser.add_argument(
        "--upgrade-small",
        action="store_true",
        default=False,
        help="Alias for --upgrade-radius (upgrades 350m pilots / <100-POI files to target radius)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        default=False,
        help="Force re-fetch and re-solve all target scenes",
    )
    parser.add_argument(
        "--re-solve",
        action="store_true",
        default=False,
        help="Re-run solve_ground even if <scene>-ground-l2.json already exists",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=False,
        help="Print plan without making AMap API calls or writing files",
    )
    return parser.parse_args(argv)


def _write_summary(payload: dict[str, Any]) -> None:
    LOCAL_POI_DIR.mkdir(parents=True, exist_ok=True)
    with SUMMARY_PATH.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    explicit_radius = args.radius_m is not None
    if args.profile == "densify":
        eff_radius_m = float(args.radius_m) if args.radius_m is not None else DENSIFY_DEFAULT_RADIUS_M
        eff_grid_m = float(args.grid_m) if args.grid_m is not None else DENSIFY_DEFAULT_GRID_M
        if args.scenes:
            bad_excluded = [s for s in args.scenes if s in DENSIFY_EXCLUDED_SCENES]
            if bad_excluded:
                print(
                    f"[ERROR] Scene(s) {bad_excluded} are excluded from --profile densify "
                    "(use OSM + Overture instead of AMap quota).",
                    file=sys.stderr,
                )
                return 2
            if args.wave == "1":
                target_scenes = [s for s in args.scenes if s in DENSIFY_WAVE1_SCENES]
            elif args.wave == "2":
                target_scenes = [s for s in args.scenes if s in DENSIFY_WAVE2_SCENES]
            else:
                target_scenes = list(args.scenes)
        else:
            target_scenes = _densify_scenes(args.wave)
    else:
        eff_radius_m = float(args.radius_m) if args.radius_m is not None else 1000.0
        eff_grid_m = float(args.grid_m) if args.grid_m is not None else 350.0
        target_scenes = args.scenes if args.scenes else _default_scenes()

    upgrade_flag = bool(args.upgrade_radius or args.upgrade_small or args.profile == "densify")

    unknown = [s for s in target_scenes if s not in build_city.SCENES or s == "szbay"]
    if unknown:
        print(f"[ERROR] Invalid/unsupported scene(s): {unknown}", file=sys.stderr)
        return 2

    missing_assets = [s for s in target_scenes if not _scene_asset_exists(s)]
    if missing_assets:
        print(f"[ERROR] Missing city scene asset(s) on disk: {missing_assets}", file=sys.stderr)
        return 2

    key = os.environ.get("AMAP_KEY", "").strip()
    meta = _load_meta()

    plan: list[dict[str, Any]] = []
    specs_by_scene: dict[str, dict[str, Any]] = {}
    for s in target_scenes:
        spec = _resolve_scene_scan_spec(
            s,
            args.profile,
            eff_radius_m,
            eff_grid_m,
            args.dedup_factor,
            explicit_radius=explicit_radius,
        )
        specs_by_scene[s] = spec
        amap_path = flc.resolve_isolated_output(s, "amap", None)
        do_fetch, reason = _should_fetch_amap(
            s,
            amap_path,
            meta,
            spec["radiusM"],
            upgrade_flag,
            args.force,
            profile=args.profile,
            target_grid_m=spec["gridM"],
            target_centers=spec["centers"],
        )
        cells, raw_cells = flc.build_multi_grid_centers(
            spec["centers"], spec["gridM"], dedup_factor=spec["dedupFactor"]
        )
        plan.append({
            "scene": s,
            "wave": spec["wave"],
            "willFetch": do_fetch,
            "reason": reason,
            "centerCount": len(spec["centers"]),
            "centers": [[round(c[0], 5), round(c[1], 5), c[2]] for c in spec["centers"]],
            "radiusM": spec["radiusM"],
            "gridM": spec["gridM"],
            "rawGridCells": raw_cells,
            "gridCells": len(cells),
            "dedupSavedCells": raw_cells - len(cells),
            "maxCalls": len(cells) * args.max_pages if do_fetch else 0,
        })

    total_max_calls = sum(p["maxCalls"] for p in plan)
    wave_breakdown = {}
    if args.profile == "densify":
        for w in (1, 2):
            w_items = [p for p in plan if p["wave"] == w]
            wave_breakdown[f"wave{w}"] = {
                "sceneCount": len(w_items),
                "gridCells": sum(p["gridCells"] for p in w_items),
                "maxCalls": sum(p["maxCalls"] for p in w_items),
                "withinDailyLimit": sum(p["maxCalls"] for p in w_items) <= DENSIFY_DAILY_CALL_LIMIT,
            }

    if args.dry_run:
        payload: dict[str, Any] = {
            "dryRun": True,
            "profile": args.profile,
            "wave": args.wave if args.profile == "densify" else None,
            "sceneCount": len(target_scenes),
            "radiusM": eff_radius_m,
            "gridM": eff_grid_m,
            "dedupFactor": args.dedup_factor,
            "maxPages": args.max_pages,
            "dailyCallLimit": DENSIFY_DAILY_CALL_LIMIT,
            "waveSplitThreshold": DENSIFY_WAVE_SPLIT_THRESHOLD,
            "quotaSafe": total_max_calls <= DENSIFY_DAILY_CALL_LIMIT,
            "keyPresent": bool(key),
            "totalRawGridCells": sum(p["rawGridCells"] for p in plan),
            "totalGridCells": sum(p["gridCells"] for p in plan),
            "totalDedupSavedCells": sum(p["dedupSavedCells"] for p in plan),
            "totalMaxCalls": total_max_calls,
            "plan": plan,
        }
        if args.profile == "densify":
            payload["excludedScenes"] = sorted(DENSIFY_EXCLUDED_SCENES)
            payload["waveBreakdown"] = wave_breakdown
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if args.profile == "densify" and total_max_calls > DENSIFY_DAILY_CALL_LIMIT:
        print(
            f"[ERROR] Planned densify batch maxCalls={total_max_calls} exceeds daily limit "
            f"{DENSIFY_DAILY_CALL_LIMIT}. Split execution with --wave 1 and --wave 2.",
            file=sys.stderr,
        )
        return 2

    completed: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    quota_stopped_at: str | None = None
    quota_infocode: str | None = None

    for idx, scene in enumerate(target_scenes):
        spec = specs_by_scene[scene]
        amap_path = flc.resolve_isolated_output(scene, "amap", None)
        ground_l2_path = (LOCAL_POI_DIR / f"{scene}-ground-l2.json").resolve()
        do_fetch, fetch_reason = _should_fetch_amap(
            scene,
            amap_path,
            meta,
            spec["radiusM"],
            upgrade_flag,
            args.force,
            profile=args.profile,
            target_grid_m=spec["gridM"],
            target_centers=spec["centers"],
        )

        if do_fetch and not key:
            print(f"[ERROR] AMAP_KEY environment variable is required to fetch {scene}.", file=sys.stderr)
            return 2

        try:
            # Verify scene loads cleanly before making any commercial API calls
            scene_data = solve_ground.load_scene(scene)

            if do_fetch:
                print(
                    f"[{idx + 1}/{len(target_scenes)}] Fetching AMap for {scene} "
                    f"({fetch_reason}, centers={len(spec['centers'])}) ...",
                    flush=True,
                )
                scene_meta = _fetch_amap_scene(
                    scene=scene,
                    amap_path=amap_path,
                    radius_m=spec["radiusM"],
                    grid_m=spec["gridM"],
                    max_pages=args.max_pages,
                    key=key,
                    scan_centers=spec["centers"],
                    dedup_factor=spec["dedupFactor"],
                    profile=args.profile,
                    wave=spec["wave"],
                )
                meta[scene] = scene_meta
                _save_meta(meta)
                amap_count = scene_meta["recordCount"]
                time.sleep(0.5)
            else:
                amap_count = _count_existing_amap_records(amap_path)
                print(f"[{idx + 1}/{len(target_scenes)}] Reusing AMap for {scene} ({amap_count} records)", flush=True)

            need_solve = do_fetch or args.force or args.re_solve or not ground_l2_path.is_file()
            if need_solve:
                inputs = _collect_inputs(scene, amap_path)
                solved_doc = solve_ground.solve_ground(
                    scene_name=scene,
                    input_paths=inputs,
                    output_path=ground_l2_path,
                    forbid_commercial=False,
                    scene_override=scene_data,
                )
            else:
                solved_doc = json.loads(ground_l2_path.read_text(encoding="utf-8"))

            verify_out = _verify_ground_l2(scene, ground_l2_path)
            city_summary = _build_city_summary(scene, fetch_reason, amap_count, solved_doc, verify_out)
            completed.append(city_summary)
            print(f"  -> {verify_out} (amap={amap_count})", flush=True)

        except Exception as exc:
            qcode = _is_quota_error(exc)
            safe_err = _redact(str(exc), key)
            if qcode is not None:
                quota_stopped_at = scene
                quota_infocode = qcode
                print(
                    f"[QUOTA_STOP] AMap quota limit infocode={qcode} reached at scene={scene}. "
                    f"Completed={len(completed)}/{len(target_scenes)}.",
                    flush=True,
                )
                break
            failed.append({"scene": scene, "error": safe_err})
            print(f"[FAIL] scene={scene}: {safe_err}", file=sys.stderr, flush=True)

    done_set = {c["scene"] for c in completed}
    fail_set = {f["scene"] for f in failed}
    remaining = [s for s in target_scenes if s not in done_set and s not in fail_set]

    status = "quota_limit_stopped" if quota_stopped_at else ("failed" if failed else "completed")
    summary_payload = {
        "status": status,
        "profile": args.profile,
        "wave": args.wave if args.profile == "densify" else None,
        "timestamp": _dt.datetime.now(_dt.timezone.utc).isoformat(),
        "radiusM": eff_radius_m,
        "gridM": eff_grid_m,
        "maxPages": args.max_pages,
        "targetCount": len(target_scenes),
        "completedCount": len(completed),
        "failedCount": len(failed),
        "remainingCount": len(remaining),
        "quotaInfocode": quota_infocode,
        "quotaStoppedAt": quota_stopped_at,
        "remaining": remaining,
        "completed": completed,
        "failed": failed,
    }
    _write_summary(summary_payload)
    print(f"[SUMMARY] status={status} completed={len(completed)}/{len(target_scenes)} out={SUMMARY_PATH}", flush=True)

    if quota_stopped_at:
        return 0
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
