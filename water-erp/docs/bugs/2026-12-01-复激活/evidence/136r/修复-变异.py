#!/usr/bin/env python3
"""136r：变异自查——把修好的闸脚本、以及跟着改的 136p 修前修后对比脚本故意改坏一处，看各套检查抓不抓得住。

用法（在哪个目录跑都行）：
    python3 修复-变异.py [红牌闸脚本的路径] [组] [136r 修复之前的红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。
组：gate（闸脚本，缺省就是它）、diff（修前修后对比脚本）、all。
diff 组要给 136r 修复之前的闸脚本（领取时的那一份，从 git 历史里取；提交号用领取提交）：
    git show <领取提交>:water-erp/scripts/check-cgzxui-redcards.sh > /tmp/136r 修之前的脚本.sh

做法与 136p 的变异自查相同：读出脚本，按下表逐个做「只改一处」的副本，放在系统临时目录里，拿检查脚本各跑一遍，
记下哪些项变红；跑完删掉临时目录。不改仓库里的任何文件。

闸脚本的变异体由三套检查抓：本目录的「立票-复现.py」（验收）与「修复-回归.py」（补充回归），
以及 136p 的补充回归（evidence/136p/修复-回归.py——它的 A3、E1 两项钉着 B2 的口径，C1、C2 两项钉着 H4 的口径）。
每个变异体写明「必须变红」的项：这些项里有一项没红，就算存活（抓住 = 必须变红的项全红了）。
另有五个等价变异体：改了也不影响输出，应当三套全绿——它们是对照组，证明这套检查不是见改动就红。
闸脚本的变异体共 26 个（21 个该被抓住、5 个等价对照）；G24 是 2026-12-09 第一轮评审提出后补的（零偏移写成 0px 的也要列），
G25–G27 是第二轮评审提出后补的（带单位的零不能当成扁平影：纵向偏移必须不是零，焦点环零带不带单位都整条不列）。

修前修后对比脚本（evidence/136p/修复-差异.py，136r 给它加了 B2 段的例外规则）的变异体改坏的都是例外规则本身，
必须被它自己的对照拦下——退出码 2，并在合计行里指明是哪个对照没报出不同；另有一个等价变异体（只改一处打印）
应当仍然退出码 0。这一组每跑一遍要两三分钟。
对比脚本自己没跑完时（异常退出、没有合计行；或合计行里写着「对照二没做」——那一轮的全量报告没取到 B2 段的行，并行负载重的时候偶发）
记成「没有正常跑完」、提示重跑，不记成「存活」——那是这一轮没跑干净，不是变异体没被抓住。

先对没改坏的脚本跑一遍作基线（都应当全绿）。全部符合预期时退出码 0，否则 1。
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SCRIPT = os.path.normpath(os.path.join(
    HERE, '..', '..', '..', '..', '..', 'scripts', 'check-cgzxui-redcards.sh'))
ACCEPT = os.path.join(HERE, '立票-复现.py')
REGRESS = os.path.join(HERE, '修复-回归.py')
P_REGRESS = os.path.normpath(os.path.join(HERE, '..', '136p', '修复-回归.py'))
P_DIFF = os.path.normpath(os.path.join(HERE, '..', '136p', '修复-差异.py'))
ITEM = re.compile(r'^(符合|不符合)  +(\S+)', re.M)

B2_ANCHOR = r'/(^|[,:])[[:space:]]*0(px)?[[:space:]]+[0-9.]*[1-9][0-9.]*px'   # B2 正则的开头：锚点、零偏移（带不带单位都认）、纵向偏移不是零
B2_FLAT = B2_ANCHOR[1:] + r'[[:space:]]+[0-9.]+px'   # B2 认扁平影的那一条（整条）；焦点环那条的前半段与它相同，所以查找串要带上后面
B2_RING = r'&& v !~ /(^|[,:])[[:space:]]*0(px)?[[:space:]]+0(px)?[[:space:]]+0(px)?[[:space:]]/'   # 焦点环（零带不带单位）整条不列
H4_CAMEL_LINE = r"H4_CAMEL='((Webkit|webkit|Moz|moz|ms|O|o)B|b)oxShadow'"
B4_CALL = r"grep_tsx -HrnE 'shadow-(sm|md)"
H4_PAT_HEAD = r'H4_PAT="(${H4_LEFT}${H4_CAMEL}[[:space:]]*[:=]|'

# （编号，说明，查找串，替换串，验收里必须变红的项，补充回归里必须变红的项，136p 补充回归里必须变红的项，是不是等价变异）
GATE_MUTANTS = [
    # —— B2：首层扁平影 ——
    ('G1', 'B2 的锚点整个退回旧的（只认行首或逗号）',
     B2_ANCHOR, r'/(^|,)[[:space:]]*0(px)?[[:space:]]+[0-9.]*[1-9][0-9.]*px', {'甲', '乙', '丙'}, {'A3', 'A4', 'B2'}, {'A3', 'E1'}, False),
    # G2 的「必须变红」里没有回归 A4：A4 只看旧口径以外的行是不是恰好等于新增的行——这个变异体下列出的恰好就是新增的那些行，
    # A4 按定义照样成立。「原来列出的行还在」由验收丙、回归 A3（逐行全等）与 B2 样例、136p 补充回归 A3 与 E1 钉着。
    # （2026-12-09 第一轮把 A4 也写进了必须变红，跑出来只有它没红——核过是预估错，不是检查有缺口。）
    ('G2', 'B2 的锚点不认逗号（第二层扁平的又不列了）',
     B2_ANCHOR, r'/(^|:)[[:space:]]*0(px)?[[:space:]]+[0-9.]*[1-9][0-9.]*px', {'丙'}, {'A3', 'B2'}, {'A3', 'E1'}, False),
    ('G3', 'B2 去掉「整条声明没有 inset」',
     r'&& v !~ /inset/ && v !~ /0 0 0/)', r'&& v !~ /0 0 0/)', {'丙'}, {'A3', 'A4', 'B2'}, set(), False),
    # G4 的「必须变红」里没有真实源码那三项（A3、A4、136p 的 A3）：真实源码里带 0 0 0 的声明都是焦点环层，
    # 焦点环另有那条不挑写法的规则挡着（G26 钉），去掉看字面的这一条对它们没有差别；靠样例里「颜色串里有 0 0 0」的那一行变红。
    ('G4', 'B2 去掉「整条声明没有 0 0 0」（看字面的那条：颜色串里的 0 0 0 也算）',
     r'&& v !~ /inset/ && v !~ /0 0 0/)', r'&& v !~ /inset/)', {'丙'}, {'B2'}, set(), False),
    ('G5', 'B2 冒号后必须有空白才认（box-shadow:0 1px 2px 这种不列了）',
     B2_FLAT, r'(^|[,:])[[:space:]]+0(px)?[[:space:]]+[0-9.]*[1-9][0-9.]*px[[:space:]]+[0-9.]+px', {'甲', '丙'}, {'B2'}, set(), False),
    ('G6', '等价：B2 的锚点多列一个分号（取到的声明到分号就截断了，串里不会有分号）',
     B2_ANCHOR, r'/(^|[,:;])[[:space:]]*0(px)?[[:space:]]+[0-9.]*[1-9][0-9.]*px', set(), set(), set(), True),
    # G24 是 2026-12-09 第一轮评审提出后补的：零偏移带单位的写法（评审发现只改锚点时 0px 8px 24px 仍不列）
    ('G24', 'B2 的零偏移不认带单位的写法（0px 8px 24px 这种单层扁平影又不列了）',
     B2_FLAT, r'(^|[,:])[[:space:]]*0[[:space:]]+[0-9.]*[1-9][0-9.]*px[[:space:]]+[0-9.]+px', {'甲', '丙'}, {'B2'}, set(), False),
    # G25–G27 是 2026-12-09 第二轮评审提出后补的：零带了单位看着像长度，带单位的焦点环、光晕曾被当成扁平影列出来。
    # 真实源码里没有带单位的零，这三处只由样例钉着（验收丙、补充回归 B2）。
    ('G25', 'B2 的扁平影又认纵向偏移是零的层（0px 0px 16px 这种光晕、带单位的焦点环又被列）',
     B2_FLAT, r'(^|[,:])[[:space:]]*0(px)?[[:space:]]+[0-9.]+px[[:space:]]+[0-9.]+px', {'丙'}, {'B2'}, set(), False),
    ('G26', 'B2 的焦点环排除只认不带单位的零（首层扁平、第二层是带单位的焦点环又被列）',
     B2_RING, r'&& v !~ /(^|[,:])[[:space:]]*0[[:space:]]+0[[:space:]]+0[[:space:]]/', {'丙'}, {'B2'}, set(), False),
    ('G27', 'B2 的焦点环排除只看前两个分量（光晕层也被当成焦点环，光晕层加一层扁平的不列了）',
     B2_RING, r'&& v !~ /(^|[,:])[[:space:]]*0(px)?[[:space:]]+0(px)?[[:space:]]/', {'丙'}, {'B2'}, set(), False),
    # —— B4：单文件也带文件名 ——
    ('G7', 'B4 去掉 -H（只有一个组件文件时又不带文件名）',
     B4_CALL, r"grep_tsx -rnE 'shadow-(sm|md)", {'丁'}, {'B3', 'B7'}, set(), False),
    ('G8', '等价：B4 的参数换个顺序',
     B4_CALL, r"grep_tsx -HnrE 'shadow-(sm|md)", set(), set(), set(), True),
    # —— H4：键写法 ——
    ('G9', 'H4 的驼峰键不认厂商前缀',
     H4_CAMEL_LINE, r"H4_CAMEL='boxShadow'", {'戊'}, {'B1', 'B4'}, set(), False),
    ('G10', 'H4 的厂商前缀不认小写的 webkit、moz',
     H4_CAMEL_LINE, r"H4_CAMEL='((Webkit|Moz|ms|O)B|b)oxShadow'", {'戊'}, {'B1', 'B4'}, set(), False),
    ('G17', 'H4 的厂商前缀不认 ms',
     H4_CAMEL_LINE, r"H4_CAMEL='((Webkit|webkit|Moz|moz|O|o)B|b)oxShadow'", {'戊'}, {'B1', 'B4'}, set(), False),
    ('G19', '等价：H4 厂商前缀那几个词换个顺序',
     H4_CAMEL_LINE, r"H4_CAMEL='((o|O|ms|moz|Moz|webkit|Webkit)B|b)oxShadow'", set(), set(), set(), True),
    ('G20', '等价：H4 键里 [sS] 换个顺序',
     r'H4_KEY="(${H4_CAMEL}|box-?[sS]hadow)"', r'H4_KEY="(${H4_CAMEL}|box-?[Ss]hadow)"', set(), set(), set(), True),
    ('G11', 'H4 不认「方括号里的键后跟等号」',
     r'?:|\\[[[:space:]]*${H4_QUOTE}${H4_KEY}${H4_QUOTE}[[:space:]]*\\][[:space:]]*=|${H4_LEFT}setProperty', r'?:|${H4_LEFT}setProperty',
     {'己'}, {'B1', 'B4'}, set(), False),
    ('G12', 'H4 不认 setProperty',
     r'|${H4_LEFT}setProperty[[:space:]]*\\([[:space:]]*${H4_QUOTE}box-shadow${H4_QUOTE})"', r')"',
     {'己', '庚'}, {'B1', 'B4'}, set(), False),
    ('G13', 'H4 的 setProperty：引号不必紧挨着键（自定义属性 --box-shadow 也被报）',
     r'${H4_QUOTE}box-shadow${H4_QUOTE})"', r'${H4_QUOTE}[-a-zA-Z]*box-shadow${H4_QUOTE})"',
     {'己'}, {'B1', 'B5'}, set(), False),
    ('G14', 'H4 的驼峰键连字符串里的连字符写法也认（box-shadow: 出现在字符串里就被报）',
     H4_PAT_HEAD, r'H4_PAT="(${H4_LEFT}${H4_KEY}[[:space:]]*[:=]|', {'己'}, {'B1', 'B5'}, set(), False),
    ('G15', 'H4 带引号与计算键后面不再要求冒号（数组元素、removeProperty 也被报）',
     r'(\\][[:space:]]*)?:|\\[[[:space:]]*${H4_QUOTE}', r'(\\][[:space:]]*)?|\\[[[:space:]]*${H4_QUOTE}',
     {'己'}, {'B1', 'B5'}, {'C1', 'C2'}, False),
    ('G16', 'H4 的驼峰键不再认赋值（boxShadow = … 漏认）',
     H4_PAT_HEAD, r'H4_PAT="(${H4_LEFT}${H4_CAMEL}[[:space:]]*:|', set(), {'B1'}, {'C1', 'C2'}, False),
    # —— H4：左边界 ——
    ('G21', 'H4 的驼峰键去掉左边界（infoBoxShadow = … 这种名字也被报）',
     r'H4_PAT="(${H4_LEFT}${H4_CAMEL}[[:space:]]*[:=]|', r'H4_PAT="(${H4_CAMEL}[[:space:]]*[:=]|', set(), {'B1', 'B5'}, set(), False),
    ('G22', 'H4 的 setProperty 去掉左边界（resetProperty(…) 这种名字也被报）',
     r'|${H4_LEFT}setProperty', r'|setProperty', set(), {'B1', 'B5'}, set(), False),
    ('G23', '等价：H4 左边界那个字符类里的字母换个大小写写法',
     r"H4_LEFT='(^|[^A-Za-z0-9_$])'", r"H4_LEFT='(^|[^a-zA-Z0-9_$])'", set(), set(), set(), True),
]

# 修前修后对比脚本的变异体：（编号，说明，查找串，替换串，应当看到的合计行里的那句话；等价变异为 None）
DIFF_FIND_LOST = "    if lost:\n        return False, added, lost, 'B2 段少了 %d 行' % len(lost)\n"
DIFF_MUTANTS = [
    ('D1', '例外规则：B2 段少了行也算相同',
     DIFF_FIND_LOST, "    if False:\n        return False, added, lost, 'B2 段少了 %d 行' % len(lost)\n",
     '对照二没有报出不同'),
    ('D2', '例外规则：B2 段以外不比了',
     "    if rest_old != rest_new:\n", "    if False:\n",
     '对照一没有报出不同'),
    ('D3', '例外规则：多列、少列的方向反了（修之后少了行算相同、多了行算不同）',
     "    lost = sorted((c_old - c_new).elements())\n    added = sorted((c_new - c_old).elements())\n",
     "    lost = sorted((c_new - c_old).elements())\n    added = sorted((c_old - c_new).elements())\n",
     '对照二没有报出不同'),
    ('D0', '等价：只改一处打印（「临时目录已删」那一行多一个空格）',
     "（还在=%s）", "（还在=%s ）", None),
]


def run_script(script, target):
    """跑一遍验收或回归脚本，回（退出码, 变红的项）。"""
    p = subprocess.run([sys.executable, '-B', script, target], capture_output=True, text=True, timeout=900)
    red = {m.group(2) for m in ITEM.finditer(p.stdout) if m.group(1) == '不符合'}
    return p.returncode, red, p.stdout


def main():
    script = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] != '' else DEFAULT_SCRIPT)
    group = sys.argv[2] if len(sys.argv) > 2 else 'gate'
    pre = os.path.abspath(sys.argv[3]) if len(sys.argv) > 3 else None
    if group not in ('gate', 'diff', 'all'):
        print('组只能是 gate、diff、all', file=sys.stderr)
        return 2
    if not os.path.isfile(script):
        print('找不到红牌闸脚本：%s' % script, file=sys.stderr)
        return 2
    for path in (ACCEPT, REGRESS, P_REGRESS, P_DIFF):
        if not os.path.isfile(path):
            print('找不到检查脚本：%s' % path, file=sys.stderr)
            return 2
    if group in ('diff', 'all') and (pre is None or not os.path.isfile(pre)):
        print('diff 组要给 136r 修复之前的闸脚本的路径（第三个参数）', file=sys.stderr)
        return 2
    src = open(script, encoding='utf-8').read()
    print('红牌闸脚本：%s' % script)
    if pre:
        print('136r 修复之前的闸脚本：%s' % pre)
    ok_all = True

    tmp = tempfile.mkdtemp(prefix='136r-mutant-')
    try:
        assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136r-mutant-')  # 放在 try 里：不成立时这个目录也会被删掉
        if group in ('gate', 'all'):
            def judge_gate(label, desc, target, must_acc, must_reg, must_p, equivalent):
                nonlocal ok_all
                rc_a, red_a, out_a = run_script(ACCEPT, target)
                rc_r, red_r, out_r = run_script(REGRESS, target)
                rc_p, red_p, out_p = run_script(P_REGRESS, target)
                if equivalent:  # 等价的：三套检查都正常跑完（退出码 0）且没有红项才算数——检查脚本自己崩了不算全绿
                    good = not red_a and not red_r and not red_p and rc_a == 0 and rc_r == 0 and rc_p == 0
                    verdict = ('等价·仍然全绿（符合预期）' if good else
                               '✗ 等价变异却变红了——检查脚本有问题' if (red_a or red_r or red_p) else
                               '✗ 检查脚本没有正常跑完（验收 %s、回归 %s、136p 回归 %s）' % (rc_a, rc_r, rc_p))
                else:
                    missing = ([(x, '验收') for x in sorted(must_acc - red_a)] + [(x, '回归') for x in sorted(must_reg - red_r)]
                               + [(x, '136p 回归') for x in sorted(must_p - red_p)])
                    crashed = [n for n, rc in (('验收', rc_a), ('回归', rc_r), ('136p 回归', rc_p)) if rc not in (0, 1)]
                    good = not missing and not crashed
                    verdict = ('抓住' if good else
                               '存活——没变红的项：' + '、'.join('%s 的 %s' % (w, x) for x, w in missing) if missing else
                               '✗ 检查脚本没有正常跑完（退出码 %s）' % crashed)
                ok_all = ok_all and good
                print('%s  %s%s' % ('  ' if good else '✗', label, (' ' + desc) if desc else ''))
                print('      验收：退出码 %s，红项 %s' % (rc_a, '、'.join(sorted(red_a)) or '无'))
                print('      补充回归：退出码 %s，红项 %s' % (rc_r, '、'.join(sorted(red_r)) or '无'))
                print('      136p 补充回归：退出码 %s，红项 %s' % (rc_p, '、'.join(sorted(red_p)) or '无'))
                print('      判定：%s' % verdict)

            baseline = os.path.join(tmp, 'baseline.sh')
            open(baseline, 'w', encoding='utf-8').write(src)
            print()
            print('==== 基线：没改坏的闸脚本（三套都应当全绿）====')
            judge_gate('基线', '', baseline, set(), set(), set(), True)

            print()
            print('==== 闸脚本的变异体（每个只改一处）====')
            for label, desc, find, repl, must_acc, must_reg, must_p, equivalent in GATE_MUTANTS:
                if src.count(find) != 1:
                    print('✗ %s 要改的那一处没找到或不止一处（%d 处），变异体没做成' % (label, src.count(find)))
                    ok_all = False
                    continue
                out = src.replace(find, repl)
                assert out != src
                target = os.path.join(tmp, label + '.sh')
                open(target, 'w', encoding='utf-8').write(out)
                judge_gate(label, desc, target, must_acc, must_reg, must_p, equivalent)

        if group in ('diff', 'all'):
            dsrc = open(P_DIFF, encoding='utf-8').read()

            def run_diff(target):
                p = subprocess.run([sys.executable, '-B', target, pre, script], capture_output=True, text=True, timeout=1500)
                return p.returncode, p.stdout + p.stderr

            print()
            print('==== 基线：没改坏的修前修后对比脚本（136r 修复之前 对 现在，应当退出码 0）====')
            rc, out = run_diff(P_DIFF)
            ok_all = ok_all and rc == 0
            print('%s  基线：退出码 %s' % ('  ' if rc == 0 else '✗', rc))
            for line in out.splitlines():
                if line.startswith('合计：') or '没做' in line or line.startswith('✗'):
                    print('      ' + line)

            print()
            print('==== 修前修后对比脚本的变异体（每个只改一处）====')
            for label, desc, find, repl, expect in DIFF_MUTANTS:
                if dsrc.count(find) != 1:
                    print('✗ %s 要改的那一处没找到或不止一处（%d 处），变异体没做成' % (label, dsrc.count(find)))
                    ok_all = False
                    continue
                out_text = dsrc.replace(find, repl)
                assert out_text != dsrc
                target = os.path.join(tmp, 'diff-' + label + '.py')
                open(target, 'w', encoding='utf-8').write(out_text)
                rc, out = run_diff(target)
                summary = [line for line in out.splitlines() if line.startswith('合计：')]
                if expect is None:  # 等价的：仍应当全部相同、两个对照都如实报了不同
                    good = rc == 0 and bool(summary) and '对照一如实报了不同' in summary[-1] and '对照二如实报了不同' in summary[-1]
                    verdict = '等价·仍然退出码 0（符合预期）' if good else '✗ 等价变异却不是退出码 0——对比脚本有问题'
                else:
                    # 对比脚本自己没跑完的两种样子：异常退出（没有合计行）；合计行里写着「对照二没做」——那一轮的全量报告没取到 B2 段的行
                    # （并行负载重的时候偶发：有一遍没正常跑起来）。后一种原先被记成「存活」，结论的方向就错了——不是检查有缺口，是这一轮没跑干净，重跑即可。
                    not_done = any('对照二没做' in line for line in summary)
                    crashed = rc not in (0, 1, 2) or not summary or not_done
                    good = (not crashed) and rc == 2 and expect in summary[-1]
                    verdict = ('抓住——被自己的对照拦下（退出码 2，合计行指明「%s」）' % expect if good else
                               '✗ 对比脚本没有正常跑完（对照二没做——那一轮的全量报告没取到 B2 段的行，多半是并行负载下没跑干净；重跑）' if not_done else
                               '✗ 对比脚本没有正常跑完（退出码 %s，没有合计行）' % rc if crashed else
                               '存活——没被对照拦下（退出码 %s）' % rc)
                ok_all = ok_all and good
                print('%s  %s %s' % ('  ' if good else '✗', label, desc))
                print('      退出码 %s' % rc)
                for line in summary:
                    print('      ' + line)
                for line in [l for l in out.splitlines() if '没有正常跑起来' in l][:3]:  # 哪一遍没正常跑起来、它输出的第一行是什么
                    print('      ' + line.strip())
                print('      判定：%s' % verdict)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('临时目录已删（还在=%s）' % ('是' if os.path.exists(tmp) else '否'))
    print()
    print('结果：%s → 退出码 %d' % ('全部符合预期' if ok_all else '有不符合预期的', 0 if ok_all else 1))
    return 0 if ok_all else 1


if __name__ == '__main__':
    sys.exit(main())
