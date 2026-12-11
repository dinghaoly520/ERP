#!/usr/bin/env python3
"""136r：红牌闸脚本三处老毛病的复现，兼作修好之后的验收脚本。

用法（在哪个目录跑都行）：
    python3 立票-复现.py [红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。

做法：在系统临时目录里新建一个目录，把红牌闸脚本原样拷成 <临时目录>/scripts/check.sh
（那个脚本按自身所在位置定根目录，所以根目录就是这个临时目录，扫不到仓库），
放几份样例文件，按下面七种情形跑，跑完删掉临时目录。不改仓库里的任何文件。

三处老毛病（136p 收尾时提出，详见同目录 README.md 第二节）与修好之后应有的样子：

  甲  B2 认不出单层的扁平影：单层的要列出来——rgba 色一行、oklch 色一行、冒号后没有空格的一行、
       零偏移写成 0px 的一行（2026-12-09 评审提出后补的：零带不带单位都算零）
  乙  同一处：多行声明的首层是扁平影，要列，报的是声明起始的那一行
  丙  同一处：只多列首层扁平的——带 inset 的、带焦点环的（零带不带单位）、带光晕层的、方向性双影的、none 的
       照旧不列，第二层扁平的照旧列，光晕层加一层扁平的照旧列
       （带单位的焦点环与光晕层那几行是 2026-12-09 第二轮评审提出后补的：零带了单位看着像长度）
  丁  B4 的输出不带文件名：范围里只有一个组件文件时，列出的那一行带文件名
  戊  H4 认不出厂商前缀：WebkitBoxShadow 这类驼峰键——大写前缀四种、小写前缀两种、带引号的键、
       方括号里的计算键——各报一处
  己  H4 认不出另外两种写法：方括号里的键后跟等号（el.style["box-shadow"] = …）、
       setProperty("box-shadow", …) 各报一处；四处不是内联阴影的不报
       （自定义属性、removeProperty、数组元素、字符串里的样式表文本）
  庚  这两处是硬性闸：带这些写法的组件文件让 --ci 失败（退出码 1、写 FAIL）

七项全符合时退出码 0，否则 1。
（2026-12-09 立票时对着仓库里现行的脚本跑的结果，见同目录的「立票-复现-2026-12-09.log」。）
"""
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SCRIPT = os.path.normpath(os.path.join(
    HERE, '..', '..', '..', '..', '..', 'scripts', 'check-cgzxui-redcards.sh'))
TIMEOUT_S = 10

# b/flat.css：行号写在左边，三种情形用它
#    1 单层扁平、rgba 色                 → 列（甲）
#    2 单层扁平、oklch 色                → 列（甲）
#    3 单层扁平、冒号后没有空格            → 列（甲）
#    4 带 inset、第二层扁平               → 不列（丙）
#    5 带焦点环、首层扁平                 → 不列（丙）
#    6 方向性双影                       → 不列（丙）
#    7 none                           → 不列（丙）
#    8 第二层扁平                       → 列（丙：原来就列，修完还列）
#    9–12 多行声明，首层扁平，声明从第 10 行起   → 列第 10 行（乙）
#    13 单层扁平、零偏移写成 0px          → 列（甲；评审提出后补的）
#    14 带 inset、第二层扁平且零偏移写成 0px    → 不列（丙）
#    15 焦点环、零全带单位                → 不列（丙；第二轮评审提出后补的）
#    16 焦点环、零的写法混着               → 不列（丙）
#    17 光晕层、零全带单位                → 不列（丙）
#    18 首层扁平、第二层是带单位的焦点环      → 不列（丙）
#    19 单层扁平、颜色串里有 0 0 0         → 不列（丙：那条老规则看字面）
#    20 光晕层加一层扁平                  → 列（丙：原来就列，修完还列）
FLAT_CSS = '''.a { box-shadow: 0 4px 20px rgba(0, 0, 0, 0.12); }
.b { box-shadow: 0 4px 20px oklch(0.55 0.03 258 / 0.1); }
.c { box-shadow:0 1px 2px oklch(0.45 0.05 258 / 0.16); }
.d { box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 0 4px 12px oklch(0.5 0.1 258 / 0.1); }
.e { box-shadow: 0 1px 3px oklch(0.55 0.03 258 / 0.06), 0 0 0 1px oklch(0.5 0.16 251 / 0.06); }
.f { box-shadow: 2px 2px 6px oklch(0.55 0.03 258 / 0.12), -1px -1px 3px oklch(1 0 0 / 0.7); }
.g { box-shadow: none; }
.h { box-shadow: 0 -1px 0 oklch(1 0 0 / 0.8), 0 4px 12px oklch(0.5 0.1 258 / 0.1); }
.i {
  box-shadow:
    0 6px 22px oklch(0.55 0.16 258 / 0.42);
}
.j { box-shadow: 0px 8px 24px oklch(0.5 0.1 258 / 0.1); }
.k { box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 0px 8px 24px oklch(0.5 0.1 258 / 0.1); }
.l { box-shadow: 0px 0px 0px 3px oklch(0.5 0.16 251 / 0.3); }
.m { box-shadow: 0 0px 0px 3px oklch(0.5 0.16 251 / 0.3); }
.n { box-shadow: 0px 0px 16px oklch(0.5 0.16 258 / 0.2); }
.o { box-shadow: 0px 1px 3px oklch(0.55 0.03 258 / 0.06), 0px 0px 0px 1px oklch(0.5 0.16 251 / 0.06); }
.p { box-shadow: 0 4px 20px oklch(0 0 0 / 0.2); }
.q { box-shadow: 0 0 16px oklch(0.5 0.16 258 / 0.2), 0 8px 24px oklch(0.5 0.1 258 / 0.1); }
'''
B2_WANT = [1, 2, 3, 8, 10, 13, 20]  # 修好之后 B2 列出的行；修之前是 [8, 20]，只改锚点不加 0px 时是 [1, 2, 3, 8, 10, 20]
SINGLE_TSX = 'export const A = <div className="shadow-sm" />;\n'

