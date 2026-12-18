"""下载中山纪念图书馆的外观照片（用户决定先做这一栋）。

为什么是这一栋（用户 2026-12-08）：
  「哪一套有内部空间做哪一套先。如果中山纪念图书馆它里面有那个东西、有内部结构，
   那做也是可以的，因为它最好看。」
  实测：它内部有 5 张 CC0 实拍（主阅读区/大台阶/儿童区/电梯厅），外观有航拍+多角度。
  所以它**内外都齐**，是唯一能整套做出来的。

为什么不用生成的图：
  「单纯的生成图片，出来的结果可能是不像的，你可能弄成西式的图书馆了。」
  必须真实实拍。

坑：
  - commons api.php 会 429，要带可识别 UA + 慢速 + 重试
  - 直链在 upload.wikimedia.org，按 md5 分桶：md5(f)[0] / md5(f)[:2]
  - 中文文件名要 URL 编码

用法：
    python world/tools/refs/fetch-zhongshan-memorial.py --dry
    python world/tools/refs/fetch-zhongshan-memorial.py
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

OUT = Path('world/assets/city/reference/guangdong-libraries/zhongshan-memorial')
UA = ('DSH-WorldAssetRefBot/1.0 (https://github.com/mohammadatiq472-source/ai-social-aio-dev; '
      'asset reference collection) Python-urllib/3.13')

# 外观：航拍 + 2019 开馆时多角度 + 2024 街景
EXTERIOR = [
    ('Sun Yat-sen Memorial Library (Zhongshan City) Aerial View 202609.jpg',
     'aerial-202609.jpg', '航拍全景（2026-09）', '看体量与屋顶形态'),
    ('Sun Yat-sen Memorial Library-1.jpg', 'exterior-1.jpg', '外观 1（2019 开馆）', '正面'),
    ('Sun Yat-sen Memorial Library-3.jpg', 'exterior-3.jpg', '外观 3（2019 开馆）', '侧面'),
    ('Sun Yat-sen Memorial Library-6.jpg', 'exterior-6.jpg', '外观 6（2019 开馆）', ''),
    ('Sun Yat-sen Memorial Library-8.jpg', 'exterior-8.jpg', '外观 8（2019 开馆）', ''),
    ('Sun Yat-sen Memorial Library 2.jpg', 'exterior-2023-2.jpg', '外观（2023）', ''),
    ('中山纪念图书馆.jpg', 'exterior-zh.jpg', '外观（2023，中文名）', ''),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     'Sun Yat-Sen Memorial Library August 2024 R12S.jpg',
     'exterior-2024.jpg', '外观（2024-08）', ''),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library August 2024 R12S 04.jpg',
     'exterior-2024-04.jpg', '外观（2024-08）角度 4', ''),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library August 2024 R12S 05.jpg',
     'exterior-2024-05.jpg', '外观（2024-08）角度 5', ''),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library 出入口 entrance 東門 east door August 2024 R12S 01.jpg',
     'entrance-east.jpg', '东门入口', '门头细节'),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library window August 2024 R12S 09.jpg',
     'window-detail.jpg', '窗细节', '立面材料'),
]

# 内部补充：这次多拿「书架细节」和「平面图」，前者做贴图，后者做布局依据
INTERIOR_EXTRA = [
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library 兒童圖書館 Children\'s section books August 2024 R12S 01.jpg',
     'interior-books-detail.jpg', '书架细节（书脊特写）', '做 book_row 贴图依据'),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library floorplan sign August 2024 R12S 01.jpg',
     'interior-floorplan.jpg', '楼层平面图', '做内部布局依据'),
    ('GD 廣東 Guangdong 中山 Zhongshan 東區 Dong District 康樂大街 Kangle Street '
     '中山紀念圖書館 Sun Yat-sen Memorial Library north entrance door August 2024 R12S 02.jpg',
     'interior-north-door.jpg', '北入口门', '门头'),
]

WIDTHS = (1600, 1280, 800)


def thumb_url(filename: str, width: int) -> str:
    safe = filename.replace(' ', '_')
    d = hashlib.md5(safe.encode('utf-8')).hexdigest()
    q = urllib.parse.quote(safe)
    return (f'https://upload.wikimedia.org/wikipedia/commons/thumb/'
            f'{d[0]}/{d[:2]}/{q}/{width}px-{q}')


def original_url(filename: str) -> str:
    safe = filename.replace(' ', '_')
    d = hashlib.md5(safe.encode('utf-8')).hexdigest()
    return f'https://upload.wikimedia.org/wikipedia/commons/{d[0]}/{d[:2]}/{urllib.parse.quote(safe)}'


def fetch(url: str) -> bytes | None:
    req = urllib.request.Request(url)
    req.add_header('User-Agent', UA)
    req.add_header('Referer', 'https://commons.wikimedia.org/')
    req.add_header('Accept', 'image/avif,image/webp,image/png,image/jpeg,*/*')
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            data = r.read()
            return data if len(data) > 8192 else None
    except Exception:  # noqa: BLE001
        return None


def grab(items: list[tuple], subdir: str, manifest: list) -> None:
    out = OUT / subdir if subdir else OUT
    out.mkdir(parents=True, exist_ok=True)
    for remote, local, desc, note in items:
        print(f'\n=== {local} ===')
        print(f'  {desc}')
        data = None
        used = None
        for w in WIDTHS:
            data = fetch(thumb_url(remote, w))
            if data:
                used = f'{w}px'
                break
            time.sleep(0.8)
        if not data:
            data = fetch(original_url(remote))
            used = '原图'
        if not data:
            print('  ❌ 失败')
            manifest.append({'file': local, 'desc': desc, 'status': 'failed'})
            continue
        (out / local).write_bytes(data)
        print(f'  ✅ {len(data) / 1024:.0f} KB ({used})')
        manifest.append({'file': local, 'remote': remote, 'desc': desc,
                         'note': note, 'size': used, 'bytes': len(data),
                         'status': 'ok', 'subdir': subdir})
        time.sleep(1.2)


def main() -> None:
    ap = argparse.ArgumentParser(description='下载中山纪念图书馆参考图')
    ap.add_argument('--dry', action='store_true')
    args = ap.parse_args()

    if args.dry:
        print(f'外观 {len(EXTERIOR)} 张 + 内部补充 {len(INTERIOR_EXTRA)} 张')
        for r, l, d, n in EXTERIOR:
            print(f'  [外观] {l:<24} {d}  {n}')
        for r, l, d, n in INTERIOR_EXTRA:
            print(f'  [内部] {l:<24} {d}  {n}')
        return

    OUT.mkdir(parents=True, exist_ok=True)
    manifest: list[dict] = []
    grab(EXTERIOR, '', manifest)
    grab(INTERIOR_EXTRA, 'interior', manifest)

    ok = sum(1 for m in manifest if m.get('status') == 'ok')
    (OUT / 'manifest.json').write_text(
        json.dumps({'building': '中山纪念图书馆（中山市东区兴中道8号）',
                    'source': 'Wikimedia Commons',
                    'license_note': '逐张见 Commons 原始文件页；2024 系列多为 CC0',
                    'items': manifest}, ensure_ascii=False, indent=2),
        encoding='utf-8')
    print(f'\n完成 {ok}/{len(manifest)} 张 -> {OUT}/')


if __name__ == '__main__':
    main()
