"""AWS Terrain Tiles (Mapzen terrarium) 的取数/解码/采样公共层。

为什么单独一个模块：`probe_peaks.py` 与 `build_mountain.py` 必须用**同一份**解码与
插值逻辑。之前两份脚本各写一遍 `elevation_at()`，一个用最近邻一个用双线性，
结果"探针说主峰 924m、构建出来 920m"，查起来很费劲。

数据源：https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
免费、无需 key，底层是 SRTM 30m。**必须带 User-Agent**，否则 S3 有时直接 403。

解码：高度(米) = R * 256 + G + B / 256 - 32768

为什么整片解码成 numpy 数组而不是逐像素 `getpixel()`：
一座山的峰值扫描要访问几十万个像素，PIL 的 `getpixel()` 是纯 Python 调用
（约 8µs/次），扫描 40 万像素就要 3 秒以上，6 座山加构建网格会到分钟级。
整片转 numpy 是 O(1) 向量化，单次 <1ms。
"""
from __future__ import annotations

import io
import math
import time
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image

TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
USER_AGENT = 'qqmini-terrain/1.0 (elevation-tiles-prod; SRTM30)'

# 磁盘缓存：一座山要拉几百片 PNG，重跑一次不能重新下载。
# 按 z/x/y 存原始字节（不重新编码，保证解码结果逐字节一致）。
CACHE_DIR = Path('tmp/dem-cache')

METRES_PER_DEG_LAT = 110574.0


def metres_per_deg_lon(lat: float) -> float:
    return 111320.0 * math.cos(math.radians(lat))


def lonlat_to_frac(lon: float, lat: float, zoom: int) -> tuple[float, float]:
    """经纬度 → 该 zoom 下的全局像素坐标（tile 单位的浮点数）。"""
    n = 2 ** zoom
    fx = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    fy = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n
    return fx, fy


def frac_to_lonlat(fx: float, fy: float, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    lon = fx / n * 360.0 - 180.0
    lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * fy / n)))
    return lon, math.degrees(lat_rad)


def decode_terrarium(rgb: np.ndarray) -> np.ndarray:
    """(H, W, 3) uint8 → (H, W) float32 高程（米）。"""
    return (rgb[..., 0].astype(np.float32) * 256.0
            + rgb[..., 1].astype(np.float32)
            + rgb[..., 2].astype(np.float32) / 256.0) - 32768.0


