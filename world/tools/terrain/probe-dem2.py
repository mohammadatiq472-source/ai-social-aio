"""提高 zoom 并扩大搜索半径，验证 DEM 精度是否够用来做山体。

第一版（zoom=12）梧桐山只有 686m（实际 944m）、七娘山 1m——后者是取点偏到海里了。
这一版：zoom=14（约 9.5m/像素），在 ±8 像素（约 ±76m）范围内找最高点。
"""
import io
import math
import time
import urllib.request

from PIL import Image

TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def lonlat_to_frac(lon: float, lat: float, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    return fx, fy


def fetch_tile(zoom: int, x: int, y: int, retries: int = 3) -> Image.Image | None:
    for attempt in range(retries):
        try:
            request = urllib.request.Request(TILE.format(z=zoom, x=x, y=y))
            request.add_header('User-Agent', 'Mozilla/5.0')
            with urllib.request.urlopen(request, timeout=40) as response:
                return Image.open(io.BytesIO(response.read())).convert('RGB')
        except Exception:  # noqa: BLE001
            time.sleep(1.5 * (attempt + 1))
    return None


def elevation(picture: Image.Image, px: int, py: int) -> float:
    r, g, b = picture.getpixel((px, py))
    return (r * 256.0 + g + b / 256.0) - 32768.0


MOUNTAINS = [
    ('梧桐山（深圳最高）', 114.217, 22.578, 943.7),
    ('七娘山（深圳第二）', 114.567, 22.550, 869.0),
    ('白云山（广州）', 113.300, 23.183, 382.0),
    ('罗浮山（惠州）', 114.050, 23.283, 1296.0),
    ('西樵山（佛山）', 112.967, 22.933, 346.0),
    ('凤凰山（深圳宝安）', 113.883, 22.683, 376.0),
    ('大南山（深圳）', 113.917, 22.500, 336.0),
    ('莲花山（深圳）', 114.050, 22.567, 106.0),
    ('塘朗山（深圳）', 113.967, 22.583, 430.0),
    ('羊台山（深圳）', 113.933, 22.650, 587.0),
]

zoom = 14
reach = 8
print('zoom=%d，搜索半径 ±%d 像素' % (zoom, reach))
print('%-22s %10s %10s %8s %6s' % ('山峰', 'DEM 最高', '公开海拔', '偏差', '状态'))
print('-' * 66)

cache: dict[tuple[int, int], Image.Image | None] = {}
ok = 0
for name, lon, lat, official in MOUNTAINS:
    fx, fy = lonlat_to_frac(lon, lat, zoom)
    tx, ty = int(fx), int(fy)
    best = -9999.0
    for dx_tile in (-1, 0, 1):
        for dy_tile in (-1, 0, 1):
            key = (tx + dx_tile, ty + dy_tile)
            if key not in cache:
                cache[key] = fetch_tile(zoom, key[0], key[1])
            picture = cache[key]
            if picture is None:
                continue
            base_x = (fx - key[0]) * 256
            base_y = (fy - key[1]) * 256
            for dx in range(-reach, reach + 1, 2):
                for dy in range(-reach, reach + 1, 2):
                    px = int(base_x + dx)
                    py = int(base_y + dy)
                    if 0 <= px < 256 and 0 <= py < 256:
                        best = max(best, elevation(picture, px, py))
    delta = best - official
    good = abs(delta) <= max(60.0, official * 0.12)
    if good:
        ok += 1
    print('%-22s %9.0fm %9.0fm %7.0fm %6s' % (
        name, best, official, delta, 'OK' if good else '偏差大'))

print()
print('通过 %d/%d（判据：偏差 ≤ max(60m, 12%%）' % (ok, len(MOUNTAINS)))
