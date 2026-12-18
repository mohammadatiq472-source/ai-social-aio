"""Fetch OSM L2 POIs for a build_city scene via Overpass mirrors or local PBF."""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

from coords import frame_wgs84  # noqa: E402
from schema import build_l2_document, extract_osm_poi_record  # noqa: E402

OVERPASS_MIRRORS: tuple[str, ...] = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)


def load_scene_cfg(scene: str) -> dict:
    import build_city

    if scene not in build_city.SCENES:
        raise SystemExit(f"Unknown scene {scene!r}; available: {', '.join(build_city.SCENE_NAMES)}")
    return build_city.SCENES[scene]


def radius_to_bbox(origin: tuple[float, float], radius_m: float) -> tuple[float, float, float, float]:
    to_local = frame_wgs84(origin)
    dx1, dz1 = to_local(origin[0] + 1.0, origin[1])
    dx2, dz2 = to_local(origin[0], origin[1] + 1.0)
    meters_per_lon = abs(dx1)
    meters_per_lat = abs(dz2)
    dlon = radius_m / meters_per_lon
    dlat = radius_m / meters_per_lat
    return (
        origin[0] - dlon,
        origin[1] - dlat,
        origin[0] + dlon,
        origin[1] + dlat,
    )


def overpass_poi_query(bbox: tuple[float, float, float, float], timeout_s: int = 120) -> str:
    w, s, e, n = bbox
    b = f"({s:.6f},{w:.6f},{n:.6f},{e:.6f})"
    clauses = [
        f'node["shop"]{b};way["shop"]{b};',
        f'node["amenity"]{b};way["amenity"]{b};',
        f'node["historic"]{b};way["historic"]{b};',
        f'node["barrier"="gate"]{b};way["barrier"="gate"]{b};',
        f'node["addr:housenumber"]{b};way["addr:housenumber"]{b};',
        f'node["entrance"]{b};way["entrance"]{b};',
        f'node["tourism"]{b};way["tourism"]{b};',
        f'node["office"]{b};way["office"]{b};',
    ]
    return f"[out:json][timeout:{timeout_s}];({''.join(clauses)});out center tags;"


def _subdivide_bbox(bbox: tuple[float, float, float, float]) -> list[tuple[float, float, float, float]]:
    w, s, e, n = bbox
    mw = (w + e) / 2.0
    ms = (s + n) / 2.0
    return [
        (w, s, mw, ms),
        (mw, s, e, ms),
        (w, ms, mw, n),
        (mw, ms, e, n),
    ]


def fetch_overpass_json(bbox: tuple[float, float, float, float], timeout_s: int = 90, _depth: int = 0) -> dict:
    query = overpass_poi_query(bbox, timeout_s=timeout_s)
    body = urllib.parse.urlencode({"data": query}).encode("utf-8")
    errors: list[str] = []
    for url in OVERPASS_MIRRORS:
        for attempt in range(2):
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "User-Agent": "aio-world-poi-extractor/1.0",
                    "Accept": "application/json",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=timeout_s + 30) as resp:
                    status = getattr(resp, "status", None)
                    raw = resp.read().decode("utf-8", errors="replace")
                if not raw.strip():
                    errors.append(f"{url}: empty body (HTTP {status})")
                    time.sleep(2.0)
                    continue
                data = json.loads(raw)
                if data.get("remark"):
                    errors.append(f"{url}: remark={data['remark']}")
                    break
                return data
            except json.JSONDecodeError as exc:
                snippet = raw[:160].replace("\n", " ")
                errors.append(f"{url}: JSONDecodeError({exc}) body={snippet!r}")
                time.sleep(2.0)
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                errors.append(f"{url}: {exc}")
                time.sleep(2.0)
    if _depth == 0:
        merged_elements: list[dict] = []
        osm3s_meta = {}
        for sub in _subdivide_bbox(bbox):
            sub_data = fetch_overpass_json(sub, timeout_s=timeout_s, _depth=1)
            if not osm3s_meta and sub_data.get("osm3s"):
                osm3s_meta = sub_data["osm3s"]
            merged_elements.extend(sub_data.get("elements", []))
        return {"version": 0.6, "osm3s": osm3s_meta, "elements": merged_elements}
    raise RuntimeError("All Overpass mirrors failed:\n  " + "\n  ".join(errors))


