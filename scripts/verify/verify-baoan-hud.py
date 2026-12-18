"""宝安 HUD 第一批验收（PR #6 合入后的可复跑门禁）。

判据来自页面，不读内部实现：
1. 只有白名单场景（baoan-pilot）挂 HUD：futian / nanshan 页面上没有 `#ba-hud`，
   且**一个 hud.json 请求都不能发**（白名单的意义就是不给旧街区加 404）；
2. 宝安：片区名（中文 + 英文眉标）、圆形小地图（canvas 真的画了东西）；
3. 出生点旁就有「宝安通委托板」：提示条出现 → F 打开地点卡 → Esc 关闭；
4. H 隐藏/恢复 HUD；
5. 建筑信息卡（`city-pick` 事件）打开时小地图淡出——右上 84px 的地图与 96px 的卡片
   本来就重叠，这是 HUD 避让的合同；
6. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-baoan-hud.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def open_scene(browser, url, scene, wait_ms=6000):
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    requests = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('request', lambda r: requests.append(r.url))
    page.goto(f'{url}?scene={scene}', wait_until='networkidle', timeout=120000)
    page.wait_for_timeout(wait_ms)
    return page, errors, requests


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])

    # ── 白名单：旧街区不挂 HUD、不发 hud.json ──
    for scene in ('futian', 'nanshan'):
        page, errors, requests = open_scene(browser, args.url, scene)
        hud = page.evaluate("Boolean(document.getElementById('ba-hud'))")
        hud_requests = [u for u in requests if 'hud.json' in u]
        check(f'{scene}: 不挂 #ba-hud', not hud, {'hud': hud})
        check(f'{scene}: 零 hud.json 请求', not hud_requests, {'requests': hud_requests[:2]})
        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()

    # ── 宝安：HUD 本体 + 交互 ──
    page, errors, requests = open_scene(browser, args.url, 'baoan-pilot', wait_ms=9000)
    hud_requests = [u for u in requests if 'hud.json' in u]
    check('baoan: 挂 #ba-hud', page.evaluate("Boolean(document.getElementById('ba-hud'))"))
    check('baoan: hud.json 只请求一次', len(hud_requests) == 1, {'count': len(hud_requests)})

    region = page.evaluate("(() => { const e=document.getElementById('ba-region'); return e ? e.textContent : null })()")
    check('baoan: 片区名（中文 + 英文眉标）', bool(region) and '宝安中心区' in region and "BAO'AN" in region.upper(), region)

    minimap = page.evaluate("""(() => {
      const m = document.getElementById('ba-minimap');
      if (!m) return null;
      const c = m.querySelector('canvas');
      const ctx = c.getContext('2d');
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let painted = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) painted += 1;
      return {visible: getComputedStyle(m).opacity !== '0', painted};
    })()""")
    check('baoan: 圆形小地图可见且有绘制内容', bool(minimap) and minimap['visible'] and minimap['painted'] > 1000, minimap)

    tip = page.evaluate("(() => { const t=document.getElementById('ba-tip'); return t ? {hidden:t.hidden, text:t.textContent} : null })()")
    check('baoan: 出生点旁出现互动点提示（委托板）', bool(tip) and not tip['hidden'] and '委托板' in tip['text'], tip)

    page.keyboard.press('f')
    page.wait_for_timeout(400)
    card = page.evaluate("(() => { const c=document.getElementById('ba-card'); return c ? {open:c.open !== false, text:c.textContent} : null })()")
    check('baoan: F 打开地点卡且内容对得上', bool(card) and card['open'] and '宝安通委托板' in card['text'], card)

    page.keyboard.press('Escape')
    page.wait_for_timeout(400)
    card_after = page.evaluate("(() => { const c=document.getElementById('ba-card'); return c ? {open:c.open !== false} : null })()")
    check('baoan: Esc 关闭地点卡', not card_after or not card_after['open'], card_after)

    page.keyboard.press('h')
    page.wait_for_timeout(300)
    hidden = page.evaluate("document.getElementById('ba-hud').dataset.hidden")
    page.keyboard.press('h')
    page.wait_for_timeout(300)
    shown = page.evaluate("document.getElementById('ba-hud').dataset.hidden")
    check('baoan: H 隐藏 / 再按恢复 HUD', hidden == 'true' and shown != 'true', {'hidden': hidden, 'shown': shown})

    # 信息卡打开 → 小地图让位（HUD 只听 `city-pick` 事件；这里验证合同本身）
    page.evaluate("window.dispatchEvent(new CustomEvent('city-pick', { detail: { open: true } }))")
    page.wait_for_timeout(700)
    suppressed = page.evaluate("getComputedStyle(document.getElementById('ba-minimap')).opacity")
    page.evaluate("window.dispatchEvent(new CustomEvent('city-pick', { detail: { open: false } }))")
    page.wait_for_timeout(700)
    restored = page.evaluate("getComputedStyle(document.getElementById('ba-minimap')).opacity")
    check('baoan: 建筑信息卡打开时小地图淡出、关闭后恢复', suppressed == '0' and restored != '0',
          {'suppressed': suppressed, 'restored': restored})

    check('baoan: 零 pageerror', not errors, errors[:2])
    page.close()
    browser.close()

print(json.dumps({'passed': sum(1 for r in results if r), 'total': len(results)}, ensure_ascii=False))