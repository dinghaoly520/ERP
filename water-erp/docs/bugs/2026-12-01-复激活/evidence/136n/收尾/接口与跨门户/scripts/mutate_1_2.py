#!/usr/bin/env python3
"""136n 后续（接口去注释收成一份 + 六门户相同用例）的变异自查，第二版（评审后）。

每个变异体只改一件事，看哪些用例红、为什么红（读失败输出里的那句话）。
镜像：git archive HEAD 导出到 /tmp/136p3/mut-mirror，依赖只读软链到主检出；不动工作区。
用法：python3 -B /tmp/136p3/mutate_1_2.py
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

WT = Path('/home/asus/桌面/ERP/.worktrees/136-followup-3')
MIRROR = Path('/tmp/136p3/mut-mirror')
MAIN_WE = Path('/home/asus/桌面/ERP/water-erp')
import os
PHASE = os.environ.get('M_PHASE', 'after')
OUT_TXT = Path(os.environ.get('M_OUT', '/tmp/136p3/mutate_1_2_out.txt'))

RESULTS = []


def setup_mirror():
    if MIRROR.exists():
        for root, dirs, files in os.walk(MIRROR, topdown=False):
            for name in files + dirs:
                p = Path(root) / name
                if p.is_symlink():
                    p.unlink()
        shutil.rmtree(MIRROR)
    MIRROR.mkdir(parents=True)
    p1 = subprocess.Popen(['git', '-C', str(WT), 'archive', 'HEAD'], stdout=subprocess.PIPE)
    p2 = subprocess.Popen(['tar', '-x', '-C', str(MIRROR)], stdin=p1.stdout)
    p1.stdout.close()
    p2.wait()
    p1.wait()
    assert p1.returncode == 0 and p2.returncode == 0

    we = MIRROR / 'water-erp'
    os.symlink(MAIN_WE / 'node_modules', we / 'node_modules')
    for app in ['api', 'public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal', 'supplier-portal-next']:
        os.symlink(MAIN_WE / 'apps' / app / 'node_modules', we / 'apps' / app / 'node_modules')
    for pkg in ['shared', 'config', 'ukey', 'client']:
        dist = MAIN_WE / 'packages' / pkg / 'dist'
        if dist.exists():
            os.symlink(dist, we / 'packages' / pkg / 'dist')


def run_cmd(cmd, cwd, timeout=120):
    r = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout + '\n' + r.stderr


def main():
    setup_mirror()
    we = MIRROR / 'water-erp'
    api = we / 'apps/api'
    jest_bin = str(api / 'node_modules/.bin/jest')
    api_specs = [
        'src/common/strip-comments.spec.ts',
        'src/ca/supplier-page-name.spec.ts',
        'src/ca/verification-failure-copy.spec.ts',
        'src/common/filters/exception-copy.spec.ts',
    ]

    def run_api():
        return run_cmd([jest_bin, *api_specs, '--forceExit', '--reporters=default'], api)

    portal_cmds = {
        'public-portal': (we / 'apps/public-portal', ['node', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test', 'src/lib/strip-comments.test.ts']),
        'web': (we / 'apps/web', ['./node_modules/.bin/tsx', '--test', 'src/lib/strip-comments.test.ts']),
        'expert-portal': (we / 'apps/expert-portal', ['node', '--test', 'src/lib/__tests__/strip-comments.test.ts']),
        'bid-portal': (we / 'apps/bid-portal', ['node', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test', 'src/lib/__tests__/strip-comments.test.ts']),
        'mobile-portal': (we / 'apps/mobile-portal', ['node', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test', 'src/lib/__tests__/strip-comments.test.ts']),
        'supplier-portal-next': (we / 'apps/supplier-portal-next', ['./node_modules/.bin/tsx', '--test', 'src/lib/__tests__/strip-comments.test.ts']),
    }

    def run_portal(pname):
        pcwd, pcmd = portal_cmds[pname]
        return run_cmd(pcmd, pcwd)

    # 基线
    rc, out = run_api()
    assert rc == 0, f'API 镜像基线应绿：\n{out[-1500:]}'
    for pname in portal_cmds:
        rc, out = run_portal(pname)
        assert rc == 0, f'门户镜像基线应绿 {pname}：\n{out[-1500:]}'
    head = subprocess.run(['git', '-C', str(WT), 'rev-parse', '--short=9', 'HEAD'], capture_output=True, text=True).stdout.strip()
    print(f'基线：接口四套 + 六门户全绿（树 {head}）')

    def with_mutations(name, muts, checks):
        """muts：[(文件, 变异函数)]；checks：[(门户或 'api', 应不应红, [输出里应出现的片段])]"""
        saved = []
        for target, fn in muts:
            orig = target.read_text(encoding='utf-8')
            new = fn(orig)
            assert new != orig, f'变异体与原版相同：{name} → {target}'
            target.write_text(new, encoding='utf-8')
            saved.append((target, orig))
        ok_all = True
        notes = []
        try:
            for who, expect_fail, subs in checks:
                rc, out = run_api() if who == 'api' else run_portal(who)
                failed = rc != 0
                missing = [s for s in subs if s not in out]
                ok = (failed == expect_fail) and not missing
                notes.append(f'{who}:{"红" if failed else "绿"}{"" if ok else "✗"}')
                if not ok:
                    ok_all = False
                    print(f'  不符 {name} @ {who}（期望{"红" if expect_fail else "绿"}，缺片段 {missing}）：\n{out[-900:]}')
                else:
                    # 记下是哪条用例红的
                    reds = [l.strip() for l in out.splitlines() if l.strip().startswith('✖ ') and 'failing' not in l]
                    for r in reds[:2]:
                        notes.append(r[:70])
        finally:
            for target, orig in saved:
                target.write_text(orig, encoding='utf-8')
        RESULTS.append((name, ok_all, ' | '.join(notes)))

    def api_check(name, target, fn, expect_fail=True, subs=()):
        with_mutations(name, [(target, fn)], [('api', expect_fail, list(subs))])

    def all6(expect_fail=True, subs=()):
        return [(p, expect_fail, list(subs)) for p in portal_cmds]

    helper = api / 'test/helpers/strip-comments.ts'
    exc_spec = api / 'src/common/filters/exception-copy.spec.ts'
    page_spec = api / 'src/ca/supplier-page-name.spec.ts'
    target_src = api / 'src/ca/verification-failure-copy.ts'
    KEEP = ".replace(/[^\\r\\n\\u2028\\u2029]/g, '')"

    # ── 第一部分：接口 ──
    api_check('M-A1 去掉 JSDoc 跳过', helper, lambda s: s.replace('if (node.kind === ts.SyntaxKind.JSDoc) return;', '// muted'), True, ['strip-comments.spec.ts'])
    api_check('M-A3 不剥 // 注释', helper, lambda s: s.replace('tok === ts.SyntaxKind.SingleLineCommentTrivia\n            || ', ''), True, ['strip-comments.spec.ts'])
    api_check('M-A4 不剥块注释', helper, lambda s: s.replace('\n            || tok === ts.SyntaxKind.MultiLineCommentTrivia', ''), True, ['strip-comments.spec.ts'])
    api_check('M-A5 keepLines=true 也去掉换行', helper, lambda s: s.replace('if (keepLines)', 'if (false && keepLines)'), True, ['strip-comments.spec.ts'])
    api_check('M-A6 keepLines=false 也保留换行', helper, lambda s: s.replace('if (keepLines)', 'if (true || keepLines)'), True, ['strip-comments.spec.ts'])
    api_check('M-A13 保行数只留换行符（评审指出的存活变异体）', helper, lambda s: s.replace(KEEP, ".replace(/[^\\n]/g, '')"), True, ['strip-comments.spec.ts'])
    api_check('M-A14 保行数留回车不留行/段分隔符', helper, lambda s: s.replace(KEEP, ".replace(/[^\\r\\n]/g, '')"), True, ['strip-comments.spec.ts'])
    api_check('M-A7 往 src 的 spec 里放一个正则去注释', page_spec,
              lambda s: s + "\nconst rogue = /\\/\\*[\\s\\S]*?\\*\\//g;\nvoid rogue;\n", True,
              ['src/ca/supplier-page-name.spec.ts:', '接口的测试里又出现了自己写的去注释', '读源码的用例去注释一律用共用那一份'])
    api_check('M-A8 往 src 的 spec 里放一个 function stripComments', page_spec,
              lambda s: s + "\nfunction stripComments(x: string) { return x; }\nvoid stripComments;\n", True, ['自写 function stripComments'])
    api_check('M-A10 异常文案巡检不再先去注释', exc_spec, lambda s: s.replace('clean = stripComments(src);', 'clean = src;'), True, ['提取异常文案时先去注释'])
    api_check('M-A11 真把阶段枚举名写进异常文案（参数里带注释）', target_src,
              lambda s: s + "\nexport function _m() { throw new BadRequestException(/* note */ '阶段不能是 ARCHIVED'); }\n", True,
              ['ca/verification-failure-copy.ts（ARCHIVED）'])
    api_check('M-A12 阶段枚举名只在注释里（阴性对照）', target_src,
              lambda s: s + "\n// throw new BadRequestException('阶段不能是 ARCHIVED');\n", False)
    api_check('M-A16 已知边界：正则先存进变量再传给 RegExp（绊线认不出，照绿）', page_spec,
              lambda s: s + "\nconst P = '/\\\\*[\\\\s\\\\S]*?\\\\*/';\nconst rogueRe = new RegExp(P);\nvoid rogueRe;\n", False)

    # M-A9：test/ 下放一个叫 stripComments 的变量
    dummy = api / 'test/helpers/dummy.ts'
    try:
        dummy.write_text('export const stripComments = (x: string) => x;\n', encoding='utf-8')
        rc, out = run_api()
        ok = rc != 0 and 'test/helpers/dummy.ts:1 自写变量 stripComments' in out
        RESULTS.append(('M-A9 test/ 下放一个叫 stripComments 的变量', ok, f'api:{"红" if rc else "绿"}'))
    finally:
        dummy.unlink()

    # ── 第二部分：六门户 ──
    H = {p: we / f'apps/{p}/src/lib/__tests__/helpers/strip-comments.ts' for p in portal_cmds}
    T = {
        'public-portal': we / 'apps/public-portal/src/lib/strip-comments.test.ts',
        'web': we / 'apps/web/src/lib/strip-comments.test.ts',
        'expert-portal': we / 'apps/expert-portal/src/lib/__tests__/strip-comments.test.ts',
        'bid-portal': we / 'apps/bid-portal/src/lib/__tests__/strip-comments.test.ts',
        'mobile-portal': we / 'apps/mobile-portal/src/lib/__tests__/strip-comments.test.ts',
        'supplier-portal-next': we / 'apps/supplier-portal-next/src/lib/__tests__/strip-comments.test.ts',
    }
    FIVE = '[bid-portal、expert-portal、mobile-portal、public-portal、supplier-portal-next]'

    with_mutations('M-B1 工作台 helper 改一字 → 六门户都红，报「其余五份 与 [工作台]」', [(H['web'], lambda s: s.replace('[A-Za-z0-9*]', '[A-Za-z0-9]'))],
                   all6(True, [f'{FIVE} 与 [web]']))
    with_mutations('M-B2 字典序第一份（开评标管理端）自己改一字 → 报「[开评标管理端] 与 其余五份」（不再把守规矩的报成嫌疑）',
                   [(H['bid-portal'], lambda s: s.replace("replace(/[^\\n]/g, '')", "replace(/[^\\n]/g, ' ')"))],
                   all6(True, ['[bid-portal] 与 [expert-portal、mobile-portal、public-portal、supplier-portal-next、web]']))
    with_mutations('M-B3 移动驾驶舱 helper 多一条语句 → 红', [(H['mobile-portal'], lambda s: s + '\nexport const EXTRA = 1;\n')],
                   [('public-portal', True, ['[bid-portal、expert-portal、public-portal、supplier-portal-next、web] 与 [mobile-portal]']), ('supplier-portal-next', True, [])])
    with_mutations('M-B4 专家门户 helper 去掉 export → 红', [(H['expert-portal'], lambda s: s.replace('export function stripComments', 'function stripComments'))],
                   [('public-portal', True, ['找不到 export function stripComments']), ('web', True, [])])

    mob_orig = H['mobile-portal'].read_text(encoding='utf-8')
    H['mobile-portal'].unlink()
    try:
        rc, out = run_portal('public-portal')
        RESULTS.append(('M-B5 删掉移动驾驶舱的 helper → 红', rc != 0 and 'mobile-portal' in out, f'public-portal:{"红" if rc else "绿"}'))
    finally:
        H['mobile-portal'].write_text(mob_orig, encoding='utf-8')

    asst_h = we / 'apps/assistant/src/lib/__tests__/helpers/strip-comments.ts'
    asst_h.parent.mkdir(parents=True, exist_ok=True)
    asst_h.write_text(mob_orig, encoding='utf-8')
    try:
        rc, out = run_portal('supplier-portal-next')
        RESULTS.append(('M-B6 多出没登记的第七份（助手） → 红', rc != 0 and 'assistant' in out, f'supplier-portal-next:{"红" if rc else "绿"}'))
    finally:
        asst_h.unlink()

    with_mutations('M-B7 helperCodeBody 恒回空串（只改信息门户那份用例）→ 信息门户两条红，其余五份靠跨门户那条用例红',
                   [(T['public-portal'], lambda s: s.replace('return sourceText.slice(first.getStart(sf, false), last.end);', "return '';"))],
                   [('public-portal', True, ['ℹ fail 2']), ('web', True, ['ℹ fail 1', '跨门户那一段不一致'])])
    with_mutations('M-B8 只改工作台 helper 的文档注释（阴性对照）→ 六门户照绿',
                   [(H['web'], lambda s: s.replace('本门户的用例里只此一份', '本门户（工作台）的用例里只此一份'))], all6(False))
    with_mutations('M-B9 只在工作台那份用例的跨门户段里改一句话 → 六门户都红',
                   [(T['web'], lambda s: s.replace('这一段六个门户逐字相同，改一处须同步其余五份', '这一段六份相同'))],
                   all6(True, ['跨门户那一段不一致', f'{FIVE} 与 [web]']))
    with_mutations('M-B10 只在工作台那份的位置表里漏掉移动驾驶舱 → 工作台报「位置表与门户清单不一致」，六门户都红',
                   [(T['web'], lambda s: s.replace("  'mobile-portal': 'lib/__tests__/strip-comments.test.ts',\n", ''))],
                   [('web', True, ['用例文件位置表里的门户应与上面那份门户清单一致'])] + [(p, True, ['跨门户那一段不一致']) for p in portal_cmds if p != 'web'])
    with_mutations('M-B11 分组按门户名而不是按内容（只改工作台）→ 样本用例红',
                   [(T['web'], lambda s: s.replace(
                       "    const content = contentOf(portal);\n    groups.set(content, [...(groups.get(content) ?? []), portal]);",
                       "    groups.set(portal, [portal]);"))],
                   [('web', True, ["[a] 与 [b] 与 [c]"]), ('public-portal', True, ['跨门户那一段不一致'])])
    with_mutations('M-B12 分组函数恒回「全部相同」（六份一起改坏）→ 六门户的样本用例各自红',
                   [(T[p], lambda s: s.replace("return names.length <= 1 ? null : names.join(' 与 ');", 'return null;')) for p in portal_cmds],
                   all6(True, ['按内容分组']))
    with_mutations('M-B13 只改工作台那份起点之前的文件头注释（阴性对照）→ 六门户照绿',
                   [(T['web'], lambda s: s.replace('往下直到跨门户那一段的起点之前，五份逐字相同。', '往下直到跨门户那一段的起点之前，这五份逐字相同。'))], all6(False))
    with_mutations('M-B14 只改供应商门户那份起点之前的样本（阴性对照）→ 六门户照绿',
                   [(T['supplier-portal-next'], lambda s: s.replace('用户同意「顺手统一」：以后只有 helpers 下那一份。', '用户同意「顺手统一」：以后只有 helpers 下那一份（样本改动）。'))], all6(False))
    # 续审后：起点那一行只许出现一次、在行首。每份用例查的是六个门户的文件，所以一份文件出了事六份都红，报的那句话点名是哪一个文件
    with_mutations('M-B16 工作台那份文件里在起点之前多出一句同样的起点标记 → 六门户都红，点名 web/src/lib/strip-comments.test.ts 实际 2 次',
                   [(T['web'], lambda s: s.replace("import { stripComments } from './__tests__/helpers/strip-comments';",
                                                   "import { stripComments } from './__tests__/helpers/strip-comments';\n// —— 跨门户段起点 ——"))],
                   all6(True, ['web/src/lib/strip-comments.test.ts 里跨门户那一段的起点那一行应恰好出现一次（行首）', '实际 2 次']))
    MARKER = '// —— 跨门户段起点 ——'

    def drop_marker_line(s):
        lines = s.split('\n')
        idx = [i for i, l in enumerate(lines) if l.startswith(MARKER)]
        assert len(idx) == 1, idx
        del lines[idx[0]]
        return '\n'.join(lines)


    # 续审 Minor 1：六个门户的标记行同时被删——以前 indexOf 落到常量定义那一行、六份切片仍相同、照绿（唯一的误绿口）
    with_mutations('MC1 六个门户的起点标记行同时被删 → 六门户都红（报「应恰好出现一次…实际 0 次」）',
                   [(T[p], drop_marker_line) for p in portal_cmds], all6(True, ['应恰好出现一次（行首）', '实际 0 次']))
    with_mutations('MC2 只删开评标管理端那一份的起点标记行 → 六门户都红，点名 bid-portal 那一份实际 0 次',
                   [(T['bid-portal'], drop_marker_line)],
                   all6(True, ['bid-portal/src/lib/__tests__/strip-comments.test.ts 里跨门户那一段的起点那一行应恰好出现一次（行首）', '实际 0 次']))
    if PHASE != 'before':
        with_mutations('MC3 工作台那份的跨门户段里改一个空格 → 六门户都红；工作台那份的输出带逐行差异与「下面是…的差异」',
                       [(T['web'], lambda s: s.replace("  // 门户 → 这一段的正文。键取自位置表，位置一定有值", "  // 门户 → 这一段的正文。 键取自位置表，位置一定有值"))],
                       [('web', True, ['下面是「', '这两份的差异'])] + [(p, True, ['跨门户那一段不一致']) for p in portal_cmds if p != 'web'])

    lines = [f'变异自查（第二版，评审后）树 {head}']
    passed = 0
    for name, ok, detail in RESULTS:
        passed += 1 if ok else 0
        lines.append(f'[{"通过" if ok else "不符"}] {name} — {detail}')
    lines.append(f'合计 {passed}/{len(RESULTS)}')
    text = '\n'.join(lines)
    print(text)
    OUT_TXT.write_text(text + '\n', encoding='utf-8')

    for root, dirs, files in os.walk(MIRROR, topdown=False):
        for name in files + dirs:
            p = Path(root) / name
            if p.is_symlink():
                p.unlink()
    shutil.rmtree(MIRROR)
    sys.exit(0 if passed == len(RESULTS) else 1)


if __name__ == '__main__':
    main()
