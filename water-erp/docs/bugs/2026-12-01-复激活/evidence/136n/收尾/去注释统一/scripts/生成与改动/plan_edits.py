#!/usr/bin/env python3
"""打印五个 refresh-button-wording.test.ts 头部到 isSourceDir 之前的差异（确认那段是不是逐字相同）。
只读。用法：python3 -B /tmp/136sc/plan_edits.py
"""
import pathlib, difflib
W = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp/apps')
files = {
    'public': W / 'public-portal/src/lib/refresh-button-wording.test.ts',
    'web': W / 'web/src/lib/refresh-button-wording.test.ts',
    'expert': W / 'expert-portal/src/lib/__tests__/refresh-button-wording.test.ts',
    'bid': W / 'bid-portal/src/lib/__tests__/refresh-button-wording.test.ts',
    'mobile': W / 'mobile-portal/src/lib/__tests__/refresh-button-wording.test.ts',
}
def segment(p):
    t = p.read_text(encoding='utf-8').split('\n')
    a = next(i for i, l in enumerate(t) if l.startswith('/** 去掉注释：先去整行的 // 注释'))
    b = next(i for i, l in enumerate(t) if l.startswith('/** 进不进扫描'))
    c = next(i for i, l in enumerate(t) if l.startswith("test('取源码文件"))
    return t[a:b], t[b:c]
segs = {k: segment(p) for k, p in files.items()}
for k in segs:
    same_a = segs[k][0] == segs['web'][0]
    same_b = segs[k][1] == segs['web'][1]
    print(f'{k}: strip-def+sample-tests 段与 web 相同={same_a}（{len(segs[k][0])} 行）；isSourceDir..sourceFiles 段相同={same_b}（{len(segs[k][1])} 行）')
    if not same_a:
        for l in difflib.unified_diff(segs['web'][0], segs[k][0], 'web', k, lineterm='', n=0):
            print('   ', l[:200])
# 从 const SRC 到「取源码文件」用例之前的行号
for k, p in files.items():
    t = p.read_text(encoding='utf-8').split('\n')
    a = next(i for i, l in enumerate(t) if l.startswith('/** 去掉注释：先去整行的 // 注释'))
    b = next(i for i, l in enumerate(t) if l.startswith("test('取源码文件"))
    print(f'{k}: 要删/改的范围 L{a+1}–L{b}（去注释定义 {b-a-1} 行，含 4 条样本用例）')
