"""自动售货机验收（T-071）。

接线前应打印 SKIP；正式验收必须加 --require-wiring：
 1. 福田出生点 300m 内 3 台售货机；
 2. 走近出现 PromptBar 的「买水」，优先级低于坐下/上车（debug 里 10）；
 3. 真实按 E → 字幕出现「买了一瓶水」、记录 +1；
 4. 日夜截图与零 pageerror。

用法：python scripts/verify/verify-vending.py --require-wiring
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
OUT = ROOT / 'tmp' / 'agents' / 'T-071'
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
    wired = wait_js(page, '!!window.__vendingDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __vendingDebug 不存在（main 尚未接线售货机，见 T-071 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    page.wait_for_timeout(800)
    snapshot = page.evaluate('__vendingDebug.read()')
    machines = snapshot.get('machines') or []
    hero = page.evaluate('__interactDebug.read().heroPos')
    distances = sorted(math.hypot(m['x'] - hero[0], m['z'] - hero[2]) for m in machines)
    check('出生点 300m 内有 3 台售货机', len(machines) == 3 and max(distances) <= 300,
          [round(d, 1) for d in distances])
    check('提示优先级低于坐下/上车（10 < 20）', all(m.get('priority', 99) < 20 for m in machines),
          [m.get('priority') for m in machines])

    target = machines[0]
    page.evaluate('([x, z]) => __cityTeleport(x, z)', [target['x'] + 0.8, target['z'] + 0.8])
    page.wait_for_timeout(1200)
    prompt = page.evaluate('__promptDebug.read()')
    prompt_dom = page.locator('#aio-prompt').text_content() or ''
    check('[E] 买水 提示真正可见',
          prompt.get('source') == 'vending' and prompt.get('visible') is True
          and page.locator('#aio-prompt').is_visible() and '买水' in prompt_dom,
          {'source': prompt.get('source'), 'visible': prompt.get('visible'), 'dom': prompt_dom})

    page.keyboard.press('e')
    page.wait_for_timeout(600)
    bought = page.evaluate('__vendingDebug.read()')
    buy = bought.get('lastBuy') or {}
    subtitle = page.locator('#aio-subtitles').text_content() or ''
    subtitle_state = page.evaluate('__subtitleDebug.read()')
    check('按 E 买到一瓶水并进记录',
          buy.get('line') == '买了一瓶水' and len(bought.get('records') or []) == 1,
          {'buy': buy, 'records': bought.get('records')})
    check('字幕条出现「买了一瓶水」',
          page.locator('#aio-subtitles').is_visible() and subtitle_state.get('visible') is True
          and '买了一瓶水' in subtitle,
          {'subtitle': subtitle[:60], 'visible': subtitle_state.get('visible')})

    page.screenshot(path=str(OUT / 'day.png'))
    night = page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'night.png'))
    check('日/夜截图已生成', night is True and (OUT / 'day.png').exists() and (OUT / 'night.png').exists(),
          {'day': str(OUT / 'day.png'), 'night': str(OUT / 'night.png')})
    check('零 pageerror', not errors, errors[:2])
    finish(browser)