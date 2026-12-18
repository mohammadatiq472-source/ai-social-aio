"""Tripo 资产验证：生成 3 个样本，量出真实成本与可用性。

三个样本刻意覆盖不同难度：
1. 地标塔楼（春笋造型）— 高面数 → 低模 → 导出链
2. 特色街景（广州骑楼）— 中景细节、可重复摆放
3. 停车载具（轿车）— 小物件、不需要内舱

为什么先只做 3 个：Tripo 出的模型面数通常 5 万–50 万，而项目里 kit 单个资产
只有 6–17KB（几百到几千面）。必须先量清"生成 → 低模 → 导出 → 进管线"的真实
成本，再决定批量规模。

用法：
    python world/tools/tripo/generate.py --dry     # 只打印将要做什么，不花积分
    python world/tools/tripo/generate.py           # 真跑
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

PROXY = 'http://127.0.0.1:8792/mcp'
OUT = Path('tmp/tripo-raw')

# face_limit 直接压在生成阶段，避免后面还要 retopo。
# Smart Mesh（P2）上限 50000 三角、默认 5000——对我们的资产预算更合适。
ASSETS = [
    {
        'key': 'landmark-chunsun',
        'family': 'smart_mesh',
        'model_version': 'Nexus-v2.0-20260801',
        'face_limit': 8000,
        'prompt': ('A modern supertall skyscraper inspired by a spring bamboo shoot: '
                   'tapered circular tower, twisting facade with vertical fins, '
                   'glass curtain wall, crown opening at the top, '
                   'clean architectural model, white background, no text'),
    },
    {
        'key': 'street-arcade',
        'family': 'smart_mesh',
        'model_version': 'Nexus-v2.0-20260801',
        'face_limit': 6000,
        'prompt': ('A Cantonese qilou arcade shophouse: two storeys, '
                   'ground floor recessed colonnade with arches, '
                   'upper floor with shuttered windows and a small balcony, '
                   'ornate cornice, weathered concrete, architectural model, '
                   'white background, no text'),
    },
    {
        'key': 'vehicle-sedan',
        'family': 'smart_mesh',
        'model_version': 'Nexus-v2.0-20260801',
        'face_limit': 5000,
        'prompt': ('A generic modern four-door sedan car, side three-quarter view, '
                   'simple clean body panels, no interior, no text, '
                   'game asset style, white background'),
    },
]


class Mcp:
    def __init__(self) -> None:
        self.session = None
        self.next_id = 1

    def _post(self, payload: dict):
        body = json.dumps(payload).encode()
        req = urllib.request.Request(PROXY, data=body, method='POST')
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
            if line.startswith('data: '):
                try:
                    out.append(json.loads(line[6:]))
                except ValueError:
                    pass
        if not out and text.strip().startswith('{'):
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
        text = self._post(payload)
        for message in self._parse(text):
            if 'error' in message:
                return {'isError': True, 'error': message['error']}
            result = message.get('result') or {}
            if result.get('isError'):
                return {'isError': True, 'raw': result}
            # content[0].text 里是 JSON 字符串
            for block in result.get('content') or []:
                if block.get('type') == 'text':
                    try:
                        return json.loads(block['text'])
                    except ValueError:
                        return {'text': block['text']}
        return {}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--dry', action='store_true', help='只打印计划，不提交（不花积分）')
    parser.add_argument('--only', nargs='*', default=None)
    args = parser.parse_args()

    targets = [a for a in ASSETS if not args.only or a['key'] in args.only]
    if args.dry:
        print('将生成 %d 个资产（--dry，不提交）：' % len(targets))
        for asset in targets:
            print('  %-22s family=%-11s face_limit=%5d' % (
                asset['key'], asset['family'], asset['face_limit']))
            print('    %s' % asset['prompt'][:90])
        return 0

    OUT.mkdir(parents=True, exist_ok=True)
    mcp = Mcp()
    mcp.handshake()

    submitted = []
    for asset in targets:
        key = asset['key']
        # 参数名是 `prompt_text` 不是 `prompt`；`model_version` 也是必填。
        # Smart Mesh Nexus v2 对应 Nexus-v2 版本串，面数上限 50000、默认 5000。
        arguments = {
            'prompt_text': asset['prompt'],
            'family': asset['family'],
            'model_version': asset['model_version'],
            'face_limit': asset['face_limit'],
            'texture': True,
            'texture_quality': 'standard',
            'idempotency_key': str(uuid.uuid4()),
        }
        print('[submit] %s …' % key, flush=True)
        result = mcp.call('tripo_text_to_model', arguments)
        if result.get('isError'):
            print('  失败:', json.dumps(result, ensure_ascii=False)[:300])
            continue
        task_id = result.get('task_id')
        print('  task_id=%s' % task_id)
        submitted.append({**asset, 'task_id': task_id, 'submit': result})

    manifest = OUT / 'manifest.json'
    manifest.write_text(json.dumps(submitted, indent=2, ensure_ascii=False), encoding='utf-8')
    print('\n已提交 %d 个任务，manifest: %s' % (len(submitted), manifest))
    print('轮询: python world/tools/tripo/poll.py')
    return 0


if __name__ == '__main__':
    sys.exit(main())
