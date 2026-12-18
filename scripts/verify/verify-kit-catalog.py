"""组件预览图与总览验收（T-033，M0）。

判据：
 1. 注册表里每个组件的每个变体都有 `catalog/<id>__vN.png`；
 2. 每张预览不是纯色（灰度标准差 > 5，说明画进了东西）；
 3. 注册表 v2 的 `preview` 字段指向的文件存在（`catalog/<id>.png`）；
 4. 总览 `catalog/catalog.png` 存在、宽度 ≥ 800、不是纯色。

用法：python scripts/verify/verify-kit-catalog.py
输出最后一行 {"passed": N, "total": N}。
"""

import json
from pathlib import Path

from PIL import Image, ImageStat

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / 'world' / 'assets' / 'city' / 'kit'
CATALOG = KIT / 'catalog'
registry = json.loads((KIT / 'registry.json').read_text(encoding='utf-8'))
modules = registry.get('modules', {})

results = []


def check(name, ok, detail=None):
    results.append(bool(ok))
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def deviation(path: Path) -> float:
    image = Image.open(path).convert('L')
    return ImageStat.Stat(image).stddev[0]


missing, flat = [], []
total = 0
for module_id, module in sorted(modules.items()):
    for variant in (module.get('file') or {}):
        total += 1
        shot = CATALOG / f'{module_id}__{variant}.png'
        if not shot.exists():
            missing.append(str(shot.relative_to(ROOT)))
            continue
        value = deviation(shot)
        if value <= 5:
            flat.append(f'{shot.name} σ={value:.1f}')

check(f'每个变体都有预览（共 {total} 个）', not missing, missing[:5] if missing else 'ok')
check('预览不是纯色', not flat, flat[:5] if flat else f'{total} 张全部 σ>5')

alias_missing = []
for module_id, module in sorted(modules.items()):
    preview = module.get('preview')
    if preview and not (KIT / preview).exists():
        alias_missing.append(preview)
check('注册表 preview 字段的文件存在', not alias_missing, alias_missing[:5] if alias_missing else 'ok')

overview = CATALOG / 'catalog.png'
if overview.exists():
    image = Image.open(overview)
    check('总览图存在且尺寸合理', image.width >= 800, f'{image.width}×{image.height}')
    check('总览图不是纯色', deviation(overview) > 5, f'σ={deviation(overview):.1f}')
else:
    check('总览图存在且尺寸合理', False, 'catalog.png 缺失')
    check('总览图不是纯色', False, 'catalog.png 缺失')

passed = sum(results)
print(json.dumps({'passed': passed, 'total': len(results)}))
raise SystemExit(0 if passed == len(results) else 1)