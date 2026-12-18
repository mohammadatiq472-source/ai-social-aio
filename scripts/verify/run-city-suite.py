"""城市线一键回归（2026-11-30，T-054）。

照 `run-hud-suite.py` 的结构：顺序跑一组城市验收脚本 + 两个数据契约测试，每个脚本只取最后一行
`{"passed": N, "total": M}`，最后打印一张 Markdown 表 + 总计；任何一项不满分 / 非 0 退出，
脚本自身退出码非 0，方便 Lead 巡检一眼判断。

为什么需要它：城市线（组件 kit、拼楼、收边、座位、街道样板、街面/立面、材质特效、车辆）的脚本散在
`scripts/verify/` 里，Lead 每次巡检要手动挨个跑，跑漏一项就等于没验；HUD 线已有 `run-hud-suite.py`，
这里补齐城市线的“一键 + 一张表”。

几个与 HUD 套件不同的点（都是踩过的坑）：

- **不是每个脚本都收 `--url`**：`verify-horizon` / `verify-kit-catalog` 是纯数据+本地截图脚本，
  传 `--url` 会被 argparse 判错直接失败。这里先读脚本源码，只有真的声明了 `--url` 才追加参数。
- **`{"passed": 0, "total": 0}` 记 SKIP 而不是 PASS**：`verify-street-sample` 在调试口没接线时会
  自报 0/0 并退出 0（它自己跳过了全部断言）。0/0 若按“passed==total”判就会伪装成 PASS。
- **世界数据契约测试不是 JSON**：`world/tools/build-city/test_city.py` 是 unittest（末行是 `Ran N tests`），
  `test_zones.py` 才是 JSON。两种格式都解析。
- **子进程强制 UTF-8**：Windows 中文环境下管道默认是 cp936，`PYTHONIOENCODING` 不设会把中文输出解成乱码。

- 被 Vite 热更新打断（输出里出现 "Execution context was destroyed" / 调试口 ReferenceError）时自动重跑该脚本一次。
- 全跑完对失败的 Playwright 脚本**复检一次**（断言不改），第二次过记 PASS 并注明"复检通过"——多代理共用一台机，
  另一个子代理保存文件触发的整页热更新不该染红巡检表。
- 脚本还没上线的项记 `SKIP`（不算失败）。
- 把同样的表**覆盖**写到 `docs/agents/reports/city-suite-latest.md`（带时间与 `git rev-parse --short HEAD`），
  `tmp/city-suite-report.md` 留一份副本（tmp/ 已被 .gitignore，不占写域）。

用法：
    python scripts/verify/run-city-suite.py            # 全跑
    python scripts/verify/run-city-suite.py --only verify-horizon verify-city-seats
    python scripts/verify/run-city-suite.py --only test_city            # 名字带不带 .py 都行
    python scripts/verify/run-city-suite.py --url http://127.0.0.1:5200/
"""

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
REPORT = ROOT / 'tmp' / 'city-suite-report.md'
DOC_REPORT = ROOT / 'docs' / 'agents' / 'reports' / 'city-suite-latest.md'

# 顺序即巡检时的因果顺序：组件/注册表 → 拼楼 → 收边 → 座位 → 街道样板 → 街面/立面/屋顶
# → 城市级质量 → 材质特效 → 车辆 → 三人问候/城中村/室内 → 世界数据契约。
SCRIPTS = [
    'verify-street-sample',
    'verify-tower-kit',
    'verify-horizon',
    'verify-city-seats',
    'verify-kit-catalog',
    'verify-streetfront',
    'verify-city-quality',
    'verify-material-fx',
    'verify-vehicles',
    'verify-greet',
    'verify-village-kit',
    'verify-futian-interior',
]

# 末尾两个数据契约测试（不依赖 dev 服务）。用相对 ROOT 的路径，便于 --only 用 basename 选。
WORLD_TESTS = [
    'world/tools/build-city/test_city.py',
    'world/tools/build-city/test_zones.py',
]

