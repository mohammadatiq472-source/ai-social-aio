"""外卖 D4 进楼验收（T-131）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 写字楼/住宅/城中村三类方案时长正确；
 2. 写字楼等待 ≥5s，走错楼只提示「不是这栋」；
 3. 计时条 #aio-delivery-entry 可见、进度/剩余秒数前进；
 4. 日/夜截图与零 pageerror。

用法：python scripts/verify/verify-delivery-entry.py --require-wiring
"""
import argparse
import json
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
OUT = ROOT / 'tmp' / 'agents' / 'T-131'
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
    raise SystemExit(0 if passed == total else 1)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    wired = wait_js(page, '!!window.__deliveryEntryDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __deliveryEntryDebug 不存在（main 未接线 D4，见 T-131 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    plans = page.evaluate('''() => ({
      office: __deliveryEntryDebug.plan('office', 30),
      residential: __deliveryEntryDebug.plan('residential', 6),
      residentialHigh: __deliveryEntryDebug.plan('residential', 13),
      village: __deliveryEntryDebug.plan('village', 3),
    })''')
    check('写字楼电梯 ≥5s', plans['office']['mode'] == 'elevator' and plans['office']['seconds'] >= 5, plans['office'])
    check('住宅 ≤6 层爬楼、>6 层电梯',
          plans['residential']['mode'] == 'stairs' and plans['residentialHigh']['mode'] == 'elevator',
          {'low': plans['residential'], 'high': plans['residentialHigh']})
    check('城中村爬 2–4 层', plans['village']['mode'] == 'stairs' and 2 <= plans['village']['floors'] <= 4,
          plans['village'])

    wrong = page.evaluate("() => __deliveryEntryDebug.startTest('office', 30, 'way/other')")
    check('走错楼只提示「不是这栋」、不建会话',
          wrong.get('status') == 'wrong-building' and wrong.get('message') == '不是这栋'
          and wrong.get('active') is None,
          wrong)

    started = page.evaluate("() => __deliveryEntryDebug.startTest('office', 30, 'way/535860513')")
    page.wait_for_timeout(600)
    active = page.evaluate('__deliveryEntryDebug.read().active')
    bar = page.locator('#aio-delivery-entry')
    check('写字楼计时条可见、进度前进',
          started.get('status') == 'started' and bool(active)
          and active.get('mode') == 'elevator' and active.get('remainingSeconds') < plans['office']['seconds']
          and bar.is_visible() and '等电梯' in (bar.text_content() or ''),
          {'active': active, 'bar': bar.text_content()})
    page.screenshot(path=str(OUT / 'entry-day.png'))
    night = page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'entry-night.png'))
    check('日/夜截图已生成', night is True and (OUT / 'entry-day.png').exists() and (OUT / 'entry-night.png').exists(),
          {'day': str(OUT / 'entry-day.png'), 'night': str(OUT / 'entry-night.png')})
    check('零 pageerror', not errors, errors[:2])
    finish(browser)