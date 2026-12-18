# -*- coding: utf-8 -*-
"""W-024：临街面板件（cs_*）真的挂上 + 贴图真的生效。

为什么需要：`streetKitPlacements()` 曾经**没有任何调用方**，cs_* 贴了图也从不出现；
`loadKitAssets` 的 filter 里也没有 cs_*，所以连资产都没下载。两条都断了。
本脚本从浏览器侧断言"挂了 + map 生效"，不依赖 registry 数字。

用法（需 5200）：
    python scripts/verify/verify-kit-mounts.py --url http://127.0.0.1:5200/
    WORLD_GPU=1 ...    # 可选；默认按 chromium.mjs 走软件渲染
输出最后一行 {"passed": N, "total": N, "skipped": K}。
"""
import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
results = []


def check(label, ok, detail=None):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + label + (f': {detail}' if detail is not None else ''), flush=True)


parser = argparse.ArgumentParser()
parser.add_argument('--url', default='http://127.0.0.1:5200/')
args = parser.parse_args()

reachable = False
try:
    with urllib.request.urlopen(args.url, timeout=5) as response:
        reachable = response.status == 200
except (urllib.error.URLError, OSError, ValueError):
    reachable = False

skipped = 0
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
            cwd=ROOT / 'world', text=True))
        launch = {('executable_path' if k == 'executablePath' else k): v for k, v in launch.items()}
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch)
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)[:160]))
            # futian 单 JSON 路径：`data.buildings` 全量，临街面板才有候选楼。
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&tiles=0&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            page.wait_for_timeout(4000)
            debug = page.evaluate('window.__streetKitDebug ? window.__streetKitDebug.read() : null')
            check('B1 临街面板规划非空（streetKitPlacements 有输出）',
                  bool(debug) and (debug.get('placements') or 0) > 0,
                  {'placements': (debug or {}).get('placements')})
            meshes = page.evaluate("""() => {
              const out = [];
              __cityThreeScene.traverse(o => {
                if (o.isMesh && String(o.name || '').startsWith('city-street-panels-')) {
                  const m = o.material;
                  out.push({ name: o.name, count: o.count || 1,
                             map: !!(m && !Array.isArray(m) && m.map),
                             mat: m && !Array.isArray(m) ? m.name : null });
                }
              });
              return out;
            }""")
            check('B2 场景里挂上了 city-street-panels-* mesh', len(meshes) > 0, len(meshes))
            mapped = [m for m in meshes if m['map']]
            check('B3 至少一个面板件的 material.map 生效（贴图真的加载）',
                  bool(mapped), mapped[:3] or meshes[:3])
            check('B4 零 pageerror', not errors, errors[:2])

            # ── 瓦片路径（tiles=1，默认）：W-024 的第二个挂载点 ──
            # 单 JSON 路径 `data.buildings` 是全量楼，整城挂一次；瓦片路径每片只有本片楼，
            # 由 TileStreamer.buildLod0() 按片规划、随片卸载。这里断言瓦片里也真的挂上了。
            errors_tile = []
            page.on('pageerror', lambda e: errors_tile.append(str(e)[:160]))
            page.goto(args.url.rstrip('/') + '/?scene=futian&style=b&time=day',
                      wait_until='networkidle', timeout=180000)
            page.wait_for_function('window.__worldDebug', timeout=120000)
            # 瓦片是流式加载：等出生 3×3 片都建完（street-panels 出现）。
            try:
                page.wait_for_function(
                    "() => { let n = 0; __cityThreeScene.traverse(o => {"
                    " if (o.isMesh && String(o.name||'').startsWith('city-street-panels-')) n++; });"
                    " return n > 0; }", timeout=120000)
            except Exception:
                pass
            page.wait_for_timeout(2000)
            meshes_tile = page.evaluate("""() => {
              const out = [];
              __cityThreeScene.traverse(o => {
                if (o.isMesh && String(o.name || '').startsWith('city-street-panels-')) {
                  const m = o.material;
                  out.push({ name: o.name, count: o.count || 1,
                             map: !!(m && !Array.isArray(m) && m.map),
                             mat: m && !Array.isArray(m) ? m.name : null });
                }
              });
              return out;
            }""")
            check('T1 瓦片路径挂上了 city-street-panels-* mesh',
                  len(meshes_tile) > 0, len(meshes_tile))
            mapped_tile = [m for m in meshes_tile if m['map']]
            check('T2 瓦片路径至少一个面板件的 material.map 生效',
                  bool(mapped_tile), mapped_tile[:3] or meshes_tile[:3])
            check('T3 瓦片路径零 pageerror', not errors_tile, errors_tile[:2])

            # ── W-026：civic 立面块（crt_facade_block / pol_facade_block）──
            # 这两件以前没有任何 builder 引用，游戏里查不到 CityKit_CourtAshlar / CityKit_PolPlaster。
            # 命中楼实测在 nanshan（kind=civic 的法院/政府/检察院 + 公安局），futian 没有法院/警察局。
            # 用 nanshan 单 JSON 路径（tiles=0）断言：挂上了 + 贴图生效 + 零 pageerror。
            errors_civic = []
            page.on('pageerror', lambda e: errors_civic.append(str(e)[:160]))
            civic_ok = True
            try:
                page.goto(args.url.rstrip('/') + '/?scene=nanshan&style=b&tiles=0&time=day',
                          wait_until='networkidle', timeout=180000)
                page.wait_for_function('window.__worldDebug', timeout=120000)
                page.wait_for_timeout(4000)
            except Exception as exc:  # noqa: BLE001
                civic_ok = False
                print(f'NOTE nanshan 加载异常：{str(exc)[:120]}', flush=True)
            civic_meshes = page.evaluate("""() => {
              const out = [];
              __cityThreeScene.traverse(o => {
                if (o.isMesh && String(o.name || '').startsWith('city-civic-facade-')) {
                  const m = o.material;
                  const mats = Array.isArray(m) ? m : [m];
                  out.push({ name: o.name, count: o.count || 1,
                             map: mats.some(x => !!(x && x.map)),
                             mat: mats.map(x => x && x.name).filter(Boolean) });
                }
              });
              return out;
            }""")
            civic_debug = page.evaluate('window.__civicFacadeDebug ? window.__civicFacadeDebug.read() : null')
            # P1：场景里出现 CityKit_CourtAshlar 或 CityKit_PolPlaster（材质名或 mesh 名命中）。
            has_civic = bool(civic_meshes) and any(
                m['name'].endswith('crt_facade_block#v1') or m['name'].endswith('pol_facade_block#v1')
                for m in civic_meshes)
            # 材质名兜底：CityKit_CourtAshlar / CityKit_PolPlaster 出现在材质列表里。
            mat_names = [n for m in civic_meshes for n in (m.get('mat') or [])]
            has_civic = has_civic or any(
                ('CourtAshlar' in n) or ('PolPlaster' in n) for n in mat_names)
            check('P1 场景里出现 CityKit_CourtAshlar 或 CityKit_PolPlaster（civic 立面块挂上）',
                  has_civic, {'meshes': civic_meshes[:3], 'debug': civic_debug})
            # P2：该材质 map === true（贴图真的加载）。
            mapped_civic = [m for m in civic_meshes if m['map']]
            check('P2 civic 立面块 material.map === true（贴图生效）',
                  bool(mapped_civic), mapped_civic[:3] or civic_meshes[:3])
            # P3：零 pageerror。
            check('P3 civic 立面零 pageerror', not errors_civic, errors_civic[:2])
            # P4（W-027）：civic 立面块朝向与最近道路夹角 ≤60°（朝街边摆放）。
            # 取法：`__civicFacadeDebug.read()` 的 `facing[]`——每栋已挂楼一条，含
            # `edgeNormal`（摆放边外法线）、`roadDir`（摆放边中点指向最近道路最近点的方向）、
            # `angleDeg`（两者夹角）。这些是 street-kit-builder.civicLayout 在摆放时算的，
            # 与实例矩阵同源（同一 edge），不是另算一套。
            facing = (civic_debug or {}).get('facing') or []
            bad = [f for f in facing if (f.get('angleDeg') or 999) > 60]
            check('P4 civic 立面块朝向与最近道路夹角 ≤60°（朝街边摆放）',
                  bool(facing) and not bad,
                  {'facingCount': len(facing),
                   'maxAngle': round(max([f.get('angleDeg', 0) for f in facing], default=-1), 1),
                   'bad': bad[:3]})
            browser.close()

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results), 'skipped': skipped}))
sys.exit(0 if passed == len(results) else 1)