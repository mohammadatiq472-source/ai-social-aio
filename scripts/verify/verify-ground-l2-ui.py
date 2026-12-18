# -*- coding: utf-8 -*-
"""地面 L2 真实地标与沿街招牌 GPU 浏览器验收（`city-l2-signs` / `city-l2-archways` / `city-l2-archway-plaques`）。

判据：
1. `ground-l2/<scene>.json` HTTP 200 加载，全页零 `pageerror`、零 `console.error`、零 HTTP ≥ 400；
2. 若该城有具名底商或水牌：`city-l2-signs` mesh 在位且可见，块数与资产匹配，单张 CanvasTexture（width > 0）；
3. 若该城有牌坊/城楼：`city-l2-archways` 与 `city-l2-archway-plaques` mesh 在位且可见，座数与双面匾额块数（2×座数）匹配，单张 CanvasTexture；
4. 隐藏/显示全部 `city-l2-*` 前后 `drawCalls` 增量 ≤ `--max-drawcall-delta`（默认 4）；
5. 总 `drawCalls` ≤ `--drawcall-budget`（默认 600）、总三角 ≤ 12,000,000；
6. 若设 `WORLD_GPU=1`（非 `--software`），渲染器不得退化为 SwiftShader；
7. 数量门槛 `--min-signs` / `--min-archways`（供反向验证）。
8. 可选 `--shot-out <png>`：传送并进入「鸟瞰街区」自由飞行，摆好正视街景/牌坊机位拍近景图。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / "world"
BUILD_CITY_DIR = WORLD / "tools" / "build-city"
if str(BUILD_CITY_DIR) not in sys.path:
    sys.path.insert(0, str(BUILD_CITY_DIR))

parser = argparse.ArgumentParser(description="Verify ground-L2 3D layers in live Chromium")
parser.add_argument("--url", default="http://127.0.0.1:5200/")
parser.add_argument("--scene", default="futian")
parser.add_argument("--min-signs", type=int, default=0)
parser.add_argument("--min-archways", type=int, default=0)
parser.add_argument("--min-street-signs", type=int, default=0)
parser.add_argument("--min-house-numbers", type=int, default=0)
parser.add_argument("--max-drawcall-delta", type=int, default=6)
parser.add_argument("--drawcall-budget", type=int, default=600)
parser.add_argument("--tri-budget", type=int, default=12_000_000)
parser.add_argument("--shot-out", type=Path, default=None)
parser.add_argument(
    "--focus-kind",
    choices=("auto", "shop", "archway", "street-sign", "house-number"),
    default="auto",
)
parser.add_argument("--focus-index", type=int, default=0)
parser.add_argument("--local-poi", action="store_true", help="使用本地 ?localPoi=1 高德合流资产（只用于本地 dev 验证）")
parser.add_argument("--software", action="store_true", help="允许 SwiftShader（仅功能验证，非 GPU 口径）")
args = parser.parse_args()

asset_path = (
    BUILD_CITY_DIR / "local-poi" / f"{args.scene}-ground-l2.json"
    if args.local_poi
    else WORLD / "assets" / "city" / "ground-l2" / f"{args.scene}.json"
)
if not asset_path.is_file():
    raise SystemExit(f"Missing ground-l2 asset: {asset_path}")
asset = json.loads(asset_path.read_text(encoding="utf-8"))

expected_shops = sum(1 for s in (asset.get("groundShops") or []) if str(s.get("name") or "").strip())
expected_boards = sum(
    1 for b in (asset.get("directoryBoards") or [])
    if any(str(e.get("name") or "").strip() for e in (b.get("entries") or []))
)
expected_signs = expected_shops + expected_boards
expected_archways = sum(1 for a in (asset.get("archways") or []) if str(a.get("name") or "").strip())
expected_street_signs = sum(
    1 for s in (asset.get("streetSigns") or [])
    if str(s.get("primaryRoad") or "").strip() and str(s.get("secondaryRoad") or "").strip()
)
expected_house_numbers = sum(
    1 for h in (asset.get("houseNumbers") or [])
    if str(h.get("houseNumber") or "").strip()
)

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
    page.wait_for_timeout(1000)


def hide_chrome_for_shot(page) -> None:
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
    page.wait_for_timeout(200)


def pick_focus_pose() -> dict | None:
    from shapely.geometry import LineString, Point
    from poi import solve_ground

    kind = args.focus_kind
    if kind == "auto":
        kind = "archway" if expected_archways > 0 else "shop"

    scene_data = solve_ground.load_scene(args.scene)
    bldg_entries, bldg_tree = solve_ground._build_building_index(scene_data.get("buildings") or [])

    def is_los_clear(
        cx: float,
        cz: float,
        tx: float,
        tz: float,
        cam_y: float,
        target_y: float | None = None,
        ignore_ids: set[str] | None = None,
    ) -> bool:
        if bldg_tree is None:
            return True
        ignore_ids = ignore_ids or set()
        cam_pt = Point(cx, cz)
        ray = LineString([(cx, cz), (tx, tz)])
        min_ray_y = min(cam_y, target_y if target_y is not None else cam_y)
        for b_idx in bldg_tree.query(ray.buffer(1.0)):
            entry = bldg_entries[int(b_idx)]
            if entry["poly"].distance(cam_pt) < 0.8:
                return False
            if entry["id"] in ignore_ids:
                continue
            b_h = float(entry["building"].get("height") or 0.0)
            if b_h >= min_ray_y - 0.5 and entry["poly"].intersects(ray):
                return False
        return True

    if kind == "archway":
        items = [a for a in (asset.get("archways") or []) if str(a.get("name") or "").strip()]
        if not items:
            return None
        cross = [a for a in items if a.get("placement") == "cross_road"]
        plaza = [a for a in items if a.get("placement") != "cross_road"]
        ordered = cross + plaza
        if args.focus_index > 0:
            ordered = ordered[args.focus_index % len(ordered):] + ordered[:args.focus_index % len(ordered)]

        fallback_pose = None
        for target in ordered:
            nx, nz = float(target["normal"][0]), float(target["normal"][1])
            nlen = math.hypot(nx, nz) or 1.0
            nx, nz = nx / nlen, nz / nlen
            tx, tz = nz, -nx
            overlap_h = target.get("overlapBuildingHeightM")
            overlap_d = target.get("overlapBuildingDepthM")
            is_crowned = isinstance(overlap_h, (int, float)) and overlap_h > 0
            if is_crowned:
                base_y = float(overlap_h) + 0.55
                beam_depth = max(2.2, min(4.8, float(overlap_d or 4.0) * 0.35))
                plaque_off = beam_depth / 2.0 + 0.14
                target_y = base_y + 2.05
                cam_y = float(overlap_h) + 2.4
                dists = (18.0, 22.0, 26.0, 15.0)
            else:
                plaque_off = 0.5
                target_y = 5.4
                cam_y = 3.0
                dists = (13.0, 16.0, 20.0, 10.5)
            ignore = {str(target["id"]).replace("osm:", "")}

            for side in (1.0, -1.0):
                snx, snz = nx * side, nz * side
                for tang_off in (0.0, 2.0, -2.0):
                    for dist in dists:
                        cx = float(target["x"]) + snx * dist + tx * tang_off
                        cz = float(target["z"]) + snz * dist + tz * tang_off
                        aim_x = float(target["x"]) + snx * plaque_off
                        aim_z = float(target["z"]) + snz * plaque_off
                        dx = aim_x - cx
                        dz = aim_z - cz
                        horiz = math.hypot(dx, dz) or 1.0
                        pose = {
                            "kind": "archway",
                            "name": target["name"],
                            "targetX": aim_x,
                            "targetZ": aim_z,
                            "camX": cx,
                            "camY": cam_y,
                            "camZ": cz,
                            "yaw": math.atan2(-dx, -dz),
                            "pitch": math.atan2(target_y - cam_y, horiz),
                        }
                        if fallback_pose is None:
                            fallback_pose = pose
                        if is_los_clear(cx, cz, aim_x, aim_z, cam_y, target_y, ignore_ids=ignore):
                            return pose
        return fallback_pose

    if kind == "street-sign":
        items = [
            s for s in (asset.get("streetSigns") or [])
            if str(s.get("primaryRoad") or "").strip() and str(s.get("secondaryRoad") or "").strip()
        ]
        if not items:
            return None
        spawn = scene_data.get("spawn") or [0.0, 0.0, 0.0]
        ordered = sorted(
            items,
            key=lambda s: math.hypot(float(s["x"]) - float(spawn[0]), float(s["z"]) - float(spawn[-1])),
        )
        if args.focus_index > 0:
            idx = args.focus_index % len(ordered)
            ordered = [ordered[idx]] + ordered
        fallback_pose = None
        for target in ordered[:25]:
            px, pz = float(target["x"]), float(target["z"])
            dx, dz = float(target["primaryDir"][0]), float(target["primaryDir"][1])
            dlen = math.hypot(dx, dz) or 1.0
            dx, dz = dx / dlen, dz / dlen
            # Approach ~38 deg off primaryDir so both crossing arms remain legible
            base_ang = math.atan2(dz, dx)
            for deg_off in (38.0, -38.0, 142.0, -142.0, 52.0, -52.0):
                ang = base_ang + math.radians(deg_off)
                vx, vz = math.cos(ang), math.sin(ang)
                for dist in (5.2, 6.5, 4.4, 8.0):
                    cx = px + vx * dist
                    cz = pz + vz * dist
                    cam_y = 2.45
                    target_y = 2.95
                    rdx, rdz = px - cx, pz - cz
                    horiz = math.hypot(rdx, rdz) or 1.0
                    pose = {
                        "kind": "street-sign",
                        "name": f"{target['primaryRoad']} / {target['secondaryRoad']}",
                        "targetX": px,
                        "targetZ": pz,
                        "camX": cx,
                        "camY": cam_y,
                        "camZ": cz,
                        "yaw": math.atan2(-rdx, -rdz),
                        "pitch": math.atan2(target_y - cam_y, horiz),
                    }
                    if fallback_pose is None:
                        fallback_pose = pose
                    if is_los_clear(cx, cz, px, pz, cam_y, target_y):
                        return pose
        return fallback_pose

    if kind == "house-number":
        items = [h for h in (asset.get("houseNumbers") or []) if str(h.get("houseNumber") or "").strip()]
        if not items:
            return None
        spawn = scene_data.get("spawn") or [0.0, 0.0, 0.0]
        ordered = sorted(
            items,
            key=lambda h: (
                0 if str(h.get("streetName") or "").strip() else 1,
                math.hypot(float(h["x"]) - float(spawn[0]), float(h["z"]) - float(spawn[-1])),
            ),
        )
        if args.focus_index > 0:
            idx = args.focus_index % len(ordered)
            ordered = [ordered[idx]] + ordered
        fallback_pose = None
        for target in ordered[:25]:
            nx, nz = float(target["normal"][0]), float(target["normal"][1])
            nlen = math.hypot(nx, nz) or 1.0
            nx, nz = nx / nlen, nz / nlen
            tx, tz = nz, -nx
            ignore = {str(target.get("buildingId") or "")}
            for tang_off in (0.0, 0.8, -0.8):
                for dist in (4.8, 6.2, 7.8):
                    cx = float(target["x"]) + nx * dist + tx * tang_off
                    cz = float(target["z"]) + nz * dist + tz * tang_off
                    aim_x = float(target["x"]) + nx * 0.31
                    aim_z = float(target["z"]) + nz * 0.31
                    dx = aim_x - cx
                    dz = aim_z - cz
                    horiz = math.hypot(dx, dz) or 1.0
                    cam_y = 2.15
                    target_y = 2.56
                    pose = {
                        "kind": "house-number",
                        "name": str(target.get("displayLabel") or target["houseNumber"]),
                        "targetX": aim_x,
                        "targetZ": aim_z,
                        "camX": cx,
                        "camY": cam_y,
                        "camZ": cz,
                        "yaw": math.atan2(-dx, -dz),
                        "pitch": math.atan2(target_y - cam_y, horiz),
                    }
                    if fallback_pose is None:
                        fallback_pose = pose
                    if is_los_clear(cx, cz, aim_x, aim_z, cam_y, target_y, ignore_ids=ignore):
                        return pose
        return fallback_pose

    shops = [s for s in (asset.get("groundShops") or []) if str(s.get("name") or "").strip()]
    if not shops:
        return None
    spawn = asset.get("spawn") or [0.0, 0.0, 0.0]
    edge_groups: dict[tuple[str, int], list[dict]] = {}
    for s in shops:
        key = (str(s.get("buildingId") or ""), int(s.get("edgeIndex") or 0))
        edge_groups.setdefault(key, []).append(s)

    ranked_groups = sorted(
        edge_groups.values(),
        key=lambda grp: (
            -len(grp),
            min(math.hypot(float(s["x"]) - float(spawn[0]), float(s["z"]) - float(spawn[2])) for s in grp),
        ),
    )
    candidates: list[dict] = []
    for grp in ranked_groups:
        grp_sorted = sorted(grp, key=lambda s: float(s.get("t") or 0.0))
        candidates.append(grp_sorted[len(grp_sorted) // 2])
    if args.focus_index > 0:
        candidates = [shops[args.focus_index % len(shops)]] + candidates

    fallback_pose = None
    for target in candidates[:20]:
        nx, nz = float(target["normal"][0]), float(target["normal"][1])
        nlen = math.hypot(nx, nz) or 1.0
        nx, nz = nx / nlen, nz / nlen
        tx, tz = nz, -nx
        ignore = {str(target.get("buildingId") or "")}
        for tang_off in (1.2, 0.0, -1.2):
            for dist in (8.5, 10.5, 7.0, 12.5):
                cx = float(target["x"]) + nx * dist + tx * tang_off
                cz = float(target["z"]) + nz * dist + tz * tang_off
                aim_x = float(target["x"]) + nx * 0.35
                aim_z = float(target["z"]) + nz * 0.35
                dx = aim_x - cx
                dz = aim_z - cz
                horiz = math.hypot(dx, dz) or 1.0
                cam_y = 2.4
                pose = {
                    "kind": "shop",
                    "name": target["name"],
                    "targetX": aim_x,
                    "targetZ": aim_z,
                    "camX": cx,
                    "camY": cam_y,
                    "camZ": cz,
                    "yaw": math.atan2(-dx, -dz),
                    "pitch": math.atan2(2.9 - cam_y, horiz),
                }
                if fallback_pose is None:
                    fallback_pose = pose
                if is_los_clear(cx, cz, aim_x, aim_z, cam_y, ignore_ids=ignore):
                    return pose
    return fallback_pose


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
    l2_asset_status: list[int] = []

    page.on("pageerror", lambda e: page_errors.append(str(e)))
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    l2_match = f"__local-poi/{args.scene}.json" if args.local_poi else f"ground-l2/{args.scene}.json"
    page.on(
        "response",
        lambda resp: (
            l2_asset_status.append(resp.status) if l2_match in resp.url else None,
            http_errors.append({"url": resp.url, "status": resp.status}) if resp.status >= 400 else None,
        ),
    )

    page_url = f"{args.url}?scene={args.scene}&localPoi=1" if args.local_poi else f"{args.url}?scene={args.scene}"
    page.goto(page_url, wait_until="networkidle", timeout=180000)
    page.wait_for_function('window.__worldDebug && typeof window.__worldDebug.read === "function"', timeout=180000)
    page.wait_for_timeout(9000)

    # Wait for L2 meshes to appear
    need_meshes: list[str] = []
    if expected_shops > 0:
        need_meshes.append("city-l2-storefronts")
    if expected_signs > 0:
        need_meshes.append("city-l2-signs")
    if expected_archways > 0:
        need_meshes.extend(["city-l2-archways", "city-l2-archway-plaques"])
    if expected_street_signs > 0:
        need_meshes.append("city-l2-street-poles")
    if expected_street_signs > 0 or expected_house_numbers > 0:
        need_meshes.append("city-l2-civic-plates")

    if need_meshes:
        expr = " && ".join(
            f'(__worldDebug.read().scene?.meshes ?? []).some(m => m.name === "{name}")'
            for name in need_meshes
        )
        try:
            page.wait_for_function(expr, timeout=45000)
        except Exception:  # noqa: BLE001
            pass

    page.wait_for_timeout(4000)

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
          const byName = {};
          const texInfo = {};
          if (scene) {
            scene.traverse(o => {
              if (!o.isMesh || !o.name.startsWith('city-l2-')) return;
              const idx = o.geometry.getIndex();
              const tris = (idx ? idx.count : o.geometry.getAttribute('position').count) / 3;
              byName[o.name] = {
                visible: o.visible,
                triangles: tris,
                userData: o.geometry.userData || {},
              };
              const map = o.material?.map;
              if (map) {
                texInfo[o.name] = {
                  uuid: map.uuid,
                  w: map.image?.width || 0,
                  h: map.image?.height || 0,
                };
              }
            });
          }
          return {
            byName,
            texInfo,
            drawCalls: r.drawCalls,
            totalTriangles: r.triangles,
            hasRenderer: !!renderer,
            glRenderer,
          };
        }"""
    )

    def stable_drawcalls(consecutive: int = 4) -> int | None:
        prev = None
        streak = 0
        for _ in range(30):
            page.wait_for_timeout(200)
            cur = page.evaluate("__worldDebug.read().drawCalls")
            if cur is not None and cur == prev:
                streak += 1
                if streak >= consecutive:
                    return int(cur)
            else:
                streak = 1
            prev = cur
        return int(prev) if prev is not None else None

    delta = None
    hidden_calls = None
    shown_calls = None
    if info["hasRenderer"]:
        for _ in range(3):
            shown1 = stable_drawcalls(4)
            page.evaluate(
                """() => {
                  const s = window.__cityThreeScene;
                  if (!s) return;
                  for (const n of ['city-l2-storefronts', 'city-l2-signs', 'city-l2-archways', 'city-l2-archway-plaques', 'city-l2-street-poles', 'city-l2-civic-plates']) {
                    const m = s.getObjectByName(n);
                    if (m) m.visible = false;
                  }
                }"""
            )
            hidden_calls = stable_drawcalls(3)
            page.evaluate(
                """() => {
                  const s = window.__cityThreeScene;
                  if (!s) return;
                  for (const n of ['city-l2-storefronts', 'city-l2-signs', 'city-l2-archways', 'city-l2-archway-plaques', 'city-l2-street-poles', 'city-l2-civic-plates']) {
                    const m = s.getObjectByName(n);
                    if (m) m.visible = true;
                  }
                }"""
            )
            shown_calls = stable_drawcalls(4)
            if shown1 is not None and hidden_calls is not None and shown_calls is not None:
                delta = int(shown_calls) - int(hidden_calls)
                if abs(int(shown_calls) - int(shown1)) <= 1:
                    break

    check(
        f"{args.scene}: ground-l2 JSON 请求 HTTP 200 且零 HTTP>=400",
        200 in l2_asset_status and len(http_errors) == 0,
        {"l2Status": l2_asset_status, "httpErrors": http_errors[:3]},
    )

    if expected_signs > 0:
        sign_mesh = info["byName"].get("city-l2-signs")
        sign_stats = (sign_mesh or {}).get("userData", {}).get("groundL2Signs", {})
        sign_tex = info["texInfo"].get("city-l2-signs", {})
        if expected_shops > 0:
            sf_mesh = info["byName"].get("city-l2-storefronts")
            sf_stats = (sf_mesh or {}).get("userData", {}).get("groundL2Storefronts", {})
            check(
                f"{args.scene}: city-l2-storefronts 3D 门面 mesh 在位且可见 ({expected_shops})",
                bool(sf_mesh and sf_mesh.get("visible")) and sf_stats.get("count") == expected_shops,
                sf_mesh,
            )
        check(
            f"{args.scene}: city-l2-signs mesh 在位且可见",
            bool(sign_mesh and sign_mesh.get("visible")),
            sign_mesh,
        )
        check(
            f"{args.scene}: 招牌+水牌块数与资产一致 ({expected_signs})",
            sign_stats.get("plates") == expected_signs and sign_stats.get("plates", 0) >= args.min_signs,
            {"actual": sign_stats.get("plates"), "expected": expected_signs, "min": args.min_signs},
        )
        check(
            f"{args.scene}: city-l2-signs 单张 CanvasTexture 就绪",
            sign_tex.get("w", 0) > 0 and sign_tex.get("h", 0) > 0,
            sign_tex,
        )
    else:
        check(f"{args.scene}: 招牌数 >= {args.min_signs}", 0 >= args.min_signs, {"plates": 0, "min": args.min_signs})

    if expected_archways > 0:
        arch_mesh = info["byName"].get("city-l2-archways")
        plaque_mesh = info["byName"].get("city-l2-archway-plaques")
        arch_stats = (arch_mesh or {}).get("userData", {}).get("groundL2Archways", {})
        plaque_stats = (plaque_mesh or {}).get("userData", {}).get("groundL2ArchwayPlaques", {})
        plaque_tex = info["texInfo"].get("city-l2-archway-plaques", {})
        check(
            f"{args.scene}: city-l2-archways 与 plaques 在位且可见",
            bool(arch_mesh and arch_mesh.get("visible") and plaque_mesh and plaque_mesh.get("visible")),
            {"arch": arch_mesh, "plaque": plaque_mesh},
        )
        check(
            f"{args.scene}: 牌坊座数 ({expected_archways}) 与双面匾额数 ({2 * expected_archways}) 一致",
            arch_stats.get("count") == expected_archways
            and plaque_stats.get("plates") == 2 * expected_archways
            and arch_stats.get("count", 0) >= args.min_archways
            and plaque_tex.get("w", 0) > 0,
            {"arch": arch_stats, "plaque": plaque_stats, "tex": plaque_tex, "min": args.min_archways},
        )
    else:
        check(
            f"{args.scene}: 牌坊座数 >= {args.min_archways}",
            0 >= args.min_archways,
            {"archways": 0, "min": args.min_archways},
        )

    expected_civic_plates = 4 * expected_street_signs + expected_house_numbers
    if expected_street_signs > 0:
        pole_mesh = info["byName"].get("city-l2-street-poles")
        pole_stats = (pole_mesh or {}).get("userData", {}).get("groundL2StreetPoles", {})
        check(
            f"{args.scene}: city-l2-street-poles 在位且可见 ({expected_street_signs})",
            bool(pole_mesh and pole_mesh.get("visible"))
            and pole_stats.get("count") == expected_street_signs
            and pole_stats.get("count", 0) >= args.min_street_signs,
            {"pole": pole_stats, "expected": expected_street_signs, "min": args.min_street_signs},
        )
    else:
        check(
            f"{args.scene}: 路口路名牌座数 >= {args.min_street_signs}",
            0 >= args.min_street_signs,
            {"streetSigns": 0, "min": args.min_street_signs},
        )

    if expected_civic_plates > 0:
        civic_mesh = info["byName"].get("city-l2-civic-plates")
        civic_stats = (civic_mesh or {}).get("userData", {}).get("groundL2CivicPlates", {})
        civic_tex = info["texInfo"].get("city-l2-civic-plates", {})
        check(
            f"{args.scene}: city-l2-civic-plates 在位且零截断 ({expected_civic_plates})",
            bool(civic_mesh and civic_mesh.get("visible"))
            and civic_stats.get("plates") == expected_civic_plates
            and civic_stats.get("streetSignCount") == expected_street_signs
            and civic_stats.get("houseNumbers") == expected_house_numbers
            and civic_stats.get("houseNumbers", 0) >= args.min_house_numbers
            and civic_tex.get("w", 0) > 0
            and civic_tex.get("h", 0) > 0,
            {"stats": civic_stats, "tex": civic_tex, "expectedPlates": expected_civic_plates, "minHouse": args.min_house_numbers},
        )
    else:
        check(
            f"{args.scene}: 门牌数 >= {args.min_house_numbers}",
            0 >= args.min_house_numbers,
            {"houseNumbers": 0, "min": args.min_house_numbers},
        )

    if delta is None:
        check(
            f"{args.scene}: L2 层 mesh 数 <= {args.max_drawcall_delta}",
            len(info["byName"]) <= args.max_drawcall_delta,
            {"meshes": list(info["byName"].keys()), "delta": "n/a"},
        )
    else:
        check(
            f"{args.scene}: L2 总 drawCall 增量 <= {args.max_drawcall_delta}",
            delta <= args.max_drawcall_delta,
            {"delta": delta, "hidden": hidden_calls, "shown": shown_calls},
        )

    check(
        f"{args.scene}: 总 drawCall <= {args.drawcall_budget} 且总三角 <= {args.tri_budget}",
        info["drawCalls"] <= args.drawcall_budget and info["totalTriangles"] <= args.tri_budget,
        {"drawCalls": info["drawCalls"], "triangles": info["totalTriangles"]},
    )

    if os.environ.get("WORLD_GPU") == "1" and not args.software:
        gl_name = str(info.get("glRenderer") or "")
        check(
            f"{args.scene}: WORLD_GPU=1 未使用 SwiftShader",
            "swiftshader" not in gl_name.lower(),
            {"glRenderer": gl_name},
        )

    if args.shot_out is not None:
        pose = pick_focus_pose()
        if pose is None:
            check(f"{args.scene}: 存在可拍目标 ({args.focus_kind})", False, "no focus target")
        else:
            # Teleport hero near target so TileStreamer loads local LOD0 tiles on tiled scenes!
            page.evaluate(
                """(p) => {
                  window.__interactDebug?.teleportHero?.(p.camX, 1.8, p.camZ);
                }""",
                pose,
            )
            page.wait_for_timeout(1500)
            toggle_overview(page, True)
            hide_chrome_for_shot(page)
            page.evaluate(
                """(p) => {
                  window.__worldDebug.flyTo({ x: p.camX, y: p.camY, z: p.camZ, yaw: p.yaw, pitch: p.pitch });
                }""",
                pose,
            )
            page.wait_for_timeout(3500)
            args.shot_out.parent.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(args.shot_out))
            shot_ok = args.shot_out.is_file() and args.shot_out.stat().st_size > 10_000
            check(f"{args.scene}: 近景截图已生成 ({pose['kind']}: {pose['name']})", shot_ok, {"path": str(args.shot_out), "pose": pose})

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
