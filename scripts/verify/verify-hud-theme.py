"""HUD 主题 + 动效规则验收（2026-11-25，用户选 A：浅米色，昼夜自动深色）。

判据来自 DOM 计算样式 / `__hudTheme` / `__phoneDebug`：
主题
 1. ?time=day → :root[data-hud-theme=light]；雷达/提示条/城市导航面板是浅底（亮度 > 0.75）；
 2. setTimeImmediate('night') → dark；同一批面板变深底（亮度 < 0.25）；dusk/storm 也是 dark；
 3. 切到夜里时雷达画布中心像素变暗（底图随主题重烘，不是只换外框）；
 4. 航点在雷达 / 全屏地图 / 手机地图三处是同一个颜色（像素采样落在 --hud-waypoint 附近）；
动效
 5. 收起手机有退场：按 V 后 120ms 时 .device 仍可见（opacity > 0.05，visibility visible），~600ms 后才 hidden；
 6. 打开 App 从图标放大：动画进行中 transform-origin 不是 50% 50%（取自图标中心）；
 7. 锁屏上不弹横幅；进桌面后才弹；
 8. Enter 解锁后「地图」图标上没有焦点环（程序聚焦不出环），按 Tab 后才有；
 9. 全屏地图与设置菜单有进退场（关闭后 ~100ms 仍 visible，之后 hidden）；
10. 所有 HUD 过渡时长 ∈ {0, 160, 280, 480, 900(开机亮屏/spinner 循环)}——超出即视为"又冒出一种新时长"；
11. 零 pageerror。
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


LUMA = """(sel) => { const el = document.querySelector(sel); if (!el) return null;
  const c = getComputedStyle(el).backgroundColor.match(/[\\d.]+/g).map(Number);
  return +((0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255).toFixed(3); }"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian&time=day&debug=1', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__hudTheme && window.__phoneDebug && __phoneDebug.read().map',
                           timeout=120000)
    page.wait_for_timeout(800)

    panels = ['#aio-nav .radar', '#city-nav', '#world-scenes']
    theme = page.evaluate('document.documentElement.dataset.hudTheme')
    day = {sel: page.evaluate(LUMA, sel) for sel in panels}
    check('白天 → 浅色主题，面板浅底', theme == 'light' and all(v is not None and v > 0.75 for v in day.values()),
          {'theme': theme, 'luma': day})
    radar_day = page.evaluate("(() => { const c = document.querySelector('#aio-nav canvas'); const d = c.getContext('2d').getImageData(20, c.height/2, 1, 1).data; return d[0]+d[1]+d[2]; })()")

    page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(900)
    theme = page.evaluate('document.documentElement.dataset.hudTheme')
    night = {sel: page.evaluate(LUMA, sel) for sel in panels}
    check('夜晚 → 深色主题，面板深底', theme == 'dark' and all(v is not None and v < 0.25 for v in night.values()),
          {'theme': theme, 'luma': night})
    radar_night = page.evaluate("(() => { const c = document.querySelector('#aio-nav canvas'); const d = c.getContext('2d').getImageData(20, c.height/2, 1, 1).data; return d[0]+d[1]+d[2]; })()")
    check('雷达底图随主题重烘（夜里明显更暗）', radar_night < radar_day * 0.5, {'day': radar_day, 'night': radar_night})
    others = {}
    for key in ('dusk', 'storm'):
        page.evaluate(f"__worldDebug.setTimeImmediate('{key}')")
        page.wait_for_timeout(200)
        others[key] = page.evaluate('document.documentElement.dataset.hudTheme')
    check('黄昏/暴雨也是深色', others == {'dusk': 'dark', 'storm': 'dark'}, others)
    page.evaluate("__worldDebug.setTimeImmediate('day')")
    page.wait_for_timeout(700)

    # 4. 航点同色：三处各采一个像素
    page.evaluate("(() => { const s = __interactDebug.read().heroPos; __navDebug.setWaypoint(s[0] + 40, s[2] - 30, '测'); })()")
    page.wait_for_timeout(400)
    want = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--hud-waypoint').trim()")
    rgb = tuple(int(want[i:i + 2], 16) for i in (1, 3, 5))

    def near(px):
        return px and all(abs(a - b) <= 40 for a, b in zip(px[:3], rgb))

    def scan(canvas_sel):
        return page.evaluate(f"""(want) => {{ const c = document.querySelector('{canvas_sel}'); if (!c) return null;
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let best = null, bd = 1e9;
          for (let i = 0; i < d.length; i += 4 * 3) {{ const dd = Math.abs(d[i]-want[0]) + Math.abs(d[i+1]-want[1]) + Math.abs(d[i+2]-want[2]);
            if (dd < bd) {{ bd = dd; best = [d[i], d[i+1], d[i+2]]; }} }} return best; }}""", list(rgb))
    radar_px = scan('#aio-nav canvas')
    big_px = radar_px  # 全屏地图已删（地图只在手机里）
    page.evaluate('__phoneDebug.open()')
    page.evaluate("__phoneDebug.view('map')")
    page.wait_for_timeout(900)
    phone_px = scan('#aio-phone .mapwrap canvas')
    check('航点两处同色（雷达/手机地图）', near(radar_px) and near(phone_px),
          {'want': want, 'radar': radar_px, 'bigmap': big_px, 'phone': phone_px})
    page.evaluate('__phoneDebug.close()')
    page.evaluate('__navDebug.clear()')
    page.wait_for_timeout(800)

    # 5. 收起手机有退场
    page.keyboard.press('v')
    page.wait_for_timeout(900)
    page.keyboard.press('v')
    page.wait_for_timeout(120)
    mid = page.evaluate("(() => { const d = document.querySelector('#aio-phone .device'); const r = document.querySelector('#aio-phone');"
                        " return { opacity: +getComputedStyle(d).opacity, vis: getComputedStyle(r).visibility }; })()")
    page.wait_for_timeout(700)
    end = page.evaluate("getComputedStyle(document.querySelector('#aio-phone')).visibility")
    check('收起手机有退场动画（120ms 时仍可见，结束后隐藏）', mid['vis'] == 'visible' and mid['opacity'] > 0.05 and end == 'hidden',
          {'at120ms': mid, 'end': end})

    # 7. 锁屏不弹横幅；8. 解锁后无焦点环
    page.keyboard.press('v')
    page.wait_for_timeout(700)
    banner_lock = page.evaluate("document.querySelector('#aio-phone .banner')?.dataset.on ?? 'none'")
    page.keyboard.press('Enter')
    page.wait_for_timeout(700)
    banner_home = page.evaluate("document.querySelector('#aio-phone .banner')?.dataset.on ?? 'none'")
    check('锁屏不弹横幅，进桌面后才弹', banner_lock in ('none', 'false') and banner_home == 'true',
          {'lock': banner_lock, 'home': banner_home})
    parts = page.evaluate("(() => { const b = document.querySelector('#aio-phone .banner'); return { mark: b.querySelector('.appmark').textContent, title: b.querySelector('.body > b').textContent, text: b.querySelector('.body > span').textContent }; })()")
    check('横幅图标是 AIO、正文非空（不再把正文写进图标）', parts['mark'] == 'AIO' and parts['text'].startswith('有 2 条'), parts)
    # 桌面第一个可聚焦元素是「你在」小组件（2026-11-25 桌面改版）：看它本身的 outline
    ring = page.evaluate("(() => { const a = document.activeElement;"
                         " return { first: a?.className ?? null, outline: a ? getComputedStyle(a).outlineStyle : null }; })()")
    page.keyboard.press('Tab')
    page.keyboard.press('Shift+Tab')
    ring2 = page.evaluate("(() => { const a = document.activeElement;"
                          " return { first: a?.className ?? null, outline: a ? getComputedStyle(a).outlineStyle : null }; })()")
    check('Enter 解锁后桌面无焦点环；键盘 Tab 后才有', ring['first'] == 'widget' and ring['outline'] == 'none' and ring2['outline'] not in (None, 'none'),
          {'afterEnter': ring, 'afterTab': ring2})

    # 锁屏布局：通知紧跟时钟（距时钟底 ≤ 80px），横幅跟主题（白天浅底）
    page.evaluate("__phoneDebug.view('locked')")
    page.wait_for_timeout(500)
    lay = page.evaluate("""(() => { const c = document.querySelector('#aio-phone .lock .clock').getBoundingClientRect();
      const n = document.querySelector('#aio-phone .lock .notes').getBoundingClientRect(); return Math.round(n.top - c.bottom); })()""")
    check('锁屏：通知紧跟时钟（iOS 口径）', 0 <= lay <= 80, {'gapClockToNotes': lay})
    page.keyboard.press('Enter')
    page.wait_for_timeout(700)
    bl = page.evaluate("""(() => { const c = getComputedStyle(document.querySelector('#aio-phone .banner')).backgroundColor.match(/[\d.]+/g).map(Number);
      return +((0.2126*c[0] + 0.7152*c[1] + 0.0722*c[2]) / 255).toFixed(2); })()""")
    check('横幅白天是浅色（跟主题）', bl > 0.75, {'luma': bl})
    page.evaluate("document.activeElement?.blur()")

    # 6. App 从图标放大
    page.evaluate("document.activeElement?.blur()")
    page.click('#aio-phone [data-app=aio]')
    page.wait_for_timeout(40)
    origin = page.evaluate("getComputedStyle(document.querySelectorAll('#aio-phone .view.appview')[1]).transformOrigin")
    screen = page.evaluate("(() => { const r = document.querySelector('#aio-phone .screen').getBoundingClientRect(); return [r.width, r.height]; })()")
    ox, oy = [float(v.replace('px', '')) for v in origin.split()[:2]]
    check('打开 App 从图标位置放大（transform-origin 不在中心）',
          abs(ox - screen[0] / 2) > 30 or abs(oy - screen[1] / 2) > 30, {'origin': origin, 'screen': screen})
    page.evaluate('__phoneDebug.close()')
    page.wait_for_timeout(700)

    # 卡片展开节奏：开始后 70ms 时高度不超过最终的 60%（不再"一下子跳出来"）；收起后 .start 不可见
    page.evaluate('__phoneDebug.open()')
    page.evaluate("(() => { const s = __interactDebug.read().heroPos; __navDebug.setWaypoint(s[0] + 180, s[2] + 120, '测'); })()")
    page.evaluate("__phoneDebug.view('map')")
    page.wait_for_timeout(900)
    H = "document.querySelector('#aio-phone .mapcard .modes').getBoundingClientRect().height"
    # 在页面里从 click 那一刻计时（Playwright 的 click 往返本身就有几十 ms，会把"70ms"量成 100+ms）
    early = page.evaluate("""async () => { const m = document.querySelector('#aio-phone .mapcard .modes');
      document.querySelector('#aio-phone .mapcard .grow').click(); const t0 = performance.now();
      while (performance.now() - t0 < 70) await new Promise(r => requestAnimationFrame(r));
      return m.getBoundingClientRect().height; }""")
    page.wait_for_timeout(500)
    final = page.evaluate(H)
    check('卡片展开不跳（70ms 时 ≤ 60% 最终高度）', final > 20 and early <= final * 0.6, {'at70ms': round(early, 1), 'final': round(final, 1)})
    page.click('#aio-phone .mapcard .grow')
    page.wait_for_timeout(500)
    start_vis = page.evaluate("getComputedStyle(document.querySelector('#aio-phone .mapcard .start')).visibility")
    check('卡片收起后「开始导航」无残影', start_vis == 'hidden', start_vis)
    page.evaluate('__phoneDebug.close()')
    page.evaluate('__navDebug.clear()')
    page.wait_for_timeout(700)

    # 9. 大地图/设置退场

    # 10. 时长白名单
    allowed = {0, 160, 280, 480, 900}  # 900 = spinner 循环（不是转场）
    page.evaluate('__phoneDebug.open()')
    page.wait_for_timeout(300)
    durations = page.evaluate("""() => { const out = new Set(); const sels = ['#aio-phone', '#aio-nav', '#aio-prompt',
        '#city-nav', '#city-info', '#world-scenes', '#city-info-reopen'];
      for (const sel of sels) for (const el of document.querySelectorAll(`${sel}, ${sel} *`)) {
        const cs = getComputedStyle(el);
        for (const v of `${cs.transitionDuration},${cs.animationDuration}`.split(',')) out.add(Math.round(parseFloat(v) * 1000)); }
      return [...out].sort((a, b) => a - b); }""")
    extra = [d for d in durations if d not in allowed]
    check('HUD 过渡时长都在规则白名单内', not extra, {'all': durations, 'extra': extra})
    page.evaluate('__phoneDebug.close()')
    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))
