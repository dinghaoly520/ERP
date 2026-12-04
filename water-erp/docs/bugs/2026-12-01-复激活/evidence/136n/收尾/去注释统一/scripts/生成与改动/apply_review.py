#!/usr/bin/env python3
"""评审意见 1、2 的处置——只改注释（隔离工作区里的 9 个用例文件）：
   ① 专家门户那两份：引入那一行带 .ts 扩展、上面不压 @ts-expect-error——写明为什么与别的门户不同（tsconfig 开了 allowImportingTsExtensions）；
      工作台那两份：引入不带扩展名、不压编译指令——同样写明（用例走 tsx；tsconfig 没开那个选项）。
   ② 五份 strip-comments.test.ts 的文件头一句说准：各门户不同的是「文件头（含引入那一行）」和标出的「门户差异」一段。
   每一处替换都要求锚点恰好出现一次。用法：python3 -B apply_review.py <water-erp 目录> [--write]
"""
import io
import sys

W = sys.argv[1]
WRITE = '--write' in sys.argv[2:]
T = 'src/lib/__tests__'
PORTALS = {
    'public-portal': 'lib',
    'web': 'lib',
    'expert-portal': 'lib/__tests__',
    'bid-portal': 'lib/__tests__',
    'mobile-portal': 'lib/__tests__',
}

OLD_HEAD = ' * 这个文件只有文件头与下面标出的「门户差异」一段各门户不同，往下与另外四个门户的副本逐字相同。\n'
NEW_HEAD = ' * 各门户不同的只有两处：文件头（连引入那一行），和下面标出的「门户差异」一段；往下与另外四个门户的副本逐字相同。\n'
EXPERT_NOTE = (
    ' * 引入那一行带着 .ts 扩展、上面没有压 @ts-expect-error：本门户的 tsconfig 开了 allowImportingTsExtensions，类型检查认带扩展的引入；\n'
    ' * 照别的门户压一行，类型检查反而报「用不上的编译指令」。\n'
)
WEB_NOTE = (
    ' * 引入那一行不带扩展名、也不压编译指令：本门户的用例走 tsx，不要求扩展名；本门户的 tsconfig 没开 allowImportingTsExtensions，\n'
    ' * 写成带 .ts 的就得压一行。\n'
)
WORDING_OLD = {
    'expert-portal': ' * 读源码之前先去注释，用的是整个门户的用例共用的那一份（./helpers/strip-comments.ts，它自己和「别的用例不再自己写一份」由 strip-comments.test.ts 守着）。\n',
    'web': ' * 读源码之前先去注释，用的是整个门户的用例共用的那一份（./__tests__/helpers/strip-comments.ts，它自己和「别的用例不再自己写一份」由 strip-comments.test.ts 守着）。\n',
}

plan = []
for p, d in PORTALS.items():
    path = f'{W}/apps/{p}/src/{d}/strip-comments.test.ts'
    text = io.open(path, encoding='utf-8').read()
    assert text.count(OLD_HEAD) == 1, f'{p}：文件头那一句不是恰好一处'
    new = NEW_HEAD + (EXPERT_NOTE if p == 'expert-portal' else WEB_NOTE if p == 'web' else '')
    plan.append((path, text, [(OLD_HEAD, new)]))
for p in ('expert-portal', 'web'):
    d = PORTALS[p]
    path = f'{W}/apps/{p}/src/{d}/refresh-button-wording.test.ts'
    text = io.open(path, encoding='utf-8').read()
    old = WORDING_OLD[p]
    assert text.count(old) == 1, f'{p}：叫法用例里那一句不是恰好一处'
    plan.append((path, text, [(old, old + (EXPERT_NOTE if p == 'expert-portal' else WEB_NOTE))]))

for path, text, reps in plan:
    out = text
    for old, new in reps:
        assert out.count(old) == 1, (path, old[:40])
        out = out.replace(old, new)
    assert out != text
    print(f'{"写入" if WRITE else "将改"}  {path[len(W) + 1:]}  （{len(text)} → {len(out)} 字符）')
    for old, new in reps:
        print('    - ' + old.strip()[:110])
        for line in new.split('\n')[:-1]:
            print('    + ' + line.strip()[:110])
    if WRITE:
        io.open(path, 'w', encoding='utf-8').write(out)
print(('已写入 ' if WRITE else '干跑，未写入 ') + str(len(plan)) + ' 个文件')
