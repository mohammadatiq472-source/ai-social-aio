"""Tripo Studio MCP 的 OAuth 2.1 授权（PKCE + 本地回调）。

为什么需要自己实现：DSH 的 `@deepseek-ai/dsh-mcp-client` 只支持
`transport: stdio` 和 `streamable-http` + 静态 headers，**没有 OAuth 流程**
（README 只提到 `Authorization: Bearer ${token}` 这种静态注入）。
而 Tripo Studio MCP 用的是 OAuth 2.1 + 动态客户端注册，没有 API key。
所以这里手工走一遍 authorization_code + PKCE，拿到 access_token 后
再交给 DSH 的 headers 注入。

用法：
    python tmp/tripo-oauth.py            # 打开浏览器，等回调
    python tmp/tripo-oauth.py --print    # 只打印已有 token 状态

凭据落在 `~/.dsh/tripo-mcp.json`（不进仓库）。
"""
from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import secrets
import socket
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

AUTH_SERVER = 'https://oauth.tripo3d.ai'
AUTHORIZE = f'{AUTH_SERVER}/oauth2/auth'
TOKEN = f'{AUTH_SERVER}/oauth2/token'
REGISTER = f'{AUTH_SERVER}/oauth2/register'
RESOURCE = 'https://msapi.tripo3d.ai/mcp'
SCOPES = ('openid offline_access asset:read asset:download asset:upload '
          'asset:create asset:edit task:read task:cancel')
STORE = Path.home() / '.dsh' / 'tripo-mcp.json'
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def post_json(url: str, payload: dict) -> dict:
    body = json.dumps(payload).encode()
    request = urllib.request.Request(url, data=body, method='POST')
    request.add_header('Content-Type', 'application/json')
    request.add_header('Accept', 'application/json')
    request.add_header('User-Agent', UA)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def post_form(url: str, fields: dict) -> dict:
    body = urllib.parse.urlencode(fields).encode()
    request = urllib.request.Request(url, data=body, method='POST')
    request.add_header('Content-Type', 'application/x-www-form-urlencoded')
    request.add_header('Accept', 'application/json')
    request.add_header('User-Agent', UA)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def register_client(redirect_uri: str) -> dict:
    return post_json(REGISTER, {
        'client_name': 'DeepSeek Harness',
        'redirect_uris': [redirect_uri],
        'grant_types': ['authorization_code', 'refresh_token'],
        'response_types': ['code'],
        'token_endpoint_auth_method': 'none',
        'scope': SCOPES,
    })


def main() -> int:
    if '--print' in sys.argv:
        if not STORE.exists():
            print('还没有保存的 token：', STORE)
            return 1
        data = json.loads(STORE.read_text(encoding='utf-8'))
        expires = data.get('expires_at', 0)
        left = int(expires - time.time())
        print('client_id :', data.get('client_id'))
        print('scope     :', data.get('scope'))
        print('token 前缀:', (data.get('access_token') or '')[:24] + '…')
        print('剩余有效  : %d 秒（约 %.1f 小时）' % (left, left / 3600))
        return 0

    port = free_port()
    redirect_uri = f'http://127.0.0.1:{port}/callback'
    client = register_client(redirect_uri)
    client_id = client['client_id']
    print('客户端已注册:', client_id)

    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).decode().rstrip('=')
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    state = secrets.token_urlsafe(24)

    params = {
        'response_type': 'code',
        'client_id': client_id,
        'redirect_uri': redirect_uri,
        'scope': SCOPES,
        'state': state,
        'code_challenge': challenge,
        'code_challenge_method': 'S256',
        'resource': RESOURCE,
    }
    authorize_url = AUTHORIZE + '?' + urllib.parse.urlencode(params)

    captured: dict[str, str] = {}
    done = threading.Event()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            if parsed.path != '/callback':
                self.send_response(404)
                self.end_headers()
                return
            captured.update({key: values[0] for key, values in query.items()})
            ok = 'code' in captured and captured.get('state') == state
            body = ('<html><body style="font-family:system-ui;padding:40px">'
                    + ('<h2>授权成功</h2><p>可以关闭这个窗口，回到终端。</p>'
                       if ok else '<h2>授权失败</h2><p>看终端输出。</p>')
                    + '</body></html>').encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            done.set()

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(('127.0.0.1', port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    print('打开浏览器授权…（若没自动打开，手动访问下面的地址）')
    print(authorize_url)
    try:
        webbrowser.open(authorize_url)
    except Exception:
        pass

    if not done.wait(timeout=300):
        print('超时：5 分钟内没有收到回调')
        return 1
    server.shutdown()

    if 'error' in captured:
        print('授权被拒:', captured.get('error'), captured.get('error_description'))
        return 1
    if captured.get('state') != state:
        print('state 不匹配，拒绝使用这个 code')
        return 1

    token = post_form(TOKEN, {
        'grant_type': 'authorization_code',
        'code': captured['code'],
        'redirect_uri': redirect_uri,
        'client_id': client_id,
        'code_verifier': verifier,
        'resource': RESOURCE,
    })
    expires_in = int(token.get('expires_in') or 3600)
    record = {
        'client_id': client_id,
        'redirect_uri': redirect_uri,
        'scope': token.get('scope') or SCOPES,
        'token_type': token.get('token_type', 'Bearer'),
        'access_token': token.get('access_token'),
        'refresh_token': token.get('refresh_token'),
        'expires_at': time.time() + expires_in,
        'resource': RESOURCE,
    }
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding='utf-8')
    # 收紧权限：token 不进仓库、不进日志
    try:
        os.chmod(STORE, 0o600)
    except Exception:
        pass
    print('已保存:', STORE)
    print('有效期: %d 秒' % expires_in)
    print('refresh_token:', '有' if record['refresh_token'] else '无')
    return 0


if __name__ == '__main__':
    sys.exit(main())
