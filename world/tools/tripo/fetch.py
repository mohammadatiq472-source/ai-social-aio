"""列出导出记录并下载 GLB。"""
import json
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from poll import Mcp

RAW = Path('tmp/tripo-raw')


def main() -> int:
    items = json.loads((RAW / 'manifest.json').read_text(encoding='utf-8'))
    mcp = Mcp()
    mcp.handshake()

    listing = mcp.call('tripo_list_model_exports', {'page_size': 20})
    exports = listing.get('exports') or listing.get('items') or []
    print('导出记录数:', len(exports))
    for record in exports[:8]:
        print('  ', json.dumps({k: record.get(k) for k in
                                ('export_id', 'source_model_id', 'status', 'format', 'name')},
                               ensure_ascii=False))

    # 按 source_model_id 匹配我们的三个资产
    for item in items:
        model_id = item.get('model_id')
        match = next((r for r in exports if r.get('source_model_id') == model_id), None)
        if not match:
            print('%-22s 没有匹配的导出记录' % item['key'])
            continue
        export_id = match.get('export_id')
        detail = mcp.call('tripo_get_model_export', {'export_id': export_id})
        record = detail.get('export') or detail
        url = record.get('download_url') or record.get('export_url') or record.get('url')
        print('%-22s export_id=%s status=%s url=%s' % (
            item['key'], export_id, record.get('status'), '有' if url else '无'))
        if not url:
            continue
        target = RAW / ('%s.glb' % item['key'])
        # 签名 URL 走 CloudFront，缺 User-Agent 会 403（实测）。
        req = urllib.request.Request(url)
        req.add_header('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                                     'AppleWebKit/537.36 Chrome/131.0 Safari/537.36')
        with urllib.request.urlopen(req, timeout=300) as response:
            data = response.read()
        target.write_bytes(data)
        print('    下载 %8.1f KB → %s' % (len(data) / 1024, target))
        item['export_id'] = export_id
        item['local'] = str(target)

    (RAW / 'manifest.json').write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main())