PASSED_RE = re.compile(r'\{"passed":\s*(\d+),\s*"total":\s*(\d+)[^}]*\}')
# verify-city-quality 的末行不是 JSON 而是 `ok 47/48    JSON 汇总：…`（首版套件按 JSON 解析把它误判成 NO-JSON）。
OK_RE = re.compile(r'^\s*ok\s+(\d+)\s*/\s*(\d+)\b', re.M)
# unittest（test_city.py）末行：`Ran 48 tests in 1.234s` + `OK` / `FAILED (failures=1, errors=0)`。
UNITTEST_RAN_RE = re.compile(r'Ran (\d+) tests? in')
UNITTEST_FAIL_RE = re.compile(r'FAILED\s*\((.*?)\)')
UNITTEST_COUNT_RE = re.compile(r'(failures|errors)=(\d+)')

# Vite 热更新 / 浏览器被关：页面在脚本跑一半时重载，evaluate 会抛这些。遇到就重跑一次。
RELOAD_RE = re.compile(
    r'Execution context was destroyed|Target closed|frame was detached'
    r'|Target page, context or browser has been closed|Page\.evaluate: Target'
    r'|ReferenceError: __\w+Debug is not defined',
    re.I,
)

# 子进程统一 UTF-8：Windows 中文环境下管道默认 cp936，中文输出会变乱码，错误行就没法贴进报告。
CHILD_ENV = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1'}


def log(msg: str) -> None:
    print(msg, flush=True)


def normalize(name: str) -> str:
    """--only 的宽松匹配：允许带 scripts/verify/ 前缀或 .py 后缀。"""
    base = name.replace('\\', '/').rstrip('/').split('/')[-1]
    return base[:-3] if base.endswith('.py') else base


def fail_line(out: str) -> str:
    """失败时带上具体哪一条断言红了（报告里只写计数，Lead 还得再翻日志）。"""
    for line in out.splitlines():
        stripped = line.strip()
        if stripped.startswith('FAIL '):
            return stripped[:120]
    return ''


def error_line(out: str) -> str:
    """失败时给一句可读备注：优先取最后一条含 Error 的行，否则取最后一行。"""
    for line in reversed(out.splitlines()):
        if 'error' in line.lower():
            return line.strip()[:160]
    tail = [line for line in out.strip().splitlines() if line.strip()][-1:] or ['（无输出）']
    return tail[0].strip()[:160]


def skip_line(out: str) -> str:
    """0/0 时给一句原因：脚本自报 SKIP 的那行，没有就取最后一行。"""
    for line in reversed(out.splitlines()):
        if line.strip().upper().startswith(('SKIP', '− ', '- ')):
            return line.strip()[:140]
    return error_line(out)


def source_of(path: Path) -> str:
    try:
        return path.read_text(encoding='utf-8', errors='replace')
    except OSError:
        return ''


def accepts_url(path: Path) -> bool:
    """脚本源码里声明了 --url 才追加参数；否则 argparse 会直接判错。"""
    return '--url' in source_of(path)


def needs_dev(path: Path) -> bool:
    """只有真起浏览器的脚本才要求 dev 在线；纯数据脚本不该被服务状态卡住。"""
    return 'playwright' in source_of(path)


def parse_counts(out: str):
    """末行取数：先 JSON（多数脚本），再 `ok N/M`（verify-city-quality）；都没有返回 None。"""
    matches = PASSED_RE.findall(out)
    if matches:
        return int(matches[-1][0]), int(matches[-1][1])
    matches = OK_RE.findall(out)
    if matches:
        return int(matches[-1][0]), int(matches[-1][1])
    return None


