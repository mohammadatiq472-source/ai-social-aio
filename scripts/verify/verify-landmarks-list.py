"""「21 栋地标」视图验收：地标必须在城市导航里能逐条核对，并且「前往」真的到楼外。

判据（全部来自页面，不读实现内部）：
1. `#city-nav-landmarks` 可用后，地标视图的行数 = `assets/city/<scene>/landmarks.json` 的条数；
2. 每行文本含核验名与高度（`NNNm`）；
3. 汇总句含「共 21 栋 … 其中本场景 N 栋」（两场景合计由本脚本打印，=21 才算对得上口径）；
4. 点某一行「前往」后 heroPos 位移 > 100m；
5. 切回导航后原下拉仍可用（选项数 = `__worldDebug.explorer.entries` 条数）；
6. 零 pageerror。参考图缺失（`assets/city/reference/` 是 gitignore 的）不算失败：
   缩略图要么加载成功、要么被 onerror 隐藏，只报告计数。

用法（仓库根目录，dev 在 5203）：
    python scripts/verify/verify-landmarks-list.py --url http://127.0.0.1:5203/
    python scripts/verify/verify-landmarks-list.py --scenes futian,nanshan
"""

import argparse
import json
import re
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5203/')
parser.add_argument('--scenes', default='futian,nanshan')
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/landmarks')
args = parser.parse_args()
args.shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

results = []


def check(name, ok, detail=None):
    results.append({'name': name, 'ok': bool(ok), 'detail': detail})
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def expected_landmarks(scene):
    path = WORLD / 'assets/city' / scene / 'landmarks.json'
    payload = json.loads(path.read_text(encoding='utf-8'))
    return payload


def hero_pos(page):
    return page.evaluate('__interactDebug.read().heroPos')


