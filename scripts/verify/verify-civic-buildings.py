"""W-011 CIVIC 学校 + 警察局 + 法院 组件包 9 件验收（sch_* / pol_* / crt_*）。

判据（任务书要求 + GLB 实测）：
  1. registry.json 里 9 个新组件齐全，kit_category 与任务书逐件一致（3 facade / 3 street / 3 ground）；
  2. 每件 budget == W-011 规格值（400/900/120/150/700/60/80/800/700），triangles ≤ budget；
  3. GLB 容器合法（glTF 2.0 + JSON chunk 可解析）、文件在 <category>/<id>/v1.glb 下存在；
  4. 每个 primitive 都有 COLOR_0、registry/GLB 均无 images/textures（零贴图硬约束）；
  5. 三角数与 GLB 里 accessors[indices].count / 3 一致；
  6. GLB POSITION 的 min/max 与 registry bounds 一致（同为 design y-up [x,y,z] 直排）；
  7. catalog/<id>__v1.png 与代表图 catalog/<id>.png 存在且不是纯色（σ > 5）；
  8. 不动别人的条目：zsml_*/gzb_*/tol_*/cv_* 等非本轮 9 件在 registry 里数量不变
     （以 git 里 HEAD 版 registry 的模块数对比会受他人并行 append 影响，这里退而求其次：
     只校验本轮 9 件是新增键且其余键名集合包含 W-010 全部 8 件）；
  9. registry.json CRLF == 0（必须 LF）。

用法：python scripts/verify/verify-civic-buildings.py
输出最后一行 {"passed": N, "total": N}。
"""
import json
import struct
from pathlib import Path

from PIL import Image, ImageStat

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / 'world' / 'assets' / 'city' / 'kit'

# 组件 id → (规格预算, 类别)（W-011 任务书硬值）
SPEC = {
    'sch_gate': (400, 'street'),
    'sch_classroom_wing': (900, 'facade'),
    'sch_playground_floor': (120, 'ground'),
    'sch_flagpole_stand': (150, 'ground'),
    'pol_facade_block': (700, 'facade'),
    'pol_light_bar': (60, 'street'),
    'pol_sign': (80, 'street'),
    'crt_portico': (800, 'ground'),
    'crt_facade_block': (700, 'facade'),
}
# W-010 的 8 件（别人成果，必须仍在）
W010_IDS = {'gzb_gazebo_hex', 'gzb_gazebo_square', 'gzb_pavilion_long', 'gzb_picnic_shelter',
            'tol_public_a', 'tol_public_b', 'tol_entrance_sign', 'tol_vent_stack'}

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def read_glb_json(path: Path):
    """解析 GLB 容器：返回 glTF JSON dict（仅 JSON chunk，不用 GLB 库）。"""
    data = path.read_bytes()
    magic, version, length = struct.unpack_from('<III', data, 0)
    if magic != 0x46546C67 or version != 2 or length != len(data):
        raise ValueError(f'bad GLB container: magic={magic:#x} version={version} length={length}')
    chunk_len, chunk_type = struct.unpack_from('<II', data, 12)
    if chunk_type != 0x4E4F534A:  # 'JSON'
        raise ValueError('first chunk is not JSON')
    return json.loads(data[20:20 + chunk_len].decode('utf-8'))


def deviation(path: Path) -> float:
    image = Image.open(path).convert('L')
    return ImageStat.Stat(image).stddev[0]


registry_bytes = (KIT / 'registry.json').read_bytes()
registry = json.loads(registry_bytes.decode('utf-8'))
modules = registry.get('modules', {})

# 1. 9 个组件齐全
missing_ids = [mid for mid in SPEC if mid not in modules]
check('registry 有 9 个新组件', not missing_ids, missing_ids if missing_ids else sorted(SPEC))

# 2. 类别逐件一致（3 facade / 3 street / 3 ground）
wrong_cat = {mid: modules[mid].get('category') for mid, (_, cat) in SPEC.items()
             if mid in modules and modules[mid].get('category') != cat}
check('kit_category 逐件一致（facade×3 / street×3 / ground×3）', not wrong_cat,
      wrong_cat or {'facade': 3, 'street': 3, 'ground': 3})

# 3. budget 是规格值
wrong_budget = {mid: modules[mid].get('budget') for mid, (budget, _) in SPEC.items()
                if mid in modules and modules[mid].get('budget') != budget}
check('budget 全部等于 W-011 规格值', not wrong_budget, wrong_budget or
      {mid: spec[0] for mid, spec in SPEC.items()})

# 4. 三角数 ≤ 预算
over = {mid: (modules[mid].get('triangles'), budget) for mid, (budget, _) in SPEC.items()
        if mid in modules and not (isinstance(modules[mid].get('triangles'), int)
                                   and 0 < modules[mid]['triangles'] <= budget)}
check('triangles ≤ budget（9 件）', not over, over or
      {mid: f"{modules[mid]['triangles']}/{budget}" for mid, (budget, _) in SPEC.items()})

# 5. 文件路径在 <category>/ 下
bad_path = {mid: modules[mid].get('file') for mid, (_, cat) in SPEC.items()
            if mid in modules and not str((modules[mid].get('file') or {}).get('v1', '')).startswith(f'{cat}/')}