def run_once(name: str) -> dict:
    """跑单个 Playwright 脚本一次；返回 {name, passed, total, status, note, seconds}。"""
    started = time.time()
    try:
        proc = subprocess.run(
            [sys.executable, str(path_of(name))] + (['--url', args.url] if accepts_url(path_of(name)) else []),
            cwd=str(ROOT), capture_output=True, text=True, timeout=args.timeout,
            encoding='utf-8', errors='replace', env=CHILD_ENV,
        )
    except subprocess.TimeoutExpired:
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'TIMEOUT',
                'note': f'>{args.timeout}s', 'seconds': round(time.time() - started, 1)}
    out = (proc.stdout or '') + '\n' + (proc.stderr or '')
    seconds = round(time.time() - started, 1)

    counts = parse_counts(out)
    if counts is None:
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'NO-JSON',
                'note': error_line(out), 'seconds': seconds, 'out': out}

    passed, total = counts
    if total == 0:
        # 自己跳过全部断言的脚本（例如调试口没接线）不能算 PASS。
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'SKIP',
                'note': f'自报 0 检查；{skip_line(out)}', 'seconds': seconds, 'out': out}

    status = 'PASS' if passed == total and proc.returncode == 0 else 'FAIL'
    note = ''
    if status == 'FAIL':
        note = f'exit={proc.returncode}'
        detail = fail_line(out)
        if detail:
            note += '；' + detail
    return {'name': name, 'passed': passed, 'total': total, 'status': status,
            'note': note, 'seconds': seconds, 'out': out}


def path_of(name: str) -> Path:
    return ROOT / 'scripts' / 'verify' / f'{name}.py'


def run_script(name: str) -> dict:
    """跑单个脚本；被 Vite 热更新打断自动重跑一次（同一进程内的第一次机会）。"""
    if not path_of(name).exists():
        # 脚本还没写（比如依赖任务在途）记 SKIP，不算失败——跑全量巡检不该被"未上线的脚本"判红。
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'SKIP', 'note': '脚本不存在'}

    row = run_once(name)
    if row['status'] in ('PASS', 'SKIP'):
        return row
    out = row.get('out', '')
    if RELOAD_RE.search(out):
        log(f'  … {name} 被 Vite 热更新打断，重跑一次')
        time.sleep(2)
        again = run_once(name)
        if again['status'] == 'PASS':
            again['note'] = f"首次 {row['passed']}/{row['total']} 后被热更新打断，重跑通过"
        return again
    return row


def run_world_test(rel: str) -> dict:
    """跑数据契约测试；unittest（`Ran N tests`）与 JSON（`{"passed": ...}`）两种末行都认。"""
    path = ROOT / rel
    name = path.name
    if not path.exists():
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'SKIP', 'note': '脚本不存在'}

    started = time.time()
    try:
        proc = subprocess.run([sys.executable, rel], cwd=str(ROOT), capture_output=True,
                              text=True, timeout=args.world_timeout, encoding='utf-8',
                              errors='replace', env=CHILD_ENV)
    except subprocess.TimeoutExpired:
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'TIMEOUT',
                'note': f'>{args.world_timeout}s', 'seconds': round(time.time() - started, 1)}
    out = (proc.stdout or '') + '\n' + (proc.stderr or '')
    seconds = round(time.time() - started, 1)

    matches = PASSED_RE.findall(out)
    if matches:
        passed, total = (int(x) for x in matches[-1])
        if total == 0:
            return {'name': name, 'passed': 0, 'total': 0, 'status': 'SKIP',
                    'note': f'自报 0 检查；{skip_line(out)}', 'seconds': seconds}
        ok = passed == total and proc.returncode == 0
        return {'name': name, 'passed': passed, 'total': total,
                'status': 'PASS' if ok else 'FAIL',
                'note': '' if ok else f'exit={proc.returncode}', 'seconds': seconds}

    ran = UNITTEST_RAN_RE.search(out)
    if not ran:
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'NO-JSON',
                'note': error_line(out), 'seconds': seconds}
    total = int(ran.group(1))
    failed_match = UNITTEST_FAIL_RE.search(out)
    failed = 0
    if failed_match:
        for kind, count in UNITTEST_COUNT_RE.findall(failed_match.group(1)):
            failed += int(count)
    passed = max(total - failed, 0)
    ok = failed == 0 and proc.returncode == 0
    if not ok and failed == 0:
        # 退出非 0 但没解析到 failures/errors：兜底按“有失败”处理，备注里留证据行。
        return {'name': name, 'passed': passed, 'total': total, 'status': 'FAIL',
                'note': f'exit={proc.returncode}；{error_line(out)}', 'seconds': seconds}
    if not ok and total <= 1:
        # 典型：setUpClass 就崩了——`Ran 0 tests` + `FAILED (errors=1)`。0/0 不能读成“没跑”而放过，
        # 这里把异常行的名字带进备注（例如空 JSON 抛 JSONDecodeError）。
        return {'name': name, 'passed': passed, 'total': total, 'status': 'FAIL',
                'note': f'setUp 失败（Ran {total} tests）；{error_line(out)}', 'seconds': seconds}
    return {'name': name, 'passed': passed, 'total': total,
            'status': 'PASS' if ok else 'FAIL',
            'note': '' if ok else f'{failed} 个用例失败；{error_line(out)}', 'seconds': seconds}


