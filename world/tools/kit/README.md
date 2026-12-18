# world/tools/kit — Tripo 资产入库工具

本目录的工具把 **Tripo 生成的 GLB** 变成 kit 能用的模块。
与 `world/tools/blender/export_kit.py` 的分工：那个从 Blender 集合导出，
这里处理"外部拿回来、几何已经压过"的 GLB。

## compress-textures.py

把 GLB 里**内嵌的贴图**缩小重编码，原地换回 BIN chunk，其余字节逐字保留。

```powershell
# 只压贴图（保留 EXT_meshopt_compression）
python world/tools/kit/compress-textures.py in.glb out.glb --size 1024 --quality 85

# 解 meshopt 再压（裸 GLTFLoader 能直接读，见下面「已知阻塞」）
python world/tools/kit/compress-textures.py in.glb out.glb --size 512 --quality 85 --demeshopt

# 只看数字，不写文件
python world/tools/kit/compress-textures.py in.glb --size 512 --dry-run

# 把报告写成 JSON（批量脚本用）
python world/tools/kit/compress-textures.py in.glb out.glb --size 1024 --json report.json
```

参数：`--size`（长边像素，默认 1024，常用 1024/512）、`--quality`（JPEG 质量，默认 85）、
`--demeshopt`、`--no-requantize`、`--dry-run`、`--json`、`--quiet`。

### 为什么只压贴图

Tripo 的 GLB 里**贴图占 70–83%**，几何已经被 `EXT_meshopt_compression` 压过一遍。
实测（2048² JPEG → 目标尺寸，quality 85）：

| 资产 | 原 2048 | →1024 | →512 |
|---|---|---|---|
| 春笋地标 | 716,281 B | 291,703 B | 82,211 B |
| 广州骑楼 | 385,925 B | 172,468 B | 56,569 B |
| 轿车 | 418,253 B | 195,485 B | 68,677 B |

### 已知限制

1. **只处理内嵌贴图**（`images[].bufferView`）。外链 `images[].uri` 会跳过并计入报告。
2. **只缩 JPEG/PNG**。KTX2/BasisU 走 `KHR_texture_basisu`，本脚本不碰。
3. **只缩小不放大**。目标尺寸大于原图时保持原尺寸。
4. **重编码变大就跳过**该图（小图 + 高质量时会发生），报告里标 `skipped`。
5. **不合并/不重排 bufferView**。只替换图片区间 + 平移后续偏移，
   所以输出除贴图区间外与输入逐字节一致，可审计。
6. **`--demeshopt` 会先变大**：地标 841K → 1.11M（解压出原始几何），
   随后 `quantize` 收回一部分，但收不回 meshopt 的全部收益。
7. 依赖 Pillow；`--demeshopt` 依赖 `world/node_modules/@gltf-transform/cli`。

### 结构合法性怎么保证（改代码前先读）

GLB 的偏移是**三层联动**的，只改一处必然坏：

- `bufferView.byteOffset/byteLength`（图片所在的那个）；
- `EXT_meshopt_compression.byteOffset`（几何压缩块，**挂在 buffer 1 的 bufferView 上，
  却指向 buffer 0 的数据** —— 这两个判断必须分开做，否则几何错位、
  `gltf-transform inspect` 报 `Invalid typed array length`）；
- `buffers[0].byteLength` + BIN chunk 长度 + GLB 头长度。

另外替换区间的**长度变化必须是 4 的倍数**，否则后面所有 4 对齐的偏移会失配。
做法是在替换内容尾部补零（不是把起点对齐——那会挪动旧偏移）。

验证方式：`gltf-transform validate out.glb`（应只报 meshopt 扩展不受支持，无 error/warning）。

## 已知阻塞：kit 运行时没有 Meshopt 解码器

**这是本工具当前最重要的限制，入库前必须知道。**

`world/src/city/kit-gltf.ts` 的 `defaultLoad` 是裸 `GLTFLoader`，**没有**注册
`MeshoptDecoder`；而 Tripo 的 GLB 把 `EXT_meshopt_compression` 标成 `extensionsRequired`。
结果是加载直接抛错、模块被 `catch` 静默跳过（城市照常显示，只是没有这个模块）。

浏览器实测（`scripts/verify/verify-tripo-assets.mjs`）：

```
裸 GLTFLoader          → THREE.GLTFLoader: setMeshoptDecoder must be called before loading compressed files
setMeshoptDecoder 后   → 15,213 三角 / 1 材质   ✅
```

对照：`world/src/assets/loader.ts`（角色资产那条线）**注册了**解码器，所以那边没问题。

两条路，二选一：

| 方案 | 改动 | 地标单文件（1024²） | 40 个存储 |
|---|---|---|---|
| A. 给 kit 加解码器 | `world/src/city/kit-gltf.ts` 一行 | 437 KB | 16.68 MB |
| B. 入库时 `--demeshopt` | 本工具参数 | 584 KB | 22.27 MB |

方案 B 让地标**超出 500 KB 预算**（几何解压后地板就有 292 KB）。
方案 A 只需一行，但 `world/src/**` 属 Lead 写域。
**当前入库的是方案 A 的产物**（保留 meshopt，等 Lead 补那一行）。

## bake-scale.py（已移除）

曾用来验证"给 node 加 scale 会不会破坏量化几何"，结论已并入本文档：
`--demeshopt` 的产物 POSITION 是 **Int16 normalized**，`applyMatrix4` 放大 >2 倍会被
three 的 `setXYZ`（`Math.round(v*32767)`）截断；保留 meshopt 的产物 POSITION 是
**float32**，任意缩放安全。**定标优先改 node.scale，不要改顶点。**
