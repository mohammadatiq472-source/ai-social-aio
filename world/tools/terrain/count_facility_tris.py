"""设施几何统计（**已弃用，改用浏览器实测**）。

## 为什么这个脚本算不准（保留作反面教材）

它从 `facilities.json` 独立复算三角数，第一版报梧桐山 628,745 三角，
而浏览器实测只有 **65,446** —— 高估 9.6 倍。三个原因：

1. **预算按片重置**：`buildFacilityGeometry()` 每片调一次，
   `STEP_TRIANGLE_BUDGET` 是**每片**的预算，不是每场景的。
   这个脚本按整场景累加，把 36 片的预算当成 1 份。
2. **`stepsCoverage` 已按踏面量化**：实际生成的级数是
   `min(爬升/0.15, 长度/0.3) × 0.3 / 长度` 那一段，
   脚本直接拿 `lengthM × coverage / tread` 会偏大。
3. **踢面不是每级都有**：只有 `treadY - prevY > 0.005` 才出踢面，
   缓坡上大量级没有踢面（脚本按 4 三角/级全算）。

**结论：三角数只信浏览器实测**（`verify-mountain-facilities.mjs`），
不要从数据反推——数据到几何之间有三层截断，反推必然偏。

用法（仅供对照）：python world/tools/terrain/count_facility_tris.py
"""
from __future__ import annotations

import json
from pathlib import Path

ROOT = Path('world/assets/city')
SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
          'danxiashan', 'xiqueshan', 'fenghuangshan']

# 浏览器实测值（2026-12-08，`verify-mountain-facilities.mjs`）
MEASURED = {
    'wutongshan': 65446, 'luofushan': 9158, 'baiyunshan': 23140,
    'qiniangshan': 46612, 'danxiashan': 25804, 'xiqueshan': 9738,
    'fenghuangshan': 12994,
}


def main() -> int:
    print('%-14s %6s %9s %9s %8s' % ('场景', '步道', '数据条目', '实测三角', '字节'))
    print('-' * 52)
    total_bytes = 0
    for scene in SCENES:
        index_path = ROOT / scene / 'index.json'
        if not index_path.exists():
            continue
        index = json.loads(index_path.read_text(encoding='utf-8'))
        trails = 0
        facilities_bytes = 0
        for tile in index['tiles']:
            payload_path = ROOT / scene / tile['file']
            payload = json.loads(payload_path.read_text(encoding='utf-8'))
            facilities = payload.get('facilities')
            if not facilities:
                continue
            trails += len(facilities.get('trails', []))
            # 只算设施那部分的字节（整个瓦片含地形，不是设施的锅）
            facilities_bytes += len(json.dumps(facilities, ensure_ascii=False).encode('utf-8'))
        total_bytes += facilities_bytes
        print('%-14s %6d %9d %9d %8.0f' % (
            scene, trails, trails, MEASURED.get(scene, 0), facilities_bytes / 1024))
    print()
    print('设施数据总字节: %.0f KB（7 个场景）' % (total_bytes / 1024))
    print('实测三角合计: %d（最大 wutongshan 65k，场景预算 12M，占比 %.1f%%）' % (
        sum(MEASURED.values()), max(MEASURED.values()) / 12_000_000 * 100))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
