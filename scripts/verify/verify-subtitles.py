"""字幕条验收（2026-11-25，T-001 接线后修正 + T-007 首字头像）。

判据：
 0. 同屏只有一个 `#aio-subtitles`：优先复用 runtime 挂的实例（`window.__subtitleDebug`，
    main.ts 已挂并每帧 tick）；页面没有调试口时才自己 import 挂一条（定时器驱动 tick）。
 1. push 一条 → 可见、文字正确（说话人：正文）、位置在 #aio-prompt 上方（矩形不相交）；
    行首有 20px 圆形首字头像（accent 底、首字来自名字）。
 2. push 3 条 → 只显示 2 行（最旧的一行退场）；
 3. 同一人连说两句：第二行 `data-dup=true`，头像和名字不可见（DOM 文字保留），正文与上一行左对齐；
    续行胶囊左边缘 = 上一行正文起点（±3px），外层透明、胶囊画在正文上（T-011）；
 4. 等 5 秒 → 全部淡出（state.lines 为空，DOM 行移除）；
 5. 打开手机（__phoneDebug.open()）→ 隐藏；关上 → 恢复；
 6. ?time=night 下字幕背景是深色（亮度 < 0.3）；
 7. 零 pageerror。

用法：python scripts/verify/verify-subtitles.py [--url http://127.0.0.1:5200/]
"""

import argparse
import json
import re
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
OUT = ROOT / 'tmp' / 'agents' / 'T-011'
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


# 先找 runtime 挂的（main.ts 已挂 __subtitleDebug 且每帧 tick），找不到再自己挂一条。
# 自己挂的分支只会在"接线被拿掉"的页面上出现，用 50ms 定时器代替 runtime 的逐帧 tick。
ATTACH_JS = """async () => {
  const count = () => document.querySelectorAll('#aio-subtitles').length;
  if (window.__subtitleDebug?.read) {
    clearInterval(window.__subTimer);
    window.__subTimer = null;
    return { mode: 'runtime', count: count() };
  }
  if (window.__sub) { window.__sub.dispose?.(); clearInterval(window.__subTimer); }
  // 残留的同 id 节点（没有调试口就没法往里 push）：清掉再挂自己的，否则查询会拿到死实例。
  document.querySelectorAll('#aio-subtitles').forEach((n) => n.remove());
  const m = await import('/src/render/subtitles.ts');
  window.__sub = new m.SubtitleBar();
  window.__sub.mount();
  window.__subtitleDebug = m.subtitleDebug(window.__sub);
  window.__subTimer = setInterval(() => window.__sub.tick(), 50);
  return { mode: 'self', count: count() };
}"""


def ready(page, q=''):
    page.goto(f'{args.url}?scene=futian&time=day{q}', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)
    return page.evaluate(ATTACH_JS)


def push(page, name, text):
    page.evaluate("([n, t]) => window.__subtitleDebug.push(n, t)", [name, text])


def read(page):
    return page.evaluate('window.__subtitleDebug.read()')


def dom_lines(page):
    """DOM 里当前可见（未退场）的字幕行。"""
    return page.evaluate("""() => [...document.querySelectorAll('#aio-subtitles .line')]
        .filter(n => n.dataset.leaving !== 'true')
        .map(n => n.textContent)""")


def rect(page, sel):
    return page.evaluate("""(s) => { const e = document.querySelector(s); if (!e) return null;
        const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right}; }""", sel)


