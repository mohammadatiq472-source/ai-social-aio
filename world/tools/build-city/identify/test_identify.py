"""identify.py 的自检：契约不变量 + 地标基线 + 确定性。

两种跑法（都要能过）：
    python world/tools/build-city/identify/identify.py --scene futian --check
    python world/tools/build-city/identify/test_identify.py

为什么断言写成"基线 + 下限"而不是"等于某个数"：ident 的产物随 OSM 快照变化（source/ 里的
`*-buildings-osm.json` 是抓下来的原始响应）。下限取实测的 ~95%，任何真实回归（阈值被改、分组
逻辑被改、投影被换）都会掉下去；而 OSM 正常增长不会误报。

本文件里的实测基线（2026-11-23，OSM snapshot 2026-11-22T21:21:48Z）：
- 会展中心 way/146862823 ↔ globfp:2265:91932:0：IoU 0.835、overlap 0.987、质心距 5.05m
- 深交所 way/923157986：3 个体块 overlap ≥ 0.94、最近质心距 9.74m
- 平安 way/535860513 / 春笋 way/529272473 / 腾讯双塔 / 春茧两馆：rings 直接来自 OSM，质心距 0.00m
"""

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import identify  # noqa: E402

# 每个场景的具名体块下限。futian 的 200 是计划 §2.1 的硬指标；南山/wide 取实测的 ~95%
# （实测 3,483 / 5,761），因为"6,000"这个目标在严格五档规则下不可达，理由见 README。
NAMED_FLOOR = {'futian': 200, 'nanshan': 3300, 'nanshan-wide': 5400}
NAMED_OSM_FLOOR = {'futian': 150, 'nanshan': 1600, 'nanshan-wide': 2700}

# 名字 → 允许的质心距上限（米）。前四个的 rings 直接来自 OSM，必须近乎为 0；
# 会展中心/深交所是 GloBFP 体块，上限取实测值留一点余量（GloBFP 是 2020 影像估算轮廓，
# 与 OSM 测绘轮廓的固有偏移在 5–10m，不可能做到 <2m）。
LANDMARK_DISTANCE = {
    'futian': [('深圳会展中心', 10.0), ('深圳证券交易所', 15.0)],
    'nanshan': [('春笋（中国华润大厦）', 2.0), ('腾讯滨海大厦·南塔', 2.0),
                ('腾讯滨海大厦·北塔', 2.0), ('春茧·深圳湾体育馆', 2.0),
                ('春茧·深圳湾游泳馆', 2.0)],
    'nanshan-wide': [('春笋（中国华润大厦）', 2.0), ('腾讯滨海大厦·南塔', 2.0)],
}

# 参考图清单里"必须在产物中出现"的名字（人工表 status=bound）。out-of-scene / unresolved
# 的不在这里断言"能被查到"，而是由 check_manual_status 断言"必须被如实记进 stats"。
REQUIRED_NAMES = {
    'futian': ['平安金融中心', '深圳中心·大百汇广场', '深圳证券交易所', '深圳市民中心',
               '卓越世纪中心', '招商银行大厦', '深圳能源大厦', '中洲控股金融中心',
               '深圳音乐厅·图书馆', '当代艺术与城市规划馆 MOCAPE'],
    'nanshan': ['春笋（中国华润大厦）', '腾讯滨海大厦', '深圳湾体育中心（春茧）', '汉京中心',
                '深湾汇云中心'],
    'nanshan-wide': ['春笋（中国华润大厦）', '腾讯滨海大厦', '深圳湾体育中心（春茧）', '汉京中心',
                     '深湾汇云中心'],
}

# 参考图里有、但**在当前数据下无法落到任何体块**的条目：必须被如实记进 stats（status 与理由），
# 而不是悄悄消失。每一条都带实测数字，见 data/manual-landmarks.json。
EXPECTED_GAPS = {
    'futian': {'sege': 'out-of-scene', 'upperhills': 'out-of-scene'},
    'nanshan': {'dji-sky-city': 'out-of-scene', 'qianhai-shimao': 'out-of-scene',
                'sic-ruiyun': 'unresolved', 'shenzhen-bay-1': 'out-of-globfp'},
    'nanshan-wide': {'dji-sky-city': 'out-of-scene', 'qianhai-shimao': 'out-of-scene',
                     'sic-ruiyun': 'unresolved', 'shenzhen-bay-1': 'out-of-globfp'},
}

FAILURES = []


def check(condition, message):
    if condition:
        print(f'  ok   {message}')
    else:
        print(f'  FAIL {message}')
        FAILURES.append(message)
    return condition


