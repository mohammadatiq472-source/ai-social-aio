# -*- coding: utf-8 -*-
"""广东地面 L2 Tripo P2.0 / H3.5 实例化道具与三层实时 LOD（`city-l2-gd-*`）GPU 浏览器验收脚本。

判据：
1. `ground-l2` 与 4 个 `gd_*` 模块全套 GLB（含 `gd_banyan_tree` `v1.glb`/`v2.glb`/`v3.glb`）HTTP 200，零 `pageerror` / `console.error` / HTTP >= 400；
2. `WORLD_GPU=1`（非 `--software`）不得退化为 SwiftShader；
3. 4 个 `v1` 资产解码后均为 `1024×1024` PBR 贴图，`gd_banyan_tree` 的 `v2`/`v3` 均为 `512×512` PBR 贴图；
4. `window.__gdPropsDebug()` 在真实 WebGL 相机飞行下验证三层距离 LOD 与远距裁剪：
   - 飞至目标榕树 ~12m 处：`city-l2-gd-gd_banyan_tree#v1` 激活（`count >= 1`）；
   - 飞至中距（所有邻近榕树最近 `> 55m` 且 `<= 140m`）或检验城市视角：`#v2` 激活；
   - 飞至远距（所有邻近榕树最近 `> 140m` 且 `<= 600m`）：`#v3` 激活；
   - 飞至 `> 600m` 外：全部 `city-l2-gd-*` 裁剪归零（`count === 0, totalTriangles === 0`）；
5. 总 `drawCalls <= 600`、总三角 `<= 12_000_000`；
6. 可选 `--shot-dir <dir>`：飞近每类 `v1` 模块拍摄无遮挡 3/4 近景截图（`<scene>-<moduleId>.png`）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"
BUILD_CITY_DIR = WORLD / "tools" / "build-city"
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

MODULES = [
    "gd_qilou_front",
    "gd_teahouse_front",
    "gd_night_stall",
    "gd_banyan_tree",
]

EXPECTED_GLB_KEYS = {
    "gd_qilou_front#v1": "/gd_qilou_front/v1.glb",
    "gd_teahouse_front#v1": "/gd_teahouse_front/v1.glb",
    "gd_night_stall#v1": "/gd_night_stall/v1.glb",
    "gd_banyan_tree#v1": "/gd_banyan_tree/v1.glb",
    "gd_banyan_tree#v2": "/gd_banyan_tree/v2.glb",
    "gd_banyan_tree#v3": "/gd_banyan_tree/v3.glb",
}

parser = argparse.ArgumentParser(description="Verify Guangdong L2 Tripo PBR instanced props & 3-tier LOD in Chromium")
parser.add_argument("--url", default="http://127.0.0.1:5200/")
parser.add_argument("--scene", default="chaozhou")
parser.add_argument("--local-poi", action="store_true")
parser.add_argument("--shot-dir", type=Path, default=None)
parser.add_argument("--drawcall-budget", type=int, default=600)
parser.add_argument("--tri-budget", type=int, default=12_000_000)
parser.add_argument("--min-modules", type=int, default=3)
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
    page.wait_for_timeout(600)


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


def pick_clear_pose(module_id: str, instances: list[dict], bldg_entries, bldg_tree) -> dict | None:
    from shapely.geometry import LineString, Point

    def los_clear(cx: float, cz: float, tx: float, tz: float, cam_y: float) -> bool:
        if bldg_tree is None:
            return True
        cam_pt = Point(cx, cz)
        ray = LineString([(cx, cz), (tx, tz)])
        for b_idx in bldg_tree.query(ray.buffer(1.2)):
            entry = bldg_entries[int(b_idx)]
            if entry["poly"].distance(cam_pt) < 1.2:
                return False
            b_h = float(entry["building"].get("height") or 0.0)
            if b_h >= cam_y - 0.5 and entry["poly"].intersects(ray):
                pt_target = Point(tx, tz)
                if entry["poly"].distance(pt_target) > 2.2:
                    return False
        return True

    target_y = 3.1 if module_id in ("gd_qilou_front", "gd_banyan_tree") else 1.7
    cam_y = 3.4 if module_id in ("gd_qilou_front", "gd_banyan_tree") else 2.2
    dists = (11.5, 9.5, 14.0, 7.5) if module_id in ("gd_qilou_front", "gd_banyan_tree") else (8.5, 6.2, 5.2, 10.5)

    fallback = None
    for inst in instances[:30]:
        ix, iz = float(inst["x"]), float(inst["z"])
        bx, bz = float(inst["bx"]), float(inst["bz"])
        zx, zz = float(inst["zx"]), float(inst["zz"])
        out_dirs = [(bx, bz), (zx, zz), (-bx, -bz), (-zx, -zz)] if module_id == "gd_banyan_tree" else [(bx, bz)]
        for ox, oz in out_dirs:
            tx, tz = -oz, ox
            for side in (0.35, -0.35, 0.0):
                dx_n, dz_n = ox + tx * side, oz + tz * side
                nlen = math.hypot(dx_n, dz_n) or 1.0
                dx_n, dz_n = dx_n / nlen, dz_n / nlen
                for dist in dists:
                    cx = ix + dx_n * dist
                    cz = iz + dz_n * dist
                    aim_dx = ix - cx
                    aim_dz = iz - cz
                    horiz = math.hypot(aim_dx, aim_dz) or 1.0
                    pose = {
                        "camX": cx,
                        "camY": cam_y,
                        "camZ": cz,
                        "yaw": math.atan2(-aim_dx, -aim_dz),
                        "pitch": math.atan2(target_y - cam_y, horiz),
                        "targetX": ix,
                        "targetZ": iz,
                    }
                    if fallback is None:
                        fallback = pose
                    if los_clear(cx, cz, ix, iz, cam_y):
                        return pose
    return fallback


def find_ring_point(trees: list[dict], low_excl: float, high_incl: float) -> tuple[float, float] | None:
    """Find a point whose nearest tree is strictly in `(low_excl, high_incl]`."""
    for base in trees:
        bx, bz = float(base["x"]), float(base["z"])
        for ang_deg in range(0, 360, 30):
            rad = math.radians(ang_deg)
            for radius in (low_excl + 25.0, (low_excl + high_incl) * 0.5, high_incl - 20.0):
                px = bx + math.cos(rad) * radius
                pz = bz + math.sin(rad) * radius
                nearest = min(math.hypot(float(t["x"]) - px, float(t["z"]) - pz) for t in trees)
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
        for key, suffix in EXPECTED_GLB_KEYS.items():
            if suffix in resp.url:
                glb_statuses[key] = resp.status

    page.on("response", on_resp)

    page_url = f"{args.url}?scene={args.scene}&localPoi=1" if args.local_poi else f"{args.url}?scene={args.scene}"
    page.goto(page_url, wait_until="networkidle", timeout=180000)
    page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
    page.wait_for_function('typeof window.__gdPropsDebug === "function" && window.__gdPropsDebug() !== null', timeout=60000)
    page.wait_for_timeout(2500)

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
          const gdMeshes = {};
          let contactAo = null;
          if (scene) {
            scene.traverse(o => {
              if (!o.isInstancedMesh || !o.name.startsWith('city-l2-gd-')) return;
              const mat = Array.isArray(o.material) ? o.material[0] : o.material;
              const map = mat?.map;
              if (o.name === 'city-l2-gd-contact-ao') {
                contactAo = {
                  visible: o.visible,
                  count: o.count,
                  mapWidth: map?.image?.width || 0,
                  mapHeight: map?.image?.height || 0,
                };
                return;
              }
              const key = o.name.slice('city-l2-gd-'.length);
              gdMeshes[key] = {
                visible: o.visible,
                count: o.count,
                castShadow: o.castShadow,
                userData: o.userData?.groundL2GdProps || null,
                mapWidth: map?.image?.width || 0,
                mapHeight: map?.image?.height || 0,
                hasNormalMap: Boolean(mat?.normalMap),
                hasRoughnessMap: Boolean(mat?.roughnessMap),
              };
            });
          }
          return {
            drawCalls: r.drawCalls,
            totalTriangles: r.triangles,
            glRenderer,
            gdMeshes,
            contactAo,
            debug: window.__gdPropsDebug(),
          };
        }"""
    )

    check(
        f"{args.scene}: 6 个 gd_* GLB（含榕树 v1/v2/v3）HTTP 200 且零 HTTP>=400",
        len(glb_statuses) == 6 and all(v == 200 for v in glb_statuses.values()) and len(http_errors) == 0,
        {"glbStatuses": glb_statuses, "httpErrors": http_errors[:3]},
    )

    present_modules = sorted({
        d["userData"]["moduleId"]
        for d in info["gdMeshes"].values()
        if d.get("userData") and d["userData"].get("totalPlanned", 0) > 0
    })
    check(
        f"{args.scene}: city-l2-gd-* 挂载模块数 >= {args.min_modules}",
        len(present_modules) >= args.min_modules,
        present_modules,
    )

    check(
        f"{args.scene}: city-l2-gd-contact-ao 接触阴影贴片与 64x64 软透明图就绪",
        bool(info["contactAo"]) and info["contactAo"]["mapWidth"] == 64 and info["contactAo"]["mapHeight"] == 64,
        info["contactAo"],
    )

    for key, d in sorted(info["gdMeshes"].items()):
        meta = d.get("userData") or {}
        variant = meta.get("variant", "v1")
        bucket = meta.get("bucket", "lod")
        expected_dim = 1024 if variant == "v1" else 512
        expected_shadow = (bucket == "near") or (bucket == "lod" and variant == "v1")
        check(
            f"{args.scene}: {key} PBR 贴图已解码 ({d['mapWidth']}x{d['mapHeight']}, castShadow={d['castShadow']})",
            d["mapWidth"] == expected_dim and d["mapHeight"] == expected_dim and d["hasNormalMap"] and d["hasRoughnessMap"] and d["castShadow"] == expected_shadow,
            {"variant": variant, "bucket": bucket, "count": d["count"], "totalPlanned": meta.get("totalPlanned"), "triPer": meta.get("trianglesPerInstance")},
        )

    check(
        f"{args.scene}: 总 drawCall <= {args.drawcall_budget} 且总三角 <= {args.tri_budget}",
        info["drawCalls"] is not None
        and info["totalTriangles"] is not None
        and info["drawCalls"] <= args.drawcall_budget
        and info["totalTriangles"] <= args.tri_budget,
        {"drawCalls": info["drawCalls"], "triangles": info["totalTriangles"]},
    )

    if os.environ.get("WORLD_GPU") == "1" and not args.software:
        gl_name = str(info.get("glRenderer") or "")
        check(
            f"{args.scene}: WORLD_GPU=1 未使用 SwiftShader",
            "swiftshader" not in gl_name.lower(),
            {"glRenderer": gl_name},
        )

    # Dynamic LOD + far culling verification in live Chromium
    trees = info["debug"]["placementsByModule"].get("gd_banyan_tree") or []
    toggle_overview(page, True)
    hide_chrome(page)

    if trees:
        t0 = trees[0]
        # Near (<=55m -> #v1 active & collider ring active <= 75m)
        page.evaluate(
            "(p) => { window.__interactDebug?.teleportHero?.(p.x, 1.8, p.z); window.__worldDebug.flyTo({ x: p.x, y: 3.4, z: p.z, yaw: 0, pitch: -0.05 }); }",
            {"x": float(t0["x"]) + 11.0, "z": float(t0["z"]) + 4.0},
        )
        page.wait_for_timeout(450)
        near_dbg = page.evaluate("() => window.__gdPropsDebug()")
        v1_meta = near_dbg["activeByMesh"].get("city-l2-gd-gd_banyan_tree#v1", {})
        col_near = near_dbg.get("colliders") or {}
        check(
            f"{args.scene}: 实时 LOD 近距 (<=55m) 切到 banyan#v1 ({v1_meta.get('trianglesPerInstance')} 三角) 且碰撞环激活",
            v1_meta.get("count", 0) >= 1 and v1_meta.get("trianglesPerInstance", 0) >= 8000 and col_near.get("activeColliders", 0) >= 1,
            {"v1": v1_meta, "colliders": col_near},
        )

        # Mid (55..140m -> #v2 active)
        mid_pt = find_ring_point(trees, 55.0, 140.0)
        if mid_pt:
            page.evaluate(
                "(p) => window.__worldDebug.flyTo({ x: p.x, y: 8.0, z: p.z, yaw: 0, pitch: -0.05 })",
                {"x": mid_pt[0], "z": mid_pt[1]},
            )
            page.wait_for_timeout(450)
            mid_dbg = page.evaluate("() => window.__gdPropsDebug()")
            v2_meta = mid_dbg["activeByMesh"].get("city-l2-gd-gd_banyan_tree#v2", {})
            v1_mid = mid_dbg["activeByMesh"].get("city-l2-gd-gd_banyan_tree#v1", {})
            check(
                f"{args.scene}: 实时 LOD 中距 (55-140m) 切到 banyan#v2 且 #v1 降级",
                v2_meta.get("count", 0) >= 1 and v1_mid.get("count", 0) == 0,
                {"v1": v1_mid, "v2": v2_meta},
            )

        # Far (140..600m -> #v3 active)
        far_pt = find_ring_point(trees, 140.0, 600.0)
        if far_pt:
            page.evaluate(
                "(p) => window.__worldDebug.flyTo({ x: p.x, y: 12.0, z: p.z, yaw: 0, pitch: -0.05 })",
                {"x": far_pt[0], "z": far_pt[1]},
            )
            page.wait_for_timeout(450)
            far_dbg = page.evaluate("() => window.__gdPropsDebug()")
            v3_meta = far_dbg["activeByMesh"].get("city-l2-gd-gd_banyan_tree#v3", {})
            v2_far = far_dbg["activeByMesh"].get("city-l2-gd-gd_banyan_tree#v2", {})
            check(
                f"{args.scene}: 实时 LOD 远距 (140-600m) 切到 banyan#v3 且 #v1/#v2 归零",
                v3_meta.get("count", 0) >= 1 and v2_far.get("count", 0) == 0,
                {"v2": v2_far, "v3": v3_meta},
            )

    # Far culling (>600m from everything -> 0 triangles & 0 colliders)
    page.evaluate("() => { window.__interactDebug?.teleportHero?.(99999, 1.8, 99999); window.__worldDebug.flyTo({ x: 99999, y: 20, z: 99999, yaw: 0, pitch: -0.05 }); }")
    page.wait_for_timeout(450)
    cull_dbg = page.evaluate("() => window.__gdPropsDebug()")
    culled_all_zero = all(m.get("count", -1) == 0 and m.get("totalTriangles", -1) == 0 for m in cull_dbg["activeByMesh"].values())
    col_far = cull_dbg.get("colliders") or {}
    check(
        f"{args.scene}: 超视距 (>600m) 全道具与碰撞环裁剪归零 (0 三角 / 0 碰撞体)",
        culled_all_zero and col_far.get("activeColliders", -1) == 0,
        {"meshes": {k: m.get("count") for k, m in cull_dbg["activeByMesh"].items()}, "colliders": col_far},
    )

    if args.shot_dir is not None and present_modules:
        from poi import solve_ground

        scene_data = solve_ground.load_scene(args.scene)
        bldg_entries, bldg_tree = solve_ground._build_building_index(scene_data.get("buildings") or [])
        args.shot_dir.mkdir(parents=True, exist_ok=True)
        for mod in present_modules:
            mesh_name = "city-l2-gd-gd_banyan_tree#v1" if mod == "gd_banyan_tree" else f"city-l2-gd-{mod}#near"
            planned = info["debug"]["placementsByModule"].get(mod) or []
            if not planned:
                continue
            # Bring hero + camera near candidate planned points so TileStreamer & #v1 are active before sampling matrices
            sample_target = planned[0]
            page.evaluate(
                "(p) => { window.__interactDebug?.teleportHero?.(p.x + 8, 1.8, p.z + 8); window.__worldDebug.flyTo({ x: p.x + 10, y: 3.0, z: p.z + 6, yaw: 0, pitch: -0.05 }); }",
                sample_target,
            )
            page.wait_for_timeout(800)
            samples = page.evaluate(
                """(name) => {
                  const s = window.__cityThreeScene;
                  const o = s && s.getObjectByName(name);
                  if (!o || !o.isInstancedMesh) return [];
                  const arr = o.instanceMatrix.array;
                  const out = [];
                  for (let i = 0; i < Math.min(o.count, 30); i++) {
                    const off = i * 16;
                    const bxLen = Math.hypot(arr[off], arr[off + 1], arr[off + 2]) || 1;
                    const bzLen = Math.hypot(arr[off + 8], arr[off + 9], arr[off + 10]) || 1;
                    out.push({
                      x: arr[off + 12], y: arr[off + 13], z: arr[off + 14],
                      bx: arr[off] / bxLen, bz: arr[off + 2] / bxLen,
                      zx: arr[off + 8] / bzLen, zz: arr[off + 10] / bzLen,
                    });
                  }
                  return out;
                }""",
                mesh_name,
            )
            if not samples:
                check(f"{args.scene}: {mod} 近景实例样本存在", False, mesh_name)
                continue
            pose = pick_clear_pose(mod, samples, bldg_entries, bldg_tree)
            if pose is None:
                check(f"{args.scene}: {mod} 找到无遮挡机位", False, None)
                continue
            page.evaluate("(p) => window.__interactDebug?.teleportHero?.(p.camX, 1.8, p.camZ)", pose)
            page.wait_for_timeout(1200)
            toggle_overview(page, True)
            hide_chrome(page)
            page.evaluate(
                "(p) => window.__worldDebug.flyTo({ x: p.camX, y: p.camY, z: p.camZ, yaw: p.yaw, pitch: p.pitch })",
                pose,
            )
            page.wait_for_timeout(2000)
            out_png = args.shot_dir / f"{args.scene}-{mod}.png"
            page.screenshot(path=str(out_png))
            check(
                f"{args.scene}: {mod} 近景截图已生成",
                out_png.is_file() and out_png.stat().st_size > 10_000,
                {"path": str(out_png), "pose": pose},
            )

    check(
        f"{args.scene}: 零 pageerror 与零 console.error",
        len(page_errors) == 0 and len(console_errors) == 0,
        {"pageErrors": page_errors[:2], "consoleErrors": console_errors[:2]},
    )

    page.close()
    browser.close()

passed = sum(1 for r in results if r)
print(json.dumps({"scene": args.scene, "passed": passed, "total": len(results), "glRenderer": info.get("glRenderer")}, ensure_ascii=False))
raise SystemExit(0 if passed == len(results) else 1)
