#!/usr/bin/env python3
"""136p：修复的补充回归——验收脚本（同目录「立票-复现.py」）没盖到的几件事。

用法（在哪个目录跑都行）：
    python3 修复-回归.py [红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。

做法与验收脚本相同：在系统临时目录里放红牌闸脚本的副本和几份样例文件，按情形跑，跑完删掉；不改仓库里的任何文件。
每一次的标准输入都是一根没人写的管道（相当于在终端里跑、没人敲键盘）——修好以后哪种情形都不该卡。

验收脚本已经盖到三件事：没有样式表时不卡（甲）、五种键写法各报一处（丁）、只有样式表时 B4 不列范围外的文件（戊）。
它没盖到、这里补的是：

  A  只有样式表时，H5、B2、B3 照常扫样式表——「不调用」只能是因为列表为空，不能是因为判错了列表
  B  只有组件文件时，H4、B1、B4 照常扫组件文件（B4 列出范围内两份文件里的各一行）
  C  H4 的键写法认全、也不多认：十二种内联阴影的写法各一处都报（验收脚本那五种，再加带引号的驼峰键两种、
     方括号里的连字符键、反引号计算键、属性赋值 el.style.boxShadow = …、引号与冒号之间带空格、方括号里带空格）；
     四处不是内联阴影的写法不报（自定义属性 --box-shadow、类型里的可选属性、数组元素、属性读取）
  D  --ci 配 --files：只有组件文件时不卡；有硬性违规退出码 1、写 FAIL，没有退出码 0、写 PASS；
     只有样式表时不卡，样式表里的硬性违规照报（退出码 1、写 FAIL）
  E  样式表与组件文件都有时六段都有产出（范围里各放一处）：H4、H5、B1、B2、B3、B4

全部符合时退出码 0，否则 1。
（2026-12-09 修之前对着仓库里的脚本跑：B、C、D 三组不符合，见同目录的「修复-2026-12-09.log」。）
（2026-12-09 票 136r：B2 那一段改成连首层的扁平影也列，样例 b/bad.css 第 1 行（单层扁平、rgba 色）也会被列出，
所以 A3、E1 里 B2 的期望由 1 行改成 2 行；样例没动。136r 的来龙去脉见 evidence/136r/README.md。）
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
TIMEOUT_S = 8

# a/：两份组件文件——one.tsx 里 H4 一处、style={{ 两处（其中一处是表格列宽的豁免写法）、shadow-md 一处；two.tsx 里 shadow-sm 一处
#   （B4 放两份文件：136r 起一个文件也带文件名；两份都列出来，才看得出 B4 扫的是不是范围内的文件）
ONE_TSX = '''export function S() {
  return (
    <div>
      <div className="shadow-md" />
      <div style={{ boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
      <th style={{ width: 120 }}>x</th>
    </div>
  );
}
'''
TWO_TSX = 'export const T = () => <div className="shadow-sm" />;\n'
# b/：一份样式表——H5 一处（第 1 行，box-shadow 里用 rgba）、B3 一处（第 3 行，card 类外侧框线）；
#   B2 两行——第 1 行是单层的扁平影（136r 起 B2 连首层也列）、第 2 行第二层是 0 Npx Npx、没有 inset、不是环
ONLY_CSS = (
    '.x { box-shadow: 0 4px 20px rgba(0, 0, 0, 0.12); }\n'
    '.y { box-shadow: 0 -1px 0 oklch(1 0 0 / 0.8), 0 4px 12px oklch(0.5 0.1 258 / 0.1); }\n'
    '.z-card { border: 1px solid oklch(0.5 0 0); }\n'
)
# f/forms.tsx：第 4–14 行与第 18 行是十二种内联阴影的写法（第 13、14 行是引号与冒号之间、方括号里带空格的），
#   第 19–22 行是四处不是内联阴影的写法
FORMS_TSX = '''export function P() {
  return (
    <div>
      <div style={{ boxShadow: "inset 1px" }} />
      <div style={{ "box-shadow": "inset 1px" }} />
      <div style={{ ["boxShadow"]: "inset 1px" }} />
      <div style={{ 'box-shadow': "inset 1px" }} />
      <div style={{ ['boxShadow']: "inset 1px" }} />
      <div style={{ "boxShadow": "inset 1px" }} />
      <div style={{ 'boxShadow': "inset 1px" }} />
      <div style={{ ["box-shadow"]: "inset 1px" }} />
      <div style={{ [`boxShadow`]: "inset 1px" }} />
      <div style={{ "box-shadow" : "inset 1px" }} />
      <div style={{ [ 'boxShadow' ] : "inset 1px" }} />
    </div>
  );
}
function setShadow(el: HTMLElement) { el.style.boxShadow = "inset 2px"; }
const custom = { "--box-shadow": "var(--x)" };
type Props = { boxShadow?: string };
const keys = ['boxShadow', 'opacity'];
const read = (el: HTMLElement) => el.style.boxShadow;
'''
FORMS_POSITIVE_LINES = set(range(4, 15)) | {18}
CLEAN_TSX = 'export const C = () => <div className="neu-card" />;\n'

H4_COUNT = re.compile(r'== H4 内联 boxShadow: (\d+) 处 ==')
H5_COUNT = re.compile(r'== H5 CSS box-shadow 内 rgba/hex: (\d+) 处 ==')
H4_LINE = re.compile(r'^\[H4 内联 boxShadow\] f/forms\.tsx:(\d+):', re.MULTILINE)  # 报告模式把硬性命中逐行列在「硬性模式」那一段之后
B1_TITLE = '== B1 内联 style={{ 逐文件计数 =='
B2_TITLE = '== B2 疑似扁平无方向阴影 =='
B3_TITLE = '== B3 卡片族疑似外侧框线 =='
B4_TITLE = '== B4 shadow-sm/md（提示级）=='


def run(script_dir, args):
    """跑一遍，回（是否卡住, 退出码, 输出）。标准输入是一根没人写的管道。卡住时把这一组进程整个杀掉。"""
    r, w = os.pipe()
    p = subprocess.Popen(['bash', 'scripts/check.sh', *args], cwd=script_dir, stdin=r,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    hung = False
    try:
        out, _ = p.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        hung = True
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
    os.close(w)
    os.close(r)
    return hung, p.returncode, out


def section_lines(out, title):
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


def count(out, rx):
    m = rx.search(out)
    return int(m.group(1)) if m else None


def b4_ok(lines):
    """B4 那一段恰好列出范围内的两行：a/one.tsx 第 4 行的 shadow-md、a/two.tsx 第 1 行的 shadow-sm。"""
    if lines is None or len(lines) != 2:
        return False
    return (any(x.startswith('a/one.tsx:4:') and 'shadow-md' in x for x in lines)
            and any(x.startswith('a/two.tsx:1:') and 'shadow-sm' in x for x in lines))


def main():
    script = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SCRIPT)
    if not os.path.isfile(script):
        print('找不到红牌闸脚本：%s' % script, file=sys.stderr)
        return 2
    print('红牌闸脚本：%s' % script)

    tmp = tempfile.mkdtemp(prefix='136p-regress-')
    assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136p-regress-')
    try:
        for d in ('scripts', 'a', 'b', 'f', 'clean'):
            os.makedirs(os.path.join(tmp, d))
        shutil.copyfile(script, os.path.join(tmp, 'scripts', 'check.sh'))
        for rel, text in (('a/one.tsx', ONE_TSX), ('a/two.tsx', TWO_TSX), ('b/bad.css', ONLY_CSS),
                          ('f/forms.tsx', FORMS_TSX), ('clean/clean.tsx', CLEAN_TSX)):
            with open(os.path.join(tmp, rel), 'w', encoding='utf-8') as fh:
                fh.write(text)

        results = []

        def record(ok, name, detail):
            results.append(ok)
            print('%s  %s：%s' % ('符合  ' if ok else '不符合', name, detail))

        hung_a, rc_a, out_a = run(tmp, ['--files', 'b'])
        hung_b, rc_b, out_b = run(tmp, ['--files', 'a'])
        hung_c, rc_c, out_c = run(tmp, ['--files', 'f'])
        hung_d1, rc_d1, out_d1 = run(tmp, ['--ci', '--files', 'f'])
        hung_d2, rc_d2, out_d2 = run(tmp, ['--ci', '--files', 'clean'])
        hung_d3, rc_d3, out_d3 = run(tmp, ['--ci', '--files', 'b'])
        hung_e, rc_e, out_e = run(tmp, ['--files', 'a', 'b'])

        def ran(hung, rc):
            return '卡住，%d 秒没退出' % TIMEOUT_S if hung else '退出码 %s' % rc

        def listing(lines):
            return '没有这一段' if lines is None else ('列了 %d 行：%s' % (len(lines), '；'.join(lines) or '（空）'))

        print()
        print('==== 逐项 ====')
        record((not hung_a) and rc_a == 0, 'A1 只有样式表时不卡、退出码 0', ran(hung_a, rc_a))
        record(count(out_a, H5_COUNT) == 1, 'A2 只有样式表时 H5 照常报 1 处', '报了 %s 处' % count(out_a, H5_COUNT))
        record(section_lines(out_a, B2_TITLE) == ['b/bad.css:1', 'b/bad.css:2'], 'A3 只有样式表时 B2 照常列 2 行', listing(section_lines(out_a, B2_TITLE)))
        b3 = section_lines(out_a, B3_TITLE)
        record(b3 is not None and len(b3) == 1 and b3[0].startswith('b/bad.css:3'), 'A4 只有样式表时 B3 照常列 1 行', listing(b3))

        record((not hung_b) and rc_b == 0, 'B1 只有组件文件时不卡、退出码 0', ran(hung_b, rc_b))
        record(count(out_b, H4_COUNT) == 1, 'B2 只有组件文件时 H4 照常报 1 处', '报了 %s 处' % count(out_b, H4_COUNT))
        b1 = section_lines(out_b, B1_TITLE) or []
        record('a/one.tsx: 总 2 / 疑似豁免 1 / 待核 1' in b1, 'B3 只有组件文件时 B1 照常计数', listing(section_lines(out_b, B1_TITLE)))
        record(b4_ok(section_lines(out_b, B4_TITLE)), 'B4 只有组件文件时 B4 照常列出范围内的 2 行', listing(section_lines(out_b, B4_TITLE)))

        record((not hung_c) and rc_c == 0 and count(out_c, H4_COUNT) == 12, 'C1 十二种内联阴影的键写法报 12 处',
               '%s；报了 %s 处' % (ran(hung_c, rc_c), count(out_c, H4_COUNT)))
        got = {int(m.group(1)) for m in H4_LINE.finditer(out_c)}
        record((not hung_c) and got == FORMS_POSITIVE_LINES, 'C2 报的正是那十二行，四处不是内联阴影的没报',
               '报的行：%s' % (','.join(str(x) for x in sorted(got)) or '（没有）'))

        record((not hung_d1) and rc_d1 == 1 and 'FAIL' in out_d1, 'D1 --ci 配 --files：有硬性违规时不卡、退出码 1、写 FAIL', ran(hung_d1, rc_d1))
        record((not hung_d2) and rc_d2 == 0 and 'PASS' in out_d2, 'D2 --ci 配 --files：没有硬性违规时不卡、退出码 0、写 PASS', ran(hung_d2, rc_d2))
        record((not hung_d3) and rc_d3 == 1 and 'FAIL' in out_d3 and count(out_d3, H5_COUNT) == 1,
               'D3 --ci 配 --files：只有样式表时不卡，样式表里的硬性违规照报、退出码 1、写 FAIL',
               '%s；H5 报了 %s 处' % (ran(hung_d3, rc_d3), count(out_d3, H5_COUNT)))

        b3e = section_lines(out_e, B3_TITLE)
        e_ok = (
            (not hung_e) and rc_e == 0
            and count(out_e, H4_COUNT) == 1 and count(out_e, H5_COUNT) == 1
            and 'a/one.tsx: 总 2 / 疑似豁免 1 / 待核 1' in (section_lines(out_e, B1_TITLE) or [])
            and section_lines(out_e, B2_TITLE) == ['b/bad.css:1', 'b/bad.css:2']
            and b3e is not None and len(b3e) == 1 and b3e[0].startswith('b/bad.css:3')
            and b4_ok(section_lines(out_e, B4_TITLE))
        )
        record(e_ok, 'E1 两类文件都有时不卡、退出码 0，H4、H5、B1、B2、B3、B4 六段都有产出', ran(hung_e, rc_e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('符合 %d 项、不符合 %d 项（共 %d 项）→ 退出码 %d' % (
        sum(results), len(results) - sum(results), len(results), 0 if all(results) else 1))
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())
