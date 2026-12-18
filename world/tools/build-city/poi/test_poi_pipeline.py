# -*- coding: utf-8 -*-
"""Offline unit tests for the L2 POI coordinate, schema, solver, and verifier pipeline."""

from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD_CITY_DIR = HERE.parent
REPO_ROOT = BUILD_CITY_DIR.parent.parent.parent
VERIFY_DIR = REPO_ROOT / "scripts" / "verify"

if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

import build_city  # noqa: E402
from poi import coords, schema, solve_ground  # noqa: E402


def _haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(math.sqrt(a))


def _make_l2_doc(scene: str, records: list[dict], license_name: str = "ODbL", source: str = "test") -> dict:
    return schema.build_l2_document(
        scene=scene,
        source=source,
        license_name=license_name,
        records=records,
        snapshot="2026-12-18",
    )


def _local_to_wgs84(origin: tuple[float, float], x: float, z: float) -> tuple[float, float]:
    """Invert build_city.frame(origin) for constructing synthetic test coordinates."""
    to_local = build_city.frame(origin)
    ox, oz = to_local(origin[0] + 1.0, origin[1] + 1.0)
    # Linear exact inverse because frame(origin) is pure affine scaling
    lon = origin[0] + x / ox
    lat = origin[1] + z / oz
    return lon, lat


class TestCoordConversions(unittest.TestCase):
    SAMPLES = [
        ("futian", (114.0540, 22.5400)),
        ("chaozhou", (116.6215, 23.6575)),
    ]

    def test_gcj02_roundtrip_under_0_1m(self) -> None:
        for label, (lon, lat) in self.SAMPLES:
            g_lon, g_lat = coords.wgs84_to_gcj02(lon, lat)
            self.assertGreater(_haversine_m(lon, lat, g_lon, g_lat), 50.0, msg=label)
            w_lon, w_lat = coords.gcj02_to_wgs84(g_lon, g_lat)
            err = _haversine_m(lon, lat, w_lon, w_lat)
            self.assertLess(err, 0.1, msg=f"{label} GCJ02 roundtrip err={err:.4f}m")

    def test_bd09_roundtrip_under_0_1m(self) -> None:
        for label, (lon, lat) in self.SAMPLES:
            b_lon, b_lat = coords.wgs84_to_bd09(lon, lat)
            self.assertGreater(_haversine_m(lon, lat, b_lon, b_lat), 50.0, msg=label)
            w_lon, w_lat = coords.bd09_to_wgs84(b_lon, b_lat)
            err = _haversine_m(lon, lat, w_lon, w_lat)
            self.assertLess(err, 0.1, msg=f"{label} BD09 roundtrip err={err:.4f}m")


class TestAddressSemanticsAndArchwayGuard(unittest.TestCase):
    def test_address_semantics(self) -> None:
        b1 = schema.parse_address_semantics("地下美食城", "福华三路88号B1层")
        self.assertTrue(b1["isUnderground"])
        self.assertFalse(b1["isGroundFloor"])
        self.assertLess(b1["floor"], 0)

        upper = schema.parse_address_semantics("某科技公司", "福华三路88号1805室")
        self.assertFalse(upper["isUnderground"])
        self.assertEqual(upper["floor"], 18)
        self.assertFalse(upper["isGroundFloor"])

        ground = schema.parse_address_semantics("街角便利店", "福华三路88号102铺")
        self.assertFalse(ground["isUnderground"])
        self.assertEqual(ground["floor"], 1)
        self.assertTrue(ground["isGroundFloor"])

        house_num = schema.parse_address_semantics("星巴克", "福华三路88号")
        self.assertFalse(house_num["isUnderground"])
        self.assertIsNone(house_num["floor"])

    def test_archway_anti_false_positive(self) -> None:
        self.assertTrue(schema.is_true_archway("太平路牌坊", "historic=memorial"))
        self.assertFalse(schema.is_true_archway("牌坊大排档", "amenity=restaurant"))
        self.assertFalse(schema.is_true_archway("牌坊街公交站", "highway=bus_stop"))
        self.assertFalse(schema.is_true_archway("牌坊酒店", "tourism=hotel"))
        self.assertFalse(schema.is_true_archway("牌坊廣場購物旅遊中心", "addr:housenumber"))