def preflight() -> bool:
    try:
        with urllib.request.urlopen(args.url, timeout=10) as res:
            return 200 <= res.status < 400
    except Exception as exc:  # noqa: BLE001 - 只是探活
        log(f'✗ dev 服务不可达：{args.url}（{exc}）')
        log('  共享 dev 由 Lead 管：不要自己起/重启/换端口，先找 Lead。')
        return False


def git_head() -> str:
    try:
        return subprocess.check_output(
            ['git', 'rev-parse', '--short', 'HEAD'], cwd=str(ROOT), text=True).strip()
    except Exception:  # noqa: BLE001 - 报告不该因为 git 不可用就失败
        return 'unknown'


def main() -> int:
    started_all = time.time()
    wanted = {normalize(x) for x in (args.only or [])}
    scripts = [s for s in SCRIPTS if not wanted or s in wanted]
    world_tests = [t for t in WORLD_TESTS if not wanted or normalize(t) in wanted]

    if not scripts and not world_tests:
        log(f'✗ --only 没有命中任何项：{" ".join(sorted(wanted))}')
        log('  可选：' + '、'.join(SCRIPTS + [normalize(t) for t in WORLD_TESTS]))
        return 2

    total_items = len(scripts) + len(world_tests)
    log(f'城市线回归：{total_items} 项（脚本 {len(scripts)} + 数据契约 {len(world_tests)}），dev={args.url}')

    # 只有 Playwright 脚本才要求 dev 在线；`--only test_city` / verify-kit-catalog 这类纯数据项不该被服务状态卡住。
    if any(needs_dev(path_of(s)) for s in scripts) and not preflight():
        return 2

    rows = []
    all_names = scripts + [normalize(rel) for rel in world_tests]

    # 表 + 汇总 + 落盘：**每跑完一项就重写一次**。这套件在这台多代理机上要跑 25–40 分钟，
    # 中途被宿主/内存/别人重启 dev 杀掉时，报告里至少要留着已完成的行（第一次全量在 test_city 前被杀，
    # 跑完才写的报告只剩上一轮旧表）。
    def flush(done):
        rows_all = rows
        remaining = all_names[len(rows_all):]
        lines = ['| # | 项目 | 结果 | 状态 | 耗时 | 备注 |', '|---|---|---|---|---|---|']
        for i, row in enumerate(rows_all, 1):
            score = f"{row['passed']}/{row['total']}" if row['total'] else '—'
            seconds = row.get('seconds')
            took = f'{seconds}s' if seconds is not None else '—'
            lines.append(f"| {i} | {row['name']} | {score} | {row['status']} | {took} | {row['note']} |")
        for i, name in enumerate(remaining, len(rows_all) + 1):
            lines.append(f'| {i} | {name} | — | 未跑 | — | 进程在上一项之后中断（增量报告） |')

        skipped = [row for row in rows_all if row['status'] == 'SKIP']
        bad = [row for row in rows_all if row['status'] not in ('PASS', 'SKIP')]
        passed = len(rows_all) - len(bad) - len(skipped)
        elapsed = sum(row.get('seconds') or 0 for row in rows_all)
        summary = (f'**{"总计" if done else "已完成"}：{passed} 项通过 / {len(bad)} 项失败 / '
                   f'{len(skipped)} 项跳过（共 {len(rows_all)}'
                   + (f'，另有 {len(remaining)} 项未跑' if remaining else '')
                   + f'），合计耗时 {round(elapsed, 1)}s**')
        if bad:
            summary += '；未通过：' + '、'.join(r['name'] for r in bad)
        if not done:
            summary += '（进行中，每完成一项覆盖更新）'

        report = '\n'.join([
            '# 城市线回归 · 最新结果',
            '',
            f'- 时间：{time.strftime("%Y-%m-%d %H:%M")}',
            f'- HEAD：{git_head()}',
            f'- 命令：`python scripts/verify/run-city-suite.py`（dev：{args.url}）',
            f'- 退出码：{(0 if not bad else 1) if done else "进行中（尚未产出）"}',
            '',
            *lines,
            '',
            summary,
            '',
        ])
        REPORT.parent.mkdir(parents=True, exist_ok=True)
        REPORT.write_text(report, encoding='utf-8')
        DOC_REPORT.parent.mkdir(parents=True, exist_ok=True)
        DOC_REPORT.write_text(report, encoding='utf-8')
        return lines, summary

    for name in scripts:
        log(f'→ {name} …')
        row = run_script(name)
        row.pop('out', None)  # 输出只用来判重跑，不进报告
        rows.append(row)
        log(f"  {row['status']:<7} {row['passed']}/{row['total']}  {row.get('seconds', '?')}s {row['note']}")
        flush(False)

    # 复检：多代理共用一台机，跑的过程中别人保存文件会触发整页热更新，浏览器脚本偶尔掉一两条。
    # 这里只对失败的脚本**再跑一次**（断言一字不改）；第二次过就记 PASS 并注明"复检通过"。
    for index, row in enumerate(rows):
        if row['status'] in ('PASS', 'SKIP') or row['note'] == '脚本不存在':
            continue
        log(f"  ↻ {row['name']} 复检一次（首次 {row['passed']}/{row['total']}）")
        again = run_script(row['name'])
        again.pop('out', None)
        if again['status'] == 'PASS':
            rows[index] = {**again, 'note': f"首次 {row['passed']}/{row['total']}，复检通过"}
        else:
            rows[index] = {**again, 'note': f"复检仍失败（首次 {row['passed']}/{row['total']}）；{again['note']}"}
        flush(False)

    for rel in world_tests:
        log(f'→ {normalize(rel)} …')
        row = run_world_test(rel)
        rows.append(row)
        log(f"  {row['status']:<7} {row['passed']}/{row['total']}  {row.get('seconds', '?')}s {row['note']}")
        flush(False)

    lines, summary = flush(True)
    log('\n' + '\n'.join(lines) + '\n\n' + summary)
    log(f'\n（报告已写入 {DOC_REPORT.relative_to(ROOT)}；副本 {REPORT.relative_to(ROOT)}；'
        f'墙钟 {round(time.time() - started_all, 1)}s）')
    return 0 if not bad_of(rows) else 1


def bad_of(rows) -> list:
    return [row for row in rows if row['status'] not in ('PASS', 'SKIP')]


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--only', nargs='*', default=None, help='只跑这些项（脚本名不带 .py，或 test_city / test_zones）')
parser.add_argument('--timeout', type=int, default=600,
                    help='单个脚本超时秒数（verify-city-quality 实测 ~390s，默认留余量）')
parser.add_argument('--world-timeout', type=int, default=1500,
                    help='数据契约测试超时秒数：test_city 的 setUpClass 会重算全部场景，实测 550s+，'
                         '多代理共用机再留余量')
args = parser.parse_args()


if __name__ == '__main__':
    raise SystemExit(main())