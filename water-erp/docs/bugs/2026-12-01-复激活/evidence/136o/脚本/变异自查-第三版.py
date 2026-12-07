#!/usr/bin/env python3
"""136o 守卫用例的变异自查，第三版（续审 Nit R1–R5 之后）。

在 mutate_3.py 的 59 个之上加续审评审者报的存活体与误红（R1–R5、N24、N26b、N9）与这次新写的取样要抓的变异体。
一个变异体可以同时改多个文件（例如「用例放宽」要配上「样式表里多一条同选择器规则」才看得出放没放过）。
用法：python3 -B /tmp/136o/mutate_4.py <工作区 water-erp 路径> <before|after>
  before = 用例改之前跑：R1/R2/R3 那几个「应红」的会实得绿（存活，印证评审者的说法），R5/N9 的误红会显出来
  after  = 用例改之后跑：全部应符合期望
镜像放 /tmp/136o/mut-mirror/<编号>/…，用工作区的 tsx 跑；不动工作区。
"""
import importlib.util
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

WT_ARG = sys.argv[1] if len(sys.argv) > 1 else '/home/asus/桌面/ERP/.worktrees/136o-redcard/water-erp'
PHASE = sys.argv[2] if len(sys.argv) > 2 else 'after'
spec = importlib.util.spec_from_file_location('mutate_3', '/tmp/136o/mutate_3.py')
base = importlib.util.module_from_spec(spec)
sys.argv = [sys.argv[0], WT_ARG]
spec.loader.exec_module(base)

WT = Path(WT_ARG).resolve()
WEB = WT / 'apps/web'
TSX = WEB / 'node_modules/.bin/tsx'
MIRROR_ROOT = Path('/tmp/136o/mut-mirror')
OUT = Path(f'/tmp/136o/mutate_4_{PHASE}_out.json')
FILES = base.FILES
sub_once = base.sub_once
sub_all = base.sub_all
CARVED_RULE = base.CARVED_RULE
SPACE = base.SPACE

OLD_MUTANTS = base.MUTANTS
MUTANTS = []


def m(mid, files, expect, why):
    """files：None（不改）| (which, fn) | [(which, fn), …]；fn 为 None 的到 NEW_FN 里按（编号, 文件）取"""
    MUTANTS.append({'id': mid, 'files': files, 'expect': expect, 'why': why})


def rewrite_uses(s, expr_of):
    """四处用法：className="类名 其余"> → className={<expr_of(类名, 其余)}>"""
    out = s
    for name, rest in [('bc-reextract-carved', 'flex items-center gap-3 rounded-[12px] px-4 py-3'),
                       ('bc-reextract-carved', 'flex items-center gap-3 rounded-[12px] px-4 py-2.5'),
                       ('bc-reextract-candidate', 'rounded-[14px] px-4 py-3.5'),
                       ('bc-reextract-candidate', 'rounded-[14px] px-4 py-3.5')]:
        old = f'className="{name} {rest}">'
        assert old in out, old
        out = out.replace(old, 'className={' + expr_of(name, rest) + '}>', 1)
    return out


# ───────── 续审（2026-12-04）R1–R5 与误放行、误红 ─────────
DUP_CARVED = '\n/* 后写的一条，选择器相同 */\n.bc-reextract-carved {\n  background: oklch(0.5 0.04 258);\n  box-shadow: none;\n}\n'
m('R1a', [('test', None), ('css', sub_once(CARVED_RULE, CARVED_RULE + DUP_CARVED))], 'FAIL',
  '「有且只有一条」放宽成「至少一条」＋样式表里多一条同选择器的后置规则（C6 的形状；应红）')
m('R1b', [('test', None), ('css', sub_once('background: oklch(0.975 0.012 258 / 0.5);', 'background: #f4f7fc;'))], 'FAIL',
  '去掉「底色须以 oklch( 开头」＋样式表里底色写成十六进制（应红）')
m('R1c', [('test', None), ('css', sub_once('inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1)', 'inset 2px 2px 6px rgba(0, 0, 0, 0.1)'))], 'FAIL',
  '去掉「阴影不得含 rgba/十六进制」＋样式表里阴影写成 rgba（应红）')
m('R1d', [('test', None), ('css', sub_once('box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);', 'box-shadow: var(--x);'))], 'FAIL',
  '去掉「阴影须含 oklch(」＋样式表里阴影写成 var(--x)（应红）')

QUOTES_TOP_OFF = "} else if (false) {\n      quote = ch;\n    } else if (ch === '{') {\n      if (depth === 0) {"
QUOTES_OWN_OFF = "} else if (false) {\n      quote = ch;\n      out += ch;\n    } else if (ch === '{') {\n      depth++;"
m('R2a', ('test', None), 'FAIL', 'topLevelRules 去掉引号跟踪（应红：取样抓住）')
m('R2b', ('test', None), 'FAIL', 'ownDeclarations 去掉引号跟踪（应红：取样抓住）')
m('R3a', ('test', None), 'FAIL', 'matchingBrace 不把反引号当引号（应红：取样抓住）')
m('R3b', ('test', None), 'FAIL', 'matchingBrace 不跳过反斜杠转义（应红：取样抓住）')
m('R3c', ('test', None), 'FAIL', '找 className 时去掉词边界（data-className 也算）（应红：取样抓住）')


