"""回答两个关键问题：
1. DEM 的 30m 精度够不够表现山形（在梧桐山周围扫一片，看最高值能否接近 944m）
2. 真实小店（shop/amenity）的数据在不在我们的 PBF 里——之前被 wanted() 过滤掉了
"""
import io
import math
import time
import urllib.request

from PIL import Image

TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def frac(lon, lat, zoom):
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    return fx, fy


def fetch(zoom, x, y, retries=3):
    for attempt in range(retries):
        try:
            req = urllib.request.Request(TILE.format(z=zoom, x=x, y=y))
            req.add_header('User-Agent', 'Mozilla/5.0')
            with urllib.request.urlopen(req, timeout=40) as response:
                return Image.open(io.BytesIO(response.read())).convert('RGB')
        except Exception:  # noqa: BLE001
            time.sleep(1.5)
    return None


def elev(picture, px, py):
    r, g, b = picture.getpixel((px, py))
    return (r * 256.0 + g + b / 256.0) - 32768.0


print('=== 1. DEM 能否表现山形（梧桐山，扫描 3km x 3km）===')
zoom = 14
lon0, lat0 = 114.217, 22.578
fx, fy = frac(lon0, lat0, zoom)
tx, ty = int(fx), int(fy)
best = -9999
best_at = None
# 扫 3x3 瓦片，覆盖约 6.7km
for dx_tile in (-1, 0, 1):
    for dy_tile in (-1, 0, 1):
        picture = fetch(zoom, tx + dx_tile, ty + dy_tile)
        if picture is None:
            continue
        for px in range(0, 256, 2):
            for py in range(0, 256, 2):
                value = elev(picture, px, py)
                if value > best:
                    best = value
                    best_at = (tx + dx_tile, ty + dy_tile, px, py)
print('梧桐山周边 6.7km 内 DEM 最高: %.0f m（公开 944m，偏差 %.0f m）' % (best, best - 944))
print('位置:', best_at)
print('zoom=14 单像素约 %.1f m；底层 SRTM 数据约 30m' % (
    156543.03392 * math.cos(math.radians(22.578)) / (2 ** zoom)))

print()
print('=== 2. 真实小店数据在不在 PBF 里 ===')
import osmium


class ShopScan(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.nodes = 0
        self.ways = 0
        self.named = 0
        self.cuisine = 0
        self.samples = []

    def _check(self, tags, is_node):
        has_shop = 'shop' in tags
        has_amenity = tags.get('amenity') in {
            'restaurant', 'cafe', 'fast_food', 'bar', 'pub', 'bank',
            'pharmacy', 'hospital', 'school', 'marketplace', 'fuel',
            'convenience', 'supermarket', 'hotel', 'cinema', 'library'}
        if not (has_shop or has_amenity):
            return
        if is_node:
            self.nodes += 1
        else:
            self.ways += 1
        if tags.get('name'):
            self.named += 1
            if len(self.samples) < 8:
                kind = tags.get('shop') or tags.get('amenity')
                self.samples.append('%s（%s）' % (tags['name'], kind))
        if tags.get('cuisine'):
            self.cuisine += 1

    def node(self, n):
        self._check(n.tags, True)

    def way(self, w):
        self._check(w.tags, False)


scan = ShopScan()
scan.apply_file('tmp/province-raw/guangdong.osm.pbf', locations=False)
print('shop/amenity 元素: %d 节点 + %d way' % (scan.nodes, scan.ways))
print('其中有名字: %d' % scan.named)
print('其中带 cuisine（菜系）: %d' % scan.cuisine)
print('样例:', scan.samples)
