# building identification（GloBFP 体块 → OSM 真实建筑）

把 3D 场景里**每一栋体块**匹配到现实中对应的 OSM 建筑，产出 `world/assets/city/ident/<scene>.json`。
契约是 `docs/world/建筑识别与重建-总计划.md` §2.1，本文只记录**实现口径、实测数字与已知缺口**。

```powershell
cd C:\Users\26739\Desktop\qqmini
python world/tools/build-city/identify/identify.py --scene futian          # 写 assets/city/ident/futian.json
python world/tools/build-city/identify/identify.py --all                   # 三个场景
python world/tools/build-city/identify/identify.py --report                # 覆盖率表 + 缺口
python world/tools/build-city/identify/identify.py --scene futian --check   # 自检（不写文件）
python world/tools/build-city/identify/test_identify.py                    # 同上，三场景
```

## 输入（谁是权威）

| 场景 | OSM 建筑轮廓 | 场景运行数据 | 建筑数 |
|---|---|---|---|
| futian | `source/futian-osm-margin.geojson`（外扩 300m，1,240 feature → 排除 20 → 1,220；**bounds 内具名 229**） | `assets/city/futian.json` | 1,233（T3b 注入 ident 字段后会变） |
| nanshan | `source/nanshan-5x5-buildings-osm.json`（Overpass，3,267 → 3,207） | `assets/city/nanshan.json` | 12,194 |
| nanshan-wide | `source/nanshan-wide-buildings-osm.json`（Overpass，4,138 具名 → 4,085） | `assets/city/nanshan-wide/index.json` + `tiles/` | 27,303 |

- **福田用外扩 300m 的裁片**（`source/README-futian-margin.md`），不是 bbox 精确裁的
  `futian-osm.geojson`：精确裁片把边缘整栋楼裁掉了（能源大厦双塔、音乐厅）。**场景 bounds 不变**
  ——候选变多不会让体块多出来，只是让"这块体块到底是谁"有更多正确答案可挑。
  实测（2026-11-23）：换裁片后 **named 400 → 400、namedOsm 179/229 → 179/229**，即
  **对本场景的覆盖率是中性的**——外扩带进来的 834 栋楼全在 bounds 外（`bounds` 内具名建筑
  新旧裁片都是 229 个）。它的价值在 pipeline：若 futian 的 bbox 跟着扩 300m，这批楼立刻可用。
  覆盖率分母因此改用 `inputs.osmNamedInScene`（与 bounds 相交的具名建筑），
  `inputs.osmNamed` 保留文件总数（福田 492）——用文件总数当分母会把 78% 算成 36%，那是分母错。
- **建筑几何取场景 JSON/瓦片里的 `buildings[].rings`，不重算 GloBFP**。那份数据已经被地标裁剪、
  补充建筑替换、行政区边界裁剪处理过，`building id` 也是在 build_city 里定下的
  （`{feature.id}:{polygon 序号}`）；用原始 GeoJSON 重算会得到另一套 id，和运行时渲染的楼对不上。
- **投影只有一份**：`build_city.frame(SCENES[scene].origin)`。OSM 轮廓从经纬度投到局部米制，
  建筑体块本来就在局部米制里，只需一次变换。
- **不记 `citySha256`**：ident 的上游是 OSM 轮廓，而场景 JSON 反过来要读 ident 里的名字（T3b 注入），
  两者互为上游——记对方的 sha 只会永远 WARN。`inputs` 只声明 `osmSha256` + `osmSnapshot`
  （Overpass 的 `timestamp_osm_base`）+ `manualSha256`，溯源问题变成"我用了哪份 OSM 快照"。
- `ident/reference-links.json` 是 imagery 侧的「建筑 ↔ 参考图目录」挂接表（`reference/` 在
  gitignore 里，所以不能写进 ident JSON 本体），**不是本管线产物**，别覆盖。
- 南山两份 `*-buildings-osm.json` 是**新补的**：`source/nanshan-5x5-osm.json` /
  `nanshan-wide-osm.json` 里 `building` 标签数为 0（5843 / 10650 个 way 全是 `highway`，
  1125 / 2220 个"具名"是**路名**）。抓取与复跑见 `fetch_osm_buildings.py`（8×8 全区一次
  5–10MB 响应会被 Overpass 中途掐断，脚本按象限拆块兜底）。

## 匹配规则（§2.1 逐条实现）

候选集 = 与体块包围盒相交（外扩 3m）的 OSM 建筑。逐候选算
`iou = 交/并`、`overlap = 交/体块面积`、`areaRatio = min/max`，按下表定档：

