"""瓦片几何自检：不重叠、不留缝、高程与源网格逐点一致。

为什么单独一个脚本：梧桐山那轮出了 16 对重叠瓦片（渲染 z-fighting +
两片 trimesh 碰撞打架，玩家直接穿下去），而**索引校验器不会报错**——
它只检查 bounds 顺序，不检查片与片之间是否互相覆盖。
这个脚本把三个不变量变成可复跑断言：

1. **零重叠**：任意两片的 AABB 交集面积必须为 0
2. **零缝隙**：相邻片的 bounds 必须**恰好**相接（A.x1 == B.x0，不是 < 也不是 >）
3. **高程同源**：片内每个顶点必须等于源 `*-terrain.json` 对应位置的数值

第 3 条是"渲染与碰撞同源"的数据侧证据：片里的 heights 就是源网格的切片，
不存在"切瓦片时重新采样导致山形变了"。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path('world/assets/city')
SRC = Path('tmp/terrain')
# 梧桐山 2026-12-08 从旧管线（gridM=64，16 对重叠）切到新管线（gridM=62.5，零重叠），
# 加进来守回归：以后任何人重跑 tile_terrain.py 都要过这一条。
SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
          'danxiashan', 'xiqueshan', 'fenghuangshan']
TOL = 0.01  # 米


def main() -> int:
    failures: list[str] = []
    for scene in SCENES:
        index_path = ROOT / scene / 'index.json'
        if not index_path.exists():
            failures.append('%s: 缺少 index.json' % scene)
            continue
        index = json.loads(index_path.read_text(encoding='utf-8'))
        src = json.loads((SRC / ('%s-terrain.json' % scene)).read_text(encoding='utf-8'))
        src_steps = src['steps']
        src_heights = src['heights']
        src_center_lon, src_center_lat = src['center']

        # 源网格的世界原点（与 tile_terrain.py 同一套换算）
        import math
        m_lon = 111320.0 * math.cos(math.radians(22.540))
        center_x = (src_center_lon - 114.054) * m_lon
        center_z = -(src_center_lat - 22.540) * 110574.0
        src_origin_x = center_x - src['spanM'] / 2.0
        src_origin_z = center_z - src['spanM'] / 2.0

        tiles = index['tiles']
        boxes = [(t['id'], t['bounds']) for t in tiles]

        # 1. 零重叠
        overlaps = 0
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i][1], boxes[j][1]
                ix = min(a[2], b[2]) - max(a[0], b[0])
                iz = min(a[3], b[3]) - max(a[1], b[1])
                if ix > TOL and iz > TOL:
                    overlaps += 1
                    if overlaps <= 3:
                        failures.append('%s: 瓦片重叠 %s / %s（%.1f x %.1f m）' % (
                            scene, boxes[i][0], boxes[j][0], ix, iz))

        # 2. 零缝隙：每条边的终点必须等于另一片的起点
        xs = sorted({round(t['bounds'][0], 3) for t in tiles})
        xe = sorted({round(t['bounds'][2], 3) for t in tiles})
        zs = sorted({round(t['bounds'][1], 3) for t in tiles})
        ze = sorted({round(t['bounds'][3], 3) for t in tiles})
        gaps = 0
        for start, end in ((xs, xe), (zs, ze)):
            for value in start[1:]:
                if not any(abs(value - e) <= TOL for e in end):
                    gaps += 1
                    if gaps <= 3:
                        failures.append('%s: 缝隙（没有片结束于 %.3f）' % (scene, value))
        for value in xe[:-1]:
            if not any(abs(value - s) <= TOL for s in xs):
                gaps += 1
                if gaps <= 3:
                    failures.append('%s: 缝隙（没有片起始于 %.3f）' % (scene, value))

        # 3. 高程同源
        mismatch = 0
        max_delta = 0.0
        vertices = 0
        for tile in tiles:
            payload = json.loads((ROOT / scene / tile['file']).read_text(encoding='utf-8'))
            terrain = payload['terrain']
            sub_steps = terrain['steps']
            grid = terrain['gridM']
            col0 = int(round((terrain['originX'] - src_origin_x) / grid))
            row0 = int(round((terrain['originZ'] - src_origin_z) / grid))
            for r in range(sub_steps):
                for c in range(sub_steps):
                    got = terrain['heights'][r * sub_steps + c]
                    want = src_heights[(row0 + r) * src_steps + (col0 + c)]
                    delta = abs(got - want)
                    max_delta = max(max_delta, delta)
                    vertices += 1
                    if delta > 0.05:
                        mismatch += 1
        if mismatch:
            failures.append('%s: %d / %d 个顶点与源网格不一致（最大差 %.2fm）' % (
                scene, mismatch, vertices, max_delta))

        # 4. 片宽必须等于 tileSize（梧桐山的重叠就是这个不等）
        bad_span = [t['id'] for t in tiles
                    if abs((t['bounds'][2] - t['bounds'][0]) - index['tileSize']) > TOL
                    or abs((t['bounds'][3] - t['bounds'][1]) - index['tileSize']) > TOL]
        if bad_span:
            failures.append('%s: %d 片宽度 != tileSize（%s）' % (scene, len(bad_span), bad_span[:3]))

        status = 'OK' if (overlaps == 0 and gaps == 0 and mismatch == 0 and not bad_span) else '失败'
        print('%-14s %2d 片  重叠 %d  缝隙 %d  顶点 %5d  最大高程差 %.3f m  %s' % (
            scene, len(tiles), overlaps, gaps, vertices, max_delta, status))

    print()
    if failures:
        print('失败 %d 项:' % len(failures))
        for line in failures:
            print('  ', line)
        return 1
    print('全部通过：%d 个场景，零重叠 / 零缝隙 / 高程与源网格逐点一致' % len(SCENES))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
