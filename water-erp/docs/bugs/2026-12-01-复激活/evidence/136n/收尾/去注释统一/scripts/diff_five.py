#!/usr/bin/env python3
"""五个门户的 refresh-button-wording.test.ts 两两比对（去掉「去注释」那段以后），列出不同的行。只读。"""
import pathlib, difflib
W = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp/apps')
files = {
    'public': W / 'public-portal/src/lib/refresh-button-wording.test.ts',
    'web': W / 'web/src/lib/refresh-button-wording.test.ts',
    'expert': W / 'expert-portal/src/lib/__tests__/refresh-button-wording.test.ts',
    'bid': W / 'bid-portal/src/lib/__tests__/refresh-button-wording.test.ts',
    'mobile': W / 'mobile-portal/src/lib/__tests__/refresh-button-wording.test.ts',
}
def body(p):
    t = p.read_text(encoding='utf-8').split('\n')
    a = next(i for i, l in enumerate(t) if l.startswith('/** 去掉注释：先去整行的 // 注释'))
    b = next(i for i, l in enumerate(t) if l.startswith('/** 进不进扫描'))
    return t[:a] + ['<去注释那一段>'] + t[b:]
bodies = {k: body(p) for k, p in files.items()}
base = bodies['web']
for k in bodies:
    d = [l for l in difflib.unified_diff(base, bodies[k], 'web', k, lineterm='', n=0) if l[:1] in '+-' and not l.startswith(('+++', '---'))]
    print(f'--- {k} 对 web：{len(d)} 行不同')
    for l in d:
        print('   ', l[:150])
