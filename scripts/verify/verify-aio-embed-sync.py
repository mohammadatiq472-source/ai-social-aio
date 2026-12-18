"""AIO 手机嵌入的双向同步验收（v3.6）：真实登录 + WS 双向收发。

前置（本机一次性）：
    # 独立 scratch 库（不碰现有集群）：tmp/pg-aio，端口 55432，trust 仅本机
    PGBIN="C:/Program Files/PostgreSQL/16/bin"
    "$PGBIN/initdb" -D tmp/pg-aio -U postgres --auth=trust --encoding=UTF8 --locale=C
    "$PGBIN/pg_ctl" -D tmp/pg-aio -l tmp/pg-aio.log -o "-p 55432 -c listen_addresses=127.0.0.1" start
    "$PGBIN/createdb" -h 127.0.0.1 -p 55432 -U postgres aio

    DB="postgres://postgres@127.0.0.1:55432/aio"
    DATABASE_URL="$DB" ADMIN_DATABASE_URL="$DB" WRITER_DATABASE_URL="$DB" node scripts/migrate.mjs
    DATABASE_URL="$DB" node scripts/seed-demo.mjs
    DATABASE_URL="$DB" WRITER_DATABASE_URL="$DB" SESSION_SECRET=dev-only-secret \\
      SECURE_COOKIE=false MEDIA_DIR="$PWD/tmp/devmedia" PORT=8787 node src/index.mjs

判据：
1. world 手机里的 iframe 能加载 AIO 登录页并登录成功（demo@qqmini.dev）；
2. 第二个浏览器上下文（同账号直开 /aio/）登录成功；
3. 两边进入同一会话；
4. 手机发送 → 第二窗口收到（WS 广播）；
5. 第二窗口回复 → 手机收到（双向）；
6. 手机侧零 pageerror。

注意：AIO 页面 CSP 是 `script-src 'self'`，**不能用 page.wait_for_function**（页面内 eval 会被拦）；
本脚本全部用 locator 等待。

用法（仓库根目录，dev 5200 与 8787 都在）：
    python scripts/verify/verify-aio-embed-sync.py
    # 8787 不可达时自动 SKIP（退出 0），不影响其它门禁
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--api', default='http://127.0.0.1:8787/')
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/aio-embed')
args = parser.parse_args()

EMAIL = 'demo@qqmini.dev'
PASSWORD = 'demo-qqmini-2026'

# 探活：后端没起就 SKIP（这是环境依赖，不是失败）。
import urllib.request
try:
    with urllib.request.urlopen(args.api, timeout=3) as response:
        if response.status != 200:
            raise RuntimeError(f'HTTP {response.status}')
except Exception:
    print(json.dumps({'skipped': True, 'reason': f'后端不可达：{args.api}', 'passed': 0, 'total': 0},
                     ensure_ascii=False))
    sys.exit(0)

args.shots.mkdir(parents=True, exist_ok=True)
launch = json.loads(subprocess.check_output([
    'node', '--input-type=module', '-e',
    "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
], cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def login(page):
    page.fill('input[type=email]', EMAIL)
    page.fill('input[type=password]', PASSWORD)
    page.click('form.auth__form button[type=submit]')
    page.wait_for_selector('.conv__item', timeout=40000)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])

    context_a = browser.new_context(viewport={'width': 1600, 'height': 1000})
    page_a = context_a.new_page()
    errors = []
    page_a.on('pageerror', lambda error: errors.append(str(error)))
    page_a.goto(f'{args.url}?scene=futian', wait_until='networkidle', timeout=120000)
    page_a.wait_for_function('window.__phoneDebug && __phoneDebug.read().map', timeout=120000)
    page_a.keyboard.press('v')
    page_a.wait_for_timeout(900)
    page_a.evaluate("() => document.querySelector('#aio-phone .lock').click()")
    page_a.wait_for_timeout(400)
    page_a.evaluate("() => document.querySelector('#aio-phone [data-app=aio]').click()")
    page_a.wait_for_function("__phoneDebug.read().aio.state === 'ready'", timeout=30000)
    frame = page_a.frame_locator('#aio-phone .aiowrap iframe')
    frame.locator('input[type=email]').wait_for(timeout=30000)
    frame.locator('input[type=email]').fill(EMAIL)
    frame.locator('input[type=password]').fill(PASSWORD)
    frame.locator('form.auth__form button[type=submit]').click()
    frame.locator('.conv__item').first.wait_for(timeout=40000)
    check('手机 iframe 登录成功（进入会话列表）', True)

    context_b = browser.new_context(viewport={'width': 460, 'height': 900})
    page_b = context_b.new_page()
    page_b.goto(f'{args.url}aio/', wait_until='networkidle', timeout=120000)
    login(page_b)
    check('第二窗口登录成功（同账号）', True)

    frame.locator('.conv__item').first.click()
    frame.locator('.composer__input').wait_for(timeout=20000)
    page_b.click('.conv__item')
    page_b.wait_for_selector('.composer__input', timeout=30000)
    check('两边进入同一会话', True)

    stamp = str(int(__import__('time').time()))
    phone_text = f'手机端验收 {stamp}'
    desktop_text = f'电脑端验收 {stamp}'
    frame.locator('.composer__input').fill(phone_text)
    frame.locator('.composer__input').press('Enter')
    # CSP 禁止页面内 eval，用 locator 等待（不要用 wait_for_function）。
    page_b.locator('.bubble__body', has_text=phone_text).first.wait_for(timeout=20000)
    check('手机发送 → 第二窗口收到（WS）', True)

    page_b.fill('.composer__input', desktop_text)
    page_b.press('.composer__input', 'Enter')
    frame.locator('.bubble__body', has_text=desktop_text).first.wait_for(timeout=20000)
    check('第二窗口回复 → 手机收到（双向）', True)

    page_a.screenshot(path=str(args.shots / 'phone-aio-chat.jpg'), type='jpeg', quality=90)
    page_b.screenshot(path=str(args.shots / 'desktop-aio-chat.jpg'), type='jpeg', quality=90)
    check('手机侧零 pageerror', not errors, errors[:2])

    context_a.close()
    context_b.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
sys.exit(0 if all(results) else 1)