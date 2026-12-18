"""角色日程验收（T-067）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 四个时段（上午/中午/傍晚/夜里）各强制一次，角色位置/可见/台词对得上；
 2. 上午走完隐藏；中午坐在 3 个不同座位；傍晚回到出生点附近；夜里只有阿岩坐着；
 3. 四个时段各截一张到 tmp/agents/T-067/；
 4. 零 pageerror。

用法：python scripts/verify/verify-schedule.py --require-wiring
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
OUT = ROOT / 'tmp' / 'agents' / 'T-067'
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
    wired = wait_js(page, '!!window.__scheduleDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __scheduleDebug 不存在（main 尚未接线日程，见 T-067 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    snapshot = page.evaluate('__scheduleDebug.read()')
    layout = snapshot.get('layout') or {}
    check('日程布局：塔楼 + 3 午饭点 + 3 傍晚点 + 夜间座位',
          bool(layout.get('tower')) and len(layout.get('lunch') or []) == 3
          and len(layout.get('evening') or []) == 3 and bool(layout.get('night')),
          {'tower': (layout.get('tower') or {}).get('buildingId'),
           'lunch': len(layout.get('lunch') or []), 'evening': len(layout.get('evening') or [])})

    def set_phase(phase, elapsed):
        page.evaluate('([phase, elapsed]) => __scheduleDebug.setPhase(phase, elapsed)', [phase, elapsed])
        page.wait_for_timeout(350)
        return page.evaluate('__scheduleDebug.read()')

    morning = set_phase('morning', 0)
    chars = morning.get('characters') or []
    check('上午 3 人从出生点附近出发、台词是上午',
          morning.get('phase') == 'morning' and len(chars) == 3
          and all(c.get('visible') is True for c in chars)
          and all(any(word in (c.get('line') or '') for word in ('上班', '开会', '咖啡', '地铁', '早高峰'))
                  for c in chars),
          {'phase': morning.get('phase'), 'lines': [c.get('line') for c in chars]})
    page.screenshot(path=str(OUT / 'morning.png'))

    # 走到一半必须真的离开了开局位置：只靠 read() 很容易接成"摆着不动也算过"。
    morning_mid = set_phase('morning', 15000)
    mid_chars = morning_mid.get('characters') or []
    check('上午走到一半：三人离开开局点 >1m（在走路，不是站桩）',
          len(mid_chars) == 3
          and all(math.hypot(c['x'] - s['x'], c['z'] - s['z']) > 1 for c, s in zip(mid_chars, chars)),
          [round(math.hypot(c['x'] - s['x'], c['z'] - s['z']), 1) for c, s in zip(mid_chars, chars)])

    morning_end = set_phase('morning', 30000)
    check('上午走到大堂后 3 人隐藏',
          all(c.get('visible') is False for c in morning_end.get('characters') or []),
          [c.get('visible') for c in morning_end.get('characters') or []])

    noon = set_phase('noon', 0)
    noon_chars = noon.get('characters') or []
    lunch = layout.get('lunch') or []
    check('中午 3 人坐在 3 个不同座位、台词是中午',
          len(noon_chars) == 3 and all(c.get('visible') is True for c in noon_chars)
          and [c.get('seatId') for c in noon_chars] == [spot.get('seatId') for spot in lunch]
          and all(any(word in (c.get('line') or '') for word in ('吃', '排队', '树荫', '晒')) for c in noon_chars),
          {'seatIds': [c.get('seatId') for c in noon_chars],
           'lines': [c.get('line') for c in noon_chars]})
    page.screenshot(path=str(OUT / 'noon.png'))

    evening = set_phase('evening', 0)
    evening_chars = evening.get('characters') or []
    tower = layout.get('tower') or {}
    check('傍晚 3 人从大堂出发、台词是傍晚',
          len(evening_chars) == 3 and all(c.get('visible') is True for c in evening_chars)
          and all(math.hypot(c['x'] - tower.get('x', 0), c['z'] - tower.get('z', 0)) < 4 for c in evening_chars)
          and all(any(word in (c.get('line') or '') for word in ('下班', '加班', '走走')) for c in evening_chars),
          {'lines': [c.get('line') for c in evening_chars]})
    page.screenshot(path=str(OUT / 'evening.png'))

    evening_end = set_phase('evening', 24000)
    near_spawn = evening_end.get('characters') or []
    spawn = page.evaluate('__interactDebug.read().heroPos')
    check('傍晚走回出生点 15–30m',
          all(15 <= math.hypot(c['x'] - spawn[0], c['z'] - spawn[2]) <= 30 for c in near_spawn),
          [round(math.hypot(c['x'] - spawn[0], c['z'] - spawn[2]), 1) for c in near_spawn])

    night = set_phase('night', 0)
    night_chars = night.get('characters') or []
    check('夜里只有阿岩坐着、另外两人隐藏',
          len(night_chars) == 3 and night_chars[0].get('visible') is True
          and night_chars[0].get('seatId') == (layout.get('night') or {}).get('seatId')
          and all(c.get('visible') is False and c.get('line') is None for c in night_chars[1:])
          and bool(night_chars[0].get('line')),
          {'visible': [c.get('visible') for c in night_chars],
           'seatId': night_chars[0].get('seatId'), 'line': night_chars[0].get('line')})
    page.screenshot(path=str(OUT / 'night.png'))

    check('四张截图已生成且非空（>10KB，排除纯色/黑屏）',
          all((OUT / f'{phase}.png').exists() and (OUT / f'{phase}.png').stat().st_size > 10_000
              for phase in ('morning', 'noon', 'evening', 'night')),
          {phase: (OUT / f'{phase}.png').stat().st_size if (OUT / f'{phase}.png').exists() else 0
           for phase in ('morning', 'noon', 'evening', 'night')})
    check('零 pageerror', not errors, errors[:2])
    finish(browser)