def records_from_overpass(payload: dict, snapshot: str | None = None) -> list[dict]:
    ts = ((payload.get("osm3s") or {}).get("timestamp_osm_base") or "")[:10]
    snap = snapshot or (ts if len(ts) == 10 else _dt.date.today().isoformat())
    seen: set[str] = set()
    records: list[dict] = []
    for elem in payload.get("elements", []):
        etype = elem.get("type")
        if etype not in ("node", "way"):
            continue
        eid = elem.get("id")
        tags = elem.get("tags") or {}
        if etype == "node":
            lon = elem.get("lon")
            lat = elem.get("lat")
        else:
            center = elem.get("center") or {}
            lon = center.get("lon")
            lat = center.get("lat")
        if lon is None or lat is None:
            continue
        rec = extract_osm_poi_record(etype, int(eid), float(lon), float(lat), tags, snapshot=snap)
        if rec is None or rec["id"] in seen:
            continue
        seen.add(rec["id"])
        records.append(rec)
    records.sort(key=lambda r: r["id"])
    return records


def records_from_pbf(pbf_path: Path, bbox: tuple[float, float, float, float], snapshot: str | None = None) -> list[dict]:
    import osmium
    from pbf_to_osm import _has_poi_tags, _way_center, bbox_hit, way_coords

    snap = snapshot or _dt.date.today().isoformat()

    class _PoiScan(osmium.SimpleHandler):
        def __init__(self):
            super().__init__()
            self.records: list[dict] = []
            self.seen: set[str] = set()

        def node(self, node):
            if not node.location.valid():
                return
            tags = dict(node.tags)
            if not _has_poi_tags(tags):
                return
            lon, lat = node.location.lon, node.location.lat
            if not bbox_hit([(lon, lat)], bbox):
                return
            rec = extract_osm_poi_record("node", node.id, lon, lat, tags, snapshot=snap)
            if rec is not None and rec["id"] not in self.seen:
                self.seen.add(rec["id"])
                self.records.append(rec)

        def way(self, way):
            tags = dict(way.tags)
            if not _has_poi_tags(tags):
                return
            coords = way_coords(way)
            if len(coords) < 2 or not bbox_hit(coords, bbox):
                return
            center = _way_center(coords)
            if center is None:
                return
            rec = extract_osm_poi_record("way", way.id, center[0], center[1], tags, snapshot=snap)
            if rec is not None and rec["id"] not in self.seen:
                self.seen.add(rec["id"])
                self.records.append(rec)

    handler = _PoiScan()
    handler.apply_file(str(pbf_path), locations=True)
    handler.records.sort(key=lambda r: r["id"])
    return handler.records


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch OSM L2 POI JSON for a build_city scene")
    parser.add_argument("--scene", required=True, help="Scene name in build_city.SCENES (e.g. futian, chaozhou)")
    parser.add_argument("--pbf", type=Path, help="Optional local .osm.pbf file (skip Overpass network calls)")
    parser.add_argument("--radius-m", type=float, help="Optional half-width in meters around scene origin")
    parser.add_argument("--out", type=Path, required=True, help="Output L2 POI JSON path")
    args = parser.parse_args(argv)

    cfg = load_scene_cfg(args.scene)
    origin = tuple(cfg["origin"])
    bbox = radius_to_bbox(origin, args.radius_m) if args.radius_m else tuple(cfg["bbox"])

    if args.pbf:
        if not args.pbf.exists():
            raise SystemExit(f"PBF file does not exist: {args.pbf}")
        records = records_from_pbf(args.pbf, bbox)
        snapshot = _dt.date.today().isoformat()
    else:
        payload = fetch_overpass_json(bbox)
        ts = ((payload.get("osm3s") or {}).get("timestamp_osm_base") or "")[:10]
        snapshot = ts if len(ts) == 10 else _dt.date.today().isoformat()
        records = records_from_overpass(payload, snapshot=snapshot)

    doc = build_l2_document(
        scene=args.scene,
        source="osm",
        license_name="ODbL",
        records=records,
        snapshot=snapshot,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")

    by_type: dict[str, int] = {}
    for rec in records:
        by_type[rec["entityType"]] = by_type.get(rec["entityType"], 0) + 1
    print(json.dumps({
        "scene": args.scene,
        "bbox": [round(v, 6) for v in bbox],
        "out": str(args.out),
        "total": len(records),
        "entityTypes": by_type,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
