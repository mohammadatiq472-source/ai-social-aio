"""地标介绍牌验收（T-072）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 福田 10 块介绍牌；
 2. 走近出现「[E] 看介绍」；
 3. 按 E 复用 #city-pick 信息卡显示标题/正文，Esc 关闭；
 4. 日夜截图与零 pageerror。

用法：python scripts/verify/verify-plaque.py --require-wiring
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
OUT = ROOT / 'tmp' / 'agents' / 'T-072'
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
    wired = wait_js(page, '!!window.__plaqueDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __plaqueDebug 不存在（main 尚未接线介绍牌，见 T-072 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    snapshot = page.evaluate('__plaqueDebug.read()')
    plaques = snapshot.get('plaques') or []
    check('福田 10 块介绍牌', len(plaques) == 10, len(plaques))
    hero = page.evaluate('__interactDebug.read().heroPos')
    target = min(plaques, key=lambda item: math.hypot(item['x'] - hero[0], item['z'] - hero[2]))
    page.evaluate('([x, z]) => __cityTeleport(x, z)', [target['x'] + 1.1, target['z'] + 1.1])
    page.wait_for_timeout(1200)

    prompt = page.evaluate('__promptDebug.read()')
    prompt_dom = page.locator('#aio-prompt').text_content() or ''
    check('[E] 看介绍 提示真正可见',
          prompt.get('source') == 'plaque' and prompt.get('visible') is True
          and page.locator('#aio-prompt').is_visible() and '看介绍' in prompt_dom,
          {'source': prompt.get('source'), 'dom': prompt_dom})

    page.keyboard.press('e')
    page.wait_for_timeout(500)
    card = page.locator('#city-pick')
    title = page.evaluate('__plaqueDebug.read().cardTitle')
    text = page.evaluate('__plaqueDebug.read().cardText')
    check('按 E 出信息卡并显示文案',
          card.is_visible() and bool(title) and target['title'] in (title or '') and bool(text),
          {'title': title, 'text': text})

    page.screenshot(path=str(OUT / 'day.png'))
    night = page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'night.png'))
    check('日/夜截图已生成', night is True and (OUT / 'day.png').exists() and (OUT / 'night.png').exists(),
          {'day': str(OUT / 'day.png'), 'night': str(OUT / 'night.png')})

    page.keyboard.press('Escape')
    page.wait_for_timeout(400)
    check('Esc 关闭信息卡',
          page.evaluate('!__plaqueDebug.read().cardOpen') and not card.is_visible(),
          page.evaluate('__plaqueDebug.read().cardOpen'))
    check('零 pageerror', not errors, errors[:2])
    finish(browser)