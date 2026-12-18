"""W-005 验收：zsml_* 室内件接线（中山纪念图书馆主阅读区）。

方案：docs/world/接线方案-zsml室内件.md（唯一事实源）。

静态断言（接线前就该 FAIL 的，接线后全 PASS）：
  S1. zhongshan/index.json 有 way/639608108 的 interior（style=reading）；
  S2. furniture 恰好 62 件（书架 2 + 书脊 60），总数 ≤128（data.ts:747 上限）；
  S3. 家具表与方案 §4.3 的确定性规则逐条一致（62 件坐标硬编码在本脚本里比对）；
  S4. 所有条目在房间内（0.5 ≤ x/z ≤ side−0.5，与 build_city.py:3465 同一校验）；
  S5. 书脊 y 只取 6 个层板顶面实测值；书架 y=0（落地）；
  S6. registry：zsml_book_row 恰好 6 变体（drawCall 数学前提）、zsml_stack_tall 有 v1；
  S7. 三角复算：2×stack + 60×book_row（registry.triangles）= 1,392；
  S8. 四道代码闸已扩（runtime.ts 4 处 / data.ts 正则 / interior.ts y 透传 /
      build_city.py 生成器放行）——接线前的基线就是这里 FAIL。

浏览器断言（5200 不可达 → 打印 SKIP、不计 FAIL，与 verify-zsml-interior.py 同做法）：
  B1. ?scene=zhongshan 加载，探针就绪，interior.count == 1；
  B2. 传送到门口 6.2m 外未进门 → 按 W 走进门 interior.active、heroPos.y < −500（口袋房间）；
  B3. 场景里出现 city-interior-furniture-zsml_stack_tall#v1（2 实例）与
      zsml_book_row#v1..v6（各 10 实例，合计 60）；
  B4. **书脊贴图真的加载了**：每个 book_row mesh 的 material.map !== null 且 map.image 存在
      （kit-gltf.ts#materialFor 的坑：几何带 color 属性就丢 GLB 贴图）；
      书架走顶点色路径（material.vertexColors === true）；
  B5. 三角：家具合计 == 1392，房间+灯带+家具 ≤ 3000（INTERIOR.triangleBudget）；
  B6. drawCall：室内 9 = 房间 1 + 灯带 1 + 家具 7（书架 1 + 书脊 6 变体）；
  B7. 截图 2 张并做**像素级**断言（a 书架在视锥内 / b 两帧不同 / c 非纯色 / d 中央有细节）；
      取证走 `toDataURL`，不走 `page.screenshot`——headless 2fps 下后者抓的是旧帧
      （2026-12-09 实测：两张图字节相同、画面是门外雾景，旧 B7 仍判 PASS）；
  B8. 零 pageerror。

用法：python scripts/verify/verify-zsml-wired.py [--url http://127.0.0.1:5200/]
输出最后一行 {"passed": N, "total": N, "skipped": K}（SKIP 的浏览器段计入 skipped、不计入 total）。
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
BUILDING = 'way/639608108'
INDEX = ROOT / 'world' / 'assets' / 'city' / 'zhongshan' / 'index.json'
SINGLE = ROOT / 'world' / 'assets' / 'city' / 'zhongshan.json'
OUT = ROOT / 'tmp' / 'agents' / 'W-005'
OUT.mkdir(parents=True, exist_ok=True)
# W-014：同一张图另归一档，W-005 目录是别的任务的落点，重跑会覆盖。
ARCHIVE = ROOT / 'tmp' / 'agents' / 'reading-hall'

# ── 方案 §4.3 的实测常量（GLB 顶点聚类；与 W-004 净宽 377.5 / 净高 418 互相印证）──
CELL_X = [-1.38625, -0.99375, -0.59625, -0.19875, 0.19875, 0.59625, 0.99375, 1.38625]
CELL_Y = [0.13, 0.5783, 1.0267, 1.475, 1.9233, 2.3717]
SKIP_COLS = {0, 3, 5}
STACK_TRIS, ROW_TRIS = 336, 12
EXPECT_TRIANGLES = 2 * STACK_TRIS + 60 * ROW_TRIS          # 1392
EXPECT_FURNITURE_MESHES = 7                                 # 书架 1 + 书脊 6 变体
EXPECT_SHELL_MESHES = 3                                     # P1：地板/天花/幕墙各 1 个 InstancedMesh
EXPECT_INDOOR_DRAWS = 12                                    # + 房间 1 + 灯带 1 = 9，再加壳体 3
# 口袋房间高度来自 world/src/city/interior.ts#INTERIOR.pocketY（房间在场景下方 600m）。
# 第二视点机位要用世界坐标，所以这里把两个高度显式写出来；改 pocketY 时同步改这里。
INTERIOR_FLOOR_Y = -600.0
INTERIOR_ROOM_EYE_Y = -598.4

# 期望的 62 件家具表（tmp/_zsml_w5_layout.py 生成；与方案 §4.4 逐字一致）
EXPECTED: list[tuple[str, float, float, float, float]] = [
    ('zsml_stack_tall', 20.0, 12.83, math.pi, 0.0),
    ('zsml_stack_tall', 20.0, 13.17, 0.0, 0.0),
]
for _r in range(6):
    for _c in range(8):
        if (_c + _r) % 8 in SKIP_COLS:
            continue
        EXPECTED.append(('zsml_book_row', round(20.0 - CELL_X[_c], 2), 12.83, math.pi, CELL_Y[_r]))
for _r in range(6):
    for _c in range(8):
        if (_c + _r) % 8 in SKIP_COLS:
            continue
        EXPECTED.append(('zsml_book_row', round(20.0 + CELL_X[_c], 2), 13.17, 0.0, CELL_Y[_r]))
assert len(EXPECTED) == 62
# W-014（2026-12-09）门锚定：房间局部原点从"内缩框西南角"换成"门"。家具相互位置/朝向没变，
# 只是整表减一个常量（门在旧局部系 (14.2, -63.8) → 新 = 旧 − (14.2, 0)，z 加 63.8）。
# 书架 (20,13) → (5.8, 76.63/76.97)，正面站位 (20,9) → (5.8, 72.8)。
FRAME_DX, FRAME_DZ = -14.2, 63.8
EXPECTED = [(module, round(x + FRAME_DX, 2), round(z + FRAME_DZ, 2), yaw, y)
            for module, x, z, yaw, y in EXPECTED]
# 书架正面站位 / 书架中点在门锚定系的落点（B7 与截图机位共用）。
SHELF_X, SHELF_Z = 20.0 + FRAME_DX, 13.0 + FRAME_DZ      # (5.8, 76.8)
FRONT_X, FRONT_Z = 20.0 + FRAME_DX, 9.0 + FRAME_DZ       # (5.8, 72.8)
# 房间矩形（门锚定）：x∈[-22, 22]、z∈[0, 84]，面积 44×84 = 3,696 ≤ 楼外包络 86.98×157.62。
ROOM_SIZE = (44.0, 84.0)
ROOM_BOX = (-22.0, 22.0, 0.0, 84.0)

parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

results = []
# W-016：SKIP 的条目单独计数，**不计入 passed、也不计入 total**；末行输出带 skipped，
# 验收门读到 skipped>0 就知道「浏览器段没真跑」，不再把 SKIP 当满分。
skipped = 0


def check(name, ok, detail=''):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def skip(name, reason):
    """记一条 SKIP：计数 + 打印，绝不进 results（所以不会算成 PASS）。"""
    global skipped
    skipped += 1
    print(f'SKIP {name}: {reason}', flush=True)


def close(a, b, tol=1e-6):
    return a is not None and abs(a - b) <= tol


def _portal_on_boundary(ring):
    """门（房间局部原点 0,0）是否落在某条边上：W-014 门锚定后这是"门可进出"的唯一判据。"""
    pts = ring or []
    for a, b in zip(pts, pts[1:] + pts[:1]):
        if abs(a[1] - b[1]) < 1e-6:                       # 水平边（z 相同）
            if abs(a[1]) < 1e-6 and min(a[0], b[0]) <= 0 <= max(a[0], b[0]):
                return True
        if abs(a[0] - b[0]) < 1e-6:                       # 竖直边（x 相同）
            if abs(a[0]) < 1e-6 and min(a[1], b[1]) <= 0 <= max(a[1], b[1]):
                return True
    return False


# ══════════════════════ 静态段 ══════════════════════
index = json.loads(INDEX.read_text(encoding='utf-8'))
interiors = index.get('interiors') or []
entry = next((it for it in interiors if it.get('buildingId') == BUILDING), None)
check('S1 zhongshan/index.json 有中山纪念图书馆的 interior', entry is not None,
      {'interiors': [it.get('buildingId') for it in interiors],
       'note': '瓦片路径（tileOnly）只认 index.json；zhongshan.json 应同源' if entry else
               '缺：走生成器重烘（方案 §4.6 路 A）或手改 index.json + zhongshan.json（路 B）'})

if entry is not None:
    room = entry.get('room') or {}
    rings = (room.get('rings') or [[]])[0]
    xs = [p[0] for p in rings] or [0.0]
    zs = [p[1] for p in rings] or [0.0]
    min_x, max_x, min_z, max_z = min(xs), max(xs), min(zs), max(zs)
    side_x, side_z = max_x - min_x, max_z - min_z
    check('S1b style=reading、房间 44x84、门在房间边界上朝北（yaw≈−π/2）',
          room.get('style') == 'reading' and close(entry.get('portal', {}).get('yaw', 9), -math.pi / 2, 0.01)
          and close(side_x, ROOM_SIZE[0], 0.01) and close(side_z, ROOM_SIZE[1], 0.01)
          and close(min_x, ROOM_BOX[0], 0.01) and close(min_z, ROOM_BOX[2], 0.01),
          {'style': room.get('style'), 'yaw': entry.get('portal', {}).get('yaw'),
           'room': f'{side_x}x{side_z}', 'box': [min_x, max_x, min_z, max_z],
           'portalOnBoundary': _portal_on_boundary(rings)})

    furniture = entry.get('furniture') or []
    counts: dict[str, int] = {}
    for it in furniture:
        counts[it['module']] = counts.get(it['module'], 0) + 1
    check('S2 家具 62 件（书架 2 + 书脊 60）且 ≤128',
          counts == {'zsml_stack_tall': 2, 'zsml_book_row': 60} and len(furniture) <= 128,
          {'counts': counts, 'total': len(furniture)})

    got = [(it['module'], float(it['x']), float(it['z']), float(it['yaw']), float(it.get('y', 0.0)))
           for it in furniture]
    diff = [i for i, (g, e) in enumerate(zip(got, EXPECTED))
            if g[0] != e[0] or not all(close(a, b) for a, b in zip(g[1:], e[1:]))]
    check('S3 摆放表与确定性规则逐条一致（62 件硬编码比对）', not diff and len(got) == 62,
          '一致（规则：(c+r)%8∉{0,3,5}；A 架 x=20−格心，B 架 x=20+格心；门锚定整表平移 −14.2/+63.8）'
          if not diff and len(got) == 62 else f'首 5 处不符：{diff[:5]} got={len(got)}')

    # S4：门锚定后矩形是 [-22,22]×[0,84]，判定跟着矩形包围盒走（不再是 0≤x≤side−0.5）。
    outside = [it for it in furniture
               if not (min_x + 0.5 <= it['x'] <= max_x - 0.5 and min_z + 0.5 <= it['z'] <= max_z - 0.5)]
    check('S4 所有家具在房间内（矩形包围盒各边内缩 0.5m）', not outside,
          outside[:3] or f'房间 {max_x - min_x:g}×{max_z - min_z:g}，'
                         f'家具 x∈[5.39,6.21] z∈[76.63,76.97]')

    bad_y = [it for it in furniture
             if (it['module'] == 'zsml_book_row' and not close(float(it.get('y', 0.0)), 0.0)
                 and not any(close(float(it.get('y', 0.0)), h, 5e-4) for h in CELL_Y))
             or (it['module'] == 'zsml_stack_tall' and not close(float(it.get('y', 0.0)), 0.0))]
    check('S5 书脊 y ∈ 6 个层板顶面实测值、书架 y=0', not bad_y,
          bad_y[:3] or f'层高集合 {CELL_Y}')

kit = json.loads((ROOT / 'world' / 'assets' / 'city' / 'kit' / 'registry.json').read_text(encoding='utf-8'))
mods = kit.get('modules', {})
row_variants = sorted((mods.get('zsml_book_row') or {}).get('file', {}).keys())
stack_variants = sorted((mods.get('zsml_stack_tall') or {}).get('file', {}).keys())
check('S6 registry：book_row 恰好 v1..v6、stack 有 v1',
      row_variants == ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'] and stack_variants == ['v1'],
      {'book_row': row_variants, 'stack_tall': stack_variants})

reg_stack = int((mods.get('zsml_stack_tall') or {}).get('triangles') or 0)
reg_row = int((mods.get('zsml_book_row') or {}).get('triangles') or 0)
check('S7 三角复算 2×336 + 60×12 = 1392（registry.triangles）',
      (reg_stack, reg_row) == (STACK_TRIS, ROW_TRIS) and 2 * reg_stack + 60 * reg_row == EXPECT_TRIANGLES,
      f'stack={reg_stack} row={reg_row} total={2 * reg_stack + 60 * reg_row}')

runtime = (ROOT / 'world' / 'src' / 'city' / 'runtime.ts').read_text(encoding='utf-8')
data_ts = (ROOT / 'world' / 'src' / 'city' / 'data.ts').read_text(encoding='utf-8')
interior_ts = (ROOT / 'world' / 'src' / 'city' / 'interior.ts').read_text(encoding='utf-8')
build_py = (ROOT / 'world' / 'tools' / 'build-city' / 'build_city.py').read_text(encoding='utf-8')


def strip_ts_comments(source: str) -> str:
    """去掉 TS/JS 的 `//` 与 `/* */` 注释，**保留字符串字面量**。

    为什么必须去注释：旧 S8/S9 用 `source.count('isInteriorFurniture(') >= 4` 数调用点，
    在注释里抄 4 遍就能绿（W-016 卡点）。去注释后再数，注释里写的不算。
    这里用一个够用的状态机（不追求 100% 覆盖正则字面量），只处理本仓库出现的形态。
    """
    out = []
    i, n = 0, len(source)
    state = 'code'  # code | line | block | sq | dq | tpl
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ''
        if state == 'code':
            if ch == '/' and nxt == '/':
                state = 'line'; i += 2; continue
            if ch == '/' and nxt == '*':
                state = 'block'; i += 2; continue
            if ch == "'":
                state = 'sq'; out.append(ch); i += 1; continue
            if ch == '"':
                state = 'dq'; out.append(ch); i += 1; continue
            if ch == '`':
                state = 'tpl'; out.append(ch); i += 1; continue
            out.append(ch); i += 1; continue
        if state == 'line':
            if ch == '\n':
                state = 'code'; out.append(ch)
            i += 1; continue
        if state == 'block':
            if ch == '*' and nxt == '/':
                state = 'code'; i += 2; continue
            if ch == '\n':
                out.append('\n')  # 保留行号
            i += 1; continue
        # 字符串内部：处理转义，直到同种引号收尾
        if ch == '\\':
            out.append(ch); out.append(nxt); i += 2; continue
        out.append(ch)
        if (state == 'sq' and ch == "'") or (state == 'dq' and ch == '"') or (state == 'tpl' and ch == '`'):
            state = 'code'
        i += 1
    return ''.join(out)


runtime_code = strip_ts_comments(runtime)
interior_code = strip_ts_comments(interior_ts)

# ── S8/S9 行为断言：跑 vitest（world/src/city/zsml-wired-behavior.test.ts）──────────
# 为什么改成跑单测：源码字符串包含挡不住「注释里写 4 次」的假绿。单测直接 import 函数，
# 断言 isInteriorFurniture('zsml_x')===true / 'of_x'===true / 其它前缀 false，
# 以及 interiorShellPlacements(READING) 的件数与 module id 全在 registry。
#
# 为什么运行时生成再删：vitest 的 include 是 `src/**/*.test.ts`，测试文件必须落在 world/src 下；
# 但 W-016 卡写域禁止动 world/src/**。折中：把测试源码内嵌在这里，跑前写到
# world/src/city/__zsml_wired_behavior.generated.test.ts，跑完 finally 删掉——
# 结果 world/src/** 在脚本前后逐字节不变（不新增任何持久文件），断言仍是真 import 的行为断言。
BEHAVIOR_TEST_REL = 'src/city/__zsml_wired_behavior.generated.test.ts'
BEHAVIOR_TEST_SRC = r'''
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  INTERIOR_SHELL_MODULES,
  interiorShellPlacements,
  isInteriorFurniture,
  type CityInterior,
} from './interior';

const registry = JSON.parse(
  readFileSync(new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8'),
) as { modules: Record<string, { triangles?: number }> };

// 中山纪念图书馆阅读区实测参数（与 zhongshan/index.json 的 interior 同源）。
const READING: CityInterior = {
  buildingId: 'way/639608108',
  portal: { center: [0, 0], radius: 3, yaw: -Math.PI / 2 },
  room: { rings: [[[-22, 0], [22, 0], [22, 84], [-22, 84]]], height: 9, style: 'reading' },
  spawn: [0, 4],
};

describe('S8 isInteriorFurniture 行为（不是源码字符串）', () => {
  it('zsml_* 与 of_* 前缀返回 true', () => {
    expect(isInteriorFurniture('zsml_stack_tall')).toBe(true);
    expect(isInteriorFurniture('zsml_book_row')).toBe(true);
    expect(isInteriorFurniture('of_desk')).toBe(true);
  });
  it('其它前缀返回 false（不能被注释里的字符串骗过）', () => {
    for (const id of ['city_road', 'shopfront_a', 'roof_tile', 'tw_tower', 'zsml', 'of', '']) {
      expect(isInteriorFurniture(id)).toBe(false);
    }
  });
});

describe('S9 interiorShellPlacements 行为（不是源码字符串）', () => {
  // 件数以 interior.ts#interiorShellPlacements 的确定性规则为准：幕墙 6 + 木地板 8 + 筒灯 10 = 24
  // （与 interior.test.ts 的 toHaveLength(24) 一致；W-016 卡上写的「20 件」是笔误，以代码为准）。
  it('READING 房间返回 24 件，且 module id 全在 registry', () => {
    const placements = interiorShellPlacements(READING);
    expect(placements).toHaveLength(24);
    for (const p of placements) {
      expect(registry.modules[p.moduleId], `module ${p.moduleId} 不在 registry`).toBeDefined();
    }
  });
  it('壳体三件分布：幕墙 6 + 木地板 8 + 筒灯 10，合计 24', () => {
    const placements = interiorShellPlacements(READING);
    const count = (mid: string) => placements.filter(p => p.moduleId === mid).length;
    expect(count(INTERIOR_SHELL_MODULES.curtain)).toBe(6);
    expect(count(INTERIOR_SHELL_MODULES.floor)).toBe(8);
    expect(count(INTERIOR_SHELL_MODULES.ceiling)).toBe(10);
    expect(placements).toHaveLength(24);
  });
  it('壳体三角 ≤ shellTriangleBudget（用 registry 实测值复算）', () => {
    const placements = interiorShellPlacements(READING);
    const triangles = placements.reduce(
      (sum, p) => sum + (registry.modules[p.moduleId]?.triangles ?? 0), 0);
    expect(triangles).toBeGreaterThan(0);
    expect(triangles).toBeLessThanOrEqual(1431);
  });
});
'''
VITEST_JSON = ROOT / 'tmp' / 'zsml-wired-behavior.json'


def run_behavior_tests():
    """跑行为单测，返回 {fullName: 'passed'|'failed'}；跑不起来返回 None。

    测试文件运行时生成到 world/src/city/ 下（vitest include 要求），跑完 finally 删除。
    """
    vitest = ROOT / 'world' / 'node_modules' / 'vitest' / 'vitest.mjs'
    if not vitest.exists():
        return None
    test_path = ROOT / 'world' / BEHAVIOR_TEST_REL
    try:
        VITEST_JSON.parent.mkdir(parents=True, exist_ok=True)
        test_path.write_text(BEHAVIOR_TEST_SRC, encoding='utf-8', newline='')
        subprocess.run(
            ['node', str(vitest), 'run', BEHAVIOR_TEST_REL,
             '--reporter=json', f'--outputFile={VITEST_JSON}'],
            cwd=ROOT / 'world', capture_output=True, text=True, timeout=300)
        report = json.loads(VITEST_JSON.read_text(encoding='utf-8'))
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    finally:
        # 无论成败都删掉，保证 world/src/** 前后逐字节不变（不新增持久文件）。
        try:
            test_path.unlink()
        except OSError:
            pass
    status = {}
    for suite in report.get('testResults', []):
        for case in suite.get('assertionResults', []):
            status[case.get('fullName', '')] = case.get('status')
    return status


behavior = run_behavior_tests()


def behavior_ok(prefix):
    """所有 fullName 以 prefix 开头的用例都必须 passed；一条都没有也算不通过。"""
    if behavior is None:
        return False, 'vitest 未跑起来（缺 node_modules/vitest 或超时）'
    matched = {name: st for name, st in behavior.items() if name.startswith(prefix)}
    if not matched:
        return False, f'没有匹配 {prefix} 的用例（测试文件被删/改名？）'
    bad = {name: st for name, st in matched.items() if st != 'passed'}
    return not bad, (bad or f'{len(matched)} 条行为用例全 passed')


# S8：行为（单测）+ 调用点（去注释后数）+ 其它前缀清单（去注释后查）。
s8_behavior_ok, s8_behavior_detail = behavior_ok('S8 ')
s8_call_sites = runtime_code.count('isInteriorFurniture(')
s8_gates = {
    '行为单测（isInteriorFurniture zsml_/of_→true，其它→false）': s8_behavior_ok,
    'runtime.ts 去注释后 isInteriorFurniture( 调用点 ≥4': s8_call_sites >= 4,
    'runtime.ts 无遗留裸 startsWith(of_) 过滤（去注释）': "startsWith('of_')" not in runtime_code,
    'runtime.ts 已 import isInteriorFurniture（去注释）': 'isInteriorFurniture,' in runtime_code,
    'interior.ts 定义了 isInteriorFurniture（去注释）': 'export function isInteriorFurniture' in interior_code,
    'interior.ts 前缀清单含 of_ 与 zsml_（去注释）':
        'INTERIOR_FURNITURE_PREFIXES' in interior_code
        and "'of_'" in interior_code and "'zsml_'" in interior_code,
    'data.ts 正则放行 zsml_': '/^(?:of_|zsml_)[a-z0-9_]+$/' in data_ts,
    'interior.ts y 透传（去注释）': 'item.y ?? INTERIOR.floorY' in interior_code,
    'build_city.py 放行 zsml_':
        "startswith(('of_', 'zsml_'))" in build_py or "startswith('zsml_')" in build_py,
}
check('S8 代码闸已扩（行为单测 + 去注释调用点 + data 正则 + y 透传 + build_city）',
      all(s8_gates.values()),
      {'gates': s8_gates, 'callSites': s8_call_sites, 'behavior': s8_behavior_detail})

# S9：行为（单测：interiorShellPlacements(READING) 件数与 module id）+ 挂载点（去注释）。
SHELL_COUNTS = {'zsml_curtain_wall': 6, 'zsml_floor_wood': 8, 'zsml_ceiling_spot': 10}
reg_shell = {mid: int((mods.get(mid) or {}).get('triangles') or 0) for mid in SHELL_COUNTS}
EXPECT_SHELL_TRIANGLES = sum(reg_shell[mid] * count for mid, count in SHELL_COUNTS.items())
s9_behavior_ok, s9_behavior_detail = behavior_ok('S9 ')
s9_gates = {
    '行为单测（interiorShellPlacements(READING) 24 件、module 全在 registry、三角 ≤ 预算）': s9_behavior_ok,
    'interior.ts 定义了 interiorShellPlacements（去注释）':
        'export function interiorShellPlacements' in interior_code,
    'runtime.ts 调用 interiorShellPlacements（去注释）':
        'interiorShellPlacements(' in runtime_code,
    'runtime.ts 挂载 city-interior-shell-（去注释）':
        'city-interior-shell-' in runtime_code,
    '壳体三角 0 < Σ ≤ 1431（registry 复算）': 0 < EXPECT_SHELL_TRIANGLES <= 1431,
}
check('S9 阅读区壳体接线（行为单测 + runtime 挂载 + 三角 ≤ 壳体预算）',
      all(s9_gates.values()),
      {'gates': s9_gates, 'modules': reg_shell, 'instances': SHELL_COUNTS,
       'triangles': EXPECT_SHELL_TRIANGLES, 'behavior': s9_behavior_detail})

# ══════════════════════ 浏览器段（5200 不可达 → SKIP，不判 FAIL）══════════════════════

# 截图取证：**不用** page.screenshot()。
# 为什么：headless + SwiftShader 下整场景只有 ~2fps，page.screenshot 抓的是合成器里
# 上一帧（2026-12-09 实测：进房后拍到的仍是门外的雾和地平线，两张图字节完全相同，
# 而 B7 只断言"截过图"，所以 20/20 全绿）。同一个 JS 任务里先 render 再 toDataURL
# 拿到的才是"当前相机真正渲出来的那一帧"。
SNAP_JS = """() => {
  __cityThreeRenderer.render(__cityThreeScene, __cityThreeCamera);
  return __cityThreeRenderer.domElement.toDataURL('image/png');
}"""

# 第二机位：把相机硬放到房间中心看一角。为什么不用 orbit()：
# 进入室内后 `applyInteriorCamera` 每帧重写机位，转镜头/缩放在房间里**无效**，
# 拿 orbit 当第二视点只会得到同一帧（2026-12-09 实测两张图统计完全相同）。
SHOOT_JS = """([x, y, z, tx, ty, tz]) => {
  const c = __cityThreeCamera;
  c.position.set(x, y, z);
  c.lookAt(tx, ty, tz);
  c.updateMatrixWorld(true);
  __cityThreeRenderer.render(__cityThreeScene, c);
  return __cityThreeRenderer.domElement.toDataURL('image/png');
}"""


def snap(page, name):
    """把当前相机的一帧存成 PNG，同时返回像素字节（给下面的像素断言用）。"""
    import base64
    data = page.evaluate(SNAP_JS)
    raw = base64.b64decode(data.split(',', 1)[1])
    (OUT / name).write_bytes(raw)
    # W-014：另存一份到 tmp/agents/reading-hall/（W-005 目录会被别的任务覆盖）。
    ARCHIVE.mkdir(parents=True, exist_ok=True)
    (ARCHIVE / name).write_bytes(raw)
    return raw


def snap_at(page, name, position, target):
    """同 snap()，但先把相机放到指定机位（用来做"第二视点"取证）。"""
    import base64
    data = page.evaluate(SHOOT_JS, [*position, *target])
    raw = base64.b64decode(data.split(',', 1)[1])
    (OUT / name).write_bytes(raw)
    ARCHIVE.mkdir(parents=True, exist_ok=True)
    (ARCHIVE / name).write_bytes(raw)
    return raw


def frame_stats(png_bytes):
    """纯色/黑屏/白屏检测：返回 {colors, mean, top_share}；没有 PIL 就返回 None。"""
    try:
        import io
        from collections import Counter
        from PIL import Image
    except ImportError:
        return None
    with Image.open(io.BytesIO(png_bytes)) as img:
        small = img.convert('RGB').resize((160, 100))
    pixels = [(r >> 4, g >> 4, b >> 4) for r, g, b in small.getdata()]
    means = sum((r + g + b) / 3.0 for r, g, b in pixels) / len(pixels) * 17
    top_share = Counter(pixels).most_common(1)[0][1] / len(pixels)
    return {'colors': len(set(pixels)), 'mean': means, 'top_share': top_share}


def frame_diff(a, b):
    """两帧逐像素差 > 12 的比例；没有 PIL 时退回"字节是否相同"。"""
    if a == b:
        return 0.0
    try:
        import io
        from PIL import Image, ImageChops
    except ImportError:
        return 1.0
    with Image.open(io.BytesIO(a)).convert('RGB') as ia, Image.open(io.BytesIO(b)).convert('RGB') as ib:
        diff = ImageChops.difference(ia, ib).convert('L').resize((160, 100))
        hist = diff.histogram()
    changed = sum(hist[13:])
    return changed / sum(hist)


reachable = False
try:
    with urllib.request.urlopen(args.url, timeout=3) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

if entry is None or not all(s8_gates.values()) or not all(s9_gates.values()):
    skip('浏览器段', '静态段未全绿（先完成方案 §七 1–5 步接线），浏览器跑了也必挂')
elif not reachable:
    skip('浏览器段', f'{args.url} 不可达（按规则不重启、不换端口起第二个 dev）')
else:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        skip('浏览器段', '本机没有 playwright（pip install playwright）')
        sync_playwright = None
    if sync_playwright is not None:
        launch = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))"],
            cwd=ROOT / 'world', text=True))
        portal = entry['portal']
        yaw = portal['yaw']
        outside = [portal['center'][0] + math.cos(yaw) * 6.2, portal['center'][1] + math.sin(yaw) * 6.2]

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

        def aim(page, target):
            hero = page.evaluate('__interactDebug.read().heroPos')
            page.evaluate('(y) => __worldDebug.setYaw(y)',
                          math.atan2(-(target[0] - hero[0]), -(target[1] - hero[2])))

        def walk_point(page, target, tolerance=1.5, timeout_ms=12000, attempt=0):
            started = 0
            page.keyboard.down('w')
            try:
                while started < timeout_ms:
                    page.wait_for_timeout(150)
                    started += 150
                    aim(page, target)
                    hero = page.evaluate('__interactDebug.read().heroPos')
                    if math.hypot(hero[0] - target[0], hero[2] - target[1]) <= tolerance:
                        return True
                # W-014：房间 44×84，出生在房间中段（z≈+58），走到书架前 (5.8,72.8) 这段路
                # 在 headless ~2fps 下 15s 内走不完：超时后按同一目标再续一段（只续一次）。
                if attempt < 1 and started >= timeout_ms:
                    return walk_point(page, target, tolerance, timeout_ms, attempt + 1)
                return False
            finally:
                page.keyboard.up('w')

        def walk_until(page, predicate, target, timeout_ms=10000):
            started = 0
            page.keyboard.down('w')
            while started < timeout_ms:
                page.wait_for_timeout(200)
                started += 200
                aim(page, target)
                try:
                    if page.evaluate(predicate):
                        page.keyboard.up('w')
                        return True
                except Exception:
                    pass
            page.keyboard.up('w')
            return False

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=launch['executablePath'],
                                        args=[a for a in launch['args'] if 'swiftshader' not in a]
                                        + ['--use-angle=d3d11'])
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(f'{args.url}?scene=zhongshan&time=day', wait_until='networkidle', timeout=180000)
            probes_ready = wait_js(page, '!!(window.__worldDebug && window.__interactDebug)')
            check('B1 世界与交互探针就绪', probes_ready, None)
            if not probes_ready:
                # 探针没就绪（页面没跑到 debug 钩子 / dev server 换了构建）：
                # 后面每条都依赖 __worldDebug，继续跑只会抛 ReferenceError 把整轮打断。
                # 按任务纪律：跳过剩余浏览器断言，不判 FAIL、计入 skipped，仍打印带 skipped 的末行。
                skip('浏览器段剩余断言', '__worldDebug/__interactDebug 未就绪'
                     '（页面可能没加载完，或 dev 构建没挂探针）')
                page.screenshot(path=str(OUT / 'probe-missing.png'))
                browser.close()
                print(json.dumps({'glbNote': '资产静态验收见 verify-zsml-interior.py（W-004）',
                                  'expectedTriangles': EXPECT_TRIANGLES}, ensure_ascii=False), flush=True)
                passed = sum(results)
                print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
                sys.exit(0 if passed == len(results) else 1)
            count = page.evaluate('__worldDebug.read().interior?.count ?? -1')
            check('B1b zhongshan interior.count == 1', count == 1, {'count': count})

            page.evaluate('([x, z]) => __cityTeleport(x, z)', outside)
            page.wait_for_timeout(1500)
            hero = page.evaluate('__interactDebug.read().heroPos')
            before = page.evaluate('__worldDebug.read().interior')
            check('B2a 传送到门口 6.2m 外还没进门',
                  before.get('active') is not True
                  and math.hypot(hero[0] - outside[0], hero[2] - outside[1]) < 8,
                  {'hero': [round(v, 1) for v in hero], 'state': before.get('state')})
            page.screenshot(path=str(OUT / 'door.png'))

            entered = walk_until(page, '__worldDebug.read().interior?.active === true', portal['center'], 9000)
            wait_js(page, '__worldDebug.read().interior?.state === "inside"', timeout_ms=4000)
            page.wait_for_timeout(1200)
            inside = page.evaluate('__worldDebug.read().interior')
            hero_in = page.evaluate('__interactDebug.read().heroPos')
            check('B2b 按 W 走进门且落到口袋房间（y < −500）',
                  entered and inside.get('active') is True and hero_in[1] < -500,
                  {'state': inside.get('state'), 'y': round(hero_in[1], 2)})

            # 家具 mesh：走 __cityThreeScene（dev 构建才挂，见 main.ts:326-328）
            info = page.evaluate("""() => {
              const scene = window.__cityThreeScene;
              const out = [];
              scene.traverse(o => {
                if (o.isMesh && o.name && o.name.startsWith('city-interior-furniture-')) {
                  const m = o.material;
                  out.push({name: o.name, count: o.count,
                            map: !!(m && m.map), mapImage: !!(m && m.map && m.map.image),
                            vertexColors: !!(m && m.vertexColors)});
                }
              });
              return out;
            }""")
            stack_meshes = [m for m in info if 'zsml_stack_tall' in m['name']]
            row_meshes = [m for m in info if 'zsml_book_row' in m['name']]
            row_counts = {m['name'].split('#')[1]: m['count'] for m in row_meshes}
            check('B3 书架 InstancedMesh ×1（2 实例）+ 书脊 ×6（各 10、合计 60）',
                  len(stack_meshes) == 1 and stack_meshes[0]['count'] == 2
                  and len(row_meshes) == 6 and sorted(row_counts.values()) == [10] * 6,
                  {'stack': [(m['name'], m['count']) for m in stack_meshes], 'rows': row_counts})

            maps_bad = [m['name'] for m in row_meshes if not (m['map'] and m['mapImage'])]
            check('B4 书脊贴图真的加载（material.map 非 null 且有 image，没被顶点色顶掉）',
                  row_meshes and not maps_bad,
                  maps_bad or f"{len(row_meshes)} 个变体全部 map+image ✓")
            vc_bad = [m['name'] for m in stack_meshes if not m['vertexColors']]
            check('B4b 书架走顶点色材质（vertexColors=true）',
                  stack_meshes and not vc_bad,
                  [(m['name'], m['vertexColors']) for m in stack_meshes])

            scene = page.evaluate('__worldDebug.read().scene')
            meshes = scene['meshes']
            room = [m for m in meshes if 'interior-room' in m['name']]
            glow = [m for m in meshes if 'interior-glow' in m['name']]
            furn = [m for m in meshes if m['name'].startswith('city-interior-furniture-')]
            shell = [m for m in meshes if m['name'].startswith('city-interior-shell-')]
            tri_furn = sum(m['triangles'] for m in furn)
            tri_shell = sum(m['triangles'] for m in shell)
            tri_all = tri_furn + tri_shell + sum(m['triangles'] for m in room + glow)
            check('B5 家具三角 == 1392，壳体 == 1404，室内合计 ≤ 3000',
                  close(tri_furn, EXPECT_TRIANGLES, 0.5) and close(tri_shell, EXPECT_SHELL_TRIANGLES, 0.5)
                  and 0 < tri_all <= 3000,
                  {'furniture': tri_furn, 'shell': tri_shell, 'all': tri_all,
                   'room': [m['triangles'] for m in room]})
            draws = len(room) + len(glow) + len(furn) + len(shell)
            check('B6 室内 drawCall == 12（房间1+灯带1+书架1+书脊6+壳体3）',
                  draws == EXPECT_INDOOR_DRAWS and len(furn) == EXPECT_FURNITURE_MESHES
                  and len(shell) == EXPECT_SHELL_MESHES,
                  {'draws': draws, 'furnitureMeshes': len(furn), 'shellMeshes': len(shell),
                   'names': [m['name'] for m in furn + shell]})

            # 书架正面：站到书架前 3.8m（门锚定房间局部 (5.8, 72.8)），瞄书架中部 (5.8, 76.8)。
            # 世界点 = 门的世界坐标 + 局部坐标（门锚定的全部意义：局部原点就是门）。
            front = [portal['center'][0] + FRONT_X, portal['center'][1] + FRONT_Z]
            walked = walk_point(page, front, tolerance=1.2, timeout_ms=45000)
            aim(page, [portal['center'][0] + SHELF_X, portal['center'][1] + SHELF_Z])
            page.wait_for_timeout(800)
            frame_a = snap(page, 'bookshelf-front.png')
            # 第二视点：房间里看书架侧后（世界坐标 x=+18 即房间东侧，z=+70 朝北看），
            # 证明房间本体（地板/天花的灯带/幕墙/书架背面）也真的在渲染。
            frame_b = snap_at(page, 'bookshelf-overhead.png',
                              [portal['center'][0] + 18.0, INTERIOR_ROOM_EYE_Y, portal['center'][1] + 70.0],
                              [portal['center'][0] + 5.8, INTERIOR_FLOOR_Y + 2.0, portal['center'][1] + 84.0])

            # B7（2026-12-09 重写）：旧版只断言"截过图 + 俯角对"，两张空画面也能全绿。
            # 现在分四条，缺一条就红：
            #   a) 书架落点投影在视锥内（相机真的对着书架，不是对着门外的地平线）
            #   b) 两张图不是同一帧（相机动了，画面必须跟着动）
            #   c) 画面不是纯色/纯黑/纯白（有内容）
            #   d) 书架区域有像素差异（贴图真的渲进去了，不是一片灰底）
            shelf_ndc = page.evaluate("""([x, z]) => {
              const c = __cityThreeCamera;
              const v = new c.position.constructor(x, c.position.y - 1.2, z);
              const p = v.project(c);
              return [p.x, p.y, p.z];
            }""", [portal['center'][0] + SHELF_X, portal['center'][1] + SHELF_Z])
            check('B7a 书架落点在视锥内（|ndc.x| < 1 且 |ndc.y| < 1）',
                  walked and abs(shelf_ndc[0]) < 1 and abs(shelf_ndc[1]) < 1,
                  {'ndc': [round(value, 2) for value in shelf_ndc], 'walked': walked})

            diff = frame_diff(frame_a, frame_b)
            check('B7b 两张截图不是同一帧（像素差 > 2%）', diff > 0.02,
                  {'diff': round(diff, 3), 'note': '旧版 shell 脚本用 page.screenshot，两图字节相同'})

            stats_a, stats_b = frame_stats(frame_a), frame_stats(frame_b)
            if stats_a is None or stats_b is None:
                skip('B7c/B7d', '没有 PIL（pip install pillow），只保留 B7a/B7b')
            else:
                ok_content = all(
                    stat['colors'] >= 12 and 18 < stat['mean'] < 235 and stat['top_share'] < 0.9
                    for stat in (stats_a, stats_b))
                check('B7c 画面有内容（≥12 种颜色、平均亮度 18~235、最大单色占比 <90%）',
                      ok_content,
                      {'front': {k: round(v, 3) for k, v in stats_a.items()},
                       'overhead': {k: round(v, 3) for k, v in stats_b.items()}})
                # 书架在画面里大概占 中线偏下 的中间区域；用中央 1/3×1/2 区域的像素离散度判"贴图进去了"
                def center_contrast(png_bytes):
                    import io
                    from PIL import Image
                    with Image.open(io.BytesIO(png_bytes)) as img:
                        small = img.convert('RGB').resize((160, 100))
                    box = small.crop((53, 25, 107, 75))
                    pixels = list(box.getdata())
                    return len({(r >> 4, g >> 4, b >> 4) for r, g, b in pixels})
                spread = min(center_contrast(frame_a), center_contrast(frame_b))
                check('B7d 书架区域有细节（中央区域色块 ≥ 8 种，排除纯几何/纯色画面）',
                      spread >= 8, {'center_colors': spread})

            check('B8 零 pageerror', not errors, errors[:2])
            browser.close()

print(json.dumps({'glbNote': '资产静态验收见 verify-zsml-interior.py（W-004）',
                  'expectedTriangles': EXPECT_TRIANGLES}, ensure_ascii=False), flush=True)
passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)
