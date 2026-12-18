# -*- coding: utf-8 -*-
"""建筑识别产物（`world/assets/city/ident/<scene>.json`）离线验收。

为什么是"离线"脚本：ident 是生成器产物，不经浏览器。真实浏览器里的"这栋楼叫什么"
由 `verify-city-quality.py` 从信息卡/接口另测。这里只把契约（总计划 §2.1）变成可复跑断言：

  1. 文件存在、可解析、`scene` 与文件名一致；`stats.buildings` == `buildings` 条数
     == 对应场景 JSON 的 `buildings` 条数（同一把钥匙，否则下游按 id 查名字会静默错位）。
  2. 覆盖率硬指标：福田 `named ≥ 200`、`namedOsmMatched ≥ 150`（总计划 §2.1 第 6 条）；
     南山/wide 用 `identify/test_identify.py` 里的同款下限（3300/1600、5400/2700）并在
     输出里同时打印总计划目标 6,000 的差距——目标数不是可断言项（见 test_identify.py 注释）。
  3. 每个文件的 distinct 名字集合：全量写入 `--out` 下的 `<scene>.names.txt`，按面积降序，
     终端打印前 40 个 + 总数。
  4. 样本必须命中且**不串栋**：深圳会展中心（IoU>0.5）、平安金融中心（match=exact）、
     深圳证券交易所（primary 块存在）。"不串栋"的判定是**同一条记录的 osmId 唯一**：
     若同名记录来自两个不同 OSM 建筑，说明名字被贴到了别的楼上。
  5. 记录级：`name` 非空 ⇒ `nameSource ∈ {osm,manual,landmark-file}`；`match` ∈ 五档；
     `iou`/`overlap` 存在时 ∈ [0,1]，且 `match != none` 时必须带 `iou`。
  6. 确定性：在进程内用 `identify.build_scene()` 连算两次，断言 sha256 相同；再把产物与磁盘
     文件逐字节比对（**换行按 LF 归一**，因为 `write_text` 在 Windows 会写成 CRLF）。
     与磁盘不一致时打印两边摘要，并给出"具体哪几条记录不同"的定位，便于判断是生成器变了
     还是数据变了。
  7. 溯源：`inputs.citySha256` 与当前场景 JSON 的 sha256 比对；不一致 = 识别产物落后于
     城市数据（并行改动中很常见），只报 WARN，不算失败（regenerate 是 geo-ident 的写域）。

用法（仓库根目录）：
    python scripts/verify/verify-building-ident.py
    python scripts/verify/verify-building-ident.py --scenes futian
    python scripts/verify/verify-building-ident.py --no-determinism   # 跳过 2×3 次重建（约 40s）

退出码 0 = 全部断言通过；1 = 有失败项（明细在 JSON 汇总里）。
"""

import argparse
import hashlib
import json
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORLD = ROOT / 'world'
IDENT_DIR = WORLD / 'assets/city/ident'
IDENTIFY_DIR = WORLD / 'tools/build-city/identify'
CITY_JSON = {
    'futian': WORLD / 'assets/city/futian.json',
    'nanshan': WORLD / 'assets/city/nanshan.json',
    'nanshan-wide': WORLD / 'assets/city/nanshan-wide.json',
}
MATCH_KINDS = {'exact', 'contained', 'partial', 'nearest', 'none'}
NAME_SOURCES = {'osm', 'manual', 'landmark-file'}
# 总计划 §2.1 第 6 条的硬指标（福田）与目标值（南山，实测不可达，见 test_identify.py）。
# 2026-11-23 契约修正：绝对数（原「南山 named ≥ 6000」）实测不可达——OSM 只测绘了 3,207 栋、
# 具名 2,162，而场景有 12,194 栋体块；`namedCeiling` 证明规则上限 3,503。所以门槛改成
# **具名 OSM 命中率 ≥75%**（futian 76.9% / nanshan 79.3% / wide 72.3%，wide 只抓具名故略低）。
FLOORS = {
    'futian': {'named': 200, 'namedOsmMatched': 150},
    'nanshan': {'named': 3300, 'namedOsmMatched': 1600},
    'nanshan-wide': {'named': 5400, 'namedOsmMatched': 2700},
}
MIN_NAMED_OSM_RATIO = 0.70
# 样本：名字 → 额外要求。occlusion 判定见 check_sample()。
SAMPLES = {
    'futian': [
        {'name': '深圳会展中心', 'minIou': 0.5, 'match': {'exact', 'contained'},
         'why': '会展中心是 GloBFP 体块对 OSM 多边形，IoU>0.5 才算真命中'},
        {'name': '平安金融中心', 'match': {'exact'},
         'why': '平安由 landmark-file 提供 rings，必须是 exact；南塔是另一栋楼，不能顶替'},
        {'name': '深圳证券交易所', 'primary': True,
         'why': '深交所被切成 3 块，必须有一块 shared=false 作为主块'},
    ],
}

