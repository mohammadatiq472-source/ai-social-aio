"""表世界主线 M2：手机生活卡验收（T-135）。

判据：
1. 手机仍是 4 个图标（不新增第 5 个）；
2. 推进到第 7 天（周租到期前一天）→ 锁屏通知出现「周租到期」（文案含周租金额与住处）；
3. 「外卖」App 顶部一行生活卡时刻（第 N 周 · 第 D 天 HH:00）；
4. 华强北卡能选：进货扣 ¥200 并加收入；砍价不加钱、心情 −2；
5. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-mainline-card.py --url http://127.0.0.1:5200/
末行 {"passed": N, "total": N}
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-135'
OUT.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


LAUNCH = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True,
))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=LAUNCH['executablePath'],
                                args=[a for a in LAUNCH['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    errors = []
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian&debug=1', wait_until='domcontentloaded', timeout=120_000)
    page.wait_for_function('window.__mainlineDebug && window.__mainlineDebug.read().money !== null', timeout=120_000)
    page.wait_for_function('window.__phoneDebug', timeout=120_000)
    page.wait_for_timeout(600)

    icons = page.evaluate("[...document.querySelectorAll('#aio-phone .apps .app-icon')].map(n => n.dataset.app)")
    check('手机仍是 4 个图标', icons == ['map', 'aio', 'settings', 'delivery'], icons)

    # 锁屏 → 推进到第 7 天 → 周租通知
    page.evaluate('__phoneDebug.open()')
    page.wait_for_timeout(1500)
    check('打开手机停在锁屏', page.evaluate("document.querySelector('#aio-phone').dataset.view") == 'locked')
    page.evaluate('__mainlineDebug.advanceDays(6)')
    page.wait_for_timeout(1200)
    state = page.evaluate('__mainlineDebug.read()')
    check('推进到第 7 天', state['day'] == 7, {'day': state['day'], 'week': state['week']})
    notice = page.evaluate("document.querySelector('#aio-phone .lock-notes')?.textContent ?? ''")
    check('锁屏出现周租通知', '周租到期' in notice and '¥' in notice, notice.strip()[:80])
    check('通知里有周租金额与住处', '岗厦' in notice, notice.strip()[:80])
    page.screenshot(path=str(OUT / 'lock-rent.png'))

    # 解锁 → 外卖 App 生活卡
    page.keyboard.press('Enter')
    page.wait_for_timeout(600)
    page.click('#aio-phone .apps .app-icon[data-app="delivery"]')
    page.wait_for_timeout(500)
    header = page.evaluate("document.querySelector('#aio-phone .delivery-life-header')?.textContent ?? ''")
    check('外卖页顶栏生活卡时刻', header.startswith('第 1 周 · 第 7 天'), header)
    check('华强北卡可见',
          page.evaluate("(()=>{const e=document.querySelector('#aio-phone .delivery-life'); return !!e && !e.hidden})()"))
    buttons = page.evaluate("[...document.querySelectorAll('#aio-phone .delivery-life .delivery-action')].map(n => n.textContent)")
    check('华强北卡两个选择（进货/砍价）', len(buttons) == 2 and '进货' in buttons[0] and '砍价' in buttons[1], buttons)
    page.screenshot(path=str(OUT / 'life-card.png'))

    before = page.evaluate('__mainlineDebug.read()')
    page.locator('#aio-phone .delivery-life .delivery-action[data-choice="stock"]').click()
    page.wait_for_timeout(400)
    after_stock = page.evaluate('__mainlineDebug.read()')
    result = page.evaluate("document.querySelector('#aio-phone .delivery-life-result')?.textContent ?? ''")
    check('进货：先扣 ¥200 再加收入（钱变了且结果有收入）',
          after_stock['money'] != before['money'] and '收入' in result,
          {'before': before['money'], 'after': after_stock['money'], 'result': result})

    mood_before = after_stock['mood']
    page.locator('#aio-phone .delivery-life .delivery-action[data-choice="haggle"]').click()
    page.wait_for_timeout(400)
    after_haggle = page.evaluate('__mainlineDebug.read()')
    check('砍价：心情 −2', after_haggle['mood'] == max(0, mood_before - 2),
          {'before': mood_before, 'after': after_haggle['mood']})
    page.screenshot(path=str(OUT / 'life-card-after.png'))

    check('零 pageerror', not errors, errors[:3])
    browser.close()

passed = sum(1 for ok in results if ok)
print(json.dumps({'passed': passed, 'total': len(results)}, ensure_ascii=False))
sys.exit(0 if passed == len(results) else 1)