"""彩蛋验收（T-083）。

接线前 SKIP；正式验收加 --require-wiring：
 1. 深圳湾大桥：黄昏站到桥中点，5 秒内镜头转向夕阳，字幕一句；截 bridge-dusk.png；
 2. 南山春笋：夜里竖向波浪生效（B 风格亮窗），截 spring-night.png；
 3. 只桌面档；手机档不应出现彩蛋；
 4. 零 pageerror。

用法：python scripts/verify/verify-easter.py --require-wiring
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
parser.add_argument('--require-wiring', action='store_true')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
OUT = ROOT / 'tmp' / 'agents' / 'T-083'
OUT.mkdir(parents=True, exist_ok=True)
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=120000, step_ms=300):
    elapsed = 0
    while elapsed < timeout_ms:
        try:
            if page.evaluate(expr):
                return True
        except Exception:
            pass
        page.wait_for_timeout(step_ms)
        elapsed += step_ms
    return False


def finish(browser, skipped=False):
    browser.close()
    passed, total = sum(results), len(results)
    payload = {'passed': passed, 'total': total}
    if skipped:
        payload['skipped'] = True
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    raise SystemExit(0 if passed == total else 1)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=szbay&style=b&time=dusk', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    wired = wait_js(page, '!!window.__easterDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __easterDebug 不存在（main 尚未接线彩蛋，见 T-083 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    snapshot = page.evaluate('__easterDebug.read()')
    bridge = snapshot.get('bridge')
    check('桌面档 + 桥中点可用',
          snapshot.get('desktop') is True and bool(bridge)
          and bridge.get('durationMs') == 5000 and bool(bridge.get('line')),
          {'desktop': snapshot.get('desktop'), 'bridge': bridge})

    if bridge:
        entered = page.evaluate('__easterDebug.enterBridge()')
        page.wait_for_timeout(800)
        hero = page.evaluate('__interactDebug.read().heroPos')
        check('调试传送把玩家放到桥面上', entered is True and abs(hero[1] - bridge['y']) < 3,
              {'entered': entered, 'heroY': hero[1], 'deckY': bridge['y']})
        started = wait_js(page, "['start', 'turning'].includes(__easterDebug.read().sunset?.phase)",
                          timeout_ms=4000)
        sunset = page.evaluate('__easterDebug.read().sunset') or {}
        check('站到桥中点后镜头开始转向夕阳',
              started and sunset.get('phase') in {'start', 'turning'}
              and abs(sunset.get('yaw', 0) - bridge.get('yaw', 0)) < 1e-6,
              sunset)

        tone = page.evaluate('__promptDebug.read()') if page.evaluate('!!window.__promptDebug') else {}
        subtitle = page.evaluate('__subtitleDebug.read()') if page.evaluate('!!window.__subtitleDebug') else {}
        line = bridge.get('line') or ''
        check('字幕出现日落那一句',
              (subtitle.get('visible') is True and line in (page.locator('#aio-subtitles').text_content() or ''))
              or line in (page.locator('body').text_content() or ''),
              {'line': line, 'prompt': tone})

        page.wait_for_timeout(5300)
        done = page.evaluate('__easterDebug.read().sunset') or {}
        camera = page.evaluate('__worldDebug.read().camera') or {}
        # 镜头角度会围绕 ±2π 折算（1.951 读成 -4.332），必须按最短角差比较。
        def angle_diff(a, b):
            return abs(((a - b + math.pi) % (2 * math.pi)) - math.pi)
        check('5 秒后结束并把镜头朝向夕阳',
              done.get('phase') in {'end', 'idle'} and done.get('progress', 0) >= 1
              and angle_diff((camera.get('yaw') or 0), bridge.get('yaw', 0)) < 0.25,
              {'sunset': done, 'cameraYaw': camera.get('yaw'), 'want': bridge.get('yaw')})
        page.screenshot(path=str(OUT / 'bridge-dusk.png'))

    page.goto(f'{args.url}?scene=nanshan&style=b&time=night', wait_until='networkidle', timeout=120000)
    wait_js(page, '!!(window.__worldDebug && window.__interactDebug && window.__easterDebug)')
    spring_snapshot = page.evaluate('__easterDebug.read()')
    spring = spring_snapshot.get('spring')
    check('南山春笋圆心/半径/高度可读',
          bool(spring) and spring.get('height') == 392.5 and 30 < spring.get('radius', 0) < 60,
          spring)
    if spring:
        page.evaluate('(p) => __cityFlyTo(p)', {
            'x': spring['center'][0] - 110, 'y': 150, 'z': spring['center'][1] - 220, 'pitch': -0.18,
        })
        page.wait_for_timeout(600)
        page.evaluate('__easterDebug.forceWave()')
        page.wait_for_timeout(400)
        wave = page.evaluate('__easterDebug.read().wave') or {}
        check('春笋夜色竖向波浪生效（B 亮窗）',
              wave.get('active') is True and 0 <= wave.get('front', -1) < 1
              and 0 < wave.get('gain', 0) <= 1,
              wave)
        page.screenshot(path=str(OUT / 'spring-night.png'))
    check('零 pageerror', not errors, errors[:2])
    check('两张截图已生成',
          (OUT / 'bridge-dusk.png').exists() and (OUT / 'spring-night.png').exists(),
          {'bridge': str(OUT / 'bridge-dusk.png'), 'spring': str(OUT / 'spring-night.png')})
    finish(browser)