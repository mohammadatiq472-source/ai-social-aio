#!/usr/bin/env python3
"""把 GLB 里内嵌的贴图缩小重编码，原地换回 BIN chunk。

为什么需要这个脚本（2026-12-08 实测口径，不要凭感觉改参数）：
Tripo 导出的 GLB 里 **贴图占 70–83%**，几何已经被 `EXT_meshopt_compression`
压过一遍（再压空间很小），所以体积优化的唯一有效杠杆是贴图。
实测 2048² JPEG：地标 699K → 1024 得 285K / 512 得 80K。

做法是**外科手术式替换**，不重写几何：
    JSON chunk → images[i].bufferView → buffer 0 的一段字节 → 换成新 JPEG
然后**所有偏移跟着改**：BIN chunk 长度、GLB 头长度、buffer.byteLength、
bufferView.byteLength，以及 `EXT_meshopt_compression` 里指向同一个 buffer 的
byteOffset（Tripo 的 GLB 把贴图放在 buffer 0 的前段、meshopt 几何紧随其后，
不搬这些偏移的话模型加载出来就是错乱的几何）。

用法（仓库根目录）：
    python world/tools/kit/compress-textures.py in.glb out.glb --size 1024 --quality 85
    python world/tools/kit/compress-textures.py in.glb out.glb --size 512 --quality 85 --demeshopt
    python world/tools/kit/compress-textures.py in.glb --dry-run          # 只报数字，不写文件

`--demeshopt`：先用 `gltf-transform copy` 解掉 EXT_meshopt_compression，再 `quantize`
（`KHR_mesh_quantization` three.js 原生支持；meshopt 不注册解码器就加载不了）。
**kit 运行时（`world/src/city/kit-gltf.ts`）用的就是裸 GLTFLoader，没有注册
MeshoptDecoder**，所以入库到 kit 的资产必须带 `--demeshopt`，否则模块会被静默跳过。

已知限制（都实测过，不要假设它们不存在）：
1. **只处理内嵌贴图**（`images[].bufferView`）。外链 `images[].uri` 会被跳过并计入报告，
   因为外链贴图改不了"GLB 体积"这个目标。
2. **只缩 JPEG/PNG**。KTX2/BasisU（`KHR_texture_basisu`）走的是另一个扩展，
   本脚本不碰（那需要 basisu 编码器，收益另算）。
3. **只缩小不放大**：目标尺寸大于原图时保持原尺寸，避免把小贴图糊成大贴图。
4. **不合并/不重排 bufferView**：只替换图片区间并平移后续偏移，其它字节逐字保留。
   所以输出是**字节级可审计**的——除贴图区间与对齐补零外与输入一致。
5. 解 meshopt 会**变大**（实测地标 841K → 1.11M）：压缩过的几何解出来是原始
   float/量化数据。随后 quantize 能收回去一部分，但收不回 meshopt 的全部收益。
   这是"kit 运行时没有 meshopt 解码器"的代价，不是本脚本的 bug。
6. 需要 Pillow。`--demeshopt` 需要 `world/node_modules/@gltf-transform/cli`。
"""
from __future__ import annotations

import argparse
import io
import json
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

GLB_MAGIC = 0x46546C67
CHUNK_JSON = 0x4E4F534A
CHUNK_BIN = 0x004E4942
# glTF 2.0：bufferView 的 byteOffset 必须是 4 的倍数；meshopt 块同理。
ALIGN = 4


# --------------------------------------------------------------------------- 读


