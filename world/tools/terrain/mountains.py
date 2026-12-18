"""广东主要山脉的 DEM 场景配置（唯一事实来源）。

为什么单独一个模块：`build_mountain.py` / `tile_terrain.py` / `preview.py` 三个脚本
都要知道"这座山叫什么、中心在哪、跨多大、网格多密"。散在三处必然漂移，
而且之前 `build_wutongshan.py` 把这些写死成模块常量，加第二座山就得复制整个文件。

**网格间距必须是 1000 / n**（n 为整数）：瓦片是 1km 一格，
如果 gridM 不能整除 1000，切瓦片时顶点会落在片边界之外——
梧桐山那版就是这样产生了 16 对重叠瓦片（1024m 的片按 1000m 步进），
重叠处 z-fighting + 两片 trimesh 打架。这里用 62.5m（= 1000/16），
每片正好 16 格，边界严格对齐，面积零重叠。
"""
from __future__ import annotations

# 世界原点：福田（与 `world/assets/city/wutongshan/index.json` 的 origin 一致）
ORIGIN_LON, ORIGIN_LAT = 114.054, 22.540

# 瓦片边长（米），必须与 `world/src/city/tiles.ts` 的 tileSize 一致
TILE_SIZE = 1000.0

# 场景跨度（米）与网格间距（米）。6000 / 62.5 = 96 格 → 97 x 97 顶点。
SPAN_M = 6000.0
GRID_M = 62.5          # = TILE_SIZE / 16
CELLS_PER_TILE = 16    # SPAN_M / GRID_M = 96 = 6 片 x 16 格

# DEM 缩放级。zoom 14 在 22.5°N 约 8.8m/像素；底层 SRTM 是 30m，
# 再放大只是插值，不会更真。62.5m 网格用 14 已经过采样。
DEM_ZOOM = 14

# 场景 key → 参数。
#
# `lon`/`lat` 是**检索中心**：公开坐标常有几百米到几公里的偏差
# （梧桐山那轮实测：按公开坐标取点，罗浮山只有 234m）。
# 所以 build 时会在 `search_deg` 半径内扫一遍 DEM，把场景中心对准**实测最高点**，
# 并在产物 note 里写明"检索中心"与"实测峰位"的差异。
MOUNTAINS: dict[str, dict] = {
    'wutongshan': {
        'name': '梧桐山', 'cn': '梧桐山', 'pinyin': 'wutongshan',
        'lon': 114.217, 'lat': 22.578, 'official_m': 943.7,
        'search_deg': 0.045, 'note': '深圳最高峰（大梧桐顶），原为旧管线产物，2026-12-08 切到新管线',
    },
    'luofushan': {
        'name': '罗浮山', 'cn': '罗浮山 · 飞云顶', 'pinyin': 'luofushan',
        'lon': 114.050, 'lat': 23.283, 'official_m': 1296.0,
        'search_deg': 0.055, 'note': '惠州博罗，广东最高峰之一（飞云顶）',
    },
    'baiyunshan': {
        'name': '白云山', 'cn': '白云山 · 摩星岭', 'pinyin': 'baiyunshan',
        'lon': 113.300, 'lat': 23.183, 'official_m': 382.0,
        'search_deg': 0.040, 'note': '广州市区，摩星岭',
    },
    'qiniangshan': {
        'name': '七娘山', 'cn': '七娘山', 'pinyin': 'qiniangshan',
        'lon': 114.567, 'lat': 22.550, 'official_m': 869.0,
        'search_deg': 0.040, 'note': '深圳大鹏半岛，深圳第二高峰',
    },
    'danxiashan': {
        'name': '丹霞山', 'cn': '丹霞山 · 长老峰', 'pinyin': 'danxiashan',
        'lon': 113.730, 'lat': 25.030, 'official_m': 409.0,
        'search_deg': 0.045, 'note': '韶关仁化，世界自然遗产（丹霞地貌命名地）',
    },
    'xiqueshan': {
        'name': '西樵山', 'cn': '西樵山 · 大科峰', 'pinyin': 'xiqueshan',
        'lon': 112.967, 'lat': 22.933, 'official_m': 346.0,
        'search_deg': 0.035, 'note': '佛山南海，死火山',
    },
    'fenghuangshan': {
        'name': '凤凰山', 'cn': '凤凰山', 'pinyin': 'fenghuangshan',
        'lon': 113.883, 'lat': 22.683, 'official_m': 376.0,
        'search_deg': 0.035, 'note': '深圳宝安',
    },
}


def scene_keys() -> list[str]:
    return list(MOUNTAINS.keys())