# h4/forms.tsx：第 4–11 行是带厂商前缀的驼峰键八种写法（戊）；
#   第 15、16 行是方括号里的键后跟等号、setProperty（己）；第 17–20 行是四处不是内联阴影的写法（己）
VENDOR_TSX = '''export function P() {
  return (
    <div>
      <div style={{ WebkitBoxShadow: "inset 1px" }} />
      <div style={{ MozBoxShadow: "inset 1px" }} />
      <div style={{ msBoxShadow: "inset 1px" }} />
      <div style={{ OBoxShadow: "inset 1px" }} />
      <div style={{ webkitBoxShadow: "inset 1px" }} />
      <div style={{ mozBoxShadow: "inset 1px" }} />
      <div style={{ "WebkitBoxShadow": "inset 1px" }} />
      <div style={{ ['WebkitBoxShadow']: "inset 1px" }} />
    </div>
  );
}
function b(el: HTMLElement) { el.style["box-shadow"] = "inset 2px"; }
function c(el: HTMLElement) { el.style.setProperty("box-shadow", "inset 2px"); }
function g(el: HTMLElement) { el.style.setProperty("--box-shadow", "0 0 0 2px red"); }
function i(el: HTMLElement) { el.style.removeProperty("box-shadow"); }
const keys = ["box-shadow"];
const css = "box-shadow: 0 0 0 2px red";
'''
VENDOR_LINES = set(range(4, 12))
MUST_REPORT = {15, 16}
MUST_NOT_REPORT = {17, 18, 19, 20}

B2_TITLE = '== B2 疑似扁平无方向阴影 =='
B4_TITLE = '== B4 shadow-sm/md（提示级）=='
H4_COUNT = re.compile(r'== H4 内联 boxShadow: (\d+) 处 ==')
H4_LINE = re.compile(r'^\[H4 内联 boxShadow\] .*?forms\.tsx:(\d+):', re.MULTILINE)


