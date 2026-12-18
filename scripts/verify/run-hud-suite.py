"""HUD / 手机线一键回归（2026-11-25，T-013）。

顺序跑一组 Playwright 验收 + tsc + vitest，每个脚本只取最后一行 `{"passed": N, "total": M}`，
最后打印一张表 + 总计；任何一项不满分 / 非 0 退出，脚本自身退出码非 0，方便 Lead 巡检一眼判断。

- 被 Vite 热更新打断（输出里出现 "Execution context was destroyed" / 调试口 ReferenceError）时自动重跑该脚本一次。
- 全跑完对失败的 Playwright 脚本**复检一次**（断言不改），第二次过记 PASS 并注明"复检通过"——4 代理共用一台机，热更新噪声不该染红巡检表。
- 打印表格（Markdown），并把同样的表**覆盖**写到 `docs/agents/reports/hud-suite-latest.md`
  （带时间与 `git rev-parse --short HEAD`），`tmp/hud-suite-report.md` 留一份副本。
- 脚本还没上线的项记 `SKIP`（不算失败）——例如依赖还没验收的 `verify-street-sample`。

用法：
    python scripts/verify/run-hud-suite.py            # 全跑
    python scripts/verify/run-hud-suite.py --only verify-subtitles verify-widgets
    python scripts/verify/run-hud-suite.py --url http://127.0.0.1:5200/
"""

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REPORT = ROOT / 'tmp' / 'hud-suite-report.md'
DOC_REPORT = ROOT / 'docs' / 'agents' / 'reports' / 'hud-suite-latest.md'
VITEST_JSON = ROOT / 'tmp' / 'hud-suite-vitest.json'

# 顺序即巡检时的因果顺序：底层 HUD → 手机 App → 手机外壳 → 场景级。
SCRIPTS = [
    'verify-phone-map',
    'verify-phone-a11y',
    'verify-clean-hud',
    'verify-prompt',
    'verify-onboarding',
    'verify-hud-theme',
    'verify-ground-route',
    'verify-phone-home',
    'verify-subtitles',
    'verify-subtitle-history',
    'verify-phone-follow',
    'verify-lock-notes',
    'verify-boot-loading',
    'verify-settings-app',
    'verify-control-center',
    'verify-widgets',
    'verify-street-sample',
]

PASSED_RE = re.compile(r'\{"passed":\s*(\d+),\s*"total":\s*(\d+)\}')
# Vite 热更新 / 浏览器被关：页面在脚本跑一半时重载，evaluate 会抛这些。遇到就重跑一次。
RELOAD_RE = re.compile(
    r'Execution context was destroyed|Target closed|frame was detached'
    r'|Target page, context or browser has been closed|Page\.evaluate: Target'
    r'|ReferenceError: __\w+Debug is not defined',
    re.I,
)


def error_line(out: str) -> str:
    """失败时给一句可读备注：优先取最后一条含 Error 的行，否则取最后一行。"""
    for line in reversed(out.splitlines()):
        if 'error' in line.lower():
            return line.strip()[:160]
    tail = [line for line in out.strip().splitlines() if line.strip()][-1:] or ['（无输出）']
    return tail[0].strip()[:160]

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
parser.add_argument('--only', nargs='*', default=None, help='只跑这些脚本名（不带 .py）')
parser.add_argument('--timeout', type=int, default=420, help='单个脚本超时秒数')
args = parser.parse_args()

scripts = [s for s in SCRIPTS if not args.only or s in args.only]


def log(msg: str) -> None:
    print(msg, flush=True)


def preflight() -> bool:
    try:
        with urllib.request.urlopen(args.url, timeout=10) as res:
            return 200 <= res.status < 400
    except Exception as exc:  # noqa: BLE001 - 只是探活
        log(f'✗ dev 服务不可达：{args.url}（{exc}）')
        log('  先起：cd world && npm run dev -- --port 5200 --host 127.0.0.1')
        return False


