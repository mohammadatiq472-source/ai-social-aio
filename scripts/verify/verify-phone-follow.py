"""顶部导航跟随条（#aio-follow）验收（2026-11-25）。

被判对象：`world/src/city/ui/follow.ts` 的 `FollowBar`。runtime 的挂载由 Lead 做，所以脚本自己
`import('/src/city/ui/follow.ts')` 挂一条（已有就复用），并用 `setInterval` 喂 `tick()`——
真实环境里 tick 由 runtime 每帧调，这里定时器等价。

host 用现成的调试口拼：`__navDebug.read().waypoint`（终点）与 `__interactDebug.read().heroPos`
（玩家）；路线用 [挂载时玩家位置, 东 40m 的拐点, 终点] 模拟一条折线（真实 Dijkstra 路线由 Lead 转接）。

断言：
 1. 挂载后默认隐藏（data-on=false）；
 2. 设航点 + 派发 navigate 事件 → 显示、文字含「剩余」「米」「分钟」；
 3. 新手引导卡片出现时条子下移到 引导卡片底边 + 12px（量真实高度，T-003；不叠字）；
 4. `__cityTeleport` 到终点旁 → 「已到达」；2.5s 后自动隐藏，航点仍在；
 5. 再进导航后点「结束」→ 隐藏，航点仍在；
 6. 手机打开时隐藏、关闭后恢复；
 7. 零 pageerror。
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
OUT = ROOT / 'tmp' / 'phone-follow'
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


MOUNT = """
async () => {
  // Lead 在 runtime 挂过就用它的（tick 已由 runtime 每帧调）；否则脚本自己挂一条。
  if (document.getElementById('aio-follow') && window.__followDebug?.read) {
    clearInterval(window.__followTimer);
    window.__followTimer = null;
    return { mount: 'runtime', ...window.__followDebug.read() };
  }
  if (window.__followBar) { window.__followBar.dispose(); clearInterval(window.__followTimer); }
  const mod = await import('/src/city/ui/follow.ts');
  const hero = window.__interactDebug.read().heroPos;
  const anchor = { x: hero[0], z: hero[2] };
  const host = {
    player: () => { const h = window.__interactDebug.read().heroPos; return { x: h[0], z: h[2] }; },
    route: () => {
      const wp = window.__navDebug.read().waypoint;
      if (!wp) return null;
      return {
        points: [anchor, { x: anchor.x + 40, z: anchor.z }, { x: wp.x, z: wp.z }],
        target: { x: wp.x, z: wp.z, label: wp.label || '目的地' },
      };
    },
  };
  const bar = new mod.FollowBar(host);
  bar.mount();
  window.__followBar = bar;
  window.__followTimer = setInterval(() => bar.tick(), 50);
  window.__followDebug = { read: () => bar.state };
  return bar.state;
}
"""


def bar(page):
    return page.evaluate('__followDebug.read()')


def shown(page):
    return page.evaluate("document.getElementById('aio-follow')?.dataset.on === 'true'")


def text(page):
    return page.evaluate("document.getElementById('aio-follow')?.querySelector('.text')?.textContent ?? ''")


def opacity(page):
    return page.evaluate("parseFloat(getComputedStyle(document.getElementById('aio-follow')).opacity)")


def navigate(page):
    page.evaluate("window.dispatchEvent(new CustomEvent('aio-hud', { detail: { type: 'navigate', active: true } }))")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&time=day', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__navDebug && window.__interactDebug && window.__phoneDebug', timeout=120000)
    page.wait_for_timeout(1500)

    # 1. 挂载（默认隐藏）
    st = page.evaluate(MOUNT)
    page.wait_for_timeout(250)
    check('挂载后默认隐藏', st['active'] is False and shown(page) is False, st)

    # 2. 设航点 + navigate
    hero = page.evaluate('__interactDebug.read().heroPos')
    page.evaluate(f"__navDebug.setWaypoint({hero[0] + 220}, {hero[2] + 20}, '测试终点')")
    page.wait_for_timeout(200)
    navigate(page)
    page.wait_for_timeout(600)
    t = text(page)
    check('派发 navigate 后显示', shown(page) and opacity(page) > 0.9, {'opacity': opacity(page)})
    check('文字含「剩余」「米」「分钟」', '剩余' in t and '米' in t and '分钟' in t, t)
    page.screenshot(path=str(OUT / 'follow-visible.png'))

    # 3. 引导卡片出现 → 下移到引导卡片底边 + 12px（T-003 起不再写死 86px）
    page.evaluate('__onboardingDebug.restart()')
    page.wait_for_timeout(500)
    top = page.evaluate("document.getElementById('aio-follow').style.top")
    ob_bottom = page.evaluate("document.querySelector('#aio-onboarding')?.getBoundingClientRect().bottom ?? 0")
    check('引导卡片显示时下移到卡片底边 + 12px', abs(float(top.replace('px', '')) - (ob_bottom + 12)) <= 2, {'top': top, 'onboardingBottom': ob_bottom})
    # T-003 新增：量真实底边，导航条与引导卡片矩形不相交（不叠字）
    rects = page.evaluate("""() => {
      const f = document.getElementById('aio-follow').getBoundingClientRect();
      const o = document.querySelector('#aio-onboarding[data-on="true"]')?.getBoundingClientRect();
      return o ? { follow: [f.top, f.bottom], onboarding: [o.top, o.bottom], shown: document.getElementById('aio-follow').dataset.on } : null;
    }""")
    no_overlap = bool(rects) and (rects['follow'][0] >= rects['onboarding'][1] or rects['follow'][1] <= rects['onboarding'][0])
    check('引导显示时导航条与引导卡片矩形不相交', no_overlap and rects['shown'] == 'true', rects)
    page.evaluate('__onboardingDebug.finish()')
    page.wait_for_timeout(500)
    top2 = page.evaluate("document.getElementById('aio-follow').style.top")
    check('引导结束后回到默认位置', top2 == '', {'top': top2})

    # 4. 到达：传送到终点旁 → 「已到达」→ 2.5s 后隐藏（航点仍在）
    wp = page.evaluate('__navDebug.read().waypoint')
    page.evaluate(f'__cityTeleport({wp["x"]}, {wp["z"]})')
    page.wait_for_timeout(700)
    ta = text(page)
    check('到终点旁显示「已到达」', shown(page) and ta.startswith('已到达'), {'text': ta})
    page.wait_for_timeout(2600)
    check('「已到达」2.5s 后自动隐藏', shown(page) is False, bar(page))
    check('到达后航点保留', page.evaluate('__navDebug.read().waypoint') is not None)

    # 回到起点再进导航（否则人还站在终点旁，一 navigate 就「已到达」）
    page.evaluate(f'__cityTeleport({hero[0]}, {hero[2]})')
    page.wait_for_timeout(400)

    # 5. 再进导航 → 点「结束」：隐藏、航点保留
    navigate(page)
    page.wait_for_timeout(600)
    check('再次 navigate 后重新显示', shown(page))
    page.click('#aio-follow .end')
    page.wait_for_timeout(500)
    check('点「结束」后隐藏', shown(page) is False, bar(page))
    check('「结束」不清航点', page.evaluate('__navDebug.read().waypoint') is not None)

    # 6. 手机打开时隐藏、关闭后恢复
    navigate(page)
    page.wait_for_timeout(500)
    page.keyboard.press('v')
    page.wait_for_timeout(900)
    phone_open = page.evaluate('__phoneDebug.read().open')
    check('手机打开时隐藏', phone_open is True and shown(page) is False, {'phoneOpen': phone_open})
    page.keyboard.press('v')
    page.wait_for_timeout(900)
    closed = page.evaluate('__phoneDebug.read().open') is False
    check('关手机后恢复显示', closed and shown(page), {'phoneOpen': not closed, 'shown': shown(page)})

    # 7. 真实手机「开始导航」→ 条子出现（phone.ts 那一行 emitHud 的接线）
    page.keyboard.press('Tab')
    page.wait_for_timeout(900)
    if not page.locator('#aio-phone .mapcard .start').is_visible():
        page.click('#aio-phone .mapcard .grow')
        page.wait_for_timeout(400)
    page.click('#aio-phone .mapcard .start')
    page.wait_for_timeout(1000)
    check('手机点「开始导航」收起手机且条子出现',
          page.evaluate('__phoneDebug.read().open') is False and shown(page),
          {'phoneOpen': page.evaluate('__phoneDebug.read().open'), 'shown': shown(page)})

    # 8. T-003 真实路线：Tab 开手机地图 → 搜「平安财险」→ Enter → 展开 → 开始导航
    page.keyboard.press('Tab')
    page.wait_for_timeout(900)
    if not page.locator('#aio-phone .search').is_visible():
        page.click('#aio-phone .mapcard .grow')
        page.wait_for_timeout(400)
    page.locator('#aio-phone .search').fill('平安财险')
    page.wait_for_timeout(300)
    page.locator('#aio-phone .search').press('Enter')
    page.wait_for_timeout(500)
    if not page.locator('#aio-phone .mapcard .start').is_visible():
        page.click('#aio-phone .mapcard .grow')
        page.wait_for_timeout(400)
    page.click('#aio-phone .mapcard .start')
    page.wait_for_timeout(900)
    route = page.evaluate('__followDebug.read()')
    real_text = text(page)
    check('真实路线：方向为 left/right/straight', route['dir'] in ('left', 'right', 'straight'), {'dir': route['dir'], 'text': real_text})
    check('真实路线：剩余 > 100 米', route['remaining'] > 100, {'remaining': route['remaining']})
    check('真实路线：提示文字含「米」', '米' in real_text, real_text)

    # 9. T-006 马上拐 / 已转弯：受控 L 形路线（东 100m 后右转南 100m），玩家放在转角前 15m。
    #    真实路线的转角位置由 Dijkstra 决定、无法在验收里精确定位，所以这里用独立 FollowBar 实例
    #    验 DOM 行为；验收结束 dispose，不影响 runtime 挂的那一条。
    ctl = page.evaluate("""() => {
      const h = window.__interactDebug.read().heroPos;
      return { x: h[0], z: h[2] };
    }""")
    page.evaluate("""async ({ x, z }) => {
      // 同 id 的条子已被 runtime 挂着，FollowBar.mount() 会直接返回；先移走 runtime 那条。
      // 本段是脚本最后的功能段，之后只剩 pageerror 检查，不再读 __followDebug。
      clearInterval(window.__followTimer);
      window.__followBar?.dispose?.();
      document.getElementById('aio-follow')?.remove();
      const mod = await import('/src/city/ui/follow.ts');
      const route = {
        points: [{ x, z }, { x: x + 100, z }, { x: x + 100, z: z + 100 }],
        target: { x: x + 100, z: z + 100, label: '转角验收' },
      };
      const host = { player: () => window.__turnProbe.p, route: () => route };
      window.__turnProbe = { p: { x: x + 85, z } };
      const bar = new mod.FollowBar(host);
      bar.mount();
      window.__turnBar = bar;
      window.__turnTimer = setInterval(() => bar.tick(), 50);
      window.dispatchEvent(new CustomEvent('aio-hud', { detail: { type: 'navigate', active: true } }));
    }""", ctl)
    page.wait_for_timeout(700)
    imm = page.evaluate("""() => {
      const st = window.__turnBar.state;
      const el = window.__turnBar.root;
      return { imminent: el.dataset.imminent, state_imminent: st.imminent, dir: st.dir, distance: Math.round(st.distance) };
    }""")
    check('离转角 15m：胶囊 data-imminent=true（accent 高亮）', imm['imminent'] == 'true' and imm['state_imminent'] is True, imm)

    # 越过转角：玩家走到南段上 → 出现「✓ 已转弯」，1 秒后换回下一段
    # 小步走过转角（每步 2m、每步等 260ms 让节流过去），模拟真实行走，不一次跳过去
    flash = ''
    for step in range(12):
        page.evaluate("""() => { const p = window.__turnProbe.p; window.__turnProbe.p = { x: p.x + 2, z: p.z }; }""")
        page.wait_for_timeout(260)
        t = page.evaluate("() => window.__turnBar.root.querySelector('.text').textContent")
        if '已转弯' in t:
            flash = t
            break
    flash = flash or t
    check('越过转角：文字出现「✓ 已转弯」', '已转弯' in flash, flash)
    page.wait_for_timeout(1400)
    after = page.evaluate("() => window.__turnBar.root.querySelector('.text').textContent")
    check('1 秒后「已转弯」换回下一段提示', '已转弯' not in after and after != '', after)
    page.evaluate("() => { clearInterval(window.__turnTimer); window.__turnBar?.dispose(); }")

    check('零 pageerror', not errors, errors[:2])
    browser.close()

print(json.dumps({'passed': sum(results), 'total': len(results)}, ensure_ascii=False))