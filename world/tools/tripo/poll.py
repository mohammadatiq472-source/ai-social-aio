"""轮询 Tripo 任务直到完成，并把 GLB 下载到 tmp/tripo-raw/。

用法：
    python world/tools/tripo/poll.py            # 轮询 manifest 里所有任务
    python world/tools/tripo/poll.py --watch    # 一直等到全部终态
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request
from pathlib import Path

PROXY = 'http://127.0.0.1:8792/mcp'
RAW = Path('tmp/tripo-raw')
MANIFEST = RAW / 'manifest.json'
TERMINAL = {'success', 'failed', 'cancelled', 'banned', 'expired', 'unknown'}


class Mcp:
    def __init__(self) -> None:
        self.session = None
        self.next_id = 1

    def _post(self, payload: dict) -> str:
        req = urllib.request.Request(PROXY, data=json.dumps(payload).encode(), method='POST')
        req.add_header('Content-Type', 'application/json')
        req.add_header('Accept', 'application/json, text/event-stream')
        req.add_header('MCP-Protocol-Version', '2025-11-25')
        if self.session:
            req.add_header('Mcp-Session-Id', self.session)
        with urllib.request.urlopen(req, timeout=300) as response:
            self.session = response.headers.get('Mcp-Session-Id') or self.session
            return response.read().decode('utf-8', 'replace')

    @staticmethod
    def _parse(text: str) -> list[dict]:
        out = []
        for line in text.splitlines():
            line = line.strip()
            if line.startswith('data:'):
                try:
                    out.append(json.loads(line[5:].strip()))
                except ValueError:
                    pass
        if not out:
            try:
                out.append(json.loads(text))
            except ValueError:
                pass
        return out

    def handshake(self) -> None:
        self._post({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
                    'params': {'protocolVersion': '2025-11-25', 'capabilities': {},
                               'clientInfo': {'name': 'AIO asset pipeline', 'version': '1.0'}}})
        self._post({'jsonrpc': '2.0', 'method': 'notifications/initialized'})

    def call(self, name: str, arguments: dict) -> dict:
        payload = {'jsonrpc': '2.0', 'id': self.next_id, 'method': 'tools/call',
                   'params': {'name': name, 'arguments': arguments}}
        self.next_id += 1
        for message in self._parse(self._post(payload)):
            if 'error' in message:
                return {'isError': True, 'error': message['error']}
            result = message.get('result') or {}
            if result.get('isError'):
                return {'isError': True, 'raw': result}
            for block in result.get('content') or []:
                if block.get('type') == 'text':
                    try:
                        return json.loads(block['text'])
                    except ValueError:
                        return {'text': block['text']}
        return {}


def download(url: str, target: Path) -> int:
    req = urllib.request.Request(url)
    with urllib.request.urlopen(req, timeout=300) as response:
        data = response.read()
    target.write_bytes(data)
    return len(data)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--watch', action='store_true')
    parser.add_argument('--interval', type=int, default=15)
    args = parser.parse_args()

    if not MANIFEST.exists():
        print('没有 manifest，先跑 generate.py', file=sys.stderr)
        return 1
    items = json.loads(MANIFEST.read_text(encoding='utf-8'))
    for item in items:
        if not item.get('task_id'):
            item['task_id'] = (item.get('submit') or {}).get('task', {}).get('task_id')

    mcp = Mcp()
    mcp.handshake()

    pending = {item['task_id']: item for item in items if item.get('task_id')}
    done: dict[str, dict] = {}
    deadline = time.time() + (45 * 60 if args.watch else 60)

    while pending and time.time() < deadline:
        for task_id in list(pending):
            item = pending[task_id]
            result = mcp.call('tripo_get_model_task', {'task_id': task_id})
            task = result.get('task') or result
            status = task.get('status') or '?'
            print('[%s] %-22s %s' % (time.strftime('%H:%M:%S'), item['key'], status), flush=True)
            if status in TERMINAL:
                item['final'] = result
                done[task_id] = item
                del pending[task_id]
        if pending:
            time.sleep(args.interval)

    print()
    for item in items:
        status = ((item.get('final') or {}).get('task') or {}).get('status', 'pending')
        print('%-22s %s' % (item['key'], status))

    # 成功的尝试导出并下载
    for item in done.values():
        task = item['final'].get('task') or {}
        if task.get('status') != 'success':
            continue
        model_ids = task.get('model_ids') or []
        if not model_ids:
            print('%s: 没有 model_ids' % item['key'])
            continue
        item['model_id'] = model_ids[0]
        export = mcp.call('tripo_export_model', {
            'source_model_id': model_ids[0],
            'format': 'glb',
            'name': item['key'],
            'idempotency_key': 'export-' + item['key'],
        })
        item['export'] = export
        print('%s export ->' % item['key'], json.dumps(export, ensure_ascii=False)[:200])

    MANIFEST.write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding='utf-8')
    print('\nmanifest 已更新:', MANIFEST)
    return 0


if __name__ == '__main__':
    sys.exit(main())
