"""H3.5 试点：用 CIVIC 建筑验证「生成 → 降面 → 贴图 → 导出」整条链。

为什么要先跑这一个（2026-12-08）：
  实测省域抽样里 CIVIC（学校/图书馆/警察局/法院/消防站）占 15.8%，而 kit 里只有
  一个 cv_school_window 窗户模块——这类建筑**放招牌救不了**，必须做真资产。
  用户的要求是「先做 1 个试点，验证整条链路和实际积分消耗，再决定批量」。

  H3.5 = v3.5-20261108，纯三角，detailed 支持 500 万面。我们的 kit 单件预算
  是 200–1200 三角，所以生成后**必须**降面（tripo_smart_low_poly_model，或
  生成时压 face_limit —— 但 face_limit 是「请求值，不保证」）。

关键实测（别踩）：
  - 端点**无状态**：initialize 返回 200 且带完整 result，但**不发 mcp-session-id**。
    session 为 None 是正常的，后续请求不带该头。
  - 协议版本用 `2025-11-25`（服务端回的就是这个）。
  - 没有 dry_run 参数。`--plan` 只打印本地计划，不碰网络提交。
  - 39 个工具里没有 balance / list_prices，积分只能看 Studio 网页。

成本（官方文档，未在本账号验证）：
  H3.5 Preview 生成 30 积分（预览期价）；贴图/低模/导出另计。

用法：
    python world/tools/tripo/h35-pilot.py --plan          # 只打印计划，不提交
    python world/tools/tripo/h35-pilot.py --submit        # 真提交（花积分）
    python world/tools/tripo/h35-pilot.py --status <id>   # 查任务
    python world/tools/tripo/h35-pilot.py --assets        # 列已有资产（只读）
"""
from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.request
import uuid

PROXY = 'http://127.0.0.1:8792/mcp'
PROTOCOL = '2025-11-25'
MODEL_VERSION = 'v3.5-20261108'  # H3.5 Preview

# 试点选「社区图书馆」：CIVIC 里形态最有辨识度、且不需要复杂外立面
# （学校太大、警察局特征件太细、法院太像政府楼）。
PILOT = {
    'key': 'civic-library',
    'family': 'hd',
    'model_version': MODEL_VERSION,
    'geometry_quality': 'standard',   # standard 上限 200 万面，够用且便宜
    'face_limit': 200000,             # 请求值，不是保证值
    'texture': False,                 # 先只要几何，验证链路再补贴图
    'prompt': (
        'A small modern Chinese community library building, three storeys, '
        'concrete and glass facade, a wide entrance staircase leading up to '
        'recessed glass doors, vertical stone fins between window bays, '
        'flat roof with a thin parapet, no signage, isolated on white '
        'background, architectural photography, front three-quarter view'
    ),
}


class McpError(RuntimeError):
    pass


