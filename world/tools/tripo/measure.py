"""量 Tripo GLB 的三角数与包围盒，对比 kit 预算。

不依赖 three.js：直接解 GLB 的 JSON chunk 读 accessor 数量。
"""
import json
import struct
from pathlib import Path

RAW = Path('tmp/tripo-raw')


def read_glb(path: Path) -> dict:
    data = path.read_bytes()
    magic, version, length = struct.unpack_from('<III', data, 0)
    assert magic == 0x46546C67, 'not a GLB'
    offset = 12
    gltf = None
    while offset < length:
        chunk_length, chunk_type = struct.unpack_from('<II', data, offset)
        offset += 8
        chunk = data[offset:offset + chunk_length]
        offset += chunk_length
        if chunk_type == 0x4E4F534A:  # JSON
            gltf = json.loads(chunk.decode('utf-8'))
            break
    return gltf or {}


def triangle_count(gltf: dict) -> int:
    total = 0
    accessors = gltf.get('accessors') or []
    for mesh in gltf.get('meshes') or []:
        for primitive in mesh.get('primitives') or []:
            mode = primitive.get('mode', 4)
            if mode != 4:  # 只看三角形
                continue
            if 'indices' in primitive:
                index = primitive['indices']
                total += (accessors[index].get('count') or 0) // 3
            else:
                position = (primitive.get('attributes') or {}).get('POSITION')
                if position is not None:
                    total += (accessors[position].get('count') or 0) // 3
    return total


def bbox(gltf: dict) -> tuple[list[float], list[float]] | None:
    accessors = gltf.get('accessors') or []
    low = [1e9, 1e9, 1e9]
    high = [-1e9, -1e9, -1e9]
    found = False
    for mesh in gltf.get('meshes') or []:
        for primitive in mesh.get('primitives') or []:
            position = (primitive.get('attributes') or {}).get('POSITION')
            if position is None:
                continue
            accessor = accessors[position]
            if 'min' in accessor and 'max' in accessor:
                found = True
                for axis in range(3):
                    low[axis] = min(low[axis], accessor['min'][axis])
                    high[axis] = max(high[axis], accessor['max'][axis])
    return (low, high) if found else None


print('%-22s %10s %8s %10s %s' % ('资产', '三角数', '材质', '贴图', '包围盒(m)'))
print('-' * 78)
for path in sorted(RAW.glob('*.glb')):
    gltf = read_glb(path)
    tris = triangle_count(gltf)
    materials = len(gltf.get('materials') or [])
    images = len(gltf.get('images') or [])
    box = bbox(gltf)
    size = ''
    if box:
        low, high = box
        size = '%.1f x %.1f x %.1f' % (high[0] - low[0], high[1] - low[1], high[2] - low[2])
    print('%-22s %10d %8d %10d %s' % (path.stem, tris, materials, images, size))

print()
print('对比 kit 预算：单个资产三角数通常 200–3000，文件 6–167 KB')
