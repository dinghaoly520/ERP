#!/usr/bin/env python3
"""136r：修复的补充回归——验收脚本（同目录「立票-复现.py」）没盖到的几件事。

用法（在哪个目录跑都行）：
    python3 修复-回归.py [红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。

做法与验收脚本相同：在系统临时目录里放红牌闸脚本的副本和几份样例文件，按情形跑，跑完删掉；
另有一组对着仓库里五门户的真实源码跑（临时目录里的 apps 指向仓库的 apps，只读）。不改仓库里的任何文件。

验收脚本已经盖到：单层的扁平影列出来、多行声明报起始行、不该列的照旧不列、单文件带文件名、厂商前缀八种写法、
方括号里的键后跟等号与 setProperty、--ci 拦住。它没盖到、这里补的是：

  A  对着仓库里的真实源码（只读）
     A1  --ci 仍是 0 处、通过
     A2  H4：脚本里的正则与 136p 修好时的那条旧正则，对着五门户全部组件文件（不含用例文件）逐文件逐行相同——今天不多拦不少拦
     A3  B2：全量报告 B2 段列出的行，与独立按新口径（首层也算）从样式表里数出来的行逐行相同
     A4  B2：多出来的行恰好是两套口径的差集，旧口径列出的行都还在，而且逐行读回源码，声明首层确实是 0 Npx Npx（纵向偏移不是零）
     A5  B2：全量报告的 B2 段没到 80 行的上限（到了就是被截断了，提示段会静默少列）
  B  样例上逐个写法过一遍
     B1  H4：三十六行样例——该报的十九行都报、不该报的十七行都没报（其中五行钉左边界：键与 setProperty 前面
         不能紧挨着字母、数字、下划线——名字以 oBoxShadow、BoxShadow 结尾的、名字里带着 setProperty 的不算）
     B2  扁平影：二十六行样例——恰好列第 1、2、3、8、13、14、19、26 行（单层四种——rgba 色、oklch 色、冒号后没有空格、
         零偏移写成 0px——第二层扁平、多行声明、首层扁平而第二层不扁平、光晕层加一层扁平）；带单位的焦点环与光晕层不列；
         本文件里那套同口径的判定（listed_new）对着这份样例数出来的，与闸脚本列的相同；A4 读回源码用的首层判定（FIRST_FLAT）
         数出来首层是扁平影的恰好是第 1、2、5、8、13、14、19、24、25 行
     B3  B4：只有一个文件的目录，那一行带文件名
     B4  --ci 配 --files：只有这次新认的写法的组件文件 → FAIL、退出码 1
     B5  --ci 配 --files：只有不该报的写法的组件文件 → PASS、退出码 0（不多拦）
     B6  B4：两个文件的目录，两行各带自己的文件名（与 136r 之前的输出同形）
     B7  B4：直接给一个文件，那一行带文件名
  C  脚本自身
     C1  bash -n 语法检查通过

全部符合时退出码 0，否则 1。
（2026-12-09 修之前对着仓库里的脚本跑的结果，见同目录的「修复-2026-12-09.log」。）
"""
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
WE = os.path.normpath(os.path.join(HERE, '..', '..', '..', '..', '..'))  # water-erp/
DEFAULT_SCRIPT = os.path.join(WE, 'scripts', 'check-cgzxui-redcards.sh')
APPS = ('web', 'bid-portal', 'supplier-portal-next', 'expert-portal', 'public-portal')
TIMEOUT_S = 120
B2_TITLE = '== B2 疑似扁平无方向阴影 =='
B4_TITLE = '== B4 shadow-sm/md（提示级）=='
H4_LINE = re.compile(r'^\[H4 内联 boxShadow\] (.+?\.tsx):(\d+):', re.MULTILINE)
H4_COUNT = re.compile(r'== H4 内联 boxShadow: (\d+) 处 ==')