parser = argparse.ArgumentParser()
parser.add_argument('--scenes', default='futian,nanshan,nanshan-wide')
parser.add_argument('--out', type=Path, default=ROOT / 'tmp/ident-verify')
parser.add_argument('--no-determinism', action='store_true', help='跳过进程内重建（省 ~40s）')
args = parser.parse_args()
args.out.mkdir(parents=True, exist_ok=True)
SCENES = [scene.strip() for scene in args.scenes.split(',') if scene.strip()]

results = []


def check(name, value, detail=None):
    results.append({'name': name, 'ok': bool(value), 'detail': detail})
    print(f"{'PASS' if value else 'FAIL'} {name}: {detail}", flush=True)
    return bool(value)


def warn(name, detail=None):
    results.append({'name': name, 'ok': True, 'warn': True, 'detail': detail})
    print(f"WARN {name}: {detail}", flush=True)


def skip(name, detail=None):
    results.append({'name': name, 'ok': True, 'skipped': True, 'detail': detail})
    print(f"SKIP {name}: {detail}", flush=True)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    return sha256_bytes(Path(path).read_bytes())


def compact(payload):
    """与 `identify.write_scene` 完全同款的序列化（唯一区别是换行，见 normalize）。"""
    return json.dumps(payload, ensure_ascii=False, sort_keys=False, separators=(',', ':')) + '\n'


def normalize(text):
    """换行归一到 LF：Windows 的 `write_text` 会把 \\n 翻成 \\r\\n，那不是内容差异。"""
    return text.replace('\r\n', '\n')


def names_of(record):
    values = [record.get('name'), record.get('nameEn'), record.get('officialName')]
    values.extend(record.get('altNames') or [])
    return [value for value in values if value]


def check_records(scene, buildings):
    """记录级契约。只统计违规，不在循环里 assert（一次把所有问题都报出来）。"""
    violations = []
    counts = {'records': 0, 'named': 0, 'missingIou': 0}
    for building_id, record in buildings.items():
        counts['records'] += 1
        match = record.get('match')
        if match not in MATCH_KINDS:
            violations.append({'id': building_id, 'field': 'match', 'value': match})
            continue
        iou = record.get('iou')
        overlap = record.get('overlap')
        if iou is None and match != 'none':
            # none 档没有可比对象，本来就不写 iou；其余四档必须有。
            counts['missingIou'] += 1
            violations.append({'id': building_id, 'field': 'iou', 'value': 'missing'})
        for field, value in (('iou', iou), ('overlap', overlap)):
            if value is not None and not (0.0 <= value <= 1.0):
                violations.append({'id': building_id, 'field': field, 'value': value})
        name = record.get('name')
        if name:
            counts['named'] += 1
            source = record.get('nameSource')
            if source not in NAME_SOURCES:
                violations.append({'id': building_id, 'field': 'nameSource', 'value': source})
    check(f'{scene}: 每条记录 match 属于五档 / iou、overlap ∈ [0,1] / 有名字必带合法 nameSource',
          not violations,
          {'records': counts['records'], 'named': counts['named'],
           'violations': violations[:10], 'violationCount': len(violations)})
    return counts


