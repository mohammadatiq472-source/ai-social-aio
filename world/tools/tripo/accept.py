"""最终验收：只读调用两个工具（资产列表 + 任务列表），确认连接真的可用。"""
import json
import urllib.request

PROXY = 'http://127.0.0.1:8792/mcp'


def request(payload, session=None):
    body = json.dumps(payload).encode()
    req = urllib.request.Request(PROXY, data=body, method='POST')
    req.add_header('Content-Type', 'application/json')
    req.add_header('Accept', 'application/json, text/event-stream')
    req.add_header('MCP-Protocol-Version', '2025-11-25')
    if session:
        req.add_header('Mcp-Session-Id', session)
    with urllib.request.urlopen(req, timeout=120) as response:
        return dict(response.headers), response.read().decode('utf-8', 'replace')


def parse(text):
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


headers, text = request({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
                         'params': {'protocolVersion': '2025-11-25', 'capabilities': {},
                                    'clientInfo': {'name': 'DeepSeek Harness', 'version': '1.0'}}})
session = headers.get('Mcp-Session-Id')
request({'jsonrpc': '2.0', 'method': 'notifications/initialized'}, session)

for index, (tool, arguments) in enumerate([
    ('tripo_list_model_assets', {'page_size': 2}),
    ('tripo_list_model_tasks', {'page_size': 2}),
], start=10):
    _, text = request({'jsonrpc': '2.0', 'id': index, 'method': 'tools/call',
                       'params': {'name': tool, 'arguments': arguments}}, session)
    print(tool, '->')
    for message in parse(text):
        result = message.get('result') or message.get('error')
        if isinstance(result, dict) and result.get('isError'):
            print('  ERROR:', json.dumps(result, ensure_ascii=False)[:300])
            continue
        content = (result or {}).get('content') or []
        for block in content:
            if block.get('type') == 'text':
                print('  ', block['text'][:400].replace('\n', ' '))
    print()