def names_of(record):
    values = [record.get('name'), record.get('nameEn'), record.get('officialName')]
    values.extend(record.get('altNames') or [])
    return [value for value in values if value]


def find_by_name(payload, needle):
    hits = []
    for building_id, record in payload['buildings'].items():
        if any(needle in value for value in names_of(record)):
            hits.append((building_id, record))
    return hits


def check_contract(payload, scene):
    """字段与五档不变量。"""
    allowed = {'exact', 'contained', 'partial', 'nearest', 'none'}
    bad = []
    for building_id, record in payload['buildings'].items():
        match = record.get('match')
        if match not in allowed:
            bad.append((building_id, 'match', match))
            continue
        if match == 'none':
            if 'osmId' in record:
                bad.append((building_id, 'none 却带 osmId', record['osmId']))
            continue
        if 'osmId' not in record or 'iou' not in record or 'overlap' not in record:
            bad.append((building_id, '缺 osmId/iou/overlap', None))
        if 'shared' not in record:
            bad.append((building_id, '缺 shared', None))
        if match == 'nearest' and record.get('osmId') and \
                (record.get('centroidDistance') or 0) > identify.NEAREST_RADIUS + 0.01:
            bad.append((building_id, 'nearest 质心距超限', record.get('centroidDistance')))
        # 锚点绑定只给名字、不是 OSM 几何关系：它自己不能凭空造出 match。体块本来就有几何
        # 匹配（且 match 是几何档）时保留原档，只要求 anchor 字段在。
        if record.get('nameBasis') == 'anchor' and 'anchor' not in record:
            bad.append((building_id, '锚点绑定缺 anchor 字段', match))
    check(not bad, f'{scene}: 每条记录 match 合法、匹配项带 osmId/iou/overlap/shared'
                   + (f'（异常 {bad[:3]}）' if bad else ''))

    # 一个 OSM 对多碎片：同组里面积最大的 shared=false，其余 true。
    groups = {}
    for building_id, record in payload['buildings'].items():
        if record.get('osmId'):
            groups.setdefault(record['osmId'], []).append(building_id)
    wrong = []
    for osm_id, members in groups.items():
        flags = [payload['buildings'][bid].get('shared') for bid in members]
        if len(members) > 1 and (flags.count(False) != 1 or len(flags) != len(members)):
            wrong.append((osm_id, len(members), flags))
    check(not wrong, f'{scene}: 一 OSM 多碎片时恰好一块 shared=false'
                     + (f'（异常 {wrong[:3]}）' if wrong else ''))


def check_bounds(payload, scene):
    bounds = payload['inputs']['bounds']
    outside = [(building_id, record.get('centroid'))
               for building_id, record in payload['buildings'].items()
               if record.get('name') and record.get('centroid')
               and not (bounds[0] - 0.5 <= record['centroid'][0] <= bounds[2] + 0.5
                        and bounds[1] - 0.5 <= record['centroid'][1] <= bounds[3] + 0.5)]
    check(not outside, f'{scene}: 所有具名体块的中心落在场景 bounds 内'
                       + (f'（越界 {outside[:3]}）' if outside else ''))


def check_landmarks(payload, scene):
    for name, limit in LANDMARK_DISTANCE.get(scene, []):
        hits = find_by_name(payload, name)
        if not check(bool(hits), f'{scene}: 能按名字查到「{name}」'):
            continue
        best = None
        for building_id, record in hits:
            distance = record.get('anchor', {}).get('distance')
            if distance is None and record.get('osmCentroid') and record.get('centroid'):
                distance = ((record['centroid'][0] - record['osmCentroid'][0]) ** 2
                            + (record['centroid'][1] - record['osmCentroid'][1]) ** 2) ** 0.5
            if distance is None:
                continue
            if best is None or distance < best[0]:
                best = (distance, building_id, record.get('match'))
        if best is None:
            check(False, f'{scene}: 「{name}」的体块带 OSM 质心/锚点距离')
            continue
        distance, building_id, match = best
        check(distance <= limit, f'{scene}: 「{name}」{building_id} 与 OSM 轮廓质心距 '
                                 f'{distance:.2f}m ≤ {limit}m（match={match}）')


def check_required_names(payload, scene):
    missing = [name for name in REQUIRED_NAMES.get(scene, []) if not find_by_name(payload, name)]
    check(not missing, f'{scene}: 参考图清单里场景内的建筑 100% 具名命中'
                       + (f'（缺 {missing}）' if missing else ''))


