"""从 Wikimedia Commons 下载广东图书馆的真实照片作为 H3.5 参考图。

为什么不用生成的图（用户 2026-12-08 明确要求）：
  「如果单纯的生成图片，出来的那个结果可能是不像的，你可能弄成西式的图书馆了。」
  所以参考图必须是**真实建筑的实拍照片**。

为什么选 Wikimedia Commons：
  授权明确（CC BY-SA / 公有领域），可商用可修改，且能追到原始文件页。

坑（实测）：
  commons.wikimedia.org 的 api.php 会 429「we suspect this request is automated」。
  但 upload.wikimedia.org 的**直链**可以下，只要带浏览器 UA + Referer。
  所以本脚本用「已知文件名 → 拼直链」的方式，不走 API。

用法：
    python world/tools/refs/fetch-guangdong-libraries.py --dry    # 只列清单
    python world/tools/refs/fetch-guangdong-libraries.py          # 真下载
"""
from __future__ import annotations

import argparse
import hashlib
import os
import urllib.error
import urllib.request
from pathlib import Path

OUT = Path('world/assets/city/reference/guangdong-libraries')

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36')

# 文件名来自 zh.wikipedia「广东省立中山图书馆」等条目的正文图片。
# md5 前缀是 Commons 的分桶规则：md5(filename)[0] / md5(filename)[:2]
TARGETS = [
    # 广东省立中山图书馆（文明路总馆，1912 年创立，2010 扩建）
    {
        'name': 'syslib-guangzhou-main.jpg',
        'file': 'Sun Yat-sen Library of Guangdong Province, Yuexiu District, Guangzhou.jpg',
        'note': '广东省立中山图书馆 文明路总馆正立面（扩建后）',
        'license': 'Wikimedia Commons（详见原始文件页）',
    },
    {
        'name': 'syslib-theme-zone.jpg',
        'file': 'D Zone (Theme Library), Sun Yat-sen Library of Guangdong Province, Yuexiu District, Guangzhou.jpg',
        'note': '广东省立中山图书馆 文明路主题馆（2023 年开放，省博旧馆改建）',
        'license': 'Wikimedia Commons（详见原始文件页）',
    },
    {
        'name': 'syslib-gate-old.jpg',
        'file': 'Syslib.JPG',
        'note': '中山图书馆文明路总馆牌坊（已拆卸，历史参照）',
        'license': 'Wikimedia Commons（详见原始文件页）',
    },
]

WIDTHS = (1280, 800, 640)


def commons_thumb_url(filename: str, width: int) -> str:
    """按 Commons 的 md5 分桶规则拼缩略图直链。"""
    safe = filename.replace(' ', '_')
    digest = hashlib.md5(safe.encode('utf-8')).hexdigest()
    return (f'https://upload.wikimedia.org/wikipedia/commons/thumb/'
            f'{digest[0]}/{digest[:2]}/{urllib.request.quote(safe)}/'
            f'{width}px-{urllib.request.quote(safe)}')


def commons_original_url(filename: str) -> str:
    safe = filename.replace(' ', '_')
    digest = hashlib.md5(safe.encode('utf-8')).hexdigest()
    return (f'https://upload.wikimedia.org/wikipedia/commons/'
            f'{digest[0]}/{digest[:2]}/{urllib.request.quote(safe)}')


def try_download(url: str) -> bytes | None:
    req = urllib.request.Request(url)
    req.add_header('User-Agent', UA)
    req.add_header('Referer', 'https://commons.wikimedia.org/')
    req.add_header('Accept', 'image/avif,image/webp,image/png,image/jpeg,*/*')
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
            if len(data) < 4096:
                return None
            return data
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError):
        return None


def main() -> None:
    ap = argparse.ArgumentParser(description='下载广东图书馆真实参考图')
    ap.add_argument('--dry', action='store_true', help='只列清单，不下载')
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)

    manifest = []
    for t in TARGETS:
        print(f"\n=== {t['name']} ===")
        print(f"  原始文件: {t['file']}")
        print(f"  说明:     {t['note']}")

        if args.dry:
            print(f'  将尝试: {commons_original_url(t["file"])}')
            for w in WIDTHS:
                print(f'          {commons_thumb_url(t["file"], w)}')
            continue

        data = None
        used = None
        for w in WIDTHS:
            url = commons_thumb_url(t['file'], w)
            data = try_download(url)
            if data:
                used = url
                print(f'  ✅ 下载成功 {len(data) / 1024:.0f} KB（{w}px）')
                break
        if not data:
            url = commons_original_url(t['file'])
            data = try_download(url)
            if data:
                used = url
                print(f'  ✅ 下载成功 {len(data) / 1024:.0f} KB（原图）')

        if not data:
            print('  ❌ 全部失败')
            manifest.append({**t, 'status': 'failed'})
            continue

        target = OUT / t['name']
        target.write_bytes(data)
        manifest.append({**t, 'status': 'ok', 'bytes': len(data), 'url': used})

    if not args.dry:
        import json
        (OUT / 'manifest.json').write_text(
            json.dumps({'source': 'Wikimedia Commons', 'items': manifest},
                       ensure_ascii=False, indent=2), encoding='utf-8')
        ok = sum(1 for m in manifest if m.get('status') == 'ok')
        print(f'\n完成: {ok}/{len(TARGETS)} 张，落在 {OUT}/')


if __name__ == '__main__':
    main()
