"""字幕历史面板验收（T-004，2026-11-25）。

接线（main.ts）还没做，所以这里在页面里动态 import 模块，用 runtime 的字幕实例作为数据源挂面板。

判据：
 1. 用 __subtitleDebug.push 塞 3 条 → 面板按 H 可见、3 行、最新在上（DOM 顺序）；
 2. Esc 关闭；再按 H 打开；再按 H 关闭；
 3. 手机打开（__phoneDebug.open()）时面板隐藏，按 H 不打开；
 4. 面板与 #aio-prompt / #aio-subtitles / #aio-keys 矩形不相交（打开时）；
 5. 在输入框里按 H 不打开；
 6. 日/夜截图到 tmp/agents/T-012/；
 7. 零 pageerror。

用法：python scripts/verify/verify-subtitle-history.py [--url http://127.0.0.1:5200/]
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
SHOTS = ROOT / 'tmp' / 'agents' / 'T-012'
SHOTS.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


# 数据源：优先用 runtime 挂的字幕实例（window.__subtitleDebug 只有 read/push，没有 history）。
# 所以这里自己挂一个 SubtitleBar 当数据源，面板只读它。
MOUNT_JS = """async () => {
  const sub = await import('/src/render/subtitles.ts');
  const hist = await import('/src/render/subtitle-history.ts');
  const bar = new sub.SubtitleBar();
  bar.mount();
  const panel = new hist.SubtitleHistory(bar);
  panel.mount();
  window.__subHist = panel;
  window.__subBar = bar;
  return { panel: !!document.querySelector('#aio-sub-history') };
}"""


def ready(page, time='day'):
    page.goto(f'{args.url}?scene=futian&time={time}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)
    return page.evaluate(MOUNT_JS)


def panel_open(page):
    return page.evaluate("document.querySelector('#aio-sub-history')?.dataset.open === 'true'")


def rows(page):
    return page.evaluate("[...document.querySelectorAll('#aio-sub-history .sh-row .sh-text')].map(n => n.textContent)")


def rects_overlap(page):
    return page.evaluate("""() => {
      const panel = document.querySelector('#aio-sub-history');
      if (!panel) return { ok: false, why: 'no panel' };
      const pr = panel.getBoundingClientRect();
      const hits = [];
      for (const sel of ['#aio-prompt', '#aio-subtitles', '#aio-keys']) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const cross = !(r.right <= pr.left || r.left >= pr.right || r.bottom <= pr.top || r.top >= pr.bottom);
        if (cross && r.width > 0 && r.height > 0) hits.push(sel);
      }
      return { ok: hits.length === 0, hits };
    }""")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    mount = ready(page)
    check('面板已挂载', mount.get('panel') is True, mount)

    # 塞 3 条字幕
    for name, text in [('阿 May', '后海的晚风好舒服'), ('阿 Kai', '明天看房改到三点'), ('深业物业', '今晚灯光秀')]:
        page.evaluate("([n, t]) => window.__subBar.push(n, t)", [name, text])
    page.wait_for_timeout(200)

    # 1. H 打开：3 行，最新在上
    page.keyboard.press('KeyH')
    page.wait_for_timeout(400)
    texts = rows(page)
    check('H 打开面板', panel_open(page), page.evaluate("window.__subHist.state"))
    check('3 行，最新在上', texts == ['今晚灯光秀', '明天看房改到三点', '后海的晚风好舒服'], texts)

    # 矩形不相交（打开时）
    ov = rects_overlap(page)
    check('与提示条/字幕/按键提示不相交', ov.get('ok') is True, ov)

    page.screenshot(path=str(SHOTS / 'day.png'))

    # 1b. T-012：面板打开时新推入一条 → 实时多一行，最新在上
    page.evaluate("window.__subBar.push('阿 Kai', '新消息：七点见')")
    page.wait_for_timeout(300)
    live = rows(page)
    check('打开时新推入 → 实时多一行', len(live) == 4 and live[0] == '新消息：七点见', live)

    # 1c. T-012：超过 8 行 → 列表内部滚动，新消息滚到顶部
    for i in range(12):
        page.evaluate("([i]) => window.__subBar.push('批量', '第 ' + i + ' 条')", [i])
    page.wait_for_timeout(300)
    scroll = page.evaluate("""() => {
      const list = document.querySelector('#aio-sub-history .sh-list');
      if (!list) return null;
      return { scrollable: list.scrollHeight > list.clientHeight, top: list.scrollTop,
               first: list.querySelector('.sh-text')?.textContent };
    }""")
    check('超过 8 行 → 内部可滚动，新消息在顶部',
          scroll is not None and scroll['scrollable'] and scroll['top'] == 0 and scroll['first'] == '第 11 条',
          scroll)

    # 2. Esc 关，再 H 开，再 H 关
    page.keyboard.press('Escape')
    page.wait_for_timeout(400)
    check('Esc 关闭', not panel_open(page), page.evaluate("window.__subHist.state"))
    page.keyboard.press('KeyH')
    page.wait_for_timeout(400)
    check('H 再打开', panel_open(page))
    page.keyboard.press('KeyH')
    page.wait_for_timeout(400)
    check('H 再关闭', not panel_open(page))

    # 3. 输入框里按 H 不打开
    page.evaluate("""() => { const i = document.createElement('input'); i.id = 'sh-test-input';
      document.body.append(i); i.focus(); }""")
    page.keyboard.press('KeyH')
    page.wait_for_timeout(300)
    check('输入框里按 H 不打开', not panel_open(page))
    page.evaluate("document.getElementById('sh-test-input')?.remove()")

    # 4. 手机打开：面板收起，H 不响应
    page.keyboard.press('KeyH')
    page.wait_for_timeout(300)
    page.evaluate("__phoneDebug.open()")
    page.wait_for_timeout(600)
    check('手机打开时面板收起', not panel_open(page))
    page.keyboard.press('KeyH')
    page.wait_for_timeout(300)
    check('手机打开时 H 不打开面板', not panel_open(page))
    page.evaluate("__phoneDebug.close()")
    page.wait_for_timeout(600)

    # 5. 夜间截图
    night_page = browser.new_page(viewport={'width': 1280, 'height': 860})
    night_page.on('pageerror', lambda e: errors.append(str(e)))
    page = night_page
    ready(page, 'night')
    page.evaluate("window.__subBar.push('深业物业', '今晚灯光秀'); window.__subBar.push('阿 May', '后海的晚风好舒服')")
    # 夜间光照要过渡完才算数：等 hudTheme 变 dark，再多等一段让画面稳定，否则截到白天的帧。
    page.wait_for_function("document.documentElement.dataset.hudTheme === 'dark'", timeout=30000)
    page.wait_for_timeout(2500)
    page.keyboard.press('KeyH')
    page.wait_for_timeout(800)
    check('夜间面板为深色', page.evaluate(
        "getComputedStyle(document.querySelector('#aio-sub-history')).backgroundColor") == 'rgba(28, 28, 30, 0.96)')
    page.screenshot(path=str(SHOTS / 'night.png'))
    check('截图写入 tmp/agents/T-012/', (SHOTS / 'day.png').exists() and (SHOTS / 'night.png').exists(),
          str(SHOTS))

    check('零 pageerror', not errors, errors[:3] if errors else 'none')
    browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
