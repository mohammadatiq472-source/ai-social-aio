"""验证 terrarium 解码公式是否正确。

0/10 全偏低，怀疑是解码或坐标系问题。先做最小验证：
取一个已知是海面的点（应该 ≈0m）和一个已知高山点，直接打印原始 RGB。
"""
import io
import math
import urllib.request

from PIL import Image

TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def frac(lon, lat, zoom):
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    return fx, fy


def tile_at(lon, lat, zoom):
    fx, fy = frac(lon, lat, zoom)
    return int(fx), int(fy), fx - int(fx), fy - int(fy)


def fetch(zoom, x, y):
    req = urllib.request.Request(TILE.format(z=zoom, x=x, y=y))
    req.add_header('User-Agent', 'Mozilla/5.0')
    with urllib.request.urlopen(req, timeout=40) as response:
        return Image.open(io.BytesIO(response.read())).convert('RGB')


cases = [
    ('南海海面（应≈0m）', 114.5, 21.5),
    ('梧桐山顶', 114.217, 22.578),
    ('梧桐山附近平地', 114.10, 22.55),
    ('珠穆朗玛（应≈8848m）', 86.925, 27.988),
]
zoom = 14
for name, lon, lat in cases:
    x, y, ox, oy = tile_at(lon, lat, zoom)
    picture = fetch(zoom, x, y)
    px, py = int(ox * 256), int(oy * 256)
    r, g, b = picture.getpixel((min(255, px), min(255, py)))
    decoded = (r * 256.0 + g + b / 256.0) - 32768.0
    print('%-22s tile=%d/%d px=%d,%d RGB=(%d,%d,%d) -> %.0f m' % (
        name, x, y, px, py, r, g, b, decoded))
