"""Contracts for real bus-stop fetching, sidewalk snapping, and scene sidecars."""

from __future__ import annotations

import json
import math
import unittest
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon, box
from shapely.strtree import STRtree

import build_city
import bus_stops


def fixture_city():
    return {
        'origin': [114.0, 22.5],
        'bounds': [-100.0, -100.0, 100.0, 100.0],
        'spawn': [0.0, 0.12, 0.0],
        'roads': [
            {'id': 'way/1', 'width': 8.0, 'walkway': False,
             'points': [[-80.0, 0.0], [80.0, 0.0]]},
            {'id': 'way/2', 'width': 4.0, 'walkway': False,
             'points': [[50.0, -80.0], [50.0, 80.0]]},
        ],
        'buildings': [],
    }


def spatial(city):
    roads = [(LineString(road['points']), road['width'], road['walkway']) for road in city['roads']]
    buildings = [Polygon(building['rings'][0], building['rings'][1:]) for building in city['buildings']]
    road_tree = STRtree([road[0] for road in roads])
    building_tree = STRtree(buildings)
    junctions = bus_stops.junction_points(roads)
    junction_tree = STRtree(junctions) if junctions else None
    return roads, road_tree, buildings, building_tree, junctions, junction_tree


class BusStopGeometryTest(unittest.TestCase):
    def test_overpass_tiles_have_at_most_five_kilometre_diagonal(self):
        for config in build_city.SCENES.values():
            for tile in bus_stops.split_bbox(config['bbox']):
                width, height = bus_stops.bbox_size_m(tile)
                self.assertLessEqual(math.hypot(width, height), 5000.01)

    def test_stop_node_is_snapped_to_sidewalk_and_faces_road(self):
        city = fixture_city()
        roads, road_tree, buildings, building_tree, junctions, junction_tree = spatial(city)
        feature = {'point': Point(0, 0)}
        center, yaw, road_id, reason = bus_stops.snap_feature(
            feature, roads, road_tree, buildings, building_tree,
            junctions, junction_tree, box(*city['bounds']), None)
        self.assertIsNone(reason)
        self.assertEqual(road_id, 0)
        self.assertAlmostEqual(center[0], 0.0)
        self.assertAlmostEqual(center[1], 5.5)
        self.assertAlmostEqual(math.sin(yaw), 0.0)
        self.assertAlmostEqual(math.cos(yaw), -1.0)
        shape = bus_stops.footprint(center, yaw)
        self.assertGreater(shape.distance(roads[0][0]), roads[0][1] * 0.5)

    def test_building_overlap_is_rejected(self):
        city = fixture_city()
        city['buildings'] = [{'rings': [[[-4, 4], [4, 4], [4, 7], [-4, 7]]]}]
        roads, road_tree, buildings, building_tree, junctions, junction_tree = spatial(city)
        _, _, _, reason = bus_stops.snap_feature(
            {'point': Point(0, 0)}, roads, road_tree, buildings, building_tree,
            junctions, junction_tree, box(*city['bounds']), None)
        self.assertEqual(reason, 'building_overlap')

    def test_stop_near_intersection_is_rejected(self):
        city = fixture_city()
        city['roads'].append({'id': 'way/3', 'width': 6.0, 'walkway': False,
                              'points': [[0.0, -80.0], [0.0, 80.0]]})
        roads, road_tree, buildings, building_tree, junctions, junction_tree = spatial(city)
        feature = {'point': Point(0, 0)}
        center, yaw, _, reason = bus_stops.snap_feature(
            feature, roads, road_tree, buildings, building_tree,
            junctions, junction_tree, box(*city['bounds']), None)
        self.assertIsNone(center)
        self.assertIsNone(yaw)
        self.assertEqual(reason, 'near_intersection')

    def test_platform_wins_over_nearby_stop_node(self):
        city = fixture_city()
        city['roads'] = city['roads'][:1]
        elements = [
            {'type': 'node', 'id': 1, 'lon': 114.0, 'lat': 22.5,
             'tags': {'highway': 'bus_stop', 'name': '同名站'}},
            {'type': 'node', 'id': 2, 'lon': 114.0, 'lat': 22.5,
             'tags': {'public_transport': 'platform', 'name': '同名站'}},
        ]
        payload = bus_stops.build_sidecar('futian', city, elements, [], 'test')
        self.assertEqual(payload['counts']['osmFeatures'], 2)
        self.assertEqual(payload['counts']['placed'], 1)
        self.assertEqual(payload['counts']['skipped'], {'duplicate': 1})
        self.assertEqual(payload['stops'][0]['source'], 'platform')
        bus_stops.validate_sidecar('futian', payload, city)

    def test_hash_rotation_puts_half_the_stops_on_wage_rights(self):
        stops = [{'id': f'node/{index}', 'hash': f'{index:064x}'} for index in range(10)]
        placed = bus_stops.assign_ads(stops)
        self.assertEqual(sum(stop['ad'] == 'wage-rights' for stop in placed), 5)
        self.assertTrue(all(1 <= stop['variant'] <= 6 for stop in placed))
        for stop in placed:
            self.assertIn(stop['variant'], bus_stops.AD_VARIANTS[stop['ad']])


class BusStopSidecarTest(unittest.TestCase):
    def test_every_scene_has_a_valid_real_data_sidecar(self):
        for scene in build_city.SCENE_NAMES:
            with self.subTest(scene=scene):
                city_path = bus_stops.ASSETS / build_city.SCENES[scene]['output']
                sidecar_path = bus_stops.ASSETS / scene / 'bus-stops.json'
                self.assertTrue(sidecar_path.is_file(), sidecar_path)
                city = json.loads(city_path.read_text(encoding='utf-8'))
                payload = json.loads(sidecar_path.read_text(encoding='utf-8'))
                self.assertEqual(payload['source']['provider'], 'OpenStreetMap via Overpass')
                self.assertTrue(payload['source']['rawFiles'])
                bus_stops.validate_sidecar(scene, payload, city)


if __name__ == '__main__':
    unittest.main()
