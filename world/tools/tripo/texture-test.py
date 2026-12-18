"""实测贴图压缩能省多少：2048 JPEG → 1024 / 512，比较体积。

目的：给"该压什么"一个数字答案，不靠猜。
只测贴图重编码，不碰几何——因为 Tripo 的几何已经用 meshopt 压过了。
"""
import io
import json
import struct
from pathlib import Path

from PIL import Image

RAW = Path('tmp/tripo-raw')


def read_glb(path: Path):
    data = path.read_bytes()
    _, _, length = struct.unpack_from('<III', data, 0)
    offset = 12
    gltf = None
    bin_chunk = b''
    while offset < length:
        chunk_length, chunk_type = struct.unpack_from('<II', data, offset)
        offset += 8
        chunk = data[offset:offset + chunk_length]
        offset += chunk_length
        if chunk_type == 0x4E4F534A:
            gltf = json.loads(chunk.decode('utf-8'))
        elif chunk_type == 0x004E4942:
            bin_chunk = chunk
    return gltf, bin_chunk


print('%-22s %10s %10s %10s %10s' % ('资产', '原 2048', '1024', '512', '省下'))
print('-' * 70)

for path in sorted(RAW.glob('*.glb')):
    gltf, bin_chunk = read_glb(path)
    image = (gltf.get('images') or [{}])[0]
    if 'bufferView' not in image:
        continue
    view = gltf['bufferViews'][image['bufferView']]
    start = view.get('byteOffset', 0)
    payload = bin_chunk[start:start + view['byteLength']]
    original = len(payload)

    picture = Image.open(io.BytesIO(payload)).convert('RGB')
    sizes = {}
    for target in (1024, 512):
        resized = picture.resize((target, target), Image.LANCZOS)
        buffer = io.BytesIO()
        resized.save(buffer, format='JPEG', quality=85, optimize=True)
        sizes[target] = buffer.tell()

    print('%-22s %9.0fK %9.0fK %9.0fK %8.0f%%' % (
        path.stem, original / 1024, sizes[1024] / 1024, sizes[512] / 1024,
        (1 - sizes[512] / original) * 100))

print()
print('注：只算贴图字节，几何不变（几何已由 meshopt 压过）')