def drop_all_uses(s):
    out = sub_all('className="bc-reextract-carved flex', 'className="flex')(s)
    out = sub_all('className="bc-reextract-candidate rounded', 'className="rounded')(out)
    return sub_once(SPACE, '<div className="space-y-4" data-className="bc-reextract-carved bc-reextract-candidate">')(out)


m('N24', ('tsx', drop_all_uses), 'FAIL', '四处用法都去掉，类名只出现在 data-className 上（不算用；应红）')
m('N20b', ('tsx', lambda s: rewrite_uses(s, lambda name, rest: "`${'x'} ${cond ? `} ` : ''} " + name + ' ' + rest + '`')), 'PASS',
  '四处 className 是「模板串里再嵌模板串」、内层模板串正文里有右花括号（应绿：不误红）')
m('N26b', ('tsx', lambda s: rewrite_uses(s, lambda name, rest: "cond // }\n? '" + name + ' ' + rest + "'\n: 'x'")), 'PASS',
  '四处 className 的表达式里有行尾注释、注释里带右花括号（应绿：不误红）')
m('N9', ('css', sub_once(CARVED_RULE, '}\n' + CARVED_RULE)), 'PASS', '样式表里这条规则前面多一个多余的右花括号（样式表已坏；这条规则没动，不应误红）')

# ───────── 这次新写的代码自己改坏（取样要抓得住）——按用例文件的实际文本写 ─────────
NEW_FN = {}
m('Q1', ('test', None), 'FAIL', 'topLevelRules：多余的右花括号不重置选择器起点（退回续审前的写法）')
m('Q2', ('test', None), 'FAIL', 'matchingBrace：模板串里的 ${ 不回到代码态')
m('Q3', ('test', None), 'FAIL', 'matchingBrace：${ 配对的右花括号关上后不回到模板串')
m('Q4', ('test', None), 'FAIL', 'matchingBrace：代码态里不跳过行尾注释')
m('Q5', ('test', None), 'FAIL', 'matchingBrace：右花括号弹掉的不是 ${ 也回到模板串')
m('Q6', ('test', None), 'FAIL', 'ownDeclarationsOf：选择器改成按「包含」匹配（.bc-reextract-carved-x 也算）')
m('Q7', ('test', None), 'FAIL', 'rulesFor 用的不是传入的选择器（恒找 .top）')
m('Q8', ('test', None), 'FAIL', 'matchingBrace：${ 那一层记成普通花括号（关上后不回到模板串）')
m('Q9', ('test', None), 'FAIL', 'matchingBrace：单双引号字符串里的 ${ 也当成回到代码态')


def define_fn():
    """按用例文件现在的文本定义「改用例文件」的变异函数"""
    T = (WT / FILES['test']).read_text(encoding='utf-8')

    def need(old):
        assert old in T, f'用例文件里找不到：{old[:70]!r}'

    if PHASE == 'before':
        pairs = {
            'R1a': sub_once('assert.equal(mine.length, 1, ', 'assert.ok(mine.length >= 1, '),
            'R1b': sub_once("background !== null && background.startsWith('oklch(')", 'background !== null'),
            'R1c': sub_once(" && !/rgba?\\(|#/.test(shadow)", ''),
            'R1d': sub_once("shadow.includes('oklch(') && ", ''),
            'R2a': sub_once("} else if (ch === '\"' || ch === \"'\") {\n      quote = ch;\n    } else if (ch === '{') {\n      if (depth === 0) {", QUOTES_TOP_OFF),
            'R2b': sub_once("} else if (ch === '\"' || ch === \"'\") {\n      quote = ch;\n      out += ch;\n    } else if (ch === '{') {\n      depth++;", QUOTES_OWN_OFF),
            'R3a': sub_once("if (ch === '\"' || ch === \"'\" || ch === '`') {", "if (ch === '\"' || ch === \"'\") {"),
            'R3b': sub_once("if (quote !== null) {\n      if (ch === '\\\\') i++;\n      else if (ch === quote) quote = null;\n      continue;\n    }",
                            "if (quote !== null) {\n      if (ch === quote) quote = null;\n      continue;\n    }"),
            'R3c': sub_once(r'/\bclassName\s*=\s*/g', r'/className\s*=\s*/g'),
        }
        for mid in ('R1a', 'R1b', 'R1c', 'R1d', 'R2a', 'R2b', 'R3a', 'R3b', 'R3c'):
            NEW_FN[(mid, 'test')] = pairs[mid]
        for mid in ('Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7'):
            NEW_FN[(mid, 'test')] = lambda s: s  # 改之前没有这些代码：变异体与原版相同 → SETUP_ERROR（before 阶段不计）
        return
    ns = {'sub_once': sub_once, 'WT': WT, 'FILES': FILES, 'PHASE': PHASE, 'NEW_FN': {}}
    exec(Path('/tmp/136o/mutate_4_after_fn.py').read_text(encoding='utf-8'), ns)
    NEW_FN.update(ns['NEW_FN'])


