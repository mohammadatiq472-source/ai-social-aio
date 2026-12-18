"""福田互动点密度验收（T-075）：1km 内「无互动点的 50m 段」占比 ≤ 5%。

做法：
  1. 打开共享 dev（默认 http://127.0.0.1:5200/?scene=futian），等世界与交互探针就绪，
     读 `__interactDebug.read().heroPos` 确认真的在**福田出生点**；
  2. 在页面里动态 import `src/interact/layout-futian.ts`（Vite 直接服务 TS），
     喂真实 `assets/city/futian.json` + 现有互动点：
       - 实机座位：`__seatsDebug.read()`（长椅 2 座/张，含专用问候长椅）；
       - 售货机 / 拍照点：T-071 / T-073 的数据表（模块导出，接线前就是唯一真相）；
       - 介绍牌 / 收集卡：`assets/city/plaques|collect/futian.json`（同上）。
     跑 `futianInteractGaps()` 拿补点表；
  3. **Python 侧独立重算**占比（不用模块自己的 ratio 字段）：把 layout.segments 的
     端点与 existing+fills 的坐标拿回来，用自己的点到线段距离算，断言 ≤ 5%；
  4. 用真实楼/路/绿地轮廓 + 补点画一张俯视图（按类型着色）→
     `tmp/agents/T-075/density.png`；截图非空、零 pageerror。

用法：
    python scripts/verify/verify-interact-density.py [--url http://127.0.0.1:5200/]
"""

import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "tmp" / "agents" / "T-075"
OUT.mkdir(parents=True, exist_ok=True)
SHOT = OUT / "density.png"

parser = argparse.ArgumentParser()
parser.add_argument("--url", default="http://127.0.0.1:5200/")
parser.add_argument("--cover-radius", type=float, default=15.0, help="与 layout 的 coverRadius 一致")
args = parser.parse_args()
URL = args.url if args.url.endswith("/") else args.url + "/"
COVER = args.cover_radius

