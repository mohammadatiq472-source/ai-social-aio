# -*- coding: utf-8 -*-
"""W-039：瓦片路径**跨城**巡检（nanshan / guangzhou / zhongshan / hongkong）。

为什么需要：过去十几张卡（W-028~W-038）全部**只实测 futian**。逻辑同源不等于数据同源：
别的瓦片城可能有 `payload.roads` 不全、`index.street.placements` 为空、`skylineLandmarks` 缺失、
座位/车流为 0 等 **per-scene 数据缺口**——futian 绿不代表其它城绿。

本脚本对四个瓦片城逐个（`?scene=<s>&style=b`，瓦片路径默认 tiles=1）断言：

  1. 页面能进 + 零 pageerror；
  2. `__tilePropsDebug.read().counts`：lamp+bin+bench+pole+hydrant > 0，且 tree > 0；
  3. `__tileCrowdDebug.read()`：persons > 0，markingsTriangles > 0；
  4. `__tileTrafficDebug.read()`：cars > 0；
  5. `__tileSeatsDebug.read()`：count > 0 且 uniqueIds === count
     （W-038 的 id 去重修复要覆盖全城，不只 futian）。
     ——`__tileSeatsDebug.read()` 只给 `{count, byTile}`，唯一性从 `__seatsDebug.read()`
     （场景级 `room.seats` 数组，元素带 `id`）里取「片前缀 id」（含 `:` 的，形如
     `tile/xx:bench-N-l`）去重后与 count 比对，与 verify-tile-sit.py 同一口径；
  6. `city-skyline`：该城瓦片索引 `index.skylineLandmarks` 非空时，场景里 `city-skyline`
     节点数必须 =1；索引没有该字段则不要求（记录 count=0 供报告）；
  7. `verify-city-boot` 单城 PASS，且 hongkong ≤60s、其它 ≤30s。

每城一行汇总；最后输出 {"passed":N,"total":M,"skipped":K,"perScene":{...}}，skipped=0。

⚠️ **这些计数是"瓦片流式采样值"，不是全城真值**（只加载出生点附近几片、并受 props 三角预算截断）。
要判断"密度是否合理"必须用全城真值（单 JSON 全路网跑 `placeStreetProps`，见 W-040 的归一化表），
两者不可直接比较：例如 zhongshan 采样 bench=39，全城真值 55，且它走"锚定绿地"分支（bench/km 反而 9.24 更密）。

**发现缺口不改任何东西**：哪个计数为 0 / 缺字段，只列进报告（`docs/world/瓦片跨城缺口-2026-12-11.md`）。

hongkong 最大：若超时/内存紧张，允许**只跳过 hongkong**（skipped 只允许这一项，并写明原因）。

用法（需 dev 5200，串行、不并发浏览器；内存约 3GB）：
    $env:WORLD_GPU="1"
    python scripts/verify/verify-tile-scenes.py --url http://127.0.0.1:5200/
    python scripts/verify/verify-tile-scenes.py --skip-hongkong   # 内存紧张时
输出最后一行 {"passed":N,"total":M,"skipped":K,"perScene":{...}}。
"""
import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'

# 四个瓦片城（顺序：小→大，hongkong 最后，超时可只跳它）。
SCENES = ['nanshan', 'guangzhou', 'zhongshan', 'hongkong']
# 单城 boot 时长上限（秒）：hongkong 最大，放宽到 60s。
BOOT_MAX_SECONDS = {'nanshan': 30, 'guangzhou': 30, 'zhongshan': 30, 'hongkong': 60}
# 轮询页面稳定的总超时（秒）。hongkong 瓦片多，给更宽。
POLL_TIMEOUT = {'nanshan': 90, 'guangzhou': 120, 'zhongshan': 120, 'hongkong': 180}

results = []  # 全局断言结果（跨城累计）


def check(label, ok, detail=None):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + label + (f': {detail}' if detail is not None else ''), flush=True)


def read_index_skyline(scene):
    """读该城瓦片索引的 `skylineLandmarks` 数（0 = 没有该字段/为空，不要求 city-skyline）。"""
    path = WORLD / 'assets' / 'city' / scene / 'index.json'
    try:
        with open(path, encoding='utf-8') as fh:
            index = json.load(fh)
    except (OSError, ValueError):
        return 0
    return len(index.get('skylineLandmarks') or [])