def run(script_dir, args):
    """跑一遍，回（是否卡住, 退出码, 输出）。卡住时把这一组进程整个杀掉。"""
    p = subprocess.Popen(['bash', 'scripts/check.sh', *args], cwd=script_dir, stdin=subprocess.DEVNULL,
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
    """取某一段标题之后、空行之前的各行；没有这个标题返回 None。"""
    lines = out.splitlines()
    if title not in lines:
        return None
    taken = []
    for line in lines[lines.index(title) + 1:]:
        if not line.strip():
            break
        taken.append(line.strip())
    return taken


def listed_css_lines(out, css_path, root):
    """B2 那一段里列的是样例样式表的哪几行（按行号排）。
    闸脚本把根目录前缀去掉后再列（--files b 给的是相对路径，列出来的就是 b/flat.css:8），所以绝对路径与相对路径都认。"""
    lines = section(out, B2_TITLE) or []
    names = {os.path.normpath(css_path), os.path.relpath(css_path, root)}
    got = set()
    for x in lines:
        head, sep, tail = x.rpartition(':')
        if sep and os.path.normpath(head) in names and tail.isdigit():
            got.add(int(tail))
    return sorted(got)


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

    tmp = tempfile.mkdtemp(prefix='136r-repro-')
    try:
        assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136r-repro-')  # 放在 try 里：不成立时这个目录也会被删掉
        for d in ('scripts', 'b', 'one', 'h4'):
            os.makedirs(os.path.join(tmp, d))
        shutil.copyfile(script, os.path.join(tmp, 'scripts', 'check.sh'))
        css_path = os.path.join(tmp, 'b', 'flat.css')
        with open(css_path, 'w', encoding='utf-8') as f:
            f.write(FLAT_CSS)
        with open(os.path.join(tmp, 'one', 'a.tsx'), 'w', encoding='utf-8') as f:
            f.write(SINGLE_TSX)
        with open(os.path.join(tmp, 'h4', 'forms.tsx'), 'w', encoding='utf-8') as f:
            f.write(VENDOR_TSX)

        results = []

        def record(name, ok, detail):
            results.append(ok)
            print('%s  %s：%s' % ('符合  ' if ok else '不符合', name, detail))

        hung_b2, rc_b2, out_b2 = run(tmp, ['--files', 'b'])
        hung_one, rc_one, out_one = run(tmp, ['--files', 'one'])
        hung_h4, rc_h4, out_h4 = run(tmp, ['--files', 'h4'])
        hung_ci, rc_ci, out_ci = run(tmp, ['--ci', '--files', 'h4'])

        print()
        print('--files b 的输出全文：')
        print('-' * 60)
        print(out_b2.rstrip())
        print('-' * 60)
        if hung_one:
            print('--files one 的输出（卡住前打出的部分）：')
            print(out_one.rstrip())
        if hung_h4:
            print('--files h4 的输出（卡住前打出的部分）：')
            print(out_h4.rstrip())

        print()
        print('==== 逐项 ====')
        ran = (lambda hung, rc: '卡住，%d 秒没退出' % TIMEOUT_S if hung else '退出码 %s' % rc)
        got = [] if hung_b2 else listed_css_lines(out_b2, css_path, tmp)
        show = 'B2 列了样例样式表的第 %s 行' % ('、'.join(str(x) for x in got) or '（没有）')
        record('甲  单层的扁平影列出来（rgba 色、oklch 色、冒号后没有空格、零偏移写成 0px）',
               (not hung_b2) and rc_b2 == 0 and {1, 2, 3, 13} <= set(got),
               '%s；%s' % (ran(hung_b2, rc_b2), show))
        record('乙  多行声明的首层扁平影列出来，报的是声明起始的那一行',
               (not hung_b2) and rc_b2 == 0 and got.count(10) == 1 and not ({9, 11, 12} & set(got)),
               '%s；第 10 行%s' % (show, '列了' if 10 in got else '没列'))
        record('丙  只多列首层扁平的——带 inset、带焦点环（零带不带单位）、带光晕层、方向性双影、none 的照旧不列，第二层扁平的、光晕层加一层扁平的照旧列',
               (not hung_b2) and rc_b2 == 0 and got == B2_WANT,
               '%s（应恰好是 %s）' % (show, B2_WANT))

        b4 = None if hung_one else section(out_one, B4_TITLE)
        # 闸脚本把根目录前缀去掉后再列，--files one 给的是相对路径，列出来的就是 one/a.tsx:1:…；绝对路径也认
        want = (os.path.join('one', 'a.tsx') + ':1:', os.path.join(tmp, 'one', 'a.tsx') + ':1:')
        record('丁  只有一个组件文件时 B4 那一行带文件名',
               (not hung_one) and rc_one == 0 and b4 is not None and len(b4) == 1 and b4[0].startswith(want),
               '%s；B4 列了 %d 行：%s' % (ran(hung_one, rc_one), len(b4 or []),
                                        '；'.join(b4 or []) or '（空）'))

        got_h4 = set() if hung_h4 else {int(m.group(1)) for m in H4_LINE.finditer(out_h4)}
        lines_text = '报的行：%s' % (','.join(str(x) for x in sorted(got_h4)) or '（没有）')
        record('戊  带厂商前缀的驼峰键八种写法各报一处',
               (not hung_h4) and rc_h4 == 0 and VENDOR_LINES <= got_h4, '%s；%s' % (ran(hung_h4, rc_h4), lines_text))
        record('己  方括号里的键后跟等号、setProperty 各报一处；四处不是内联阴影的不报',
               (not hung_h4) and rc_h4 == 0 and MUST_REPORT <= got_h4 and not (MUST_NOT_REPORT & got_h4),
               '%s；%s' % (lines_text, '不该报的里报了第 %s 行' % '、'.join(
                   str(x) for x in sorted(MUST_NOT_REPORT & got_h4)) if MUST_NOT_REPORT & got_h4 else '不该报的都没报'))

        m = H4_COUNT.search(out_ci)
        record('庚  --ci 配 --files：带这些写法的组件文件让 --ci 失败（退出码 1、写 FAIL）',
               (not hung_ci) and rc_ci == 1 and 'FAIL' in out_ci and bool(m) and int(m.group(1)) == 10,
               '%s；%s；H4 报了 %s 处（应 10 处）' % (ran(hung_ci, rc_ci),
                                                '写了 FAIL' if 'FAIL' in out_ci else '没写 FAIL', m.group(1) if m else '？'))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('符合 %d 项、不符合 %d 项（共 %d 项）→ 退出码 %d' % (
        sum(results), len(results) - sum(results), len(results), 0 if all(results) else 1))
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())