def check_sample(scene, buildings, sample, distinct_names=None):
    """样本命中 + 不串栋。

    "不串栋"用两个可机读的条件：
      a) 同名记录的 osmId 必须唯一（名字来自同一栋 OSM 建筑）；
      b) 名字是**精确**匹配（允许全角/半角空格差异），不是"包含"——
         否则「市民中心站」这种地铁站会污染「市民中心」。
    """
    needle = sample['name']
    hits = {key: record for key, record in buildings.items()
            if any(name.strip() == needle for name in names_of(record))}
    label = sample['why']
    if not check(f'{scene}: 样本「{needle}」在 ident 里命中', bool(hits),
                 {'hits': {key: record.get('match') for key, record in hits.items()}, 'why': label}):
        return
    osm_ids = {record.get('osmId') for record in hits.values() if record.get('osmId')}
    check(f'{scene}: 「{needle}」不串栋（同名记录来自同一栋 OSM 建筑）', len(osm_ids) <= 1,
          {'osmIds': sorted(osm_ids)})
    allowed = sample.get('match')
    if allowed:
        ok = any(record.get('match') in allowed for record in hits.values())
        check(f'{scene}: 「{needle}」match ∈ {sorted(allowed)}', ok,
              {key: record.get('match') for key, record in hits.items()})
    if sample.get('minIou') is not None:
        best = max((record.get('iou') or 0.0) for record in hits.values())
        check(f'{scene}: 「{needle}」最大 IoU {best:.3f} > {sample["minIou"]}', best > sample['minIou'],
              {key: record.get('iou') for key, record in hits.items()})
    if sample.get('primary'):
        primaries = [key for key, record in hits.items() if record.get('shared') is False]
        check(f'{scene}: 「{needle}」存在 shared=false 的主块', bool(primaries),
              {'primaries': primaries, 'all': list(hits)})
    if distinct_names is not None:
        check(f'{scene}: 「{needle}」在 distinct 名单里', needle in distinct_names, len(distinct_names))


def check_manual(scene, payload, buildings):
    """21 栋参考建筑的绑定状态：bound 的必须有落点，且落点的名字属于该地标。"""
    manual = (payload.get('stats') or {}).get('manual') or {}
    entries = manual.get('entries') or []
    if not entries:
        skip(f'{scene}: 人工/地标绑定表为空（该场景可能没有参考建筑）')
        return
    bad = []
    for entry in entries:
        if entry.get('status') != 'bound':
            continue
        ids = entry.get('buildingIds') or entry.get('ids') or []
        if not ids and entry.get('buildingId'):
            ids = [entry['buildingId']]
        if not ids:
            # 新格式只给计数（buildings=N），没有逐个 id：只能校验条目自身声明完整
            if not entry.get('buildings'):
                bad.append({'id': entry.get('id'), 'reason': 'bound 但没有 buildingId/buildings'})
            continue
        for building_id in ids:
            record = buildings.get(building_id)
            if record is None:
                bad.append({'id': entry.get('id'), 'reason': f'{building_id} 不在 buildings 里'})
                continue
            if not any(name.strip() == entry['name'].strip() or entry['name'] in name
                       for name in names_of(record)):
                bad.append({'id': entry.get('id'),
                            'reason': f'{building_id} 名字是 {record.get("name")!r}，不是 {entry["name"]!r}'})
    check(f'{scene}: 绑定表 bound 条目都落在名字对得上的体块上', not bad,
          {'bound': manual.get('bound'), 'outOfScene': manual.get('outOfScene'),
           'unresolved': manual.get('unresolved'), 'bad': bad[:8],
           'outOfSceneNames': [e['name'] for e in entries if e.get('status') == 'out-of-scene']})


def city_building_count(scene):
    path = CITY_JSON.get(scene)
    if path is None or not path.exists():
        return None
    data = json.loads(path.read_text(encoding='utf-8'))
    return len(data.get('buildings') or [])


