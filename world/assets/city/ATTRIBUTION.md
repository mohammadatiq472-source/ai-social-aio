# 署名（ATTRIBUTION）

本项目城市数据包含来自以下来源的内容。分发（公开仓、构建产物、数据文件）时必须保留本文件与对应署名。

## 1. 3D-GloBFP — CC BY 4.0

- 数据：建筑轮廓与估高（`world/tools/build-city/build_city.py` 注入）
- 许可：**CC BY 4.0** — <https://creativecommons.org/licenses/by/4.0/>
- 署名（数据文件 `attribution[]` 里的同一条）：
  > 建筑轮廓及估高：3D-GloBFP（Che et al., 2024, Earth Syst. Sci. Data 16:5357–5374,
  > doi:10.5194/essd-16-5357-2024）· CC BY 4.0 · 已修改：轮廓裁剪/简化、高度按镜头聚合
- 论文：Che et al. (2024), *Earth System Science Data* 16, 5357–5374，
  DOI <https://doi.org/10.5194/essd-16-5357-2024>
- 数据记录：Zenodo <https://zenodo.org/records/15487037>（v2，2025-05-22；v1 `11391077` 同许可）
- 核实（2026-12-01）：Zenodo `metadata.license.id = cc-by-4.0`；实际数据托管于 figshare
  （`license_name: "CC BY 4.0"`）；Crossref 记录 VoR license = CC BY 4.0。
- **允许**：商业使用、闭源产品内使用、再分发派生数据（裁剪/简化/聚合）。
- **义务**：署名 + 许可链接 + 标注"已修改"；不得暗示作者背书；不得对数据额外加限制（DRM 等）。

## 2. OpenStreetMap — ODbL 1.0

- 数据：路网、水体、公交站点、部分建筑轮廓、行政区边界（Nominatim `relation/5664195`）
- 许可：**ODbL 1.0** — <https://opendatacommons.org/licenses/odbl/1-0/>
- 署名：**© OpenStreetMap contributors** — <https://www.openstreetmap.org/copyright>
- **义务**：署名 + 派生数据库以 ODbL 提供 + 保留许可声明。**不约束代码许可。**

## 3. 项目自有内容

- 地标形体、街道设施、室内家具摆放、彩蛋等：项目自有（道具示意，非测绘复原）
- `assets/characters/**`：**只允许随世界分发的默认形象 `whalegirl.glb`**；其余角色在私有仓
  `aio-characters`，适用其 `LICENSE-ASSETS.md`
- `assets/vehicles/**`、`assets/city/kit/**`：项目自有（Blender 生成）

## 4. 残余风险（如实标注）

3D-GloBFP v2 增补瓦片的上游轮廓可能含 OSM 来源（逐瓦片未公开）。作者以 CC BY 4.0 覆盖整包
且未设上游限制，故按作者声明执行；若要零残余风险，可只保留 OSM 与自有轮廓。
详见 `LICENSE-DATA.md` §4。

---

若某次发布只含**代码**不含 `assets/city/**`，无需附带本文件；一旦包含数据，必须附带。