| 档 | 条件 | 说明 |
|---|---|---|
| `exact` | `iou ≥ 0.55` | 轮廓基本重合 |
| `contained` | `overlap ≥ 0.6` 且 `areaRatio ≥ 0.75` | 一方基本包含另一方 |
| `partial` | `overlap ≥ 0.3` | 体块有 ≥30% 落在 OSM 轮廓内（商场被切成几块属此类） |
| `nearest` | 无交集且质心距 ≤ 15m | GloBFP 与 OSM 轮廓错位时的兜底 |
| `none` | 都不满足 | 键仍然写，便于统计覆盖率 |

同档按分数排序；**分数相同**时优先具名建筑，再按 OSM id 升序——具名建筑信息量大，且覆盖率是
验收指标；这不会改变档位，只是同分裁决。选中的 OSM 建筑被多个体块共享时：面积最大一块
`shared: false`，其余 `shared: true` **且** `nameInherited: true`（名字保留，统计不重复计数）。

**身份匹配**：体块 id 本身就是 OSM 要素（`way/535860513` 平安、`way/529272473` 春笋、
`relation/10837975` 市民中心、`way/665408865/6` 春茧两馆、`way/694152192/3` 腾讯双塔）时，
rings 直接来自 OSM，几何必然 IoU=1.0、质心距 0.00m。这类记录带 `matchBasis: "identity"`，
其余是 `"geometry"`。

### 非建筑实体排除

地下车站箱体（`location=underground`、`layer<0`、`building:levels<=0`）、构筑物
（`man_made=tower/storage_tank/…`）、`building=roof/carport/platform/subway_entrance` 不是地表
建筑。它们在 OSM 里合法存在，但把 `市民中心站` 的名字贴到地面写字楼体块上是错的，所以整个
要素不进候选集，数量记在 `stats.excludedOsm`（按原因分桶）：

- futian 15（`building=roof` 4、`location=underground` 9、`building:levels≤0` 1、`layer<0` 1）
- nanshan 60、nanshan-wide 53

> 意义：福田的"具名 OSM 建筑"分母因此从 239 变成 229，被命中 176 → **76.9%**（修前 184/239 = 77.0%，
> 比例基本不变，去掉的正是那批会把地铁站名贴到楼上的候选）。

## 输出字段

契约字段：`match` `iou` `overlap` `osmId` `osmWayId` `name` `nameEn` `wikidata` `commons`
`wikipedia` `height` `levels` `building` `amenity` `material` `roof{shape,colour,material}`
`kind` `shared`。

本实现追加（都是下游会用到的）：

| 字段 | 含义 |
|---|---|
| `nameSource` | `landmark-file`（场景 JSON 自带、且 OSM/人工表都没有这个名字，即真正的 curation）/ `manual`（人工表）/ `osm`（OSM 标签） |
| `officialName` / `altNames` | OSM `official_name` 与 `alt_name/short_name/…`；深交所的「深交所」、能源大厦的「北塔/南塔」都在这里 |
| `nameInherited` | 同组非主碎片：名字是继承来的 |
| `matchBasis` | `identity` / `geometry` / `none` |
| `nameBasis` | `anchor`：名字来自锚点绑定（几何上没有 OSM 轮廓） |
| `centroid` / `osmCentroid` / `area` | 局部米制坐标与面积（`centroid` 必写，用于校验是否落在 bounds 内） |
| `centroidDistance` | 仅 `nearest` 档：体块质心到 OSM 轮廓质心的距离 |
| `anchor` | 仅锚点绑定：`{distance, note}` |
| `reference` | 仅 21 栋参考建筑：`{dir, images[]}`（本地实景参考图，供 T2 对图） |

**名字来源判定必须防"回声"**：T3b 会把 ident 的名字写进场景 JSON，下一轮 ident 又会读回来。
若无条件把场景名当 `landmark-file` 权威值，一次错误的绑定会永久留在产物里，而且所有名字都会被
标成 `landmark-file`（来源信息全丢）。判定顺序：

1. 场景名与 OSM 名/人工名**都不同** → `landmark-file`（如「腾讯滨海大厦·南塔」，场景侧真 curation）
2. 人工名 == OSM 名 → `osm`（名字确实来自 OSM），只附加参考图
3. 人工名 → `manual`
4. OSM 名 → `osm`
5. 只剩场景名、既无 OSM 匹配也无人工绑定 → 判为陈旧回声，丢弃并计入 `stats.staleSceneNames`

