"""验证：能否从公开 DEM 取到广东各山的真实海拔。

数据源：AWS Terrain Tiles（Mapzen terrarium，免费无 key）
格式：PNG，RGB 编码高度 = (R * 256 + G + B / 256) - 32768 米

为什么先验证这个：用户问"山能不能建模"。答案取决于有没有真实高程数据。
如果没有，就得靠手写假山——那是伪造地形，不可接受。
"""
import io
import math
import urllib.request

from PIL import Image

TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def lonlat_to_tile(lon: float, lat: float, zoom: int) -> tuple[int, int]:
    n = 2 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n)
    return x, y


def fetch_tile(zoom: int, x: int, y: int) -> Image.Image:
    request = urllib.request.Request(TILE.format(z=zoom, x=x, y=y))
    request.add_header('User-Agent', 'Mozilla/5.0')
    with urllib.request.urlopen(request, timeout=30) as response:
        return Image.open(io.BytesIO(response.read())).convert('RGB')


def elevation(picture: Image.Image, px: int, py: int) -> float:
    r, g, b = picture.getpixel((px, py))
    return (r * 256.0 + g + b / 256.0) - 32768.0


# 广东知名山峰：(名称, 经度, 纬度, 公开海拔)
MOUNTAINS = [
    ('梧桐山（深圳最高）', 114.217, 22.578, 943.7),
    ('七娘山（深圳第二）', 114.567, 22.550, 869.0),
    ('白云山（广州）', 113.300, 23.183, 382.0),
    ('罗浮山（惠州）', 114.050, 23.283, 1296.0),
    ('丹霞山（韶关）', 113.733, 25.033, 409.0),
    ('西樵山（佛山）', 112.967, 22.933, 346.0),
    ('大梧桐', 114.220, 22.575, 943.7),
    ('凤凰山（深圳宝安）', 113.883, 22.683, 376.0),
    ('大南山（深圳）', 113.917, 22.500, 336.0),
    ('莲花山（深圳）', 114.050, 22.567, 106.0),
]

zoom = 12
print('%-22s %10s %10s %8s' % ('山峰', 'DEM 实测', '公开海拔', '偏差'))
print('-' * 56)
cache: dict[tuple[int, int], Image.Image] = {}
for name, lon, lat, official in MOUNTAINS:
    x, y = lonlat_to_tile(lon, lat, zoom)
    if (x, y) not in cache:
        cache[(x, y)] = fetch_tile(zoom, x, y)
    picture = cache[(x, y)]
    # 在该瓦片内找像素位置
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    px = int((fx - x) * 256)
    py = int((fy - y) * 256)
    px = max(0, min(255, px))
    py = max(0, min(255, py))
    # 山顶点可能在附近几像素内，取 5x5 邻域最高值
    best = max(elevation(picture, min(255, px + dx), min(255, py + dy))
               for dx in range(-2, 3) for dy in range(-2, 3))
    print('%-22s %9.0fm %9.0fm %7.0fm' % (name, best, official, best - official))

print()
print('zoom=%d 时单像素约 %.0f m' % (zoom, 156543.03392 * math.cos(math.radians(23)) / (2 ** zoom) * 2))