class Client:
    """极简 MCP 客户端（streamable-http，无状态）。"""

    def __init__(self, url: str = PROXY) -> None:
        self.url = url
        self.session: str | None = None
        self._next_id = 1

    def _post(self, payload: dict) -> tuple[dict, dict]:
        body = json.dumps(payload).encode()
        req = urllib.request.Request(self.url, data=body, method='POST')
        req.add_header('Content-Type', 'application/json')
        req.add_header('Accept', 'application/json, text/event-stream')
        if self.session:
            req.add_header('Mcp-Session-Id', self.session)
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                text = r.read().decode('utf-8', 'replace')
                hdrs = dict(r.headers)
        except urllib.error.HTTPError as e:
            raise McpError(f'HTTP {e.code}: {e.read().decode("utf-8", "replace")[:400]}') from None

        # 可能是 SSE，也可能是裸 JSON
        data_lines = [ln.strip()[5:].strip() for ln in text.splitlines()
                      if ln.strip().startswith('data:')]
        raw = [x for x in data_lines if x and x != '[DONE]'] or ([text] if text.strip() else [])
        for chunk in raw:
            try:
                msg = json.loads(chunk)
            except Exception:
                continue
            if isinstance(msg, dict) and 'result' in msg:
                return msg['result'], hdrs
            if isinstance(msg, dict) and 'error' in msg:
                raise McpError(json.dumps(msg['error'], ensure_ascii=False))
        raise McpError(f'无法解析响应: {text[:300]}')

    def notify(self, method: str, params: dict | None = None) -> None:
        payload = {'jsonrpc': '2.0', 'method': method}
        if params:
            payload['params'] = params
        try:
            self._post(payload)
        except McpError:
            pass  # 通知没有响应体是正常的

    def call(self, method: str, params: dict | None = None) -> dict:
        payload = {'jsonrpc': '2.0', 'id': self._next_id, 'method': method}
        self._next_id += 1
        if params:
            payload['params'] = params
        result, hdrs = self._post(payload)
        sid = hdrs.get('mcp-session-id') or hdrs.get('Mcp-Session-Id')
        if sid and not self.session:
            self.session = sid
        return result

    def handshake(self) -> None:
        result = self.call('initialize', {
            'protocolVersion': PROTOCOL,
            'capabilities': {},
            'clientInfo': {'name': 'h35-pilot', 'version': '1.0'},
        })
        server = (result.get('serverInfo') or {}).get('name', '?')
        print(f'已连接 {server}（协议 {result.get("protocolVersion")}）')
        self.notify('notifications/initialized')

    def tool(self, name: str, args: dict) -> dict:
        result = self.call('tools/call', {'name': name, 'arguments': args})
        if result.get('isError'):
            raise McpError(text_of(result) or f'{name} 返回 isError')
        return result


def text_of(result: dict) -> str:
    return '\n'.join(c['text'] for c in (result.get('content') or [])
                     if isinstance(c, dict) and c.get('text'))


def main() -> None:
    ap = argparse.ArgumentParser(description='H3.5 CIVIC 试点')
    ap.add_argument('--plan', action='store_true', help='只打印计划，不提交（默认）')
    ap.add_argument('--submit', action='store_true', help='真提交（花积分）')
    ap.add_argument('--status', metavar='TASK_ID', help='查任务状态')
    ap.add_argument('--assets', action='store_true', help='列已有资产（只读）')
    args = ap.parse_args()

    payload = {
        'family': PILOT['family'],
        'model_version': PILOT['model_version'],
        'geometry_quality': PILOT['geometry_quality'],
        'face_limit': PILOT['face_limit'],
        'texture': PILOT['texture'],
        'prompt_text': PILOT['prompt'],
        'idempotency_key': f"h35-pilot-{PILOT['key']}-{uuid.uuid4().hex[:8]}",
    }

    if args.plan or not (args.submit or args.status or args.assets):
        print('=== H3.5 试点计划（未提交，不花积分）===')
        print(f"模型版本:   {MODEL_VERSION}  (H3.5 Preview)")
        print(f"几何档:     {PILOT['geometry_quality']}  (standard 上限 200 万三角)")
        print(f"面数请求:   {PILOT['face_limit']}")
        print(f"贴图:       {PILOT['texture']}  (false = 先只验证几何)")
        print(f"资产:       {PILOT['key']}")
        print(f"\n提示词:\n{PILOT['prompt']}")
        print('\n--- 将提交的完整参数 ---')
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        print('\n加 --submit 才真的提交（会花积分）。')
        return

    client = Client()
    client.handshake()

    if args.assets:
        print(text_of(client.tool('tripo_list_model_assets', {'page_size': 5}))[:2500])
        return

    if args.status:
        print(text_of(client.tool('tripo_get_model_task', {'task_id': args.status}))[:3000])
        return

    print('=== 提交 H3.5 生成（会花积分）===')
    txt = text_of(client.tool('tripo_text_to_model', payload))
    print(txt[:2000])
    try:
        tid = json.loads(txt).get('task_id')
        if tid:
            print(f'\n任务 ID: {tid}')
            print(f'查进度: python world/tools/tripo/h35-pilot.py --status {tid}')
    except Exception:
        pass


if __name__ == '__main__':
    main()
