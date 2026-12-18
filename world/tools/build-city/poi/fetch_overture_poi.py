"""Fetch Overture Maps Places L2 POIs from public S3 Parquet via DuckDB."""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

from schema import build_l2_document, normalize_record  # noqa: E402

DEFAULT_S3_GLOB = "s3://overturemaps-us-west-2/release/*/theme=places/type=place/*"


def load_scene_bbox(scene: str) -> tuple[float, float, float, float]:
    import build_city

    if scene not in build_city.SCENES:
        raise SystemExit(f"Unknown scene {scene!r}; available: {', '.join(build_city.SCENE_NAMES)}")
    return tuple(build_city.SCENES[scene]["bbox"])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch Overture Maps Places POIs via DuckDB + S3")
    parser.add_argument("--scene", required=True, help="Scene name in build_city.SCENES (e.g. futian, chaozhou)")
    parser.add_argument("--out", type=Path, required=True, help="Output L2 POI JSON path")
    parser.add_argument(
        "--release",
        default="*",
        help="Overture release tag (default '*' for globbing latest available release)",
    )
    args = parser.parse_args(argv)

    try:
        import duckdb  # type: ignore
    except ImportError as exc:
        print(
            f"ERROR: duckdb is not installed ({exc}). Cannot query Overture Maps S3 Parquet without fabricating data.",
            file=sys.stderr,
        )
        return 2

    west, south, east, north = load_scene_bbox(args.scene)
    s3_path = f"s3://overturemaps-us-west-2/release/{args.release}/theme=places/type=place/*"

    con = duckdb.connect(database=":memory:")
    try:
        con.execute("INSTALL httpfs; LOAD httpfs;")
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute("SET s3_region='us-west-2';")
        query = """
            SELECT
                id,
                names.primary AS primary_name,
                categories.primary AS primary_category,
                confidence,
                addresses[1].freeform AS addr_freeform,
                ST_X(geometry) AS lon,
                ST_Y(geometry) AS lat
            FROM read_parquet(?, hive_partitioning=1)
            WHERE bbox.xmin <= ? AND bbox.xmax >= ?
              AND bbox.ymin <= ? AND bbox.ymax >= ?
        """
        rows = con.execute(query, [s3_path, east, west, north, south]).fetchall()
    except Exception as exc:
        print(f"ERROR: Overture S3 query failed: {exc}", file=sys.stderr)
        return 3
    finally:
        con.close()

    snapshot = _dt.date.today().isoformat()
    records = []
    for row in rows:
        oid, name, cat, conf, addr, lon, lat = row
        if lon is None or lat is None:
            continue
        raw_cat = f"overture={cat or 'place'}"
        records.append(normalize_record(
            record_id=f"overture:{oid}",
            name=name or "",
            raw_category=raw_cat,
            kind=str(cat or "place"),
            lon=float(lon),
            lat=float(lat),
            source="overture",
            license_name="CDLA-Permissive-2.0",
            snapshot=snapshot,
            address=addr,
            confidence=float(conf) if conf is not None else 0.75,
        ))

    doc = build_l2_document(
        scene=args.scene,
        source="overture",
        license_name="CDLA-Permissive-2.0",
        records=records,
        snapshot=snapshot,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"scene": args.scene, "out": str(args.out), "total": len(records)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