def poll_ready(page, scene, timeout_s):
    """轮询到页面稳定：__worldDebug 就绪 + 瓦片聚合钩子出现 + 出生片建完。

    不用死等固定秒数：每 500ms 检查一次，直到 props/crowd/traffic/seats 钩子都在、
    且 lod0>0（出生片已装配）或超时。返回最后一次采样的状态快照。
    """
    deadline = time.time() + timeout_s
    last = {}
    while time.time() < deadline:
        try:
            state = page.evaluate("""() => {
              const wd = window.__worldDebug && window.__worldDebug.read ? window.__worldDebug.read() : null;
              const props = window.__tilePropsDebug && window.__tilePropsDebug.read ? window.__tilePropsDebug.read() : null;
              const crowd = window.__tileCrowdDebug && window.__tileCrowdDebug.read ? window.__tileCrowdDebug.read() : null;
              const traffic = window.__tileTrafficDebug && window.__tileTrafficDebug.read ? window.__tileTrafficDebug.read() : null;
              const seats = window.__tileSeatsDebug && window.__tileSeatsDebug.read ? window.__tileSeatsDebug.read() : null;
              return {
                lod0: wd ? (wd.lod0 || 0) : 0,
                tilesLoaded: wd ? (wd.tilesLoaded || 0) : 0,
                hasProps: !!props, hasCrowd: !!crowd, hasTraffic: !!traffic, hasSeats: !!seats,
                propsLamp: props ? ((props.counts && props.counts.lamp) || 0) : 0,
                crowdPersons: crowd ? (crowd.persons || 0) : 0,
                trafficCars: traffic ? (traffic.cars || 0) : 0,
                seatsCount: seats ? (seats.count || 0) : 0,
              };
            }""")
        except Exception:  # noqa: BLE001  页面还没就绪
            state = {}
        last = state or {}
        # 稳定条件：四个钩子都在，且出生片装配完（lod0>0），且三样聚合至少非空。
        if (last.get('hasProps') and last.get('hasCrowd') and last.get('hasTraffic')
                and last.get('hasSeats') and last.get('lod0', 0) > 0
                and last.get('propsLamp', 0) > 0 and last.get('crowdPersons', 0) > 0
                and last.get('trafficCars', 0) > 0 and last.get('seatsCount', 0) > 0):
            return last
        page.wait_for_timeout(500)
    return last


def run_boot(scene):
    """跑 verify-city-boot.mjs 单城，返回 (ok, seconds, output_tail)。"""
    started = time.time()
    try:
        proc = subprocess.run(
            ['node', 'scripts/verify/verify-city-boot.mjs', scene, '--style', 'b'],
            cwd=str(ROOT), capture_output=True, text=True, timeout=BOOT_MAX_SECONDS[scene] + 120)
        out = (proc.stdout or '') + (proc.stderr or '')
        ok = proc.returncode == 0 and ('PASS' in out)
    except subprocess.TimeoutExpired:
        out = 'timeout'
        ok = False
    seconds = time.time() - started
    return ok, seconds, out.strip().splitlines()[-3:]


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--skip-hongkong', action='store_true',
                    help='内存紧张时只跳过 hongkong（skipped 只允许这一项）')
args = parser.parse_args()

reachable = False
try:
    with urllib.request.urlopen(args.url, timeout=5) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

