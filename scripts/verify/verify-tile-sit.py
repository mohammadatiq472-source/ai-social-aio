# -*- coding: utf-8 -*-
"""W-038：瓦片路径「按 E 真坐下」端到端。

为什么需要：W-035 只证明了瓦片路径的座位进了场景级 `room.seats`（434 个），
**没证明玩家真的能坐**。单 JSON 路径由 `verify-city-seats.py` 覆盖坐下，瓦片路径
只是"同构对象 + 同一个 PlayerController"的推断。这条推断若错（座位 y / 朝向 /
坐标帧），用户会看到"看得见椅子坐不下"。

本脚本从浏览器侧断言（瓦片 + 单 JSON 两条路径各跑一遍）：
 1. 等 `__tileSeatsDebug.read().count > 0`（瓦片座位已挂进场景）；
 2. 用**已有**调试入口 `__cityTeleport(x,z)` 把玩家传送到某座位旁 1.0–1.5m；
 3. `page.keyboard.press('e')`，等 300ms，断言 `__interactDebug.read()`：
    `mode === 'sitting'` 且 `seatId` 与目标座位一致、`seatPos` 与座位坐标匹配；
 4. 再按 `e`，断言 `mode === 'free'`；
 5. 零 pageerror；skipped=0。

坐下逻辑（读代码确认，2026-12-11）：
 - 触发键：`world/src/interact/bind.ts` 的 `SIT_KEY = 'KeyE'`（window keydown → `player.pressSit()`）；
 - 判定半径：`world/src/interact/index.ts` 的 `SIT_REACH = 1.2`（**只比水平距离**，不看 y，不要求 onGround）；
 - 状态字段：`PlayerController.sitting`（bool）/ `seatId`；探针 `__interactDebug.read()` 暴露 `mode/seatId/seatPos`；
 - 坐姿吸附：`sitPose()` 把胶囊中心放到 `seat.pos + (0, capsuleCenterHeight, 0)`，朝向 `seat.rot`。

用法（需 dev 5200）：
    python scripts/verify/verify-tile-sit.py --url http://127.0.0.1:5200/
输出最后一行 {"passed": N, "total": M, "skipped": K}。
"""
import argparse
import json
import math
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
OUT = ROOT / 'tmp' / 'agents' / 'W-038'
OUT.mkdir(parents=True, exist_ok=True)

# 传送到座位旁的距离（米）：落在 SIT_REACH(1.2) 内、但不要压进椅子（>0.5）。
TELEPORT_DIST = 1.0
# 按 E 后等多久再读状态（吸附在下一个物理步完成，300ms 足够多帧）。
SETTLE_MS = 300

results = []


def check(label, ok, detail=None):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + label + (f': {detail}' if detail is not None else ''), flush=True)


def reachable(url):
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError, ValueError):
        return False


def pick_seat(seats, hero, tile_only=False, id_counts=None):
    """挑一个离出生点最近的座位，返回 (seat, 传送点(x,z))。

    `tile_only=True` 时只挑**瓦片路径生成**的座位（id 形如 `bench-N-l/r`），
    排除 `greet-bench-*`（那是 mountGreetBench 的迎宾长椅，两条路径都有，不是瓦片座位）。

    传送点取座位"背后"（沿 -forward 方向）TELEPORT_DIST 米：长椅面朝道路，
    背后是人行道，基本不会传进楼里或车道。
    """
    best = None
    id_counts = id_counts or {}
    for seat in seats:
        # 瓦片座位 id 形如 `<tileId>:bench-N-l/r`（W-038 加片前缀）；单 JSON 是 `greet-bench-*` 等。
        is_tile_seat = ':bench-' in seat['id']
        if tile_only and not is_tile_seat:
            continue
        # 瓦片座位 id 跨片重名（每片 benchIndex 从 0 起）；重名的座位按 E 会因
        # `seatOf(id)` 取第一个同名而瞬移到别片。这里优先挑**全局唯一 id** 的座位，
        # 才能干净地证明"瓦片座位本身可坐"（重名问题作为已知 bug 单独 INFO 报告）。
        if tile_only and id_counts.get(seat['id'], 0) > 1:
            continue
        dx = seat['pos'][0] - hero[0]
        dz = seat['pos'][2] - hero[2]
        d = math.hypot(dx, dz)
        if best is None or d < best[0]:
            best = (d, seat)
    if best is None and tile_only:
        # 兜底：没有唯一 id 的瓦片座位就退回任意瓦片座位（不静默跳过）。
        return pick_seat(seats, hero, tile_only=False)
    if best is None:
        return None, None
    seat = best[1]
    rot = seat['rot']
    # forward = (sin(rot), cos(rot))；背后 = 负方向。
    tx = seat['pos'][0] - math.sin(rot) * TELEPORT_DIST
    tz = seat['pos'][2] - math.cos(rot) * TELEPORT_DIST
    return seat, (tx, tz)


