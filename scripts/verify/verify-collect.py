"""隐藏收集品验收（T-074）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 福田 10 张收集卡，初始进度 0/10；
 2. 传送到卡旁出现「[E] 收集」，按 E 收集数 +1 且该卡不再提示；
 3. 刷新页面后进度仍在、已收集的卡不再出现；
 4. 日夜截图与零 pageerror。

用法：python scripts/verify/verify-collect.py --require-wiring
"""
import argparse
import json
import math
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--require-wiring', action='store_true')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
OUT = ROOT / 'tmp' / 'agents' / 'T-074'
OUT.mkdir(parents=True, exist_ok=True)
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
    elapsed = 0
    while elapsed < timeout_ms:
        try:
            if page.evaluate(expr):
                return True
        except Exception:
            pass
        page.wait_for_timeout(step_ms)
        elapsed += step_ms
    return False


def finish(browser, skipped=False):
    browser.close()
    passed, total = sum(results), len(results)
    payload = {'passed': passed, 'total': total}
    if skipped:
        payload['skipped'] = True
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    raise SystemExit(0 if skipped or passed == total else 1)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    wired = wait_js(page, '!!window.__collectDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __collectDebug 不存在（main 尚未接线收集品，见 T-074 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    page.evaluate("localStorage.removeItem('aio-collect-v1')")
    page.reload(wait_until='networkidle', timeout=120000)
    wait_js(page, '!!(window.__worldDebug && window.__interactDebug && window.__collectDebug)')

    snapshot = page.evaluate('__collectDebug.read()')
    cards = snapshot.get('cards') or []
    check('福田 10 张收集卡、进度 0/10',
          snapshot.get('ready') is True and snapshot.get('count') == 0
          and snapshot.get('total') == 10 and len(cards) == 10,
          {'count': snapshot.get('count'), 'total': snapshot.get('total'), 'cards': len(cards)})

    hero = page.evaluate('__interactDebug.read().heroPos')
    target = min(cards, key=lambda item: math.hypot(item['x'] - hero[0], item['z'] - hero[2]))
    page.evaluate('([x, z]) => __cityTeleport(x, z)', [target['x'] + 0.9, target['z']])
    page.wait_for_timeout(1200)

    prompt = page.evaluate('__promptDebug.read()')
    prompt_dom = page.locator('#aio-prompt').text_content() or ''
    check('[E] 收集 提示真正可见',
          prompt.get('source') == 'collect' and prompt.get('visible') is True
          and page.locator('#aio-prompt').is_visible() and '收集' in prompt_dom,
          {'source': prompt.get('source'), 'dom': prompt_dom})
    page.screenshot(path=str(OUT / 'day.png'))

    page.keyboard.press('e')
    page.wait_for_timeout(500)
    after = page.evaluate('__collectDebug.read()')
    ids = [card['id'] for card in after.get('cards') or []]
    check('按 E 收集数 +1、该卡不再出现',
          after.get('count') == 1 and len(ids) == 9 and target['id'] not in ids
          and (after.get('nearest') or {}).get('id') != target['id'],
          {'count': after.get('count'), 'remaining': len(ids)})
    stored = page.evaluate("localStorage.getItem('aio-collect-v1')")
    check('进度已写入 localStorage', bool(stored) and target['id'] in json.loads(stored), stored)

    page.reload(wait_until='networkidle', timeout=120000)
    wait_js(page, '!!(window.__worldDebug && window.__interactDebug && window.__collectDebug)')
    reloaded = page.evaluate('__collectDebug.read()')
    reloaded_ids = [card['id'] for card in reloaded.get('cards') or []]
    check('刷新页面后进度仍在、已收集的卡不出现',
          reloaded.get('count') == 1 and len(reloaded_ids) == 9 and target['id'] not in reloaded_ids,
          {'count': reloaded.get('count'), 'remaining': len(reloaded_ids)})

    next_card = (reloaded.get('cards') or [None])[0]
    if next_card:
        page.evaluate('([x, z]) => __cityTeleport(x, z)', [next_card['x'] + 0.9, next_card['z']])
        page.wait_for_timeout(1200)
    page.screenshot(path=str(OUT / 'day.png'))
    night = page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'night.png'))
    check('日/夜截图已生成', night is True and (OUT / 'day.png').exists() and (OUT / 'night.png').exists(),
          {'day': str(OUT / 'day.png'), 'night': str(OUT / 'night.png')})
    check('零 pageerror', not errors, errors[:2])
    finish(browser)