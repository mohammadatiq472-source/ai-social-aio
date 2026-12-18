# -*- coding: utf-8 -*-
"""网络深圳 · 玩家模型选择界面验收（2026-11-30，需 dev 5200）。

清单只保留两个模型：`claude` / `deepseek`（user 2026-11-30）。
「能不能点」由文件是否真的存在决定（运行时 HEAD 探测），因此本脚本的期望值
**从磁盘读**：`world/assets/characters/<key>.glb` 在 → 必须可点；不在 → 必须置灰且 select 返回 false。

断言：
1. 清单恰好 2 项：claude / deepseek；
2. 每个模型的可用性与磁盘文件存在性一致；
3. K 打开 / Esc 关闭；卡片数与清单一致；不可用的卡是 disabled；
4. `__modelPickerDebug.select(<key>)`：可用→true、不可用→false；
5. 截图非空、零 pageerror。

用法：python scripts/verify/verify-model-picker.py [--url http://127.0.0.1:5200/]
末行 `{"passed": N, "total": N}`。
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
CHAR_DIR = ROOT / 'world' / 'assets' / 'characters'
OUT = ROOT / 'tmp' / 'agents' / 'T-model-picker'
OUT.mkdir(parents=True, exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

KEYS = ['claude', 'deepseek']
expected = {key: (CHAR_DIR / f'{key}.glb').exists() for key in KEYS}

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
    page.goto(f"{args.url.rstrip('/')}/?scene=futian&style=b&time=day&debug=1",
              wait_until='domcontentloaded', timeout=120_000)
    page.wait_for_function('window.__modelPickerDebug && window.__modelPickerDebug.read()', timeout=180_000)
    page.wait_for_timeout(600)

    state = page.evaluate('__modelPickerDebug.read()')
    models = {m['key']: m for m in state.get('models', [])}
    check('清单恰好两项：claude / deepseek', sorted(models) == KEYS, sorted(models))
    for key in KEYS:
        check(f'{key} 可用性与磁盘文件一致（磁盘存在={expected[key]}）',
              bool(models.get(key, {}).get('available')) == expected[key], models.get(key))

    check('触发按钮存在', page.locator('#aio-model-trigger').count() == 1)
    page.keyboard.press('k')
    page.wait_for_timeout(300)
    check('按 K 打开面板', page.locator('#aio-model-picker').is_visible())
    cards = page.locator('#aio-model-grid .mp-card')
    check('面板卡片数 = 2', cards.count() == 2, cards.count())
    disabled = page.evaluate("""() => [...document.querySelectorAll('#aio-model-grid .mp-card')]
        .filter(card => card.disabled).map(card => card.dataset.model)""")
    expected_disabled = [key for key in KEYS if not expected[key]]
    check('置灰集合与磁盘一致', sorted(disabled) == sorted(expected_disabled), disabled)
    page.screenshot(path=str(OUT / 'picker-two.png'))

    for key in KEYS:
        got = page.evaluate(f"__modelPickerDebug.select('{key}')")
        want = expected[key]
        check(f"select('{key}') 与可用性一致（期望 {want}）", got is want, got)

    page.keyboard.press('Escape')
    page.wait_for_timeout(250)
    check('Esc 关闭面板', not page.locator('#aio-model-picker').is_visible())

    shot = OUT / 'picker-two.png'
    check('截图非空', shot.exists() and shot.stat().st_size > 50_000,
          shot.stat().st_size if shot.exists() else 0)
    check('零 pageerror', not errors, errors[:3])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results),
                  'expected': expected, 'shot': str(OUT / 'picker-two.png')}, ensure_ascii=False))
sys.exit(0 if all(results) else 1)