def read_glb(path: Path) -> tuple[dict, bytes | None, int]:
    """返回 (json, bin_bytes, version)。GLB 允许只有 JSON chunk（无 BIN）。"""
    data = path.read_bytes()
    if len(data) < 12:
        raise SystemExit(f'{path}: 不是 GLB（不足 12 字节）')
    magic, version, length = struct.unpack_from('<III', data, 0)
    if magic != GLB_MAGIC:
        raise SystemExit(f'{path}: magic 不是 glTF（0x{magic:08X}）')
    if version != 2:
        raise SystemExit(f'{path}: 只支持 glTF 2.0，读到 version={version}')
    if length != len(data):
        raise SystemExit(f'{path}: 头部声明 {length} 字节，实际 {len(data)} 字节（文件被截断？）')
    chunks: list[tuple[int, int, int]] = []
    offset = 12
    while offset + 8 <= len(data):
        chunk_len, chunk_type = struct.unpack_from('<II', data, offset)
        if offset + 8 + chunk_len > len(data):
            raise SystemExit(f'{path}: chunk 越界（type=0x{chunk_type:08X} len={chunk_len}）')
        chunks.append((chunk_type, offset + 8, chunk_len))
        offset += 8 + chunk_len
    json_chunk = next((item for item in chunks if item[0] == CHUNK_JSON), None)
    if json_chunk is None:
        raise SystemExit(f'{path}: 没有 JSON chunk')
    _, json_offset, json_len = json_chunk
    gltf = json.loads(data[json_offset:json_offset + json_len].decode('utf-8'))
    bin_chunk = next((item for item in chunks if item[0] == CHUNK_BIN), None)
    bin_bytes = data[bin_chunk[1]:bin_chunk[1] + bin_chunk[2]] if bin_chunk else None
    return gltf, bin_bytes, version


# ----------------------------------------------------------------------- 贴图


def encode_image(raw: bytes, size: int, quality: int, fmt: str) -> tuple[bytes, tuple[int, int], tuple[int, int]]:
    """把一张内嵌图缩到长边 size 并重编码。返回 (新字节, 原尺寸, 新尺寸)。"""
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        original = image.size
        longest = max(original)
        target = list(original)
        # 只缩小不放大：小图保持原样（放大只会让体积变大且更糊）。
        if size < longest:
            scale = size / longest
            target = [max(1, round(value * scale)) for value in original]
        resized = image if tuple(target) == original else image.resize(tuple(target), Image.LANCZOS)
        # JPEG 不支持 alpha：有透明通道就合成到白底（Tripo 的 albedo 本来也不带 alpha）。
        if fmt == 'JPEG' and resized.mode not in ('RGB', 'L'):
            background = Image.new('RGB', resized.size, (255, 255, 255))
            rgba = resized.convert('RGBA')
            background.paste(rgba, mask=rgba.split()[-1])
            resized = background
        elif fmt == 'JPEG':
            resized = resized.convert('RGB')
        buffer = io.BytesIO()
        if fmt == 'JPEG':
            # optimize=True 走最优 Huffman 表；progressive=False 保持基线（兼容性更稳）。
            resized.save(buffer, format='JPEG', quality=quality, optimize=True, progressive=False)
        else:
            resized.save(buffer, format='PNG', optimize=True)
        return buffer.getvalue(), original, tuple(resized.size)


def mime_to_format(mime: str) -> str:
    if mime in ('image/jpeg', 'image/jpg'):
        return 'JPEG'
    if mime == 'image/png':
        return 'PNG'
    raise SystemExit(f'不支持的贴图格式：{mime}（只处理 JPEG/PNG）')


# ------------------------------------------------------------- buffer 偏移映射


class OffsetMap:
    """旧 buffer 偏移 → 新 buffer 偏移。

    只有"区间被替换"才会让后续字节平移；替换区间两端与长度都是 4 的倍数，
    所以平移量恒为 4 的倍数，原本 4 对齐的偏移平移后仍然 4 对齐。
    """

    def __init__(self, regions: list[tuple[int, int, int, int]]):
        # regions: [(old_start, old_end, new_start, new_len)]，按 old_start 升序；
        # new_len 已含尾部对齐补零。
        self.regions = regions
        # (old_end, 该区间结束之后的累计平移量)
        self._after: list[tuple[int, int]] = []
        for old_start, old_end, new_start, new_len in regions:
            shift_after = (new_start + new_len) - old_end
            self._after.append((old_end, shift_after))

    def translate(self, old: int) -> int:
        for old_start, old_end, new_start, _new_len in self.regions:
            if old_start <= old < old_end:
                if old != old_start:
                    raise SystemExit(f'偏移 {old} 落在被替换区间 [{old_start},{old_end}) 内部——'
                                     f'说明有 bufferView 与图片区间重叠，本脚本不处理这种文件')
                return new_start
        shift = 0
        for old_end, cumulative in self._after:
            if old >= old_end:
                shift = cumulative
            else:
                break
        return old + shift


