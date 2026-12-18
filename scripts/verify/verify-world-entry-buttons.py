# -*- coding: utf-8 -*-
"""Run: python scripts/verify/verify-world-entry-buttons.py

Temporary verification only: tmp/world-entry-builds can be deleted after review;
screenshots are in tmp/shots-world-entry. The local HTTP preview always closes.
Build configuration (set before npm --prefix web run build):
  VITE_WORLD_HOME_URL=https://your-host/complete-home/index.html
  VITE_WORLD_CITY_URL=http://127.0.0.1:5200/?scene=futian
The residential build currently lives at D:/AIO-Buildable-Home-20261129/index.html.
Serve that complete output over HTTP before setting HOME_URL; file: is rejected.
5200/rooms/buildable-home/ is only an unassembled source template (HTTP 200),
not the complete residential app. No residential query route exists at 5200/.
These links do not exchange identity tickets or add character selection.
"""
import functools
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import threading

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
TMP = ROOT / 'tmp' / 'world-entry-builds'
SHOTS = ROOT / 'tmp' / 'shots-world-entry'
PORT = 8799
HOME = 'https://world-entry.test/home/'
CITY = 'https://world-entry.test/?scene=futian'
NPM = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')


def require(ok, label):
    if not ok:
        raise AssertionError(label)
    print('PASS ' + label, flush=True)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def stub(route):
    path = route.request.url.split('/api/', 1)[1].split('?', 1)[0]
    me = {'id': 1, 'displayName': '演示用户', 'email': 'demo@example.test', 'avatarHue': 160}
    conv = {'id': 1, 'type': 'group', 'title': 'AIO 好友群', 'lastSeq': 0,
            'unread': 0, 'role': 'member', 'members': [], 'memberCount': 0, 'agentCount': 0}
    data = me if path == 'me' else [conv] if path == 'conversations' else (
        {'messages': [], 'lastSeq': 0} if path.endswith('/messages') else
        {'members': [], 'total': 0} if path.endswith('/members') else {'ok': True})
    route.fulfill(status=200, content_type='application/json', body=json.dumps(data, ensure_ascii=False))


def main():
    # A free port is mandatory: never reuse or replace another process.
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', PORT))
    TMP.mkdir(parents=True, exist_ok=True)
    SHOTS.mkdir(parents=True, exist_ok=True)
    cases = [('unset', '', '', []), ('valid', HOME, CITY, ['回家', '出门']),
             ('single', '', CITY, ['出门']), ('invalid', 'file:///D:/home/index.html', 'javascript:alert(1)', [])]
    chrome = next((str(p) for p in [
        Path('C:/Program Files/Google/Chrome/Application/chrome.exe'),
        Path('C:/Program Files (x86)/Google/Chrome/Application/chrome.exe')
    ] if p.exists()), None)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, **({'executable_path': chrome} if chrome else {}))
        try:
            for name, home, city, labels in cases:
                out = TMP / name
                env = {**os.environ, 'VITE_WORLD_HOME_URL': home, 'VITE_WORLD_CITY_URL': city}
                subprocess.run([NPM, '--prefix', 'web', 'exec', '--', 'vite', 'build', '--outDir', str(out)],
                               cwd=ROOT / 'web', env=env, check=True, stdout=subprocess.DEVNULL)
                handler = functools.partial(QuietHandler, directory=str(out))
                server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), handler)
                worker = threading.Thread(target=server.serve_forever, daemon=True)
                worker.start()
                try:
                    for width, height in [(1440, 900), (390, 844)]:
                        context = browser.new_context(viewport={'width': width, 'height': height})
                        context.route('**/api/**', stub)
                        context.route('https://world-entry.test/**', lambda r: r.fulfill(body='<p>Destination</p>', content_type='text/html'))
                        page = context.new_page()
                        errors = []
                        page.on('pageerror', lambda e: errors.append(str(e)))
                        page.goto(f'http://127.0.0.1:{PORT}/', wait_until='networkidle')
                        page.locator('.conv__me-name').wait_for()
                        links = page.locator('.conv .world-entry__link')
                        require(links.count() == len(labels), f'{name}/{width}: configured link count')
                        require(page.locator('.conv .world-entry').count() == bool(labels), f'{name}/{width}: row presence')
                        for i, label in enumerate(labels):
                            link = links.nth(i)
                            require(link.is_visible() and link.inner_text() == label, f'{name}/{width}: {label} visible')
                            box = link.bounding_box()
                            require(box['width'] >= 44 and box['height'] >= 44, f'{name}/{width}: {label} 44px target')
                            require('noopener' in link.get_attribute('rel'), f'{name}/{width}: noopener')
                            link.focus()
                            require(link.evaluate('(e) => e === document.activeElement'), f'{name}/{width}: keyboard focus')
                            with page.expect_popup() as pop:
                                link.click()
                            popup = pop.value
                            popup.wait_for_load_state()
                            require(popup.url == (HOME if label == '回家' else CITY), f'{name}/{width}: {label} destination')
                            require(popup.evaluate('window.opener === null'), f'{name}/{width}: no opener')
                            popup.close()
                        if labels:
                            page.screenshot(path=str(SHOTS / f'{name}-{width}.png'), full_page=True)
                        if name == 'valid' and width == 390:
                            page.locator('.conv__item').first.click()
                            compact = page.locator('.chat__head .world-entry')
                            require(compact.is_visible(), 'mobile chat: compact entries visible')
                            for link in compact.locator('a').all():
                                box = link.bounding_box()
                                require(box['width'] >= 44 and box['height'] >= 44, 'mobile chat: 44px target')
                            require(page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'mobile chat: no horizontal overflow')
                            page.screenshot(path=str(SHOTS / 'valid-390-chat.png'), full_page=True)
                            page.emulate_media(color_scheme='dark')
                            page.screenshot(path=str(SHOTS / 'valid-390-chat-dark.png'), full_page=True)
                        require(not errors, f'{name}/{width}: no page errors {errors}')
                        context.close()
                finally:
                    server.shutdown()
                    server.server_close()
                    worker.join(timeout=5)
        finally:
            browser.close()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', PORT))
    print(f'PASS port {PORT} released; temporary builds: {TMP}; screenshots: {SHOTS}', flush=True)


if __name__ == '__main__':
    main()