# 扁平影的两套口径（与闸脚本的 flat() 是同一套规则、两种写法）。新口径比旧口径多认三样：首层也算（锚点多一个冒号）、
# 零可以带单位（0px）、焦点环零带不带单位都整条不列。另有一处只在零带单位时才有差别：纵向偏移必须不是零——
# 零带了单位看着像长度，0px 0px 16px（光晕）、0px 0px 0px 3px（焦点环）不是扁平影。零不带单位时两套口径逐条相同
# （旧口径第二个分量必须是带 px 的长度，裸写的 0 本来就进不来）。
OLD_FLAT = re.compile(r'(^|,)\s*0\s+[0-9.]+px\s+[0-9.]+px')    # 136r 之前：0 Npx Npx 前面是行首或逗号；零只能写成 0
NEW_FLAT = re.compile(r'(^|[,:])\s*0(?:px)?\s+[0-9.]*[1-9][0-9.]*px\s+[0-9.]+px')  # 136r 起：行首、冒号或逗号；零可以写成 0 或 0px；纵向偏移不是零
FIRST_FLAT = re.compile(r'^0(?:px)?\s+[0-9.]*[1-9][0-9.]*px\s+[0-9.]+px')     # 一层阴影的首层（纵向偏移不是零）
UNIT_RING = re.compile(r'(^|[,:])\s*0(?:px)?\s+0(?:px)?\s+0(?:px)?\s')      # 一层的前三个分量都是零（焦点环），零带不带单位


def skipped_old(val):
    """136r 之前整条不列的两种情形：带 inset、字面上有 0 0 0。"""
    return 'inset' in val or '0 0 0' in val


def skipped_new(val):
    """136r 起整条不列的三种情形：上面两种，加「带焦点环层」（零带不带单位）。"""
    return skipped_old(val) or bool(UNIT_RING.search(val))


def listed_old(val):
    """按 136r 之前的口径，这条声明列不列。"""
    return not skipped_old(val) and bool(OLD_FLAT.search(val))


def listed_new(val):
    """按 136r 起的口径，这条声明列不列。A3、A4 拿它数真实源码。"""
    return not skipped_new(val) and bool(NEW_FLAT.search(val))
# H4 在 136p 修好时的那条正则（脚本里由 H4_QUOTE、H4_PAT 两行拼出来的那条），原样抄在这里
OLD_H4_PAT = r"""(boxShadow[[:space:]]*[:=]|(\[[[:space:]]*)?["'`]box-?[sS]hadow["'`][[:space:]]*(\][[:space:]]*)?:)"""