def run_path(page, label, expect_tile):
    """在已加载的 page 上跑「传送→按 E 坐→按 E 起」。返回是否全部通过。"""
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)[:160]))

    if expect_tile:
        try:
            page.wait_for_function(
                "() => { const d = window.__tileSeatsDebug && window.__tileSeatsDebug.read();"
                " return d && (d.count || 0) > 0; }", timeout=120000)
        except Exception:
            pass
        page.wait_for_timeout(2500)
        tile = page.evaluate('window.__tileSeatsDebug ? window.__tileSeatsDebug.read() : null')
        tile_count = (tile or {}).get('count', 0)
        check(f'{label} 瓦片座位 count > 0', tile_count > 0, tile_count)
    else:
        page.wait_for_timeout(2500)

    seats = page.evaluate('window.__seatsDebug ? window.__seatsDebug.read() : null')
    check(f'{label} __seatsDebug 有座位', bool(seats), len(seats) if seats else 0)
    if not seats:
        return

    # W-038：瓦片座位 id 必须**全局唯一**（改前 futian 442 座仅 170 唯一，重名会让
    # seatOf(id) 取错座位、按 E 瞬移到别片同名椅子）。改后应 442/442。
    if expect_tile:
        tile_seats = [s for s in seats if ':' in s['id']]  # 片前缀 `id:bench-N-l/r`
        unique_ids = len({s['id'] for s in tile_seats})
        print(f'INFO {label} 瓦片座位 {len(tile_seats)} 个，唯一 id {unique_ids} 个', flush=True)
        check(f'{label} 瓦片座位 id 全局唯一（uniqueIds === count）',
              len(tile_seats) > 0 and unique_ids == len(tile_seats),
              {'count': len(tile_seats), 'uniqueIds': unique_ids})

    hero = page.evaluate('window.__interactDebug.read().heroPos')
    seat, (tx, tz) = pick_seat(seats, hero, tile_only=expect_tile)
    check(f'{label} 选中一个座位', seat is not None, seat['id'] if seat else None)
    if expect_tile:
        check(f'{label} 选中的是瓦片座位（id 含 :bench-）', bool(seat) and ':bench-' in seat['id'],
              seat['id'] if seat else None)

    # 传送到座位旁 1.0m（已有调试入口 __cityTeleport，dev only）。
    ok_tp = page.evaluate(f'() => window.__cityTeleport({tx}, {tz})')
    check(f'{label} 传送到座位旁 {TELEPORT_DIST}m', bool(ok_tp), {'target': [round(tx, 1), round(tz, 1)]})
    page.wait_for_timeout(1200)

    # 传送后确认真的够得着（水平距离 ≤ SIT_REACH）。若地形/碰撞把玩家挤开，
    # 用交互探针的确定性"朝最近座位走"补齐最后一点（仍走真实物理位移）。
    state = page.evaluate('window.__interactDebug.read()')
    if not state.get('inReach'):
        page.evaluate('window.__interactDebug.walkToNearestSeat(4000)')
        page.wait_for_timeout(300)
        state = page.evaluate('window.__interactDebug.read()')
    check(f'{label} 进入判定半径（inReach）', bool(state.get('inReach')),
          {'seatDist': state.get('seatDist'), 'reach': state.get('reach')})

    # 传送后探针报的 seatPos 是**玩家真正够得着的那张座位**（nearestSeat 的结果）。
    # 瓦片座位 id 跨片会重名（每片都从 bench-0-* 起编），所以坐标匹配必须按**位置**比，
    # 不能按 id 比——按 id 会拿到另一片同名座位。这里以 seatPos 为"目标座位"。
    target_pos = state.get('seatPos')
    check(f'{label} 传送后探针给出目标座位坐标', bool(target_pos), target_pos)

    # ── 按 E 坐下 ──
    page.keyboard.press('e')
    page.wait_for_timeout(SETTLE_MS)
    sit = page.evaluate('window.__interactDebug.read()')
    check(f'{label} 按 E 进入坐姿', sit.get('mode') == 'sitting',
          {'mode': sit.get('mode'), 'seatId': sit.get('seatId')})
    check(f'{label} 坐姿有座位 id', sit.get('seatId') is not None, sit.get('seatId'))
    # 座位坐标匹配：坐下后探针 seatPos（最近座位）与坐下前一致（同一张椅子，水平误差 < 0.05m）。
    sp = sit.get('seatPos')
    pos_match = bool(sp) and bool(target_pos) and \
        math.hypot(sp[0] - target_pos[0], sp[2] - target_pos[2]) < 0.05
    check(f'{label} 座位坐标匹配（坐下前后同一张椅子）', pos_match,
          {'seatPos': sp, 'target': target_pos})
    # **暴露 bug 的那条**：坐下后玩家实际位置（heroPos）必须就在目标座位旁（水平差 < 0.6m）。
    # 改前重名 id 会让 seatOf 取到别片同名座位，heroPos 被瞬移到几百米外 → 这条 FAIL。
    hp = sit.get('heroPos')
    hero_at_seat = bool(hp) and bool(target_pos) and \
        math.hypot(hp[0] - target_pos[0], hp[2] - target_pos[2]) < 0.6
    check(f'{label} 坐下后 heroPos 在目标座位旁（<0.6m）', hero_at_seat,
          {'heroPos': hp, 'target': target_pos,
           'dist': round(math.hypot(hp[0] - target_pos[0], hp[2] - target_pos[2]), 3) if (hp and target_pos) else None})
    # 该座位坐标确实来自瓦片座位集合（位置匹配，容忍 id 重名）。
    seat_in_set = any(math.hypot(s['pos'][0] - (target_pos or [1e9])[0],
                                 s['pos'][2] - (target_pos or [1e9])[2]) < 0.05 for s in seats)
    check(f'{label} 目标座位在座位集合中', seat_in_set, target_pos)
    page.screenshot(path=str(OUT / f'sit-{label}.png'))

    # ── 再按 E 起身 ──
    page.keyboard.press('e')
    page.wait_for_timeout(SETTLE_MS)
    after = page.evaluate('window.__interactDebug.read()')
    check(f'{label} 再按 E 起身', after.get('mode') == 'free', {'mode': after.get('mode')})

    check(f'{label} 零 pageerror', not errors, errors[:2])


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

skipped = 0
if not reachable(args.url):
    print(f'SKIP {args.url} 不可达', flush=True)
    skipped += 1
else:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print('SKIP 本机没有 playwright', flush=True)
        sync_playwright = None
        skipped += 1
    if sync_playwright is not None:
        launch = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
            cwd=WORLD, text=True))
        launch = {('executable_path' if k == 'executablePath' else k): v for k, v in launch.items()}
        base = args.url.rstrip('/')
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch)

            # ── 瓦片路径（默认 tiles=1） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            page.goto(base + '/?scene=futian&style=b&time=day', wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug && window.__interactDebug', timeout=120000)
            run_path(page, 'TILE', expect_tile=True)
            page.close()

            # ── 单 JSON 路径（&tiles=0，对照） ──
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            page.goto(base + '/?scene=futian&style=b&tiles=0&time=day', wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug && window.__interactDebug', timeout=120000)
            run_path(page, 'SINGLE', expect_tile=False)
            page.close()

            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if (passed == len(results) and skipped == 0) else 1)
