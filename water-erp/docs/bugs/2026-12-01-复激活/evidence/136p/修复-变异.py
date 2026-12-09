#!/usr/bin/env python3
"""136p：变异自查——把修好的闸脚本故意改坏一处，看验收脚本与补充回归脚本抓不抓得住。

用法（在哪个目录跑都行）：
    python3 修复-变异.py [红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。

做法：读出闸脚本，按下表逐个做「只改一处」的副本，放在系统临时目录里，拿同目录的
「立票-复现.py」（验收脚本）与「修复-回归.py」（补充回归）各跑一遍，记下哪些项变红；跑完删掉临时目录。
不改仓库里的任何文件。

要改的那一处写成一段文本（必须在闸脚本里恰好出现一次），或者写成「整行」（必须恰好找到一行）。
每个变异体写明「必须变红」的项：这些项里有一项没红，就算存活（抓住 = 必须变红的项全红了）。
另有两个等价变异体：改了也不影响输出，应当仍然全绿——它们是对照组，证明这套检查不是见改动就红。

先对没改坏的闸脚本跑一遍作基线（两套都应当全绿）。全部符合预期时退出码 0，否则 1。
（2026-12-09 票 136r：闸脚本里 H4 的正则换了写法——拆成 H4_QUOTE、H4_LEFT、H4_CAMEL、H4_KEY、H4_PAT 几个变量，多认厂商前缀、
方括号里的键后跟等号、setProperty——M7、M8、M9、M14、M15、M16、M17 这七个改 H4 的变异体，要改的那一处跟着换成新的写法，
每个变异体改的是什么、「必须变红」的项都没变；M1–M6、M10–M13 不用动。136r 新认的几种写法由 evidence/136r/修复-变异.py 管。
要对 136r 修复之前的脚本做这一套，用 git 历史里 136r 之前的这一份。）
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
ITEM = re.compile(r'^(符合|不符合)  +(\S+)', re.M)

GUARD_AWK = '  [[ ${#CSS_FILES[@]} -gt 0 ]] || return 0\n  awk "$@" "${CSS_FILES[@]}"\n'
GUARD_GREP = '  [[ ${#TSX_FILES[@]} -gt 0 ]] || return 0\n  grep "$@" "${TSX_FILES[@]}"\n'
H4_CALL = 'scan_tsx "H4 内联 boxShadow" "$H4_PAT"\n'
H4_PAT_HEAD = 'H4_PAT="(${H4_LEFT}${H4_CAMEL}[[:space:]]*[:=]|'  # H4_PAT 那一行的开头：第一个分支是裸写的驼峰键（前面带左边界）

# （编号，说明，查找串，替换串，验收脚本里必须变红的项，补充回归里必须变红的项，是不是等价变异）
MUTANTS = [
    ('M1', '样式表那道守卫去掉——列表为空也调用 awk',
     GUARD_AWK, '  awk "$@" "${CSS_FILES[@]}"\n', {'甲'}, {'B1', 'C1', 'D1', 'D2'}, False),
    ('M2', '组件文件那道守卫去掉——列表为空也调用 grep',
     GUARD_GREP, '  grep "$@" "${TSX_FILES[@]}"\n', {'戊'}, set(), False),
    ('M3', '样式表那道守卫判错了列表——看的是组件文件',
     GUARD_AWK, '  [[ ${#TSX_FILES[@]} -gt 0 ]] || return 0\n  awk "$@" "${CSS_FILES[@]}"\n',
     set(), {'A2', 'A3', 'A4'}, False),
    ('M4', '组件文件那道守卫判错了列表——看的是样式表',
     GUARD_GREP, '  [[ ${#CSS_FILES[@]} -gt 0 ]] || return 0\n  grep "$@" "${TSX_FILES[@]}"\n',
     {'戊'}, {'B4'}, False),
    ('M5', 'H4 的正则整个退回旧的',
     H4_CALL, 'scan_tsx "H4 内联 boxShadow" \'boxShadow[[:space:]]*[:=]\'\n', {'丁'}, {'C1', 'C2'}, False),
    ('M6', 'H4 的引号类里少了单引号',
     re.compile(r'^H4_QUOTE=.*$', re.M), 'H4_QUOTE=\'["`]\'', {'丁'}, {'C1', 'C2'}, False),
    ('M7', 'H4 的计算键后面不再要求冒号',
     '(\\\\][[:space:]]*)?:|', '(\\\\][[:space:]]*)?|', set(), {'C1', 'C2'}, False),
    ('M8', 'H4 的引号不再要求紧挨着键',
     ')?${H4_QUOTE}${H4_KEY}${H4_QUOTE}[[:space:]]*(\\\\]',
     ')?${H4_QUOTE}[-a-zA-Z]*${H4_KEY}${H4_QUOTE}[[:space:]]*(\\\\]', set(), {'C1', 'C2'}, False),
    ('M9', 'H4 的正则里去掉了裸写那一种',
     H4_PAT_HEAD, 'H4_PAT="(', {'丁'}, {'B2', 'C1', 'C2'}, False),
    ('M10', '样式表那道守卫写反了——有样式表才回空',
     GUARD_AWK, '  [[ ${#CSS_FILES[@]} -gt 0 ]] && return 0\n  awk "$@" "${CSS_FILES[@]}"\n',
     set(), {'A2', 'A3', 'A4', 'E1'}, False),
    ('M11', '等价：样式表那道守卫回空时返回 1（调用处不看返回值）',
     GUARD_AWK, '  [[ ${#CSS_FILES[@]} -gt 0 ]] || return 1\n  awk "$@" "${CSS_FILES[@]}"\n', set(), set(), True),
    ('M12', '等价：组件文件那道守卫回空时返回 1（调用处不看返回值）',
     GUARD_GREP, '  [[ ${#TSX_FILES[@]} -gt 0 ]] || return 1\n  grep "$@" "${TSX_FILES[@]}"\n', set(), set(), True),
    ('M13', 'H5 在 --ci 模式下不计（样式表里的硬性违规放行）',
     'if [[ -n "$H5_OUT" ]]; then\n', 'if [[ -n "$H5_OUT" && $CI_MODE -eq 0 ]]; then\n', set(), {'D3'}, False),
    ('M14', 'H4 的裸写那一种不再认赋值（boxShadow = …）',
     H4_PAT_HEAD, 'H4_PAT="(${H4_LEFT}${H4_CAMEL}[[:space:]]*:|', set(), {'C1', 'C2'}, False),
    ('M15', 'H4 带引号的键：引号与冒号之间不再允许空格',
     '${H4_KEY}${H4_QUOTE}[[:space:]]*(\\\\][[:space:]]*)?:|',
     '${H4_KEY}${H4_QUOTE}(\\\\][[:space:]]*)?:|', set(), {'C1', 'C2'}, False),
    ('M16', '等价：H4 的计算键——方括号那一段本来就可以不匹配（正则里引号前面那一段是可选的），去掉方括号里的空白容忍不影响认不认',
     '(\\\\[[[:space:]]*)?${H4_QUOTE}${H4_KEY}', '(\\\\[)?${H4_QUOTE}${H4_KEY}', set(), set(), True),
    ('M17', 'H4 的裸写：键与冒号或等号之间不再允许空格',
     H4_PAT_HEAD, 'H4_PAT="(${H4_LEFT}${H4_CAMEL}[:=]|', set(), {'C1', 'C2'}, False),
]


def run_script(script, target):
    """跑一遍验收或回归脚本，回（退出码, 变红的项）。"""
    p = subprocess.run([sys.executable, '-B', script, target], capture_output=True, text=True, timeout=400)
    red = {m.group(2) for m in ITEM.finditer(p.stdout) if m.group(1) == '不符合'}
    return p.returncode, red


def eval_line(line):
    """让 bash 算出这一行赋的值（只算这一行，不跑脚本）：先照原样执行这一行，再把变量的值打印出来。"""
    name = line.split('=', 1)[0]
    p = subprocess.run(['bash', '-c', 'eval "$1"; printf "%s\\n" "${!2}"', '_', line, name],
                       capture_output=True, text=True, timeout=10)
    return p.stdout.strip() if p.returncode == 0 else '（bash 报错：%s）' % p.stderr.strip()[:120]


def main():
    script = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SCRIPT)
    if not os.path.isfile(script):
        print('找不到红牌闸脚本：%s' % script, file=sys.stderr)
        return 2
    src = open(script, encoding='utf-8').read()
    print('红牌闸脚本：%s' % script)
    ok_all = True

    def judge(label, desc, target, must_acc, must_reg, equivalent):
        nonlocal ok_all
        rc_a, red_a = run_script(ACCEPT, target)
        rc_r, red_r = run_script(REGRESS, target)
        if equivalent:  # 等价的：两套检查都正常跑完（退出码 0）且没有红项才算数——检查脚本自己崩了不算全绿
            good = not red_a and not red_r and rc_a == 0 and rc_r == 0
            if red_a or red_r:
                verdict = '✗ 等价变异却变红了——检查脚本有问题'
            elif rc_a != 0 or rc_r != 0:
                verdict = '✗ 检查脚本没有正常跑完（验收 %s、回归 %s）' % (rc_a, rc_r)
            else:
                verdict = '等价·仍然全绿（符合预期）'
        else:
            missing = [(x, '验收') for x in sorted(must_acc - red_a)] + [(x, '回归') for x in sorted(must_reg - red_r)]
            good = not missing
            verdict = '抓住' if good else '存活——没变红的项：' + '、'.join('%s 的 %s' % (w, x) for x, w in missing)
        ok_all = ok_all and good
        print('%s  %s%s' % ('  ' if good else '✗', label, (' ' + desc) if desc else ''))
        print('      验收脚本：退出码 %s，红项 %s' % (rc_a, '、'.join(sorted(red_a)) or '无'))
        print('      补充回归：退出码 %s，红项 %s' % (rc_r, '、'.join(sorted(red_r)) or '无'))
        print('      判定：%s' % verdict)

    tmp = tempfile.mkdtemp(prefix='136p-mutant-')
    assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136p-mutant-')
    try:
        baseline = os.path.join(tmp, 'baseline.sh')
        open(baseline, 'w', encoding='utf-8').write(src)
        print()
        print('==== 基线：没改坏的闸脚本（两套都应当全绿）====')
        judge('基线', '', baseline, set(), set(), True)

        print()
        print('==== 变异体（每个只改一处）====')
        for label, desc, find, repl, must_acc, must_reg, equivalent in MUTANTS:
            if hasattr(find, 'finditer'):  # 按整行找的：找到的必须恰好一处，整行换掉
                found = [m.group(0) for m in find.finditer(src)]
                if len(found) != 1:
                    print('✗ %s 要改的那一行没找到或不止一处（%d 处），变异体没做成' % (label, len(found)))
                    ok_all = False
                    continue
                note = '      这一行：原来 %s → 改成 %s（bash 算出来是 %s → %s）' % (
                    found[0], repl, eval_line(found[0]), eval_line(repl))
                find = found[0]
            else:
                note = ''
                if src.count(find) != 1:
                    print('✗ %s 要改的那一处没找到或不止一处（%d 处），变异体没做成' % (label, src.count(find)))
                    ok_all = False
                    continue
            out = src.replace(find, repl)
            assert out != src
            target = os.path.join(tmp, label + '.sh')
            open(target, 'w', encoding='utf-8').write(out)
            judge(label, desc, target, must_acc, must_reg, equivalent)
            if note:
                print(note)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    caught = sum(1 for m in MUTANTS if not m[6])
    print()
    print('结果：%s（非等价变异 %d 个、等价对照 %d 个）→ 退出码 %d' % (
        '全部符合预期' if ok_all else '有不符合预期的', caught, len(MUTANTS) - caught, 0 if ok_all else 1))
    return 0 if ok_all else 1


if __name__ == '__main__':
    sys.exit(main())
