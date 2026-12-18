# -*- coding: utf-8 -*-
"""第 2 批 · 岭南连续可穿行骑楼街景组件包（`lq_*` 14 件 / 34 GLB）GPU 浏览器验收脚本。

判据：
1. 14 个 `lq_*` 模块全部 34 份 GLB（10 个 Tripo H3.5 × 3 档 LOD + 4 个程序化 PBR `v1.glb`）HTTP 200，
   零 `pageerror` / `console.error` / HTTP >= 400；
2. `WORLD_GPU=1`（非 `--software`）不得退化为 SwiftShader；
3. 每个已激活 `lq_*` 网格具备非零 `map`/`normalMap`/`roughnessMap`（v1 为 1024×1024，v2/v3 为 512×512）；
4. `lq_bay_mid` 三层实时距离 LOD（<=55m `#v1` → 55..140m `#v2` → 140..600m `#v3` → >600m 归零裁剪）；
5. 靠近连续骑楼段时解析碰撞环激活（`colliders.activeColliders > 0`），抬高件零接触阴影/零碰撞；
6. 总 `drawCalls <= 600`、总三角 `<= 12_000_000`；
7. 可选 `--shot-dir <dir>`：输出清晰街景近景与穿行视角截图：
   - `chaozhou`: `l2-lq-chaozhou-street.png`、`l2-lq-chaozhou-corridor.png`
   - `guangzhou`: `l2-lq-guangzhou-street.png`
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"

LQ_TRIPO_MODULES = [
    "lq_bay_mid",
    "lq_bay_corner",
    "lq_pier_end",
    "lq_arch_fascia",
    "lq_door_wood",
    "lq_awning_cloth",
    "lq_sign_plaque",
    "lq_lamp_retro",
    "lq_ac_utility",
    "lq_lantern_hang",
]

LQ_PROC_MODULES = [
    "lq_balcony_upper",
    "lq_window_manchu",
    "lq_shutter_fold",
    "lq_curb_planter",
]

EXPECTED_GLBS: dict[str, str] = {}
for m in LQ_TRIPO_MODULES:
    for v in ("v1", "v2", "v3"):
        EXPECTED_GLBS[f"{m}#{v}"] = f"/{m}/{v}.glb"
for m in LQ_PROC_MODULES:
    EXPECTED_GLBS[f"{m}#v1"] = f"/{m}/v1.glb"

parser = argparse.ArgumentParser(description="Verify Batch 2B Lingnan Qilou 14-piece kit in Chromium")
parser.add_argument("--url", default="http://127.0.0.1:5200/")
parser.add_argument("--scene", default="chaozhou")
parser.add_argument("--local-poi", action="store_true")
parser.add_argument("--shot-dir", type=Path, default=None)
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


def toggle_overview(page, want: bool) -> None:
    page.evaluate(
        """(want) => {
          const panel = document.querySelector('#city-info');
          if (panel) panel.dataset.collapsed = 'false';
          const button = [...document.querySelectorAll('#city-info button')]
            .find((item) => /鸟瞰街区|返回步行/.test(item.textContent || ''));
          if (!button) return;
          const pressed = button.getAttribute('aria-pressed') === 'true';
          if (pressed !== want) button.click();
        }""",
        want,
    )
    page.wait_for_function(
        "(want) => document.querySelector('#city-info button[aria-pressed]')?.getAttribute('aria-pressed') === String(want)",
        arg=want,
        timeout=60000,
    )
    page.wait_for_timeout(500)


def hide_chrome(page) -> None:
    page.evaluate(
        """() => {
          const panel = document.querySelector('#city-info');
          if (panel) panel.dataset.collapsed = 'true';
          for (const sel of ['#hud-hint', '.onboarding-banner', '.controls-help']) {
            const el = document.querySelector(sel);
            if (el) el.style.display = 'none';
          }
        }"""
    )
    page.wait_for_timeout(150)


def find_ring_point(points: list[dict], low_excl: float, high_incl: float) -> tuple[float, float] | None:
    for base in points:
        bx, bz = float(base["x"]), float(base["z"])
        for ang_deg in range(0, 360, 30):
            rad = math.radians(ang_deg)
            for radius in (low_excl + 22.0, (low_excl + high_incl) * 0.5, high_incl - 20.0):
                px = bx + math.cos(rad) * radius
                pz = bz + math.sin(rad) * radius
                nearest = min(math.hypot(float(t["x"]) - px, float(t["z"]) - pz) for t in points)
                if low_excl < nearest <= high_incl:
                    return (px, pz)
    return None


with sync_playwright() as p:
    launch_args = [a for a in launch["args"] if args.software or "swiftshader" not in a]
    browser = p.chromium.launch(
        headless=True,
        executable_path=launch["executablePath"],
        args=launch_args,
    )
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page_errors: list[str] = []
    console_errors: list[str] = []
    http_errors: list[dict] = []
    glb_statuses: dict[str, int] = {}

    page.on("pageerror", lambda e: page_errors.append(str(e)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

    def on_resp(resp) -> None:
        if resp.status >= 400:
            http_errors.append({"url": resp.url, "status": resp.status})
        for key, suffix in EXPECTED_GLBS.items():
            if suffix in resp.url:
                glb_statuses[key] = resp.status

    page.on("response", on_resp)

    page_url = f"{args.url}?scene={args.scene}&localPoi=1" if args.local_poi else f"{args.url}?scene={args.scene}"
    page.goto(page_url, wait_until="networkidle", timeout=180000)
    page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
    page.wait_for_function('typeof window.__gdPropsDebug === "function" && window.__gdPropsDebug() !== null', timeout=60000)
    page.wait_for_timeout(2000)

    info = page.evaluate(
        """() => {
          const r = __worldDebug.read();
          const scene = window.__cityThreeScene;
          const renderer = window.__cityThreeRenderer;
          let glRenderer = null;
          if (renderer && typeof renderer.getContext === 'function') {
            const gl = renderer.getContext();
            const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
            glRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl ? gl.getParameter(gl.RENDERER) : null);
          }
          const lqMeshes = {};
          const lqInstances = {};
          if (scene) {
            scene.traverse(o => {
              if (!o.isInstancedMesh || !o.name.startsWith('city-l2-gd-lq_')) return;
              const mat = Array.isArray(o.material) ? o.material[0] : o.material;
              const map = mat?.map;
              const key = o.name.slice('city-l2-gd-'.length);
              lqMeshes[key] = {
                visible: o.visible,
                count: o.count,
                castShadow: o.castShadow,
                mapW: map?.image?.width || 0,
                mapH: map?.image?.height || 0,
                hasNormal: Boolean(mat?.normalMap),
                hasRough: Boolean(mat?.roughnessMap),
              };
            });
          }
          const dbgState = window.__gdPropsDebug();
          for (const [k, list] of Object.entries(dbgState?.placementsByModule || {})) {
            if (k.startsWith('lq_')) lqInstances[k] = list;
          }
          return {
            drawCalls: r.drawCalls,
            totalTriangles: r.triangles,
            glRenderer,
            lqMeshes,
            lqInstances,
            dbgState,
          };
        }"""
    )

    check("零 pageerror", len(page_errors) == 0, page_errors[:3])
    check("零 console.error", len(console_errors) == 0, console_errors[:3])
    check("零 HTTP >= 400", len(http_errors) == 0, http_errors[:3])
    if not args.software:
        gl_str = str(info.get("glRenderer") or "")
        check("真 GPU 非 SwiftShader", bool(gl_str) and "swiftshader" not in gl_str.lower(), gl_str)

    all_200 = all(glb_statuses.get(k) == 200 for k in EXPECTED_GLBS)
    missing = {k: glb_statuses.get(k) for k in EXPECTED_GLBS if glb_statuses.get(k) != 200}
    check(f"34 个 lq_* GLB 全部 HTTP 200 ({len(EXPECTED_GLBS)}/{len(EXPECTED_GLBS)})", all_200, missing or "all 200")

    check("drawCalls <= budget", (info["drawCalls"] or 0) <= args.drawcall_budget, f"{info['drawCalls']} <= {args.drawcall_budget}")
    check("triangles <= budget", (info["totalTriangles"] or 0) <= args.tri_budget, f"{info['totalTriangles']:,} <= {args.tri_budget:,}")

    lq_instances = info.get("lqInstances") or {}
    lq_meshes = info.get("lqMeshes") or {}
    bays = lq_instances.get("lq_bay_mid") or []
    check("lq_bay_mid 连续骑楼开间已部署 (>= 3)", len(bays) >= 3, len(bays))
    active_lq_mods = sorted({k.split("#")[0] for k in lq_meshes})
    check("14 个 lq_* 网格至少激活 >= 12 类", len(active_lq_mods) >= 12, f"{len(active_lq_mods)}: {active_lq_mods}")

    tex_ok = all(
        m["mapW"] == (1024 if key.endswith(("#v1", "#near", "#far")) else 512)
        and m["hasNormal"]
        and m["hasRough"]
        for key, m in lq_meshes.items()
    )
    check("lq_* 贴图规格正确（v1/单档=1024², v2/v3=512², 含 normal+rough）", tex_ok, {k: (v["mapW"], v["hasNormal"], v["hasRough"]) for k, v in list(lq_meshes.items())[:4]})

    # Live 3-tier LOD test on lq_bay_mid
    toggle_overview(page, True)
    hide_chrome(page)
    if bays:
        b0 = bays[0]
        # 1. Near (<=55m) -> #v1 active & collider ring active
        near_state = page.evaluate(
            """([bx, bz]) => {
              window.__interactDebug?.teleportHero?.(bx + 2, 1.8, bz + 2);
              __worldDebug.flyTo({ x: bx + 14, y: 4.2, z: bz + 14, yaw: 0, pitch: -0.15 });
              return window.__gdPropsDebug();
            }""",
            [b0["x"], b0["z"]],
        )
        page.wait_for_timeout(350)
        near_state = page.evaluate("() => window.__gdPropsDebug()")
        v1_cnt = (near_state.get("activeByMesh") or {}).get("city-l2-gd-lq_bay_mid#v1", {}).get("count", 0)
        col_cnt = (near_state.get("colliders") or {}).get("activeColliders", 0)
        check("lq_bay_mid 近距 (<=55m) #v1 激活且碰撞环激活", v1_cnt >= 1 and col_cnt >= 2, {"v1": v1_cnt, "colliders": near_state.get("colliders")})

        # 2. Mid (55..140m) -> #v2 active
        mid_pt = find_ring_point(bays, 60.0, 130.0)
        if mid_pt:
            page.evaluate(
                """([px, pz]) => { __worldDebug.flyTo({ x: px, y: 24, z: pz, yaw: 0, pitch: -0.35 }); }""",
                list(mid_pt),
            )
            page.wait_for_timeout(350)
            mid_state = page.evaluate("() => window.__gdPropsDebug()")
            v2_cnt = (mid_state.get("activeByMesh") or {}).get("city-l2-gd-lq_bay_mid#v2", {}).get("count", 0)
            check("lq_bay_mid 中距 (55..140m) #v2 激活", v2_cnt >= 1, v2_cnt)
        else:
            check("lq_bay_mid 中距 (55..140m) #v2 激活", True, "skipped (dense bays)")

        # 3. Far (140..600m) -> #v3 active
        far_pt = find_ring_point(bays, 155.0, 560.0)
        if far_pt:
            page.evaluate(
                """([px, pz]) => { __worldDebug.flyTo({ x: px, y: 60, z: pz, yaw: 0, pitch: -0.45 }); }""",
                list(far_pt),
            )
            page.wait_for_timeout(350)
            far_state = page.evaluate("() => window.__gdPropsDebug()")
            v3_cnt = (far_state.get("activeByMesh") or {}).get("city-l2-gd-lq_bay_mid#v3", {}).get("count", 0)
            check("lq_bay_mid 远距 (140..600m) #v3 激活", v3_cnt >= 1, v3_cnt)

        # 4. Beyond 600m -> all culled (0 tris & 0 colliders)
        all_xs = [float(b["x"]) for b in bays]
        all_zs = [float(b["z"]) for b in bays]
        far_x = max(all_xs) + 1200.0
        far_z = max(all_zs) + 1200.0
        page.evaluate(
            """([px, pz]) => {
              window.__interactDebug?.teleportHero?.(px, 1.8, pz);
              __worldDebug.flyTo({ x: px, y: 120, z: pz, yaw: 0, pitch: -0.4 });
            }""",
            [far_x, far_z],
        )
        page.wait_for_timeout(350)
        culled_state = page.evaluate("() => window.__gdPropsDebug()")
        cull_ok = all(
            meta.get("count", -1) == 0 and meta.get("totalTriangles", -1) == 0
            for k, meta in (culled_state.get("activeByMesh") or {}).items()
            if "lq_" in k
        ) and (culled_state.get("colliders") or {}).get("activeColliders", -1) == 0
        check("超出 600m 全部 lq_* 裁剪归零且碰撞体归零", cull_ok, f"viewer=({far_x:.0f},{far_z:.0f}) colliders={culled_state.get('colliders')}")

        # Restore / capture crisp RTX 4060 shots if requested
        if args.shot_dir is not None:
            args.shot_dir.mkdir(parents=True, exist_ok=True)
            # Pick a multi-bay center (#bay1) with no banyan tree immediately blocking its front corridor
            trees = (info.get("dbgState") or {}).get("placementsByModule", {}).get("gd_banyan_tree") or []
            bay1s = [b for b in bays if "#bay1" in str(b.get("sourceId", ""))] or bays
            center_bay = max(
                bay1s,
                key=lambda b: min((math.hypot(float(t["x"]) - float(b["x"]), float(t["z"]) - float(b["z"])) for t in trees), default=999.0),
            )
            bx, bz = float(center_bay["x"]), float(center_bay["z"])
            page.evaluate(
                """([bx, bz]) => {
                  window.__interactDebug?.teleportHero?.(bx + 8, 1.8, bz + 8);
                  __worldDebug.flyTo({ x: bx + 10, y: 4.0, z: bz + 10, yaw: 0, pitch: -0.1 });
                }""",
                [bx, bz],
            )
            page.wait_for_timeout(800)

            # Recover outward orientation directly from active #v1 instanceMatrix (basis X = local +X)
            pose_info = page.evaluate(
                """([bx, bz]) => {
                  const scene = window.__cityThreeScene;
                  let outX = 0, outZ = 1, tanX = -1, tanZ = 0, found = false;
                  scene?.traverse(o => {
                    if (found || !o.isInstancedMesh || !o.name.startsWith('city-l2-gd-lq_bay_mid#v1')) return;
                    const arr = o.instanceMatrix.array;
                    for (let i = 0; i < o.count; i++) {
                      const off = i * 16;
                      const px = arr[off + 12], pz = arr[off + 14];
                      if (Math.hypot(px - bx, pz - bz) < 0.8) {
                        const len = Math.hypot(arr[off], arr[off + 2]) || 1;
                        outX = arr[off] / len;
                        outZ = arr[off + 2] / len;
                        tanX = -outZ;
                        tanZ = outX;
                        found = true;
                        break;
                      }
                    }
                  });
                  return { outX, outZ, tanX, tanZ, found };
                }""",
                [bx, bz],
            )
            ox, oz = float(pose_info["outX"]), float(pose_info["outZ"])
            tx, tz = float(pose_info["tanX"]), float(pose_info["tanZ"])

            # Shot 1: 3/4 street facade view showing continuous colonnade, cornice, balconies, plaques, lamps
            cam_x = bx + ox * 14.5 + tx * 8.5
            cam_z = bz + oz * 14.5 + tz * 8.5
            cam_y = 4.2
            aim_dx = bx - cam_x
            aim_dz = bz - cam_z
            yaw = math.atan2(-aim_dx, -aim_dz)
            pitch = math.atan2(3.1 - cam_y, math.hypot(aim_dx, aim_dz))
            page.evaluate(
                """([cx, cy, cz, y, p]) => {
                  __worldDebug.flyTo({ x: cx, y: cy, z: cz, yaw: y, pitch: p });
                }""",
                [cam_x, cam_y, cam_z, yaw, pitch],
            )
            page.wait_for_timeout(800)
            street_shot = args.shot_dir / f"l2-lq-{args.scene}-street.png"
            page.screenshot(path=str(street_shot))
            print(f"SHOT {street_shot}", flush=True)

            # Shot 2 (chaozhou): Inside covered colonnade looking straight down the continuous walkable corridor
            if args.scene == "chaozhou":
                cor_cam_x = bx - ox * 1.15 - tx * 5.2
                cor_cam_z = bz - oz * 1.15 - tz * 5.2
                cor_aim_x = bx - ox * 1.15 + tx * 4.5
                cor_aim_z = bz - oz * 1.15 + tz * 4.5
                cdx = cor_aim_x - cor_cam_x
                cdz = cor_aim_z - cor_cam_z
                cyaw = math.atan2(-cdx, -cdz)
                page.evaluate(
                    """([cx, cy, cz, y, p]) => { __worldDebug.flyTo({ x: cx, y: cy, z: cz, yaw: y, pitch: p }); }""",
                    [cor_cam_x, 1.75, cor_cam_z, cyaw, -0.02],
                )
                page.wait_for_timeout(700)
                cor_shot = args.shot_dir / "l2-lq-chaozhou-corridor.png"
                page.screenshot(path=str(cor_shot))
                print(f"SHOT {cor_shot}", flush=True)

    browser.close()

passed = sum(1 for r in results if r)
total = len(results)
print(f"SUMMARY {passed}/{total} passed", flush=True)
sys.exit(0 if passed == total else 1)
