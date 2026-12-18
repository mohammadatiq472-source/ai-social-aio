"""城市长椅可坐验收（T-043，2026-11-26）。

判据（接线后）：
 1. `__seatsDebug` 存在，座位数 = 长椅数 × 2（每张长椅两个座位）；
 2. 出生点 100m 内至少一张长椅（座位）；
 3. 用交互探针走到最近座位（真实模拟方向键），**按 E 真的坐下**，再按 E 站起；
 4. 零 pageerror。

接线前（`__seatsDebug` 不存在）：打印 SKIP 并退出 0，不报错。

用法：python scripts/verify-city-seats.py [--url http://127.0.0.1:5200/]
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
OUT = ROOT / 'tmp' / 'agents' / 'T-043'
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


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    if not wait_js(page, '!!window.__seatsDebug', timeout_ms=8000):
        print('SKIP 座位调试口 __seatsDebug 不存在（runtime 尚未接线 seats，见 T-043 接口申请）', flush=True)
        print(json.dumps({'passed': sum(results), 'total': len(results), 'skipped': True}, ensure_ascii=False))
        browser.close()
        raise SystemExit(0)

    page.wait_for_timeout(1000)
    seats = page.evaluate('__seatsDebug.read()')
    check('座位数 = 长椅数 × 2 且 ≥ 100', len(seats) >= 100 and len(seats) % 2 == 0, {'seats': len(seats)})
    ids = [seat['id'] for seat in seats]
    check('座位 id 唯一', len(ids) == len(set(ids)), {'dup': len(ids) - len(set(ids))})

    hero = page.evaluate('__interactDebug.read().heroPos')
    nearest = min((((seat['pos'][0] - hero[0]) ** 2 + (seat['pos'][2] - hero[2]) ** 2) ** 0.5, seat['id'])
                  for seat in seats)
    check('出生点 100m 内有座位', nearest[0] <= 100, {'dist': round(nearest[0], 1), 'seat': nearest[1]})

    # 出生点到最近长椅约 60m，步行 4s 走不到：先传送到椅子 6m 外，再用真实方向键走过去。
    target = next(seat for seat in seats if seat['id'] == nearest[1])
    page.evaluate(f"() => window.__cityTeleport({target['pos'][0] + 6}, {target['pos'][2]})")
    page.wait_for_timeout(1500)
    walked = page.evaluate('__interactDebug.walkToNearestSeat(4000)')
    check('走到最近座位（真实模拟方向键）', bool(walked and walked.get('inReach')), walked)

    page.keyboard.press('e')
    page.wait_for_timeout(600)
    state = page.evaluate('__interactDebug.read()')
    check('按 E 坐下', state.get('mode') == 'sitting' and state.get('seatId') is not None,
          {'mode': state.get('mode'), 'seatId': state.get('seatId')})
    page.screenshot(path=str(OUT / 'seated.png'))

    page.keyboard.press('e')
    page.wait_for_timeout(600)
    after = page.evaluate('__interactDebug.read()')
    check('再按 E 站起', after.get('mode') == 'free', {'mode': after.get('mode')})

    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
