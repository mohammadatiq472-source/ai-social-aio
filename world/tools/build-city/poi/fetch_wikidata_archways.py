"""Fetch Guangdong/Chaozhou/Shenzhen historic archways & city gates from Wikidata SPARQL."""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from schema import build_l2_document, is_true_archway, normalize_record  # noqa: E402

WIKIDATA_SPARQL = "https://query.wikidata.org/sparql"
_POINT_RE = re.compile(r"Point\(\s*([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s*\)", re.IGNORECASE)

# Two fast geospatial queries using Blazegraph wikibase:box over Guangdong:
# 1) Typed paifang (Q1518220), city gate (Q82117), triumphal/memorial arch (Q1343246), torii/gatehouse (Q1150957)
# 2) Any geolocated item in Guangdong whose Chinese/English label matches archway/gate terms
SPARQL_TYPED_GD = """
SELECT DISTINCT ?item ?itemLabel ?coord ?cls ?clsLabel WHERE {
  VALUES ?cls { wd:Q1518220 wd:Q82117 wd:Q1343246 wd:Q1150957 }
  SERVICE wikibase:box {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:cornerSouthWest "Point(109.6 20.2)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(117.3 25.5)"^^geo:wktLiteral .
  }
  ?item wdt:P31/wdt:P279* ?cls .
  SERVICE wikibase:label { bd:serviceParam wikibase:language "zh-hans,zh-cn,zh,en". }
}
LIMIT 500
"""

SPARQL_LABEL_GD = """
SELECT DISTINCT ?item ?itemLabel ?coord WHERE {
  SERVICE wikibase:box {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:cornerSouthWest "Point(109.6 20.2)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(117.3 25.5)"^^geo:wktLiteral .
  }
  ?item rdfs:label ?lbl .
  FILTER(LANG(?lbl) IN ("zh", "zh-hans", "zh-cn", "zh-hant"))
  FILTER(REGEX(?lbl, "(牌坊|牌楼|门楼|城楼)"))
  SERVICE wikibase:label { bd:serviceParam wikibase:language "zh-hans,zh-cn,zh,en". }
}
LIMIT 500
"""


def run_sparql(query: str, timeout_s: int = 60) -> list[dict]:
    url = f"{WIKIDATA_SPARQL}?{urllib.parse.urlencode({'query': query, 'format': 'json'})}"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/sparql-results+json",
            "User-Agent": "aio-world-poi-extractor/1.0 (https://github.com/mohammadatiq472-source/ai-social-aio)",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data.get("results", {}).get("bindings", [])


def parse_wkt_point(wkt: str) -> tuple[float, float] | None:
    m = _POINT_RE.match(wkt.strip())
    if not m:
        return None
    return float(m.group(1)), float(m.group(2))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch Guangdong/Chaozhou/Shenzhen archways from Wikidata")
    parser.add_argument("--scene", default="guangdong", help="Target scene label (default: guangdong)")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("tmp/poi-pilot/gd-wikidata-archways.json"),
        help="Output L2 POI JSON path",
    )
    args = parser.parse_args(argv)

    candidates: dict[str, dict] = {}

    for query_name, query in (("typed", SPARQL_TYPED_GD), ("label", SPARQL_LABEL_GD)):
        try:
            bindings = run_sparql(query)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
            print(f"ERROR: Wikidata SPARQL ({query_name}) failed: {exc}", file=sys.stderr)
            return 2

        for row in bindings:
            uri = (row.get("item") or {}).get("value", "")
            qid = uri.rsplit("/", 1)[-1] if "/" in uri else uri
            if not qid.startswith("Q"):
                continue
            coord_wkt = (row.get("coord") or {}).get("value", "")
            pt = parse_wkt_point(coord_wkt)
            if pt is None:
                continue
            label = (row.get("itemLabel") or {}).get("value", "").strip()
            cls_uri = (row.get("cls") or {}).get("value", "")
            cls_qid = cls_uri.rsplit("/", 1)[-1] if "/" in cls_uri else ""
            existing = candidates.get(qid)
            if existing is None:
                candidates[qid] = {
                    "qid": qid,
                    "label": label,
                    "lon": pt[0],
                    "lat": pt[1],
                    "cls": cls_qid,
                }
            elif cls_qid and not existing["cls"]:
                existing["cls"] = cls_qid

    snapshot = _dt.date.today().isoformat()
    records = []
    filtered_out = []
    for qid in sorted(candidates):
        item = candidates[qid]
        cls_qid = item["cls"]
        if cls_qid in ("Q1518220", "Q1343246"):
            tags = {"historic": "arch"}
            raw_cat = f"wikidata:{cls_qid}(arch)"
            kind = "paifang"
        elif cls_qid in ("Q82117", "Q1150957"):
            tags = {"historic": "city_gate"}
            raw_cat = f"wikidata:{cls_qid}(city_gate)"
            kind = "city_gate"
        else:
            tags = {"historic": "monument"}
            raw_cat = "wikidata:archway_label"
            kind = "archway"

        if not is_true_archway(item["label"], raw_cat, tags):
            filtered_out.append({"id": qid, "name": item["label"]})
            continue

        records.append(normalize_record(
            record_id=f"wikidata:{qid}",
            name=item["label"],
            raw_category=raw_cat,
            kind=kind,
            lon=item["lon"],
            lat=item["lat"],
            source="wikidata",
            license_name="CC0",
            snapshot=snapshot,
            tags=tags,
            entity_type="archway",
            confidence=0.9,
        ))

    doc = build_l2_document(
        scene=args.scene,
        source="wikidata",
        license_name="CC0",
        records=records,
        snapshot=snapshot,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "scene": args.scene,
        "out": str(args.out),
        "candidates": len(candidates),
        "filteredOut": len(filtered_out),
        "total": len(records),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
