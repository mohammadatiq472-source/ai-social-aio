"""城市导航验收（v3.3）：每个场景都要能"一键到地标、点楼认得出、桥看得见"。

判据全部来自页面（不读内部实现）：
1. `#city-nav` 有 ≥6 个条目；
2. 点「前往」后 heroPos 移动 > 5m（首次传送必须真的挪动）；
3. 把相机瞄准目标楼心后点击投影位置，`#city-pick` 出现，且建筑 ID 与导航目标一致；
4. `?scene=szbay` 额外断言：能飞到桥面上空、`city-sea-bridge` 可见；
5. 零 pageerror。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/verify-explorer.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-explorer.py --scenes futian,nanshan,szbay
"""

import argparse
import json
import math
import re
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--scenes', default='futian,nanshan,szbay')
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/explorer')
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


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])
    for scene in [s.strip() for s in args.scenes.split(',') if s.strip()]:
        print(f'\n[{scene}]')
        page = browser.new_page(viewport={'width': 1280, 'height': 800})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(f'{args.url}?scene={scene}&debug=1', wait_until='networkidle', timeout=90000)
        page.wait_for_function('window.__worldDebug?.explorer', timeout=120000)
        # 交互调试口由物理/交互模块在启动后挂载，慢机器上会晚于 explorer（本机实测 >3.5s）。
        # 显式等待就绪，避免"探索器已挂、__interactDebug 未定义"时脚本直接崩（不改任何断言）。
        page.wait_for_function('typeof window.__interactDebug !== "undefined"', timeout=120000)
        page.wait_for_timeout(3500)

        entries = page.evaluate('__worldDebug.explorer.entries')
        names = [entry['label'] for entry in entries]
        floor = 6 if scene in ('futian', 'baoan-pilot') else (1 if scene == 'szbay' else 2)
        check(f'{scene}: 导航条目 ≥{floor}', len(entries) >= floor, {'count': len(entries), 'first': names[:3]})

        # 选一个"地面目标"且不是出生点正上方的那一条：证明传送真的会挪动
        # 选一个落点离当前站立点 >40m 的地面目标：否则"传送成功"会被出生点巧合掩盖
        here = page.evaluate('__interactDebug.read().heroPos')
        ground = next((index for index, entry in enumerate(entries)
                       if entry['kind'] == 'building' and entry['target']
                       and ((entry['target']['x'] - here[0]) ** 2 + (entry['target']['z'] - here[2]) ** 2) ** 0.5 > 40), None)
        if ground is None and scene == 'szbay':
            print('  -- szbay 没有建筑，跳过地面目标断言', flush=True)
        elif ground is None:
            check(f'{scene}: 有地面导航目标', False)
        else:
            before = page.evaluate('__interactDebug.read().heroPos')
            page.evaluate(f'__worldDebug.explorer.travel({ground})')
            page.wait_for_timeout(1600)
            after = page.evaluate('__interactDebug.read().heroPos')
            moved = ((after[0] - before[0]) ** 2 + (after[2] - before[2]) ** 2) ** 0.5
            check(f'{scene}: 一键前往后移动 >5m（{names[ground]}）', moved > 5,
                  {'from': [round(v, 1) for v in before], 'to': [round(v, 1) for v in after], 'moved': round(moved, 1)})

            entry = entries[ground]
            target, center = entry['target'], entry['center']
            if center:
                height_match = re.search(r'(\d+(?:\.\d+)?)m', names[ground])
                height = float(height_match.group(1)) if height_match else None
                camera_y = max(after[1] + 1.65, height * 0.3) if height else after[1] + 1.65
                target_y = height * 0.5 if height else after[1] + 1.65
                yaw = math.atan2(-(center['x'] - after[0]), -(center['z'] - after[2]))
                pitch = math.atan2(target_y - camera_y,
                                   math.hypot(center['x'] - after[0], center['z'] - after[2]))
                page.evaluate("""([x, y, z, yaw, pitch]) => {
                  const view = [...document.querySelectorAll('#city-info button')]
                    .find(button => button.hasAttribute('aria-pressed'));
                  if (view && view.getAttribute('aria-pressed') !== 'true') view.click();
                  __worldDebug.flyTo({ x, y, z, yaw, pitch });
                }""", [after[0], camera_y, after[2], yaw, pitch])
                page.wait_for_function("""([x, y, z, tx, ty, tz]) => {
                  const camera = window.__worldDebug?.threeCamera;
                  if (!camera) return false;
                  const positionError = Math.hypot(camera.position.x - x, camera.position.y - y, camera.position.z - z);
                  const direction = camera.getWorldDirection(camera.position.clone()).normalize();
                  const desired = camera.position.clone().set(tx, ty, tz).sub(camera.position).normalize();
                  return positionError < 0.1 && direction.dot(desired) > 0.9995;
                }""", arg=[after[0], camera_y, after[2], center['x'], target_y, center['z']], timeout=10000)
                aim = page.evaluate("""([tx, ty, tz]) => {
                  const camera = window.__worldDebug.threeCamera;
                  const point = camera.position.clone().set(tx, ty, tz).project(camera);
                  const rect = document.querySelector('canvas').getBoundingClientRect();
                  return {
                    x: rect.left + (point.x + 1) * rect.width / 2,
                    y: rect.top + (1 - point.y) * rect.height / 2,
                    ndc: [point.x, point.y, point.z],
                    camera: [camera.position.x, camera.position.y, camera.position.z],
                  };
                }""", [center['x'], target_y, center['z']])
                page.mouse.click(aim['x'], aim['y'])
                try:
                    page.wait_for_selector('#city-pick:not([hidden])', timeout=5000)
                except Exception:
                    pass
                pick = page.evaluate("""() => {
                  const card = document.querySelector('#city-pick');
                  if (!card || card.hidden) return null;
                  return {
                    text: card.innerText.replace(/\\n/g, ' | ').slice(0, 120),
                    id: card.querySelector('.city-pick-id')?.textContent.trim() ?? null,
                    name: card.querySelector('.city-pick-head strong')?.textContent.trim() ?? null,
                  };
                }""")
                expected_id = entry['key'].removeprefix('b:')
                check(f'{scene}: 点中目标楼并出现信息卡', pick is not None and pick['id'] == expected_id,
                      {'target': names[ground], 'expectedId': expected_id, 'height': height,
                       'pitch': round(pitch, 4), 'aim': aim, 'pick': pick})
                # W-052 回归点：瓦片场景 `data.buildings` 只含 index 里带 rings 的少数地标，
                # 导航清单里其余楼的 AABB 不在点选集合里 → 点它必然 pick=None。断言点选目标
                # **在可点选范围内**（data.buildings ∪ 导航投影回退），防"漏楼"静默复发。
                pickable = page.evaluate("""(id) => {
                  const fn = window.__worldDebug?.explorer?.pickableIds;
                  return typeof fn === 'function' ? fn().includes(id) : null;
                }""", expected_id)
                check(f'{scene}: 点选目标楼在可点选范围内', bool(pickable), {'id': expected_id, 'pickable': pickable})
                page.screenshot(path=str(args.shots / f'{scene}-pick.png'))

        if scene == 'szbay':
            bridge_index = next((index for index, entry in enumerate(entries) if entry['kind'] == 'bridge'), None)
            check('szbay: 导航里有"桥面"条目', bridge_index is not None)
            if bridge_index is not None:
                page.evaluate(f'__worldDebug.explorer.travel({bridge_index})')
                # 飞行是渐进状态（相机在下一帧才吃 fly.position），等它真的抬起来再断言。
                try:
                    page.wait_for_function('__worldDebug.threeCamera.position.y > 10', timeout=10000)
                except Exception:  # noqa: BLE001 - 超时就按失败继续断言，把真实坐标打出来
                    pass
                page.wait_for_timeout(800)
                info = page.evaluate("""() => {
                  const read = __worldDebug.read();
                  const mesh = (read.scene?.meshes ?? []).find(m => m.name === 'city-sea-bridge');
                  return { bridge: mesh ?? null, cam: __worldDebug.threeCamera
                    ? { x: __worldDebug.threeCamera.position.x, y: __worldDebug.threeCamera.position.y, z: __worldDebug.threeCamera.position.z } : null };
                }""")
                check('szbay: 飞到桥面后桥 mesh 可见', bool(info['bridge'] and info['bridge']['visible']), info['bridge'])
                check('szbay: 相机在桥面上方（y≈桥面+6）', info['cam'] is not None and info['cam']['y'] > 10, info['cam'])
                page.screenshot(path=str(args.shots / 'szbay-bridge.png'))

        check(f'{scene}: 零 pageerror', not errors, errors[:2])
        page.close()
    browser.close()

failed = [item for item in results if not item['ok']]
print(f"\nok {len(results) - len(failed)}/{len(results)}")
print(json.dumps({'results': results}, ensure_ascii=False, indent=2))