def run(mut):
    d = MIRROR_ROOT / mut['id']
    if d.exists():
        shutil.rmtree(d)
    for key, rel in FILES.items():
        target = d / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(WT / rel, target)
    files = mut['files']
    if files is None:
        files = []
    elif isinstance(files, tuple):
        files = [files]
    changed = []
    for which, fn in files:
        if fn is None:
            fn = NEW_FN[(mut['id'], which)]
        rel = FILES[which]
        target = d / rel
        before = target.read_text(encoding='utf-8')
        after = fn(before)
        assert after != before, f"{mut['id']} 变异体与原版相同（{which}）"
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
    file_level = bool(re.search(r'^✖ src/|^✖ .*\.test\.ts \(\d', out, flags=re.M)) and passed == 0 and failed == 0 and 'failing tests' not in out
    messages = re.findall(r"AssertionError \[ERR_ASSERTION\]: (.*)", out)
    result = 'PASS' if (code == 0 and failed == 0 and passed >= 2) else 'FAIL'
    if file_level:
        result = 'ERROR'
    return {'id': mut['id'], 'expect': mut['expect'], 'got': result, 'ok': result == mut['expect'], 'passed': passed, 'failed': failed,
            'file_level_error': file_level, 'messages': messages[:4], 'exit': code, 'changed': changed, 'why': mut.get('why', '')}


def main():
    define_fn()
    if MIRROR_ROOT.exists():
        shutil.rmtree(MIRROR_ROOT)
    MIRROR_ROOT.mkdir(parents=True)
    results = []
    old_ids = {x['id'] for x in OLD_MUTANTS}
    if PHASE == 'after':
        # H5「见到第一个右花括号就返回」：matchingBrace 改写后原替换串不存在了，按新文本等价改写
        # H13「classToken 不看类名后面是什么」：classToken 后面换成了 matchingBrace 的说明，锚点跟着改
        def _h13(mut):
            mut = dict(mut)
            mut['fn'] = sub_once("(?![A-Za-z0-9_-])`);\n\n/**\n * 从 openAt", "`);\n\n/**\n * 从 openAt")
            return mut
        OLD_MUTANTS[:] = [_h13(x) if x['id'] == 'H13' else x for x in OLD_MUTANTS]
        for mut in OLD_MUTANTS:
            if mut['id'] == 'H5':
                mut = dict(mut)
                mut['fn'] = sub_once("      if (openers.pop() === '$') quote = '`';\n      else if (openers.length === 0) return i;",
                                     "      openers.pop();\n      return i;")
                OLD_MUTANTS[:] = [mut if x['id'] == 'H5' else x for x in OLD_MUTANTS]
                break
    for mut in OLD_MUTANTS + MUTANTS:
        if 'file' in mut:
            mut = {'id': mut['id'], 'expect': mut['expect'], 'why': mut['why'],
                   'files': None if mut['file'] is None else (mut['file'], mut['fn'])}
        try:
            results.append(run(mut))
        except (AssertionError, KeyError) as e:
            results.append({'id': mut['id'], 'expect': mut['expect'], 'got': 'SETUP_ERROR', 'ok': False, 'error': str(e), 'why': mut.get('why', '')})
    shutil.rmtree(MIRROR_ROOT)
    OUT.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding='utf-8')
    for r in results:
        print(f"{r['id']:>5} 期望 {r['expect']:<5} 实得 {r['got']:<11} {'OK ' if r['ok'] else 'BAD'} pass={r.get('passed')} fail={r.get('failed')} | {r.get('why', '')[:60]}")
        for msg in r.get('messages', []):
            print(f"       ↳ {msg[:230]}")
        if r.get('error'):
            print(f"       ⚠ {r['error'][:230]}")
    old = [r for r in results if r['id'] in old_ids]
    new = [r for r in results if r['id'] not in old_ids]
    print(f"\n原有 {len(old)} 个里符合期望 {sum(1 for r in old if r['ok'])} 个；新增 {len(new)} 个里符合期望 {sum(1 for r in new if r['ok'])} 个；"
          f"合计 {len(results)} 个，不符 {sum(1 for r in results if not r['ok'])} 个（阶段 {PHASE}，树 {subprocess.run(['git', '-C', str(WT), 'rev-parse', '--short=9', 'HEAD'], capture_output=True, text=True).stdout.strip()}）")
    if PHASE == 'after':
        sys.exit(0 if all(r['ok'] for r in results) else 1)


if __name__ == '__main__':
    main()
