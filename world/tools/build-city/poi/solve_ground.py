# -*- coding: utf-8 -*-
"""Deterministic L1 -> L2 ground-level POI constraint solver.

Reads a built city scene (single JSON or tiled index + tiles/*.json), enriches
road segments with source OSM tags (highway/bridge/tunnel/layer/name), filters
out non-walkable roads and underground/upper-floor records, and solves four
zero-hallucination L2 ground layers:
  A. Cross-road & plaza archways (`archways`)
  B. Streetfront 1D shop slots (`groundShops`) + honest directory degradation (`directoryBoards`)
  C. Tower floor lower bounds & multi-tower labels (`towerInferences`)
  D. Commercial license audit & non-distributable leak guard (`licenseAudit`)
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from shapely.geometry import LineString, Point, Polygon, box
from shapely.strtree import STRtree
from shapely.validation import make_valid

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
WORLD_DIR = BUILD_CITY_DIR.parent.parent
REPO_ROOT = WORLD_DIR.parent
ASSETS_CITY_DIR = WORLD_DIR / "assets" / "city"
SOURCE_DIR = BUILD_CITY_DIR / "source"

if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

import build_city  # noqa: E402
from poi import coords, schema  # noqa: E402

NON_WALKABLE_HIGHWAYS = frozenset({
    "motorway",
    "motorway_link",
    "trunk_link",
    "raceway",
    "construction",
})
NON_WALKABLE_BRIDGES = frozenset({
    "yes",
    "viaduct",
    "cantilever",
    "movable",
    "trestle",
})
NON_WALKABLE_TUNNELS = frozenset({
    "yes",
    "building_passage",
    "avalanche_protector",
})

DEDUP_RADIUS_M = 15.0
MATCH_RADIUS_M = 30.0
TOWER_MATCH_RADIUS_M = 15.0
SLOT_WIDTH_M = 3.5
EDGE_MARGIN_M = 1.75
HOUSE_MATCH_RADIUS_M = 20.0
HOUSE_SLOT_WIDTH_M = 3.0
STREET_SIGN_CLUSTER_M = 28.0
MAX_STREET_SIGNS_PER_SCENE = 1200
MAX_HOUSE_NUMBERS_PER_SCENE = 1200
COLOCATED_DIST_M = 2.0
COLOCATED_MIN_COUNT = 3

_HIGHWAY_PRIORITY: dict[str, int] = {
    "trunk": 6,
    "primary": 5,
    "secondary": 4,
    "tertiary": 3,
    "residential": 2,
    "unclassified": 1,
    "pedestrian": 1,
    "living_street": 1,
    "service": 0,
}

_RE_STREET_HOUSE = re.compile(
    r"(?P<street>[\u4e00-\u9fffA-Za-z0-9·]{2,18}?"
    r"(?:大道[东西南北]?|大馬路|大马路|馬路|马路|斜巷|圍|中路|東路|西路|南路|北路|东路|西路|南路|北路|北里|大街|大道|街|路|一道|二道|三道|四道|五道|道|巷|里|横|村|灣|湾|廣場|广场))"
    r"(?:\s*[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s'·\-]*?)?"
    r"\s*(?P<num>\d{1,5}(?:[-－]\d{1,4})?)(?:号|號|(?!\s*[栋棟座单元楼层F室铺區区幢号號0-9]))"
)
_RE_PURE_HOUSENUMBER = re.compile(r"^\s*(?P<num>\d{1,5}(?:[-－]\d{1,4})?)(?:号|號)?\s*$")
_RE_NON_ADDR_PREFIX = re.compile(r"^(?:广东省|深圳市|广州市|潮州市|肇庆市|澳门|澳門|香港)")

COMMERCIAL_KINDS = frozenset({
    "mall",
    "department_store",
    "supermarket",
    "shopping_centre",
    "shopping_mall",
    "commercial",
    "retail",
})
RESIDENTIAL_KINDS = frozenset({
    "residential",
    "apartments",
    "dormitory",
    "house",
})

_RE_PUNCT = re.compile(r"[\s·\-_()（）\[\]【】'\".,，。/]+")
_RE_BRANCH_SUFFIX = re.compile(
    r"[（(][^）)]{1,24}(?:店|分店|支行|营业部|餐厅|专卖店|旗舰店|广场|中心|大厦|城)[）)]\s*$"
)


def is_safe_non_distributable_output(output_path: Path, repo_root: Path = REPO_ROOT) -> bool:
    """Return True only if output_path is outside repo or inside tmp/ or local-poi/."""
    resolved = output_path.resolve()
    repo_resolved = repo_root.resolve()
    try:
        rel = resolved.relative_to(repo_resolved)
    except ValueError:
        return True
    parts = rel.parts
    if len(parts) >= 1 and parts[0] == "tmp":
        return True
    if len(parts) >= 4 and parts[:4] == ("world", "tools", "build-city", "local-poi"):
        return True
    return False


def load_scene(scene_name: str, assets_dir: Path = ASSETS_CITY_DIR) -> dict[str, Any]:
    """Load either single-JSON scene or tiled index.json + tiles/*.json, deduplicated by id."""
    single_path = assets_dir / f"{scene_name}.json"
    if single_path.is_file():
        data = json.loads(single_path.read_text(encoding="utf-8"))
        return {
            "scene": scene_name,
            "origin": tuple(data["origin"]),
            "bounds": list(data["bounds"]),
            "spawn": list(data.get("spawn") or [0.0, 0.0, 0.0]),
            "buildings": list(data.get("buildings") or []),
            "roads": list(data.get("roads") or []),
        }

    tiled_dir = assets_dir / scene_name
    index_path = tiled_dir / "index.json"
    if not index_path.is_file():
        raise FileNotFoundError(
            f"Scene {scene_name!r} not found as {single_path} or {index_path}"
        )

    index_data = json.loads(index_path.read_text(encoding="utf-8"))
    buildings_by_id: dict[str, dict[str, Any]] = {}
    roads_by_id: dict[str, dict[str, Any]] = {}

    for tile_meta in index_data.get("tiles") or []:
        tile_rel = tile_meta.get("file")
        if not tile_rel:
            continue
        tile_path = tiled_dir / tile_rel
        if not tile_path.is_file():
            raise FileNotFoundError(f"Missing tile file: {tile_path}")
        tile_data = json.loads(tile_path.read_text(encoding="utf-8"))
        for bldg in tile_data.get("buildings") or []:
            bid = str(bldg["id"])
            if bid not in buildings_by_id:
                buildings_by_id[bid] = bldg
        for road in tile_data.get("roads") or []:
            rid = str(road["id"])
            if rid not in roads_by_id:
                roads_by_id[rid] = road

    return {
        "scene": scene_name,
        "origin": tuple(index_data["origin"]),
        "bounds": list(index_data["bounds"]),
        "spawn": list(index_data.get("spawn") or [0.0, 0.0, 0.0]),
        "buildings": list(buildings_by_id.values()),
        "roads": list(roads_by_id.values()),
    }


def load_osm_way_tags(scene_name: str, source_dir: Path = SOURCE_DIR) -> dict[str, dict[str, Any]]:
    """Load way/<id> -> OSM road tags from build_city.SCENES[scene]['inputs']."""
    scene_cfg = build_city.SCENES.get(scene_name)
    if not scene_cfg:
        return {}
    inputs = scene_cfg.get("inputs") or {}
    rel_file = inputs.get("roads") or inputs.get("osm")
    if not rel_file:
        return {}
    src_path = source_dir / rel_file
    if not src_path.is_file():
        return {}

    raw = json.loads(src_path.read_text(encoding="utf-8"))
    way_tags: dict[str, dict[str, Any]] = {}

    if isinstance(raw, dict) and "elements" in raw:
        for el in raw.get("elements") or []:
            if el.get("type") == "way" and "id" in el:
                tags = el.get("tags") or {}
                way_tags[f"way/{el['id']}"] = {
                    k: tags[k]
                    for k in ("highway", "bridge", "tunnel", "layer", "name")
                    if k in tags
                }
    elif isinstance(raw, dict) and "features" in raw:
        for feat in raw.get("features") or []:
            props = feat.get("properties") or {}
            fid = feat.get("id") or props.get("@id") or props.get("id")
            if not fid:
                continue
            fid_str = str(fid)
            if not fid_str.startswith("way/"):
                if fid_str.isdigit():
                    fid_str = f"way/{fid_str}"
                else:
                    continue
            way_tags[fid_str] = {
                k: props[k]
                for k in ("highway", "bridge", "tunnel", "layer", "name")
                if k in props
            }

    return way_tags


def is_road_walkable(tags: dict[str, Any]) -> bool:
    """Return True if a road segment can host pedestrians and ground-floor storefronts."""
    highway = str(tags.get("highway") or "").strip().lower()
    if highway in NON_WALKABLE_HIGHWAYS:
        return False

    bridge = str(tags.get("bridge") or "").strip().lower()
    if bridge in NON_WALKABLE_BRIDGES:
        return False

    tunnel = str(tags.get("tunnel") or "").strip().lower()
    if tunnel in NON_WALKABLE_TUNNELS:
        return False

    layer = tags.get("layer")
    if layer is not None and str(layer).strip() not in ("0", ""):
        return False

    return True


def enrich_roads(
    roads: list[dict[str, Any]],
    way_tags: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """Attach OSM tags, Shapely LineString, and walkability flag to each road."""
    enriched: list[dict[str, Any]] = []
    for road in roads:
        pts = road.get("points") or []
        if len(pts) < 2:
            continue
        rid = str(road["id"])
        way_id = rid.split(":")[0]
        merged_tags = {}
        merged_tags.update(way_tags.get(way_id) or {})
        if isinstance(road.get("tags"), dict):
            merged_tags.update(road["tags"])
        for k in ("highway", "bridge", "tunnel", "layer", "name"):
            if k in road and road[k] is not None and k not in merged_tags:
                merged_tags[k] = road[k]

        line = LineString([(float(p[0]), float(p[1])) for p in pts])
        if line.is_empty or line.length <= 1e-6:
            continue

        enriched.append({
            "id": rid,
            "wayId": way_id,
            "width": float(road.get("width") or 7.0),
            "walkway": bool(road.get("walkway", False)),
            "points": [(float(p[0]), float(p[1])) for p in pts],
            "tags": merged_tags,
            "isWalkable": is_road_walkable(merged_tags),
            "line": line,
        })
    return enriched


def normalize_name(name: str | None) -> str:
    if not name:
        return ""
    s = unicodedata.normalize("NFKC", str(name)).strip().lower()
    return _RE_PUNCT.sub("", s)


def _dedup_name_key(name: str | None) -> str:
    if not name:
        return ""
    s = unicodedata.normalize("NFKC", str(name)).strip()
    stripped = _RE_BRANCH_SUFFIX.sub("", s).strip()
    return normalize_name(stripped or s)


def _extract_license_set(doc_license: str | None, records: list[dict[str, Any]]) -> set[str]:
    licenses: set[str] = set()
    if doc_license:
        licenses.add(str(doc_license))
    for rec in records:
        lic = rec.get("license")
        if lic:
            licenses.add(str(lic))
    return licenses


def _load_input_documents(input_paths: list[Path]) -> tuple[list[dict[str, Any]], set[str]]:
    all_records: list[dict[str, Any]] = []
    seen_licenses: set[str] = set()
    for p in input_paths:
        doc = json.loads(p.read_text(encoding="utf-8"))
        doc_license = doc.get("license")
        if doc_license:
            seen_licenses.add(str(doc_license))
        recs = doc.get("records") or []
        for rec in recs:
            item = dict(rec)
            if not item.get("license") and doc_license:
                item["license"] = doc_license
            if not item.get("source") and doc.get("source"):
                item["source"] = doc["source"]
            if not item.get("snapshot") and doc.get("snapshot"):
                item["snapshot"] = doc["snapshot"]
            if item.get("license"):
                seen_licenses.add(str(item["license"]))
            all_records.append(item)
    return all_records, seen_licenses


def _enrich_record_semantics(rec: dict[str, Any]) -> dict[str, Any]:
    """Re-derive local floor/tower semantics cleanly while preserving OSM level= ground/basement tags."""
    item = dict(rec)
    ev_span = item.get("evidenceSpan") if isinstance(item.get("evidenceSpan"), dict) else {}
    has_osm_level = str(ev_span.get("floor") or "").startswith("level=")

    sem = schema.parse_address_semantics(item.get("name"), item.get("address"))
    if has_osm_level and item.get("floor") is not None:
        item["floor"] = int(item["floor"])
        item["isUnderground"] = item["floor"] < 0
        item["isGroundFloor"] = False if (item["floor"] < 0 or item["floor"] >= 2) else True
    else:
        item["floor"] = sem["floor"]
        item["isUnderground"] = bool(sem["isUnderground"])
        item["isGroundFloor"] = sem["isGroundFloor"]
        if sem["evidenceSpan"]:
            merged_ev = dict(ev_span)
            merged_ev.update(sem["evidenceSpan"])
            item["evidenceSpan"] = merged_ev
        elif "floor" in ev_span:
            cleaned_ev = dict(ev_span)
            cleaned_ev.pop("floor", None)
            item["evidenceSpan"] = cleaned_ev

    if not item.get("towerLabel") and sem["towerLabel"]:
        item["towerLabel"] = sem["towerLabel"]
    if not isinstance(item.get("evidenceSpan"), dict):
        item["evidenceSpan"] = {}

    if item.get("confidence") is None:
        item["confidence"] = 0.5
    else:
        item["confidence"] = float(item["confidence"])
    return item


def _dedup_records(records: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Cross-source deterministic dedup by normalized name + entityType + distance <= 15m."""
    by_key: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    unnamed: list[dict[str, Any]] = []

    for rec in records:
        norm = _dedup_name_key(rec.get("name"))
        etype = str(rec.get("entityType") or "")
        if not norm:
            unnamed.append(rec)
        else:
            by_key[(norm, etype)].append(rec)

    merged_out: list[dict[str, Any]] = []
    merged_count = 0

    for rec in unnamed:
        copy = dict(rec)
        copy["evidenceIds"] = [str(rec["id"])]
        copy["sources"] = [str(rec.get("source") or "")]
        copy["licenses"] = [str(rec.get("license") or "")]
        merged_out.append(copy)

    for key in sorted(by_key.keys()):
        group = sorted(by_key[key], key=lambda r: (-float(r["confidence"]), str(r["id"])))
        clusters: list[dict[str, Any]] = []
        for rec in group:
            rx, rz = rec["x"], rec["z"]
            matched_cluster = None
            for cl in clusters:
                if math.hypot(rx - cl["x"], rz - cl["z"]) <= DEDUP_RADIUS_M:
                    matched_cluster = cl
                    break
            if matched_cluster is None:
                cl = dict(rec)
                cl["evidenceIds"] = [str(rec["id"])]
                cl["sources"] = [str(rec.get("source") or "")]
                cl["licenses"] = [str(rec.get("license") or "")]
                clusters.append(cl)
            else:
                merged_count += 1
                matched_cluster["evidenceIds"].append(str(rec["id"]))
                if rec.get("source"):
                    matched_cluster["sources"].append(str(rec["source"]))
                if rec.get("license"):
                    matched_cluster["licenses"].append(str(rec["license"]))
                # Fill missing optional attributes from lower-confidence duplicates
                for field in ("address", "floor", "towerLabel", "parentName"):
                    if matched_cluster.get(field) is None and rec.get(field) is not None:
                        matched_cluster[field] = rec[field]
                if not matched_cluster.get("evidenceSpan") and rec.get("evidenceSpan"):
                    matched_cluster["evidenceSpan"] = dict(rec["evidenceSpan"])

        for cl in clusters:
            cl["evidenceIds"] = sorted(set(x for x in cl["evidenceIds"] if x))
            cl["sources"] = sorted(set(x for x in cl["sources"] if x))
            cl["licenses"] = sorted(set(x for x in cl["licenses"] if x))
            merged_out.append(cl)

    merged_out.sort(key=lambda r: (str(r["id"]), r["x"], r["z"]))
    return merged_out, merged_count


def _closest_point_on_polyline(
    x: float,
    z: float,
    points: list[tuple[float, float]],
) -> tuple[float, float, float, float, float]:
    """Return (dist, px, pz, tx, tz) for closest point on a polyline."""
    best_dist = float("inf")
    best_px, best_pz = x, z
    best_tx, best_tz = 1.0, 0.0

    for i in range(len(points) - 1):
        x0, z0 = points[i]
        x1, z1 = points[i + 1]
        dx = x1 - x0
        dz = z1 - z0
        seg_len2 = dx * dx + dz * dz
        if seg_len2 <= 1e-12:
            continue
        seg_len = math.sqrt(seg_len2)
        t = ((x - x0) * dx + (z - z0) * dz) / seg_len2
        if t < 0.0:
            t = 0.0
        elif t > 1.0:
            t = 1.0
        px = x0 + t * dx
        pz = z0 + t * dz
        dist = math.hypot(x - px, z - pz)
        if dist < best_dist:
            best_dist = dist
            best_px, best_pz = px, pz
            best_tx, best_tz = dx / seg_len, dz / seg_len

    return best_dist, best_px, best_pz, best_tx, best_tz


def _match_overlapping_building(
    sx: float,
    sz: float,
    nx: float,
    nz: float,
    rec_id: str,
    bldg_entries: list[dict[str, Any]],
    bldg_tree: STRtree | None,
) -> tuple[float | None, float | None]:
    """Return (height, depth_along_normal) if archway overlaps an existing building block."""
    if not bldg_entries or bldg_tree is None:
        return None, None
    osm_ref = rec_id[4:] if rec_id.startswith("osm:") else rec_id
    pt = Point(sx, sz)
    cand_idxs = bldg_tree.query(pt.buffer(1.0))
    best_entry = None
    best_height = -1.0
    for b_idx in cand_idxs:
        entry = bldg_entries[int(b_idx)]
        if entry["id"] == osm_ref or entry["poly"].distance(pt) <= 0.5:
            h = float(entry["building"].get("height") or 0.0)
            if h > best_height:
                best_height = h
                best_entry = entry
    if best_entry is None or best_height <= 0.0:
        return None, None
    projs = [px * nx + pz * nz for px, pz in best_entry["outer"]]
    depth = max(projs) - min(projs) if projs else 0.0
    return round(best_height, 2), round(depth, 2)


def _solve_archways(
    records: list[dict[str, Any]],
    candidate_roads: list[dict[str, Any]],
    bounds: list[float],
    bldg_entries: list[dict[str, Any]] | None = None,
    bldg_tree: STRtree | None = None,
) -> tuple[list[dict[str, Any]], int, int]:
    """Module A: solve cross-road and plaza-freestanding archways."""
    xmin, zmin, xmax, zmax = bounds
    road_lines = [r["line"] for r in candidate_roads]
    road_tree = STRtree(road_lines) if road_lines else None

    archways: list[dict[str, Any]] = []
    rejected_guard = 0
    skipped_unnamed = 0

    for rec in records:
        if rec.get("entityType") != "archway":
            continue
        if not (rec.get("name") or "").strip():
            skipped_unnamed += 1
            continue
        if not schema.is_true_archway(rec.get("name"), rec.get("rawCategory") or ""):
            rejected_guard += 1
            continue

        x, z = rec["x"], rec["z"]
        nearest_road = None
        best_dist = float("inf")
        best_px, best_pz = x, z
        best_tx, best_tz = 1.0, 0.0

        if road_tree is not None:
            pt = Point(x, z)
            # Search within 200m first, then fallback to global nearest
            idxs = road_tree.query(pt.buffer(200.0))
            if len(idxs) == 0:
                idxs = [road_tree.nearest(pt)]
            for idx in idxs:
                road = candidate_roads[int(idx)]
                d, px, pz, tx, tz = _closest_point_on_polyline(x, z, road["points"])
                if d < best_dist or (abs(d - best_dist) < 1e-9 and (nearest_road is None or road["id"] < nearest_road["id"])):
                    best_dist = d
                    best_px, best_pz = px, pz
                    best_tx, best_tz = tx, tz
                    nearest_road = road

        if nearest_road is not None and best_dist <= nearest_road["width"] / 2.0 + 6.0:
            placement = "cross_road"
            sx = max(xmin, min(xmax, best_px))
            sz = max(zmin, min(zmax, best_pz))
            nx, nz = best_tx, best_tz
            span = max(5.0, min(18.0, nearest_road["width"]))
        else:
            placement = "plaza_freestanding"
            sx, sz = x, z
            if nearest_road is not None:
                dx = best_px - x
                dz = best_pz - z
                dlen = math.hypot(dx, dz)
                if dlen > 1e-6:
                    nx, nz = dx / dlen, dz / dlen
                else:
                    nx, nz = 0.0, 1.0
                span = max(5.0, min(18.0, nearest_road["width"]))
            else:
                nx, nz = 0.0, 1.0
                span = 8.0

        overlap_h, overlap_d = _match_overlapping_building(
            sx, sz, nx, nz, str(rec["id"]), bldg_entries or [], bldg_tree
        )

        archways.append({
            "id": rec["id"],
            "name": rec["name"],
            "rawCategory": rec.get("rawCategory") or "",
            "kind": rec.get("kind") or "",
            "entityType": "archway",
            "placement": placement,
            "x": round(sx, 3),
            "z": round(sz, 3),
            "normal": [round(nx, 6), round(nz, 6)],
            "span": round(span, 2),
            "roadId": nearest_road["id"] if nearest_road else None,
            "roadName": nearest_road["tags"].get("name") if nearest_road else None,
            "roadDistanceM": round(best_dist, 3) if nearest_road else None,
            "overlapBuildingHeightM": overlap_h,
            "overlapBuildingDepthM": overlap_d,
            "evidenceTier": "L2",
            "source": rec.get("source") or "",
            "sources": rec["sources"],
            "license": rec.get("license") or "",
            "snapshot": rec.get("snapshot") or "",
            "confidence": rec["confidence"],
            "evidenceIds": rec["evidenceIds"],
            "evidenceSpan": rec["evidenceSpan"],
        })

    archways.sort(key=lambda a: (str(a["id"]), a["x"], a["z"]))
    return archways, rejected_guard, skipped_unnamed


def _clean_ring(ring: list[list[float]]) -> list[tuple[float, float]]:
    pts = [(float(p[0]), float(p[1])) for p in ring]
    if len(pts) >= 2 and math.hypot(pts[-1][0] - pts[0][0], pts[-1][1] - pts[0][1]) < 1e-9:
        pts = pts[:-1]
    return pts


_MASSING_MIN_HEIGHT = 24.0
_MASSING_PODIUM_TO = 50.0
_MASSING_PODIUM_SCALE_HASH = 1.06
_MASSING_PODIUM_MAX_TOP = 24.0
_MASSING_PODIUM_MIN_TOP = 4.0
_MASSING_PODIUM_CLEARANCE = 2.5
_MASSING_MIN_TIER_HEIGHT = 3.0
_PODIUM_WEIGHT_BY_KIND: dict[str, float] = {
    "office": 0.6,
    "residential": 0.4,
    "hotel": 0.9,
    "mall": 1.6,
    "civic": 0.3,
    "education": 0.3,
    "medical": 0.8,
    "industrial": 0.0,
    "transport": 0.0,
    "other": 0.6,
}


def _stable_hash(value: str) -> int:
    """Exact 32-bit FNV-1a hash matching world/src/city/materials.ts#stableHash."""
    h = 0x811C9DC5
    for ch in value:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def _pick_hash(h: int, shift: int, low: float, high: float) -> float:
    bits = (h >> shift) & 0xFF
    return low + (high - low) * (bits / 255.0)


def _building_kind(bldg: dict[str, Any]) -> str:
    """Match world/src/city/massing.ts#buildingKind."""
    explicit = bldg.get("kind")
    if explicit:
        return str(explicit)
    h = _stable_hash(f"kind:{bldg['id']}")
    roll = h % 100
    height = float(bldg.get("height") or 0.0)
    if height >= 200.0:
        return "office"
    if height >= 100.0:
        return "office" if roll < 62 else ("hotel" if roll < 92 else "residential")
    if height >= 50.0:
        return "office" if roll < 44 else ("residential" if roll < 78 else ("hotel" if roll < 92 else "mall"))
    if height >= 24.0:
        return "residential" if roll < 40 else ("office" if roll < 66 else ("mall" if roll < 84 else ("medical" if roll < 94 else "education")))
    if height >= 12.0:
        return "residential" if roll < 52 else ("industrial" if roll < 72 else ("mall" if roll < 86 else "other"))
    return "industrial" if roll < 44 else ("mall" if roll < 70 else ("transport" if roll < 88 else "other"))


def _build_clearance_index(
    buildings: list[dict[str, Any]],
    cell_size: float = 48.0,
) -> dict[str, float]:
    """Match world/src/city/massing.ts#buildMassingContext neighbor bbox clearance."""
    boxes: list[tuple[float, float, float, float] | None] = []
    bids: list[str] = []
    grid: dict[tuple[int, int], list[int]] = defaultdict(list)

    for idx, bldg in enumerate(buildings):
        rings = bldg.get("rings") or []
        xs: list[float] = []
        zs: list[float] = []
        for loop in rings:
            for p in loop:
                xs.append(float(p[0]))
                zs.append(float(p[1]))
        bids.append(str(bldg["id"]))
        if not xs:
            boxes.append(None)
            continue
        box_t = (min(xs), min(zs), max(xs), max(zs))
        boxes.append(box_t)
        cx = math.floor(((box_t[0] + box_t[2]) * 0.5) / cell_size)
        cz = math.floor(((box_t[1] + box_t[3]) * 0.5) / cell_size)
        grid[(cx, cz)].append(idx)

    clearances: dict[str, float] = {}
    for idx, box_a in enumerate(boxes):
        bid = bids[idx]
        if box_a is None:
            clearances[bid] = float("inf")
            continue
        cx = math.floor(((box_a[0] + box_a[2]) * 0.5) / cell_size)
        cz = math.floor(((box_a[1] + box_a[3]) * 0.5) / cell_size)
        best = float("inf")
        for ix in range(cx - 2, cx + 3):
            for iz in range(cz - 2, cz + 3):
                for j in grid.get((ix, iz), ()):
                    if j == idx:
                        continue
                    box_b = boxes[j]
                    if box_b is None:
                        continue
                    dx = max(0.0, box_a[0] - box_b[2], box_b[0] - box_a[2])
                    dz = max(0.0, box_a[1] - box_b[3], box_b[1] - box_a[3])
                    gap = math.hypot(dx, dz)
                    if gap < best:
                        best = gap
        clearances[bid] = best
    return clearances


def _rendered_ground_scale(
    bldg: dict[str, Any],
    outer: list[tuple[float, float]],
    clearance_m: float = float("inf"),
) -> tuple[float, float, float]:
    """Match world/src/city/massing.ts footprintScale * ground tier scale around bbox center."""
    xs = [p[0] for p in outer]
    zs = [p[1] for p in outer]
    min_x, max_x = min(xs), max(xs)
    min_z, max_z = min(zs), max(zs)
    cx = (min_x + max_x) / 2.0
    cz = (min_z + max_z) / 2.0
    width = max_x - min_x
    depth = max_z - min_z
    longest = max(width, depth)
    height = float(bldg.get("height") or 0.0)
    if longest > 0.0:
        fp_scale = max(
            1.0,
            (height / 8.0) / longest,
            6.0 / max(1e-6, min(width, depth or width)),
        )
    else:
        fp_scale = 1.0

    tier0_scale = 1.0
    tiers = (bldg.get("massing") or {}).get("tiers") or []
    if tiers and isinstance(tiers[0], dict):
        t0 = tiers[0]
        bottom = float(t0.get("bottom") or 0.0)
        sc = t0.get("scale")
        if bottom <= 3.5 and isinstance(sc, (int, float)) and float(sc) > 0.0:
            tier0_scale = float(sc)
    elif height >= _MASSING_MIN_HEIGHT:
        # Match hash podium path in world/src/city/massing.ts#massingTiers & podiumScaleFor
        kind = _building_kind(bldg)
        weight = _PODIUM_WEIGHT_BY_KIND.get(kind, 0.6)
        if weight > 0.0:
            cap = 1.0 + (_MASSING_PODIUM_SCALE_HASH - 1.0) * min(1.0, max(0.25, weight / 1.6))
            radius = max(width, depth) / 2.0
            if not math.isfinite(clearance_m):
                podium_scale = cap
            elif radius <= 0.0:
                podium_scale = 1.0
            else:
                allowed = max(0.0, clearance_m - _MASSING_PODIUM_CLEARANCE)
                podium_scale = min(cap, max(1.0, 1.0 + allowed / radius))

            ratio_lo, ratio_hi = (0.22, 0.38) if height < _MASSING_PODIUM_TO else (0.10, 0.18)
            weight_factor = 1.0 if height < _MASSING_PODIUM_TO else min(1.4, max(0.6, weight))
            h_hash = _stable_hash(str(bldg["id"]))
            podium_top = min(
                height * _pick_hash(h_hash, 0, ratio_lo, ratio_hi) * weight_factor,
                _MASSING_PODIUM_MAX_TOP,
            )
            if (
                podium_top >= _MASSING_PODIUM_MIN_TOP
                and podium_scale > 1.0001
                and height > podium_top + _MASSING_MIN_TIER_HEIGHT
            ):
                tier0_scale = podium_scale

    return fp_scale * tier0_scale, cx, cz


def _scale_ring(
    ring: list[tuple[float, float]],
    scale: float,
    cx: float,
    cz: float,
) -> list[tuple[float, float]]:
    return [(cx + (px - cx) * scale, cz + (pz - cz) * scale) for px, pz in ring]


def _build_building_index(buildings: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], STRtree | None]:
    entries: list[dict[str, Any]] = []
    geoms: list[Polygon] = []
    clearances = _build_clearance_index(buildings)

    for bldg in buildings:
        rings = bldg.get("rings") or []
        if not rings:
            continue
        outer = _clean_ring(rings[0])
        if len(outer) < 3:
            continue
        holes = [_clean_ring(r) for r in rings[1:] if len(_clean_ring(r)) >= 3]
        scale, cx, cz = _rendered_ground_scale(bldg, outer, clearances.get(str(bldg["id"]), float("inf")))
        if abs(scale - 1.0) > 1e-6:
            outer = _scale_ring(outer, scale, cx, cz)
            holes = [_scale_ring(h, scale, cx, cz) for h in holes]
        poly = Polygon(outer, holes)
        if not poly.is_valid:
            poly = make_valid(poly)
        if poly.is_empty:
            continue

        entries.append({
            "id": str(bldg["id"]),
            "building": bldg,
            "outer": outer,
            "poly": poly,
            "streetEdges": None,  # lazy cache
        })
        geoms.append(poly)

    tree = STRtree(geoms) if geoms else None
    return entries, tree


def _get_street_facing_edges(
    entry: dict[str, Any],
    walkable_tree: STRtree | None,
    walkable_roads: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    cached = entry["streetEdges"]
    if cached is not None:
        return cached

    if walkable_tree is None:
        entry["streetEdges"] = []
        return []

    outer = entry["outer"]
    poly = entry["poly"]
    n = len(outer)
    valid_edges: list[dict[str, Any]] = []

    for idx in range(n):
        p0 = outer[idx]
        p1 = outer[(idx + 1) % n]
        dx = p1[0] - p0[0]
        dz = p1[1] - p0[1]
        length = math.hypot(dx, dz)
        if length < 1.0:
            continue
        ux, uz = dx / length, dz / length
        mid_x = 0.5 * (p0[0] + p1[0])
        mid_z = 0.5 * (p0[1] + p1[1])
        mid_pt = Point(mid_x, mid_z)

        cand_idxs = walkable_tree.query(mid_pt.buffer(MATCH_RADIUS_M))
        if len(cand_idxs) == 0:
            continue

        min_road_dist = float("inf")
        nearest_road_id = None
        for r_idx in cand_idxs:
            road = walkable_roads[int(r_idx)]
            d = mid_pt.distance(road["line"])
            if d < min_road_dist:
                min_road_dist = d
                nearest_road_id = road["id"]

        if min_road_dist > MATCH_RADIUS_M:
            continue

        # Outward unit normal
        nx, nz = -uz, ux
        probe = Point(mid_x + 0.05 * nx, mid_z + 0.05 * nz)
        if poly.contains(probe):
            nx, nz = -nx, -nz

        valid_edges.append({
            "edgeIndex": idx,
            "p0": p0,
            "p1": p1,
            "length": length,
            "ux": ux,
            "uz": uz,
            "nx": nx,
            "nz": nz,
            "mid": (mid_x, mid_z),
            "roadId": nearest_road_id,
            "roadDistM": min_road_dist,
        })

    entry["streetEdges"] = valid_edges
    return valid_edges


def _find_colocated_indices(items: list[dict[str, Any]]) -> set[int]:
    """Identify indices belonging to any cluster of >= 3 POIs with pairwise max distance < 2.0m."""
    m = len(items)
    if m < COLOCATED_MIN_COUNT:
        return set()

    coords_xz = [(it["record"]["x"], it["record"]["z"]) for it in items]
    adj: list[list[int]] = [[] for _ in range(m)]
    for i in range(m):
        xi, zi = coords_xz[i]
        for j in range(i + 1, m):
            xj, zj = coords_xz[j]
            if math.hypot(xi - xj, zi - zj) < COLOCATED_DIST_M:
                adj[i].append(j)
                adj[j].append(i)

    degraded: set[int] = set()
    visited = [False] * m
    for start in range(m):
        if visited[start]:
            continue
        comp: list[int] = []
        stack = [start]
        visited[start] = True
        while stack:
            u = stack.pop()
            comp.append(u)
            for v in adj[u]:
                if not visited[v]:
                    visited[v] = True
                    stack.append(v)

        if len(comp) < COLOCATED_MIN_COUNT:
            continue

        # Check full component diameter first
        max_d = 0.0
        for a_idx in range(len(comp)):
            xa, za = coords_xz[comp[a_idx]]
            for b_idx in range(a_idx + 1, len(comp)):
                xb, zb = coords_xz[comp[b_idx]]
                d = math.hypot(xa - xb, za - zb)
                if d > max_d:
                    max_d = d
        if max_d < COLOCATED_DIST_M:
            degraded.update(comp)
        else:
            # Extract tight cliques of >= 3 within component
            for center in comp:
                clique = [center]
                for other in comp:
                    if other == center:
                        continue
                    xo, zo = coords_xz[other]
                    if all(math.hypot(xo - coords_xz[c][0], zo - coords_xz[c][1]) < COLOCATED_DIST_M for c in clique):
                        clique.append(other)
                if len(clique) >= COLOCATED_MIN_COUNT:
                    degraded.update(clique)

    return degraded


def _place_1d_slots(t_targets: list[float], edge_length: float) -> list[float]:
    """Deterministic 2-pass 1D non-overlapping slot placement with width >= 3.5m."""
    k = len(t_targets)
    if k == 0:
        return []

    t_min = EDGE_MARGIN_M
    t_max = math.floor((edge_length - EDGE_MARGIN_M) * 10000.0) / 10000.0
    ts = [max(t_min, min(t_max, round(t, 4))) for t in t_targets]

    # Forward greedy pass
    ts[0] = max(t_min, ts[0])
    for i in range(1, k):
        ts[i] = max(ts[i], round(ts[i - 1] + SLOT_WIDTH_M, 4))

    # Backward clamp pass if last slot exceeded t_max
    if ts[-1] > t_max:
        ts[-1] = t_max
        for i in range(k - 2, -1, -1):
            ts[i] = min(ts[i], round(ts[i + 1] - SLOT_WIDTH_M, 4))

    return [round(v, 4) for v in ts]


def _solve_ground_shops(
    records: list[dict[str, Any]],
    bldg_entries: list[dict[str, Any]],
    bldg_tree: STRtree | None,
    walkable_roads: list[dict[str, Any]],
    walkable_tree: STRtree | None,
    bounds: list[float] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, int]]:
    """Module B: 4-gate filter + street-facing 1D slot solver + directory board fallback."""
    rejected_underground = 0
    rejected_upper_floor = 0
    skipped_unnamed_shops = 0
    skipped_unnamed_entrances = 0
    unmatched_count = 0

    edge_matches: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    bldg_lookup = {e["id"]: e for e in bldg_entries}
    edge_lookup: dict[tuple[str, int], dict[str, Any]] = {}

    for rec in records:
        etype = rec.get("entityType")
        if etype not in ("shop", "entrance"):
            continue
        if not (rec.get("name") or "").strip():
            if etype == "entrance":
                skipped_unnamed_entrances += 1
            else:
                skipped_unnamed_shops += 1
            continue

        if rec["isUnderground"] or (rec["floor"] is not None and rec["floor"] <= 0):
            rejected_underground += 1
            continue
        if (rec["floor"] is not None and rec["floor"] >= 2) or rec.get("isGroundFloor") is False:
            rejected_upper_floor += 1
            continue

        if bldg_tree is None or walkable_tree is None:
            unmatched_count += 1
            continue

        x, z = rec["x"], rec["z"]
        cand_b_idxs = bldg_tree.query(box(x - MATCH_RADIUS_M, z - MATCH_RADIUS_M, x + MATCH_RADIUS_M, z + MATCH_RADIUS_M))
        best_choice = None

        for b_idx in cand_b_idxs:
            b_entry = bldg_entries[int(b_idx)]
            street_edges = _get_street_facing_edges(b_entry, walkable_tree, walkable_roads)
            for edge in street_edges:
                p0 = edge["p0"]
                L = edge["length"]
                ux, uz = edge["ux"], edge["uz"]
                proj = (x - p0[0]) * ux + (z - p0[1]) * uz
                t_clamped = max(0.0, min(L, proj))
                px = p0[0] + ux * t_clamped
                pz = p0[1] + uz * t_clamped
                d_edge = math.hypot(x - px, z - pz)
                if d_edge > MATCH_RADIUS_M:
                    continue
                score = (d_edge, b_entry["id"], edge["edgeIndex"])
                if best_choice is None or score < best_choice[0]:
                    best_choice = (score, b_entry, edge, t_clamped, d_edge)

        if best_choice is None:
            unmatched_count += 1
            continue

        _, b_entry, edge, t_clamped, d_edge = best_choice
        key = (b_entry["id"], edge["edgeIndex"])
        edge_lookup[key] = edge
        edge_matches[key].append({
            "record": rec,
            "tProj": t_clamped,
            "edgeDistM": d_edge,
        })

    ground_shops: list[dict[str, Any]] = []
    directory_boards: list[dict[str, Any]] = []
    total_capacity = 0
    occupied_slots = 0
    directory_entry_count = 0
    dropped_single_overflow_count = 0

    for key in sorted(edge_matches.keys()):
        building_id, edge_idx = key
        b_entry = bldg_lookup[building_id]
        bldg = b_entry["building"]
        edge = edge_lookup[key]
        L = edge["length"]
        t_min = EDGE_MARGIN_M
        t_max = math.floor((L - EDGE_MARGIN_M) * 10000.0) / 10000.0
        capacity = int(math.floor((t_max - t_min + 1e-9) / SLOT_WIDTH_M)) + 1 if t_max >= t_min else 0
        total_capacity += capacity

        items = edge_matches[key]
        colocated_idxs = _find_colocated_indices(items)

        dir_items: list[tuple[dict[str, Any], str]] = []
        slot_candidates: list[dict[str, Any]] = []
        for idx, it in enumerate(items):
            if idx in colocated_idxs:
                dir_items.append((it["record"], "colocated_cluster"))
            else:
                slot_candidates.append(it)

        # If more non-clustered candidates than edge capacity, keep highest-confidence/closest ones
        if capacity == 0:
            for it in slot_candidates:
                dir_items.append((it["record"], "edge_overflow"))
            placed_candidates = []
        elif len(slot_candidates) > capacity:
            ranked = sorted(
                slot_candidates,
                key=lambda it: (-it["record"]["confidence"], it["edgeDistM"], str(it["record"]["id"])),
            )
            placed_candidates = ranked[:capacity]
            for it in ranked[capacity:]:
                dir_items.append((it["record"], "edge_overflow"))
        else:
            placed_candidates = slot_candidates

        placed_candidates.sort(key=lambda it: (it["tProj"], str(it["record"]["id"])))
        solved_ts = _place_1d_slots([it["tProj"] for it in placed_candidates], L)

        p0 = edge["p0"]
        ux, uz = edge["ux"], edge["uz"]
        nx, nz = edge["nx"], edge["nz"]
        bldg_name = bldg.get("name")

        kept_placed: list[tuple[dict[str, Any], float, float, float]] = []
        for it, t_val in zip(placed_candidates, solved_ts):
            sx = round(p0[0] + ux * t_val, 3)
            sz = round(p0[1] + uz * t_val, 3)
            if bounds is not None:
                xmin, zmin, xmax, zmax = bounds
                if not (xmin <= sx <= xmax and zmin <= sz <= zmax):
                    continue
            kept_placed.append((it, t_val, sx, sz))

        occupied_here = len(kept_placed)
        occupied_slots += occupied_here
        empty_here = max(0, capacity - occupied_here)

        for it, t_val, sx, sz in kept_placed:
            rec = it["record"]
            ground_shops.append({
                "id": rec["id"],
                "name": rec["name"],
                "rawCategory": rec.get("rawCategory") or "",
                "kind": rec.get("kind") or "",
                "entityType": rec["entityType"],
                "buildingId": building_id,
                "buildingName": bldg_name,
                "edgeIndex": edge_idx,
                "edgeLengthM": round(L, 3),
                "edgeMarginM": EDGE_MARGIN_M if capacity > 0 else round(L * 0.5, 3),
                "edgeCapacity": capacity,
                "emptySlots": empty_here,
                "t": t_val,
                "x": sx,
                "z": sz,
                "normal": [round(nx, 6), round(nz, 6)],
                "roadId": edge["roadId"],
                "address": rec.get("address"),
                "floor": rec.get("floor"),
                "isGroundFloor": rec.get("isGroundFloor"),
                "isUnderground": rec.get("isUnderground", False),
                "evidenceTier": "L2",
                "source": rec.get("source") or "",
                "sources": rec["sources"],
                "license": rec.get("license") or "",
                "snapshot": rec.get("snapshot") or "",
                "confidence": rec["confidence"],
                "evidenceIds": rec["evidenceIds"],
                "evidenceSpan": rec["evidenceSpan"],
            })

        if len(dir_items) >= 2:
            dir_items.sort(key=lambda pair: (str(pair[0]["id"]), pair[1]))
            mid_x, mid_z = edge["mid"]
            mx = round(mid_x, 3)
            mz = round(mid_z, 3)
            if bounds is not None:
                xmin, zmin, xmax, zmax = bounds
                if not (xmin <= mx <= xmax and zmin <= mz <= zmax):
                    continue
            any_unverified = any(reason == "colocated_cluster" for _, reason in dir_items)
            any_overflow = any(reason == "edge_overflow" for _, reason in dir_items)
            directory_entry_count += len(dir_items)
            directory_boards.append({
                "id": f"dir:{building_id}:{edge_idx}",
                "buildingId": building_id,
                "buildingName": bldg_name,
                "edgeIndex": edge_idx,
                "x": mx,
                "z": mz,
                "normal": [round(nx, 6), round(nz, 6)],
                "roadId": edge["roadId"],
                "orderUnverified": any_unverified,
                "overflowToDirectory": any_overflow,
                "entryCount": len(dir_items),
                "entries": [
                    {
                        "id": r["id"],
                        "name": r["name"],
                        "rawCategory": r.get("rawCategory") or "",
                        "kind": r.get("kind") or "",
                        "entityType": r["entityType"],
                        "reason": reason,
                        "orderUnverified": reason == "colocated_cluster",
                        "overflowToDirectory": reason == "edge_overflow",
                        "address": r.get("address"),
                        "floor": r.get("floor"),
                        "isGroundFloor": r.get("isGroundFloor"),
                        "isUnderground": r.get("isUnderground", False),
                        "source": r.get("source") or "",
                        "sources": r["sources"],
                        "license": r.get("license") or "",
                        "snapshot": r.get("snapshot") or "",
                        "confidence": r["confidence"],
                        "evidenceIds": r["evidenceIds"],
                        "evidenceSpan": r["evidenceSpan"],
                    }
                    for r, reason in dir_items
                ],
            })
        elif len(dir_items) == 1:
            dropped_single_overflow_count += 1

    ground_shops.sort(key=lambda s: (str(s["buildingId"]), s["edgeIndex"], s["t"], str(s["id"])))
    directory_boards.sort(key=lambda d: (str(d["buildingId"]), d["edgeIndex"], str(d["id"])))

    return ground_shops, directory_boards, {
        "rejectedUnderground": rejected_underground,
        "rejectedUpperFloor": rejected_upper_floor,
        "skippedUnnamedShops": skipped_unnamed_shops,
        "skippedUnnamedEntrances": skipped_unnamed_entrances,
        "droppedSingleOverflowCount": dropped_single_overflow_count,
        "unmatchedGroundShopCount": unmatched_count,
        "directoryEntryCount": directory_entry_count,
        "totalStreetEdgeCapacity": total_capacity,
        "occupiedSlots": occupied_slots,
        "emptySlots": max(0, total_capacity - occupied_slots),
    }


def _infer_floor_height(bldg: dict[str, Any], recs: list[dict[str, Any]]) -> tuple[float, str]:
    kind = str(bldg.get("kind") or "").strip().lower()
    cat = str(bldg.get("category") or "").strip().lower()
    if kind in RESIDENTIAL_KINDS or cat in RESIDENTIAL_KINDS:
        return 3.0, "residential"
    if kind in COMMERCIAL_KINDS or cat in COMMERCIAL_KINDS:
        return 4.5, "commercial"

    commercial_hits = 0
    for r in recs:
        rk = str(r.get("kind") or "").strip().lower()
        rc = str(r.get("rawCategory") or "").strip().lower()
        if rk in COMMERCIAL_KINDS or any(k in rc for k in COMMERCIAL_KINDS):
            commercial_hits += 1
    if commercial_hits > 0 and kind != "office" and cat != "office":
        return 4.5, "commercial"
    return 3.8, "office"


def _solve_tower_inferences(
    records: list[dict[str, Any]],
    bldg_entries: list[dict[str, Any]],
    bldg_tree: STRtree | None,
) -> list[dict[str, Any]]:
    """Module C: aggregate upper-floor and tower-label records per building footprint."""
    if bldg_tree is None:
        return []

    by_bldg: dict[str, list[dict[str, Any]]] = defaultdict(list)
    bldg_lookup = {e["id"]: e for e in bldg_entries}

    for rec in records:
        if rec.get("entityType") == "archway":
            continue
        floor = rec.get("floor")
        has_valid_floor = (not rec["isUnderground"]) and floor is not None and 2 <= floor <= 120
        has_tower = bool(rec.get("towerLabel"))
        if not has_valid_floor and not has_tower:
            continue

        pt = Point(rec["x"], rec["z"])
        cand_idxs = bldg_tree.query(pt.buffer(TOWER_MATCH_RADIUS_M))
        best = None
        for b_idx in cand_idxs:
            b_entry = bldg_entries[int(b_idx)]
            d = pt.distance(b_entry["poly"])
            if d > TOWER_MATCH_RADIUS_M:
                continue
            score = (d, b_entry["id"])
            if best is None or score < best[0]:
                best = (score, b_entry["id"])
        if best is not None:
            by_bldg[best[1]].append(rec)

    inferences: list[dict[str, Any]] = []
    for building_id in sorted(by_bldg.keys()):
        recs = by_bldg[building_id]
        bldg = bldg_lookup[building_id]["building"]
        floors = sorted({
            int(r["floor"])
            for r in recs
            if (not r["isUnderground"]) and r.get("floor") is not None and 2 <= int(r["floor"]) <= 120
        })
        labels = sorted({str(r["towerLabel"]) for r in recs if r.get("towerLabel")})
        if not floors and not labels:
            continue

        floor_height_m, usage_type = _infer_floor_height(bldg, recs)
        bldg_height = float(bldg.get("height") or 0.0)
        if floors:
            inferred_min_floors: int | None = max(floors)
            inferred_min_height: float | None = round(inferred_min_floors * floor_height_m, 2)
            height_delta: float | None = round(inferred_min_height - bldg_height, 2)
        else:
            inferred_min_floors = None
            inferred_min_height = None
            height_delta = None

        parent_counts = Counter(str(r["parentName"]) for r in recs if r.get("parentName"))
        inferred_name = bldg.get("name") or (parent_counts.most_common(1)[0][0] if parent_counts else None)

        ev_ids = sorted({eid for r in recs for eid in r["evidenceIds"]})
        sources = sorted({src for r in recs for src in r["sources"]})

        inferences.append({
            "buildingId": building_id,
            "buildingName": inferred_name,
            "usageType": usage_type,
            "floorHeightM": floor_height_m,
            "buildingHeightM": round(bldg_height, 2),
            "observedFloors": floors,
            "inferredMinFloors": inferred_min_floors,
            "inferredMinHeightM": inferred_min_height,
            "heightDeltaM": height_delta,
            "towerLabels": labels,
            "recordCount": len(recs),
            "evidenceIds": ev_ids,
            "sources": sources,
        })

    return inferences


def _highway_rank(tags: dict[str, Any]) -> int:
    hw = str(tags.get("highway") or "").strip().lower()
    return _HIGHWAY_PRIORITY.get(hw, 0)


def _solve_street_signs(
    walkable_roads: list[dict[str, Any]],
    all_roads: list[dict[str, Any]],
    bldg_entries: list[dict[str, Any]],
    bldg_tree: STRtree | None,
    bounds: list[float],
    spawn: list[float],
    corridor_radius_m: float | None,
    snapshot: str,
) -> tuple[list[dict[str, Any]], int]:
    """Module D: deterministic real road-name intersection dual-arm street signs."""
    xmin, zmin, xmax, zmax = bounds
    spawn_x = float(spawn[0])
    spawn_z = float(spawn[-1])

    named_roads = [
        r for r in walkable_roads
        if (r["tags"].get("name") or "").strip()
    ]
    if len(named_roads) < 2:
        return [], 0

    motor_roads = [
        r for r in all_roads
        if not r["walkway"]
        and str(r["tags"].get("tunnel") or "").strip().lower() not in NON_WALKABLE_TUNNELS
        and str(r["tags"].get("layer") or "0").strip() in ("0", "")
    ]
    motor_tree = STRtree([r["line"] for r in motor_roads]) if motor_roads else None

    road_tree = STRtree([r["line"] for r in named_roads])
    seen_pairs: set[tuple[str, str, int, int]] = set()
    candidates: list[dict[str, Any]] = []

    for i, r1 in enumerate(named_roads):
        n1 = str(r1["tags"]["name"]).strip()
        for j_idx in road_tree.query(r1["line"].buffer(0.5)):
            j = int(j_idx)
            if j <= i:
                continue
            r2 = named_roads[j]
            n2 = str(r2["tags"]["name"]).strip()
            if n1 == n2:
                continue
            inter = r1["line"].intersection(r2["line"])
            if inter.is_empty:
                continue

            if inter.geom_type == "Point":
                pts = [(float(inter.x), float(inter.y))]
            elif inter.geom_type == "MultiPoint":
                pts = [(float(p.x), float(p.y)) for p in inter.geoms]
            else:
                c = inter.centroid
                pts = [(float(c.x), float(c.y))]

            for ix, iz in pts:
                if not (xmin + 1.0 <= ix <= xmax - 1.0 and zmin + 1.0 <= iz <= zmax - 1.0):
                    continue
                if corridor_radius_m is not None and math.hypot(ix - spawn_x, iz - spawn_z) > corridor_radius_m:
                    continue

                pair_key = (min(n1, n2), max(n1, n2), int(round(ix / 35.0)), int(round(iz / 35.0)))
                if pair_key in seen_pairs:
                    continue

                _, _, _, t1x, t1z = _closest_point_on_polyline(ix, iz, r1["points"])
                _, _, _, t2x, t2z = _closest_point_on_polyline(ix, iz, r2["points"])
                dot = t1x * t2x + t1z * t2z
                if abs(dot) > 0.92:
                    continue
                sin_theta = math.sqrt(max(0.0, 1.0 - dot * dot))

                seen_pairs.add(pair_key)

                k1 = (_highway_rank(r1["tags"]), r1["width"], n1, r1["id"])
                k2 = (_highway_rank(r2["tags"]), r2["width"], n2, r2["id"])
                if k1 >= k2:
                    pr, p_dir, p_w = r1, (t1x, t1z), r1["width"]
                    sr, s_dir, s_w = r2, (t2x, t2z), r2["width"]
                else:
                    pr, p_dir, p_w = r2, (t2x, t2z), r2["width"]
                    sr, s_dir, s_w = r1, (t1x, t1z), r1["width"]

                # Canonicalize direction sign for deterministic dual-sided arms
                if p_dir[0] < -1e-6 or (abs(p_dir[0]) <= 1e-6 and p_dir[1] < 0):
                    p_dir = (-p_dir[0], -p_dir[1])
                if s_dir[0] < -1e-6 or (abs(s_dir[0]) <= 1e-6 and s_dir[1] < 0):
                    s_dir = (-s_dir[0], -s_dir[1])

                # Find clear sidewalk corner pole position avoiding ALL ground-level motor lanes & buildings
                pole_pos: tuple[float, float] | None = None
                for extra_m, min_bldg_m in ((1.2, 0.8), (0.7, 0.5), (0.35, 0.35)):
                    off_p = min(16.0, (p_w * 0.5 + extra_m) / max(0.35, sin_theta))
                    off_s = min(16.0, (s_w * 0.5 + extra_m) / max(0.35, sin_theta))
                    for sp, ss in ((1.0, 1.0), (1.0, -1.0), (-1.0, 1.0), (-1.0, -1.0)):
                        px = ix + ss * s_dir[0] * off_p + sp * p_dir[0] * off_s
                        pz = iz + ss * s_dir[1] * off_p + sp * p_dir[1] * off_s
                        if not (xmin + 0.5 <= px <= xmax - 0.5 and zmin + 0.5 <= pz <= zmax - 0.5):
                            continue
                        pt = Point(px, pz)
                        if pt.distance(pr["line"]) < p_w * 0.5 + 0.05:
                            continue
                        if pt.distance(sr["line"]) < s_w * 0.5 + 0.05:
                            continue
                        in_motor_lane = False
                        if motor_tree is not None:
                            for m_idx in motor_tree.query(pt.buffer(30.0)):
                                mr = motor_roads[int(m_idx)]
                                if pt.distance(mr["line"]) < mr["width"] * 0.5 - 0.05:
                                    in_motor_lane = True
                                    break
                        if in_motor_lane:
                            continue
                        blocked = False
                        if bldg_tree is not None:
                            for b_idx in bldg_tree.query(pt.buffer(min_bldg_m + 0.2)):
                                if pt.distance(bldg_entries[int(b_idx)]["poly"]) < min_bldg_m:
                                    blocked = True
                                    break
                        if not blocked:
                            pole_pos = (px, pz)
                            break
                    if pole_pos is not None:
                        break

                if pole_pos is None:
                    continue

                candidates.append({
                    "ix": ix,
                    "iz": iz,
                    "x": round(pole_pos[0], 3),
                    "z": round(pole_pos[1], 3),
                    "primaryRoad": str(pr["tags"]["name"]).strip(),
                    "primaryDir": [round(p_dir[0], 6), round(p_dir[1], 6)],
                    "secondaryRoad": str(sr["tags"]["name"]).strip(),
                    "secondaryDir": [round(s_dir[0], 6), round(s_dir[1], 6)],
                    "roadIds": [pr["id"], sr["id"]],
                    "rankScore": (
                        -(_highway_rank(pr["tags"]) + _highway_rank(sr["tags"])),
                        round(math.hypot(ix - spawn_x, iz - spawn_z), 2),
                        -round(sin_theta, 3),
                        str(pr["id"]),
                        str(sr["id"]),
                    ),
                    "distSpawn": math.hypot(ix - spawn_x, iz - spawn_z),
                })

    # Cluster within STREET_SIGN_CLUSTER_M, plus 85m dual-carriageway same-road-pair dedup
    candidates.sort(key=lambda c: c["rankScore"])
    kept: list[dict[str, Any]] = []
    for cand in candidates:
        c_pair = (min(cand["primaryRoad"], cand["secondaryRoad"]), max(cand["primaryRoad"], cand["secondaryRoad"]))
        duplicate = False
        for k in kept:
            d = math.hypot(cand["ix"] - k["ix"], cand["iz"] - k["iz"])
            if d < STREET_SIGN_CLUSTER_M:
                duplicate = True
                break
            k_pair = (min(k["primaryRoad"], k["secondaryRoad"]), max(k["primaryRoad"], k["secondaryRoad"]))
            if d < 85.0 and c_pair == k_pair:
                duplicate = True
                break
        if not duplicate:
            kept.append(cand)

    candidate_count = len(kept)
    if len(kept) > MAX_STREET_SIGNS_PER_SCENE:
        kept.sort(key=lambda c: (c["distSpawn"], c["rankScore"]))
        kept = kept[:MAX_STREET_SIGNS_PER_SCENE]

    kept.sort(key=lambda c: (c["x"], c["z"], c["primaryRoad"], c["secondaryRoad"]))
    street_signs: list[dict[str, Any]] = []
    for idx, c in enumerate(kept):
        street_signs.append({
            "id": f"street:{c['roadIds'][0]}+{c['roadIds'][1]}#{idx}",
            "x": c["x"],
            "z": c["z"],
            "intersectionX": round(c["ix"], 3),
            "intersectionZ": round(c["iz"], 3),
            "primaryRoad": c["primaryRoad"],
            "primaryDir": c["primaryDir"],
            "secondaryRoad": c["secondaryRoad"],
            "secondaryDir": c["secondaryDir"],
            "roadIds": c["roadIds"],
            "evidenceTier": "L1",
            "source": "osm",
            "license": "ODbL",
            "snapshot": snapshot,
        })
    return street_signs, candidate_count


def _parse_house_number(
    address: str | None,
    raw_category: str,
) -> tuple[str | None, str, str, dict[str, str]] | None:
    """Parse real street + house number evidence without hallucination or interpolation."""
    text = unicodedata.normalize("NFKC", str(address or "")).strip()
    if not text:
        return None
    cleaned = _RE_NON_ADDR_PREFIX.sub("", text).strip() or text

    m = _RE_STREET_HOUSE.search(cleaned)
    if m:
        street = m.group("street").strip()
        num = m.group("num").replace("－", "-").strip()
        house_num = f"{num}号"
        label = f"{street} {house_num}"
        return street, house_num, label, {"streetName": street, "houseNumber": num}

    if raw_category == "addr:housenumber":
        m2 = _RE_PURE_HOUSENUMBER.match(cleaned)
        if m2:
            num = m2.group("num").replace("－", "-").strip()
            house_num = f"{num}号"
            return None, house_num, house_num, {"houseNumber": num}

    return None


def _place_house_slots_1d(t_targets: list[float], edge_length: float) -> list[float]:
    k = len(t_targets)
    if k == 0:
        return []
    margin = min(1.2, edge_length * 0.25)
    t_min = margin
    t_max = max(t_min, math.floor((edge_length - margin) * 10000.0) / 10000.0)
    ts = [max(t_min, min(t_max, round(t, 4))) for t in t_targets]
    for i in range(1, k):
        ts[i] = max(ts[i], round(ts[i - 1] + HOUSE_SLOT_WIDTH_M, 4))
    if ts[-1] > t_max:
        ts[-1] = t_max
        for i in range(k - 2, -1, -1):
            ts[i] = min(ts[i], round(ts[i + 1] - HOUSE_SLOT_WIDTH_M, 4))
    return [round(v, 4) for v in ts]


def _solve_house_numbers(
    records: list[dict[str, Any]],
    bldg_entries: list[dict[str, Any]],
    bldg_tree: STRtree | None,
    walkable_roads: list[dict[str, Any]],
    walkable_tree: STRtree | None,
    bounds: list[float],
    spawn: list[float],
) -> tuple[list[dict[str, Any]], int]:
    """Module E: anchor real addr:housenumber / address evidence to street-facing facades."""
    xmin, zmin, xmax, zmax = bounds
    if bldg_tree is None or walkable_tree is None:
        return [], 0

    spawn_x = float(spawn[0])
    spawn_z = float(spawn[-1])
    road_name_by_id = {
        r["id"]: str(r["tags"].get("name") or "").strip()
        for r in walkable_roads
    }
    bldg_lookup = {e["id"]: e for e in bldg_entries}
    edge_lookup: dict[tuple[str, int], dict[str, Any]] = {}
    per_edge_by_num: dict[tuple[str, int, str], dict[str, Any]] = {}

    for rec in records:
        if rec.get("entityType") == "archway" or rec.get("isUnderground"):
            continue
        parsed = _parse_house_number(rec.get("address"), str(rec.get("rawCategory") or ""))
        if parsed is None:
            continue
        street_name, house_num, display_label, span_meta = parsed

        x, z = float(rec["x"]), float(rec["z"])
        cand_b_idxs = bldg_tree.query(box(x - HOUSE_MATCH_RADIUS_M, z - HOUSE_MATCH_RADIUS_M, x + HOUSE_MATCH_RADIUS_M, z + HOUSE_MATCH_RADIUS_M))
        best_choice = None
        for b_idx in cand_b_idxs:
            b_entry = bldg_entries[int(b_idx)]
            street_edges = _get_street_facing_edges(b_entry, walkable_tree, walkable_roads)
            for edge in street_edges:
                p0 = edge["p0"]
                L = edge["length"]
                ux, uz = edge["ux"], edge["uz"]
                proj = (x - p0[0]) * ux + (z - p0[1]) * uz
                t_clamped = max(0.0, min(L, proj))
                px = p0[0] + ux * t_clamped
                pz = p0[1] + uz * t_clamped
                d_edge = math.hypot(x - px, z - pz)
                if d_edge > HOUSE_MATCH_RADIUS_M:
                    continue
                edge_road_name = road_name_by_id.get(edge["roadId"] or "", "")
                street_mismatch = 0 if (street_name and edge_road_name and (street_name == edge_road_name or street_name in edge_road_name or edge_road_name in street_name)) else 1
                is_direct_addr = 0 if (rec.get("rawCategory") == "addr:housenumber" or rec.get("entityType") == "address") else 1
                score = (street_mismatch, round(d_edge, 3), is_direct_addr, b_entry["id"], edge["edgeIndex"])
                if best_choice is None or score < best_choice[0]:
                    best_choice = (score, b_entry, edge, t_clamped, d_edge, is_direct_addr)

        if best_choice is None:
            continue

        _, b_entry, edge, t_clamped, d_edge, is_direct_addr = best_choice
        ekey = (b_entry["id"], edge["edgeIndex"])
        edge_lookup[ekey] = edge
        dedup_key = (b_entry["id"], edge["edgeIndex"], house_num)
        cand_obj = {
            "record": rec,
            "streetName": street_name,
            "houseNumber": house_num,
            "displayLabel": display_label,
            "spanMeta": span_meta,
            "tProj": t_clamped,
            "edgeDistM": d_edge,
            "prio": (0 if street_name else 1, is_direct_addr, -float(rec["confidence"]), round(d_edge, 3), str(rec["id"])),
        }
        existing = per_edge_by_num.get(dedup_key)
        if existing is None or cand_obj["prio"] < existing["prio"]:
            per_edge_by_num[dedup_key] = cand_obj

    by_edge: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    for (bid, eidx, _), obj in per_edge_by_num.items():
        by_edge[(bid, eidx)].append(obj)

    placed_all: list[dict[str, Any]] = []
    for key in sorted(by_edge.keys()):
        bid, eidx = key
        edge = edge_lookup[key]
        bldg = bldg_lookup[bid]["building"]
        L = edge["length"]
        margin = min(1.2, L * 0.25)
        cap = max(1, int(math.floor((L - 2.0 * margin + 1e-9) / HOUSE_SLOT_WIDTH_M)) + 1) if L >= 1.5 else 0
        if cap == 0:
            continue
        items = by_edge[key]
        if len(items) > cap:
            items = sorted(items, key=lambda it: it["prio"])[:cap]
        items.sort(key=lambda it: (it["tProj"], it["houseNumber"]))
        solved_ts = _place_house_slots_1d([it["tProj"] for it in items], L)

        p0 = edge["p0"]
        ux, uz = edge["ux"], edge["uz"]
        nx, nz = edge["nx"], edge["nz"]
        bldg_name = bldg.get("name")

        for it, t_val in zip(items, solved_ts):
            rec = it["record"]
            sx = round(p0[0] + ux * t_val, 3)
            sz = round(p0[1] + uz * t_val, 3)
            if not (xmin + 0.5 <= sx <= xmax - 0.5 and zmin + 0.5 <= sz <= zmax - 0.5):
                continue
            placed_all.append({
                "id": f"house:{rec['id']}",
                "streetName": it["streetName"],
                "houseNumber": it["houseNumber"],
                "displayLabel": it["displayLabel"],
                "buildingId": bid,
                "buildingName": bldg_name,
                "edgeIndex": eidx,
                "t": t_val,
                "x": sx,
                "z": sz,
                "normal": [round(nx, 6), round(nz, 6)],
                "roadId": edge["roadId"],
                "evidenceTier": "L2",
                "source": rec.get("source") or "",
                "sources": rec["sources"],
                "license": rec.get("license") or "",
                "snapshot": rec.get("snapshot") or "",
                "confidence": rec["confidence"],
                "evidenceIds": rec["evidenceIds"],
                "evidenceSpan": it["spanMeta"],
                "_distSpawn": math.hypot(sx - spawn_x, sz - spawn_z),
                "_hasStreet": 0 if it["streetName"] else 1,
            })

    candidate_count = len(placed_all)
    if len(placed_all) > MAX_HOUSE_NUMBERS_PER_SCENE:
        placed_all.sort(key=lambda h: (h["_hasStreet"], h["_distSpawn"], str(h["id"])))
        placed_all = placed_all[:MAX_HOUSE_NUMBERS_PER_SCENE]

    for h in placed_all:
        h.pop("_distSpawn", None)
        h.pop("_hasStreet", None)

    placed_all.sort(key=lambda h: (str(h["buildingId"]), int(h["edgeIndex"]), float(h["t"])))
    return placed_all, candidate_count


def solve_ground(
    *,
    scene_name: str,
    input_paths: list[Path],
    output_path: Path,
    corridor_radius_m: float | None = None,
    forbid_commercial: bool = True,
    assets_dir: Path = ASSETS_CITY_DIR,
    source_dir: Path = SOURCE_DIR,
    repo_root: Path = REPO_ROOT,
    scene_override: dict[str, Any] | None = None,
    way_tags_override: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run deterministic L1 -> L2 ground constraint solver and write JSON to output_path."""
    raw_records, input_licenses = _load_input_documents(input_paths)
    non_dist_set = set(schema.NON_DISTRIBUTABLE_LICENSES)
    input_non_dist = {l for l in input_licenses if not schema.is_distributable_license(l)}

    # Hard leak guard: even with --allow-commercial, never write non-distributable
    # inputs to a tracked repo path outside tmp/ or world/tools/build-city/local-poi/.
    if input_non_dist and not is_safe_non_distributable_output(output_path, repo_root=repo_root):
        raise PermissionError(
            f"Refusing to write non-distributable license data ({sorted(input_non_dist)}) "
            f"to protected path: {output_path}. Allowed repo paths: tmp/ or world/tools/build-city/local-poi/."
        )

    scene = scene_override if scene_override is not None else load_scene(scene_name, assets_dir=assets_dir)
    way_tags = way_tags_override if way_tags_override is not None else load_osm_way_tags(scene_name, source_dir=source_dir)

    origin = tuple(scene["origin"])
    bounds = [float(v) for v in scene["bounds"]]
    xmin, zmin, xmax, zmax = bounds
    spawn = scene.get("spawn") or [0.0, 0.0, 0.0]
    spawn_x = float(spawn[0])
    spawn_z = float(spawn[-1])
    to_local = build_city.frame(origin)

    rejected_non_distributable = 0
    out_of_bounds_count = 0
    outside_corridor_count = 0
    projected_records: list[dict[str, Any]] = []

    for rec in raw_records:
        lic = str(rec.get("license") or "")
        if forbid_commercial and not schema.is_distributable_license(lic):
            rejected_non_distributable += 1
            continue

        item = _enrich_record_semantics(rec)
        x, z = to_local(float(item["lon"]), float(item["lat"]))
        if not (xmin <= x <= xmax and zmin <= z <= zmax):
            out_of_bounds_count += 1
            continue
        if corridor_radius_m is not None and math.hypot(x - spawn_x, z - spawn_z) > corridor_radius_m:
            outside_corridor_count += 1
            continue

        item["x"] = x
        item["z"] = z
        projected_records.append(item)

    merged_records, dedup_merged_count = _dedup_records(projected_records)

    roads = enrich_roads(scene.get("roads") or [], way_tags)
    walkable_roads = [r for r in roads if r["isWalkable"]]
    non_expressway_roads = [
        r for r in roads
        if str(r["tags"].get("highway") or "").strip().lower() not in NON_WALKABLE_HIGHWAYS
        and str(r["tags"].get("tunnel") or "").strip().lower() not in NON_WALKABLE_TUNNELS
    ]
    archway_roads = walkable_roads if walkable_roads else non_expressway_roads

    bldg_entries, bldg_tree = _build_building_index(scene.get("buildings") or [])
    walkable_tree = STRtree([r["line"] for r in walkable_roads]) if walkable_roads else None

    archways, rejected_archway_guard, skipped_unnamed_archways = _solve_archways(
        merged_records, archway_roads, bounds, bldg_entries, bldg_tree
    )
    ground_shops, directory_boards, shop_stats = _solve_ground_shops(
        merged_records, bldg_entries, bldg_tree, walkable_roads, walkable_tree, bounds=bounds
    )
    tower_inferences = _solve_tower_inferences(merged_records, bldg_entries, bldg_tree)
    civic_snapshot = max((str(r.get("snapshot") or "") for r in merged_records), default="") or "2026-12-18"
    street_signs, street_sign_candidate_count = _solve_street_signs(
        walkable_roads, roads, bldg_entries, bldg_tree, bounds, spawn, corridor_radius_m, civic_snapshot
    )
    house_numbers, house_number_candidate_count = _solve_house_numbers(
        merged_records, bldg_entries, bldg_tree, walkable_roads, walkable_tree, bounds, spawn
    )

    license_counter: Counter[str] = Counter()
    for rec in merged_records:
        for lic in rec["licenses"]:
            license_counter[lic] += 1
    present_licenses = sorted(license_counter.keys())
    present_non_dist = sorted(l for l in present_licenses if not schema.is_distributable_license(l))

    matched_ground = len(ground_shops) + shop_stats["directoryEntryCount"]
    eligible_ground = matched_ground + shop_stats["unmatchedGroundShopCount"]
    matched_ratio = round(matched_ground / eligible_ground, 4) if eligible_ground > 0 else 1.0

    result = {
        "version": 1,
        "scene": scene_name,
        "bounds": bounds,
        "corridorRadiusM": corridor_radius_m,
        "stats": {
            "inputFiles": [str(p) for p in input_paths],
            "inputRecordCount": len(raw_records),
            "rejectedNonDistributable": rejected_non_distributable,
            "outOfBoundsCount": out_of_bounds_count,
            "outsideCorridorCount": outside_corridor_count,
            "dedupMergedCount": dedup_merged_count,
            "mergedRecordCount": len(merged_records),
            "rejectedArchwayGuard": rejected_archway_guard,
            "skippedUnnamedArchways": skipped_unnamed_archways,
            "rejectedUnderground": shop_stats["rejectedUnderground"],
            "rejectedUpperFloor": shop_stats["rejectedUpperFloor"],
            "skippedUnnamedShops": shop_stats["skippedUnnamedShops"],
            "skippedUnnamedEntrances": shop_stats["skippedUnnamedEntrances"],
            "droppedSingleOverflowCount": shop_stats["droppedSingleOverflowCount"],
            "archwayCount": len(archways),
            "crossRoadArchwayCount": sum(1 for a in archways if a["placement"] == "cross_road"),
            "plazaArchwayCount": sum(1 for a in archways if a["placement"] == "plaza_freestanding"),
            "groundShopCount": len(ground_shops),
            "unmatchedGroundShopCount": shop_stats["unmatchedGroundShopCount"],
            "directoryBoardCount": len(directory_boards),
            "directoryEntryCount": shop_stats["directoryEntryCount"],
            "matchedGroundCount": matched_ground,
            "eligibleGroundCount": eligible_ground,
            "matchedRatio": matched_ratio,
            "towerInferenceCount": len(tower_inferences),
            "streetSignCount": len(street_signs),
            "streetSignCandidateCount": street_sign_candidate_count,
            "houseNumberCount": len(house_numbers),
            "houseNumberCandidateCount": house_number_candidate_count,
            "totalStreetEdgeCapacity": shop_stats["totalStreetEdgeCapacity"],
            "occupiedSlots": shop_stats["occupiedSlots"],
            "emptySlots": shop_stats["emptySlots"],
            "buildingCount": len(bldg_entries),
            "roadCount": len(roads),
            "walkableRoadCount": len(walkable_roads),
        },
        "licenseAudit": {
            "forbidCommercial": bool(forbid_commercial),
            "distributable": len(present_non_dist) == 0,
            "licenses": present_licenses,
            "licenseCounts": {k: license_counter[k] for k in present_licenses},
            "hasNonDistributable": len(present_non_dist) > 0,
            "nonDistributableLicensesPresent": present_non_dist,
        },
        "archways": archways,
        "groundShops": ground_shops,
        "directoryBoards": directory_boards,
        "towerInferences": tower_inferences,
        "streetSigns": street_signs,
        "houseNumbers": house_numbers,
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return result


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Deterministic L1 -> L2 ground POI constraint solver.")
    parser.add_argument("--scene", required=True, help="Scene id in build_city.SCENES (e.g. futian, chaozhou)")
    parser.add_argument("--inputs", nargs="+", required=True, help="One or more normalized L2 POI JSON files")
    parser.add_argument("--output", required=True, help="Output solved ground-L2 JSON path")
    parser.add_argument("--corridor-radius-m", type=float, default=None, help="Optional radius (m) around spawn")
    parser.add_argument(
        "--forbid-commercial",
        dest="forbid_commercial",
        action="store_true",
        default=True,
        help="Reject LOCAL_NON_DISTRIBUTABLE records from output (default: True)",
    )
    parser.add_argument(
        "--allow-commercial",
        dest="forbid_commercial",
        action="store_false",
        help="Allow LOCAL_NON_DISTRIBUTABLE records (only to tmp/ or world/tools/build-city/local-poi/)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        res = solve_ground(
            scene_name=args.scene,
            input_paths=[Path(p) for p in args.inputs],
            output_path=Path(args.output),
            corridor_radius_m=args.corridor_radius_m,
            forbid_commercial=args.forbid_commercial,
        )
    except PermissionError as exc:
        print(f"[ERROR] Compliance guard blocked write: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] solve_ground failed: {exc}", file=sys.stderr)
        return 1

    st = res["stats"]
    print(
        f"[OK] scene={res['scene']} archways={st['archwayCount']} "
        f"groundShops={st['groundShopCount']} directoryBoards={st['directoryBoardCount']} "
        f"streetSigns={st['streetSignCount']} houseNumbers={st['houseNumberCount']} "
        f"towerInferences={st['towerInferenceCount']} distributable={res['licenseAudit']['distributable']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
