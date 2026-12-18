"""Commercial POI fetcher (Amap / Tencent / Baidu) with strict key & license isolation.

- API keys are read ONLY from environment variables (AMAP_KEY / TENCENT_KEY / BAIDU_AK).
- Coordinates are converted from GCJ-02 (Amap/Tencent) or BD-09 (Baidu) to WGS84.
- Output is strictly tagged LOCAL_NON_DISTRIBUTABLE and restricted to:
  world/tools/build-city/local-poi/<scene>-<provider>.json
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
LOCAL_POI_DIR = BUILD_CITY_DIR / "local-poi"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

from coords import bd09_to_wgs84, frame_wgs84, gcj02_to_wgs84, wgs84_to_bd09, wgs84_to_gcj02  # noqa: E402
from schema import build_l2_document, normalize_record  # noqa: E402

PROVIDER_ENV = {
    "amap": "AMAP_KEY",
    "tencent": "TENCENT_KEY",
    "baidu": "BAIDU_AK",
}

# Calibrated land center for scenes whose build_city.SCENES origin falls in water.
CALIBRATED_AMAP_ORIGINS: dict[str, tuple[float, float]] = {
    # Old zhuhai origin (113.600, 22.300) fell in Lingdingyang water (only 277 buildings within 2.5km).
    # Calibrated from real building geometry -> Xiangzhou built-up core (7,934 buildings within 2.5km).
    "zhuhai": (113.55640, 22.26856),
}

# Multi-center AMap anchors: (lon, lat, radius_m) clusters derived from real building-density clustering.
MULTI_CENTER_AMAP_ANCHORS: dict[str, tuple[tuple[float, float, float], ...]] = {
    "zhuhai": (
        (113.55640, 22.26856, 2500.0),  # Xiangzhou core
        (113.56580, 22.24078, 2500.0),  # Jida / Gongbei east
        (113.59001, 22.35460, 2500.0),  # Tangjiawan
        (113.57512, 22.30904, 2500.0),  # Meixi / Xinhu north
    ),
    "guangzhou": (
        (113.30740, 23.08401, 2500.0),  # Haizhu Kecun-Lujing
        (113.39325, 23.12439, 2500.0),  # Tianhe East Chebei-Tangxia
        (113.32553, 23.16979, 2500.0),  # Tianhe North Yantang-Longdong
        (113.30105, 23.13881, 2500.0),  # Yuexiu Dongshankou-Taojin
        (113.34579, 23.08319, 2500.0),  # Haizhu East Pazhou-Chigang
    ),
    "foshan": (
        (113.12603, 23.04324, 2500.0),  # Chancheng Zumiao-Jihua
        (113.18350, 23.04439, 2500.0),  # Nanhai Guicheng South
        (113.12091, 23.08469, 2500.0),  # Nanhai Dali-Luocun
        (113.16481, 23.10730, 2500.0),  # Nanhai Huangqi-Yanbu
        (113.22911, 23.11983, 2500.0),  # Nanhai Pingzhou-Sanshan East
    ),
    "dongguan": (
        (113.77024, 23.04749, 2500.0),  # Guancheng-Nancheng CBD
        (113.82969, 23.02519, 2500.0),  # Dongcheng-Liaobu West
        (113.81505, 23.06016, 2500.0),  # Dongcheng North-Gaobu
        (113.77622, 23.00318, 2500.0),  # Nancheng South-Houjie North
        (113.86343, 23.06155, 2500.0),  # Chashan-Shipai
    ),
    "zhongshan": (
        (113.38050, 22.52644, 2500.0),  # Shiqi-Xiqu core
        (113.44862, 22.54141, 2500.0),  # Torch High-Tech Zone
        (113.41477, 22.51367, 2500.0),  # Dongqu core
        (113.34137, 22.52280, 2500.0),  # Shaxi-Dachong
        (113.36216, 22.56329, 2500.0),  # Gangkou-Shiqi North
    ),
    "jiangmen": (
        (113.08064, 22.58665, 2500.0),  # Pengjiang Old Core
        (113.07621, 22.54991, 2500.0),  # Jianghai-Baisha South
        (113.12390, 22.64957, 2500.0),  # Binjiang New District-Tangxia
        (113.13067, 22.58188, 2500.0),  # Jianghai High-Tech East
        (113.05619, 22.62602, 2500.0),  # Pengjiang North-Duruan
    ),
    "huizhou": (
        (114.40577, 23.08405, 2500.0),  # Huicheng Henan'an-Maidi
        (114.41992, 23.13933, 2500.0),  # Jiangbei CBD
        (114.41189, 23.17476, 2500.0),  # Xiaojinkou
        (114.45036, 23.11130, 2500.0),  # Shuikou-Dongjiang High-Tech
        (114.38648, 23.11622, 2500.0),  # Huicheng West Xihu-Longfeng
    ),
}


def load_scene_origin(scene: str) -> tuple[float, float]:
    import build_city

    if scene not in build_city.SCENES:
        raise SystemExit(f"Unknown scene {scene!r}; available: {', '.join(build_city.SCENE_NAMES)}")
    return tuple(build_city.SCENES[scene]["origin"])


def resolve_amap_origin(scene: str) -> tuple[float, float]:
    """Return calibrated land origin for AMap scanning when SCENES origin sits over water."""
    if scene in CALIBRATED_AMAP_ORIGINS:
        # Still validate scene existence against build_city.SCENES
        load_scene_origin(scene)
        return CALIBRATED_AMAP_ORIGINS[scene]
    return load_scene_origin(scene)


def resolve_amap_centers(
    scene: str,
    radius_m: float,
    multi_center: bool = False,
    use_preset_radius: bool = True,
) -> list[tuple[float, float, float]]:
    """Return list of (lon, lat, radius_m) scan anchors for a scene."""
    if multi_center and scene in MULTI_CENTER_AMAP_ANCHORS:
        load_scene_origin(scene)
        anchors = MULTI_CENTER_AMAP_ANCHORS[scene]
        if use_preset_radius:
            return list(anchors)
        return [(lon, lat, float(radius_m)) for lon, lat, _ in anchors]
    lon, lat = resolve_amap_origin(scene)
    return [(lon, lat, float(radius_m))]


def resolve_isolated_output(scene: str, provider: str, requested_out: Path | None) -> Path:
    canonical = (LOCAL_POI_DIR / f"{scene}-{provider}.json").resolve()
    if requested_out is None:
        return canonical
    resolved = requested_out.resolve()
    if resolved != canonical:
        raise SystemExit(
            f"Refusing non-isolated output path {requested_out}; "
            f"LOCAL_NON_DISTRIBUTABLE data may only be written to {canonical}"
        )
    return canonical


def build_grid_centers(origin: tuple[float, float], radius_m: float, grid_m: float) -> list[tuple[float, float]]:
    if radius_m <= 0 or grid_m <= 0:
        raise SystemExit("--radius-m and --grid-m must be positive")
    to_local = frame_wgs84(origin)
    dx, _ = to_local(origin[0] + 1.0, origin[1])
    _, dz = to_local(origin[0], origin[1] + 1.0)
    m_per_lon = abs(dx)
    m_per_lat = abs(dz)

    steps = max(0, math.ceil(radius_m / grid_m) - 1)
    centers: list[tuple[float, float]] = []
    for ix in range(-steps, steps + 1):
        for iy in range(-steps, steps + 1):
            mx = ix * grid_m
            my = iy * grid_m
            if math.hypot(mx, my) <= radius_m + grid_m * 0.5:
                centers.append((origin[0] + mx / m_per_lon, origin[1] + my / m_per_lat))
    return centers or [origin]


def build_multi_grid_centers(
    scan_centers: list[tuple[float, float, float]],
    grid_m: float,
    dedup_factor: float = 0.65,
) -> tuple[list[tuple[float, float]], int]:
    """Generate merged grid points from multiple (lon, lat, radius_m) anchors, deduplicated within dedup_factor * grid_m.

    Returns (deduped_points, raw_point_count).
    """
    if not scan_centers:
        raise ValueError("scan_centers must not be empty")
    if grid_m <= 0:
        raise SystemExit("--grid-m must be positive")
    if dedup_factor < 0:
        raise ValueError("dedup_factor must be non-negative")

    ref_origin = (float(scan_centers[0][0]), float(scan_centers[0][1]))
    to_local = frame_wgs84(ref_origin)
    min_dist = dedup_factor * grid_m
    min_dist_sq = min_dist * min_dist

    buckets: dict[tuple[int, int], list[tuple[float, float]]] = {}
    kept: list[tuple[float, float]] = []
    raw_count = 0

    for clon, clat, cradius in scan_centers:
        pts = build_grid_centers((float(clon), float(clat)), float(cradius), grid_m)
        raw_count += len(pts)
        for lon, lat in pts:
            if min_dist <= 0:
                kept.append((lon, lat))
                continue
            lx, lz = to_local(lon, lat)
            bx = int(math.floor(lx / min_dist))
            bz = int(math.floor(lz / min_dist))
            too_close = False
            for dx in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    for kx, kz in buckets.get((bx + dx, bz + dz), ()):
                        if (lx - kx) ** 2 + (lz - kz) ** 2 < min_dist_sq:
                            too_close = True
                            break
                    if too_close:
                        break
                if too_close:
                    break
            if not too_close:
                buckets.setdefault((bx, bz), []).append((lx, lz))
                kept.append((lon, lat))

    return kept, raw_count


def load_existing_records_by_id(path: Path) -> dict[str, dict]:
    """Load existing L2 POI records keyed by record['id'] for incremental merge."""
    if not path.is_file():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    out: dict[str, dict] = {}
    for rec in doc.get("records") or []:
        if isinstance(rec, dict) and isinstance(rec.get("id"), str) and rec["id"]:
            out[rec["id"]] = rec
    return out


def _redact_url_error(exc: Exception, key: str) -> str:
    return str(exc).replace(key, "***REDACTED***") if key else str(exc)


def _http_get_json(url: str, key: str, timeout_s: int = 20) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "aio-world-local-poi/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
        raise RuntimeError(_redact_url_error(exc, key)) from None


def _fetch_amap_cell(lon: float, lat: float, cell_radius_m: int, key: str, max_pages: int = 3) -> list[dict]:
    g_lon, g_lat = wgs84_to_gcj02(lon, lat)
    items: list[dict] = []
    for page in range(1, max_pages + 1):
        params = urllib.parse.urlencode({
            "key": key,
            "location": f"{g_lon:.6f},{g_lat:.6f}",
            "types": "050000|060000|070000|080000|090000|100000|110000|160000",
            "radius": str(cell_radius_m),
            "offset": "25",
            "page": str(page),
            "extensions": "all",
        })
        data = None
        for attempt in range(3):
            time.sleep(0.42)
            data = _http_get_json(f"https://restapi.amap.com/v3/place/around?{params}", key)
            if data.get("status") == "1":
                break
            if data.get("infocode") == "10021" and attempt < 2:
                time.sleep(1.5)
                continue
            raise RuntimeError(f"Amap API error: infocode={data.get('infocode')} info={data.get('info')}")
        pois = (data or {}).get("pois") or []
        items.extend(pois)
        if len(pois) < 25:
            break
    return items


def _fetch_tencent_cell(lon: float, lat: float, cell_radius_m: int, key: str, max_pages: int = 3) -> list[dict]:
    g_lon, g_lat = wgs84_to_gcj02(lon, lat)
    items: list[dict] = []
    for page in range(1, max_pages + 1):
        params = urllib.parse.urlencode({
            "key": key,
            "boundary": f"nearby({g_lat:.6f},{g_lon:.6f},{cell_radius_m},1)",
            "page_size": "20",
            "page_index": str(page),
        })
        data = _http_get_json(f"https://apis.map.qq.com/ws/place/v1/explore?{params}", key)
        if data.get("status") != 0:
            raise RuntimeError(f"Tencent Map API error: status={data.get('status')} message={data.get('message')}")
        pois = data.get("data") or []
        items.extend(pois)
        if len(pois) < 20:
            break
    return items


def _fetch_baidu_cell(lon: float, lat: float, cell_radius_m: int, key: str, max_pages: int = 3) -> list[dict]:
    b_lon, b_lat = wgs84_to_bd09(lon, lat)
    items: list[dict] = []
    for page in range(0, max_pages):
        params = urllib.parse.urlencode({
            "ak": key,
            "query": "美食$购物$生活服务$酒店$景点",
            "location": f"{b_lat:.6f},{b_lon:.6f}",
            "radius": str(cell_radius_m),
            "output": "json",
            "page_size": "20",
            "page_num": str(page),
        })
        data = _http_get_json(f"https://api.map.baidu.com/place/v2/search?{params}", key)
        if data.get("status") != 0:
            raise RuntimeError(f"Baidu Map API error: status={data.get('status')} message={data.get('message')}")
        pois = data.get("results") or []
        items.extend(pois)
        if len(pois) < 20:
            break
    return items


def _normalize_provider_item(provider: str, raw: dict, snapshot: str) -> dict | None:
    if provider == "amap":
        pid = raw.get("id")
        loc = str(raw.get("location") or "")
        if not pid or "," not in loc:
            return None
        g_lon, g_lat = (float(v) for v in loc.split(",", 1))
        w_lon, w_lat = gcj02_to_wgs84(g_lon, g_lat)
        raw_cat = str(raw.get("type") or "amap:poi")
        kind = raw_cat.split(";")[-1] if ";" in raw_cat else raw_cat
        addr = raw.get("address") if isinstance(raw.get("address"), str) else None
        tags = None
        indoor = raw.get("indoor_data")
        if isinstance(indoor, dict):
            tf = indoor.get("truefloor") or indoor.get("floor")
            if isinstance(tf, str) and tf.strip():
                tags = {"addr:floor": tf.strip()}
        return normalize_record(
            record_id=f"amap:{pid}",
            name=raw.get("name") or "",
            raw_category=raw_cat,
            kind=kind,
            lon=w_lon,
            lat=w_lat,
            source="amap",
            license_name="LOCAL_NON_DISTRIBUTABLE",
            snapshot=snapshot,
            address=addr,
            tags=tags,
            confidence=0.9,
        )

    if provider == "tencent":
        pid = raw.get("id")
        loc = raw.get("location") or {}
        if not pid or loc.get("lng") is None or loc.get("lat") is None:
            return None
        w_lon, w_lat = gcj02_to_wgs84(float(loc["lng"]), float(loc["lat"]))
        raw_cat = str(raw.get("category") or "tencent:poi")
        kind = raw_cat.split(":")[-1]
        return normalize_record(
            record_id=f"tencent:{pid}",
            name=raw.get("title") or "",
            raw_category=raw_cat,
            kind=kind,
            lon=w_lon,
            lat=w_lat,
            source="tencent",
            license_name="LOCAL_NON_DISTRIBUTABLE",
            snapshot=snapshot,
            address=raw.get("address"),
            confidence=0.9,
        )

    if provider == "baidu":
        pid = raw.get("uid")
        loc = raw.get("location") or {}
        if not pid or loc.get("lng") is None or loc.get("lat") is None:
            return None
        w_lon, w_lat = bd09_to_wgs84(float(loc["lng"]), float(loc["lat"]))
        raw_cat = str((raw.get("detail_info") or {}).get("tag") or "baidu:poi")
        kind = raw_cat.split(";")[-1]
        return normalize_record(
            record_id=f"baidu:{pid}",
            name=raw.get("name") or "",
            raw_category=raw_cat,
            kind=kind,
            lon=w_lon,
            lat=w_lat,
            source="baidu",
            license_name="LOCAL_NON_DISTRIBUTABLE",
            snapshot=snapshot,
            address=raw.get("address"),
            confidence=0.9,
        )

    return None


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch local non-distributable commercial POIs")
    parser.add_argument("--provider", choices=tuple(PROVIDER_ENV), required=True)
    parser.add_argument("--scene", required=True, help="Scene name in build_city.SCENES")
    parser.add_argument("--radius-m", type=float, default=300.0, help="Search radius in meters (default: 300)")
    parser.add_argument("--grid-m", type=float, default=250.0, help="Grid step in meters (default: 250)")
    parser.add_argument("--max-pages", type=int, default=3, help="Max API pages per grid cell (default: 3)")
    parser.add_argument("--multi-center", action="store_true", help="Use calibrated multi-center anchors for AMap when available")
    parser.add_argument("--dedup-factor", type=float, default=0.65, help="Multi-center grid dedup spacing factor * grid_m (default: 0.65)")
    parser.add_argument("--no-merge", action="store_true", help="Overwrite existing output instead of incremental id merge")
    parser.add_argument("--out", type=Path, help="Must match world/tools/build-city/local-poi/<scene>-<provider>.json")
    parser.add_argument("--dry-run", action="store_true", help="Plan grid and print budget without API calls")
    args = parser.parse_args(argv)

    if args.provider == "amap":
        scan_centers = resolve_amap_centers(args.scene, args.radius_m, multi_center=args.multi_center)
        origin = (scan_centers[0][0], scan_centers[0][1])
    else:
        origin = load_scene_origin(args.scene)
        scan_centers = [(origin[0], origin[1], args.radius_m)]

    out_path = resolve_isolated_output(args.scene, args.provider, args.out)
    centers, raw_cells = build_multi_grid_centers(scan_centers, args.grid_m, dedup_factor=args.dedup_factor)
    cell_radius_m = max(50, math.ceil(args.grid_m * math.sqrt(2.0) / 2.0))
    env_name = PROVIDER_ENV[args.provider]
    key = os.environ.get(env_name, "").strip()

    if args.dry_run:
        print(json.dumps({
            "dryRun": True,
            "provider": args.provider,
            "scene": args.scene,
            "origin": list(origin),
            "centers": [[c[0], c[1], c[2]] for c in scan_centers],
            "radiusM": args.radius_m,
            "gridM": args.grid_m,
            "cellRadiusM": cell_radius_m,
            "rawGridCells": raw_cells,
            "gridCells": len(centers),
            "estimatedMaxCalls": len(centers) * args.max_pages,
            "license": "LOCAL_NON_DISTRIBUTABLE",
            "keyEnvVar": env_name,
            "keyPresent": bool(key),
            "outputPath": str(out_path),
        }, ensure_ascii=False, indent=2))
        return 0

    if not key:
        print(f"ERROR: Environment variable {env_name} is not set.", file=sys.stderr)
        return 2

    fetcher = {
        "amap": _fetch_amap_cell,
        "tencent": _fetch_tencent_cell,
        "baidu": _fetch_baidu_cell,
    }[args.provider]

    snapshot = _dt.date.today().isoformat()
    by_id: dict[str, dict] = {} if args.no_merge else load_existing_records_by_id(out_path)
    for lon, lat in centers:
        raw_items = fetcher(lon, lat, cell_radius_m, key, max_pages=args.max_pages)
        for item in raw_items:
            rec = _normalize_provider_item(args.provider, item, snapshot)
            if rec is not None:
                by_id[rec["id"]] = rec

    records = [by_id[k] for k in sorted(by_id)]
    doc = build_l2_document(
        scene=args.scene,
        source=args.provider,
        license_name="LOCAL_NON_DISTRIBUTABLE",
        records=records,
        snapshot=snapshot,
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({
        "provider": args.provider,
        "scene": args.scene,
        "gridCells": len(centers),
        "total": len(records),
        "license": "LOCAL_NON_DISTRIBUTABLE",
        "out": str(out_path),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
