# `futian-osm-margin.geojson` — 福田 OSM 建筑裁片（bbox 外扩 300m）

**为什么有这份文件**：`source/futian-osm.geojson` 是按场景 bbox **精确裁**的建筑轮廓（2026-11-21 侦察）。
边缘的楼会被裁掉半栋，甚至整栋缺席（最典型的：`way/776897369` 深圳能源大厦一带）。
这份是同一套查询在外扩 300m 后重抓的全量建筑，交给 pipeline 决定"要不要把 futian 的 bbox 跟着扩、
以及从哪一层裁"。

## 抓取参数（可复跑）

```powershell
cd C:\Users\26739\Desktop\qqmini
python world\tools\build-city\identify\fetch_osm_buildings.py --scene futian --margin 300 \
  --format geojson --relations --force \
  --out world\tools\build-city\source\futian-osm-margin.geojson \
  --require way/776897365 --require way/776897366 --require way/146867409 --require relation/10837975 \
  --verify-against world\tools\build-city\source\futian-osm.geojson
```

| 项 | 值 |
|---|---|
| 场景 bbox（`SCENES['futian'].bbox`） | `(114.044, 22.531, 114.064, 22.549)` |
| 外扩后 bbox | `(114.041082, 22.528305, 114.066918, 22.551695)`（300m，按 bbox 中心纬度换算） |
| Overpass QL | `[out:json][timeout:600];(way["building"]["building"!="no"](...);relation["building"]["building"!="no"](...););out tags geom;` |
| 抓取时间 | 2026-11-23T04:32:02Z（OSM base）；落盘 2026-11-23 12:47 +08 |
| way | 1,238 条（全部闭合） |
| relation | 2 条（见下"relation 兜底"） |
| features / 具名 | **1,240 / 505** |
| sha256 | `795a1379767d6233ead0cce8b50369b82fca24714d52b60b0dc9ef4131a30f00` |
| 数据许可 | OpenStreetMap 贡献者 · ODbL 1.0 |

字段结构与 `futian-osm.geojson` 完全同构（`FeatureCollection`，`feature.id` 是 `way/N` / `relation/N`，
`properties` 是原始标签 + `osm_type`/`osm_id`），`identify.py` 与 `crop_inputs.py` 都能直接读。

## 校验（实测）

| 检查 | 结果 |
|---|---|
| `way/776897365`（能源大厦北塔）、`way/776897366`（南塔）、`way/146867409`（深圳音乐厅）、`relation/10837975`（市民中心） | **4/4 命中** |
| 与旧裁片共有的 406 个要素质心位移 | **最大 0.000m**（同一栋楼几何没变） |
| 旧裁片有、新裁片无的要素 | **0**（2 条 relation 由兜底并入） |
| 新裁片独有的要素 | 834 条（外扩 300m 带进来的楼，含音乐厅 `way/146867409`） |

## 两个必须知道的事实

### 1. `way/776897369`「能源大厦」不是建筑

它是 **`landuse=commercial` 的场地多边形**（`name=能源大厦`、`official_name=深圳能源大厦`），
所以**永远不会**出现在 `way["building"]` 的裁片里——不是抓漏了。这个场地里真正的建筑是：

- `way/776897365` 北塔 219.1m / 43 层 / 玻璃幕墙
- `way/776897366` 南塔 111.3m / 20 层

同一地址（金田路 2026 号）。BIG（Bjarke Ingels Group）设计的深圳能源大厦就是"北塔 220m + 南塔 110m"
双塔，与 OSM 两条 way 的高度一致。ident 的 `manual-landmarks.json` 已改成按这两条 way 绑定
（早先按场地质心锚点绑到 49.9m 外一栋 112m² 小体块的做法是错的，已撤销）。

### 2. relation 兜底（`aio:carriedFrom`）

2026-11-23 重抓时，Overpass 对 `relation["building"](bbox)` 返回 **0 条**（同一请求里 way 1,238 条正常），
而 OSM 官方 API 当时连不上，无法独立复核 `relation/10837975`（市民中心，`building=civic`，70,663m²）
是否被删改。所以用 `--carry-relations-from source/futian-osm.geojson` 把旧裁片里的 2 条 relation
（`relation/10837975` 市民中心、`relation/15525717` 岗厦北站）并入，并给它们打上
`aio:carriedFrom` / `aio:carriedReason` 标记。

依据：两次抓取之间共有 406 条要素的质心位移 **0.000m**，说明这一带建筑几何没有变化；沿用旧 relation
是有证据的，不是猜。**如果 pipeline 要换用这份裁片，请先确认 relation 是否已能正常抓到**（重跑上面的命令、
看 `shape.relations` 是否 > 0）；能抓到就去掉 `--carry-relations-from`。

## 不要做什么

- 不要覆盖 `source/futian-osm.geojson`：它是 2026-11-21 侦察产物，`test_city.py` 的字节合同与
  `verify-futian-*.py` 都按它算；换裁片是 pipeline 的写域与决定。
- 不要把这份裁片直接当 `identify.py` 的输入：`identify.py` 的 futian 输入固定是
  `SCENE_INPUTS['futian']['osm']`，而且场景 JSON 的 `bounds` 仍是 2km 样区——外扩裁片要先扩 bbox 再重生成场景。
