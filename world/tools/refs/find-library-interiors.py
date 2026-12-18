"""找广东图书馆的**内部**实拍图（Wikimedia Commons）。

为什么要内部图（用户 2026-12-08）：
  「只有外表没有内部，我们只能自己去猜，会有点小难受。」
  3D 生成模型（H3.5）如果只给外壳照片，内部结构全靠编；
  有内部实拍图，才能让模型/我们照着建书架、检索大厅、中庭、防盗门。

坑（实测）：
  - `api.php` 会 429「we suspect this request is automated」。要带**明确 UA**
    且遵守 robot policy（加 `Accept` 和慢速请求）。
  - `Category:xxx?action=raw` 只返回分类声明，**不列文件**（文件在子分类里）。
  - `upload.wikimedia.org` 的直链可以下（带 UA + Referer）。

用法：
    python world/tools/refs/find-library-interiors.py            # 搜索并列出候选
    python world/tools/refs/find-library-interiors.py --download # 下载找到的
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

OUT = Path('world/assets/city/reference/guangdong-libraries/interior')

# 按 Wikimedia robot policy 要求：UA 必须能识别调用方
UA = ('DSH-WorldAssetRefBot/1.0 (https://github.com/mohammadatiq472-source/ai-social-aio-dev; '
      'asset reference collection) Python-urllib/3.13')

API = 'https://commons.wikimedia.org/w/api.php'

QUERIES = [
    'Sun Yat-sen Library Guangdong interior',
    'Guangdong library reading room',
    'Guangzhou library interior',
    'Sun Yat-sen University library Shenzhen interior',
    'library reading room Guangzhou',
    '广东省立中山图书馆',
]


def api(params: dict, retries: int = 3) -> dict | None:
    q = urllib.parse.urlencode({**params, 'format': 'json'})
    url = f'{API}?{q}'
    for attempt in range(retries):
        req = urllib.request.Request(url)
        req.add_header('User-Agent', UA)
        req.add_header('Accept', 'application/json')
        try:
            with urllib.request.urlopen(req, timeout=45) as r:
                return json.loads(r.read().decode('utf-8', 'replace'))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                wait = 5 * (attempt + 1)
                print(f'    429 限流，等 {wait}s 重试…')
                time.sleep(wait)
                continue
            print(f'    HTTP {e.code}')
            return None
        except Exception as exc:  # noqa: BLE001
            print(f'    失败: {exc}')
            return None
    return None


def search_files(term: str, limit: int = 20) -> list[dict]:
    """用 list=search 在 File 命名空间里搜。"""
    data = api({
        'action': 'query', 'list': 'search', 'srsearch': term,
        'srnamespace': '6',  # File:
        'srlimit': str(limit),
    })
    if not data:
        return []
    return [{'title': r['title']} for r in data.get('query', {}).get('search', [])]


def file_info(titles: list[str]) -> dict[str, dict]:
    """拿 imageinfo：真实 URL、尺寸、授权、作者。"""
    if not titles:
        return {}
    data = api({
        'action': 'query', 'titles': '|'.join(titles),
        'prop': 'imageinfo',
        'iiprop': 'url|size|extmetadata',
    })
    if not data:
        return {}
    out = {}
    for page in (data.get('query', {}).get('pages') or {}).values():
        info = (page.get('imageinfo') or [{}])[0]
        meta = info.get('extmetadata') or {}
        out[page.get('title', '')] = {
            'url': info.get('url'),
            'width': info.get('width'),
            'height': info.get('height'),
            'size': info.get('size'),
            'license': (meta.get('LicenseShortName') or {}).get('value'),
            'author': (meta.get('Artist') or {}).get('value', '')[:120],
            'desc': (meta.get('ImageDescription') or {}).get('value', '')[:160],
        }
    return out


def download(url: str) -> bytes | None:
    req = urllib.request.Request(url)
    req.add_header('User-Agent', UA)
    req.add_header('Referer', 'https://commons.wikimedia.org/')
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            data = r.read()
            return data if len(data) > 8192 else None
    except Exception:  # noqa: BLE001
        return None


def main() -> None:
    ap = argparse.ArgumentParser(description='找图书馆内部实拍图')
    ap.add_argument('--download', action='store_true', help='下载找到的图')
    ap.add_argument('--limit', type=int, default=12, help='每个查询返回多少条')
    args = ap.parse_args()

    seen: dict[str, dict] = {}
    for term in QUERIES:
        print(f'=== 搜索: {term} ===')
        hits = search_files(term, args.limit)
        print(f'    {len(hits)} 条')
        if hits:
            info = file_info([h['title'] for h in hits])
            for title, meta in info.items():
                if title not in seen and meta.get('url'):
                    seen[title] = meta
        time.sleep(1.5)  # 遵守 robot policy，别打太快

    print(f'\n=== 去重后 {len(seen)} 个候选 ===')
    # 优先带 interior/reading/inside/room 关键词的
    def score(t: str) -> int:
        low = t.lower()
        return sum(2 for k in ('interior', 'inside', 'reading', 'room', 'hall', '中庭', '阅览')
                   if k in low)

    ranked = sorted(seen.items(), key=lambda kv: -score(kv[0]))
    for title, meta in ranked[:30]:
        w, h = meta.get('width'), meta.get('height')
        print(f"  [{score(title)}] {title}")
        print(f"        {w}x{h}  {(meta.get('size') or 0) / 1024:.0f} KB  {meta.get('license')}")

    if not args.download:
        print('\n加 --download 才下载。')
        return

    OUT.mkdir(parents=True, exist_ok=True)
    manifest = []
    for title, meta in ranked:
        if score(title) == 0:
            continue  # 只要内部图
        data = download(meta['url'])
        if not data:
            print(f'  ❌ {title}')
            continue
        name = title.replace('File:', '').replace(' ', '_')
        if not name.lower().endswith(('.jpg', '.jpeg', '.png', '.webp')):
            name += '.jpg'
        (OUT / name).write_bytes(data)
        manifest.append({**meta, 'title': title, 'file': name})
        print(f'  ✅ {name}  {len(data) / 1024:.0f} KB')

    (OUT / 'manifest.json').write_text(
        json.dumps({'source': 'Wikimedia Commons', 'items': manifest},
                   ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'\n完成: {len(manifest)} 张 -> {OUT}/')


if __name__ == '__main__':
    main()
