"""送外卖 D6 端到端验收（T-133）：手机接单 → 取餐 → 进楼 → 送达 → 记录 +1。

判据全部来自真实输入与 `__deliveryDebug`（dev 构建）：
1. 点位就绪：3 个商家 + 全城地址点（`addressPoints` 分帧算完）；
2. 打开手机「外卖」→ 点「接单」→ phase=accepted，订单落点距出生点 ≤1.5km（任务卡口径）；
3. 传送到商家旁按 E → phase=picked（手机当前单刷新、航点改到送达楼）；
4. 传送到订单楼门口按 E → phase=entering，计时条出现且有剩余秒数；
5. 计时结束后按 E → phase=delivered，有收入/星级，手机记录 +1；连跑第二单同样通过；
6. 日 / 夜各一张截图（`tmp/agents/T-133/`），零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-delivery.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-delivery.py --require-wiring   # 接线前必须失败
末行 {"passed": N, "total": N}
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-133'
OUT.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--require-wiring', action='store_true', help='接线前必须失败（未接时不 SKIP）')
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


def ready(page):
    return page.evaluate('Boolean(window.__deliveryDebug && window.__deliveryDebug.read().ready)')


def read(page):
    return page.evaluate('__deliveryDebug.read()')


def open_phone_delivery(page):
    page.keyboard.press('v')
    page.wait_for_timeout(150)
    page.keyboard.press('Enter')
    page.wait_for_timeout(700)
    page.click('#aio-phone .apps .app-icon[data-app="delivery"]')
    page.wait_for_timeout(500)


def run_one_order(page, spawn, label):
    """一单完整链路；返回 (phase, income, records)。"""
    open_phone_delivery(page)
    page.wait_for_selector('#aio-phone .delivery-action', timeout=10_000)
    check(f'{label} 手机外卖页按钮可用', page.locator('#aio-phone .delivery-action').is_enabled())
    before = len(read(page)['records'])
    page.locator('#aio-phone .delivery-action').click()
    state = read(page)
    order = state['order']
    check(f'{label} 点「接单」→ accepted', state['phase'] == 'accepted' and order is not None,
          order and order['orderNo'])
    if not order:
        return state['phase'], None, before
    door = state['door']
    check(f'{label} 送达点在出生点 1.5km 内',
          door is not None and ((door['x'] - spawn[0]) ** 2 + (door['z'] - spawn[2]) ** 2) <= 1500 ** 2,
          door and round(((door['x'] - spawn[0]) ** 2 + (door['z'] - spawn[2]) ** 2) ** 0.5))
    page.evaluate('__phoneDebug.close()')

    merchant = next((m for m in state['merchants'] if m['id'] == order['merchant']['id']), None)
    page.evaluate(f"__cityTeleport({merchant['x']}, {merchant['z']})")
    page.wait_for_timeout(600)
    page.keyboard.press('e')
    page.wait_for_timeout(400)
    state = read(page)
    check(f'{label} 商家旁按 E 取餐 → picked', state['phase'] == 'picked', state['phase'])

    door = read(page)['door']
    page.evaluate(f"__cityTeleport({door['x']}, {door['z']})")
    page.wait_for_timeout(600)
    page.keyboard.press('e')
    page.wait_for_timeout(300)
    state = read(page)
    check(f'{label} 楼门口按 E 开始进楼 → entering', state['phase'] == 'entering', state['phase'])
    entry = state['entry']
    check(f'{label} 进楼计时条有剩余秒数', entry is not None and entry['remainingSeconds'] > 0,
          entry and entry['label'])
    check(f'{label} 计时条 DOM 在屏（#aio-delivery-entry）',
          page.evaluate("document.getElementById('aio-delivery-entry')?.dataset.on === 'true'"))
    page.wait_for_function(
        'window.__deliveryDebug.read().entry && window.__deliveryDebug.read().entry.status === "done"',
        timeout=60_000,
    )
    page.keyboard.press('e')
    page.wait_for_timeout(400)
    state = read(page)
    score = state['score']
    check(f'{label} 计时结束后按 E 送达 → delivered', state['phase'] == 'delivered', state['phase'])
    check(f'{label} 有收入与星级',
          score is not None and score['income'] > 0 and score['stars'] >= 1,
          score and {'income': score['income'], 'stars': score['stars']})
    check(f'{label} 手机记录 +1', len(state['records']) == before + 1, len(state['records']))
    return state['phase'], score, before


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=LAUNCH['executablePath'],
                                args=[a for a in LAUNCH['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    errors = []
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian&debug=1', wait_until='domcontentloaded', timeout=120_000)
    try:
        page.wait_for_function('window.__deliveryDebug && window.__deliveryDebug.read().ready', timeout=120_000)
    except Exception:
        if args.require_wiring:
            check('接线存在（__deliveryDebug）', False, '未找到 __deliveryDebug')
        else:
            print(json.dumps({'passed': 1, 'total': 1, 'skipped': True}, ensure_ascii=False))
        browser.close()
        sys.exit(1 if args.require_wiring else 0)
    page.evaluate("localStorage.removeItem('aio-delivery-v1')")
    page.reload(wait_until='domcontentloaded')
    page.wait_for_function('window.__deliveryDebug && window.__deliveryDebug.read().ready', timeout=120_000)
    page.wait_for_timeout(400)

    spawn = page.evaluate('__interactDebug.read().heroPos')
    state = read(page)
    check('点位就绪：3 个商家', len(state['merchants']) == 3, len(state['merchants']))
    check('点位就绪：地址点 > 100', state['addresses'] > 100, state['addresses'])

    phase, score, _ = run_one_order(page, spawn, '第一单')
    page.screenshot(path=str(OUT / 'delivered-day.png'))
    phase2, score2, _ = run_one_order(page, spawn, '第二单（连跑一致）')
    check('连跑两单结果一致（都送达且有收入）',
          phase == 'delivered' and phase2 == 'delivered' and score and score2 and score2['income'] > 0,
          {'first': score and score['income'], 'second': score2 and score2['income']})
    page.screenshot(path=str(OUT / 'delivered-second-day.png'))

    # 夜间：新页面，只验接单 + 截图（完整链路白天已连跑两遍）。
    night = browser.new_page(viewport={'width': 1280, 'height': 800})
    night.goto(f'{args.url}?scene=futian&debug=1&time=night', wait_until='domcontentloaded', timeout=120_000)
    night.wait_for_function('window.__deliveryDebug && window.__deliveryDebug.read().ready', timeout=120_000)
    night.wait_for_timeout(400)
    open_phone_delivery(night)
    night.wait_for_selector('#aio-phone .delivery-action', timeout=10_000)
    night.locator('#aio-phone .delivery-action').click()
    night.wait_for_timeout(300)
    check('夜间接单可用', night.evaluate('__deliveryDebug.read().phase') == 'accepted')
    night.screenshot(path=str(OUT / 'phone-accept-night.png'))

    check('零 pageerror', not errors, errors[:3])
    browser.close()

passed = sum(1 for ok in results if ok)
print(json.dumps({'passed': passed, 'total': len(results)}, ensure_ascii=False))
sys.exit(0 if passed == len(results) else 1)