"""WGS84 <-> GCJ-02 <-> BD-09 coordinate conversions and scene local frame."""

from __future__ import annotations

import math

# WGS84 ellipsoid constants matching build_city.py
SEMI_MAJOR = 6378137.0
E2 = 0.0066943799901413165

# Krasovsky ellipsoid constants used by GCJ-02
_GCJ_A = 6378245.0
_GCJ_EE = 0.00669342162296594323
_X_PI = math.pi * 3000.0 / 180.0


_HK_POLY: tuple[tuple[float, float], ...] = (
    (113.83, 22.15),
    (114.44, 22.15),
    (114.44, 22.55),
    (114.23, 22.545),
    (114.15, 22.542),
    (114.113, 22.528),
    (114.07, 22.512),
    (114.03, 22.510),
    (113.99, 22.485),
    (113.90, 22.44),
    (113.83, 22.38),
)

_MACAU_POLY: tuple[tuple[float, float], ...] = (
    (113.528, 22.185),
    (113.545, 22.216),
    (113.563, 22.215),
    (113.598, 22.165),
    (113.590, 22.108),
    (113.548, 22.108),
    (113.544, 22.160),
)


def _point_in_poly(lon: float, lat: float, poly: tuple[tuple[float, float], ...]) -> bool:
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-18) + xi):
            inside = not inside
        j = i
    return inside


def _out_of_china(lon: float, lat: float) -> bool:
    if not (72.004 <= lon <= 137.8347 and 0.8293 <= lat <= 55.8271):
        return True
    if 119.3 <= lon <= 122.1 and 21.8 <= lat <= 25.4:
        return True
    if _point_in_poly(lon, lat, _HK_POLY):
        return True
    if _point_in_poly(lon, lat, _MACAU_POLY):
        return True
    return False


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * math.pi) + 320.0 * math.sin(y * math.pi / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lon(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0 / 3.0
    return ret


def _gcj02_delta(lon: float, lat: float) -> tuple[float, float]:
    d_lat = _transform_lat(lon - 105.0, lat - 35.0)
    d_lon = _transform_lon(lon - 105.0, lat - 35.0)
    rad_lat = math.radians(lat)
    magic = math.sin(rad_lat)
    magic = 1.0 - _GCJ_EE * magic * magic
    sqrt_magic = math.sqrt(magic)
    d_lat = (d_lat * 180.0) / ((_GCJ_A * (1.0 - _GCJ_EE)) / (magic * sqrt_magic) * math.pi)
    d_lon = (d_lon * 180.0) / (_GCJ_A / sqrt_magic * math.cos(rad_lat) * math.pi)
    return d_lon, d_lat


def wgs84_to_gcj02(lon: float, lat: float) -> tuple[float, float]:
    """Convert WGS84 (lon, lat) to GCJ-02."""
    if _out_of_china(lon, lat):
        return float(lon), float(lat)
    d_lon, d_lat = _gcj02_delta(lon, lat)
    return lon + d_lon, lat + d_lat


def gcj02_to_wgs84(lon: float, lat: float) -> tuple[float, float]:
    """Convert GCJ-02 (lon, lat) to WGS84 (<0.1m inverse math self-consistency; real-world residual ~0.5-3m)."""
    if _out_of_china(lon, lat):
        return float(lon), float(lat)
    w_lon, w_lat = float(lon), float(lat)
    for _ in range(10):
        g_lon, g_lat = wgs84_to_gcj02(w_lon, w_lat)
        err_lon = g_lon - lon
        err_lat = g_lat - lat
        w_lon -= err_lon
        w_lat -= err_lat
        if abs(err_lon) < 1e-11 and abs(err_lat) < 1e-11:
            break
    return w_lon, w_lat


def gcj02_to_bd09(lon: float, lat: float) -> tuple[float, float]:
    """Convert GCJ-02 (lon, lat) to BD-09."""
    x = float(lon)
    y = float(lat)
    z = math.hypot(x, y) + 0.00002 * math.sin(y * _X_PI)
    theta = math.atan2(y, x) + 0.000003 * math.cos(x * _X_PI)
    return z * math.cos(theta) + 0.0065, z * math.sin(theta) + 0.006


def bd09_to_gcj02(lon: float, lat: float) -> tuple[float, float]:
    """Convert BD-09 (lon, lat) to GCJ-02 with iterative refinement."""
    bd_lon = float(lon)
    bd_lat = float(lat)
    x = bd_lon - 0.0065
    y = bd_lat - 0.006
    z = math.hypot(x, y) - 0.00002 * math.sin(y * _X_PI)
    theta = math.atan2(y, x) - 0.000003 * math.cos(x * _X_PI)
    g_lon = z * math.cos(theta)
    g_lat = z * math.sin(theta)
    for _ in range(6):
        b_lon, b_lat = gcj02_to_bd09(g_lon, g_lat)
        err_lon = b_lon - bd_lon
        err_lat = b_lat - bd_lat
        g_lon -= err_lon
        g_lat -= err_lat
        if abs(err_lon) < 1e-11 and abs(err_lat) < 1e-11:
            break
    return g_lon, g_lat


def bd09_to_wgs84(lon: float, lat: float) -> tuple[float, float]:
    """Convert BD-09 (lon, lat) to WGS84 (<0.1m inverse math self-consistency; real-world residual ~0.5-3m)."""
    g_lon, g_lat = bd09_to_gcj02(lon, lat)
    return gcj02_to_wgs84(g_lon, g_lat)


def wgs84_to_bd09(lon: float, lat: float) -> tuple[float, float]:
    """Convert WGS84 (lon, lat) to BD-09."""
    g_lon, g_lat = wgs84_to_gcj02(lon, lat)
    return gcj02_to_bd09(g_lon, g_lat)


def frame_wgs84(origin: tuple[float, float]):
    """Return (lon, lat) -> (x east, z south) using build_city.py's WGS84 ellipsoid radii."""
    latitude = math.radians(origin[1])
    ellipsoid = 1.0 - E2 * math.sin(latitude) ** 2
    scale_x = SEMI_MAJOR / math.sqrt(ellipsoid) * math.cos(latitude) * math.pi / 180.0
    scale_z = SEMI_MAJOR * (1.0 - E2) / (ellipsoid ** 1.5) * math.pi / 180.0

    def to_local(lon: float, lat: float) -> tuple[float, float]:
        return (lon - origin[0]) * scale_x, -(lat - origin[1]) * scale_z

    return to_local
