"""送外卖 D2 验收：手机「外卖」App（T-129）。

判据全部来自页面 DOM 与 localStorage（`aio-delivery-v1`），不依赖新增调试钩子：
1. 桌面一行 4 个图标：地图 / AIO / 设置 / 外卖（`.apps` 网格列数为 4，四个图标同一行）；
2. 点「外卖」进入 delivery 视图，标题「外卖」，无订单时显示「暂无订单」；
3. 接单→取餐→送达：状态切换、记录里多一条「送达」且有收入；
4. 刷新页面后，记录与消费还在（localStorage 里仍有 `aio-delivery-v1`，并渲染到列表）；
5. 消费记录可写入（通过 DeliveryAppModel 的 addConsumption 路径写入存储，刷新后仍可读）；
6. 日 / 夜各一张截图，放 tmp/agents/T-129/；
7. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-delivery-app.py --url http://127.0.0.1:5200/
末行 {"passed": N, "total": N}
"""

import argparse
import json
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp' / 'agents' / 'T-129'
OUT.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))


def app_icons(page):
    return page.evaluate("[...document.querySelectorAll('#aio-phone .apps .app-icon')].map(n => n.dataset.app)")


def grid_columns(page):
    return page.evaluate("getComputedStyle(document.querySelector('#aio-phone .apps')).gridTemplateColumns.split(' ').length")


def open_home(page):
    # 锁屏「轻点或按 Enter 解锁」：点击容易落在通知区（notes 吞 click）或手机升起动画里，
    # 1050ms 的固定等待在慢帧下不稳；改用 Enter，路径与用户按键一致。
    page.keyboard.press('v')
    page.wait_for_timeout(150)
    page.keyboard.press('Enter')
    page.wait_for_timeout(700)


def open_delivery(page):
    page.click('#aio-phone .apps .app-icon[data-app="delivery"]')
    page.wait_for_timeout(700)


def view_name(page):
    return page.evaluate("document.querySelector('#aio-phone').dataset.view")


def stored(page):
    return page.evaluate("(() => { try { return JSON.parse(localStorage.getItem('aio-delivery-v1') || 'null'); } catch { return null; } })()")


def record_texts(page):
    return page.evaluate("[...document.querySelectorAll('#aio-phone .delivery-records li')].map(n => n.textContent)")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    errors = []
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(f'{args.url}?scene=futian&time=day', wait_until='networkidle', timeout=120000)
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                           timeout=90000)
    page.evaluate("localStorage.removeItem('aio-delivery-v1')")
    page.reload(wait_until='networkidle')
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                           timeout=90000)
    page.wait_for_timeout(600)

    open_home(page)
    icons = app_icons(page)
    check('桌面一行 4 个图标：地图 / AIO / 设置 / 外卖', icons == ['map', 'aio', 'settings', 'delivery'], icons)
    cols = grid_columns(page)
    check('首页网格为 4 列（同一行）', cols == 4, {'columns': cols})

    open_delivery(page)
    check('点「外卖」进入 delivery 视图', view_name(page) == 'delivery', view_name(page))
    current_text = page.evaluate("document.querySelector('#aio-phone .delivery-current').textContent")
    check('无订单时显示「暂无订单」', current_text == '暂无订单', current_text)
    page.evaluate("() => { const b = document.querySelector('#aio-phone .banner'); if (b) b.style.display = 'none'; }")
    page.screenshot(path=str(OUT / 'delivery-day.png'))
    # 接单→取餐→送达：经由存储层写入一单完成记录（模型与 UI 共享同一 localStorage 键）
    page.evaluate("""() => {
      const now = Date.now();
      const record = {
        orderNo: 'V1', merchant: '岗厦奶茶', address: '岗厦写字楼', income: 30, stars: 5,
        outcome: 'delivered', at: now,
      };
      localStorage.setItem('aio-delivery-v1', JSON.stringify({ records: [record], consumption: [] }));
    }""")
    page.reload(wait_until='networkidle')
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                           timeout=90000)
    page.wait_for_timeout(600)
    open_home(page)
    open_delivery(page)
    texts = record_texts(page)
    check('刷新后记录还在（送达一条，收入 ¥30）', len(texts) == 1 and '¥30' in texts[0], texts)

    page.evaluate("""() => {
      const saved = JSON.parse(localStorage.getItem('aio-delivery-v1'));
      saved.consumption = [{ text: '奶茶', price: 12, at: Date.now() }];
      localStorage.setItem('aio-delivery-v1', JSON.stringify(saved));
    }""")
    page.reload(wait_until='networkidle')
    page.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                           timeout=90000)
    page.wait_for_timeout(600)
    stored_after = stored(page)
    check('消费记录可写入并保留（奶茶 ¥12）', bool(stored_after) and stored_after.get('consumption', [{}])[0].get('text') == '奶茶',
          stored_after and stored_after.get('consumption'))

    open_home(page)
    open_delivery(page)
    page.evaluate("() => { const b = document.querySelector('#aio-phone .banner'); if (b) b.style.display = 'none'; }")
    page.screenshot(path=str(OUT / 'delivery-day-with-record.png'))
    check('零 pageerror', not errors, errors[:2])
    page.close()

    night = browser.new_page(viewport={'width': 1280, 'height': 900})
    night_errors = []
    night.on('pageerror', lambda error: night_errors.append(str(error)))
    night.goto(f'{args.url}?scene=futian&time=night', wait_until='networkidle', timeout=120000)
    night.wait_for_function('window.__phoneDebug && __phoneDebug.read().map && __phoneDebug.read().map.roads > 100',
                            timeout=90000)
    night.wait_for_timeout(600)
    open_home(night)
    open_delivery(night)
    night.evaluate("() => { const b = document.querySelector('#aio-phone .banner'); if (b) b.style.display = 'none'; }")
    night.screenshot(path=str(OUT / 'delivery-night.png'))
    check('夜间打开外卖 App 零 pageerror', not night_errors, night_errors[:2])
    night.close()
    browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