class TestConstraintSolver(unittest.TestCase):
    def _synthetic_scene(self) -> tuple[dict, dict]:
        origin = (116.6215, 23.6575)
        scene = {
            "scene": "synthetic_cz",
            "origin": origin,
            "bounds": [-500.0, -500.0, 500.0, 500.0],
            "spawn": [0.0, 0.0, 0.0],
            "buildings": [
                # Walkable street-facing building along x in [0, 30], z in [10, 25]; south/north edge at z=10 faces road z=0
                {
                    "id": "bldg:walkable",
                    "name": "顺风大厦",
                    "height": 20.0,
                    "kind": "office",
                    "rings": [[[0.0, 10.0], [30.0, 10.0], [30.0, 25.0], [0.0, 25.0]]],
                },
                # Building facing ONLY motorway (z=200) and elevated bridge (z=225); no walkable road within 30m
                {
                    "id": "bldg:expressway_only",
                    "name": "高架旁大楼",
                    "height": 25.0,
                    "kind": "office",
                    "rings": [[[0.0, 210.0], [30.0, 210.0], [30.0, 222.0], [0.0, 222.0]]],
                },
                # Building for co-located centroid cluster test along x in [100, 130], z in [10, 25]
                {
                    "id": "bldg:colocated",
                    "name": "聚拢商城",
                    "height": 18.0,
                    "kind": "commercial",
                    "rings": [[[100.0, 10.0], [130.0, 10.0], [130.0, 25.0], [100.0, 25.0]]],
                },
            ],
            "roads": [
                {"id": "way/1001:0", "width": 10.0, "walkway": False, "points": [[-50.0, 0.0], [200.0, 0.0]]},
                {"id": "way/1002:0", "width": 24.0, "walkway": False, "points": [[-50.0, 200.0], [200.0, 200.0]]},
                {"id": "way/1003:0", "width": 12.0, "walkway": False, "points": [[-50.0, 225.0], [200.0, 225.0]]},
            ],
        }
        way_tags = {
            "way/1001": {"highway": "residential", "name": "太平路"},
            "way/1002": {"highway": "motorway", "name": "高速路"},
            "way/1003": {"highway": "primary", "bridge": "yes", "layer": "1", "name": "高架桥"},
        }
        return scene, way_tags

    def test_cross_road_archway_solver_and_guard(self) -> None:
        scene, way_tags = self._synthetic_scene()
        origin = scene["origin"]
        lon_a, lat_a = _local_to_wgs84(origin, 15.0, 3.0)
        lon_bad, lat_bad = _local_to_wgs84(origin, 25.0, 2.0)

        rec_good = schema.normalize_record(
            record_id="test:arch1",
            name="太平路牌坊",
            raw_category="historic=memorial",
            kind="memorial",
            lon=lon_a,
            lat=lat_a,
            source="osm",
            license_name="ODbL",
            entity_type="archway",
            snapshot="2026-12-18",
        )
        # Force entityType="archway" on a commercial false positive and an unnamed archway
        rec_bad = schema.normalize_record(
            record_id="test:arch_bad",
            name="牌坊大排档",
            raw_category="amenity=restaurant",
            kind="restaurant",
            lon=lon_bad,
            lat=lat_bad,
            source="osm",
            license_name="ODbL",
            entity_type="archway",
            snapshot="2026-12-18",
        )
        rec_unnamed = schema.normalize_record(
            record_id="test:arch_unnamed",
            name="",
            raw_category="historic=city_gate",
            kind="city_gate",
            lon=lon_a,
            lat=lat_a,
            source="osm",
            license_name="ODbL",
            entity_type="archway",
            snapshot="2026-12-18",
        )
        lon_ov, lat_ov = _local_to_wgs84(origin, 15.0, 17.0)
        rec_overlap = schema.normalize_record(
            record_id="test:arch_overlap",
            name="顺风城楼",
            raw_category="historic=city_gate",
            kind="city_gate",
            lon=lon_ov,
            lat=lat_ov,
            source="osm",
            license_name="ODbL",
            entity_type="archway",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            in_path = td_path / "in.json"
            out_path = td_path / "out.json"
            in_path.write_text(
                json.dumps(_make_l2_doc("synthetic_cz", [rec_good, rec_bad, rec_unnamed, rec_overlap])),
                encoding="utf-8",
            )

            res = solve_ground.solve_ground(
                scene_name="synthetic_cz",
                input_paths=[in_path],
                output_path=out_path,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        self.assertEqual(len(res["archways"]), 2)
        self.assertEqual(res["stats"]["rejectedArchwayGuard"], 1)
        self.assertEqual(res["stats"]["skippedUnnamedArchways"], 1)
        by_id = {a["id"]: a for a in res["archways"]}
        arch = by_id["test:arch1"]
        self.assertEqual(arch["placement"], "cross_road")
        self.assertAlmostEqual(arch["z"], 0.0, places=3)
        self.assertAlmostEqual(abs(arch["normal"][0]), 1.0, places=4)
        self.assertAlmostEqual(arch["normal"][1], 0.0, places=4)
        self.assertEqual(arch["span"], 10.0)
        self.assertIsNone(arch["overlapBuildingHeightM"])
        ov = by_id["test:arch_overlap"]
        self.assertEqual(ov["overlapBuildingHeightM"], 20.0)
        self.assertGreater(ov["overlapBuildingDepthM"], 10.0)

    def test_1d_slots_non_overlap_expressway_filter_and_colocated_degradation(self) -> None:
        scene, way_tags = self._synthetic_scene()
        origin = scene["origin"]
        records = []

        # Two close ground shops on bldg:walkable (t ~ 10.0 and 10.5 -> must push >= 3.5m apart)
        for idx, x_pos in enumerate((10.0, 10.5), start=1):
            lon, lat = _local_to_wgs84(origin, x_pos, 9.0)
            records.append(schema.normalize_record(
                record_id=f"test:shop{idx}",
                name=f"小店{idx}",
                raw_category="shop=convenience",
                kind="convenience",
                lon=lon,
                lat=lat,
                address=f"太平路{idx}号10{idx}铺",
                source="osm",
                license_name="ODbL",
                snapshot="2026-12-18",
            ))

        # Underground & upper-floor records on bldg:walkable (must be rejected from groundShops)
        lon_u, lat_u = _local_to_wgs84(origin, 20.0, 9.0)
        records.append(schema.normalize_record(
            record_id="test:b1",
            name="地下超市",
            raw_category="shop=supermarket",
            kind="supermarket",
            lon=lon_u,
            lat=lat_u,
            address="太平路10号B1层",
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        ))
        lon_up, lat_up = _local_to_wgs84(origin, 22.0, 15.0)
        records.append(schema.normalize_record(
            record_id="test:upper18",
            name="高楼软件公司",
            raw_category="office=company",
            kind="company",
            lon=lon_up,
            lat=lat_up,
            address="太平路10号A座1805室",
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        ))

        # Shop near expressway-only building -> must NOT generate groundShops
        lon_mw, lat_mw = _local_to_wgs84(origin, 15.0, 209.0)
        records.append(schema.normalize_record(
            record_id="test:mw_shop",
            name="高速旁假店",
            raw_category="shop=bakery",
            kind="bakery",
            lon=lon_mw,
            lat=lat_mw,
            address="高速路1号",
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        ))

        # 4 co-located shops at centroid of bldg:colocated (within <2.0m) -> must degrade to directoryBoards
        for idx in range(4):
            lon_c, lat_c = _local_to_wgs84(origin, 115.0 + 0.1 * idx, 17.5)
            records.append(schema.normalize_record(
                record_id=f"test:coloc{idx}",
                name=f"聚拢店{idx}",
                raw_category="shop=clothes",
                kind="clothes",
                lon=lon_c,
                lat=lat_c,
                source="osm",
                license_name="ODbL",
                snapshot="2026-12-18",
            ))

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            in_path = td_path / "in.json"
            out_path = td_path / "out.json"
            in_path.write_text(json.dumps(_make_l2_doc("synthetic_cz", records)), encoding="utf-8")

            res = solve_ground.solve_ground(
                scene_name="synthetic_cz",
                input_paths=[in_path],
                output_path=out_path,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        # Only the 2 ground shops on bldg:walkable should be placed
        self.assertEqual(len(res["groundShops"]), 2)
        self.assertEqual([s["buildingId"] for s in res["groundShops"]], ["bldg:walkable", "bldg:walkable"])
        self.assertGreaterEqual(res["groundShops"][1]["t"] - res["groundShops"][0]["t"], 3.5)

        # Zero shops on expressway-only building
        self.assertFalse(any(s["buildingId"] == "bldg:expressway_only" for s in res["groundShops"]))

        # Co-located 4 shops honestly degraded to directoryBoards with orderUnverified=True
        self.assertEqual(len(res["directoryBoards"]), 1)
        board = res["directoryBoards"][0]
        self.assertEqual(board["buildingId"], "bldg:colocated")
        self.assertTrue(board["orderUnverified"])
        self.assertEqual(board["entryCount"], 4)

        # Tower inference extracted floor 18 and towerLabel A座 on bldg:walkable
        self.assertEqual(len(res["towerInferences"]), 1)
        ti = res["towerInferences"][0]
        self.assertEqual(ti["buildingId"], "bldg:walkable")
        self.assertEqual(ti["inferredMinFloors"], 18)
        self.assertIn("A座", ti["towerLabels"])

    def test_commercial_compliance_guard_blocks_tracked_paths(self) -> None:
        scene, way_tags = self._synthetic_scene()
        lon, lat = _local_to_wgs84(scene["origin"], 10.0, 9.0)
        rec_comm = schema.normalize_record(
            record_id="amap:1",
            name="商业源店铺",
            raw_category="shop=convenience",
            kind="convenience",
            lon=lon,
            lat=lat,
            source="amap",
            license_name="LOCAL_NON_DISTRIBUTABLE",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            in_path = Path(td) / "comm.json"
            in_path.write_text(
                json.dumps(_make_l2_doc("synthetic_cz", [rec_comm], license_name="LOCAL_NON_DISTRIBUTABLE", source="amap")),
                encoding="utf-8",
            )

            for bad_out in (
                REPO_ROOT / "world" / "assets" / "city" / "forbidden-test.json",
                REPO_ROOT / "docs" / "forbidden-test.json",
            ):
                for forbid_flag in (True, False):
                    with self.assertRaises(PermissionError):
                        solve_ground.solve_ground(
                            scene_name="synthetic_cz",
                            input_paths=[in_path],
                            output_path=bad_out,
                            forbid_commercial=forbid_flag,
                            scene_override=scene,
                            way_tags_override=way_tags,
                        )

            # Under --forbid-commercial into tmp-like safe dir, LOCAL_NON_DISTRIBUTABLE is stripped cleanly
            safe_out = Path(td) / "safe.json"
            res_forbid = solve_ground.solve_ground(
                scene_name="synthetic_cz",
                input_paths=[in_path],
                output_path=safe_out,
                forbid_commercial=True,
                scene_override=scene,
                way_tags_override=way_tags,
            )
            self.assertTrue(res_forbid["licenseAudit"]["distributable"])
            self.assertFalse(res_forbid["licenseAudit"]["hasNonDistributable"])
            self.assertEqual(res_forbid["stats"]["rejectedNonDistributable"], 1)
            self.assertEqual(len(res_forbid["groundShops"]), 0)

            # CLI non-zero exit when targeting world/assets/
            rc = solve_ground.main([
                "--scene", "futian",
                "--inputs", str(in_path),
                "--output", str(REPO_ROOT / "world" / "assets" / "city" / "forbidden-cli.json"),
                "--allow-commercial",
            ])
            self.assertNotEqual(rc, 0)

    def test_cross_source_dedup_corridor_bounds_and_overflow(self) -> None:
        scene, way_tags = self._synthetic_scene()
        origin = scene["origin"]
        # Two duplicate records within 15m from different sources
        lon1, lat1 = _local_to_wgs84(origin, 10.0, 9.0)
        lon2, lat2 = _local_to_wgs84(origin, 15.0, 9.0)  # 5m away <= 15m
        r1 = schema.normalize_record(
            record_id="osm:node/1",
            name="喜茶",
            raw_category="amenity=cafe",
            kind="cafe",
            lon=lon1,
            lat=lat1,
            tags={"amenity": "cafe"},
            source="osm",
            license_name="ODbL",
            confidence=0.9,
            snapshot="2026-12-18",
        )
        r2 = schema.normalize_record(
            record_id="overture:2",
            name="喜茶",
            raw_category="amenity=cafe",
            kind="cafe",
            lon=lon2,
            lat=lat2,
            tags={"amenity": "cafe"},
            source="overture",
            license_name="CDLA-Permissive-2.0",
            confidence=0.7,
            snapshot="2026-12-18",
        )
        # Out of bounds point
        lon_oob, lat_oob = _local_to_wgs84(origin, 900.0, 0.0)
        r_oob = schema.normalize_record(
            record_id="osm:node/oob",
            name="界外店",
            raw_category="shop=books",
            kind="books",
            lon=lon_oob,
            lat=lat_oob,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        # Outside corridor point (at x=120, distance > 50m from spawn (0,0), still within bounds [-500,500])
        lon_far, lat_far = _local_to_wgs84(origin, 120.0, 9.0)
        r_far = schema.normalize_record(
            record_id="osm:node/far",
            name="走廊外店",
            raw_category="shop=books",
            kind="books",
            lon=lon_far,
            lat=lat_far,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            p1 = td_path / "osm.json"
            p2 = td_path / "ov.json"
            out = td_path / "out.json"
            p1.write_text(json.dumps(_make_l2_doc("synthetic_cz", [r1, r_oob, r_far])), encoding="utf-8")
            p2.write_text(json.dumps(_make_l2_doc("synthetic_cz", [r2], license_name="CDLA-Permissive-2.0", source="overture")), encoding="utf-8")

            res = solve_ground.solve_ground(
                scene_name="synthetic_cz",
                input_paths=[p1, p2],
                output_path=out,
                corridor_radius_m=50.0,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        self.assertEqual(res["stats"]["outOfBoundsCount"], 1)
        self.assertEqual(res["stats"]["outsideCorridorCount"], 1)
        self.assertEqual(res["stats"]["dedupMergedCount"], 1)
        self.assertEqual(len(res["groundShops"]), 1)
        shop = res["groundShops"][0]
        self.assertEqual(shop["evidenceIds"], ["osm:node/1", "overture:2"])
        self.assertEqual(shop["sources"], ["osm", "overture"])

    def test_unnamed_entrance_skipped_without_occupying_slot(self) -> None:
        scene, way_tags = self._synthetic_scene()
        origin = scene["origin"]
        lon_named, lat_named = _local_to_wgs84(origin, 10.0, 9.0)
        lon_unnamed, lat_unnamed = _local_to_wgs84(origin, 11.0, 9.5)
        lon_named_ent, lat_named_ent = _local_to_wgs84(origin, 20.0, 9.5)

        rec_shop = schema.normalize_record(
            record_id="osm:node/shop1",
            name="街边小店",
            raw_category="shop=convenience",
            kind="convenience",
            lon=lon_named,
            lat=lat_named,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        rec_unnamed_ent = schema.normalize_record(
            record_id="osm:node/ent_blank",
            name="   ",
            raw_category="entrance=yes",
            kind="yes",
            lon=lon_unnamed,
            lat=lat_unnamed,
            tags={"entrance": "yes"},
            entity_type="entrance",
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        rec_named_ent = schema.normalize_record(
            record_id="osm:node/ent_named",
            name="顺风大厦正门",
            raw_category="entrance=main",
            kind="main",
            lon=lon_named_ent,
            lat=lat_named_ent,
            tags={"entrance": "main"},
            entity_type="entrance",
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            in_path = td_path / "in.json"
            out_path = td_path / "out.json"
            in_path.write_text(
                json.dumps(_make_l2_doc("synthetic_cz", [rec_shop, rec_unnamed_ent, rec_named_ent])),
                encoding="utf-8",
            )
            res = solve_ground.solve_ground(
                scene_name="synthetic_cz",
                input_paths=[in_path],
                output_path=out_path,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        self.assertEqual(res["stats"]["skippedUnnamedEntrances"], 1)
        self.assertEqual(res["stats"]["groundShopCount"], 2)
        self.assertEqual(res["stats"]["matchedGroundCount"], 2)
        self.assertEqual(res["stats"]["eligibleGroundCount"], 2)
        self.assertEqual(res["stats"]["occupiedSlots"], 2)
        placed_ids = [s["id"] for s in res["groundShops"]]
        self.assertEqual(placed_ids, ["osm:node/shop1", "osm:node/ent_named"])
        self.assertNotIn("osm:node/ent_blank", placed_ids)

    def test_real_scenes_loading_and_verifier_script(self) -> None:
        # Verify real single-JSON (futian) and tiled (chaozhou) scene + OSM tag enrichment
        futian = solve_ground.load_scene("futian")
        futian_tags = solve_ground.load_osm_way_tags("futian")
        futian_roads = solve_ground.enrich_roads(futian["roads"], futian_tags)
        self.assertGreater(len(futian["buildings"]), 100)
        self.assertGreater(len(futian_roads), 50)
        self.assertTrue(any(r["tags"].get("highway") for r in futian_roads))

        chaozhou = solve_ground.load_scene("chaozhou")
        chaozhou_tags = solve_ground.load_osm_way_tags("chaozhou")
        chaozhou_roads = solve_ground.enrich_roads(chaozhou["roads"], chaozhou_tags)
        self.assertGreater(len(chaozhou["buildings"]), 10000)
        self.assertGreater(len(chaozhou_roads), 500)
        self.assertTrue(any(not r["isWalkable"] for r in chaozhou_roads))

        # Run solve_ground + verify-ground-poi CLI on futian with real scene bounds
        import importlib.util
        spec = importlib.util.spec_from_file_location("verify_ground_poi", VERIFY_DIR / "verify-ground-poi.py")
        verify_mod = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(verify_mod)

        origin = futian["origin"]
        lon_s1, lat_s1 = _local_to_wgs84(origin, futian["spawn"][0], futian["spawn"][2])
        lon_a1, lat_a1 = _local_to_wgs84(origin, 0.0, 0.0)
        rec_s = schema.normalize_record(
            record_id="test:ft_shop",
            name="福田首层咖啡",
            raw_category="amenity=cafe",
            kind="cafe",
            lon=lon_s1,
            lat=lat_s1,
            address="福华三路101铺",
            tags={"amenity": "cafe"},
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        rec_a = schema.normalize_record(
            record_id="test:ft_arch",
            name="中心区古坊",
            raw_category="historic=memorial",
            kind="memorial",
            lon=lon_a1,
            lat=lat_a1,
            source="osm",
            license_name="ODbL",
            entity_type="archway",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            in_p = td_path / "ft-in.json"
            out_p = td_path / "ft-out.json"
            in_p.write_text(json.dumps(_make_l2_doc("futian", [rec_s, rec_a])), encoding="utf-8")
            res = solve_ground.solve_ground(
                scene_name="futian",
                input_paths=[in_p],
                output_path=out_p,
            )
            self.assertEqual(len(res["archways"]), 1)

            # Positive verification passes
            rc_ok = verify_mod.main([
                "--input", str(out_p),
                "--scene", "futian",
                "--min-archways", "1",
            ])
            self.assertEqual(rc_ok, 0)

            # Negative verification: raising --min-shops above actual count must FAIL exit 1
            rc_fail_min = verify_mod.main([
                "--input", str(out_p),
                "--scene", "futian",
                "--min-shops", "9999",
            ])
            self.assertEqual(rc_fail_min, 1)

            # Negative verification: inject overlapping shop slot -> must FAIL exit 1
            bad_doc = json.loads(out_p.read_text(encoding="utf-8"))
            bad_doc["groundShops"] = [
                {
                    "id": "bad:1", "name": "店1", "rawCategory": "shop=tea", "kind": "tea",
                    "entityType": "shop", "buildingId": "b:1", "edgeIndex": 0, "t": 2.0,
                    "x": 0.0, "z": 0.0, "floor": 1, "isGroundFloor": True, "isUnderground": False,
                    "license": "ODbL",
                },
                {
                    "id": "bad:2", "name": "店2", "rawCategory": "shop=tea", "kind": "tea",
                    "entityType": "shop", "buildingId": "b:1", "edgeIndex": 0, "t": 4.0,
                    "x": 2.0, "z": 0.0, "floor": 1, "isGroundFloor": True, "isUnderground": False,
                    "license": "ODbL",
                },
            ]
            bad_doc["stats"]["groundShopCount"] = 2
            bad_p = td_path / "ft-bad.json"
            bad_p.write_text(json.dumps(bad_doc), encoding="utf-8")
            rc_fail_overlap = verify_mod.main(["--input", str(bad_p), "--scene", "futian"])
            self.assertEqual(rc_fail_overlap, 1)

    def test_rendered_ground_scale_podium_and_thin_building(self) -> None:
        origin = (114.05, 22.54)
        scene = {
            "scene": "synthetic_scale",
            "origin": origin,
            "bounds": [-200.0, -200.0, 200.0, 200.0],
            "spawn": [0.0, 0.0, 0.0],
            "buildings": [
                {
                    "id": "bldg:podium",
                    "name": "外扩裙楼大厦",
                    "height": 120.0,
                    "kind": "office",
                    "massing": {"tiers": [{"bottom": 0, "top": 12, "scale": 1.10}]},
                    # Raw z in [10, 50], center z=30 -> scaled south wall at z=8.0
                    "rings": [[[0.0, 10.0], [40.0, 10.0], [40.0, 50.0], [0.0, 50.0]]],
                },
                {
                    "id": "bldg:thin",
                    "name": "细窄小楼",
                    "height": 10.0,
                    "kind": "commercial",
                    # Raw width=10, depth=2 (z in [14, 16], cz=15) -> minFootprint=6 scales 3.0x -> z in [12, 18]
                    "rings": [[[75.0, 14.0], [85.0, 14.0], [85.0, 16.0], [75.0, 16.0]]],
                },
            ],
            "roads": [
                {"id": "way/1001:0", "width": 10.0, "walkway": False, "points": [[-50.0, 0.0], [150.0, 0.0]]},
            ],
        }
        way_tags = {"way/1001": {"highway": "residential", "name": "太平路"}}

        lon1, lat1 = _local_to_wgs84(origin, 20.0, 7.5)
        lon2, lat2 = _local_to_wgs84(origin, 80.0, 11.5)
        rec1 = schema.normalize_record(
            record_id="test:podium_shop",
            name="裙楼便利店",
            raw_category="shop=convenience",
            kind="convenience",
            lon=lon1,
            lat=lat1,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        rec2 = schema.normalize_record(
            record_id="test:thin_shop",
            name="窄楼茶饮",
            raw_category="shop=tea",
            kind="tea",
            lon=lon2,
            lat=lat2,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            in_p = td_path / "in.json"
            out_p = td_path / "out.json"
            in_p.write_text(json.dumps(_make_l2_doc("synthetic_scale", [rec1, rec2])), encoding="utf-8")
            res = solve_ground.solve_ground(
                scene_name="synthetic_scale",
                input_paths=[in_p],
                output_path=out_p,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        by_id = {s["id"]: s for s in res["groundShops"]}
        self.assertAlmostEqual(by_id["test:podium_shop"]["z"], 8.0, places=2)
        self.assertAlmostEqual(by_id["test:thin_shop"]["z"], 12.0, places=2)

    def test_street_signs_corner_clearance_and_cluster(self) -> None:
        from shapely.geometry import Point, Polygon

        origin = (114.05, 22.54)
        scene = {
            "scene": "synthetic_signs",
            "origin": origin,
            "bounds": [-200.0, -200.0, 200.0, 200.0],
            "spawn": [0.0, 0.0, 0.0],
            "buildings": [
                # Occupy 3 corners of (0,0) leaving (+, +) corner clear
                {"id": "b1", "height": 12.0, "rings": [[[-20.0, -20.0], [-4.0, -20.0], [-4.0, -4.0], [-20.0, -4.0]]]},
                {"id": "b2", "height": 12.0, "rings": [[[4.0, -20.0], [20.0, -20.0], [20.0, -4.0], [4.0, -4.0]]]},
                {"id": "b3", "height": 12.0, "rings": [[[-20.0, 4.0], [-4.0, 4.0], [-4.0, 20.0], [-20.0, 20.0]]]},
            ],
            "roads": [
                {"id": "way/1:0", "width": 10.0, "walkway": False, "points": [[-80.0, 0.0], [80.0, 0.0]]},
                {"id": "way/2:0", "width": 8.0, "walkway": False, "points": [[0.0, -80.0], [0.0, 80.0]]},
                # Near-parallel branch (< 23 deg) intersecting way/1 at (40,0) -> must be rejected
                {"id": "way/3:0", "width": 8.0, "walkway": False, "points": [[30.0, -1.5], [50.0, 1.5]]},
                # Close intersection within 28m of (0,0) -> must be clustered out
                {"id": "way/4:0", "width": 8.0, "walkway": False, "points": [[15.0, -60.0], [15.0, 60.0]]},
            ],
        }
        way_tags = {
            "way/1": {"highway": "primary", "name": "深南大道"},
            "way/2": {"highway": "secondary", "name": "益田路"},
            "way/3": {"highway": "residential", "name": "并线匝道"},
            "way/4": {"highway": "tertiary", "name": "聚簇支路"},
        }
        lon0, lat0 = _local_to_wgs84(origin, 0.0, 0.0)
        rec = schema.normalize_record(
            record_id="test:dummy", name="示例店", raw_category="shop=cafe", kind="cafe",
            lon=lon0, lat=lat0, source="osm", license_name="ODbL", snapshot="2026-12-18",
        )
        with tempfile.TemporaryDirectory() as td:
            in_p = Path(td) / "in.json"
            out_p = Path(td) / "out.json"
            in_p.write_text(json.dumps(_make_l2_doc("synthetic_signs", [rec])), encoding="utf-8")
            res = solve_ground.solve_ground(
                scene_name="synthetic_signs",
                input_paths=[in_p],
                output_path=out_p,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        signs = res["streetSigns"]
        self.assertEqual(len(signs), 1)
        ss = signs[0]
        self.assertEqual({ss["primaryRoad"], ss["secondaryRoad"]}, {"深南大道", "益田路"})
        # Pole must be outside buildings and on the free (+, +) sidewalk corner
        pt = Point(ss["x"], ss["z"])
        for b in scene["buildings"]:
            self.assertGreaterEqual(pt.distance(Polygon(b["rings"][0])), 0.75)

    def test_house_numbers_parsing_dedup_and_no_hallucination(self) -> None:
        origin = (114.05, 22.54)
        scene = {
            "scene": "synthetic_house",
            "origin": origin,
            "bounds": [-200.0, -200.0, 200.0, 200.0],
            "spawn": [0.0, 0.0, 0.0],
            "buildings": [
                {"id": "b:main", "name": "示例大厦", "height": 30.0, "rings": [[[0.0, 10.0], [30.0, 10.0], [30.0, 30.0], [0.0, 30.0]]]},
                {"id": "b:plain", "name": "无门牌楼", "height": 18.0, "rings": [[[50.0, 10.0], [70.0, 10.0], [70.0, 30.0], [50.0, 30.0]]]},
            ],
            "roads": [
                {"id": "way/10:0", "width": 10.0, "walkway": False, "points": [[-50.0, 0.0], [100.0, 0.0]]},
            ],
        }
        way_tags = {"way/10": {"highway": "primary", "name": "益田路"}}

        lon_a, lat_a = _local_to_wgs84(origin, 10.0, 9.0)
        lon_b, lat_b = _local_to_wgs84(origin, 18.0, 9.0)
        lon_p, lat_p = _local_to_wgs84(origin, 22.0, 9.0)
        recs = [
            # Two records reporting same house number -> must dedup to 1
            schema.normalize_record(
                record_id="test:h1", name="大厦", raw_category="addr:housenumber", kind="address",
                lon=lon_a, lat=lat_a, address="益田路5013", source="osm", license_name="ODbL", snapshot="2026-12-18",
            ),
            schema.normalize_record(
                record_id="test:h2", name="茶饮", raw_category="shop=tea", kind="tea",
                lon=lon_a, lat=lat_a, address="益田路5013号101铺", source="osm", license_name="ODbL", snapshot="2026-12-18",
            ),
            # Bilingual Macau style street + number
            schema.normalize_record(
                record_id="test:h3", name="", raw_category="addr:housenumber", kind="address",
                lon=lon_b, lat=lat_b, address="菜園路 Rua dos Hortelãos104", source="osm", license_name="ODbL", snapshot="2026-12-18",
            ),
            # Pure numeric addr:housenumber -> keep honest "277号" without inventing streetName
            schema.normalize_record(
                record_id="test:h4", name="", raw_category="addr:housenumber", kind="address",
                lon=lon_p, lat=lat_p, address="277", source="osm", license_name="ODbL", snapshot="2026-12-18",
            ),
            # Building unit ("白石路3棟") without house number -> MUST NOT become 3号!
            schema.normalize_record(
                record_id="test:h_bad", name="御景", raw_category="building=apartments", kind="apartments",
                lon=lon_b, lat=lat_b, address="白石路3棟", source="osm", license_name="ODbL", snapshot="2026-12-18",
            ),
        ]

        with tempfile.TemporaryDirectory() as td:
            in_p = Path(td) / "in.json"
            out_p = Path(td) / "out.json"
            in_p.write_text(json.dumps(_make_l2_doc("synthetic_house", recs)), encoding="utf-8")
            res = solve_ground.solve_ground(
                scene_name="synthetic_house",
                input_paths=[in_p],
                output_path=out_p,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        hns = res["houseNumbers"]
        # b:plain has no evidence -> 0 plates; b:main gets 3 deduped plates: 5013号, 104号, 277号
        self.assertTrue(all(h["buildingId"] == "b:main" for h in hns))
        labels = {h["displayLabel"] for h in hns}
        self.assertEqual(labels, {"益田路 5013号", "菜園路 104号", "277号"})
        pure = [h for h in hns if h["houseNumber"] == "277号"][0]
        self.assertIsNone(pure["streetName"])


class TestAuditFixesRegression(unittest.TestCase):
    def test_hk_macau_taiwan_excluded_from_gcj02_while_sz_stays_shifted(self) -> None:
        for label, lon, lat in (
            ("hk_central", 114.158, 22.281),
            ("macau_st_paul", 113.541, 22.197),
            ("taipei", 121.565, 25.033),
        ):
            glon, glat = coords.wgs84_to_gcj02(lon, lat)
            self.assertEqual((glon, glat), (lon, lat), msg=label)
            wlon, wlat = coords.gcj02_to_wgs84(lon, lat)
            self.assertEqual((wlon, wlat), (lon, lat), msg=label)

        for label, lon, lat in (
            ("futian", 114.0540, 22.5400),
            ("nanshan", 113.9300, 22.5200),
        ):
            glon, glat = coords.wgs84_to_gcj02(lon, lat)
            self.assertGreater(_haversine_m(lon, lat, glon, glat), 50.0, msg=label)

    def test_schema_b2_tower_multifloor_f1_level_archway_and_commercial_entity_type(self) -> None:
        # B2座 / B102铺 must not be misclassified as underground; towerLabel captures B2座
        b2 = schema.parse_address_semantics("星巴克(B2座)", "深南大道6008号B2座1楼")
        self.assertFalse(b2["isUnderground"])
        self.assertEqual(b2["floor"], 1)
        self.assertEqual(b2["towerLabel"], "B2座")

        b102 = schema.parse_address_semantics("花店", "福华路B102铺")
        self.assertFalse(b102["isUnderground"])

        # Ground-spanning multi-floor 1-5楼 keeps floor=1
        multi = schema.parse_address_semantics("旗舰百货", "天河路208号1-5楼")
        self.assertEqual(multi["floor"], 1)
        self.assertTrue(multi["isGroundFloor"])

        # Brand F1赛车主题餐厅 must not become floor=1
        f1 = schema.parse_address_semantics("F1赛车主题餐厅", "益田路5033号")
        self.assertIsNone(f1["floor"])

        # OSM positive level tag => upper floor >= 2; 0;1 => ground
        upper_rec = schema.extract_osm_poi_record(
            "node", 101, 114.05, 22.54,
            {"amenity": "cinema", "name": "英皇电影", "level": "3"},
        )
        self.assertIsNotNone(upper_rec)
        self.assertEqual(upper_rec["floor"], 4)
        self.assertEqual(upper_rec["entityType"], "tower_tenant")

        g_rec = schema.extract_osm_poi_record(
            "node", 102, 114.05, 22.54,
            {"shop": "convenience", "name": "便利店", "level": "0;1"},
        )
        self.assertIsNotNone(g_rec)
        self.assertEqual(g_rec["floor"], 1)
        self.assertEqual(g_rec["entityType"], "shop")

        # St. Paul's Ruins and museums must be rejected as Lingnan archways
        self.assertFalse(schema.is_true_archway("大三巴牌坊", "historic=monument"))
        self.assertFalse(schema.is_true_archway("牌坊博物馆", "historic=memorial"))

        # Commercial Amap & Overture shops must classify as "shop" instead of "nameplate"
        from poi import fetch_local_commercial as flc

        amap_rec = flc._normalize_provider_item(
            "amap",
            {"id": "B001", "name": "喜茶", "location": "114.054,22.540", "type": "餐饮服务;茶艺馆;茶艺馆", "address": "福华三路118号"},
            "2026-12-18",
        )
        self.assertIsNotNone(amap_rec)
        self.assertEqual(amap_rec["entityType"], "shop")

        overture_rec = schema.normalize_record(
            record_id="overture:1",
            name="Coffee Lab",
            raw_category="overture=coffee_shop",
            kind="coffee_shop",
            lon=114.054,
            lat=22.540,
            source="overture",
            license_name="CDLA-Permissive-2.0",
            snapshot="2026-12-18",
        )
        self.assertEqual(overture_rec["entityType"], "shop")

    def test_hash_podium_scaling_unnamed_skip_single_board_suppression_and_all_motor_pole_clearance(self) -> None:
        from shapely.geometry import Point, Polygon

        origin = (114.05, 22.54)
        # 1) Hash podium scaling on height>=24m building without explicit tiers
        b_wide = {
            "id": "b:tall_mall",
            "name": "测试商场",
            "kind": "mall",
            "height": 36.0,
            "rings": [[[-20.0, 10.0], [20.0, 10.0], [20.0, 50.0], [-20.0, 50.0]]],
        }
        sc_wide, _, _ = solve_ground._rendered_ground_scale(b_wide, [tuple(p) for p in b_wide["rings"][0]], float("inf"))
        self.assertGreater(sc_wide, 1.05)
        sc_tight, _, _ = solve_ground._rendered_ground_scale(b_wide, [tuple(p) for p in b_wide["rings"][0]], 1.0)
        self.assertAlmostEqual(sc_tight, 1.0, places=4)

        # 2) Unnamed shops skipped before slot allocation + 1-entry overflow does not produce 1-line board
        #    Edge length = 8m -> capacity = 2 slots (1.75..5.25). Put 3 named shops + 1 unnamed shop ->
        #    unnamed must be skipped, leaving 3 named -> 2 on wall, 1 overflow -> droppedSingleOverflowCount=1, 0 boards!
        scene = {
            "scene": "synthetic_audit",
            "origin": origin,
            "bounds": [-300.0, -300.0, 300.0, 300.0],
            "spawn": [0.0, 0.0, 0.0],
            "buildings": [
                {
                    "id": "b:short_edge",
                    "name": "测试楼",
                    "height": 36.0,
                    "kind": "mall",
                    "rings": [[[0.0, 20.0], [8.0, 20.0], [8.0, 40.0], [0.0, 40.0]]],
                }
            ],
            "roads": [
                {"id": "way/1:0", "width": 10.0, "walkway": False, "points": [[-80.0, 0.0], [160.0, 0.0]]},
                {"id": "way/2:0", "width": 10.0, "walkway": False, "points": [[0.0, -80.0], [0.0, 160.0]]},
                # 3rd diagonal motor road running right through the (+, +) corner (6, 6)
                {"id": "way/3:0", "width": 8.0, "walkway": False, "points": [[-10.0, 22.0], [22.0, -10.0]]},
                # Parallel dual carriageway of way/1 within 40m (should dedup same road pair!)
                {"id": "way/4:0", "width": 10.0, "walkway": False, "points": [[-80.0, 40.0], [160.0, 40.0]]},
            ],
        }
        way_tags = {
            "way/1": {"highway": "primary", "name": "福华路"},
            "way/2": {"highway": "secondary", "name": "益田路"},
            "way/3": {"highway": "tertiary", "name": "斜穿支路"},
            "way/4": {"highway": "primary", "name": "福华路"},
        }
        recs = []
        for idx, nm in enumerate(("", "店A", "店B", "店C")):
            lon, lat = _local_to_wgs84(origin, 2.0 + idx * 1.5, 19.0)
            recs.append(schema.normalize_record(
                record_id=f"test:s{idx}",
                name=nm,
                raw_category="shop=cafe",
                kind="cafe",
                lon=lon,
                lat=lat,
                source="osm",
                license_name="ODbL",
                snapshot="2026-12-18",
            ))

        with tempfile.TemporaryDirectory() as td:
            in_p = Path(td) / "in.json"
            out_p = Path(td) / "out.json"
            in_p.write_text(json.dumps(_make_l2_doc("synthetic_audit", recs)), encoding="utf-8")
            res = solve_ground.solve_ground(
                scene_name="synthetic_audit",
                input_paths=[in_p],
                output_path=out_p,
                scene_override=scene,
                way_tags_override=way_tags,
            )

        self.assertEqual(res["stats"]["skippedUnnamedShops"], 1)
        self.assertEqual(len(res["groundShops"]), 2)
        self.assertTrue(all(s["name"] for s in res["groundShops"]))
        self.assertEqual(len(res["directoryBoards"]), 0)
        self.assertEqual(res["stats"]["droppedSingleOverflowCount"], 1)

        # Verify street-sign pole is outside ALL motor roads (including way/3) and deduplicated across dual carriageways
        from shapely.geometry import LineString
        signs = [s for s in res["streetSigns"] if {s["primaryRoad"], s["secondaryRoad"]} == {"福华路", "益田路"}]
        self.assertEqual(len(signs), 1)
        pt = Point(signs[0]["x"], signs[0]["z"])
        for rd in scene["roads"]:
            self.assertGreaterEqual(pt.distance(LineString(rd["points"])), rd["width"] * 0.5 - 0.05)

    def test_amap_indoor_floor_and_cross_source_branch_dedup(self) -> None:
        from poi import fetch_local_commercial as flc

        upper = flc._normalize_provider_item(
            "amap",
            {
                "id": "B_UP",
                "name": "测试影城",
                "location": "114.054,22.540",
                "type": "体育休闲服务;影剧院;电影院",
                "address": "福华三路118号",
                "indoor_data": {"truefloor": "L3", "floor": "3"},
            },
            "2026-12-18",
        )
        self.assertIsNotNone(upper)
        self.assertEqual(upper["floor"], 3)
        self.assertEqual(upper["entityType"], "tower_tenant")

        under = flc._normalize_provider_item(
            "amap",
            {
                "id": "B_UNDER",
                "name": "地下烘焙",
                "location": "114.054,22.540",
                "type": "餐饮服务;糕饼店;糕饼店",
                "address": "福华三路118号",
                "indoor_data": {"truefloor": "B1", "floor": "-1"},
            },
            "2026-12-18",
        )
        self.assertIsNotNone(under)
        self.assertTrue(under["isUnderground"])

        osm_sb = schema.normalize_record(
            record_id="osm:node/999",
            name="星巴克",
            raw_category="amenity=cafe",
            kind="cafe",
            lon=114.0540,
            lat=22.5400,
            source="osm",
            license_name="ODbL",
            snapshot="2026-12-18",
        )
        amap_sb = flc._normalize_provider_item(
            "amap",
            {
                "id": "B_SB",
                "name": "星巴克(平安金融中心店)",
                "location": "114.0588,22.5372",
                "type": "餐饮服务;咖啡厅;星巴克咖啡",
                "address": "益田路5033号",
            },
            "2026-12-18",
        )
        # Put both at identical WGS84 coordinate for unit check of _dedup_records
        amap_sb["lon"] = osm_sb["lon"]
        amap_sb["lat"] = osm_sb["lat"]
        to_local = build_city.frame((114.0540, 22.5400))
        for r in (osm_sb, amap_sb):
            x, z = to_local(r["lon"], r["lat"])
            r["x"], r["z"] = x, z
            r["sources"] = [r["source"]]
            r["licenses"] = [r["license"]]
            r["evidenceIds"] = [r["id"]]
        merged, count = solve_ground._dedup_records([osm_sb, amap_sb])
        self.assertEqual(count, 1)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["sources"], ["amap", "osm"])


class TestMultiCenterDensifyPipeline(unittest.TestCase):
    def test_multi_center_grid_dedup_spacing_and_single_center_identity(self) -> None:
        from poi import fetch_local_commercial as flc

        origin = (113.55640, 22.26856)
        single = flc.build_grid_centers(origin, 1500.0, 500.0)
        dedup_single, raw_single = flc.build_multi_grid_centers([(origin[0], origin[1], 1500.0)], 500.0, dedup_factor=0.65)
        self.assertEqual(raw_single, len(single))
        self.assertEqual(len(dedup_single), len(single))

        # Two overlapping centers ~750m apart with radius 1500m, grid 500m
        c2 = _local_to_wgs84(origin, 750.0, 0.0)
        dedup_pts, raw_pts = flc.build_multi_grid_centers(
            [(origin[0], origin[1], 1500.0), (c2[0], c2[1], 1500.0)],
            500.0,
            dedup_factor=0.65,
        )
        self.assertGreater(raw_pts, len(dedup_pts))
        self.assertGreater(len(dedup_pts), len(single))

        to_local = coords.frame_wgs84(origin)
        local_pts = [to_local(lon, lat) for lon, lat in dedup_pts]
        min_expected = 0.65 * 500.0 - 1e-3
        for i in range(len(local_pts)):
            for j in range(i + 1, len(local_pts)):
                dist = math.hypot(local_pts[i][0] - local_pts[j][0], local_pts[i][1] - local_pts[j][1])
                self.assertGreaterEqual(dist, min_expected)

    def test_incremental_merge_preserves_existing_records(self) -> None:
        from unittest import mock
        from poi import fetch_local_amap_batch as batch
        from poi import fetch_local_commercial as flc

        with tempfile.TemporaryDirectory() as td:
            amap_path = Path(td) / "zhuhai-amap.json"
            old_keep = schema.normalize_record(
                record_id="amap:B_OLD_KEEP",
                name="老字号茶楼",
                raw_category="餐饮服务;中餐厅;茶餐厅",
                kind="茶餐厅",
                lon=113.555,
                lat=22.268,
                source="amap",
                license_name="LOCAL_NON_DISTRIBUTABLE",
                snapshot="2026-12-01",
            )
            old_update = schema.normalize_record(
                record_id="amap:B_OLD_UPD",
                name="旧名咖啡",
                raw_category="餐饮服务;咖啡厅;咖啡厅",
                kind="咖啡厅",
                lon=113.556,
                lat=22.269,
                source="amap",
                license_name="LOCAL_NON_DISTRIBUTABLE",
                snapshot="2026-12-01",
            )
            amap_path.write_text(
                json.dumps(_make_l2_doc("zhuhai", [old_keep, old_update], license_name="LOCAL_NON_DISTRIBUTABLE", source="amap")),
                encoding="utf-8",
            )

            call_idx = {"n": 0}

            def _fake_fetch(lon: float, lat: float, cell_radius_m: int, key: str, max_pages: int = 3) -> list[dict]:
                call_idx["n"] += 1
                if call_idx["n"] == 1:
                    return [
                        {"id": "B_OLD_UPD", "name": "新名精品咖啡", "location": "113.561,22.266", "type": "餐饮服务;咖啡厅;咖啡厅"},
                        {"id": "B_NEW_1", "name": "新开书店", "location": "113.562,22.267", "type": "科教文化服务;书店;书店"},
                    ]
                return []

            with mock.patch.object(flc, "_fetch_amap_cell", side_effect=_fake_fetch):
                meta_entry = batch._fetch_amap_scene(
                    scene="zhuhai",
                    amap_path=amap_path,
                    radius_m=800.0,
                    grid_m=500.0,
                    max_pages=3,
                    key="FAKE_KEY_NEVER_SENT",
                    scan_centers=[(113.55640, 22.26856, 800.0)],
                    dedup_factor=0.65,
                    profile="densify",
                    wave=1,
                )

            merged_doc = json.loads(amap_path.read_text(encoding="utf-8"))
            by_id = {r["id"]: r for r in merged_doc["records"]}
            self.assertEqual(set(by_id.keys()), {"amap:B_OLD_KEEP", "amap:B_OLD_UPD", "amap:B_NEW_1"})
            self.assertEqual(by_id["amap:B_OLD_KEEP"]["name"], "老字号茶楼")
            self.assertEqual(by_id["amap:B_OLD_UPD"]["name"], "新名精品咖啡")
            self.assertEqual(by_id["amap:B_NEW_1"]["name"], "新开书店")
            self.assertEqual(meta_entry["previousRecordCount"], 2)
            self.assertEqual(meta_entry["recordCount"], 3)
            self.assertEqual(meta_entry["wave"], 1)
            self.assertEqual(meta_entry["radiusM"], 800.0)
            self.assertEqual(meta_entry["gridM"], 500.0)
            self.assertEqual(len(meta_entry["centers"]), 1)

    def test_zhuhai_calibrated_centers_fall_in_real_buildings_not_water_origin(self) -> None:
        from poi import fetch_local_commercial as flc

        zhuhai = solve_ground.load_scene("zhuhai")
        origin = tuple(zhuhai["origin"])
        bx0, bz0, bx1, bz1 = zhuhai["bounds"]
        to_local = coords.frame_wgs84(origin)

        # Verify build_city.SCENES["zhuhai"]["origin"] was NOT modified and is indeed in water (<300 bldgs in 2.5km)
        self.assertEqual(origin, (113.600, 22.300))
        bldg_pts = []
        for b in zhuhai["buildings"]:
            rings = b.get("rings") or []
            if rings and rings[0]:
                ring = rings[0]
                bldg_pts.append((sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)))

        old_1k = sum(1 for x, z in bldg_pts if x * x + z * z <= 1000.0 ** 2)
        old_25k = sum(1 for x, z in bldg_pts if x * x + z * z <= 2500.0 ** 2)
        self.assertEqual(old_1k, 0)
        self.assertLess(old_25k, 300)

        cal_lon, cal_lat = flc.resolve_amap_origin("zhuhai")
        cx, cz = to_local(cal_lon, cal_lat)
        self.assertTrue(bx0 <= cx <= bx1 and bz0 <= cz <= bz1)
        cal_1k = sum(1 for x, z in bldg_pts if (x - cx) ** 2 + (z - cz) ** 2 <= 1000.0 ** 2)
        cal_25k = sum(1 for x, z in bldg_pts if (x - cx) ** 2 + (z - cz) ** 2 <= 2500.0 ** 2)
        self.assertGreater(cal_1k, 1000)
        self.assertGreater(cal_25k, 5000)

        for anchor_lon, anchor_lat, anchor_r in flc.MULTI_CENTER_AMAP_ANCHORS["zhuhai"]:
            ax, az = to_local(anchor_lon, anchor_lat)
            self.assertTrue(bx0 <= ax <= bx1 and bz0 <= az <= bz1)
            cnt_1k = sum(1 for x, z in bldg_pts if (x - ax) ** 2 + (z - az) ** 2 <= 1000.0 ** 2)
            self.assertGreater(cnt_1k, 800)
            self.assertEqual(anchor_r, 2500.0)

        # Verify all 6 big 15x15km cities have 3-5 anchors strictly inside scene bbox
        for city in ("guangzhou", "foshan", "dongguan", "zhongshan", "jiangmen", "huizhou"):
            anchors = flc.MULTI_CENTER_AMAP_ANCHORS[city]
            self.assertGreaterEqual(len(anchors), 3)
            self.assertLessEqual(len(anchors), 5)
            w, s, e, n = build_city.SCENES[city]["bbox"]
            for alon, alat, arad in anchors:
                self.assertTrue(w < alon < e and s < alat < n, msg=f"{city} anchor {(alon, alat)} outside bbox")
                self.assertEqual(arad, 2500.0)

    def test_densify_profile_dry_run_quota_excludes_hk_macau_and_redacts_key(self) -> None:
        import contextlib
        import io
        import os
        from unittest import mock
        from poi import fetch_local_amap_batch as batch
        from poi import fetch_local_commercial as flc

        secret = "SUPER_SECRET_AMAP_KEY_XYZ_987"
        self.assertEqual(
            batch._redact(f"https://restapi.amap.com/v3/place/around?key={secret}&page=1", secret),
            "https://restapi.amap.com/v3/place/around?key=***REDACTED***&page=1",
        )
        self.assertEqual(
            flc._redact_url_error(RuntimeError(f"GET key={secret} failed"), secret),
            "GET key=***REDACTED*** failed",
        )

        # Verify --profile densify --dry-run for all, wave 1, wave 2 with fake AMAP_KEY set
        with mock.patch.dict(os.environ, {"AMAP_KEY": secret}):
            for wave_arg in ("all", "1", "2"):
                buf_out = io.StringIO()
                buf_err = io.StringIO()
                with contextlib.redirect_stdout(buf_out), contextlib.redirect_stderr(buf_err):
                    rc = batch.main(["--profile", "densify", "--wave", wave_arg, "--dry-run"])
                self.assertEqual(rc, 0)
                out_text = buf_out.getvalue()
                err_text = buf_err.getvalue()
                self.assertNotIn(secret, out_text)
                self.assertNotIn(secret, err_text)
                doc = json.loads(out_text)
                self.assertTrue(doc["dryRun"])
                self.assertTrue(doc["quotaSafe"])
                self.assertLessEqual(doc["totalMaxCalls"], batch.DENSIFY_DAILY_CALL_LIMIT)
                self.assertEqual(doc["excludedScenes"], ["hongkong", "macau"])
                plan_scenes = {p["scene"] for p in doc["plan"]}
                self.assertNotIn("macau", plan_scenes)
                self.assertNotIn("hongkong", plan_scenes)
                if wave_arg == "all":
                    self.assertEqual(doc["sceneCount"], 22)
                    for item in doc["plan"]:
                        self.assertGreaterEqual(item["radiusM"], 2500.0)

            # Explicitly requesting excluded SAR scenes under --profile densify must exit 2
            buf_err2 = io.StringIO()
            with contextlib.redirect_stderr(buf_err2):
                rc_bad = batch.main(["--profile", "densify", "--scenes", "macau", "--dry-run"])
            self.assertEqual(rc_bad, 2)

        # Verify _should_fetch_amap triggers upgrade/densify on legacy meta and reuses matched densify meta
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "guangzhou-amap.json"
            p.write_text("{}", encoding="utf-8")
            legacy_meta = {"guangzhou": {"radiusM": 2500.0, "gridM": 700.0, "gridCells": 45, "recordCount": 3212}}
            do_fetch, reason = batch._should_fetch_amap(
                "guangzhou",
                p,
                legacy_meta,
                2500.0,
                True,
                False,
                profile="densify",
                target_grid_m=500.0,
                target_centers=list(flc.MULTI_CENTER_AMAP_ANCHORS["guangzhou"]),
            )
            self.assertTrue(do_fetch)
            self.assertIn("densify_multi_center", reason)

            done_meta = {
                "guangzhou": {
                    "radiusM": 2500.0,
                    "gridM": 500.0,
                    "centers": [[c[0], c[1], c[2]] for c in flc.MULTI_CENTER_AMAP_ANCHORS["guangzhou"]],
                }
            }
            do_fetch2, reason2 = batch._should_fetch_amap(
                "guangzhou",
                p,
                done_meta,
                2500.0,
                True,
                False,
                profile="densify",
                target_grid_m=500.0,
                target_centers=list(flc.MULTI_CENTER_AMAP_ANCHORS["guangzhou"]),
            )
            self.assertFalse(do_fetch2)
            self.assertEqual(reason2, "reused")

    def test_solve_ground_shops_filters_boundary_overhang_projections(self) -> None:
        from shapely.geometry import LineString
        from shapely.strtree import STRtree

        # Building edge sits right outside xmax=100 due to _rendered_ground_scale overhang
        bldg = {
            "id": "b_edge_oob",
            "name": "边界大厦",
            "kind": "commercial",
            "category": "office",
            "footprint": [[95.0, 0.0], [100.3, 0.0], [100.3, 20.0], [95.0, 20.0]],
        }
        bldg_entries, bldg_tree = solve_ground._build_building_index([bldg])
        walkable_roads = [{
            "id": "r_edge",
            "name": "边界路",
            "line": LineString([[101.0, -5.0], [101.0, 25.0]]),
            "tags": {"highway": "secondary", "name": "边界路"},
            "isWalkable": True,
        }]
        walkable_tree = STRtree([r["line"] for r in walkable_roads])
        bounds = [-100.0, -100.0, 100.0, 100.0]

        records = [
            {
                "id": "osm:node/oob_1",
                "name": "越界店铺1",
                "rawCategory": "shop=convenience",
                "kind": "convenience",
                "entityType": "shop",
                "x": 99.8,
                "z": 10.0,
                "isUnderground": False,
                "floor": 1,
                "isGroundFloor": True,
                "confidence": 0.9,
                "source": "osm",
                "sources": ["osm"],
                "license": "ODbL",
                "snapshot": "2026-12-18",
                "evidenceIds": ["osm:node/oob_1"],
                "evidenceSpan": [0.0, 0.0],
            },
            {
                "id": "osm:node/oob_2",
                "name": "越界店铺2",
                "rawCategory": "shop=convenience",
                "kind": "convenience",
                "entityType": "shop",
                "x": 99.8,
                "z": 10.2,
                "isUnderground": False,
                "floor": 1,
                "isGroundFloor": True,
                "confidence": 0.8,
                "source": "osm",
                "sources": ["osm"],
                "license": "ODbL",
                "snapshot": "2026-12-18",
                "evidenceIds": ["osm:node/oob_2"],
                "evidenceSpan": [0.0, 0.0],
            },
        ]

        shops, boards, _stats = solve_ground._solve_ground_shops(
            records, bldg_entries, bldg_tree, walkable_roads, walkable_tree, bounds=bounds
        )
        self.assertEqual(shops, [])
        self.assertEqual(boards, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