def rebuild_buffer(data: bytes, regions: list[tuple[int, int, bytes]]) -> tuple[bytes, OffsetMap]:
    """按 (start, end, new_bytes) 替换区间，返回 (新 buffer, 偏移映射)。

    `regions` 必须按 start 升序且互不重叠。区间之外（含原有的对齐补零）逐字保留。

    关键不变量：**每个区间的长度变化量必须是 4 的倍数**，否则后面所有 bufferView /
    meshopt 块的 byteOffset 平移后就不再 4 对齐，glTF 校验器会拒。做法是在替换内容
    尾部补零到"长度变化为 4 的倍数"，而不是把新区间起点对齐（起点对齐会挪动
    旧偏移，反而破坏 `new_start == old_start + shift` 这个简单关系）。
    """
    output = bytearray()
    placed: list[tuple[int, int, int, int]] = []
    cursor = 0
    for start, end, payload in regions:
        if start < cursor:
            raise SystemExit(f'内部错误：区间重叠（{start} < {cursor}）')
        if end <= start:
            raise SystemExit(f'内部错误：空区间 [{start},{end})')
        output += data[cursor:start]
        new_start = len(output)
        old_len = end - start
        tail = (old_len - len(payload)) % ALIGN
        output += payload
        output += b'\0' * tail
        placed.append((start, end, new_start, len(payload) + tail))
        cursor = end
    output += data[cursor:]
    return bytes(output), OffsetMap(placed)


def compress_textures(gltf: dict, bin_bytes: bytes | None, size: int, quality: int,
                      dry_run: bool) -> tuple[dict, bytes | None, list[dict]]:
    images = gltf.get('images') or []
    views = gltf.get('bufferViews') or []
    buffers = gltf.get('buffers') or []
    report: list[dict] = []
    if not images:
        return gltf, bin_bytes, report

    # 每个 buffer 的替换区间：buffer_index → [(start, end, new_bytes)]
    per_buffer: dict[int, list[tuple[int, int, bytes]]] = {}
    # bufferView index → 新贴图字节（替换后要改 byteOffset/byteLength）
    replaced_views: dict[int, bytes] = {}

    for index, image in enumerate(images):
        entry: dict = {'index': index, 'name': image.get('name', f'image{index}')}
        if 'bufferView' not in image:
            entry.update(skipped='外链 uri（不内嵌，改不了 GLB 体积）', uri=image.get('uri'))
            report.append(entry)
            continue
        view_index = image['bufferView']
        view = views[view_index]
        buffer_index = view.get('buffer', 0)
        if buffer_index != 0:
            entry.update(skipped=f'贴图在 buffer {buffer_index}，本脚本只处理 buffer 0')
            report.append(entry)
            continue
        if bin_bytes is None:
            raise SystemExit('GLB 没有 BIN chunk，但 images 又指向 bufferView（文件不一致）')
        start = view.get('byteOffset', 0)
        length = view['byteLength']
        raw = bin_bytes[start:start + length]
        mime = image.get('mimeType', 'image/jpeg')
        fmt = mime_to_format(mime)
        encoded, original_size, new_size = encode_image(raw, size, quality, fmt)
        entry.update({
            'mime': mime,
            'originalBytes': len(raw),
            'newBytes': len(encoded),
            'originalSize': list(original_size),
            'newSize': list(new_size),
            'savedPercent': round((1 - len(encoded) / len(raw)) * 100, 1) if raw else 0.0,
        })
        if len(encoded) >= len(raw):
            # 重编码反而变大（小图/高质量）时不动它，避免"优化"后更大。
            entry['skipped'] = f'重编码更大（{len(encoded)} ≥ {len(raw)}），保留原图'
            report.append(entry)
            continue
        report.append(entry)
        if dry_run:
            continue
        per_buffer.setdefault(buffer_index, []).append((start, start + length, encoded))
        replaced_views[view_index] = encoded

    if dry_run or not per_buffer:
        return gltf, bin_bytes, report

    new_bin = bin_bytes
    for buffer_index, regions in per_buffer.items():
        if buffer_index != 0:
            continue
        regions.sort(key=lambda item: item[0])
        new_bin, offsets = rebuild_buffer(bin_bytes, regions)
        # 1) 图片所在的 bufferView：byteOffset 走映射，byteLength 换成新长度。
        for view_index, payload in replaced_views.items():
            view = views[view_index]
            view['byteOffset'] = offsets.translate(view.get('byteOffset', 0))
            view['byteLength'] = len(payload)
        # 2) 其它 bufferView（几何/索引）与 meshopt 块：只平移 byteOffset。
        #    注意 meshopt 的 bufferView 本身可能属于 buffer 1（未压缩的 fallback），
        #    而它的 EXT_meshopt_compression 块指向 buffer 0 的压缩数据——
        #    两个判断必须**分开**做，否则会漏搬（实测踩过：几何数据错位、inspect 报
        #    `Invalid typed array length`）。
        for view_index, view in enumerate(views):
            if view_index not in replaced_views and view.get('buffer', 0) == 0 and 'byteOffset' in view:
                view['byteOffset'] = offsets.translate(view['byteOffset'])
            extension = (view.get('extensions') or {}).get('EXT_meshopt_compression')
            if extension and extension.get('buffer', 0) == 0 and 'byteOffset' in extension:
                extension['byteOffset'] = offsets.translate(extension['byteOffset'])
        # 3) buffer 自身的 byteLength。
        if buffers and 'byteLength' in buffers[0]:
            buffers[0]['byteLength'] = len(new_bin)
    return gltf, new_bin, report


