#!/usr/bin/env python3
"""「去注释每个门户收成一份」：把共用文件、它的用例落进隔离工作区，并把 8 个用例文件里内嵌的那一份换成引入。
分三步走（按 TDD 的次序各跑一次）：
  apply.py tests              只落 strip-comments.test.ts（此时共用文件还不存在——用例应当红）
  apply.py helpers            再落 helpers/strip-comments.ts（行为用例转绿；绊线那条红、点出还带着内嵌那份的用例文件）
  apply.py carriers [--apply] 把 8 个用例文件里内嵌的那一份换成引入（不带 --apply 只干跑）
每个锚点必须恰好出现一次，否则整体不动。用法：python3 -B /tmp/136sc/apply.py <模式> [--apply]
"""
import pathlib
import sys

W = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp')
TPL = pathlib.Path('/tmp/136sc/tpl')

TSE = "// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）"

WORDING_HISTORY = '叫法用例 refresh-button-wording.test.ts 里一份，连着四条样本用例'
PORTALS = {
    'public-portal': dict(
        helper='apps/public-portal/src/lib/__tests__/helpers/strip-comments.ts',
        test='apps/public-portal/src/lib/strip-comments.test.ts',
        import_lines=[TSE, "import { stripComments } from './__tests__/helpers/strip-comments.ts';"],
        src_up='..',
        known=['lib/refresh-button-wording.test.ts', 'lib/home-announce-block.test.ts', 'lib/api-forward.test.ts'],
        history=f'两个用例文件各带一份内嵌的去注释，两种写法（{WORDING_HISTORY}；首页公告区的 home-announce-block.test.ts 里一份）；',
    ),
    'web': dict(
        helper='apps/web/src/lib/__tests__/helpers/strip-comments.ts',
        test='apps/web/src/lib/strip-comments.test.ts',
        import_lines=["import { stripComments } from './__tests__/helpers/strip-comments';"],
        src_up='..',
        known=[
            'proxy.test.ts',
            'lib/refresh-button-wording.test.ts',
            'lib/compliance-rules-retry.test.ts',
            'components/app-shell.test.ts',
            'app/(main)/tender-write/page.test.ts',
        ],
        history=f'两个用例文件各带一份内嵌的去注释，两种写法（{WORDING_HISTORY}；合规规则页的 compliance-rules-retry.test.ts 里一份）；',
    ),
    'expert-portal': dict(
        helper='apps/expert-portal/src/lib/__tests__/helpers/strip-comments.ts',
        test='apps/expert-portal/src/lib/__tests__/strip-comments.test.ts',
        import_lines=["import { stripComments } from './helpers/strip-comments.ts';"],
        src_up='../..',
        known=['lib/__tests__/refresh-button-wording.test.ts', 'lib/__tests__/api-forward.test.ts'],
        history=f'一个用例文件带着内嵌的去注释（{WORDING_HISTORY}）；',
    ),
    'bid-portal': dict(
        helper='apps/bid-portal/src/lib/__tests__/helpers/strip-comments.ts',
        test='apps/bid-portal/src/lib/__tests__/strip-comments.test.ts',
        import_lines=[TSE, "import { stripComments } from './helpers/strip-comments.ts';"],
        src_up='../..',
        known=['lib/__tests__/refresh-button-wording.test.ts', 'lib/__tests__/api-forward.test.ts'],
        history=f'一个用例文件带着内嵌的去注释（{WORDING_HISTORY}）；',
    ),
    'mobile-portal': dict(
        helper='apps/mobile-portal/src/lib/__tests__/helpers/strip-comments.ts',
        test='apps/mobile-portal/src/lib/__tests__/strip-comments.test.ts',
        import_lines=[TSE, "import { stripComments } from './helpers/strip-comments.ts';"],
        src_up='../..',
        known=['lib/__tests__/refresh-button-wording.test.ts', 'lib/__tests__/dashboard-retry.test.ts'],
        history=f'两个用例文件各带一份内嵌的去注释，两种写法（{WORDING_HISTORY}；首页横幅的 dashboard-retry.test.ts 里一份）；',
    ),
}