class Dem:
    """按 zoom 缓存瓦片的 DEM 采样器（瓦片解码后缓存为 numpy 数组）。"""

    def __init__(self, zoom: int) -> None:
        self.zoom = zoom
        self._tiles: dict[tuple[int, int], np.ndarray | None] = {}
        self.bytes_downloaded = 0
        self.tiles_fetched = 0
        self.tiles_cached = 0
        self.failures: list[tuple[int, int]] = []

    def _cache_path(self, x: int, y: int) -> Path:
        return CACHE_DIR / str(self.zoom) / str(x) / f'{y}.png'

    def fetch(self, x: int, y: int, retries: int = 4) -> np.ndarray | None:
        key = (x, y)
        if key in self._tiles:
            return self._tiles[key]
        path = self._cache_path(x, y)
        raw: bytes | None = None
        if path.exists():
            raw = path.read_bytes()
            self.tiles_cached += 1
        else:
            for attempt in range(retries):
                try:
                    request = urllib.request.Request(TILE_URL.format(z=self.zoom, x=x, y=y))
                    request.add_header('User-Agent', USER_AGENT)
                    # 20s 而不是 45s：S3 偶尔卡住单个连接，超时越短重试越快。
                    # 实测 fenghuangshan 一轮扫描有 2 片卡到 45s，整轮从 5s 变 80s。
                    with urllib.request.urlopen(request, timeout=20) as response:
                        raw = response.read()
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(raw)
                    self.tiles_fetched += 1
                    self.bytes_downloaded += len(raw)
                    break
                except Exception:  # noqa: BLE001
                    time.sleep(0.6 * (attempt + 1))
                    raw = None
            if raw is None:
                self.failures.append((x, y))
        heights: np.ndarray | None = None
        if raw:
            try:
                rgb = np.asarray(Image.open(io.BytesIO(raw)).convert('RGB'), dtype=np.uint8)
                heights = decode_terrarium(rgb)
            except Exception:  # noqa: BLE001
                heights = None
        self._tiles[key] = heights
        return heights

    # ── 采样 ──────────────────────────────────────────────────────────

    def sample(self, lon: float, lat: float) -> float | None:
        """经纬度 → 高程（双线性插值）。

        为什么必须双线性：最近邻在 30m DEM 上做 62.5m 网格采样会产生**台阶**
        （同一行相邻顶点取到同一个源像素 → 山脊出现平台）。
        """
        fx, fy = lonlat_to_frac(lon, lat, self.zoom)
        gx = fx * 256.0 - 0.5
        gy = fy * 256.0 - 0.5
        x0, y0 = int(math.floor(gx)), int(math.floor(gy))
        dx, dy = gx - x0, gy - y0

        def at(ix: int, iy: int) -> float:
            tx, ty = ix // 256, iy // 256
            tile = self.fetch(tx, ty)
            if tile is None:
                return 0.0
            return float(tile[iy - ty * 256, ix - tx * 256])

        top = at(x0, y0) * (1 - dx) + at(x0 + 1, y0) * dx
        bottom = at(x0, y0 + 1) * (1 - dx) + at(x0 + 1, y0 + 1) * dx
        return top * (1 - dy) + bottom * dy

    def sample_grid(self, center_lon: float, center_lat: float,
                    span_m: float, grid_m: float) -> tuple[np.ndarray, int]:
        """采样一个正方网格，返回 (heights[row, col], steps)。

        z 向南为正（与 `world/src/city/tiles.ts` 的坐标约定一致）。
        用双线性权重在 numpy 里批量算，不做逐点 Python 循环。
        """
        steps = int(round(span_m / grid_m)) + 1
        half = span_m / 2.0
        offsets = np.arange(steps, dtype=np.float64) * grid_m - half
        m_lat = METRES_PER_DEG_LAT
        m_lon = metres_per_deg_lon(center_lat)
        lats = center_lat - offsets / m_lat
        lons = center_lon + offsets / m_lon

        # 全部目标点 → 全局像素坐标
        n = 2 ** self.zoom
        gx = (lons + 180.0) / 360.0 * n * 256.0 - 0.5
        lat_rad = np.radians(lats)
        gy = ((1.0 - np.log(np.tan(lat_rad) + 1.0 / np.cos(lat_rad)) / np.pi) / 2.0 * n) * 256.0 - 0.5

        ix = np.floor(gx).astype(np.int64)
        iy = np.floor(gy).astype(np.int64)
        dx = (gx - ix).astype(np.float32)
        dy = (gy - iy).astype(np.float32)

        # 需要的瓦片集合（含 +1 邻点跨片）
        tiles_needed: set[tuple[int, int]] = set()
        for ty in range(int(iy.min()) // 256, int(iy.max()) // 256 + 1):
            for tx in range(int(ix.min()) // 256, int(ix.max()) // 256 + 1):
                tiles_needed.add((tx, ty))
        for tx, ty in sorted(tiles_needed):
            self.fetch(tx, ty)

        def gather_row(global_y: int, xs: np.ndarray) -> np.ndarray:
            """固定一行 y，按列坐标 xs 批量取值（按瓦片列分块，不逐点循环）。"""
            values = np.zeros(steps, dtype=np.float32)
            ty = global_y // 256
            local_y = global_y - ty * 256
            for tx in range(int(xs.min()) // 256, int(xs.max()) // 256 + 1):
                sel = (xs // 256) == tx
                if not sel.any():
                    continue
                tile = self._tiles.get((tx, ty))
                if tile is None:
                    continue
                values[sel] = tile[local_y, np.clip(xs[sel] - tx * 256, 0, 255)]
            return values

        # 双线性：h[row, col] = 四个角点按 (dx, dy) 加权。
        # 每行只有 4 次 gather（O(steps) 次 numpy 调用，不是 O(steps²)）。
        heights = np.zeros((steps, steps), dtype=np.float32)
        for row in range(steps):
            y0 = int(iy[row])
            top = gather_row(y0, ix) * (1 - dx) + gather_row(y0, ix + 1) * dx
            bottom = gather_row(y0 + 1, ix) * (1 - dx) + gather_row(y0 + 1, ix + 1) * dx
            heights[row] = top * (1 - dy[row]) + bottom * dy[row]
        return heights, steps

    def scan_peak(self, lon: float, lat: float, radius_deg: float,
                  step_px: int = 1) -> tuple[float, float, float]:
        """在 ±radius_deg 的方框内找 DEM 最高点，返回 (lon, lat, 高程)。

        为什么要在半径内扫而不是只取一个点：公开坐标经常偏差几百米到几公里
        （梧桐山那轮实测：按公开坐标取点，罗浮山只有 234m，实际 1296m）。
        扫描后场景中心对准实测峰位，山体就不会被切偏。
        """
        fx0, fy0 = lonlat_to_frac(lon, lat, self.zoom)
        cx, cy = fx0 * 256.0, fy0 * 256.0
        dpx = radius_deg / 360.0 * (2 ** self.zoom) * 256.0
        tx_min = int(math.floor((cx - dpx) / 256.0))
        tx_max = int(math.floor((cx + dpx) / 256.0))
        ty_min = int(math.floor((cy - dpx) / 256.0))
        ty_max = int(math.floor((cy + dpx) / 256.0))

        best = -1e9
        best_gx = cx
        best_gy = cy
        for ty in range(ty_min, ty_max + 1):
            for tx in range(tx_min, tx_max + 1):
                tile = self.fetch(tx, ty)
                if tile is None:
                    continue
                # 该瓦片与本方框的交集（瓦片内局部坐标）
                lx0 = max(0, int(math.floor(cx - dpx)) - tx * 256)
                lx1 = min(256, int(math.ceil(cx + dpx)) - tx * 256 + 1)
                ly0 = max(0, int(math.floor(cy - dpx)) - ty * 256)
                ly1 = min(256, int(math.ceil(cy + dpx)) - ty * 256 + 1)
                if lx1 <= lx0 or ly1 <= ly0:
                    continue
                window = tile[ly0:ly1:step_px, lx0:lx1:step_px]
                if window.size == 0:
                    continue
                local_max = float(window.max())
                if local_max > best:
                    best = local_max
                    ry, rx = np.unravel_index(int(window.argmax()), window.shape)
                    best_gx = float(tx * 256 + lx0 + rx * step_px)
                    best_gy = float(ty * 256 + ly0 + ry * step_px)
        peak_lon, peak_lat = frac_to_lonlat(best_gx / 256.0, best_gy / 256.0, self.zoom)
        return peak_lon, peak_lat, best