scenes = [s.strip() for s in args.scenes.split(',') if s.strip()]
expected = {scene: expected_landmarks(scene) for scene in scenes}
counts = {scene: len(expected[scene]['landmarks']) for scene in scenes}

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])
    for scene in scenes:
        print(f'\n[{scene}]')
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'{args.url}?scene={scene}&debug=1', wait_until='networkidle', timeout=90000)
        page.wait_for_function('window.__worldDebug?.explorer', timeout=120000)
        # 地标清单是 explorer 挂载后异步 fetch 的：慢渲染机器上要等它真的可用（宽超时）。
        try:
            page.wait_for_function(
                "() => { const b = document.querySelector('#city-nav-landmarks'); return b && !b.disabled; }",
                timeout=90000)
        except Exception:  # noqa: BLE001 - 超时按失败继续断言，把真实状态打出来
            pass
        page.wait_for_timeout(3000)

        toggle = page.evaluate("""() => {
          const b = document.querySelector('#city-nav-landmarks');
          return b ? { present: true, disabled: b.disabled, text: b.textContent } : { present: false };
        }""")
        check(f'{scene}: 有「地标」视图按钮且可用', toggle['present'] and not toggle['disabled'], toggle)
        if not toggle['present'] or toggle['disabled']:
            check(f'{scene}: 零 pageerror', not errors, errors[:2])
            page.close()
            continue

        page.click('#city-nav-landmarks')
        page.wait_for_timeout(600)
        snapshot = page.evaluate("""() => {
          const list = document.querySelector('#city-nav-landmark-list');
          const visible = list && list.style.display !== 'none' && list.getBoundingClientRect().height > 0;
          const rows = list ? [...list.querySelectorAll('.city-landmark-row')] : [];
          return {
            visible: !!visible,
            summary: (list?.querySelector('.city-nav-hint')?.textContent ?? '').trim(),
            rows: rows.map(row => {
              const img = row.querySelector('img');
              return {
                name: row.dataset.landmark ?? '',
                text: (row.innerText ?? '').replace(/\\s*\\n\\s*/g, ' | ').trim(),
                hasGo: !!row.querySelector('.city-landmark-go'),
                thumb: img ? (img.style.display === 'none' || img.naturalWidth === 0 ? 'missing' : 'loaded') : 'none',
              };
            }),
          };
        }""")
        check(f'{scene}: 地标列表展开', snapshot['visible'], {'rows': len(snapshot['rows'])})
        check(f'{scene}: 条目数 = landmarks.json 条数', len(snapshot['rows']) == counts[scene],
              {'rows': len(snapshot['rows']), 'expected': counts[scene]})

        names_ok = all(row['name'] for row in snapshot['rows'])
        check(f'{scene}: 每行有名字', names_ok,
              [row['name'] for row in snapshot['rows'] if not row['name']][:3] or 'ok')
        heights_ok = all(re.search(r'\d+m', row['text']) for row in snapshot['rows'])
        check(f'{scene}: 每行有高度', heights_ok,
              [row['text'] for row in snapshot['rows'] if not re.search(r'\d+m', row['text'])][:3] or 'ok')
        check(f'{scene}: 每行有「前往」', all(row['hasGo'] for row in snapshot['rows']))

        total = expected[scene].get('total')
        summary_ok = '共' in snapshot['summary'] and f'共 {total} 栋' in snapshot['summary'] \
            and f'本场景 {counts[scene]} 栋' in snapshot['summary']
        check(f'{scene}: 汇总句（共 21 栋 / 本场景 N 栋）', summary_ok, snapshot['summary'][:120])

        thumbs = {}
        for row in snapshot['rows']:
            thumbs[row['thumb']] = thumbs.get(row['thumb'], 0) + 1
        print(f"  -- 缩略图：{thumbs}（reference/ 是 gitignore 的，missing 属正常）", flush=True)

        # 「前往」：挑一行地面条目里离当前位置最远的（位移最容易 >100m，不靠巧合）。
        here = hero_pos(page)
        centers = {item['name']: item['center'] for item in expected[scene]['landmarks']}
        ground = [index for index, row in enumerate(snapshot['rows'])
                  if '地面传送' in row['text'] and row['name'] in centers]
        if not ground:
            check(f'{scene}: 有地面地标条目', False)
        else:
            index = max(ground, key=lambda i: (centers[snapshot['rows'][i]['name']][0] - here[0]) ** 2
                        + (centers[snapshot['rows'][i]['name']][1] - here[2]) ** 2)
            before = hero_pos(page)
            page.evaluate("(i) => document.querySelectorAll('#city-nav-landmark-list .city-landmark-row')[i]"
                          ".querySelector('.city-landmark-go').click()", index)
            try:
                page.wait_for_function(
                    '([x, z]) => { const p = __interactDebug.read().heroPos;'
                    ' return ((p[0] - x) ** 2 + (p[2] - z) ** 2) ** 0.5 > 100; }',
                    arg=[before[0], before[2]], timeout=25000)
            except Exception:  # noqa: BLE001 - 超时用真实位移上报
                pass
            after = hero_pos(page)
            moved = ((after[0] - before[0]) ** 2 + (after[2] - before[2]) ** 2) ** 0.5
            check(f'{scene}: 「前往」后位移 >100m（{snapshot["rows"][index]["name"]}）', moved > 100,
                  {'from': [round(v, 1) for v in before], 'to': [round(v, 1) for v in after],
                   'moved': round(moved, 1)})
            page.screenshot(path=str(args.shots / f'{scene}-landmarks.png'))

        # 切回导航：原下拉必须还在（地标视图不能抢走它）。
        page.click('#city-nav-landmarks')
        page.wait_for_timeout(400)
        nav = page.evaluate("""() => {
          const select = document.querySelector('#city-nav-select');
          const options = select ? [...select.querySelectorAll('option')] : [];
          const entries = __worldDebug.explorer.entries;
          const list = document.querySelector('#city-nav-landmark-list');
          return {
            selectVisible: !!select && select.offsetParent !== null && select.getBoundingClientRect().height > 0,
            options: options.length, entries: entries.length,
            listHidden: !list || list.style.display === 'none',
          };
        }""")
        check(f'{scene}: 切回后下拉导航可用（选项数一致）',
              nav['selectVisible'] and nav['options'] == nav['entries'] and nav['listHidden'], nav)

        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()
    browser.close()

by_scene = ', '.join(f'{scene}={count}' for scene, count in counts.items())
print(f'\n两场景地标条目：{by_scene}，合计 {sum(counts.values())}'
      f'{"（= 21，符合口径）" if sum(counts.values()) == 21 else "（≠ 21，核验清单口径变了）"}')

failed = [item for item in results if not item['ok']]
print(f'ok {len(results) - len(failed)}/{len(results)}')
print(json.dumps({'results': results}, ensure_ascii=False, indent=2))
raise SystemExit(1 if failed else 0)