顶层另有 `sceneLandmarks`：**不是 buildings 里的体块**的场景级地标（福田
`roofwave/civic-center` 大屋顶、南山 `shell/spring-cocoon` 春茧壳体、`towers/tencent-seafront`
连廊）。它们的名字不在任何体块上，T3/T6 要在 `landmarks[]` 里取。

## 实测（2026-11-23 13:28，与当时 scene JSON 对齐；OSM snapshot nanshan 21:15:46Z / wide 21:21:48Z）

| 场景 | 栋数 | named | primary | distinct | exact | contained | partial | nearest | none | namedOsm | ceiling |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| futian | 1,233 | **400** | 180 | 140 | 51 | 31 | 493 | 19 | 639 | 179/229 (78.2%) | 436 |
| nanshan | 12,202 | **3,437** | 1,723 | 698 | 675 | 297 | 3,860 | 115 | 7,255 | 1,723/2,162 (79.7%) | 3,511 |
| nanshan-wide | 27,311 | **5,673** | 2,963 | 973 | 812 | 414 | 4,336 | 110 | 21,639 | 2,962/4,085 (72.5%) | 5,672 |

- `named` 含继承（渲染时每栋都能显示名字）；`namedPrimary` 只算 `shared=false`；
  `namedDistinct` 是主碎片里**不同名字串**的数量。
- `namedDistinct` 明显小于 `namedPrimary` 不是丢数据：OSM 里大量楼的名字就是「1栋 / A座 / 北塔」
  这类非唯一标签，1,000 多个主碎片只有几百个不同的串。要"识别出多少栋不同的建筑"，看
  `namedOsmMatched`。
- **`namedCeiling` 是关键数字**：把"分组选择"换成"每个体块都继承它够得到的具名建筑"，上限也只到
  432 / 3,503 / 5,664。所以 `named ≥ 6,000` 这条南山目标**在严格五档规则下不可达**——瓶颈不是
  分组，是 OSM 只测绘了 3,207 栋、而场景有 12,194 栋体块：GloBFP 覆盖的范围远大于 OSM 测绘范围。
  要再往上只能改契约（放宽 `partial` 到"质心在多边形内"、引入 `landuse`/小区面聚合），那是契约
  修改，不是实现细节。

## 21 栋参考建筑（用户实景图清单）

`data/manual-landmarks.json` 是绑定表：`osmIds`（OSM 要素）优先，缺失时用 `anchor`（OSM 质心或
交通站点名）就近绑定最近的**未命名**体块；两种都只改名字、不改几何。

| 结果 | 数量 | 条目 |
|---|---:|---|
| 场景内已具名 | 15 | 福田 10（平安/大百汇/深交所/市民中心/卓越世纪/招行/能源大厦*/中洲/音乐厅·图书馆/ MOCAPE）、南山 5（春笋/腾讯滨海/春茧/汉京/深湾汇云*） |
| 在场景 bbox 外 | 4 | 赛格广场（114.0823，华强北）、深业上城（114.0651）、大疆天空之城（22.5804）、前海世茂金融中心（113.8846） |
| 无 OSM 轮廓/无体块 | 2 | SIC 深湾睿云中心（OSM 全城无该名字的建筑，且无 EXIF GPS）、深圳湾1号（OSM 有轮廓，但 GloBFP 在 648.6m 内一栋体块都没有） |

\* 能源大厦 = 锚点绑定（OSM 有 `way/776897369`，但 `futian-osm.geojson` 裁片时点早于它，实测就近
49.9m）；深湾汇云中心 = 锚点绑定（OSM 只有公交站 `node/12086520851`，站点坐标 26.3m 内的体块）。

这些缺口全部进 `stats.manual.entries`（`status` + 实测坐标/距离），`--report` 会打印；
`test_identify.py` 会断言"已知缺口不许静默消失"。**不伪造坐标**：宁可记 `unresolved` /
`out-of-globfp`，也不把一栋楼绑到邻栋上（这也是 `anchor` 只优先选未命名体块、冲突时记
`anchorConflict` 的原因）。

## 确定性

同一输入两次运行**逐字节相同**（`write_scene` 用 `newline='\n'` 写、紧凑 JSON、按 building id
排序、浮点统一 round、无 `dict` 随机序）。实测 sha256（两次独立进程）：

```
d52beadf5623697b58e3c3a665f64150ab197c7b6ecd66ce63e4a439f28de4e8  futian.json
7cc714099ef8acff47dc01302823d0d5cadbd81e926540feecc3711ec4f3ccf7  nanshan.json
e163aeb032ac7c0520aa07a4ae1d6f9360e290640b63b7b019c20e01043e4f03  nanshan-wide.json
```