def check_manual_status(payload, scene):
    entries = {entry['id']: entry for entry in payload['stats']['manual']['entries']}
    manual = json.loads(identify.MANUAL_FILE.read_text(encoding='utf-8'))
    expected = []
    for entry in manual['buildings']:
        entry_scene = entry.get('scene')
        if entry_scene != scene and not (scene == 'nanshan-wide' and entry_scene == 'nanshan'):
            continue
        expected.append(entry)
    unresolved = [entry['id'] for entry in expected
                  if entry.get('status') == 'bound'
                  and (entry['id'] not in entries
                       or entries[entry['id']].get('status') != 'bound'
                       or not (entries[entry['id']].get('via')
                               or entries[entry['id']].get('distinct')))]
    check(not unresolved, f'{scene}: 每个 bound 绑定都有落点（osmId / anchor），且落点有计数'
                          + (f'（未落地 {unresolved}）' if unresolved else ''))
    silent = [entry_id for entry_id, status in EXPECTED_GAPS.get(scene, {}).items()
              if entries.get(entry_id, {}).get('status') != status]
    check(not silent, f'{scene}: 已知缺口（bbox 外 / 无 OSM 轮廓 / 无 GloBFP 体块）如实记进 stats'
                      + (f'（漏记 {silent}）' if silent else ''))


def check_counts(payload, scene):
    stats = payload['stats']
    floor = NAMED_FLOOR.get(scene)
    if floor:
        check(stats['named'] >= floor,
              f'{scene}: named={stats["named"]} ≥ {floor}（下限；primary={stats["namedPrimary"]} '
              f'distinct={stats["namedDistinct"]} namedCeiling={stats["namedCeiling"]}）')
    osm_floor = NAMED_OSM_FLOOR.get(scene)
    if osm_floor:
        check(stats['namedOsmMatched'] >= osm_floor,
              f'{scene}: 被命中的具名 OSM 建筑 {stats["namedOsmMatched"]}/'
              f'{payload["inputs"]["osmNamed"]} ≥ {osm_floor}')
    check(stats['named'] - stats['anchoredNamed'] <= stats['namedCeiling'],
          f'{scene}: 几何命名 {stats["named"] - stats["anchoredNamed"]} 不超过规则上限 '
          f'namedCeiling={stats["namedCeiling"]}')
    check(stats['namedDistinct'] <= stats['namedPrimary'] <= stats['named'],
          f'{scene}: namedDistinct ≤ namedPrimary ≤ named '
          f'({stats["namedDistinct"]}/{stats["namedPrimary"]}/{stats["named"]})')


def check_determinism(scene):
    first = identify.build_scene(scene)
    second = identify.build_scene(scene)
    digest_first = identify.sha256_text(json.dumps(first, ensure_ascii=False,
                                                   separators=(',', ':')))
    digest_second = identify.sha256_text(json.dumps(second, ensure_ascii=False,
                                                    separators=(',', ':')))
    check(digest_first == digest_second, f'{scene}: 两次构建逐字节一致（{digest_first[:16]}…）')
    return digest_first


def run(scenes):
    FAILURES.clear()
    payloads = {}
    for scene in scenes:
        print(f'[{scene}]')
        payload = identify.build_scene(scene)
        payloads[scene] = payload
        check_counts(payload, scene)
        check_contract(payload, scene)
        check_bounds(payload, scene)
        check_landmarks(payload, scene)
        check_required_names(payload, scene)
        check_manual_status(payload, scene)
        if scene != 'nanshan-wide':
            # wide 是 27k 栋，两次构建要 1 分钟；确定性在另外两个场景上已经能覆盖同一套代码路径。
            check_determinism(scene)
        stats = payload['stats']
        print(f'  统计：named={stats["named"]}/{stats["buildings"]} '
              f'({stats["namedRatio"] * 100:.1f}%) exact={stats["exact"]} '
              f'contained={stats["contained"]} partial={stats["partial"]} '
              f'nearest={stats["nearest"]} none={stats["none"]} '
              f'namedOsm={stats["namedOsmMatched"]}/{payload["inputs"]["osmNamed"]} '
              f'ceiling={stats["namedCeiling"]}')
    print()
    if FAILURES:
        print(f'FAILED: {len(FAILURES)} 条断言')
        for message in FAILURES:
            print('  -', message)
        return 1
    print(f'ALL PASS ({len(scenes)} 个场景)')
    return 0


if __name__ == '__main__':
    raise SystemExit(run(sorted(identify.SCENE_INPUTS)))
