"""T-122 公交站 sidecar 验收（数据优先）。

判据（对应任务卡「验收」与 Lead 的本轮口径）：
 1. `world/assets/city/metro/bus-stops-futian.json` 存在、是合法 JSON、含必需顶层字段；
 2. `count == len(stops)` 且 `count > 0`；
 3. 每条站点 `id/name/x/z` 字段合法（x/z 是有限数）；
 4. 所有坐标都落在福田场景 `futian.json` 的 `bounds` 内；
 5. `id` 唯一；
 6. `shelter`（有则）是布尔、`local_ref`（有则）是非空字符串；
 7. 同名站成对且距离合理：同名（≥2 站）的最小两两距离 ≤ --pair-radius（默认 300m，18m 大厅/地铁换乘站级别的同名点会拉得更开）。

用法：python scripts/verify/verify-bus-stops.py [--json PATH] [--scene-json PATH] [--pair-radius 300]
输出最后一行 {"passed": N, "total": M, ...}；任一失败退出码 1。
"""
import argparse
import itertools
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument('--json', default=str(ROOT / 'world/assets/city/metro/bus-stops-futian.json'))
parser.add_argument('--scene-json', default=str(ROOT / 'world/assets/city/futian.json'))
parser.add_argument('--pair-radius', type=float, default=300.0,
                    help='同名站的最小两两距离上限（米）')
args = parser.parse_args()

SIDE = Path(args.json)
SCENE = Path(args.scene_json)
results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def finish(payload):
    passed = sum(results)
    print(json.dumps({'passed': passed, 'total': len(results), **payload}, ensure_ascii=False))
    raise SystemExit(0 if passed == len(results) else 1)


if not (SIDE.exists() and SCENE.exists()):
    check('sidecar 与场景 JSON 都存在', False,
          {'sidecar': str(SIDE), 'exists': SIDE.exists(), 'scene': str(SCENE), 'sceneExists': SCENE.exists()})
    finish({})
check('sidecar 与场景 JSON 都存在', True, {'sidecar': str(SIDE.relative_to(ROOT))})

try:
    sidecar = json.loads(SIDE.read_text(encoding='utf-8'))
    scene = json.loads(SCENE.read_text(encoding='utf-8'))
except (json.JSONDecodeError, UnicodeDecodeError) as error:
    check('两份 JSON 都能解析', False, str(error))
    finish({})
check('两份 JSON 都能解析', True)

required = ('version', 'scene', 'origin', 'bounds', 'source', 'stops', 'count')
missing = [key for key in required if key not in sidecar]
check('顶层必需字段齐全', not missing, {'missing': missing} if missing else 'ok')

scene_bounds = scene.get('bounds')
side_bounds = sidecar.get('bounds')
bounds_ok = (isinstance(side_bounds, list) and len(side_bounds) == 4
             and isinstance(scene_bounds, list) and len(scene_bounds) == 4
             and all(finite(value) for value in side_bounds)
             and all(abs(a - b) <= 0.01 for a, b in zip(side_bounds, scene_bounds)))
check('sidecar bounds == 场景 bounds', bounds_ok, {'sidecar': side_bounds, 'scene': scene_bounds})

origin_ok = (isinstance(sidecar.get('origin'), list) and len(sidecar['origin']) == 2
             and isinstance(scene.get('origin'), list) and len(scene['origin']) == 2
             and all(finite(value) for value in sidecar['origin'])
             and all(abs(a - b) <= 1e-9 for a, b in zip(sidecar['origin'], scene['origin'])))
check('sidecar origin == 场景 origin（同一套 frame 投影）', origin_ok,
      {'sidecar': sidecar.get('origin'), 'scene': scene.get('origin')})

stops = sidecar.get('stops')
stops = stops if isinstance(stops, list) else []
check('count == len(stops) 且 >0', sidecar.get('count') == len(stops) and len(stops) > 0,
      {'count': sidecar.get('count'), 'len': len(stops)})

# 字段合法
bad_fields = []
ids = []
for index, stop in enumerate(stops):
    if not isinstance(stop, dict):
        bad_fields.append(f'#{index} 不是对象')
        continue
    stop_id, name, x, z = stop.get('id'), stop.get('name'), stop.get('x'), stop.get('z')
    if not (isinstance(stop_id, str) and stop_id.strip()):
        bad_fields.append(f'#{index} id')
    if not (isinstance(name, str) and name.strip()):
        bad_fields.append(f'#{index} name')
    if not (finite(x) and finite(z)):
        bad_fields.append(f'#{index} x/z')
    if 'shelter' in stop and not isinstance(stop['shelter'], bool):
        bad_fields.append(f'#{index} shelter')
    if 'local_ref' in stop and not (isinstance(stop['local_ref'], str) and stop['local_ref'].strip()):
        bad_fields.append(f'#{index} local_ref')
    if isinstance(stop_id, str):
        ids.append(stop_id)
check('每条站点字段合法（id/name/x/z；有 shelter/local_ref 时类型对）', not bad_fields,
      bad_fields[:8] if bad_fields else {'stops': len(stops)})

# 坐标在 bounds 内
if isinstance(scene_bounds, list) and len(scene_bounds) == 4:
    minx, minz, maxx, maxz = scene_bounds
    outside = [stop.get('id') for stop in stops
               if not (isinstance(stop, dict)
                       and finite(stop.get('x')) and finite(stop.get('z'))
                       and minx <= stop['x'] <= maxx and minz <= stop['z'] <= maxz)]
else:
    outside = ['bounds 非法']
check('所有坐标都落在场景 bounds 内', not outside, outside[:8] if outside else f'全部在 {scene_bounds}')

check('id 唯一', len(ids) == len(set(ids)) and len(ids) == len(stops),
      {'ids': len(ids), 'unique': len(set(ids))})

# 同名站成对 / 距离合理
groups = {}
for stop in stops:
    if isinstance(stop, dict) and isinstance(stop.get('name'), str):
        groups.setdefault(stop['name'], []).append(stop)
name_groups = {name: members for name, members in groups.items() if len(members) >= 2}
pair_fail = []
max_spread = 0.0
for name, members in name_groups.items():
    distances = [math.hypot(a['x'] - b['x'], a['z'] - b['z'])
                 for a, b in itertools.combinations(members, 2)]
    nearest = min(distances)
    max_spread = max(max_spread, max(distances))
    if nearest > args.pair_radius:
        pair_fail.append({'name': name, 'nearest': round(nearest, 1), 'n': len(members)})
check(f'同名站成对且最小距离 ≤ {args.pair_radius:g}m', not pair_fail,
      pair_fail[:8] if pair_fail else {'groups': len(name_groups), 'maxSpread': round(max_spread, 1)})

finish({
    'stops': len(stops),
    'uniqueNames': len(groups),
    'nameGroups': len(name_groups),
    'maxPairSpread': round(max_spread, 1),
    'bounds': scene_bounds,
})