check('GLB 路径全部在各自 category/ 下', not bad_path, bad_path or '<category>/<id>/v1.glb')

# 6. 别人的条目没被动（W-010 的 8 件仍齐）
w010_missing = sorted(W010_IDS - set(modules))
check('W-010 的 8 件仍在（未动别人条目）', not w010_missing, w010_missing or f'{len(W010_IDS)} 件齐全')

# 7–11. 逐件 GLB 实测：容器合法 / COLOR_0 / 无贴图 / 三角数一致 / bounds 一致
glb_errors, tri_mismatch, bounds_mismatch, flat_shots, missing_shots, missing_alias = [], {}, {}, [], [], []
for mid in SPEC:
    entry = modules.get(mid, {})
    rel = (entry.get('file') or {}).get('v1')
    path = KIT / rel if rel else None
    if not rel or not path.exists():
        glb_errors.append(f'{mid}: {rel} 不存在')
        continue
    try:
        gltf = read_glb_json(path)
    except ValueError as exc:
        glb_errors.append(f'{mid}: {exc}')
        continue
    prims = [p for mesh in gltf.get('meshes', []) for p in mesh.get('primitives', [])]
    if not prims:
        glb_errors.append(f'{mid}: 无 primitive')
        continue
    # 2026-12-10 W-019：crt_facade_block 改成"贴图 + TEXCOORD_0、无 COLOR_0"（近景石材分缝），
    # 其余 8 件仍是零贴图顶点色。两种形态都合法，但**不许混**（既带贴图又带顶点色会让 kit-gltf 丢图）。
    textured = bool(gltf.get('images') or gltf.get('textures'))
    if mid == 'crt_facade_block':
        if not textured:
            glb_errors.append(f'{mid}: 应为贴图件（W-019），但 GLB 无 images')
        if any('COLOR_0' in p.get('attributes', {}) for p in prims):
            glb_errors.append(f'{mid}: 贴图件不许带 COLOR_0（kit-gltf 会丢贴图）')
        # 贴图件可以有多 primitive（crt 是 ashlar 贴图 + glass 纯色），只要**至少一个**带 TEXCOORD_0。
        if not any('TEXCOORD_0' in p.get('attributes', {}) for p in prims):
            glb_errors.append(f'{mid}: 贴图件缺 TEXCOORD_0')
    else:
        if any('COLOR_0' not in p.get('attributes', {}) for p in prims):
            glb_errors.append(f'{mid}: 缺 COLOR_0')
        if textured:
            glb_errors.append(f'{mid}: GLB 内含 images/textures（本件必须零贴图）')
    tris = sum(gltf['accessors'][p['indices']]['count'] // 3 for p in prims if 'indices' in p)
    if tris != entry.get('triangles'):
        tri_mismatch[mid] = f'GLB {tris} != registry {entry.get("triangles")}'
    # 2026-12-10：多 primitive 的件（crt_facade_block 贴图后拆成 2 个 primitive）不能只看 prims[0]，
    # 要聚合全部 primitive 的 POSITION min/max，否则会误报 100mm。
    acc_lo = [min(gltf['accessors'][p['attributes']['POSITION']]['min'][i] for p in prims) for i in range(3)]
    acc_hi = [max(gltf['accessors'][p['attributes']['POSITION']]['max'][i] for p in prims) for i in range(3)]
    reg_lo, reg_hi = entry['bounds']['min'], entry['bounds']['max']
    # registry bounds 与 GLB POSITION 同为 design y-up [x, y, z] 直排（export_yup 已烘进顶点），逐轴直比
    pairs = tuple((reg_lo[i], acc_lo[i]) for i in range(3)) \
        + tuple((reg_hi[i], acc_hi[i]) for i in range(3))
    delta = max(abs(a - b) for a, b in pairs)
    if delta > 0.03:
        bounds_mismatch[mid] = f'max delta {delta * 1000:.1f} mm'
    for shot in (KIT / 'catalog' / f'{mid}__v1.png', KIT / 'catalog' / f'{mid}.png'):
        if not shot.exists():
            (missing_shots if shot.name != f'{mid}.png' else missing_alias).append(shot.name)
        elif deviation(shot) <= 5:
            flat_shots.append(f'{shot.name} σ={deviation(shot):.1f}')

check('GLB 容器合法（8 件顶点色零贴图 + crt 贴图件无 COLOR_0）', not glb_errors, glb_errors or '9 份 GLB 全部通过')
check('GLB 实测三角数 == registry triangles', not tri_mismatch, tri_mismatch or '9 件一致')
check('GLB POSITION bounds ≈ registry bounds（同为 design x,y,z 直排）', not bounds_mismatch,
      bounds_mismatch or '9 件一致（≤30 mm）')
check('catalog/<id>__v1.png 全部存在', not missing_shots, missing_shots or '9 张')
check('catalog/<id>.png 代表图全部存在', not missing_alias, missing_alias or '9 张')
check('预览不是纯色（σ > 5）', not flat_shots, flat_shots or '18 张全部 σ>5')

# 12. registry CRLF == 0
crlf = registry_bytes.count(b'\r')
check('registry.json CRLF == 0（必须 LF）', crlf == 0, f'CRLF={crlf}, bytes={len(registry_bytes)}')

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)