# 页面里的取数 + 画图脚本。取数放在 evaluate 里，是因为 layout 模块是 TS，
# 只有 Vite 能转译；Python 侧不复制一遍切段逻辑（两套实现必然漂移）。
EVAL_SCRIPT = r"""
async () => {
  const [layoutMod, vendingMod, photoMod] = await Promise.all([
    import('/src/interact/layout-futian.ts'),
    import('/src/interact/vending.ts'),
    import('/src/interact/photo.ts'),
  ]);
  const fet = async (path) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`${path} → ${response.status}`);
    return response.json();
  };
  const [data, plaques, cards] = await Promise.all([
    fet('assets/city/futian.json'),
    fet('assets/city/plaques/futian.json'),
    fet('assets/city/collect/futian.json'),
  ]);
  const seats = (window.__seatsDebug && window.__seatsDebug.read)
    ? window.__seatsDebug.read() : [];
  const existing = [
    ...seats.map(seat => ({ id: seat.id, kind: 'seat', pos: seat.pos })),
    ...vendingMod.FUTIAN_VENDING_SITES.map(site => ({ id: site.id, kind: 'vending', pos: site.pos })),
    ...photoMod.FUTIAN_PHOTO_SPOTS.map(spot => ({ id: spot.id, kind: 'photo', pos: spot.marker })),
    ...(plaques.plaques || []).map(item => ({ id: item.id, kind: 'plaque', pos: item.pos })),
    ...(cards.cards || []).map(item => ({ id: item.id, kind: 'collect', pos: item.pos })),
  ];
  const layout = layoutMod.futianInteractGaps(data, existing);
  const hero = window.__interactDebug.read().heroPos;

  // —— 俯视图（按类型着色）——
  const canvas = document.createElement('canvas');
  canvas.id = 'aio-t075-density';
  canvas.width = 1500;
  canvas.height = 1060;
  canvas.style.cssText = [
    'position:fixed', 'left:0', 'top:0', 'z-index:2147483000',
    'width:1500px', 'height:1060px', 'background:#10161d',
  ].join(';');
  document.body.append(canvas);
  const ctx = canvas.getContext('2d');
  const [cx, cz] = layout.center;
  const radius = layout.radius;
  const pad = 46;
  const mapW = 1400, mapH = 980;
  const scale = Math.min(mapW / (radius * 2), mapH / (radius * 2));
  const toScreen = (x, z) => [
    750 + (x - cx) * scale,
    120 + mapH / 2 + (z - cz) * scale,
  ];
  const inCircle = (x, z) => Math.hypot(x - cx, z - cz) <= radius * 1.08;

  ctx.fillStyle = '#10161d';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // 楼（灰）、绿地（绿）先画，作为底图。
  ctx.fillStyle = '#333d49';
  ctx.strokeStyle = '#46515f';
  ctx.lineWidth = 0.6;
  for (const building of data.buildings) {
    const ring = building.rings[0];
    if (!ring || ring.length < 3) continue;
    if (!ring.some(point => inCircle(point[0], point[1]))) continue;
    ctx.beginPath();
    ring.forEach((point, index) => {
      const [x, y] = toScreen(point[0], point[1]);
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.fillStyle = '#1f3b2a';
  ctx.strokeStyle = '#2f5a3f';
  for (const green of data.greens || []) {
    const ring = green.rings[0];
    if (!ring || ring.length < 3) continue;
    ctx.beginPath();
    ring.forEach((point, index) => {
      const [x, y] = toScreen(point[0], point[1]);
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // 步行道（浅灰）与段：补完仍空的段画红，其余按覆盖状态画暗青。
  ctx.strokeStyle = '#4a5560';
  ctx.lineWidth = 1.2;
  for (const road of data.roads) {
    if (!road.walkway) continue;
    ctx.beginPath();
    road.points.forEach((point, index) => {
      const [x, y] = toScreen(point[0], point[1]);
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  const gapSet = new Set(layout.gapsAfter);
  for (const segment of layout.segments) {
    const [ax, ay] = toScreen(segment.a[0], segment.a[1]);
    const [bx, by] = toScreen(segment.b[0], segment.b[1]);
    ctx.strokeStyle = gapSet.has(segment.id) ? '#ff4d4f' : '#2b7d8c';
    ctx.lineWidth = gapSet.has(segment.id) ? 3.4 : 2.2;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }

  // 1km 圆 + 出生点
  const [ocx, ocy] = toScreen(cx, cz);
  ctx.setLineDash([6, 5]);
  ctx.strokeStyle = '#6c7a89';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(ocx, ocy, radius * scale, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(ocx, ocy, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#cfd8e3';
  ctx.font = '16px system-ui, sans-serif';
  ctx.fillText('福田出生点', ocx + 9, ocy - 8);

  // 现有互动点（暗灰小点）+ 补点（按类型着色）
  ctx.fillStyle = '#8b96a3';
  for (const item of existing) {
    const [x, y] = toScreen(item.pos[0], item.pos[2] ?? item.pos[1]);
    if (x < 0 || y < 0 || x > canvas.width || y > canvas.height) continue;
    ctx.beginPath();
    ctx.arc(x, y, 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
  const COLORS = { vending: '#39d0ff', seat: '#ffcc33', plaque: '#ff6ad5' };
  for (const fill of layout.fills) {
    const [x, y] = toScreen(fill.pos[0], fill.pos[2]);
    ctx.fillStyle = COLORS[fill.kind] || '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }

  // 标题与图例
  ctx.fillStyle = '#e8eef5';
  ctx.font = 'bold 26px system-ui, sans-serif';
  ctx.fillText('T-075 福田互动点密度（1km 内每 50m 一段，半径 ' + radius + 'm）', 46, 52);
  ctx.font = '16px system-ui, sans-serif';
  ctx.fillStyle = '#aab6c2';
  ctx.fillText(
    `段 ${layout.segmentCount} · 现有互动点 ${existing.length} · 补前空段 ` +
    `${layout.gapsBefore.length}（${(layout.ratioBefore * 100).toFixed(1)}%） · ` +
    `补后空段 ${layout.gapsAfter.length} · 补点 ${layout.fills.length}`, 46, 82);
  const legend = [
    ['vending', '补售货机（商业街）'],
    ['seat', '补座位（绿地/步行道）'],
    ['plaque', '补介绍牌（地标旁）'],
  ];
  let legendX = 46;
  for (const [kind, label] of legend) {
    ctx.fillStyle = COLORS[kind];
    ctx.beginPath();
    ctx.arc(legendX, 1032, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#dbe4ee';
    ctx.font = '15px system-ui, sans-serif';
    ctx.fillText(label, legendX + 10, 1038);
    legendX += ctx.measureText(label).width + 46;
  }
  ctx.fillStyle = '#ff4d4f';
  ctx.fillRect(legendX, 1028, 12, 8);
  ctx.fillStyle = '#dbe4ee';
  ctx.fillText('无互动点的段', legendX + 18, 1038);

  return {
    hero,
    spawn: data.spawn,
    layout: {
      center: layout.center,
      radius: layout.radius,
      options: layout.options,
      segmentCount: layout.segmentCount,
      gapsBefore: layout.gapsBefore,
      gapsAfter: layout.gapsAfter,
      ratioBefore: layout.ratioBefore,
      ratioAfter: layout.ratioAfter,
      fills: layout.fills,
      segments: layout.segments.map(segment => ({
        id: segment.id, a: segment.a, b: segment.b,
        length: segment.length, coveredBy: segment.coveredBy,
      })),
    },
    existing: existing.map(item => ({ id: item.id, kind: item.kind, x: item.pos[0], z: item.pos[2] })),
    counts: {
      seats: seats.length,
      vending: vendingMod.FUTIAN_VENDING_SITES.length,
      photo: photoMod.FUTIAN_PHOTO_SPOTS.length,
      plaque: (plaques.plaques || []).length,
      collect: (cards.cards || []).length,
    },
  };
}
"""

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def wait_js(page, expr, timeout_ms=180_000, step_ms=400):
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


