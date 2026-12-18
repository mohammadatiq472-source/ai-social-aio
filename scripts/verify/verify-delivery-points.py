"""外卖 D3 点位验收（T-130）。

接线前 SKIP；正式验收加 --require-wiring（main 的 __deliveryPointsDebug，接口申请在 T-130）。
 1. 3 个商家宿主 id 真实；
 2. 三类地址都有（写字楼/住宅/城中村），样本 id 在列表；
 3. 所有点的 roadClearance ≥ 1m（不压车道）；
 4. kind/priority/半径对齐 T-070；
 5. 零 pageerror。

用法：python scripts/verify/verify-delivery-points.py --require-wiring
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
results = []
EXPECTED_HOSTS = {
    'merchant/pafc-mall': 'globfp:2265:92249:0',
    'merchant/excellence': 'globfp:2265:92589:0',
    'merchant/huangting': 'globfp:2265:95379:0',
}
SAMPLES = {
    'office': 'way/535860513',
    'residential': 'globfp:2265:92209:0',
    'village': 'globfp:2265:95398:0',
}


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
    wired = wait_js(page, '!!window.__deliveryPointsDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __deliveryPointsDebug 不存在（main 未接线 D3 点位，见 T-130 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    snapshot = page.evaluate('__deliveryPointsDebug.read()')
    merchants = snapshot.get('merchants') or []
    addresses = snapshot.get('addresses') or []
    by_id = {point.get('id'): point for point in merchants}
    check('3 个商家宿主 id 真实',
          len(merchants) == 3 and all(
              by_id.get(merchant_id, {}).get('buildingId') == building_id
              for merchant_id, building_id in EXPECTED_HOSTS.items()),
          {point.get('id'): point.get('buildingId') for point in merchants})
    kinds = {point.get('addressKind') for point in addresses}
    check('三类地址都出现', kinds == {'office', 'residential', 'village'}, sorted(kinds))
    address_ids = {point.get('buildingId') for point in addresses}
    check('三类样本 id 都在地址点里',
          all(building_id in address_ids for building_id in SAMPLES.values()),
          {kind: building_id in address_ids for kind, building_id in SAMPLES.items()})

    all_points = merchants + addresses
    bad = [point for point in all_points if (point.get('roadClearance') or -99) < 1]
    check('所有点离车行道 ≥1m', not bad,
          [{'id': point.get('id'), 'clearance': point.get('roadClearance')} for point in bad[:6]])
    check('互动点 kind/priority/半径对齐 T-070',
          all(point.get('priority') == 10 for point in all_points)
          and all(point.get('radius') == (3 if point.get('kind') == 'merchant' else 4) for point in all_points),
          {'merchants': len(merchants), 'addresses': len(addresses)})
    check('零 pageerror', not errors, errors[:2])
    finish(browser)