`inputs` 里带 `osmSha256` / `citySha256` / `manualSha256`：OSM 快照一变，产物就该变，能一眼看出
是哪份输入导致的。

## 自检覆盖

`test_identify.py`（`--check` 同一条路径）断言：

1. 具名下限：福田 ≥200（契约）、南山 ≥3,300、wide ≥5,400；被命中具名 OSM 数下限；
   `namedDistinct ≤ namedPrimary ≤ named`；几何命名不超过 `namedCeiling`。
2. 字段与五档：`match` 只能是五档；匹配项必须带 `osmId/iou/overlap/shared`；`nearest` 质心距
   ≤15m；锚点绑定不得凭空造 `match`。
3. 一 OSM 多碎片：恰好一块 `shared=false`。
4. 具名体块的 `centroid` 必须落在场景 `bounds` 内。
5. 地标基线（名字 + 质心距）：会展中心 ≤10m（实测 5.05，`exact` iou 0.835）、深交所 ≤15m
   （实测 9.74，3 个碎片 overlap ≥0.94）、春笋/腾讯双塔/春茧两馆 ≤2m（实测 0.00–0.01m）。
6. 21 栋参考建筑：场景内 100% 具名命中；已知缺口必须出现在 `stats.manual.entries`。
7. 确定性：futian / nanshan 各构建两次，序列化字节一致（wide 是 27k 栋，两次构建约 1 分钟，
   同一套代码路径已由前两个场景覆盖）。

## 已知局限

### 已证伪的路子：用 landuse/place 面聚合来补覆盖率（别再试）

`experiment_landuse.py`（只读，可复跑）在南山 5×5 上抽样 500 栋 `match=none` 体块做过实验：
**66.2% 整块落在具名 `landuse`/`place` 面内**（residential 44.8%、commercial 6.6%、school 3.8%…），
按此推算能"覆盖" ≈4,803/7,255 栋。**但这条路被否决**，因为对照实验（抽样 500 栋**已具名**体块）
显示：**79.8% 也落在具名面内，其中 95.7% 面名 ≠ 楼名**——面名是"小区/园区"级
（香山美墅·果岭、科苑花园东区、新塘村、澳特科兴科学园…），不是这栋楼的名字。
把小区名写进 `name` 就是拿小区名冒充楼名，所以：**不放宽 `partial`、不加 `complex` 字段、
不写 `name`**。缺的主要是 OSM 的"面名"（78.6% 落在任意面内、其中 82.2% 的面有名字），
而这不是匹配算法能补的。

- **GloBFP 固有位移**：GloBFP 是 2020 影像估算轮廓，与 OSM 测绘轮廓的质心差常见 5–10m
  （会展中心 5.05m、深交所 9.74m），个别片区更大（卓越世纪中心 1 号楼一带约 50m，导致 4 栋塔里
  只有 2 号楼匹配到）。所以"OSM 直接来源的体块质心距 <2m、GloBFP 体块 <15m"是两档口径，
  不要用同一个阈值断言全部。
- **GloBFP 空洞**：深圳湾1号一带最近体块 **520–643m**（12 栋 OSM 塔楼一栋都对不上），
  春茧也是 0 栋相交——这类地方只能走 `extraBuildings`（用 OSM 轮廓 + OSM height），不是匹配问题。
- **OSM 测绘覆盖不均**：南山 5×5 里 OSM 3,207 栋 vs 场景 12,194 栋体块，`none` 占 59%——这些
  体块在 OSM 里根本没有对应要素，不是匹配失败。
- **OSM 名字非唯一**：「1栋 / A座 / 北塔」这类名字会让 `namedDistinct` 偏低。
- **`kind` 是启发式**：`amenity/tourism/shop/leisure/office` 优先、`building` 次之，未知落 `other`。
  这是给 T4 形体语法用的粗分类，不是建筑功能台账。
- 参照的 OSM 建筑轮廓是**抓取快照**，不是权威测绘；`fetch_osm_buildings.py` 只允许新增
  `source/*-buildings-osm.json`，不覆盖既有源文件。

## 写域

本目录（含 `data/`）与 `world/assets/city/ident/**` 是唯一写域。`build_city.py`、
`assets/city/*.json`、`src/**` 一律不动；`fetch_osm_buildings.py` 只往
`source/*-buildings-osm.json` **新增**两个文件（Lead 授权）。
