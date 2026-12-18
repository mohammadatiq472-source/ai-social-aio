"""查 tripo_text_to_model 的完整参数 schema（决定用哪个档位，避免积分花错）。"""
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
                                    'clientInfo': {'name': 'DSH', 'version': '1.0'}}})
session = headers.get('Mcp-Session-Id')
request({'jsonrpc': '2.0', 'method': 'notifications/initialized'}, session)

_, text = request({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}, session)
for message in parse(text):
    for tool in message.get('result', {}).get('tools', []):
        if tool['name'] in ('tripo_text_to_model', 'tripo_smart_low_poly_model', 'tripo_export_model'):
            print('=' * 70)
            print(tool['name'])
            print('-' * 70)
            print(json.dumps(tool.get('inputSchema'), indent=1, ensure_ascii=False)[:2200])
            print()
