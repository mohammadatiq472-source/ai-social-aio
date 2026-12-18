"""读 GLB 内嵌 JPEG 的真实分辨率（决定贴图该怎么压）。"""
import json
import struct
from pathlib import Path

RAW = Path('tmp/tripo-raw')


def jpeg_size(data: bytes) -> tuple[int, int] | None:
    """从 JPEG 的 SOF 段读宽高。"""
    index = 2
    while index < len(data) - 9:
        if data[index] != 0xFF:
            index += 1
            continue
        marker = data[index + 1]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                      0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            height, width = struct.unpack('>HH', data[index + 5:index + 9])
            return width, height
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            index += 2
            continue
        length = struct.unpack('>H', data[index + 2:index + 4])[0]
        index += 2 + length
    return None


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
    return gltf or {}, bin_chunk


print('%-22s %-12s %10s %10s' % ('资产', '贴图格式', '分辨率', '字节'))
print('-' * 60)
for path in sorted(RAW.glob('*.glb')):
    gltf, bin_chunk = read_glb(path)
    for image in gltf.get('images') or []:
        view = gltf['bufferViews'][image['bufferView']]
        start = view.get('byteOffset', 0)
        end = start + view['byteLength']
        payload = bin_chunk[start:end]
        mime = image.get('mimeType', '?')
        size = jpeg_size(payload) if 'jpeg' in mime else None
        print('%-22s %-12s %10s %10.1f KB' % (
            path.stem, mime.replace('image/', ''),
            ('%dx%d' % size) if size else '?', len(payload) / 1024))

print()
print('参考：KTX2(Basis) 同画质约为 JPEG 的 25–40%，且 GPU 可直接解压（省内存）')