# ---------------------------------------------------------------------- 写 GLB


def write_glb(path: Path, gltf: dict, bin_bytes: bytes | None) -> None:
    json_bytes = json.dumps(gltf, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    json_bytes += b' ' * ((-len(json_bytes)) % ALIGN)  # JSON chunk 用空格补齐（规范要求）
    chunks = [(CHUNK_JSON, json_bytes)]
    if bin_bytes is not None:
        padded = bin_bytes + b'\0' * ((-len(bin_bytes)) % ALIGN)
        chunks.append((CHUNK_BIN, padded))
    total = 12 + sum(8 + len(payload) for _, payload in chunks)
    out = bytearray()
    out += struct.pack('<III', GLB_MAGIC, 2, total)
    for chunk_type, payload in chunks:
        out += struct.pack('<II', len(payload), chunk_type)
        out += payload
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(bytes(out))


# ------------------------------------------------------------------ demeshopt


def find_gltf_transform() -> Path:
    root = Path(__file__).resolve().parents[3]
    for candidate in (
        root / 'world/node_modules/@gltf-transform/cli/bin/cli.js',
        root / 'node_modules/@gltf-transform/cli/bin/cli.js',
    ):
        if candidate.exists():
            return candidate
    raise SystemExit('找不到 gltf-transform CLI（需要 world/node_modules 里已装 @gltf-transform/cli）')


def run_gltf_transform(args: list[str]) -> None:
    cli = find_gltf_transform()
    # cli.js 是 ESM 入口，必须用 node 跑（用 python 跑会报 `import { program }` 语法错）。
    node = shutil.which('node') or 'node'
    result = subprocess.run([node, str(cli), *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f'gltf-transform {" ".join(args)} 失败：\n{result.stderr or result.stdout}')


def demeshopt(source: Path, target: Path, quantize: bool) -> None:
    """解掉 EXT_meshopt_compression（可选再 quantize），产出一个中间 GLB。"""
    run_gltf_transform(['copy', str(source), str(target)])
    if not quantize:
        return
    temp = target.with_name(target.stem + '.quantized.glb')
    run_gltf_transform(['quantize', str(target), str(temp)])
    temp.replace(target)


# ------------------------------------------------------------------------ main


def count_triangles(gltf: dict) -> int:
    accessors = gltf.get('accessors') or []
    total = 0
    for mesh in gltf.get('meshes') or []:
        for primitive in mesh.get('primitives') or []:
            if primitive.get('mode', 4) != 4 or 'indices' not in primitive:
                continue
            total += accessors[primitive['indices']]['count'] // 3
    return total


def main() -> int:
    parser = argparse.ArgumentParser(
        description='压缩 GLB 内嵌贴图（缩放 + 重编码），保持 GLB 结构合法',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument('input', type=Path, help='输入 GLB')
    parser.add_argument('output', type=Path, nargs='?', help='输出 GLB（--dry-run 时可省略）')
    parser.add_argument('--size', type=int, default=1024,
                        help='贴图长边目标像素（默认 1024；常用 1024/512）')
    parser.add_argument('--quality', type=int, default=85, help='JPEG 质量（默认 85）')
    parser.add_argument('--demeshopt', action='store_true',
                        help='先用 gltf-transform 解掉 EXT_meshopt_compression（kit 运行时必需）')
    parser.add_argument('--no-requantize', action='store_true',
                        help='与 --demeshopt 合用时不 quantize（几何会更大）')
    parser.add_argument('--dry-run', action='store_true', help='只打印报告，不写文件')
    parser.add_argument('--json', dest='json_out', type=Path, help='把报告额外写成 JSON')
    parser.add_argument('--quiet', action='store_true', help='不打印人读报告')
    args = parser.parse_args()

    if not args.input.exists():
        raise SystemExit(f'输入不存在：{args.input}')
    if not args.dry_run and args.output is None:
        raise SystemExit('缺少输出路径（或加 --dry-run）')

    workdir: Path | None = None
    source = args.input
    try:
        if args.demeshopt:
            # 中间产物放临时目录：不污染原始资产目录（原始 GLB 是花过积分的）。
            workdir = Path(tempfile.mkdtemp(prefix='tripo-demeshopt-'))
            source = workdir / (args.input.stem + '.demeshopt.glb')
            demeshopt(args.input, source, quantize=not args.no_requantize)

        gltf, bin_bytes, _ = read_glb(source)
        original_total = args.input.stat().st_size
        before_triangles = count_triangles(gltf)
        gltf, new_bin, images = compress_textures(gltf, bin_bytes, args.size, args.quality, args.dry_run)

        if args.dry_run:
            saved = sum(item.get('originalBytes', 0) - item.get('newBytes', 0)
                        for item in images if 'skipped' not in item)
            report: dict = {
                'input': str(args.input), 'dryRun': True,
                'size': args.size, 'quality': args.quality,
                'triangles': before_triangles, 'images': images,
                'estimatedSavedBytes': saved,
            }
        else:
            write_glb(args.output, gltf, new_bin)
            written = args.output.stat().st_size
            after_gltf, _, _ = read_glb(args.output)
            report = {
                'input': str(args.input), 'output': str(args.output),
                'size': args.size, 'quality': args.quality,
                'demeshopt': args.demeshopt,
                'triangles': before_triangles,
                'trianglesAfter': count_triangles(after_gltf),
                'originalBytes': original_total,
                'newBytes': written,
                'savedBytes': original_total - written,
                'savedPercent': round((1 - written / original_total) * 100, 1),
                'images': images,
            }
        if not args.quiet:
            if args.dry_run:
                print(f'{args.input.name}（dry-run，只算贴图）：三角 {before_triangles}，'
                      f'预计省 {report["estimatedSavedBytes"]} 字节')
            else:
                print(f'{args.input.name}: {report["originalBytes"]} → {report["newBytes"]} 字节'
                      f'（省 {report["savedPercent"]}%）三角 {before_triangles}')
            for item in images:
                if 'skipped' in item:
                    print(f'  [{item["index"]}] {item["name"]}: 跳过 — {item["skipped"]}')
                else:
                    print(f'  [{item["index"]}] {item["name"]}: '
                          f'{item["originalSize"][0]}² {item["originalBytes"]}B → '
                          f'{item["newSize"][0]}² {item["newBytes"]}B（省 {item["savedPercent"]}%）')
        if args.json_out:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
        return 0
    finally:
        if workdir is not None:
            import shutil
            shutil.rmtree(workdir, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