def run_script(name: str) -> dict:
    """跑单个 Playwright 脚本；返回 {name, passed, total, status, note}。热更新打断自动重跑一次。"""
    path = ROOT / 'scripts' / 'verify' / f'{name}.py'
    if not path.exists():
        # 脚本还没写（比如依赖任务在途）记 SKIP，不算失败——跑全量巡检不该被"未上线的脚本"判红。
        return {'name': name, 'passed': 0, 'total': 0, 'status': 'SKIP', 'note': '脚本不存在'}

    attempts = 0
    while True:
        attempts += 1
        started = time.time()
        try:
            proc = subprocess.run(
                [sys.executable, str(path), '--url', args.url],
                cwd=str(ROOT), capture_output=True, text=True, timeout=args.timeout,
            )
            out = (proc.stdout or '') + '\n' + (proc.stderr or '')
        except subprocess.TimeoutExpired:
            return {'name': name, 'passed': 0, 'total': 0, 'status': 'TIMEOUT',
                    'note': f'>{args.timeout}s', 'seconds': round(time.time() - started, 1)}

        if attempts == 1 and RELOAD_RE.search(out):
            log(f'  … {name} 被 Vite 热更新打断，重跑一次')
            time.sleep(2)
            continue

        matches = PASSED_RE.findall(out)
        seconds = round(time.time() - started, 1)
        if not matches:
            return {'name': name, 'passed': 0, 'total': 0, 'status': 'NO-JSON',
                    'note': error_line(out), 'seconds': seconds}

        passed, total = (int(x) for x in matches[-1])
        status = 'PASS' if passed == total and proc.returncode == 0 else 'FAIL'
        note = '' if status == 'PASS' else f'exit={proc.returncode}，attempts={attempts}'
        return {'name': name, 'passed': passed, 'total': total, 'status': status,
                'note': note, 'seconds': seconds}


def run_tsc() -> dict:
    started = time.time()
    proc = subprocess.run(['npx', 'tsc', '--noEmit'], cwd=str(ROOT / 'world'),
                          capture_output=True, text=True, timeout=300, shell=True)
    seconds = round(time.time() - started, 1)
    ok = proc.returncode == 0 and not proc.stdout.strip()
    return {'name': 'tsc --noEmit', 'passed': 1 if ok else 0, 'total': 1,
            'status': 'PASS' if ok else 'FAIL',
            'note': '' if ok else (proc.stdout or proc.stderr).strip().splitlines()[:1],
            'seconds': seconds}


def run_vitest() -> dict:
    started = time.time()
    VITEST_JSON.parent.mkdir(parents=True, exist_ok=True)
    # 与 Playwright 脚本同一个理由：别的代理正在保存文件时，vitest 偶发 "Unhandled Errors" 退出 1 但
    # numFailedTests=0（用例其实全过）。这种环境抖动重试一次；真有用例失败/重试仍失败才判 FAIL。
    last = None
    for attempt in (1, 2):
        if VITEST_JSON.exists():
            VITEST_JSON.unlink()
        proc = subprocess.run(
            # 顺序跑测试文件（--no-file-parallelism）：默认并行时与同时跑的 Playwright/其他代理抢 CPU，
            # vitest worker 的 RPC 会 "Timeout calling onTaskUpdate"（实测 0 个用例失败但退出 1）。
            # 顺序模式慢 ~1.5 分钟，但在这台多代理共用机上稳定拿到 JSON。（--maxWorkers 在 vitest 2 会被当成过滤词，别用。）
            ['npx', 'vitest', 'run', '--no-file-parallelism', '--reporter=json', f'--outputFile={VITEST_JSON}'],
            cwd=str(ROOT / 'world'), capture_output=True, text=True, timeout=900, shell=True,
        )
        if not VITEST_JSON.exists():
            return {'name': 'vitest run', 'passed': 0, 'total': 0, 'status': 'NO-JSON',
                    'note': '没有生成 json 报告（见 stderr）', 'seconds': round(time.time() - started, 1)}
        data = json.loads(VITEST_JSON.read_text(encoding='utf-8'))
        failed = int(data.get('numFailedTests', 0))
        total = int(data.get('numTotalTests', 0))
        passed = total - failed
        ok = failed == 0 and proc.returncode == 0
        last = {'name': 'vitest run', 'passed': passed, 'total': total,
                'status': 'PASS' if ok else 'FAIL',
                'note': '' if ok else (f'{failed} 个用例失败' if failed
                                       else f'exit={proc.returncode}，numFailedTests=0（未处理异常，或在途改动）'),
                'seconds': round(time.time() - started, 1)}
        if ok or failed:
            break
        log('  … vitest 退出码非 0 但没有失败用例（在途改动），重跑一次')
        time.sleep(2)
    return last