def fail(msg):
    sys.exit(f'✋ {msg}')


def render_test(cfg):
    tpl = (TPL / 'strip-comments.test.ts').read_text(encoding='utf-8')
    for slot in ('{IMPORT}', '{SRC_UP}', '{KNOWN}', '{HISTORY}'):
        if tpl.count(slot) != 1:
            fail(f'模板里 {slot} 出现了 {tpl.count(slot)} 次（应为 1）')
    return (tpl
            .replace('{IMPORT}', '\n'.join(cfg['import_lines']))
            .replace('{SRC_UP}', cfg['src_up'])
            .replace('{KNOWN}', '\n'.join(f"  '{k}'," for k in cfg['known']))
            .replace('{HISTORY}', cfg['history']))


def write_new(rel, text):
    path = W / rel
    if path.exists():
        fail(f'已经存在，不覆盖：{rel}')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    print(f'  新建 {rel}（{len(text.splitlines())} 行）')


def mode_tests():
    tpl = (TPL / 'strip-comments.test.ts').read_text(encoding='utf-8')
    for name, cfg in PORTALS.items():
        write_new(cfg['test'], render_test(cfg))


def mode_helpers():
    tpl = (TPL / 'strip-comments.ts').read_text(encoding='utf-8')
    for name, cfg in PORTALS.items():
        write_new(cfg['helper'], tpl)


def replace_once(text, old, new, label):
    n = text.count(old)
    if n != 1:
        fail(f'「{label}」的锚点出现了 {n} 次（应为 1 次），整体不动')
    return text.replace(old, new)


def edit_wording(rel, import_lines, helper_rel):
    path = W / rel
    text = path.read_text(encoding='utf-8')
    lines = text.split('\n')
    start_marker = '/** 去掉注释：先去整行的 // 注释，再去块注释（JSX 注释连花括号一起去）。行数不变——报出来的行号对得上源码。'
    end_marker = '/** 进不进扫描：__tests__、node_modules 两个目录不进去 */'
    starts = [i for i, l in enumerate(lines) if l.startswith(start_marker)]
    ends = [i for i, l in enumerate(lines) if l.startswith(end_marker)]
    if len(starts) != 1 or len(ends) != 1 or not ends[0] > starts[0]:
        fail(f'{rel}：内嵌那一段的起止锚点起 {len(starts)} 处、止 {len(ends)} 处，整体不动')
    a, b = starts[0], ends[0]
    removed = lines[a:b]
    # 被删掉的必须正是「一段说明注释 + 四行定义 + 四条样本用例」：以 const stripComments 开头的定义恰好一行、四条 test( 开头
    if sum(1 for l in removed if l.startswith('const stripComments = (src: string) => src')) != 1:
        fail(f'{rel}：要删的那一段里没有内嵌的去注释定义，整体不动')
    if sum(1 for l in removed if l.startswith("test('去注释：")) != 4:
        fail(f'{rel}：要删的那一段里的样本用例不是四条，整体不动')
    lines = lines[:a] + lines[b:]
    text = '\n'.join(lines)

    old_header = ' * 去注释、取源码文件、取按钮属性与文字、一个按钮算不算「文字是刷新」、找「重试」的三路、登记的核对，各有用例拿样例试过（拿本门户真实源码跑的是最后两条）。\n'
    new_header = (
        ' * 取源码文件、取按钮属性与文字、一个按钮算不算「文字是刷新」、找「重试」的三路、登记的核对，各有用例拿样例试过（拿本门户真实源码跑的是最后两条）。\n'
        f' * 读源码之前先去注释，用的是整个门户的用例共用的那一份（{helper_rel}，它自己和「别的用例不再自己写一份」由 strip-comments.test.ts 守着）。\n'
    )
    text = replace_once(text, old_header, new_header, f'{rel} 头注释')
    anchor = "import { fileURLToPath } from 'node:url';\n"
    text = replace_once(text, anchor, anchor + '\n'.join(import_lines) + '\n', f'{rel} 引入的位置')
    return text, b - a


