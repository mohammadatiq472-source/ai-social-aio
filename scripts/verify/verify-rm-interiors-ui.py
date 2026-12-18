# -*- coding: utf-8 -*-
"""第 3 批 · 22 件可走室内套件（`rm_*`: office / auditorium / teahouse）GPU 浏览器验收脚本。

判据：
1. 全部 22 个 `rm_*` 模块共 50 份 GLB（14 个 Tripo H3.5 × 3 档 LOD + 8 个程序化 PBR `v1.glb`）HTTP 200，
   零 `pageerror` / `console.error` / HTTP >= 400；
2. `WORLD_GPU=1`（非 `--software`）不得退化为 SwiftShader；
3. `?scene=guangzhou&style=b` 中存在全部 3 套模板试点入口（`office` / `auditorium` / `teahouse`）；
4. 逐一调用 `__worldDebug.enterInterior(buildingId)` 进入房间后：
   - `interior.state === 'inside'` 且 `heroPos.y < -500` 且 `fadeOpacity === 0`；
   - `city-interior-furniture-rm_*` 与 `city-interior-shell-rm_*` 实例网格数量 > 0，材质均挂有 `map` / `normalMap` / `roughnessMap`，`v1` 贴图长边 == 1024；
   - `drawCalls <= 600`、`triangles <= 12_000_000`；
   - 保存 `docs/shots/rm-interior-{office,auditorium,teahouse}.png`；
   - 调用 `__worldDebug.leaveInterior()` 正常退出回 `interior.state === 'outside'`；
5. 抽检 `?scene=futian&style=b`（`office` + `auditorium` 共 2 处）与 `?scene=chaozhou&style=b`（`teahouse` 1 处），零报错。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"

RM_TRIPO_MODULES = [
    "rm_of_reception",
    "rm_of_sofa_lounge",
    "rm_of_workstation",
    "rm_of_potted_ficus",
    "rm_au_podium",
    "rm_au_presidium_table",
    "rm_au_seat_row",
    "rm_au_chandelier",
    "rm_th_round_table",
    "rm_th_chair_rosewood",
    "rm_th_dimsum_cart",
    "rm_th_screen_carved",
    "rm_th_tea_counter",
    "rm_th_lantern_pendant",
]

RM_PROC_MODULES = [
    "rm_of_floor_terrazzo",
    "rm_of_ceiling_baffle",
    "rm_of_glass_partition",
    "rm_au_stage_riser",
    "rm_au_carpet_aisle",
    "rm_au_acoustic_panel",
    "rm_th_floor_tile",
    "rm_th_wall_wainscot",
]

EXPECTED_GLBS: dict[str, str] = {}
for m in RM_TRIPO_MODULES:
    for v in ("v1", "v2", "v3"):
        EXPECTED_GLBS[f"{m}#{v}"] = f"/interior/{m}/{v}.glb"
for m in RM_PROC_MODULES:
    EXPECTED_GLBS[f"{m}#v1"] = f"/interior/{m}/v1.glb"

parser = argparse.ArgumentParser(description="Verify Batch 3B 22-piece rm_* Interior Kit in Chromium")
parser.add_argument("--url", default="http://127.0.0.1:5200/")
parser.add_argument("--shot-dir", type=Path, default=ROOT / "docs" / "shots")
parser.add_argument("--drawcall-budget", type=int, default=600)
parser.add_argument("--tri-budget", type=int, default=12_000_000)
parser.add_argument("--software", action="store_true")
args = parser.parse_args()

launch = json.loads(subprocess.check_output(
    [
        "node", "--input-type=module", "-e",
        "import {chromiumLaunchOptions} from './tools/chromium.mjs'; console.log(JSON.stringify(chromiumLaunchOptions()))",
    ],
    cwd=WORLD,
    text=True,
))

results: list[bool] = []


def check(name: str, ok: bool, detail=None) -> None:
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def hide_chrome(page) -> None:
    page.evaluate(
        """() => {
          const panel = document.querySelector('#city-info');
          if (panel) panel.dataset.collapsed = 'true';
          for (const sel of ['#hud-hint', '.onboarding-banner', '.controls-help', '#nav-radar']) {
            const el = document.querySelector(sel);
            if (el) el.style.display = 'none';
          }
        }"""
    )
    page.wait_for_timeout(150)


def inspect_scene(page, url: str, track_glbs: bool = False):
    page_errors: list[str] = []
    console_errors: list[str] = []
    http_errors: list[dict] = []
    glb_statuses: dict[str, int] = {}

    def on_pageerror(e):
        page_errors.append(str(e))

    def on_console(msg):
        if msg.type == "error":
            console_errors.append(msg.text)

    def on_resp(resp):
        if resp.status >= 400:
            http_errors.append({"url": resp.url, "status": resp.status})
        if track_glbs:
            for key, suffix in EXPECTED_GLBS.items():
                if suffix in resp.url:
                    glb_statuses[key] = resp.status

    page.on("pageerror", on_pageerror)
    page.on("console", on_console)
    page.on("response", on_resp)
    try:
        page.goto(url, wait_until="networkidle", timeout=180000)
        page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
        page.wait_for_function('(__worldDebug.read().interior?.items?.length ?? 0) > 0', timeout=60000)
        page.wait_for_timeout(1000)
    finally:
        pass
    return page_errors, console_errors, http_errors, glb_statuses, on_pageerror, on_console, on_resp


with sync_playwright() as p:
    launch_args = [a for a in launch["args"] if args.software or "swiftshader" not in a]
    browser = p.chromium.launch(
        headless=True,
        executable_path=launch["executablePath"],
        args=launch_args,
    )
    page = browser.new_page(viewport={"width": 1280, "height": 800})

    # 1. Main pilot verification on guangzhou
    gz_url = f"{args.url}?scene=guangzhou&style=b"
    page_errors, console_errors, http_errors, glb_statuses, *_ = inspect_scene(page, gz_url, track_glbs=True)

    gpu_info = page.evaluate(
        """() => {
          const renderer = window.__cityThreeRenderer;
          let glRenderer = null;
          if (renderer && typeof renderer.getContext === 'function') {
            const gl = renderer.getContext();
            const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
            glRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl ? gl.getParameter(gl.RENDERER) : null);
          }
          const r = __worldDebug.read();
          return { glRenderer, interior: r.interior };
        }"""
    )

    if not args.software:
        gl_str = str(gpu_info.get("glRenderer") or "")
        check("真 GPU 非 SwiftShader", bool(gl_str) and "swiftshader" not in gl_str.lower(), gl_str)

    all_200 = all(glb_statuses.get(k) == 200 for k in EXPECTED_GLBS)
    missing = {k: glb_statuses.get(k) for k in EXPECTED_GLBS if glb_statuses.get(k) != 200}
    check(f"50 个 rm_* GLB 全部 HTTP 200 ({len(EXPECTED_GLBS)}/{len(EXPECTED_GLBS)})", all_200, missing or "all 200")

    items = (gpu_info.get("interior") or {}).get("items") or []
    by_tpl = {it["template"]: it for it in items if it.get("template") in ("office", "auditorium", "teahouse")}
    check("guangzhou 包含 3 套 rm_* 模板试点入口", set(by_tpl.keys()) == {"office", "auditorium", "teahouse"}, list(by_tpl.keys()))

    args.shot_dir.mkdir(parents=True, exist_ok=True)
    hide_chrome(page)

    for tpl in ("office", "auditorium", "teahouse"):
        item = by_tpl.get(tpl)
        if not item:
            check(f"{tpl} 试点进入并挂载 rm_* 家具+壳体", False, "missing item")
            continue
        bid = item["buildingId"]
        entered = page.evaluate("(id) => __worldDebug.enterInterior(id)", bid)
        page.wait_for_function("() => __worldDebug.read().interior?.state === 'inside'", timeout=15000)
        page.wait_for_function("() => (__worldDebug.read().interior?.fadeOpacity ?? 1) === 0", timeout=10000)
        # Aim 3rd-person orbit camera toward +Z (interior room depth runs 0..depth along +Z from spawn)
        page.evaluate(
            """() => {
              __worldDebug.setYaw(Math.PI);
              __worldDebug.setDistance(2.4);
            }"""
        )
        page.wait_for_timeout(900)

        room_state = page.evaluate(
            """() => {
              const r = __worldDebug.read();
              const hero = window.__cityHeroPos ? window.__cityHeroPos() : null;
              const scene = window.__cityThreeScene;
              const furn = {};
              const shell = {};
              const badTex = [];
              if (scene) {
                scene.traverse(o => {
                  if (!o.isInstancedMesh) return;
                  if (o.name.startsWith('city-interior-furniture-rm_')) {
                    const key = o.name.slice('city-interior-furniture-'.length);
                    furn[key] = o.count;
                    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
                    const w = mat?.map?.image?.width || 0;
                    const want = key.endsWith('#v1') ? 1024 : 512;
                    if (!mat?.map || !mat?.normalMap || !mat?.roughnessMap || w !== want) {
                      badTex.push({ key, w, want, hasMap: !!mat?.map, hasNormal: !!mat?.normalMap, hasRough: !!mat?.roughnessMap });
                    }
                  } else if (o.name.startsWith('city-interior-shell-rm_')) {
                    const key = o.name.slice('city-interior-shell-'.length);
                    shell[key] = o.count;
                    const mat = Array.isArray(o.material) ? o.material[0] : o.material;
                    const w = mat?.map?.image?.width || 0;
                    if (!mat?.map || !mat?.normalMap || !mat?.roughnessMap || w !== 1024) {
                      badTex.push({ key, w, want: 1024, hasMap: !!mat?.map, hasNormal: !!mat?.normalMap, hasRough: !!mat?.roughnessMap });
                    }
                  }
                });
              }
              return {
                state: r.interior?.state,
                fadeOpacity: r.interior?.fadeOpacity,
                drawCalls: r.drawCalls,
                triangles: r.triangles,
                heroY: hero?.y ?? null,
                furnCount: Object.keys(furn).length,
                furnInstances: Object.values(furn).reduce((a, b) => a + b, 0),
                shellCount: Object.keys(shell).length,
                shellInstances: Object.values(shell).reduce((a, b) => a + b, 0),
                badTex,
              };
            }"""
        )

        ok_enter = (
            bool(entered)
            and room_state["state"] == "inside"
            and (room_state["heroY"] is None or room_state["heroY"] < -500)
            and room_state["fadeOpacity"] == 0
            and room_state["furnCount"] >= 2
            and room_state["shellCount"] >= 2
            and len(room_state["badTex"]) == 0
            and (room_state["drawCalls"] or 0) <= args.drawcall_budget
            and (room_state["triangles"] or 0) <= args.tri_budget
        )
        check(f"guangzhou/{tpl} 进入+PBR家具壳体+预算", ok_enter, room_state)

        shot_path = args.shot_dir / f"rm-interior-{tpl}.png"
        page.screenshot(path=str(shot_path))

        left = page.evaluate("() => __worldDebug.leaveInterior()")
        page.wait_for_function("() => __worldDebug.read().interior?.state === 'outside'", timeout=10000)
        check(f"guangzhou/{tpl} 正常退出回街面", bool(left), left)

    check("guangzhou 零 pageerror", len(page_errors) == 0, page_errors[:3])
    check("guangzhou 零 console.error", len(console_errors) == 0, console_errors[:3])
    check("guangzhou 零 HTTP >= 400", len(http_errors) == 0, http_errors[:3])

    # 2. Spot-check futian (office + auditorium) and chaozhou (teahouse)
    for sc, want_tpls in (("futian", {"office", "auditorium"}), ("chaozhou", {"teahouse"})):
        p2 = browser.new_page(viewport={"width": 1280, "height": 800})
        pe, ce, he, *_ = inspect_scene(p2, f"{args.url}?scene={sc}&style=b", track_glbs=False)
        sc_items = p2.evaluate("() => __worldDebug.read().interior?.items || []")
        got_tpls = {it["template"] for it in sc_items if it.get("template")}
        check(f"{sc}  Pilots 挂载正确 ({sorted(want_tpls)})", want_tpls.issubset(got_tpls), sorted(got_tpls))
        check(f"{sc} 零错误", len(pe) == 0 and len(ce) == 0 and len(he) == 0, {"page": pe[:2], "console": ce[:2], "http": he[:2]})
        p2.close()

    browser.close()

passed = sum(1 for r in results if r)
total = len(results)
print(json.dumps({"passed": passed, "total": total}), flush=True)
sys.exit(0 if passed == total else 1)