def main() -> int:
    log(f'HUD/手机线回归：{len(scripts)} 个脚本 + tsc + vitest，dev={args.url}')
    if not preflight():
        return 2

    rows = []
    for name in scripts:
        log(f'→ {name} …')
        row = run_script(name)
        rows.append(row)
        log(f"  {row['status']:<7} {row['passed']}/{row['total']}  {row.get('seconds', '?')}s {row['note']}")

    # 复检：这台机器是 4 个代理共用，跑的过程中别人保存文件会触发整页热更新，浏览器脚本偶尔掉一两条。
    # 这里只对失败的 Playwright 脚本**再跑一次**（断言一字不改）；第二次过就记 PASS 并注明"复检通过"，
    # 免得巡检表被环境噪声染红。tsc / vitest 不复检（它们本来就带自己的重试）。
    for row in rows:
        if row['status'] in ('PASS', 'SKIP') or not row['name'].startswith('verify-'):
            continue
        log(f"  ↻ {row['name']} 复检一次（首次 {row['passed']}/{row['total']}）")
        again = run_script(row['name'])
        if again['status'] == 'PASS':
            rows[rows.index(row)] = {**again, 'note': f"首次 {row['passed']}/{row['total']}，复检通过"}
        else:
            rows[rows.index(row)] = {**again, 'note': f"复检仍失败（首次 {row['passed']}/{row['total']}）"}

    log('→ tsc --noEmit …')
    rows.append(run_tsc())
    log(f"  {rows[-1]['status']:<7} {rows[-1].get('seconds', '?')}s")
    log('→ vitest run …')
    rows.append(run_vitest())
    log(f"  {rows[-1]['status']:<7} {rows[-1]['passed']}/{rows[-1]['total']}  {rows[-1].get('seconds', '?')}s")

    lines = ['| # | 项目 | 结果 | 状态 | 备注 |', '|---|---|---|---|---|']
    for i, row in enumerate(rows, 1):
        score = f"{row['passed']}/{row['total']}" if row['total'] else '—'
        note = row['note']
        if isinstance(note, list):
            note = ' '.join(str(x) for x in note)
        lines.append(f"| {i} | {row['name']} | {score} | {row['status']} | {note} |")

    skipped = [row for row in rows if row['status'] == 'SKIP']
    bad = [row for row in rows if row['status'] not in ('PASS', 'SKIP')]
    passed = len(rows) - len(bad) - len(skipped)
    summary = f'**总计：{passed} 项通过 / {len(bad)} 项失败 / {len(skipped)} 项跳过（共 {len(rows)}）**'
    if bad:
        summary += '；未通过：' + '、'.join(r['name'] for r in bad)

    def git_head() -> str:
        try:
            return subprocess.check_output(
                ['git', 'rev-parse', '--short', 'HEAD'], cwd=str(ROOT), text=True).strip()
        except Exception:  # noqa: BLE001 - 报告不该因为 git 不可用就失败
            return 'unknown'

    stamp = time.strftime('%Y-%m-%d %H:%M')
    report = '\n'.join([
        '# HUD / 手机线回归 · 最新结果',
        '',
        f'- 时间：{stamp}',
        f'- HEAD：{git_head()}',
        f'- 命令：`python scripts/verify/run-hud-suite.py`（dev：{args.url}）',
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

    log('\n' + '\n'.join(lines) + '\n\n' + summary)
    log(f'\n（报告已写入 {DOC_REPORT}；副本 {REPORT}）')
    return 0 if not bad else 1


if __name__ == '__main__':
    raise SystemExit(main())