def luminance(rgb):
    """sRGB 相对亮度（0..1），输入 (r, g, b) 0..255。"""
    def lin(c):
        c = c / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (lin(v) for v in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def parse_rgb(css):
    m = re.match(r'rgba?\((\d+),\s*(\d+),\s*(\d+)', css)
    return tuple(int(x) for x in m.groups()) if m else None


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    mount = ready(page)

    # 0. 只有一个 #aio-subtitles（runtime 自己挂的那条）
    count = page.evaluate("document.querySelectorAll('#aio-subtitles').length")
    check('同屏只有一个 #aio-subtitles', count == 1 and mount['count'] == 1,
          {'dom': count, 'mount': mount})

    # 1. push 一条：可见、文字正确、位于交互提示条上方
    push(page, '阿 May', '你好，欢迎来到福田')
    page.wait_for_timeout(400)
    s = read(page)
    lines = dom_lines(page)
    check('push 一条 → 可见且文字正确',
          s['visible'] and lines == ['阿 May：你好，欢迎来到福田'] and s['lines'] == ['阿 May：你好，欢迎来到福田'],
          {'state': s, 'dom': lines})
    sub = rect(page, '#aio-subtitles')
    prompt = rect(page, '#aio-prompt')
    above = sub is not None and (prompt is None or sub['b'] <= prompt['y'] + 0.5)
    check('字幕条在 #aio-prompt 上方（矩形不相交）', above,
          {'subtitles': sub, 'prompt': prompt})

    # 1b. 首字头像：20px 圆、accent 底、第一行显示名字首字（T-007）
    avatar = page.evaluate("""() => {
      const line = [...document.querySelectorAll('#aio-subtitles .line')].find(n => n.dataset.leaving !== 'true');
      const a = line?.querySelector('.avatar');
      if (!a) return null;
      const cs = getComputedStyle(a);
      const probe = document.createElement('div');
      probe.style.background = 'var(--hud-accent)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).backgroundColor;
      probe.remove();
      let initial = '';
      try { initial = getComputedStyle(a, '::before').content.replace(/^"|"$/g, ''); } catch (e) { initial = ''; }
      const r = a.getBoundingClientRect();
      return { w: r.width, h: r.height, radius: cs.borderRadius, bg: cs.backgroundColor, accent,
               color: cs.color, font: cs.fontSize, weight: cs.fontWeight, initial };
    }""")
    check('行首 20px 圆形首字头像（accent 底、首字「阿」）',
          bool(avatar) and abs(avatar['w'] - 20) <= 0.5 and abs(avatar['h'] - 20) <= 0.5
          and avatar['radius'].startswith('999px') and avatar['bg'] == avatar['accent']
          and avatar['font'] == '11px' and avatar['weight'] == '600' and avatar['initial'] == '阿',
          avatar)

    # 2. push 3 条 → 只显示 2 行
    push(page, '小杰', '第二句')
    push(page, '小美', '第三句')
    page.wait_for_timeout(400)
    s = read(page)
    lines = dom_lines(page)
    check('push 3 条 → 只显示 2 行', len(s['lines']) == 2 and len(lines) == 2 and lines[-1] == '小美：第三句',
          {'state': s, 'dom': lines})

    # 3. 小美接着说一句：第二行不重复头像和名字，正文与上一行左对齐
    push(page, '小美', '第四句')
    page.wait_for_timeout(400)
    rows = page.evaluate("""() => [...document.querySelectorAll('#aio-subtitles .line')]
        .filter(n => n.dataset.leaving !== 'true')
        .map(n => {
          const who = n.querySelector('.who'); const body = n.querySelector('.body');
          return { dup: n.dataset.dup, whoVisibility: getComputedStyle(who).visibility,
                   whoText: who?.textContent, bodyX: body ? body.getBoundingClientRect().x : null,
                   text: n.textContent };
        })""")
    s = read(page)
    check('同一人连说：第二行 data-dup=true 且头像与名字不可见（DOM 文字仍在）',
          len(rows) == 2 and rows[0]['dup'] == 'false' and rows[1]['dup'] == 'true'
          and rows[0]['whoVisibility'] == 'visible' and rows[1]['whoVisibility'] == 'hidden'
          and rows[1]['whoText'] == '小美：' and rows[1]['text'] == '小美：第四句'
          and s['dups'] == [False, True],
          {'state': s, 'rows': rows})
    aligned = (len(rows) == 2 and rows[0]['bodyX'] is not None and rows[1]['bodyX'] is not None
               and abs(rows[0]['bodyX'] - rows[1]['bodyX']) <= 1)
    check('第二行正文与第一行左对齐（缩进对齐）', aligned,
          {'bodyX': [r['bodyX'] for r in rows]})

    # 3c. T-011：续行的「胶囊」左边缘 = 上一行正文起点（±3px），且续行外层不再画胶囊、无左侧空白
    pill = page.evaluate("""() => {
      const rows = [...document.querySelectorAll('#aio-subtitles .line')].filter(n => n.dataset.leaving !== 'true');
      if (rows.length < 2) return null;
      const firstBody = rows[0].querySelector('.body').getBoundingClientRect();
      const second = rows[1];
      const body2 = second.querySelector('.body');
      const body2Rect = body2.getBoundingClientRect();
      const cs = getComputedStyle(second);
      const bcs = getComputedStyle(body2);
      return {
        prevBodyLeft: firstBody.left,
        pillLeft: body2Rect.left,
        outerBg: cs.backgroundColor,
        outerBorder: cs.borderTopColor,
        bodyBg: bcs.backgroundColor,
        bodyRadius: bcs.borderTopLeftRadius,
        bodyPaddingLeft: bcs.paddingLeft,
      };
    }""")
    pill_ok = (pill is not None and abs(pill['pillLeft'] - pill['prevBodyLeft']) <= 3
               and pill['outerBg'] in ('rgba(0, 0, 0, 0)', 'transparent')
               and pill['outerBorder'] in ('rgba(0, 0, 0, 0)', 'transparent')
               and pill['bodyBg'] not in ('rgba(0, 0, 0, 0)', 'transparent')
               and pill['bodyRadius'].startswith('999px') and pill['bodyPaddingLeft'] == '16px')
    check('续行胶囊左边缘 = 上一行正文起点（±3px），外层透明、正文自带胶囊、无左侧空白',
          pill_ok, pill)
    page.screenshot(path=str(OUT / 'day.png'))

    # 3b. 等 5 秒 → 全部淡出（runtime 每帧 tick；自己挂的分支靠 50ms 定时器）
    page.wait_for_timeout(5000)
    page.wait_for_timeout(400)
    s = read(page)
    lines = dom_lines(page)
    check('等 5 秒 → 全部淡出', s['lines'] == [] and s['visible'] is False and lines == [],
          {'state': s, 'dom': lines})

    # 4. 手机打开 → 隐藏；关上 → 恢复
    push(page, '阿 May', '手机测试')
    page.evaluate('__phoneDebug.open()')
    page.wait_for_timeout(600)
    s = read(page)
    data_on = page.evaluate("document.querySelector('#aio-subtitles').dataset.on")
    check('打开手机 → 字幕隐藏', s['visible'] is False and data_on == 'false', {'state': s, 'data_on': data_on})
    page.evaluate('__phoneDebug.close()')
    page.wait_for_timeout(600)
    s = read(page)
    data_on = page.evaluate("document.querySelector('#aio-subtitles').dataset.on")
    check('关上手机 → 字幕恢复', s['visible'] is True and data_on == 'true', {'state': s, 'data_on': data_on})

    # 等这条过期，避免影响下一项
    page.wait_for_timeout(5000)

    # 5. 夜间：背景深色（亮度 < 0.3）
    ctx.close()
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860})
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=night', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && window.__phoneDebug.read && window.__phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)
    mount_night = page.evaluate(ATTACH_JS)
    night_count = page.evaluate("document.querySelectorAll('#aio-subtitles').length")
    check('夜间页也只有一个 #aio-subtitles', night_count == 1 and mount_night['count'] == 1,
          {'dom': night_count, 'mount': mount_night})
    # 两人交替说 3 句（夜截图用）：队列里两行都是不同说话人 → 各自带头像
    push(page, '阿 May', '夜里的第一句')
    push(page, '小杰', '夜里的第二句')
    push(page, '阿 May', '夜里的第三句')
    page.wait_for_timeout(600)
    night_avatars = page.evaluate("""() => [...document.querySelectorAll('#aio-subtitles .line')]
        .filter(n => n.dataset.leaving !== 'true')
        .map(n => ({ dup: n.dataset.dup, avatar: n.querySelector('.avatar')?.dataset.initial ?? null }))""")
    check('交替说话时两行各自带头像', [r['dup'] for r in night_avatars] == ['false', 'false']
          and [r['avatar'] for r in night_avatars] == ['小', '阿'], night_avatars)
    theme = page.evaluate("document.documentElement.dataset.hudTheme || null")
    bg = page.evaluate("getComputedStyle(document.querySelector('#aio-subtitles .line')).backgroundColor")
    rgb = parse_rgb(bg)
    lum = luminance(rgb) if rgb else None
    check('?time=night 背景为深色（亮度 < 0.3）', rgb is not None and lum < 0.3,
          {'theme': theme, 'bg': bg, 'luminance': lum})
    page.screenshot(path=str(OUT / 'night.png'))

    # 6. 零 pageerror
    check('零 pageerror', len(errors) == 0, errors[:5])

    browser.close()

passed = sum(results)
total = len(results)
print(json.dumps({'passed': passed, 'total': total}), flush=True)
raise SystemExit(0 if passed == total else 1)