# H4 样例三十六行：（代码，136r 之前报不报，应当报不报，说明）
FORMS = [
    ('<div style={{ boxShadow: "inset 1px" }} />', True, True, '裸写（136p 起认）'),
    ('<div style={{ WebkitBoxShadow: "inset 1px" }} />', False, True, '厂商前缀 Webkit'),
    ('<div style={{ MozBoxShadow: "inset 1px" }} />', False, True, '厂商前缀 Moz'),
    ('<div style={{ msBoxShadow: "inset 1px" }} />', False, True, '厂商前缀 ms'),
    ('<div style={{ OBoxShadow: "inset 1px" }} />', False, True, '厂商前缀 O'),
    ('<div style={{ webkitBoxShadow: "inset 1px" }} />', False, True, '厂商前缀小写 webkit'),
    ('<div style={{ mozBoxShadow: "inset 1px" }} />', False, True, '厂商前缀小写 moz'),
    ('<div style={{ "WebkitBoxShadow": "inset 1px" }} />', False, True, '带引号的键带厂商前缀'),
    ('<div style={{ [\'WebkitBoxShadow\']: "inset 1px" }} />', False, True, '方括号里的键带厂商前缀、后跟冒号'),
    ('<div style={{ "box-shadow": "inset 1px" }} />', True, True, '带引号的连字符键（136p 起认）'),
    ('<div style={{ [\'boxShadow\']: "inset 1px" }} />', True, True, '方括号里的键驼峰、后跟冒号（136p 起认）'),
    ('function a(el: HTMLElement) { el.style.boxShadow = "inset 2px"; }', True, True, '属性赋值（136p 起认）'),
    ('function b(el: HTMLElement) { el.style["box-shadow"] = "inset 2px"; }', False, True, '方括号里的键、后跟等号'),
    ('function c(el: HTMLElement) { el.style[ "boxShadow" ] = "inset 2px"; }', False, True, '方括号里的键带空格、后跟等号'),
    ('function d(el: HTMLElement) { el.style.setProperty("box-shadow", "inset 2px"); }', False, True, 'setProperty'),
    ('function e(el: HTMLElement) { el.style.setProperty( \'box-shadow\' , "inset 2px"); }', False, True, 'setProperty、括号里带空格、单引号'),
    ('function f(el: HTMLElement) { el.style.setProperty(`box-shadow`, "inset 2px"); }', False, True, 'setProperty、反引号'),
    ('function g(el: HTMLElement) { el.style.setProperty("--box-shadow", "0 0 0 2px red"); }', False, False, '自定义属性'),
    ('function h(el: HTMLElement) { el.style.setProperty("-webkit-box-shadow", "inset 2px"); }', False, False, 'setProperty 的连字符厂商前缀（有意不认）'),
    ('function i(el: HTMLElement) { el.style.removeProperty("box-shadow"); }', False, False, 'removeProperty'),
    ('function j(el: HTMLElement) { return el.style.getPropertyValue("box-shadow"); }', False, False, 'getPropertyValue'),
    ('const custom = { "--box-shadow": "var(--x)" };', False, False, '自定义属性（136p 起不认）'),
    ('const custom2 = { "--WebkitBoxShadow": "var(--x)" };', False, False, '自定义属性、名字里带厂商前缀的字样'),
    ('type Props = { boxShadow?: string };', False, False, '类型里的可选属性（136p 起不认）'),
    ('type Props2 = { WebkitBoxShadow?: string };', False, False, '类型里的可选属性带厂商前缀'),
    ('const keys = [\'boxShadow\', \'opacity\'];', False, False, '数组元素（136p 起不认）'),
    ('const keys2 = [\'box-shadow\', \'opacity\'];', False, False, '数组元素、连字符'),
    ('const keys3 = ["box-shadow"];', False, False, '数组元素、双引号连字符、后面是方括号与分号'),
    ('const read = (el: HTMLElement) => el.style.boxShadow;', False, False, '属性读取（136p 起不认）'),
    ('const css = "box-shadow: 0 0 0 2px red";', False, False, '字符串里的样式表文本'),
    ('const css2 = `.x { box-shadow: inset 1px; }`;', False, False, '模板串里的样式表文本'),
    # 下面五行钉左边界：驼峰键与 setProperty 前面不能紧挨着字母、数字、下划线（名字里带着这个尾巴的不算）
    ('const infoBoxShadow = "inset 2px";', False, False, '名字以 oBoxShadow 结尾——不是带厂商前缀的键'),
    ('const heroBoxShadow: string = "inset 2px";', False, False, '名字以 BoxShadow 结尾、带类型标注'),
    ('function k(el: HTMLElement) { el.style.resetProperty("box-shadow", "inset 2px"); }', False, False, '名字里带着 setProperty 的另一个方法'),
    ('<div style={{boxShadow:"inset 1px"}} />', True, True, '裸写、前面紧挨着花括号、没有空格'),
    ('function l(el: HTMLElement) { (el as HTMLElement).style.boxShadow = "inset 2px"; }', True, True, '属性赋值、前面是右括号加点'),
]
PREFIX_LEN = 3  # 样例文件开头三行是 export function P() { / return ( / <div>，写法从第 4 行起
LINE = {i + PREFIX_LEN + 1: f for i, f in enumerate(FORMS)}
SHOULD = {n for n, f in LINE.items() if f[2]}
NEVER = {n for n, f in LINE.items() if not f[2]}
OLD_DID = {n for n, f in LINE.items() if f[1]}
NEW_FORMS = {n for n, f in LINE.items() if f[2] and not f[1]}