def dist_point_segment(px, pz, a, b):
    dx = b[0] - a[0]
    dz = b[1] - a[1]
    length2 = dx * dx + dz * dz
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((px - a[0]) * dx + (pz - a[1]) * dz) / length2))
    return math.hypot(px - (a[0] + t * dx), pz - (a[1] + t * dz))


def gap_ratio(segments, points, cover):
    """独立重算：空段 = 任何点（水平距离 ≤ cover）都够不着的那一段。"""
    if not segments:
        return 0.0, 0
    empty = 0
    for segment in segments:
        if all(dist_point_segment(point[0], point[1], segment["a"], segment["b"]) > cover
               for point in points):
            empty += 1
    return empty / len(segments), empty


def launch_options():
    return json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e",
         "import {chromiumLaunchOptions} from './tools/chromium.mjs';"
         " console.log(JSON.stringify(chromiumLaunchOptions()))"],
        cwd=ROOT / "world", text=True))


def run_once():
    """一次会话做完：就绪 → 取数/跑 layout → 截图。失败（超时/HMR 抖动）由外层重跑。"""
    launch = launch_options()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            executable_path=launch["executablePath"],
            args=[item for item in launch["args"] if "swiftshader" not in item],
        )
        page = browser.new_page(viewport={"width": 1600, "height": 1100}, device_scale_factor=1)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        try:
            page.goto(f"{URL}?scene=futian&style=b&time=day", wait_until="domcontentloaded", timeout=120_000)
            ready = wait_js(page, "!!(window.__worldDebug && window.__interactDebug)")
            check("世界与交互探针就绪", ready)
            if not ready:
                raise RuntimeError("world/interact probe missing")
            page.wait_for_timeout(1200)
            payload = page.evaluate(EVAL_SCRIPT)
            page.wait_for_timeout(300)
            page.locator("#aio-t075-density").screenshot(path=str(SHOT))
        finally:
            browser.close()
        payload["shotBytes"] = SHOT.stat().st_size if SHOT.exists() else 0
        payload["errors"] = errors
        return payload


payload = None
for attempt in (1, 2):
    try:
        payload = run_once()
        break
    except PlaywrightTimeoutError as error:
        print(f"[retry {attempt}/2] 超时：{error}", flush=True)
    except Exception as error:  # noqa: BLE001 —— HMR 抖动/端口被另一个代理占用都算"重跑一次"
        print(f"[retry {attempt}/2] 失败：{error}", flush=True)
if payload is None:
    print(json.dumps({"passed": sum(results), "total": len(results), "fatal": "page_never_ready"},
                     ensure_ascii=False))
    sys.exit(1)

layout = payload["layout"]
options = layout["options"]
radius = layout["radius"]
cover = options["coverRadius"]
segments = layout["segments"]
fills = layout["fills"]
existing = payload["existing"]
hero = payload["hero"]
spawn = payload["spawn"]

