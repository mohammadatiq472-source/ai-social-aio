"""交互提示条验收（2026-11-25）。

判据来自 `__promptDebug.read()` / `__interactDebug` / `__worldDebug` / DOM：
1. 演示房间（无 ?scene，有座位）：走到座位 1.2m 内 → 提示「[E] 坐下」可见；按 E → 「[E] 起身」；
   再按 E 起身后离开 → 提示消失；
2. setEnabled(false) 隐藏、true 恢复；手机打开时提示隐藏，关上恢复（南山，演示房间无手机）；
3. 南山（有 1 个室内试点）：传送到门口半径外 ~8m → 提示「走进 …」（无按键）；
4. 优先级：门口（30）压过座位（20）压过 AI（10）——用 __promptDebug.set 注入验证；
5. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-prompt.py --url http://127.0.0.1:5200/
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
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def read(page):
    return page.evaluate('__promptDebug.read()')


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])

    # ── 演示房间：座位 ──
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(args.url, wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__interactDebug && window.__promptDebug && __worldDebug.read().physicsSteps > 30',
                           timeout=120000)
    page.wait_for_timeout(500)
    check('提示条挂载且初始隐藏', page.evaluate("!!document.querySelector('#aio-prompt')") and not read(page)['visible'],
          read(page))

    walk = page.evaluate('__interactDebug.walkToNearestSeat(8000)')
    page.wait_for_timeout(300)
    state = read(page)
    check('走到座位旁：显示「[E] 坐下」', state['visible'] and state['key'] == 'E' and state['text'] == '坐下',
          {'walk': {k: walk.get(k) for k in ('ok', 'dist', 'inReach') if k in walk}, 'prompt': state})
    rect = page.evaluate("(() => { const r = document.querySelector('#aio-prompt').getBoundingClientRect();"
                         " return { w: r.width, h: r.height, bottom: innerHeight - r.bottom, cx: r.x + r.width / 2 - innerWidth / 2 }; })()")
    check('提示条在下方居中、尺寸合理', rect['h'] >= 30 and 60 <= rect['bottom'] <= 140 and abs(rect['cx']) < 2, rect)

    page.keyboard.press('e')
    page.wait_for_timeout(400)
    state = read(page)
    check('按 E 坐下后：显示「[E] 起身」', state['visible'] and state['text'] == '起身',
          {'mode': page.evaluate('__interactDebug.read().mode'), 'prompt': state})

    page.evaluate('__promptDebug.setEnabled(false)')
    hidden = read(page)
    page.evaluate('__promptDebug.setEnabled(true)')
    check('设置关闭时隐藏、打开恢复', not hidden['visible'] and read(page)['visible'], {'off': hidden})

    page.keyboard.press('e')
    page.wait_for_timeout(400)
    page.keyboard.down('s')
    page.wait_for_timeout(900)
    page.keyboard.up('s')
    page.wait_for_timeout(400)
    state = read(page)
    mode = page.evaluate('__interactDebug.read().mode')
    check('起身离开后提示消失（或仍在别的座位旁）', mode == 'free' and (not state['visible'] or state['text'] == '坐下'),
          {'mode': mode, 'prompt': state})

    page.evaluate("__promptDebug.set('t-agent', { key: '左键', text: 'A', priority: 10 })")
    page.evaluate("__promptDebug.set('t-door', { text: 'D', priority: 30 })")
    page.evaluate("__promptDebug.set('t-seat', { key: 'E', text: 'S', priority: 20 })")
    top = read(page)
    page.evaluate("__promptDebug.set('t-door', null)")
    second = read(page)
    for source in ('t-agent', 't-seat'):
        page.evaluate(f"__promptDebug.set('{source}', null)")
    check('优先级：门口 > 座位 > AI', top['text'] == 'D' and top['key'] is None and second['text'] == 'S',
          {'top': top['text'], 'second': second['text']})
    check('演示房间零 pageerror', not errors, errors[:2])
    page.close()

    # ── 南山：室内门口 ──
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=nanshan', wait_until='networkidle', timeout=180000)
    page.wait_for_function('window.__promptDebug && (__worldDebug.read().interior?.count ?? 0) > 0 && !!window.__cityTeleport && !!window.__interactDebug',
                           timeout=180000)
    page.wait_for_timeout(1500)
    portal = page.evaluate('__worldDebug.read().interior.portal')
    data = json.loads((ROOT / 'world' / 'assets' / 'city' / 'nanshan.json').read_text(encoding='utf-8'))
    interior = data['interiors'][0]
    yaw = interior['portal'].get('yaw', 0)
    radius = interior['portal']['radius']
    # 门口法向外侧 radius+8m：在提示半径内、但不会触发进入
    tx = portal[0] + math.cos(yaw) * (radius + 8)
    tz = portal[1] + math.sin(yaw) * (radius + 8)
    moved = False
    for _ in range(8):
        moved = page.evaluate(f'__cityTeleport({tx}, {tz})')
        if moved:
            break
        page.wait_for_timeout(500)
    if not moved:
        check('南山：能把玩家放到门口附近', False, 'no __cityTeleport hook')
    else:
        page.wait_for_timeout(1200)
        hero = page.evaluate('__interactDebug.read().heroPos')
        dist = math.dist([hero[0], hero[2]], portal)
        state = read(page)
        state_in = page.evaluate('__worldDebug.read().interior.state')
        check('南山：门口附近显示「走进 …」（无按键）',
              state['visible'] and (state['text'] or '').startswith('走进 ') and state['key'] is None and state_in == 'outside',
              {'dist': round(dist, 1), 'prompt': state, 'interior': state_in})
        page.keyboard.press('v')
        page.wait_for_timeout(400)
        hidden = read(page)
        page.keyboard.press('v')
        page.wait_for_timeout(400)
        check('南山：手机打开时提示隐藏、关上恢复（来源保留）',
              not hidden['visible'] and 'door' in hidden['sources'] and read(page)['visible'],
              {'phoneOpen': hidden, 'after': read(page)['visible']})
    # 说明卡展开时提示条抬到卡片上方（不压字）
    page.evaluate("document.querySelector('#city-info') && (document.querySelector('#city-info').dataset.collapsed = 'false')")
    page.evaluate("__promptDebug.set('t-over', { key: 'E', text: '坐下', priority: 99 })")
    page.wait_for_timeout(500)
    over = page.evaluate("""(() => { const a = document.querySelector('#aio-prompt').getBoundingClientRect();
      const c = document.querySelector('#city-info')?.getBoundingClientRect(); if (!c) return null;
      return { overlap: !(a.bottom <= c.top || a.top >= c.bottom || a.right <= c.left || a.left >= c.right),
               promptBottom: Math.round(a.bottom), cardTop: Math.round(c.top) }; })()""")
    page.evaluate("__promptDebug.set('t-over', null)")
    check('南山：说明卡展开时提示条不与之重叠', over is not None and not over['overlap'], over)
    check('南山零 pageerror', not errors, errors[:2])
    page.close()
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