# 扁平影样例（二十六行）。行号与该不该列：
#    1 单层扁平、rgba 色 → 列          2 单层扁平、oklch 色 → 列          3 第二层扁平 → 列
#    4 带 inset → 不列                 5 带焦点环 → 不列                   6 方向性双影 → 不列
#    7–10 多行声明，声明从第 8 行起（首层扁平）→ 列第 8 行
#    11 none → 不列                    12 两层都是 inset → 不列            13 首层扁平、第二层不扁平 → 列
#    14 冒号后没有空格的单层扁平 → 列   15 transition 里提到 box-shadow → 不列
#    16 焦点环 → 不列                  17 只有模糊、没有横向偏移 → 不列     18 方向性 → 不列
#    19 单层扁平、零偏移写成 0px → 列（第一轮评审提出后补的）   20 带 inset、第二层扁平且零偏移写成 0px → 不列
#    21 焦点环、零全带单位 → 不列       22 焦点环、零的写法混着 → 不列       23 光晕层、零全带单位 → 不列
#    24 首层扁平、第二层是带单位的焦点环 → 不列   25 单层扁平、颜色串里有 0 0 0 → 不列（看字面的那条老规则）
#    26 光晕层加一层扁平 → 列（光晕层不挡别的层）。21–26 是第二轮评审提出后补的：零带了单位看着像长度
FLAT_CSS = [
    '.a { box-shadow: 0 4px 20px rgba(0, 0, 0, 0.12); }',
    '.b { box-shadow: 0 4px 20px oklch(0.55 0.03 258 / 0.1); }',
    '.c { box-shadow: 0 -1px 0 oklch(1 0 0 / 0.8), 0 4px 12px oklch(0.5 0.1 258 / 0.1); }',
    '.d { box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 0 4px 12px oklch(0.5 0.1 258 / 0.1); }',
    '.e { box-shadow: 0 1px 3px oklch(0.55 0.03 258 / 0.06), 0 0 0 1px oklch(0.5 0.16 251 / 0.06); }',
    '.f { box-shadow: 2px 2px 6px oklch(0.55 0.03 258 / 0.12), -1px -1px 3px oklch(1 0 0 / 0.7); }',
    '.g {',
    '\tbox-shadow:',
    '\t\t0 6px 22px oklch(0.55 0.16 258 / 0.42);',
    '}',
    '.h { box-shadow: none; }',
    '.i { box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), inset 0 -1px 0 oklch(0.2 0 0 / 0.1); }',
    '.j { box-shadow: 0 4px 20px oklch(0.5 0.1 258 / 0.1), 2px 2px 6px oklch(0.55 0.03 258 / 0.12); }',
    '.k { box-shadow:0 1px 2px oklch(0.45 0.05 258 / 0.16); }',
    '.l { transition: box-shadow 0.3s ease; }',
    '.m { box-shadow: 0 0 0 3px oklch(0.5 0.16 258 / 0.2); }',
    '.n { box-shadow: 0 0 16px oklch(0.5 0.16 258 / 0.2); }',
    '.o { box-shadow: 2px 2px 6px oklch(0.55 0.03 258 / 0.12); }',
    '.p { box-shadow: 0px 8px 24px oklch(0.5 0.1 258 / 0.1); }',
    '.q { box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 0px 8px 24px oklch(0.5 0.1 258 / 0.1); }',
    '.r { box-shadow: 0px 0px 0px 3px oklch(0.5 0.16 251 / 0.3); }',
    '.s { box-shadow: 0 0px 0px 3px oklch(0.5 0.16 251 / 0.3); }',
    '.t { box-shadow: 0px 0px 16px oklch(0.5 0.16 258 / 0.2); }',
    '.u { box-shadow: 0px 1px 3px oklch(0.55 0.03 258 / 0.06), 0px 0px 0px 1px oklch(0.5 0.16 251 / 0.06); }',
    '.v { box-shadow: 0 4px 20px oklch(0 0 0 / 0.2); }',
    '.w { box-shadow: 0 0 16px oklch(0.5 0.16 258 / 0.2), 0 8px 24px oklch(0.5 0.1 258 / 0.1); }',
]
FLAT_WANT = [1, 2, 3, 8, 13, 14, 19, 26]
FIRST_FLAT_WANT = [1, 2, 5, 8, 13, 14, 19, 24, 25]  # 样例里声明的首层是扁平影的行——A4 读回源码用的 FIRST_FLAT 对着它核（带不带单位、纵向是不是零都压到）
B2_CAP = 80  # 闸脚本里 B2 那一段 head 的上限