check("在福田出生点（距 spawn ≤ 30m）",
      math.hypot(hero[0] - spawn[0], hero[2] - spawn[2]) <= 30,
      {"hero": [round(hero[0], 1), round(hero[2], 1)], "spawn": spawn[:3]})
check("统计半径 1000m 且圆心 = 出生点",
      radius == 1000 and layout["center"] == [spawn[0], spawn[2]],
      {"radius": radius, "center": layout["center"]})
check("1km 内步行道切出 ≥300 段（50m 一段）",
      layout["segmentCount"] >= 300 and options["segmentLength"] == 50,
      {"segments": layout["segmentCount"], "segLen": options["segmentLength"]})
check("现有互动点 ≥300（实机座位 + 售货机/拍照点/介绍牌/收集卡数据表）",
      len(existing) >= 300, payload["counts"])

# —— Python 侧独立重算（不信任 layout.ratioBefore/After）——
before_ratio, before_empty = gap_ratio(segments, [(item["x"], item["z"]) for item in existing], cover)
fill_points = [(fill["pos"][0], fill["pos"][2]) for fill in fills]
after_ratio, after_empty = gap_ratio(segments, [(item["x"], item["z"]) for item in existing] + fill_points, cover)
print(f"[T-075] 1km 内段数 {layout['segmentCount']} · 补前无互动段 "
      f"{before_empty}（{before_ratio * 100:.2f}%）· 补后 {after_empty}（{after_ratio * 100:.2f}%）")

check("补后「无互动点的 50m 段」占比 ≤ 5%（独立重算）", after_ratio <= 0.05,
      {"ratio": round(after_ratio, 4), "empty": after_empty, "segments": len(segments)})
check("模块自己报的占比与独立重算一致（±1e-6）",
      abs(layout["ratioAfter"] - after_ratio) < 1e-6 and abs(layout["ratioBefore"] - before_ratio) < 1e-6,
      {"module": [layout["ratioBefore"], layout["ratioAfter"]], "python": [before_ratio, after_ratio]})
check("每个空段恰好补一个点（fills = gapsBefore）",
      len(fills) == len(layout["gapsBefore"]), {"fills": len(fills), "gaps": len(layout["gapsBefore"])})
check("补点 id 唯一、坐标有限、都在 1km 圆内",
      len({fill["id"] for fill in fills}) == len(fills)
      and all(math.isfinite(fill["pos"][0]) and math.isfinite(fill["pos"][2]) for fill in fills)
      and all(math.hypot(fill["pos"][0] - layout["center"][0], fill["pos"][2] - layout["center"][1]) <= radius + 1e-6
              for fill in fills),
      {"fills": len(fills)})

kinds = {}
contexts = {}
for fill in fills:
    kinds[fill["kind"]] = kinds.get(fill["kind"], 0) + 1
    contexts[fill["context"]] = contexts.get(fill["context"], 0) + 1
check("三种类型都在真实福田数据上被选中（售货机/座位/介绍牌）",
      all(kinds.get(kind, 0) > 0 for kind in ("vending", "seat", "plaque")),
      {"kinds": kinds, "contexts": contexts})
check("补点 prompt/priority 与现有模块一致",
      all(fill["prompt"] in ("买水", "坐下", "看介绍") for fill in fills)
      and all(fill["priority"] in (10, 20) for fill in fills),
      {"prompt": sorted({fill["prompt"] for fill in fills})})

# —— 俯视图截图（页面里已画好 #aio-t075-density）——
shot_size = payload["shotBytes"]
check("俯视图截图非空（按类型着色 → density.png）", shot_size > 20_000,
      {"path": str(SHOT), "bytes": shot_size})
check("零 pageerror", not payload["errors"], payload["errors"][:3])

summary = {
    "passed": sum(results),
    "total": len(results),
    "segments": layout["segmentCount"],
    "existing": len(existing),
    "fills": len(fills),
    "ratioBefore": round(before_ratio, 4),
    "ratioAfter": round(after_ratio, 4),
    "emptyBefore": before_empty,
    "emptyAfter": after_empty,
    "kinds": kinds,
    "contexts": contexts,
    "shot": str(SHOT),
    "shotBytes": shot_size,
    "errors": payload["errors"][:3],
}
print(json.dumps(summary, ensure_ascii=False))
sys.exit(0 if all(results) else 1)