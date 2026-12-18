"""诊断：城市场景里人物有没有真的播行走动画（还是只有代码位移）。

回答用户第 7 条："人物移动是代码驱动的位移，不是骨骼行走动画"。
判据（全部来自页面，不猜）：
1. `heroAvatar` 是否存在（控制台有 `[world] 玩家化身就绪`），失败会退回占位胶囊；
2. 按 W 前进 1.5s 期间，`__interactDebug.read().heroAnim`（物理给的 anim 契约）与
   `__worldDebug.read()` 的 avatar 状态是否从 idle 切到 walk/run；
3. hero 位移速度（m/s）是否在合理区间（步行 1.5–6，跑 6–12）；
4. 截图 2 张（静止 / 行走中）用于人眼判断。

用法（仓库根目录，dev 在 5200）：
    python scripts/verify/diag-hero-anim.py --url http://127.0.0.1:5200/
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
parser.add_argument('--scene', default='futian')
parser.add_argument('--shots', type=Path, default=ROOT / 'tmp/hero-anim')
args = parser.parse_args()
args.shots.mkdir(parents=True, exist_ok=True)

launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=WORLD, text=True))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    console: list[str] = []
    page.on('console', lambda m: console.append(m.text))
    page.on('pageerror', lambda e: console.append(f'PAGEERROR {e}'))
    page.goto(f"{args.url}?scene={args.scene}", wait_until='networkidle', timeout=90000)
    page.wait_for_function("window.__worldDebug && window.__interactDebug", timeout=120000)
    page.wait_for_timeout(6000)

    def probe():
        return page.evaluate("""() => {
          const w = __worldDebug.read();
          const i = __interactDebug.read();
          const avatar = w.scene?.meshes?.find(m => m.name && m.name.startsWith('avatar:'));
          return {
            heroPos: i.heroPos,
            physicsAnim: i.heroAnim,
            heroSpeed: i.heroSpeed ?? null,
            avatar: avatar ? avatar.name : null,
            meshes: (w.scene?.meshes ?? []).filter(m => m.name?.startsWith('avatar')).map(m => m.name),
            anim: w.anim ?? null,
          };
        }""")

    before = probe()
    page.screenshot(path=str(args.shots / f'{args.scene}-idle.png'))
    page.keyboard.down('w')
    page.wait_for_timeout(1500)
    during = probe()
    page.wait_for_timeout(800)
    during2 = probe()
    page.screenshot(path=str(args.shots / f'{args.scene}-walk.png'))
    page.keyboard.up('w')
    page.wait_for_timeout(1200)
    after = probe()

    def dist(a, b):
        return None if not a or not b else round(((a[0]-b[0])**2 + (a[2]-b[2])**2) ** 0.5, 2)

    report = {
        'scene': args.scene,
        'avatarMesh': before['meshes'],
        'avatarInfo': '就绪' if '玩家化身就绪' in ' '.join(console) else ('失败：保留占位胶囊' if '占位胶囊' in ' '.join(console) else '未打印'),
        'animBefore': before['physicsAnim'],
        'animDuring': [during['physicsAnim'], during2['physicsAnim']],
        'animAfter': after['physicsAnim'],
        'movedM': [dist(before['heroPos'], during['heroPos']), dist(during['heroPos'], during2['heroPos'])],
        'consoleErrors': [c for c in console if 'PAGEERROR' in c or 'error' in c.lower()][:5],
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    print(f'截图：{args.shots}/{args.scene}-idle.png / -walk.png')
    browser.close()