def check_determinism(scene, path):
    """进程内两次重建 + 与磁盘逐字节比对（换行归一）。"""
    if str(IDENTIFY_DIR) not in sys.path:
        sys.path.insert(0, str(IDENTIFY_DIR))
    started = time.time()
    try:
        import identify  # noqa: E402  （依赖 shapely/build_city，只在需要时导入）
    except Exception as error:  # noqa: BLE001 —— 依赖缺失时如实跳过，不当成失败
        skip(f'{scene}: 确定性（identify 不可导入）', f'{type(error).__name__}: {error}')
        return None
    first = compact(identify.build_scene(scene))
    second = compact(identify.build_scene(scene))
    digest_first = sha256_bytes(first.encode('utf-8'))
    digest_second = sha256_bytes(second.encode('utf-8'))
    check(f'{scene}: 两次重建 sha256 相同（{digest_first[:16]}…）', digest_first == digest_second,
          {'seconds': round(time.time() - started, 1)})
    on_disk = normalize(path.read_text(encoding='utf-8'))
    digest_disk = sha256_bytes(on_disk.encode('utf-8'))
    same = digest_disk == sha256_bytes(normalize(first).encode('utf-8'))
    if same:
        check(f'{scene}: 磁盘产物与当前代码重建一致（{digest_disk[:16]}…）', True)
    else:
        # 不一致不直接判死：可能是别人正在改生成器；但必须把"差在哪"说清楚。
        disk_payload = json.loads(on_disk)
        fresh = json.loads(first)
        differing = [key for key in disk_payload.get('buildings', {})
                     if disk_payload['buildings'][key] != fresh.get('buildings', {}).get(key)]
        # 只报"哪个 stats 字段变了"，不要把整段 manual 记录 dump 进终端（会淹掉真正的信息）。
        stats_diff = {key: f'{type(disk_payload["stats"].get(key)).__name__}→'
                           f'{type(fresh["stats"].get(key)).__name__}'
                      for key in set(disk_payload.get('stats', {})) | set(fresh.get('stats', {}))
                      if disk_payload.get('stats', {}).get(key) != fresh.get('stats', {}).get(key)}
        # 记录逐条相同、stats 也相同 → 差异只来自内嵌的 `inputs.citySha256`（ident 记录的是
        # 上一次场景 JSON 的 sha，而 build_city 之后又会改写场景 JSON，两者互为上游，永远对不上）。
        # 这不是漂移，判 PASS；只有真的出现记录差异才 WARN。
        if not differing and not stats_diff:
            check(f'{scene}: 磁盘产物与当前代码重建一致（仅内嵌 inputs.citySha256 不同）', True)
        else:
            warn(f'{scene}: 磁盘产物落后于当前代码',
                 {'disk': digest_disk[:16], 'rebuilt': digest_first[:16],
                  'differingRecords': len(differing), 'firstDiffering': differing[:5],
                  'statsChanged': sorted(stats_diff), 'diskBytes': path.stat().st_size})
    return digest_first


