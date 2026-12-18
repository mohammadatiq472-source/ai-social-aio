"""锁屏通知中心验收（T-002，2026-11-25）。接线（phone.ts）还没做，所以在页面里动态 import 模块，挂到临时容器上测。

判据：
 1. 两个 App、三条通知 → 分组数 2，收起时 AIO 组 count=2、展开前 DOM 组数正确；
 2. 点组 → 展开（data-expanded=true），再点 → 收起；
 3. 真鼠标左拖 120px → 该条滑出后 total 减 1（80px 阈值以上）；
 4. 真鼠标左拖 40px（未过阈值）→ total 不变，条目弹回；
 5. 日/夜两张截图写到 tmp/agents/T-036/；
 6. 零 pageerror。

用法：python scripts/verify/verify-lock-notes.py [--url http://127.0.0.1:5200/]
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
SHOTS = ROOT / 'tmp' / 'agents' / 'T-036'
SHOTS.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


# 在页面里挂一个临时容器，并 mount 模块实例。模块不挂 window，这里自己挂 window.__ln。
MOUNT_JS = """async () => {
  const m = await import('/src/city/ui/lock-notes.ts');
  const host = document.createElement('div');
  host.id = 'ln-test-host';
  host.style.cssText = 'position:fixed;left:50%;top:120px;transform:translateX(-50%);width:320px;z-index:40;';
  document.body.append(host);
  window.__ln = new m.LockNotes();
  window.__ln.mount(host);
  window.__ln.set([
    { id: 'a1', app: 'AIO', mark: 'AIO', title: 'AIO · 阿 May', text: '后海的晚风好舒服，出来走走？', at: 1000 },
    { id: 'a2', app: 'AIO', mark: 'AIO', title: 'AIO · 阿 Kai', text: '明天的看房改到下午三点', at: 2000 },
    { id: 'a3', app: 'AIO', mark: 'AIO', title: 'AIO · 群聊', text: '有人要一起去吃宵夜吗', at: 3000 },
    { id: 'p1', app: '深业', mark: '深', title: '深业上城物业', text: '今晚 20:00 灯光秀，顶层观景台开放', at: 1500 },
  ]);
  return true;
}"""


def ready(page, q=''):
    page.goto(f'{args.url}?scene=futian&time=day{q}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)
    page.evaluate(MOUNT_JS)
    page.wait_for_timeout(400)


def group_state(page, app):
    return page.evaluate(
        "(app) => { const w = document.querySelector(`#ln-test-host .lg[data-app='${app}']`);"
        " return w ? w.dataset.expanded : null; }", app)


def face_center(page, app):
    box = page.evaluate(
        "(app) => { const f = document.querySelector(`#ln-test-host .lg[data-app='${app}'] .lg-face`);"
        " const r = f.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; }", app)
    return box['x'], box['y']


def drag_left(page, x, y, dx):
    page.mouse.move(x, y)
    page.mouse.down()
    steps = 12
    for i in range(1, steps + 1):
        page.mouse.move(x - dx * i / steps, y)
        page.wait_for_timeout(16)
    page.mouse.up()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    ready(page)

    # 1. 分组
    s = page.evaluate('window.__ln.state')
    counts = {g['app']: g['count'] for g in s['groups']}
    check('分组：2 个 App，AIO=3、深业=1，total=4',
          s['total'] == 4 and counts == {'AIO': 3, '深业': 1}, counts)
    check('DOM：两个组节点存在', page.locator('#ln-test-host .lg').count() == 2)

    # 2. 展开 / 收起
    x, y = face_center(page, 'AIO')
    page.mouse.click(x, y)
    page.wait_for_timeout(400)
    opened = group_state(page, 'AIO')
    check('点组 → 展开', opened == 'true', f'data-expanded={opened}')
    box = page.evaluate(
        "() => { const n = document.querySelector('#ln-test-host .lg[data-app=AIO] .lg-rows .ln-card');"
        " const r = n.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; }")
    page.mouse.click(box['x'], box['y'])
    page.wait_for_timeout(400)
    closed = group_state(page, 'AIO')
    check('再点 → 收起', closed == 'false', f'data-expanded={closed}')

    # 3. 左拖 120px → 删除一条
    before = page.evaluate('window.__ln.state.total')
    x, y = face_center(page, 'AIO')
    drag_left(page, x, y, 120)
    page.wait_for_timeout(600)
    after = page.evaluate('window.__ln.state.total')
    check('左拖 120px → total 减 1', after == before - 1, f'{before} → {after}')

    # 4. 左拖 40px → 未过阈值，不删除
    before = page.evaluate('window.__ln.state.total')
    x, y = face_center(page, 'AIO')
    drag_left(page, x, y, 40)
    page.wait_for_timeout(600)
    after = page.evaluate('window.__ln.state.total')
    check('左拖 40px → 不删除', after == before, f'{before} → {after}')

    # 5. T-036 克制模式：第二个实例最多 1 条、3 秒后自动淡出
    page.evaluate("""async () => {
      const m = await import('/src/city/ui/lock-notes.ts');
      const host = document.createElement('div');
      host.id = 'ln-limited-host';
      host.style.cssText = 'position:fixed;right:20px;bottom:20px;width:320px;z-index:40;';
      document.body.append(host);
      window.__lnLimited = new m.LockNotes(document, { maxVisible: 1, autoHideMs: 3000 });
      window.__lnLimited.mount(host);
      window.__lnLimited.set([
        { id: 'q1', app: 'AIO', mark: 'AIO', title: '第一条', text: '旧的', at: 1000 },
        { id: 'q2', app: 'AIO', mark: 'AIO', title: '第二条', text: '较新', at: 2000 },
        { id: 'q3', app: '深业', mark: '深', title: '第三条', text: '最新', at: 3000 },
      ]);
    }""")
    page.wait_for_timeout(300)
    limited = page.evaluate("""() => ({
      cards: document.querySelectorAll('#ln-limited-host .ln-card').length,
      title: document.querySelector('#ln-limited-host .ln-card .ttl')?.textContent ?? '',
    })""")
    check('克制模式：3 条只显示 1 条（最新）', limited['cards'] == 1 and limited['title'] == '第三条', limited)
    page.wait_for_timeout(3600)
    gone = page.evaluate("document.querySelectorAll('#ln-limited-host .ln-card').length")
    check('克制模式：3 秒后自动淡出', gone == 0, gone)

    # 6. 真实锁屏：默认无卡片；来消息 ≤1 条、3 秒淡出
    page.evaluate("__phoneDebug.open()")
    page.wait_for_timeout(500)
    page.evaluate("__phoneDebug.view('locked')")
    page.wait_for_timeout(400)
    default_cards = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏默认不显示通知', default_cards == 0, default_cards)
    page.evaluate("__phoneDebug.banner('AIO', '锁屏通知测试')")
    page.wait_for_timeout(300)
    one = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏通知最多 1 条', one == 1, one)
    page.wait_for_timeout(3600)
    cleared = page.evaluate("document.querySelectorAll('#aio-phone .lock .notes .ln-card').length")
    check('锁屏通知 3 秒后淡出', cleared == 0, cleared)

    # 7. 截图：日（当前页面）与夜
    page.wait_for_timeout(300)
    page.screenshot(path=str(SHOTS / 'day.png'))
    night = browser.new_context(viewport={'width': 1280, 'height': 860}).new_page()
    night.on('pageerror', lambda e: errors.append(str(e)))
    night.goto(f'{args.url}?scene=futian&time=night', wait_until='networkidle', timeout=120000)
    night.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                            timeout=120000)
    night.wait_for_timeout(800)
    night.evaluate(MOUNT_JS)
    night.wait_for_timeout(400)
    night.screenshot(path=str(SHOTS / 'night.png'))
    check('截图写入 tmp/agents/T-036/', (SHOTS / 'day.png').exists() and (SHOTS / 'night.png').exists(), str(SHOTS))

    check('零 pageerror', not errors, errors[:3] if errors else 'none')
    browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
