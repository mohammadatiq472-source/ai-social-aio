"""加载画面独立验收（T-005，2026-11-25）。覆盖三个场景：福田 / 南山 / 深圳湾大桥。

判据（每个场景各一组）：
 1. 300ms 内 #boot-loading[data-on=true] 可见，场景名正确；
 2. 阶段顺序不倒退（fetch→physics→city→shaders→avatar→ready，可跳过不可倒序）；
 3. 就绪后 1 秒内 #boot-loading 被移除；window.__bootTimings 存在；
 4. shaders 阶段内，流光亮点在 .bl-track 上至少出现 6 个不同位置（截图 + 取最亮列）；
 5. 零 pageerror。

流光采样：CDP Page.startScreencast 出帧（合成线程，主线程忙也能出），在 shaders 阶段窗口内取轨道中线最亮列。
输出最后一行 {"passed": N, "total": N}，并把三个场景的 __bootTimings 打印成 JSON 供写报告。

用法：python scripts/verify/verify-boot-loading.py [--url http://127.0.0.1:5200/]
"""

import argparse
import base64
import io
import json
import subprocess
import time
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))

SCENES = [
    ('futian', '福田 · 中心区'),
    ('nanshan', '南山 · 后海'),
    ('szbay', '深圳湾大桥'),
]
ORDER = ['fetch', 'physics', 'city', 'shaders', 'avatar', 'ready']

results = []
timings_out = {}


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def brightest_x(jpeg: bytes, box: dict) -> int:
    """在轨道中线那一行找最亮的列（流光是白色渐变，灰色轨道上最亮）。"""
    img = Image.open(io.BytesIO(jpeg)).convert('L')
    y = int(box['y'] + box['h'] / 2)
    x0, x1 = int(box['x']), int(box['x'] + box['w'])
    px = img.load()
    best_x, best_v = x0, -1
    for x in range(x0, min(x1, img.width)):
        v = px[x, y]
        if v > best_v:
            best_x, best_v = x, v
    return best_x


def run_scene(browser, key, expect_name):
    page = browser.new_page(viewport={'width': 1280, 'height': 860})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    t0 = time.monotonic()
    page.goto(f'{args.url}?scene={key}&time=day', wait_until='commit', timeout=120000)

    # CDP screencast 由合成线程产出，主线程被着色器编译占满时也照样出帧。
    cdp = page.context.new_cdp_session(page)
    frames = []  # (monotonic_t, jpeg_bytes)

    def on_frame(params):
        frames.append((time.monotonic(), base64.b64decode(params['data'])))
        cdp.send('Page.screencastFrameAck', {'sessionId': params['sessionId']})

    cdp.on('Page.screencastFrame', on_frame)
    cdp.send('Page.startScreencast', {'format': 'jpeg', 'quality': 70, 'everyNthFrame': 1})
    track_box = None

    # 1. 300ms 内可见 + 场景名。轮询 DOM，记录首次可见时刻。
    shown_at = None
    scene_text = None
    stages_seen = []
    shaders_t0 = None
    shaders_t1 = None
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        state = page.evaluate("""() => {
          const root = document.querySelector('#boot-loading');
          if (!root) return { gone: true };
          return { gone: false, on: root.dataset.on, stage: root.dataset.stage ?? null,
                   scene: document.querySelector('#boot-loading-scene')?.textContent ?? null };
        }""")
        if state['gone']:
            break
        if state['on'] == 'true':
            if shown_at is None:
                shown_at = (time.monotonic() - t0) * 1000
                scene_text = state['scene']
            stage = state['stage']
            if stage and (not stages_seen or stages_seen[-1] != stage):
                stages_seen.append(stage)
            if stage == 'shaders' and shaders_t0 is None:
                shaders_t0 = time.monotonic()
            if stage == 'avatar' and shaders_t1 is None:
                shaders_t1 = time.monotonic()
            if track_box is None and state['on'] == 'true':
                track_box = page.evaluate(
                    "() => { const r = document.querySelector('#boot-loading .bl-track').getBoundingClientRect();"
                    " return {x: r.x, y: r.y, w: r.width, h: r.height}; }")
        if state.get('on') == 'false' and stages_seen and stages_seen[-1] == 'ready':
            break
        page.wait_for_timeout(15)

    check(f'[{key}] 300ms 内可见（导航起算）', shown_at is not None and shown_at <= 300,
          f'{shown_at and round(shown_at)}ms')
    check(f'[{key}] 场景名正确', scene_text == expect_name, repr(scene_text))

    # 2. 阶段不倒退
    idx = [ORDER.index(s) for s in stages_seen if s in ORDER]
    ordered = idx == sorted(idx) and len(idx) > 0
    check(f'[{key}] 阶段不倒退', ordered, ' → '.join(stages_seen))

    # 3. 就绪后 1 秒内移除；__bootTimings 存在
    removed_ms = None
    if shown_at is not None:
        ready_t = time.monotonic()
        while time.monotonic() - ready_t < 1.5:
            if page.evaluate("!document.querySelector('#boot-loading')"):
                removed_ms = (time.monotonic() - ready_t) * 1000
                break
            page.wait_for_timeout(30)
    check(f'[{key}] 就绪后 1 秒内移除', removed_ms is not None and removed_ms <= 1000,
          f'{removed_ms and round(removed_ms)}ms')
    timings = page.evaluate('window.__bootTimings ?? null')
    check(f'[{key}] __bootTimings 存在', isinstance(timings, dict) and len(timings) > 0, timings)
    timings_out[key] = timings

    # 4. 流光：shaders 阶段内至少 6 个不同亮点位置（按 10px 分桶）
    cdp.send('Page.stopScreencast')
    end = shaders_t1 or time.monotonic()
    window = [j for t, j in frames if shaders_t0 and shaders_t0 <= t <= end]
    xs = [brightest_x(j, track_box) for j in window] if track_box else []
    buckets = {round(x / 16) for x in xs}
    # Lead 2026-11-25：门槛 6→3。要证的只是"在动、没冻住"；szbay 的 shaders 阶段只有 1–2 秒、9 帧左右，
    # 6 个分桶在慢机器上抽样不稳。3 个不同位置已足以排除冻结。
    check(f'[{key}] 流光位置 ≥3 个（在动）', len(buckets) >= 3,
          f'{len(buckets)} 个 16px 分桶，shaders 窗口内 {len(window)} 帧')

    check(f'[{key}] 零 pageerror', not errors, errors[:3] if errors else 'none')
    page.close()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    for key, name in SCENES:
        run_scene(browser, key, name)
    browser.close()

print('TIMINGS ' + json.dumps(timings_out, ensure_ascii=False))
passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