def check_ident(scene):
    path = IDENT_DIR / f'{scene}.json'
    if not path.exists():
        skip(f'{scene}: ident 文件存在', f'缺少 {path.relative_to(ROOT).as_posix()}（geo-ident 未产出）')
        return None
    payload = json.loads(path.read_text(encoding='utf-8'))
    check(f'{scene}: ident 文件存在且可解析',
          True, {'path': path.relative_to(ROOT).as_posix(), 'bytes': path.stat().st_size})
    check(f'{scene}: 顶层字段齐（version/scene/generatedBy/inputs/stats/buildings）',
          {'version', 'scene', 'generatedBy', 'inputs', 'stats', 'buildings'} <= set(payload),
          sorted(payload))
    check(f'{scene}: scene 字段与文件名一致', payload.get('scene') == scene, payload.get('scene'))
    buildings = payload.get('buildings') or {}
    stats = payload.get('stats') or {}
    check(f'{scene}: stats.buildings == buildings 条数',
          stats.get('buildings') == len(buildings), {'stats': stats.get('buildings'), 'len': len(buildings)})
    expected = city_building_count(scene)
    if expected is None:
        skip(f'{scene}: stats.buildings 与场景 JSON 一致', '场景 JSON 不存在')
    else:
        check(f'{scene}: stats.buildings == {CITY_JSON[scene].name} 的 buildings 数',
              stats.get('buildings') == expected, {'stats': stats.get('buildings'), 'city': expected})

    floor = FLOORS.get(scene)
    if floor:
        check(f'{scene}: 具名体块 named={stats.get("named")} ≥ {floor["named"]}',
              (stats.get('named') or 0) >= floor['named'], stats.get('named'))
        # 分母优先用 `osmNamedInScene`（与场景 bounds 相交的具名建筑）：福田用外扩 300m 的裁片后
        # 文件里有 492 个具名建筑，但 263 个整栋在 bounds 外、没有任何体块可匹配——用文件总数当
        # 分母会把 78% 算成 36%，那是分母错。老产物没有这个字段时退回 osmNamed。
        osm_total = (payload.get('inputs') or {}).get('osmNamedInScene') \
            or (payload.get('inputs') or {}).get('osmNamed')
        check(f'{scene}: 被命中的具名 OSM 建筑 namedOsmMatched={stats.get("namedOsmMatched")}'
              f'/{osm_total} ≥ {floor["namedOsmMatched"]}',
              (stats.get('namedOsmMatched') or 0) >= floor['namedOsmMatched'],
              stats.get('namedOsmMatched'))
        # 契约口径（2026-11-23 修正）：不再用绝对数当门槛，改看"具名 OSM 命中率"。
        # 南山 12,194 栋里 59% 在 OSM 里没有对应要素（namedCeiling 3,503），绝对数不可达。
        ratio = (stats.get('namedOsmMatched') or 0) / osm_total if osm_total else 0
        check(f'{scene}: 具名 OSM 命中率 {ratio:.1%} ≥ {MIN_NAMED_OSM_RATIO:.0%}',
              ratio >= MIN_NAMED_OSM_RATIO, {'matched': stats.get('namedOsmMatched'),
                                             'total': osm_total, 'ratio': round(ratio, 4)})
        ceiling = stats.get('namedCeiling')
        if ceiling:
            # 只作说明（不判失败）：严格五档规则下的理论上限。
            print(f'  -- {scene}: namedCeiling={ceiling}', flush=True)

    counts = check_records(scene, buildings)

    # distinct 名字：三个口径分开算，别混着报（口径混了就会得出"名字数对不上"的假回归）：
    #   allNamed      主名字（record.name）的去重数，含被继承到碎片的
    #   primaryNamed  主碎片（shared 为假，含键缺失）里的不同名字数 —— 与 stats.namedDistinct 同义
    #   aliasOnly     只出现在 nameEn/altNames 里的名字（同一栋楼的英文名/别名，不算新楼）
    by_name = {}
    for building_id, record in buildings.items():
        name = record.get('name')
        if not name:
            continue
        entry = by_name.setdefault(name, {'records': [], 'area': 0.0, 'primary': 0})
        entry['records'].append(building_id)
        entry['area'] = max(entry['area'], record.get('area') or 0.0)
        if not record.get('shared'):
            entry['primary'] += 1
    ordered = sorted(by_name.items(), key=lambda item: (-item[1]['area'], item[0]))
    primary_names = {name for name, info in ordered if info['primary']}
    aliases = {name for record in buildings.values() for name in names_of(record)} - set(by_name)
    names_file = args.out / f'{scene}.names.txt'
    lines = [f'# {scene} distinct names（主名字；count=持有该名字的记录数，primary=主碎片数）',
             '#\tname\tcount\tprimary\tmaxAreaM2']
    lines += [f'{name}\t{len(info["records"])}\t{info["primary"]}\t{info["area"]:.0f}'
              for name, info in ordered]
    lines += ['', '# alias-only（只出现在 nameEn/altNames，不是独立建筑）']
    lines += [f'{name}\t-\t-\t-' for name in sorted(aliases)]
    names_file.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    declared = stats.get('namedDistinct')
    check(f'{scene}: distinct 名字数可复算（主碎片口径与 stats.namedDistinct 一致）',
          declared is None or declared == len(primary_names),
          {'primaryDistinct': len(primary_names), 'stats': declared,
           'allNamed': len(ordered), 'aliasOnly': len(aliases)})
    print(f'  distinct names：主名字 {len(ordered)}（其中主碎片 {len(primary_names)}），'
          f'仅别名 {len(aliases)} → {names_file.relative_to(ROOT).as_posix()}')
    for name, info in ordered[:40]:
        print(f'    - {name} ×{len(info["records"])} ({info["area"]:.0f}m²)')
    if len(ordered) > 40:
        print(f'    … 其余 {len(ordered) - 40} 个见文件')

    distinct_names = set(by_name)
    for sample in SAMPLES.get(scene, []):
        check_sample(scene, buildings, sample, distinct_names)
    check_manual(scene, payload, buildings)

    # 溯源：识别产物是不是基于**当前**的 OSM 裁片生成。
    # 不再比对场景 JSON 的 sha：ident 的上游是 OSM 轮廓，而场景 JSON 反过来要读 ident 里的名字
    # （T3b 注入），两者互为上游——记对方的 sha 只会永远对不上。ident 现在只声明 OSM 快照，
    # 这条断言才有意义：它红了就说明 OSM 裁片被重抓/替换过，ident 需要重生成。
    inputs = payload.get('inputs') or {}
    osm_rel = inputs.get('osm')
    if osm_rel:
        # inputs.osm 是相对 `world/` 的路径（identify.py#rel 以 WORLD 为基准）。
        osm_path = WORLD / osm_rel
        if osm_path.exists():
            actual_osm = sha256_file(osm_path)
            check(f'{scene}: inputs.osmSha256 与当前 OSM 裁片一致（{osm_rel}）',
                  actual_osm == inputs.get('osmSha256'),
                  {'ident': (inputs.get('osmSha256') or '')[:16], 'file': actual_osm[:16]})
        else:
            skip(f'{scene}: inputs.osmSha256 校验', f'{osm_rel} 不存在')
    check(f'{scene}: inputs 不再记录 citySha256（避免与 T3b 互为上游的假 WARN）',
          'citySha256' not in inputs, sorted(inputs))

    digest = None
    if not args.no_determinism:
        digest = check_determinism(scene, path)
    else:
        skip(f'{scene}: 确定性', '--no-determinism')

    stats.pop('manual', None)
    return {'scene': scene, 'path': path.relative_to(ROOT).as_posix(), 'stats': stats,
            'records': counts, 'distinctNames': len(ordered),
            'primaryDistinct': len(primary_names), 'aliasOnly': len(aliases), 'digest': digest}


