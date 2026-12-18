# 城市数据许可与署名（ODbL + CC BY 4.0）

本目录下的城市数据（`*.json`、瓦片目录 `<scene>/tiles/*.json`、`metro/*.json`）由三部分派生而成，
**分别适用不同许可**。代码本身（`src/**`、`tools/**`）适用仓库根 `LICENSE`（专有许可），
**数据与代码的许可彼此独立**。

## 1. 数据来源与许可（2026-12-01 核实）

| 来源 | 用途 | 许可 | 核实依据 |
|---|---|---|---|
| **3D-GloBFP**（Che et al., 2024） | 建筑轮廓与高度 | **CC BY 4.0** | Zenodo 记录 15487037 `metadata.license.id = cc-by-4.0`；实际数据在 figshare（`license_name: CC BY 4.0`）；论文 ESSD 16:5357–5374, doi:10.5194/essd-16-5357-2024（Crossref：VoR license = CC BY 4.0） |
| **OpenStreetMap**（含 Nominatim 边界 `relation/5664195`） | 路网、水体、部分建筑轮廓、公交站点 | **ODbL 1.0** | OSM 版权页；`build_city.py` 边界注入处注明 |
| 项目自有 | 地标形体、街道设施、室内家具摆放 | 项目自有（道具示意，非测绘） | 见各场景 `note` |

**CC BY 4.0 允许商业使用与再分发**（含闭源产品），义务只有三条：
1. **署名**（作者/标题/来源）；
2. 提供**许可链接**；
3. 标注**是否修改**（我们做了裁剪、简化、高度聚合 → 必须写"已修改"）。

## 2. 义务（分发时）

1. **3D-GloBFP**：保留 `attribution[]` 里的完整署名串（含 DOI 与 CC BY 链接与"已修改"），不得删除；
   不得暗示原作者/数据方为我们的产品背书；不得对数据再加 DRM/额外法律限制。
2. **OpenStreetMap**：署名 **© OpenStreetMap contributors**；派生数据库以 **ODbL 1.0** 提供；
   保留本文件与 `ATTRIBUTION.md`。
3. **不暗示背书**：不得声称 OSM 基金会或 GloBFP 作者认可本项目。

## 3. 代码 vs 数据的边界

- 只想用**代码**的人：按本仓许可（专有）使用，不需要本目录数据。
- 只想用**数据**的人：按各自许可（CC BY 4.0 / ODbL 1.0）使用，不受代码许可约束。
- 两者一起分发时：各自声明，互不吞并——**代码专有不等于数据可以私有化**。

## 4. 残余风险（如实标注，2026-12-01）

3D-GloBFP v2 的增补瓦片，其上游轮廓可能来自 Microsoft GlobalMLBuildingFootprints、
OSM、VIDA-Google-Microsoft、EUBUCCO 等，**逐瓦片来源未公开**：
- Microsoft 那份已核实为宽松许可（CLDA Permissive 2.0，允许商用）；
- 若某块实际取自 **OSM**，则理论上那条轮廓受 ODbL（share-alike）约束。
- 作者以 **CC BY 4.0 覆盖整包**且未作任何上游限制声明，故按作者声明执行；
  但这是**未消除、也未被官方文字支持的残余风险**。若要彻底干净，可只保留 OSM 与自有轮廓。

## 5. 复现

数据由 `world/tools/build-city/build_city.py` 从 `source/*.geojson|*.json` 生成；
公交站点抓取记录见 `metro/bus-stops-futian.json` 的 `source`/`osmTimestamp`。

---

许可全文：<https://creativecommons.org/licenses/by/4.0/> · <https://opendatacommons.org/licenses/odbl/1-0/>
署名清单：[`ATTRIBUTION.md`](./ATTRIBUTION.md)