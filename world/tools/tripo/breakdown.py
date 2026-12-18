"""拆解 Tripo GLB 的体积构成：几何 vs 贴图 vs 其它。

为什么要拆：用户指出"压缩不是压面数，是压存储和加载速度"。
那就必须知道 841 KB 里到底什么占大头——几何还是贴图。
两者优化手段完全不同：
- 几何 → Draco / meshopt / 顶点量化
- 贴图 → KTX2(Basis) / JPEG / 降分辨率
"""
import json
import struct
from pathlib import Path

RAW = Path('tmp/tripo-raw')


def read_glb(path: Path):
    data = path.read_bytes()
    magic, version, length = struct.unpack_from('<III', data, 0)
    offset = 12
    gltf = None
    bin_length = 0
    while offset < length:
        chunk_length, chunk_type = struct.unpack_from('<II', data, offset)
        offset += 8
        chunk = data[offset:offset + chunk_length]
        offset += chunk_length
        if chunk_type == 0x4E4F534A:
            gltf = json.loads(chunk.decode('utf-8'))
        elif chunk_type == 0x004E4942:
            bin_length = chunk_length
    return gltf or {}, bin_length


def buffer_view_bytes(gltf: dict, index: int) -> int:
    views = gltf.get('bufferViews') or []
    if index >= len(views):
        return 0
    return views[index].get('byteLength') or 0


for path in sorted(RAW.glob('*.glb')):
    gltf, bin_length = read_glb(path)
    total = path.stat().st_size

    # 几何：所有被 accessor 引用的 bufferView
    geometry = 0
    accessors = gltf.get('accessors') or []
    used_views = set()
    for mesh in gltf.get('meshes') or []:
        for primitive in mesh.get('primitives') or []:
            for attribute in (primitive.get('attributes') or {}).values():
                if attribute < len(accessors):
                    view = accessors[attribute].get('bufferView')
                    if view is not None:
                        used_views.add(view)
            if 'indices' in primitive:
                view = accessors[primitive['indices']].get('bufferView')
                if view is not None:
                    used_views.add(view)
    for view in used_views:
        geometry += buffer_view_bytes(gltf, view)

    # 贴图：images 引用的 bufferView
    images = gltf.get('images') or []
    texture_bytes = 0
    for image in images:
        if 'bufferView' in image:
            texture_bytes += buffer_view_bytes(gltf, image['bufferView'])
        elif image.get('uri'):
            texture_bytes += -1  # 外链，标 -1

    print('=' * 72)
    print(path.name, '总 %.1f KB' % (total / 1024))
    print('  BIN chunk      : %8.1f KB' % (bin_length / 1024))
    print('  几何 (accessor): %8.1f KB  (%.0f%%)' % (geometry / 1024, geometry / total * 100))
    print('  贴图 (image)   : %8.1f KB  (%.0f%%)' % (texture_bytes / 1024, texture_bytes / total * 100))
    print('  JSON chunk     : %8.1f KB' % ((total - bin_length - 20) / 1024))

    extensions = gltf.get('extensionsUsed') or []
    print('  extensionsUsed :', extensions or '(无压缩扩展)')

    for image in images:
        mime = image.get('mimeType') or '?'
        size = buffer_view_bytes(gltf, image['bufferView']) if 'bufferView' in image else 0
        print('    贴图 %s  %.1f KB' % (mime, size / 1024))

    # 贴图分辨率：从 material 的 texture 索引追不到尺寸，只能看 sampler 之外的 images
    # GLB 里没有尺寸字段，需要解码 PNG 头
    for image in images:
        if 'bufferView' not in image:
            continue
        view = gltf['bufferViews'][image['bufferView']]
        offset = view.get('byteOffset', 0)
        data = path.read_bytes()
        # 定位 BIN chunk
        bin_start = data.find(b'BIN\x00')
        if bin_start < 0:
            continue
        payload = data[bin_start + 4 + offset: bin_start + 4 + offset + 32]
        if payload[:8] == b'\x89PNG\r\n\x1a\n':
            width, height = struct.unpack('>II', payload[16:24])
            print('    分辨率 %d x %d' % (width, height))