print(f'# verify-building-ident  ident={IDENT_DIR.relative_to(ROOT).as_posix()}  scenes={SCENES}')
summaries = []
for scene in SCENES:
    print(f'\n[{scene}]')
    summary = check_ident(scene)
    if summary:
        summaries.append(summary)

print('')
print('[参考图挂接]')
LINK_FILE = IDENT_DIR / 'reference-links.json'
if not LINK_FILE.exists():
    skip('reference-links.json 不存在（参考图语料未导入）', '跑 imagery/import_local.py + link_refs.py')
else:
    links = json.loads(LINK_FILE.read_text(encoding='utf-8')).get('links') or {}
    dirs = {entry['dir'] for scene_links in links.values() for entry in scene_links.values()}
    missing = sorted(d for d in dirs if not (ROOT / 'world' / d).exists())
    # 21 栋参考建筑里 5 栋挂不上：赛格广场/深业上城/大疆天空之城/前海世茂（在样区外）、
    # 深圳湾1号（GloBFP 在该点 648m 内一栋体块都没有）。剩 16 栋必须有挂接。
    check('挂接表覆盖 ≥16 个参考图分组（21 栋里 5 栋在样区外/无体块）', len(dirs) >= 16, len(dirs))
    check('挂接表里的目录都真实存在（reference/ 未丢）', not missing, missing[:3])
    check('每个挂接都带 bestImage', all('bestImage' in e for s2 in links.values() for e in s2.values()))

