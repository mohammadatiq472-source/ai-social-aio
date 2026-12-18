#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mountain-suite.py — 7 座山地场景的一键验收调度器（B 阶段第 1 件，2026-12-14）。

把散落的静态检查与两条浏览器验收串成**一张 7 行表**，跑完落一份 JSON。

背景（见 docs/world/体检/B阶段-地形现状-20261214.md）：
- 7 座山的资产/运行时/两条浏览器脚本都已存在，缺的是统一入口与可复跑基线（G4/G5）。
- `check_facilities.py` 曾漏了 wutongshan（已在本轮补上）。
- 静态 `check_tiles.py` / `check_facilities.py` 依赖 `tmp/terrain/<scene>-terrain.json`
  （构建中间产物，`tmp/` 被 .gitignore）——干净 checkout 不可跑，本套件会标 SKIP 而不是假 PASS。

静态 3 项（真正的门禁，逐场景 PASS/FAIL）：
  1. verify-city-tiles.py        —— 按运行时 parseCityIndex/parseCityTile 口径审计（纯 Python，无 tmp 依赖）
  2. check_tiles.py              —— 零重叠/零缝隙/高程同源（依赖 tmp/terrain/*.json）
  3. check_facilities.py         —— 独立采样器复算贴地/裁剪/石阶（依赖 tmp/terrain/*.json）

浏览器 2 项（需 dev + Playwright，`--browser` 才跑，否则 SKIP）：
  4. verify-mountain-walkable.mjs   —— 传送到山脚/山腰/主峰/山谷，落地 y 与地形采样差 ≤3m
  5. verify-mountain-facilities.mjs —— 设施 mesh 存在 / 三角预算 / 顶点贴地 / 零 pageerror

另跑一个**诊断**（不进 PASS/FAIL）：`check-data.py` 是调查脚本、无断言、需网络 + 188MB PBF，
  `tmp/province-raw/guangdong.osm.pbf` 不在时直接标 SKIP（避免它去下载 DEM 瓦片）。

用法：
    python scripts/verify/run-mountain-suite.py                 # 静态 3 项（7 场景）
    python scripts/verify/run-mountain-suite.py --browser       # 追加 2 条浏览器脚本（逐场景）
    python scripts/verify/run-mountain-suite.py --only wutongshan
    python scripts/verify/run-mountain-suite.py --base http://127.0.0.1:5200

退出码：任一静态/浏览器门禁 FAIL → 1；SKIP 不算失败；参数错误 → 2。
本套件**不自己起/重启 dev**，浏览器项交由 Lead 的共享 dev 跑。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

# 顺序与侦察报告 §1.2 一致（输出表也按这个顺序）
SCENES = ['wutongshan', 'baiyunshan', 'danxiashan', 'luofushan',
          'qiniangshan', 'fenghuangshan', 'xiqueshan']

TERRAIN_DIR = ROOT / 'tmp' / 'terrain'
OSM_PBF = ROOT / 'tmp' / 'province-raw' / 'guangdong.osm.pbf'

# 子进程统一 UTF-8：Windows 中文管道默认 cp936，会把中文判词/数字行解成乱码。
CHILD_ENV = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1'}

# ── 各脚本输出行解析（行格式抄自脚本本身） ───────────────────────────────
# verify-city-tiles.py：`<scene> tiles=N fail=K worst=...`
RE_CITY_TILES = re.compile(r'^(?P<scene>\S+)\s+tiles=(?P<tiles>\d+)\s+fail=(?P<fail>\d+)\s+worst=(?P<worst>.*)$')
RE_CT_PARITY = re.compile(r'FAIL 口径对账：(?P<msg>.+)$', re.M)
# check_tiles.py：`<scene> NN 片  重叠 N  缝隙 N  顶点 NNNN  最大高程差 X.XXX m  OK|失败`
RE_CHECK_TILES = re.compile(
    r'^(?P<scene>\S+)\s+\d+\s+片\s+重叠\s+(?P<overlap>\d+)\s+缝隙\s+(?P<gap>\d+)\s+'
    r'顶点\s+(?P<verts>\d+)\s+最大高程差\s+(?P<maxd>[\d.]+)\s*m\s+(?P<verdict>OK|失败)\s*$')
# check_facilities.py：`<scene> 点 NNNN  贴地最大差 X.XXXXm  框外 N  石阶段 NNN  物理错误 N  OK|失败`
RE_CHECK_FAC = re.compile(
    r'^(?P<scene>\S+)\s+点\s+(?P<points>\d+)\s+贴地最大差\s+(?P<ground>[\d.]+)m\s+'
    r'框外\s+(?P<outside>\d+)\s+石阶段\s+(?P<steps>\d+)\s+物理错误\s+(?P<step_err>\d+)\s+'
    r'(?P<verdict>OK|失败)\s*$')
# verify-mountain-walkable.mjs：`结果: X/Y 通过，pageerror Z`
RE_WALK = re.compile(r'结果:\s*(\d+)/(\d+)\s*通过，pageerror\s*(\d+)')
# verify-mountain-facilities.mjs：末行 `<scene> ... PASS|FAIL`
RE_FAC_LINE = re.compile(r'^(?P<scene>\S+)\s+设施片.*?\s(?P<verdict>PASS|FAIL)\s*$', re.M)


def log(msg: str = '') -> None:
    print(msg, flush=True)


def ensure_dir(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)


def run_cmd(cmd: list[str], timeout: int) -> tuple[int, str, float]:
    """跑一个子进程，返回 (returncode, stdout+stderr, 秒)。超时返回 rc=-9。"""
    started = time.time()
    try:
        proc = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True,
                              timeout=timeout, encoding='utf-8', errors='replace',
                              env=CHILD_ENV)
        out = (proc.stdout or '') + '\n' + (proc.stderr or '')
        return proc.returncode, out, round(time.time() - started, 2)
    except subprocess.TimeoutExpired:
        return -9, f'（超时 >{timeout}s）', round(time.time() - started, 2)
    except FileNotFoundError as exc:
        return -2, f'（无法启动：{exc}）', round(time.time() - started, 2)


def tail(out: str, n: int = 1) -> str:
    lines = [ln.strip() for ln in out.strip().splitlines() if ln.strip()]
    return ' / '.join(lines[-n:])[:200] if lines else '（无输出）'


# ─────────────────────────── 静态项 ───────────────────────────

def item_city_tiles(scene: str, timeout: int) -> dict:
    """verify-city-tiles.py <scene>：纯 Python、无 tmp 依赖，唯一无条件可跑的门禁。"""
    rc, out, secs = run_cmd([sys.executable, 'scripts/verify/verify-city-tiles.py', scene], timeout)
    for line in out.splitlines():
        m = RE_CITY_TILES.match(line.strip())
        if m and m.group('scene') == scene:
            fail = int(m.group('fail'))
            return {'status': 'PASS' if fail == 0 else 'FAIL', 'seconds': secs,
                    'detail': f"tiles={m.group('tiles')} fail={fail} worst={m.group('worst').strip()[:80]}"}
    if rc == -9:
        return {'status': 'FAIL', 'seconds': secs, 'detail': f'超时 >{timeout}s'}
    parity = RE_CT_PARITY.search(out)
    if parity:
        return {'status': 'FAIL', 'seconds': secs, 'detail': f'口径对账失败：{parity.group("msg")[:120]}'}
    return {'status': 'FAIL', 'seconds': secs, 'detail': f'exit={rc}：{tail(out)}'}


def preflight_terrain(scenes: list[str]) -> list[str]:
    """返回缺失的 terrain 文件名列表（check_tiles/check_facilities 都要读它）。"""
    return [f'{s}-terrain.json' for s in SCENES
            if not (TERRAIN_DIR / f'{s}-terrain.json').is_file()]


def item_check_tiles(needed_scenes: list[str], all_scenes: list[str], timeout: int) -> dict:
    """check_tiles.py：一次性跑全部 7 座山（脚本无场景 CLI），返回 {scene: cell}。

    依赖 tmp/terrain/*.json：缺任何一份 → 全部标 SKIP（脚本会在第一份缺失处崩，
    不去伪造 PASS）。all_scenes 是给脚本自身的 7 场景；needed_scenes 是展示用的目标集。
    """
    missing = preflight_terrain(all_scenes)
    cells: dict[str, dict] = {}
    if missing:
        note = '依赖 tmp 中间物（缺 ' + '、'.join(missing) + '）'
        for s in needed_scenes:
            cells[s] = {'status': 'SKIP', 'seconds': 0.0, 'detail': note, 'depends_tmp': True}
        return cells
    rc, out, secs = run_cmd([sys.executable, 'world/tools/terrain/check_tiles.py'], timeout)
    parsed = {m.group('scene'): m for m in (RE_CHECK_TILES.match(ln.strip())
                                           for ln in out.splitlines()) if m}
    for s in needed_scenes:
        m = parsed.get(s)
        if m:
            ok = m.group('verdict') == 'OK'
            cells[s] = {'status': 'PASS' if ok else 'FAIL', 'seconds': secs,
                        'detail': f"重叠 {m.group('overlap')} 缝隙 {m.group('gap')} "
                                  f"顶点 {m.group('verts')} 最大高程差 {m.group('maxd')}m",
                        'depends_tmp': True}
        else:
            cells[s] = {'status': 'FAIL', 'seconds': secs, 'depends_tmp': True,
                        'detail': f'exit={rc} 未产出 {s} 行：{tail(out)}'}
    return cells


def item_check_facilities(needed_scenes: list[str], all_scenes: list[str], timeout: int) -> dict:
    """check_facilities.py：一次性跑 SCENES 里的全部山（含本轮补上的 wutongshan）。"""
    missing = preflight_terrain(all_scenes)
    cells: dict[str, dict] = {}
    if missing:
        note = '依赖 tmp 中间物（缺 ' + '、'.join(missing) + '）'
        for s in needed_scenes:
            cells[s] = {'status': 'SKIP', 'seconds': 0.0, 'detail': note, 'depends_tmp': True}
        return cells
    rc, out, secs = run_cmd([sys.executable, 'world/tools/terrain/check_facilities.py'], timeout)
    parsed = {m.group('scene'): m for m in (RE_CHECK_FAC.match(ln.strip())
                                            for ln in out.splitlines()) if m}
    for s in needed_scenes:
        m = parsed.get(s)
        if m:
            ok = m.group('verdict') == 'OK'
            cells[s] = {'status': 'PASS' if ok else 'FAIL', 'seconds': secs,
                        'detail': f"点 {m.group('points')} 贴地最大差 {m.group('ground')}m "
                                  f"框外 {m.group('outside')} 石阶 {m.group('steps')} 物理错误 {m.group('step_err')}",
                        'depends_tmp': True}
        else:
            cells[s] = {'status': 'FAIL', 'seconds': secs, 'depends_tmp': True,
                        'detail': f'exit={rc} 未产出 {s} 行：{tail(out)}'}
    return cells


def item_check_data(timeout: int) -> dict:
    """check-data.py：调查脚本、无断言、需网络 + 188MB PBF。缺 PBF 直接 SKIP，不触发 DEM 下载。"""
    if not OSM_PBF.is_file():
        return {'status': 'SKIP', 'seconds': 0.0, 'gate': False,
                'detail': '依赖 tmp 中间物（缺 tmp/province-raw/guangdong.osm.pbf）+ 网络；调查脚本无断言'}
    rc, out, secs = run_cmd([sys.executable, 'world/tools/terrain/check-data.py'], timeout)
    return {'status': 'INFO' if rc == 0 else 'SKIP', 'seconds': secs, 'gate': False,
            'detail': tail(out, 2)}


# ─────────────────────────── 浏览器项 ───────────────────────────

def http_alive(base: str) -> bool:
    try:
        with urllib.request.urlopen(base, timeout=8) as res:
            return 200 <= res.status < 400
    except Exception:  # noqa: BLE001 - 只是探活
        return False


def item_walkable(scene: str, base: str, timeout: int) -> dict:
    env = {**CHILD_ENV, 'BASE_URL': base}
    started = time.time()
    try:
        proc = subprocess.run(['node', 'scripts/verify/verify-mountain-walkable.mjs', scene],
                              cwd=str(ROOT), capture_output=True, text=True, timeout=timeout,
                              encoding='utf-8', errors='replace', env=env)
        out = (proc.stdout or '') + '\n' + (proc.stderr or '')
        rc, secs = proc.returncode, round(time.time() - started, 2)
    except subprocess.TimeoutExpired:
        return {'status': 'FAIL', 'seconds': round(time.time() - started, 2), 'detail': f'超时 >{timeout}s'}
    except FileNotFoundError as exc:
        return {'status': 'SKIP', 'seconds': 0.0, 'detail': f'node 不可用：{exc}'}
    m = RE_WALK.search(out)
    detail = f"{m.group(1)}/{m.group(2)} 通过，pageerror {m.group(3)}" if m else tail(out)
    ok = rc == 0 and (m is not None) and int(m.group(1)) == int(m.group(2))
    return {'status': 'PASS' if ok else 'FAIL', 'seconds': secs, 'detail': detail}


def item_facilities_browser(scene: str, base: str, timeout: int) -> dict:
    env = {**CHILD_ENV, 'BASE_URL': base}
    started = time.time()
    try:
        proc = subprocess.run(['node', 'scripts/verify/verify-mountain-facilities.mjs', scene],
                              cwd=str(ROOT), capture_output=True, text=True, timeout=timeout,
                              encoding='utf-8', errors='replace', env=env)
        out = (proc.stdout or '') + '\n' + (proc.stderr or '')
        rc, secs = proc.returncode, round(time.time() - started, 2)
    except subprocess.TimeoutExpired:
        return {'status': 'FAIL', 'seconds': round(time.time() - started, 2), 'detail': f'超时 >{timeout}s'}
    except FileNotFoundError as exc:
        return {'status': 'SKIP', 'seconds': 0.0, 'detail': f'node 不可用：{exc}'}
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    detail = lines[-1][:180] if lines else '（无输出）'
    return {'status': 'PASS' if rc == 0 else 'FAIL', 'seconds': secs, 'detail': detail}


# ─────────────────────────── 主流程 ───────────────────────────

def verdict_mark(cell: dict | None) -> str:
    if cell is None:
        return '—'
    return cell['status']


def fmt_table(rows: list[dict], browser: bool) -> list[str]:
    head = '| 场景 | city-tiles | 瓦片几何 | 设施 | walkable | facilities |'
    sep = '|---|---|---|---|---|---|'
    lines = [head, sep]
    for r in rows:
        st = r['static']
        br = r.get('browser') or {}
        lines.append('| {s} | {a} | {b} | {c} | {d} | {e} |'.format(
            s=r['scene'],
            a=verdict_mark(st['city_tiles']),
            b=verdict_mark(st['tiles']),
            c=verdict_mark(st['facilities']),
            d=verdict_mark(br.get('walkable')) if browser else 'SKIP',
            e=verdict_mark(br.get('facilities')) if browser else 'SKIP',
        ))
    return lines


def main() -> int:
    ap = argparse.ArgumentParser(description='7 座山地场景一键验收（静态 + 可选浏览器）')
    ap.add_argument('--only', nargs='*', default=None,
                    help='只跑这些场景（如 --only wutongshan）；缺省 7 座全跑')
    ap.add_argument('--browser', action='store_true', help='追加两条浏览器验收（需 dev + Playwright）')
    ap.add_argument('--base', default='http://127.0.0.1:5200', help='浏览器验收的 dev 地址')
    ap.add_argument('--timeout', type=int, default=400, help='单个脚本超时秒数')
    args = ap.parse_args()

    if sys.stdout.encoding and sys.stdout.encoding.lower() not in ('utf-8', 'utf8'):
        try:
            sys.stdout.reconfigure(encoding='utf-8')
        except Exception:  # noqa: BLE001
            pass

    wanted = args.only or SCENES
    unknown = [s for s in wanted if s not in SCENES]
    if unknown:
        log(f'✗ --only 里有未知场景：{" ".join(unknown)}；可选：{" ".join(SCENES)}')
        return 2
    scenes = [s for s in SCENES if s in set(wanted)]   # 保持固定顺序

    started_all = time.time()
    log(f'山地验收套件：场景 {len(scenes)}（{" ".join(scenes)}），浏览器项={args.browser}')

    # 全 7 场景集合用于 check_tiles/check_facilities（脚本无场景 CLI，必须一次跑全部）
    all_scenes = SCENES

    # 静态 3 项
    log('→ 静态 3 项 …')
    city_cells = {}
    for s in scenes:
        city_cells[s] = item_city_tiles(s, args.timeout)
        c = city_cells[s]
        log(f"  city-tiles {s:<14} {c['status']:<4} {c['seconds']}s  {c['detail']}")
    tiles_cells = item_check_tiles(scenes, all_scenes, args.timeout)
    for s in scenes:
        c = tiles_cells[s]
        log(f"  check_tiles {s:<14} {c['status']:<4} {c['seconds']}s  {c['detail']}")
    fac_cells = item_check_facilities(scenes, all_scenes, args.timeout)
    for s in scenes:
        c = fac_cells[s]
        log(f"  check_fac  {s:<14} {c['status']:<4} {c['seconds']}s  {c['detail']}")

    # 诊断（不进表）
    diag = item_check_data(args.timeout)
    log(f"  诊断 check-data {diag['status']} {diag['seconds']}s  {diag['detail']}")

    rows = []
    for s in scenes:
        rows.append({'scene': s,
                     'static': {'city_tiles': city_cells[s],
                                'tiles': tiles_cells[s],
                                'facilities': fac_cells[s]},
                     'browser': {}})

    # 浏览器 2 项
    if args.browser:
        if not http_alive(args.base):
            note = f'dev 不可达（{args.base}），浏览器项 SKIP；请由 Lead 的共享 dev 跑'
            log(f'→ 浏览器项：{note}')
            for r in rows:
                r['browser'] = {
                    'walkable': {'status': 'SKIP', 'seconds': 0.0, 'detail': note},
                    'facilities': {'status': 'SKIP', 'seconds': 0.0, 'detail': note},
                }
        else:
            log('→ 浏览器 2 项 …')
            for r in rows:
                s = r['scene']
                w = item_walkable(s, args.base, args.timeout)
                f = item_facilities_browser(s, args.base, args.timeout)
                r['browser'] = {'walkable': w, 'facilities': f}
                log(f"  walkable   {s:<14} {w['status']:<4} {w['seconds']}s  {w['detail']}")
                log(f"  facilities {s:<14} {f['status']:<4} {f['seconds']}s  {f['detail']}")
    else:
        for r in rows:
            r['browser'] = {
                'walkable': {'status': 'SKIP', 'seconds': 0.0, 'detail': '未加 --browser'},
                'facilities': {'status': 'SKIP', 'seconds': 0.0, 'detail': '未加 --browser'},
            }

    # 汇总
    def all_cells() -> list[dict]:
        cells = []
        for r in rows:
            cells.extend(r['static'].values())
            cells.extend(r['browser'].values())
        return cells

    cells = all_cells()
    passed = sum(1 for c in cells if c['status'] == 'PASS')
    failed = sum(1 for c in cells if c['status'] == 'FAIL')
    skipped = sum(1 for c in cells if c['status'] == 'SKIP')
    total = len(cells)
    duration = round(time.time() - started_all, 2)

    log('')
    log('\n'.join(fmt_table(rows, args.browser)))
    log('')
    log(f'总计 passed={passed} total={total} failed={failed} skipped={skipped}')
    # 依赖 tmp 中间物的项：check_tiles / check_facilities 读 tmp/terrain/*.json；
    # check-data 读 tmp/province-raw/*.pbf + 网络。干净 checkout 里它们只能 SKIP，不伪造 PASS。
    depends_tmp = {
        'check_tiles': '读 tmp/terrain/<scene>-terrain.json（构建中间产物，tmp/ 被 gitignore）',
        'check_facilities': '读 tmp/terrain/<scene>-terrain.json（构建中间产物，tmp/ 被 gitignore）',
        'check_data': '读 tmp/province-raw/guangdong.osm.pbf（188MB）+ 网络；调查脚本无断言',
    }
    log('ℹ 依赖 tmp 中间物：' + '；'.join(f'{k}（{v}）' for k, v in depends_tmp.items()))
    skipped_tmp = [c for c in cells if c['status'] == 'SKIP' and c.get('depends_tmp')]
    if skipped_tmp:
        log(f'⚠ 本次因缺 tmp 中间物而 SKIP：{skipped_tmp[0]["detail"]}（共 {len(skipped_tmp)} 个格子）')

    # 落盘
    stamp = time.strftime('%Y%m%d-%H%M')
    out_path = ROOT / 'tmp' / f'mountain-suite-{stamp}.json'
    ensure_dir(out_path)
    payload = {
        'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'command': 'python scripts/verify/run-mountain-suite.py'
                   + (' --browser' if args.browser else '')
                   + (f" --only {' '.join(scenes)}" if args.only else ''),
        'base': args.base,
        'browser': args.browser,
        'scenes': scenes,
        'rows': rows,
        'diagnostic': {'check_data': diag},
        'dependsOnTmp': depends_tmp,
        'totals': {'passed': passed, 'total': total, 'failed': failed, 'skipped': skipped},
        'durationSeconds': duration,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
    log(f'（结果已写入 {out_path.relative_to(ROOT)}；墙钟 {duration}s）')

    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
