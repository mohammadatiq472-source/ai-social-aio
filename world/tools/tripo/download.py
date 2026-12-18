"""等导出完成并把 GLB 下载到 tmp/tripo-raw/<key>.glb，同时输出面数等统计。

用法：
    python world/tools/tripo/download.py
"""
from __future__ import annotations

import json
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from poll import Mcp, TERMINAL  # 复用同一套 MCP 客户端

RAW = Path('tmp/tripo-raw')
MANIFEST = RAW / 'manifest.json'


def main() -> int:
    items = json.loads(MANIFEST.read_text(encoding='utf-8'))
    mcp = Mcp()
    mcp.handshake()

    # 1) 等导出任务终态
    deadline = time.time() + 10 * 60
    while time.time() < deadline:
        waiting = 0
        for item in items:
            task = (item.get('export') or {}).get('task') or {}
            if task.get('status') in TERMINAL:
                continue
            export_task_id = task.get('task_id')
            if not export_task_id:
                waiting += 1
                continue
            result = mcp.call('tripo_get_model_export', {'task_id': export_task_id})
            current = result.get('task') or result
            status = current.get('status') or '?'
            item['export'] = result
            print('[%s] %-22s export=%s' % (time.strftime('%H:%M:%S'), item['key'], status), flush=True)
            if status not in TERMINAL:
                waiting += 1
        if waiting == 0:
            break
        time.sleep(12)

    # 2) 下载
    print()
    for item in items:
        task = (item.get('export') or {}).get('task') or {}
        if task.get('status') != 'success':
            print('%-22s 导出未成功：%s' % (item['key'], task.get('status')))
            continue
        # 下载地址字段：优先 export_url / url
        url = None
        for field in ('export_url', 'url', 'download_url'):
            if task.get(field):
                url = task[field]
                break
        if not url:
            result = mcp.call('tripo_get_model_export', {'task_id': task['task_id']})
            item['export'] = result
            current = result.get('task') or result
            for field in ('export_url', 'url', 'download_url'):
                if current.get(field):
                    url = current[field]
                    break
            task = current
        if not url:
            print('%-22s 没有下载地址' % item['key'])
            continue
        target = RAW / ('%s.glb' % item['key'])
        try:
            with urllib.request.urlopen(url, timeout=300) as response:
                data = response.read()
            target.write_bytes(data)
            print('%-22s %8.1f KB → %s' % (item['key'], len(data) / 1024, target))
        except Exception as error:  # noqa: BLE001
            print('%-22s 下载失败：%s' % (item['key'], str(error)[:120]))

    MANIFEST.write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding='utf-8')
    print('\nmanifest 已更新')
    return 0


if __name__ == '__main__':
    sys.exit(main())