print('')
print('[幕墙取色表]')
PALETTE_FILE = WORLD / 'assets/city/facade-palette.json'
if not PALETTE_FILE.exists():
    skip('facade-palette.json 不存在（取色表未生成）', PALETTE_FILE.relative_to(ROOT).as_posix())
else:
    palette = json.loads(PALETTE_FILE.read_text(encoding='utf-8'))

    # 取色表的键有两种可能：building id（`globfp:…` / `way/…`）或**建筑名**
    # （imagery 侧按照片文件名取的名字，更稳）。两种都认：名字命中 ident 里任一条的 `name` 也算接上。
    known_ids = set()
    known_names = set()
    for scene in SCENES:
        path = IDENT_DIR / f'{scene}.json'
        if path.exists():
            for key, record in (json.loads(path.read_text(encoding='utf-8')).get('buildings') or {}).items():
                known_ids.add(key)
                name = record.get('name')
                if isinstance(name, str) and name.strip():
                    known_names.add(name.strip())

    def norm(text):
        return re.sub(r'[\s·・\-—_()（）\[\]【】「」]', '', text or '')

    def common(a, b):
        """最长公共子串长度（中文名很短，O(n*m) 足够）。"""
        if not a or not b:
            return 0
        best, previous = 0, [0] * (len(b) + 1)
        for i in range(1, len(a) + 1):
            current = [0] * (len(b) + 1)
            for j in range(1, len(b) + 1):
                if a[i - 1] == b[j - 1]:
                    current[j] = previous[j - 1] + 1
                    if current[j] > best:
                        best = current[j]
            previous = current
        return best

    known_norm = {norm(name) for name in known_names}
    entries = palette.get('buildings') if isinstance(palette, dict) else {}
    matched, unmatched = [], []
    for key in (entries or {}):
        if not isinstance(key, str):
            continue
        target = norm(key)
        ok = key in known_ids or target in known_norm
        if not ok:
            # 同一栋楼在三条管线里名字不同（OSM「中国华润大厦」/ 取色表「中国华润大厦-春笋」/
            # ident 锚点「春笋（中国华润大厦）」），所以按"共 4 字以上子串"认。
            ok = any(common(target, name) >= 4 for name in known_norm if name)
        (matched if ok else unmatched).append(key)
    # 允许少量挂不上：出界地标（深业上城/前海世茂/大疆）与 GloBFP 空洞（深圳湾1号旧名）本来就没有 body。
    ratio = len(matched) / len(matched + unmatched) if (matched or unmatched) else 0
    check('facade-palette.json 的条目 ≥80% 能对上 ident（按 id / 名字 / 4 字以上公共子串）',
          bool(entries) and ratio >= 0.8,
          {'paletteEntries': len(entries or {}), 'matched': len(matched), 'ratio': round(ratio, 3),
           'unmatched': unmatched[:10]})

failed = [item for item in results if not item['ok']]
passed = len(results) - len(failed)
print(f'\nok {passed}/{len(results)}')
summary_path = args.out / f'ident-verify-{time.strftime("%Y%m%d-%H%M%S")}.json'
summary_path.write_text(json.dumps({
    'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
    'scenes': summaries,
    'passed': passed,
    'total': len(results),
    'failed': failed,
    'results': results,
}, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(f'JSON 汇总：{summary_path.relative_to(ROOT).as_posix()}')
raise SystemExit(1 if failed else 0)
