"""Tripo MCP 的 token 守护进程：自动用 refresh_token 续期。

为什么必须有（2026-12-08 实测）：Tripo 的 access_token 只有 **900 秒（15 分钟）**。
DSH 的 MCP client 只支持静态 header，不会自己刷新；如果直接把 token 写进配置，
15 分钟后所有 tripo_* 工具会一起 401，而且看起来像"工具坏了"。

做法：本脚本作为**本地 HTTP 代理**常驻在 127.0.0.1，DSH 连它而不是直连 Tripo。
代理在每次转发前检查 token 剩余时间，快到期就用 refresh_token 换新的。
这样 DSH 侧只需要一个固定的本地 URL，token 生命周期完全由代理兜住。

用法：
    python world/tools/tripo-proxy.py            # 前台跑，看日志
    python world/tools/tripo-proxy.py --port 8791
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

UPSTREAM = 'https://msapi.tripo3d.ai/mcp'
TOKEN_ENDPOINT = 'https://oauth.tripo3d.ai/oauth2/token'
STORE = Path.home() / '.dsh' / 'tripo-mcp.json'
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')

_lock = threading.Lock()
_cache: dict = {}


def load() -> dict:
    global _cache
    if not _cache:
        _cache = json.loads(STORE.read_text(encoding='utf-8'))
    return _cache


def save(data: dict) -> None:
    global _cache
    _cache = data
    STORE.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding='utf-8')


def refresh_if_needed() -> str:
    """返回可用的 access_token；快过期就先刷新。"""
    with _lock:
        data = load()
        # 提前 120 秒刷新，避免"刚好在请求途中过期"
        if data.get('expires_at', 0) - 120 > time.time():
            return data['access_token']
        refresh = data.get('refresh_token')
        if not refresh:
            raise RuntimeError('token 已过期且没有 refresh_token，需要重新授权：python tmp/tripo-oauth.py')
        # refresh 端点要 **form-encoded**，不是 JSON。
        # 实测（2026-12-08）：发 JSON 会返回 400 "The POST body can not be empty"——
        # 那是服务端没解析 JSON body 的表现，不是真的空 body。
        # 授权码换 token 那一步（oauth.py）也是 form，两处口径要一致。
        body = urllib.parse.urlencode({
            'grant_type': 'refresh_token',
            'refresh_token': refresh,
            'client_id': data['client_id'],
        }).encode()
        request = urllib.request.Request(TOKEN_ENDPOINT, data=body, method='POST')
        request.add_header('Content-Type', 'application/x-www-form-urlencoded')
        request.add_header('Accept', 'application/json')
        request.add_header('User-Agent', UA)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                token = json.load(response)
        except urllib.error.HTTPError as error:
            detail = error.read().decode('utf-8', 'replace')[:300]
            raise RuntimeError(f'refresh 失败（{error.code}）：{detail}') from error
        expires_in = int(token.get('expires_in') or 900)
        data['access_token'] = token['access_token']
        # refresh_token 可能轮换，也可能不发新的——两种情况都要处理
        if token.get('refresh_token'):
            data['refresh_token'] = token['refresh_token']
        data['expires_at'] = time.time() + expires_in
        save(data)
        print(f'[proxy] token 已刷新，有效期 {expires_in}s', flush=True)
        return data['access_token']


class Handler(BaseHTTPRequestHandler):
    # 用 HTTP/1.0 + 显式关连接，不用 1.1 keep-alive。
    #
    # 为什么（2026-12-08 实测）：1.1 默认复用连接，但我们的响应由 upstream 转发而来，
    # Content-Length 与 upstream 的 chunked 不一定对齐；客户端复用同一条连接发第二个
    # 请求时，服务端已经关掉了它 → `RemoteDisconnected: Remote end closed connection`。
    # MCP 是请求-响应式的短交互，每次新建连接的开销可以忽略，可靠性更重要。
    protocol_version = 'HTTP/1.0'

    def _proxy(self, method: str) -> None:
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length) if length else None
        try:
            token = refresh_if_needed()
        except RuntimeError as error:
            payload = json.dumps({'error': 'auth', 'detail': str(error)}).encode()
            self.send_response(401)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Connection', 'close')
            self.send_header('Connection', 'close')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        request = urllib.request.Request(UPSTREAM, data=body, method=method)
        # 透传协议相关头，但**不**透传 Host 和 Authorization（我们自己填）
        for header in ('Content-Type', 'Accept', 'Mcp-Session-Id',
                       'MCP-Protocol-Version', 'Last-Event-ID'):
            value = self.headers.get(header)
            if value:
                request.add_header(header, value)
        request.add_header('Authorization', f'Bearer {token}')

        try:
            with urllib.request.urlopen(request, timeout=180) as response:
                payload = response.read()
                self.send_response(response.status)
                for header in ('Content-Type', 'Mcp-Session-Id'):
                    value = response.headers.get(header)
                    if value:
                        self.send_header(header, value)
                self.send_header('Connection', 'close')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
        except urllib.error.HTTPError as error:
            payload = error.read()
            self.send_response(error.code)
            for header in ('Content-Type', 'Mcp-Session-Id'):
                value = error.headers.get(header)
                if value:
                    self.send_header(header, value)
            self.send_header('Connection', 'close')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except Exception as error:  # noqa: BLE001
            payload = json.dumps({'error': 'upstream', 'detail': str(error)[:200]}).encode()
            self.send_response(502)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Connection', 'close')
            self.send_header('Connection', 'close')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    def do_POST(self):  # noqa: N802
        self._proxy('POST')

    def do_GET(self):  # noqa: N802
        self._proxy('GET')

    def do_DELETE(self):  # noqa: N802
        self._proxy('DELETE')

    def log_message(self, fmt, *args):
        print(f'[proxy] {fmt % args}', flush=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8791)
    args = parser.parse_args()
    if not STORE.exists():
        print(f'缺少 {STORE}，先跑 python tmp/tripo-oauth.py', file=sys.stderr)
        return 1
    # 启动时先刷一次，尽早暴露 refresh 问题
    try:
        refresh_if_needed()
    except RuntimeError as error:
        print(f'启动检查失败：{error}', file=sys.stderr)
        return 1
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    print(f'[proxy] 监听 http://127.0.0.1:{args.port}/mcp → {UPSTREAM}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('[proxy] 退出', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
