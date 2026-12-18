# 宝安接入（准备中）

宝安按「区域接入-管理员手册」的标准流程接入，复用南山已跑通的瓦片流式（`split_tiles.py` → `src/city/tiles.ts`），
**不另造加载器**。本文件只记录宝安特有的取舍与待核实项；通用规则见 `docs/specs/区域接入-管理员手册.md`。

## 流程

```bash
# 1) 下载原始输入（能访问 Overpass 的机器；产物放下载暂存区，不进 git）
python world/tools/build-city/fetch_region.py osm    --bbox <试点 bbox> --out tmp/baoan-raw
python world/tools/build-city/fetch_region.py globfp --bbox <试点 bbox> --input <GloBFP 官方分块> --out tmp/baoan-raw
# 2) 裁进仓库
python world/tools/build-city/crop_inputs.py --globfp tmp/baoan-raw/globfp.geojson --osm tmp/baoan-raw/osm.json \
    --prefix baoan-pilot --bbox <试点 bbox>
# 3) 在 build_city.py 的 SCENES 加 'baoan'（必须带 'roadWidths': ARTERIAL_WIDTHS），生成并切瓦片
python world/tools/build-city/build_city.py --scene baoan
python world/tools/build-city/split_tiles.py --scene baoan
# 4) test_city.py 加宝安断言；main.ts/index.html 入口由 L 接线
```

## 宝安特有的规则

| 项 | 规则 | 原因 |
|---|---|---|
| 路宽表 | 场景配置写 `'roadWidths': ARTERIAL_WIDTHS` | 默认表不含 trunk/motorway/*_link，宝安大道、广深公路、沿江高速、机荷高速会整条消失 |
| 水面 | 用 OSM 海岸线/水面多边形，不用矩形背景板 | 宝安海岸在西侧，形状不规则（填海区、河口） |
| 立面 | 外观参数走 `src/city/facade-grammar.ts#facadeSpec`（底商/楼身/楼顶三段 + 每栋楼稳定种子） | 宝安大量城中村和厂房，按高度三分会千楼一面 |
| 互动点 | 结构见 `src/city/poi.ts` | 玩法/交互层按 `kind` 分派 |

## 已核实（2026-11-22 定稿，配置见 `SCENES['baoan-pilot']`）

- 试点 **3×3km**：bbox `(113.8684, 22.5306, 113.8976, 22.5576)`，origin `(113.8830, 22.5441)`（湾区之光摩天轮）。
- 出生点由 `find_spawn()` 现算（离墙 50m+、朝向中心），不写死坐标。
- 高度来源：OSM `height` 优先，否则 `building:levels × 3.3`（`osm_tall_buildings`）；167 栋 ≥60m，最高 299.4m。
  GloBFP 在中心区最高只有 117m，只作底层体量，超高层由 `extraBuildingsFromOsm` 的 OSM 轮廓补上。

## 已知缺口（未做，不是已通过）

- 桥/隧道/`layer≠0`：**P1 第一步已完成**（2026-11-24 冻结 `data.ts` 的 `CityElevated` 接口）：
  生成器输出 `elevated`（宝安 120 条、南山 120、wide 200），运行时 `city-elevated` 画桥面/栏杆/桥墩；
  **仍未做**：桥面/桥墩碰撞（bake 一份独立 trimesh）、匝道与渐变段、隧道几何（只落数据）。
- 建筑类别（城中村/厂房/住宅等）还没进数据：`facadeSpec` 目前按高度推断类别，等生成器从 OSM landuse 写入真实类别。
- multipolygon 水面（深圳湾、茅洲河口、水库）：`fetch_region.py` 下载 `relation[natural=water]`/`relation[waterway=riverbank]` 后摊平成 way（tags 带 `aio:relation`、`aio:role`，inner 环是岛）；`crop_inputs.py` 也直接认 relation 的成员几何，没几何的元素会在 stderr 和报告 `noGeometry` 里列出，不再静默丢。
- OSM 水面**已消费**：宝安 `water.side='osm'` 用 coastline 顶点 + 外框裁出西侧海面（`coast_side_water`），
  multipolygon 关系按上一行摊平。矩形背景板只作为没有 coast 数据的场景回退。
- 绿地**已接入**：`SCENES['baoan-pilot'].greens`（minArea 50m² / simplify 0.5m / 让出建筑/车行道/水面）
  → `data.greens`（80 块），运行时贴地 0.008m、只渲染不碰撞；其它场景没写这项就不输出该字段。
- 地标清单与 HUD 附属数据：`landmark_assets.py` → `assets/city/<scene>/landmarks.json`（21 栋人工核验地标），
  `hud_assets.py` → `assets/city/baoan-pilot/hud.json`（小地图路网 + 4 个互动点）。两者都是独立脚本，
  不改 `build_city.py` 的单 JSON 字节。
- 地形平地近似；铁仔山/凤凰山一带会失真。
