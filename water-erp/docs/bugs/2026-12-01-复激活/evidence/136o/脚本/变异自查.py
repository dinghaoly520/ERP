#!/usr/bin/env python3
"""136o 守卫用例的变异自查：每个变异体只改一件事，看用例红不红、为什么红。

用法：python3 -B /tmp/136o/mutate_3.py [工作区 water-erp 路径]
镜像放 /tmp/136o/mut-mirror/<编号>/apps/web/src/…，用工作区的 tsx 跑；不动工作区。
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

WT = Path(sys.argv[1] if len(sys.argv) > 1 else '/home/asus/桌面/ERP/.worktrees/136o-redcard/water-erp').resolve()
WEB = WT / 'apps/web'
TSX = WEB / 'node_modules/.bin/tsx'
MIRROR_ROOT = Path('/tmp/136o/mut-mirror')
OUT = Path('/tmp/136o/mutate_3_out.json')

FILES = {
    'css': 'apps/web/src/app/globals.css',
    'tsx': 'apps/web/src/components/projects/bid-confirm/re-extract-modal.tsx',
    'helper': 'apps/web/src/lib/__tests__/helpers/strip-comments.ts',
    'test': 'apps/web/src/lib/re-extract-shadow-classes.test.ts',
}

CARVED_RULE = """.bc-reextract-carved {
  background: oklch(0.975 0.012 258 / 0.5);
  box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);
}
"""
CANDIDATE_RULE = """.bc-reextract-candidate {
  background: oklch(1 0 0 / 0.55);
  box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);
}
"""
CARVED_USE = 'className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3"'
CARVED_USE_HIST = '<div key={r.userId} className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-2.5">'
CANDIDATE_USE = '<div className="bc-reextract-candidate rounded-[14px] px-4 py-3.5">'

# (编号, 改哪个文件, 期望, 说明, 替换函数)
MUTANTS = []


def m(mid, which, expect, why, fn):
    MUTANTS.append({'id': mid, 'file': which, 'expect': expect, 'why': why, 'fn': fn})


def sub_once(old, new):
    def f(s):
        assert s.count(old) >= 1, f'找不到：{old[:50]!r}'
        return s.replace(old, new)
    return f


def sub_all(old, new):
    def f(s):
        assert s.count(old) >= 1, f'找不到：{old[:50]!r}'
        return s.replace(old, new)
    return f


# —— 基线与阴性对照（应绿）——
m('M00', None, 'PASS', '基线：不改任何文件', lambda s: s)
m('M12', 'css', 'PASS', '阴性对照：只改阴影数值（6px→7px）——数值不锁',
  sub_once('box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1)', 'box-shadow: inset 2px 2px 7px oklch(0.5 0.04 258 / 0.1)'))
m('M13', 'tsx', 'PASS', '阴性对照：多一个元素也用这个类', sub_once('<div className="space-y-4">', '<div className="space-y-4"><span className="bc-reextract-carved" />'))
m('M17', 'css', 'PASS', '阴性对照：规则改成不留空格的紧凑写法（.类{…}）', sub_once('.bc-reextract-candidate {', '.bc-reextract-candidate{'))

# —— 样式表这一头（应红）——
m('M01', 'css', 'FAIL', '删掉 .bc-reextract-carved 整条规则', sub_once(CARVED_RULE, ''))
m('M02', 'css', 'FAIL', '删掉 .bc-reextract-candidate 的 box-shadow 一行',
  sub_once('  box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);\n', ''))
m('M03', 'css', 'FAIL', '把 .bc-reextract-candidate 整条规则注释掉', sub_once(CANDIDATE_RULE, '/* ' + CANDIDATE_RULE + ' */\n'))
m('M04', 'css', 'FAIL', '把 .bc-reextract-carved 挪进 @media（不再是顶层规则）',
  sub_once(CARVED_RULE, '@media (max-width: 640px) {\n  ' + CARVED_RULE.replace('\n', '\n  ').rstrip('\n') + '\n}\n'))
m('M05', 'css', 'FAIL', '阴影颜色改成 rgba', sub_once('inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1)', 'inset 2px 2px 6px rgba(0, 0, 0, 0.1)'))
m('M06', 'css', 'FAIL', '删掉 .bc-reextract-carved 的 background 一行',
  sub_once('  background: oklch(0.975 0.012 258 / 0.5);\n  box-shadow: inset 2px', '  box-shadow: inset 2px'))
m('M18', 'css', 'FAIL', '样式表里改名、弹窗没改（carved→carved2）', sub_once('.bc-reextract-carved {', '.bc-reextract-carved2 {'))
m('M19', 'css', 'FAIL', '规则挪进 @layer components（不再是顶层规则）',
  sub_once(CANDIDATE_RULE, '@layer components {\n  ' + CANDIDATE_RULE.replace('\n', '\n  ').rstrip('\n') + '\n}\n'))
m('M20', 'css', 'FAIL', 'box-shadow 的值里没有颜色函数（只剩 var(--x)）',
  sub_once('box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);', 'box-shadow: var(--shadow-x);'))

# —— 弹窗这一头（应红）——
m('M07', 'tsx', 'FAIL', '弹窗里改名（candidate→candidate2），样式表没改', sub_all('bc-reextract-candidate ', 'bc-reextract-candidate2 '))
SEAT_OPEN = '<div ' + CARVED_USE            # 席位原专家那一行的开头标签
HIST_OPEN = CARVED_USE_HIST                # 历轮候选那一行的开头标签


def comment_both_carved(s):
    assert SEAT_OPEN in s and HIST_OPEN in s
    return s.replace(SEAT_OPEN, '//' + SEAT_OPEN).replace(HIST_OPEN, '//' + HIST_OPEN)


def comment_one_carved(s):
    assert HIST_OPEN in s
    return s.replace(HIST_OPEN, '//' + HIST_OPEN)


m('M08', 'tsx', 'FAIL', '两处 carved 的用法整行注释掉', comment_both_carved)
m('M23', 'tsx', 'PASS', '阴性对照：两处 carved 只注释掉一处（另一处还在用）', comment_one_carved)
m('M09', 'tsx', 'FAIL', '两处 carved 的用法包进 JSX 块注释',
  lambda s: s.replace(SEAT_OPEN, '{/* ' + SEAT_OPEN).replace(HIST_OPEN, '{/* ' + HIST_OPEN))
def trailing_comment_only(s):
    # 两处用法都删掉，行尾各留一句提到这个类名的注释（去注释去不掉行尾的）
    assert 'className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3"' in s
    assert 'className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-2.5"' in s
    return (s.replace('className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3"',
                      'className="flex items-center gap-3 rounded-[12px] px-4 py-3" // 以前带 bc-reextract-carved')
             .replace('className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-2.5"',
                      'className="flex items-center gap-3 rounded-[12px] px-4 py-2.5" // 以前带 bc-reextract-carved'))


m('M24', 'tsx', 'FAIL', '两处用法都删掉，只在行尾注释里各提一句类名（行尾注释去不掉）', trailing_comment_only)
m('M25', 'tsx', 'FAIL', '两处用法都删掉，类名只存进一个变量、没接到 className 上',
  lambda s: s.replace('className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3"',
                      'className="flex items-center gap-3 rounded-[12px] px-4 py-3"')
        .replace('className="bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-2.5"',
                 'className="flex items-center gap-3 rounded-[12px] px-4 py-2.5"')
        .replace("const stopPoll = useCallback", "const OLD_CLASS = 'bc-reextract-carved';\n  const stopPoll = useCallback"))
m('M10', 'tsx', 'FAIL', '留着类名，另加一处内联 boxShadow', sub_once('<div className="space-y-4">', '<div className="space-y-4" style={{ boxShadow: \'inset 0 0 0 1px black\' }}>'))
m('M11', 'tsx', 'FAIL', '内联阴影写在变量里', sub_once("const stopPoll = useCallback", "const sh = { boxShadow: 'inset 0 0 0 1px black' };\n  const stopPoll = useCallback"))
m('M14', 'tsx', 'FAIL', '只把 candidate 的两处用法整行注释掉（carved 仍在用）',
  lambda s: s.replace(CANDIDATE_USE, '//' + CANDIDATE_USE))
m('M16', 'tsx', 'FAIL', "带引号的 'box-shadow' 键", sub_once('<div className="space-y-4">', '<div className="space-y-4" style={{ \'box-shadow\': \'inset 0 0 0 1px black\' }}>'))
m('M22', 'tsx', 'FAIL', '两处 carved 的 className 里去掉这个类', sub_all('className="bc-reextract-carved flex', 'className="flex'))
m('M26', 'tsx', 'PASS', '阴性对照：className 写成单引号字符串', sub_once(CARVED_USE, "className='bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3'"))
m('M27', 'tsx', 'PASS', '阴性对照：className 写成花括号里的模板串', sub_once(CARVED_USE, "className={`bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3`}"))
m('M28', 'tsx', 'FAIL', '类名在 className 里拼接出来（只认字面类名——已知边界）',
  lambda s: s.replace('className="bc-reextract-carved flex', "className={'bc-reextract-' + 'carved flex'")
        .replace('className="bc-reextract-candidate rounded', "className={'bc-reextract-' + 'candidate rounded'"))



# —— 第二版：评审（2026-12-04）带出的变异体 ——
UNINDENT_MEDIA = '@media (max-width: 1px) {\n' + CARVED_RULE + '}\n'
UNINDENT_LAYER = '@layer components {\n' + CARVED_RULE + '}\n'


def indent_block(rule, head):
    return head + '\n' + rule.rstrip('\n').replace('\n', '\n  ') + '\n}\n'


def merged_rule(s):
    # 两个类并成一条选择器列表（声明合在一起）
    assert CARVED_RULE in s and CANDIDATE_RULE in s
    merged = ('.bc-reextract-carved,\n.bc-reextract-candidate {\n'
              '  background: oklch(0.975 0.012 258 / 0.5);\n'
              '  box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);\n}\n')
    return s.replace(CANDIDATE_RULE, '').replace(CARVED_RULE, merged)


def compact_rule(s):
    return s.replace(CARVED_RULE, '.bc-reextract-carved{background: oklch(0.975 0.012 258 / 0.5);box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);}\n')


def nested_before(s):
    return s.replace(CARVED_RULE, '.bc-reextract-carved {\n  &:hover {\n    box-shadow: inset 0 0 0 1px oklch(1 0 0);\n  }\n  background: oklch(0.975 0.012 258 / 0.5);\n  box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);\n}\n')


def nested_only(s):
    return s.replace(CANDIDATE_RULE, '.bc-reextract-candidate {\n  &:hover {\n    background: oklch(1 0 0 / 0.55);\n    box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7);\n  }\n}\n')


def template_classnames(s):
    out = s
    for old, new in [
        ('className="bc-reextract-carved flex', "className={`flex items-center gap-3 ${'x'} bc-reextract-carved flex"),
        ('className="bc-reextract-candidate rounded', "className={`${'x'} bc-reextract-candidate rounded"),
    ]:
        assert old in out, old
        out = out.replace(old, new)
    return out


def cn_classname(s):
    return s.replace('<div ' + CARVED_USE, "<div className={cn('bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3', cond && 'x')}>")


def multiline_classname(s):
    return s.replace('<div ' + CARVED_USE, '<div\n  className\n  =\n  "bc-reextract-carved flex items-center gap-3 rounded-[12px] px-4 py-3">')


def data_attr_instead(s):
    out = s.replace('className="bc-reextract-carved flex', 'data-surface="bc-reextract-carved" className="flex')
    out = out.replace('className="bc-reextract-candidate rounded', 'data-surface="bc-reextract-candidate" className="rounded')
    return out


SPACE = '<div className="space-y-4">'
m('C1', 'css', 'FAIL', '规则包进不缩进的 @media (max-width:1px) 块（样式表里就有这种不缩进的写法）——实际不会生效', sub_once(CARVED_RULE, UNINDENT_MEDIA))
m('C2', 'css', 'FAIL', '规则包进不缩进的 @layer components 块', sub_once(CARVED_RULE, UNINDENT_LAYER))
m('C3', 'css', 'PASS', '两个类并成一条选择器列表', merged_rule)
m('C4', 'css', 'PASS', '规则写成紧凑的一行', compact_rule)
m('C5', 'css', 'PASS', '底色写 background-color', sub_once('background: oklch(1 0 0 / 0.55);', 'background-color: oklch(1 0 0 / 0.55);'))
m('C7', 'css', 'FAIL', '规则前面多出一个没闭合的 .buggy {（花括号深度错乱）', sub_once(CARVED_RULE, '.buggy {\n' + CARVED_RULE))
m('C9', 'css', 'PASS', '声明前面有一个嵌套的 &:hover 块，自己的声明还在', nested_before)
m('C9b', 'css', 'FAIL', '底色与阴影只写在嵌套的 &:hover 块里，自己没有', nested_only)
m('C10', 'css', 'FAIL', 'box-shadow 的值是 var(--x)（设计如此：要 oklch 字面值）', sub_once('box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);', 'box-shadow: var(--x);'))
m('C13', 'css', 'FAIL', '选择器加了 :first-child', sub_once('.bc-reextract-carved {', '.bc-reextract-carved:first-child {'))
m('C13b', 'css', 'FAIL', '选择器是 .bc-reextract-carved-x（前缀相同的另一个类）', sub_once('.bc-reextract-carved {', '.bc-reextract-carved-x {'))
m('T1', 'tsx', 'FAIL', '内联阴影用双引号的键 "box-shadow"', sub_once(SPACE, '<div className="space-y-4" style={{ "box-shadow": \'inset 0 0 0 1px black\' }}>'))
m('T2', 'tsx', 'FAIL', '内联阴影用计算键 ["boxShadow"]', sub_once(SPACE, '<div className="space-y-4" style={{ ["boxShadow"]: \'inset 0 0 0 1px black\' }}>'))
m('T3', 'tsx', 'FAIL', '内联阴影写成简写 style={{ boxShadow }}', sub_once(SPACE, '<div className="space-y-4" style={{ boxShadow }}>'))
m('T4', 'tsx', 'PASS', '四处 className 写成带 ${…} 的模板串', template_classnames)
m('T5', 'tsx', 'PASS', '另加一处只有底色的内联样式（设计如此：这里只守内联阴影）', sub_once(SPACE, '<div className="space-y-4" style={{ background: \'black\' }}>'))
m('T6', 'tsx', 'FAIL', '行尾注释里写着 boxShadow:（保守：行尾注释去不掉）', sub_once(SPACE, '<div className="space-y-4"> {/* x */} // boxShadow: 旧写法'))
m('T7', 'tsx', 'PASS', 'className 经 cn() 拼出来', cn_classname)
m('T16', 'tsx', 'FAIL', '类名挪到 data-surface 属性上', data_attr_instead)
m('T17', 'tsx', 'PASS', 'className、等号、值分三行写', multiline_classname)
m('T18', 'tsx', 'FAIL', 'boxShadow 与冒号之间换行', sub_once(SPACE, '<div className="space-y-4" style={{ boxShadow\n : \'inset 0 0 0 1px black\' }}>'))



# —— 用例自己的那几个函数改坏：取样用例要抓得住 ——
m('H1', 'test', 'FAIL', 'topLevelRules 不认 at 规则（@media 里的也算顶层）', sub_once("atRule = source.slice(preludeStart, i).trim().startsWith('@');", 'atRule = false;'))
m('H3', 'test', 'FAIL', 'ownDeclarations 去不掉嵌套块前面的选择器', sub_once("      depth++;\n      out = out.slice(0, out.lastIndexOf(';') + 1);", '      depth++;'))
m('H4', 'test', 'FAIL', 'ownDeclarations 截错方向（留后面的、丢前面的声明）', sub_once("out.slice(0, out.lastIndexOf(';') + 1)", "out.slice(out.lastIndexOf(';') + 1)"))
m('H5', 'test', 'FAIL', 'matchingBrace 见到第一个右花括号就返回', sub_once("      depth--;\n      if (depth === 0) return i;", "      depth--;\n      return i;"))
m('H6', 'test', 'FAIL', '内联阴影不认赋值写法', sub_once(r"\bboxShadow\s*[:=]", r"\bboxShadow\s*:"))
m('H7', 'test', 'FAIL', '内联阴影不认带引号的键', sub_once(r"""|["']box(?:-shadow|Shadow)["']\s*\]?\s*:""", ''))
m('H8', 'test', 'FAIL', '内联阴影不认简写 { boxShadow }', sub_once(r"|\{\s*boxShadow\s*\}", ''))
m('H9', 'test', 'FAIL', 'declarationValue 不看属性名前面是什么', sub_once("(?:^|[;\\\\s])${property}", "${property}"))
m('H11', 'test', 'FAIL', '选择器列表不按逗号拆', sub_once(".split(',').map((s) => s.trim())", ".split('\\n').map((s) => s.trim())"))
m('H12', 'test', 'FAIL', 'className 的花括号表达式取到第一个右花括号为止', sub_once('const end = matchingBrace(source, at);', "const end = source.indexOf('}', at);"))
m('H13', 'test', 'FAIL', 'classToken 不看类名后面是什么', sub_once("(?![A-Za-z0-9_-])`);\n\n/** 从 openAt", "`);\n\n/** 从 openAt"))

def run(mut):
    d = MIRROR_ROOT / mut['id']
    if d.exists():
        shutil.rmtree(d)
    for key, rel in FILES.items():
        target = d / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(WT / rel, target)
    changed = []
    if mut['file'] is not None:
        rel = FILES[mut['file']]
        target = d / rel
        before = target.read_text(encoding='utf-8')
        after = mut['fn'](before)
        assert after != before, f"{mut['id']} 变异体与原版相同"
        target.write_text(after, encoding='utf-8')
        changed.append(rel)
    test_file = d / FILES['test']
    try:
        r = subprocess.run([str(TSX), '--test', str(test_file)], cwd=str(d), capture_output=True, text=True, timeout=120)
        out = r.stdout + r.stderr
        code = r.returncode
    except subprocess.TimeoutExpired:
        out, code = 'TIMEOUT', 124
    passed = len(set(re.findall(r'^✔ (.+?) \(\d', out, flags=re.M)))
    failed_names = set(re.findall(r'^✖ (.+?) \(\d', out, flags=re.M)) - set(re.findall(r'^✔ (.+?) \(\d', out, flags=re.M))
    failed_names = {n for n in failed_names if not n.endswith('.test.ts')}
    failed = len(failed_names)
    # 文件级失败（编译错等）
    file_level = bool(re.search(r'^✖ src/|^✖ .*\.test\.ts \(\d', out, flags=re.M)) and passed == 0 and failed == 0 and 'failing tests' not in out
    messages = re.findall(r"AssertionError \[ERR_ASSERTION\]: (.*)", out)
    result = 'PASS' if (code == 0 and failed == 0 and passed >= 2) else 'FAIL'
    if file_level:
        result = 'ERROR'
    return {'id': mut['id'], 'expect': mut['expect'], 'got': result, 'ok': result == mut['expect'], 'passed': passed, 'failed': failed,
            'file_level_error': file_level, 'messages': messages[:4], 'exit': code, 'changed': changed}


def main():
    if MIRROR_ROOT.exists():
        shutil.rmtree(MIRROR_ROOT)
    MIRROR_ROOT.mkdir(parents=True)
    results = []
    for mut in MUTANTS:
        try:
            results.append(run(mut))
        except AssertionError as e:
            results.append({'id': mut['id'], 'expect': mut['expect'], 'got': 'SETUP_ERROR', 'ok': False, 'error': str(e)})
    shutil.rmtree(MIRROR_ROOT)
    OUT.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding='utf-8')
    bad = [r for r in results if not r['ok']]
    for r in results:
        print(f"{r['id']:>4} 期望 {r['expect']:<4} 实得 {r['got']:<4} {'OK ' if r['ok'] else 'BAD'} pass={r.get('passed')} fail={r.get('failed')}"
              f" | {r.get('error', '')[:120]}")
        for msg in r.get('messages', []):
            print(f"        ↳ {msg[:200]}")
    print(f"\n合计 {len(results)} 个，符合期望 {len(results) - len(bad)} 个，不符 {len(bad)} 个")


if __name__ == '__main__':
    main()