skipped = 0
per_scene = {}
if not reachable:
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
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch)

            for scene in SCENES:
                if scene == 'hongkong' and args.skip_hongkong:
                    print(f'SKIP {scene} 按 --skip-hongkong 跳过（内存紧张，hongkong 最大）', flush=True)
                    skipped += 1
                    per_scene[scene] = {'skipped': 'memory'}
                    continue

                print(f'\n===== {scene} =====', flush=True)
                row = {}
                idx_skyline = read_index_skyline(scene)
                row['indexSkylineLandmarks'] = idx_skyline

                # ── 主页面（瓦片路径）：一次加载，采全部计数 + skyline 节点 ──
                page = browser.new_page(viewport={'width': 1280, 'height': 800})
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)[:160]))
                try:
                    page.goto(args.url.rstrip('/') + f'/?scene={scene}&style=b&time=day',
                              wait_until='networkidle', timeout=180000)
                    page.wait_for_function('window.__worldDebug', timeout=120000)
                    state = poll_ready(page, scene, POLL_TIMEOUT[scene])
                    # 大城（hongkong）瓦片仍在流式加载：count 与 room.seats 会随片进出变化。
                    # 再轮询到两者**连续两次读数一致**（流式稳定）再采样，避免把加载中途的
                    # 瞬时不一致当成数据缺口。最多等 20s，稳定不了就用最后一次。
                    prev = None
                    for _ in range(40):
                        snap = page.evaluate("""() => {
                          const s = window.__tileSeatsDebug && window.__tileSeatsDebug.read ? window.__tileSeatsDebug.read() : null;
                          const all = window.__seatsDebug && window.__seatsDebug.read ? window.__seatsDebug.read() : [];
                          const tile = (all || []).filter(x => x && typeof x.id === 'string' && x.id.indexOf(':') >= 0);
                          return { count: s ? (s.count || 0) : 0, room: tile.length };
                        }""") or {}
                        if prev is not None and snap.get('count') == prev.get('count') and snap.get('room') == prev.get('room'):
                            break
                        prev = snap
                        page.wait_for_timeout(500)

                    props = page.evaluate('window.__tilePropsDebug ? window.__tilePropsDebug.read() : null') or {}
                    crowd = page.evaluate('window.__tileCrowdDebug ? window.__tileCrowdDebug.read() : null') or {}
                    traffic = page.evaluate('window.__tileTrafficDebug ? window.__tileTrafficDebug.read() : null') or {}
                    # 座位：`__tileSeatsDebug.read()`（按片聚合的 count）与场景级 `room.seats`
                    # 是**两份实时视图**，hongkong 这类大城流式加载时两者在不同瞬间会短暂不一致。
                    # 唯一性必须从**同一份** room.seats 里算（片前缀 id 去重 vs 片座位总数），
                    # 否则会把"采样竞态"误报成"id 重名"。这里一次 evaluate 原子取回两者。
                    seats_snap = page.evaluate("""() => {
                      const s = window.__tileSeatsDebug && window.__tileSeatsDebug.read ? window.__tileSeatsDebug.read() : null;
                      const all = window.__seatsDebug && window.__seatsDebug.read ? window.__seatsDebug.read() : [];
                      const tile = (all || []).filter(x => x && typeof x.id === 'string' && x.id.indexOf(':') >= 0);
                      const ids = tile.map(x => x.id);
                      return { count: s ? (s.count || 0) : 0,
                               roomTileSeats: ids.length,
                               roomUniqueIds: new Set(ids).size };
                    }""") or {}
                    seats = {'count': seats_snap.get('count', 0)}
                    # city-skyline 节点数：read().scene.meshes 里 name === 'city-skyline'。
                    skyline_nodes = page.evaluate("""() => {
                      const wd = window.__worldDebug && window.__worldDebug.read ? window.__worldDebug.read() : null;
                      const meshes = (wd && wd.scene && wd.scene.meshes) || [];
                      return meshes.filter(m => m && m.name === 'city-skyline').length;
                    }""")

                    counts = props.get('counts') or {}
                    row['props'] = counts
                    row['crowd'] = {'persons': crowd.get('persons', 0),
                                    'markingsTriangles': crowd.get('markingsTriangles', 0)}
                    row['traffic'] = {'cars': traffic.get('cars', 0)}
                    row['seats'] = {'count': seats.get('count', 0)}
                    row['skylineNodes'] = skyline_nodes
                    row['lod0'] = state.get('lod0', 0)
                    row['tilesLoaded'] = state.get('tilesLoaded', 0)

                    # 1. 页面能进 + 零 pageerror（页面已 goto 成功；pageerror 单独断言）
                    check(f'{scene} 页面能进（__worldDebug 就绪，lod0>0）', state.get('lod0', 0) > 0,
                          {'lod0': state.get('lod0', 0), 'tilesLoaded': state.get('tilesLoaded', 0)})

                    # 2. props：lamp+bin+bench+pole+hydrant > 0，tree > 0
                    street_sum = sum(counts.get(k, 0) for k in ('lamp', 'bin', 'bench', 'pole', 'hydrant'))
                    tree = counts.get('tree', 0)
                    check(f'{scene} props lamp+bin+bench+pole+hydrant > 0', street_sum > 0,
                          {'sum': street_sum, 'counts': counts})
                    check(f'{scene} props tree > 0', tree > 0, tree)

                    # 3. crowd：persons > 0，markingsTriangles > 0
                    check(f'{scene} crowd persons > 0', crowd.get('persons', 0) > 0, crowd.get('persons', 0))
                    check(f'{scene} crowd markingsTriangles > 0', crowd.get('markingsTriangles', 0) > 0,
                          crowd.get('markingsTriangles', 0))

                    # 4. traffic：cars > 0
                    check(f'{scene} traffic cars > 0', traffic.get('cars', 0) > 0, traffic.get('cars', 0))

                    # 5. seats：count > 0 且 room.seats 里片座位 uniqueIds === 片座位总数
                    #    （W-038 的 id 去重修复要覆盖全城；两份视图同源取 room.seats，避免流式竞态）。
                    seat_count = seats.get('count', 0)
                    room_tile_seats = seats_snap.get('roomTileSeats', 0)
                    unique_ids = seats_snap.get('roomUniqueIds', 0)
                    row['seats']['uniqueIds'] = unique_ids
                    row['seats']['roomTileSeats'] = room_tile_seats
                    check(f'{scene} seats count > 0', seat_count > 0, seat_count)
                    check(f'{scene} seats uniqueIds === count（W-038 去重覆盖全城）',
                          room_tile_seats > 0 and unique_ids == room_tile_seats,
                          {'count': seat_count, 'roomTileSeats': room_tile_seats, 'uniqueIds': unique_ids})

                    # 6. city-skyline：索引有 skylineLandmarks 时节点数必须 =1；没有则不要求
                    if idx_skyline > 0:
                        check(f'{scene} city-skyline 节点数 =1（索引有 skylineLandmarks）',
                              skyline_nodes == 1, {'nodes': skyline_nodes, 'indexSkyline': idx_skyline})
                    else:
                        print(f'INFO {scene} 索引无 skylineLandmarks，不要求 city-skyline（nodes={skyline_nodes}）', flush=True)

                    # 1b. 零 pageerror（主页面）
                    check(f'{scene} 零 pageerror', not errors, errors[:2])
                except Exception as exc:  # noqa: BLE001
                    print(f'FAIL {scene} 页面巡检异常: {str(exc)[:160]}', flush=True)
                    results.append(False)
                    row['error'] = str(exc)[:160]
                finally:
                    page.close()

                # ── 7. verify-city-boot 单城（独立进程，PASS 且 ≤ 上限）──
                boot_ok, boot_sec, boot_tail = run_boot(scene)
                row['boot'] = {'ok': boot_ok, 'seconds': round(boot_sec, 1),
                               'limit': BOOT_MAX_SECONDS[scene]}
                check(f'{scene} verify-city-boot PASS', boot_ok, {'seconds': round(boot_sec, 1), 'tail': boot_tail})
                check(f'{scene} verify-city-boot ≤{BOOT_MAX_SECONDS[scene]}s',
                      boot_ok and boot_sec <= BOOT_MAX_SECONDS[scene], round(boot_sec, 1))

                per_scene[scene] = row
                # 每城一行汇总
                print(f'SUMMARY {scene}: props={street_sum}/tree={tree} '
                      f'crowd.persons={crowd.get("persons", 0)}/markings={crowd.get("markingsTriangles", 0)} '
                      f'traffic.cars={traffic.get("cars", 0)} '
                      f'seats={seat_count}/uniq={unique_ids} '
                      f'skylineNodes={skyline_nodes}(idx={idx_skyline}) '
                      f'boot={round(boot_sec, 1)}s/{BOOT_MAX_SECONDS[scene]}s', flush=True)

            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped, 'perScene': per_scene},
                 ensure_ascii=False))
sys.exit(0 if passed == len(results) and skipped == 0 else 1)
