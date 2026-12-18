"""拍照点验收（T-073）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 福田 5 个拍照点；
 2. 站上标记出现「[E] 拍照」，按 E 进入构图机位；
 3. 进入后常驻 HUD 隐藏，退出（Esc）恢复；
 4. 5 个点各出日/夜构图截图，零 pageerror。

用法：python scripts/verify/verify-photo.py --require-wiring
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
OUT = ROOT / 'tmp' / 'agents' / 'T-073'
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


def opacity(page, selector):
    return page.evaluate("sel => { const el = document.querySelector(sel); return el ? getComputedStyle(el).opacity : null; }", selector)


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
    wired = wait_js(page, '!!window.__photoDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __photoDebug 不存在（main 尚未接线拍照点，见 T-073 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    snapshot = page.evaluate('__photoDebug.read()')
    spots = snapshot.get('spots') or []
    check('福田 5 个拍照点', len(spots) == 5, len(spots))
    first_restore = None
    for index, spot in enumerate(spots):
        page.evaluate('([x, z]) => __cityTeleport(x, z)', [spot['marker'][0], spot['marker'][2]])
        page.wait_for_timeout(900)
        prompt = page.evaluate('__promptDebug.read()')
        prompt_dom = page.locator('#aio-prompt').text_content() or ''
        if index == 0:
            check('[E] 拍照 提示真正可见',
                  prompt.get('source') == 'photo' and prompt.get('visible') is True
                  and page.locator('#aio-prompt').is_visible() and '拍照' in prompt_dom,
                  {'source': prompt.get('source'), 'dom': prompt_dom})
        page.keyboard.press('e')
        page.wait_for_timeout(600)
        state = page.evaluate('__photoDebug.read()')
        cam = state.get('camera') or {}
        if index == 0:
            check('按 E 进入构图机位', state.get('active') is True and state.get('spotId') == spot['id'],
                  {'active': state.get('active'), 'spotId': state.get('spotId')})
            check('进入后常驻 HUD 隐藏', opacity(page, '#aio-keys') == '0', opacity(page, '#aio-keys'))
            check('相机在对准预设机位', abs(cam.get('x', 0) - spot['camera'][0]) < 0.1
                  and abs(cam.get('z', 0) - spot['camera'][2]) < 0.1,
                  {'camera': cam, 'expected': spot['camera']})
        page.evaluate("__worldDebug.setTimeImmediate('day')")
        page.wait_for_timeout(250)
        page.screenshot(path=str(OUT / f"spot-{index + 1}-{spot['id'].split('/')[-1]}-day.png"))
        page.evaluate("__worldDebug.setTimeImmediate('night')")
        page.wait_for_timeout(350)
        page.screenshot(path=str(OUT / f"spot-{index + 1}-{spot['id'].split('/')[-1]}-night.png"))
        page.keyboard.press('Escape')
        page.wait_for_timeout(600)
        if index == 0:
            exited = page.evaluate('__photoDebug.read()')
            first_restore = opacity(page, '#aio-keys')
            check('Esc 退出并恢复 HUD', exited.get('active') is False and first_restore != '0',
                  {'active': exited.get('active'), 'opacity': first_restore})
        else:
            page.wait_for_timeout(100)
        page.evaluate("__worldDebug.setTimeImmediate('day')")
        page.wait_for_timeout(250)
    check('5 个点日/夜截图已生成',
          all((OUT / f"spot-{i + 1}-{spot['id'].split('/')[-1]}-day.png").exists()
              and (OUT / f"spot-{i + 1}-{spot['id'].split('/')[-1]}-night.png").exists()
              for i, spot in enumerate(spots)),
          str(OUT))
    check('零 pageerror', not errors, errors[:2])
    finish(browser)