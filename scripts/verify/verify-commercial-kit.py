# -*- coding: utf-8 -*-
"""T-089 商业街拼楼器验收 —— 历史入口名（按「商业街」命名的旧文件）。

真正的验收脚本是 `scripts/verify/verify-street-kit.py`（模块 `street-kit-builder.ts` 同名）；
本文件只做转发，保留旧命令可用，避免两个脚本各写一套断言后漂移。
"""
import runpy
import sys
from pathlib import Path

if __name__ == '__main__':
    target = Path(__file__).with_name('verify-street-kit.py')
    sys.argv[0] = str(target)
    runpy.run_path(str(target), run_name='__main__')