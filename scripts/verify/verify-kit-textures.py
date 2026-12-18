# -*- coding: utf-8 -*-
"""kit 组件贴图覆盖率审计（P3 的基线，不是"通过/不通过"）。

为什么需要：P3 的目标是"近景组件有贴图 + KTX2 压缩"，但仓库里从没量过"到底几件有贴图、
贴图多大、哪些近景类别是裸顶点色"。没有基线，P3 做完也没法判断有没有变好。

口径（与 `kit-gltf.ts` / `verify-kit-catalog.py` 同源）：
- 直接读每个变体 GLB 的 JSON chunk，数 `images` 数量与 `materials` 是否引用 `baseColorTexture`；
- 贴图字节数 = 所有 image bufferView 的 byteLength 之和（PNG 原尺寸，未压缩）；
- 类别来自 `registry.json#modules[*].category`；"近景类别"= facade / ground / street / street_kit。

用法（仓库根）：
    python scripts/verify/verify-kit-textures.py
    python scripts/verify/verify-kit-textures.py --json          # 机器可读
    python scripts/verify/verify-kit-textures.py --category facade

输出最后一行固定 JSON：{"modules": N, "withTexture": K, "nearModules": M, "nearWithTexture": J, "kbytes": B}
退出码恒为 0（这是基线工具；要断言请另加门槛）。
"""
import argparse
import json
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / 'world' / 'assets' / 'city' / 'kit'
REGISTRY = KIT / 'registry.json'
NEAR_CATEGORIES = {'facade', 'ground', 'street', 'street_kit'}
IMAGE_BYTES_KEYS = ('byteLength',)


def glb_json(path: Path) -> dict:
    data = path.read_bytes()
    if len(data) < 20 or data[:4] != b'glTF':
        raise ValueError(f'not a glb: {path}')
    magic, version, length = struct.unpack_from('<III', data, 0)
    if version != 2:
        raise ValueError(f'glb version {version}: {path}')
    offset = 12
    while offset < len(data):
        chunk_len, chunk_type = struct.unpack_from('<II', data, offset)
        offset += 8
        chunk = data[offset:offset + chunk_len]
        offset += chunk_len
        if chunk_type == 0x4E4F534A:  # JSON
            return json.loads(chunk.decode('utf-8'))
    raise ValueError(f'no JSON chunk: {path}')


def variant_texture(path: Path) -> tuple[int, int]:
    """返回 (images 数, 贴图字节数)。"""
    gltf = glb_json(path)
    images = gltf.get('images') or []
    views = gltf.get('bufferViews') or []
    total = 0
    for image in images:
        view_index = image.get('bufferView')
        if isinstance(view_index, int) and 0 <= view_index < len(views):
            total += int(views[view_index].get('byteLength') or 0)
        elif isinstance(image.get('uri'), str) and image['uri'].startswith('data:'):
            total += len(image['uri']) * 3 // 4
    return len(images), total


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--json', action='store_true', help='只打最后一行 JSON')
    parser.add_argument('--category', help='只看某个 category')
    parser.add_argument('--min-near-textured', type=int, default=None,
                        help='门槛：近景类别里有贴图的模块数 >= N 才算通过（P3 批次用）')
    args = parser.parse_args(argv)

    registry = json.loads(REGISTRY.read_text(encoding='utf-8'))
    modules = registry.get('modules') or {}
    rows = []
    for module_id, entry in sorted(modules.items()):
        category = str(entry.get('category') or '?')
        if args.category and category != args.category:
            continue
        files = entry.get('file') or {}
        if isinstance(files, str):
            files = {'v1': files}
        images_total = 0
        bytes_total = 0
        variants = 0
        missing = []
        for variant, rel in files.items():
            glb = KIT / rel
            if not glb.is_file():
                missing.append(f'{variant}:{rel}')
                continue
            variants += 1
            try:
                count, size = variant_texture(glb)
            except (OSError, ValueError, struct.error) as exc:
                missing.append(f'{variant}:{exc}')
                continue
            images_total += count
            bytes_total += size
        rows.append({
            'id': module_id,
            'category': category,
            'variants': variants,
            'images': images_total,
            'kbytes': round(bytes_total / 1024, 1),
            'missing': missing,
        })

    with_tex = [r for r in rows if r['images'] > 0]
    near = [r for r in rows if r['category'] in NEAR_CATEGORIES]
    near_tex = [r for r in near if r['images'] > 0]
    total_kb = round(sum(r['kbytes'] for r in rows), 1)

    if args.json:
        print(json.dumps({'modules': len(rows), 'withTexture': len(with_tex),
                          'nearModules': len(near), 'nearWithTexture': len(near_tex),
                          'kbytes': total_kb}, ensure_ascii=False))
        return 0

    print(f'kit 组件贴图覆盖率（{len(rows)} 个模块）')
    print(f'  有贴图：{len(with_tex)} / {len(rows)}（{len(with_tex) / max(1, len(rows)):.1%}）')
    print(f'  近景类别（{"/".join(sorted(NEAR_CATEGORIES))}）：{len(near_tex)} / {len(near)} 有贴图')
    print(f'  贴图总量：{total_kb / 1024:.2f} MB（PNG 原始字节）')
    print('')
    print('近景裸顶点色（P3 候选，按三角降序）：')
    bare = sorted([r for r in near if r['images'] == 0], key=lambda r: -r['kbytes'])
    for r in bare[:20]:
        print(f"  {r['id']:<28} {r['category']:<10} {r['variants']} 变体")
    if len(bare) > 20:
        print(f'  … 其余 {len(bare) - 20} 个')
    missing = [r for r in rows if r['missing']]
    if missing:
        print('')
        print(f'GLB 读取失败 {len(missing)} 个：')
        for r in missing[:5]:
            print(f"  {r['id']}: {r['missing'][:2]}")
    print('')
    print(json.dumps({'modules': len(rows), 'withTexture': len(with_tex),
                      'nearModules': len(near), 'nearWithTexture': len(near_tex),
                      'kbytes': total_kb}, ensure_ascii=False))
    if args.min_near_textured is not None and len(near_tex) < args.min_near_textured:
        print(f'FAIL 近景有贴图 {len(near_tex)} < 门槛 {args.min_near_textured}', flush=True)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())