def edit_newer(rel, import_lines):
    """三个新写的读源码用例（home-announce-block / compliance-rules-retry / dashboard-retry）：内嵌的是 function stripComments(raw: string): string。"""
    path = W / rel
    text = path.read_text(encoding='utf-8')
    lines = text.split('\n')
    starts = [i for i, l in enumerate(lines) if l == ' * 读源码前先去注释：整行的 //、JSX 注释、块注释都去掉（保留换行、行数不变——下面按行号比先后），']
    if len(starts) != 1:
        fail(f'{rel}：内嵌那一段的说明起点出现了 {len(starts)} 次，整体不动')
    s = starts[0] - 1  # 上一行是 /**
    if lines[s] != '/**':
        fail(f'{rel}：说明起点上一行不是 /**，整体不动')
    ends = [i for i, l in enumerate(lines) if l.startswith('function stripComments(raw: string): string {')]
    if len(ends) != 1 or ends[0] <= s:
        fail(f'{rel}：内嵌函数的起点出现了 {len(ends)} 次，整体不动')
    e = ends[0]
    close = next((i for i in range(e, len(lines)) if lines[i] == '}'), None)
    if close is None or lines[close + 1].strip() != '':
        fail(f'{rel}：内嵌函数的结尾或其后的空行不对，整体不动')
    removed = lines[s:close + 1]
    lines = lines[:s] + lines[close + 1:]
    text = '\n'.join(lines)
    anchor = 'import { readFileSync } from "node:fs";\n'
    # 这三个文件里的字面都用双引号，引入那一行跟着用双引号（编译指令那行没有引号，不动）
    styled = [l.replace("'", '"') if l.startswith('import ') else l for l in import_lines]
    text = replace_once(text, anchor, anchor + '\n'.join(styled) + '\n', f'{rel} 引入的位置')
    return text, len(removed)


def mode_carriers(apply, only_newer=False):
    plan = []
    if not only_newer:
        for name, cfg in PORTALS.items():
            wording = f'apps/{name}/src/lib/{"__tests__/" if name in ("expert-portal", "bid-portal", "mobile-portal") else ""}refresh-button-wording.test.ts'
            helper_rel = './__tests__/helpers/strip-comments.ts' if name in ('public-portal', 'web') else './helpers/strip-comments.ts'
            plan.append((wording, edit_wording(wording, cfg['import_lines'], helper_rel)))
    plan.append(('apps/public-portal/src/lib/home-announce-block.test.ts',
                 edit_newer('apps/public-portal/src/lib/home-announce-block.test.ts', PORTALS['public-portal']['import_lines'])))
    plan.append(('apps/web/src/lib/compliance-rules-retry.test.ts',
                 edit_newer('apps/web/src/lib/compliance-rules-retry.test.ts', PORTALS['web']['import_lines'])))
    plan.append(('apps/mobile-portal/src/lib/__tests__/dashboard-retry.test.ts',
                 edit_newer('apps/mobile-portal/src/lib/__tests__/dashboard-retry.test.ts', PORTALS['mobile-portal']['import_lines'])))
    for rel, (text, removed) in plan:
        print(f'  {rel}：删掉内嵌的那一段 {removed} 行，换成引入')
    if not apply:
        print('（干跑，没有写文件；加 --apply 才写）')
        return
    for rel, (text, removed) in plan:
        (W / rel).write_text(text, encoding='utf-8')
    print(f'已写入 {len(plan)} 个用例文件')


def main():
    args = sys.argv[1:]
    mode = args[0] if args else ''
    if mode == 'tests':
        mode_tests()
    elif mode == 'helpers':
        mode_helpers()
    elif mode == 'carriers':
        mode_carriers('--apply' in args[1:])
    elif mode == 'carriers-newer':
        mode_carriers('--apply' in args[1:], only_newer=True)
    else:
        fail('用法：apply.py tests | helpers | carriers [--apply] | carriers-newer [--apply]')


main()
