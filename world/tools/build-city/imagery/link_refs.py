"""把参考图索引（reference/index.json）挂到建筑识别产物上，让"每栋地标有图片参考"落到数据里。

为什么单独一个脚本而不是并进 identify.py：识别是"地理 → 名字"的纯 OSM 推理，
参考图是另一条管线（本地库/Commons），两者生命周期不同；挂接关系能用索引重算，
不该让 identify.py 依赖 reference/ 是否存在（该目录 gitignore，换机器就没有）。

匹配规则：按 `reference/index.json` 的 `name` 与 ident 里建筑的 `name` 做
「归一化相等 → 去通名主干前缀」二级匹配，命中后写入：

    "reference": {
      "dir": "assets/city/reference/futian/中洲控股金融中心",
      "bestImage": "assets/city/reference/futian/中洲控股金融中心/01.webp",
      "imageCount": 1,
      "licenseMix": {"自由许可": 1}
    }

输出保持确定性（键排序 + 末尾换行），同一输入两次运行字节相同。

用法（仓库根目录）：
    python world/tools/build-city/imagery/link_refs.py            # 写回 ident
    python world/tools/build-city/imagery/link_refs.py --dry      # 只报能挂多少
"""

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent          # world/tools/build-city/imagery
WORLD = HERE.parents[2]                          # world
IDENT_DIR = WORLD / 'assets' / 'city' / 'ident'
INDEX = WORLD / 'assets' / 'city' / 'reference' / 'index.json'


def norm(text):
    return re.sub(r'[\s·・\-—_()（）\[\]【】「」]', '', text or '')


def core(text):
    value = norm(text)
    for suffix in ('金融中心', '中心', '大厦', '大楼', '广场', '花园', '公寓', '城'):
        if value.endswith(suffix) and len(value) - len(suffix) >= 2:
            return value[: -len(suffix)]
    return value


def build_lookup(entries):
    table = {}
    for entry in entries:
        for key in {norm(entry.get('name')), core(entry.get('name'))}:
            if key:
                table.setdefault(key, entry)
    return table


def longest_common(a, b):
    """最长公共子串长度（中文名很短，O(n*m) 足够）。"""
    if not a or not b:
        return 0
    best = 0
    previous = [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        current = [0] * (len(b) + 1)
        for j in range(1, len(b) + 1):
            if a[i - 1] == b[j - 1]:
                current[j] = previous[j - 1] + 1
                if current[j] > best:
                    best = current[j]
        previous = current
    return best


def find(lookup, name):
    """三级匹配：归一化相等 → 去通名主干相等 → 最长公共子串（≥4 字且覆盖较短名的 50%）。

    为什么需要第三级：同一栋楼在三条管线里名字不同 —— OSM「中国华润大厦」、
    参考图库「中国华润大厦-春笋」、ident 人工锚点「春笋（中国华润大厦）」。
    只做前缀/相等匹配会让南山 9 栋里 6 栋挂不上参考图。
    """
    for key in (norm(name), core(name)):
        if key and key in lookup:
            return lookup[key]
    target = norm(name)
    if not target:
        return None
    best = None
    for key, entry in lookup.items():
        common = longest_common(target, key)
        if common < 4 or common < 0.5 * min(len(target), len(key)):
            continue
        score = (common, -abs(len(key) - len(target)))
        if best is None or score > best[0]:
            best = (score, entry)
    return best[1] if best else None


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry', action='store_true')
    args = parser.parse_args(argv)

    if not INDEX.exists():
        print(f'缺少 {INDEX}：先跑 import_local.py + build_index.py', file=sys.stderr)
        return 1
    index = json.loads(INDEX.read_text(encoding='utf-8'))
    lookup = build_lookup(index.get('buildings') or [])

    total_linked = 0
    links = {}
    for scene in ('futian', 'nanshan', 'nanshan-wide'):
        path = IDENT_DIR / f'{scene}.json'
        if not path.exists():
            continue
        payload = json.loads(path.read_text(encoding='utf-8'))
        scene_links = {}
        for building_id, record in payload['buildings'].items():
            entry = find(lookup, record.get('name'))
            if not entry:
                continue
            scene_links[building_id] = {
                'name': record.get('name'),
                'referenceName': entry.get('name'),
                'dir': entry['dir'],
                'bestImage': entry.get('bestImage'),
                'imageCount': entry.get('imageCount'),
                'licenseMix': entry.get('licenseMix') or {},
            }
        links[scene] = dict(sorted(scene_links.items()))
        print(f'{scene}: 挂上参考图 {len(scene_links)} 栋（按 body 计，碎片继承会重复计数）')
        total_linked += len(scene_links)

    out = IDENT_DIR / 'reference-links.json'
    document = {
        'version': 1,
        'generatedBy': 'world/tools/build-city/imagery/link_refs.py',
        'note': '建筑 → 参考图目录的挂接表。单独成文件而不写进 ident/*.json：reference/ 已 gitignore，'
                '写进 ident 会让"识别产物"依赖本地语料，换机器后字节合同与 verify 全部漂移。',
        'links': links,
    }
    if not args.dry:
        out.write_text(json.dumps(document, ensure_ascii=False, indent=2) + chr(10), encoding='utf-8')
    print(json.dumps({'ok': True, 'dry': args.dry, 'linkedBuildings': total_linked,
                      'output': str(out.relative_to(WORLD.parent))}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
