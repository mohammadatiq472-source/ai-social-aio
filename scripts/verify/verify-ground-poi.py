# -*- coding: utf-8 -*-
"""CLI verifier for solved L2 ground POI outputs (`solve_ground.py`).

Checks schema completeness, bounds containment, zero underground/upper-floor
leakage in groundShops, zero commercial false-positive archways, 1D slot
spacing >= 3.49m, commercial license audit under --forbid-commercial, and
minimum count/ratio thresholds.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
BUILD_CITY_DIR = ROOT / "world" / "tools" / "build-city"
ASSETS_CITY_DIR = ROOT / "world" / "assets" / "city"

if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

from poi import schema  # noqa: E402

REQUIRED_TOP_KEYS = (
    "version",
    "scene",
    "bounds",
    "stats",
    "licenseAudit",
    "archways",
    "groundShops",
    "directoryBoards",
    "towerInferences",
    "streetSigns",
    "houseNumbers",
)

REQUIRED_STATS_KEYS = (
    "inputRecordCount",
    "outOfBoundsCount",
    "mergedRecordCount",
    "rejectedArchwayGuard",
    "rejectedUnderground",
    "rejectedUpperFloor",
    "archwayCount",
    "groundShopCount",
    "directoryBoardCount",
    "towerInferenceCount",
    "streetSignCount",
    "houseNumberCount",
)


def _load_scene_bounds(scene_name: str, assets_dir: Path = ASSETS_CITY_DIR) -> list[float] | None:
    single_path = assets_dir / f"{scene_name}.json"
    if single_path.is_file():
        data = json.loads(single_path.read_text(encoding="utf-8"))
        return [float(v) for v in data["bounds"]]
    index_path = assets_dir / scene_name / "index.json"
    if index_path.is_file():
        data = json.loads(index_path.read_text(encoding="utf-8"))
        return [float(v) for v in data["bounds"]]
    return None


def verify_ground_poi(
    *,
    input_path: Path,
    scene_name: str,
    min_shops: int = 0,
    min_archways: int = 0,
    min_street_signs: int = 0,
    min_house_numbers: int = 0,
    min_matched_ratio: float = 0.0,
    forbid_commercial: bool = True,
    assets_dir: Path = ASSETS_CITY_DIR,
) -> list[str]:
    """Validate solved ground POI JSON and return a list of failure messages (empty = pass)."""
    failures: list[str] = []
    if not input_path.is_file():
        return [f"Input file does not exist: {input_path}"]

    data = json.loads(input_path.read_text(encoding="utf-8"))

    # 1. Top-level structure and stats completeness
    for key in REQUIRED_TOP_KEYS:
        if key not in data:
            failures.append(f"Missing top-level key: {key}")
    if failures:
        return failures

    if data["scene"] != scene_name:
        failures.append(f"Scene mismatch: expected {scene_name!r}, got {data['scene']!r}")

    stats = data["stats"]
    if not isinstance(stats, dict):
        failures.append("'stats' must be a dict")
    else:
        for sk in REQUIRED_STATS_KEYS:
            if sk not in stats:
                failures.append(f"Missing stats key: {sk}")
        if stats.get("archwayCount") != len(data["archways"]):
            failures.append(f"stats.archwayCount ({stats.get('archwayCount')}) != len(archways) ({len(data['archways'])})")
        if stats.get("groundShopCount") != len(data["groundShops"]):
            failures.append(f"stats.groundShopCount ({stats.get('groundShopCount')}) != len(groundShops) ({len(data['groundShops'])})")
        if stats.get("directoryBoardCount") != len(data["directoryBoards"]):
            failures.append(f"stats.directoryBoardCount ({stats.get('directoryBoardCount')}) != len(directoryBoards) ({len(data['directoryBoards'])})")
        if stats.get("towerInferenceCount") != len(data["towerInferences"]):
            failures.append(f"stats.towerInferenceCount ({stats.get('towerInferenceCount')}) != len(towerInferences) ({len(data['towerInferences'])})")
        if stats.get("streetSignCount") != len(data["streetSigns"]):
            failures.append(f"stats.streetSignCount ({stats.get('streetSignCount')}) != len(streetSigns) ({len(data['streetSigns'])})")
        if stats.get("houseNumberCount") != len(data["houseNumbers"]):
            failures.append(f"stats.houseNumberCount ({stats.get('houseNumberCount')}) != len(houseNumbers) ({len(data['houseNumbers'])})")

    # 2. Bounds check (prefer authoritative scene bounds on disk, fallback to data["bounds"])
    doc_bounds = [float(v) for v in data["bounds"]]
    if len(doc_bounds) != 4:
        failures.append(f"Invalid bounds length: {doc_bounds}")
        return failures

    scene_bounds = _load_scene_bounds(scene_name, assets_dir=assets_dir)
    if scene_bounds is not None:
        for i in range(4):
            if abs(doc_bounds[i] - scene_bounds[i]) > 1e-3:
                failures.append(f"Document bounds {doc_bounds} differ from scene bounds {scene_bounds}")
                break
        xmin, zmin, xmax, zmax = scene_bounds
    else:
        xmin, zmin, xmax, zmax = doc_bounds

    for bucket_name in ("archways", "groundShops", "directoryBoards", "streetSigns", "houseNumbers"):
        for item in data.get(bucket_name) or []:
            ix, iz = float(item["x"]), float(item["z"])
            if not (xmin - 1e-6 <= ix <= xmax + 1e-6 and zmin - 1e-6 <= iz <= zmax + 1e-6):
                failures.append(
                    f"Out of bounds {bucket_name} id={item.get('id')}: ({ix}, {iz}) not in [{xmin}, {zmin}, {xmax}, {zmax}]"
                )

    for ss in data.get("streetSigns") or []:
        sid = ss.get("id")
        pr = str(ss.get("primaryRoad") or "").strip()
        sr = str(ss.get("secondaryRoad") or "").strip()
        if not pr or not sr or pr == sr:
            failures.append(f"Invalid streetSign road names on {sid}: primary={pr!r}, secondary={sr!r}")
        for dk in ("primaryDir", "secondaryDir"):
            dv = ss.get(dk) or []
            if len(dv) != 2 or abs(math.hypot(float(dv[0]), float(dv[1])) - 1.0) > 1e-2:
                failures.append(f"streetSign {sid} {dk} is not unit length: {dv}")

    hn_by_edge: dict[tuple[str, Any], list[dict[str, Any]]] = defaultdict(list)
    for hn in data.get("houseNumbers") or []:
        if not str(hn.get("houseNumber") or "").strip():
            failures.append(f"Empty houseNumber on {hn.get('id')}")
        hn_by_edge[(str(hn["buildingId"]), hn["edgeIndex"])].append(hn)
    for (bid, eidx), hlist in hn_by_edge.items():
        seen_nums: set[str] = set()
        hsorted = sorted(hlist, key=lambda h: float(h["t"]))
        for i, h in enumerate(hsorted):
            hnum = str(h.get("houseNumber") or "")
            if hnum in seen_nums:
                failures.append(f"Duplicate houseNumber {hnum!r} on building={bid} edge={eidx}")
            seen_nums.add(hnum)
            if i + 1 < len(hsorted):
                dt = float(hsorted[i + 1]["t"]) - float(h["t"])
                if dt < 2.99:
                    failures.append(
                        f"House number slot overlap on building={bid} edge={eidx}: dt={dt:.4f} < 2.99"
                    )

    # 3. groundShops: zero unnamed, zero underground, zero floor >= 2
    for shop in data["groundShops"]:
        sid = shop.get("id")
        if not str(shop.get("name") or "").strip():
            failures.append(f"Unnamed shop leaked into groundShops: {sid}")
        if shop.get("isUnderground") is True:
            failures.append(f"Underground record leaked into groundShops: {sid}")
        fl = shop.get("floor")
        if fl is not None and (int(fl) >= 2 or int(fl) <= 0):
            failures.append(f"Non-ground floor ({fl}) leaked into groundShops: {sid}")
        if shop.get("isGroundFloor") is False:
            failures.append(f"isGroundFloor=False leaked into groundShops: {sid}")
        # Also re-check address/name semantics as secondary defense
        sem = schema.parse_address_semantics(shop.get("name"), shop.get("address"))
        if sem["isUnderground"] or (sem["floor"] is not None and sem["floor"] >= 2):
            failures.append(f"Address semantics indicate non-ground ({sem}) in groundShops: {sid}")

    for board in data["directoryBoards"]:
        bid = board.get("id")
        entries = board.get("entries") or []
        if len(entries) < 2:
            failures.append(f"directoryBoard {bid} has <2 entries ({len(entries)}); single-line boards are banned")
        for e in entries:
            if not str(e.get("name") or "").strip():
                failures.append(f"directoryBoard {bid} has unnamed entry {e.get('id')}")

    # 4. archways: zero commercial-derivative false positives
    for arch in data["archways"]:
        aid = arch.get("id")
        if not schema.is_true_archway(arch.get("name"), arch.get("rawCategory") or ""):
            failures.append(f"False-positive archway failed is_true_archway guard: {aid} ({arch.get('name')!r})")
        norm = arch.get("normal") or []
        if len(norm) != 2 or abs(math.hypot(float(norm[0]), float(norm[1])) - 1.0) > 1e-2:
            failures.append(f"Archway normal is not unit length: {aid} normal={norm}")
        span = float(arch.get("span") or 0.0)
        if not (5.0 - 1e-6 <= span <= 18.0 + 1e-6):
            failures.append(f"Archway span out of [5.0, 18.0]: {aid} span={span}")

    # 5. Same-edge groundShops 1D slot spacing >= 3.49m (zero overlap)
    by_edge: dict[tuple[str, Any], list[dict[str, Any]]] = defaultdict(list)
    for shop in data["groundShops"]:
        by_edge[(str(shop["buildingId"]), shop["edgeIndex"])].append(shop)

    for (bid, eidx), shops in by_edge.items():
        shops_sorted = sorted(shops, key=lambda s: float(s["t"]))
        for i in range(len(shops_sorted) - 1):
            s0, s1 = shops_sorted[i], shops_sorted[i + 1]
            dt = float(s1["t"]) - float(s0["t"])
            d_euclid = math.hypot(float(s1["x"]) - float(s0["x"]), float(s1["z"]) - float(s0["z"]))
            if dt < 3.49:
                failures.append(
                    f"1D slot overlap on building={bid} edge={eidx}: "
                    f"{s0['id']} (t={s0['t']}) and {s1['id']} (t={s1['t']}) dt={dt:.4f} < 3.49"
                )
            if d_euclid < 3.49:
                failures.append(
                    f"2D slot overlap on building={bid} edge={eidx}: "
                    f"{s0['id']} and {s1['id']} dist={d_euclid:.4f} < 3.49"
                )

    # 6. License audit under --forbid-commercial (allowlist guard)
    if forbid_commercial:
        audit = data["licenseAudit"]
        if audit.get("hasNonDistributable"):
            failures.append(f"licenseAudit.hasNonDistributable is True under --forbid-commercial")
        if audit.get("distributable") is False:
            failures.append(f"licenseAudit.distributable is False under --forbid-commercial")
        for lic in list(audit.get("licenses") or []) + list(audit.get("nonDistributableLicensesPresent") or []):
            if not schema.is_distributable_license(lic):
                failures.append(f"Non-distributable license {lic!r} found in licenseAudit")

        for bucket_name in ("archways", "groundShops", "streetSigns", "houseNumbers"):
            for item in data.get(bucket_name) or []:
                if not schema.is_distributable_license(item.get("license")):
                    failures.append(f"Non-distributable license {item.get('license')!r} on {bucket_name} {item.get('id')}")
        for board in data["directoryBoards"]:
            for entry in board.get("entries") or []:
                if not schema.is_distributable_license(entry.get("license")):
                    failures.append(f"Non-distributable license {entry.get('license')!r} on directoryBoard entry {entry.get('id')}")

    # 6b. Street-sign poles must not stand inside any ground-level motor lane when scene exists on disk
    if (assets_dir / f"{scene_name}.json").is_file() or (assets_dir / scene_name / "index.json").is_file():
        from shapely.geometry import Point as _Point
        from shapely.strtree import STRtree as _STRtree
        from poi import solve_ground as _sg

        scene_data = _sg.load_scene(scene_name, assets_dir=assets_dir)
        way_tags = _sg.load_osm_way_tags(scene_name)
        enriched_roads = _sg.enrich_roads(scene_data.get("roads") or [], way_tags)
        motor_roads = [
            r for r in enriched_roads
            if not r["walkway"]
            and str(r["tags"].get("tunnel") or "").strip().lower() not in _sg.NON_WALKABLE_TUNNELS
            and str(r["tags"].get("layer") or "0").strip() in ("0", "")
        ]
        if motor_roads:
            m_tree = _STRtree([r["line"] for r in motor_roads])
            for ss in data["streetSigns"]:
                pt = _Point(float(ss["x"]), float(ss["z"]))
                for m_idx in m_tree.query(pt.buffer(30.0)):
                    mr = motor_roads[int(m_idx)]
                    d = pt.distance(mr["line"])
                    if d < mr["width"] * 0.5 - 0.15:
                        failures.append(
                            f"streetSign {ss.get('id')} pole inside motor road {mr['id']} ({mr['tags'].get('name')!r}): d={d:.2f}m < {mr['width']*0.5 - 0.15:.2f}m"
                        )
                        break

    # 7. Quantity and matched-ratio thresholds
    if len(data["groundShops"]) < min_shops:
        failures.append(f"groundShops count {len(data['groundShops'])} < min_shops {min_shops}")
    if len(data["archways"]) < min_archways:
        failures.append(f"archways count {len(data['archways'])} < min_archways {min_archways}")
    if len(data.get("streetSigns") or []) < min_street_signs:
        failures.append(f"streetSigns count {len(data.get('streetSigns') or [])} < min_street_signs {min_street_signs}")
    if len(data.get("houseNumbers") or []) < min_house_numbers:
        failures.append(f"houseNumbers count {len(data.get('houseNumbers') or [])} < min_house_numbers {min_house_numbers}")

    matched_ground = len(data["groundShops"]) + sum(len(b.get("entries") or []) for b in data["directoryBoards"])
    unmatched_ground = int(stats.get("unmatchedGroundShopCount") or 0)
    eligible_ground = matched_ground + unmatched_ground
    ratio = (matched_ground / eligible_ground) if eligible_ground > 0 else 0.0
    if min_matched_ratio > 0.0 and ratio < min_matched_ratio:
        failures.append(f"matched_ratio {ratio:.4f} < min_matched_ratio {min_matched_ratio:.4f}")

    return failures


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Verify solved L2 ground POI output.")
    parser.add_argument("--input", required=True, help="Solved ground-L2 JSON path")
    parser.add_argument("--scene", required=True, help="Target scene id (e.g. futian, chaozhou)")
    parser.add_argument("--min-shops", type=int, default=0, help="Minimum groundShops count")
    parser.add_argument("--min-archways", type=int, default=0, help="Minimum archways count")
    parser.add_argument("--min-street-signs", type=int, default=0, help="Minimum streetSigns count")
    parser.add_argument("--min-house-numbers", type=int, default=0, help="Minimum houseNumbers count")
    parser.add_argument("--min-matched-ratio", type=float, default=0.0, help="Minimum matched ratio")
    parser.add_argument(
        "--forbid-commercial",
        dest="forbid_commercial",
        action="store_true",
        default=True,
        help="Fail if LOCAL_NON_DISTRIBUTABLE appears in licenseAudit or records (default: True)",
    )
    parser.add_argument(
        "--allow-commercial",
        dest="forbid_commercial",
        action="store_false",
        help="Skip commercial license ban check",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    failures = verify_ground_poi(
        input_path=Path(args.input),
        scene_name=args.scene,
        min_shops=args.min_shops,
        min_archways=args.min_archways,
        min_street_signs=args.min_street_signs,
        min_house_numbers=args.min_house_numbers,
        min_matched_ratio=args.min_matched_ratio,
        forbid_commercial=args.forbid_commercial,
    )
    if failures:
        for msg in failures:
            print(f"[FAIL] {msg}", file=sys.stderr)
        print(f"[FAIL] verify-ground-poi: {len(failures)} check(s) failed.", file=sys.stderr)
        return 1

    data = json.loads(Path(args.input).read_text(encoding="utf-8"))
    st = data["stats"]
    print(
        f"[PASS] verify-ground-poi scene={args.scene} archways={st['archwayCount']} "
        f"groundShops={st['groundShopCount']} directoryBoards={st['directoryBoardCount']} "
        f"streetSigns={st.get('streetSignCount', len(data.get('streetSigns') or []))} "
        f"houseNumbers={st.get('houseNumberCount', len(data.get('houseNumbers') or []))} "
        f"towerInferences={st['towerInferenceCount']} matchedRatio={st.get('matchedRatio')}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
