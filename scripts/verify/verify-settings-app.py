"""手机「设置」App 验收（T-008，2026-11-25）。

判据：
 1. 打开手机、按 P 直达设置：三个设置项（交互提示 / 地面导航线 / 界面字号）的 radiogroup 都在；
 2. 点「界面字号」的「大」→ 状态里 textSize=large、:root[data-hud-text=large]；再点「标准」复原；
 3. 点「恢复默认」→ 三项回到 schema 默认值（prompts=on, route=on, textSize=normal）；
 4. 零 pageerror。

分组标题（显示 / 导航）等 Lead 把 phone.ts 的 buildSettingsApp 接到 groupedSchema() 之后，再在这里加断言。

用法：python scripts/verify/verify-settings-app.py [--url http://127.0.0.1:5200/]
输出最后一行 {"passed": N, "total": N}。
"""

import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def radio(page, key, value):
    return page.locator(f"#aio-phone [role='radio'][data-key='{key}'][data-value='{value}']")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    page.goto(f'{args.url}?scene=futian&time=day', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)

    # 恢复到干净状态，避免 localStorage 上一次的设置影响断言
    page.evaluate("localStorage.removeItem('aio.hud.v1')")
    page.reload(wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)

    # 1. 打开设置（P 直达），三个设置项都在
    page.keyboard.press('KeyP')
    page.wait_for_timeout(700)
    keys = ['prompts', 'route', 'textSize']
    present = {k: radio(page, k, 'on' if k != 'textSize' else 'normal').count() for k in keys}
    check('三个设置项都在', all(page.locator(f"#aio-phone [role='radiogroup'][aria-label='{label}']").count() == 1
                              for label in ['交互提示', '地面导航线', '界面字号']),
          present)

    # 2. 界面字号：大 → 生效；标准 → 复原
    radio(page, 'textSize', 'large').click()
    page.wait_for_timeout(300)
    size = page.evaluate("document.documentElement.dataset.hudText")
    state = page.evaluate("window.__phoneDebug.read().settings.textSize")
    check('界面字号切到「大」', size == 'large' and state == 'large', {'dataset': size, 'state': state})
    radio(page, 'textSize', 'normal').click()
    page.wait_for_timeout(300)
    size = page.evaluate("document.documentElement.dataset.hudText")
    check('界面字号复原「标准」', size == 'normal', size)

    # 3. 关掉交互提示，再恢复默认
    radio(page, 'prompts', 'off').click()
    page.wait_for_timeout(200)
    check('交互提示可关', page.evaluate("window.__phoneDebug.read().settings.prompts") == 'off')
    page.locator("#aio-phone .setreset").click()
    page.wait_for_timeout(300)
    final = page.evaluate("window.__phoneDebug.read().settings")
    check('恢复默认后三项回到默认值',
          final.get('prompts') == 'on' and final.get('route') == 'on' and final.get('textSize') == 'normal',
          final)

    # 4. 零 pageerror
    check('零 pageerror', not errors, errors[:3] if errors else 'none')
    browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