def run(cwd, args):
    """在 cwd 下跑一遍 scripts/check.sh，回（是否卡住, 退出码, 输出）。卡住时把这一组进程整个杀掉。"""
    p = subprocess.Popen(['bash', 'scripts/check.sh', *args], cwd=cwd, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    hung = False
    try:
        out, _ = p.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        hung = True
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
    return hung, p.returncode, out


def section(out, title):
    """取某一段标题之后、空行之前的各行（去掉首尾空白）；没有这个标题返回 None。"""
    lines = out.splitlines()
    if title not in lines:
        return None
    taken = []
    for line in lines[lines.index(title) + 1:]:
        if not line.strip():
            break
        taken.append(line.strip())
    return taken


def walk(ext):
    """仓库里五门户 src 下的文件：（绝对路径, 相对 water-erp 的路径）。范围与闸脚本的 find 相同：
    组件文件（tsx）不含用例文件（*.test.tsx 与 __tests__ 目录下的），样式表（css）不排除任何文件。"""
    out = []
    for a in APPS:
        for d, dirs, files in os.walk(os.path.join(WE, 'apps', a, 'src')):
            dirs[:] = [x for x in dirs if x not in ('node_modules', '.next', 'dist')]
            for f in files:
                if not f.endswith('.' + ext):
                    continue
                if ext == 'tsx' and (f.endswith('.test.tsx') or '__tests__' in d):
                    continue
                out.append((os.path.join(d, f), os.path.relpath(os.path.join(d, f), WE)))
    return sorted(out)


def decls(text):
    """按闸脚本取声明的口径：单行的取到分号；多行的从含 box-shadow 的那一行起到分号止，报起始行。回（行号, 声明文本）。"""
    indecl, buf, start = False, '', None
    for i, line in enumerate(text.split('\n'), 1):
        if indecl:
            buf += ' ' + line
            if ';' in line:
                yield start, buf[:buf.index(';')]
                indecl, buf = False, ''
            continue
        p = line.find('box-shadow')
        if p >= 0:
            rest = line[p:]
            if ';' in rest:
                yield i, rest[:rest.index(';')]
            else:
                buf, indecl, start = rest, True, i


def script_pattern(src):
    """让 bash 算出脚本里 H4_PAT 的值（它引用的 H4_QUOTE 等变量一并算）。脚本里没有 H4_PAT 这一行时返回 None。"""
    defs = [l for l in src.splitlines() if re.match(r'^H4_[A-Z]+=', l)]
    if not any(l.startswith('H4_PAT=') for l in defs):
        return None
    p = subprocess.run(['bash', '-c', 'eval "$1"; printf "%s\\n" "$H4_PAT"', '_', '\n'.join(defs)],
                       capture_output=True, text=True, timeout=10)
    return p.stdout.rstrip('\n') if p.returncode == 0 else None


def h4_reported(out):
    """--files 的输出里 H4 报了哪些（文件, 行号）。"""
    return {(m.group(1), int(m.group(2))) for m in H4_LINE.finditer(out)}


def first_line(cmd):
    """一条命令输出的第一行。版本信息有的实现只写到标准错误（BSD awk 的 -W version 就是），所以两路都看；都没有就写明读不到。"""
    p = subprocess.run(cmd, capture_output=True, text=True)
    for text in (p.stdout, p.stderr):
        for line in text.splitlines():
            if line.strip():
                return line.strip()
    return '（版本读不到）'


def main():
    script = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SCRIPT)
    if not os.path.isfile(script):
        print('找不到红牌闸脚本：%s' % script, file=sys.stderr)
        return 2
    print('红牌闸脚本：%s' % script)
    print('bash %s；%s；%s' % tuple(
        first_line(c) for c in (['bash', '--version'], ['awk', '-W', 'version'], ['grep', '--version'])))
    src = open(script, encoding='utf-8').read()

    tmp = tempfile.mkdtemp(prefix='136r-regress-')
    apps = os.path.realpath(os.path.join(WE, 'apps'))
    results = []
    try:
        assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136r-regress-')  # 放在 try 里：不成立时这个目录也会被删掉
        os.makedirs(os.path.join(tmp, 'scripts'))
        shutil.copyfile(script, os.path.join(tmp, 'scripts', 'check.sh'))
        os.symlink(apps, os.path.join(tmp, 'apps'))
        assert os.readlink(os.path.join(tmp, 'apps')) == apps

        smp = os.path.join(tmp, 'samples')
        for d in ('h4all', 'h4new', 'h4neg', 'b2', 'b4one', 'b4two'):
            os.makedirs(os.path.join(smp, d))

        def write(rel, lines):
            with open(os.path.join(smp, rel), 'w', encoding='utf-8') as fh:
                fh.write('\n'.join(lines) + '\n')

        write('h4all/forms.tsx', ['export function P() {', '  return (', '    <div>'] + [f[0] for f in FORMS])
        write('h4new/forms.tsx', ['export function P() {', '  return (', '    <div>'] + [f[0] for f in FORMS if f[2] and not f[1]])
        write('h4neg/forms.tsx', ['export function P() {', '  return (', '    <div>'] + [f[0] for f in FORMS if not f[2]])
        write('b2/s.css', FLAT_CSS)
        write('b4one/a.tsx', ['export const A = <div className="shadow-sm" />;'])
        write('b4two/a.tsx', ['export const A = <div className="shadow-md" />;'])
        write('b4two/b.tsx', ['export const B = <div className="shadow-sm" />;'])

        def rel_smp(*parts):
            return os.path.join(os.path.relpath(smp, tmp), *parts)

        def record(ok, name, detail):
            results.append(ok)
            print('%s  %s：%s' % ('符合  ' if ok else '不符合', name, detail))

        def ran(hung, rc):
            return '卡住，%d 秒没退出' % TIMEOUT_S if hung else '退出码 %s' % rc

        hung_ci, rc_ci, out_ci = run(tmp, ['--ci'])
        hung_full, rc_full, out_full = run(tmp, [])

        print()
        print('==== 逐项 ====')
        record((not hung_ci) and rc_ci == 0 and '红牌 --ci：0 处硬性违规 → PASS' in out_ci, 'A1 --ci 通过、0 处',
               ran(hung_ci, rc_ci) + ('；' + out_ci.strip().splitlines()[-1] if not hung_ci and out_ci.strip() else ''))

        tsx = walk('tsx')
        pat = script_pattern(src)
        if pat is None:
            record(False, 'A2 H4 的正则与旧正则对着五门户组件文件逐文件逐行相同', '脚本里没有 H4_PAT 这一行，算不出正则')
        else:
            def grep_lines(pattern):
                got = {}
                for path, rel in tsx:
                    p = subprocess.run(['grep', '-HnE', pattern, path], capture_output=True, text=True)
                    for line in p.stdout.splitlines():
                        parts = line.split(':', 2)
                        got.setdefault(parts[0], set()).add(int(parts[1]))
                return got
            old_hits, new_hits = grep_lines(OLD_H4_PAT), grep_lines(pat)
            per = {a: sum(len(v) for k, v in new_hits.items() if '/apps/%s/' % a in k) for a in APPS}
            record(old_hits == new_hits, 'A2 H4 的正则与旧正则对着五门户组件文件逐文件逐行相同',
                   '组件文件 %d 份；旧正则 %d 行、脚本里的正则 %d 行，%s（%s）' % (
                       len(tsx), sum(len(v) for v in old_hits.values()), sum(len(v) for v in new_hits.values()),
                       '逐文件逐行相同' if old_hits == new_hits else '★不同', '、'.join('%s %d' % kv for kv in per.items())))
            print('      脚本里的正则：%s' % pat)

        gate_b2 = section(out_full, B2_TITLE)
        css_files = walk('css')
        ind_old, ind_new, total, decl_total = set(), set(), 0, 0
        for path, rel in css_files:
            for ln, val in decls(open(path, encoding='utf-8', errors='replace').read()):
                total += 1
                if re.match(r'box-shadow\s*:', val):
                    decl_total += 1  # box-shadow 后面不是冒号的是过渡属性里的提及（transition: … box-shadow .2s），不算声明
                if listed_old(val):
                    ind_old.add('%s:%d' % (rel, ln))
                if listed_new(val):
                    ind_new.add('%s:%d' % (rel, ln))
        record((not hung_full) and rc_full == 0 and gate_b2 is not None and sorted(gate_b2) == sorted(ind_new),
               'A3 全量报告 B2 段与独立按新口径数出来的行逐行相同',
               '%s；B2 段 %s 行，独立数出来 %d 行（样式表 %d 份、含 box-shadow 的片段 %d 处：声明 %d 条、过渡属性里的提及 %d 处）' % (
                   ran(hung_full, rc_full), len(gate_b2) if gate_b2 is not None else '没有这一段', len(ind_new),
                   len(css_files), total, decl_total, total - decl_total))

        def reads_back_flat(item):
            """读回源码：从这一行里 box-shadow 起到分号止的声明，首层是不是 0 Npx Npx。"""
            rel, _, ln = item.rpartition(':')
            lines = open(os.path.join(WE, rel), encoding='utf-8', errors='replace').read().split('\n')
            i = int(ln) - 1
            text = lines[i][lines[i].find('box-shadow'):]
            j = i
            while ';' not in text and j + 1 < len(lines):
                j += 1
                text += ' ' + lines[j]
            val = text[:text.index(';')] if ';' in text else text
            body = val.split(':', 1)[1] if ':' in val else ''
            return bool(FIRST_FLAT.match(body.strip()))
        gate_set = set(gate_b2 or [])
        added = sorted(ind_new - ind_old)
        lost_old = sorted(ind_old - gate_set)  # 136r 之前就列着的行，修完之后不列了——不该有
        bad = [x for x in sorted(gate_set - ind_old) if not reads_back_flat(x)]
        record(gate_b2 is not None and sorted(gate_set - ind_old) == added and not bad and bool(added) and not lost_old,
               'A4 B2 多出来的行恰好是两套口径的差集，旧口径列出的行都还在，且逐行读回源码首层是 0 Npx Npx',
               '脚本列的比旧口径（%d 行）多 %d 行，两套口径的差集 %d 行；多出来的行里读回源码不是首层扁平的 %d 行%s；'
               '旧口径列出的行里脚本没列的 %d 行%s' % (
                   len(ind_old), len(gate_set - ind_old), len(added), len(bad), ('：' + '；'.join(bad[:5])) if bad else '',
                   len(lost_old), ('：' + '；'.join(lost_old[:5])) if lost_old else ''))
        by_app = {}
        for x in added:
            by_app[x.split('/')[1]] = by_app.get(x.split('/')[1], 0) + 1
        print('      多出来的行按门户：%s' % '、'.join('%s %d' % kv for kv in sorted(by_app.items())))
        for x in added:
            rel, _, ln = x.rpartition(':')
            text = open(os.path.join(WE, rel), encoding='utf-8', errors='replace').read().split('\n')[int(ln) - 1].strip()
            print('        %-62s %s' % (x, text[:64]))

        record(gate_b2 is not None and 0 < len(gate_b2) < B2_CAP, 'A5 全量报告的 B2 段没到 80 行的上限',
               'B2 段 %s 行（到 80 行就是被截断了）' % (len(gate_b2) if gate_b2 is not None else '没有这一段'))

        hung_1, rc_1, out_1 = run(tmp, ['--files', rel_smp('h4all')])
        got = h4_reported(out_1)
        got_lines = {ln for f, ln in got}
        print('      H4 样例逐行（新脚本%s）：' % ran(hung_1, rc_1))
        for n in sorted(LINE):
            code, was, should, note = LINE[n]
            print('        %s 第 %2d 行 %-26s 136r 之前%s 现在%s 应%s' % (
                '  ' if ((n in got_lines) == should) else '★', n, note, '报' if was else '不报', '报' if n in got_lines else '不报', '报' if should else '不报'))
        record((not hung_1) and rc_1 == 0 and got_lines == SHOULD,
               'B1 H4 %d 行样例：该报的 %d 行都报、不该报的 %d 行都没报' % (len(LINE), len(SHOULD), len(NEVER)),
               '%s；报了 %s 行：%s' % (ran(hung_1, rc_1), len(got_lines), ','.join(str(x) for x in sorted(got_lines)) or '（没有）'))

        hung_2, rc_2, out_2 = run(tmp, ['--files', rel_smp('b2')])
        css_rel = rel_smp('b2', 's.css')
        got_css = sorted(int(x.rpartition(':')[2]) for x in (section(out_2, B2_TITLE) or []) if x.rpartition(':')[0] == css_rel)
        # 上面比的是闸脚本的输出；这里再让本文件里那套同口径的判定（listed_new——A3、A4 拿它数真实源码）对着同一份样例也数一遍，
        # 两边数出来的必须一样。它要是少了一条规则（不认 0px、把带单位的焦点环当成扁平影……），A3 会跟着脚本一起错、看不出来
        mirror_lines = [ln for ln, val in decls('\n'.join(FLAT_CSS)) if listed_new(val)]
        mirror_ok = mirror_lines == FLAT_WANT

        def first_layer(val):
            """声明值的第一层：冒号后到第一个括号外的逗号为止（rgba(…)、oklch(…) 的括号里有逗号）。"""
            out, depth = '', 0
            for ch in val.partition(':')[2]:
                depth += (ch == '(') - (ch == ')')
                if ch == ',' and depth == 0:
                    break
                out += ch
            return out.strip()
        # A4 读回源码用的首层判定（FIRST_FLAT）也对着同一份样例过一遍：它只在该列的行上用，认得太宽 A4 就白查了
        first_lines = [ln for ln, val in decls('\n'.join(FLAT_CSS)) if FIRST_FLAT.match(first_layer(val))]
        first_ok = first_lines == FIRST_FLAT_WANT
        record((not hung_2) and rc_2 == 0 and got_css == FLAT_WANT and mirror_ok and first_ok,
               'B2 二十六行样例：恰好列第 %s 行' % '、'.join(map(str, FLAT_WANT)),
               '%s；闸脚本列了第 %s 行；同口径的判定数出来第 %s 行；首层是扁平影的（A4 读回源码用的判定）第 %s 行' % (
                   ran(hung_2, rc_2), '、'.join(map(str, got_css)) or '（没有）', '、'.join(map(str, mirror_lines)) or '（没有）',
                   '、'.join(map(str, first_lines)) or '（没有）'))

        def b4_ok(out, want):
            """B4 那一段恰好是 want 这几行（每一行以各自的「文件:行号:」开头）。不比顺序——闸脚本的行序跟着文件系统走。"""
            lines = section(out, B4_TITLE)
            if lines is None or len(lines) != len(want):
                return False
            left = list(want)
            for x in lines:
                hit = [w for w in left if x.startswith(w)]
                if not hit:
                    return False
                left.remove(hit[0])
            return not left

        h3, r3, o3 = run(tmp, ['--files', rel_smp('b4one')])
        record((not h3) and r3 == 0 and b4_ok(o3, [rel_smp('b4one', 'a.tsx') + ':1:']), 'B3 B4 只有一个文件的目录：那一行带文件名',
               '%s；%s' % (ran(h3, r3), '；'.join(section(o3, B4_TITLE) or []) or '（空）'))
        h6, r6, o6 = run(tmp, ['--files', rel_smp('b4two')])
        record((not h6) and r6 == 0 and b4_ok(o6, [rel_smp('b4two', 'a.tsx') + ':1:', rel_smp('b4two', 'b.tsx') + ':1:']),
               'B6 B4 两个文件的目录：两行各带自己的文件名', '%s；%s' % (ran(h6, r6), '；'.join(section(o6, B4_TITLE) or []) or '（空）'))
        h7, r7, o7 = run(tmp, ['--files', rel_smp('b4one', 'a.tsx')])
        record((not h7) and r7 == 0 and b4_ok(o7, [rel_smp('b4one', 'a.tsx') + ':1:']), 'B7 B4 直接给一个文件：那一行带文件名',
               '%s；%s' % (ran(h7, r7), '；'.join(section(o7, B4_TITLE) or []) or '（空）'))

        h4, r4, o4 = run(tmp, ['--ci', '--files', rel_smp('h4new')])
        m4 = H4_COUNT.search(o4)
        record((not h4) and r4 == 1 and 'FAIL' in o4 and bool(m4) and int(m4.group(1)) == len(NEW_FORMS),
               'B4 --ci 配 --files：只有这次新认的 %d 种写法的组件文件 → FAIL、退出码 1' % len(NEW_FORMS),
               '%s；%s；H4 报了 %s 处' % (ran(h4, r4), '写了 FAIL' if 'FAIL' in o4 else '没写 FAIL', m4.group(1) if m4 else '？'))
        h5, r5, o5 = run(tmp, ['--ci', '--files', rel_smp('h4neg')])
        m5 = H4_COUNT.search(o5)
        record((not h5) and r5 == 0 and 'PASS' in o5 and m5 is None, 'B5 --ci 配 --files：只有不该报的 %d 行写法的组件文件 → PASS、退出码 0' % len(NEVER),
               '%s；%s；H4 %s' % (ran(h5, r5), '写了 PASS' if 'PASS' in o5 else '没写 PASS', '报了 %s 处' % m5.group(1) if m5 else '没有命中'))

        p = subprocess.run(['bash', '-n', script], capture_output=True, text=True)
        record(p.returncode == 0, 'C1 bash -n 语法检查通过', p.stderr.strip()[:160] or '没有报错')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('临时目录已删（还在=%s）' % ('是' if os.path.exists(tmp) else '否'))
    print('符合 %d 项、不符合 %d 项（共 %d 项）→ 退出码 %d' % (
        sum(results), len(results) - sum(results), len(results), 0 if all(results) else 1))
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())
