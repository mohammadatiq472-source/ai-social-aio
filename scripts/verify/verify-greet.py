"""三人打招呼 + 同坐长椅聊天验收（T-046 / T-078）。

默认用于接线前探测：`__greetDebug` 不存在时打印 SKIP 并退出 0。
正式验收必须加 `--require-wiring`：调试口缺失、断言失败或 pageerror 都非零退出。
若已接入出生点专用长椅，使用 `--require-spawn-radius` 把任务书的 3 人距离要求设为硬断言。
同坐对话（T-078）未接线时打一行 SKIP；`--require-sit-chat` 会把它变成失败。

判据（接线后）：
 1. 默认福田出现阿岩（坐）/小满（站）/林澈（巡逻）三个角色与三个头像；
 2. PromptBar 真正显示 greet 来源的 [E] 打招呼，而不只是内部状态有 prompt；
 3. 真实按 E → 对应角色出台词、字幕出现、角色朝向玩家（夹角 < 30°）；
 4. 再按 E → 同一角色换第二句；
 5. 坐到专用长椅另一座：3 秒内角色开口，字幕区显示 1/2 两个选项；
 6. 按 1 / 2 → 角色接话；第二轮同样可选中；
 7. 零 pageerror。

用法：python scripts/verify/verify-greet.py --require-wiring [--require-spawn-radius] [--require-sit-chat]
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
parser.add_argument('--require-wiring', action='store_true', help='接线后正式验收；缺失调试口即失败')
parser.add_argument('--require-spawn-radius', action='store_true', help='严格断言三人都在出生点 30m 内')
parser.add_argument('--require-sit-chat', action='store_true', help='同坐对话必须已接线并全过（T-078）')
args = parser.parse_args()
launch = json.loads(subprocess.check_output(
    ['node', '--input-type=module', '-e',
     "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
    cwd=ROOT / 'world', text=True))
OUT = ROOT / 'tmp' / 'agents' / 'T-078'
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
    passed = sum(results)
    total = len(results)
    payload = {'passed': passed, 'total': total}
    if skipped:
        payload['skipped'] = True
    print(json.dumps(payload, ensure_ascii=False))
    raise SystemExit(0 if passed == total else 1)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                args=[a for a in launch['args'] if 'swiftshader' not in a] + ['--use-angle=d3d11'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'{args.url}?scene=futian&style=b&time=day', wait_until='networkidle', timeout=120000)
    ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
    check('世界与交互探针就绪', ready, None)
    wired = wait_js(page, '!!window.__greetDebug', timeout_ms=8000)
    if not wired:
        message = '调试口 __greetDebug 不存在（main 尚未接线 greetings，见 T-046 接口申请）'
        if args.require_wiring:
            check(message, False, '--require-wiring')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        finish(browser, skipped=True)

    page.wait_for_timeout(1200)
    snapshot = page.evaluate('__greetDebug.read()')
    characters = snapshot.get('characters') or []
    check('3 个角色（坐/站/巡逻各有）', len(characters) == 3
          and {c['mode'] for c in characters} == {'sit', 'stand', 'patrol'},
          [{c['name']: c['mode']} for c in characters])
    avatar_ids = set(page.evaluate('__agentDebug.read().agents.map(a => a.id)'))
    rendered = [c for c in characters if c.get('rendered') is True and c.get('actorId') in avatar_ids]
    check('三个角色都有实际头像', len(rendered) == 3,
          {'avatarCount': len(avatar_ids), 'renderedIds': [c.get('actorId') for c in rendered]})

    extra_seats = snapshot.get('extraSeats') or []
    bench = snapshot.get('bench') or {}
    sitting = [c for c in characters if c['mode'] == 'sit']
    check('出生点专用长椅生成两个座位且坐者使用其中之一',
          len(extra_seats) == 2 and len(sitting) == 1
          and sitting[0].get('seatId') in {seat.get('id') for seat in extra_seats}
          and bench.get('kind') == 'bench',
          {'bench': bench, 'seatIds': [seat.get('id') for seat in extra_seats],
           'sittingSeatId': sitting[0].get('seatId') if sitting else None})

    hero = page.evaluate('__interactDebug.read().heroPos')
    distances = sorted(math.hypot(c['x'] - hero[0], c['z'] - hero[2]) for c in characters)
    if args.require_spawn_radius:
        check('出生点 30m 内有 3 个角色', len(distances) == 3 and max(distances) <= 30,
              [round(d, 1) for d in distances])
    else:
        print(f'INFO 出生点距离 {[round(d, 1) for d in distances]}m；未启用 --require-spawn-radius', flush=True)

    # 传送只用于把玩家放到站立目标旁；E 键与字幕/朝向断言都走真实运行路径。
    standing = [c for c in characters if c['mode'] == 'stand']
    if not standing:
        check('存在可验收的站立角色', False, characters)
        finish(browser)
    target = min(standing, key=lambda c: math.hypot(c['x'] - hero[0], c['z'] - hero[2]))
    page.evaluate('([x, z]) => __cityTeleport(x, z)',
                  [target['x'] + 1.2, target['z'] + 1.2])
    page.wait_for_timeout(1200)

    current = page.evaluate('__greetDebug.read()')
    target = next(c for c in current['characters'] if c['id'] == target['id'])
    prompt = page.evaluate('__promptDebug.read()')
    prompt_locator = page.locator('#aio-prompt')
    prompt_dom = prompt_locator.text_content() or ''
    check('[E] 打招呼 提示真正可见',
          prompt.get('source') == 'greet' and prompt.get('visible') is True
          and prompt_locator.is_visible() and 'E' in prompt_dom and '打招呼' in prompt_dom,
          {'source': prompt.get('source'), 'visible': prompt.get('visible'), 'dom': prompt_dom})

    page.keyboard.press('e')
    page.wait_for_timeout(700)
    first = page.evaluate('__greetDebug.read()')
    first_line = (first.get('lastLine') or {}).get('text')
    check('按 E 由目标角色说出第一句',
          bool(first_line) and first['lastLine'].get('id') == target['id'],
          first.get('lastLine'))

    subtitle_locator = page.locator('#aio-subtitles')
    subtitle = subtitle_locator.text_content() or ''
    subtitle_state = page.evaluate('__subtitleDebug.read()')
    check('字幕条可见且出现这句台词',
          subtitle_locator.is_visible() and subtitle_state.get('enabled') is True
          and subtitle_state.get('visible') is True and bool(first_line) and first_line in subtitle,
          {'subtitle': subtitle[:60], 'enabled': subtitle_state.get('enabled'),
           'visible': subtitle_state.get('visible')})

    # 传送后重新读玩家位置；不能沿用传送前的 hero 坐标。
    hero_after = page.evaluate('__interactDebug.read().heroPos')
    facing = page.evaluate("""([id, px, pz]) => {
      const ch = __greetDebug.read().characters.find(c => c.id === id);
      if (!ch) return null;
      const want = Math.atan2(px - ch.x, pz - ch.z);
      const diff = Math.abs(((ch.yaw - want + Math.PI) % (2 * Math.PI)) - Math.PI);
      return { yaw: ch.yaw, want, diff };
    }""", [target['id'], hero_after[0], hero_after[2]])
    check('角色朝向玩家（夹角 < 30°）', bool(facing) and facing['diff'] < math.pi / 6, facing)

    page.keyboard.press('e')
    page.wait_for_timeout(700)
    second = page.evaluate('__greetDebug.read()')
    second_line = (second.get('lastLine') or {}).get('text')
    check('再按 E 同一角色换第二句',
          bool(second_line) and second_line != first_line
          and second['lastLine'].get('id') == target['id'],
          {'first': first_line, 'second': second_line})

    # ── T-078：坐到专用长椅另一座，阿岩主动聊两轮 ──
    sit_skipped = False
    chat = second.get('chat')
    if not chat:
        message = '同坐对话调试字段 chat 不存在（main 未接线，见 T-078 接口申请）'
        if args.require_sit_chat:
            check(message, False, '--require-sit-chat')
            check('零 pageerror', not errors, errors[:2])
            finish(browser)
        print(f'SKIP {message}', flush=True)
        sit_skipped = True
    else:
        sitting_char = next((c for c in second['characters'] if c['mode'] == 'sit'), None)
        extra = second.get('extraSeats') or []
        # T-067 日程：上午三人在走去大楼的路上，长椅上没有人；同坐对话只在夜间成立。
        # 先切到夜间，再按日程实际占的那一座选“另一座”（夜间座位不一定等于 T-046 的静态座位）。
        page.evaluate("window.__scheduleDebug && __scheduleDebug.setPhase('night', 0)")
        page.wait_for_timeout(800)
        live_night = page.evaluate(
            "window.__scheduleDebug ? (__scheduleDebug.read().layout.night.seatId || null) : null")
        occupied = live_night or (sitting_char.get('seatId') if sitting_char else None)
        right = next((seat for seat in extra if seat['id'] != occupied), None) if (sitting_char and occupied) else None
        check('专用长椅有玩家可坐的另一座', bool(sitting_char and right),
              {'seatIds': [seat.get('id') for seat in extra], 'nightSeat': occupied})

        if sitting_char and right:
            page.evaluate('([x, z]) => __cityTeleport(x, z)', [right['pos'][0] + 0.6, right['pos'][2]])
            page.wait_for_timeout(1200)
            seat_before = page.evaluate('__interactDebug.read()')
            page.keyboard.press('e')
            page.wait_for_timeout(400)
            seat_after = page.evaluate('__interactDebug.read()')
            check('按 E 真正坐到另一座',
                  seat_after.get('mode') == 'sitting' and seat_after.get('seatId') == right['id'],
                  {'mode': seat_after.get('mode'), 'seatId': seat_after.get('seatId'),
                   'inReachBefore': seat_before.get('inReach')})

            opened = wait_js(page, "__greetDebug.read().chat.phase === 'choosing'", timeout_ms=3000)
            chat_now = page.evaluate('__greetDebug.read().chat')
            opener = (chat_now.get('lastLine') or {}).get('text')
            check('坐下 3 秒内角色先开口',
                  opened and chat_now.get('phase') == 'choosing' and chat_now.get('round') == 0
                  and bool(opener) and chat_now.get('greeter') == 'greet-ayan',
                  {'phase': chat_now.get('phase'), 'round': chat_now.get('round'), 'opener': opener})

            subtitle_now = page.locator('#aio-subtitles').text_content() or ''
            choices = chat_now.get('choices') or []
            check('字幕区出现 1 / 2 两个回应选项',
                  len(choices) == 2 and {c.get('key') for c in choices} == {'1', '2'}
                  and all(c.get('text') in subtitle_now for c in choices)
                  and '1' in subtitle_now and '2' in subtitle_now,
                  {'choices': choices, 'subtitle': subtitle_now[:90]})
            page.screenshot(path=str(OUT / 'sit-chat.png'))

            page.keyboard.press('1')
            page.wait_for_timeout(400)
            chosen1 = page.evaluate('__greetDebug.read().chat')
            reply1 = (chosen1.get('lastLine') or {}).get('text')
            check('按 1 角色接话（第 1 轮）',
                  bool(reply1) and reply1 != opener
                  and chosen1.get('phase') in {'between', 'done'},
                  {'phase': chosen1.get('phase'), 'reply': reply1})

            second_round = wait_js(page, "__greetDebug.read().chat.phase === 'choosing'", timeout_ms=3500)
            chat2 = page.evaluate('__greetDebug.read().chat')
            opener2 = (chat2.get('lastLine') or {}).get('text')
            check('第 2 轮角色再开口',
                  second_round and chat2.get('round') == 1 and bool(opener2) and opener2 != opener,
                  {'round': chat2.get('round'), 'opener': opener2})

            page.keyboard.press('2')
            page.wait_for_timeout(400)
            chat3 = page.evaluate('__greetDebug.read().chat')
            reply2 = (chat3.get('lastLine') or {}).get('text')
            check('按 2 角色接话并收尾（第 2 轮）',
                  bool(reply2) and reply2 not in {opener, reply1} and chat3.get('phase') == 'done',
                  {'phase': chat3.get('phase'), 'reply': reply2})

    page.screenshot(path=str(OUT / 'day.png'))
    page.screenshot(path=str(OUT / 'greet.png'))
    night = page.evaluate("__worldDebug.setTimeImmediate('night')")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / 'night.png'))
    check('日/夜截图已生成', night is True and (OUT / 'day.png').exists() and (OUT / 'night.png').exists(),
          {'day': str(OUT / 'day.png'), 'night': str(OUT / 'night.png')})
    check('零 pageerror', not errors, errors[:2])
    finish(browser, skipped=sit_skipped)
